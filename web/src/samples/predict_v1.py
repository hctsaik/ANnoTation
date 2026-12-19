"""離線格式範例。固定回傳示範框，請將函式內容換成自己的模型推論。"""
PLUGIN = {
    "api_version": 1, "id": "example.detector", "version": "1.0",
    "name": "固定框示範", "kind": "predict", "task": "detection", "parameters": {},
}


def predict(image):
    width, height = image.size
    return {"predictions": [{
        "label": "scratch", "score": 0.55, "shape_type": "rectangle",
        "points": [[width / 4, height / 4], [width * 3 / 4, height * 3 / 4]],
    }]}
