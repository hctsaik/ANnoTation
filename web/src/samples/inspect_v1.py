"""找出過小的矩形。shape_index 使用已存文件中的原始順序，從 0 開始。"""
PLUGIN = {
    "api_version": 1, "id": "example.tiny", "version": "1.0",
    "name": "小框檢查", "kind": "inspect",
    "parameters": {"min_side": {"type": "integer", "min": 1, "max": 100, "step": 1, "default": 6}},
}


def inspect(image, annotation, min_side=6):
    issues = []
    for index, shape in enumerate(annotation["shapes"]):
        if shape.get("shape_type") != "rectangle" or len(shape.get("points", [])) != 2:
            continue
        (x1, y1), (x2, y2) = shape["points"]
        if min(abs(x2 - x1), abs(y2 - y1)) < min_side:
            issues.append({"code": "tiny", "severity": "warning", "message": "框太小", "shape_index": index})
    return {"issues": issues}
