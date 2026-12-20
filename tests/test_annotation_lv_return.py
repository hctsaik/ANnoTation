"""Scoped NativeApp → Annotation grants, including warm launch and stale images."""
import hashlib
import json

import pytest
from PIL import Image

from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def batch(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app"))
    folder = tmp_path.resolve() / "lv_labeling_handoff" / "cleanlab_exact" / "images"
    folder.mkdir(parents=True)
    image = folder / "a.jpg"
    Image.new("RGB", (40, 42)).save(image)
    encoded = json.dumps([[image.name, hashlib.sha256(image.read_bytes()).hexdigest()]], separators=(",", ":"))
    scope = {"handoff_id": folder.parent.name, "image_count": 1,
             "images_sha256": hashlib.sha256(encoded.encode()).hexdigest()}
    grants = {"general": {"path": str(folder)}, "scoped": {"path": str(folder), "lv_handoff": scope}}
    return AnnotationService(folder_grant_resolver=grants.get), image, {
        "handoff_id": scope["handoff_id"], "folder_grant_id": "scoped"}


def test_exact_grant_reuse_and_save(batch):
    service, image, body = batch
    result = service.open_lv_handoff(body)
    assert result["item_count"] == 1 and not result["reused"]
    mid = result["manifest_id"]
    assert service.open_lv_handoff(body) == {**result, "reused": True}
    workspace = service.workspace(mid)
    assert workspace["lv_handoff_id"] == body["handoff_id"]
    assert workspace["folder_access"] == "authorized"
    item = workspace["items"][0]["item_id"]
    original = image.read_bytes()
    shape = {"label": "train", "shape_type": "rectangle", "points": [[1, 1], [21, 23]]}
    service.save_annotation(mid, item, {"shapes": [shape]})
    sidecar = image.with_suffix(".json")
    assert json.loads(sidecar.read_text())["shapes"][0]["label"] == "train"
    assert image.read_bytes() == original
    saved = sidecar.read_bytes()
    Image.new("RGB", (40, 42), "red").save(image)
    with pytest.raises(ServiceError) as exc:
        service.save_annotation(mid, item, {"shapes": []})
    assert exc.value.status == 409 and sidecar.read_bytes() == saved


def test_lv_palette_is_ordered_local_and_validated_on_save(batch):
    service, image, body = batch
    cfg = service._process("012")._cfg
    cfg.save_config({**cfg.load_config(), "annotation_labels": ["person", "bus"]})
    palette = image.parent.parent / "classes.txt"
    palette.write_text("\ufeffspot\nscratch\nspot\n", encoding="utf-8")
    mid = service.open_lv_handoff(body)["manifest_id"]
    workspace = service.workspace(mid, {"labels": ["person"]})
    item = workspace["items"][0]["item_id"]
    assert workspace["labels"] == ["spot", "scratch"]
    assert service.item_detail(mid, item)["item"]["class_source_labels"] == workspace["labels"]
    assert cfg.get_classes_path(mid).read_text().splitlines() == workspace["labels"]
    shape = {"label": "scratch", "shape_type": "rectangle", "points": [[1, 1], [21, 23]]}
    service.save_annotation(mid, item, {"shapes": [shape]})
    saved = image.with_suffix(".json").read_bytes()
    assert json.loads(saved)["shapes"][0]["label"] == "scratch"
    with pytest.raises(ServiceError, match="LV") as exc:
        service.save_annotation(mid, item, {"shapes": [shape, {**shape, "label": "person"}]})
    assert exc.value.status == 422 and image.with_suffix(".json").read_bytes() == saved
    assert service.open_lv_handoff(body)["reused"]
    assert service.workspace(mid)["labels"] == ["spot", "scratch"]
    assert cfg.load_config()["annotation_labels"] == ["person", "bus"]


@pytest.mark.parametrize("change", [
    {"folder_grant_id": "general"}, {"handoff_id": "other"}, {"handoff_id": ".."},
    {"folder_path": "/tmp"}, {"folder_grant_id": "missing"},
])
def test_no_fallback_to_another_batch_or_unscoped_path(batch, change):
    service, _, body = batch
    with pytest.raises(ServiceError) as exc:
        service.open_lv_handoff({**body, **change})
    assert exc.value.status in (400, 403)
    assert not service.list_manifests()


def test_scope_cannot_be_repurposed_or_expanded(batch):
    service, image, body = batch
    with pytest.raises(ServiceError) as exc:
        service.resolve_directory(body, "folder_path", "folder_grant_id")
    assert exc.value.status == 403
    for path in (image.with_name("extra.jpg"), image.with_suffix(".json")):
        if path.suffix == ".json":
            path.symlink_to(image)
        else:
            path.write_bytes(image.read_bytes())
        with pytest.raises(ServiceError) as exc:
            service.open_lv_handoff(body)
        assert exc.value.status == 409
        path.unlink()


def test_scoped_palette_does_not_follow_links(batch):
    service, image, body = batch
    palette = image.parent.parent / "classes.txt"
    palette.write_text("train\nairplane\ngiraffe\n")
    manifest = service._manifest(service.open_lv_handoff(body)["manifest_id"])
    assert service._canvas_source_labels(manifest, image) == ["train", "airplane", "giraffe"]
    palette.rename(palette.with_suffix(".untrusted"))
    palette.symlink_to(palette.with_suffix(".untrusted"))
    assert service._canvas_source_labels(manifest, image) == []


@pytest.mark.parametrize("scope_kind", ["exact", "other", "general"])
def test_sam_recovers_only_the_same_lv_batch(batch, scope_kind, monkeypatch):
    from annotation_web.inline_sam import SamImage

    service, image, body = batch
    record = service.folder_grant_resolver("scoped")
    mid = service.open_lv_handoff(body)["manifest_id"]
    item = service.workspace(mid)["items"][0]["item_id"]
    calls = []
    monkeypatch.setattr("annotation_web.service.time.sleep", lambda _: None)

    def resolve(grant):
        if grant != "fresh":
            raise ValueError("expired")
        if scope_kind == "general":
            return {"path": record["path"]}
        if scope_kind == "other":
            return {**record, "lv_handoff": {**record["lv_handoff"], "handoff_id": "other"}}
        return record

    def restore(folder, scope):
        assert folder == str(image.parent) and scope == record["lv_handoff"]
        calls.append(folder)
        if len(calls) == 1:
            raise OSError("host is recording this batch")
        return "fresh"

    resolve.restore = restore
    service.folder_grant_resolver = resolve
    if scope_kind == "exact":
        sam = SamImage.resolve(service, mid, item)
        assert (sam.grant_id, sam.relative_path) == ("fresh", image.name)
        assert service.workspace(mid)["folder_access"] == "authorized"
        assert len(calls) == 2
        image.write_bytes(b"wrong image")
        with pytest.raises(ServiceError) as exc:
            SamImage.resolve(service, mid, item)
        assert exc.value.status == 409
    else:
        with pytest.raises(ServiceError) as exc:
            SamImage.resolve(service, mid, item)
        assert exc.value.status == 403
        assert service.workspace(mid)["folder_access"] == "resend"
