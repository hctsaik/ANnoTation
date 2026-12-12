from __future__ import annotations

import subprocess
from unittest.mock import Mock

import pytest

from domain.tools.contracts import RuntimeStatus, ToolDescriptor
from domain.tools.registry import ToolRegistry, get_tool_registry, reset_tool_registry


# ── Helpers ──────────────────────────────────────────────────────────────────


def _fresh() -> ToolRegistry:
    r = ToolRegistry()

    class _NoopAdapter:
        def detect(self, executable_override=None):
            return RuntimeStatus(True, "noop", None, None, "ok")
        def launch_project(self, project_dir, options): return {"launched": True}
        def launch_file(self, file_path, options): return None
        def get_executable(self, executable_override=None): return "noop"

    r.register(ToolDescriptor("mytool", "My Tool", "labelme", aliases=["my-tool", "my_tool"]), _NoopAdapter())
    r.register(ToolDescriptor("notool", "No Tool", "isat", supports_project_mode=False), _NoopAdapter())
    return r


# ── Tests ─────────────────────────────────────────────────────────────────────


def test_register_and_get_by_id() -> None:
    r = _fresh()
    desc, _ = r.get("mytool")
    assert desc.tool_id == "mytool"
    assert desc.display_name == "My Tool"


def test_get_by_alias_normalizes() -> None:
    r = _fresh()
    desc, _ = r.get("my-tool")
    assert desc.tool_id == "mytool"
    desc2, _ = r.get("my_tool")
    assert desc2.tool_id == "mytool"


def test_unknown_tool_raises_value_error() -> None:
    r = _fresh()
    with pytest.raises(ValueError, match="Unsupported"):
        r.get("nonexistent")


def test_isat_supports_project_mode_false() -> None:
    reset_tool_registry()
    reg = get_tool_registry()
    desc, _ = reg.get("isat")
    assert desc.supports_project_mode is False


def test_all_builtins_registered() -> None:
    reset_tool_registry()
    reg = get_tool_registry()
    for tid in ("x-anylabeling", "labelme", "isat"):
        desc, adapter = reg.get(tid)
        assert desc.tool_id == tid


def test_xanylabeling_aliases() -> None:
    reset_tool_registry()
    reg = get_tool_registry()
    assert reg.get("xanylabeling")[0].tool_id == "x-anylabeling"
    assert reg.get("x-any")[0].tool_id == "x-anylabeling"
    assert reg.get("x_anylabeling")[0].tool_id == "x-anylabeling"


def test_isat_alias() -> None:
    reset_tool_registry()
    reg = get_tool_registry()
    assert reg.get("isat-sam")[0].tool_id == "isat"


def test_list_supported_contains_all_tools() -> None:
    reset_tool_registry()
    reg = get_tool_registry()
    tools = reg.list_supported()
    ids = {t["id"] for t in tools}
    assert {"x-anylabeling", "labelme", "isat"}.issubset(ids)
    for t in tools:
        assert "supports_project_mode" in t
        assert "supports_file_mode" in t


def test_normalize_underscore() -> None:
    reset_tool_registry()
    reg = get_tool_registry()
    assert reg.normalize("x_anylabeling") == "x-anylabeling"


def test_list_labeling_tools_via_service(tmp_path) -> None:
    from domain.services import AnnotationService
    from domain.storage.workspace import AnnotationWorkspace
    reset_tool_registry()
    svc = AnnotationService(AnnotationWorkspace(tmp_path / "ws"))
    tools = svc.list_labeling_tools()
    assert any(t["id"] == "x-anylabeling" for t in tools)
    assert any(t["id"] == "isat" for t in tools)


@pytest.mark.parametrize(("reported_version", "uses_folder"), [
    ("Labelme 5.11.4\n", False),
    ("Labelme 6.0.0\n", True),
    ("Warning: optional model unavailable\nLabelme 7.11.1\n", True),
    ("custom launcher\n", False),
    (None, False),
])
def test_labelme_file_launch_targets_image_and_adjacent_sidecar(tmp_path, monkeypatch, reported_version, uses_folder):
    from domain.tools import builtins

    image = tmp_path / "panel 01.png"
    image.write_bytes(b"fixture")
    executable = tmp_path / "labelme.exe"
    executable.write_bytes(b"fixture executable")
    classes = tmp_path / "classes List.txt"
    classes.write_text("scratch\n", encoding="utf-8")
    version_command = [str(executable), "--version"]
    probe = Mock(return_value=subprocess.CompletedProcess(version_command, 0, stdout=reported_version))
    if reported_version is None:
        probe.side_effect = subprocess.TimeoutExpired(version_command, 4)
    launch = Mock()
    launch.return_value.wait.side_effect = subprocess.TimeoutExpired(str(executable), 0.75)
    monkeypatch.setattr(builtins.subprocess, "run", probe)
    monkeypatch.setattr(builtins.subprocess, "Popen", launch)
    reset_tool_registry()
    _descriptor, adapter = get_tool_registry().get("labelme")

    assert adapter.launch_file(str(image), {"executable_override": str(executable), "classes_path": str(classes)}) is None

    assert probe.call_args.args == (version_command,)
    assert 0 < probe.call_args.kwargs["timeout"] <= 4
    expected_output = [str(image.parent)] if uses_folder else [str(image.with_suffix(".json")), "--nodata", "--autosave"]
    launch.assert_called_once_with(
        [str(executable), str(image), "--output", *expected_output, "--labels", str(classes)], close_fds=True,
    )
    launch.return_value.wait.assert_called_once()


@pytest.mark.parametrize(("status", "expected"), [(0, None), (2, "LabelMe exited during startup with status 2.")])
def test_labelme_file_launch_reports_nonzero_early_exit(tmp_path, monkeypatch, status, expected):
    from domain.tools import builtins

    executable = tmp_path / "labelme"
    executable.touch()
    probe = Mock(return_value=subprocess.CompletedProcess([str(executable), "--version"], 0, stdout="Labelme 7.11.1"))
    launch = Mock()
    launch.return_value.wait.return_value = status
    monkeypatch.setattr(builtins.subprocess, "run", probe)
    monkeypatch.setattr(builtins.subprocess, "Popen", launch)
    reset_tool_registry()
    _descriptor, adapter = get_tool_registry().get("labelme")

    assert adapter.launch_file(str(tmp_path / "panel.png"), {"executable_override": str(executable)}) == expected
