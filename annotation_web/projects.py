"""Local project membership and work queue. Image bytes stay with their owner."""
from __future__ import annotations

import base64
import binascii
import io
import json
import re
import shutil
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from PIL import Image
from annotation_runtime import _manifest_db as db
from .service import ServiceError


class Projects:
    def __init__(self, service):
        self.service = service

    @contextmanager
    def database(self):
        path = self.service.data_dir / "projects-v1.sqlite"
        if path.is_symlink():
            raise ServiceError(409, "專案儲存位置異常。")
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            con = sqlite3.connect(path, timeout=5)
            try:
                con.row_factory = sqlite3.Row
                con.executescript("""
                    CREATE TABLE IF NOT EXISTS projects (
                        id TEXT PRIMARY KEY, name TEXT NOT NULL, labels TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS members (
                        manifest TEXT PRIMARY KEY, project TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS tasks (
                        id TEXT PRIMARY KEY, manifest TEXT NOT NULL, item TEXT NOT NULL,
                        image_version TEXT NOT NULL, origin TEXT NOT NULL, note TEXT NOT NULL,
                        done INTEGER NOT NULL DEFAULT 0, updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        UNIQUE(manifest,item,origin));
                """)
                with con:
                    yield con
            finally:
                con.close()
        except sqlite3.Error as exc:
            raise ServiceError(409, "無法存取專案，請檢查本機儲存空間。") from exc

    @staticmethod
    def _text(value, limit=128):
        if not isinstance(value, str) or not value.strip() or len(value) > limit or "\0" in value:
            raise ServiceError(400, "請檢查專案名稱、類別或待辦內容。")
        return value.strip()

    def summary(self):
        with self.database() as con:
            projects = [dict(row) for row in con.execute("SELECT * FROM projects ORDER BY rowid DESC")]
            for p in projects:
                p["labels"] = json.loads(p["labels"])
            members = dict(con.execute("SELECT manifest, project FROM members"))
        return {"projects": projects, "members": members}

    def board(self, project):
        if not isinstance(project, str):
            raise ServiceError(400, "請選擇專案。")
        with self.database() as con:
            ids = [r[0] for r in con.execute("SELECT manifest FROM members WHERE project=?", (project,))]
            tasks = [dict(r) for r in con.execute("""
                SELECT t.* FROM tasks t JOIN members m ON t.manifest=m.manifest
                WHERE m.project=? ORDER BY t.done,t.updated DESC,t.rowid DESC""", (project,))]
        sources = []
        for mid in ids:
            try:
                manifest = self.service._manifest(mid)
                config = manifest.get("source_config") or {}
                source = "LV" if config.get("lv_handoff") else "CV Image Viewer" if config.get("cv_preview") else "Annotation"
                rows = db.get_manifest_items(self.service.db_path, mid)
                entry = dict(manifest=mid, name=manifest["name"], origin=source, total=len(rows), rows=[])
                if self.service.folder_access(manifest) == "renew":
                    entry["unavailable"] = "需重新授權"
                else:
                    self.service._verify_lv_images(manifest, verify_bytes=True)
                    for item in rows:
                        name = Path(item["file_path"]).name
                        try:
                            path = self.service._local_item_path(manifest, item)
                            doc = self.service._read_annotation_source(path)
                            shapes = doc.get("shapes", [])
                            review = self.service._review_data(str(path), annotation=doc)
                            state = review.get("work_state")
                            kind = ("修正" if review.get("review_status") == "rejected" else
                                    "完成" if state in ("verified", "negative", "excluded") or review.get("review_status") == "approved" else
                                    "複查" if shapes or state == "needs_review" else "標註")
                        except (ServiceError, OSError, ValueError):
                            kind = "檔案異常"
                        entry["rows"].append(dict(item=item["item_id"], name=name, kind=kind))
            except (ServiceError, OSError, ValueError):
                entry = dict(manifest=mid, name="來源無法使用", origin="", total=0, rows=[], unavailable="請重新連結資料集")
            sources.append(entry)
        return {"sources": sources, "tasks": tasks}

    def _version(self, mid, iid):
        manifest, item = self.service._raw_item(mid, iid)
        path = self.service._editor_path(manifest, item)
        return self.service._item_revisions(mid, iid, path)[0]

    def update(self, body):
        action = body.get("action")
        mid = self._text(body.get("manifest"))
        manifest = self.service._manifest(mid)
        with self.database() as con:
            con.execute("BEGIN IMMEDIATE")
            row = con.execute("SELECT project FROM members WHERE manifest=?", (mid,)).fetchone()
            pid = row[0] if row else None
            if action == "attach":
                target = self._text(body.get("project"))
                if not con.execute("SELECT 1 FROM projects WHERE id=?", (target,)).fetchone():
                    raise ServiceError(404, "專案不存在。")
                if pid and pid != target:
                    raise ServiceError(409, "資料集已在其他專案，請先從原專案解除連結。")
                con.execute("INSERT OR IGNORE INTO members VALUES(?,?)", (mid, target))
                return {"project": target}
            if action == "detach":
                if not pid or body.get("project") != pid:
                    raise ServiceError(409, "專案已變更，請重新整理。")
                con.execute("DELETE FROM members WHERE manifest=?", (mid,))
                return {"project": pid}
            if action not in ("create", "task", "complete", "open", "edit"):
                raise ServiceError(400, "不支援此專案操作。")
            if action == "create" and pid:
                raise ServiceError(409, "資料集已加入其他專案，請重新整理。")
            if action in ("task", "create") and not pid:
                pid = uuid4().hex
                name = self._text(body.get("name") or manifest["name"][:128])
                con.execute("INSERT INTO projects VALUES(?,?,?)", (pid, name, "[]"))
                con.execute("INSERT INTO members VALUES(?,?)", (mid, pid))
            if not pid or body.get("project", pid) != pid:
                raise ServiceError(409, "請先將資料集加入專案。")
            if action in ("create", "edit"):
                labels = body.get("labels", [])
                if not isinstance(labels, list) or len(labels) > 500:
                    raise ServiceError(400, "專案最多支援 500 個共用類別。")
                names = list(dict.fromkeys(self._text(label, 255) for label in labels))
                con.execute("UPDATE projects SET name=?,labels=? WHERE id=?",
                            (self._text(body.get("name")), json.dumps(names), pid))
                return {"project": pid}
            iid = self._text(body.get("item"))
            version = self._version(mid, iid)
            if action == "task":
                origin = body.get("origin")
                if origin not in ("Annotation", "LV", "Segmentation", "CV Image Viewer"):
                    raise ServiceError(400, "待辦來源無效。")
                if body.get("image_version") != version:
                    raise ServiceError(409, "原圖已變更，請重新載入。")
                note = self._text(body.get("note"), 500)
                con.execute("""INSERT INTO tasks(id, manifest, item, image_version, origin, note)
                    VALUES(?,?,?,?,?,?) ON CONFLICT(manifest,item,origin) DO UPDATE SET
                    note=excluded.note,done=0,image_version=excluded.image_version,updated=CURRENT_TIMESTAMP""",
                    (uuid4().hex, mid, iid, version, origin, note))
            else:
                tid = self._text(body.get("id"))
                saved = con.execute("SELECT image_version FROM tasks WHERE id=? AND manifest=? AND item=?",
                                    (tid, mid, iid)).fetchone()
                if not saved or saved[0] != version:
                    raise ServiceError(409, "原圖已更換，請先核對此待辦。")
                if action == "complete":
                    if type(body.get("done")) is not bool:
                        raise ServiceError(400, "待辦狀態無效。")
                    con.execute("UPDATE tasks SET done=?,updated=CURRENT_TIMESTAMP WHERE id=?", (body["done"], tid))
            return {"project": pid}

    def viewer_copy(self, body):
        # Explicitly pinned previews are a local working copy. Never accept a
        # caller-provided file path or substitute the reduced pixels for originals.
        pid = self._text(body.get("project"))
        task = self._text(body.get("task"))
        doc = body.get("annotation")
        if not re.fullmatch("[a-f0-9]{32}", task) or not isinstance(doc, dict):
            raise ServiceError(400, "交辦內容無效。")
        if not isinstance(doc.get("shapes"), list) or len(doc["shapes"]) > 1000:
            raise ServiceError(400, "無效的標註內容。")
        if not any(p["id"] == pid for p in self.summary()["projects"]):
            raise ServiceError(404, "找不到選取的專案。")
        clean = self._viewer_pixels(body, doc)
        mid, iid = uuid4().hex, uuid4().hex
        root = self.service.data_dir / "viewer-copies"
        if root.is_symlink():
            raise ServiceError(409, "預覽副本儲存位置異常。")
        folder = root / mid
        folder.mkdir(parents=True, exist_ok=False, mode=0o700)
        path = folder / (task + ".png")
        clean.save(path)
        db.create_manifest(self.service.db_path, mid, "CV 預覽副本 · " + task[:8], "cv_preview",
                           {"root": str(folder), "cv_preview": True}, items=[{
                               "item_id": iid, "file_path": str(path), "width": clean.width, "height": clean.height,
                               "file_hash": None, "metadata": {}}])
        self.service.save_annotation(mid, iid, {"imageWidth": clean.width, "imageHeight": clean.height,
                                               "imagePath": path.name, "shapes": doc["shapes"]})
        self.update(dict(action="attach", project=pid, manifest=mid))
        return self.update(dict(action="task", manifest=mid, item=iid, image_version=self._version(mid, iid),
                                origin="CV Image Viewer", note="複查 Viewer 預覽副本（不會修改原圖）"))

    @staticmethod
    def _viewer_pixels(body, doc):
        try:
            raw = base64.b64decode(body["preview"], validate=True)
            with Image.open(io.BytesIO(raw)) as image:
                if image.format not in ("PNG", "JPEG") or image.width * image.height > 16_000_000:
                    raise ValueError()
                if (doc.get("imageWidth"), doc.get("imageHeight")) != image.size:
                    raise ValueError()
                image.load()
                clean = image.convert("RGB")
        except (ValueError, KeyError, TypeError, OSError, binascii.Error, Image.DecompressionBombError) as exc:
            raise ServiceError(400, "Viewer 預覽圖無效或尺寸不符。") from exc
        return clean

    def open_viewer(self, body):
        """Give the regular workbench one private, server-named image to edit."""
        task, doc, labels = body.get("task"), body.get("annotation"), body.get("labels")
        if (not isinstance(task, str) or not re.fullmatch("[a-f0-9]{32}", task)
                or not isinstance(doc, dict) or not isinstance(doc.get("shapes"), list)
                or len(doc["shapes"]) > 1 or not isinstance(labels, list)
                or any(not isinstance(x, str) or not x.strip() or len(x) > 255 for x in labels)):
            raise ServiceError(400, "Viewer 交辦資料無效。")
        clean = self._viewer_pixels(body, doc)
        mid, iid = uuid4().hex, uuid4().hex
        root = self.service.data_dir / "viewer-sessions"
        if root.is_symlink():
            raise ServiceError(409, "補標暫存位置異常。")
        folder = root / mid
        folder.mkdir(parents=True, exist_ok=False, mode=0o700)
        path = folder / "補標影像.png"
        try:
            clean.save(path)
            db.create_manifest(self.service.db_path, mid, "Viewer 補標", "cv_review",
                               {"root": str(folder), "viewer_labels": labels}, items=[{
                                   "item_id": iid, "file_path": str(path), "width": clean.width,
                                   "height": clean.height, "file_hash": None, "metadata": {}}])
            if doc["shapes"]:
                self.service.save_annotation(mid, iid, {"imageWidth": clean.width, "imageHeight": clean.height,
                                                        "imagePath": path.name, "shapes": doc["shapes"]})
            return {"manifest": mid, "item": iid}
        except Exception:
            self.close_viewer({"manifest": mid})
            if folder.exists() and not root.is_symlink() and not folder.is_symlink():
                shutil.rmtree(folder)
            raise

    def close_viewer(self, body):
        mid = body.get("manifest")
        if not isinstance(mid, str) or not re.fullmatch("[a-f0-9]{32}", mid):
            raise ServiceError(400, "補標工作階段無效。")
        with self.service._annotation_lock:
            record = db.get_manifest(self.service.db_path, mid)
            if record is None:
                return {"closed": True}
            root = self.service.data_dir / "viewer-sessions"
            folder = root / mid
            if (record["source_type"] != "cv_review" or record["source_config"].get("root") != str(folder)
                    or root.is_symlink() or folder.is_symlink()):
                raise ServiceError(409, "只能結束 Viewer 補標工作階段。")
            with db._connect(self.service.db_path) as con:
                con.execute("DELETE FROM exports WHERE manifest_id=?", (mid,))
                con.execute("DELETE FROM items WHERE manifest_id=?", (mid,))
                con.execute("DELETE FROM manifests WHERE manifest_id=? AND source_type='cv_review'", (mid,))
            if folder.exists():
                shutil.rmtree(folder)
        return {"closed": True}
