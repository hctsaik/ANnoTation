"""Local tool preferences and recoverable X-AnyLabeling folder sessions."""
from __future__ import annotations

import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from typing import Callable

from PIL import Image, ImageEnhance

from annotation_runtime._config_base import atomic_write
from domain.tools.builtins import _wdac_safe_command, xany_annotation_args
from domain.tools.registry import get_tool_registry


_TOOL_NAMES = {
    "x-anylabeling": ("X-AnyLabeling", ("xanylabeling", "x-anylabeling")),
    "labelme": ("LabelMe", ("labelme",)),
    "isat": ("ISAT-SAM", ("isat-sam", "isat")),
}
_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


class ExternalToolWorkflowError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _name_key(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.casefold())


def _tool_executable(tool_id: str, raw: str, *, typed_preference: bool) -> Path:
    title, names = _TOOL_NAMES[tool_id]
    raw = raw.strip().strip('"').strip("'")
    try:
        path = Path(raw).expanduser()
        if path.suffix.lower() == ".app" and sys.platform == "darwin":
            if _name_key(path.stem) not in {_name_key(name) for name in names}:
                raise ValueError
            bundle = path.resolve()
            with (bundle / "Contents" / "Info.plist").open("rb") as handle:
                executable = plistlib.load(handle)["CFBundleExecutable"]
            if not isinstance(executable, str) or executable != Path(executable).name:
                raise ValueError
            path = (bundle / "Contents" / "MacOS" / executable).resolve()
            path.relative_to(bundle / "Contents" / "MacOS")
        else:
            if typed_preference and _name_key(path.stem) not in {_name_key(name) for name in names}:
                raise ValueError
            path = path.resolve()
        if not path.is_file():
            raise ValueError
        return path
    except (OSError, RuntimeError, ValueError, KeyError, plistlib.InvalidFileException) as exc:
        raise ExternalToolWorkflowError(400, f"請選擇有效的 {title} 執行檔或應用程式。") from exc


def _signature(path: Path) -> list[int]:
    stat = path.stat()
    return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns]


def _sidecar(path: Path) -> tuple[str, dict | None]:
    if path.is_symlink():
        raise ValueError("Annotation sidecar is a symbolic link")
    if not path.is_file():
        return "", None
    raw = path.read_bytes()
    value = json.loads(raw)
    if not isinstance(value, dict) or not isinstance(value.get("shapes"), list):
        raise ValueError("Annotation sidecar is invalid")
    return hashlib.sha256(raw).hexdigest(), value


def _write_json(path: Path, value: dict) -> None:
    atomic_write(path, json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def _enhance_image(source: Path, target: Path) -> None:
    with Image.open(source) as original:
        pixels = original.convert("RGB")
        pixels = ImageEnhance.Contrast(pixels).enhance(2.2)
        pixels = ImageEnhance.Color(pixels).enhance(1.8)
        # Preserve the pixel dimensions and orientation metadata used by the original sidecar.
        pixels.save(target, format="JPEG", quality=92, exif=original.info.get("exif", b""))


class ExternalToolWorkflow:
    def __init__(
        self, data_dir: Path, repo_root: Path,
        on_exit: Callable[[str, subprocess.Popen], None] | None = None,
    ):
        self._data_dir = data_dir
        self._repo_root = repo_root
        self._preferences = data_dir / "config" / "external-tools.json"
        self._sessions = data_dir / "external-tool-sessions"
        self._processes: dict[str, subprocess.Popen] = {}
        self._lock = threading.RLock()
        self._on_exit = on_exit

    def paths(self) -> dict[str, str]:
        with self._lock:
            settings = self._preferences
            try:
                if settings.exists():
                    value = json.loads(settings.read_text(encoding="utf-8"))
                else:
                    legacy = settings.with_name("module_012.json")
                    value = json.loads(legacy.read_text(encoding="utf-8")).get("external_tool_paths", {}) if legacy.is_file() else {}
                if not isinstance(value, dict):
                    raise ValueError
            except (OSError, UnicodeError, ValueError, AttributeError) as exc:
                raise ExternalToolWorkflowError(500, "無法讀取外部標注工具設定。") from exc
            return {tool: value[tool] for tool in _TOOL_NAMES if isinstance(value.get(tool), str) and value[tool]}

    def save_path(self, tool_id: str, executable: str) -> dict[str, str]:
        if tool_id not in _TOOL_NAMES or not isinstance(executable, str):
            raise ExternalToolWorkflowError(400, "外部標注工具設定無效。")
        with self._lock:
            paths = self.paths()
            if executable.strip():
                _tool_executable(tool_id, executable, typed_preference=True)
                paths[tool_id] = str(Path(executable.strip().strip('"').strip("'")).expanduser().absolute())
            else:
                paths.pop(tool_id, None)
            try:
                _write_json(self._preferences, paths)
            except OSError as exc:
                raise ExternalToolWorkflowError(500, "無法保存外部標注工具設定。") from exc
            return paths

    def _resolve_override(self, tool_id: str, override: str = "") -> str:
        if tool_id not in _TOOL_NAMES:
            raise ExternalToolWorkflowError(400, "不支援此標注工具。")
        if override.strip():
            return str(_tool_executable(tool_id, override, typed_preference=False))
        configured = self.paths().get(tool_id)
        if configured:
            return str(_tool_executable(tool_id, configured, typed_preference=True))

        _title, names = _TOOL_NAMES[tool_id]
        roots = [self._repo_root / "external-tools"]
        if tools_root := os.environ.get("ANNOTATION_EXTERNAL_TOOLS_DIR"):
            roots.insert(0, Path(tools_root).expanduser())
        venv_bin = "Scripts" if os.name == "nt" else "bin"
        suffix = ".exe" if os.name == "nt" else ""
        for root in roots:
            for name in names:
                candidate = root / tool_id / ".venv" / venv_bin / (name + suffix)
                if candidate.is_file():
                    return str(candidate.absolute())
        for name in names:
            if command := shutil.which(name):
                return command
        if sys.platform == "darwin":
            bundle_keys = {_name_key(name) for name in names}
            for root in (Path.home() / "Applications", Path("/Applications")):
                if not root.is_dir():
                    continue
                for bundle in sorted(root.glob("*.app")):
                    if _name_key(bundle.stem) in bundle_keys:
                        try:
                            return str(_tool_executable(tool_id, str(bundle), typed_preference=True))
                        except ExternalToolWorkflowError:
                            continue
            for root in (Path("/opt/homebrew/bin"), Path("/usr/local/bin")):
                for name in names:
                    candidate = root / name
                    if candidate.is_file() and os.access(candidate, os.X_OK):
                        return str(candidate)
        return ""

    def launch_options(self, tool_id: str, manifest_id: str, labels: list[str], executable_override: str = "") -> dict:
        options = {}
        if executable := self._resolve_override(tool_id, executable_override):
            options["executable_override"] = executable
        if labels and tool_id in {"x-anylabeling", "labelme"}:
            path = self._directory(manifest_id, sessions=False) / "classes.txt"
            try:
                self._write_classes(path, labels)
            except OSError as exc:
                raise ExternalToolWorkflowError(500, "無法準備外部標注工具的類別清單。") from exc
            if path.is_file():
                options["classes_path"] = str(path)
        return options

    def xany_executable(self, executable_override: str = "") -> str:
        override = self._resolve_override("x-anylabeling", executable_override)
        _, adapter = get_tool_registry().get("x-anylabeling")
        executable = override or adapter.get_executable()
        if not (Path(executable).is_file() or shutil.which(executable)):
            raise ExternalToolWorkflowError(404, "找不到 X-AnyLabeling。請先指定已安裝的執行檔或應用程式。")
        return executable

    @staticmethod
    def _write_classes(path: Path, labels: list[str]) -> None:
        names = list(dict.fromkeys(" ".join(str(label).splitlines()).strip() for label in labels))
        content = "\n".join(name for name in names if name)
        if content:
            atomic_write(path, content + "\n")

    def _directory(self, manifest_id: str, *, sessions: bool = True) -> Path:
        if not isinstance(manifest_id, str) or not _ID.fullmatch(manifest_id):
            raise ExternalToolWorkflowError(400, "資料集識別碼無效。")
        parent = self._sessions if sessions else self._data_dir / "external-tool-labels"
        path = parent / manifest_id
        if parent.is_symlink() or path.is_symlink():
            raise ExternalToolWorkflowError(403, "外部工具工作目錄無效。")
        return path

    def _read_state(self, directory: Path) -> dict | None:
        path = directory / "session.json"
        if not path.is_file():
            return None
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(value, dict) or not isinstance(value.get("items"), list):
                raise ValueError
            return value
        except (OSError, UnicodeError, ValueError) as exc:
            raise ExternalToolWorkflowError(409, "工作副本的索引無法讀取。原圖未變更，可在工作資料夾保留現有標注。") from exc

    def _status(self, manifest_id: str, directory: Path, state: dict | None, **counts: int) -> dict:
        process = self._processes.get(manifest_id)
        active = process is not None and process.poll() is None
        return {
            "active": active,
            "has_session": state is not None,
            "enhanced": bool(state and state.get("enhanced")),
            "image_count": len(state["items"]) if state else 0,
            "synced": 0,
            "conflicts": 0,
            "errors": 0,
            "sync_pending": bool(state and not active and self._has_unsynced_rows(directory, state)),
            "working_folder": str(directory / "images") if state else "",
            **counts,
        }

    def status(self, manifest_id: str) -> dict:
        with self._lock:
            directory = self._directory(manifest_id)
            return self._status(manifest_id, directory, self._read_state(directory))

    def _open_session(self, manifest_id: str, directory: Path, executable: str, image: Path | None = None) -> bool:
        copies = directory / "images"
        work_dir = directory / "tool"
        classes = directory / "classes.txt"
        command = _wdac_safe_command(executable) + xany_annotation_args(
            str(image or copies), str(copies), str(classes) if classes.is_file() else None, str(work_dir),
        )
        process = subprocess.Popen(command, cwd=copies, close_fds=True)
        self._processes[manifest_id] = process
        # Catch immediate exits from invalid launch arguments or a broken installation.
        try:
            process.wait(timeout=0.2)
        except subprocess.TimeoutExpired:
            pass
        active = process.poll() is None
        if active and self._on_exit is not None:
            threading.Thread(target=self._wait_for_exit, args=(manifest_id, process), daemon=True).start()
        return active

    def _wait_for_exit(self, manifest_id: str, process: subprocess.Popen) -> None:
        # Never hold the workflow lock while waiting or calling the service.
        try:
            process.wait()
        except OSError:
            return
        if self._on_exit is not None:
            self._on_exit(manifest_id, process)

    def _close_process(self, manifest_id: str) -> None:
        process = self._processes.get(manifest_id)
        if process is not None and process.poll() is None:
            try:
                try:
                    process.terminate()
                except ProcessLookupError:
                    pass
                process.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired) as exc:
                raise ExternalToolWorkflowError(409, "請先在 X-AnyLabeling 儲存並關閉視窗，再繼續。") from exc
        self._processes.pop(manifest_id, None)

    def open_staged_image(self, manifest_id: str, item_id: str, executable_override: str = "") -> bool:
        with self._lock:
            directory = self._directory(manifest_id)
            state = self._read_state(directory)
            if state is None:
                return False
            row = next((entry for entry in state["items"] if isinstance(entry, dict) and entry.get("id") == item_id), {})
            name = row.get("name")
            if not isinstance(name, str) or name != Path(name).name or not Path(name).suffix:
                raise ExternalToolWorkflowError(409, "目前影像沒有工作副本。請先同步並結束資料夾標注，再重新開啟。")
            image = directory / "images" / name
            if image.is_symlink() or not image.is_file():
                raise ExternalToolWorkflowError(409, "找不到目前影像的工作副本。其他工作副本仍可同步。")
            self._reopen_session(manifest_id, directory, image, executable_override)
            return True

    def browse(self, manifest_id: str) -> dict:
        with self._lock:
            directory = self._directory(manifest_id)
            state = self._read_state(directory)
            if state is None:
                raise ExternalToolWorkflowError(409, "目前沒有工作副本。請先開啟資料夾標注。")
            self._reopen_session(manifest_id, directory)
            return self._status(manifest_id, directory, state)

    def _reopen_session(self, manifest_id: str, directory: Path, image: Path | None = None, executable_override: str = "") -> None:
        for folder in (directory / "images", directory / "tool"):
            if folder.is_symlink() or not folder.is_dir():
                raise ExternalToolWorkflowError(409, "找不到標注工作目錄。其他工作副本仍可保留。")
        executable = self.xany_executable(executable_override)
        self._close_process(manifest_id)
        try:
            active = self._open_session(manifest_id, directory, executable, image)
        except OSError as exc:
            raise ExternalToolWorkflowError(503, "無法在 X-AnyLabeling 開啟工作副本。工作副本仍可同步。") from exc
        if not active:
            raise ExternalToolWorkflowError(503, "X-AnyLabeling 已關閉。請檢查工具版本與設定，工作副本仍可同步。")

    def start(self, manifest_id: str, items: list[tuple[str, Path]], labels: list[str], enhanced: bool = False) -> dict:
        if not items:
            raise ExternalToolWorkflowError(400, "資料集沒有可開啟的本機影像。")
        source_targets = [path.with_suffix(".json") for _, path in items]
        if len(set(source_targets)) != len(source_targets):
            raise ExternalToolWorkflowError(409, "同一資料夾內有共用標注檔名的影像。請先區分檔名，再開啟整批標注。")
        with self._lock:
            directory = self._directory(manifest_id)
            if directory.exists():
                raise ExternalToolWorkflowError(409, "已有標注工作副本。請先同步並結束該工作。")
            executable = self.xany_executable()
            copies = directory / "images"
            work_dir = directory / "tool"
            classes = directory / "classes.txt"
            rows = []
            try:
                copies.mkdir(parents=True)
                work_dir.mkdir()
                self._write_classes(classes, labels)
                for index, (item_id, source) in enumerate(items, start=1):
                    image_signature = _signature(source)
                    stem = re.sub(r"[^\w.-]+", "_", source.stem).strip("._")[:45] or "image"
                    name = f"{index:06d}-{stem}{'.jpg' if enhanced else source.suffix}"
                    copy = copies / name
                    if enhanced:
                        _enhance_image(source, copy)
                    else:
                        shutil.copy2(source, copy)
                    if _signature(source) != image_signature:
                        raise ValueError("Image changed during copy")
                    original_hash, annotation = _sidecar(source.with_suffix(".json"))
                    staged = copy.with_suffix(".json")
                    if annotation is not None:
                        _write_json(staged, {**annotation, "imagePath": copy.name, "imageData": None})
                    rows.append({
                        "id": item_id, "name": name, "image_signature": image_signature,
                        "original_hash": original_hash, "staged_signature": _signature(staged) if annotation is not None else [],
                    })
                state = {"enhanced": enhanced, "items": rows}
                _write_json(directory / "session.json", state)
                self._open_session(manifest_id, directory, executable)
            except (OSError, UnicodeError, ValueError, Image.DecompressionBombError) as exc:
                shutil.rmtree(directory, ignore_errors=True)
                raise ExternalToolWorkflowError(503, "無法準備工作副本或啟動 X-AnyLabeling。請檢查影像、存放空間和工具設定。") from exc
            return self._status(manifest_id, directory, state)

    @staticmethod
    def _staged_sidecar(directory: Path, row: dict) -> tuple[Path, list[int]]:
        item_id, name = row["id"], row["name"]
        if not _ID.fullmatch(item_id) or name != Path(name).name or not Path(name).suffix:
            raise ValueError("Invalid staged asset")
        staged = (directory / "images" / name).with_suffix(".json")
        if staged.parent.is_symlink() or staged.is_symlink():
            raise ValueError("Invalid staged sidecar")
        return staged, _signature(staged) if staged.is_file() else []

    def _has_unsynced_rows(self, directory: Path, state: dict) -> bool:
        try:
            return any(self._staged_sidecar(directory, row)[1] != row["staged_signature"] for row in state["items"])
        except (OSError, ValueError, LookupError, TypeError):
            return True

    def _sync_rows(self, directory: Path, state: dict, locate: Callable[[str], Path], write: Callable[[str, dict], None]) -> dict:
        counts = {"synced": 0, "conflicts": 0, "errors": 0}
        for row in state["items"]:
            try:
                staged, signature = self._staged_sidecar(directory, row)
                if signature == row["staged_signature"]:
                    continue
                # A deleted staged file cannot prove that no shapes were intended.
                # Preserve the source and require the working copy to be saved explicitly.
                if not signature:
                    raise ValueError("Missing staged annotation")
                item_id = row["id"]
                original = locate(item_id)
                if _signature(original) != row["image_signature"]:
                    counts["conflicts"] += 1
                    continue
                original_hash, original_value = _sidecar(original.with_suffix(".json"))
                _, value = _sidecar(staged)
                if value is None or _signature(staged) != signature:
                    raise ValueError
                if original_hash != row["original_hash"]:
                    # A retry after a successful write can find the desired annotation already in place.
                    if not original_value or original_value["shapes"] != value["shapes"] or original_value.get("flags", {}) != value.get("flags", {}):
                        counts["conflicts"] += 1
                        continue
                else:
                    write(item_id, {**value, "imagePath": original.name, "imageData": None})
                    original_hash, _ = _sidecar(original.with_suffix(".json"))
                    counts["synced"] += 1
                row["original_hash"] = original_hash
                row["staged_signature"] = signature
            except (OSError, UnicodeError, ValueError, LookupError, TypeError):
                counts["errors"] += 1
        try:
            _write_json(directory / "session.json", state)
        except OSError as exc:
            raise ExternalToolWorkflowError(500, "無法保存同步進度。工作副本仍可供重試。") from exc
        return counts

    def sync(self, manifest_id: str, locate: Callable[[str], Path], write: Callable[[str, dict], None]) -> dict:
        with self._lock:
            directory = self._directory(manifest_id)
            state = self._read_state(directory)
            counts = self._sync_rows(directory, state, locate, write) if state else {}
            return self._status(manifest_id, directory, state, **counts)

    def sync_exited(
        self, manifest_id: str, process: subprocess.Popen,
        locate: Callable[[str], Path], write: Callable[[str, dict], None],
    ) -> None:
        with self._lock:
            # Reopening or stopping a session owns any copies left by the
            # previous process. Its watcher must not race the replacement.
            if self._processes.get(manifest_id) is not process or process.poll() is None:
                return
            del self._processes[manifest_id]
            self.sync(manifest_id, locate, write)

    def stop(self, manifest_id: str, locate: Callable[[str], Path], write: Callable[[str, dict], None]) -> dict:
        with self._lock:
            directory = self._directory(manifest_id)
            state = self._read_state(directory)
            self._close_process(manifest_id)
            if not state:
                return self._status(manifest_id, directory, None)
            counts = self._sync_rows(directory, state, locate, write)
            if not (counts["conflicts"] or counts["errors"]):
                try:
                    shutil.rmtree(directory)
                    state = None
                except OSError:
                    counts["errors"] += 1
            return self._status(manifest_id, directory, state, **counts)
