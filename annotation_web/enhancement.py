"""Versioned, same-geometry display and inference recipes."""
from __future__ import annotations

import hashlib
import json
import re
import math
from decimal import Decimal
from pathlib import PurePosixPath, PureWindowsPath

from PIL import Image, ImageEnhance, ImageFilter, ImageOps

ALGORITHM = "rgb8-v1"
# parameter, minimum, maximum, step, default
OPERATIONS = {
    "brightness": ("offset", -100, 100, 1, 0),
    "contrast": ("factor", 0, 4, 0.1, 1),
    "sharpness": ("factor", 0, 4, 0.1, 1),
    "saturation": ("factor", 0, 4, 0.1, 1),
    "gamma": ("gamma", 0.1, 3, 0.1, 1),
    "gaussian": ("radius", 0, 10, 0.5, 1),
    "clahe": ("clip_limit", 1, 8, 0.5, 2),
    "grayscale": None, "equalize": None, "invert": None, "edges": None,
}


class RecipeError(ValueError):
    """Safe to display to the local user."""


def _step(raw):
    if isinstance(raw, dict) and raw.get("op") == "python":
        if (set(raw) != {"op", "enabled", "params", "extension_id", "digest"}
                or type(raw["enabled"]) is not bool or not isinstance(raw["params"], dict)
                or not isinstance(raw["extension_id"], str) or not isinstance(raw["digest"], str)
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", raw["extension_id"])
                or not re.fullmatch(r"[a-f0-9]{64}", raw["digest"])):
            raise RecipeError("請重新選擇已登錄的影像強化外掛。")
        params = {}
        for key, value in raw["params"].items():
            if (not isinstance(key, str) or not key.isidentifier() or type(value) not in (int, float, bool, str)
                    or (type(value) is float and not math.isfinite(value))
                    or (isinstance(value, str) and (PurePosixPath(value).is_absolute() or PureWindowsPath(value).is_absolute()))):
                raise RecipeError("請檢查外掛參數。")
            params[key] = int(value) if type(value) is float and value.is_integer() else value
        return dict(raw, params=params)
    if not isinstance(raw, dict) or set(raw) != {"op", "params", "enabled"}:
        raise RecipeError("步驟欄位不完整或含不支援的欄位。")
    op, params, enabled = raw["op"], raw["params"], raw["enabled"]
    if not isinstance(op, str) or op not in OPERATIONS:
        raise RecipeError("不支援此運算，請移除後重試。")
    if type(enabled) is not bool or not isinstance(params, dict):
        raise RecipeError("請檢查啟用狀態和參數。")
    rule = OPERATIONS[op]
    result = {"op": op, "enabled": enabled, "params": {}}
    if not rule:
        if params:
            raise RecipeError("此運算不接受參數。")
        return result
    key, low, high, increment, default = rule
    value = params.get(key, default)
    if (params.keys() - {key} or type(value) not in (int, float) or not low <= value <= high
            or Decimal(str(value)) % Decimal(str(increment)) != 0):
        raise RecipeError(f"請將 {key} 設為 {low}～{high}，間隔 {increment}。")
    result["params"][key] = int(value) if value == int(value) else float(value)
    return result


def validate_recipe(raw: dict) -> dict:
    if (not isinstance(raw, dict) or set(raw) != {"schema", "name", "steps"}
            or type(raw["schema"]) is not int or raw["schema"] != 1):
        raise RecipeError("配方格式或版本不正確。")
    name, steps = raw["name"], raw["steps"]
    if (not isinstance(name, str) or not name.strip() or PurePosixPath(name.strip()).is_absolute()
            or PureWindowsPath(name.strip()).is_absolute()):
        raise RecipeError("請填寫配方名稱，不可使用絕對路徑。")
    if not isinstance(steps, list) or len(steps) > 16:
        raise RecipeError("配方最多可設定 16 步。")
    normalized = []
    for number, raw_step in enumerate(steps, 1):
        try:
            normalized.append(_step(raw_step))
        except RecipeError as exc:
            raise RecipeError(f"第 {number} 步：{exc}") from exc
    return {"schema": 1, "name": name.strip(), "steps": normalized}


def recipe_digest(recipe: dict) -> str | None:
    checked = validate_recipe(recipe)
    steps = [s for s in checked["steps"] if s["enabled"]]
    if not steps:
        return None
    data = {"schema": checked["schema"], "algorithm": ALGORITHM, "steps": steps}
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _opencv():
    try:
        import cv2
        import numpy
    except (ImportError, OSError) as exc:
        raise RecipeError("CLAHE 需要 OpenCV 與 NumPy，請安裝相依套件或停用這一步再重試。") from exc
    return cv2, numpy


def clahe_available() -> bool:
    try:
        _opencv()
        return True
    except RecipeError:
        return False


def _builtin(image: Image.Image, op: str, params: dict) -> Image.Image:
    if op == "grayscale":
        return ImageOps.grayscale(image).convert("RGB")
    if op == "equalize":
        y, cb, cr = image.convert("YCbCr").split()
        return Image.merge("YCbCr", (ImageOps.equalize(y), cb, cr)).convert("RGB")
    if op == "gaussian":
        return image.filter(ImageFilter.GaussianBlur(params["radius"]))
    if op == "edges":
        return ImageOps.grayscale(image).filter(ImageFilter.FIND_EDGES).convert("RGB")
    if op == "clahe":
        cv2, np = _opencv()
        try:
            lab = cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2LAB)
            clahe = cv2.createCLAHE(clipLimit=float(params["clip_limit"]), tileGridSize=(8, 8))
            lab[:, :, 0] = clahe.apply(lab[:, :, 0])
            return Image.fromarray(cv2.cvtColor(lab, cv2.COLOR_LAB2RGB))
        except cv2.error as exc:
            raise RecipeError("CLAHE 無法處理圖片，請檢查 OpenCV 或停用這一步再重試。") from exc
    if op == "brightness":
        return image.point([min(255, max(0, v + params["offset"])) for v in range(256)] * 3)
    if op == "invert":
        return ImageOps.invert(image)
    if op == "gamma":
        return image.point([round(255 * (v / 255) ** params["gamma"]) for v in range(256)] * 3)
    adjust = {"contrast": ImageEnhance.Contrast, "sharpness": ImageEnhance.Sharpness,
              "saturation": ImageEnhance.Color}.get(op)
    if adjust:
        return adjust(image).enhance(params["factor"])
    raise RecipeError("無法執行此運算，請停用後重試。")


def apply_recipe(image: Image.Image, recipe: dict, *, python_step=None) -> Image.Image:
    """Input uses displayed orientation. No active steps means no pixel conversion."""
    result = image
    for index, step in enumerate(validate_recipe(recipe)["steps"], 1):
        if not step["enabled"]:
            continue
        try:
            if result is image:
                result = image.convert("RGB")
            if step["op"] == "python":
                if python_step is None:
                    raise RecipeError("請授權影像強化外掛後再重試。")
                result = python_step(result, step)
            else:
                result = _builtin(result, step["op"], step["params"])
            if not isinstance(result, Image.Image) or result.size != image.size or result.mode != "RGB":
                raise RecipeError("結果須為原尺寸 8-bit RGB，請修正後重試。")
        except RecipeError as exc:
            raise RecipeError(f"第 {index} 步（{step['op']}）：{exc}") from exc
        except (ValueError, RuntimeError, OSError) as exc:
            raise RecipeError(f"第 {index} 步（{step['op']}）失敗，請檢查圖片和參數後重試。") from exc
    return result
