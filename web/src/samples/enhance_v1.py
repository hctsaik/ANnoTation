"""亮度調整範例。只改像素值，請勿裁切、旋轉或翻轉影像。"""
PLUGIN = {
    "api_version": 1, "id": "example.bright", "version": "1.0",
    "name": "亮度調整", "kind": "enhance",
    "parameters": {"offset": {"type": "integer", "min": -50, "max": 50, "step": 1, "default": 10}},
}


def enhance(image, offset=10):
    return image.point(lambda v: max(0, min(255, v + offset)))
