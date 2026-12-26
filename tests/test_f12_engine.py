"""F12 pixel compatibility and reversible displayed-image edge coordinates."""
import json

import pytest
from PIL import Image

from annotation_web import enhancement as enh


def step(op, enabled=True, **params):
    return dict(op=op, params=params, enabled=enabled, version=1)


def recipe(*steps):
    return dict(schema=2, name="F12", steps=list(steps))


def test_legacy_digest_and_pixels_stay_pinned():
    old = dict(schema=1, name="Gamma", steps=[dict(op="gamma", enabled=True, params={"gamma": 2})])
    image = Image.new("L", (1, 1), 128)
    assert enh.recipe_digest(old) == "56d8540d9c77f739ee061fd4ac7bc24a1c2552b6c91ef404e0386923896f4744"
    assert enh.validate_recipe(old) == old
    assert enh.apply_recipe(image, old).getpixel((0, 0)) == (64,) * 3
    direct, inverse = (recipe(step(op, gamma=2)) for op in ("gamma", "gamma_inverse"))
    assert len({enh.recipe_digest(r) for r in (old, direct, inverse)}) == 3
    assert enh.apply_recipe(image, direct).getpixel((0, 0)) == (64,) * 3
    assert enh.apply_recipe(image, inverse).getpixel((0, 0)) == (181,) * 3
    assert image.mode == "L" and image.getpixel((0, 0)) == 128


@pytest.mark.parametrize("op,exponent", [("gamma", 2), ("gamma_inverse", .5)])
def test_all_256_levels_independent_rgb_quantization(op, exponent):
    source = Image.frombytes("RGB", (256, 1), bytes(v for x in range(256) for v in (x, 255 - x, 128)))
    doc = recipe(step(op, gamma=2))
    expected = bytes(round(255 * (v / 255) ** exponent) for v in source.tobytes())
    assert enh.apply_recipe(source, doc).tobytes() == expected
    trace = enh.trace_recipe(source.size, doc)
    assert trace["bit_depth"] == 8 and trace["channels"] == "RGB"
    assert ("1/g" in trace["steps"][0]["formula"]) == (op == "gamma_inverse")
    assert "ties-to-even" in trace["steps"][0]["quantization"]


@pytest.mark.parametrize("bad", [
    {"op": "gamma", "enabled": True, "params": {}},
    dict(step("gamma"), version=True), dict(step("gamma", False), version=2),
    dict(step("gamma_inverse"), version=1.0), step("gamma_inverse", gamma=0),
    step("crop", left=-1, top=1, width=1, height=1), step("crop", left=0, top=0, width=1),
    step("pad", left=0, right=0, top=0, bottom=False), step("pad", left=0, right=0, top=0, bottom=3, fill=12),
    step("resize", width=1, height=16385), step("resize", width=1.0, height=12),
    step("resize", width=1, height=0), step("resize", width=2, height=2, method="nearest"),
    step("warp"), step([]),
])
def test_fail_closed_on_unversioned_unknown_or_unsafe_step(bad):
    with pytest.raises(enh.RecipeError, match="第 1 步"):
        enh.validate_recipe(recipe(bad))


def test_unknown_recipe_and_legacy_mislabel_rejected():
    for schema, op in ((3, "gamma"), (1, "gamma_inverse"), (1, "resize")):
        raw = dict(schema=schema, name="incompatible", steps=[dict(op=op, enabled=True, params={})])
        with pytest.raises(enh.RecipeError):
            enh.recipe_digest(raw)
    with pytest.raises(enh.RecipeError):
        enh.validate_recipe(dict(recipe(step("gamma")), schema=1))


def test_ordered_geometry_clips_to_source_content_and_redraws_only_roi():
    doc = recipe(step("crop", left=2, top=1, width=4, height=3),
                 step("resize", width=8, height=9),
                 step("pad", left=3, top=4, right=2, bottom=1),
                 step("gamma_inverse", gamma=2), step("resize", False, width=5, height=5))
    trace = json.loads(json.dumps(enh.trace_recipe((10, 8), doc)))
    assert trace["affine"] == [2, 0, -1, 0, 3, 1]
    assert trace["valid_box"] == [3, 4, 11, 13]
    assert trace["input_size"] == [10, 8] and trace["output_size"] == [13, 14]
    assert [s["output_size"] for s in trace["steps"]] == [[4, 3], [8, 9], [13, 14], [13, 14], [13, 14]]
    assert enh.inverse_box(trace, [0, 0, 13, 14]) == [2, 1, 6, 4]
    assert enh.inverse_box(trace, [0, 0, 3, 4]) is None
    assert enh.inverse_box(trace, [4, 5.5, 12, 13]) == [2.5, 1.5, 6, 4]
    source = Image.new("RGB", (10, 8), (128, 64, 0))
    result = enh.apply_recipe(source, doc)
    assert result.size == (13, 14)
    assert result.getpixel((2, 4)) == (0, 0, 0)
    assert result.getpixel((3, 4)) == (181, 128, 0)
    display = enh.display_image(source, result, trace)
    expected = source.copy()
    expected.paste((181, 128, 0), (2, 1, 6, 4))
    assert display.tobytes() == expected.tobytes()
    assert source.getpixel((2, 1)) == (128, 64, 0)


def test_crop_after_noninteger_resize_still_maps_to_original():
    trace = enh.trace_recipe((7, 5), recipe(step("pad", left=2, top=1, right=1, bottom=2),
                            step("resize", width=15, height=10), step("crop", left=4, top=0, width=11, height=6)))
    assert trace["valid_box"] == pytest.approx([0, 1.25, 9.5, 6])
    assert enh.inverse_box(trace, [0, 0, 11, 6]) == pytest.approx([2 / 3, 0, 7, 3.8])


def test_unsafe_geometry_fails_before_executing_earlier_steps():
    plugin = dict(step("python"), extension_id="test", digest="a" * 64)
    for bad in (step("resize", width=16384, height=16384),
                step("crop", left=1, top=0, width=10, height=10),
                step("pad", left=16380, top=0, right=0, bottom=0)):
        with pytest.raises(enh.RecipeError, match="第 2 步"):
            enh.apply_recipe(Image.new("RGB", (10, 10)), recipe(plugin, bad),
                             python_step=lambda *_: pytest.fail("must validate geometry before running a plugin"))
    with pytest.raises(enh.RecipeError, match="第 2 步"):
        enh.trace_recipe((10, 10), recipe(step("pad", left=2, top=2, right=0, bottom=0),
                                         step("crop", left=0, top=0, width=2, height=2)))


def test_plugins_use_current_dimensions_and_cannot_change_geometry():
    plugin = dict(step("python"), extension_id="test", digest="a" * 64)
    doc = recipe(step("resize", width=2, height=3), plugin)
    source = Image.new("RGB", (10, 10))
    assert enh.apply_recipe(source, doc, python_step=lambda im, _: im).size == (2, 3)
    with pytest.raises(enh.RecipeError, match="第 2 步"):
        enh.apply_recipe(source, doc, python_step=lambda *_: source)


def test_resampling_keeps_exact_image_edges_and_excludes_padding():
    trace = enh.trace_recipe((7, 7), recipe(step("resize", width=61, height=61),
                                           step("pad", left=0, top=0, right=1, bottom=1)))
    assert trace["valid_box"] == [0, 0, 61, 61]
    assert enh.inverse_box(trace, [61, 61, 62, 62]) is None
    assert enh.inverse_box(trace, [0, 0, 61, 61]) == pytest.approx([0, 0, 7, 7])
    with pytest.raises(enh.RecipeError, match="中間影像"):
        enh.trace_recipe((1, 16384), recipe(step("resize", width=16384, height=1)))


@pytest.mark.parametrize("invalid", [[], None, [0, 0, 0, 5], [0, 0, float("nan"), 1], [False, 0, 1, 1]])
def test_bad_prediction_coordinates_are_not_a_padding_only_detection(invalid):
    with pytest.raises(enh.RecipeError):
        enh.inverse_box(enh.trace_recipe((5, 5), recipe()), invalid)


def test_mask_restores_bitmap_and_inclusive_patch_bounds():
    from annotation_web import mask_codec, recipe_coordinates

    trace = enh.trace_recipe((12, 8), recipe(step("crop", left=2, top=1, width=8, height=6),
        step("resize", width=16, height=12), step("pad", left=4, top=2, right=1, bottom=3)))
    patch = Image.frombytes("L", (2, 2), bytes([255, 0, 0, 255])).resize((4, 4), Image.Resampling.NEAREST)
    shape = dict(label="scratch", shape_type="mask", score=.8, points=[[6, 4], [9, 7]],
                 mask=mask_codec._encode_png(patch))
    mapped, = recipe_coordinates.restore_predictions([shape], trace)
    assert mapped["points"] == [[3, 2], [4, 3]]
    result = mask_codec.decode_mask_patch(mask_codec.labelme_patch_fields(mapped), 12, 8)
    assert result.tobytes() == bytes([255, 0, 0, 255])
    assert recipe_coordinates.restore_predictions([dict(shape, points=[[0, 0], [3, 3]])], trace) == []
    with pytest.raises(enh.RecipeError, match="多邊形"):
        recipe_coordinates.restore_predictions([dict(shape_type="polygon", label="edge", score=.8,
                                                     points=[[1, 4], [8, 4], [8, 8]])], trace)


@pytest.mark.parametrize("orientation", range(1, 9))
def test_trace_composes_display_and_unrotated_file_edges(orientation):
    from PIL import ImageOps
    from annotation_web import recipe_coordinates

    image = Image.new("RGB", (7, 5))
    image.getexif()[274] = orientation
    image.putpixel((2, 1), (255, 255, 255))
    displayed = ImageOps.exif_transpose(image)
    trace = recipe_coordinates.source_trace(image, displayed.size, recipe(
        step("resize", width=35, height=35), step("pad", left=3, top=2, right=4, bottom=1)))
    assert trace["raw_size"] == [7, 5] and trace["exif_orientation"] == orientation
    x, y, _, _ = displayed.getbbox()
    sx, _, tx, _, sy, ty = trace["affine"]
    box = enh.inverse_box(trace, [x*sx+tx, y*sy+ty, (x+1)*sx+tx, (y+1)*sy+ty])
    a, b, c, d, e, f = trace["displayed_to_raw"]
    u, v = (box[0]+box[2])/2, (box[1]+box[3])/2
    assert (a*u+b*v+c, d*u+e*v+f) == pytest.approx((2.5, 1.5))


@pytest.mark.parametrize("filename,expected", [
    ("legacy", "699a1f6fd05f26b89ca4d1de4a7c675cbfdec7bf67078ac23f7d4c08e82c7c59"),
    ("direct", "699a1f6fd05f26b89ca4d1de4a7c675cbfdec7bf67078ac23f7d4c08e82c7c59"),
    ("inverse", "b10c349fd56b298262a26a52ea4c628810218deb2ff4a6fd82266e3da41322f6"),
])
def test_shared_gamma_vectors(filename, expected):
    """Reference digests calculated separately with Decimal and ROUND_HALF_EVEN."""
    import hashlib
    from pathlib import Path

    path = Path(__file__).resolve().parents[1] / "docs/examples/vision-ai/f12" / (filename + ".json")
    output = enh.apply_recipe(Image.frombytes("L", (256, 1), bytes(range(256))), json.loads(path.read_text()))
    for channel in output.split():
        assert hashlib.sha256(channel.tobytes()).hexdigest() == expected
