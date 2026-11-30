from __future__ import annotations

import json
import plistlib
from pathlib import Path

import pytest
from PIL import Image

from annotation_runtime import _manifest_db as manifest_db
from annotation_web import external_tool_workflow as tools
from annotation_web.service import AnnotationService, ServiceError


class FakeProcess:
    def __init__(self, command, **kwargs):
        self.command = command
        self.options = kwargs
        self.pid = 42
        self.exit_code = None

    def poll(self):
        return self.exit_code

    def terminate(self):
        self.exit_code = 0

    def wait(self, timeout):
        return self.exit_code


def _sidecar(label: str) -> dict:
    return {"imagePath": "panel.png", "imageData": None,
            "shapes": [{"label": label, "shape_type": "rectangle", "points": [[2, 2], [6, 2], [6, 6], [2, 6]]}]}


def _write(path: Path, value: dict) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


def test_tool_paths_restore_per_tool_and_resolve_mac_bundle(tmp_path, monkeypatch):
    data = tmp_path / "app-data"
    workflow = tools.ExternalToolWorkflow(data, tmp_path)
    bundle = tmp_path / "X-AnyLabeling.app"
    executable = bundle / "Contents" / "MacOS" / "anylabeling-ui"
    executable.parent.mkdir(parents=True)
    executable.touch()
    (bundle / "Contents" / "Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": executable.name}))
    labelme = tmp_path / "labelme.exe"
    labelme.touch()
    monkeypatch.setattr(tools.sys, "platform", "darwin")
    assert workflow.save_path("x-anylabeling", str(bundle)) == {"x-anylabeling": str(bundle)}
    assert workflow.save_path("labelme", str(labelme))["labelme"] == str(labelme)

    reopened = tools.ExternalToolWorkflow(data, tmp_path)
    options = reopened.launch_options("x-anylabeling", "dataset", ["刮傷", "dent", "刮傷"])
    assert options["executable_override"] == str(executable)
    assert Path(options["classes_path"]).read_text(encoding="utf-8") == "刮傷\ndent\n"
    assert reopened.launch_options("labelme", "dataset", []) == {"executable_override": str(labelme)}
    with pytest.raises(tools.ExternalToolWorkflowError, match="LabelMe"):
        reopened.save_path("labelme", str(bundle))
    assert reopened.save_path("labelme", "") == {"x-anylabeling": str(bundle)}


def test_enhanced_folder_sessions_preserve_originals_and_conflicting_sidecars(tmp_path, monkeypatch):
    data = tmp_path / "app-data"
    source = tmp_path / "originals"
    original_paths = [source / line / "panel.png" for line in ("line-a", "line-b")]
    for original in original_paths:
        original.parent.mkdir(parents=True)
        image = Image.new("RGB", (12, 8), (70, 150, 85))
        image.paste((100, 220, 175), (2, 2, 8, 7))
        image.save(original)
        _write(original.with_suffix(".json"), _sidecar(original.parent.name))
    original_bytes = [path.read_bytes() for path in original_paths]
    service = AnnotationService(data)
    created = service.create_dataset({"folder_path": str(source), "manifest_name": "External tools", "recursive": True})
    manifest_id = created["manifest_id"]
    service.workspace(manifest_id, {"labels": ["good", "dent"]})
    executable = tmp_path / "xanylabeling.exe"
    executable.touch()
    assert service.external_tool_paths("x-anylabeling", str(executable))["paths"]["x-anylabeling"] == str(executable)
    launched = []

    def launch(command, **kwargs):
        process = FakeProcess(command, **kwargs)
        launched.append(process)
        return process

    monkeypatch.setattr(tools.subprocess, "Popen", launch)
    started = service.external_tool_session(manifest_id, "start", True)
    assert started["active"] and started["enhanced"] and started["image_count"] == 2
    staged = Path(started["working_folder"])
    assert not staged.is_relative_to(source)
    command = launched[0].command
    assert command[command.index("--filename") + 1] == str(staged)
    assert command[command.index("--output") + 1] == str(staged)
    assert Path(command[command.index("--labels") + 1]).read_text(encoding="utf-8") == "good\ndent\n"
    assert "--autosave" in command and "--nodata" in command
    copies = sorted(staged.glob("*.jpg"))
    assert len(copies) == 2 and copies[0].name != copies[1].name
    with Image.open(copies[0]) as enhanced:
        assert enhanced.size == (12, 8)
        assert enhanced.getpixel((0, 0)) != (70, 150, 85)
    for copy in copies:
        _write(copy.with_suffix(".json"), {**_sidecar("dent"), "imagePath": copy.name, "imageData": "embedded"})
    _write(original_paths[1].with_suffix(".json"), _sidecar("newer local edit"))

    sync = service.external_tool_session(manifest_id, "sync")
    assert (sync["synced"], sync["conflicts"], sync["errors"]) == (1, 1, 0)
    synced = json.loads(original_paths[0].with_suffix(".json").read_text())
    assert synced["imagePath"] == "panel.png"
    assert synced["imageData"] is None
    assert synced["shapes"][0]["points"] == [[2, 2], [6, 2], [6, 6], [2, 6]]
    assert json.loads(original_paths[1].with_suffix(".json").read_text())["shapes"][0]["label"] == "newer local edit"
    assert [path.read_bytes() for path in original_paths] == original_bytes
    assert service.external_tool_session(manifest_id, "sync")["synced"] == 0

    end = service.external_tool_session(manifest_id, "stop")
    assert not end["active"] and end["has_session"] and end["conflicts"] == 1
    assert staged.exists() and launched[0].poll() == 0


def test_xany_selected_file_uses_saved_path_and_configured_class_order(tmp_path, monkeypatch):
    source = tmp_path / "originals"
    source.mkdir()
    picture = source / "view.png"
    Image.new("RGB", (20, 20), "#785087").save(picture)
    service = AnnotationService(tmp_path / "app-data")
    created = service.create_dataset({"folder_path": str(source), "manifest_name": "Single image"})
    manifest_id = created["manifest_id"]
    service.workspace(manifest_id, {"labels": ["z", "a"]})
    executable = tmp_path / "xanylabeling"
    executable.touch()
    service.external_tool_paths("x-anylabeling", str(executable))
    commands = []

    def launch(command, **kwargs):
        commands.append(command)
        return FakeProcess(command, **kwargs)

    monkeypatch.setattr(tools.subprocess, "Popen", launch)
    item_id = manifest_db.get_manifest_items(service.db_path, manifest_id)[0]["item_id"]
    service.launch_tool(manifest_id, item_id, "x-anylabeling")
    command = commands[0]
    assert command[:5] == [str(executable), "--filename", str(picture), "--output", str(source)]
    assert Path(command[command.index("--labels") + 1]).read_text(encoding="utf-8") == "z\na\n"
    assert {"--nosortlabels", "--autosave", "--nodata", "--validatelabel"}.issubset(command)


def test_xany_four_point_save_validates_corners_and_preserves_native_geometry(tmp_path):
    source = tmp_path / "originals"
    source.mkdir()
    image = source / "view.png"
    Image.new("RGB", (20, 20)).save(image)
    service = AnnotationService(tmp_path / "app-data")
    manifest_id = service.create_dataset({"folder_path": str(source), "manifest_name": "Four corners"})["manifest_id"]
    item_id = manifest_db.get_manifest_items(service.db_path, manifest_id)[0]["item_id"]
    shape = {**_sidecar("dent")["shapes"][0], "score": 0.83, "attributes": {"native_source": True}}

    service.save_annotation(manifest_id, item_id, {"shapes": [{**shape, "points": list(reversed(shape["points"]))}]})
    saved = service.item_detail(manifest_id, item_id)["annotation"]
    assert saved["shapes"] == [shape]
    original_bytes = image.with_suffix(".json").read_bytes()
    for invalid in (
        [[2, 2], [6, 2], [6, 6], [6, 6]],          # repeated corner
        [[2, 2], [6, 2], [6, 6], [3, 6]],          # not axis-aligned
        [[2, 2], [21, 2], [21, 6], [2, 6]],        # outside source image
        [[2, 2], [6, 2], [6, float("inf")], [2, 6]], # nonfinite
    ):
        with pytest.raises(ServiceError, match="Rectangle coordinates are invalid"):
            service.save_annotation(manifest_id, item_id, {"shapes": [{**shape, "points": invalid}]})
        assert image.with_suffix(".json").read_bytes() == original_bytes

    diagonal = {**shape, "points": [[2, 2], [6, 6]]}
    service.save_annotation(manifest_id, item_id, {"shapes": [diagonal]})
    assert service.item_detail(manifest_id, item_id)["annotation"]["shapes"] == [diagonal]
