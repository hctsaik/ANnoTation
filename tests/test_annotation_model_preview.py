from __future__ import annotations

import http.client
import io
import json
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from annotation_runtime import _manifest_db
from annotation_web import prelabel
from annotation_web.server import make_handler
from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    data_dir = tmp_path / "app-data"
    monkeypatch.setenv("APP_DATA_DIR", str(data_dir))
    source = tmp_path / "images"
    source.mkdir()
    for name in ("a.png", "b.png", "c.png"):
        Image.new("RGB", (20, 16), "white").save(source / name)
    service = AnnotationService(data_dir)
    manifest_id = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    records = {
        Path(item["file_path"]).name: item["item_id"]
        for item in _manifest_db.get_manifest_items(service.db_path, manifest_id)
    }
    service.workspace(manifest_id, {"labels": ["刮痕", "人工"]})
    return service, manifest_id, source, records


def python_params(path, selected):
    return {
        "provider": "python",
        "script_path": str(path),
        "trust_local_script": True,
        "item_ids": selected,
        "confidence": 0.6,
    }


def fixture_script(tmp_path, content):
    script = tmp_path / "輸出預測.py"
    script.write_text(content, encoding="utf-8")
    return script


def test_replace_preview_requires_confirmation_and_preserves_original_sidecars(workspace, tmp_path):
    service, manifest_id, source, items = workspace
    original = b'{"flags":{"keep":true},"shapes":[{"label":"old","shape_type":"rectangle","points":[[1,1],[3,4]]}]}\n'
    for name in ("a.json", "b.json"):
        (source / name).write_bytes(original)
    script = fixture_script(tmp_path, """
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--image', type=Path)
image = parser.parse_args().image
predictions = [{"label": "刮痕", "score": 0.9, "points": [[5, 6], [10, 11]]}] if image.name == "a.png" else []
print(json.dumps({"predictions": predictions}))
""")
    selected = [items["a.png"], items["b.png"]]
    preview = service.preview_model(manifest_id, {**python_params(script, selected), "existing": "replace"})
    assert [item["status"] for item in preview["items"]] == ["ready", "ready"]
    assert preview["items"][1]["predictions"] == []
    request = {"preview_id": preview["preview_id"], "item_ids": selected, "label_map": {"刮痕": "刮痕"}}
    with pytest.raises(ServiceError, match="確認覆蓋"):
        service.apply_model(manifest_id, request)
    assert (source / "a.json").read_bytes() == (source / "b.json").read_bytes() == original

    result = service.apply_model(manifest_id, {**request, "confirm_replacement": True})
    assert result["applied"] == 2 and result["detected"] == 1
    assert [shape["label"] for shape in json.loads((source / "a.json").read_bytes())["shapes"]] == ["刮痕"]
    assert json.loads((source / "b.json").read_bytes())["shapes"] == []
    backup = service.data_dir / "prelabel-backups" / manifest_id / preview["preview_id"]
    assert [(backup / f"{item_id}.json").read_bytes() for item_id in selected] == [original, original]


def test_detection_replacement_requires_approved_opt_in_and_current_review(workspace, tmp_path):
    service, manifest_id, source, items = workspace
    item_id = items["a.png"]
    image = source / "a.png"
    annotation_path = image.with_suffix(".json")
    review_path = source / "a.png.review.json"
    original = b'{"shapes":[{"label":"old","shape_type":"rectangle","points":[[1,1],[3,4]]}]}'
    annotation_path.write_bytes(original)
    service.review(manifest_id, item_id, "approved", "先前已核准")
    script = fixture_script(tmp_path, '''print('{"predictions":[{"label":"刮痕","score":0.9,"points":[[5,6],[10,11]]}]}')''')
    params = {**python_params(script, [item_id]), "existing": "replace"}

    default = service.preview_model(manifest_id, params)
    assert default["items"][0]["status"] == "skipped"
    with pytest.raises(ServiceError, match="只可在覆蓋"):
        service.preview_model(manifest_id, {**params, "existing": "append", "include_approved": True})
    with pytest.raises(ServiceError, match="只可在覆蓋"):
        service.preview_model(manifest_id, {**params, "task": "classification", "existing": "skip", "include_approved": True})

    opted_in = {**params, "include_approved": True}
    preview = service.preview_model(manifest_id, opted_in)
    assert (preview["items"][0]["status"], preview["items"][0]["overwrites_approved"]) == ("ready", True)
    request = {"preview_id": preview["preview_id"], "confirm_replacement": True}
    with pytest.raises(ServiceError, match="確認覆蓋已核准"):
        service.apply_model(manifest_id, request)
    assert annotation_path.read_bytes() == original
    service.review(manifest_id, item_id, "approved", "預覽後審核有修改")
    review_raw = review_path.read_bytes()
    result = service.apply_model(manifest_id, {**request, "confirm_approved_replacement": True})
    assert result["errors"] == 1 and "已變更" in result["items"][0]["message"]
    assert annotation_path.read_bytes() == original and review_path.read_bytes() == review_raw

    current = service.preview_model(manifest_id, opted_in)
    result = service.apply_model(manifest_id, {
        **request, "preview_id": current["preview_id"], "confirm_approved_replacement": True,
    })
    assert result["applied"] == 1
    info = service.item_detail(manifest_id, item_id)
    assert info["item"]["review_status"] == "pending"
    assert [shape["label"] for shape in info["annotation"]["shapes"]] == ["刮痕"]
    backup = service.data_dir / "prelabel-backups" / manifest_id / current["preview_id"]
    assert (backup / f"{item_id}.json").read_bytes() == original
    assert (backup / f"{item_id}.review.json").read_bytes() == review_raw


def test_approved_classification_overwrite_keeps_geometry_and_backups(workspace, tmp_path):
    service, manifest_id, source, items = workspace
    item_id = items["a.png"]
    annotation_path = source / "a.json"
    review_path = source / "a.png.review.json"
    original = {
        "imagePath": "a.png", "flags": {"classification": "原分類", "team": True, "confidence": 0.97},
        "shapes": [{"label": "人工", "shape_type": "polygon", "points": [[1, 1], [2, 2], [3, 1]], "group_id": 5}],
        "custom": {"lot": "L001"},
    }
    annotation_path.write_text(json.dumps(original, ensure_ascii=False), encoding="utf-8")
    raw_annotation = annotation_path.read_bytes()
    service.review(manifest_id, item_id, "approved", "先前已核准")
    raw_review = review_path.read_bytes()
    script = fixture_script(tmp_path, '''print('{"classification":{"label":"新分類","score":0.91}}')''')
    params = {**python_params(script, [item_id]), "task": "classification", "existing": "replace"}

    assert service.preview_model(manifest_id, params)["items"][0]["status"] == "skipped"
    preview = service.preview_model(manifest_id, {**params, "include_approved": True})
    item = preview["items"][0]
    assert (item["status"], item["overwrites_approved"], item["previous_classification"]) == ("ready", True, "原分類")
    assert annotation_path.read_bytes() == raw_annotation and review_path.read_bytes() == raw_review
    request = {"preview_id": preview["preview_id"], "confirm_approved_replacement": True}
    with pytest.raises(ServiceError, match="確認覆蓋已核准"):
        service.apply_model(manifest_id, request)
    assert service.apply_model(manifest_id, {**request, "confirm_replacement": True})["applied"] == 1
    assert json.loads(annotation_path.read_text(encoding="utf-8")) == {
        **original, "flags": {"classification": "新分類", "team": True, "confidence": 0.91},
    }
    state = service.item_detail(manifest_id, item_id)["item"]
    assert state["classification"] == "新分類" and state["review_status"] == "pending"
    backup = service.data_dir / "prelabel-backups" / manifest_id / preview["preview_id"]
    assert (backup / f"{item_id}.json").read_bytes() == raw_annotation
    assert (backup / f"{item_id}.review.json").read_bytes() == raw_review


def test_python_previews_without_writes_then_maps_applies_and_reports_per_image(workspace, tmp_path):
    service, manifest_id, source, items = workspace
    before_image = (source / "a.png").read_bytes()
    human = b'{"flags":{"keep":true},"shapes":[{"label":"human","shape_type":"rectangle","points":[[1,1],[2,2]]}]}'
    (source / "c.json").write_bytes(human)
    script = fixture_script(tmp_path, """
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--image', type=Path)
image = parser.parse_args().image
if image.name == 'b.png':
    raise SystemExit(3)
image.write_bytes(b'disposable copy')
print(json.dumps({'predictions': [
    {'label': '原始', 'score': 0.83, 'points': [[2, 3], [12, 11]]},
    {'label': 'low', 'score': 0.20, 'points': [[2, 3], [12, 11]]},
]}, ensure_ascii=False))
""")
    preview = service.preview_model(manifest_id, python_params(script, list(items.values())))
    rows = {item["name"]: item for item in preview["items"]}
    assert rows["a.png"]["status"] == "ready"
    assert preview["labels"] == ["原始"]
    assert rows["b.png"]["status"] == "error"
    assert "結束碼為 3" in rows["b.png"]["message"]
    assert rows["c.png"]["status"] == "skipped"
    assert not (source / "a.json").exists()
    assert (source / "a.png").read_bytes() == before_image
    assert (source / "c.json").read_bytes() == human
    assert str(tmp_path) not in str(preview)

    with pytest.raises(ServiceError, match="尚未對應"):
        service.apply_model(manifest_id, {"preview_id": preview["preview_id"], "label_map": {}})
    result = service.apply_model(manifest_id, {
        "preview_id": preview["preview_id"], "label_map": {"原始": "刮痕"},
    })
    assert (result["applied"], result["skipped"], result["errors"], result["detected"]) == (1, 1, 1, 1)
    shape = service.item_detail(manifest_id, items["a.png"])["annotation"]["shapes"][0]
    assert shape["label"] == "刮痕" and shape["score"] == 0.83
    assert shape["annotation_source"] == {
        "type": "model", "provider": "python", "model_name": script.name, "predicted_label": "原始",
    }
    assert (source / "c.json").read_bytes() == human
    assert not (source / "b.json").exists()
    with pytest.raises(ServiceError, match="已套用"):
        service.apply_model(manifest_id, {"preview_id": preview["preview_id"], "label_map": {"原始": "刮痕"}})


def test_yolo_segmentation_uses_same_workflow_and_keeps_human_metadata(workspace, tmp_path, monkeypatch):
    service, manifest_id, source, items = workspace
    model = tmp_path / "custom.onnx"
    model.write_bytes(b"model fixture")
    item_id = items["a.png"]
    manual = {"label": "人工", "shape_type": "rectangle", "points": [[1, 2], [4, 5]], "description": "人工確認"}
    service.save_annotation(manifest_id, item_id, {"shapes": [manual], "flags": {"preserve": True}})
    service.save_classification(manifest_id, item_id, "NG")
    service.review(manifest_id, item_id, "rejected", "邊緣待檢查")
    service.review(manifest_id, items["b.png"], "approved", "完成")
    calls = []

    class FakeYOLO:
        names = {0: "刮痕"}

        def __init__(self, path):
            assert path == str(model)

        def __call__(self, path, *, conf, verbose):
            calls.append((Path(path).name, conf, verbose))
            box = SimpleNamespace(cls=[0], conf=[0.91])
            masks = SimpleNamespace(xy=[[[4, 4], [8, 4], [8, 9]]])
            return [SimpleNamespace(boxes=[box], masks=masks)]

    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=FakeYOLO))
    manual_bytes = (source / "a.json").read_bytes()
    preview = service.preview_model(manifest_id, {
        "provider": "yolo", "model_path": str(model), "existing": "append", "confidence": 0.5,
        "item_ids": [item_id, items["b.png"]],
    })
    assert calls == [("a.png", 0.5, False)]
    assert preview["items"][0]["predictions"][0]["shape_type"] == "polygon"
    assert preview["items"][1]["status"] == "skipped"
    assert (source / "a.json").read_bytes() == manual_bytes
    result = service.apply_model(manifest_id, {"preview_id": preview["preview_id"]})
    assert result["applied"] == 1 and result["skipped"] == 1
    detail = service.item_detail(manifest_id, item_id)
    assert detail["annotation"]["shapes"][0] == manual
    assert detail["annotation"]["shapes"][1]["annotation_source"]["provider"] == "yolo"
    assert detail["annotation"]["flags"] == {"preserve": True}
    assert detail["item"]["classification"] == "NG"
    assert detail["item"]["review_comment"] == "邊緣待檢查"
    assert not (source / "b.json").exists()


def test_changes_after_preview_are_reported_individually(workspace, tmp_path):
    service, manifest_id, source, items = workspace
    script = fixture_script(tmp_path, '''print('{"predictions":[{"label":"刮痕","score":0.9,"points":[[1,2],[5,6]]}]}')''')
    preview = service.preview_model(manifest_id, python_params(script, list(items.values())))
    manual = {"label": "人工", "shape_type": "rectangle", "points": [[1, 1], [5, 5]]}
    service.save_annotation(manifest_id, items["a.png"], {"shapes": [manual]})
    service.review(manifest_id, items["b.png"], "approved", "完成")
    result = service.apply_model(manifest_id, {"preview_id": preview["preview_id"]})
    assert [row["status"] for row in result["items"]] == ["error", "error", "applied"]
    assert "重新預覽" in result["items"][0]["message"]
    assert service.item_detail(manifest_id, items["a.png"])["annotation"]["shapes"] == [manual]
    assert not (source / "b.json").exists()


def test_invalid_empty_untrusted_and_timed_out_scripts_do_not_write(workspace, tmp_path, monkeypatch):
    service, manifest_id, source, items = workspace
    selected = [items["a.png"]]
    script = fixture_script(tmp_path, 'print("not json")')
    params = python_params(script, selected)
    with pytest.raises(ServiceError, match="請確認你信任"):
        service.preview_model(manifest_id, {**params, "trust_local_script": False})
    preview = service.preview_model(manifest_id, params)
    assert "UTF-8 JSON" in preview["items"][0]["message"]

    script.write_text('print(\'{"predictions":[{"label":"刮痕","score":0.9,"points":[[0,0],[99,99]]}]}\')', encoding="utf-8")
    preview = service.preview_model(manifest_id, params)
    assert "像素座標無效" in preview["items"][0]["message"]

    script.write_text('print(\'{"predictions":[]}\')', encoding="utf-8")
    preview = service.preview_model(manifest_id, params)
    assert preview["items"][0]["status"] == "empty"
    assert service.apply_model(manifest_id, {"preview_id": preview["preview_id"]})["skipped"] == 1

    script.write_text("import time; time.sleep(5)", encoding="utf-8")
    monkeypatch.setattr(prelabel, "_PYTHON_TIMEOUT_SECONDS", 0.05)
    preview = service.preview_model(manifest_id, params)
    assert "腳本逾時" in preview["items"][0]["message"]
    assert not (source / "a.json").exists()


def test_preview_cannot_cross_datasets_or_survive_expiration(workspace, tmp_path, monkeypatch):
    service, manifest_id, source, items = workspace
    script = fixture_script(tmp_path, 'print(\'{"predictions":[]}\')')
    params = python_params(script, [items["a.png"]])
    preview = service.preview_model(manifest_id, params)
    other = service.create_dataset({"folder_path": str(source), "manifest_name": "Second dataset"})
    with pytest.raises(ServiceError, match="不屬於此資料集"):
        service.apply_model(other["manifest_id"], {"preview_id": preview["preview_id"]})
    monkeypatch.setattr(prelabel, "PREVIEW_TTL_SECONDS", 0)
    expired = service.preview_model(manifest_id, params)
    with pytest.raises(ServiceError, match="已過期"):
        service.apply_model(manifest_id, {"preview_id": expired["preview_id"]})


def test_python_classification_preserves_geometry_and_existing_human_categories(workspace, tmp_path):
    service, manifest_id, source, ids = workspace
    service.workspace(manifest_id, {"labels": ["刮痕"], "classification_labels": ["正常", "瑕疵"]})
    service.save_annotation(manifest_id, ids["a.png"], {
        "flags": {"notes": "保留"},
        "shapes": [{"label": "刮痕", "shape_type": "rectangle", "points": [[1, 2], [5, 6]]}],
    })
    sidecar = json.loads((source / "a.json").read_text(encoding="utf-8"))
    service.save_classification(manifest_id, ids["b.png"], "正常")
    service.review(manifest_id, ids["c.png"], "approved", "人工完成")
    script = fixture_script(tmp_path, '''print('{"classification":{"label":"defect","score":0.91}}')''')
    params = {**python_params(script, list(ids.values())), "task": "classification"}
    preview = service.preview_model(manifest_id, params)
    assert preview["task"] == "classification"
    assert preview["labels"] == ["defect"]
    rows = {row["name"]: row for row in preview["items"]}
    assert rows["a.png"]["classification"] == {"label": "defect", "score": 0.91}
    assert rows["a.png"]["predictions"] == []
    assert rows["b.png"]["status"] == "skipped"
    assert rows["c.png"]["status"] == "skipped"
    assert service.item_detail(manifest_id, ids["a.png"])["item"]["classification"] == ""
    with pytest.raises(ServiceError, match="整張影像分類"):
        service.apply_model(manifest_id, {"preview_id": preview["preview_id"], "label_map": {"defect": "刮痕"}})

    result = service.apply_model(manifest_id, {"preview_id": preview["preview_id"], "label_map": {"defect": "瑕疵"}})
    assert (result["applied"], result["skipped"], result["errors"]) == (1, 2, 0)
    assert service.item_detail(manifest_id, ids["a.png"])["item"]["classification"] == "瑕疵"
    assert service.item_detail(manifest_id, ids["b.png"])["item"]["classification"] == "正常"
    assert service.item_detail(manifest_id, ids["c.png"])["item"]["classification"] == ""
    assert json.loads((source / "a.json").read_text(encoding="utf-8")) == {
        **sidecar, "flags": {"notes": "保留", "classification": "瑕疵", "confidence": 0.91},
    }
    assert not (source / "b.json").exists()

    payload = {**params, "item_ids": [ids["b.png"]], "existing": "replace"}
    overwrite = service.preview_model(manifest_id, payload)
    assert overwrite["items"][0]["previous_classification"] == "正常"
    service.save_classification(manifest_id, ids["b.png"], "")
    stale = service.apply_model(manifest_id, {"preview_id": overwrite["preview_id"], "label_map": {"defect": "瑕疵"}})
    assert "分類已變更" in stale["items"][0]["message"]
    assert service.item_detail(manifest_id, ids["b.png"])["item"]["classification"] == ""

    service.save_classification(manifest_id, ids["b.png"], "正常")
    overwrite = service.preview_model(manifest_id, payload)
    result = service.apply_model(manifest_id, {"preview_id": overwrite["preview_id"], "label_map": {"defect": "瑕疵"}})
    assert result["applied"] == 1
    backup_dir = service.data_dir / "prelabel-backups" / manifest_id / overwrite["preview_id"]
    assert json.loads((backup_dir / f"{ids['b.png']}.classification.json").read_text(encoding="utf-8")) == {
        "classification": "正常",
    }
    assert service.item_detail(manifest_id, ids["b.png"])["item"]["classification"] == "瑕疵"
    assert json.loads((source / "b.json").read_text(encoding="utf-8")) == {
        "version": "2.4.0", "shapes": [], "imagePath": "b.png", "imageData": None,
        "imageWidth": 20, "imageHeight": 16, "flags": {"classification": "瑕疵", "confidence": 0.91},
    }
    original_bytes = (source / "a.json").read_bytes()
    replace_existing = service.preview_model(manifest_id, {**payload, "item_ids": [ids["a.png"]]})
    assert service.apply_model(manifest_id, {
        "preview_id": replace_existing["preview_id"], "label_map": {"defect": "瑕疵"},
    })["applied"] == 1
    existing_backup = service.data_dir / "prelabel-backups" / manifest_id / replace_existing["preview_id"]
    assert (existing_backup / f"{ids['a.png']}.json").read_bytes() == original_bytes
    renamed = service.update_labels(manifest_id, "rename", {"old": "瑕疵", "new": "確認瑕疵"})
    assert renamed["updated"] == 2 and renamed["labels"]["classification_counts"] == {"確認瑕疵": 2}
    deleted = service.update_labels(manifest_id, "delete", {"label": "確認瑕疵"})
    assert deleted["updated"] == 2 and deleted["labels"]["classification_counts"] == {}
    assert service.item_detail(manifest_id, ids["a.png"])["annotation"]["shapes"] == sidecar["shapes"]


def test_classifier_skip_honors_inherited_and_portable_classifications(workspace, tmp_path):
    service, original, source, ids = workspace
    service.save_classification(original, ids["a.png"], "人工")
    (source / "b.json").write_text(
        '{"imagePath":"b.png","flags":{"classification":"舊分類"},"shapes":[]}', encoding="utf-8",
    )
    new_manifest = service.create_dataset({"folder_path": str(source)})["manifest_id"]
    ids = {item["name"]: item["item_id"] for item in service.workspace(new_manifest)["items"]}
    script = fixture_script(tmp_path, '''print('{"classification":{"label":"刮痕","score":0.9}}')''')
    params = {**python_params(script, list(ids.values())), "task": "classification"}
    result = service.preview_model(new_manifest, params)
    rows = {row["name"]: row for row in result["items"]}
    assert rows["a.png"]["status"] == "skipped" and rows["a.png"]["previous_classification"] == "人工"
    assert rows["b.png"]["status"] == "skipped" and rows["b.png"]["previous_classification"] == "舊分類"
    assert rows["c.png"]["status"] == "ready"


def test_yolo_classification_reads_top_probability_and_threshold(workspace, tmp_path, monkeypatch):
    service, manifest_id, source, ids = workspace
    model_path = tmp_path / "classification.onnx"
    model_path.write_bytes(b"fixture")

    class FakeYOLO:
        names = {0: "clean", 1: "defect"}

        def __init__(self, path, *, task):
            assert task == "classify" and path == str(model_path)

        def __call__(self, path, *, conf, verbose):
            assert not verbose
            return [SimpleNamespace(probs=SimpleNamespace(top1=1, top1conf=0.72))]

    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=FakeYOLO))
    params = {"provider": "yolo", "task": "classification", "model_path": str(model_path), "item_ids": [ids["a.png"]]}
    too_low = service.preview_model(manifest_id, {**params, "confidence": 0.75})
    assert too_low["items"][0]["status"] == "empty"
    preview = service.preview_model(manifest_id, {**params, "confidence": 0.7})
    assert preview["items"][0]["classification"] == {"label": "defect", "score": 0.72}
    assert service.apply_model(manifest_id, {"preview_id": preview["preview_id"]})["applied"] == 1
    assert service.item_detail(manifest_id, ids["a.png"])["item"]["classification"] == "defect"
    assert json.loads((source / "a.json").read_text(encoding="utf-8"))["flags"] == {
        "classification": "defect", "confidence": 0.72,
    }


def test_torchscript_classifier_runs_on_cpu_from_local_upload(workspace, tmp_path):
    torch = pytest.importorskip("torch")
    pytest.importorskip("torchvision")
    service, manifest_id, source, ids = workspace

    class Classifier(torch.nn.Module):
        def forward(self, image):
            mean = image.mean(dim=(1, 2, 3))
            return torch.stack((-mean, mean), dim=1)

    checkpoint = tmp_path / "whole_image.pth"
    classifier = torch.jit.trace(Classifier().eval(), torch.zeros(1, 3, 224, 224))
    classifier.save(str(checkpoint), _extra_files={"class_names.json": '["dark", "bright"]'})
    content = checkpoint.read_bytes()
    uploaded = service.store_yolo_model(checkpoint.name, io.BytesIO(content).read, len(content))
    params = {"provider": "classifier", "model_path": uploaded["model_ref"], "item_ids": [ids["a.png"]]}
    preview = service.preview_model(manifest_id, params)
    predicted = preview["items"][0]["classification"]
    assert preview["task"] == "classification"
    assert predicted["label"] == "bright" and predicted["score"] > 0.95
    assert service.apply_model(manifest_id, {"preview_id": preview["preview_id"]})["detected"] == 1
    assert service.item_detail(manifest_id, ids["a.png"])["item"]["classification"] == "bright"
    assert json.loads((source / "a.json").read_text(encoding="utf-8"))["flags"] == {
        "classification": "bright", "confidence": predicted["score"],
    }


def test_classifier_opens_a_resnet50_model_saved_by_legacy_workflows(workspace, tmp_path):
    torch = pytest.importorskip("torch")
    networks = pytest.importorskip("torchvision.models")
    service, manifest_id, source, ids = workspace
    checkpoint = tmp_path / "legacy_resnet.pth"
    classifier = networks.resnet50(weights=None, num_classes=2)
    with torch.no_grad():
        classifier.fc.weight.zero_()
        classifier.fc.bias.copy_(torch.tensor([-4.0, 4.0]))
    torch.save({"model": classifier, "class_names": ["OK", "NG"]}, checkpoint)

    preview = service.preview_model(manifest_id, {"provider": "classifier", "model_path": str(checkpoint),
                                                  "item_ids": [ids["a.png"]]})
    predicted = preview["items"][0]["classification"]
    assert predicted["label"] == "NG" and predicted["score"] > 0.99
    assert service.apply_model(manifest_id, {"preview_id": preview["preview_id"]})["applied"] == 1
    assert json.loads((source / "a.json").read_text(encoding="utf-8"))["flags"]["classification"] == "NG"


def test_script_import_and_setup_check_do_not_execute_code(workspace, tmp_path):
    service, manifest_id, source, items = workspace
    marker = tmp_path / "ran"
    script = (
        f"from pathlib import Path\nPath({str(marker)!r}).touch()\n"
        "print('{\"predictions\": []}')\n"
    ).encode()
    stored = service.store_python_script("adapter.py", io.BytesIO(script).read, len(script))
    params = {**python_params(stored["script_ref"], [items["a.png"]]), "model_name": stored["name"]}
    assert "已找到腳本與 Python" in service.check_model_setup(params)["message"]
    assert not marker.exists()
    with pytest.raises(ServiceError, match="信任"):
        service.preview_model(manifest_id, {**params, "trust_local_script": False})
    assert not marker.exists()
    assert service.preview_model(manifest_id, params)["items"][0]["status"] == "empty"
    assert marker.is_file() and not (source / "a.json").exists()
    invalid = b"def broken("
    with pytest.raises(ServiceError, match="第 1 行無法解析"):
        service.store_python_script("invalid.py", io.BytesIO(invalid).read, len(invalid))
    (service.data_dir / "models" / "python" / f"{stored['script_ref'].split(':')[1]}").write_bytes(b"changed")
    with pytest.raises(ServiceError, match="內容已變更"):
        service.check_model_setup(params)


def test_missing_python_dependency_names_the_package_and_demo_never_applies(workspace, tmp_path):
    service, manifest_id, source, items = workspace
    script = fixture_script(tmp_path, "import annotation_test_nonexistent_dependency")
    preview = service.preview_model(manifest_id, python_params(script, [items["a.png"]]))
    assert preview["items"][0]["status"] == "error"
    assert "找不到「annotation_test_nonexistent_dependency」" in preview["items"][0]["message"]
    assert str(tmp_path) not in preview["items"][0]["message"]
    demo = service.demo_model_preview(manifest_id, items["a.png"])
    assert demo["demo"] and demo["items"][0]["predictions"][0]["points"] == [[4.8, 4.16], [15.2, 11.84]]
    assert "score" not in demo["items"][0]["predictions"][0]
    with pytest.raises(ServiceError, match="請重新預覽"):
        service.apply_model(manifest_id, {"preview_id": demo["preview_id"]})
    assert not (source / "a.json").exists()


def test_model_endpoints_require_local_authorization_and_only_apply_server_predictions(workspace, tmp_path):
    service, manifest_id, source, items = workspace
    script = fixture_script(tmp_path, '''print('{"predictions":[{"label":"刮痕","score":0.9,"points":[[1,2],[5,6]]}]}')''')
    run = python_params(script, [items["a.png"]])
    origin = "http://127.0.0.1:5173"
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(service, "local-token", tmp_path, {origin}))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=10)
    route = f"/api/manifests/{manifest_id}/prelabel"

    def post(action, payload, *, authorization=True, request_origin=origin, content_type="application/json"):
        headers = {"Origin": request_origin, "Content-Type": content_type}
        if authorization:
            headers["X-Annotation-Token"] = "local-token"
        endpoint = action if action.startswith("/api/") else f"{route}/{action}"
        body = json.dumps(payload) if content_type == "application/json" else payload
        connection.request("POST", endpoint, body=body, headers=headers)
        response = connection.getresponse()
        return response.status, json.loads(response.read())

    try:
        upload = "/api/models/python?filename=adapter.py"
        assert post(upload, script.read_bytes(), content_type="application/octet-stream", authorization=False)[0] == 401
        assert post(upload, script.read_bytes(), content_type="application/octet-stream", request_origin="https://example.invalid")[0] == 403
        status, stored = post(upload, script.read_bytes(), content_type="application/octet-stream")
        assert status == 201 and stored["script_ref"].startswith("local-script:")
        assert post("/api/models/check", {**run, "script_path": stored["script_ref"]})[0] == 200
        status, demo = post("demo", {"item_id": items["a.png"]})
        assert status == 200 and demo["demo"]
        assert post("apply", {"preview_id": demo["preview_id"]})[0] == 409
        assert post("preview", run, authorization=False)[0] == 401
        assert post("preview", run, request_origin="https://example.invalid")[0] == 403
        status, preview = post("preview", run)
        assert status == 200 and preview["items"][0]["status"] == "ready"
        assert not (source / "a.json").exists()
        payload = {"preview_id": preview["preview_id"], "items": [{"predictions": [{"label": "override"}]}]}
        assert post("apply", payload, authorization=False)[0] == 401
        status, applied = post("apply", payload)
        assert status == 200 and applied["detected"] == 1
        saved = json.loads((source / "a.json").read_text(encoding="utf-8"))
        assert saved["shapes"][0]["label"] == "刮痕"
        assert post("apply", payload)[0] == 409
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
