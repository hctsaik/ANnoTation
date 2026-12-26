"""Versioned RGB display and inference recipes in displayed pixel-edge coordinates."""
from __future__ import annotations

import hashlib
import json
import re
import math
from decimal import Decimal
from fractions import Fraction
from pathlib import PurePosixPath, PureWindowsPath

from PIL import Image, ImageEnhance, ImageFilter, ImageOps

ALGORITHM = "rgb8-v1"
_ALGORITHMS = {1: ALGORITHM, 2: "rgb8-v2"}
_GEOMETRY = {
    "crop": {"left", "top", "width", "height"},
    "resize": {"width", "height"},
    "pad": {"left", "top", "right", "bottom"},
}
_MAX_SIDE = 16384
_MAX_PIXELS = 32 * 1024 * 1024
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


def _step(raw, schema):
    if schema == 2:
        if not isinstance(raw, dict) or type(raw.get("version")) is not int or raw["version"] != 1:
            raise RecipeError("缺少運算版本或不支援此版本。")
        raw = dict(raw)
        raw.pop("version")
    normalized = _operation(raw, schema)
    if schema == 2:
        normalized["version"] = 1
    return normalized


def _operation(raw, schema):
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
    if not isinstance(op, str) or type(enabled) is not bool or not isinstance(params, dict):
        raise RecipeError("請檢查啟用狀態和參數。")
    if schema == 2 and op in _GEOMETRY:
        if set(params) != _GEOMETRY[op]:
            raise RecipeError("請確認裁切、縮放或補邊的參數。")
        for key, value in params.items():
            minimum = 1 if key in ("width", "height") else 0
            if type(value) is not int or not minimum <= value <= _MAX_SIDE:
                raise RecipeError(f"請將 {key} 設為 {minimum}～{_MAX_SIDE} 的整數。")
        if op in ("resize", "crop") and params["width"] * params["height"] > _MAX_PIXELS:
            raise RecipeError(f"輸出總像素不可超過 {_MAX_PIXELS}。")
        return dict(raw, params=dict(params))
    parameter_op = "gamma" if schema == 2 and op == "gamma_inverse" else op
    if parameter_op not in OPERATIONS:
        raise RecipeError("不支援此運算，請移除後重試。")
    rule = OPERATIONS[parameter_op]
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
            or type(raw["schema"]) is not int or raw["schema"] not in _ALGORITHMS):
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
            normalized.append(_step(raw_step, raw["schema"]))
        except RecipeError as exc:
            raise RecipeError(f"第 {number} 步：{exc}") from exc
    return {"schema": raw["schema"], "name": name.strip(), "steps": normalized}


def recipe_digest(recipe: dict) -> str | None:
    checked = validate_recipe(recipe)
    steps = [s for s in checked["steps"] if s["enabled"]]
    if not steps:
        return None
    data = {"schema": checked["schema"], "algorithm": _ALGORITHMS[checked["schema"]], "steps": steps}
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _geometry(size, op, p):
    """Return the output size and local edge transform (scale x/y, offset x/y)."""
    width, height = size
    if op == "resize":
        w, h = p["width"], p["height"]
        # Pillow's two-pass resampler may need a horizontal intermediate.
        if width != w and height * w > _MAX_PIXELS:
            raise RecipeError("縮放中間影像過大，請先縮小高度。")
        transform = (Fraction(w, width), Fraction(h, height), 0, 0)
    elif op == "crop":
        x, y, w, h = p["left"], p["top"], p["width"], p["height"]
        if x + w > width or y + h > height:
            raise RecipeError(f"裁切範圍超出目前影像（{width} × {height}）。")
        transform = (1, 1, -x, -y)
    else:
        w, h = width + p["left"] + p["right"], height + p["top"] + p["bottom"]
        transform = (1, 1, p["left"], p["top"])
    if max(w, h) > _MAX_SIDE or w * h > _MAX_PIXELS:
        raise RecipeError(f"輸出每邊不可超過 {_MAX_SIDE} 像素，總像素不可超過 {_MAX_PIXELS}。")
    return [w, h], transform


_SEMANTICS = {
    "gamma": ("255 × (v/255)^g", "RGB8 nearest, ties-to-even"),
    "gamma_inverse": ("255 × (v/255)^(1/g)", "RGB8 nearest, ties-to-even"),
    "crop": ("x − left, y − top", "integer half-open pixel edges"),
    "resize": ("x × Wout/Win, y × Hout/Hin", "Pillow BILINEAR RGB8"),
    "pad": ("x + left, y + top", "integer edges, RGB(0,0,0)"),
}


def trace_recipe(size, recipe):
    """Plan every step before executing it. Matrices map original edges to each output."""
    return _trace(size, validate_recipe(recipe))


def _numbers(values):
    # Serialize only after composition. A width of 7 resized to 61 must not
    # exclude a polygon vertex at x=61 because 7 * (61 / 7) < 61 in float.
    return [int(v) if v.denominator == 1 else float(v) for v in values]


def _trace(size, checked):
    if (not isinstance(size, (tuple, list)) or len(size) != 2
            or any(type(n) is not int or n <= 0 for n in size)):
        raise RecipeError("影像寬高必須為正整數。")
    current = list(size)
    valid = [0, 0, *current]
    sx, sy, tx, ty = 1, 1, 0, 0
    schema = checked["schema"]
    steps = []
    for index, step in enumerate(checked["steps"], 1):
        before = current
        op = step["op"]
        if step["enabled"] and op in _GEOMETRY:
            try:
                current, (ax, ay, dx, dy) = _geometry(before, op, step["params"])
            except RecipeError as exc:
                raise RecipeError(f"第 {index} 步（{op}）：{exc}") from exc
            sx, sy, tx, ty = sx * ax, sy * ay, tx * ax + dx, ty * ay + dy
            x1, y1, x2, y2 = valid
            valid = [max(0, ax * x1 + dx), max(0, ay * y1 + dy),
                     min(current[0], ax * x2 + dx), min(current[1], ay * y2 + dy)]
            if valid[2] <= valid[0] or valid[3] <= valid[1]:
                raise RecipeError(f"第 {index} 步（{op}）：裁切範圍只有補邊，請保留影像內容。")
        formula, quantization = _SEMANTICS.get(op, (op, "RGB8"))
        steps.append(dict(step, version=1, input_size=before, output_size=current,
                          affine=_numbers([sx, 0, tx, 0, sy, ty]), valid_box=_numbers(valid),
                          formula=formula, quantization=quantization))
    return dict(schema=schema, algorithm=_ALGORITHMS[schema], input_size=list(size), output_size=current,
                bit_depth=8, channels="RGB", coordinate_space="displayed-pixel-edges",
                affine=_numbers([sx, 0, tx, 0, sy, ty]), valid_box=_numbers(valid), steps=steps)


def inverse_box(trace, box):
    """Clip a half-open detection to real pixels and undo the ordered transforms."""
    if (not isinstance(box, (list, tuple)) or len(box) != 4
            or any(type(n) is not int and (type(n) is not float or not math.isfinite(n)) for n in box)
            or box[2] <= box[0] or box[3] <= box[1]):
        raise RecipeError("預測框座標無效。")
    left, top, right, bottom = trace["valid_box"]
    x1, y1, x2, y2 = max(box[0], left), max(box[1], top), min(box[2], right), min(box[3], bottom)
    if x2 <= x1 or y2 <= y1:
        return None
    sx, _, tx, _, sy, ty = trace["affine"]
    width, height = trace["input_size"]
    return [max(0, (x1 - tx) / sx), max(0, (y1 - ty) / sy),
            min(width, (x2 - tx) / sx), min(height, (y2 - ty) / sy)]


def display_image(original, processed, trace):
    """Project the processed ROI onto the editing canvas without moving labels."""
    if list(original.size) != trace["input_size"] or list(processed.size) != trace["output_size"]:
        raise RecipeError("影像尺寸與配方步驟不符，請重新預覽。")
    sx, _, tx, _, sy, ty = trace["affine"]
    if (original.size == processed.size and [sx, sy, tx, ty] == [1, 1, 0, 0]
            and trace["valid_box"] == [0, 0, *original.size]):
        return processed
    roi = inverse_box(trace, trace["valid_box"])
    # Only overwrite pixels whose centres lie within the original half-open ROI.
    x1, y1, x2, y2 = (math.ceil(edge - .5) for edge in roi)
    canvas = original.convert("RGB")
    if x2 > x1 and y2 > y1:
        patch = processed.transform((x2 - x1, y2 - y1), Image.Transform.AFFINE,
                                    (sx, 0, tx + sx * x1, 0, sy, ty + sy * y1),
                                    resample=Image.Resampling.BILINEAR)
        canvas.paste(patch, (x1, y1))
    return canvas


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
    if op in ("gamma", "gamma_inverse"):
        exponent = params["gamma"] if op == "gamma" else 1 / params["gamma"]
        return image.point([round(255 * (v / 255) ** exponent) for v in range(256)] * 3)
    if op == "crop":
        x, y = params["left"], params["top"]
        return image.crop((x, y, x + params["width"], y + params["height"]))
    if op == "resize":
        return image.resize((params["width"], params["height"]), Image.Resampling.BILINEAR)
    if op == "pad":
        return ImageOps.expand(image, border=tuple(params[k] for k in ("left", "top", "right", "bottom")), fill=0)
    adjust = {"contrast": ImageEnhance.Contrast, "sharpness": ImageEnhance.Sharpness,
              "saturation": ImageEnhance.Color}.get(op)
    if adjust:
        return adjust(image).enhance(params["factor"])
    raise RecipeError("無法執行此運算，請停用後重試。")


def apply_recipe(image: Image.Image, recipe: dict, *, python_step=None) -> Image.Image:
    """Input uses displayed orientation. No active steps means no pixel conversion."""
    result = image
    checked = validate_recipe(recipe)
    plan = _trace(image.size, checked)
    for index, step in enumerate(checked["steps"], 1):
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
            expected_size = tuple(plan["steps"][index - 1]["output_size"])
            if not isinstance(result, Image.Image) or result.size != expected_size or result.mode != "RGB":
                raise RecipeError("結果須為指定尺寸 8-bit RGB，請修正後重試。")
        except RecipeError as exc:
            raise RecipeError(f"第 {index} 步（{step['op']}）：{exc}") from exc
        except (ValueError, RuntimeError, OSError) as exc:
            raise RecipeError(f"第 {index} 步（{step['op']}）失敗，請檢查圖片和參數後重試。") from exc
    return result
