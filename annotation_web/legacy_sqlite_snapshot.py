"""Open a private read-only snapshot of a legacy SQLite database and its WAL."""

from collections.abc import Iterator
from contextlib import closing, contextmanager
import hashlib
import os
from pathlib import Path
import sqlite3
import stat
import tempfile

from .service import ServiceError


_MAX_COPY_BYTES = 2 * 1024**3


def _database_state(files: list[Path]) -> dict[Path, tuple[int, int, int, int, int]]:
    entries = {}
    for path in files:
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode):
            raise ServiceError(400, "舊版資料庫及 WAL 必須是一般檔案。")
        entries[path] = info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns
    return entries


def _copy_sources(database: Path, destination: Path) -> bytes:
    journal = database.with_name(f"{database.name}-journal")
    wal = database.with_name(f"{database.name}-wal")
    originals = [database, wal]
    if journal.exists() or journal.is_symlink():
        raise ServiceError(409, "舊版 SQLite 正在更新。請關閉舊版後重新預覽。")
    before = _database_state(originals)
    if database not in before or sum(signature[2] for signature in before.values()) > _MAX_COPY_BYTES:
        raise ServiceError(400, "找不到舊版資料庫，或資料庫與 WAL 超過 2 GiB。")
    digest = hashlib.sha256()
    for source in before:
        target = destination if source == database else destination.with_name(f"{destination.name}-wal")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            source_fd = os.open(source, flags)
        except FileNotFoundError as exc:
            raise ServiceError(409, "舊版資料庫在複製時已變更。請重新預覽。") from exc
        with os.fdopen(source_fd, "rb") as stream, target.open("xb") as output:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or (info.st_dev, info.st_ino) != before[source][:2]:
                raise ServiceError(409, "舊版資料庫在複製時已變更。請重新預覽。")
            digest.update(b"database" if source == database else b"wal")
            digest.update(before[source][2].to_bytes(8, "big"))
            remaining = before[source][2]
            while remaining:
                data = stream.read(min(remaining, 1024 * 1024))
                if not data:
                    raise ServiceError(409, "舊版資料庫在複製時已變更。請重新預覽。")
                output.write(data)
                digest.update(data)
                remaining -= len(data)
    after = _database_state(originals)
    if before != after or journal.exists() or journal.is_symlink():
        raise ServiceError(409, "舊版資料庫在複製時已變更。請關閉舊版後重試。")
    return digest.digest()


@contextmanager
def open_legacy_snapshot(database: Path) -> Iterator[tuple[sqlite3.Connection, bytes]]:
    """Copy the database and WAL without opening the original SQLite files."""
    with tempfile.TemporaryDirectory(prefix="annotation-legacy-sqlite-") as temporary:
        copy = Path(temporary) / "legacy.sqlite"
        digest = _copy_sources(database, copy)
        with closing(sqlite3.connect(copy.as_uri() + "?mode=ro", uri=True)) as connection:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA query_only = ON")
            connection.execute("PRAGMA trusted_schema = OFF")
            yield connection, digest
