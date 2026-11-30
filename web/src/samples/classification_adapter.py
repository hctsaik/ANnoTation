"""Example ANnoTation adapter using image brightness as a simple classification."""

import argparse
import json

from PIL import Image, ImageStat


def predict(image_path):
    """Replace this function with your model's top label and confidence."""
    with Image.open(image_path) as image:
        brightness = ImageStat.Stat(image.convert("L")).mean[0] / 255
    label = "bright" if brightness >= 0.5 else "dark"
    return {"label": label, "score": max(brightness, 1 - brightness)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True)
    args = parser.parse_args()
    print(json.dumps({"classification": predict(args.image)}))
