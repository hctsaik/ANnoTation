from __future__ import annotations

import importlib
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any


MAX_PREVIEW_ITEMS = 100
MAX_PREVIEW_BYTES = 4 * 1024 * 1024
PREVIEW_TTL_SECONDS = 15 * 60
MAX_SAVED_PREVIEWS = 12
_MAX_PROVIDER_OUTPUT = 512 * 1024
_PYTHON_TIMEOUT_SECONDS = 60
_PYTHON_NAME = re.compile(r"python(?:[0-9]+(?:\.[0-9]+)?)?(?:\.exe)?", re.IGNORECASE)
_MISSING_MODULE = re.compile(r"^ModuleNotFoundError: No module named ['\"]([A-Za-z_][\w.]{0,127})['\"]\r?$", re.MULTILINE)


class PrelabelError(ValueError):
    """A prediction failure with an explanation suitable for the UI."""


@dataclass(frozen=True, slots=True)
class ImageRevision:
    image_path: Path
    image_stat: tuple[int, int, int, int]
    annotation_digest: str | None
    review_digest: str | None


@dataclass(slots=True)
class PreviewItem:
    item_id: str
    name: str
    status: str
    predictions: list[dict[str, Any]]
    message: str = ""
    revision: ImageRevision | None = None

    def public(self) -> dict[str, Any]:
        return {
            "item_id": self.item_id,
            "name": self.name,
            "status": self.status,
            "predictions": self.predictions,
            **({"message": self.message} if self.message else {}),
        }


@dataclass(slots=True)
class ModelPreview:
    manifest_id: str
    provider: str
    model_name: str
    existing: str
    expires: float
    items: dict[str, PreviewItem]


def python_interpreter(value: str) -> str:
    if not value:
        if not getattr(sys, "frozen", False) and sys.executable:
            return sys.executable
        found = shutil.which("python3") or shutil.which("python")
        if found:
            return found
        raise PrelabelError("找不到 Python。請安裝 Python，或指定模型環境中的 Python 執行檔。")

    # Keep the venv's own launcher path; resolving symlinks can switch interpreters.
    path = Path(os.path.abspath(os.path.expanduser(value)))
    if not _PYTHON_NAME.fullmatch(path.name) or not path.is_file():
        raise PrelabelError("請指定有效的 Python 執行檔，例如 .venv/bin/python。")
    return str(path)


def _stop_script(process: subprocess.Popen[bytes]) -> None:
    try:
        if os.name == "nt":
            process.kill()
        else:
            os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def predict_with_python(script: Path, interpreter: str, image: Path) -> Any:
    # Give the script a disposable image copy to protect the source from accidental writes.
    with tempfile.TemporaryDirectory(prefix="annotation-predict-") as temp_dir:
        copy = Path(temp_dir) / image.name
        shutil.copyfile(image, copy)
        with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as diagnostics:
            try:
                process = subprocess.Popen(
                    [interpreter, "-E", "-X", "utf8", str(script), "--image", str(copy)],
                    cwd=script.parent,
                    stdin=subprocess.DEVNULL,
                    stdout=output,
                    stderr=diagnostics,
                    shell=False,
                    start_new_session=os.name != "nt",
                )
            except OSError as exc:
                raise PrelabelError("無法啟動 Python。請檢查所選直譯器與執行權限。") from exc

            deadline = time.monotonic() + _PYTHON_TIMEOUT_SECONDS
            with process:
                try:
                    while True:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise PrelabelError(f"Python 腳本逾時（{_PYTHON_TIMEOUT_SECONDS} 秒）。")
                        if os.fstat(output.fileno()).st_size > _MAX_PROVIDER_OUTPUT:
                            raise PrelabelError("Python 腳本輸出過大。請減少預測數量或移除標準輸出的日誌。")
                        if os.fstat(diagnostics.fileno()).st_size > _MAX_PROVIDER_OUTPUT:
                            raise PrelabelError("Python 腳本日誌過大。請減少寫到 stderr 的內容。")
                        try:
                            result = process.wait(timeout=min(remaining, 0.1))
                        except subprocess.TimeoutExpired:
                            continue
                        break
                except BaseException:
                    _stop_script(process)
                    raise
            if os.fstat(diagnostics.fileno()).st_size > _MAX_PROVIDER_OUTPUT:
                raise PrelabelError("Python 腳本日誌過大。請減少寫到 stderr 的內容。")
            if result:
                diagnostics.seek(max(0, os.fstat(diagnostics.fileno()).st_size - 4096))
                missing = _MISSING_MODULE.search(diagnostics.read(4096).decode("utf-8", errors="replace"))
                if missing:
                    raise PrelabelError(f"目前的 Python 找不到「{missing.group(1)}」。請選擇已安裝模型套件的虛擬環境。")
                raise PrelabelError(f"Python 腳本結束碼為 {result}。請在終端機確認依賴與腳本參數。")

            output.seek(0)
            encoded = output.read(_MAX_PROVIDER_OUTPUT + 1)
            if len(encoded) > _MAX_PROVIDER_OUTPUT:
                raise PrelabelError("Python 腳本輸出過大。請減少預測數量或移除標準輸出的日誌。")
            try:
                value = json.loads(encoded)
            except (UnicodeError, ValueError, RecursionError) as exc:
                raise PrelabelError("Python 腳本需只在標準輸出回傳 UTF-8 JSON。") from exc
            if not isinstance(value, dict) or "predictions" not in value:
                raise PrelabelError("Python 腳本需回傳含有 predictions 陣列的 JSON 物件。")
            return value["predictions"]


def yolo_predictor(model_path: Path, confidence: float) -> Callable[[Path], list[dict[str, Any]]]:
    model = None

    def predict(image: Path) -> list[dict[str, Any]]:
        nonlocal model
        if model is None:
            try:
                model = importlib.import_module("ultralytics").YOLO(str(model_path))
            except ModuleNotFoundError as exc:
                raise PrelabelError("未安裝 YOLO 推論所需的套件，請依 README 安裝選用的 AI 依賴。") from exc
            except Exception as exc:
                raise PrelabelError("無法載入 YOLO 模型。請確認檔案完整且格式受支援。") from exc

        prediction = model(str(image), conf=confidence, verbose=False)[0]
        boxes = prediction.boxes
        if boxes is None:
            raise PrelabelError("這個 YOLO 模型未回傳偵測框。請選擇偵測或分割模型。")
        masks = getattr(getattr(prediction, "masks", None), "xy", None)
        shapes = []
        for index, box in enumerate(boxes):
            class_id = int(box.cls[0])
            names = model.names
            label = str(names.get(class_id, class_id) if isinstance(names, dict) else names[class_id])
            if masks is not None and len(masks[index]) >= 3:
                polygon = masks[index]
                if len(polygon) > 256:
                    polygon = polygon[::math.ceil(len(polygon) / 256)]
                points = [[float(x), float(y)] for x, y in polygon]
                shape_type = "polygon"
            else:
                x1, y1, x2, y2 = map(float, box.xyxy[0])
                points = [[x1, y1], [x2, y2]]
                shape_type = "rectangle"
            shapes.append({"label": label, "score": float(box.conf[0]), "points": points, "shape_type": shape_type})
        return shapes

    return predict


def validate_predictions(value: Any, width: int, height: int, confidence: float) -> list[dict[str, Any]]:
    if not isinstance(value, list) or len(value) > 500:
        raise PrelabelError("predictions 必須是最多 500 個項目的陣列。")
    predictions = []
    for index, shape in enumerate(value, start=1):
        try:
            if not isinstance(shape, dict):
                raise ValueError
            label = shape.get("label")
            if not isinstance(label, str) or not label.strip() or len(label.strip()) > 128:
                raise ValueError
            score = shape.get("score")
            if type(score) not in (int, float) or not 0 <= score <= 1:
                raise ValueError
            shape_type = shape.get("shape_type", "rectangle")
            raw_points = shape.get("points")
            if not isinstance(raw_points, list) or not (
                (shape_type == "rectangle" and len(raw_points) == 2)
                or (shape_type == "polygon" and 3 <= len(raw_points) <= 256)
            ):
                raise ValueError
            points = []
            for point in raw_points:
                if not isinstance(point, list) or len(point) != 2:
                    raise ValueError
                x, y = point
                if any(type(coordinate) not in (int, float) for coordinate in point):
                    raise ValueError
                if not (0 <= x <= width and 0 <= y <= height):
                    raise ValueError
                points.append([round(x, 4), round(y, 4)])
            if shape_type == "rectangle" and (points[0][0] >= points[1][0] or points[0][1] >= points[1][1]):
                raise ValueError
            if shape_type == "polygon":
                area = sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(points, points[1:] + points[:1]))
                if not area:
                    raise ValueError
            label.encode("utf-8")
        except (TypeError, ValueError, OverflowError) as exc:
            raise PrelabelError(f"第 {index} 筆預測的標籤、信心度或像素座標無效。") from exc
        if score >= confidence:
            predictions.append({"label": label.strip(), "score": round(score, 4), "points": points, "shape_type": shape_type})
    return predictions
