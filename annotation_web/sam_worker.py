"""Optional SegVision worker. Only the child imports the model and its runtime."""

from __future__ import annotations

import base64
import io
import json
import math
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path
from uuid import uuid4

from PIL import Image, ImageOps


class PointSession:
    """One encoding and one valid prompt prefix. Never reuse removed points' logits."""

    def __init__(self, backend):
        self.backend = backend
        self.encoded = self.revision = self.previous = None
        self.points = []
        self.roi = None

    def release(self):
        encoded = self.encoded
        self.encoded = self.revision = self.previous = self.roi = None
        self.points = []
        if encoded is not None:
            self.backend.release(encoded)

    def run(self, image, revision, roi, points, seed=None):
        if seed is not None and (not self.backend.supports_mask or seed.size != image.size):
            raise ValueError("unsupported mask prompt")
        if revision != self.revision:
            self.release()
            self.encoded = self.backend.encode(image, revision)
            self.revision = revision
        box = tuple(roi or (0, 0, *image.size))
        previous = None
        if seed is not None:
            previous = self.backend.mask_prompt_from_binary(self.encoded, seed)
        elif self.roi == box and len(points) > len(self.points) and points[:len(self.points)] == self.points:
            previous = self.previous
        valid = []
        for mask, score, state in self.backend.decode(self.encoded, box, points, previous):
            if (mask.size == image.size and mask.mode == "L" and mask.getbbox() and math.isfinite(score)
                    and all(bool(mask.getpixel((x, y))) == (kind == "fg") for x, y, kind in points)):
                valid.append((mask, score, state))
        if not valid:
            raise ValueError("POINT_CONSTRAINT_VIOLATION" if points else "EMPTY_MASK")
        mask, score, state = max(valid, key=lambda row: row[1])
        self.previous, self.points, self.roi = state, list(points), box
        return mask, score


class SegVisionBackend:
    def __init__(self):
        from segvision.application.backend import default_backend
        self.model, setup = default_backend(prefer_real=True)
        caps = self.model.capabilities
        if (setup.get("name") != "mobilesam" or setup.get("approved") is not True or
                setup.get("setup_state") != "ready" or not caps.supports_box_prompt or not caps.supports_point_prompt
                or not caps.model or caps.model.backend_name != "mobile_sam_torch_cpu"):
            raise ValueError("unsupported")
        self.supports_mask = caps.supports_mask_prompt and callable(getattr(self.model, "mask_prompt_from_binary", None))
        self.identity = caps.model.to_dict()

    def encode(self, image, revision):
        import numpy as np
        return self.model.encode(np.asarray(image.convert("RGB")), session_id=uuid4().hex,
                                 revision=1, crop_fingerprint=revision)

    def mask_prompt_from_binary(self, encoded, seed):
        import numpy as np
        return self.model.mask_prompt_from_binary(encoded, np.asarray(seed) > 0)

    def decode(self, encoded, roi, points, previous):
        from segvision.core.types import PromptBundle, PromptPoint
        prompt = PromptBundle(roi, tuple(PromptPoint(x, y, int(kind == "fg")) for x, y, kind in points), previous)
        for raw in self.model.decode(encoded, prompt, multimask_count=3 if points else 1):
            yield Image.fromarray(raw.mask).convert("L"), float(raw.quality), raw.mask_state

    def release(self, encoded):
        self.model.release(encoded)


def _infer(session, data):
    with Image.open(data["image"]) as raw:
        image = ImageOps.exif_transpose(raw) if raw.format == "JPEG" else raw
        seed = None
        if patch := data.get("seed"):
            seed = Image.new("L", image.size)
            with Image.open(io.BytesIO(base64.b64decode(patch["png_base64"], validate=True))) as tile:
                seed.paste(tile, (patch["x"], patch["y"]))
        mask, score = session.run(image, data["revision"], data["roi"], data["points"], seed)
    x, y, right, bottom = mask.getbbox()
    png = io.BytesIO()
    mask.crop((x, y, right, bottom)).save(png, "PNG")
    return {"mask_patch": {"x": x, "y": y, "width": right - x, "height": bottom - y,
                           "png_base64": base64.b64encode(png.getvalue()).decode("ascii")},
            "score": score, "provider": session.backend.identity["model_version"]}


def _main():
    # Keep incidental model logs out of the JSON pipe.
    output, sys.stdout = sys.stdout, sys.stderr
    if source := os.environ.get("ANNOTATION_SEGVISION_SRC"):
        sys.path.insert(0, source)
    try:
        backend = SegVisionBackend()
    except Exception:
        print(json.dumps({"error": "unsupported"}), file=output, flush=True)
        return
    session = PointSession(backend)
    print(json.dumps({"model": backend.identity, "mask": backend.supports_mask}), file=output, flush=True)
    try:
        for line in sys.stdin:
            try:
                result = _infer(session, json.loads(line))
            except Exception as exc:
                code = "POINT_CONSTRAINT_VIOLATION" if "POINT_CONSTRAINT_VIOLATION" in str(exc) else "inference_failed"
                result = {"error": code}
            print(json.dumps(result, allow_nan=False), file=output, flush=True)
    finally:
        session.release()


if __name__ == "__main__":
    _main()
else:
    from .mask_codec import decode_mask_patch
    from .service import ServiceError


class SamWorker:
    """Isolated process selected by trusted launch configuration, never by HTTP input."""

    supports_points = supports_orientation = True
    supports_mask = False
    timeout = 90.0

    def __init__(self, executable, config):
        self.executable = executable
        self.config = config
        self.child = None
        self.identity = None
        self.lock = threading.RLock()

    @classmethod
    def configured(cls):
        config = os.environ.get("SEGVISION_MOBILESAM_CONFIG")
        if not config:
            return None
        return cls(os.environ.get("ANNOTATION_SEGVISION_PYTHON", sys.executable), config)

    def _receive(self, child, payload, stop):
        responses = queue.Queue(maxsize=1)

        def exchange():
            try:
                if payload is not None:
                    child.stdin.write(json.dumps(payload).encode() + b"\n")
                    child.stdin.flush()
                response = json.loads(child.stdout.readline(128 * 1024 * 1024))
            except (OSError, ValueError):
                response = None
            responses.put(response)

        threading.Thread(target=exchange, daemon=True).start()
        deadline = time.monotonic() + self.timeout
        while time.monotonic() < deadline and not stop.is_set():
            try:
                reply = responses.get(timeout=.05)
            except queue.Empty:
                continue
            if not isinstance(reply, dict):
                self.release()
                raise ServiceError(502, "互動模型已停止，請重新提示。")
            if not stop.is_set():
                return reply
        # A peer stuck reading a large seed can hold the stdin writer lock.
        # Stop the child before closing the buffered pipe on timeout.
        if child.poll() is None:
            child.kill()
        self.release()
        if stop.is_set():
            raise ServiceError(409, "點提示已取消。")
        raise ServiceError(504, "互動模型逾時，請重試。")

    def _start(self, stop):
        if self.child is not None and self.child.poll() is None:
            return
        self.release()
        if not Path(self.config).is_file() or not Path(self.executable).is_absolute():
            raise ServiceError(503, "缺少已授權的 SegVision 模型設定或執行環境。")
        env = {k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR", "ANNOTATION_SEGVISION_SRC",
               "SEGVISION_MOBILESAM_LOCK", "SEGVISION_MOBILESAM_PACKAGE_PROVENANCE") if k in os.environ}
        env.update(SEGVISION_MOBILESAM_CONFIG=self.config, CUDA_VISIBLE_DEVICES="", HF_HUB_OFFLINE="1")
        try:
            self.child = subprocess.Popen([self.executable, "-I", "-B", "-u", str(Path(__file__).resolve())],
                                          env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except OSError as exc:
            raise ServiceError(503, "無法啟動 SegVision 模型環境。") from exc
        setup = self._receive(self.child, None, stop)
        if not setup.get("model"):
            self.release()
            raise ServiceError(503, "SegVision 缺少可用的 MobileSAM 權重、套件或評估授權。")
        self.identity = setup["model"]
        self.supports_mask = setup.get("mask") is True

    def unavailable(self, image):
        if image.size[0] * image.size[1] > 64 * 1024 * 1024:
            return "互動模型輸入超過 64 Mi 像素。"
        try:
            with self.lock:
                self._start(threading.Event())
            return ""
        except ServiceError as exc:
            return exc.message

    def propose(self, image, prompt, *, cancelled=None, seed=None):
        stop = cancelled or threading.Event()
        with self.lock:
            self._start(stop)
            if seed is not None:
                if not self.supports_mask:
                    raise ServiceError(422, "此後端無法使用已儲存的遮罩。")
                decode_mask_patch(seed, *image.size)
            result = self._receive(self.child, dict(image=str(image.path), revision=prompt.revision,
                                                    roi=prompt.roi, points=prompt.points, seed=seed), stop)
            if result.get("error") == "POINT_CONSTRAINT_VIOLATION":
                raise ServiceError(422, "POINT_CONSTRAINT_VIOLATION，請移除最近一點並重試。")
            if result.get("error"):
                raise ServiceError(502, "無法產生有效遮罩，請移除最近一點或重新提示。")
            return result

    def release(self):
        with self.lock:
            child, self.child = self.child, None
            self.identity = None
            self.supports_mask = False
            if child is not None:
                try:
                    child.stdin.close()
                    child.wait(timeout=.5)
                except (subprocess.TimeoutExpired, OSError):
                    child.kill()
                    child.wait(timeout=2)
                finally:
                    child.stdout.close()
