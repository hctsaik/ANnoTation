"""MSK-01A/B: validate imported cropped bitmaps independently of any writer."""

import base64
import hashlib
import json
import io
import struct
import zlib

import pytest
from PIL import Image

from annotation_web import mask_codec
from annotation_web.mask_codec import MaskCodecError, decode_mask_patch


# Produced by LabelMe 7.11.1 _image_codec.img_arr_to_b64 on the uint8 0/1 ring below.
LABELME_RING = (
    "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAAAAABjWKqcAAAAGklEQVR4nGNkZGD4z8DE8J+BgYGJ"
    "gZEBChgBJGoCB2w3nsIAAAAASUVORK5CYII="
)
RING = bytes([
    255, 255, 255, 0, 0,
    255,   0, 255, 0, 0,
    255, 255, 255, 0, 0,
      0,   0,   0, 0, 255,
])


def png(image, **options):
    stream = io.BytesIO()
    image.save(stream, "PNG", **options)
    return base64.b64encode(stream.getvalue()).decode("ascii")


def patch(**changes):
    return {
        "x": 7, "y": 6, "width": 5, "height": 4,
        "png_base64": png(Image.frombytes("L", (5, 4), RING)),
        **changes,
    }


@pytest.mark.parametrize("legacy", [False, True], ids=["0-255", "LabelMe-7.11.1-0-1"])
def test_ring_and_isolated_last_pixel_are_exact_and_input_is_untouched(legacy):
    source = patch(png_base64=LABELME_RING) if legacy else patch()
    before = source.copy()
    mask = decode_mask_patch(source, 12, 10, allow_legacy=legacy)
    assert source == before
    assert mask.mode == "L" and mask.size == (5, 4)
    assert mask.tobytes() == RING
    foreground = {(x + source["x"], y + source["y"]) for y in range(4) for x in range(5) if mask.getpixel((x, y))}
    assert foreground == {
        (7, 6), (8, 6), (9, 6), (7, 7), (9, 7),
        (7, 8), (8, 8), (9, 8), (11, 9),
    }


@pytest.mark.parametrize("value", [1, 255])
def test_one_pixel_at_lower_right(value):
    source = patch(x=11, y=9, width=1, height=1, png_base64=png(Image.new("L", (1, 1), value)))
    assert decode_mask_patch(source, 12, 10, allow_legacy=value == 1).tobytes() == b"\xff"


@pytest.mark.parametrize("changes", [
    {"x": -1}, {"y": -1}, {"x": 8}, {"y": 7}, {"width": 0}, {"height": -1},
    {"width": 4}, {"height": 3}, {"width": 5.0}, {"height": "4"}, {"x": 7.5}, {"y": True},
    {"x": None}, {"width": False}, {"png_base64": None}, {"png_base64": b"bytes"},
])
def test_invalid_patch_or_dimension_mismatch_rejected(changes):
    with pytest.raises(MaskCodecError):
        decode_mask_patch(patch(**changes), 12, 10)


@pytest.mark.parametrize("size", [(0, 10), (12, -1), (12, 10.0), (True, 10), (None, 10)])
def test_invalid_image_size_rejected(size):
    with pytest.raises(MaskCodecError):
        decode_mask_patch(patch(), *size)


@pytest.mark.parametrize("value", [{}, [], None, {"x": 0, "y": 0, "width": 1, "height": 1}])
def test_incomplete_or_wrong_shape_rejected(value):
    with pytest.raises(MaskCodecError):
        decode_mask_patch(value, 12, 10)


@pytest.mark.parametrize("payload", [
    "", "not a PNG", "AA==", "非base64", "data:image/png;base64," + LABELME_RING,
    LABELME_RING + "\n", LABELME_RING[:-1], LABELME_RING + "=", LABELME_RING[:-2] + "J=",
])
def test_requires_unprefixed_canonical_base64(payload):
    with pytest.raises(MaskCodecError):
        decode_mask_patch(patch(png_base64=payload), 12, 10, allow_legacy=True)


@pytest.mark.parametrize("mode", ["1", "I;16", "P", "LA", "RGB", "RGBA"])
def test_only_eight_bit_grayscale_png_is_accepted(mode):
    with pytest.raises(MaskCodecError):
        decode_mask_patch(patch(png_base64=png(Image.new(mode, (5, 4), 255))), 12, 10, allow_legacy=True)


@pytest.mark.parametrize("pixels", [bytes(20), bytes([2]) * 20, bytes([255, 1]) * 10, bytes([0, 127, 255, 0]) * 5])
def test_empty_or_nonbinary_data_rejected_even_on_legacy_read(pixels):
    with pytest.raises(MaskCodecError):
        decode_mask_patch(patch(png_base64=png(Image.frombytes("L", (5, 4), pixels))), 12, 10, allow_legacy=True)


def test_legacy_encoding_requires_explicit_import():
    with pytest.raises(MaskCodecError):
        decode_mask_patch(patch(png_base64=LABELME_RING), 12, 10)


def test_header_and_pixel_budget_checked_before_pillow(monkeypatch):
    def unexpected_open(*args, **kwargs):
        pytest.fail("Pillow was invoked before checking the patch and IHDR")

    source = patch()
    monkeypatch.setattr(Image, "open", unexpected_open)
    for width, height, declared_w, declared_h in [
        (5, 4, 8192, 8193), (8192, 8193, 8192, 8193), (8192, 8193, 5, 4), (5, 4, 4, 4),
    ]:
        data = bytearray(base64.b64decode(source["png_base64"]))
        struct.pack_into(">II", data, 16, width, height)
        struct.pack_into(">I", data, 29, zlib.crc32(data[12:29]))
        value = dict(source, width=declared_w, height=declared_h, png_base64=base64.b64encode(data).decode())
        with pytest.raises(MaskCodecError):
            decode_mask_patch(value, 10000, 10000)


def test_rejects_damaged_png_chunks_and_incomplete_compressed_pixels():
    data = base64.b64decode(LABELME_RING)
    start = data.index(b"IDAT")
    end = start + 4 + int.from_bytes(data[start - 4:start], "big")
    truncated = data[start:end - 2]
    # Preserve a valid IDAT checksum so that the compressed stream itself must be checked.
    incomplete = (data[:start - 4] + struct.pack(">I", len(truncated) - 4) + truncated
                  + struct.pack(">I", zlib.crc32(truncated)) + data[end + 4:])
    for damaged in (
        data[:24], data[:-1], data[:-12], data + b"trailing",
        data[:end] + bytes([data[end] ^ 1]) + data[end + 1:], incomplete,
    ):
        with pytest.raises(MaskCodecError):
            decode_mask_patch(patch(png_base64=base64.b64encode(damaged).decode()), 12, 10, allow_legacy=True)


def _chunk(kind, payload=b""):
    body = kind + payload
    return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body))


def test_split_idat_must_be_contiguous_even_before_first_scanline():
    data = base64.b64decode(LABELME_RING)
    start = data.index(b"IDAT")
    end = start + 4 + int.from_bytes(data[start - 4:start], "big")
    first = data[:start - 4] + _chunk(b"IDAT", data[start + 4:start + 5])
    last = _chunk(b"IDAT", data[start + 5:end]) + data[end + 4:]

    def read(between):
        payload = base64.b64encode(first + between + last).decode()
        return decode_mask_patch(patch(png_base64=payload), 12, 10, allow_legacy=True)

    assert read(b"").tobytes() == RING
    with pytest.raises(MaskCodecError):
        read(_chunk(b"tEXt", b"note\x00not inside IDAT"))


def test_rejects_extra_decompressed_rows_before_opening_image(monkeypatch):
    data = base64.b64decode(LABELME_RING)
    idat = _chunk(b"IDAT", zlib.compress((b"\0" + b"\xff" * 5) * 50000))
    payload = base64.b64encode(data[:33] + idat + _chunk(b"IEND")).decode()
    source = patch(png_base64=payload)
    monkeypatch.setattr(Image, "open", lambda *a, **kw: pytest.fail("unexpected raster allocation"))
    with pytest.raises(MaskCodecError):
        decode_mask_patch(source, 12, 10)


def test_rejects_transparency_and_animation_even_with_grayscale_frames():
    ring = Image.frombytes("L", (5, 4), RING)
    for payload in (png(ring, transparency=0), png(ring, save_all=True, append_images=[Image.new("L", (5, 4), 255)])):
        with pytest.raises(MaskCodecError):
            decode_mask_patch(patch(png_base64=payload), 12, 10)


def test_labelme_raw_png_pixels_and_metadata(tmp_path):
    source = tmp_path / "fixture.png"
    Image.new("RGB", (12, 10), "navy").save(source)
    digest = hashlib.sha256(source.read_bytes()).digest()
    padded = Image.new("L", (8, 6))
    padded.paste(Image.frombytes("L", (5, 4), RING), (3, 2))
    bitmap = patch(x=4, y=4, width=8, height=6, png_base64=png(padded))
    metadata = {"label": "defect", "group_id": 3, "flags": {"small": True}, "custom": [1]}
    other = {"label": "part", "shape_type": "rectangle", "points": [[0, 0], [4, 5]], "flags": {}}
    shape = mask_codec.mask_patch_to_labelme(bitmap, 12, 10, shape={**metadata, "mask_patch": bitmap})
    path = source.with_suffix(".json")
    path.write_text(json.dumps({
        "imagePath": source.name, "imageWidth": 12, "imageHeight": 10, "imageData": None,
        "flags": {}, "version": "7.11.1", "shapes": [shape, other],
    }))
    saved, sibling = json.loads(path.read_text())["shapes"]
    assert saved == {**metadata, "shape_type": "mask", "points": [[7, 6], [11, 9]], "mask": saved["mask"]}
    assert sibling == other and hashlib.sha256(source.read_bytes()).digest() == digest
    # Independent check, without using the application reader or its coordinates.
    with Image.open(io.BytesIO(base64.b64decode(saved["mask"], validate=True))) as image:
        assert (image.format, image.mode, image.size) == ("PNG", "L", (5, 4))
        assert image.tobytes() == RING
        x, y = saved["points"][0]
        assert {(x+i, y+j) for i in range(5) for j in range(4) if image.getpixel((i, j))} == {
            (7, 6), (8, 6), (9, 6), (7, 7), (9, 7), (7, 8), (8, 8), (9, 8), (11, 9),
        }
    assert mask_codec.labelme_to_mask_patch(saved, 12, 10) == patch(png_base64=saved["mask"])


def test_labelme_single_pixel_and_unchanged_legacy_padding():
    padded = Image.new("L", (5, 4))
    padded.putpixel((2, 1), 1)
    original = {"label": "spot", "shape_type": "mask", "points": [[7, 6], [11, 9]], "mask": png(padded)}
    imported = mask_codec.labelme_to_mask_patch(original, 12, 10)
    assert mask_codec.mask_patch_to_labelme(imported, 12, 10, shape=original) == original
    moved = mask_codec.mask_patch_to_labelme({**imported, "x": 6}, 12, 10, shape=original)
    assert moved["points"] == [[8, 7], [8, 7]]
    assert original["points"] == [[7, 6], [11, 9]] and original["mask"] == png(padded)
    one = mask_codec.labelme_to_mask_patch(moved, 12, 10)
    assert decode_mask_patch(one, 12, 10).tobytes() == b"\xff"
    corner = mask_codec.mask_patch_to_labelme({**one, "x": 11, "y": 9}, 12, 10)
    assert corner["points"] == [[11, 9], [11, 9]]
    with pytest.raises(MaskCodecError):
        mask_codec.mask_patch_to_labelme(imported, 12, 10)


@pytest.mark.parametrize("changes", [
    {"shape_type": "rectangle"}, {"mask": None}, {"mask": "bad"}, {"points": None},
    {"points": [[7, 6]]}, {"points": [[7, 6, 0], [11, 9]]}, {"points": [[7, 6], [11, 9], [1, 2]]},
    {"points": [[7.0, 6], [11, 9]]}, {"points": [[True, 6], [5, 9]]},
    {"points": [[7, 6], [11, 9.0]]}, {"points": [[11, 9], [7, 6]]},
    {"points": [[7, 6], [10, 9]]}, {"points": [[8, 6], [12, 9]]},
])
def test_labelme_invalid_shape_rejected(changes):
    shape = {"shape_type": "mask", "points": [[7, 6], [11, 9]], "mask": LABELME_RING, **changes}
    with pytest.raises(MaskCodecError):
        mask_codec.labelme_to_mask_patch(shape, 12, 10)


def mask_dataset(tmp_path, monkeypatch, orientation=1):
    from annotation_runtime import _manifest_db as manifest_db
    from annotation_web.service import AnnotationService

    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app"))
    folder = tmp_path / "images"
    folder.mkdir()
    source = folder / "panel.jpg"
    exif = Image.Exif()
    exif[274] = orientation
    Image.new("RGB", (12, 10), "navy").save(source, exif=exif)
    service = AnnotationService(tmp_path / "app")
    manifest = service.create_dataset({"folder_path": str(folder)})["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    return service, (manifest, item), source.with_suffix(".json")


def mask_shape(**changes):
    return {"label": "defect", "group_id": 2, "shape_type": "mask", "points": [[7, 6], [11, 9]],
            "mask": LABELME_RING, **changes}


@pytest.mark.parametrize("orientation", [5, 6, 7, 8])
def test_service_transposes_bitmap_and_corners_once(tmp_path, monkeypatch, orientation):
    service, ids, path = mask_dataset(tmp_path, monkeypatch, orientation)
    source = path.with_suffix(".jpg").read_bytes()
    path.write_text(json.dumps({"imageWidth": 12, "imageHeight": 10, "shapes": [mask_shape()]}))
    original = path.read_bytes()
    detail = service.item_detail(*ids)
    assert not detail.get("annotation_read_only_reason")
    assert path.read_bytes() == original
    value = detail["annotation"]
    assert (value["imageWidth"], value["imageHeight"]) == (10, 12)
    saved, = value["shapes"]
    assert saved["group_id"] == 2 and saved["label"] == "defect"
    raw = Image.new("L", (12, 10))
    raw.paste(Image.frombytes("L", (5, 4), RING), (7, 6))
    expected = raw.transpose({5: Image.Transpose.TRANSPOSE, 6: Image.Transpose.ROTATE_270,
                              7: Image.Transpose.TRANSVERSE, 8: Image.Transpose.ROTATE_90}[orientation])
    actual = Image.new("L", (10, 12))
    with Image.open(io.BytesIO(base64.b64decode(saved["mask"]))) as bitmap:
        actual.paste(bitmap, tuple(saved["points"][0]))
    assert actual.tobytes() == expected.tobytes()
    service.save_annotation(*ids, value, expected_revision=detail["revision"])
    reopened = service.item_detail(*ids)
    assert not reopened.get("annotation_read_only_reason")
    assert reopened["annotation"]["shapes"] == [saved]
    assert path.with_suffix(".jpg").read_bytes() == source


@pytest.mark.parametrize("orientation", [1, 2, 3, 4, 6])
def test_service_rejects_corruption_and_ambiguous_orientation(tmp_path, monkeypatch, orientation):
    from annotation_web.service import ServiceError
    service, ids, path = mask_dataset(tmp_path, monkeypatch, orientation)
    shape = mask_shape(points=[[1, 2], [5, 5]]) if orientation != 1 else mask_shape(mask="damaged")
    path.write_text(json.dumps({"imageWidth": 12, "imageHeight": 10, "shapes": [shape]}))
    before = path.read_bytes()
    detail = service.item_detail(*ids)
    assert "遮罩" in detail.get("annotation_read_only_reason", "")
    assert detail["annotation"]["shapes"] == [shape]
    with pytest.raises(ServiceError, match="遮罩"):
        service.save_annotation(*ids, {"shapes": []})
    assert path.read_bytes() == before


def test_service_mask_writes_and_normalization(tmp_path, monkeypatch):
    from annotation_web.service import ServiceError
    service, ids, path = mask_dataset(tmp_path, monkeypatch)
    original = mask_shape()
    path.write_text(json.dumps({"shapes": [original]}))
    before = path.read_bytes()
    for addition in [mask_shape(mask="bad"), mask_shape(mask_patch=patch()), mask_shape(),
                     mask_shape(points=[[7, 6], [12, 9]]), mask_shape(points=[[7, 6], [10, 9]])]:
        with pytest.raises(ServiceError, match="遮罩"):
            service.save_annotation(*ids, {"shapes": [original, addition]})
        assert path.read_bytes() == before
    padded = Image.new("L", (5, 4))
    padded.putpixel((4, 3), 255)
    service.save_annotation(*ids, {"shapes": [mask_shape(mask=png(padded)), original]})
    new, old = json.loads(path.read_bytes())["shapes"]
    assert old == original
    assert new["points"] == [[11, 9], [11, 9]]
    assert service.item_detail(*ids)["annotation"]["shapes"] == [new, old]
    assert service.save_annotation(*ids, {"shapes": []})["saved"]


@pytest.mark.parametrize("orientation", [2, 3, 4])
def test_service_new_mask_on_same_size_exif_has_explicit_space(tmp_path, monkeypatch, orientation):
    service, ids, path = mask_dataset(tmp_path, monkeypatch, orientation)
    shape = mask_shape(mask=patch()["png_base64"])
    service.save_annotation(*ids, {"imageWidth": 12, "imageHeight": 10, "shapes": [shape]})
    assert json.loads(path.read_bytes())["annotation_exif_orientation"] == orientation
    reopened = service.item_detail(*ids)
    assert not reopened.get("annotation_read_only_reason")
    assert reopened["annotation"]["shapes"] == [shape]


def test_service_rotates_when_last_pixel_is_exactly_at_display_width(tmp_path, monkeypatch):
    service, ids, path = mask_dataset(tmp_path, monkeypatch, 6)
    shape = mask_shape(points=[[6, 6], [10, 9]])
    path.write_text(json.dumps({"imageWidth": 12, "imageHeight": 10, "shapes": [shape]}))
    detail = service.item_detail(*ids)
    assert not detail.get("annotation_read_only_reason")
    assert detail["annotation"]["shapes"][0]["points"] == [[0, 6], [3, 10]]
