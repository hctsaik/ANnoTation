"""Restore a selected Streamlit 008 video workspace into React app data."""

from dataclasses import dataclass
from hashlib import sha256
import json
import math
from pathlib import Path
import re
from typing import Any

from PIL import Image

from .legacy_paths import old_absolute_root, rebased_legacy_path
from .service import AnnotationService, ServiceError
from .video_workflow import MAX_TRACKING_SECONDS, VIDEO_SUFFIXES, _revision


_FRAME = re.compile(r"frame_([0-9]{6,10})\.json")
_MAX_RECORD = 2_000_000


@dataclass
class LegacyVideo:
    key: str
    revision: str
    media: Path
    metadata: dict[str, Any]
    annotations: dict[int, tuple[dict[str, Any], str]]
    cached_frames: dict[int, tuple[Path, list[int]]]

    def public(self, *, already_imported: bool = False) -> dict[str, Any]:
        return {"session_id": self.key, "name": self.media.name, "status": self.metadata["status"],
                "frame_count": len(self.annotations), "already_imported": already_imported,
                "anchor_frame": self.metadata["anchor_frame"]}


def _directory(value: Any) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise ServiceError(400, "請選擇舊版工作區與原始影片資料夾。")
    directory = Path(value).expanduser().resolve(strict=True)
    if not directory.is_dir():
        raise ServiceError(400, "請選擇有效的舊版工作區與原始影片資料夾。")
    return directory


def _record(path: Path, digest, *, optional: bool = False) -> tuple[dict, int]:
    if optional and not path.exists() and not path.is_symlink():
        return {}, 0
    if path.is_symlink() or not path.is_file():
        raise ServiceError(422, "舊版工作紀錄必須是一般檔案。")
    stamp = _revision(path)
    with path.open("rb") as source:
        data = source.read(_MAX_RECORD + 1)
    if _revision(path) != stamp or path.is_symlink():
        raise ServiceError(409, "舊版工作紀錄在讀取期間已變更，請重新檢查。")
    if len(data) > _MAX_RECORD:
        raise ServiceError(422, "舊版工作紀錄過大。")
    document = json.loads(data)
    if not isinstance(document, dict):
        raise ServiceError(422, "無法辨識舊版工作紀錄格式。")
    digest.update(json.dumps([path.parent.name, path.name, sha256(data).hexdigest(), stamp[-1]]).encode())
    return document, stamp[-1]


def _media_path(value: Any, source_root: Path) -> Path:
    if not isinstance(value, str) or not value.strip() or "://" in value:
        raise ServiceError(400, "請指定核准資料夾內的原始影片。")
    path = (source_root / Path(value.strip()).expanduser()).resolve(strict=True)
    if not path.is_relative_to(source_root) or not path.is_file() or path.suffix.lower() not in VIDEO_SUFFIXES:
        raise ServiceError(400, "影片必須位於核准的原始影片資料夾內，且格式須受支援。")
    return path


def _saved_frames(directory: Path, digest) -> dict[int, tuple[dict, int]]:
    if directory.is_symlink():
        raise ServiceError(422, "舊版影格紀錄資料夾不可為符號連結。")
    if not directory.is_dir():
        return {}
    frames = {}
    for path in sorted(directory.glob("frame_*.json")):
        match = _FRAME.fullmatch(path.name)
        if match is None:
            continue
        index = int(match[1])
        document, modified = _record(path, digest)
        shapes = document.get("shapes")
        if (index in frames or not isinstance(shapes, list) or any(
            not isinstance(shape, dict) or not isinstance(shape.get("label"), str) for shape in shapes
        )):
            raise ServiceError(422, "舊版工作區含有重複或無效的影格標注。")
        frames[index] = document, modified
    return frames


def _cached_frames(workspace: Path, indexes: dict, dimensions: tuple[int, int], digest) -> dict[int, tuple[Path, list[int]]]:
    directory = workspace / "frames"
    if directory.is_symlink():
        raise ServiceError(422, "舊版影格資料夾不可為符號連結。")
    frames = {}
    for index in sorted(indexes):
        path = directory / f"frame_{index:06d}.jpg"
        if path.is_symlink():
            raise ServiceError(422, "舊版影格不可為符號連結。")
        if not path.is_file():
            continue
        stamp = _revision(path)
        with Image.open(path) as image:
            if image.format != "JPEG" or image.size != dimensions:
                raise ServiceError(422, "舊版影格與原始影片的尺寸或格式不一致。")
            image.verify()
        if _revision(path) != stamp:
            raise ServiceError(409, "舊版影格已變更，請重新檢查。")
        digest.update(json.dumps([path.name, stamp]).encode())
        frames[index] = path, stamp
    return frames


def _tracking_range(session: dict) -> list[float] | None:
    if not session:
        return None
    span = session.get("time_range_sec")
    if (not isinstance(span, list) or len(span) != 2 or any(type(value) not in (int, float) for value in span)
            or not -MAX_TRACKING_SECONDS <= span[0] <= 0 <= span[1] <= MAX_TRACKING_SECONDS):
        raise ServiceError(422, "舊版追蹤時間範圍無效。")
    return [-span[0], span[1]]


def _load(service: AnnotationService, params: dict) -> LegacyVideo:
    try:
        workspace, source_root = (_directory(params.get(key)) for key in ("workspace_path", "source_root"))
        workbench = service.video.root.resolve()
        if workspace.is_relative_to(workbench) or workbench.is_relative_to(workspace):
            raise ServiceError(400, "請選擇獨立的舊版 008 工作區。")
        digest = sha256(json.dumps([str(workspace), str(source_root)]).encode())
        session, _ = _record(workspace / "session.json", digest, optional=True)
        task, _ = _record(workspace / "task.json", digest, optional=True)
        if task.get("state") == "running":
            raise ServiceError(409, "請等舊版追蹤完成，或關閉舊版工作後再匯入。")
        if session and not {"session_id", "video_path", "fps", "width", "height", "anchor_frame_idx", "anchor_bboxes"} <= session.keys():
            raise ServiceError(422, "所選資料夾的 session.json 不是舊版 008 工作區。")
        span = _tracking_range(session)
        former = old_absolute_root(params.get("former_media_root"))
        recorded = session.get("video_path")
        rebased = rebased_legacy_path(recorded, former, source_root)
        video = _media_path(params.get("video_path") or (str(rebased) if rebased is not None else recorded), source_root)
        signature = _revision(video)
        digest.update(json.dumps([str(video), signature]).encode())
        media = service.run_video_action("_video_metadata", video, signature, [], "")
        dimensions = (media["width"], media["height"])
        if session and ((session["width"], session["height"]) != dimensions or type(session["fps"]) not in (int, float)
                        or not math.isclose(session["fps"], media["fps"], rel_tol=0.001)):
            raise ServiceError(409, "原始影片的尺寸或影格率與舊版工作區不符。")

        tracked = _saved_frames(workspace / "annotations", digest)
        manual = _saved_frames(workspace / "anchor_labels", digest)
        anchor = session.get("anchor_frame_idx") if session else max(manual, key=lambda index: manual[index][1], default=None)
        if anchor is not None and (type(anchor) is not int or not 0 <= anchor < media["total_frames"]):
            raise ServiceError(422, "舊版基準影格超出原始影片範圍。")
        if any(index >= media["total_frames"] for index in {*manual, *tracked}):
            raise ServiceError(422, "舊版標注影格超出原始影片範圍。")
        frames = {index: (document, "manual" if index == anchor else "tracking") for index, (document, _) in tracked.items()}
        for index, (document, modified) in manual.items():
            if index not in tracked or modified > tracked[index][1]:
                frames[index] = document, "manual"
        if anchor is not None and anchor not in frames and session.get("anchor_bboxes"):
            frames[anchor] = {"shapes": [
                {"label": box["label"], "shape_type": "rectangle", "points": [[box["x1"], box["y1"]], [box["x2"], box["y2"]]]}
                for box in session["anchor_bboxes"]
            ]}, "manual"
        if not frames:
            raise ServiceError(422, "這個舊版工作區沒有已儲存的基準框或影格標注。")
        if anchor is None:
            anchor = min(frames)
        cached = _cached_frames(workspace, frames, dimensions, digest)
        revision = digest.hexdigest()
        key = revision[:32]
        labels = session.get("labels", [])
        if not isinstance(labels, list) or any(not isinstance(label, str) or not label.strip() or len(label) > 128
                                               or not label.isprintable() for label in labels):
            raise ServiceError(422, "舊版工作區的類別清單無效。")
        metadata = {"snapshot_id": key, "source_module": "008", "status": "已標記" if tracked else "基準影格已標記",
                    "name": video.name, "anchor_frame": anchor, "fps": media["fps"], "total_frames": media["total_frames"],
                    "width": media["width"], "height": media["height"], "tracking_range_seconds": span,
                    "labels": labels, "source_revision": signature}
        return LegacyVideo(key, revision, video, metadata, frames, cached)
    except (OSError, RuntimeError, ValueError, TypeError, KeyError, OverflowError, Image.DecompressionBombError) as exc:
        raise ServiceError(422, "無法讀取舊版 008 工作區或原始影片。") from exc


def preview(service: AnnotationService, params: dict) -> dict:
    source = _load(service, params)
    imported = (service.video.root / source.key / "session.json").is_file()
    return {"revision": source.revision, "sessions": [source.public(already_imported=imported)]}


def apply_import(service: AnnotationService, params: dict) -> dict:
    source = _load(service, params)
    if params.get("revision") != source.revision or params.get("session_ids") != [source.key]:
        raise ServiceError(409, "舊版工作區或原始影片已變更，請重新檢查。")
    with service.video._lock:
        exists = (service.video.root / source.key / "session.json").is_file()
        session = service.run_video_action(
            "import_legacy_session", source.media, source.key, source.annotations, source.metadata, source.cached_frames,
        )
    row = {**source.public(), "video_id": session["session_id"]}
    return {"imported": [] if exists else [row], "already_imported": [row] if exists else []}
