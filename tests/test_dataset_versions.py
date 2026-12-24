import pytest
from PIL import Image
from annotation_web.dataset_versions import handle
from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def sample(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "data"))
    root = tmp_path / "images"
    for name in ("train/a.png", "test/b.png"):
        (root / name).parent.mkdir(parents=True)
        Image.new("RGB", (40, 30), "green").save(root / name)
    svc = AnnotationService(tmp_path / "data")
    mid = svc.create_dataset({"folder_path": str(root), "recursive": True})["manifest_id"]
    return svc, mid, root


def test_snapshot_and_safe_restore(sample):
    svc, mid, root = sample
    iid = svc.workspace(mid, {})["items"][0]["item_id"]
    shape = dict(shape_type="rectangle", label="spot", points=[[1, 2], [22, 24]])
    svc.save_annotation(mid, iid, {"shapes": [shape]})
    snap = handle(svc, mid, "create", {"name": "V1", "model": "v8"})
    version = snap["version"]["id"]
    assert snap["version"]["objects"] == 1
    assert handle(svc, mid, "list", {})["versions"] == [snap["version"]]
    assert handle(svc, mid, "report", dict(version=version))["rows"] == snap["rows"]
    req = dict(version=version, item=iid, expected_work_revision=svc.item_detail(mid, iid)["work_revision"])
    svc.save_annotation(mid, iid, {"shapes": []})
    with pytest.raises(ServiceError) as exc:
        handle(svc, mid, "restore", req)
    assert exc.value.status == 409
    req["expected_work_revision"] = svc.item_detail(mid, iid)["work_revision"]
    assert handle(svc, mid, "restore", req)["saved"]
    assert svc.item_detail(mid, iid)["annotation"]["shapes"][0]["label"] == "spot"
    for path in root.rglob("*.png"):
        Image.new("RGB", (40, 30), "red").save(path)
    with pytest.raises(ServiceError) as exc:
        handle(svc, mid, "document", req)
    assert exc.value.status == 409


def test_check_split_leakage_and_cross_dataset(sample):
    svc, mid, root = sample
    rows = handle(svc, mid, "check", {})["rows"]
    assert len(rows) == 2 and all("跨分組重複影像" in row["warnings"] for row in rows)
    assert not list(root.rglob("*.json"))
    sid = handle(svc, mid, "create", {"name": "one"})["version"]["id"]
    other = svc.create_dataset({"folder_path": str(root / "train")})["manifest_id"]
    with pytest.raises(ServiceError) as exc:
        handle(svc, other, "report", {"version": sid})
    assert exc.value.status == 404


def test_batch_write_rechecks_review_even_when_document_is_unchanged(sample):
    svc, mid, root = sample
    iid = svc.workspace(mid, {})["items"][0]["item_id"]
    current = svc.item_detail(mid, iid)
    svc.review(mid, iid, action="confirm_negative", expected_work_revision=current["work_revision"])
    latest = svc.item_detail(mid, iid)
    assert latest["revision"] == current["revision"]
    for version in (current, latest):
        with pytest.raises(ServiceError) as exc:
            svc.save_reviewed_annotation(mid, iid, {"shapes": []}, version["revision"], version["work_revision"])
        assert exc.value.status == 409
    assert not list(root.rglob("a.json"))


def test_restore_does_not_overwrite_locked_objects(sample):
    svc, mid, _ = sample
    iid = svc.workspace(mid, {})["items"][0]["item_id"]
    snap = handle(svc, mid, "create", {"name": "empty"})
    shape = dict(shape_type="rectangle", label="spot", points=[[1, 2], [22, 24]], flags={"locked": True})
    svc.save_annotation(mid, iid, {"shapes": [shape]})
    with pytest.raises(ServiceError, match="鎖定"):
        handle(svc, mid, "restore", dict(version=snap["version"]["id"], item=iid,
            expected_work_revision=svc.item_detail(mid, iid)["work_revision"]))
    assert svc.item_detail(mid, iid)["annotation"]["shapes"][0]["flags"]["locked"]
