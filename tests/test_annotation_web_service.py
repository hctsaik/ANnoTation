from __future__ import annotations

import base64
import csv
import hashlib
import http.client
import io
import json
import os
import re
import sys
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest
from PIL import Image

from annotation_runtime import _manifest_db as manifest_db
from annotation_web.server import make_handler
from annotation_web.service import AnnotationService, ServiceError
from domain.core.models import AnnotationTask


@pytest.fixture
def service_and_dataset(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    data_dir = tmp_path / "app-data"
    monkeypatch.setenv("APP_DATA_DIR", str(data_dir))
    source = tmp_path / "synthetic-images"
    source.mkdir()
    Image.new("RGB", (32, 24), "#88aacc").save(source / "panel-a.png")
    service = AnnotationService(data_dir)
    created = service.create_dataset(
        {"folder_path": str(source), "manifest_name": "Synthetic inspection", "recursive": True}
    )
    return service, source, created


def test_local_source_preview_only_scans_selected_extensions(service_and_dataset):
    service, source, created = service_and_dataset
    nested = source / "production line"
    nested.mkdir()
    Image.new("RGB", (15, 10), "#112233").save(nested / "panel-b.JPG")
    (nested / "broken.jpg").write_text("not an image", encoding="utf-8")
    params = {"folder_path": str(source), "extensions": [".jpg"], "recursive": True}

    preview = service.preview_local_source(params)
    assert preview["formats"] == {".jpg": 2}
    assert preview["total"] == 2 and preview["unreadable"] == 1
    assert {item["path"] for item in preview["samples"]} == {"production line/panel-b.JPG", "production line/broken.jpg"}
    jpeg = next(item["jpeg"] for item in preview["samples"] if item["path"].endswith("panel-b.JPG"))
    assert base64.b64decode(jpeg).startswith(b"\xff\xd8")
    assert str(source) not in json.dumps(preview)
    assert service.preview_local_source({**params, "recursive": False})["total"] == 0
    assert [row["manifest_id"] for row in service.list_manifests()] == [created["manifest_id"]]
    with pytest.raises(ServiceError, match="至少選擇一種"):
        service.create_dataset({**params, "extensions": []})


def test_custom_extensions_preview_open_save_and_reopen(tmp_path, monkeypatch):
    data = tmp_path / "state"
    monkeypatch.setenv("APP_DATA_DIR", str(data))
    folder = tmp_path / "images"
    folder.mkdir()
    image = Image.new("RGBA", (24, 16), (20, 40, 60, 100))
    image.save(folder / "sample.myimg", format="PNG")
    image.save(folder / "photo.gif", format="GIF")
    (folder / "invalid.myimg").write_text("bad image")
    service = AnnotationService(data)
    params = {"folder_path": str(folder), "extensions": [".MYIMG", ".gif", ".myimg"]}

    preview = service.preview_local_source(params)
    assert preview["formats"] == {".myimg": 2, ".gif": 1}
    assert preview["unreadable"] == 1
    created = service.create_dataset(params)
    manifest = created["manifest_id"]
    items = service.workspace(manifest, {})["items"]
    assert {item["name"] for item in items} == {"sample.myimg", "photo.gif", "invalid.myimg"}
    item_id = next(item["item_id"] for item in items if item["name"] == "sample.myimg")
    payload, content_type = service.image(manifest, item_id)
    assert content_type == "image/png"
    gif_id = next(item["item_id"] for item in items if item["name"] == "photo.gif")
    preview, mime, revision = service.image_with_revision(manifest, gif_id)
    assert mime == "image/png" and preview.startswith(b"\x89PNG")
    assert revision == service.item_detail(manifest, gif_id)["image_revision"]
    with Image.open(io.BytesIO(payload)) as preview_image:
        assert preview_image.size == (24, 16)
        assert preview_image.getpixel((0, 0)) == (20, 40, 60, 100)
    annotation = {"shapes": [{"label": "target", "shape_type": "rectangle", "points": [[1, 2], [8, 9]]}]}
    assert service.save_annotation(manifest, item_id, annotation)["saved"]
    reopened = AnnotationService(data)
    assert reopened.item_detail(manifest, item_id)["annotation"]["shapes"][0]["label"] == "target"
    with pytest.raises(ServiceError, match="副檔名"):
        service.preview_local_source({**params, "extensions": ["../png"]})


def test_canvas_class_source_works_without_boxes_and_stays_within_manifest_root(tmp_path):
    source = tmp_path / "authorized-dataset"
    images = source / "train" / "images"
    images.mkdir(parents=True)
    Image.new("RGB", (36, 24)).save(images / "target.png")
    outside = tmp_path / "classes.txt"
    outside.write_text("outside-grant\n", encoding="utf-8")
    service = AnnotationService(tmp_path / "state")
    manifest_id = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    workspace = service.workspace(manifest_id, {})
    item_id = workspace["items"][0]["item_id"]
    assert workspace["labels"] == []

    def class_names():
        return service.item_detail(manifest_id, item_id)["item"]["class_source_labels"]

    assert class_names() == []
    (source / "data.yaml").write_text("names: {1: dent, 0: scratch}\n", encoding="utf-8")
    assert class_names() == ["scratch", "dent"]
    inside = source / "classes.txt"
    inside.write_text("stain\ncrack\n", encoding="utf-8")
    assert class_names() == ["stain", "crack"]
    if sys.platform != "win32":
        inside.unlink()
        inside.symlink_to(outside)
        assert class_names() == ["scratch", "dent"]
    assert service.workspace(manifest_id, {})["labels"] == []


def test_export_history_reveals_only_saved_output_paths(service_and_dataset, tmp_path, monkeypatch):
    service, _, created = service_and_dataset
    manifest_id = created["manifest_id"]
    exported = tmp_path / "output files" / "labels.csv"
    exported.parent.mkdir()
    exported.write_text("labels", encoding="utf-8")
    manifest_db.create_export_record(service.db_path, "export-fixture", manifest_id, "csv", str(exported), 1)
    calls = []
    if sys.platform == "win32":
        monkeypatch.setattr("annotation_web.service.os.startfile", lambda path: calls.append(path))
    else:
        monkeypatch.setattr("annotation_web.service.subprocess.run", lambda args, **kwargs: calls.append(args[-1]))
    assert service.exports(manifest_id)[0]["output_path"] == str(exported)
    assert service.reveal_export(manifest_id, "export-fixture") == {"opened": True}
    assert calls == [str(exported.parent.resolve())]
    with pytest.raises(ServiceError, match="找不到這筆"):
        service.reveal_export(manifest_id, str(tmp_path))


def test_local_dataset_image_and_annotation_round_trip(service_and_dataset):
    service, source, created = service_and_dataset
    assert created["item_count"] == 1

    item = service.list_manifests()[0]
    assert item["name"] == "Synthetic inspection"
    item_id = manifest_db.get_manifest_items(service.db_path, created["manifest_id"])[0]["item_id"]
    detail = service.item_detail(created["manifest_id"], item_id)
    assert detail["item"]["name"] == "panel-a.png"
    assert detail["annotation"]["imagePath"] == "panel-a.png"
    assert detail["annotation"]["imageData"] is None
    assert str(source) not in json.dumps(detail)

    item_id = detail["item"]["item_id"]
    image, content_type = service.image(created["manifest_id"], item_id)
    assert image.startswith(b"\x89PNG")
    assert content_type == "image/png"
    for invalid_points in (
        [[0, 0], [float("nan"), 12]],
        [[0, 0], [40, 20]],
    ):
        with pytest.raises(ServiceError, match="Rectangle coordinates are invalid"):
            service.save_annotation(
                created["manifest_id"],
                item_id,
                {"shapes": [{"label": "scratch", "shape_type": "rectangle", "points": invalid_points}]},
            )

    service.save_annotation(
        created["manifest_id"],
        item_id,
        {
            "version": "2.4.0",
            "flags": {},
            "shapes": [
                {
                    "label": "scratch",
                    "shape_type": "rectangle",
                    "points": [[2, 3], [14, 17]],
                    "score": None,
                },
                {
                    "label": "dent",
                    "shape_type": "polygon",
                    "points": [[3, 4], [18, 4], [18, 16]],
                },
            ],
        },
    )
    reopened = service.item_detail(created["manifest_id"], item_id)
    assert reopened["annotation"]["shapes"][0]["points"] == [[2, 3], [14, 17]]
    assert reopened["annotation"]["shapes"][1]["shape_type"] == "polygon"
    assert reopened["item"]["shape_count"] == 2

    labels = service.labels(created["manifest_id"])
    assert labels["label_map"] == {"scratch": 1, "dent": 1}
    assert labels["label_counts"] == {"scratch": 1, "dent": 1}
    assert str(source) not in json.dumps(labels)
    renamed = service.update_labels(created["manifest_id"], "rename", {"old": "scratch", "new": "scuff"})
    assert renamed["labels"]["label_map"] == {"dent": 1, "scuff": 1}
    merged = service.update_labels(created["manifest_id"], "merge", {"sources": ["scuff"], "target": "dent"})
    assert merged["labels"]["label_map"] == {"dent": 1}
    deleted = service.update_labels(created["manifest_id"], "delete", {"label": "dent"})
    assert deleted["labels"]["label_map"] == {}


def test_empty_sidecar_stays_pending_until_confirmed_as_negative(service_and_dataset):
    service, _source, created = service_and_dataset
    manifest_id = created["manifest_id"]
    item_id = service.workspace(manifest_id)["items"][0]["item_id"]

    service.save_annotation(manifest_id, item_id, {"shapes": []})
    assert service.workspace(manifest_id)["pending"] == 1
    assert service.items(manifest_id)[0]["has_annotation"] is False
    assert service.item_detail(manifest_id, item_id)["item"]["has_annotation"] is False

    service.review(manifest_id, item_id, "approved", negative=True)
    assert service.workspace(manifest_id)["annotated"] == 1
    assert service.items(manifest_id)[0]["has_annotation"] is True
    assert service.item_detail(manifest_id, item_id)["item"]["has_annotation"] is True

    service.review(manifest_id, item_id, "pending")
    assert service.workspace(manifest_id)["pending"] == 1


@pytest.mark.parametrize(("case", "reason"), [
    ("broken", "JSON"),
    ("duplicate", "JSON"),
    ("nonfinite", "JSON"),
    ("wrong-image", "另一張影像"),
    ("link", "符號連結"),
    ("embedded", "內嵌影像"),
    ("dimensions", "尺寸"),
    ("invalid-rectangle", "Rectangle shapes need"),
])
def test_read_only_sidecar_refuses_save_without_changing_hash(service_and_dataset, case, reason):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    path = source / "panel-a.json"
    original = {"imagePath": "panel-a.png", "shapes": [], "custom": {"lot": "17"}}
    if case == "broken":
        path.write_bytes(b'{"shapes": [')
    elif case == "duplicate":
        path.write_bytes(b'{"shapes": [{"label":"lost"}], "shapes": []}')
    elif case == "nonfinite":
        path.write_bytes(b'{"shapes": [], "custom": {"score": NaN}}')
    elif case == "link":
        target = source / "target.json"
        target.write_text(json.dumps(original), encoding="utf-8")
        path.symlink_to(target)
    else:
        original.update({
            "wrong-image": {"imagePath": "panel-b.png"},
            "embedded": {"imageData": "private-encoded-content"},
            "dimensions": {"imageWidth": 64, "imageHeight": 48},
            "invalid-rectangle": {"shapes": [{"label": "old", "shape_type": "rectangle", "points": []}]},
        }[case])
        path.write_text(json.dumps(original), encoding="utf-8")
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    detail = service.item_detail(manifest, item)
    assert "private-encoded-content" not in json.dumps(detail)
    with pytest.raises(ServiceError, match=reason):
        service.save_annotation(manifest, item, {"shapes": [], "imageData": None})
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before
    assert path.is_symlink() == (case == "link")
    assert reason in detail["annotation_read_only_reason"]


def test_protected_shapes_require_exact_order_and_content(service_and_dataset):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    path = source / "panel-a.json"
    a = {"label": "dent", "shape_type": "rectangle", "points": [[2, 3], [11, 13]]}
    b = {"label": "curve", "shape_type": "vendor_curve", "points": [[1, 3]], "custom": {"active": True}}
    c = {"label": "scratch", "shape_type": "rotation", "points": [[1, 2], [2, 3]], "direction": 0.2}
    d = {"label": "old", "shape_type": "polygon", "points": [[1, 2], [1, 2]]}
    corners = {**a, "points": [[11, 13], [11, 3], [2, 3], [2, 13]]}
    original = {"imagePath": "panel-a.png", "shapes": [b, a, c, d, corners], "extra": {"camera": 3}, "flags": {"ok": False}}
    path.write_text(json.dumps(original), encoding="utf-8")
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    for shapes in (
        [a, c, d], [b, a, c], [c, a, b, d], [b, b, a, c, d],
        [{**b, "custom": {"active": 1}}, a, c, d], [b, a, {**c, "direction": 0.4}, d],
        [b, a, c, {**d, "points": [[2, 3]]}], [b, a, c, d, {"shape_type": "unknown", "label": "x"}],
    ):
        with pytest.raises(ServiceError, match="受保護"):
            service.save_annotation(manifest, item, {"shapes": shapes})
        assert hashlib.sha256(path.read_bytes()).hexdigest() == before
    detail = service.item_detail(manifest, item)
    assert not detail.get("annotation_read_only_reason")
    moved = {**a, "points": [[3, 3], [12, 13]]}
    polygon = {"label": "human", "shape_type": "polygon", "points": [[0, 0], [32, 0], [32, 24]]}
    updated = [b, moved, c, d, corners, polygon]
    assert service.save_annotation(manifest, item, {"shapes": updated})["saved"]
    saved = json.loads(path.read_bytes())
    assert saved["shapes"] == updated
    assert saved["extra"] == original["extra"] and saved["flags"] == original["flags"]
    assert service.item_detail(manifest, item)["annotation"]["shapes"] == updated


@pytest.mark.parametrize("payload", [
    {"imageData": "data", "shapes": []},
    {"imageWidth": 33, "imageHeight": 24, "shapes": []},
    {"shapes": [{"shape_type": "polygon", "label": "defect", "points": [[0, 1], [1, 1], [2, 1]]}]},
    {"shapes": [{"shape_type": "polygon", "label": "defect", "points": [[0, 1], [1, 1], [2, 25]]}]},
    {"shapes": [{"shape_type": "point", "label": "defect", "points": [[False, 1]]}]},
    {"shapes": [{"shape_type": "rectangle", "label": "defect", "points": [[0, 1], ["4", 6]]}]},
    {"shapes": [{"shape_type": "new_kind", "label": "unknown", "points": [[1, 1]]}]},
])
def test_unsafe_new_annotation_cannot_overwrite_sidecar(service_and_dataset, payload):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    path = source / "panel-a.json"
    path.write_bytes(b'{"shapes": [], "flags": {"verified": true}}')
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    with pytest.raises(ServiceError):
        service.save_annotation(manifest, item, payload)
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before


@pytest.mark.parametrize("action", ["classification", "rename", "delete-unknown", "yolo", "yolo-unknown"])
def test_unsafe_sidecar_cannot_be_overwritten_by_other_writers(service_and_dataset, tmp_path, monkeypatch, action):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    path = source / "panel-a.json"
    opaque = action.endswith("-unknown")
    shape = {"label": "dent", "shape_type": "vendor" if opaque else "rectangle", "points": [[1, 2], [3, 4]]}
    path.write_text(json.dumps({"shapes": [shape], "imageData": None if opaque else "payload"}), encoding="utf-8")
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    if action.startswith("yolo"):
        model = tmp_path / "test.pt"
        model.write_bytes(b"fixture")
        prediction = SimpleNamespace(orig_shape=(24, 32), boxes=[])
        monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=lambda _: lambda *a, **kw: [prediction]))
        result = service.run_yolo(manifest, {"model_path": str(model), "overwrite": True})
        assert result["errors"] == 1 and result["ok"] == 0
    else:
        with pytest.raises(ServiceError, match="受保護" if opaque else "內嵌影像"):
            if action == "classification":
                service.save_classification(manifest, item, "new", model_score=0.9)
            elif action == "rename":
                service.update_labels(manifest, "rename", {"old": "dent", "new": "scratch"})
            else:
                service.update_labels(manifest, "delete", {"label": "dent"})
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before


def test_protected_exif_geometry_never_gets_silently_rotated(tmp_path):
    source = tmp_path / "rotated"
    source.mkdir()
    image = Image.new("RGB", (80, 40))
    exif = image.getexif()
    exif[274] = 6
    image.save(source / "sample.jpg", exif=exif)
    path = source / "sample.json"
    path.write_text(json.dumps({
        "imageWidth": 80, "imageHeight": 40, "imagePath": "sample.jpg",
        "shapes": [{"label": "x", "shape_type": "vendor", "points": [[60, 30]]}],
    }), encoding="utf-8")
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    service = AnnotationService(tmp_path / "data")
    manifest = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    detail = service.item_detail(manifest, item)
    assert "EXIF" in detail["annotation_read_only_reason"]
    with pytest.raises(ServiceError, match="EXIF"):
        service.save_annotation(manifest, item, detail["annotation"])
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before


def test_item_revisions_bind_image_and_annotation_bytes_but_exclude_review(service_and_dataset):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    image, sidecar = source / "panel-a.png", source / "panel-a.json"
    Image.new("RGB", (32, 24), "red").save(image, compress_level=0)

    def versions():
        detail = service.item_detail(manifest, item)
        assert str(source) not in json.dumps(detail)
        assert set(detail) == {"item", "annotation", "image_revision", "revision", "work_revision"}
        pair = detail["image_revision"], detail["revision"]
        assert all(re.fullmatch("[0-9a-f]{64}", value) for value in pair)
        assert pair[0] != pair[1]
        return pair

    missing = versions()
    assert versions() == missing and not sidecar.exists()
    sidecar.write_bytes(b'{"shapes":[]}')
    empty = versions()
    assert empty[0] == missing[0] and empty[1] != missing[1]
    stamp = sidecar.stat()
    sidecar.write_bytes(b'{"shapes":[] }')
    assert versions()[1] != empty[1]  # Even a JSON formatting change counts.
    sidecar.write_bytes(b'{"shapes":[]}')
    os.utime(sidecar, ns=(stamp.st_atime_ns, stamp.st_mtime_ns + 1000000000))
    assert versions() == empty
    prediction = service._prediction_revision(image)
    service.review(manifest, item, "rejected", "review only")
    assert versions() == empty
    assert service._prediction_revision(image).review_digest != prediction.review_digest
    sidecar.unlink()
    assert versions() == missing
    stamp = image.stat()
    Image.new("RGB", (32, 24), "blue").save(image, compress_level=0)
    os.utime(image, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
    assert (image.stat().st_size, image.stat().st_mtime_ns) == (stamp.st_size, stamp.st_mtime_ns)
    changed = versions()
    assert changed[0] != missing[0] and changed[1] != missing[1]
    original = image.read_bytes()
    image.unlink()
    image.write_bytes(original)
    assert versions() == changed


def test_item_revisions_are_scoped_to_the_item_and_not_computed_for_lists(service_and_dataset, monkeypatch):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    row = manifest_db.get_manifest_items(service.db_path, manifest)[0]
    second = {**row, "item_id": "another-item", "file_path": str(source / "panel-b.png")}
    (source / "panel-b.png").write_bytes((source / "panel-a.png").read_bytes())
    manifest_db.add_manifest_items(service.db_path, manifest, [second])
    a, b = [service.item_detail(manifest, entry["item_id"]) for entry in (row, second)]
    assert a["image_revision"] != b["image_revision"] and a["revision"] != b["revision"]
    monkeypatch.setattr(service, "_item_revisions", lambda *_: pytest.fail("list hashed an item"))
    for items in (service.items(manifest), service.workspace(manifest)["items"]):
        assert len(items) == 2
        assert all("image_revision" not in entry and "revision" not in entry for entry in items)


@pytest.mark.parametrize("changing", ["annotation", "image", "continuous"])
def test_item_revisions_retry_a_torn_read_once_then_report_conflict(service_and_dataset, monkeypatch, changing):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    read_source = service._read_annotation_source
    reads = 0

    def read_then_replace(path):
        nonlocal reads
        value = read_source(path)
        reads += 1
        if changing == "image" and reads == 1:
            Image.new("RGB", (40, 30), "blue").save(path)
        elif changing == "continuous" or (changing == "annotation" and reads == 1):
            path.with_suffix(".json").write_text(json.dumps({"shapes": [], "generation": reads}), encoding="utf-8")
        return value

    monkeypatch.setattr(service, "_read_annotation_source", read_then_replace)
    if changing == "continuous":
        with pytest.raises(ServiceError) as caught:
            service.item_detail(manifest, item)
        assert caught.value.status == 409 and str(source) not in caught.value.message
        assert reads == 2
        assert json.loads((source / "panel-a.json").read_bytes())["generation"] == 2
    else:
        detail = service.item_detail(manifest, item)
        assert reads == 2
        if changing == "annotation":
            assert detail["annotation"]["generation"] == 1
        else:
            assert (detail["item"]["width"], detail["item"]["height"]) == (40, 30)
        assert detail == service.item_detail(manifest, item)


@pytest.fixture
def annotation_endpoint(service_and_dataset, tmp_path):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    endpoint = f"/api/manifests/{manifest}/items/{item}"
    origin = "http://127.0.0.1:5173"
    handler = make_handler(service, "test-token", tmp_path / "dist", {origin})
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()

        def request(method, body=None, *, match=None, headers=None, image=False):
            client = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
            try:
                url = endpoint + "/image" if image else endpoint if method == "GET" else endpoint + "/annotation"
                data = json.dumps(body) if body is not None else None
                fields = {"Origin": origin, "X-Annotation-Token": "test-token", **(headers or {})}
                if match is not None:
                    fields["If-Match"] = match
                client.request(method, url, body=data, headers=fields)
                response = client.getresponse()
                raw = response.read()
                assert str(source).encode() not in raw
                if image:
                    return response.status, raw, response.headers
                return response.status, json.loads(raw) if raw else {}, response.headers
            finally:
                client.close()

        try:
            yield request, source
        finally:
            server.shutdown()
            thread.join(timeout=5)


@pytest.mark.parametrize(("points", "reason"), [
    (None, "座標"),
    ([], "至少"),
    ([[1, 2], [3, 4]], "至少"),
    ([[1, 1], [14, 1], [14, 1], [7, 10]], "重複"),
    ([[1, 1], [14, 1], [7, 10], [14, 1], [1, 10]], "重複"),
    ([[1, 1], [14, 1], [7, 10], [1, 1]], "重複"),
    ([[1, 1], [2, 2], [3, 3]], "共線"),
    ([[0, 0], [20, 20], [0, 20], [20, 0]], "自交"),
    ([[0, 0], [30, 0], [0, 20], [20, 20]], "自交"),  # closing edge, non-zero signed area
    ([[0, 0], [30, 0], [30, 20], [15, 0], [0, 20]], "自交"),
    ([[0, 0], [30, 0], [15, 0], [15, 20], [0, 20]], "自交"),
    ([[0, 0], ["2", 0], [0, 8]], "有限"),
    ([[0, 0], [True, 0], [0, 8]], "有限"),
    ([[0, 0], [None, 0], [0, 8]], "有限"),
    ([[0, 0], [float("nan"), 0], [0, 8]], "有限"),
    ([[0, 0], [0, float("inf")], [0, 8]], "有限"),
    ([[0, 0], [3], [0, 8]], "座標"),
    ([[0, 0], [3, 1, 4], [0, 8]], "座標"),
    ([[0, 0], [-0.01, 2], [0, 8]], "超出"),
    ([[0, 0], [32.01, 0], [0, 8]], "超出"),
    ([[0, 0], [4, -0.01], [0, 8]], "超出"),
    ([[0, 0], [4, 0], [0, 24.01]], "超出"),
])
def test_geo_03b_invalid_polygon_put_identifies_object_without_replacing_file(annotation_endpoint, points, reason):
    request, source = annotation_endpoint
    path = source / "panel-a.json"
    rectangle = {"label": "dent", "shape_type": "rectangle", "points": [[0, 0], [8, 8]]}
    path.write_text(json.dumps({"shapes": [rectangle], "extra": {"owner": "original"}}), encoding="utf-8")
    revision = request("GET")[1]["revision"]
    before = hashlib.sha256(path.read_bytes()).digest()
    original_inode = path.stat().st_ino
    polygon = {"shape_type": "polygon", "label": "scratch", "points": points}
    status, error, _ = request("PUT", {"shapes": [rectangle, polygon]}, match=f'"{revision}"')
    assert hashlib.sha256(path.read_bytes()).digest() == before
    assert path.stat().st_ino == original_inode
    assert status == 422 and "第 2 個物件" in error["error"] and reason in error["error"]
    assert request("GET")[1]["revision"] == revision


def test_geo_03b_python_caller_cannot_repeat_first_vertex_with_a_tuple(service_and_dataset):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    polygon = {"shape_type": "polygon", "label": "region", "points": [[0, 0], [32, 0], [0, 24], (0, 0)]}
    with pytest.raises(ServiceError, match="第 1 個物件.*重複"):
        service.save_annotation(manifest, item, {"shapes": [polygon]})
    assert not (source / "panel-a.json").exists()


def test_geo_03b_rejected_polygon_edit_keeps_revision_for_corrected_retry(annotation_endpoint):
    request, source = annotation_endpoint
    path = source / "panel-a.json"
    original = {"shape_type": "polygon", "label": "region", "points": [[0, 0], [32, 0], [0, 24]],
                "custom": {"source": "old"}, "group_id": 0, "score": 0.75}
    status, saved, _ = request("PUT", {"shapes": [original]}, match='"' + request("GET")[1]["revision"] + '"')
    assert status == 200
    version = '"' + saved["revision"] + '"'
    before = path.read_bytes()
    bad = {**original, "points": [[0, 0], [32, 0], [0, 24], [20, 24]]}
    status, error, _ = request("PUT", {"shapes": [bad]}, match=version)
    assert status == 422 and "第 1 個物件" in error["error"] and "自交" in error["error"]
    assert path.read_bytes() == before
    good = {**original, "points": [[0, 0], [16, 0], [32, 0], [15.25, 6.5], [0, 24]]}
    assert request("PUT", {"shapes": [good]}, match=version)[0] == 200
    assert request("GET")[1]["annotation"]["shapes"] == [good]


def test_geo_01b_protected_polygons_must_survive_sibling_edits_in_order(annotation_endpoint):
    request, source = annotation_endpoint
    path = source / "panel-a.json"
    triangle = {"shape_type": "polygon", "label": "old", "points": [[0, 0], [12, 0], [8, 14]]}
    crossed = {**triangle, "points": [[0, 0], [30, 0], [0, 20], [20, 20]], "extra": {"a": True}}
    repeated = {**triangle, "points": [[0, 0], [12, 0], [12, 0], [8, 14]]}
    masked = {**triangle, "mask_patch": {"x": 3, "y": 4}}
    rotated = {**triangle, "flags": {"annotation_obb": True}}
    vendor = {"shape_type": "vendor_curve", "label": "custom", "knots": [1, 2]}
    protected = [crossed, repeated, masked, rotated, vendor]
    path.write_text(json.dumps({"shapes": [*protected, triangle], "lot": "A01"}), encoding="utf-8")
    detail = request("GET")[1]
    assert not detail.get("annotation_read_only_reason")
    version = '"' + detail["revision"] + '"'
    before = hashlib.sha256(path.read_bytes()).digest()
    for shapes in (
        protected[1:], [triangle, *protected[1:]], [repeated, crossed, *protected[2:]],
        [{**crossed, "label": "changed"}, *protected[1:]], [*protected, crossed],
        [crossed, repeated, rotated, vendor], [crossed, repeated, masked, vendor],
    ):
        status, error, _ = request("PUT", {"shapes": [*shapes, triangle]}, match=version)
        assert status == 422 and "受保護" in error["error"] and "個物件" in error["error"]
        assert hashlib.sha256(path.read_bytes()).digest() == before
    edited = {**triangle, "points": [[1, 1], [13, 1], [9, 15]]}
    assert request("PUT", {"shapes": [edited, *protected]}, match=version)[0] == 200
    reopened = request("GET")[1]["annotation"]
    assert reopened["shapes"] == [edited, *protected] and reopened["lot"] == "A01"


def test_geo_01b_legacy_closing_point_survives_unchanged_only(annotation_endpoint):
    request, source = annotation_endpoint
    path = source / "panel-a.json"
    old = {"shape_type": "polygon", "label": "region", "points": [[0, 0], [32, 0], [0, 24], [0, 0]]}
    other = {"shape_type": "rectangle", "label": "other", "points": [[0, 0], [10, 10]]}
    path.write_text(json.dumps({"shapes": [old]}), encoding="utf-8")
    version = '"' + request("GET")[1]["revision"] + '"'
    status, saved, _ = request("PUT", {"shapes": [other, old]}, match=version)
    assert status == 200 and json.loads(path.read_bytes())["shapes"] == [other, old]
    version = '"' + saved["revision"] + '"'
    before = path.read_bytes()
    for shapes in ([old, old], [{**old, "label": "new"}], [{**old, "points": [*old["points"], [0, 0]]}]):
        status, error, _ = request("PUT", {"shapes": shapes}, match=version)
        assert status == 422 and "重複" in error["error"]
        assert path.read_bytes() == before
    normalized = {**old, "label": "new", "points": old["points"][:-1]}
    assert request("PUT", {"shapes": [other, normalized]}, match=version)[0] == 200
    assert request("GET")[1]["annotation"]["shapes"] == [other, normalized]


def test_image_response_revision_matches_its_bytes_across_same_name_replacement(annotation_endpoint):
    request, source = annotation_endpoint
    path = source / "panel-a.png"
    initial = request("GET")[1]["image_revision"]
    status, body, headers = request("GET", image=True)
    assert status == 200 and body == path.read_bytes()
    assert headers["X-Image-Revision"] == initial
    assert "x-image-revision" in headers["Access-Control-Expose-Headers"].lower()
    Image.new("RGB", (32, 24), "red").save(path)
    status, changed, headers = request("GET", image=True)
    assert status == 200 and changed == path.read_bytes() and body != changed
    assert headers["X-Image-Revision"] == request("GET")[1]["image_revision"] != initial


def test_conditional_annotation_preflight_and_consecutive_saves(annotation_endpoint):
    request, source = annotation_endpoint
    status, _, headers = request("OPTIONS", headers={
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "content-type,if-match,x-annotation-token",
    })
    assert status == 204 and "PUT" in headers["Access-Control-Allow-Methods"]
    assert "if-match" in headers["Access-Control-Allow-Headers"].lower()
    assert request("OPTIONS", headers={"Origin": "https://untrusted.example"})[0] == 403
    status, detail, _ = request("GET")
    assert status == 200
    revision = detail["revision"]
    for number in (1, 2):
        body = {"shapes": [], "flags": {"generation": number}}
        status, saved, _ = request("PUT", body, match=f'"{revision}"')
        assert status == 200 and saved["saved"] and saved["revision"] != revision
        revision = saved["revision"]
        fresh = request("GET")[1]
        assert fresh["revision"] == revision and fresh["image_revision"] == detail["image_revision"]
        assert fresh["annotation"]["flags"] == body["flags"]
        assert "revision" not in json.loads((source / "panel-a.json").read_bytes())
    # An old client can still write without the header.
    assert request("PUT", {"shapes": [], "flags": {"legacy": True}})[0] == 200
    assert request("GET")[1]["annotation"]["flags"] == {"legacy": True}


@pytest.mark.parametrize("external", ["created", "changed", "deleted", "damaged", "image"])
def test_conditional_annotation_rejects_stale_put_without_overwriting(annotation_endpoint, external):
    request, source = annotation_endpoint
    path = source / "panel-a.json"
    image = source / "panel-a.png"
    if external != "created":
        path.write_bytes(b'{"shapes": [], "flags": {"owner": "original"}}')
    detail = request("GET")[1]
    if external == "image":
        Image.new("RGB", (32, 24), "purple").save(image)
    elif external == "deleted":
        path.unlink()
    elif external == "damaged":
        path.write_bytes(b'{"shapes": [')
    else:
        path.write_bytes(b'{ "shapes": [], "flags": {"owner": "external"} }\n')
    before = {f.name: f.read_bytes() for f in source.iterdir() if f.is_file()}
    status, error, _ = request("PUT", detail["annotation"], match='"' + detail["revision"] + '"')
    assert status == 409 and error["error"]
    assert {f.name: f.read_bytes() for f in source.iterdir() if f.is_file()} == before


def test_conditional_annotation_bad_headers_never_become_unconditional(annotation_endpoint):
    request, source = annotation_endpoint
    revision = request("GET")[1]["revision"]
    quoted = f'"{revision}"'
    for invalid in ("", "*", revision, '""', f"W/{quoted}", f"{quoted}, {quoted}"):
        assert request("PUT", {"shapes": []}, match=invalid)[0] == 400
    assert request("PUT", {"shapes": []}, match=quoted, headers={"if-match": quoted})[0] == 400
    assert request("PUT", {"shapes": []}, match=quoted, headers={"X-Annotation-Token": ""})[0] == 401
    assert not (source / "panel-a.json").exists()


@pytest.mark.parametrize("changed", ["json", "image"])
def test_conditional_annotation_rechecks_after_fsync_and_cleans_tempfile(service_and_dataset, monkeypatch, changed):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    path = source / "panel-a.json"
    path.write_bytes(b'{"shapes":[]}')
    revision = service.item_detail(manifest, item)["revision"]
    original_sync = os.fsync
    external = b'{"shapes": [], "from": "external"}'

    def modify_before_replace(fd):
        original_sync(fd)
        if changed == "json":
            path.write_bytes(external)
        else:
            Image.new("RGB", (32, 24), "green").save(source / "panel-a.png")

    monkeypatch.setattr("annotation_web.service.os.fsync", modify_before_replace)
    with pytest.raises(ServiceError) as caught:
        service.save_annotation(manifest, item, {"shapes": []}, expected_revision=revision)
    assert caught.value.status == 409
    assert path.read_bytes() == (external if changed == "json" else b'{"shapes":[]}')
    assert not list(source.glob("*.tmp"))


def test_conditional_annotation_simultaneous_clients_only_one_wins(annotation_endpoint):
    from concurrent.futures import ThreadPoolExecutor

    request, source = annotation_endpoint
    revision = request("GET")[1]["revision"]
    gate = threading.Barrier(2, timeout=5)

    def save(owner):
        gate.wait()
        status, data, _ = request("PUT", {"shapes": [], "flags": {"owner": owner}}, match=f'"{revision}"')
        return status, owner, data

    with ThreadPoolExecutor(max_workers=2) as pool:
        winner, loser = sorted(pool.map(save, ("first", "second")))
    assert (winner[0], loser[0]) == (200, 409)
    assert json.loads((source / "panel-a.json").read_bytes())["flags"]["owner"] == winner[1]
    assert winner[2]["revision"] == request("GET")[1]["revision"]


def test_conditional_annotation_response_never_adopts_a_later_external_edit(annotation_endpoint, monkeypatch):
    request, source = annotation_endpoint
    path = source / "panel-a.json"
    revision = request("GET")[1]["revision"]
    (source / "panel-a.png.review.json").write_bytes(b'{"status":"approved"}')
    external = b'{"shapes":[],"flags":{"owner":"external"}}'
    replace = os.replace
    committed = []

    def edit_just_after_replace(src, dst):
        replace(src, dst)
        if Path(dst) == path:
            committed.append(path.read_bytes())
            path.write_bytes(external)

    with monkeypatch.context() as editor:
        editor.setattr("annotation_web.service.os.replace", edit_just_after_replace)
        status, saved, _ = request("PUT", {"shapes": [], "flags": {"owner": "我"}}, match=f'"{revision}"')
    assert status == 200 and saved["review_status"] == "approved"
    assert len(committed) == 1 and json.loads(committed[0])["flags"]["owner"] == "我"
    assert saved["revision"] != request("GET")[1]["revision"]
    assert request("PUT", {"shapes": []}, match='"' + saved["revision"] + '"')[0] == 409
    assert path.read_bytes() == external
    path.write_bytes(committed[0])
    assert saved["revision"] == request("GET")[1]["revision"]


def test_conditional_annotation_failed_replace_preserves_revision_for_retry(annotation_endpoint, monkeypatch):
    request, source = annotation_endpoint
    path = source / "panel-a.json"
    original = b'{"shapes": [], "custom": "preserve"}'
    path.write_bytes(original)
    revision = request("GET")[1]["revision"]

    def disk_full(*args):
        raise OSError(28, "No space left on device")

    with monkeypatch.context() as storage:
        storage.setattr("annotation_web.service.os.replace", disk_full)
        assert request("PUT", {"shapes": []}, match=f'"{revision}"')[0] == 500
    assert path.read_bytes() == original and not list(source.glob("*.tmp"))
    assert request("GET")[1]["revision"] == revision
    status, saved, _ = request("PUT", {"shapes": []}, match=f'"{revision}"')
    assert status == 200 and saved["revision"] == request("GET")[1]["revision"]
    assert json.loads(path.read_bytes())["custom"] == "preserve"


def _slice_draft(item_ids, **overrides):
    return {
        "name": "  夜班待審  ",
        "filters": {
            "label": "scratch", "confidence": "low", "review": "pending",
            "folder": "", "query": "  sample  ", "triage": "pending-low",
        },
        "itemIds": item_ids,
        "selectedId": item_ids[0] if item_ids else None,
        **overrides,
    }


def test_analysis_slices_preserve_membership_after_restart_and_are_scoped_to_the_dataset(service_and_dataset):
    service, source, created = service_and_dataset
    manifest_id = created["manifest_id"]
    other = service.create_dataset({"folder_path": str(source), "manifest_name": "Different dataset"})
    other_id = other["manifest_id"]
    item_id = service.workspace(manifest_id)["items"][0]["item_id"]
    draft = _slice_draft([item_id])

    record = service.save_analysis_slice(manifest_id, draft)
    assert record["name"] == "夜班待審"
    assert record["filters"] == draft["filters"]
    assert record["itemIds"] == [item_id]
    assert record["selectedId"] == item_id
    assert record["createdAt"].endswith("+00:00")
    assert service.list_analysis_slices(other_id) == {"slices": [], "unreadableCount": 0}
    service.delete_analysis_slice(other_id, record["id"])
    with pytest.raises(ServiceError, match="不屬於此資料集"):
        service.save_analysis_slice(other_id, draft)

    service.review(manifest_id, item_id, "approved")
    (source / "panel-a.png").unlink()
    reopened = AnnotationService(service.data_dir)
    assert reopened.list_analysis_slices(manifest_id) == {"slices": [record], "unreadableCount": 0}
    reopened.delete_analysis_slice(manifest_id, record["id"])
    reopened.delete_analysis_slice(manifest_id, record["id"])
    assert reopened.list_analysis_slices(manifest_id) == {"slices": [], "unreadableCount": 0}


def test_analysis_slices_validate_and_keep_healthy_records_when_storage_fails(service_and_dataset, monkeypatch):
    service, _, created = service_and_dataset
    manifest_id = created["manifest_id"]
    item_id = service.workspace(manifest_id)["items"][0]["item_id"]
    draft = _slice_draft([item_id])
    previous = service.save_analysis_slice(manifest_id, draft)

    for invalid in (
        {**draft, "name": " \t "},
        {**draft, "filters": {**draft["filters"], "confidence": ["unexpected"]}},
        {**draft, "selectedId": "not-in-slice"},
        {**draft, "itemIds": [item_id, item_id]},
        {**draft, "itemIds": ["../other"]},
        _slice_draft([]),
    ):
        with pytest.raises(ServiceError) as rejected:
            service.save_analysis_slice(manifest_id, invalid)
        assert rejected.value.status == 400

    directory = service.data_dir / "analysis-slices-v1" / manifest_id
    broken_path = directory / ("a" * 32 + ".json")
    broken_path.write_text("{broken-json", encoding="utf-8")

    def disk_full(*_args):
        raise OSError("simulated disk full")

    with monkeypatch.context() as broken_storage:
        broken_storage.setattr("annotation_web.service.os.replace", disk_full)
        with pytest.raises(ServiceError) as failed:
            service.save_analysis_slice(manifest_id, _slice_draft([item_id], name="Other"))
        assert failed.value.status == 507

    assert service.list_analysis_slices(manifest_id) == {"slices": [previous], "unreadableCount": 1}
    assert broken_path.read_text(encoding="utf-8") == "{broken-json"
    assert not list(directory.glob("*.tmp"))


def test_lv_duplicate_handoff_pair_context_is_path_free_and_survives_restart(tmp_path: Path):
    app_data = tmp_path / "app-data"
    images = tmp_path / "lv_labeling_handoff" / "duplicate_batch" / "images"
    images.mkdir(parents=True)
    pair_paths = [images / "first.png", images / "second.png"]
    Image.new("RGB", (20, 16), "#aa2244").save(pair_paths[0])
    Image.new("RGB", (20, 16), "#22aa44").save(pair_paths[1])
    shas = [hashlib.sha256(path.read_bytes()).hexdigest() for path in pair_paths]
    renamed_paths = [images / f"{sha}.png" for sha in shas]
    for path, renamed in zip(pair_paths, renamed_paths):
        path.replace(renamed)
    pair_paths = renamed_paths
    spec = {
        "handoff_id": "duplicate_batch",
        "version": 1,
        "source": "duplicate",
        "task": "verify",
        "instructions": "Review the two images; never delete them automatically.",
        "payload": {
            "kind": "duplicate_pair_review",
            "method": "embedding",
            "cross_split_only": True,
            "pairs": [{
                "left_sha256": shas[0],
                "right_sha256": shas[1],
                "left_filename": "C:\\private\\panel-train.png",
                "right_filename": "panel-test.png",
                "left_split": "train",
                "right_split": "test",
                "distance": 0.0125,
            }],
        },
        "items": [
            {"sha256": shas[0], "filename": "panel-train.png", "image": f"images/{pair_paths[0].name}"},
            {"sha256": shas[1], "filename": "panel-test.png", "image": f"images/{pair_paths[1].name}"},
        ],
    }
    (images.parent / "_handoff.json").write_text(json.dumps(spec), encoding="utf-8")
    service = AnnotationService(app_data)
    created = service.create_dataset({
        "folder_path": str(images), "manifest_name": "Duplicate pair review", "recursive": True,
    })

    first_workspace = service.workspace(created["manifest_id"])
    context = first_workspace["handoff_context"]
    assert context["kind"] == "duplicate_pair_review"
    assert context["task"] == "verify"
    assert context["method"] == "embedding"
    assert context["cross_split_only"] is True
    assert context["pairs"] == [{
        "left_item_id": next(item["item_id"] for item in first_workspace["items"] if item["name"] == pair_paths[0].name),
        "right_item_id": next(item["item_id"] for item in first_workspace["items"] if item["name"] == pair_paths[1].name),
        "left_filename": "panel-train.png",
        "right_filename": "panel-test.png",
        "left_split": "train",
        "right_split": "test",
        "distance": 0.0125,
    }]
    assert context["instructions"] == "Review the two images; never delete them automatically."
    assert str(tmp_path) not in json.dumps(first_workspace)

    left_item = next(item for item in first_workspace["items"] if item["name"] == pair_paths[0].name)
    right_item = next(item for item in first_workspace["items"] if item["name"] == pair_paths[1].name)
    service.save_classification(created["manifest_id"], left_item["item_id"], "keep")
    service.save_classification(created["manifest_id"], right_item["item_id"], "drop")
    with (images.parent / "answers.csv").open(encoding="utf-8", newline="") as handle:
        answers = {row["sha256"]: row["label"] for row in csv.DictReader(handle)}
    assert answers == {shas[0]: "keep", shas[1]: "drop"}
    assert str(tmp_path) not in (images.parent / "answers.csv").read_text(encoding="utf-8")

    reopened = AnnotationService(app_data).workspace(created["manifest_id"])
    assert reopened["handoff_context"] == context
    assert {item["item_id"]: item["classification"] for item in reopened["items"]} == {
        left_item["item_id"]: "keep", right_item["item_id"]: "drop",
    }


def test_local_dataset_scans_supported_formats_recursively_or_root_only(
    tmp_path: Path,
):
    source = tmp_path / "format-matrix"
    nested = source / "nested"
    nested.mkdir(parents=True)
    formats = {
        ".jpg": "JPEG",
        ".jpeg": "JPEG",
        ".png": "PNG",
        ".bmp": "BMP",
        ".webp": "WEBP",
        ".tif": "TIFF",
        ".tiff": "TIFF",
    }
    for index, (extension, image_format) in enumerate(formats.items()):
        Image.new("RGB", (16, 12), (20 + index * 20, 90, 160)).save(
            source / f"root-{index}{extension}", format=image_format,
        )
    Image.new("RGB", (16, 12), "#aa5500").save(source / "upper.PNG", format="PNG")
    Image.new("RGB", (16, 12), "#0055aa").save(nested / "nested.jpeg", format="JPEG")
    (source / "ignore.gif").write_bytes(b"not part of the supported image matrix")
    (source / "notes.txt").write_text("ignore this", encoding="utf-8")
    source_files = [path for path in source.rglob("*") if path.is_file()]
    source_hashes = {path: hashlib.sha256(path.read_bytes()).hexdigest() for path in source_files}
    service = AnnotationService(tmp_path / "format-matrix-app-data")

    recursive = service.create_dataset({
        "folder_path": str(source), "manifest_name": "All formats recursive", "recursive": True,
    })
    recursive_items = manifest_db.get_manifest_items(service.db_path, recursive["manifest_id"])
    recursive_names = {Path(item["file_path"]).relative_to(source).as_posix() for item in recursive_items}
    expected_recursive = {f"root-{index}{extension}" for index, extension in enumerate(formats)}
    expected_recursive |= {"upper.PNG", "nested/nested.jpeg"}
    assert recursive["item_count"] == len(expected_recursive) == 9
    assert recursive_names == expected_recursive
    assert {(item["width"], item["height"]) for item in recursive_items} == {(16, 12)}

    root_only = service.create_dataset({
        "folder_path": str(source), "manifest_name": "All formats root only", "recursive": False,
    })
    root_items = manifest_db.get_manifest_items(service.db_path, root_only["manifest_id"])
    root_names = {Path(item["file_path"]).relative_to(source).as_posix() for item in root_items}
    assert root_only["item_count"] == len(expected_recursive) - 1
    assert root_names == expected_recursive - {"nested/nested.jpeg"}
    assert {path: hashlib.sha256(path.read_bytes()).hexdigest() for path in source_files} == source_hashes


def test_tiff_browser_preview_is_png_and_preserves_source(tmp_path: Path):
    source = tmp_path / "tiff-preview"
    source.mkdir()
    tiff_path = source / "panel.tiff"
    Image.new("RGB", (16, 12), "#335577").save(tiff_path, format="TIFF")
    source_hash = hashlib.sha256(tiff_path.read_bytes()).hexdigest()
    service = AnnotationService(tmp_path / "tiff-preview-app-data")
    created = service.create_dataset({
        "folder_path": str(source), "manifest_name": "TIFF browser preview", "recursive": True,
    })
    item = manifest_db.get_manifest_items(service.db_path, created["manifest_id"])[0]

    image_bytes, content_type = service.image(created["manifest_id"], item["item_id"])

    assert content_type == "image/png"
    assert image_bytes.startswith(b"\x89PNG\r\n\x1a\n")
    with Image.open(io.BytesIO(image_bytes)) as preview:
        assert preview.format == "PNG"
        assert preview.size == (16, 12)
    assert hashlib.sha256(tiff_path.read_bytes()).hexdigest() == source_hash


def test_rotated_jpeg_uses_display_coordinates_for_read_save_prediction_and_export(tmp_path, monkeypatch):
    source = tmp_path / "rotated-source"
    source.mkdir()
    original_bytes = {}
    for name in ("legacy", "raw", "ambiguous", "new"):
        path = source / f"{name}.jpg"
        image = Image.new("RGB", (80, 40), "#335577")
        exif = image.getexif()
        exif[274] = 6
        image.save(path, exif=exif)
        original_bytes[name] = path.read_bytes()
    sidecar_bytes = {}
    for name, dimensions, points in (
        ("legacy", (40, 80), [[5, 50], [20, 60]]),
        ("raw", (80, 40), [[50, 5], [60, 20]]),
        ("ambiguous", (80, 40), [[5, 8], [20, 30]]),
    ):
        path = source / f"{name}.json"
        path.write_text(json.dumps({
            "imagePath": f"{name}.jpg", "imageWidth": dimensions[0], "imageHeight": dimensions[1],
            "shapes": [{"shape_type": "rectangle", "label": "defect", "points": points}],
        }), encoding="utf-8")
        sidecar_bytes[name] = path.read_bytes()

    service = AnnotationService(tmp_path / "rotated-app-data")
    manifest = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    assert {(row["width"], row["height"]) for row in service.preview_local_source({"folder_path": str(source)})["samples"]} == {(40, 80)}
    items = {row["name"]: row for row in service.workspace(manifest, {})["items"]}
    assert {(row["width"], row["height"]) for row in items.values()} == {(40, 80)}
    expected = {"legacy": [[5, 50], [20, 60]], "raw": [[20, 50], [35, 60]], "ambiguous": [[5, 8], [20, 30]]}
    for name, points in expected.items():
        item_id = items[f"{name}.jpg"]["item_id"]
        detail = service.item_detail(manifest, item_id)["annotation"]
        assert (detail["imageWidth"], detail["imageHeight"]) == (40, 80)
        assert detail["shapes"][0]["points"] == points
        assert items[f"{name}.jpg"]["shapes"][0]["points"] == points
        assert (source / f"{name}.json").read_bytes() == sidecar_bytes[name]

    def predict(path):
        with Image.open(path) as image:
            assert image.size == (40, 80) and image.getexif().get(274, 1) == 1
        assert path.name == "new.jpg"
        return [{"shape_type": "rectangle", "label": "defect", "points": [[5, 50], [20, 60]], "score": 0.95}]

    monkeypatch.setattr(service, "_prediction_provider", lambda *_args: ("python", "fixture", predict))
    new_item = items["new.jpg"]["item_id"]
    predicted = service.preview_model(manifest, {"item_ids": [new_item]})
    assert predicted["items"][0]["status"] == "ready"
    assert service.apply_model(manifest, {"preview_id": predicted["preview_id"]})["applied"] == 1
    assert json.loads((source / "new.json").read_bytes())["imageHeight"] == 80

    legacy_id = items["legacy.jpg"]["item_id"]
    original_detail = service.item_detail(manifest, legacy_id)["annotation"]
    original_detail["shapes"][0]["points"] = [[6, 50], [21, 60]]
    assert service.save_annotation(manifest, legacy_id, original_detail)["saved"]
    saved = json.loads((source / "legacy.json").read_bytes())
    assert (saved["imageWidth"], saved["imageHeight"], saved["shapes"][0]["points"]) == (40, 80, [[6, 50], [21, 60]])

    output = tmp_path / "export"
    formats = ["coco_json", "yolo_txt", "pascal_voc"]
    scope = service.export_preview(manifest, formats)
    assert scope["included_items"] == 4
    result = service.export(manifest, {"export_formats": formats, "export_dir": str(output), "scope_revision": scope["revision"]})
    assert result["mode"] == "done"
    coco = json.loads((output / "coco_json" / "all.json").read_bytes())
    coco_image = next(item for item in coco["images"] if item["file_name"].endswith("/legacy.jpg"))
    assert (coco_image["width"], coco_image["height"]) == (40, 80)
    coco_bbox = next(annotation["bbox"] for annotation in coco["annotations"] if annotation["image_id"] == coco_image["id"])
    assert coco_bbox == [6, 50, 15, 10]
    assert (output / "yolo_txt" / "labels" / "all" / "legacy.txt").read_text().split() == ["0", "0.337500", "0.687500", "0.375000", "0.125000"]
    for path in (
        output / "coco_json" / coco_image["file_name"],
        output / "yolo_txt" / "images" / "all" / "legacy.jpg",
        output / "pascal_voc" / "JPEGImages" / "legacy.jpg",
    ):
        with Image.open(path) as exported:
            assert exported.size == (40, 80) and exported.getexif().get(274, 1) == 1
    assert {name: (source / f"{name}.jpg").read_bytes() for name in original_bytes} == original_bytes
    assert (source / "raw.json").read_bytes() == sidecar_bytes["raw"]
    assert (source / "ambiguous.json").read_bytes() == sidecar_bytes["ambiguous"]


def test_iwisc_result_delivery_registration_is_opt_in_and_redacted(service_and_dataset):
    service, _source, _created = service_and_dataset
    connection = service.register_iwisc_tenant({
        "system_name": "Configured result endpoint",
        "server_host_name": "https://tasks.example",
        "target_format": "coco",
        "api_token": "private-token",
        "result_path": "/tasks/{ant_id}/results/{task_id}",
        "result_method": "patch",
    })

    assert connection["result_delivery_configured"] is True
    assert "private-token" not in json.dumps(connection)
    stored = service._iwisc_domain_service().get_tenant(connection["tenant_id"])
    assert stored["connector_config"] == {
        "result_path": "/tasks/{ant_id}/results/{task_id}",
        "result_method": "PATCH",
    }

    with pytest.raises(ServiceError) as error:
        service.register_iwisc_tenant({
            "system_name": "Invalid result endpoint",
            "server_host_name": "https://tasks.example",
            "target_format": "coco",
            "result_path": "https://other.example/submit",
        })
    assert error.value.status == 400


@pytest.mark.parametrize(("new_classification", "expected"), [(None, "先前已存"), ("  待確認  ", "待確認")])
def test_iwisc_completion_delivers_task_classification_separately(
    service_and_dataset, monkeypatch, new_classification, expected,
):
    service, _, created = service_and_dataset
    connection = service.register_iwisc_tenant({
        "system_name": "Synthetic iWISC",
        "server_host_name": "https://configured.example",
        "result_path": "/tasks/{ant_id}/results",
    })
    task = AnnotationTask(
        task_id="fixture-task", tenant_id=connection["tenant_id"], ant_id="fixture-ant",
        ant_active=1, new_classification="先前已存",
    )
    service._iwisc_domain_service().workspace.metadata.save_task(task)
    manifest_id = "fixture-iwisc-manifest"
    manifest_db.create_manifest(service.db_path, manifest_id, "Synthetic task", "iwsc", {
        "task_id": task.task_id, "tenant_id": task.tenant_id, "ant_id": task.ant_id,
    })
    item_id = "fixture-iwisc-image"
    original = manifest_db.get_manifest_items(service.db_path, created["manifest_id"])[0]
    manifest_db.add_manifest_items(service.db_path, manifest_id, [{**original, "item_id": item_id}])
    service.save_classification(manifest_id, item_id, "OK")
    deliveries = []

    def deliver(method, url, *, json, **_kwargs):
        deliveries.append((method, url, json))
        return SimpleNamespace(status_code=202)

    monkeypatch.setattr("domain.integrations.connectors.configurable_rest_connector.httpx.request", deliver)
    with pytest.raises(ServiceError) as invalid:
        service.complete_iwisc_task(manifest_id, "worker", {"label": "OK"})
    assert invalid.value.status == 400
    assert service.workspace(manifest_id)["iwisc_task"]["ant_active"] == 1
    assert deliveries == []

    done = service.complete_iwisc_task(manifest_id, "worker", new_classification)
    assert done["delivery"] == {"status": "ok", "error": False}
    assert done["task"]["new_classification"] == expected
    assert service.workspace(manifest_id)["iwisc_task"]["new_classification"] == expected
    assert service.exports(manifest_id) == []
    (method, url, payload), = deliveries
    assert (method, url) == ("POST", "https://configured.example/tasks/fixture-ant/results")
    assert payload["new_classification"] == expected
    assert payload["annotation_json"]["react_sidecars"]["items"][item_id]["classification"] == "OK"
    with pytest.raises(ServiceError) as duplicate:
        service.complete_iwisc_task(manifest_id, "worker", "NG")
    assert duplicate.value.status == 409
    assert len(deliveries) == 1


def test_classification_and_review_round_trip(service_and_dataset):
    service, _source, created = service_and_dataset
    item_id = manifest_db.get_manifest_items(service.db_path, created["manifest_id"])[0]["item_id"]

    service.save_classification(created["manifest_id"], item_id, "NG")
    service.review(created["manifest_id"], item_id, "approved", "checked")

    detail = service.item_detail(created["manifest_id"], item_id)
    assert detail["item"]["classification"] == "NG"
    assert detail["item"]["review_status"] == "approved"
    assert detail["item"]["review_comment"] == "checked"
    review_items = service.items(created["manifest_id"], view="review")
    assert review_items[0]["review_status"] == "approved"
    assert review_items[0]["review_comment"] == "checked"
    assert str(service.data_dir) not in json.dumps(review_items)


def test_reimport_recovers_classifications_without_reviving_explicit_clears(service_and_dataset):
    service, source, created = service_and_dataset
    original = created["manifest_id"]
    original_item = service.workspace(original)["items"][0]["item_id"]
    portable = {"imagePath": "panel-a.png", "shapes": [], "flags": {"classification": "舊分類", "confidence": 0.83}}
    sidecar = source / "panel-a.json"
    sidecar.write_text(json.dumps(portable), encoding="utf-8")
    assert service.workspace(original)["items"][0]["classification"] == "舊分類"

    service.save_classification(original, original_item, "人工確認")
    reopened = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    item = service.workspace(reopened)["items"][0]
    assert item["item_id"] != original_item
    assert item["classification"] == "人工確認"
    assert service.item_detail(reopened, item["item_id"])["item"]["classification"] == "人工確認"
    assert [row["classification"] for row in service.items(reopened, "review", {"filter": "已分類"})] == ["人工確認"]

    service.save_classification(reopened, item["item_id"], "")
    assert service.workspace(original)["items"][0]["classification"] == "人工確認"
    assert service.items(reopened, "review", {"filter": "已分類"}) == []
    again = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    assert not service.workspace(again)["items"][0]["has_classification"]
    assert [row["classification"] for row in service.items(again, "review", {"filter": "未分類"})] == [""]
    assert json.loads(sidecar.read_text(encoding="utf-8")) == portable


def test_react_tool_launch_api_passes_granted_item_to_registered_adapter(
    service_and_dataset, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    service, source, created = service_and_dataset
    item_id = manifest_db.get_manifest_items(service.db_path, created["manifest_id"])[0]["item_id"]
    executable = tmp_path / "labelme.exe"
    executable.write_bytes(b"fixture executable")
    calls: list[tuple[str, dict]] = []

    class Adapter:
        def launch_file(self, file_path: str, options: dict) -> None:
            calls.append((file_path, options))
            return None

    class Registry:
        def get(self, tool_id: str):
            assert tool_id == "labelme"
            return None, Adapter()

    monkeypatch.setattr("domain.tools.registry.get_tool_registry", lambda: Registry())
    static_dir = tmp_path / "dist"
    static_dir.mkdir()
    origin = "http://127.0.0.1:5173"
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0),
        make_handler(service, "tool-session", static_dir, {origin}),
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
    try:
        connection.request(
            "POST",
            f"/api/manifests/{created['manifest_id']}/items/{item_id}/launch",
            body=json.dumps({"tool": "labelme", "executable_override": str(executable)}),
            headers={
                "Origin": origin,
                "X-Annotation-Token": "tool-session",
                "Content-Type": "application/json",
            },
        )
        response = connection.getresponse()
        body = response.read()
        result = json.loads(body)

        assert response.status == 200
        assert result == {"launched": True, "tool": "labelme", "item_id": item_id}
        assert str(source) not in body.decode("utf-8")
        assert calls == [
            (str((source / "panel-a.png").resolve()), {"executable_override": str(executable.resolve())})
        ]
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_yolo_prelabel_skips_existing_sidecar_without_loading_model(service_and_dataset, tmp_path, monkeypatch):
    service, source, created = service_and_dataset
    image_path = source / "panel-a.png"
    sidecar = image_path.with_suffix(".json")
    original = '{"shapes":[{"label":"human","shape_type":"rectangle"}]}\n'
    sidecar.write_text(original, encoding="utf-8")
    model_path = tmp_path / "local-model.pt"
    model_path.write_bytes(b"test model placeholder")

    def unexpected_model_load(_path):
        pytest.fail("all existing annotations are skipped, so the YOLO model must not load")

    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=unexpected_model_load))

    result = service.run_yolo(created["manifest_id"], {"model_path": str(model_path)})

    assert result == {"ok": 0, "skipped": 1, "errors": 0, "detected": 0}
    assert sidecar.read_text(encoding="utf-8") == original


def test_uploaded_yolo_model_is_app_scoped_and_loads_by_content_reference(service_and_dataset, monkeypatch):
    service, _source, created = service_and_dataset
    model_bytes = b"fixture yolo model bytes"
    stored = service.store_yolo_model(
        "C:\\private\\weights\\custom.pt", io.BytesIO(model_bytes).read, len(model_bytes)
    )
    model_hash = hashlib.sha256(model_bytes).hexdigest()
    model_path = service.data_dir / "models" / "yolo" / f"{model_hash}.pt"
    loaded_paths: list[str] = []

    class FakeYolo:
        names = {0: "scratch"}

        def __init__(self, path: str):
            loaded_paths.append(path)

        def __call__(self, _image: str, *, conf: float, verbose: bool):
            assert conf == pytest.approx(0.25)
            assert verbose is False
            return [SimpleNamespace(orig_shape=(24, 32), boxes=[])]

    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=FakeYolo))
    item_id = manifest_db.get_manifest_items(service.db_path, created["manifest_id"])[0]["item_id"]
    result = service.run_yolo(
        created["manifest_id"],
        {"model_path": stored["model_ref"], "item_ids": [item_id]},
    )

    assert stored == {
        "model_ref": f"local-model:{model_hash}.pt",
        "name": "custom.pt",
        "size_bytes": len(model_bytes),
    }
    assert model_path.read_bytes() == model_bytes
    assert str(service.data_dir) not in json.dumps(stored)
    assert loaded_paths == [str(model_path.resolve())]
    assert result == {"ok": 1, "skipped": 0, "errors": 0, "detected": 0}


def test_uploaded_yolo_model_rejects_unsupported_suffix_and_oversize(service_and_dataset):
    service, _source, _created = service_and_dataset
    with pytest.raises(ServiceError) as unsupported:
        service.store_yolo_model("weights.txt", io.BytesIO(b"x").read, 1)
    assert unsupported.value.status == 415

    with pytest.raises(ServiceError) as too_large:
        service.store_yolo_model(
            "weights.pt", lambda _size: pytest.fail("oversized body must not be read"), 256 * 1024 * 1024 + 1
        )
    assert too_large.value.status == 413


def test_yolo_prelabel_overwrite_uses_confidence_and_writes_boxes(service_and_dataset, tmp_path, monkeypatch):
    service, source, created = service_and_dataset
    image_path = source / "panel-a.png"
    sidecar = image_path.with_suffix(".json")
    sidecar.write_text('{"flags":{"keep":true},"shapes":[{"label":"old"}]}', encoding="utf-8")
    model_path = tmp_path / "local-model.pt"
    model_path.write_bytes(b"test model placeholder")
    observed = {}

    class FakeModel:
        names = {0: "scratch"}

        def __call__(self, path, *, conf, verbose):
            observed.update(path=path, confidence=conf, verbose=verbose)
            box = SimpleNamespace(xyxy=[[2, 3, 14, 17]], cls=[0], conf=[0.87654])
            return [SimpleNamespace(orig_shape=(24, 32), boxes=[box])]

    def load_model(path):
        observed["model_path"] = path
        return FakeModel()

    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=load_model))
    before = image_path.read_bytes()

    result = service.run_yolo(created["manifest_id"], {
        "model_path": str(model_path), "confidence": 0.42, "overwrite": True,
    })

    assert result == {"ok": 1, "skipped": 0, "errors": 0, "detected": 1}
    assert observed == {
        "model_path": str(model_path.resolve()),
        "path": str(image_path),
        "confidence": 0.42,
        "verbose": False,
    }
    saved = json.loads(sidecar.read_text(encoding="utf-8"))
    assert saved["flags"] == {"keep": True}
    assert saved["imageWidth"] == 32 and saved["imageHeight"] == 24
    assert saved["shapes"] == [{
        "label": "scratch", "score": 0.8765, "points": [[2.0, 3.0], [14.0, 17.0]],
        "group_id": None, "description": "", "difficult": False,
        "shape_type": "rectangle", "flags": {},
    }]
    assert image_path.read_bytes() == before


def test_yolo_prelabel_reports_malformed_model(service_and_dataset, tmp_path, monkeypatch):
    service, _source, created = service_and_dataset
    model_path = tmp_path / "malformed-model.pt"
    model_path.write_bytes(b"not a model")

    def fail_to_load(_path):
        raise ValueError("invalid checkpoint")

    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=fail_to_load))

    with pytest.raises(ServiceError, match="Could not load the selected local YOLO model") as error:
        service.run_yolo(created["manifest_id"], {"model_path": str(model_path)})

    assert error.value.status == 503


def test_yolo_prelabel_persists_empty_prediction(service_and_dataset, tmp_path, monkeypatch):
    service, source, created = service_and_dataset
    model_path = tmp_path / "local-model.pt"
    model_path.write_bytes(b"test model placeholder")

    class EmptyModel:
        names = {}

        def __call__(self, _path, *, conf, verbose):
            assert conf == 0.25 and verbose is False
            return [SimpleNamespace(orig_shape=(24, 32), boxes=[])]

    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=lambda _path: EmptyModel()))

    result = service.run_yolo(created["manifest_id"], {"model_path": str(model_path)})

    assert result == {"ok": 1, "skipped": 0, "errors": 0, "detected": 0}
    saved = json.loads((source / "panel-a.json").read_text(encoding="utf-8"))
    assert saved["shapes"] == []
    assert saved["imageWidth"] == 32 and saved["imageHeight"] == 24


def test_dataset_grant_rejects_files_outside_source_folder(tmp_path: Path):
    service = AnnotationService(tmp_path / "app-data")
    source = tmp_path / "granted"
    source.mkdir()
    outside = tmp_path / "private.png"
    Image.new("RGB", (3, 3), "white").save(outside)
    with pytest.raises(ServiceError, match="outside the dataset grant"):
        service._local_item_path(
            {"source_config": {"folder_path": str(source)}},
            {"file_path": str(outside)},
        )


def test_remote_dataset_list_download_and_ingest_round_trip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app-data"))
    image = io.BytesIO()
    Image.new("RGB", (20, 16), "#ddaa88").save(image, format="PNG")
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as bundle:
        bundle.writestr("images/remote-panel.png", image.getvalue())
        bundle.writestr(
            "annotations/remote-panel.json",
            json.dumps({"version": "2.4.0", "flags": {}, "shapes": []}),
        )
    archive_bytes = archive.getvalue()

    class RemoteServiceHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/datasets":
                payload = json.dumps([{"dataset_id": "remote-1", "name": "Remote inspection", "item_count": 1}]).encode()
                content_type = "application/json"
            elif self.path == "/datasets/remote-1/download":
                payload = archive_bytes
                content_type = "application/zip"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, _format, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), RemoteServiceHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    service = AnnotationService(tmp_path / "app-data")
    service_url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with pytest.raises(ServiceError, match="valid remote Service URL"):
            service.remote_datasets("file:///not-a-service")
        datasets = service.remote_datasets(service_url)
        assert datasets == [{"dataset_id": "remote-1", "name": "Remote inspection", "item_count": 1}]

        created = service.create_dataset(
            {
                "mode": "remote",
                "service_url": service_url,
                "dataset_id": "remote-1",
                "dataset_name": "Remote inspection",
                "overwrite": True,
            }
        )
        assert created["name"] == "Remote inspection"
        assert created["item_count"] == 1
        items = manifest_db.get_manifest_items(service.db_path, created["manifest_id"])
        assert Path(items[0]["file_path"]).is_relative_to(tmp_path / "app-data" / "downloads")
        detail = service.item_detail(created["manifest_id"], items[0]["item_id"])
        assert detail["item"]["name"] == "remote-panel.png"
        assert detail["annotation"]["shapes"] == []

        download_root = Path(items[0]["file_path"]).parent
        nested = download_root / "line-2" / "night"
        nested.mkdir(parents=True)
        (nested / "remote-panel.png").write_bytes(image.getvalue())
        reopened = service.create_dataset(
            {
                "mode": "remote",
                "service_url": service_url,
                "dataset_id": "remote-1",
                "dataset_name": "Remote inspection",
            }
        )
        workspace = service.workspace(reopened["manifest_id"])
        assert {(item["name"], item.get("relative_folder")) for item in workspace["items"]} == {
            ("remote-panel.png", None),
            ("remote-panel.png", "line-2/night"),
        }
        assert str(download_root) not in json.dumps(workspace)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_iwisc_task_listing_claim_and_local_manifest_round_trip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    app_data = tmp_path / "app-data"
    monkeypatch.setenv("APP_DATA_DIR", str(app_data))
    image = io.BytesIO()
    Image.new("RGB", (24, 18), "#8ab4d8").save(image, format="PNG")
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as bundle:
        bundle.writestr("images/panel-a.png", image.getvalue())
    archive_bytes = archive.getvalue()
    calls: list[tuple[str, str | None]] = []

    class IwiscHandler(BaseHTTPRequestHandler):
        def _send(self, status: int, body: bytes, content_type: str = "application/json"):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            calls.append((self.path, self.headers.get("Authorization")))
            if self.path == "/getAntList":
                payload = json.dumps([
                    {"antID": "ant-01", "antActive": 0, "antPeriod": "2026-11", "line": "L01", "camera": "top", "part": "A", "private_note": "must not be projected"},
                    {"antID": "ant-done", "antActive": 2, "antPeriod": "2026-10"},
                ]).encode()
                self._send(200, payload)
            elif self.path == "/artifact.zip":
                self._send(200, archive_bytes, "application/zip")
            else:
                self._send(404, b"{}")

        def do_POST(self):
            calls.append((self.path, self.headers.get("Authorization")))
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length) or b"{}")
            if self.path == "/getAntTaskDetail" and payload == {"antID": "ant-01", "format": "coco"}:
                url = f"http://127.0.0.1:{external.server_address[1]}/artifact.zip"
                self._send(200, json.dumps({"download_url": url}).encode())
            else:
                self._send(404, b"{}")

        def do_PATCH(self):
            calls.append((self.path, self.headers.get("Authorization")))
            self._send(200 if self.path == "/tasks/ant-01/claim" else 404, b"{}")

        def log_message(self, _format, *_args):
            return

    external = ThreadingHTTPServer(("127.0.0.1", 0), IwiscHandler)
    external_thread = threading.Thread(target=external.serve_forever, daemon=True)
    external_thread.start()
    service = AnnotationService(app_data)
    service_url = f"http://127.0.0.1:{external.server_address[1]}"
    api_server = api_thread = None
    try:
        tenant = service.register_iwisc_tenant({
            "system_name": "AOI Line 1",
            "server_host_name": service_url,
            "target_format": "coco",
            "api_token": "service-secret",
        })
        assert tenant["has_api_token"] is True
        assert "api_token" not in tenant
        tenants = service.iwisc_tenants()
        assert tenants == [tenant]
        assert "service-secret" not in json.dumps(tenants)

        tasks = service.iwisc_tasks(tenant["tenant_id"])
        assert [task["ant_id"] for task in tasks] == ["ant-01"]
        assert tasks[0]["ant_active"] == 0
        assert tasks[0]["external_context"] == {"line": "L01", "camera": "top", "part": "A"}
        assert "private_note" not in json.dumps(tasks)

        static_dir = tmp_path / "dist"
        static_dir.mkdir()
        (static_dir / "index.html").write_text("<main>ANnoTation</main>", encoding="utf-8")
        api_server = ThreadingHTTPServer(
            ("127.0.0.1", 0),
            make_handler(service, "iwisc-session", static_dir, {"http://127.0.0.1:5173"}),
        )
        api_thread = threading.Thread(target=api_server.serve_forever, daemon=True)
        api_thread.start()
        connection = http.client.HTTPConnection("127.0.0.1", api_server.server_address[1], timeout=10)
        headers = {"Origin": "http://127.0.0.1:5173", "X-Annotation-Token": "iwisc-session"}
        connection.request(
            "POST",
            "/api/sources/iwisc/tenants",
            body=json.dumps({
                "system_name": "AOI Line 2",
                "server_host_name": service_url,
                "target_format": "coco",
                "api_token": "another-secret",
            }),
            headers={**headers, "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        registered = json.loads(response.read())
        assert response.status == 201
        assert registered["system_name"] == "AOI Line 2"
        assert "api_token" not in registered
        assert "another-secret" not in json.dumps(registered)
        connection.request("GET", "/api/sources/iwisc/tenants", headers=headers)
        response = connection.getresponse()
        api_tenants = json.loads(response.read())
        assert response.status == 200
        assert "service-secret" not in json.dumps(api_tenants)
        connection.request(
            "GET",
            f"/api/sources/iwisc/tasks?{urlencode({'tenant_id': tenant['tenant_id']})}",
            headers=headers,
        )
        response = connection.getresponse()
        assert response.status == 200
        assert json.loads(response.read())["tasks"][0]["ant_id"] == "ant-01"
        connection.close()

        created = service.create_dataset({
            "mode": "iwisc",
            "tenant_id": tenant["tenant_id"],
            "ant_id": "ant-01",
            "user_id": "worker-7",
        })
        manifest = manifest_db.get_manifest(service.db_path, created["manifest_id"])
        items = manifest_db.get_manifest_items(service.db_path, created["manifest_id"])
        assert created["source_type"] == "iwisc"
        assert created["iwisc_ant_id"] == "ant-01"
        assert created["item_count"] == 1
        assert manifest["source_type"] == "iwsc"  # module 026 legacy storage contract
        listed = next(row for row in service.list_manifests() if row["manifest_id"] == created["manifest_id"])
        assert listed["source_type"] == "iwisc"
        assert Path(items[0]["file_path"]).is_relative_to(app_data / "annotation_workspace" / "tasks")
        detail = service.item_detail(created["manifest_id"], items[0]["item_id"])
        assert detail["item"]["name"] == "panel-a.png"
        assert len(calls) >= 4
        assert all(
            auth == "Bearer service-secret"
            for path, auth in calls
            if path != "/artifact.zip"
        )

        manifest_id = created["manifest_id"]
        item_id = items[0]["item_id"]
        connection = http.client.HTTPConnection("127.0.0.1", api_server.server_address[1], timeout=10)
        connection.request(
            "PUT",
            f"/api/manifests/{manifest_id}/items/{item_id}/annotation",
            body=json.dumps({
                "version": "2.4.0",
                "shapes": [{"label": "scratch", "shape_type": "rectangle", "points": [[1, 2], [12, 13]]}],
            }),
            headers={**headers, "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        assert response.status == 200
        assert json.loads(response.read())["shape_count"] == 1
        connection.request(
            "PUT",
            f"/api/manifests/{manifest_id}/items/{item_id}/classification",
            body=json.dumps({"label": "NG"}),
            headers={**headers, "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        assert response.status == 200
        assert json.loads(response.read())["classification"] == "NG"

        connection.request(
            "POST",
            f"/api/manifests/{manifest_id}/iwisc/complete",
            body=json.dumps({"annotated_by": "worker-e2e"}),
            headers={**headers, "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        completed = json.loads(response.read())
        assert response.status == 200
        assert completed["task"]["ant_active"] == 2
        assert completed["task"]["annotated_by"] == "worker-e2e"
        assert completed["delivery"] == {"status": "unsupported", "error": False}
        task = service._iwisc_domain_service().get_task(created["iwisc_task_id"])
        bundle = task["annotation_json"]["react_sidecars"]
        assert bundle["format"] == "annotation-react-sidecar-bundle/v1"
        assert bundle["items"][item_id]["annotation"]["shapes"][0]["label"] == "scratch"
        assert bundle["items"][item_id]["classification"] == "NG"

        connection.request(
            "PUT",
            f"/api/manifests/{manifest_id}/items/{item_id}/annotation",
            body=json.dumps({"version": "2.4.0", "shapes": []}),
            headers={**headers, "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        assert response.status == 409
        assert "read-only" in json.loads(response.read())["error"]
        connection.request(
            "PUT",
            f"/api/manifests/{manifest_id}/items/{item_id}/review",
            body=json.dumps({"status": "approved"}),
            headers={**headers, "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        assert response.status == 409
        response.read()
        connection.close()
        assert service.iwisc_tasks(tenant["tenant_id"]) == []
    finally:
        if api_server is not None:
            api_server.shutdown()
            api_server.server_close()
        if api_thread is not None:
            api_thread.join(timeout=5)
        external.shutdown()
        external.server_close()
        external_thread.join(timeout=5)


@pytest.mark.parametrize("source_kind", ["standalone", "grant", "lv"])
def test_session_folder_grant_requirement_matches_local_access(tmp_path, monkeypatch, source_kind):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "data"))
    source = (tmp_path / "images").resolve()
    source.mkdir()
    for name in ("first.png", "second.png"):
        Image.new("RGB", (32, 24)).save(source / name)

    managed = source_kind != "standalone"
    grants = {"hostgrant_images": {"path": str(source)}}
    service = AnnotationService(folder_grant_resolver=grants.get if managed else None)
    if source_kind == "lv":
        monkeypatch.setattr(service, "pending_lv_handoffs", lambda: [{"id": "lv1", "folder_path": str(source)}])

    handler = make_handler(service, "test-token", tmp_path / "dist", set())
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        client = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        try:
            client.request("GET", "/api/session")
            response = client.getresponse()
            session = json.loads(response.read())
            assert response.status == 200
            assert session["capabilities"]["requires_folder_grant"] is managed
            headers = {"Content-Type": "application/json", "X-Annotation-Token": session["token"]}

            def post(endpoint, body):
                client.request("POST", endpoint, json.dumps(body), headers)
                reply = client.getresponse()
                return reply.status, json.loads(reply.read())

            preview = "/api/sources/local/preview"
            create = "/api/manifests"
            params = {"folder_path": str(source)}
            if managed:
                assert post(preview, params)[0] == 403
                assert post(create, params)[0] == 403
                assert service.list_manifests() == []
                params = {"lv_handoff_id": "lv1"} if source_kind == "lv" else {"folder_grant_id": "hostgrant_images"}

            status, scanned = post(preview, params)
            assert status == 200 and scanned["total"] == 2
            status, opened = post(create, params)
            assert status == 201 and opened["item_count"] == 2
        finally:
            client.close()
            server.shutdown()
            thread.join(timeout=5)


def test_loopback_server_requires_session_token_and_rejects_other_origins(service_and_dataset, tmp_path: Path):
    service, _source, created = service_and_dataset
    static_dir = tmp_path / "dist"
    static_dir.mkdir()
    (static_dir / "index.html").write_text("<main>ANnoTation</main>", encoding="utf-8")
    origin = "http://127.0.0.1:5173"
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0),
        make_handler(service, "test-session-token", static_dir, {origin}),
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
        connection.request("GET", "/")
        response = connection.getresponse()
        assert response.status == 200
        assert b"ANnoTation" in response.read()

        connection.request("GET", "/api/session", headers={"Origin": origin})
        response = connection.getresponse()
        session = json.loads(response.read())
        assert response.status == 200
        assert session["token"] == "test-session-token"

        connection.request("GET", "/api/manifests", headers={"Origin": origin})
        response = connection.getresponse()
        response.read()
        assert response.status == 401

        connection.request(
            "GET",
            "/api/manifests",
            headers={"Origin": origin, "X-Annotation-Token": session["token"]},
        )
        response = connection.getresponse()
        manifests = json.loads(response.read())
        assert response.status == 200
        assert len(manifests["manifests"]) == 1

        manifest_id = created["manifest_id"]
        item_id = service.workspace(manifest_id)["items"][0]["item_id"]
        slices_path = f"/api/manifests/{manifest_id}/analysis-slices"
        headers = {"Origin": origin, "X-Annotation-Token": session["token"], "Content-Type": "application/json"}
        connection.request("POST", slices_path, json.dumps(_slice_draft([item_id])), headers)
        response = connection.getresponse()
        record = json.loads(response.read())["slice"]
        assert response.status == 201
        assert record["itemIds"] == [item_id]

        slice_path = f"{slices_path}/{record['id']}"
        connection.request("DELETE", slice_path, headers={"Origin": origin})
        response = connection.getresponse()
        response.read()
        assert response.status == 401

        connection.request("GET", slices_path, headers=headers)
        response = connection.getresponse()
        assert json.loads(response.read()) == {"slices": [record], "unreadableCount": 0}

        connection.request("OPTIONS", slice_path, headers={"Origin": origin})
        response = connection.getresponse()
        response.read()
        assert response.status == 204
        assert "DELETE" in response.getheader("Access-Control-Allow-Methods", "")
        connection.request("DELETE", slice_path, headers=headers)
        response = connection.getresponse()
        assert response.read() == b""
        assert response.status == 204
        assert service.list_analysis_slices(manifest_id) == {"slices": [], "unreadableCount": 0}

        post_record = service.save_analysis_slice(manifest_id, _slice_draft([item_id]))
        post_delete_path = f"{slices_path}/{post_record['id']}/delete"
        connection.request("POST", post_delete_path, headers={"Origin": origin})
        response = connection.getresponse()
        response.read()
        assert response.status == 401
        assert service.list_analysis_slices(manifest_id)["slices"] == [post_record]

        connection.request("POST", f"{slices_path}/invalid-id/delete", headers=headers)
        response = connection.getresponse()
        response.read()
        assert response.status == 400

        for _ in range(2):
            connection.request("POST", post_delete_path, headers=headers)
            response = connection.getresponse()
            assert response.status == 204
            assert response.read() == b""
        assert service.list_analysis_slices(manifest_id) == {"slices": [], "unreadableCount": 0}

        remote_query = urlencode({"service_url": "file:///not-a-service"})
        connection.request(
            "GET",
            f"/api/sources/remote?{remote_query}",
            headers={"Origin": origin, "X-Annotation-Token": session["token"]},
        )
        response = connection.getresponse()
        remote_error = json.loads(response.read())
        assert response.status == 400
        assert "valid remote Service URL" in remote_error["error"]

        connection.request(
            "GET",
            "/api/session",
            headers={"Origin": "https://untrusted.example"},
        )
        response = connection.getresponse()
        response.read()
        assert response.status == 403
        connection.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_rev_01a_six_legacy_states_are_read_only(tmp_path, monkeypatch):
    from annotation_web.review_state import resolve_review

    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "data"))
    service = AnnotationService(tmp_path / "data")
    negative_revision = service._process("014").negative_sample_revision
    folder = tmp_path / "fixtures"
    folder.mkdir()
    box = {"label": "part", "points": [[1, 1], [6, 8]], "shape_type": "rectangle"}
    cases = [(None, None), ([], None), ([box], None), ([], "rejected"), ([box], "approved"), ([], "approved")]
    for index, (shapes, status) in enumerate(cases):
        image = folder / f"{index}.png"
        Image.new("RGB", (10, 10), (index, 0, 0)).save(image)
        if shapes is not None:
            image.with_suffix(".json").write_text(json.dumps({"shapes": shapes}))
        if status:
            record = {"status": status, "comment": "check"}
            if index == 5:
                record["negative_sample_revision"] = negative_revision(str(image))
            image.with_suffix(".png.review.json").write_text(json.dumps(record))

    def digests():
        return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in folder.iterdir()}

    before = digests()
    results = []
    for image in sorted(folder.glob("*.png")):
        sidecar = image.with_suffix(".json")
        review = image.with_suffix(".png.review.json")
        shapes = json.loads(sidecar.read_bytes())["shapes"] if sidecar.exists() else []
        results.append(resolve_review(json.loads(review.read_bytes()) if review.exists() else {},
                                      has_shapes=bool(shapes), negative_revision=negative_revision(str(image))))
    assert [r["work_state"] for r in results] == [
        "unlabeled", "unlabeled", "labeled", "needs_review", "verified", "verified",
    ]
    assert [r["review_negative"] for r in results] == [False] * 5 + [True]
    assert digests() == before


def test_rev_01a_decisions_are_exclusive_and_invalidated_by_revision():
    from annotation_web.review_state import resolve_review

    def state(record, shapes=False, **kwargs):
        return resolve_review(record, has_shapes=shapes, negative_revision="current", **kwargs)

    approved = {"status": "approved"}
    assert state(approved)["review_status"] == "approved"
    assert state(approved)["work_state"] == "unlabeled"
    assert state({**approved, "negative_sample_revision": "old"}, True)["work_state"] == "labeled"
    base = {"status": "pending", "decision_revision": "a", "decision_stat": [2, 3, 4, 5]}
    confirmed = {**base, "work_intent": "confirm_negative", "negative_sample_revision": "current"}
    assert state(confirmed, revision="a")["work_state"] == "negative"
    assert state(confirmed, decision_stat=[2, 3, 4, 5])["review_negative"]
    assert state(confirmed, decision_stat=[2, 3, 4, 6])["work_state"] == "unlabeled"
    assert state(confirmed, revision="b", decision_stat=[2, 3, 4, 5])["work_state"] == "unlabeled"
    assert not state(confirmed, True, revision="a")["review_negative"]
    verified = {**confirmed, "status": "approved", "work_intent": "verify"}
    assert state(verified, revision="a")["work_state"] == "verified"
    assert state(verified, revision="b")["review_status"] == "pending"
    flagged = {**base, "status": "rejected", "work_intent": "flag", "comment": "inspect"}
    assert state(flagged, revision="a")["work_state"] == "needs_review"
    assert state(flagged, revision="b", shapes=True)["work_state"] == "labeled"
    excluded = {**flagged, "work_intent": "exclude"}
    assert state(excluded, revision="b", error="damaged")["work_state"] == "excluded"
    assert state({**excluded, "comment": " "}, revision="a")["work_state"] == "needs_review"
    assert state({}, error="damaged")["work_reason"] == "damaged"


def test_rev_01a_state_reads_and_rev_02b_work_versions(service_and_dataset, monkeypatch):
    service, folder, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    image = folder / "panel-a.png"
    annotation = image.with_suffix(".json")
    review = image.with_suffix(".png.review.json")

    def check(state, negative=False):
        detail = service.item_detail(manifest, item)
        assert re.fullmatch("[a-f0-9]{64}", detail["work_revision"])
        with monkeypatch.context() as m:
            m.setattr(service, "_item_revisions", lambda *_: pytest.fail("lists must not hash every image"))
            rows = [service.workspace(manifest)["items"][0], service.items(manifest)[0],
                    service.items(manifest, "review")[0]]
        for row in [*rows, detail["item"]]:
            assert row["work_state"] == state
            assert row["review_negative"] is negative
        return detail

    initial = check("unlabeled")
    classified = service.save_classification(manifest, item, "OK")
    labeled_class = check("unlabeled")
    assert classified["work_revision"] == labeled_class["work_revision"] != initial["work_revision"]
    assert labeled_class["revision"] == initial["revision"]
    service.review(manifest, item, "approved", "confirmed", negative=True)
    approved = check("verified", True)
    assert approved["work_revision"] != labeled_class["work_revision"]
    assert approved["revision"] == initial["revision"]
    annotation.write_text('{"shapes":[]}')
    stale = check("unlabeled")
    assert stale["work_revision"] != approved["work_revision"]
    box = {"shape_type": "rectangle", "label": "part", "points": [[0, 0], [10, 5]]}
    saved = service.save_annotation(manifest, item, {"shapes": [box]})
    assert saved["work_state"] == "labeled"
    detail = check("labeled")
    assert detail["work_revision"] == saved["work_revision"] != stale["work_revision"]
    def fingerprint(path):
        return [path.stat().st_size, path.stat().st_mtime_ns]
    review.write_text(json.dumps({"status": "approved", "work_intent": "verify",
                                  "decision_revision": detail["revision"],
                                  "decision_stat": fingerprint(image) + fingerprint(annotation)}))
    verified = check("verified")
    annotation.write_bytes(annotation.read_bytes() + b" ")
    assert check("labeled")["work_revision"] != verified["work_revision"]
    review.write_text(json.dumps({"status": "rejected", "work_intent": "exclude", "comment": "dust"}))
    excluded = check("excluded")
    Image.new("RGB", (32, 24), "purple").save(image)
    assert check("excluded")["work_revision"] != excluded["work_revision"]
    review.write_text("{")
    assert check("needs_review")["item"]["work_reason"]
    review.unlink()
    annotation.write_text("{")
    assert check("needs_review")["item"]["work_reason"]


def test_rev_01b_review_http_restart_and_legacy_put(service_and_dataset, tmp_path):
    service, source, created = service_and_dataset
    manifest = created["manifest_id"]
    item = manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    endpoint = f"/api/manifests/{manifest}/items/{item}"
    review = source / "panel-a.png.review.json"
    origin = "http://127.0.0.1:5173"
    review.write_text(json.dumps({"status": "pending", "extra": {"operator": 1}}))

    def request(body=None, expected=200):
        # Reconstruct both the service and HTTP listener from the persisted data.
        restarted = AnnotationService(service.data_dir)
        handler = make_handler(restarted, "test-token", tmp_path / "dist", {origin})
        with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            thread = threading.Thread(target=server.handle_request, daemon=True)
            thread.start()
            client = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
            try:
                client.request("GET" if body is None else "PUT", endpoint if body is None else endpoint + "/review",
                               body=json.dumps(body) if body is not None else None,
                               headers={"Origin": origin, "X-Annotation-Token": "test-token"})
                response = client.getresponse()
                data = json.loads(response.read())
                assert response.status == expected, data
                return data
            finally:
                client.close()
                thread.join(timeout=5)

    first = request()
    action = {"action": "confirm_negative", "expected_work_revision": first["work_revision"]}
    before = review.read_bytes()
    for invalid in [dict(action, status="pending"), dict(action, negative=False), dict(action, clear_record=False),
                    dict(action, action="unknown"), dict(action, comment=1), {"action": "flag"},
                    {"expected_work_revision": first["work_revision"]}, dict(action, expected_work_revision="abc")]:
        request(invalid, 400)
        assert review.read_bytes() == before
    negative = request(action)
    assert negative["work_state"] == "negative" and negative["status"] == "pending" and negative["review_negative"]
    reopened = request()
    assert reopened["item"]["work_state"] == "negative" and reopened["item"]["has_annotation"]
    assert reopened["work_revision"] == negative["work_revision"] != first["work_revision"]
    assert reopened["revision"] == first["revision"]
    verified = request({"action": "verify", "comment": "checked", "expected_work_revision": reopened["work_revision"]})
    assert verified["work_state"] == "verified" and verified["status"] == "approved" and verified["review_negative"]
    assert request()["item"]["review_comment"] == "checked"
    reset = request({"action": "reset", "expected_work_revision": verified["work_revision"]})
    assert reset["work_state"] == "unlabeled" and not reset["review_negative"] and not reset["comment"]
    data = json.loads(review.read_bytes())
    assert data["extra"] == {"operator": 1} and "negative_sample_revision" not in data
    assert request()["work_revision"] == reset["work_revision"]
    flagged = request({"action": "flag", "expected_work_revision": reset["work_revision"], "comment": "inspect"})
    assert flagged["work_state"] == "needs_review" and flagged["status"] == "rejected"
    legacy = request({"status": "approved", "negative": True, "comment": "legacy"})
    assert legacy["status"] == "approved" and legacy["review_negative"]
    assert request()["item"]["work_state"] == "verified"
    cleared = request({"status": "pending", "clear_record": True})
    assert not cleared["review_negative"] and not review.exists()
    assert not (source / "panel-a.json").exists()


def test_rev_02a_conflicts_and_exclusion_across_sessions(service_and_dataset):
    service, folder, created = service_and_dataset
    other = AnnotationService(service.data_dir)
    manifest = created["manifest_id"]
    ids = manifest, manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    service.save_classification(*ids, "OK")

    def snapshot():
        return {p.name: p.read_bytes() for p in folder.iterdir()}

    def reject(**kwargs):
        before = snapshot()
        with pytest.raises(ServiceError) as exc:
            service.review(*ids, **kwargs)
        assert exc.value.status == 409
        assert snapshot() == before
        assert service.item_detail(*ids)["item"]["classification"] == "OK"

    blank = service.item_detail(*ids)["work_revision"]
    reject(action="verify", expected_work_revision=blank)
    box = {"shape_type": "rectangle", "label": "part", "points": [[2, 2], [10, 5]]}
    version = other.save_annotation(*ids, {"shapes": [box]})["work_revision"]
    reject(action="confirm_negative", expected_work_revision=version)
    reject(action="flag", expected_work_revision=blank)
    verified = other.review(*ids, action="verify", expected_work_revision=version)
    reject(action="exclude", expected_work_revision=version, comment="stale")
    assert verified["work_state"] == "verified"
    changed = service.save_annotation(*ids, {"shapes": [{**box, "label": "dent"}]})
    assert changed["work_state"] == "labeled" and not changed["review_negative"]
    with pytest.raises(ServiceError) as bad:
        service.review(*ids, action="exclude", expected_work_revision=changed["work_revision"], comment="  ")
    assert bad.value.status == 400
    other.review(*ids, action="exclude", expected_work_revision=changed["work_revision"], comment="defocus")
    Image.new("RGB", (32, 24), "purple").save(folder / "panel-a.png")
    assert service.workspace(manifest)["items"][0]["work_state"] == "excluded"
    reject(status="pending", clear_record=True)
    reject(status="approved")
    excluded = service.item_detail(*ids)
    reject(action="verify", expected_work_revision=excluded["work_revision"])
    assert excluded["item"]["work_reason"] == "defocus"
    reset = service.review(*ids, action="reset", expected_work_revision=excluded["work_revision"])
    assert reset["work_state"] == "labeled" and reset["work_reason"] == ""


@pytest.mark.parametrize("problem", ["annotation", "review", "image", "readonly", "symlink"])
def test_rev_02a_no_writes_on_unsafe_inputs(service_and_dataset, problem):
    service, folder, created = service_and_dataset
    manifest = created["manifest_id"]
    ids = manifest, manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    review = folder / "panel-a.png.review.json"
    if problem == "annotation":
        (folder / "panel-a.json").write_text("{")
    elif problem == "review":
        review.write_text("[null]")
    elif problem == "image":
        (folder / "panel-a.png").write_bytes(b"broken")
    elif problem == "symlink":
        target = folder / "other.json"
        target.write_text('{"status":"pending"}')
        review.symlink_to(target)
    else:
        review.write_text('{"status":"pending"}')
        review.chmod(0o444)
    detail = service.item_detail(*ids)
    before = {p.name: p.read_bytes() for p in folder.iterdir()}
    for kwargs in ({"action": "flag", "expected_work_revision": detail["work_revision"]},
                   {"status": "pending", "clear_record": True}, {"status": "approved", "negative": True}):
        with pytest.raises(ServiceError) as exc:
            service.review(*ids, **kwargs)
        assert exc.value.status in (403, 409)
        assert {p.name: p.read_bytes() for p in folder.iterdir()} == before


def test_rev_02a_rechecks_grant_and_version_after_fsync(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app"))
    folder = (tmp_path / "images").resolve()
    folder.mkdir()
    Image.new("RGB", (20, 20)).save(folder / "sample.png")
    grants = {"picked": {"path": str(folder)}}
    service = AnnotationService(folder_grant_resolver=grants.get)
    manifest = service.create_dataset({"folder_grant_id": "picked"})["manifest_id"]
    ids = manifest, manifest_db.get_manifest_items(service.db_path, manifest)[0]["item_id"]
    revision = service.item_detail(*ids)["work_revision"]
    review = folder / "sample.png.review.json"
    grants.clear()
    with pytest.raises(ServiceError) as denied:
        service.review(*ids, action="confirm_negative", expected_work_revision=revision)
    assert denied.value.status == 403 and not review.exists()
    grants["picked"] = {"path": str(folder)}
    sync = os.fsync

    def replace_review(fd):
        sync(fd)
        review.write_bytes(b'{"status":"rejected","comment":"other"}')

    monkeypatch.setattr(os, "fsync", replace_review)
    with pytest.raises(ServiceError) as raced:
        service.review(*ids, action="confirm_negative", expected_work_revision=revision)
    assert raced.value.status == 409
    assert json.loads(review.read_bytes())["comment"] == "other"
    assert not list(folder.glob("*.tmp"))


def test_geo_04a_obb_round_trip_and_atomic_rejections(annotation_endpoint):
    request, source = annotation_endpoint
    path = source / "panel-a.json"
    obb = {"shape_type": "polygon", "label": "dent", "flags": {"annotation_obb": True, "manual": True},
           "points": [[12, 2], [20, 8], [17, 12], [9, 6]], "score": 0.6}
    assert request("PUT", {"shapes": [obb]}, match=json.dumps(request("GET")[1]["revision"]))[0] == 200
    doc = request("GET")[1]
    assert doc["annotation"]["shapes"] == [obb]
    before = hashlib.sha256(path.read_bytes()).digest(), path.stat().st_ino
    for change in [{"points": obb["points"][::-1]}, {"points": obb["points"][:3]},
                   {"points": [[1, 1], [20, 1], [20, 10], [1.003, 10]]},
                   {"points": [[1, 1], [20, 1], [20.01, 10], [1.01, 10]]},
                   {"shape_type": "rectangle", "points": [[1, 1], [3, 3]]},
                   {"points": [[1, 1], [20, 1], [20, 10], [1, 10], [1, 1]]}]:
        status, error, _ = request("PUT", {"shapes": [{**obb, **change}]}, match=json.dumps(doc["revision"]))
        assert status == 422 and "第 1 個物件" in error["error"]
        assert (hashlib.sha256(path.read_bytes()).digest(), path.stat().st_ino) == before


@pytest.mark.parametrize("case",json.loads((Path(__file__).parents[1]/"web/src/geometryCases.json").read_text()))
def test_geo_05a_shared_cases(service_and_dataset,case):
    service,source,created=service_and_dataset
    manifest=created["manifest_id"]
    item=manifest_db.get_manifest_items(service.db_path,manifest)[0]["item_id"]
    shape={"shape_type":case["kind"],"points":case["points"],"label":"tip"}
    if case["valid"]:
        service.save_annotation(manifest,item,{"shapes":[shape]})
        assert service.item_detail(manifest,item)["annotation"]["shapes"]==[shape]
    else:
        with pytest.raises(ServiceError) as error:
            service.save_annotation(manifest,item,{"shapes":[shape]})
        assert error.value.status==422 and not (source/"panel-a.json").exists()
