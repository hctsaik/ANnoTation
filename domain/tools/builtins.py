from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING

from domain.tools.contracts import RuntimeStatus, ToolDescriptor

if TYPE_CHECKING:
    from domain.tools.registry import ToolRegistry


# ── X-AnyLabeling adapter ────────────────────────────────────────────────────


class _XAnyLabelingAdapter:
    def get_executable(self, executable_override: str | None = None) -> str:
        if executable_override and Path(executable_override).exists():
            return executable_override
        from domain.adapters.xanylabeling_runtime import detect_xanylabeling
        install = detect_xanylabeling()
        return install.executable or "xanylabeling"

    def detect(self, executable_override: str | None = None) -> RuntimeStatus:
        from domain.adapters.xanylabeling_runtime import detect_xanylabeling
        if executable_override and Path(executable_override).exists():
            from domain.adapters.xanylabeling_runtime import _read_version
            v = _read_version(executable_override)
            return RuntimeStatus(True, executable_override, v, "override", "X-AnyLabeling available.")
        inst = detect_xanylabeling()
        return RuntimeStatus(
            inst.available, inst.executable, inst.version, inst.source, inst.message
        )

    def launch_project(self, project_dir: Path, options: dict) -> dict:
        exe_override = options.get("executable_override")
        from domain.adapters.xanylabeling_runtime import launch_xanylabeling_project
        if exe_override:
            os.environ["XANYLABELING_EXE"] = exe_override
        try:
            return launch_xanylabeling_project(project_dir)
        finally:
            if exe_override:
                os.environ.pop("XANYLABELING_EXE", None)

    def launch_file(self, file_path: str, options: dict) -> str | None:
        exe_override = options.get("executable_override")
        exe = self.get_executable(exe_override)
        cmd = _wdac_safe_command(exe) + xany_annotation_args(
            file_path, str(Path(file_path).parent), options.get("classes_path"),
        )
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=str(Path(file_path).parent),
                close_fds=True,
            )
            _ = proc.pid
            return None
        except Exception as exc:
            return str(exc)


# ── LabelMe adapter ──────────────────────────────────────────────────────────


class _LabelMeAdapter:
    def get_executable(self, executable_override: str | None = None) -> str:
        if executable_override and Path(executable_override).exists():
            return executable_override
        env_exe = os.environ.get("LABELME_EXE", "")
        if env_exe and Path(env_exe).exists():
            return env_exe
        found = shutil.which("labelme")
        return found or "labelme"

    def detect(self, executable_override: str | None = None) -> RuntimeStatus:
        exe = self.get_executable(executable_override)
        available = Path(exe).exists() or shutil.which(exe) is not None
        msg = "LabelMe is available." if available else "LabelMe was not found. Install it or set LABELME_EXE."
        return RuntimeStatus(available, exe if available else None, None, None, msg)

    def launch_project(self, project_dir: Path, options: dict) -> dict:
        exe = self.get_executable(options.get("executable_override"))
        if not (Path(exe).exists() or shutil.which(exe)):
            return {"launched": False, "command": []}
        images = project_dir / "images"
        cmd = [exe, str(images if images.exists() else project_dir)]
        subprocess.Popen(cmd, cwd=str(project_dir), close_fds=True)
        return {"launched": True, "command": cmd}

    def launch_file(self, file_path: str, options: dict) -> str | None:
        exe = self.get_executable(options.get("executable_override"))
        exe_path = Path(exe)
        # Use python -m labelme if python.exe exists alongside the exe
        if exe_path.suffix.lower() not in {"", ".py"}:
            py = exe_path.parent / "python.exe"
            cmd = [str(py), "-m", "labelme"] if py.exists() else [exe]
        else:
            cmd = [exe]

        major_version = self._major_version(cmd)
        image = Path(file_path)
        # LabelMe 6 expects a directory and enables autosave without embedded image data by default.
        if major_version is not None and major_version >= 6:
            args = [file_path, "--output", str(image.parent)]
        else:
            args = [file_path, "--output", str(image.with_suffix(".json")), "--nodata", "--autosave"]
        if classes_path := options.get("classes_path"):
            args.extend(["--labels", classes_path])

        try:
            process = subprocess.Popen(cmd + args, close_fds=True)
            status = process.wait(timeout=0.75)
        except subprocess.TimeoutExpired:
            # The native window is still running and the user can annotate in it.
            return None
        except (OSError, ValueError) as exc:
            return str(exc)
        return f"LabelMe exited during startup with status {status}." if status else None

    @staticmethod
    def _major_version(cmd: list[str]) -> int | None:
        try:
            result = subprocess.run(
                cmd + ["--version"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                encoding="utf-8", errors="replace", timeout=4, check=False, close_fds=True,
            )
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return None
        if result.returncode:
            return None
        version = re.search(r"(?im)^[ \t]*(?:labelme[ \t]+)?v?([0-9]{1,3})\.[0-9]+", result.stdout)
        return int(version.group(1)) if version else None


# ── ISAT adapter ─────────────────────────────────────────────────────────────


class _IsatAdapter:
    def get_executable(self, executable_override: str | None = None) -> str:
        if executable_override and Path(executable_override).exists():
            return executable_override
        env_exe = os.environ.get("ISAT_EXE", "")
        if env_exe and Path(env_exe).exists():
            return env_exe
        scripts_dir = Path(sys.executable).parent / "Scripts"
        for name in ("isat-sam.exe", "isat-sam"):
            candidate = scripts_dir / name
            if candidate.exists():
                return str(candidate)
        return "isat-sam"

    def detect(self, executable_override: str | None = None) -> RuntimeStatus:
        exe = self.get_executable(executable_override)
        available = Path(exe).exists() or shutil.which(exe) is not None
        msg = "ISAT is available." if available else "ISAT was not found. Install isat-sam or set ISAT_EXE."
        return RuntimeStatus(available, exe if available else None, None, None, msg)

    def launch_project(self, project_dir: Path, options: dict) -> dict:
        # ISAT does not support project/file args; open GUI with cwd set
        exe = self.get_executable(options.get("executable_override"))
        if not (Path(exe).exists() or shutil.which(exe)):
            return {"launched": False, "command": []}
        cmd = [exe] if Path(exe).suffix.lower() != ".py" else [sys.executable, exe]
        subprocess.Popen(cmd, cwd=str(project_dir), close_fds=True)
        return {"launched": True, "command": cmd}

    def launch_file(self, file_path: str, options: dict) -> str | None:
        import time
        exe = self.get_executable(options.get("executable_override"))
        cmd = [exe] if Path(exe).suffix.lower() != ".py" else [sys.executable, exe]
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=str(Path(file_path).parent),
                stderr=subprocess.PIPE,
            )
            time.sleep(1.5)
            ret = proc.poll()
            if ret is not None:
                stderr_out = (proc.stderr.read() or b"").decode("utf-8", errors="replace").strip()
                short = stderr_out[-300:] if len(stderr_out) > 300 else stderr_out
                return f"ISAT 啟動後立即結束（exit={ret}）。\n{short}"
            return None
        except Exception as exc:
            return str(exc)


# ── Helpers ──────────────────────────────────────────────────────────────────


def xany_annotation_args(
    target: str, output: str, classes_path: str | None = None, work_dir: str | None = None,
) -> list[str]:
    args = ["--filename", target, "--output", output, "--nodata", "--autosave", "--no-auto-update-check"]
    if work_dir:
        args.extend(["--work-dir", work_dir])
    if classes_path:
        args.extend(["--labels", classes_path, "--validatelabel", "exact", "--nosortlabels"])
    return args


def _wdac_safe_command(exe: str) -> list[str]:
    """Return a command prefix that bypasses WDAC-blocked uv trampolines."""
    exe_path = Path(exe)
    if exe_path.name.lower().startswith("xanylabeling"):
        py = exe_path.parent / "python.exe"
        if py.exists():
            import site
            sp = site.getsitepackages() if hasattr(site, "getsitepackages") else []
            venv_sp = str(exe_path.parent.parent / "Lib" / "site-packages")
            insert_path = venv_sp if Path(venv_sp).exists() else (sp[0] if sp else "")
            if insert_path:
                return [
                    str(py), "-c",
                    f"import sys; sys.path.insert(0, {insert_path!r});"
                    f" from anylabeling.app import main; main()",
                ]
            return [str(py), "-m", "anylabeling.app"]
    return [exe]


# ── Registration ──────────────────────────────────────────────────────────────


def register_builtins(registry: ToolRegistry) -> None:
    registry.register(
        ToolDescriptor(
            "x-anylabeling", "X-AnyLabeling", "x-anylabeling",
            supports_project_mode=True, supports_file_mode=True,
            aliases=["xanylabeling", "x-any", "x_anylabeling"],
        ),
        _XAnyLabelingAdapter(),
    )
    registry.register(
        ToolDescriptor(
            "labelme", "LabelMe", "labelme",
            supports_project_mode=True, supports_file_mode=True,
            aliases=["label-me"],
        ),
        _LabelMeAdapter(),
    )
    registry.register(
        ToolDescriptor(
            "isat", "ISAT-SAM", "isat",
            supports_project_mode=False, supports_file_mode=True,
            aliases=["isat-sam"],
        ),
        _IsatAdapter(),
    )
