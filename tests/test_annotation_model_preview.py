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
        "run_id":preview["run_id"],"candidate_id":rows["a.png"]["predictions"][0]["candidate_id"],
        "model_digest":service.prediction_runs.list_runs(manifest_id,[items["a.png"]])[0].model_digest,
        "recipe_digest":None,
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
    suggestion = rows["a.png"]["classification"]
    assert len(suggestion["candidate_id"]) == 32
    assert suggestion == {"label": "defect", "score": 0.91, "candidate_id": suggestion["candidate_id"]}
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
    suggestion = preview["items"][0]["classification"]
    assert len(suggestion["candidate_id"]) == 32
    assert suggestion == {"label": "defect", "score": 0.72, "candidate_id": suggestion["candidate_id"]}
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


def test_studio_roi_is_cropped_and_only_selected_predictions_return_to_source_coordinates(workspace, tmp_path):
    service, manifest, source, items = workspace
    script = fixture_script(tmp_path, """
import json, struct, sys
from pathlib import Path
assert struct.unpack(">II", Path(sys.argv[-1]).read_bytes()[16:24]) == (8, 7)
print(json.dumps({"predictions": [
    {"label": "刮痕", "points": [[0, 1], [6, 5]], "score": .96},
    {"label": "刮痕", "points": [[1, 1], [8, 2], [5, 7]], "shape_type": "polygon", "score": .75}
]}))
""")
    item = items["a.png"]
    original = (source / "a.png").read_bytes()
    params = {**python_params(script, [item]), "existing": "append", "roi": [3, 4, 11, 11]}
    preview = service.preview_model(manifest, params)
    row = preview["items"][0]
    assert row["status"] == "ready", row
    assert row["predictions"][0]["points"] == [[3, 5], [9, 9]]
    assert not (source / "a.json").exists()
    request = {"preview_id": preview["preview_id"], "item_ids": [item]}
    for invalid in ([-1], [2], [True], [0, 0], "0", []):
        with pytest.raises(ServiceError):
            service.apply_model(manifest, {**request, "prediction_indices": {item: invalid}})
        assert not (source / "a.json").exists()
    result = service.apply_model(manifest, {**request, "prediction_indices": {item: [1]}})
    assert result["detected"] == 1
    saved = json.loads((source / "a.json").read_text())
    assert saved["shapes"][0]["points"] == [[4, 5], [11, 6], [8, 11]]
    assert saved["shapes"][0]["score"] == .75
    assert (source / "a.png").read_bytes() == original


def test_studio_roi_cannot_replace_or_process_multiple_images(workspace, tmp_path):
    service, manifest, source, items = workspace
    script = fixture_script(tmp_path, 'print(\'{"predictions":[]}\')')
    params = {**python_params(script, [items["a.png"]]), "existing": "append", "roi": [0, 0, 10, 10]}
    for change in ({"existing": "replace"}, {"task": "classification", "existing": "skip"},
                   {"item_ids": list(items.values())}, {"roi": [-1, 0, 3, 3]}, {"roi": [0, 0, 0, 2]},
                   {"roi": [0, 0, True, 3]}, {"roi": [1, 2]}):
        with pytest.raises(ServiceError):
            service.preview_model(manifest, {**params, **change})
    outside = service.preview_model(manifest, {**params, "roi": [1, 2, 21, 6]})
    assert outside["items"][0]["status"] == "error"
    assert not list(source.glob("*.json"))


@pytest.mark.parametrize("task", ["classification", "detection"])
def test_exact_candidates_are_separate_from_display(workspace, tmp_path, task):
    service, manifest, source, ids = workspace
    scores = [.4,.59999,.6,.95]
    rows = [dict(label="defect",score=s,points=[[1,2],[4,6]]) for s in scores]
    output = {"predictions":rows} if task=="detection" else {"classification":{"label":"x","score":.59999}}
    path = fixture_script(tmp_path, f"print({json.dumps(output)!r})")
    key = ids["a.png"]
    preview = service.preview_model(manifest, {**python_params(path,[key]), "candidate_floor":.25, "task":task})
    item = service._previews[preview["preview_id"]].items[key]
    assert [c["score"] for c in item.candidates] == (scores if task=="detection" else [.59999])
    assert len({c["candidate_id"] for c in item.candidates}) == len(item.candidates)
    assert all(len(c["candidate_id"]) == 32 for c in item.candidates)
    public = preview["items"][0]
    assert "candidates" not in public
    if task=="classification":
        assert public["status"]=="empty" and "classification" not in public
    else:
        assert public["predictions"] == item.candidates[2:]
    assert not (source/"a.json").exists()


@pytest.mark.parametrize("floor", [None,True,-.1,.61,float("nan"),"0.2"])
def test_invalid_collection_floor(workspace,tmp_path,floor):
    service, manifest, _, ids = workspace
    path = fixture_script(tmp_path, "raise AssertionError()")
    with pytest.raises(ServiceError, match="下限"):
        service.preview_model(manifest, {**python_params(path,[ids["a.png"]]),"candidate_floor":floor})


FULL_COVERAGE = dict(coverage="complete",candidate_floor=.2,all_classes=True,postprocess_matches=True)


@pytest.mark.parametrize("meta,coverage,floor", [
    ({}, "unknown", None),
    ({"coverage":"complete"}, "unknown", None),
    ({"candidate_floor":.3}, "unknown", .3),
    (FULL_COVERAGE, "complete", .25),
    (dict(FULL_COVERAGE,candidate_floor=.4), "complete", .4),
    (dict(FULL_COVERAGE,top_k=3), "partial", .25),
    (dict(FULL_COVERAGE,postprocess_matches=False), "partial", .25),
    (dict(FULL_COVERAGE,all_classes=False), "partial", .25),
    (dict(FULL_COVERAGE,all_classes=None), "unknown", .25),
    (dict(FULL_COVERAGE,truncated=True), "partial", .25),
])
def test_source_coverage(workspace,tmp_path,meta,coverage,floor):
    service,manifest,_,ids = workspace
    output = dict(meta,predictions=[dict(label="a",score=.35,points=[[0,0],[2,2]])])
    script = fixture_script(tmp_path,f"print({json.dumps(output)!r})")
    preview = service.preview_model(manifest,{**python_params(script,[ids["a.png"]]),"candidate_floor":.25})
    row = preview["items"][0]
    assert row["status"]=="empty"
    assert row["run_status"] == ("empty" if floor==.4 else "ready")
    assert (row["coverage"],row["candidate_floor"])==(coverage,floor)


def test_separate_run_status(workspace,tmp_path):
    service,manifest,source,ids = workspace
    (source/"a.json").write_text('{"shapes":[]}')
    output = json.dumps(dict(FULL_COVERAGE,predictions=[]))
    script = fixture_script(tmp_path,f"""import sys
if sys.argv[-1].endswith('b.png'): raise RuntimeError()
print({output!r})""")
    preview = service.preview_model(manifest,python_params(script,[ids[n] for n in ("a.png","b.png","c.png")]))
    assert [(r["run_status"],r["coverage"],r["candidate_floor"]) for r in preview["items"]] == [
        ("skipped","unknown",None),("error","unknown",None),("empty","complete",.6)]
    demo = service.demo_model_preview(manifest,ids["c.png"])
    assert demo["items"][0]["run_status"] == "skipped"
    assert demo["items"][0]["coverage"]=="unknown" and "run_id" not in demo


def test_continue_prediction_run_101_and_expiry(workspace, tmp_path, monkeypatch):
    import hashlib
    service,other,source,old = workspace
    for index in range(98):
        Image.new("RGB",(5,5)).save(source / f"more{index}.png")
    mid = service.create_dataset({"folder_path":str(source)})["manifest_id"]
    ids = [row["item_id"] for row in _manifest_db.get_manifest_items(service.db_path,mid)]
    assert len(ids)==101
    script = fixture_script(tmp_path,"# model v1")
    monkeypatch.setattr(prelabel,"predict_with_python",lambda *_: [
        {"label":"a","score":.59999,"points":[[0,0],[2,3]]}])
    session = object()
    params = {**python_params(script,ids[:100]),"candidate_floor":.25}
    first = service.preview_model(mid,params,session=session)
    more = {**params,"continuation_id":first["continuation_id"],"item_ids":ids[100:]}
    for scope,body,secret in [(mid,more,object()),(other,{**more,"item_ids":[old["a.png"]]},session),
                              (mid,dict(more,confidence=.7),session),(mid,dict(more,item_ids=ids[:1]),session)]:
        with pytest.raises(ServiceError) as exc:
            service.preview_model(scope,body,session=secret)
        assert exc.value.status==409
    second = service.preview_model(mid,more,session=session)
    assert first["run_id"] == second["run_id"]
    script.write_text("# model v2")
    with pytest.raises(ServiceError,match="續批"):
        service.preview_model(mid,more,session=session)
    with pytest.raises(ServiceError):
        service.apply_model(mid,{"preview_id":first["preview_id"]},session=object())
    service._previews[first["preview_id"]].expires=0
    with pytest.raises(ServiceError,match="過期"):
        service.apply_model(mid,{"preview_id":first["preview_id"]},session=session)
    reopened = AnnotationService(service.data_dir)
    rows = reopened.prediction_runs.list_runs(mid,ids)
    assert len(rows)==101 and {r.run_id for r in rows}=={first["run_id"]}
    assert {r.model_digest for r in rows} == {hashlib.sha256(b"# model v1").hexdigest()}
    assert all(r.status=="ready" and r.candidates[0]["score"]==.59999 for r in rows)
    assert rows[0].image_revision == service.item_detail(mid,rows[0].item_id)["image_revision"]
    with pytest.raises(ServiceError):
        reopened.preview_model(mid,more,session=session)
    assert not list(source.glob("*.json"))


def test_history_write_failure_does_not_fabricate_evidence(workspace,tmp_path,monkeypatch):
    service,mid,source,ids=workspace
    script=fixture_script(tmp_path, """print('{"predictions":[]}')""")
    def fail(_):
        raise OSError("private path")
    monkeypatch.setattr(service.prediction_runs,"add",fail)
    preview=service.preview_model(mid,python_params(script,[ids["a.png"]]))
    item=preview["items"][0]
    assert "無歷史紀錄" in item["history_error"] and "private" not in item["history_error"]
    assert not service.prediction_runs.list_runs(mid,ids.values())
    assert not list(source.glob("*.json"))


def test_prediction_history_http(workspace,tmp_path):
    service,mid,source,ids=workspace
    other = service.create_dataset({"folder_path":str(source)})["manifest_id"]
    data = dict(FULL_COVERAGE,predictions=[dict(label="defect",score=s,points=[[0,1],[3,5]])
                                          for s in [.4,.59999,.6,.95]])
    script=fixture_script(tmp_path,f"print({json.dumps(data)!r})")
    key=ids["a.png"]
    params = dict(python_params(script,[key]),candidate_floor=.25,existing="append")
    sidecar=source/"a.json"
    sidecar.write_bytes(b'{"shapes":[]}\n')
    origin="http://127.0.0.1:5173"
    with ThreadingHTTPServer(("127.0.0.1",0),make_handler(service,"test",tmp_path,{origin})) as server:
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        def call(verb,route,body=None,scope=mid,token="test"):
            client=http.client.HTTPConnection("127.0.0.1",server.server_port,timeout=10)
            try:
                client.request(verb,f"/api/manifests/{scope}/{route}",json.dumps(body) if body else None,
                               {"X-Annotation-Token":token,"Origin":origin,"Content-Type":"application/json"})
                reply=client.getresponse()
                return reply.status,json.loads(reply.read())
            finally:
                client.close()
        try:
            _,preview=call("POST","prelabel/preview",params)
            rid=preview["run_id"]
            path=f"prediction-runs/{rid}"
            item=f"{path}/items/{key}"
            assert call("GET","prediction-runs",token="")[0]==401
            status,summary=call("GET","prediction-runs")
            assert status==200 and len(summary["runs"])==1
            assert set(summary["runs"][0])=={"run_id","created_at","model_id","task","item_count"}
            assert call("GET",item,scope=other)[0]==404
            before=call("GET",item)[1]
            assert [c["score"] for c in before["candidates"]]==[.4,.59999,.6,.95]
            for bad in ({"ghost":None},{"defect":"unknown"}):
                assert call("PUT",path+"/label-map",{"label_map":bad})[0]==400
            for mapping in ({"defect":None},{"defect":"刮痕"}):
                assert call("PUT",path+"/label-map",{"label_map":mapping})[0]==200
                assert call("GET",item)[1]==dict(before,label_map=mapping)
            reopened=AnnotationService(service.data_dir)
            assert reopened.prediction_runs.list_runs(mid,[key])[0].label_map=={"defect":"刮痕"}
            assert call("POST",path+"/remove",{"confirm":1})[0]==400
            assert call("GET",item)[0]==200
            assert call("POST",path+"/remove",{"confirm":True})[0]==200
            assert call("GET",item)[0]==404
            assert call("POST","prelabel/apply",{"preview_id":preview["preview_id"]})[0]==409
            assert call("POST","prelabel/preview",dict(params,continuation_id=preview["continuation_id"],
                                                        item_ids=[ids["b.png"]]))[0]==409
            assert sidecar.read_bytes()==b'{"shapes":[]}\n'
        finally:
            server.shutdown()
            thread.join(timeout=3)


def test_apply_exact_id_contract_rejects_unbound_input_before_consuming_preview(workspace,tmp_path):
    service,mid,source,ids=workspace
    a,b=ids["a.png"],ids["b.png"]
    script=fixture_script(tmp_path,"""print('{"predictions":[{"label":"刮痕","score":0.9,"points":[[1,1],[5,6]]}]}')""")
    preview=service.preview_model(mid,python_params(script,[a,b]))
    first,other=[r["predictions"][0]["candidate_id"] for r in preview["items"]]
    request=dict(preview_id=preview["preview_id"],item_ids=[a],label_map={"刮痕":"刮痕"},
                 selected_candidate_ids={a:[first]})
    demo=service.demo_model_preview(mid,a)
    for bad in [dict(selected_candidate_ids=x) for x in (None,{},[],{a:[other]},{a:[first,first]},
                {a:["unknown"]},{b:[other]},{a:[first],b:[other]},{a:[{"points":[]}]} )] + [
            dict(item_ids=[a,a]),dict(points=[]),dict(items=[]),dict(prediction_indices={a:[0]}),
            dict(label_map={}),dict(preview_id=demo["preview_id"])]:
        with pytest.raises(ServiceError):
            service.apply_model(mid,dict(request,**bad))
        assert not list(source.glob("*.json"))
    assert service.apply_model(mid,request)["applied"]==1
    assert not (source/"b.json").exists()
    with pytest.raises(ServiceError):
        service.apply_model(mid,request)
    legacy=service.preview_model(mid,python_params(script,[b]))
    assert service.apply_model(mid,dict(preview_id=legacy["preview_id"]))["applied"]==1


def test_select_and_trace_second_suggestion_only(workspace,tmp_path):
    import hashlib
    service,mid,source,ids=workspace
    key=ids["a.png"]
    human={"label":"人工","points":[[0,0],[2,2]],"shape_type":"rectangle","flags":{"reviewed":True}}
    sidecar=source/"a.json"
    sidecar.write_text(json.dumps({"shapes":[human]}))
    data=dict(predictions=[dict(label="defect",score=.95678,points=[[x,1],[12,9]]) for x in [3,6]])
    path=fixture_script(tmp_path,f"print({json.dumps(data)!r})")
    params=dict(python_params(path,[key]),existing="append")
    for repeat in range(2):
        preview=service.preview_model(mid,params)
        second=preview["items"][0]["predictions"][1]["candidate_id"]
        result=service.apply_model(mid,dict(item_ids=[key],preview_id=preview["preview_id"],
            selected_candidate_ids={key:[second]},label_map={"defect":"刮痕"}))
        assert result["detected"]==1-repeat
        if not repeat:
            provenance=dict(run_id=preview["run_id"],candidate_id=second,
                            model_digest=hashlib.sha256(path.read_bytes()).hexdigest(),recipe_digest=None)
    one,two=json.loads(sidecar.read_text())["shapes"]
    assert one==human and two["label"]=="刮痕" and two["score"]==.95678
    assert two["points"]==[[6,1],[12,9]] and "candidate_id" not in two
    assert two["annotation_source"]==dict(provenance,provider="python",model_name=path.name,
                                          type="model",predicted_label="defect")
    assert service.preview_model(mid,dict(params,existing="skip"))["items"][0]["status"]=="skipped"


@pytest.mark.parametrize("ignore",[False,True])
def test_decline_replacement_preserves_all_files(workspace,tmp_path,ignore):
    service,mid,source,ids=workspace
    key=ids["a.png"]
    (source/"a.json").write_text(json.dumps({"flags":{"classification":"OK"},"shapes":[
        {"label":"人工","shape_type":"mask","mask":"vendor","points":[[1,1],[5,6]]}]}))
    (source/"a.png.review.json").write_text('{"status":"pending"}')
    original={p:p.read_bytes() for p in source.iterdir()}
    path=fixture_script(tmp_path,"""print('{"predictions":[{"label":"x","score":0.9,"points":[[0,0],[4,4]]}]}')""")
    preview=service.preview_model(mid,dict(python_params(path,[key]),existing="replace"))
    cid=preview["items"][0]["predictions"][0]["candidate_id"]
    result=service.apply_model(mid,dict(preview_id=preview["preview_id"],item_ids=[key],
        label_map={"x":None} if ignore else {},selected_candidate_ids={key:[cid] if ignore else []},
        confirm_replacement=True))
    assert result["skipped"]==1 and result["errors"]==0
    assert original=={p:p.read_bytes() for p in source.iterdir()}


def test_selected_classification_has_matching_record(workspace,tmp_path):
    service,mid,source,ids=workspace
    key=ids["a.png"]
    script=fixture_script(tmp_path,"""print('{"classification":{"label":"part","score":0.98765}}')""")
    preview=service.preview_model(mid,dict(python_params(script,[key]),task="classification"))
    cid=preview["items"][0]["classification"]["candidate_id"]
    result=service.apply_model(mid,dict(preview_id=preview["preview_id"],item_ids=[key],
        label_map={"part":"OK"},selected_candidate_ids={key:[cid]}))
    assert result["applied"]==1
    record=AnnotationService(service.data_dir).prediction_detail(mid,preview["run_id"],key)
    assert record["accepted_classification"]=={"candidate_id":cid,"label":"OK"}
    assert json.loads((source/"a.json").read_text())["flags"]=={"classification":"OK","confidence":.98765}


def test_selected_approved_batch_conflict_backup_failure_and_retry(workspace,tmp_path,monkeypatch):
    import annotation_web.service as module
    service,mid,source,ids=workspace
    a,b,c=[ids[n] for n in ("a.png","b.png","c.png")]
    original=b'{"shapes":[{"label":"old","shape_type":"rectangle","points":[[1,1],[4,5]]}]}'
    for name in "abc":
        (source/f"{name}.json").write_bytes(original)
    for key in [b,c]:
        service.review(mid,key,"approved","人工核驗")
    b_review=(source/"b.png.review.json").read_bytes()
    c_review=(source/"c.png.review.json").read_bytes()
    script=fixture_script(tmp_path,"""print('{"predictions":[{"label":"defect","score":0.91,"points":[[0,2],[4,7]]}]}')""")
    def prepare(keys):
        preview=service.preview_model(mid,dict(python_params(script,keys),existing="replace",include_approved=True))
        return dict(preview_id=preview["preview_id"],item_ids=keys,confirm_replacement=True,
                    confirm_approved_replacement=True,label_map={"defect":"刮痕"},
                    selected_candidate_ids={row["item_id"]:[row["predictions"][0]["candidate_id"]]
                                            for row in preview["items"]})
    request=prepare([a,b,c])
    external=b'{"shapes":[],"flags":{"external":true}}'
    (source/"a.json").write_bytes(external)
    write=module._atomic_text
    def fail_last_backup(path,*args,**kwargs):
        if path.name==f"{c}.review.json":
            raise OSError("no space")
        return write(path,*args,**kwargs)
    with monkeypatch.context() as patch:
        patch.setattr(module,"_atomic_text",fail_last_backup)
        result=service.apply_model(mid,request)
    assert [r["status"] for r in result["items"]]==["error","applied","error"]
    assert result["errors"]==2 and result["detected"]==result["applied"]==1
    assert (source/"a.json").read_bytes()==external
    assert (source/"c.json").read_bytes()==original and (source/"c.png.review.json").read_bytes()==c_review
    assert service.item_detail(mid,c)["item"]["review_status"]=="approved"
    backups=service.data_dir/"prelabel-backups"/mid/request["preview_id"]
    assert (backups/f"{b}.json").read_bytes()==original and (backups/f"{b}.review.json").read_bytes()==b_review
    assert service.item_detail(mid,b)["item"]["review_status"]=="pending"
    unchanged=(source/"b.json").read_bytes()
    retry=service.apply_model(mid,prepare([a,c]))
    assert retry["applied"]==2 and retry["errors"]==0
    assert (source/"b.json").read_bytes()==unchanged
    assert json.loads((source/"a.json").read_text())["flags"]=={"external":True}


def test_ai3c_iou_is_optional_and_detection_only(workspace,tmp_path,monkeypatch):
    service,manifest,_,items=workspace
    weights=tmp_path/"parts.pt"
    weights.write_bytes(b"fixture")
    calls=[]
    class Spy:
        def __init__(self,path): pass
        def __call__(self,path,**options):
            calls.append(options)
            return [SimpleNamespace(boxes=[])]
    monkeypatch.setitem(sys.modules,"ultralytics",SimpleNamespace(YOLO=Spy))
    item=items["a.png"]
    request=dict(provider="yolo",model_path=str(weights),item_ids=[item])
    for value in (None,0,.43,1):
        options={} if value is None else dict(iou=value)
        row=service.preview_model(manifest,dict(request,**options))
        assert calls[-1]==dict(conf=.25,verbose=False,**options)
        assert service.prediction_detail(manifest,row["run_id"],item)["iou"]==value
    for patch in [dict(iou=v) for v in (-1,1.01,True,None,".1",float("nan"))]+[
            dict(iou=.3,task="classification"),dict(iou=.3,provider="python")]:
        with pytest.raises(ServiceError,match="IoU"):
            service.preview_model(manifest,dict(request,**patch))
    assert len(calls)==4


def prediction_plugin(service, body, session=None):
    code=('''PLUGIN={"api_version":1,"id":"seg.test","version":"1","name":"Probe","kind":"predict",
        "task":"detection","parameters":{}}
def predict(image):
    '''+body).encode()
    ref=service.store_python_script("sensor.py",io.BytesIO(code).read,len(code))["script_ref"]
    row=service.register_extension({"script_ref":ref,"confirm_update":True})
    key={k:row[k] for k in ("extension_id","digest")}
    auth=service.extensions.authorize(dict(key,trust_local_script=True),session)
    return dict(key,**auth,provider="extension",params={},existing="append")


def test_ai3a_mask_with_hole_normalized_and_deduplicated(workspace):
    from annotation_web import mask_codec
    service,manifest,source,items=workspace
    item=items["a.png"]
    def candidate(fill,x=2,width=3):
        pixels=Image.new("L",(3,3),255)
        pixels.putpixel((1,1),fill)
        patch=dict(x=x,y=2,width=width,height=3,png_base64=mask_codec._encode_png(pixels))
        return dict(label="scratch",shape_type="mask",score=.8,mask_patch=patch)
    def predict(*shapes):
        options=prediction_plugin(service,"return "+repr(dict(predictions=list(shapes))))
        return service.preview_model(manifest,dict(options,item_ids=[item]))
    for invalid in (candidate(1),candidate(42),candidate(0,x=18),candidate(0,width=2)):
        failed=predict(candidate(0),invalid)["items"][0]
        assert failed["status"]=="error" and not failed["predictions"]
    assert not (source/"a.json").exists()
    service.workspace(manifest,{"labels":["scratch"]})
    for _ in range(2):
        preview=predict(candidate(0),candidate(255),candidate(0))
        assert preview["items"][0]["status"]=="ready",preview
        assert len(service.prediction_detail(manifest,preview["run_id"],item)["candidates"])==3
        service.apply_model(manifest,dict(preview_id=preview["preview_id"],item_ids=[item],label_map={"scratch":"scratch"}))
        shapes=service.item_detail(manifest,item)["annotation"]["shapes"]
        assert len(shapes)==2 and all(s["points"]==[[2,2],[4,4]] and "mask_patch" not in s for s in shapes)
        assert [mask_codec.decode_mask_patch(mask_codec.labelme_patch_fields(s),20,16).getpixel((1,1))
                for s in shapes]==[0,255]


def test_ai3a_heatmap_session_dimensions_and_apply(workspace):
    import base64
    service,manifest,source,items=workspace
    item=items["a.png"]
    session=object()
    def predict(size,mode):
        out=io.BytesIO()
        Image.new(mode,size,83).save(out,format="PNG")
        result=dict(heatmap={"png_base64":base64.b64encode(out.getvalue()).decode()},
                    predictions=[dict(label="人工",score=.7,points=[[1,2],[5,6]])])
        request=prediction_plugin(service,"return "+repr(result),session)
        return service.preview_model(manifest,dict(request,item_ids=[item]),session=session)
    for size,mode in [((19,16),"L"),((20,16),"RGB"),((20,16),"I;16")]:
        row=predict(size,mode)["items"][0]
        assert row["status"]=="error" and not row["predictions"] and not row.get("heatmap")
    preview=predict((20,16),"L")
    pid=preview["preview_id"]
    assert preview["items"][0]["heatmap"] is True and "base64" not in str(preview)
    assert "heatmap" not in str(service.prediction_detail(manifest,preview["run_id"],item))
    with pytest.raises(ServiceError):
        service.prediction_heatmap(manifest,item,pid,object())
    data=service.prediction_heatmap(manifest,item,pid,session)
    with Image.open(io.BytesIO(data)) as im:
        assert im.mode=="L" and im.size==(20,16) and im.getpixel((0,0))==83
    service.apply_model(manifest,dict(preview_id=pid,item_ids=[item],label_map={"人工":"人工"}),session=session)
    saved=(source/"a.json").read_text()
    assert "heatmap" not in saved and len(json.loads(saved)["shapes"])==1
    with pytest.raises(ServiceError):
        service.prediction_heatmap(manifest,item,pid,session)


def test_ai3b_prefetch_context_and_unwritable_background_preview(workspace,tmp_path):
    service,manifest,source,items=workspace
    item=items["a.png"]
    script=fixture_script(tmp_path,'print(\'{"predictions":[{"label":"x","points":[[1,1],[5,6]],"score":0.5}]}\')')
    body=python_params(script,[item])
    ctx=service.prefetch_context(manifest,body,None)
    request=dict(body,prefetch=dict(target=ctx["targets"][0],model_digest=ctx["model_digest"]))
    assert not ctx["targets"][0]["approved"]
    row=service.preview_model(manifest,request)
    assert row["preview_id"] not in service._previews
    with pytest.raises(ServiceError):
        service.apply_model(manifest,dict(preview_id=row["preview_id"],item_ids=[item]))
    assert not (source/"a.json").exists()
    with pytest.raises(ServiceError,match="唯讀"):
        service.preview_model(manifest,dict(request,existing="replace"))
    with pytest.raises(ServiceError,match="模型已變更"):
        service.preview_model(manifest,dict(request,prefetch=dict(request["prefetch"],model_digest="x")))
    service.review(manifest,item,"approved","OK")
    assert service.prefetch_context(manifest,body,None)["targets"][0]["approved"]
    with pytest.raises(ServiceError,match="審核已變更"):
        service.preview_model(manifest,request)
