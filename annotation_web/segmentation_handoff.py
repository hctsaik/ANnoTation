"""Apply a Segmentation result to the precise Annotation image that sent it."""

from __future__ import annotations

import hashlib
import json
import math
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

from PIL import Image, ImageOps

from domain.image_coordinates import jpeg_coordinates, oriented_annotation

from .prelabel import ImageRevision, PrelabelError
from .service import AnnotationService, ServiceError, _obb_flag, _protected_shape


_TICKET_LIFETIME = 8 * 60 * 60
_MAX_TICKETS = 128
_MAX_SHAPES = 10_000
_MAX_IMAGE_BYTES = 32 * 1024 * 1024


@dataclass
class _Ticket:
    manifest_id: str
    item_id: str
    revision: ImageRevision
    dimensions: tuple[int, int]
    editable_indexes: dict[str, list[int]]
    expires_at: float
    result_digest: str | None = None
    result: dict[str, Any] = field(default_factory=dict)


def _valid_label(value: Any) -> bool:
    return isinstance(value, str) and 0 < len(value) <= 64 and bool(value.strip()) and all(ord(char) >= 32 for char in value)


def _exported_shape(shape: dict[str, Any], dimensions: tuple[int, int]) -> dict[str, Any] | None:
    label = shape.get("label")
    kind = shape.get("shape_type")
    raw_points = shape.get("points")
    if kind not in ("rectangle", "polygon") or not _valid_label(label) or not isinstance(raw_points, list):
        return None
    if _obb_flag(shape) or _protected_shape(shape, dimensions):
        return None
    width, height = dimensions
    points = []
    for point in raw_points:
        if not isinstance(point, list) or len(point) != 2:
            return None
        x, y = point
        if type(x) not in (int, float) or type(y) not in (int, float) or not (0 <= x <= width and 0 <= y <= height):
            return None
        points.append((float(x), float(y)))
    if kind == "rectangle":
        if len(points) not in (2, 4):
            return None
        xs, ys = zip(*points)
        left, right = min(xs), max(xs)
        top, bottom = min(ys), max(ys)
        if left == right or top == bottom:
            return None
        if len(points) == 4 and set(points) != {(left, top), (left, bottom), (right, top), (right, bottom)}:
            return None
        points = [(left, top), (right, bottom)]
    if kind == "polygon":
        if len(points) < 3 or len(set(points)) < 3:
            return None
        area = math.fsum(x * next_y - next_x * y
                         for (x, y), (next_x, next_y) in zip(points, points[1:] + points[:1]))
        if not area:
            return None
    return {"label": label, "shape_type": kind, "points": [list(point) for point in points], "flags": {}}


def _revision(service: AnnotationService, path: Path) -> ImageRevision:
    try:
        return service._prediction_revision(path)
    except (OSError, PrelabelError) as exc:
        raise ServiceError(409, "無法確認目前影像與標注版本。請重新開啟這張影像後再試。") from exc


class SegmentationHandoffs:
    def __init__(self, service: AnnotationService):
        self.service = service
        self._tickets: dict[str, _Ticket] = {}

    def _prune_expired(self, now: float) -> None:
        for ticket_id in [key for key, ticket in self._tickets.items() if ticket.expires_at <= now]:
            del self._tickets[ticket_id]

    def _ticket(self, manifest_id: str, item_id: str, task_id: str) -> _Ticket:
        self._prune_expired(time.monotonic())
        ticket = self._tickets.get(task_id)
        if ticket is None or (manifest_id, item_id) != (ticket.manifest_id, ticket.item_id):
            raise ServiceError(404, "這個 Segmentation 交接已失效。請從原本影像重新送出。")
        return ticket

    def _source(self, ticket: _Ticket) -> Path:
        service = self.service
        manifest, item = service._raw_item(ticket.manifest_id, ticket.item_id)
        path = service._local_item_path(manifest, item)
        if _revision(service, path) != ticket.revision:
            raise ServiceError(409, "送出後影像或標注已變更。請確認目前標注後重新送出。")
        return path

    def start(
        self, manifest_id: str, item_id: str, selected_shape_index: int | None = None, *,
        expected_revision: str | None = None,
    ) -> dict[str, Any]:
        service = self.service
        with service._annotation_lock:
            manifest, item = service._raw_item(manifest_id, item_id)
            service._require_open_iwisc_task(manifest)
            path = service._local_item_path(manifest, item)
            revision = _revision(service, path)
            # An index is meaningful only in the exact document the editor saved or opened.
            if expected_revision is not None and service._item_revisions(manifest_id, item_id, path)[1] != expected_revision:
                raise ServiceError(409, "影像或標注已變更，請重新載入並確認要送出的物件。")
            coordinates = jpeg_coordinates(path)
            try:
                with Image.open(path) as image:
                    dimensions = coordinates.displayed if coordinates else image.size
            except (OSError, ValueError, Image.DecompressionBombError) as exc:
                raise ServiceError(422, "無法為 Segmentation 讀取這張影像。") from exc
            annotation = oriented_annotation(path, service._read_annotation_for_write(path))
            if selected_shape_index is not None and (
                type(selected_shape_index) is not int or selected_shape_index < 0
                or selected_shape_index >= len(annotation["shapes"])
                or _exported_shape(annotation["shapes"][selected_shape_index], dimensions) is None
            ):
                raise ServiceError(400, "選取的物件無法送往 Segmentation，請重新選擇。")
            exported = []
            editable_indexes: dict[str, list[int]] = {}
            for index, shape in enumerate(annotation["shapes"]):
                if selected_shape_index is not None and index != selected_shape_index:
                    continue
                checked = _exported_shape(shape, dimensions)
                if checked is not None:
                    exported.append(checked)
                    editable_indexes.setdefault(checked["label"], []).append(index)
            if any(len(indexes) > 1 for indexes in editable_indexes.values()):
                raise ServiceError(400, "同一類別有多個物件，請先在標注工作台選取要編修的框。")
            if _revision(service, path) != revision:
                raise ServiceError(409, "影像或標注剛剛變更。請重新送出這張影像。")
            now = time.monotonic()
            self._prune_expired(now)
            if len(self._tickets) >= _MAX_TICKETS:
                del self._tickets[next(iter(self._tickets))]
            ticket_id = uuid4().hex
            self._tickets[ticket_id] = _Ticket(manifest_id, item_id, revision, dimensions, editable_indexes, now + _TICKET_LIFETIME)
            # A prompt is an explicit selection, never an inference from a lone imported shape.
            prompt = selected_shape_index is not None and exported[0]["shape_type"] == "rectangle"
            return {"task_id": ticket_id, "annotation": {
                "version": "5.5.0", "flags": {"annotation_sam_box": True} if prompt else {}, "imagePath": path.name, "imageData": None,
                "imageWidth": dimensions[0], "imageHeight": dimensions[1], "shapes": exported,
            }}

    def image(self, manifest_id: str, item_id: str, task_id: str) -> tuple[bytes, str]:
        with self.service._annotation_lock:
            ticket = self._ticket(manifest_id, item_id, task_id)
            path = self._source(ticket)
            coordinates = jpeg_coordinates(path)
            try:
                with Image.open(path) as source:
                    if source.format == "JPEG" and coordinates is None:
                        with path.open("rb") as stream:
                            payload = stream.read(_MAX_IMAGE_BYTES + 1)
                        content_type = "image/jpeg"
                    else:
                        normalized = ImageOps.exif_transpose(source) if coordinates else source
                        with tempfile.TemporaryFile() as stream:
                            normalized.convert("RGB").save(stream, "PNG")
                            stream.seek(0)
                            payload = stream.read(_MAX_IMAGE_BYTES + 1)
                        content_type = "image/png"
            except (OSError, ValueError, Image.DecompressionBombError) as exc:
                raise ServiceError(422, "無法為 Segmentation 轉換這張影像。") from exc
            if not payload or len(payload) > _MAX_IMAGE_BYTES:
                raise ServiceError(413, "送往 Segmentation 的影像最多可使用 32 MiB。")
            self._source(ticket)
            return payload, content_type

    def apply(self, manifest_id: str, item_id: str, task_id: str, body: dict[str, Any]) -> dict[str, Any]:
        service = self.service
        with service._annotation_lock:
            ticket = self._ticket(manifest_id, item_id, task_id)
            document, label = body.get("annotation"), body.get("label")
            if set(body) != {"annotation", "label"} or not isinstance(document, dict) or not _valid_label(label):
                raise ServiceError(400, "Segmentation 回傳的標注或類別無效。")
            if ticket.editable_indexes and label not in ticket.editable_indexes:
                raise ServiceError(400, "Segmentation 回傳的類別與送出的物件不符。")
            width, height = ticket.dimensions
            if (document.get("imagePath") != ticket.revision.image_path.name
                    or (document.get("imageWidth"), document.get("imageHeight")) != (width, height)):
                raise ServiceError(400, "Segmentation 回傳的影像名稱或尺寸與原圖不符。")
            raw_shapes = document.get("shapes")
            if not isinstance(raw_shapes, list) or len(raw_shapes) > _MAX_SHAPES:
                raise ServiceError(400, "Segmentation 回傳的多邊形清單無效。")
            imported = []
            for shape in raw_shapes:
                checked = _exported_shape(shape, ticket.dimensions) if isinstance(shape, dict) else None
                if checked is None or checked["shape_type"] != "polygon" or checked["label"] != label:
                    raise ServiceError(400, "Segmentation 只能回傳所選類別且位於原圖範圍內的多邊形。")
                imported.append(checked)
            digest = hashlib.sha256(json.dumps([label, imported], ensure_ascii=False).encode("utf-8")).hexdigest()
            if ticket.result_digest is not None:
                if digest != ticket.result_digest:
                    raise ServiceError(409, "這個 Segmentation 交接已套用過，請重新送出影像再編修。")
                return ticket.result
            path = self._source(ticket)
            annotation = oriented_annotation(path, service._read_annotation_for_write(path))
            indexes = set(ticket.editable_indexes.get(label, ()))
            if not imported:
                raise ServiceError(400, "回傳的遮罩為空，請重新編修後再儲存。")
            if indexes:
                original = annotation["shapes"][next(iter(indexes))]
                imported = [{**original, **shape} for shape in imported]
                # Geometry and label come from Segmentation; original per-object
                # metadata remains attached to each resulting component.
                for shape in imported:
                    if "flags" in original:
                        shape["flags"] = original["flags"]
            insert_at = min(indexes, default=len(annotation["shapes"]))
            retained = [shape for index, shape in enumerate(annotation["shapes"]) if index not in indexes]
            retained[insert_at:insert_at] = imported
            self._source(ticket)
            result = service.save_annotation(manifest_id, item_id, {**annotation, "shapes": retained})
            ticket.result = {**result, "label": label, "first_shape_index": insert_at}
            ticket.result_digest = digest
            return ticket.result
