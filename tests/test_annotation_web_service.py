from __future__ import annotations

import base64
import csv
import hashlib
import http.client
import io
import json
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
