from __future__ import annotations

import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageOps


@dataclass(frozen=True, slots=True)
class ImageCoordinates:
    raw: tuple[int, int]
    displayed: tuple[int, int]
    orientation: int

    def _transform_point(self, point: list) -> list:
        x, y = point
        width, height = self.raw
        if self.orientation == 5:
            return [y, x]
        if self.orientation == 6:
            return [height - y, x]
        if self.orientation == 7:
            return [height - y, width - x]
        return [y, width - x]

    def _transform_shape(self, shape: dict) -> dict:
        points = [self._transform_point(point) for point in shape["points"]]
        if shape.get("shape_type") == "rectangle" and len(points) == 2:
            x, y = zip(*points)
            points = [[min(x), min(y)], [max(x), max(y)]]
        return {**shape, "points": points}

    def annotation(self, value: dict) -> dict:
        # Old browser sidecars sometimes recorded unrotated dimensions beside
        # already oriented points. Only transform when a point proves that the
        # old geometry cannot fit in the displayed image.
        shapes = value.get("shapes")
        if (
            self.raw != self.displayed
            and (value.get("imageWidth"), value.get("imageHeight")) == self.raw
            and isinstance(shapes, list)
            and all(isinstance(shape, dict) and isinstance(shape.get("points"), list) for shape in shapes)
        ):
            points = [point for shape in shapes for point in shape["points"]]
            raw_width, raw_height = self.raw
            width, height = self.displayed
            if all(
                isinstance(point, list) and len(point) == 2
                and all(type(coord) in {float, int} for coord in point)
                and 0 <= point[0] <= raw_width and 0 <= point[1] <= raw_height
                for point in points
            ) and any(x > width or y > height for x, y in points):
                value = {**value, "shapes": [self._transform_shape(shape) for shape in shapes]}
        return {**value, "imageWidth": self.displayed[0], "imageHeight": self.displayed[1]}


@lru_cache(maxsize=2048)
def _jpeg_coordinates(path: Path, _signature: tuple[int, int, int, int, int]) -> ImageCoordinates | None:
    with Image.open(path) as image:
        if image.format != "JPEG":
            return None
        orientation = image.getexif().get(274, 1)
        if orientation not in (2, 3, 4, 5, 6, 7, 8):
            return None
        return ImageCoordinates(image.size, image.size[::-1] if orientation >= 5 else image.size, orientation)


def jpeg_coordinates(path: Path) -> ImageCoordinates | None:
    if path.suffix.lower() not in (".jpeg", ".jpg"):
        return None
    try:
        info = path.stat()
        return _jpeg_coordinates(path, (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns))
    except (OSError, ValueError, TypeError, Image.DecompressionBombError):
        return None


def oriented_annotation(path: Path, value: dict) -> dict:
    coordinates = jpeg_coordinates(path)
    return coordinates.annotation(value) if coordinates else value


def write_oriented_jpeg(path: Path, destination: Path) -> None:
    """Bake the display orientation into a derivative while preserving the source."""
    with Image.open(path) as source:
        with ImageOps.exif_transpose(source) as image:
            image.save(destination, "JPEG", quality=95, exif=image.getexif().tobytes(), icc_profile=image.info.get("icc_profile"))


@contextmanager
def oriented_prediction_image(path: Path) -> Iterator[Path]:
    if jpeg_coordinates(path) is None:
        yield path
    else:
        with tempfile.TemporaryDirectory(prefix="annotation-oriented-") as directory:
            destination = Path(directory) / path.name
            write_oriented_jpeg(path, destination)
            yield destination
