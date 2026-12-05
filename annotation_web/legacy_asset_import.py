"""Read the legacy module 009 asset and annotation database as an isolated snapshot."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from dataclasses import dataclass, replace
from pathlib import Path

from .legacy_paths import old_absolute_root, rebased_legacy_path
from .legacy_sqlite_snapshot import open_legacy_snapshot
from .service import ServiceError


_SCHEMA = {
    "video_assets": {"id", "file_path", "asset_type", "file_hash", "fps", "total_frames", "display_name"},
    "annotation_sessions": {"id", "asset_id", "status", "xany_project_dir", "last_summary", "last_updated", "synced_at"},
    "frame_annotations": {"session_id", "frame_idx", "annotation_json", "confidence_avg", "source", "created_at", "updated_at"},
}
_IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".bmp", ".tiff", ".webp"}


@dataclass(frozen=True)
class LegacyAssetFrame:
    index: int
    annotation_json: str
    confidence_avg: float | None
    source: str | None
    created_at: str | None
    updated_at: str | None


@dataclass(frozen=True)
class LegacyAssetSession:
    session_id: int
    asset_id: int
    path: Path | None
    kind: str
    name: str
    status: str
    frame_count: int
    total_frames: int | None
    fps: float | None
    synced_at: str | None
    updated_at: str | None
    summary_json: str | None
    file_hash: str | None
    project_dir: Path | None
    issue: str | None
    frames: tuple[LegacyAssetFrame, ...] = ()


@dataclass(frozen=True)
class LegacyAssetSnapshot:
    revision: str
    sessions: tuple[LegacyAssetSession, ...]

    def public(self) -> dict:
        return {
            "revision": self.revision,
            "sessions": [
                {
                    "session_id": row.session_id, "asset_id": row.asset_id, "kind": row.kind,
                    "name": row.name, "status": row.status, "frame_count": row.frame_count,
                    "total_frames": row.total_frames, "fps": row.fps, "synced_at": row.synced_at,
                    "updated_at": row.updated_at, "issue": row.issue,
                }
                for row in self.sessions
            ],
        }


def _signature(path: Path) -> tuple[int, int, int, int, int]:
    info = path.stat(follow_symlinks=False)
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _select_source(value: object, roots: tuple[Path, ...], *, directory: bool) -> Path | None:
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        return None
    for root in roots:
        try:
            path = Path(value).expanduser()
            candidate = (path if path.is_absolute() else root / path).resolve(strict=True)
            if candidate.is_relative_to(root) and (candidate.is_dir() if directory else candidate.is_file()):
                return candidate
        except (OSError, RuntimeError, ValueError):
            continue
    return None


def _source_state(path: Path, kind: str) -> list:
    if kind == "video":
        return [str(path), _signature(path)]
    entries = [
        [file.name, _signature(file)] for file in sorted(path.iterdir())
        if file.suffix.lower() in _IMAGE_SUFFIXES and not file.is_symlink() and file.is_file()
    ]
    return [str(path), _signature(path), entries]


def _load_frames(connection: sqlite3.Connection, session_id: int) -> tuple[LegacyAssetFrame, ...]:
    rows = connection.execute(
        """SELECT frame_idx, annotation_json, confidence_avg, source, created_at, updated_at
           FROM frame_annotations WHERE session_id = ? ORDER BY frame_idx""", (session_id,),
    )
    frames = []
    for row in rows:
        if type(row["frame_idx"]) is not int or row["frame_idx"] < 0 or not isinstance(row["annotation_json"], str):
            raise ServiceError(400, "舊版資料庫包含無法識別的影格紀錄。")
        frames.append(LegacyAssetFrame(*row))
    return tuple(frames)


def load_legacy_assets(
    database_path: object, source_root: object, *,
    session_ids: list[int] | None = None, expected_revision: str | None = None,
    former_media_root: object = None, former_workspace_root: object = None,
) -> LegacyAssetSnapshot:
    if not all(isinstance(path, str) and path.strip() and "\0" not in path for path in (database_path, source_root)):
        raise ServiceError(400, "請選擇舊版資產資料庫及原始素材根資料夾。")
    if session_ids is not None and (
        not isinstance(session_ids, list) or not session_ids
        or any(type(identifier) is not int or not 0 < identifier < 2**63 for identifier in session_ids)
        or len(set(session_ids)) != len(session_ids)
        or not isinstance(expected_revision, str)
    ):
        raise ServiceError(400, "請先預覽舊版資料庫，並選擇有效的工作區。")
    old_media = old_absolute_root(former_media_root)
    old_workspace = old_absolute_root(former_workspace_root)
    try:
        database = Path(database_path).expanduser().resolve(strict=True)
        root = Path(source_root).expanduser().resolve(strict=True)
        legacy_root = database if database.is_dir() else database.parent
        if database.is_dir():
            at_root = database / "annotation.sqlite"
            database = at_root if at_root.is_file() else database / "db" / "annotation.sqlite"
        if not root.is_dir() or not database.is_file() or database.is_symlink():
            raise ServiceError(400, "請選擇有效的舊版資產資料庫及素材資料夾。")
        with open_legacy_snapshot(database) as (connection, database_digest):
            digest = hashlib.sha256(database_digest)
            for table, required in _SCHEMA.items():
                schema = connection.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
                if (not schema or not (schema["sql"] or "").lstrip().upper().startswith("CREATE TABLE")
                        or not required <= {row["name"] for row in connection.execute(f"PRAGMA table_info({table})")}):
                    raise ServiceError(400, "選擇的檔案不是舊版 009 資產資料庫。")
            rows = connection.execute(
                """SELECT v.id AS asset_id, v.file_path, v.asset_type, v.file_hash, v.fps, v.total_frames,
                          v.display_name, s.id AS session_id, s.status, s.xany_project_dir,
                          s.last_summary, s.last_updated, s.synced_at,
                          (SELECT COUNT(*) FROM frame_annotations f WHERE f.session_id = s.id) AS frame_count
                   FROM annotation_sessions s JOIN video_assets v ON v.id = s.asset_id
                   ORDER BY s.id"""
            )
            digest.update(json.dumps([str(root), str(old_media), str(old_workspace)]).encode())
            sessions = []
            for row in rows:
                kind = {"video": "video", "image_dir": "image"}.get(row["asset_type"])
                media = rebased_legacy_path(row["file_path"], old_media, root)
                project = rebased_legacy_path(row["xany_project_dir"], old_workspace, legacy_root)
                media_path = str(media) if media is not None else row["file_path"]
                project_path = str(project) if project is not None else row["xany_project_dir"]
                path = _select_source(media_path, (root,), directory=kind == "image") if kind else None
                project_dir = _select_source(project_path, (legacy_root, root), directory=True)
                issue = None if path else "找不到來源，或來源不在選定的素材資料夾內。"
                safe_name = path.name if path else "無法存取的舊版資產"
                display = row["display_name"]
                name = display.replace("\\", "/").rsplit("/", 1)[-1].strip() if isinstance(display, str) else ""
                digest.update(json.dumps(
                    _source_state(path, kind) if path else None, ensure_ascii=True,
                ).encode())
                digest.update(os.fsencode(project_dir) if project_dir else b"")
                sessions.append(LegacyAssetSession(
                    row["session_id"], row["asset_id"], path, kind or "unknown", (name or safe_name)[:255],
                    row["status"] or "未標記", row["frame_count"], row["total_frames"], row["fps"],
                    row["synced_at"], row["last_updated"], row["last_summary"], row["file_hash"],
                    project_dir, issue,
                ))
            revision = digest.hexdigest()
            if session_ids is not None:
                if revision != expected_revision:
                    raise ServiceError(409, "舊版資料庫或素材已變更，請重新預覽。")
                by_id = {row.session_id: row for row in sessions}
                if any(identifier not in by_id or by_id[identifier].issue for identifier in session_ids):
                    raise ServiceError(400, "選取的工作區無法載入，請檢查原始素材資料夾。")
                sessions = [
                    replace(by_id[identifier], frames=_load_frames(connection, identifier))
                    for identifier in session_ids
                ]
            return LegacyAssetSnapshot(revision, tuple(sessions))
    except (OSError, RuntimeError, ValueError, sqlite3.Error) as exc:
        raise ServiceError(400, "無法讀取舊版資產資料庫及原始素材。") from exc
