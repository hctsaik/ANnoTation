from __future__ import annotations

import importlib
import json
import math
import os
import pickle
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
from typing import Any, Literal

from PIL import Image


MAX_PREVIEW_ITEMS = 100
MAX_PREVIEW_BYTES = 4 * 1024 * 1024
PREVIEW_TTL_SECONDS = 15 * 60
MAX_SAVED_PREVIEWS = 12
_MAX_PROVIDER_OUTPUT = 512 * 1024
_PYTHON_TIMEOUT_SECONDS = 60
_PYTHON_NAME = re.compile(r"python(?:[0-9]+(?:\.[0-9]+)?)?(?:\.exe)?", re.IGNORECASE)
_MISSING_MODULE = re.compile(r"^ModuleNotFoundError: No module named ['\"]([A-Za-z_][\w.]{0,127})['\"]\r?$", re.MULTILINE)
PredictionTask = Literal["detection", "classification"]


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
    classification: dict[str, Any] | None = None
    previous_classification: str = ""
    overwrites_approved: bool = False

    def labels(self) -> list[str]:
        if self.classification is not None:
            return [self.classification["label"]]
        return [shape["label"] for shape in self.predictions]

    def public(self) -> dict[str, Any]:
        return {
            "item_id": self.item_id,
            "name": self.name,
            "status": self.status,
            "predictions": self.predictions,
            **({"message": self.message} if self.message else {}),
            **({"classification": self.classification} if self.classification is not None else {}),
            **({"previous_classification": self.previous_classification} if self.previous_classification else {}),
            **({"overwrites_approved": True} if self.overwrites_approved else {}),
        }


@dataclass(slots=True)
class ModelPreview:
    manifest_id: str
    provider: str
    model_name: str
    existing: str
    expires: float
    items: dict[str, PreviewItem]
    task: PredictionTask = "detection"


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


def predict_with_python(script: Path, interpreter: str, image: Path, task: PredictionTask = "detection") -> Any:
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
            key = "classification" if task == "classification" else "predictions"
            if not isinstance(value, dict) or key not in value:
                if task == "classification":
                    raise PrelabelError("Python 分類腳本需回傳 classification 物件，內含 label 和 score。")
                raise PrelabelError("Python 腳本需回傳含有 predictions 陣列的 JSON 物件。")
            return value[key]


def yolo_predictor(model_path: Path, confidence: float, task: PredictionTask = "detection") -> Callable[[Path], Any]:
    model = None

    def predict(image: Path) -> Any:
        nonlocal model
        if model is None:
            try:
                constructor = importlib.import_module("ultralytics").YOLO
                model = (constructor(str(model_path), task="classify") if task == "classification"
                         else constructor(str(model_path)))
            except ModuleNotFoundError as exc:
                raise PrelabelError("未安裝 YOLO 推論所需的套件，請依 README 安裝選用的 AI 依賴。") from exc
            except Exception as exc:
                raise PrelabelError("無法載入 YOLO 模型。請確認檔案完整且格式受支援。") from exc

        prediction = model(str(image), conf=confidence, verbose=False)[0]
        if task == "classification":
            probabilities = getattr(prediction, "probs", None)
            if probabilities is None:
                raise PrelabelError("這個 YOLO 模型沒有影像分類結果。請選擇分類模型，或切回框選與分割。")
            class_id = int(probabilities.top1)
            names = model.names
            label = names.get(class_id, class_id) if isinstance(names, dict) else names[class_id]
            return {"label": str(label), "score": float(probabilities.top1conf)}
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


def _class_names(value: Any) -> list[str]:
    if isinstance(value, dict):
        try:
            value = [value[str(index)] if str(index) in value else value[index] for index in range(len(value))]
        except KeyError as exc:
            raise PrelabelError("模型類別索引必須從 0 開始且連續。") from exc
    if not isinstance(value, (list, tuple)) or not value or not all(
        isinstance(label, str) and label.strip() and len(label.strip()) <= 128 for label in value
    ):
        raise PrelabelError("模型類別名稱需為非空的文字陣列。")
    return [label.strip() for label in value]


def _nearby_class_names(model_path: Path) -> list[str]:
    for suffix in (".json", ".txt"):
        labels_path = model_path.with_suffix(suffix)
        if not labels_path.is_file():
            continue
        try:
            if labels_path.stat().st_size > _MAX_PROVIDER_OUTPUT:
                raise ValueError
            contents = labels_path.read_text(encoding="utf-8-sig")
            value = json.loads(contents) if suffix == ".json" else [line for line in contents.splitlines() if line.strip()]
            return _class_names(value)
        except (OSError, ValueError) as exc:
            raise PrelabelError("無法讀取與模型同名的分類標籤檔。請檢查 UTF-8 編碼與格式。") from exc
    return []


def _load_resnet_checkpoint(torch: Any, networks: Any, model_path: Path) -> Any:
    try:
        return torch.load(str(model_path), map_location="cpu", weights_only=True)
    except pickle.UnpicklingError:
        # Module 016 also accepted torchvision's serialized ResNet50 model.
        nn = torch.nn
        classes = [
            set, networks.resnet.ResNet, networks.resnet.Bottleneck, nn.Conv2d,
            nn.BatchNorm2d, nn.ReLU, nn.MaxPool2d, nn.Sequential,
            nn.AdaptiveAvgPool2d, nn.Linear,
        ]
        with torch.serialization.safe_globals(classes):
            return torch.load(str(model_path), map_location="cpu", weights_only=True)


def torch_classifier(model_path: Path) -> Callable[[Path], dict[str, Any]]:
    """Load a trusted TorchScript classifier or a torchvision ResNet50 checkpoint."""
    model = transform = torch = None
    labels: list[str] = []

    def predict(image: Path) -> dict[str, Any]:
        nonlocal model, transform, torch, labels
        if model is None:
            try:
                torch = importlib.import_module("torch")
                transforms = importlib.import_module("torchvision.transforms")
            except (ImportError, RuntimeError) as exc:
                raise PrelabelError("缺少相容的 PyTorch 和 torchvision。請安裝選用的 AI 依賴後重新啟動。") from exc

            labels = _nearby_class_names(model_path)
            extras = {"class_names.json": ""}
            try:
                loaded = torch.jit.load(str(model_path), map_location="cpu", _extra_files=extras)
            except (OSError, RuntimeError, ValueError):
                try:
                    networks = importlib.import_module("torchvision.models")
                    checkpoint = _load_resnet_checkpoint(torch, networks, model_path)
                    if type(checkpoint) is networks.resnet.ResNet:
                        checkpoint = checkpoint.state_dict()
                    if not isinstance(checkpoint, dict):
                        raise ValueError
                    configured_labels = checkpoint.get("class_names", checkpoint.get("labels"))
                    if not labels and configured_labels is not None:
                        labels = _class_names(configured_labels)
                    weights = next((checkpoint[key] for key in ("state_dict", "model_state_dict", "model") if key in checkpoint), checkpoint)
                    if type(weights) is networks.resnet.ResNet:
                        weights = weights.state_dict()
                    if not isinstance(weights, dict) or "fc.weight" not in weights:
                        raise ValueError
                    classes = int(weights["fc.weight"].shape[0])
                    if classes < 1 or classes > 10000:
                        raise ValueError
                    loaded = networks.resnet50(weights=None, num_classes=classes)
                    loaded.load_state_dict(weights, strict=True)
                except Exception as exc:
                    raise PrelabelError("無法載入 PyTorch 分類模型。請使用 TorchScript 或 torchvision ResNet50 模型檔；其他模型可透過自訂 Python 接入。") from exc
            else:
                if not labels and extras["class_names.json"]:
                    try:
                        labels = _class_names(json.loads(extras["class_names.json"]))
                    except (UnicodeError, ValueError) as exc:
                        raise PrelabelError("TorchScript 內嵌的 class_names.json 格式無效。") from exc
            transform = transforms.Compose([
                transforms.Resize(256), transforms.CenterCrop(224), transforms.ToTensor(),
                transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
            ])
            model = loaded.eval()

        with Image.open(image) as source:
            batch = transform(source.convert("RGB")).unsqueeze(0)
        with torch.inference_mode():
            logits = model(batch)
            if not torch.is_tensor(logits) or logits.ndim not in (1, 2) or (
                logits.ndim == 2 and logits.shape[0] != 1
            ) or not 1 <= logits.shape[-1] <= 10000:
                raise PrelabelError("分類模型需為單張影像輸出一組 logits。")
            if labels and len(labels) != logits.shape[-1]:
                raise PrelabelError("分類標籤數量與模型的輸出類別數不符。")
            probability, index = torch.softmax(logits.reshape(-1).float(), dim=0).max(0)
        return {"label": labels[int(index)] if labels else str(int(index)), "score": float(probability)}

    return predict


def validate_classification(value: Any, confidence: float) -> dict[str, Any] | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise PrelabelError("整張分類結果需要 label 和 score。")
    label, score = value.get("label"), value.get("score")
    if (not isinstance(label, str) or not label.strip() or len(label.strip()) > 128 or
            type(score) not in (int, float) or not 0 <= score <= 1):
        raise PrelabelError("整張分類的 label 需為文字，score 需介於 0 和 1。")
    try:
        label.encode("utf-8")
    except UnicodeError as exc:
        raise PrelabelError("整張分類的 label 需為有效的 UTF-8 文字。") from exc
    return {"label": label.strip(), "score": round(score, 4)} if score >= confidence else None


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
