"""Open a native file or directory chooser in the local service's desktop session."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
from collections.abc import Collection
from pathlib import Path

from .service import ServiceError
from .video_workflow import VIDEO_SUFFIXES


_PROMPTS = {
    "dataset": "選擇影像資料夾",
    "export": "選擇匯出資料夾",
    "model": "選擇模型資料夾",
}
_PICKER_LOCK = threading.Lock()
_PICKER_TIMEOUT_SECONDS = 180
_VIDEO_PROMPT = "選擇影片檔案"
_FILE_TYPES = {
    "model": ("選擇 YOLO 模型檔", (".pt", ".onnx", ".engine")),
    "classifier": ("選擇 PyTorch 分類模型檔", (".pt", ".pth")),
    "script": ("選擇 Python 腳本", (".py",)),
    "interpreter": ("選擇 Python 執行檔", ()),
    "executable": ("選擇標注工具執行檔", ()),
}


def _dialog_command(
    prompt: str, *, extensions: Collection[str] | None = None, default_dir: Path | None = None,
) -> tuple[list[str], int | None] | None:
    picking_file = extensions is not None
    if sys.platform == "darwin":
        executable = Path("/usr/bin/osascript")
        if executable.is_file():
            choice = "file" if picking_file else "folder"
            setup = 'set startingFolder to (POSIX file (item 1 of argv)) as alias' if default_dir else ''
            location = ' default location startingFolder' if default_dir else ''
            script = f'''on run argv
try
activate
{setup}
set selectedPath to choose {choice} with prompt "{prompt}"{location}
return POSIX path of selectedPath
on error number -128
return ""
end try
end run'''
            command = [str(executable), "-e", script]
            if default_dir:
                command.append(str(default_dir))
            return command, None
    elif sys.platform == "win32":
        executable = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        if executable.is_file():
            if picking_file:
                patterns = ";".join(f"*{ext}" for ext in sorted(extensions or ())) or "*.*"
                settings = f'''$dialog = [System.Windows.Forms.OpenFileDialog]::new()
$dialog.Title = "{prompt}"
$dialog.Filter = "Files|{patterns}"
$dialog.CheckFileExists = $true'''
                if default_dir:
                    quoted_directory = str(default_dir).replace("'", "''")
                    settings += f"\n$dialog.InitialDirectory = '{quoted_directory}'"
                selected_property = "FileName"
            else:
                settings = f'''$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
$dialog.Description = "{prompt}"
$dialog.ShowNewFolderButton = $true'''
                if default_dir:
                    quoted_directory = str(default_dir).replace("'", "''")
                    settings += f"\n$dialog.SelectedPath = '{quoted_directory}'"
                selected_property = "SelectedPath"
            script = f'''
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$owner = [System.Windows.Forms.Form]::new()
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
{settings}
try {{
    $owner.Show()
    if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {{
        [Console]::WriteLine($dialog.{selected_property})
    }}
}} finally {{
    $dialog.Dispose()
    $owner.Dispose()
}}'''
            return [str(executable), "-NoProfile", "-NonInteractive", "-STA", "-Command", script], None
    elif sys.platform.startswith("linux") and (os.getenv("DISPLAY") or os.getenv("WAYLAND_DISPLAY")):
        executable = shutil.which("zenity")
        if executable:
            command = [executable, "--file-selection", f"--title={prompt}"]
            if extensions:
                command.append("--file-filter=Files | " + " ".join(f"*{ext}" for ext in sorted(extensions)))
            elif not picking_file:
                command.append("--directory")
            if default_dir:
                command.append(f"--filename={str(default_dir).rstrip(os.sep)}{os.sep}")
            return command, 1
    return None


def available() -> bool:
    return _dialog_command(_PROMPTS["dataset"]) is not None


def video_available() -> bool:
    return _dialog_command(_VIDEO_PROMPT, extensions=VIDEO_SUFFIXES) is not None


def _default_directory(default_path: object) -> Path | None:
    if not isinstance(default_path, str) or not default_path.strip():
        return None
    try:
        path = Path(default_path).expanduser()
        if path.is_absolute():
            if path.is_file():
                path = path.parent
            if path.is_dir():
                return path.resolve()
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def pick_directory(purpose: object = "dataset", default_path: object = None) -> str | None:
    if not isinstance(purpose, str) or purpose not in _PROMPTS:
        raise ServiceError(400, "無法辨識資料夾用途。")
    return _pick(_dialog_command(_PROMPTS[purpose], default_dir=_default_directory(default_path)))


def pick_video() -> str | None:
    return _pick(_dialog_command(_VIDEO_PROMPT, extensions=VIDEO_SUFFIXES), description="影片", extensions=VIDEO_SUFFIXES)


def pick_file(purpose: object, default_path: object = None) -> str | None:
    if not isinstance(purpose, str) or purpose not in _FILE_TYPES:
        raise ServiceError(400, "無法辨識檔案用途。")
    prompt, extensions = _FILE_TYPES[purpose]
    command = _dialog_command(prompt, extensions=extensions, default_dir=_default_directory(default_path))
    return _pick(command, description="檔案", extensions=extensions)


def _pick(
    picker: tuple[list[str], int | None] | None, *, description: str = "資料夾",
    extensions: Collection[str] | None = None,
) -> str | None:
    unavailable = f"無法開啟系統{description}選擇器。請直接輸入路徑。"
    if picker is None:
        raise ServiceError(503, unavailable)
    if not _PICKER_LOCK.acquire(blocking=False):
        raise ServiceError(409, "系統選擇器已開啟，請先完成選擇或取消。")
    command, cancel_code = picker
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            timeout=_PICKER_TIMEOUT_SECONDS,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired as exc:
        raise ServiceError(504, f"選擇{description}逾時，請再試一次。") from exc
    except OSError as exc:
        raise ServiceError(503, unavailable) from exc
    finally:
        _PICKER_LOCK.release()

    if result.returncode == cancel_code:
        return None
    if result.returncode:
        raise ServiceError(503, unavailable)
    try:
        selected = result.stdout.decode("utf-8")
        if sys.platform == "win32":
            selected = selected.removesuffix("\r\n")
        selected = selected.removesuffix("\n")
        if not selected:
            return None
        path = Path(selected)
        if path.is_absolute():
            if extensions is not None and path.is_file() and (not extensions or path.suffix.lower() in extensions):
                return str(path)
            if extensions is None and path.is_dir():
                return str(path)
    except (OSError, ValueError, UnicodeError):
        pass
    message = (f"請選擇可存取且受支援的{description}。" if extensions is not None
               else "選取的資料夾不存在或無法存取。請重新選擇。")
    raise ServiceError(400, message)
