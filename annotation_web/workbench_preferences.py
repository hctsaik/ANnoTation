"""Application-owned UI preferences. Never store folder grants, paths or review decisions."""

import json
import re
import threading
from pathlib import Path

from .service import ServiceError, _atomic_json

_NAMES = {
    "annotation-panel-queue", "annotation-panel-inspector", "annotation-workbench-layout",
    "annotation-save-auto-advance", "annotation-classification-auto-advance", "annotation-review-auto-advance",
    "annotation-export-options", "annotation-workbench-shortcuts", "annotation-workbench-tools",
    "annotation-external-tool-autoscan", "annotation-review-gallery", "annotation-canvas-display",
    "annotation-custom-image-extensions", "annotation-disabled-custom-image-extensions",
    "annotation-model-options", "annotation-imported-models",
}
_SCOPED = re.compile(r"annotation-(?:(?:queue-v1|filters-v1):[A-Za-z0-9_-]{1,128}|studio:[A-Za-z0-9_-]{1,128}:(?:order|recent|enhancement|pipelines))")
_LIMIT = 4 * 1024 * 1024


def _known(key: str) -> bool:
    return key in _NAMES or bool(_SCOPED.fullmatch(key))


def _allowed(key: str, value: str) -> bool:
    if not isinstance(value, str) or len(value) > 48_000:
        return False
    if key == "annotation-imported-models":
        try:
            models = json.loads(value)
        except (ValueError, RecursionError):
            return False
        if not isinstance(models, list) or len(models) > 8:
            return False
        for model in models:
            if (not isinstance(model, dict)
                    or set(model) - {"provider", "task", "name", "source", "confidence", "iou", "floor"}
                    or model.get("provider") not in ("yolo", "classifier")
                    or model.get("task") not in (None, "detection", "classification")
                    or not isinstance(model.get("name"), str)
                    or not re.fullmatch(r"[^\\/\x00-\x1f]{1,255}", model["name"])
                    or not isinstance(model.get("source"), str)
                    or not re.fullmatch(r"local-model:[a-f0-9]{64}\.(?:pt|pth|onnx|engine)", model["source"])
                    or any(type(model[k]) not in (int, float) or not 0 <= model[k] <= 1
                           for k in ("confidence", "iou", "floor") if k in model)):
                return False
    return True


class WorkbenchPreferences:
    def __init__(self, data_dir: Path):
        self._path = data_dir / "workbench-preferences-v1.json"
        self._lock = threading.Lock()

    def read(self) -> dict[str, str]:
        try:
            if self._path.is_symlink() or self._path.stat().st_size > _LIMIT:
                raise ValueError()
            saved = json.loads(self._path.read_text(encoding="utf-8"))
            if not isinstance(saved, dict):
                raise ValueError()
            return {k: v for k, v in saved.items() if _known(k) and _allowed(k, v)}
        except FileNotFoundError:
            return {}
        except (ValueError, OSError, RecursionError) as exc:
            raise ServiceError(409, "無法讀取本機工作台偏好，請檢查設定檔與權限。") from exc

    def update(self, changes: dict) -> dict:
        if len(changes) > 128 or any(not _known(k) or (v is not None and not _allowed(k, v))
                                     for k, v in changes.items()):
            raise ServiceError(400, "不支援的工作台偏好設定。")
        with self._lock:
            saved = self.read()
            for key, value in changes.items():
                if value is None:
                    saved.pop(key, None)
                else:
                    saved[key] = value
            if len(json.dumps(saved, ensure_ascii=False, indent=2).encode("utf-8")) + 1 > _LIMIT:
                raise ServiceError(413, "工作台偏好過多，請刪除不常用的篩選組合。")
            try:
                _atomic_json(self._path, saved)
            except OSError as exc:
                raise ServiceError(409, "無法儲存本機工作台偏好，請檢查磁碟空間與權限。") from exc
        return {"saved": True}
