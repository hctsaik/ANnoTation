from __future__ import annotations

import http.client
import io
import json
import threading
from http.server import ThreadingHTTPServer

import pytest
from PIL import Image, ImageOps

from annotation_web.segmentation_handoff import SegmentationHandoffs
from annotation_web.server import make_handler
from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def setup(tmp_path):
    directory = tmp_path / "images"
    directory.mkdir()
    path = directory / "panel.jpg"
    orientation = Image.Exif()
    orientation[274] = 6
    Image.new("RGB", (32, 24), "blue").save(path, exif=orientation)
    Image.new("RGB", (24, 32), "red").save(directory / "other.jpg")
    service = AnnotationService(tmp_path / "data")
    manifest = service.create_dataset({"folder_path": str(directory)})["manifest_id"]
    items = {item["name"]: item["item_id"] for item in service.workspace(manifest)["items"]}
    return service, manifest, items["panel.jpg"], items["other.jpg"], path


def polygon(label="scratch"):
    return {"shape_type": "polygon", "label": label, "points": [[4, 4], [14, 4], [14, 12], [4, 12]], "flags": {}}


def handoff_result(ticket, shape):
    return {"label": "scratch", "annotation": {**ticket["annotation"], "shapes": [shape]}}


def test_applies_only_the_edited_class_and_retry_does_not_write_again(setup):
    service, manifest, item, other_item, path = setup
    rectangle = {"shape_type": "rectangle", "label": "scratch", "points": [[2, 2], [7, 2], [7, 7], [2, 7]]}
    circle = {"shape_type": "circle", "label": "scratch", "points": [[9, 10], [9, 12]]}
    other_class = {**polygon("dent"), "description": "retain"}
    flags = {"classification": "NG", "user_flag": True}
    service.save_annotation(manifest, item, {"shapes": [rectangle, other_class, circle], "flags": flags})
    handoffs = SegmentationHandoffs(service)
    ticket = handoffs.start(manifest, item)
    task = ticket["task_id"]
    assert ticket["annotation"]["imagePath"] == "panel.jpg"
    assert ticket["annotation"]["shapes"][0]["points"] == [[2, 2], [7, 7]]
    assert [shape["label"] for shape in ticket["annotation"]["shapes"]] == ["scratch", "dent"]
    assert not ticket["annotation"]["flags"]
    assert (ticket["annotation"]["imageWidth"], ticket["annotation"]["imageHeight"]) == (24, 32)
    encoded, mime = handoffs.image(manifest, item, task)
    assert mime == "image/png"
    with Image.open(io.BytesIO(encoded)) as image:
        assert image.size == (24, 32)
        assert image.getexif().get(274) is None
    with pytest.raises(ServiceError) as wrong_item:
        handoffs.apply(manifest, other_item, task, handoff_result(ticket, polygon()))
    assert wrong_item.value.status == 404
    with pytest.raises(ServiceError) as wrong_class:
        handoffs.apply(manifest, item, task, handoff_result(ticket, polygon("dent")))
    assert wrong_class.value.status == 400
    out_of_bounds = {**polygon(), "points": [[4, 4], [25, 4], [14, 12]]}
    with pytest.raises(ServiceError) as wrong_bounds:
        handoffs.apply(manifest, item, task, handoff_result(ticket, out_of_bounds))
    assert wrong_bounds.value.status == 400

    body = handoff_result(ticket, polygon())
    applied = handoffs.apply(manifest, item, task, body)
    assert applied["saved"] and applied["label"] == "scratch"
    saved = json.loads(path.with_suffix(".json").read_text())
    assert saved["flags"] == flags
    assert saved["shapes"] == [polygon(), other_class, circle]
    service.save_annotation(manifest, item, {**saved, "flags": {**flags, "edited_later": True}})
    before_retry = path.with_suffix(".json").read_bytes()
    assert handoffs.apply(manifest, item, task, body) == applied
    assert path.with_suffix(".json").read_bytes() == before_retry
    with pytest.raises(ServiceError) as changed_result:
        handoffs.apply(manifest, item, task, {**body, "annotation": {**body["annotation"], "shapes": []}})
    assert changed_result.value.status == 409


def test_selected_instance_preserves_other_instances_and_metadata(setup):
    service, manifest, item, _, path = setup
    first = {"shape_type": "rectangle", "label": "scratch", "points": [[2, 2], [7, 7]],
             "flags": {"confirmed": True}, "group_id": 17, "description": "retain this"}
    second = {**polygon(), "points": [[15, 15], [20, 15], [20, 20], [15, 20]], "description": "leave unchanged"}
    other = polygon("dent")
    service.save_annotation(manifest, item, {"shapes": [first, other, second], "flags": {"status": "NG"}})
    handoffs = SegmentationHandoffs(service)
    with pytest.raises(ServiceError, match="先在標注工作台選取"):
        handoffs.start(manifest, item)
    ticket = handoffs.start(manifest, item, selected_shape_index=0)
    assert len(ticket["annotation"]["shapes"]) == 1
    with pytest.raises(ServiceError, match="遮罩為空"):
        handoffs.apply(manifest, item, ticket["task_id"], {"label": "scratch", "annotation": {**ticket["annotation"], "shapes": []}})
    handoffs.apply(manifest, item, ticket["task_id"], handoff_result(ticket, polygon()))
    saved = json.loads(path.with_suffix(".json").read_text())
    assert saved["flags"] == {"status": "NG"}
    assert saved["shapes"][0] == {**first, **polygon(), "flags": {"confirmed": True}}
    assert saved["shapes"][1:] == [other, second]


def test_selected_index_validation_and_label_scope(setup):
    service, manifest, item, _, path = setup
    service.save_annotation(manifest, item, {"shapes": [polygon("scratch"), polygon("dent")]})
    handoffs = SegmentationHandoffs(service)
    for bad in (-1, 2, True, "0"):
        with pytest.raises(ServiceError, match="選取的物件"):
            handoffs.start(manifest, item, bad)
    ticket = handoffs.start(manifest, item, 0)
    with pytest.raises(ServiceError, match="類別與送出的物件不符"):
        handoffs.apply(manifest, item, ticket["task_id"], {"label": "dent", "annotation": {**ticket["annotation"], "shapes": [polygon("dent")]}})
    assert len(json.loads(path.with_suffix(".json").read_text())["shapes"]) == 2


@pytest.mark.parametrize("contents", [
    b"{ invalid JSON",
    b"[]",
    b'{"shapes": {}}',
    b'{"shapes": [null]}',
    b'{"flags": [], "shapes": []}',
])
def test_handoff_does_not_replace_invalid_annotation_sidecar(setup, contents):
    service, manifest, item, _, path = setup
    sidecar = path.with_suffix(".json")
    sidecar.write_bytes(contents)
    handoffs = SegmentationHandoffs(service)
    # The real UI saves dirty edits before it starts the handoff.
    with pytest.raises(ServiceError) as save_error:
        service.save_annotation(manifest, item, {"shapes": [polygon()]})
    assert save_error.value.status == 422
    assert sidecar.read_bytes() == contents
    with pytest.raises(ServiceError) as error:
        handoffs.start(manifest, item)
    assert error.value.status == 422
    assert sidecar.read_bytes() == contents


def test_valid_empty_sidecar_can_still_be_saved_and_sent(setup):
    service, manifest, item, _, path = setup
    sidecar = path.with_suffix(".json")
    sidecar.write_text(json.dumps({"shapes": [], "flags": {}, "imagePath": path.name}), encoding="utf-8")
    assert service.save_annotation(manifest, item, {"shapes": [polygon()]})["saved"]
    ticket = SegmentationHandoffs(service).start(manifest, item)
    assert len(ticket["annotation"]["shapes"]) == 1


@pytest.mark.parametrize("image_name", [None, "", "panel.jpg", "./panel.jpg", "images/panel.jpg", r"C:\\images\\panel.jpg"])
def test_labelme_common_image_paths_can_be_saved_and_sent(setup, image_name):
    service, manifest, item, _, path = setup
    sidecar = path.with_suffix(".json")
    sidecar.write_text(json.dumps({"shapes": [], "flags": {}, "imagePath": image_name}), encoding="utf-8")
    ticket = SegmentationHandoffs(service).start(manifest, item)
    assert ticket["annotation"]["imagePath"] == path.name
    assert service.save_annotation(manifest, item, {"shapes": [polygon()]})["saved"]


def test_labelme_filename_case_matches_filesystem_semantics(setup):
    service, manifest, item, _, path = setup
    sidecar = path.with_suffix(".json")
    sidecar.write_text(json.dumps({"shapes": [], "imagePath": "PANEL.JPG"}), encoding="utf-8")
    if path.with_name("PANEL.JPG").exists():
        assert SegmentationHandoffs(service).start(manifest, item)["task_id"]
        assert service.save_annotation(manifest, item, {"shapes": [polygon()]})["saved"]
    else:
        with pytest.raises(ServiceError, match="另一張影像"):
            SegmentationHandoffs(service).start(manifest, item)
        with pytest.raises(ServiceError, match="另一張影像"):
            service.save_annotation(manifest, item, {"shapes": [polygon()]})


def test_shared_basename_sidecar_from_another_image_is_not_overwritten(setup):
    service, manifest, item, _, path = setup
    sidecar = path.with_suffix(".json")
    original = json.dumps({"shapes": [polygon()], "flags": {}, "imagePath": "panel.png"}).encode()
    sidecar.write_bytes(original)
    with pytest.raises(ServiceError, match="另一張影像"):
        service.save_annotation(manifest, item, {"shapes": []})
    with pytest.raises(ServiceError, match="另一張影像"):
        SegmentationHandoffs(service).start(manifest, item)
    assert sidecar.read_bytes() == original


def test_dirty_save_with_invalid_existing_rectangle_fails_without_replacing_original(setup):
    service, manifest, item, _, path = setup
    sidecar = path.with_suffix(".json")
    bad = {"label": "scratch", "shape_type": "rectangle", "points": []}
    original = json.dumps({"shapes": [bad], "flags": {}, "imagePath": path.name}).encode()
    sidecar.write_bytes(original)
    with pytest.raises(ServiceError, match="Rectangle shapes need"):
        service.save_annotation(manifest, item, {"shapes": [bad, polygon()]})
    assert sidecar.read_bytes() == original


def test_empty_result_does_not_create_a_misleading_annotation(setup):
    service, manifest, item, _, path = setup
    handoffs = SegmentationHandoffs(service)
    ticket = handoffs.start(manifest, item)
    with pytest.raises(ServiceError, match="遮罩為空"):
        handoffs.apply(manifest, item, ticket["task_id"], {
            "label": "scratch", "annotation": {**ticket["annotation"], "shapes": []},
        })
    assert not path.with_suffix(".json").exists()


def test_two_open_handoffs_cannot_overwrite_each_other(setup):
    service, manifest, item, _, path = setup
    service.save_annotation(manifest, item, {"shapes": [polygon()]})
    handoffs = SegmentationHandoffs(service)
    first = handoffs.start(manifest, item)
    second = handoffs.start(manifest, item)
    handoffs.apply(manifest, item, first["task_id"], handoff_result(first, polygon()))
    before = path.with_suffix(".json").read_bytes()
    with pytest.raises(ServiceError) as stale:
        handoffs.apply(manifest, item, second["task_id"], handoff_result(second, polygon()))
    assert stale.value.status == 409
    assert path.with_suffix(".json").read_bytes() == before


def test_expired_handoff_cannot_read_or_apply(setup):
    service, manifest, item, _, path = setup
    handoffs = SegmentationHandoffs(service)
    ticket = handoffs.start(manifest, item)
    handoffs._tickets[ticket["task_id"]].expires_at = 0
    with pytest.raises(ServiceError) as read_error:
        handoffs.image(manifest, item, ticket["task_id"])
    assert read_error.value.status == 404
    with pytest.raises(ServiceError) as apply_error:
        handoffs.apply(manifest, item, ticket["task_id"], handoff_result(ticket, polygon()))
    assert apply_error.value.status == 404
    assert not path.with_suffix(".json").exists()


@pytest.mark.parametrize("orientation", range(2, 9))
def test_handoff_encodes_exif_images_with_visible_orientation(setup, orientation):
    service, manifest, item, _, path = setup
    source = Image.new("RGB", (32, 24), "blue")
    for y in range(8):
        for x in range(8):
            source.putpixel((x, y), (255, 0, 0))
    exif = Image.Exif()
    exif[274] = orientation
    source.save(path, exif=exif, quality=95)
    with Image.open(path) as source:
        expected = ImageOps.exif_transpose(source).convert("RGB")
    handoffs = SegmentationHandoffs(service)
    ticket = handoffs.start(manifest, item)
    payload, mime = handoffs.image(manifest, item, ticket["task_id"])
    assert mime == "image/png"
    with Image.open(io.BytesIO(payload)) as result:
        assert result.size == expected.size
        assert result.tobytes() == expected.tobytes()
        assert result.getexif().get(274) is None
    assert (ticket["annotation"]["imageWidth"], ticket["annotation"]["imageHeight"]) == expected.size


@pytest.mark.parametrize("changed", ["image", "annotation"])
def test_changed_image_or_annotation_blocks_read_and_apply(setup, changed):
    service, manifest, item, _, path = setup
    handoffs = SegmentationHandoffs(service)
    ticket = handoffs.start(manifest, item)
    if changed == "image":
        Image.new("RGB", (24, 32), "green").save(path)
    else:
        service.save_annotation(manifest, item, {"shapes": [polygon("dent")]})
    with pytest.raises(ServiceError) as stale_read:
        handoffs.image(manifest, item, ticket["task_id"])
    assert stale_read.value.status == 409
    with pytest.raises(ServiceError) as stale_apply:
        handoffs.apply(manifest, item, ticket["task_id"], handoff_result(ticket, polygon()))
    assert stale_apply.value.status == 409


def test_handoff_rejects_stale_index_after_external_reorder(setup, tmp_path):
    service, manifest, item, _, path = setup
    service.save_annotation(manifest, item, {"shapes": [polygon("dent"), polygon()]})
    old = service.item_detail(manifest, item)["revision"]
    current = service.save_annotation(manifest, item, {"shapes": [polygon(), polygon("dent")]})["revision"]
    before = path.with_suffix(".json").read_bytes()
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(service, "test-token", tmp_path, set()))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
    endpoint = f"/api/manifests/{manifest}/items/{item}/segmentation-handoff"
    try:
        for version, expected in [(f'"{old}"', 409), ("*", 400), (f'"{current}"', 201)]:
            headers = {"X-Annotation-Token": "test-token", "Content-Type": "application/json", "If-Match": version}
            connection.request("POST", endpoint, '{"selected_shape_index": 1}', headers)
            response = connection.getresponse()
            body = json.loads(response.read())
            assert response.status == expected
            if expected == 201:
                assert body["annotation"]["shapes"] == [polygon("dent")]
            else:
                assert "task_id" not in body
        assert path.with_suffix(".json").read_bytes() == before
    finally:
        connection.close()
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def test_handoff_routes_require_local_session_token(setup, tmp_path):
    service, manifest, item, _, path = setup
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(service, "test-token", tmp_path, set()))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
    endpoint = f"/api/manifests/{manifest}/items/{item}/segmentation-handoff"
    headers = {"X-Annotation-Token": "test-token", "Content-Type": "application/json"}
    try:
        connection.request("POST", endpoint, "{}")
        response = connection.getresponse()
        assert response.status == 401
        response.read()
        connection.request("POST", endpoint, "{}", headers)
        response = connection.getresponse()
        assert response.status == 201
        ticket = json.loads(response.read())
        task_endpoint = f"{endpoint}/{ticket['task_id']}"
        connection.request("GET", f"{task_endpoint}/image", headers=headers)
        response = connection.getresponse()
        assert response.status == 200 and response.getheader("Content-Type") == "image/png"
        assert response.read().startswith(b"\x89PNG")
        connection.request("POST", task_endpoint, json.dumps(handoff_result(ticket, polygon())), headers)
        response = connection.getresponse()
        assert response.status == 200 and json.loads(response.read())["saved"]
        assert json.loads(path.with_suffix(".json").read_text())["shapes"] == [polygon()]
    finally:
        connection.close()
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def test_geo_04a_obb_excluded_from_selected_and_whole_image_handoff(setup):
    service, manifest, item, _, path = setup
    obb = {**polygon(), "flags": {"annotation_obb": True}, "group_id": 6}
    ordinary = {**polygon(), "points": [[2, 2], [10, 2], [10, 8]]}
    hidden = {**ordinary, "mask": "opaque"}
    path.with_suffix(".json").write_text(json.dumps({"shapes": [obb, ordinary, hidden]}), encoding="utf8")
    handoffs = SegmentationHandoffs(service)
    for index in [0, 2]:
        with pytest.raises(ServiceError, match="無法送往"):
            handoffs.start(manifest, item, selected_shape_index=index)
    ticket = handoffs.start(manifest, item)
    assert ticket["annotation"]["shapes"] == [ordinary]
    with pytest.raises(ServiceError):
        handoffs.apply(manifest, item, ticket["task_id"], handoff_result(ticket, obb))
    handoffs.apply(manifest, item, ticket["task_id"], handoff_result(ticket, polygon()))
    saved = json.loads(path.with_suffix(".json").read_text())
    assert saved["shapes"] == [obb, polygon(), hidden]


def test_only_explicit_rectangle_prompts_sam_and_returns_actual_insert_index(setup):
    service, manifest, item, _, path = setup
    rectangle = {"shape_type": "rectangle", "label": "scratch", "points": [[2, 2], [9, 11]]}
    handoffs = SegmentationHandoffs(service)
    service.save_annotation(manifest, item, {"shapes": [rectangle]})
    assert not handoffs.start(manifest, item)["annotation"]["flags"]
    service.save_annotation(manifest, item, {"shapes": [polygon(), rectangle]})
    assert not handoffs.start(manifest, item, 0)["annotation"]["flags"]
    ticket = handoffs.start(manifest, item, 1)
    assert ticket["annotation"]["flags"] == {"annotation_sam_box": True}
    result = handoffs.apply(manifest, item, ticket["task_id"], handoff_result(ticket, polygon()))
    assert result["first_shape_index"] == 1
    assert "annotation_sam_box" not in path.with_suffix(".json").read_text()
