"""Validation of cropped binary masks in oriented image pixel coordinates."""

from __future__ import annotations

import base64
import binascii
import io
import struct
import zlib
from collections.abc import Mapping
from typing import TypedDict

from PIL import Image


MAX_MASK_PIXELS = 64 * 1024 * 1024
_PNG_HEADER = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"


class MaskPatch(TypedDict):
    x: int
    y: int
    width: int
    height: int
    png_base64: str


class MaskCodecError(ValueError):
    """The supplied patch cannot be interpreted without losing pixel data."""


def _check_bounds(patch: Mapping[str, object], image_width: int, image_height: int) -> tuple[int, int]:
    x, y = patch.get("x"), patch.get("y")
    width, height = patch.get("width"), patch.get("height")
    if any(type(v) is not int for v in (x, y, width, height, image_width, image_height)):
        raise MaskCodecError("遮罩座標及影像尺寸必須為整數。")
    if x < 0 or y < 0 or min(width, height, image_width, image_height) <= 0:
        raise MaskCodecError("遮罩起點不得為負，影像及遮罩尺寸必須為正。")
    if x + width > image_width or y + height > image_height:
        raise MaskCodecError("遮罩範圍超出原圖。")
    if width * height > MAX_MASK_PIXELS:
        raise MaskCodecError("單一遮罩超過 64 Mi 像素上限。")
    return width, height


def _check_png(data: bytes, size: tuple[int, int]) -> None:
    if len(data) < 33 or not data.startswith(_PNG_HEADER):
        raise MaskCodecError("遮罩缺少有效的 PNG 標頭。")
    width, height, depth, color, compression, filtering, interlace = struct.unpack_from(">IIBBBBB", data, 16)
    if (width, height) != size:
        raise MaskCodecError("遮罩 PNG 的尺寸與宣告範圍不符。")
    if (depth, color) != (8, 0) or compression or filtering or interlace > 1:
        raise MaskCodecError("遮罩必須是 8 位元單通道灰階 PNG。")

    # Pillow can return all rows even if the zlib trailer or IEND is missing.
    # Check the complete stream in bounded blocks before allocating a raster.
    stream = zlib.decompressobj()
    view = memoryview(data)
    total = 0
    # A scanline has one filter byte. Even in Adam7, every nonempty row
    # contains at least one pixel, so the filter overhead cannot exceed area.
    limit = 2 * width * height if interlace else (width + 1) * height
    offset = 8
    seen_idat = False
    idat_ended = False
    while offset + 12 <= len(data):
        length, kind = struct.unpack_from(">I4s", data, offset)
        end = offset + 8 + length
        if end + 4 > len(data) or zlib.crc32(view[offset + 4:end]) != struct.unpack_from(">I", data, end)[0]:
            raise MaskCodecError("遮罩 PNG 資料不完整或校驗失敗。")
        if kind == b"IDAT":
            if idat_ended:
                raise MaskCodecError("遮罩 PNG 像素資料不連續。")
            seen_idat = True
            # Bound both sides: zlib copies any unconsumed input into its tail.
            for pos in range(offset + 8, end, 65536):
                block = view[pos:min(pos + 65536, end)]
                while block:
                    total += len(stream.decompress(block, min(65536, limit - total + 1)))
                    if total > limit or stream.unused_data:
                        raise MaskCodecError("遮罩 PNG 包含多餘的像素資料。")
                    block = stream.unconsumed_tail
        elif kind == b"IEND":
            if length or end + 4 != len(data) or not stream.eof or (not interlace and total != limit):
                raise MaskCodecError("遮罩 PNG 像素資料或結尾異常。")
            return
        elif offset != 8:
            if not kind[0] & 32 or kind in (b"acTL", b"fcTL", b"fdAT", b"tRNS"):
                raise MaskCodecError("遮罩 PNG 含不支援的影格、透明度或區塊。")
            idat_ended = seen_idat
        offset = end + 4
    raise MaskCodecError("遮罩 PNG 缺少結尾。")


def decode_mask_patch(
    patch: Mapping[str, object], image_width: int, image_height: int, *, allow_legacy: bool = False,
) -> Image.Image:
    """Return a detached L bitmap with values 0/255. Leave imported bytes intact.

    Use allow_legacy only when reading existing LabelMe 0/1 data. A mixture of
    both foreground encodings is not a valid binary mask.
    """
    if not isinstance(patch, Mapping):
        raise MaskCodecError("遮罩必須包含位置、尺寸及 PNG 資料。")
    size = _check_bounds(patch, image_width, image_height)
    encoded = patch.get("png_base64")
    if not isinstance(encoded, str) or not encoded or not encoded.isascii():
        raise MaskCodecError("遮罩需要無前綴的 Base64 字串。")
    try:
        data = base64.b64decode(encoded, validate=True)
    except binascii.Error as exc:
        raise MaskCodecError("遮罩 Base64 格式無效。") from exc
    if base64.b64encode(data).decode("ascii") != encoded:
        raise MaskCodecError("遮罩必須使用標準 Base64 編碼。")
    try:
        _check_png(data, size)
        with Image.open(io.BytesIO(data), formats=("PNG",)) as image:
            image.load()
            values = {value for value, count in enumerate(image.histogram()) if count}
            if values == {0}:
                raise MaskCodecError("遮罩至少需要一個前景像素。")
            if allow_legacy and values <= {0, 1}:
                return image.point([0] + [255] * 255)
            if not values <= {0, 255}:
                raise MaskCodecError("遮罩像素必須是 0 或 255。")
            return image
    except MaskCodecError:
        raise
    except (OSError, SyntaxError, ValueError, struct.error, zlib.error) as exc:
        raise MaskCodecError("遮罩 PNG 資料損毀，無法解碼。") from exc


def labelme_patch_fields(shape: Mapping[str, object]) -> MaskPatch:
    if not isinstance(shape, Mapping) or shape.get("shape_type") != "mask":
        raise MaskCodecError("需要 LabelMe mask 物件。")
    points = shape.get("points")
    if not isinstance(points, list) or len(points) != 2 or not all(
        isinstance(pair, list) and len(pair) == 2 and all(type(v) is int for v in pair)
        for pair in points
    ):
        raise MaskCodecError("遮罩需要左上和右下兩個整數座標。")
    (x, y), (last_x, last_y) = points
    encoded = shape.get("mask")
    if not isinstance(encoded, str):
        raise MaskCodecError("遮罩缺少 PNG 字串。")
    return MaskPatch(x=x, y=y, width=last_x - x + 1, height=last_y - y + 1, png_base64=encoded)


def transpose_labelme_mask(shape: dict, raw: tuple[int, int], orientation: int) -> dict:
    """Transpose the cropped bitmap in place relative to the full image edges."""
    patch = labelme_patch_fields(shape)
    image = decode_mask_patch(patch, *raw, allow_legacy=True)
    op = {5: Image.Transpose.TRANSPOSE, 6: Image.Transpose.ROTATE_270,
          7: Image.Transpose.TRANSVERSE, 8: Image.Transpose.ROTATE_90}[orientation]
    rotated = image.transpose(op)
    x = raw[1] - patch["y"] - image.height if orientation in (6, 7) else patch["y"]
    y = raw[0] - patch["x"] - image.width if orientation in (7, 8) else patch["x"]
    left, top, right, bottom = rotated.getbbox()
    return {**shape, "points": [[x + left, y + top], [x + right - 1, y + bottom - 1]],
            "mask": _encode_png(rotated.crop((left, top, right, bottom)))}


def _encode_png(image: Image.Image) -> str:
    stream = io.BytesIO()
    image.save(stream, "PNG")
    return base64.b64encode(stream.getvalue()).decode("ascii")


def labelme_to_mask_patch(shape: Mapping[str, object], image_width: int, image_height: int) -> MaskPatch:
    """Validate inclusive corners and keep even a padded legacy PNG byte-for-byte."""
    patch = labelme_patch_fields(shape)
    decode_mask_patch(patch, image_width, image_height, allow_legacy=True)
    return patch


def mask_patch_to_labelme(
    patch: MaskPatch, image_width: int, image_height: int, *, shape: Mapping[str, object] | None = None,
) -> dict[str, object]:
    """Keep metadata, cropping new or changed masks to their nonzero pixels."""
    result = dict(shape or {})
    result.pop("mask_patch", None)
    original = labelme_patch_fields(result) if result.get("shape_type") == "mask" and "mask" in result else None
    reused = original is not None and original["png_base64"] == patch.get("png_base64")
    image = decode_mask_patch(patch, image_width, image_height, allow_legacy=reused)
    if reused and original == patch:
        return result
    left, top, right, bottom = image.getbbox()  # Empty masks were rejected above.
    encoded = patch["png_base64"]
    if reused or (left, top, right, bottom) != (0, 0, *image.size):
        encoded = _encode_png(image.crop((left, top, right, bottom)))
    x, y = patch["x"], patch["y"]
    result.update(shape_type="mask", mask=encoded, points=[
        [x + left, y + top], [x + right - 1, y + bottom - 1],
    ])
    return result
