"""Local annotation snapshots. Never store image bytes or client-provided file paths."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
import zlib
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from annotation_runtime import _manifest_db as manifests
from . import quality_checks
from .service import ServiceError


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def split_for(relative, digest):
    for part in Path(relative).parts[:-1]:
        if part.lower() in {"train", "val", "test", "valid", "validation"}:
            return "val" if part.lower().startswith("val") else part.lower()
    # Stable across insertions and renames. Identical images stay together.
    bucket = int(digest[:8], 16) % 10
    return "train" if bucket < 8 else "val" if bucket == 8 else "test"


def inspect_item(service, manifest, item, root):
    iid = item["item_id"]
    src = service._quality_source(manifest, item)
    path = src["path"]
    relative = path.relative_to(root).as_posix()
    sha = service._prediction_file_digest(path)
    if not sha or service._image_revision(manifest["manifest_id"], iid, sha) != src["image_revision"]:
        raise ServiceError(409, "檢查期間影像已變更。")
    annotation = {**src["annotation"], "imageData": None, "imagePath": path.name}
    shapes = annotation["shapes"]
    problems, boxes, unsupported = quality_checks.geometry(shapes, src["size"])
    warnings = [p["message"] for p in problems]
    if len(boxes) <= 1000:
        warnings += [p["message"] for p in quality_checks.overlaps(boxes)]
    else:
        warnings.append("矩形超過 1,000 個，未檢查重疊")
    if any(shapes[i].get("shape_type") != "mask" for i in unsupported):
        warnings.append("含未支援幾何檢查的圖形")
    labels = Counter(s.get("label", "").strip() for s in shapes)
    if "" in labels:
        warnings.append("有物件缺少類別")
    if not shapes and not src["classification"] and src["work_state"] not in ("negative", "excluded"):
        warnings.append("未標註或尚未確認為正常")
    if src["work_state"] in ("needs_review", "excluded"):
        warnings.append("待確認" if src["work_state"] == "needs_review" else "已排除，不列入訓練")
    raw = encode(annotation).encode()
    info = dict(locked=any(s.get("locked") or (s.get("flags") or {}).get("locked") for s in shapes), id=iid, name=relative, sha256=sha, split=split_for(relative, sha),
                annotation_hash=hashlib.sha256(raw).hexdigest(), labels=dict(labels), count=len(shapes),
                classification=src["classification"], state=src["work_state"],
                work_revision=src["work_revision"], warnings=list(dict.fromkeys(warnings)))
    return info, raw


def scan(service, manifest, root, store=None):
    mid = manifest["manifest_id"]
    groups, sidecars, rows = {}, {}, []
    for item in manifests.get_manifest_items(service.db_path, mid):
        try:
            info, raw = inspect_item(service, manifest, item, root)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, ServiceError) as exc:
            if store is not None or isinstance(exc, ServiceError) and exc.status in (403, 409):
                if isinstance(exc, ServiceError):
                    raise
                raise ServiceError(422, "無法完整讀取資料集，未建立版本。") from exc
            rows.append(dict(id=item["item_id"], name=Path(item["file_path"]).name,
                             warnings=["無法讀取影像或標註"], count=0, labels={}, split="unknown"))
            continue
        if store is not None:
            db, version = store
            db.execute("INSERT OR IGNORE INTO documents VALUES (?,?)",
                       (info["annotation_hash"], zlib.compress(raw)))
            db.execute("INSERT INTO members VALUES (?,?,?)", (version, info["id"], info["annotation_hash"]))
        groups.setdefault(info["sha256"], []).append(info)
        sidecars.setdefault(str(Path(info["name"]).with_suffix(".json")).casefold(), []).append(info)
        rows.append(info)
    for group in groups.values():
        if len(group) > 1:
            message = "跨分組重複影像" if len({r["split"] for r in group}) > 1 else "相同影像重複出現"
            for row in group:
                row["warnings"].append(message)
    for group in sidecars.values():
        if len(group) > 1:
            for row in group:
                row["warnings"].append("多張影像共用同一標註檔")
    return rows


def handle(service, mid, action, body):
    manifest = service._manifest(mid)
    cfg = manifest.get("source_config") or {}
    if manifest.get("source_type") != "folder" or not cfg.get("folder_path") or cfg.get("lv_handoff"):
        raise ServiceError(422, "版本管理僅適用於本機資料夾，請回原資料集操作。")
    service._require_open_iwisc_task(manifest)
    if service.folder_grant_resolver is not None and not service._folder_grant(manifest):
        raise ServiceError(403, "請先授權原資料夾。")
    root = Path(cfg["folder_path"]).resolve()
    if action == "check":
        return {"rows": scan(service, manifest, root)}
    try:
        with closing(sqlite3.connect(service.data_dir / "annotation-versions-v1.sqlite", timeout=10)) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS versions(id TEXT PRIMARY KEY, mid TEXT, summary TEXT, report BLOB);
                CREATE INDEX IF NOT EXISTS versions_mid ON versions(mid);
                CREATE TABLE IF NOT EXISTS members(version TEXT,iid TEXT,digest TEXT,PRIMARY KEY(version,iid));
                CREATE TABLE IF NOT EXISTS documents(digest TEXT PRIMARY KEY, body BLOB);
            """)
            if action == "list":
                return {"versions": [json.loads(r[0]) for r in db.execute(
                    "SELECT summary FROM versions WHERE mid=? ORDER BY rowid DESC", (mid,))]}
            if action == "create":
                name, model = body.get("name"), body.get("model", "")
                if not isinstance(name, str) or not 0 < len(name.strip()) <= 80 or not isinstance(model, str) or len(model) > 160:
                    raise ServiceError(400, "請輸入版本名稱與有效的模型備註。")
                vid = uuid.uuid4().hex
                with service._annotation_lock:
                    db.execute("BEGIN IMMEDIATE")
                    rows = scan(service, manifest, root, (db, vid))
                    summary = dict(id=vid, name=name.strip(), model=model.strip(), created=datetime.now(timezone.utc).isoformat(),
                                   images=len(rows), objects=sum(r["count"] for r in rows))
                    db.execute("INSERT INTO versions VALUES (?,?,?,?)",
                               (vid, mid, encode(summary), zlib.compress(encode(rows).encode())))
                return {"version": summary, "rows": rows}
            vid = body.get("version")
            if not isinstance(vid, str):
                raise ServiceError(400, "請選擇版本。")
            record = db.execute("SELECT report FROM versions WHERE mid=? AND id=?", (mid, vid)).fetchone()
            if not record:
                raise ServiceError(404, "此資料集沒有指定版本。")
            rows = json.loads(zlib.decompress(record[0]))
            if action == "report":
                return {"rows": rows}
            iid = body.get("item")
            row = next((r for r in rows if r["id"] == iid), None)
            if not row or action not in ("document", "restore"):
                raise ServiceError(400, "此版本沒有指定影像或操作。")
            data = db.execute("SELECT body FROM documents JOIN members USING(digest) WHERE version=? AND iid=?",
                              (vid, iid)).fetchone()
            if not data:
                raise ServiceError(409, "版本資料不完整。")
            annotation = json.loads(zlib.decompress(data[0]))
            with service._annotation_lock:
                _, item = service._raw_item(mid, iid)
                service._editor_path(manifest, item)
                current = service.item_detail(mid, iid)
                if current["image_revision"] != service._image_revision(mid, iid, row["sha256"]):
                    raise ServiceError(409, "原圖與快照不符，無法比對或還原。")
                if action == "document":
                    return {"annotation": annotation}
                if row.get("locked") or any(s.get("locked") or (s.get("flags") or {}).get("locked")
                                           for s in current["annotation"]["shapes"]):
                    raise ServiceError(409, "含鎖定物件，無法還原。")
                if any("共用同一標註檔" in w for w in row["warnings"]):
                    raise ServiceError(409, "多張影像共用同一標註檔，無法還原。")
                if body.get("expected_work_revision") != current["work_revision"] or not current["work_revision"]:
                    raise ServiceError(409, "標註或審核狀態已變更，請重新比對。")
                if (current.get("annotation_read_only_reason") or current["item"].get("work_state") in
                        ("excluded", "verified", "negative") or current["item"].get("review_status") == "approved"):
                    raise ServiceError(409, "請先解除唯讀、排除或已確認狀態。")
                # Restore only the annotation layer. Keep live image metadata and independent review records.
                return service.save_reviewed_annotation(mid, iid, {**current["annotation"], "shapes": annotation["shapes"],
                    "flags": annotation.get("flags", {})}, current["revision"], current["work_revision"])
    except sqlite3.Error as exc:
        raise ServiceError(500, "無法存取版本資料庫。請檢查可用空間。") from exc
