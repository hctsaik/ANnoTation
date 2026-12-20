"""Server-side image authority and oriented, integer-pixel SAM prompts."""

from __future__ import annotations

import math
import re
import threading
from collections import deque
from concurrent.futures import Future, TimeoutError
from uuid import uuid4
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from PIL import Image

from domain.image_coordinates import jpeg_coordinates

from . import mask_codec
from .service import AnnotationService, ServiceError


@dataclass(frozen=True)
class SamImage:
    manifest_id: str
    item_id: str
    path: Path
    size: tuple[int, int]
    media_type: str
    depth: int
    orientation: int
    mode: str
    grant_id: str = ""
    relative_path: str = ""

    @classmethod
    def resolve(cls, service: AnnotationService, manifest_id: str, item_id: str) -> SamImage:
        manifest, item = service._raw_item(manifest_id, item_id)
        path = service._local_item_path(manifest, item)
        service._require_open_iwisc_task(manifest)
        folder = (manifest.get("source_config") or {}).get("folder_path")
        grant_id = relative = ""
        if service.folder_grant_resolver is not None:
            grant = service._folder_grant(manifest)
            scoped = (manifest.get("source_config") or {}).get("lv_handoff")
            if scoped and not grant:
                raise ServiceError(403, "這批影像的授權已失效，請從 VisualLatent 重新送出。")
            if not grant or not grant.get("folder_grant_id"):
                raise ServiceError(403, "請在 NativeApp 授權影像資料夾後再試。")
            if scoped:
                service._verify_lv_images(manifest, verify_bytes=True)
                root = Path(folder)
                if path.parent != root:
                    raise ServiceError(403, "影像不在交接批次中。")
            else:
                root, _, _ = service._local_source_settings(grant)
            if root != Path(folder) or not path.is_relative_to(root):
                raise ServiceError(403, "影像資料夾授權已變更，請重新選擇。")
            grant_id = grant["folder_grant_id"]
            relative = path.relative_to(root).as_posix()
        try:
            coords = jpeg_coordinates(path)
            with Image.open(path) as image:
                size = coords.displayed if coords else image.size
                mode = image.mode
                media_type = Image.MIME.get(image.format, "")
                depth = getattr(image, "bits", 8 if image.mode in ("RGB", "RGBA", "L", "P", "LA") else 0)
                if image.format == "PNG":
                    with path.open("rb") as stream:
                        depth = stream.read(25)[24]
        except (OSError, ValueError, IndexError, Image.DecompressionBombError) as exc:
            raise ServiceError(422, "無法確認 SAM 輸入影像的格式或尺寸。") from exc
        return cls(manifest_id, item_id, path, size, media_type, depth,
                   coords.orientation if coords else 1, mode, grant_id, relative)


@dataclass(frozen=True)
class Prompt:
    request_id: str
    revision: str
    roi: tuple[int, int, int, int] | None
    points: tuple[tuple[int, int, str], ...]
    previous_id: str | None
    seed_shape_index: int | None


class Provider(Protocol):
    supports_points: bool
    supports_mask: bool
    supports_orientation: bool

    def unavailable(self, image: SamImage) -> str: ...


def capabilities(image: SamImage, providers: tuple[Provider, ...] = ()) -> dict:
    reasons = []
    available = []
    for provider in providers:
        reason = ("後端無法處理旋轉 EXIF 影像。" if image.orientation != 1 and not provider.supports_orientation
                  else provider.unavailable(image))
        if reason:
            reasons.append(reason)
        else:
            available.append(provider)
    if not providers:
        reasons.append("尚未配置已授權的 SAM 模型。")
    points = any(p.supports_points for p in available)
    mask = any(p.supports_mask for p in available)
    if available and not points:
        reasons.append("目前模型僅支援框提示，不支援正負點。")
    if available and not mask:
        reasons.append("目前模型無法從既有遮罩修正。")
    return {"box": bool(available), "points": points, "mask_prompt": mask, "reasons": reasons}


def validate_id(value: object) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value):
        raise ServiceError(400, "SAM 請求識別碼無效。")
    return value


def validate_request(data: dict, size: tuple[int, int]) -> Prompt:
    allowed = {"request_id", "revision", "roi_xyxy", "points", "previous_id", "seed_shape_index"}
    if not isinstance(data, dict) or data.keys() - allowed:
        raise ServiceError(400, "SAM 請求只接受目前影像的提示，不可傳入路徑。")
    request_id = validate_id(data.get("request_id"))
    revision = data.get("revision")
    if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{64}", revision):
        raise ServiceError(400, "請提供完整影像與標註版本。")
    previous = validate_id(data["previous_id"]) if "previous_id" in data else None
    seed = data.get("seed_shape_index")
    if "seed_shape_index" in data and (type(seed) is not int or seed < 0):
        raise ServiceError(400, "原始遮罩索引無效。")
    width, height = size
    roi = data.get("roi_xyxy")
    if "roi_xyxy" in data and (
        not isinstance(roi, list) or len(roi) != 4 or any(type(v) is not int for v in roi)
        or not 0 <= roi[0] < roi[2] <= width or not 0 <= roi[1] < roi[3] <= height
    ):
        raise ServiceError(400, "請以原圖整數像素指定非空框，右下界不含在內。")
    points = data.get("points")
    if not isinstance(points, list) or len(points) > 64 or (not points and roi is None and seed is None):
        raise ServiceError(400, "需要框、前景點或原始遮罩，每次最多 64 點。")
    seen = {}
    result = []
    for index, point in enumerate(points, 1):
        if not isinstance(point, dict) or point.keys() != {"x", "y", "kind"}:
            raise ServiceError(400, f"第 {index} 點格式不正確。")
        x, y, kind = point["x"], point["y"], point["kind"]
        if (type(x) is not int or type(y) is not int or not 0 <= x < width or not 0 <= y < height
                or kind not in ("fg", "bg")):
            raise ServiceError(400, f"第 {index} 點必須指定圖片內的整數像素與前景或背景。")
        if index == 1 and roi is None and kind != "fg":
            raise ServiceError(400, "無框時第一點必須是前景點。")
        if seen.setdefault((x, y), kind) != kind:
            raise ServiceError(400, f"第 {index} 點 ({x}, {y}) 與之前的提示矛盾，請移除後重試。")
        result.append((x, y, kind))
    return Prompt(request_id, revision, tuple(roi) if roi else None, tuple(result), previous, seed)


@dataclass
class _Active:
    image: SamImage
    revision: str
    provider: Provider
    request_id: str
    cancelled: threading.Event
    proposal_id: str = ""


class InlineSam:
    """One bounded model slot per authenticated local server instance."""

    def __init__(self, service, providers=None, *, timeout=90.0, idle=300.0):
        if providers is None:
            from .sam_provider import BoxProvider
            from .sam_worker import SamWorker
            providers = tuple(p for p in (BoxProvider.managed(), SamWorker.configured()) if p)
        self.service = service
        self.providers = providers
        self.timeout, self.idle = timeout, idle
        self._lock = threading.RLock()
        self._serial = threading.Lock()
        self._active: _Active | None = None
        self._timer = None
        self._cancelled = deque(maxlen=256)
        self._warm = set()

    def _expire(self):
        if self._timer:
            self._timer.cancel()

        def expire():
            with self._lock:
                if self._timer is timer:
                    self.release()

        timer = self._timer = threading.Timer(self.idle, expire)
        timer.daemon = True
        timer.start()

    def release(self):
        with self._lock:
            if self._timer:
                self._timer.cancel()
                self._timer = None
            if self._active:
                self._active.cancelled.set()
                self._active = None
            while self._warm:
                self._warm.pop().release()

    def cancel(self, manifest, item, body):
        if set(body) != {"request_id"}:
            raise ServiceError(400, "取消只接受請求識別碼。")
        key = (manifest, item, validate_id(body["request_id"]))
        with self._lock:
            self._cancelled.append(key)
            active = self._active
            if active and (active.image.manifest_id, active.image.item_id, active.request_id) == key:
                self.release()
        return {"cancelled": True}

    def capabilities(self, manifest, item):
        try:
            image = SamImage.resolve(self.service, manifest, item)
        except ServiceError as exc:
            return {"box": False, "points": False, "mask_prompt": False, "reasons": [exc.message]}
        with self._lock:
            if self._active and self._active.image != image:
                self.release()
            result = capabilities(image, self.providers)
            for provider in self.providers:
                if getattr(provider, "child", None) is not None:
                    self._warm.add(provider)
            if self._warm:
                self._expire()
            return result

    def _select(self, image, prompt, previous):
        for provider in ([previous.provider] if previous else self.providers):
            if (prompt.points and not provider.supports_points) or (image.orientation != 1 and not provider.supports_orientation):
                continue
            if provider.unavailable(image):
                continue
            if prompt.seed_shape_index is not None and not provider.supports_mask:
                continue
            return provider
        raise ServiceError(422, "目前沒有可處理此提示的 SAM 模型，請改用手動修整。")

    @staticmethod
    def _validate_result(value, image, prompt):
        try:
            mask = value["mask_patch"]
            bitmap = mask_codec.decode_mask_patch(mask, *image.size)
            provider = value["provider"]
            if not isinstance(provider, str) or not provider.strip():
                raise ValueError
            result = {"mask_patch": {k: mask[k] for k in ("x", "y", "width", "height", "png_base64")},
                      "provider": provider}
            if "score" in value:
                score = value["score"]
                if type(score) not in (float, int) or not math.isfinite(score):
                    raise ValueError
                result["score"] = score
        except (ValueError, TypeError, KeyError, OverflowError) as exc:
            raise ServiceError(502, "模型回傳空白或無效遮罩，請重試。") from exc
        for index, (x, y, kind) in enumerate(prompt.points, 1):
            dx, dy = x - mask["x"], y - mask["y"]
            inside = 0 <= dx < bitmap.width and 0 <= dy < bitmap.height and bool(bitmap.getpixel((dx, dy)))
            if inside != (kind == "fg"):
                raise ServiceError(422, f"POINT_CONSTRAINT_VIOLATION，第 {index} 點不符，請移除最近一點後重試。")
        return result

    def propose(self, manifest, item, body):
        image = SamImage.resolve(self.service, manifest, item)
        prompt = validate_request(body, image.size)
        if not self._serial.acquire(blocking=False):
            raise ServiceError(409, "前一筆 SAM 提示仍在處理，請稍後重試。")
        try:
            return self.refine(image, prompt) if prompt.previous_id else self._run(image, prompt)
        finally:
            self._serial.release()

    def refine(self, image, prompt):
        # A refinement never silently switches to another model or image.
        with self._lock:
            previous = self._active
            if (not prompt.previous_id or not previous or previous.image != image or
                    previous.revision != prompt.revision or previous.proposal_id != prompt.previous_id):
                raise ServiceError(409, "SAM 候選已過期，請重新提示。")
        return self._run(image, prompt)

    def _run(self, image, prompt):
        manifest, item = image.manifest_id, image.item_id
        detail = self.service.item_detail(manifest, item)
        if prompt.revision != detail["revision"] or detail.get("annotation_read_only_reason"):
            with self._lock:
                if self._active and self._active.image == image and self._active.revision != detail["revision"]:
                    self.release()
            raise ServiceError(409, "影像或標註已變更或唯讀，請重新載入。")
        seed = None
        if prompt.seed_shape_index is not None:
            shapes = detail["annotation"]["shapes"]
            index = prompt.seed_shape_index
            if index >= len(shapes) or shapes[index].get("shape_type") != "mask":
                raise ServiceError(400, "請先儲存並選取有效遮罩。")
            seed = mask_codec.labelme_to_mask_patch(shapes[index], *image.size)
            bitmap = mask_codec.decode_mask_patch(seed, *image.size, allow_legacy=True)
            seed["png_base64"] = mask_codec._encode_png(bitmap)
        with self._lock:
            if (manifest, item, prompt.request_id) in self._cancelled:
                raise ServiceError(409, "此提示已取消。")
            previous = self._active
            if prompt.previous_id:
                if not previous or previous.proposal_id != prompt.previous_id:
                    raise ServiceError(409, "SAM 候選已過期，請重新提示。")
            elif previous:
                self.release()
                previous = None
            provider = self._select(image, prompt, previous)
            if self._timer:
                self._timer.cancel()
                self._timer = None
            job = self._active = _Active(image, prompt.revision, provider, prompt.request_id, threading.Event())
            self._warm.add(provider)
        future = Future()

        def infer():
            try:
                future.set_result(provider.propose(image, prompt, cancelled=job.cancelled, seed=seed))
            except Exception as exc:
                future.set_exception(exc)

        threading.Thread(target=infer, daemon=True).start()
        try:
            value = future.result(timeout=self.timeout)
            if (job.cancelled.is_set() or SamImage.resolve(self.service, manifest, item) != image or
                    self.service._item_revisions(manifest, item, image.path)[1] != prompt.revision):
                raise ServiceError(409, "SAM 工作已取消或影像已變更，請重新提示。")
            result = self._validate_result(value, image, prompt)
            with self._lock:
                if self._active is not job:
                    raise ServiceError(409, "候選已失效，請重新提示。")
                job.proposal_id = uuid4().hex
                self._expire()
                return {**result, "revision": prompt.revision, "request_id": prompt.request_id,
                        "proposal_id": job.proposal_id}
        except Exception as exc:
            with self._lock:
                if self._active is job:
                    if previous and isinstance(exc, ServiceError) and exc.status == 422:
                        self._active = previous
                        self._expire()
                    else:
                        self.release()
            if isinstance(exc, ServiceError):
                raise
            if isinstance(exc, TimeoutError):
                raise ServiceError(504, "SAM 已逾時，請重試。") from exc
            raise ServiceError(502, "SAM 推論失敗，請重新提示。") from exc
