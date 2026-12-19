"""NativeApp's local evaluation MobileSAM box-only capability."""

from __future__ import annotations

import base64
import math
import os
import re
import time
import zlib
from pathlib import PurePosixPath
from threading import Event
from urllib.parse import urlsplit

from PIL import Image

from .inline_sam import Prompt, SamImage
from .mask_codec import _encode_png
from .service import ServiceError


_CAPABILITY = "vision.mask.propose"
_APP_ID = "mobilesam-provider"
# Pinned by mobilesam-provider/mobile-sam-provenance.json for this model set.
CHECKPOINT = "6dbb90523a35330fedd7f1d3dfc66f995213d81b29a5ca8108dbcdd4e37d6c2f"
_SELECTION = {"capability_id": _CAPABILITY, "operation_id": "mobilesam.propose_by_box",
              "contract_version": "1.0.0", "provider_app_id": _APP_ID, "mode": "compute",
              "provider_model_set_id": "mobilesam-local-eval-v1"}
_BITS = tuple(bytes(255 if i & (1 << bit) else 0 for bit in range(8)) for i in range(256))


def decode_output(output: dict, size: tuple[int, int]) -> dict:
    """Packed bits run across row boundaries. Only the last byte may have padding."""
    width, height = size
    try:
        if not isinstance(output, dict) or output.get("checkpoint_sha256") != CHECKPOINT:
            raise ValueError
        if any(type(output.get(k)) is not int for k in ("width", "height")) or (
                output["width"], output["height"]) != size or min(size) < 1 or max(size) > 2048:
            raise ValueError
        score = output.get("score")
        if type(score) not in (int, float) or not 0 <= score <= 1 or not math.isfinite(score):
            raise ValueError
        encoded = output.get("mask_base64")
        if (output.get("mask_encoding") != "row-major-packbits-little-zlib-base64-v1"
                or not isinstance(encoded, str) or len(encoded) > 1_048_576):
            raise ValueError
        count = width * height
        expected = (count + 7) // 8
        stream = zlib.decompressobj()
        packed = stream.decompress(base64.b64decode(encoded, validate=True), expected + 1)
        if (len(packed) != expected or not stream.eof or stream.unused_data or stream.unconsumed_tail
                or (count % 8 and packed[-1] >> (count % 8)) or not any(packed)):
            raise ValueError
    except (ValueError, zlib.error) as exc:
        raise ServiceError(502, "框提示模型識別、尺寸、分數或遮罩資料無效，請重新提示。") from exc
    pixels = bytearray()
    for value in packed:
        pixels.extend(_BITS[value])
    image = Image.frombytes("L", size, bytes(pixels[:count]))
    x, y, right, bottom = image.getbbox()
    return {"provider": _APP_ID, "score": score, "mask_patch": {
        "x": x, "y": y, "width": right - x, "height": bottom - y,
        "png_base64": _encode_png(image.crop((x, y, right, bottom))),
    }}


class BoxProvider:
    supports_points = supports_mask = supports_orientation = False
    timeout = 90.0

    def __init__(self, client, *, local_evaluation: bool = False):
        self.client = client
        self.local_evaluation = local_evaluation

    @classmethod
    def managed(cls):
        if os.environ.get("NATIVEAPP_DEV") != "1" or not all(os.environ.get(key) for key in (
                "NATIVEAPP_APP_ID", "NATIVEAPP_INSTANCE_ID", "NATIVEAPP_INSTANCE_TOKEN")):
            return None
        try:
            api = urlsplit(os.environ.get("NATIVEAPP_API", ""))
            if (api.scheme != "http" or api.hostname not in ("127.0.0.1", "localhost", "::1") or api.username
                    or api.password or api.query or api.fragment or api.path.rstrip("/")):
                return None
            from nativeapp_sdk.client import NativeAppClient
            # The SDK's default invoke timeout exceeds the proposal deadline.
            class LocalClient(NativeAppClient):
                def _capability_request(self, *args, **kwargs):
                    kwargs["timeout"] = min(kwargs.get("timeout", 5), 5)
                    return super()._capability_request(*args, **kwargs)

            client = LocalClient()
            if not all(callable(getattr(client, name, None)) for name in (
                    "resolve_capability", "invoke_capability", "capability_job", "cancel_capability_job", "_capability_request")):
                return None
            return cls(client, local_evaluation=True)
        except (ImportError, TypeError, ValueError):
            return None

    def _resolve(self, image: SamImage):
        relative = PurePosixPath(image.relative_path)
        if (not self.local_evaluation or not re.fullmatch(r"hostgrant_[0-9a-f]{32}", image.grant_id)
                or not relative.parts or relative.is_absolute() or ".." in relative.parts or "\\" in image.relative_path):
            raise ServiceError(403, "框提示需要 NativeApp 本機評估授權及有效的資料夾授權。")
        if (image.media_type not in ("image/png", "image/jpeg") or image.depth != 8
                or image.mode not in ("RGB", "RGBA", "L") or image.orientation != 1 or max(image.size) > 2048):
            raise ServiceError(422, "框提示只支援長邊 2048 內、無旋轉的 8 位元 PNG 或 JPEG。")
        try:
            selection = self.client.resolve_capability(_CAPABILITY, provider_app_id=_APP_ID, contract_range="==1.0.0")
        except Exception as exc:
            raise ServiceError(503, "無法取得 NativeApp 框提示模型或授權。") from exc
        if not isinstance(selection, dict) or any(selection.get(k) != v for k, v in _SELECTION.items()):
            raise ServiceError(503, "NativeApp 框提示模型或合約版本不符。")
        return selection

    def unavailable(self, image: SamImage) -> str:
        try:
            self._resolve(image)
            return ""
        except ServiceError as exc:
            return exc.message

    def propose(self, image: SamImage, prompt: Prompt, *, cancelled: Event | None = None, seed=None) -> dict:
        if not prompt.roi or prompt.points or seed is not None or prompt.seed_shape_index is not None:
            raise ServiceError(400, "此模型僅支援框提示。")
        selection = self._resolve(image)
        stop = cancelled or Event()
        if stop.is_set():
            raise ServiceError(409, "框提示已取消。")
        deadline = time.monotonic() + self.timeout
        active = None
        try:
            job = self.client.invoke_capability(
                _CAPABILITY, {"roi_xyxy": list(prompt.roi)}, provider_app_id=_APP_ID,
                resolved_selection=selection, contract_range="==1.0.0",
                assets=[{"grant_id": image.grant_id, "relative_path": image.relative_path, "media_type": image.media_type}],
            )
            active = job["job_id"]
            while job["status"] in {"queued", "running", "cancel_requested"}:
                remaining = deadline - time.monotonic()
                if stop.wait(min(.1, max(0, remaining))):
                    raise ServiceError(409, "框提示已取消。")
                if time.monotonic() >= deadline:
                    raise ServiceError(504, "框提示逾時，請重新提示。")
                job = self.client.capability_job(active)
                if job["job_id"] != active:
                    raise ServiceError(502, "框提示回應與工作不符。")
            active = None
            if stop.is_set():
                raise ServiceError(409, "框提示已取消。")
            if time.monotonic() >= deadline:
                raise ServiceError(504, "框提示逾時，請重新提示。")
            if job.get("status") != "succeeded":
                raise ServiceError(502, "框提示未成功，請重試或手動修整。")
            return decode_output(job.get("output"), image.size)
        except ServiceError:
            raise
        except Exception as exc:
            raise ServiceError(502, "無法取得框提示結果，請重試。") from exc
        finally:
            if active:
                try:
                    self.client.cancel_capability_job(active)
                except Exception:
                    pass  # The response is discarded even when the host has already stopped.

    def release(self):
        # The host owns the model. Cancellation is scoped to the in-flight job.
        pass
