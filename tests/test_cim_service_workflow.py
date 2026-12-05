from __future__ import annotations

import io
import json
from pathlib import Path
import zipfile

from PIL import Image
import pytest

from annotation_runtime import _manifest_db as manifest_db
from annotation_web.cim_service_workflow import (
    connection_settings, download_submission, query_submissions, sync_history, sync_preview, sync_submit,
)
from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def service(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app"))
    return AnnotationService()


def _sidecar(label, points=None):
    return {"shapes": [{"label": label, "shape_type": "rectangle", "points": points or [[2, 2], [12, 10]]}]}


def test_sync_targets_explicit_remote_dataset_and_keeps_all_attempts(service, tmp_path, monkeypatch):
    source = tmp_path / "images"
    source.mkdir()
    Image.new("RGB", (20, 14)).save(source / "a.png")
    Image.new("RGB", (20, 14)).save(source / "b.png")
    manifest_id = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    sidecar = source / "a.json"
    payloads = []

    def post(url, payload):
        payloads.append((url, payload))

    def unavailable(*args, **kwargs):
        raise RuntimeError("synthetic export error")

    process = service._process("013")
    monkeypatch.setattr(process, "_post_json", post)
    monkeypatch.setattr(process, "_post_multipart", unavailable)
    parameters = {"service_url": "https://local-fixture.invalid", "dataset_id": "SMM_Issue_20261130",
        "scope": "partial", "system_name": "SMM", "data_type": "Issue", "nt_account": "fixture-user",
        "export_format": "coco_json", "description": "fixture"}

    empty = sync_preview(service, manifest_id, parameters)
    assert connection_settings(AnnotationService()) == {"service_url": parameters["service_url"]}
    assert empty["scope_count"] == 0 and empty["total_count"] == 2
    assert not empty["can_submit"]
    assert empty["validation_issues"][0]["code"] == "high_empty_ratio"
    with pytest.raises(ServiceError) as without_preview:
        sync_submit(service, manifest_id, parameters)
    assert without_preview.value.status == 409

    sidecar.write_text(json.dumps(_sidecar("scratch", [[3, 3], [3, 3]])))
    validation = sync_preview(service, manifest_id, parameters)
    assert not validation["can_submit"]
    assert validation["preview_id"] is None
    assert validation["validation_issues"][0]["code"] == "invalid_bbox"
    assert payloads == []
    assert sync_history(service, manifest_id)["attempts"] == []

    sidecar.write_text(json.dumps(_sidecar("scratch")))
    preview = sync_preview(service, manifest_id, parameters)
    assert preview["can_submit"] and preview["scope_count"] == 1
    assert preview["validation_issues"][0]["severity"] == "warning"
    confirmed = {**parameters, "preview_id": preview["preview_id"]}
    with pytest.raises(ServiceError) as changed_scope:
        sync_submit(service, manifest_id, {**confirmed, "scope": "full"})
    assert changed_scope.value.status == 409
    sidecar.write_text(json.dumps(_sidecar("dent")))
    with pytest.raises(ServiceError) as changed_annotation:
        sync_submit(service, manifest_id, confirmed)
    assert changed_annotation.value.status == 409
    assert payloads == []
    assert sync_history(service, manifest_id)["attempts"] == []

    preview = sync_preview(service, manifest_id, parameters)
    sent = sync_submit(service, manifest_id, {**parameters, "preview_id": preview["preview_id"]})
    assert sent["mode"] == "partial_fail"
    assert sent["ok_count"] == 1
    assert sent["export_upload_status"] == "failed: synthetic export error"
    assert len(payloads) == 1
    assert payloads[0][0] == "https://local-fixture.invalid/api/v1/datasets/SMM_Issue_20261130/submissions"
    assert [entry["file_name"] for entry in payloads[0][1]["items"]] == ["a.png"]
    assert payloads[0][1]["metadata"]["nt_account"] == "fixture-user"
    assert payloads[0][1]["items"][0]["shapes"][0]["label"] == "dent"

    attempts = sync_history(service, manifest_id)["attempts"]
    assert [attempt["status"] for attempt in attempts] == ["partial_fail"]
    assert attempts[0]["attempt_id"] == sent["attempt_id"]


def test_partial_sync_sends_inherited_and_portable_classifications_after_reimport(service, tmp_path, monkeypatch):
    images = tmp_path / "images"
    images.mkdir()
    for name in ("inherited", "portable", "unfinished"):
        Image.new("RGB", (20, 14)).save(images / f"{name}.png")
    (images / "portable.json").write_text(json.dumps({
        "imagePath": "portable.png", "flags": {"classification": "Review"}, "shapes": [],
    }), encoding="utf-8")
    original = service.create_dataset({"folder_path": str(images)})["manifest_id"]
    inherited_id = next(row["item_id"] for row in manifest_db.get_manifest_items(service.db_path, original)
                        if Path(row["file_path"]).name == "inherited.png")
    service.save_classification(original, inherited_id, "OK")
    current = service.create_dataset({"folder_path": str(images)})["manifest_id"]

    payloads = []
    monkeypatch.setattr(service._process("013"), "_post_json", lambda _url, payload: payloads.append(payload))
    params = {"service_url": "https://local-fixture.invalid", "dataset_id": "fixture",
              "scope": "partial", "export_format": "none", "system_name": "SMM",
              "data_type": "Issue", "nt_account": "fixture-user"}
    plan = sync_preview(service, current, params)
    assert plan["can_submit"] and plan["scope_count"] == 2 and plan["total_count"] == 3
    assert payloads == []
    confirmed = {**params, "preview_id": plan["preview_id"]}
    assert sync_submit(service, current, confirmed)["ok_count"] == 2
    assert {entry["file_name"]: entry["classification"] for entry in payloads[0]["items"]} == {
        "inherited.png": "OK", "portable.png": "Review",
    }

    service.save_classification(original, inherited_id, "")
    with pytest.raises(ServiceError) as stale:
        sync_submit(service, current, confirmed)
    assert stale.value.status == 409 and len(payloads) == 1
    assert sync_preview(service, current, params)["scope_count"] == 1


def test_archive_download_ingests_nested_filenames_and_labelme_sidecars(service, monkeypatch):
    process = service._process("020")
    urls = []

    def query(url):
        urls.append(url)
        return {"total": 1, "page": 1, "page_size": 20, "items": [{"submit_id": "part-17", "status": "success"}]}

    image = io.BytesIO()
    Image.new("RGB", (20, 14)).save(image, format="PNG")
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as bundle:
        for folder, label in (("lot-a", "scratch"), ("lot-b", "dent")):
            bundle.writestr(f"images/{folder}/panel.png", image.getvalue())
            bundle.writestr(f"annotations/{folder}/panel.json", json.dumps(_sidecar(label)))

    def download(url, path, *, max_bytes):
        urls.append(url)
        assert len(archive.getvalue()) < max_bytes
        return path.write_bytes(archive.getvalue())

    monkeypatch.setattr(process, "_get_json", query)
    monkeypatch.setattr(process, "_download_stream", download)
    filters = {"service_url": "https://local-fixture.invalid", "nt_account": "fixture account", "system_name": "SMM",
        "date_from": "2026-11-01", "date_to": "2026-11-30"}
    assert query_submissions(service, filters)["items"][0]["submit_id"] == "part-17"
    assert connection_settings(AnnotationService()) == {"service_url": filters["service_url"]}
    assert "nt_account=fixture+account" in urls[0]
    assert "date_from=2026-11-01" in urls[0]

    result = download_submission(service, {**filters, "submit_id": "part-17"})
    assert result["ingest_error"] is None
    assert result["manifest"]["item_count"] == 2
    assert Path(result["zip_path"]).is_file()
    manifest_id = result["manifest"]["manifest_id"]
    items = manifest_db.get_manifest_items(service.db_path, manifest_id)
    assert {service.item_detail(manifest_id, item["item_id"])["annotation"]["shapes"][0]["label"] for item in items} == {"dent", "scratch"}
    assert urls[1] == "https://local-fixture.invalid/api/v1/submissions/part-17/download?nt_account=fixture+account"


def test_annotation_only_archive_remains_available_as_a_local_download(service, monkeypatch):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as bundle:
        bundle.writestr("annotations.json", json.dumps({"images": [], "annotations": []}))
    monkeypatch.setattr(service._process("020"), "_download_stream", lambda url, path, **kwargs: path.write_bytes(archive.getvalue()))
    result = download_submission(service, {"service_url": "https://local-fixture.invalid", "submit_id": "annotations-only"})
    assert result["manifest"] is None
    assert (Path(result["extract_dir"]) / "annotations.json").is_file()
    assert service.list_manifests() == []


def test_invalid_batch_and_date_are_rejected_before_remote_operations(service):
    with pytest.raises(ServiceError) as invalid_batch:
        download_submission(service, {"service_url": "https://local-fixture.invalid", "submit_id": "invalid path"})
    assert invalid_batch.value.status == 400
    with pytest.raises(ServiceError) as invalid_date:
        query_submissions(service, {"service_url": "https://local-fixture.invalid", "date_from": "2026-11-30", "date_to": "2026-11-01"})
    assert invalid_date.value.status == 400
