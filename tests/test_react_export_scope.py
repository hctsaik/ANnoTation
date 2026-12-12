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


@pytest.mark.parametrize("policy", ["qualified", "streamlit"])
def test_approved_export_uses_one_cohort_for_all_formats_and_splits(dataset, tmp_path, policy):
    service, manifest_id, ids, _ = dataset
    for name in ("boxed", "unmarked", "rejected"):
        service.save_annotation(manifest_id, ids[name], {"shapes": [BOX]})
    for item_id in ids.values():
        service.save_classification(manifest_id, item_id, "inspected")
    service.review(manifest_id, ids["boxed"], "approved")
    service.review(manifest_id, ids["negative"], "approved", negative=True)
    service.review(manifest_id, ids["rejected"], "rejected")

    formats = ["coco_json", "yolo_txt", "pascal_voc", "imagefolder", "csv"]
    scope = service.export_preview(manifest_id, formats, policy, approved_only=True)
    assert scope["approved_only"] is True
    assert (scope["source_total_items"], scope["total_items"], scope["included_items"]) == (4, 2, 2)
    assert (scope["annotated_items"], scope["negative_items"], scope["excluded_items"]) == (1, 1, 0)
    assert scope.get("confirmation_items", 0) == 0

    destination = tmp_path / "approved-release"
    result = service.export(manifest_id, {
        "export_dir": str(destination), "export_formats": formats, "scope_policy": policy,
        "approved_only": True, "scope_revision": scope["revision"],
        "enable_split": True, "split_train": 50, "split_val": 50, "split_test": 0,
    })
    assert (result["mode"], result["total_items"], result["split_counts"]) == (
        "done", 2, {"train": 1, "val": 1, "test": 0},
    )
    expected = {"boxed", "negative"}
    coco_images = set()
    for path in (destination / "coco_json").glob("*.json"):
        coco_images.update(Path(item["file_name"]).stem for item in json.loads(path.read_text())["images"])
    assert coco_images == expected
    assert {p.stem for p in (destination / "yolo_txt" / "images").rglob("*.png")} == expected
    assert {p.stem for p in (destination / "yolo_txt" / "labels").rglob("*.txt")} == {"boxed"}
    assert {p.stem for p in (destination / "pascal_voc" / "Annotations").glob("*.xml")} == expected
    assert {p.stem for p in (destination / "imagefolder").rglob("*.png")} == expected
    with (destination / "csv" / "annotations.csv").open(newline="", encoding="utf-8") as file:
        by_name = {Path(row["file_path"]).stem: row for row in csv.DictReader(file)}
    assert set(by_name) == expected
    assert {row["split"] for row in by_name.values()} == {"train", "val"}


def test_approved_export_preflight_refuses_empty_stale_and_unconfirmed_scopes(dataset, tmp_path):
    service, manifest_id, ids, source = dataset
    service.save_annotation(manifest_id, ids["boxed"], {"shapes": [BOX]})
    formats = ["coco_json"]
    destination = tmp_path / "must-not-write"
    options = {"export_dir": str(destination), "export_formats": formats, "approved_only": True}

    with pytest.raises(ServiceError, match="重新確認"):
        service.export(manifest_id, options)
    with pytest.raises(ServiceError, match="核准匯出範圍"):
        service.export(manifest_id, {**options, "approved_only": "true"})
    empty_scope = service.export_preview(manifest_id, formats, approved_only=True)
    assert empty_scope["included_items"] == empty_scope["total_items"] == 0
    assert service.export(manifest_id, {**options, "scope_revision": empty_scope["revision"]})["mode"] == "scope_blocked"

    service.review(manifest_id, ids["boxed"], "approved")
    service.review(manifest_id, ids["negative"], "approved", negative=True)
    scope = service.export_preview(manifest_id, formats, approved_only=True)
    assert scope["included_items"] == 2
    assert service.export(manifest_id, {**options, "scope_revision": empty_scope["revision"]})["mode"] == "scope_changed"
    service.review(manifest_id, ids["boxed"], "pending", clear_record=True)
    stale = service.export(manifest_id, {**options, "scope_revision": scope["revision"]})
    assert (stale["mode"], stale["scope"]["included_items"]) == ("scope_changed", 1)

    negative_scope = service.export_preview(manifest_id, formats, approved_only=True)
    (source / "negative.json").write_text('{"shapes":[]}', encoding="utf-8")
    stale = service.export(manifest_id, {**options, "scope_revision": negative_scope["revision"]})
    assert (stale["mode"], stale["scope"]["total_items"]) == ("scope_changed", 0)
    assert not destination.exists()
