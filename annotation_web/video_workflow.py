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
import subprocess
import tempfile
import threading
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from typing import Any, Callable
from uuid import uuid4

from PIL import Image

from domain.tools.builtins import _wdac_safe_command, xany_annotation_args

from .external_tool_workflow import ExternalToolWorkflowError


VIDEO_SUFFIXES = {".mp4", ".avi", ".mov", ".mkv", ".m4v", ".webm", ".mpg", ".mpeg", ".wmv", ".flv"}
EXPORT_FORMATS = {"x-anylabeling", "labelme", "isat"}
MAX_TRACKING_SECONDS = 60
_SESSION_ID = re.compile(r"[0-9a-f]{32}")
_MAX_PIXELS = 48_000_000
_MAX_XANY_JSON = 2_000_000
_NATIVE_SHAPE_POINTS = {
    "polygon": (3, None), "rectangle": (2, 4), "rotation": (4, 4), "quadrilateral": (4, 4),
    "point": (1, 1), "line": (2, 2), "circle": (2, 2), "linestrip": (2, None), "cuboid": (8, 8),
}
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


def _annotation_revision(document: dict[str, Any]) -> str:
    return sha256(json.dumps(document, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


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


def _tracking_range(params: dict[str, Any], fps: float) -> tuple[int, int]:
    if "before_seconds" in params or "after_seconds" in params:
        seconds = [params.get(key, 0) for key in ("before_seconds", "after_seconds")]
        if any(type(value) not in (int, float) or not 0 <= value <= MAX_TRACKING_SECONDS for value in seconds):
            raise VideoWorkflowError(400, f"追蹤範圍每個方向可設定 0 至 {MAX_TRACKING_SECONDS} 秒。")
        return int(seconds[0] * fps), int(seconds[1] * fps)
    before, after = params.get("before_frames", 0), params.get("after_frames", 0)
    limit = int(fps * MAX_TRACKING_SECONDS)
    if any(type(value) is not int or not 0 <= value <= limit for value in (before, after)):
        raise VideoWorkflowError(400, f"追蹤範圍每個方向可設定 0 至 {limit} 格（{MAX_TRACKING_SECONDS} 秒）。")
    return before, after


def _frame_shapes(data: Any, width: int, height: int, labels: list[str]) -> list[dict[str, Any]]:
    if not isinstance(data, list) or len(data) > 200:
        raise VideoWorkflowError(400, "每格影像最多可儲存 200 個標注物件。")
    shapes = []
    for shape in data:
        try:
            if not isinstance(shape, dict) or shape.get("label") not in labels:
                raise ValueError
            kind = shape.get("shape_type") or "polygon"
            minimum, maximum = _NATIVE_SHAPE_POINTS[kind]
            points = [tuple(point) for point in shape["points"]]
            if len(points) < minimum or (maximum is not None and len(points) > maximum) or any(
                len(point) != 2 or any(type(value) not in (int, float) or not math.isfinite(value) for value in point)
                for point in points
            ):
                raise ValueError
            if kind == "rectangle":
                xs, ys = zip(*points)
                x1, x2, y1, y2 = min(xs), max(xs), min(ys), max(ys)
                if (len(points) not in (2, 4)
                        or (len(points) == 4 and set(points) != {(x1, y1), (x1, y2), (x2, y1), (x2, y2)})
                        or not (0 <= x1 < x2 <= width and 0 <= y1 < y2 <= height)):
                    raise ValueError
                points = [(x1, y1), (x2, y2)]
        except (KeyError, TypeError, ValueError, OverflowError) as exc:
            raise VideoWorkflowError(400, "請使用工作區標籤和有效圖形，並將矩形框繪製在影像範圍內。") from exc
        shapes.append({**shape, "shape_type": kind, "points": [list(point) for point in points]})
    return shapes


def _rectangle_boxes(shapes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {"label": shape["label"], "x1": x1, "y1": y1, "x2": x2, "y2": y2}
        for shape in shapes if shape["shape_type"] == "rectangle"
        for (x1, y1), (x2, y2) in [shape["points"]]
    ]


def _blocks(data: Any, width: int, height: int, labels: list[str]) -> list[dict[str, Any]]:
    # Existing checkpoints store rectangle geometry separately from the annotation payload.
    return _rectangle_boxes(_frame_shapes(data, width, height, labels))


class VideoWorkflow:
    def __init__(self, data_dir: Path, xany_executable: Callable[[], str] | None = None):
        self.root = Path(data_dir) / "video-tracking-react"
        self._lock = threading.RLock()
        self._tracking: dict[str, threading.Thread] = {}
        self._xany_executable = xany_executable
        self._xany_processes: dict[tuple[str, int], subprocess.Popen] = {}
        self._xany_clips: dict[str, subprocess.Popen] = {}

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
        clip = self._xany_clips.get(session["session_id"])
        conflicts, invalid = self._native_sync_issues(session)
        tracking = session.get("react_tracking")
        previous_tracking = tracking or session.get("legacy_tracking")
        annotated = _process().list_annotated_frames(directory)
        starter_frames = session.get("xany_starter_frames", [])
        return {
            "session_id": session["session_id"], "name": session["name"], "fps": session["fps"],
            "width": session["width"], "height": session["height"], "total_frames": session["total_frames"],
            "anchor_frame": session.get("anchor_frame_idx"), "labels": session["labels"],
            "annotated_frames": annotated, "manual_frames": session["manual_frames"],
            "xany_frames": session.get("xany_frames", []),
            "xany_active_frames": self._active_native_frames(session["session_id"]),
            "xany_clip": {"active": clip is not None and clip.poll() is None,
                          "frame_count": len(session.get("xany_clip_frames", []))},
            "xany_clip_available": (bool(starter_frames) and not active) or (
                task.get("state") == "done" and bool(tracking or session.get("legacy_frame_indexes"))
            ),
            "xany_starter_clip_annotated": bool(set(starter_frames).intersection(annotated)),
            "xany_sync": {"conflict_frames": conflicts, "invalid_frames": invalid,
                          "revision": session.get("xany_revision", 0)},
            "last_tracking": {key: previous_tracking[key] for key in ("before_frames", "after_frames")} if previous_tracking else None,
            "task": {key: task[key] for key in ("state", "progress", "current_frame", "total_frames", "error", "native_error") if key in task},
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
                if not session.get("legacy_import") and session.get("video_path") == str(path) and session.get("source_revision") == signature:
                    if params.get("labels") and labels != session["labels"]:
                        self._ensure_idle(known["session_id"])
                        session["labels"] = list(dict.fromkeys([*session["labels"], *labels]))
                        _write_json(directory / "session.json", session)
                    return self._public(directory, session)

            session_id = uuid4().hex
            session = self._video_metadata(path, signature, labels, session_id)
            directory = self.root / session_id
            directory.mkdir(parents=True)
            _write_json(directory / "session.json", session)
            return self._public(directory, session)

    def _video_metadata(self, path: Path, signature: list[int], labels: list[str], session_id: str) -> dict[str, Any]:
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
        return {
            "session_id": session_id, "name": path.name, "video_path": str(path), "source_revision": signature,
            "fps": fps, "total_frames": total, "width": width, "height": height,
            "anchor_frame_idx": None, "labels": labels, "manual_frames": [],
        }

    def import_legacy_session(
        self, path: Path, session_id: str, frames: dict[int, tuple[dict[str, Any], str | None]], provenance: dict[str, Any],
        cached_frames: dict[int, tuple[Path, list[int]]] | None = None,
    ) -> dict[str, Any]:
        """Publish a separate workbench, preserving the imported frame metadata."""
        if not _SESSION_ID.fullmatch(session_id) or path.suffix.lower() not in VIDEO_SUFFIXES:
            raise VideoWorkflowError(400, "舊版影片工作紀錄的識別碼或格式無效。")
        with self._lock:
            target = self.root / session_id
            if target.exists():
                _, existing = self._load(session_id)
                if existing.get("legacy_import") != provenance or self._source(existing) != path:
                    raise VideoWorkflowError(409, "這筆影片紀錄已存在，且來源或版本不同。")
                return self._public(target, existing)
            frame_labels = (
                label.strip() for annotation, _ in frames.values() for shape in annotation["shapes"]
                if isinstance(shape, dict) and isinstance((label := shape.get("label")), str)
                and label.strip() and label.isprintable() and len(label) <= 128
            )
            labels = list(dict.fromkeys([*provenance.get("labels", []), *frame_labels])) or ["物件"]
            source_revision = _revision(path)
            if provenance.get("source_revision", source_revision) != source_revision:
                raise VideoWorkflowError(409, "原始影片在匯入期間已變更，請重新檢查。")
            session = self._video_metadata(path, source_revision, labels, session_id)
            expected_frames, expected_fps = provenance.get("total_frames"), provenance.get("fps")
            if ((expected_frames and expected_frames != session["total_frames"])
                    or (expected_fps and not math.isclose(expected_fps, session["fps"], rel_tol=0.001))
                    or any(provenance.get(key, session[key]) != session[key] for key in ("width", "height"))):
                raise VideoWorkflowError(409, "來源影片的尺寸、影格數或影格率與舊版紀錄不同。")
            for index in frames:
                self._index(index, session)
            anchor = provenance.get("anchor_frame")
            if type(anchor) is not int or not 0 <= anchor < session["total_frames"]:
                anchor = min(frames, default=None)
            session.update(
                legacy_import=provenance, legacy_frame_indexes=sorted(frames),
                anchor_frame_idx=anchor,
                manual_frames=sorted(index for index, (_, source) in frames.items() if source and source != "tracking"),
            )
            if span := provenance.get("tracking_range_seconds"):
                before, after = _tracking_range({"before_seconds": span[0], "after_seconds": span[1]}, session["fps"])
                session["legacy_tracking"] = {"before_frames": before, "after_frames": after, "engine": "optical-flow"}
            self.root.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=".legacy-video-", dir=self.root) as staging:
                directory = Path(staging) / "session"
                annotations = directory / "annotations"
                annotations.mkdir(parents=True)
                for index, (annotation, _) in frames.items():
                    filename = f"frame_{index:06d}"
                    _write_json(annotations / f"{filename}.json", {
                        **annotation, "imagePath": f"../frames/{filename}.jpg", "imageData": None,
                        "imageWidth": session["width"], "imageHeight": session["height"],
                    })
                if cached_frames:
                    (directory / "frames").mkdir()
                    for index, (image, signature) in cached_frames.items():
                        if image.is_symlink() or _revision(image) != signature:
                            raise VideoWorkflowError(409, "舊版影格在匯入期間已變更，請重新檢查。")
                        shutil.copy2(image, directory / "frames" / f"frame_{index:06d}.jpg")
                        if image.is_symlink() or _revision(image) != signature:
                            raise VideoWorkflowError(409, "舊版影格在匯入期間已變更，請重新檢查。")
                if frames and provenance.get("status") in {"已標記", "已同步"}:
                    _write_json(directory / "task.json", {
                        "state": "done", "progress": 1.0, "current_frame": len(frames), "total_frames": len(frames),
                    })
                self._source(session)
                _write_json(directory / "session.json", session)
                directory.rename(target)
            return self._public(target, session)

    def session(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            directory, session = self._load(session_id)
            self._reconcile_closed_native(directory, session)
            return self._public(directory, session)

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
            self._reconcile_closed_native(directory, session)
            index = self._index(frame_index, session)
            jpeg = self._jpeg(directory, session, index)
            annotation = _process().load_annotation(directory, index) or {"shapes": []}
            revision = _annotation_revision(annotation)
            annotation.update(imagePath=f"frame_{index:06d}.jpg", imageWidth=session["width"],
                              imageHeight=session["height"], imageData=None)
            return {"frame_index": index, "annotation": annotation, "frame_revision": revision,
                    "jpeg": base64.b64encode(jpeg).decode("ascii")}

    def thumbnail(self, session_id: str, frame_index: Any) -> dict[str, Any]:
        with self._lock:
            directory, session = self._load(session_id)
            index = self._index(frame_index, session)
            jpeg = self._jpeg(directory, session, index)
        try:
            with Image.open(BytesIO(jpeg)) as source:
                source.thumbnail((160, 110))
                preview = BytesIO()
                source.save(preview, format="JPEG", quality=80)
        except (ValueError, OSError) as exc:
            raise VideoWorkflowError(422, "無法產生此影格縮圖。") from exc
        return {"frame_index": index, "jpeg": base64.b64encode(preview.getvalue()).decode("ascii")}

    def _ensure_idle(self, session_id: str) -> None:
        if session_id in self._tracking:
            raise VideoWorkflowError(409, "影片仍在追蹤。請等候完成後再修改或匯出。")

    def save_frame(self, session_id: str, frame_index: Any, params: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            directory, session = self._load(session_id)
            self._ensure_idle(session_id)
            self._reconcile_closed_native(directory, session)
            index = self._index(frame_index, session)
            shapes = _frame_shapes(params.get("shapes"), session["width"], session["height"], session["labels"])
            document = _process().load_annotation(directory, index) or {"shapes": []}
            if "expected_revision" in params and params["expected_revision"] != _annotation_revision(document):
                raise VideoWorkflowError(409, "此影格的已儲存標注已變更。請重新載入影格後再編輯。")
            self._save_shapes(directory, session, index, document, shapes)
            updated = _process().load_annotation(directory, index) or {"shapes": []}
            return {**self._public(directory, session), "frame_revision": _annotation_revision(updated)}

    def _save_shapes(
        self, directory: Path, session: dict[str, Any], index: int, document: dict[str, Any],
        shapes: list[dict[str, Any]], *, native: bool = False,
    ) -> None:
        self._jpeg(directory, session, index, store=True)
        target = directory / "annotations" / f"frame_{index:06d}.json"
        target.parent.mkdir(exist_ok=True)
        shapes = [
            {"description": "" if native or shape["shape_type"] != "rectangle" else "confidence=1.000",
             "flags": {}, "group_id": None, "other_data": {}, **shape}
            for shape in shapes
        ]
        _write_json(target, {
            "version": "6.0.0", "flags": {}, **document, "shapes": shapes,
            "imagePath": f"../frames/{target.with_suffix('.jpg').name}", "imageData": None,
            "imageWidth": session["width"], "imageHeight": session["height"],
        })
        session["manual_frames"] = sorted({*session["manual_frames"], index})
        if native:
            session["xany_revision"] = session.get("xany_revision", 0) + 1
        if session.get("anchor_frame_idx") is None and shapes:
            session["anchor_frame_idx"] = index
        _write_json(directory / "session.json", session)

    @staticmethod
    def _xany_json(path: Path) -> dict[str, Any]:
        try:
            with path.open("rb") as file:
                content = file.read(_MAX_XANY_JSON + 1)
            if len(content) > _MAX_XANY_JSON:
                raise ValueError
            value = json.loads(content)
            if not isinstance(value, dict):
                raise ValueError
            return value
        except (OSError, ValueError) as exc:
            raise VideoWorkflowError(422, "無法讀取 X-AnyLabeling 標注。請確認已在桌面程式內完成儲存，再重新同步。") from exc

    def _active_native_frames(self, session_id: str) -> list[int]:
        return sorted(index for (sid, index), process in self._xany_processes.items()
                      if sid == session_id and process.poll() is None)

    @staticmethod
    def _native_sync_issues(session: dict[str, Any]) -> tuple[list[int], list[int]]:
        clip = session.get("xany_clip_issues", {})
        anchors = session.get("xany_anchor_issues", {})
        conflicts = {*clip.get("conflict_frames", []), *(int(index) for index, issue in anchors.items() if issue == 409)}
        invalid = {*clip.get("invalid_frames", []), *(int(index) for index, issue in anchors.items() if issue != 409)}
        return sorted(conflicts), sorted(invalid)

    def _watch_native_exit(self, session_id: str, process: subprocess.Popen) -> None:
        def sync_after_close() -> None:
            try:
                process.wait()
                with self._lock:
                    directory, session = self._load(session_id)
                    self._reconcile_closed_native(directory, session)
            except (OSError, VideoWorkflowError):
                _LOG.exception("Could not synchronize video after the native editor closed")

        threading.Thread(target=sync_after_close, name=f"video-xany-{session_id}", daemon=True).start()

    def _reconcile_closed_native(self, directory: Path, session: dict[str, Any]) -> None:
        session_id = session["session_id"]
        if session_id in self._tracking:
            return
        clip = self._xany_clips.get(session_id)
        clip_pending = session.get("xany_clip_sync_pending", bool(session.get("xany_clip_key")))
        active_frames = set(self._active_native_frames(session_id))
        anchor_pending = set(session.get("xany_anchor_sync_pending", session.get("xany_frames", [])))
        if clip_pending and (clip is None or clip.poll() is not None):
            self._sync_and_record_clip(directory, session)
        if closed_anchors := anchor_pending - active_frames:
            for index in sorted(closed_anchors):
                try:
                    self._sync_anchor(directory, session, index)
                except VideoWorkflowError:
                    # The pending work copy and its conflict remain visible and can be retried.
                    pass

    def _require_native_synced(self, directory: Path, session: dict[str, Any]) -> None:
        clip = self._xany_clips.get(session["session_id"])
        if (clip is not None and clip.poll() is None) or self._active_native_frames(session["session_id"]):
            raise VideoWorkflowError(409, "請先在 X-AnyLabeling 儲存並關閉影片，再繼續。")
        self._reconcile_closed_native(directory, session)
        conflicts, invalid = self._native_sync_issues(session)
        if conflicts or invalid:
            frame_numbers = "、".join(str(index + 1) for index in sorted(set(conflicts + invalid)))
            raise VideoWorkflowError(409, f"第 {frame_numbers} 格有未解決的 X-AnyLabeling 標注，請同步後再繼續。")

    @staticmethod
    def _anchor_paths(directory: Path, index: int) -> tuple[Path, Path, Path, Path, Path]:
        frame_name = f"frame_{index:06d}.jpg"
        root = directory / "xany-anchors"
        stage = root / f"{index:06d}"
        image, sidecar = stage / frame_name, stage / Path(frame_name).with_suffix(".json")
        state, classes, work = stage / "baseline.json", stage / "classes.txt", stage / "work"
        if any(path.is_symlink() for path in (root, stage, image, sidecar, state, classes, work)):
            raise VideoWorkflowError(422, "無法安全讀取 X-AnyLabeling 影格工作區。")
        return image, sidecar, state, classes, work

    @staticmethod
    def _native_metadata(document: dict[str, Any]) -> str:
        # Tool-managed file fields and empty defaults can change when X-AnyLabeling serializes a sidecar.
        def has_value(value: Any) -> bool:
            return value is not None and value is not False and value not in ("", [], {})

        metadata = {key: value for key, value in document.items()
                    if key not in ("version", "imagePath", "imageData", "imageWidth", "imageHeight", "shapes")
                    and has_value(value)}
        attributes = []
        for shape in document.get("shapes", []):
            fields = {key: value for key, value in shape.items()
                      if key not in ("label", "points", "shape_type") and has_value(value)}
            if re.fullmatch(r"confidence=[0-9.]+", str(fields.get("description", ""))):
                fields.pop("description")
            if shape.get("shape_type") != "rectangle":
                fields.update(label=shape["label"], shape_type=shape.get("shape_type") or "polygon",
                              points=[[float(x), float(y)] for x, y in shape["points"]])
            attributes.append(fields)
        return sha256(json.dumps([metadata, attributes], sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()

    def _import_native_boxes(self, directory: Path, session: dict[str, Any], index: int, sidecar: Path, state: Path) -> bool:
        if not sidecar.is_file() or not state.is_file():
            return False
        dimensions = (session["width"], session["height"], session["labels"])
        checkpoint = self._xany_json(state)
        baseline = checkpoint.get("boxes")
        if not isinstance(baseline, list):
            raise VideoWorkflowError(422, "無法讀取上次同步的標注。")
        document = self._xany_json(sidecar)
        shapes = _frame_shapes(document.get("shapes"), *dimensions)
        external = _rectangle_boxes(shapes)
        external_metadata = self._native_metadata(document)
        baseline_metadata = checkpoint.get("metadata", external_metadata)
        if external == baseline and external_metadata == baseline_metadata:
            return False
        annotation = _process().load_annotation(directory, index) or {"shapes": []}
        current = _blocks(annotation["shapes"], *dimensions)
        current_metadata = self._native_metadata(annotation) if "metadata" in checkpoint else external_metadata
        same_as_tool = current == external and current_metadata == external_metadata
        if (current != baseline or current_metadata != baseline_metadata) and not same_as_tool:
            raise VideoWorkflowError(409, "此影格在 React 與 X-AnyLabeling 都有變更。請先將兩邊的框調整一致，再同步。")
        if not same_as_tool or index not in session["manual_frames"]:
            self._save_shapes(directory, session, index, document, shapes, native=True)
        _write_json(state, {"boxes": external, "metadata": external_metadata})
        return True

    def _sync_anchor(self, directory: Path, session: dict[str, Any], index: int) -> bool:
        pending = set(session.get("xany_anchor_sync_pending", session.get("xany_frames", [])))
        issues = session.setdefault("xany_anchor_issues", {})
        before = (sorted(pending), issues.copy())
        try:
            _, sidecar, state, _, _ = self._anchor_paths(directory, index)
            updated = self._import_native_boxes(directory, session, index, sidecar, state)
            issues.pop(str(index), None)
            if index not in self._active_native_frames(session["session_id"]):
                pending.discard(index)
            return updated
        except (OSError, VideoWorkflowError) as exc:
            pending.add(index)
            issues[str(index)] = exc.status if isinstance(exc, VideoWorkflowError) else 422
            if isinstance(exc, VideoWorkflowError):
                raise
            raise VideoWorkflowError(422, "無法寫回 X-AnyLabeling 標注。請確認檔案權限後再同步。") from exc
        finally:
            if before != (sorted(pending), issues):
                session["xany_anchor_sync_pending"] = sorted(pending)
                _write_json(directory / "session.json", session)

    def xany_frame(self, session_id: str, frame_index: Any, params: dict[str, Any]) -> dict[str, Any]:
        action = params.get("action")
        if action not in ("open", "sync"):
            raise VideoWorkflowError(400, "請選擇開啟 X-AnyLabeling 或同步標注。")
        with self._lock:
            directory, session = self._load(session_id)
            self._ensure_idle(session_id)
            index = self._index(frame_index, session)
            if action == "sync":
                updated = self._sync_anchor(directory, session, index)
                return {"updated": updated, "session": self._public(directory, session)}
            image, sidecar, state, classes, work = self._anchor_paths(directory, index)
            annotation = _process().load_annotation(directory, index) or {"shapes": []}
            dimensions = (session["width"], session["height"], session["labels"])
            current = _blocks(annotation["shapes"], *dimensions)
            current_metadata = self._native_metadata(annotation)
            checkpoint = self._xany_json(state) if state.is_file() else {}
            baseline = checkpoint.get("boxes", current)
            baseline_metadata = checkpoint.get("metadata", current_metadata)
            unmodified = not sidecar.is_file()
            if sidecar.is_file():
                try:
                    document = self._xany_json(sidecar)
                    external = _blocks(document.get("shapes"), *dimensions)
                    unmodified = external == baseline and self._native_metadata(document) == baseline_metadata
                except VideoWorkflowError:
                    # Reopening lets the user repair a staged sidecar without discarding the file.
                    pass
            result = {"updated": False, "session": self._public(directory, session)}

            if self._xany_executable is None:
                raise VideoWorkflowError(400, "請先安裝 X-AnyLabeling 桌面程式，並在工具設定選擇啟動程式。")
            clip = self._xany_clips.get(session_id)
            if clip is not None and clip.poll() is None:
                raise VideoWorkflowError(409, "整段影片已在 X-AnyLabeling 開啟。請在該視窗校正影格，或先關閉它。")
            exe = self._xany_executable()
            self._xany_processes = {key: proc for key, proc in self._xany_processes.items() if proc.poll() is None}
            process_key = (session_id, index)
            if process_key in self._xany_processes:
                return {**result, "opened": False}
            stage = image.parent
            try:
                stage.mkdir(parents=True, exist_ok=True)
                work.mkdir(exist_ok=True)
                if not image.is_file():
                    image.write_bytes(self._jpeg(directory, session, index))
                classes.write_text("\n".join(session["labels"]) + "\n", encoding="utf-8")
                if not checkpoint or (unmodified and (current != baseline or current_metadata != baseline_metadata)):
                    if annotation["shapes"] or sidecar.is_file():
                        _write_json(sidecar, {**annotation, "imagePath": image.name, "imageData": None,
                                              "imageWidth": session["width"], "imageHeight": session["height"]})
                    _write_json(state, {"boxes": current, "metadata": current_metadata})
                args = [*_wdac_safe_command(exe), *xany_annotation_args(str(image), str(stage), str(classes), str(work))]
                proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL, close_fds=True)
            except OSError as exc:
                raise VideoWorkflowError(422, "無法啟動 X-AnyLabeling。請確認工具路徑和影格工作區的權限。") from exc
            self._xany_processes[process_key] = proc
            session["xany_frames"] = sorted({*session.get("xany_frames", []), index})
            session["xany_anchor_sync_pending"] = sorted({*session.get("xany_anchor_sync_pending", session["xany_frames"]), index})
            _write_json(directory / "session.json", session)
            self._watch_native_exit(session_id, proc)
            return {"updated": False, "opened": True, "session": self._public(directory, session)}

    @staticmethod
    def _clip_path(directory: Path, key: str) -> Path:
        root = directory / "xany-clips"
        if not isinstance(key, str) or not _SESSION_ID.fullmatch(key):
            raise VideoWorkflowError(409, "無法讀取 X-AnyLabeling 片段工作區。")
        stage = root / key
        if any(path.is_symlink() for path in (root, stage, stage / "images", stage / "baselines", stage / "classes.txt", stage / "work")):
            raise VideoWorkflowError(409, "無法安全讀取 X-AnyLabeling 片段工作區。")
        return stage

    def _sync_clip(self, directory: Path, session: dict[str, Any]) -> dict[str, list[int]]:
        result: dict[str, list[int]] = {"synced_frames": [], "conflict_frames": [], "invalid_frames": []}
        if not session.get("xany_clip_key"):
            return result
        stage = self._clip_path(directory, session["xany_clip_key"])
        for index in session["xany_clip_frames"]:
            index = self._index(index, session)
            name = f"frame_{index:06d}.json"
            sidecar, state = stage / "images" / name, stage / "baselines" / name
            try:
                if sidecar.is_symlink() or state.is_symlink():
                    raise VideoWorkflowError(409, "不支援符號連結。")
                if self._import_native_boxes(directory, session, index, sidecar, state):
                    result["synced_frames"].append(index)
            except VideoWorkflowError as exc:
                if exc.status == 409 and not (sidecar.is_symlink() or state.is_symlink()):
                    result["conflict_frames"].append(index)
                else:
                    result["invalid_frames"].append(index)
            except OSError:
                result["invalid_frames"].append(index)
        return result

    def _sync_and_record_clip(self, directory: Path, session: dict[str, Any]) -> dict[str, list[int]]:
        try:
            result = self._sync_clip(directory, session)
        except VideoWorkflowError:
            result = {"synced_frames": [], "conflict_frames": [], "invalid_frames": session.get("xany_clip_frames", [])}
        issues = {key: result[key] for key in ("conflict_frames", "invalid_frames") if result[key]}
        process = self._xany_clips.get(session["session_id"])
        pending = bool(issues) or (process is not None and process.poll() is None)
        if issues != session.get("xany_clip_issues", {}) or pending != session.get("xany_clip_sync_pending"):
            session.update(xany_clip_issues=issues, xany_clip_sync_pending=pending)
            _write_json(directory / "session.json", session)
        return result

    @staticmethod
    def _seed_clip_frame(stage: Path, index: int, annotation: dict[str, Any], boxes: list[dict[str, Any]],
                         session: dict[str, Any]) -> None:
        image = f"frame_{index:06d}.jpg"
        sidecar = Path(image).with_suffix(".json")
        _write_json(stage / "images" / sidecar, {**annotation, "version": annotation.get("version", "6.0.0"),
                    "flags": annotation.get("flags", {}), "imagePath": image, "imageWidth": session["width"],
                    "imageHeight": session["height"], "imageData": None})
        _write_json(stage / "baselines" / sidecar, {"boxes": boxes, "metadata": VideoWorkflow._native_metadata(annotation)})

    def xany_clip(self, session_id: str, params: dict[str, Any]) -> dict[str, Any]:
        action = params.get("action")
        if action not in ("start", "open", "sync"):
            raise VideoWorkflowError(400, "請選擇開啟 X-AnyLabeling 或同步片段標注。")
        with self._lock:
            directory, session = self._load(session_id)
            self._ensure_idle(session_id)
            if action == "sync":
                result = self._sync_and_record_clip(directory, session)
                return {**result, "session": self._public(directory, session)}

            process = self._xany_clips.get(session_id)
            if process is not None and process.poll() is None:
                return {"opened": False, "session": self._public(directory, session)}
            if any(sid == session_id and proc.poll() is None for (sid, _), proc in self._xany_processes.items()):
                raise VideoWorkflowError(409, "請先在 X-AnyLabeling 儲存並關閉單格影像，再開啟整段結果。")
            task = _process().get_task_status(directory)
            finished = task.get("state") == "done"
            settings = session.get("react_tracking") if finished else None
            legacy_indexes = session.get("legacy_frame_indexes", []) if finished else []
            if settings:
                anchor = session["anchor_frame_idx"]
                key = settings["feature_cache_key"]
                indexes = range(max(0, anchor - settings["before_frames"]),
                                min(session["total_frames"], anchor + settings["after_frames"] + 1))
            elif legacy_indexes:
                key, indexes = session_id, legacy_indexes
            else:
                indexes = session.get("xany_starter_frames", [])
                if not indexes and action == "start":
                    total = session["total_frames"]
                    anchor, radius = total // 2, int(session["fps"])
                    indexes = list(range(max(0, anchor - radius), min(total, anchor + radius + 1)))
                    session["xany_starter_frames"] = indexes
                if not indexes:
                    raise VideoWorkflowError(409, "請先完成追蹤，再開啟整段結果。")
                key = session_id
            if self._xany_executable is None:
                raise VideoWorkflowError(400, "請先安裝 X-AnyLabeling 桌面程式，並在工具設定選擇啟動程式。")
            executable = self._xany_executable()
            stage = self._clip_path(directory, key)
            if session.get("xany_clip_key") != key:
                previous = self._sync_and_record_clip(directory, session)
                if previous["conflict_frames"] or previous["invalid_frames"]:
                    raise VideoWorkflowError(409, "上一段仍有未同步的標注。請先同步並檢查有衝突或無法讀取的影格。")
            dimensions = (session["width"], session["height"], session["labels"])
            try:
                if not stage.is_dir():
                    stage.parent.mkdir(exist_ok=True)
                    with tempfile.TemporaryDirectory(prefix=".clip-", dir=stage.parent) as scratch:
                        temporary = Path(scratch)
                        for subdirectory in ("images", "baselines", "work"):
                            (temporary / subdirectory).mkdir()
                        (temporary / "classes.txt").write_text("\n".join(session["labels"]) + "\n", encoding="utf-8")
                        for index in indexes:
                            filename = f"frame_{index:06d}.jpg"
                            annotation = _process().load_annotation(directory, index) or {"shapes": []}
                            boxes = _blocks(annotation["shapes"], *dimensions)
                            (temporary / "images" / filename).write_bytes(self._jpeg(directory, session, index))
                            self._seed_clip_frame(temporary, index, annotation, boxes, session)
                        temporary.rename(stage)
                else:
                    previous = self._sync_and_record_clip(directory, session)
                    preserved = {*previous["conflict_frames"], *previous["invalid_frames"]}
                    for index in indexes:
                        if index in preserved:
                            continue
                        annotation = _process().load_annotation(directory, index) or {"shapes": []}
                        boxes = _blocks(annotation["shapes"], *dimensions)
                        self._seed_clip_frame(stage, index, annotation, boxes, session)
                session.update(xany_clip_key=key, xany_clip_frames=list(indexes))
                _write_json(directory / "session.json", session)
                target = stage / "images"
                args = [*_wdac_safe_command(executable), *xany_annotation_args(str(target), str(target),
                                                                             str(stage / "classes.txt"), str(stage / "work"))]
                self._xany_clips = {sid: proc for sid, proc in self._xany_clips.items() if proc.poll() is None}
                process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                           stderr=subprocess.DEVNULL, close_fds=True)
                self._xany_clips[session_id] = process
                session["xany_clip_sync_pending"] = True
                _write_json(directory / "session.json", session)
                self._watch_native_exit(session_id, process)
            except OSError as exc:
                raise VideoWorkflowError(422, "無法啟動 X-AnyLabeling。請確認工具路徑、工作區權限和剩餘空間。") from exc
            if task.pop("native_error", None):
                _write_json(directory / "task.json", task)
            return {"opened": True, "session": self._public(directory, session)}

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
                if settings.get("open_xany_on_completion"):
                    task = _process().get_task_status(directory)
                    if task.get("state") == "done":
                        try:
                            self.xany_clip(session["session_id"], {"action": "open"})
                        except (VideoWorkflowError, ExternalToolWorkflowError) as exc:
                            _write_json(directory / "task.json", {**task, "native_error": exc.message})
                        except Exception:
                            _LOG.exception("Could not open the finished video clip in X-AnyLabeling")
                            _write_json(directory / "task.json", {**task, "native_error": "無法自動開啟 X-AnyLabeling。請在校正面板重試。"})

    def propagate(self, session_id: str, params: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            directory, session = self._load(session_id)
            self._ensure_idle(session_id)
            if self._tracking:
                raise VideoWorkflowError(409, "另一部影片仍在追蹤。請等候完成後再開始。")
            self._source(session)
            self._require_native_synced(directory, session)
            index = self._index(params.get("anchor_frame"), session)
            if index not in session["manual_frames"]:
                raise VideoWorkflowError(409, "請先儲存此影格的人工框選，再用它開始追蹤。")
            annotation = _process().load_annotation(directory, index) or {}
            if not _blocks(annotation.get("shapes", []), session["width"], session["height"], session["labels"]):
                raise VideoWorkflowError(409, "基準影格至少需要一個已儲存的矩形框。")
            if params.get("reuse_tracking") is True:
                last = session.get("react_tracking") or session.get("legacy_tracking")
                if not last:
                    raise VideoWorkflowError(409, "此影片還沒有可沿用的追蹤設定。")
                params = {**last, "open_xany_on_completion": params.get("open_xany_on_completion", last.get("open_xany_on_completion"))}
            before, after = _tracking_range(params, session["fps"])
            if not min(index, before) and not min(session["total_frames"] - 1 - index, after):
                raise VideoWorkflowError(400, "選定的追蹤方向沒有其他影格。請調整範圍。")
            engine = params.get("engine", "optical-flow")
            if engine not in ("optical-flow", "dino-optical-flow"):
                raise VideoWorkflowError(400, "請選擇光流或 DINOv2 輔助光流。")
            settings = {"engine": engine, "before_frames": before, "after_frames": after,
                        "protected_frames": session["manual_frames"], "feature_cache_key": uuid4().hex,
                        "open_xany_on_completion": params.get("open_xany_on_completion") is True}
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
            self._require_native_synced(directory, session)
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
