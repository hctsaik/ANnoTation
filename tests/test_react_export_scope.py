from __future__ import annotations

import csv
import json
from pathlib import Path

import pytest
from PIL import Image

from annotation_web.service import AnnotationService, ServiceError


BOX = {"label": "scratch", "shape_type": "rectangle", "points": [[2, 2], [10, 10]]}


@pytest.fixture
def dataset(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app-data"))
    source = tmp_path / "images"
    source.mkdir()
    for name in ("boxed", "unmarked", "negative", "rejected"):
        Image.new("RGB", (20, 20), "white").save(source / f"{name}.png")
    service = AnnotationService()
    manifest_id = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    ids = {Path(item["name"]).stem: item["item_id"] for item in service.workspace(manifest_id)["items"]}
    return service, manifest_id, ids, source


def test_partial_export_writes_only_eligible_rows_for_every_format(dataset, tmp_path: Path):
    service, manifest_id, ids, source = dataset
    service.save_annotation(manifest_id, ids["boxed"], {"shapes": [BOX]})
    service.save_annotation(manifest_id, ids["unmarked"], {"shapes": []})
    service.save_annotation(manifest_id, ids["rejected"], {"shapes": [BOX]})
    for name in ids:
        service.save_classification(manifest_id, ids[name], "inspected")
    service.review(manifest_id, ids["unmarked"], "approved")
    service.review(manifest_id, ids["negative"], "approved", negative=True)
    service.review(manifest_id, ids["rejected"], "rejected")

    formats = ["coco_json", "yolo_txt", "pascal_voc", "imagefolder", "csv"]
    scope = service.export_preview(manifest_id, formats)
    assert (scope["included_items"], scope["annotated_items"], scope["negative_items"]) == (2, 1, 1)
    assert scope["excluded_by_reason"] == {"review_rejected": 1, "unfinished_detection": 1}
    assert str(source) not in json.dumps(scope)
    destination = tmp_path / "fresh"
    settings = {"export_formats": formats, "export_dir": str(destination), "scope_revision": scope["revision"]}
    assert service.export(manifest_id, settings)["mode"] == "scope_blocked"
    assert not destination.exists()
    # A string sent by an API caller does not count as the explicit switch.
    assert service.export(manifest_id, {**settings, "allow_partial": "true"})["mode"] == "scope_blocked"
    done = service.export(manifest_id, {**settings, "allow_partial": True})
    assert (done["mode"], done["total_items"], done["scope"]["excluded_items"]) == ("done", 2, 2)
    coco = json.loads((destination / "coco_json" / "all.json").read_text())
    assert {item["file_name"] for item in coco["images"]} == {"boxed.png", "negative.png"}
    assert len(coco["annotations"]) == 1
    assert {p.name for p in (destination / "yolo_txt" / "images" / "all").iterdir()} == {"boxed.png", "negative.png"}
    assert {p.name for p in (destination / "pascal_voc" / "Annotations").iterdir()} == {"boxed.xml", "negative.xml"}
    assert {p.name for p in (destination / "imagefolder" / "all" / "inspected").iterdir()} == {"boxed.png", "negative.png"}
    csv = (destination / "csv" / "annotations.csv").read_text()
    assert all(f"{name}.png" in csv for name in ("boxed", "negative"))
    assert all(f"{name}.png" not in csv for name in ("unmarked", "rejected"))
    assert service.export(manifest_id, {**settings, "allow_partial": True})["mode"] == "destination_in_use"


def test_reviewed_negative_expires_and_stale_preview_creates_no_outputs(dataset, tmp_path: Path):
    service, manifest_id, ids, source = dataset
    service.save_annotation(manifest_id, ids["boxed"], {"shapes": [BOX]})
    with pytest.raises(ServiceError, match="負樣本"):
        service.review(manifest_id, ids["boxed"], "approved", negative=True)
    service.review(manifest_id, ids["negative"], "approved", negative=True)
    assert service.item_detail(manifest_id, ids["negative"])["item"]["review_negative"]
    scope = service.export_preview(manifest_id, ["coco_json"])
    (source / "negative.json").write_text('{"shapes":[]}', encoding="utf-8")
    detail = service.item_detail(manifest_id, ids["negative"])["item"]
    assert not detail["review_negative"]
    assert detail["review_status"] == "pending"
    destination = tmp_path / "stale"
    result = service.export(manifest_id, {
        "export_dir": str(destination), "allow_partial": True, "scope_revision": scope["revision"],
    })
    assert result["mode"] == "scope_changed"
    assert result["scope"]["negative_items"] == 0
    assert not destination.exists()


def test_classification_only_image_is_eligible_only_for_classification_formats(dataset):
    service, manifest_id, ids, _ = dataset
    service.save_classification(manifest_id, ids["unmarked"], "normal")
    assert service.export_preview(manifest_id, ["imagefolder", "csv"])["included_items"] == 1
    assert service.export_preview(manifest_id, ["imagefolder", "coco_json"])["included_items"] == 0


def test_streamlit_export_keeps_unfinished_rows_and_uses_legacy_format_membership(dataset, tmp_path):
    service, manifest_id, ids, _ = dataset
    service.save_annotation(manifest_id, ids["boxed"], {"shapes": [BOX]})
    service.save_annotation(manifest_id, ids["rejected"], {"shapes": [BOX]})
    service.review(manifest_id, ids["rejected"], "rejected")
    service.save_classification(manifest_id, ids["unmarked"], "normal")
    formats = ["coco_json", "yolo_txt", "pascal_voc", "imagefolder", "csv"]
    scope = service.export_preview(manifest_id, formats, "streamlit")
    assert (scope["included_items"], scope["excluded_items"], scope["confirmation_items"]) == (4, 0, 2)
    assert scope["revision"] != service.export_preview(manifest_id, formats)["revision"]
    destination = tmp_path / "legacy"
    settings = {
        "export_formats": formats, "export_dir": str(destination),
        "scope_revision": scope["revision"], "scope_policy": "streamlit",
    }
    assert service.export(manifest_id, settings)["mode"] == "scope_blocked"
    assert not destination.exists()
    result = service.export(manifest_id, {**settings, "allow_partial": True})
    assert (result["mode"], result["total_items"]) == ("done", 4)
    with (destination / "csv" / "annotations.csv").open(newline="", encoding="utf-8") as file:
        by_name = {Path(row["file_path"]).stem: row for row in csv.DictReader(file)}
    assert set(by_name) == set(ids)
    assert by_name["negative"]["classification"] == by_name["negative"]["label"] == ""
    assert by_name["boxed"]["x1"] == "2.00"
    assert by_name["unmarked"]["classification"] == "normal"
    coco = json.loads((destination / "coco_json" / "all.json").read_text())
    assert {Path(image["file_name"]).stem for image in coco["images"]} == set(ids)
    assert len(coco["annotations"]) == 2
    assert {item.name for item in (destination / "imagefolder" / "all" / "normal").iterdir()} == {"unmarked.png"}
