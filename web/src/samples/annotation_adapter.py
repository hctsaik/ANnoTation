"""ANnoTation adapter example. Replace predict() with your model's inference."""

import argparse
import json

from PIL import Image


def predict(image_path):
    """Return one illustrative box using actual image pixel coordinates."""
    with Image.open(image_path) as image:
        width, height = image.size
    return [{
        "label": "object",
        "score": 0.95,
        "shape_type": "rectangle",
        "points": [[width * 0.24, height * 0.26], [width * 0.76, height * 0.74]],
    }]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True)
    args = parser.parse_args()
    print(json.dumps({"predictions": predict(args.image)}))
