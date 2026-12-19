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


@pytest.mark.parametrize("policy", ["qualified", "streamlit"])
@pytest.mark.parametrize("approved_only", [False, True])
def test_msk_pure_and_mixed_masks_never_export_as_boxes_or_negatives(dataset, tmp_path, policy, approved_only):
    service, manifest, ids, folder = dataset
    mask = {"shape_type": "mask", "label": "defect", "points": [[7, 6], [11, 9]],
            "mask": "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAAAAABjWKqcAAAAGklEQVR4nGNkZGD4z8DE8J+BgYGJgZEBChgBJGoCB2w3nsIAAAAASUVORK5CYII="}
    for name, shapes in [("unmarked", [mask]), ("rejected", [BOX, mask]), ("boxed", [BOX])]:
        (folder / f"{name}.json").write_text(json.dumps({"shapes": shapes}))
        service.review(manifest, ids[name], "approved")
    service.review(manifest, ids["negative"], "approved", negative=True)
    for item in ids.values():
        service.save_classification(manifest, item, "normal")
    formats = ["coco_json", "yolo_txt", "pascal_voc", "csv", "imagefolder"]
    scope = service.export_preview(manifest, formats, policy, approved_only=approved_only)
    assert scope["excluded_by_reason"] == {"unsupported_mask": 2}
    assert (scope["included_items"], scope["annotated_items"], scope["negative_items"]) == (2, 1, 1)
    assert {issue["name"] for issue in scope["mask_conflicts"]} == {"unmarked.png", "rejected.png"}
    for issue in scope["mask_conflicts"]:
        assert issue["formats"] == formats[:-1]
        assert issue["item_id"] == ids[Path(issue["name"]).stem]
    assert str(folder) not in json.dumps(scope) and mask["mask"] not in json.dumps(scope)
    destination = tmp_path / policy
    params = {"export_formats": formats, "export_dir": str(destination), "scope_revision": scope["revision"],
              "scope_policy": policy, "approved_only": approved_only}
    assert service.export(manifest, params)["mode"] == "scope_blocked"
    assert not destination.exists()
    result = service.export(manifest, {**params, "allow_partial": True})
    assert result["scope"] == scope
    if policy == "streamlit":
        assert result["mode"] == "scope_blocked" and "遮罩" in result["error"]
        assert not destination.exists()
    else:
        assert result["mode"] == "done"
        coco = json.loads((destination / "coco_json" / "all.json").read_text())
        assert {i["file_name"] for i in coco["images"]} == {"boxed.png", "negative.png"}
        assert len(coco["annotations"]) == 1
        assert {p.name for p in (destination / "yolo_txt" / "images" / "all").iterdir()} == {"boxed.png", "negative.png"}
        assert {p.stem for p in (destination / "pascal_voc" / "Annotations").iterdir()} == {"boxed", "negative"}
        assert {p.stem for p in (destination / "imagefolder" / "all" / "normal").iterdir()} == {"boxed", "negative"}
        with (destination / "csv" / "annotations.csv").open(encoding="utf-8") as file:
            assert {Path(row["file_path"]).stem for row in csv.DictReader(file)} == {"boxed", "negative"}
    classification = service.export_preview(manifest, ["imagefolder"], policy, approved_only=approved_only)
    assert classification["included_items"] == 4 and not classification.get("mask_conflicts")


@pytest.mark.parametrize("policy", ["qualified", "streamlit"])
@pytest.mark.parametrize("approved", [False, True])
def test_rev_04a_six_decisions_control_all_writers_and_scope(tmp_path, monkeypatch, policy, approved):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "state"))
    folder = tmp_path / "six"
    folder.mkdir()
    for name in ("unlabeled", "labeled", "negative", "verified", "needs_review", "excluded"):
        Image.new("RGB", (20, 20), "white").save(folder / f"{name}.png")
    service = AnnotationService()
    manifest = service.create_dataset({"folder_path": str(folder)})["manifest_id"]
    ids = {Path(it["name"]).stem: it["item_id"] for it in service.workspace(manifest)["items"]}

    def decide(name, action, reason=""):
        revision = service.item_detail(manifest, ids[name])["work_revision"]
        service.review(manifest, ids[name], action=action, expected_work_revision=revision, comment=reason)

    for name in ("labeled", "needs_review", "excluded"):
        service.save_annotation(manifest, ids[name], {"shapes": [BOX]})
    for name in ("negative", "verified"):
        decide(name, "confirm_negative")
    decide("verified", "verify")
    decide("needs_review", "flag", "uncertain")
    decide("excluded", "exclude", "out of focus")
    service.save_classification(manifest, ids["unlabeled"], "normal")
    service.review(manifest, ids["unlabeled"], "approved")
    formats = ["coco_json", "yolo_txt", "pascal_voc", "csv"]
    expected = {"verified"} if approved else {"labeled", "negative", "verified"}
    if policy == "streamlit" and not approved:
        expected.add("unlabeled")
    scope = service.export_preview(manifest, formats, policy, approved_only=approved)
    assert scope["negative_items"] == (1 if approved else 2)
    assert scope["included_items"] == len(expected)
    if not approved:
        assert scope["excluded_by_reason"]["excluded"] == scope["excluded_by_reason"]["needs_review"] == 1
        assert {row.get("work_reason") for row in scope["excluded_examples"]} >= {"out of focus", "uncertain"}
    settings = {"export_formats": formats, "scope_policy": policy, "approved_only": approved,
                "scope_revision": scope["revision"], "allow_partial": True}
    out = tmp_path / "export"
    result = service.export(manifest, {**settings, "export_dir": str(out)})
    assert result["mode"] == "done" and result["scope"] == scope
    assert {Path(it["file_name"]).stem for it in json.loads((out / "coco_json/all.json").read_text())["images"]} == expected
    assert {p.stem for p in (out / "yolo_txt/images").rglob("*.png")} == expected
    assert {p.stem for p in (out / "pascal_voc/Annotations").glob("*.xml")} == expected
    with (out / "csv/annotations.csv").open(encoding="utf-8") as stream:
        assert {Path(row["file_path"]).stem for row in csv.DictReader(stream)} == expected
    cls = service.export_preview(manifest, ["imagefolder"], policy, approved_only=True)
    output = tmp_path / "classification"
    result = service.export(manifest, {"scope_policy": policy, "approved_only": True, "export_formats": ["imagefolder"],
                                      "export_dir": str(output), "scope_revision": cls["revision"], "allow_partial": True})
    assert result["mode"] == "done"
    assert {p.stem for p in output.rglob("*.png")} == {"unlabeled"}
    decide("verified", "exclude", "new reason")
    stale = tmp_path / "stale"
    assert service.export(manifest, {**settings, "export_dir": str(stale)})["mode"] == "scope_changed"
    assert not stale.exists()


@pytest.mark.parametrize("policy", ["qualified", "streamlit"])
def test_rev_04b_cohort_hash_includes_decision_comment_and_document_content(dataset, policy):
    service, manifest, ids, folder = dataset
    item = ids["boxed"]
    service.save_annotation(manifest, item, {"shapes": [BOX]})
    service.review(manifest, item, action="verify", expected_work_revision=service.item_detail(manifest, item)["work_revision"])
    def scope():
        return service.export_preview(manifest, ["coco_json"], policy, approved_only=True)
    initial = scope()
    assert initial["included_items"] == 1
    review = folder / "boxed.png.review.json"
    review.write_text(json.dumps({**json.loads(review.read_text()), "comment": "second pass"}))
    assert scope()["revision"] != initial["revision"]
    annotation = folder / "boxed.json"
    annotation.write_text(annotation.read_text() + " ")
    assert scope()["included_items"] == 0
