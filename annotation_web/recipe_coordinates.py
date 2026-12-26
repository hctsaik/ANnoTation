"""The model sees recipe output. Annotation always stores displayed image coordinates."""
from __future__ import annotations

import math

from PIL import Image

from . import enhancement, mask_codec, prelabel


def geometry_ops(recipe):
    return {s["op"] for s in recipe["steps"] if s["enabled"] and s["op"] in ("crop", "resize", "pad")} if recipe else set()


def source_trace(source, displayed_size, recipe):
    """Map pixel edges to the unrotated file as well as the workbench."""
    trace = enhancement.trace_recipe(displayed_size, recipe)
    width, height = source.size
    orientation = source.getexif().get(274, 1)
    # Affine from the displayed image to the original decoded raster.
    transforms = {
        1: [1, 0, 0, 0, 1, 0], 2: [-1, 0, width, 0, 1, 0],
        3: [-1, 0, width, 0, -1, height], 4: [1, 0, 0, 0, -1, height],
        5: [0, 1, 0, 1, 0, 0], 6: [0, 1, 0, -1, 0, height],
        7: [0, -1, width, -1, 0, height], 8: [0, -1, width, 1, 0, 0],
    }
    if type(orientation) is not int or orientation not in transforms:
        raise enhancement.RecipeError("無法辨識影像的 EXIF 方向，請先確認原圖。")
    trace.update(raw_size=[width, height], source_mode=source.mode, exif_orientation=orientation,
                 displayed_to_raw=transforms[orientation])
    return trace


def _restore_mask(shape, trace):
    # Sample only the patch extent. LabelMe mask corners are inclusive, unlike boxes.
    patch = mask_codec.labelme_patch_fields(shape)
    pixels = mask_codec.decode_mask_patch(patch, *trace["output_size"])
    x, y = patch["x"], patch["y"]
    box = enhancement.inverse_box(trace, [x, y, x + pixels.width, y + pixels.height])
    if box is None:
        return None
    # Restrict sampling to pixel centres in the half-open valid extent.
    left, top, right, bottom = (math.ceil(v - .5) for v in box)
    size = (right - left, bottom - top)
    if min(size) <= 0:
        raise enhancement.RecipeError("遮罩反算後沒有前景像素，請調整配方縮放比例。")
    if size[0] * size[1] > mask_codec.MAX_MASK_PIXELS:
        raise enhancement.RecipeError("還原後的遮罩超過像素上限，請縮小範圍。")
    sx, _, tx, _, sy, ty = trace["affine"]
    mask = pixels.transform(size, Image.Transform.AFFINE,
                            (sx, 0, sx * left + tx - x, 0, sy, sy * top + ty - y),
                            resample=Image.Resampling.NEAREST)
    bounds = mask.getbbox()
    if not bounds:
        raise enhancement.RecipeError("遮罩反算後沒有前景像素，請調整配方縮放比例。")
    l, t, r, b = bounds
    return dict(shape, points=[[left+l, top+t], [left+r-1, top+b-1]],
                mask=mask_codec._encode_png(mask.crop(bounds)))


def restore_predictions(predictions, trace):
    """Reject ambiguous geometry before generating candidate IDs or history records."""
    sx, _, tx, _, sy, ty = trace["affine"]
    x1, y1, x2, y2 = trace["valid_box"]
    width, height = trace["input_size"]
    mapped = []
    for shape in predictions:
        points = shape["points"]
        if shape["shape_type"] == "mask":
            candidate = _restore_mask(shape, trace)
            if candidate:
                mapped.append(candidate)
        elif shape["shape_type"] == "rectangle":
            box = enhancement.inverse_box(trace, [*points[0], *points[1]])
            if box is not None:
                mapped.append(dict(shape, points=[box[:2], box[2:]]))
        else:
            if not all(x1 <= x <= x2 and y1 <= y <= y2 for x, y in points):
                raise enhancement.RecipeError("多邊形超出有效影像範圍，無法無損移除補邊。請調整配方。")
            mapped.append(dict(shape, points=[
                [min(width, max(0, (x-tx)/sx)), min(height, max(0, (y-ty)/sy))] for x, y in points
            ]))
    return prelabel.validate_predictions(mapped, width, height, 0, normalized=True)
