"""Adopt explicitly selected legacy/standalone manifest records without writing to the source."""

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePath, PurePosixPath, PureWindowsPath
import re
import shutil
import sqlite3
import tempfile
from typing import Any

from annotation_runtime import _manifest_db as manifest_db
from annotation_runtime._config_base import atomic_write, manifest_key

from .legacy_paths import old_absolute_root, rebased_legacy_path
from .legacy_sqlite_snapshot import open_legacy_snapshot
from .service import AnnotationService, IMAGE_EXTENSIONS, ServiceError


_COLUMNS = {
    "manifests": {"manifest_id", "name", "source_type", "source_config", "created_at"},
    "items": {"item_id", "manifest_id", "payload"},
    "exports": {"export_id", "manifest_id", "format", "output_path", "item_count", "created_at"},
}
_HOST_CORE_COLUMNS = {
    "dataset_manifests": {"id", "manifest_id", "name", "source_type", "source_config", "schema_version",
                          "item_count", "status", "created_at", "updated_at"},
    "manifest_items": {"id", "manifest_id", "item_id", "file_path", "width", "height", "file_hash", "metadata", "created_at"},
    "annotation_exports": {"id", "run_id", "manifest_id", "export_format", "export_path", "item_count", "schema_version", "created_at"},
}
_HOST_HISTORY_COLUMNS = {
    "annotation_results": {"id", "run_id", "manifest_id", "item_id", "annotation_json", "label", "confidence", "source", "annotator", "created_at", "updated_at"},
    "annotation_snapshots": {"id", "manifest_id", "item_id", "trigger", "model_path", "annotator_id", "created_at", "label_json"},
    "sync_queue": {"id", "manifest_id", "item_id", "remote_id", "payload_json", "status", "attempts", "last_error", "created_at", "synced_at"},
}
_HOST_PROFILE = "nativeapp-host-v1"
_MAX_MANIFESTS = 1_000
_MAX_ROWS = 100_000
_MAX_CLASSIFICATION_BYTES = 16 * 1024**2


@dataclass
class SelectedSource:
    database: Path
    image_root: Path
    config: Path | None
    export_root: Path | None
    former_media_root: PurePath | None


@dataclass
class ManifestImport:
    manifest_id: str
    target_id: str
    name: str
    source_type: str
    created_at: str
    source_config: dict[str, Any]
    items: list[dict[str, Any]]
    classifications: dict[str, str]
    exports: list[dict[str, Any]]
    excluded: Counter
    review_count: int
    host_history: dict[str, Any] | None = None
    fallback_annotations: dict[str, dict[str, Any]] = field(default_factory=dict)
    rebase_annotations: dict[str, str] = field(default_factory=dict)
    source_signatures: dict[Path, tuple[int, int, int, int] | None] = field(default_factory=dict)

    @property
    def working_copy(self) -> bool:
        return bool(self.fallback_annotations or self.rebase_annotations)

    def public(self, imported_ids: set[str]) -> dict[str, Any]:
        return {
            "manifest_id": self.manifest_id, "name": self.name,
            "source_type": self.source_type, "created_at": self.created_at,
            "item_count": len(self.items) + sum(self.excluded.values()),
            "importable_items": len(self.items), "excluded_items": sum(self.excluded.values()),
            "excluded_by_reason": dict(self.excluded), "classification_count": sum(bool(label) for label in self.classifications.values()),
            "review_count": self.review_count, "export_count": len(self.exports),
            "already_imported": self.target_id in imported_ids,
            "database_annotation_count": len(self.fallback_annotations),
            **({"legacy_history_counts": {key: len(self.host_history[key]) for key in _HOST_HISTORY_COLUMNS},
                "working_copy": self.working_copy} if self.host_history else {}),
        }


def _input_path(value: Any, label: str, *, directory: bool, optional: bool = False) -> Path | None:
    if optional and value in (None, ""):
        return None
    if not isinstance(value, str) or not value.strip():
        raise ServiceError(400, f"請指定{label}。")
    try:
        result = Path(value.strip()).expanduser().resolve(strict=True)
        if result.is_dir() if directory else result.is_file():
            return result
    except (OSError, RuntimeError, ValueError):
        pass
    raise ServiceError(400, f"無法存取{label}。")


def _source(service: AnnotationService, params: dict) -> SelectedSource:
    database = _input_path(params.get("database_path"), "舊版資料庫", directory=False)
    root = _input_path(params.get("image_root"), "影像根資料夾", directory=True)
    config = _input_path(params.get("config_directory"), "舊版設定資料夾", directory=True, optional=True)
    export_root = _input_path(params.get("export_root"), "舊版匯出根資料夾", directory=True, optional=True)
    if config is None and database.parent.name == "db":
        candidate = database.parent.parent / "config"
        if candidate.is_dir() and not candidate.is_symlink():
            config = candidate
    if database == service.db_path.resolve() or config == (service.data_dir / "config").resolve():
        raise ServiceError(400, "請選擇獨立的舊版資料庫與設定資料夾。")
    return SelectedSource(database, root, config, export_root, old_absolute_root(params.get("former_media_root")))


def _identities(path: Path, *keys: str) -> str:
    digest = hashlib.sha256(json.dumps([os.path.normcase(str(path)), *keys]).encode("utf-8"))
    return digest.hexdigest()[:32]


def _source_stamp(path: Path) -> tuple[int, int, int, int]:
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def _has_columns(connection: sqlite3.Connection, required: dict[str, set[str]]) -> bool:
    return all(columns.issubset({row[1] for row in connection.execute(f"PRAGMA table_info({table})")})
               for table, columns in required.items())


def _read_profile(connection: sqlite3.Connection) -> str:
    app_id = connection.execute("PRAGMA application_id").fetchone()[0]
    version = connection.execute("PRAGMA user_version").fetchone()[0]
    if app_id == manifest_db.APPLICATION_ID and version == manifest_db.VERSION and _has_columns(connection, _COLUMNS):
        return "annotation-v1"
    if app_id == 0 and version == 0:
        if _has_columns(connection, _COLUMNS):
            return "matching-sqlite-v1"
        if _has_columns(connection, _HOST_CORE_COLUMNS):
            return _HOST_PROFILE
    raise ServiceError(422, "這個 SQLite 資料庫的資料集結構或應用程式版本不受支援。")


def _load_classification_file(config: Path | None, name: str) -> dict[str, str] | None:
    if config is None:
        return None
    path = config / name
    try:
        if path.is_symlink() or path.stat().st_size > _MAX_CLASSIFICATION_BYTES:
            raise ValueError
        saved = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(saved, dict) or any(
            not isinstance(label, str) or len(label) > 4096 for label in saved.values()
        ):
            raise ValueError
        return saved
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        raise ServiceError(422, "無法安全讀取舊版分類設定。") from exc


def _absolute_path(value: str, root: Path) -> Path | None:
    if not value or "://" in value or (os.name != "nt" and PureWindowsPath(value).drive):
        return None
    try:
        path = Path(value).expanduser()
        return (root / path).resolve()
    except (OSError, RuntimeError, ValueError):
        return None


def _timestamp(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError
    date = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if date.tzinfo is None:
        date = date.replace(tzinfo=timezone.utc)
    return date.astimezone(timezone.utc).isoformat()


def _bounded(connection: sqlite3.Connection, table: str, limit: int, columns: set[str] | None = None) -> list[dict]:
    selection = ", ".join(sorted(columns or _COLUMNS[table]))
    rows = connection.execute(f"SELECT {selection} FROM {table} ORDER BY rowid LIMIT ?", (limit + 1,)).fetchall()
    if len(rows) > limit:
        raise ServiceError(422, "舊版資料庫超出目前可匯入的資料量。")
    return [dict(row) for row in rows]


def _read_host_tables(connection: sqlite3.Connection) -> tuple[list[dict], list[dict], list[dict], dict[str, dict]]:
    manifests = _bounded(connection, "dataset_manifests", _MAX_MANIFESTS, _HOST_CORE_COLUMNS["dataset_manifests"])
    items = _bounded(connection, "manifest_items", _MAX_ROWS, _HOST_CORE_COLUMNS["manifest_items"])
    exports = _bounded(connection, "annotation_exports", _MAX_ROWS, _HOST_CORE_COLUMNS["annotation_exports"])
    history = {manifest["manifest_id"]: {"manifest": manifest, **{
        key: [] for key in (*_HOST_HISTORY_COLUMNS, "annotation_exports", "manifest_items")
    }} for manifest in manifests}
    for row in items:
        if row["manifest_id"] in history:
            history[row["manifest_id"]]["manifest_items"].append(row)
    tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    for table, columns in _HOST_HISTORY_COLUMNS.items():
        if table not in tables:
            continue
        if not _has_columns(connection, {table: columns}):
            raise ServiceError(422, "舊版 NativeApp 的標注歷史資料表格式不受支援。")
        for row in _bounded(connection, table, _MAX_ROWS, columns):
            if row["manifest_id"] in history:
                history[row["manifest_id"]][table].append(row)
    for row in exports:
        if row["manifest_id"] in history:
            history[row["manifest_id"]]["annotation_exports"].append(row)
    return manifests, items, [
        {"manifest_id": row["manifest_id"], "export_id": str(row["id"]), "format": row["export_format"],
         "output_path": row["export_path"], "item_count": row["item_count"] or 0, "created_at": row["created_at"]}
        for row in exports if isinstance(row["export_format"], str) and row["export_format"]
    ], history


def _host_results(history: dict | None) -> tuple[dict[str, str], dict[str, dict]]:
    labels = {}
    annotations = {}
    if history is None:
        return labels, annotations
    rows = sorted(history["annotation_results"], key=lambda row: (row["updated_at"] or row["created_at"] or "", row["id"]),
                  reverse=True)
    for row in rows:
        item = row["item_id"]
        if isinstance(row["label"], str):
            labels.setdefault(item, row["label"])
        if item in annotations:
            continue
        try:
            document = json.loads(row["annotation_json"])
        except (TypeError, ValueError):
            continue
        if isinstance(document, dict) and isinstance(document.get("shapes"), list) and all(
            isinstance(shape, dict) and isinstance(shape.get("label", ""), str) for shape in document["shapes"]
        ):
            annotations[item] = document
    return labels, annotations


def _read_portable_annotation(path: Path) -> dict | None:
    try:
        if path.stat().st_size > _MAX_CLASSIFICATION_BYTES:
            return None
        document = json.loads(path.read_text(encoding="utf-8"))
        return document if isinstance(document, dict) else None
    except (OSError, ValueError):
        return None


def _stored_image(document: dict) -> Any:
    info = document.get("info")
    return document.get("imagePath") or (info.get("name") if isinstance(info, dict) else None)


def _matches_former_image(stored: str, original: str) -> bool:
    windows = PureWindowsPath(original)
    parsed = windows if windows.is_absolute() else PurePosixPath(original)
    return parsed.is_absolute() and type(parsed)(stored) == parsed


def _prepare_manifest(
    row: dict, item_rows: list[dict], export_rows: list[dict], source: SelectedSource, by_path: dict[str, str],
    old_prefix_counts: Counter, revision, host_history: dict | None = None,
) -> ManifestImport:
    old_id = row["manifest_id"]
    if not isinstance(old_id, str) or not old_id or len(old_id) > 128:
        raise ValueError
    previous_config = json.loads(row["source_config"])
    if not isinstance(previous_config, dict) or not isinstance(row["name"], str) or not isinstance(row["source_type"], str):
        raise ValueError
    target_id = _identities(source.database, old_id)
    source_config = {
        "folder_path": str(source.image_root), "legacy_manifest_id": old_id,
        "legacy_source_type": row["source_type"],
    }
    classes = previous_config.get("classes")
    if isinstance(classes, list) and all(isinstance(label, str) for label in classes):
        source_config["classes"] = classes
    previous_classes = _load_classification_file(
        source.config, f"module_012_classifications_{manifest_key(old_id)}.json",
    )
    # Older module 012 used the first 12 ID characters as its config filename.
    old_prefix = old_id[:12]
    if (
        previous_classes is None
        and old_prefix_counts[old_prefix] == 1
        and re.fullmatch(r"[a-zA-Z0-9_-]+", old_prefix)
    ):
        previous_classes = _load_classification_file(source.config, f"module_012_classifications_{old_prefix}.json")
    if previous_classes is None:
        previous_classes = {}
    plan = ManifestImport(
        manifest_id=old_id, target_id=target_id, name=row["name"], source_type=row["source_type"],
        created_at=_timestamp(row["created_at"]), source_config=source_config, items=[],
        classifications={}, exports=[], excluded=Counter(), review_count=0, host_history=host_history,
    )
    database_labels, database_annotations = _host_results(host_history)
    for item in item_rows:
        payload = item if host_history is not None else json.loads(item["payload"])
        item_id = item["item_id"]
        if not isinstance(payload, dict) or not isinstance(item_id, str) or payload.get("item_id") != item_id:
            raise ValueError
        raw = payload.get("file_path")
        path = rebased_legacy_path(raw, source.former_media_root, source.image_root)
        if path is None and isinstance(raw, str):
            path = _absolute_path(raw, source.image_root)
        if path is None or path.suffix.lower() not in IMAGE_EXTENSIONS:
            plan.excluded["unsupported_path"] += 1
            continue
        review = path.with_name(path.name + ".review.json")
        annotation = path.with_suffix(".json")
        if any(not file.resolve().is_relative_to(source.image_root) for file in (path, annotation, review)):
            plan.excluded["outside_root"] += 1
            continue
        if not path.is_file():
            plan.excluded["missing_file"] += 1
            continue
        target_item_id = _identities(source.database, old_id, item_id)
        record = {"item_id": target_item_id, "file_path": str(path)}
        label = previous_classes.get(item_id, by_path.get(raw, by_path.get(str(path))))
        has_annotation = annotation.is_file()
        document = _read_portable_annotation(annotation) if has_annotation and (host_history is not None or label is None) else {}
        stored = _stored_image(document) if document is not None else None
        active_path = isinstance(stored, str) and _absolute_path(stored, annotation.parent) == path
        for key in ("width", "height"):
            if type(payload.get(key)) is int and payload[key] > 0:
                record[key] = payload[key]
        if host_history is not None:
            record["legacy_item_id"] = item_id
            if isinstance(payload.get("file_hash"), str):
                record["file_hash"] = payload["file_hash"]
            metadata = json.loads(payload["metadata"] or "{}")
            if isinstance(metadata, dict):
                record["metadata"] = metadata
            if not has_annotation and item_id in database_annotations:
                plan.fallback_annotations[target_item_id] = database_annotations[item_id]
            if isinstance(stored, str) and not active_path and isinstance(raw, str) and _matches_former_image(stored, raw):
                plan.rebase_annotations[target_item_id] = raw
        plan.items.append(record)
        if label is None and document is not None:
            flags = document.get("flags")
            portable_label = flags.get("classification") if isinstance(flags, dict) else None
            if isinstance(portable_label, str) and (not stored or active_path or target_item_id in plan.rebase_annotations):
                label = portable_label
            else:
                label = database_labels.get(item_id)
        if label is not None:
            plan.classifications[target_item_id] = label
        plan.review_count += int(review.is_file())
        timestamps = {file: _source_stamp(file) if file.is_file() else None for file in (path, annotation, review)}
        if host_history is not None:
            plan.source_signatures.update(timestamps)
        revision.update(json.dumps([record, *timestamps.values()]).encode("utf-8"))

    for export in export_rows:
        if not isinstance(export["export_id"], str) or not isinstance(export["format"], str):
            raise ValueError
        root = source.export_root or source.image_root
        raw = export["output_path"]
        path = _absolute_path(raw, root) if isinstance(raw, str) else None
        plan.exports.append({
            "export_id": _identities(source.database, old_id, export["export_id"]),
            "format": export["format"],
            "output_path": str(path) if path is not None and path.is_relative_to(root) else "",
            "item_count": max(0, int(export["item_count"])),
            "created_at": _timestamp(export["created_at"]),
        })
    revision.update(json.dumps([
        old_id, plan.name, plan.created_at, source_config, plan.excluded, plan.classifications, plan.exports,
    ], sort_keys=True).encode("utf-8"))
    return plan


def _read_plan(source: SelectedSource) -> tuple[str, str, list[ManifestImport]]:
    revision = hashlib.sha256(json.dumps([
        str(source.database), str(source.image_root), str(source.config), str(source.export_root), str(source.former_media_root),
    ]).encode("utf-8"))
    try:
        with open_legacy_snapshot(source.database) as (db, database_digest):
            profile = _read_profile(db)
            revision.update(database_digest)
            revision.update(profile.encode("utf-8"))
            history = {}
            if profile == _HOST_PROFILE:
                manifests, incoming_items, incoming_exports, history = _read_host_tables(db)
            else:
                manifests = _bounded(db, "manifests", _MAX_MANIFESTS)
                incoming_items = _bounded(db, "items", _MAX_ROWS)
                incoming_exports = _bounded(db, "exports", _MAX_ROWS)
            items: dict[str, list[dict]] = defaultdict(list)
            for row in incoming_items:
                items[row["manifest_id"]].append(row)
            exports: dict[str, list[dict]] = defaultdict(list)
            for row in incoming_exports:
                exports[row["manifest_id"]].append(row)
        by_path = _load_classification_file(source.config, "module_012_classifications_by_path.json") or {}
        old_prefix_counts = Counter(row["manifest_id"][:12] for row in manifests if isinstance(row["manifest_id"], str))
        records = [
            _prepare_manifest(
                row, items[row["manifest_id"]], exports[row["manifest_id"]], source, by_path, old_prefix_counts, revision,
                history.get(row["manifest_id"]),
            )
            for row in manifests
        ]
    except (OSError, RuntimeError, ValueError, TypeError, OverflowError, sqlite3.Error) as exc:
        raise ServiceError(422, "無法安全讀取這個舊版資料庫或關聯檔案。") from exc
    records.sort(key=lambda record: record.created_at, reverse=True)
    return profile, revision.hexdigest(), records


def preview(service: AnnotationService, params: dict) -> dict:
    source = _source(service, params)
    profile, revision, records = _read_plan(source)
    imported_ids = {manifest["manifest_id"] for manifest in manifest_db.list_manifests(service.db_path)}
    return {
        "profile": profile, "revision": revision,
        "database_path": str(source.database), "image_root": str(source.image_root),
        "config_directory": str(source.config) if source.config else None,
        "export_root": str(source.export_root) if source.export_root else None,
        "manifests": [manifest.public(imported_ids) for manifest in records],
    }


def _working_paths(record: ManifestImport, root: Path) -> dict[str, Path]:
    names = Counter(Path(item["file_path"]).with_suffix(".json") for item in record.items)
    paths = {}
    for item in record.items:
        source = Path(item["file_path"])
        relative = source.relative_to(root)
        if names[source.with_suffix(".json")] > 1:
            relative = Path("legacy-item-" + item["item_id"]) / relative
        paths[item["item_id"]] = relative
    return paths


def _assert_source_unchanged(path: Path, record: ManifestImport, root: Path) -> None:
    signature = _source_stamp(path) if path.is_file() else None
    if signature != record.source_signatures[path] or not path.resolve().is_relative_to(root):
        raise ServiceError(409, "舊版影像或標注在匯入時已變更。請重新預覽。")


def _write_working_copy(record: ManifestImport, source_root: Path, target_root: Path, locations: dict[str, Path]) -> None:
    for item in record.items:
        image = Path(item["file_path"])
        annotation = image.with_suffix(".json")
        review = image.with_name(image.name + ".review.json")
        target = target_root / locations[item["item_id"]]
        target.parent.mkdir(parents=True, exist_ok=True)
        for source, destination in ((image, target), (annotation, target.with_suffix(".json")),
                                    (review, target.with_name(target.name + ".review.json"))):
            _assert_source_unchanged(source, record, source_root)
            if record.source_signatures[source] is not None:
                shutil.copy2(source, destination)
                _assert_source_unchanged(source, record, source_root)
        fallback = record.fallback_annotations.get(item["item_id"])
        if fallback is not None:
            payload = {**fallback, "imagePath": target.name, "imageData": None}
            for field, key in (("imageWidth", "width"), ("imageHeight", "height")):
                if key in item:
                    payload[field] = item[key]
            atomic_write(target.with_suffix(".json"), json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
        elif record.source_signatures[annotation] is not None:
            _normalize_working_sidecar(target.with_suffix(".json"), image, record.rebase_annotations.get(item["item_id"]))


def _normalize_working_sidecar(sidecar: Path, source: Path, former_image: str | None) -> None:
    # Preserve the original bytes. A working copy's path may need rebasing from the old app's absolute path.
    document = _read_portable_annotation(sidecar)
    if document is None:
        return
    stored = _stored_image(document)
    if (isinstance(stored, str) and stored != source.name
            and (_absolute_path(stored, source.parent) == source or (former_image and _matches_former_image(stored, former_image)))):
        atomic_write(sidecar, json.dumps({**document, "imagePath": source.name}, ensure_ascii=False, indent=2) + "\n")


def _host_snapshot(service: AnnotationService, record: ManifestImport, source: SelectedSource, revision: str) -> tuple[dict, list[dict]]:
    root = service.data_dir / "legacy-nativeapp-manifests"
    destination = root / f"{record.target_id}-{revision[:16]}"
    if root.is_symlink() or destination.is_symlink():
        raise ServiceError(409, "無法安全儲存舊版 NativeApp 紀錄。")
    root.mkdir(parents=True, exist_ok=True)
    locations = _working_paths(record, source.image_root) if record.working_copy else {}
    if not destination.exists():
        with tempfile.TemporaryDirectory(prefix=".import-", dir=root) as temporary:
            staging = Path(temporary) / "archive"
            staging.mkdir()
            history = {**(record.host_history or {}), "imported_items": {
                item["legacy_item_id"]: item["item_id"] for item in record.items
            }}
            atomic_write(staging / "history.json", json.dumps(history, ensure_ascii=False, indent=2) + "\n")
            if locations:
                _write_working_copy(record, source.image_root, staging / "images", locations)
            staging.rename(destination)
    elif not (destination / "history.json").is_file() or (locations and not (destination / "images").is_dir()):
        raise ServiceError(409, "舊版 NativeApp 匯入副本資料不完整。請重新預覽。")
    config = {**record.source_config, "legacy_history_path": str(destination / "history.json")}
    if not locations:
        return config, record.items
    images = destination / "images"
    config.update(folder_path=str(images))
    items = [{**item, "file_path": str(images / locations[item["item_id"]])} for item in record.items]
    return config, items


def apply_import(service: AnnotationService, params: dict) -> dict:
    source = _source(service, params)
    profile, revision, records = _read_plan(source)
    if params.get("revision") != revision:
        raise ServiceError(409, "匯入來源已變更。請重新預覽後確認。")
    selected_ids = params.get("manifest_ids")
    if not isinstance(selected_ids, list) or not selected_ids or not all(isinstance(key, str) for key in selected_ids):
        raise ServiceError(400, "請選擇至少一筆舊版資料集。")
    ids = set(selected_ids)
    selected = [record for record in records if record.manifest_id in ids]
    if len(selected) != len(ids) or any(not record.items for record in selected):
        raise ServiceError(400, "部分資料集沒有可從核准位置匯入的影像。")
    result = {"imported": [], "already_imported": []}
    try:
        with service._annotation_lock, manifest_db._connect(service.db_path) as db:
            db.execute("BEGIN IMMEDIATE")
            cfg = service._process("012")._cfg
            for record in selected:
                existing = db.execute(
                    "SELECT m.name, (SELECT COUNT(*) FROM items i WHERE i.manifest_id=m.manifest_id) "
                    "FROM manifests m WHERE m.manifest_id=?",
                    (record.target_id,),
                ).fetchone()
                if existing is not None:
                    result["already_imported"].append({
                        "manifest_id": record.target_id, "name": existing[0], "item_count": existing[1],
                    })
                    continue
                config, items = record.source_config, record.items
                if profile == _HOST_PROFILE:
                    config, items = _host_snapshot(service, record, source, revision)
                db.execute("INSERT INTO manifests VALUES (?,?,?,?,?)", (
                    record.target_id, record.name, "folder", json.dumps(config), record.created_at,
                ))
                db.executemany("INSERT INTO items VALUES (?,?,?)", [
                    (item["item_id"], record.target_id, json.dumps(item, ensure_ascii=False)) for item in items
                ])
                db.executemany("INSERT INTO exports VALUES (?,?,?,?,?,?)", [
                    (export["export_id"], record.target_id, export["format"], export["output_path"],
                     export["item_count"], export["created_at"]) for export in record.exports
                ])
                if record.classifications:
                    cfg.save_classifications(record.target_id, record.classifications)
                result["imported"].append({
                    "manifest_id": record.target_id, "name": record.name, "item_count": len(record.items),
                })
    except (OSError, ValueError, sqlite3.Error) as exc:
        raise ServiceError(500, "無法寫入 React 資料集。") from exc
    return result
