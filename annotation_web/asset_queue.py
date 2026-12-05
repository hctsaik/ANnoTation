"""Persist queue membership while image manifests and video sessions own their annotations."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
from contextlib import nullcontext
from dataclasses import asdict
from pathlib import Path
from typing import Any
from uuid import uuid4

from annotation_runtime import _manifest_db as manifest_db
from annotation_runtime._config_base import atomic_write
from PIL import Image

from .external_tool_workflow import ExternalToolWorkflowError
from .legacy_asset_import import LegacyAssetSession, load_legacy_assets
from .service import IMAGE_EXTENSIONS, AnnotationService, ServiceError
from .video_workflow import VIDEO_SUFFIXES, _revision


_ARCHIVE_DIRECTORY = re.compile(r"([0-9a-f]{64})(?:-[0-9a-f]{32})?")
_ARCHIVED_FRAME = re.compile(r"frame_[0-9]{6,}\.json")
_MAX_RECEIPT_BYTES = 32 * 1024**2


class _AnnotationSummary:
    def __init__(self):
        self.label_counts: dict[str, int] = {}
        self.score_total = 0.0
        self.scored_shapes = 0

    def add(self, shapes: list[dict], *, scores: bool = True, tracked: bool = False) -> None:
        for shape in shapes:
            label = shape.get("label")
            if isinstance(label, str) and label.strip():
                self.label_counts[label] = self.label_counts.get(label, 0) + 1
            if not scores:
                continue
            score = shape.get("score")
            description = shape.get("description")
            if score is None and tracked and isinstance(description, str) and description.startswith("confidence="):
                score = description.removeprefix("confidence=")
            if isinstance(score, bool) or not isinstance(score, (int, float, str)):
                continue
            try:
                value = float(score)
            except (ValueError, OverflowError):
                continue
            if 0 <= value <= 1:
                self.score_total += value
                self.scored_shapes += 1

    def public(self) -> dict[str, Any]:
        return {"label_counts": self.label_counts, "scored_shapes": self.scored_shapes,
                "mean_confidence": self.score_total / self.scored_shapes if self.scored_shapes else None}


class AssetQueue:
    def __init__(self, service: AnnotationService):
        self.service = service
        self.file = service.data_dir / "asset-queue.json"
        self.archives = service.data_dir / "asset-queue-archives"
        self.lock = threading.RLock()

    def _read(self) -> dict[str, dict]:
        try:
            value = json.loads(self.file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, UnicodeError, ValueError) as exc:
            raise ServiceError(409, "無法讀取資產佇列。") from exc
        if not isinstance(value, dict) or any(not self._valid_row(key, row) for key, row in value.items()):
            raise ServiceError(409, "資產佇列格式無效。")
        return value

    @staticmethod
    def _valid_row(key: str, row: object) -> bool:
        if not isinstance(row, dict) or not isinstance(row.get("path"), str) or not Path(row["path"]).is_absolute():
            return False
        legacy = row.get("legacy")
        if isinstance(legacy, dict):
            valid_id = (key == legacy.get("snapshot_id") and re.fullmatch(r"[0-9a-f]{32}", key)
                        and isinstance(legacy.get("name"), str) and isinstance(legacy.get("status"), str)
                        and "synced_at" in legacy)
        else:
            valid_id = key == AssetQueue._id(str(row.get("kind")), Path(row["path"]))
        if not valid_id:
            return False
        if row.get("kind") == "image":
            return isinstance(row.get("manifest_id"), str) and bool(row["manifest_id"])
        revision = row.get("revision")
        return (row.get("kind") == "video" and isinstance(row.get("video_id"), str) and bool(row["video_id"])
                and isinstance(revision, list) and len(revision) == 4 and all(type(value) is int for value in revision))

    @staticmethod
    def _id(kind: str, path: Path) -> str:
        return hashlib.sha256(f"{kind}:{os.path.normcase(str(path))}".encode()).hexdigest()[:32]

    def _image_paths(self, path: Path, manifest_id: str):
        items = manifest_db.get_manifest_items(self.service.db_path, manifest_id)
        for item in items:
            try:
                image = Path(item["file_path"]).resolve(strict=True)
                if image.parent != path or not image.is_file():
                    continue
            except (OSError, RuntimeError, ValueError):
                continue
            yield image, item["item_id"]

    def _public_image(self, path: Path, row: dict) -> dict:
        manifest_id = row["manifest_id"]
        image_ids = []
        pending = []
        summary = _AnnotationSummary()
        with self.service._annotation_lock:
            try:
                native = self.service.external_tools.status(manifest_id)
            except ExternalToolWorkflowError:
                native = {"sync_pending": True}
            for image, item_id in self._image_paths(path, manifest_id):
                image_ids.append(item_id)
                annotation = self.service._read_annotation(str(image.with_suffix(".json")))
                summary.add(annotation["shapes"])
                if not (annotation["shapes"] or self.service._review_data(str(image)).get("review_negative")):
                    pending.append(item_id)
            completed = len(image_ids) - len(pending)
            status = self._status(completed, len(image_ids))
            if image_ids and native.get("active"):
                status = "labeling"
            elif image_ids and native.get("sync_pending"):
                status = "sync_pending"
        return {"status": status, "total_count": len(image_ids), "annotated_count": completed,
                "manifest_id": manifest_id, "item_id": next(iter(pending or image_ids), None), "summary": summary.public()}

    def _video_annotations(self, video_id: str, indexes: list[int]):
        directory = self.service.video.root / video_id / "annotations"
        return ((index, directory / f"frame_{index:06d}.json") for index in indexes)

    def _public_video(self, path: Path, row: dict, *, include_summary: bool = False) -> dict:
        unavailable = {"status": "missing", "total_count": 0, "annotated_count": 0, "video_id": None}
        try:
            if _revision(path) != row["revision"]:
                return unavailable
            video = self.service.run_video_action("session", row["video_id"])
        except (OSError, ServiceError):
            return unavailable
        total = video["total_frames"]
        completed = len(video["annotated_frames"])
        state = video["task"]["state"]
        status = self._status(completed, total)
        if video.get("xany_clip", {}).get("active") or video.get("xany_active_frames"):
            status = "labeling"
        elif any(video.get("xany_sync", {}).get(key) for key in ("conflict_frames", "invalid_frames")):
            status = "sync_pending"
        elif state == "running":
            status = "tracking"
        elif completed and (state == "done" or video.get("xany_starter_clip_annotated")):
            status = "annotated"
        result: dict[str, Any] = {"status": status, "total_count": total, "annotated_count": completed, "video_id": row["video_id"]}
        if include_summary:
            sync = video.get("xany_sync", {})
            candidates = [*sync.get("conflict_frames", []), *sync.get("invalid_frames", []), *video["annotated_frames"]]
            result["correction_frames"] = list(dict.fromkeys(candidates))[:8]
            result["clip_available"] = bool(video.get("xany_clip_available"))
            summary = _AnnotationSummary()
            human_frames = set(video.get("manual_frames", [])) | {video.get("anchor_frame")}
            for index, annotation_path in self._video_annotations(row["video_id"], video["annotated_frames"]):
                annotation = self.service._read_annotation(str(annotation_path))
                # Manual and anchor frames use a synthetic confidence of 1.0 in the video workflow.
                summary.add(annotation["shapes"], scores=index not in human_frames, tracked=True)
            result["summary"] = summary.public()
        return result

    @staticmethod
    def _status(completed: int, total: int) -> str:
        if not total:
            return "missing"
        if not completed:
            return "pending"
        return "annotated" if completed == total else "in_progress"

    @staticmethod
    def _archive_eligible(kind: str, details: dict) -> bool:
        status = details["status"]
        return status in {"annotated", "archived"} or (
            kind == "image" and status == "in_progress" and details["annotated_count"] > 0
        )

    def _public(self, rows: dict[str, dict]) -> dict[str, Any]:
        assets = []
        for asset_id, row in rows.items():
            path = Path(row["path"])
            details = self._public_image(path, row) if row["kind"] == "image" else self._public_video(path, row, include_summary=True)
            latest = None
            current_revision = None
            eligible = self._archive_eligible(row["kind"], details)
            if eligible and (self.archives / asset_id).is_dir():
                try:
                    current_revision, _, metadata, _ = self._archive_revision(row)
                    latest = self._find_archive(asset_id, row, revision=current_revision, metadata=metadata)
                    if latest is not None and details["status"] == "annotated":
                        details["status"] = "archived"
                except (OSError, ServiceError):
                    pass
            details["archive_ready"] = eligible and latest is None
            archive = latest or self._find_archive(asset_id, row, exclude_revision=current_revision)
            if archive is not None:
                details["archive_path"] = str(archive)
            legacy = row.get("legacy")
            asset = {"id": asset_id, "name": path.name, "kind": row["kind"], **details}
            if isinstance(legacy, dict):
                asset.update(name=legacy["name"], legacy_status=legacy["status"], legacy_synced_at=legacy["synced_at"])
            assets.append(asset)
        assets.sort(key=lambda asset: (asset["name"].casefold(), asset["id"]))
        return {"assets": assets}

    def list_assets(self) -> dict[str, Any]:
        with self.lock:
            return self._public(self._read())

    @staticmethod
    def preview_legacy(payload: dict[str, Any]) -> dict[str, Any]:
        return load_legacy_assets(
            payload.get("database_path"), payload.get("source_root"),
            former_media_root=payload.get("former_media_root"), former_workspace_root=payload.get("former_workspace_root"),
        ).public()

    @staticmethod
    def _legacy_video_matches(row: LegacyAssetSession) -> None:
        if not row.file_hash:
            return
        assert row.path is not None
        digest = hashlib.sha256()
        with row.path.open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest()[:16].lower() != row.file_hash.lower():
            raise ServiceError(409, "來源影片與舊版工作紀錄中的檔案雜湊不同。")

    @staticmethod
    def _legacy_anchor(row: LegacyAssetSession) -> int | None:
        if row.project_dir is None:
            return None
        path = row.project_dir / "anchor_info.json"
        try:
            if path.is_symlink() or path.stat().st_size > 1_000_000:
                return None
            information = json.loads(path.read_text(encoding="utf-8"))
            index = information.get("anchor_frame_idx") if isinstance(information, dict) else None
            if type(index) is int and index >= 0 and (row.total_frames is None or index < row.total_frames):
                return index
        except (OSError, ValueError):
            pass
        return None

    @staticmethod
    def _legacy_image_files(row: LegacyAssetSession) -> dict[int, Path]:
        if row.project_dir:
            candidates = [row.project_dir, row.project_dir.parent / "backup" / row.project_dir.name]
            for project in candidates:
                images = project / "frames"
                if project.is_symlink() or project.parent.is_symlink() or images.is_symlink() or not images.is_dir():
                    continue
                files = {int(path.stem.split("_")[-1]): path for path in images.glob("frame_*.jpg")
                         if re.fullmatch(r"frame_[0-9]{6,}", path.stem) and path.is_file() and not path.is_symlink()}
                if files and (row.total_frames is None or len(files) == row.total_frames) and all(
                    frame.index in files for frame in row.frames
                ):
                    return files
        raise ServiceError(409, "找不到完整的舊版工作影像，無法確認標注和影像的對應。請選擇含有工作副本的舊版資料夾。")

    def _legacy_snapshot(
        self, key: str, row: LegacyAssetSession, frames: dict[int, tuple[dict[str, Any], str | None]],
    ) -> Path:
        root = self.service.data_dir / "legacy-009"
        target = root / key
        if root.is_symlink() or target.is_symlink():
            raise ServiceError(409, "無法安全使用舊版紀錄匯入資料夾。")
        if target.is_dir():
            return target
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".import-", dir=root) as temporary:
            snapshot = Path(temporary) / "snapshot"
            snapshot.mkdir()
            history = asdict(row)
            history["path"] = str(row.path)
            history["project_dir"] = str(row.project_dir) if row.project_dir else None
            history["anchor_frame"] = self._legacy_anchor(row)
            atomic_write(snapshot / "history.json", json.dumps(history, ensure_ascii=False, indent=2) + "\n")
            if row.kind == "image" and frames:
                images = snapshot / "images"
                images.mkdir()
                extensions = {"JPEG": "jpg", "PNG": "png", "BMP": "bmp", "TIFF": "tiff", "WEBP": "webp"}
                for index, source in self._legacy_image_files(row).items():
                    original = _revision(source)
                    with Image.open(source) as image:
                        extension = extensions.get(image.format or "")
                        dimensions = (image.width, image.height)
                    if extension is None:
                        raise ServiceError(422, "舊版工作副本包含不支援的圖片格式。")
                    image_name = f"frame_{index:06d}.{extension}"
                    shutil.copy2(source, images / image_name)
                    if _revision(source) != original:
                        raise ServiceError(409, "舊版工作影像在匯入期間變更，請重新檢查後再試。")
                    if index in frames:
                        data, _ = frames[index]
                        atomic_write((images / image_name).with_suffix(".json"), json.dumps({
                            **data, "imagePath": image_name, "imageData": None,
                            "imageWidth": dimensions[0], "imageHeight": dimensions[1],
                        }, ensure_ascii=False, indent=2) + "\n")
            snapshot.rename(target)
        return target

    def import_legacy(self, payload: dict[str, Any]) -> dict[str, Any]:
        selected = payload.get("session_ids")
        if not isinstance(selected, list) or not selected:
            raise ServiceError(400, "請選擇要匯入的舊版工作紀錄。")
        database, root = payload.get("database_path"), payload.get("source_root")
        legacy = load_legacy_assets(
            database, root, session_ids=selected, expected_revision=payload.get("revision"),
            former_media_root=payload.get("former_media_root"), former_workspace_root=payload.get("former_workspace_root"),
        )
        database_path = Path(database).expanduser().resolve()
        if database_path.is_dir():
            direct = database_path / "annotation.sqlite"
            database_path = direct if direct.is_file() else database_path / "db" / "annotation.sqlite"
        imported: list[dict] = []
        already: list[dict] = []
        errors: list[dict] = []
        with self.lock, self.service._annotation_lock:
            rows = self._read()
            for row in legacy.sessions:
                if row.path is None:
                    raise ServiceError(400, "選取的工作紀錄缺少來源素材。")
                anchor = self._legacy_anchor(row)
                identity = json.dumps([str(database_path), row.session_id, str(row.path), row.status, row.updated_at, row.synced_at, anchor,
                                       [asdict(frame) for frame in row.frames]], sort_keys=True)
                key = hashlib.sha256(identity.encode("utf-8")).hexdigest()[:32]
                result = {"session_id": row.session_id, "name": row.name}
                if key in rows:
                    already.append(result)
                    continue
                try:
                    frames = {}
                    for frame in row.frames:
                        document = json.loads(frame.annotation_json)
                        if not isinstance(document, dict) or not isinstance(document.get("shapes"), list):
                            raise ServiceError(422, "舊版影格標注格式無法讀取。")
                        frames[frame.index] = (document, frame.source)
                    provenance = {"snapshot_id": key, "name": row.name, "status": row.status,
                                  "session_id": row.session_id, "synced_at": row.synced_at,
                                  "total_frames": row.total_frames, "fps": row.fps, "anchor_frame": anchor}
                    if row.kind == "video":
                        self._legacy_video_matches(row)
                    snapshot = self._legacy_snapshot(key, row, frames)
                    if row.kind == "video":
                        video = self.service.run_video_action("import_legacy_session", row.path, key, frames, provenance)
                        rows[key] = {"kind": "video", "path": str(row.path), "video_id": video["session_id"],
                                     "revision": _revision(row.path), "legacy": provenance}
                    else:
                        path = snapshot / "images" if frames else row.path
                        scanner = self.service._process("010").scan_folder
                        items = [item for item in scanner(str(path), False, list(IMAGE_EXTENSIONS), fingerprint=False)
                                 if Path(item["file_path"]).parent == path]
                        if not items:
                            raise ServiceError(422, "找不到可讀取的圖片。")
                        manifest_id = self._image_manifest(path, items, rows)
                        rows[key] = {"kind": "image", "path": str(path), "manifest_id": manifest_id, "legacy": provenance}
                    atomic_write(self.file, json.dumps(rows, ensure_ascii=False, indent=2) + "\n")
                    imported.append(result)
                except (OSError, ValueError, ServiceError) as exc:
                    rows.pop(key, None)
                    errors.append({"name": row.name, "message": exc.message if isinstance(exc, ServiceError) else "無法讀取或保存舊版紀錄。"})
        return {"imported": imported, "already_imported": already, "errors": errors}

    @staticmethod
    def _archive_digest(signatures: list, metadata: dict) -> str:
        return hashlib.sha256(json.dumps([signatures, metadata], sort_keys=True).encode()).hexdigest()

    def _archive_revision(self, row: dict) -> tuple[str, list[Path], dict[str, Any], list[tuple[str, list[int]]]]:
        path = Path(row["path"])
        metadata: dict[str, Any] = {"kind": row["kind"], "name": path.name}
        if row["kind"] == "image":
            files = set()
            manifest_id = row["manifest_id"]
            rows = manifest_db.get_manifest_items(self.service.db_path, manifest_id)
            saved = self.service._resolved_classifications(manifest_id, rows)
            classifications = {}
            for image, item_id in self._image_paths(path, row["manifest_id"]):
                files.add(image)
                if saved.get(item_id):
                    classifications[image.name] = saved[item_id]
                for sidecar in (image.with_suffix(".json"), image.with_name(image.name + ".review.json")):
                    if sidecar.is_symlink():
                        raise ServiceError(409, "標注檔為符號連結，無法歸檔。")
                    if sidecar.is_file():
                        files.add(sidecar)
            if not files:
                raise ServiceError(409, "目前沒有可歸檔的影像。")
            paths = sorted(files)
            metadata["classifications"] = classifications
        else:
            video_id = row["video_id"]
            video = self.service.run_video_action("session", video_id)
            paths = [path, *(file for _, file in self._video_annotations(video_id, video["annotated_frames"]))]
        signatures = [(file.name, _revision(file)) for file in paths]
        return self._archive_digest(signatures, metadata), paths, metadata, signatures

    @staticmethod
    def _read_receipt(path: Path) -> dict[str, Any]:
        if path.is_symlink() or not path.is_file():
            raise ValueError("Not an archive receipt")
        with path.open("rb") as stream:
            contents = stream.read(_MAX_RECEIPT_BYTES + 1)
        if len(contents) > _MAX_RECEIPT_BYTES:
            raise ValueError("Archive receipt is too large")
        document = json.loads(contents)
        if not isinstance(document, dict):
            raise ValueError("Invalid archive receipt")
        return document

    @staticmethod
    def _archive_inventory(target: Path, kind: str) -> dict[str, list[int]]:
        if kind == "image":
            images = target / "images"
            if images.is_symlink() or not images.is_dir():
                raise ValueError("Missing archived image folder")
            paths = list(images.iterdir())
            if not any(path.suffix.lower() in IMAGE_EXTENSIONS for path in paths):
                raise ValueError("Missing archived images")
        else:
            exports = list(target.glob("annotation-video-*-x-anylabeling-*"))
            if len(exports) != 1 or exports[0].is_symlink() or not exports[0].is_dir():
                raise ValueError("Missing archived video bundle")
            export = exports[0]
            manifest = export / "manifest.json"
            document = AssetQueue._read_receipt(manifest)
            files = document.get("files")
            if (document.get("format") != "x-anylabeling" or not isinstance(files, list) or not files
                    or any(not isinstance(name, str) or not _ARCHIVED_FRAME.fullmatch(name) for name in files)
                    or len(set(files)) != len(files) or document.get("annotation_count") != len(files)):
                raise ValueError("Invalid archived video manifest")
            frames = export / "frames"
            if frames.is_symlink() or not frames.is_dir():
                raise ValueError("Missing archived video frames")
            paths = [manifest, *(export / name for name in files), *(frames / Path(name).with_suffix(".jpg") for name in files)]
        inventory = {}
        for path in paths:
            if path.is_symlink() or not path.is_file():
                raise ValueError("Missing archived file")
            info = path.stat()
            inventory[path.relative_to(target).as_posix()] = [info.st_size, info.st_mtime_ns]
        return inventory

    def _find_archive(
        self, asset_id: str, row: dict, *, revision: str | None = None, metadata: dict | None = None,
        exclude_revision: str | None = None,
    ) -> Path | None:
        parent = self.archives / asset_id
        if self.archives.is_symlink() or parent.is_symlink() or not parent.is_dir():
            return None
        try:
            paths = []
            for path in parent.iterdir():
                match = _ARCHIVE_DIRECTORY.fullmatch(path.name)
                if (match and match[1] != exclude_revision and (revision is None or match[1] == revision)
                        and not path.is_symlink() and path.is_dir()):
                    paths.append((path.stat().st_mtime_ns, path, match[1]))
        except OSError:
            return None
        for _, path, folder_revision in sorted(paths, reverse=True):
            try:
                receipt = self._read_receipt(path / "archive.json")
                kind = row["kind"]
                common = {"kind", "name", "revision"}
                if kind == "image":
                    common.add("classifications")
                    classifications = receipt.get("classifications")
                    if not isinstance(classifications, dict) or any(not isinstance(label, str) for label in classifications.values()):
                        continue
                if (receipt.get("kind") != kind or receipt.get("name") != Path(row["path"]).name
                        or receipt.get("revision") != folder_revision
                        or (metadata is not None and any(receipt.get(key) != value for key, value in metadata.items()))):
                    continue
                inventory = self._archive_inventory(path, kind)
                if set(receipt) == common and path.name == folder_revision:
                    return path  # Older snapshots carried only the revision and asset metadata.
                if (set(receipt) == common | {"asset_id", "files", "source_signatures"} and receipt["asset_id"] == asset_id
                        and receipt["files"] == inventory and isinstance(receipt["source_signatures"], list)):
                    original_metadata = {key: receipt[key] for key in common - {"revision"}}
                    if self._archive_digest(receipt["source_signatures"], original_metadata) == folder_revision:
                        return path
            except (OSError, ValueError, RecursionError):
                continue
        return None

    def _archive_asset(self, asset_id: str, row: dict) -> None:
        parent = self.archives / asset_id
        if self.archives.is_symlink() or parent.is_symlink():
            raise ServiceError(409, "無法安全使用本機歸檔資料夾。")
        revision, files, metadata, source_signatures = self._archive_revision(row)
        target = parent / revision
        if self._find_archive(asset_id, row, revision=revision, metadata=metadata) is not None:
            return
        if target.exists() or target.is_symlink():
            target = parent / f"{revision}-{uuid4().hex}"
        parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".archive-", dir=parent) as temporary:
            snapshot = Path(temporary) / "snapshot"
            snapshot.mkdir()
            if row["kind"] == "image":
                images = snapshot / "images"
                images.mkdir()
                for path in files:
                    shutil.copy2(path, images / path.name)
            else:
                self.service.run_video_action("export", row["video_id"], {"format": "x-anylabeling", "output_dir": str(snapshot)})
            if self._archive_revision(row)[0] != revision:
                raise ServiceError(409, "歸檔期間來源或標注已變更。請更新狀態後重試。")
            try:
                inventory = self._archive_inventory(snapshot, row["kind"])
            except ValueError as exc:
                raise ServiceError(409, "無法驗證備份的影格與標注。請更新狀態後重試。") from exc
            receipt = {**metadata, "revision": revision, "asset_id": asset_id, "files": inventory,
                       "source_signatures": source_signatures}
            atomic_write(snapshot / "archive.json", json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
            snapshot.rename(target)

    def archive(self, selection: object) -> dict[str, Any]:
        if not isinstance(selection, list) or not selection or any(not isinstance(value, str) for value in selection):
            raise ServiceError(400, "請選取有已儲存標注的資產。")
        with self.lock, self.service._annotation_lock:
            rows = self._read()
            assets = {asset["id"]: asset for asset in self._public(rows)["assets"]}
            errors = []
            archived = 0
            for asset_id in dict.fromkeys(selection):
                asset = assets.get(asset_id)
                if not asset or not self._archive_eligible(asset["kind"], asset):
                    message = ("請先完成 X-AnyLabeling 同步，再歸檔。"
                               if asset and asset["status"] == "sync_pending" else "目前沒有可歸檔的已儲存標注。")
                    errors.append({"name": asset["name"] if asset else "資產", "message": message})
                    continue
                try:
                    row = rows[asset_id]
                    video_lock = self.service.video._lock if row["kind"] == "video" else nullcontext()
                    with video_lock:
                        if row["kind"] == "video" and self._public_video(Path(row["path"]), row)["status"] != "annotated":
                            raise ServiceError(409, "影片工作狀態已變更。請更新佇列後重試。")
                        self._archive_asset(asset_id, row)
                    archived += 1
                except (OSError, ServiceError) as exc:
                    errors.append({"name": asset["name"], "message": exc.message if isinstance(exc, ServiceError) else "無法寫入本機歸檔。"})
            return {**self._public(rows), "archived": archived, "errors": errors}

    def _image_manifest(self, path: Path, items: list[dict], rows: dict[str, dict]) -> str:
        asset_id = self._id("image", path)
        manifest_id = rows.get(asset_id, {}).get("manifest_id")
        if not manifest_id or manifest_db.get_manifest(self.service.db_path, manifest_id) is None:
            config = {"folder_path": str(path), "recursive": False, "extensions": list(IMAGE_EXTENSIONS)}
            manifest = next((known for known in manifest_db.list_manifests(self.service.db_path)
                             if self._matches_folder(known, path)), None)
            manifest_id = manifest["manifest_id"] if manifest else uuid4().hex
            if manifest is None:
                manifest_db.create_manifest(self.service.db_path, manifest_id, path.name or str(path), "folder", config)
        known_paths = {item["file_path"] for item in manifest_db.get_manifest_items(self.service.db_path, manifest_id)}
        new_items = []
        for item in items:
            if item["file_path"] in known_paths:
                continue
            known_paths.add(item["file_path"])
            new_items.append(item)
        if new_items:
            manifest_db.add_manifest_items(self.service.db_path, manifest_id, new_items)
        return manifest_id

    @staticmethod
    def _matches_folder(manifest: dict, path: Path) -> bool:
        config = manifest["source_config"]
        if manifest["source_type"] != "folder" or config.get("recursive") is not False:
            return False
        folder, extensions = config.get("folder_path"), config.get("extensions")
        if not isinstance(folder, str) or not isinstance(extensions, list) or not all(isinstance(value, str) for value in extensions):
            return False
        try:
            return Path(folder).expanduser().resolve() == path and set(extensions) == set(IMAGE_EXTENSIONS)
        except (OSError, RuntimeError, ValueError):
            return False

    def scan(self, folder_path: object) -> dict[str, Any]:
        if not isinstance(folder_path, str) or not folder_path.strip():
            raise ServiceError(400, "請先選擇資產資料夾。")
        try:
            folder = Path(folder_path.strip()).expanduser().resolve(strict=True)
            entries = [path for path in sorted(folder.iterdir()) if not path.is_symlink()]
        except (OSError, RuntimeError, ValueError) as exc:
            raise ServiceError(400, "無法讀取資產資料夾。請確認路徑與權限。") from exc

        with self.lock:
            rows = self._read()
            previous_count = len(rows)
            errors = []
            scanner = self.service._process("010").scan_folder
            for path in [folder, *(entry for entry in entries if entry.is_dir())]:
                try:
                    image_rows = [item for item in scanner(str(path), False, list(IMAGE_EXTENSIONS), fingerprint=False)
                                  if Path(item["file_path"]).parent == path]
                    if image_rows:
                        manifest_id = self._image_manifest(path, image_rows, rows)
                        rows[self._id("image", path)] = {"kind": "image", "path": str(path), "manifest_id": manifest_id}
                except (OSError, RuntimeError):
                    errors.append({"name": path.name, "message": "無法掃描影像資料夾。"})

            video_paths = [entry for entry in entries if entry.suffix.lower() in VIDEO_SUFFIXES and entry.is_file()]
            labels = self.service._process("012")._cfg.load_config().get("annotation_labels", []) if video_paths else []
            for path in video_paths:
                try:
                    asset_id = self._id("video", path)
                    revision = _revision(path)
                    known = rows.get(asset_id)
                    if known and known.get("revision") == revision and self._public_video(path, known)["video_id"]:
                        continue
                    video = self.service.run_video_action("create_session", {"video_path": str(path), "labels": labels})
                    if _revision(path) != revision:
                        raise ServiceError(409, "影片在掃描期間變更。請再掃描一次。")
                    rows[asset_id] = {"kind": "video", "path": str(path), "video_id": video["session_id"], "revision": revision}
                except (OSError, ServiceError) as exc:
                    errors.append({"name": path.name, "message": exc.message if isinstance(exc, ServiceError) else "無法讀取影片。"})

            try:
                atomic_write(self.file, json.dumps(rows, ensure_ascii=False, indent=2) + "\n")
            except OSError as exc:
                raise ServiceError(500, "無法儲存資產佇列。請確認資料目錄權限。") from exc
            return {**self._public(rows), "added": len(rows) - previous_count, "errors": errors}
