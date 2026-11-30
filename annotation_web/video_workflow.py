"""Local video sessions backed by module 008's frame tracker and exporters."""

from __future__ import annotations

import base64
import importlib
import json
import logging
import math
import os
import re
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Any
from uuid import uuid4


VIDEO_SUFFIXES = {".mp4", ".avi", ".mov", ".mkv", ".m4v", ".webm", ".mpg", ".mpeg"}
EXPORT_FORMATS = {"x-anylabeling", "labelme", "isat"}
MAX_TRACKING_FRAMES = 120
_SESSION_ID = re.compile(r"[0-9a-f]{32}")
_MAX_PIXELS = 48_000_000
_LOG = logging.getLogger(__name__)


class VideoWorkflowError(ValueError):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _write_json(path: Path, value: dict[str, Any]) -> None:
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            json.dump(value, file, ensure_ascii=False, indent=2)
            file.close()
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def _opencv():
    try:
        return importlib.import_module("cv2")
    except (ImportError, RuntimeError) as exc:
        raise VideoWorkflowError(503, "影片追蹤需要 OpenCV。請在服務環境安裝 opencv-python，再重新啟動。") from exc


def _process():
    return importlib.import_module("modules.module_008.008_process")


def _revision(path: Path) -> list[int]:
    meta = path.stat()
    return [meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns]


def _local_path(value: Any, *, directory: bool = False) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise VideoWorkflowError(400, "請選擇本機資料夾。" if directory else "請選擇本機影片檔。")
    try:
        path = Path(value.strip()).expanduser()
        if not path.is_absolute():
            raise ValueError
        path = path.resolve(strict=True)
        if (directory and path.is_dir()) or (not directory and path.is_file()):
            return path
    except (OSError, ValueError, RuntimeError):
        pass
    raise VideoWorkflowError(400, "請提供存在且有效的本機資料夾絕對路徑。" if directory else "請提供存在且有效的本機影片絕對路徑。")


def _labels(value: Any) -> list[str]:
    if not isinstance(value, list) or len(value) > 100:
        raise VideoWorkflowError(400, "標籤應為最多 100 個類別的清單。")
    if any(not isinstance(label, str) or len(label) > 128 or not label.strip() or not label.isprintable() for label in value):
        raise VideoWorkflowError(400, "每個標籤應為 1–128 個有效文字。")
    return list(dict.fromkeys(label.strip() for label in value)) or ["物件"]


def _blocks(data: Any, width: int, height: int, labels: list[str]) -> list[dict[str, Any]]:
    if not isinstance(data, list) or len(data) > 200:
        raise VideoWorkflowError(400, "每格影像最多可儲存 200 個框。")
    boxes = []
    for shape in data:
        try:
            if not isinstance(shape, dict) or shape.get("shape_type") != "rectangle" or shape.get("label") not in labels:
                raise ValueError
            (x1, y1), (x2, y2) = shape["points"]
            if any(type(value) not in (int, float) for value in (x1, y1, x2, y2)):
                raise ValueError
            if not (0 <= x1 < x2 <= width and 0 <= y1 < y2 <= height):
                raise ValueError
        except (KeyError, TypeError, ValueError) as exc:
            raise VideoWorkflowError(400, "請使用工作區標籤，並將矩形框繪製在影像範圍內。") from exc
        boxes.append({"label": shape["label"], "x1": x1, "y1": y1, "x2": x2, "y2": y2})
    return boxes


class VideoWorkflow:
    def __init__(self, data_dir: Path):
        self.root = Path(data_dir) / "video-tracking-react"
        self._lock = threading.RLock()
        self._tracking: dict[str, threading.Thread] = {}

    def _load(self, session_id: Any) -> tuple[Path, dict[str, Any]]:
        if not isinstance(session_id, str) or not _SESSION_ID.fullmatch(session_id):
            raise VideoWorkflowError(404, "找不到影片工作區。")
        directory = self.root / session_id
        session = _process().load_session(directory) if not directory.is_symlink() and not self.root.is_symlink() else None
        if not isinstance(session, dict) or session.get("session_id") != session_id:
            raise VideoWorkflowError(404, "找不到影片工作區。")
        return directory, session

    def _public(self, directory: Path, session: dict[str, Any]) -> dict[str, Any]:
        task = _process().get_task_status(directory)
        active = session["session_id"] in self._tracking
        if active:
            task["state"] = "running"
        elif task.get("state") == "running":
            task.update(state="error", error="追蹤已中斷。請選擇基準影格後重試。")
        return {
            "session_id": session["session_id"], "name": session["name"], "fps": session["fps"],
            "width": session["width"], "height": session["height"], "total_frames": session["total_frames"],
            "anchor_frame": session.get("anchor_frame_idx"), "labels": session["labels"],
            "annotated_frames": _process().list_annotated_frames(directory), "manual_frames": session["manual_frames"],
            "task": {key: task[key] for key in ("state", "progress", "current_frame", "total_frames", "error") if key in task},
        }

    def list_sessions(self) -> dict[str, Any]:
        with self._lock:
            if self.root.is_symlink() or not self.root.is_dir():
                return {"sessions": []}
            paths = (path for path in self.root.iterdir() if not path.is_symlink() and _SESSION_ID.fullmatch(path.name))
            sessions = []
            for path in sorted(paths, key=lambda entry: entry.stat().st_mtime, reverse=True):
                try:
                    session = self.session(path.name)
                except (VideoWorkflowError, OSError, KeyError):
                    continue
                sessions.append(session)
            return {"sessions": sessions}

    def create_session(self, params: dict[str, Any]) -> dict[str, Any]:
        path = _local_path(params.get("video_path"))
        if path.suffix.lower() not in VIDEO_SUFFIXES:
            raise VideoWorkflowError(400, "請選擇 MP4、MOV、AVI、MKV 等支援的影片檔。")
        labels = _labels(params.get("labels", []))
        signature = _revision(path)
        with self._lock:
            for known in self.list_sessions()["sessions"]:
                directory, session = self._load(known["session_id"])
                if session.get("video_path") == str(path) and session.get("source_revision") == signature:
                    if params.get("labels") and labels != session["labels"]:
                        self._ensure_idle(known["session_id"])
                        session["labels"] = list(dict.fromkeys([*session["labels"], *labels]))
                        _write_json(directory / "session.json", session)
                    return self._public(directory, session)

            cv2 = _opencv()
            capture = cv2.VideoCapture(str(path))
            try:
                if not capture.isOpened():
                    raise VideoWorkflowError(422, "無法讀取此影片。請確認檔案完整，或轉成 MP4 後重試。")
                fps = capture.get(cv2.CAP_PROP_FPS)
                total = int(capture.get(cv2.CAP_PROP_FRAME_COUNT))
                width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
                height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
                first_ok, frame = capture.read() if width * height <= _MAX_PIXELS else (False, None)
            finally:
                capture.release()
            if not (math.isfinite(fps) and fps > 0 and width > 0 and height > 0 and total > 0 and first_ok and frame is not None):
                raise VideoWorkflowError(422, "無法讀取影片的影格、尺寸或影格率。請轉成標準 MP4 後再試。")
            if _revision(path) != signature:
                raise VideoWorkflowError(409, "影片正在變更。請等檔案寫入完成後再試。")
            if self.root.is_symlink():
                raise VideoWorkflowError(409, "影片工作區資料夾不可為符號連結。")
            session_id = uuid4().hex
            directory = self.root / session_id
            directory.mkdir(parents=True)
            session = {
                "session_id": session_id, "name": path.name, "video_path": str(path), "source_revision": signature,
                "fps": fps, "total_frames": total, "width": width, "height": height,
                "anchor_frame_idx": None, "labels": labels, "manual_frames": [],
            }
            _write_json(directory / "session.json", session)
            return self._public(directory, session)

    def session(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            return self._public(*self._load(session_id))

    @staticmethod
    def _index(value: Any, session: dict[str, Any]) -> int:
        if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 10:
            value = int(value)
        if type(value) is not int or not 0 <= value < session["total_frames"]:
            raise VideoWorkflowError(400, "影格編號超出影片範圍。")
        return value

    @staticmethod
    def _source(session: dict[str, Any]) -> Path:
        path = Path(session["video_path"])
        try:
            available = path.is_file() and _revision(path) == session["source_revision"]
        except OSError:
            available = False
        if not available:
            raise VideoWorkflowError(409, "來源影片已移除或變更。請重新選擇影片以建立新的工作區。")
        return path

    def _jpeg(self, directory: Path, session: dict[str, Any], index: int, *, store: bool = False) -> bytes:
        destination = directory / "frames" / f"frame_{index:06d}.jpg"
        if destination.is_file():
            return destination.read_bytes()
        path = self._source(session)
        cv2 = _opencv()
        capture = cv2.VideoCapture(str(path))
        try:
            capture.set(cv2.CAP_PROP_POS_FRAMES, index)
            ok, frame = capture.read()
        finally:
            capture.release()
        if not ok or frame is None:
            raise VideoWorkflowError(422, "無法解碼此影格。請試其他影格，或確認影片格式。")
        ok, encoded = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 95])
        if not ok:
            raise VideoWorkflowError(422, "無法產生此影格的預覽。")
        jpeg = encoded.tobytes()
        if store:
            destination.parent.mkdir(exist_ok=True)
            destination.write_bytes(jpeg)
        return jpeg

    def frame(self, session_id: str, frame_index: Any) -> dict[str, Any]:
        with self._lock:
            directory, session = self._load(session_id)
            index = self._index(frame_index, session)
            jpeg = self._jpeg(directory, session, index)
            annotation = _process().load_annotation(directory, index) or {"shapes": []}
            annotation.update(imagePath=f"frame_{index:06d}.jpg", imageWidth=session["width"],
                              imageHeight=session["height"], imageData=None)
            return {"frame_index": index, "annotation": annotation, "jpeg": base64.b64encode(jpeg).decode("ascii")}

    def _ensure_idle(self, session_id: str) -> None:
        if session_id in self._tracking:
            raise VideoWorkflowError(409, "影片仍在追蹤。請等候完成後再修改或匯出。")

    def save_frame(self, session_id: str, frame_index: Any, params: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            directory, session = self._load(session_id)
            self._ensure_idle(session_id)
            index = self._index(frame_index, session)
            boxes = _blocks(params.get("shapes"), session["width"], session["height"], session["labels"])
            self._jpeg(directory, session, index, store=True)
            _process().save_correction(directory, index, boxes)
            session["manual_frames"] = sorted({*session["manual_frames"], index})
            if session.get("anchor_frame_idx") is None and boxes:
                session["anchor_frame_idx"] = index
            _write_json(directory / "session.json", session)
            return self._public(directory, session)

    def _run(self, directory: Path, session: dict[str, Any]) -> None:
        settings = session["react_tracking"]
        try:
            from modules.module_008 import _worker

            self._source(session)
            _worker.run(directory)
        except (Exception, SystemExit):
            _LOG.exception("Video tracking failed for %s", session["session_id"])
            task = _process().get_task_status(directory)
            message = "追蹤中斷。請確認影片可讀取，或縮小範圍後重試。"
            if settings["engine"] == "dino-optical-flow":
                message = "DINOv2 追蹤未完成。請確認本機模型與套件，或改用光流追蹤。"
            _write_json(directory / "task.json", {**task, "state": "error", "error": message})
        finally:
            if settings["engine"] == "dino-optical-flow":
                shutil.rmtree(directory / "features" / settings["feature_cache_key"], ignore_errors=True)
            with self._lock:
                self._tracking.pop(session["session_id"], None)

    def propagate(self, session_id: str, params: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            directory, session = self._load(session_id)
            self._ensure_idle(session_id)
            if self._tracking:
                raise VideoWorkflowError(409, "另一部影片仍在追蹤。請等候完成後再開始。")
            self._source(session)
            index = self._index(params.get("anchor_frame"), session)
            if index not in session["manual_frames"]:
                raise VideoWorkflowError(409, "請先儲存此影格的人工框選，再用它開始追蹤。")
            annotation = _process().load_annotation(directory, index) or {}
            if not annotation.get("shapes"):
                raise VideoWorkflowError(409, "基準影格至少需要一個已儲存的框。")
            before, after = params.get("before_frames", 0), params.get("after_frames", 0)
            if (type(before) is not int or type(after) is not int or min(before, after) < 0
                    or not 1 <= before + after <= MAX_TRACKING_FRAMES):
                raise VideoWorkflowError(400, f"追蹤範圍前後合計需介於 1 與 {MAX_TRACKING_FRAMES} 格。")
            if not min(index, before) and not min(session["total_frames"] - 1 - index, after):
                raise VideoWorkflowError(400, "選定的追蹤方向沒有其他影格。請調整範圍。")
            engine = params.get("engine", "optical-flow")
            if engine not in ("optical-flow", "dino-optical-flow"):
                raise VideoWorkflowError(400, "請選擇光流或 DINOv2 輔助光流。")
            settings = {"engine": engine, "before_frames": before, "after_frames": after,
                        "protected_frames": session["manual_frames"], "feature_cache_key": uuid4().hex}
            if engine == "dino-optical-flow" and params.get("dino_model_path"):
                model_dir = _local_path(params["dino_model_path"], directory=True)
                settings["dino_model_path"] = str(model_dir)
            session.update(anchor_frame_idx=index, react_tracking=settings)
            _write_json(directory / "session.json", session)
            _write_json(directory / "task.json", {
                "state": "running", "progress": 0, "current_frame": 0,
                "total_frames": min(index, before) + min(session["total_frames"] - 1 - index, after),
            })
            thread = threading.Thread(target=self._run, args=(directory, session), daemon=True)
            self._tracking[session_id] = thread
            try:
                thread.start()
            except RuntimeError as exc:
                self._tracking.pop(session_id, None)
                raise VideoWorkflowError(503, "無法啟動追蹤，請稍後重試。") from exc
            return self._public(directory, session)

    def export(self, session_id: str, params: dict[str, Any]) -> dict[str, Any]:
        fmt = params.get("format")
        if not isinstance(fmt, str) or fmt not in EXPORT_FORMATS:
            raise VideoWorkflowError(400, "請選擇 X-AnyLabeling、LabelMe 或 ISAT 匯出格式。")
        output = _local_path(params.get("output_dir"), directory=True)
        with self._lock:
            directory, session = self._load(session_id)
            self._ensure_idle(session_id)
            indexes = _process().list_annotated_frames(directory)
            if not indexes:
                raise VideoWorkflowError(409, "目前沒有可匯出的影格標注。")
            name = f"annotation-video-{session_id[:8]}-{fmt}-{uuid4().hex[:8]}"
            try:
                for index in indexes:
                    self._jpeg(directory, session, index, store=True)
                with tempfile.TemporaryDirectory(prefix=".annotation-video-", dir=output) as stage:
                    result = _process().export_annotation_format(directory, fmt, output_dir=Path(stage))
                    Path(stage).rename(output / name)
            except (OSError, ValueError) as exc:
                if isinstance(exc, VideoWorkflowError):
                    raise
                raise VideoWorkflowError(422, "無法匯出影片標注。請確認輸出資料夾權限和剩餘空間。") from exc
            return {"format": fmt, "annotation_count": result["annotation_count"], "folder_name": name}
