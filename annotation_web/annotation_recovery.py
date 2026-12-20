"""Bounded, app-private history and crash drafts for the image editor."""
from __future__ import annotations

from contextlib import closing, contextmanager
from datetime import datetime, timezone
import hashlib
import json
import re
import sqlite3
from uuid import uuid4
import zlib

from .service import AnnotationService, ServiceError

_HISTORY_LIMIT = 20
_MAX_BYTES = 10 * 1024 * 1024


def _snapshot(document: dict) -> bytes:
    # Only editable fields belong here. In particular never copy imageData,
    # absolute paths, a session token or a folder grant into the journal.
    shapes = document.get("shapes")
    flags = document.get("flags", {})
    if (not isinstance(shapes, list) or len(shapes) > 10000 or
            any(not isinstance(s, dict) for s in shapes) or not isinstance(flags, dict)):
        raise ServiceError(422, "無法辨識要備份的標註。")
    try:
        return json.dumps({"flags": flags, "shapes": shapes}, ensure_ascii=False,
                          sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (ValueError, TypeError, RecursionError) as exc:
        raise ServiceError(422, "無法備份不完整的標註。") from exc


class AnnotationRecovery:
    def __init__(self, service: AnnotationService):
        self.service = service
        self.path = service.data_dir / "annotation-recovery-v1.sqlite"

    @contextmanager
    def _db(self):
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            if any(self.path.with_name(self.path.name + suffix).is_symlink()
                   for suffix in ("", "-journal", "-wal", "-shm")):
                raise ServiceError(403, "無法安全存取本機版本紀錄。")
            with closing(sqlite3.connect(self.path, timeout=3)) as db, db:
                db.row_factory = sqlite3.Row
                db.execute("""CREATE TABLE IF NOT EXISTS records(
                    image TEXT NOT NULL, id TEXT NOT NULL, draft INTEGER NOT NULL,
                    created TEXT NOT NULL, base TEXT NOT NULL, count INTEGER NOT NULL,
                    digest TEXT NOT NULL, payload BLOB NOT NULL,
                    PRIMARY KEY(image,draft,id))""")
                yield db
        except (OSError, sqlite3.Error) as exc:
            raise ServiceError(507, "無法存取本機標註備份，請檢查磁碟空間與權限。") from exc

    def _scope(self, manifest: str, item: str, expected: str | None) -> tuple[str, str]:
        if not expected:
            raise ServiceError(428, "請先載入影像版本。")
        path = self.service._editor_path(*self.service._raw_item(manifest, item))
        _, revision, image, base = self.service._editor_versions(manifest, item, path)
        if revision != expected:
            raise ServiceError(409, "影像或標註已在外部變更，請先比對內容。")
        return image, base

    @staticmethod
    def _insert(db, image, base, document, data, *, writer=None):
        if len(data) > _MAX_BYTES:
            raise ServiceError(413, "標註超過本機版本紀錄的 10 MiB 上限。")
        digest = hashlib.sha256(data).hexdigest()
        if not writer:
            latest = db.execute("SELECT digest FROM records WHERE image=? AND draft=0 ORDER BY rowid DESC LIMIT 1",
                                (image,)).fetchone()
            if latest and latest["digest"] == digest:
                return
        db.execute("INSERT OR REPLACE INTO records VALUES (?,?,?,?,?,?,?,?)",
                   (image, writer or uuid4().hex, int(bool(writer)), datetime.now(timezone.utc).isoformat(),
                    base, len(document["shapes"]), digest, zlib.compress(data, 1)))
        if not writer:
            db.execute("""DELETE FROM records WHERE rowid IN (
                          SELECT rowid FROM records WHERE image=? AND draft=0
                          ORDER BY rowid DESC LIMIT -1 OFFSET ?)""", (image, _HISTORY_LIMIT))

    def archive(self, image: str, base: str, previous: dict, submitted: dict) -> None:
        # Commit the previous version before replacing the sidecar. A failed
        # rename may leave a redundant entry, never an unprotected overwrite.
        data = _snapshot(previous)
        if data != _snapshot(submitted):
            with self._db() as db:
                self._insert(db, image, base, previous, data)

    def saved(self, image: str, submitted: dict) -> None:
        # Do not report a failed save for a successful rename. A surviving
        # draft is harmless, and a newer edit must never be cleared here.
        if self.path.exists():
            try:
                with self._db() as db:
                    db.execute("DELETE FROM records WHERE image=? AND draft=1 AND digest=?",
                               (image, hashlib.sha256(_snapshot(submitted)).hexdigest()))
            except ServiceError:
                pass

    def read(self, manifest: str, item: str, expected: str | None, record: str | None) -> dict:
        with self.service._annotation_lock:
            image, base = self._scope(manifest, item, expected)
            if record is None and not self.path.exists():
                return {"records": []}
            with self._db() as db:
                if record is None:
                    rows = db.execute("""SELECT id, draft, count, created, base FROM records
                                      WHERE image=? ORDER BY draft DESC, rowid DESC""", (image,))
                    return {"records": [{"id": r["id"], "draft": bool(r["draft"]), "count": r["count"],
                                         "created": r["created"], "changed": r["base"] != base} for r in rows]}
                row = db.execute("SELECT payload, digest FROM records WHERE image=? AND id=?", (image, record)).fetchone()
                if row is None:
                    raise ServiceError(404, "找不到選取的版本，請重新開啟歷史版本。")
                try:
                    decoder = zlib.decompressobj()
                    raw = decoder.decompress(row["payload"], _MAX_BYTES + 1)
                    if not decoder.eof or len(raw) > _MAX_BYTES or hashlib.sha256(raw).hexdigest() != row["digest"]:
                        raise ValueError()
                    return {"annotation": json.loads(raw)}
                except (ValueError, zlib.error, RecursionError) as exc:
                    raise ServiceError(422, "這份紀錄已損壞，未更改目前標註。") from exc

    def update(self, manifest: str, item: str, expected: str | None, action: str, writer: str, body: dict) -> dict:
        if not re.fullmatch(r"[a-f0-9]{32}", writer):
            raise ServiceError(400, "草稿識別碼無效。")
        with self.service._annotation_lock:
            image, base = self._scope(manifest, item, expected)
            with self._db() as db:
                if action == "discard":
                    result = db.execute("DELETE FROM records WHERE image=? AND draft=1 AND id=? AND created=?",
                                        (image, writer, body.get("created")))
                    if not result.rowcount:
                        raise ServiceError(409, "草稿已變更，請重新確認。")
                elif action == "draft":
                    self._insert(db, image, base, body, _snapshot(body), writer=writer)
                else:
                    raise ServiceError(400, "草稿操作無效。")
            return {"saved": True}
