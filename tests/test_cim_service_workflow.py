from __future__ import annotations

import io
import json
from pathlib import Path
import zipfile

from PIL import Image
import pytest

from annotation_runtime import _manifest_db as manifest_db
from annotation_web.cim_service_workflow import download_submission, query_submissions, sync_history, sync_submit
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

    sidecar.write_text(json.dumps(_sidecar("scratch", [[3, 3], [3, 3]])))
    validation = sync_submit(service, manifest_id, parameters)
    assert validation["mode"] == "validation_error"
    assert payloads == []

    sidecar.write_text(json.dumps(_sidecar("scratch")))
    sent = sync_submit(service, manifest_id, parameters)
    assert sent["mode"] == "partial_fail"
    assert sent["ok_count"] == 1
    assert sent["export_upload_status"] == "failed: synthetic export error"
    assert len(payloads) == 1
    assert payloads[0][0] == "https://local-fixture.invalid/api/v1/datasets/SMM_Issue_20261130/submissions"
    assert [entry["file_name"] for entry in payloads[0][1]["items"]] == ["a.png"]
    assert payloads[0][1]["metadata"]["nt_account"] == "fixture-user"

    attempts = sync_history(service, manifest_id)["attempts"]
    assert [attempt["status"] for attempt in attempts] == ["partial_fail", "validation_error"]
    assert attempts[0]["attempt_id"] == sent["attempt_id"]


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
