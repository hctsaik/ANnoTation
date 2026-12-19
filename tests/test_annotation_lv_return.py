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


def test_restore_scoped_sam_must_never_fall_back_to_general_grant(batch):
    from annotation_web.inline_sam import SamImage
    service, image, body = batch
    mid = service.open_lv_handoff(body)["manifest_id"]
    def resolve(key):
        return service.folder_grant_resolver(key)
    resolve.restore = lambda path, scope: "scoped" if path == str(image.parent) and scope["handoff_id"] == body["handoff_id"] else None
    resumed = AnnotationService(folder_grant_resolver=resolve)
    item = resumed.workspace(mid)["items"][0]["item_id"]
    assert SamImage.resolve(resumed, mid, item).grant_id == "scoped"
    resolve.restore = lambda *_: "general"
    denied = AnnotationService(folder_grant_resolver=resolve)
    assert denied.workspace(mid)["folder_access"] == "resend"
    with pytest.raises(ServiceError):
        SamImage.resolve(denied, mid, item)
    with pytest.raises(ServiceError):
        denied.renew_folder_access(mid, {"folder_grant_id":"general"})
