"""Read-only similarity search with explicit, version-bound candidate acceptance."""
from __future__ import annotations

import base64
import io
import math
import threading
import time
from dataclasses import dataclass, replace
from uuid import uuid4

from PIL import Image, ImageChops, ImageDraw, ImageOps, ImageStat

from . import mask_codec, quality_checks
from .inline_sam import SamImage
from .service import ServiceError


class _Provider:
    """Only caller-granted assets are delegated to the local NativeApp broker."""

    def __init__(self, method):
        self.dino = method == "dino"
        self.name = "DINOv2" if self.dino else "YOLO"
        self.capability = "vision.image.embed" if self.dino else "vision.objects.detect"
        self.provider = "image-embedding-provider" if self.dino else "yolo-provider"
        try:
            from .sam_provider import BoxProvider
            # Reuse the guarded loopback SDK session, including request timeouts.
            session = BoxProvider.managed()
            if session is None:
                raise ValueError()
            self.client = session.client
            self.selection = self.client.resolve_capability(
                self.capability, provider_app_id=self.provider, contract_range="==1.0.0")
            if self.selection.get("mode") != "compute" or self.selection.get("contract_version") != "1.0.0":
                raise ValueError()
        except Exception as exc:
            raise self.unavailable() from exc

    def unavailable(self):
        return ServiceError(503, f"目前無法使用 {self.name}。請確認本機模型與資料夾授權，或改選本機範本比對。")

    def predict(self, image):
        if not image.grant_id or image.media_type not in ("image/png", "image/jpeg") or image.orientation != 1:
            raise ServiceError(422, f"{self.name} 需要已授權且未旋轉的 JPEG 或 PNG。")
        active = None
        try:
            job = self.client.invoke_capability(
                self.capability, {"model_id": "dinov2_vits14"} if self.dino else {"confidence": .25, "iou": .45},
                provider_app_id=self.provider, contract_range="==1.0.0", resolved_selection=self.selection,
                assets=[{"grant_id": image.grant_id, "relative_path": image.relative_path,
                         "media_type": image.media_type}])
            active = job["job_id"]
            deadline = time.monotonic() + 90
            while job["status"] in {"queued", "running", "cancel_requested"}:
                if time.monotonic() > deadline:
                    raise TimeoutError()
                time.sleep(.12)
                job = self.client.capability_job(active)
                if job["job_id"] != active:
                    raise ValueError()
            active = None
            if job["status"] != "succeeded":
                raise self.unavailable()
            output = job["output"]
            if not self.dino:
                if (output["width"], output["height"]) != image.size:
                    raise ValueError()
                return output["detections"]
            vector = output["embedding"]
            if output["model_id"] != "dinov2_vits14" or not 1 <= len(vector) == output["dimension"] <= 4096:
                raise ValueError()
            length = math.hypot(*vector)
            if not math.isfinite(length) or not length:
                raise ValueError()
            return (output["model_sha256"], output["embedding_space_sha256"]), [x / length for x in vector]
        except ServiceError:
            raise
        except Exception as exc:
            raise self.unavailable() from exc
        finally:
            if active:
                try:
                    self.client.cancel_capability_job(active)
                except Exception:
                    pass


def _load(path):
    with Image.open(path) as original:
        if original.width * original.height > 64 * 1024 * 1024:
            raise ServiceError(422, "影像超過 64 百萬像素。")
        oriented = ImageOps.exif_transpose(original) if original.format == "JPEG" else original
        oriented.thumbnail((640, 640), Image.Resampling.LANCZOS)
        return oriented.convert("RGB")


def _scaled(bounds, src, dst):
    x, y, r, b = (v * d / s for v, s, d in zip(bounds, src * 2, dst * 2))
    return max(0, math.floor(x)), max(0, math.floor(y)), min(dst[0], math.ceil(r)), min(dst[1], math.ceil(b))


def _pillow_match(target, patch, origin):
    """Coarse-to-fine translation search for builds without OpenCV."""
    left, top = origin
    for factor in (16, 8, 4, 2, 1):
        def shrink(image):
            if factor == 1:
                return image
            size = tuple(max(1, round(n / factor)) for n in image.size)
            return image.resize(size, Image.Resampling.BOX)

        search, needle = shrink(target), shrink(patch)
        w, h = needle.size
        def positions(pos, end):
            return range(end + 1) if factor == 16 else range(max(0, min(pos, end) - 3), min(end, pos + 3) + 1)

        def loss(position):
            x, y = position
            delta = ImageChops.difference(needle, search.crop((x, y, x + w, y + h)))
            diff = sum(delta.tobytes()) if factor >= 8 else sum((i % 256) * n for i, n in enumerate(delta.histogram()))
            return diff, abs(x * factor - origin[0]) + abs(y * factor - origin[1])

        xs = positions(round(left / factor), search.width - w)
        ys = positions(round(top / factor), search.height - h)
        u, v = min(((x, y) for y in ys for x in xs), key=loss)
        left, top = u * factor, v * factor
    return left, top


def _template(source, bounds, size, target, target_size):
    # Include context so uniformly coloured objects do not match every flat patch.
    x, y, r, b = _scaled(bounds, size, target.size)
    pad = max(3, min(r - x, b - y) // 5)
    left, top = max(0, x - pad), max(0, y - pad)
    extent = left, top, min(target.width, r + pad), min(target.height, b + pad)
    patch = source.resize(target.size, Image.Resampling.BILINEAR).crop(extent)
    try:
        import cv2
        import numpy as np
    except (ImportError, OSError):
        u, v = _pillow_match(target, patch, (left, top))
    else:
        heat = cv2.matchTemplate(np.asarray(target), np.asarray(patch), cv2.TM_SQDIFF)
        _, _, (u, v), _ = cv2.minMaxLoc(heat)
    dx, dy = u - left, v - top
    crop = target.crop((left + dx, top + dy, extent[2] + dx, extent[3] + dy))
    rms = ImageStat.Stat(ImageChops.difference(patch, crop)).rms
    score = max(0., 1 - math.hypot(*rms) / (255 * math.sqrt(3)))
    return _scaled((x + dx, y + dy, r + dx, b + dy), target.size, target_size), score, "範本搜尋"


def _preview(image, size, shape):
    picture = image.copy()
    picture.thumbnail((384, 240))
    if shape["shape_type"] == "mask":
        patch = mask_codec.labelme_patch_fields(shape)
        mask = mask_codec.decode_mask_patch(patch, *size)
        x, y = patch["x"], patch["y"]
        a, b, c, d = _scaled((x, y, x + mask.width, y + mask.height), size, picture.size)
        picture.paste((5, 230, 193), (a,b,c,d), mask.resize((c-a,d-b)).point(lambda p: p // 2))
    else:
        coords = _scaled((*shape["points"][0], *shape["points"][1]), size, picture.size)
        draw = ImageDraw.Draw(picture)
        draw.rectangle(coords, outline="#112f4d", width=4)
        draw.rectangle(coords, outline="#35f2c4", width=2)
    buffer = io.BytesIO()
    picture.save(buffer, "JPEG", quality=88)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


@dataclass
class _Candidate:
    manifest: str
    seed: str
    seed_revision: str
    target: str
    revision: str
    work_revision: str
    shape: dict
    expires: float


class AnnotationAssistant:
    def __init__(self, service, sam):
        self.service = service
        self.sam = sam
        self._lock = threading.Lock()
        self._candidates = {}

    def _store(self, row):
        key = uuid4().hex
        with self._lock:
            self._candidates = {k: v for k, v in self._candidates.items() if v.expires > time.monotonic()}
            while len(self._candidates) >= 48:
                self._candidates.pop(next(iter(self._candidates)))
            self._candidates[key] = row
        return key

    def _lookup(self, manifest, key):
        with self._lock:
            row = self._candidates.get(key) if isinstance(key, str) else None
        if not row or row.expires < time.monotonic() or row.manifest != manifest:
            raise ServiceError(409, "候選已失效，請重新搜尋。")
        return row

    def _read(self, manifest, item, *, target=False):
        record, entry = self.service._raw_item(manifest, item)
        path = self.service._editor_path(record, entry)
        detail = self.service.item_detail(manifest, item)
        info = detail["item"]
        if detail.get("annotation_read_only_reason") or info.get("work_state") == "excluded":
            raise ServiceError(409, "影像唯讀或已排除。")
        if target and (info.get("work_state") != "unlabeled" or info.get("review_status") != "pending"
                       or detail["annotation"]["shapes"] or info.get("has_classification")):
            raise ServiceError(409, "已有標註、分類或覆核紀錄，已略過。")
        return path, detail, (info["width"], info["height"])

    def preview(self, manifest, body):
        seed, index, targets, method = (body.get(k) for k in ("seed", "index", "targets", "method"))
        if (set(body) != {"seed", "revision", "index", "targets", "method"} or not isinstance(seed, str)
                or type(index) is not int or method not in ("template", "dino", "yolo")
                or not isinstance(targets, list) or not 1 <= len(targets) <= 12
                or any(not isinstance(i, str) or i == seed for i in targets) or len(targets) != len(set(targets))):
            raise ServiceError(400, "請選擇一個範例框和 1 至 12 張其他影像。")
        path, detail, size = self._read(manifest, seed)
        shapes = detail["annotation"]["shapes"]
        if detail["revision"] != body["revision"] or not 0 <= index < len(shapes):
            raise ServiceError(409, "範例已變更，請重新載入。")
        seed_shape = shapes[index]
        if seed_shape.get("shape_type") != "rectangle" or not str(seed_shape.get("label") or "").strip():
            raise ServiceError(400, "請選擇一個有類別的矩形框。")
        box = quality_checks.rectangle(seed_shape, size, index)
        source = _load(path)
        provider = _Provider(method) if method != "template" else None
        if method == "dino":
            space, reference = provider.predict(SamImage.resolve(self.service, manifest, seed))
        rows, skipped = [], []
        for target in targets:
            try:
                path, current, target_size = self._read(manifest, target, target=True)
                image = _load(path)
                if method != "yolo":
                    coords, score, engine = _template(source, box.bounds, size, image, target_size)
                if provider:
                    output = provider.predict(SamImage.resolve(self.service, manifest, target))
                    if method == "dino":
                        identity, vector = output
                        if space != identity or len(reference) != len(vector):
                            raise ServiceError(409, "向量模型已變更，請重新搜尋。")
                        score = max(0, min(1, math.fsum(a*b for a,b in zip(reference, vector))))
                        engine = "DINOv2 整圖相似度 · " + engine + "定位"
                    else:
                        hits = [h for h in output if h["label"].casefold() == box.label.casefold()]
                        if not hits:
                            raise ServiceError(422, "YOLO 未找到同名類別。")
                        best = max(hits, key=lambda h: h["score"])
                        x, y, r, b = best["xyxy"]
                        coords = (math.floor(x), math.floor(y), math.ceil(r), math.ceil(b))
                        score, engine = best["score"], "YOLO 同類偵測信心度"
                x, y, r, b = coords
                if not (0 <= x < r <= target_size[0] and 0 <= y < b <= target_size[1]):
                    raise ServiceError(422, "候選範圍不在原圖內。")
                if self.service._item_revisions(manifest, target, path)[1] != current["revision"]:
                    raise ServiceError(409, "搜尋期間影像已變更。")
                shape = dict(label=box.label, shape_type="rectangle", points=[[x,y],[r,b]], flags={})
                row = _Candidate(manifest, seed, detail["revision"], target, current["revision"],
                                 current["work_revision"], shape, time.monotonic() + 900)
                rows.append(dict(id=self._store(row), item_id=target, score=score, engine=engine,
                                 thumbnail=_preview(image, target_size, shape)))
            except ServiceError as exc:
                if exc.status in (403, 503):
                    raise
                skipped.append(dict(item_id=target, reason=exc.message))
            except (ValueError, OSError, Image.DecompressionBombError):
                skipped.append(dict(item_id=target, reason="讀取影像失敗。"))
        return {"rows": sorted(rows, key=lambda row: -row["score"]), "skipped": skipped}

    def _recheck(self, row):
        _, seed, _ = self._read(row.manifest, row.seed)
        path, current, size = self._read(row.manifest, row.target, target=True)
        if (row.seed_revision != seed["revision"] or row.revision != current["revision"]
                or row.work_revision != current["work_revision"]):
            raise ServiceError(409, "範例、影像或判定已變更，請重新搜尋。")
        return path, current, size

    def refine(self, manifest, body):
        row = self._lookup(manifest, body.get("id"))
        if row.shape["shape_type"] != "rectangle":
            raise ServiceError(409, "請用原始矩形產生遮罩。")
        path, _, size = self._recheck(row)
        a, b = row.shape["points"]
        result = self.sam.propose(manifest, row.target, dict(request_id=uuid4().hex, points=[],
                                                           roi_xyxy=a + b, revision=row.revision))
        shape = mask_codec.mask_patch_to_labelme(result["mask_patch"], *size, shape={"label": row.shape["label"], "flags": {}})
        if len(shape["mask"]) > 5 * 1024 * 1024:
            raise ServiceError(413, "遮罩過大，請改用單張編修。")
        updated = replace(row, shape=shape)
        return {"id": self._store(updated), "thumbnail": _preview(_load(path), size, shape), "provider": result["provider"]}

    def apply(self, manifest, body):
        ids = body.get("ids")
        if (body.get("confirmed") is not True or not isinstance(ids, list) or not 1 <= len(ids) <= 12
                or any(not isinstance(key, str) for key in ids) or len(set(ids)) != len(ids)):
            raise ServiceError(400, "請先確認選取的候選。")
        rows = [self._lookup(manifest, key) for key in ids]
        if len({r.target for r in rows}) != len(rows) or len({(r.seed, r.seed_revision) for r in rows}) != 1:
            raise ServiceError(400, "不能重複選取同一張圖或混用範例。")
        saved, skipped = [], []
        for key, row in zip(ids, rows):
            try:
                with self.service._annotation_lock:
                    _, current, size = self._recheck(row)
                    doc = dict(current["annotation"], imageWidth=size[0], imageHeight=size[1], shapes=[row.shape])
                    self.service.save_annotation(manifest, row.target, doc, expected_revision=row.revision)
                saved.append(row.target)
                with self._lock:
                    self._candidates.pop(key, None)
            except ServiceError as exc:
                skipped.append(dict(item_id=row.target, reason=exc.message))
            except OSError:
                skipped.append(dict(item_id=row.target, reason="寫入失敗，請檢查磁碟與權限。"))
        return {"saved": saved, "skipped": skipped}
