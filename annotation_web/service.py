from __future__ import annotations

import ast
import base64
import csv
import hashlib
import importlib.util
import io
import json
import math
import mimetypes
import os
import re
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter
from datetime import datetime, timezone
from functools import cached_property
from pathlib import Path
from types import ModuleType
from typing import Any, Callable
from urllib.parse import urlparse
from uuid import uuid4

from PIL import Image

from annotation_runtime import data_root
from annotation_runtime import _manifest_db as manifest_db
from annotation_runtime.external_systems import sync_host_external_systems
from domain.image_coordinates import jpeg_coordinates, oriented_annotation, oriented_prediction_image
from domain.integrations.configuration import normalize_result_delivery_config
from domain.yolo_xany_seed import find_class_source

from . import prelabel
from .external_tool_workflow import ExternalToolWorkflow, ExternalToolWorkflowError
from .thumbnails import thumbnail_jpeg


IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff")
EXPORT_FORMATS = {"coco_json", "yolo_txt", "pascal_voc", "imagefolder", "csv"}
TOOLS = {"x-anylabeling", "labelme", "isat"}
_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_SAVED_SLICE_ID_PATTERN = re.compile(r"^[a-f0-9]{32}$")
_EXTERNAL_TASK_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_LOCAL_MODEL_REF = re.compile(r"^local-model:([0-9a-f]{64})(\.(?:pt|pth|onnx|engine))$")
_LOCAL_PYTHON_SCRIPT_REF = re.compile(r"^local-script:([0-9a-f]{64})\.py$")
_YOLO_MODEL_SUFFIXES = {".pt", ".onnx", ".engine"}
_CLASSIFIER_MODEL_SUFFIXES = {".pt", ".pth"}
MAX_LOCAL_MODEL_BYTES = 256 * 1024 * 1024
MAX_LOCAL_SCRIPT_BYTES = 256 * 1024


class ServiceError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _atomic_json(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f"{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def _atomic_text(path: Path, value: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f"{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(value)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def _slice_text(value: Any, maximum: int) -> bool:
    if not isinstance(value, str) or len(value) > maximum:
        return False
    try:
        value.encode("utf-8")
        return True
    except UnicodeEncodeError:
        return False


def _analysis_slice_draft(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ServiceError(400, "切片內容無效。")
    name = value.get("name")
    name = name.strip() if isinstance(name, str) else ""
    if not name or not _slice_text(name, 100) or re.search(r"[\x00-\x1f\x7f]", name):
        raise ServiceError(400, "請輸入 1 到 100 個字元的切片名稱。")

    filters = value.get("filters")
    if not isinstance(filters, dict):
        raise ServiceError(400, "切片篩選條件無效。")
    label = filters.get("label")
    folder = filters.get("folder")
    query = filters.get("query")
    confidence = filters.get("confidence")
    review = filters.get("review")
    triage = filters.get("triage")
    if (
        (label is not None and not _slice_text(label, 4096))
        or (folder is not None and not _slice_text(folder, 4096))
        or not _slice_text(query, 4096)
        or confidence not in ("all", "low", "mid", "good", "high", "unscored")
        or review not in ("all", "pending", "approved", "rejected")
        or triage not in ("all", "pending-low", "rejected", "unannotated")
    ):
        raise ServiceError(400, "切片篩選條件無效。")

    item_ids = value.get("itemIds")
    if not isinstance(item_ids, list) or not item_ids or not all(
        isinstance(item_id, str) and _ID_PATTERN.fullmatch(item_id) for item_id in item_ids
    ):
        raise ServiceError(400, "切片至少需要一張有效的影像。")
    if len(set(item_ids)) != len(item_ids):
        raise ServiceError(400, "切片含有重複的影像。請重新建立切片。")
    selected_id = value.get("selectedId")
    if selected_id is not None and selected_id not in item_ids:
        raise ServiceError(400, "目前選取的影像不在切片內。")
    return {
        "name": name,
        "filters": {
            "label": label, "folder": folder, "query": query,
            "confidence": confidence, "review": review, "triage": triage,
        },
        "itemIds": item_ids,
        "selectedId": selected_id,
    }


def _load_module(name: str, path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load application module: {path.name}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class AnnotationService:
    """Local application services used by the React UI and the desktop host."""

    def __init__(
        self, app_data_dir: Path | str | None = None, *,
        folder_grant_resolver: Callable[[str], dict] | None = None,
    ):
        if app_data_dir is not None:
            os.environ["APP_DATA_DIR"] = str(Path(app_data_dir).expanduser().resolve())
        self.data_dir = data_root()
        self.db_path = self.data_dir / "db" / "annotation-standalone-v1.sqlite"
        self.folder_grant_resolver = folder_grant_resolver
        self.repo_root = Path(__file__).resolve().parents[1]
        self.external_tools = ExternalToolWorkflow(self.data_dir, self.repo_root, self._sync_external_after_exit)
        if str(self.repo_root) not in sys.path:
            sys.path.insert(0, str(self.repo_root))
        self._instance = uuid4().hex[:12]
        self._modules: dict[str, ModuleType] = {}
        self._annotation_lock = threading.RLock()
        self._prediction_slots = threading.BoundedSemaphore(2)
        self._thumbnail_slots = threading.BoundedSemaphore(3)
        self._previews: dict[str, prelabel.ModelPreview] = {}

    def _process(self, module_id: str) -> ModuleType:
        if module_id not in self._modules:
            path = self.repo_root / "modules" / f"module_{module_id}" / f"{module_id}_process.py"
            self._modules[module_id] = _load_module(
                f"annotation_web_{module_id}_{self._instance}", path
            )
        return self._modules[module_id]

    @cached_property
    def video(self):
        from .video_workflow import VideoWorkflow

        return VideoWorkflow(self.data_dir, lambda: self.external_tools.xany_executable())

    def run_video_action(self, action: str, *arguments: Any) -> Any:
        from .video_workflow import VideoWorkflowError

        try:
            return getattr(self.video, action)(*arguments)
        except (VideoWorkflowError, ExternalToolWorkflowError) as exc:
            raise ServiceError(exc.status, exc.message) from exc

    def _manifest(self, manifest_id: str) -> dict[str, Any]:
        if not _ID_PATTERN.fullmatch(manifest_id):
            raise ServiceError(400, "Invalid dataset identifier")
        manifest = manifest_db.get_manifest(self.db_path, manifest_id)
        if manifest is None:
            raise ServiceError(404, "Dataset not found")
        return manifest

    def _analysis_slice_dir(self, manifest_id: str) -> Path:
        self._manifest(manifest_id)
        root = self.data_dir / "analysis-slices-v1"
        directory = root / manifest_id
        if root.is_symlink() or directory.is_symlink():
            raise ServiceError(409, "無法安全讀取這個資料集的切片儲存位置。")
        return directory

    def list_analysis_slices(self, manifest_id: str) -> dict[str, Any]:
        directory = self._analysis_slice_dir(manifest_id)
        try:
            paths = list(directory.iterdir())
        except FileNotFoundError:
            paths = []
        except OSError as exc:
            raise ServiceError(500, "無法讀取已儲存切片。請檢查應用程式資料夾的存取權限。") from exc

        slices = []
        unreadable_count = 0
        for path in paths:
            if path.suffix != ".json" or not _SAVED_SLICE_ID_PATTERN.fullmatch(path.stem):
                continue
            try:
                if not stat.S_ISREG(path.lstat().st_mode):
                    raise ValueError("Slice record is not a regular file")
                value = json.loads(path.read_text(encoding="utf-8"))
                draft = _analysis_slice_draft(value)
                created_at = value.get("createdAt")
                if (
                    value.get("id") != path.stem
                    or not isinstance(created_at, str)
                    or datetime.fromisoformat(created_at.replace("Z", "+00:00")).utcoffset() is None
                ):
                    raise ValueError("Invalid slice identifier or timestamp")
            except FileNotFoundError:
                continue
            except (OSError, ValueError, ServiceError):
                unreadable_count += 1
                continue
            slices.append({**draft, "id": path.stem, "createdAt": created_at})
        slices.sort(key=lambda entry: (entry["createdAt"], entry["id"]), reverse=True)
        return {"slices": slices, "unreadableCount": unreadable_count}

    def save_analysis_slice(self, manifest_id: str, value: dict[str, Any]) -> dict[str, Any]:
        directory = self._analysis_slice_dir(manifest_id)
        draft = _analysis_slice_draft(value)
        item_ids = manifest_db.get_manifest_item_ids(self.db_path, manifest_id)
        if not item_ids.issuperset(draft["itemIds"]):
            raise ServiceError(409, "切片中的影像已移除或不屬於此資料集。請重新整理後再儲存。")
        slice_id = uuid4().hex
        created_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        record = {**draft, "id": slice_id, "createdAt": created_at}
        try:
            _atomic_json(directory / f"{slice_id}.json", record)
        except OSError as exc:
            raise ServiceError(507, "無法儲存切片。請檢查應用程式資料夾的權限和磁碟空間。") from exc
        return record

    def delete_analysis_slice(self, manifest_id: str, slice_id: str) -> None:
        directory = self._analysis_slice_dir(manifest_id)
        if not _SAVED_SLICE_ID_PATTERN.fullmatch(slice_id):
            raise ServiceError(400, "切片識別碼無效。")
        try:
            (directory / f"{slice_id}.json").unlink(missing_ok=True)
        except OSError as exc:
            raise ServiceError(500, "無法刪除切片。請檢查應用程式資料夾的存取權限。") from exc

    def _raw_item(self, manifest_id: str, item_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
        if not _ID_PATTERN.fullmatch(manifest_id):
            raise ServiceError(400, "Invalid dataset identifier")
        manifest, item = manifest_db.get_manifest_item(self.db_path, manifest_id, item_id)
        if manifest is None:
            raise ServiceError(404, "Dataset not found")
        if not _ID_PATTERN.fullmatch(item_id):
            raise ServiceError(400, "Invalid image identifier")
        if item is None:
            raise ServiceError(404, "Image not found in this dataset")
        return manifest, item

    def _local_item_path(self, manifest: dict[str, Any], item: dict[str, Any]) -> Path:
        raw = str(item.get("file_path") or "")
        if not raw or urlparse(raw).scheme in {"http", "https"}:
            raise ServiceError(415, "This image source is not available as a local file")
        path = Path(raw).expanduser().resolve()
        source = manifest.get("source_config") or {}
        root_value = source.get("folder_path") or source.get("root")
        if root_value:
            root = Path(root_value).expanduser().resolve()
            try:
                path.relative_to(root)
            except ValueError as exc:
                raise ServiceError(403, "Image is outside the dataset grant") from exc
        if not path.is_file():
            raise ServiceError(404, "Image file is no longer available")
        return path

    @staticmethod
    def _remote_service_url(value: Any) -> str:
        service_url = str(value or "").strip().rstrip("/")
        parsed = urlparse(service_url)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
        ):
            raise ServiceError(400, "Enter a valid remote Service URL using HTTP or HTTPS")
        return service_url

    @staticmethod
    def _display_folder_root(manifest: dict[str, Any]) -> Path | None:
        if manifest.get("source_type") not in {"folder", "remote"}:
            return None
        folder = (manifest.get("source_config") or {}).get("folder_path")
        return Path(folder) if isinstance(folder, str) and folder else None

    @staticmethod
    def _canvas_source_labels(manifest: dict[str, Any], image: Path) -> list[str]:
        source = manifest.get("source_config") or {}
        root_value = source.get("folder_path") or source.get("root")
        if not isinstance(root_value, str) or not root_value:
            return []
        root = Path(root_value).expanduser().resolve()
        folder = image.parent
        if folder.name.lower() == "images" and folder.parent.is_relative_to(root):
            folder = folder.parent
        return find_class_source(folder, media_root=root).names

    @staticmethod
    def _public_item(
        item: dict[str, Any],
        details: dict[str, Any] | None = None,
        *,
        folder_root: Path | None = None,
    ) -> dict[str, Any]:
        path = Path(str(item.get("file_path") or ""))
        coordinates = jpeg_coordinates(path)
        width, height = coordinates.displayed if coordinates else (item.get("width"), item.get("height"))
        result = {
            "item_id": str(item.get("item_id") or ""),
            "name": path.name or str(item.get("item_id") or "Image"),
            "width": width,
            "height": height,
            "image_url": "image",
        }
        if details:
            result.update(details)
        if folder_root is not None and folder_root.is_absolute() and path.is_relative_to(folder_root):
            relative = path.relative_to(folder_root).parent
            if relative.parts and ".." not in relative.parts:
                result["relative_folder"] = relative.as_posix()
        return result

    def list_manifests(self) -> list[dict[str, Any]]:
        rows = manifest_db.list_manifests(self.db_path)
        try:
            preferred = str(self._process("012")._cfg.load_config().get("last_manifest_id") or "")
        except Exception:
            preferred = ""
        if preferred:
            rows.sort(key=lambda row: row.get("manifest_id") != preferred)
        return [
            {
                "manifest_id": row["manifest_id"],
                "name": row["name"],
                "source_type": "iwisc" if row["source_type"] == "iwsc" else row["source_type"],
                "created_at": row["created_at"],
                "item_count": row["item_count"],
            }
            for row in rows
        ]

    def resolve_directory(
        self, params: dict[str, Any], path_field: str, grant_field: str, *, require_grant: bool = False,
    ) -> Any:
        if grant_field not in params:
            if require_grant and self.folder_grant_resolver is not None:
                raise ServiceError(403, "請使用 NativeApp 選擇資料夾並授權存取。")
            return params.get(path_field)
        grant = params[grant_field]
        if not isinstance(grant, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", grant) or params.get(path_field):
            raise ServiceError(400, "資料夾授權格式不正確，請重新選擇。")
        if self.folder_grant_resolver is None:
            raise ServiceError(403, "這個工作階段無法使用 NativeApp 資料夾授權。")
        try:
            result = self.folder_grant_resolver(grant)
            value = result.get("path") if isinstance(result, dict) else None
            if not isinstance(value, str) or not Path(value).is_absolute():
                raise ValueError("Invalid folder grant response")
            path = Path(value)
            if path.resolve(strict=True) != path or not path.is_dir():
                raise ValueError("Folder grant no longer points to a directory")
            return str(path)
        except (OSError, RuntimeError, ValueError, ImportError) as exc:
            raise ServiceError(403, "無法驗證資料夾授權。請回到 NativeApp 重新選擇資料夾。") from exc

    def _local_source_settings(self, params: dict[str, Any]) -> tuple[Path, bool, list[str]]:
        if "lv_handoff_id" in params:
            handoff = next((entry for entry in self.pending_lv_handoffs() if entry["id"] == params["lv_handoff_id"]), None)
            if handoff is None or params.get("folder_path") or "folder_grant_id" in params:
                raise ServiceError(400, "找不到選定的 LV 交接資料夾。請重新選擇。")
            folder = handoff["folder_path"]
        else:
            folder = str(self.resolve_directory(params, "folder_path", "folder_grant_id") or "").strip()
        if not folder:
            raise ServiceError(400, "請先輸入或選擇影像資料夾。")
        path = Path(folder).expanduser().resolve()
        if not path.is_dir():
            raise ServiceError(400, "找不到這個資料夾。請確認路徑後重試。")
        requested = params.get("extensions", list(IMAGE_EXTENSIONS))
        if not isinstance(requested, list):
            raise ServiceError(400, "請選擇支援的圖片格式。")
        allowed = {extension.lower() for extension in requested if isinstance(extension, str)}
        extensions = [extension for extension in IMAGE_EXTENSIONS if extension in allowed]
        if not extensions:
            raise ServiceError(400, "請至少選擇一種圖片格式。")
        return path, bool(params.get("recursive", True)), extensions

    def preview_local_source(self, params: dict[str, Any]) -> dict[str, Any]:
        folder, recursive, extensions = self._local_source_settings(params)
        items = self._process("010").scan_folder(str(folder), recursive, extensions, fingerprint=False)
        matched = [(item, Path(item["file_path"])) for item in items if Path(item["file_path"]).is_relative_to(folder)]
        samples = []
        for item, path in matched[:12]:
            image = ""
            try:
                with self._thumbnail_slots:
                    image = base64.b64encode(thumbnail_jpeg(path)).decode("ascii")
            except (OSError, ValueError, Image.DecompressionBombError):
                pass
            coordinates = jpeg_coordinates(path)
            width, height = coordinates.displayed if coordinates else (item["width"], item["height"])
            samples.append({"path": path.relative_to(folder).as_posix(), "width": width, "height": height, "jpeg": image})
        return {
            "total": len(matched),
            "unreadable": sum(not item["width"] or not item["height"] for item, _ in matched),
            "formats": dict(Counter(path.suffix.lower() for _, path in matched)),
            "samples": samples,
        }

    def pending_lv_handoffs(self) -> list[dict[str, Any]]:
        path = self._process("014")._CIM_LOG_DIR / "lv_labeling_handoff" / "_pending.json"
        try:
            if path.stat().st_size > 2 * 1024 * 1024:
                return []
            rows = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(rows, dict):
            return []
        result = []
        for handoff_id, row in rows.items():
            if not isinstance(row, dict) or row.get("status") == "read_back":
                continue
            directory = row.get("images_dir")
            if not isinstance(directory, str) or not directory.strip():
                continue
            try:
                folder = Path(directory).expanduser().resolve()
                if not folder.is_dir():
                    continue
            except (OSError, ValueError):
                continue
            result.append({
                "id": handoff_id,
                "folder_path": str(folder),
                "name": str(row.get("batch_name") or row.get("dataset_name") or folder.parent.name),
                "task": str(row.get("task") or ""),
                "created_at": str(row.get("created_at") or ""),
                "count": row["n_total"] if isinstance(row.get("n_total"), int) else None,
            })
        return sorted(result, key=lambda entry: entry["created_at"], reverse=True)

    def create_dataset(self, params: dict[str, Any]) -> dict[str, Any]:
        mode = params.get("mode", "local")
        if mode == "remote":
            service_url = self._remote_service_url(params.get("service_url"))
            dataset_id = str(params.get("dataset_id") or "").strip()
            dataset_name = str(params.get("dataset_name") or "").strip()
            if not dataset_id:
                raise ServiceError(400, "Choose a remote dataset first")
            result = self._process("026").execute_logic(
                {
                    "mode": "remote",
                    "service_url": service_url,
                    "dataset_id": dataset_id,
                    "dataset_name": dataset_name,
                    "overwrite": bool(params.get("overwrite", False)),
                }
            )
        elif mode == "iwisc":
            tenant_id = str(params.get("tenant_id") or "").strip()
            ant_id = str(params.get("ant_id") or "").strip()
            user_id = str(params.get("user_id") or "").strip()
            if not _ID_PATTERN.fullmatch(tenant_id):
                raise ServiceError(400, "Choose a valid external system")
            if not _EXTERNAL_TASK_ID_PATTERN.fullmatch(ant_id):
                raise ServiceError(400, "Choose a valid external task")
            if not user_id or len(user_id) > 128 or any(ord(char) < 32 for char in user_id):
                raise ServiceError(400, "Enter a valid user ID before claiming this task")
            result = self._process("026").execute_logic(
                {
                    "mode": "iwsc",
                    "tenant_id": tenant_id,
                    "ant_id": ant_id,
                    "user_id": user_id,
                }
            )
        elif mode == "local":
            path, recursive, extensions = self._local_source_settings(params)
            result = self._process("026").execute_logic(
                {
                    "mode": "local",
                    "folder_path": str(path),
                    "manifest_name": str(params.get("manifest_name") or path.name),
                    "recursive": recursive,
                    "extensions": extensions,
                    "require_images": True,
                }
            )
        else:
            raise ServiceError(400, "Choose a supported dataset source")
        if result.get("mode") != "ready":
            raise ServiceError(400 if mode == "local" else 502, str(result.get("error") or "Could not create a dataset from this source"))
        seed = result.get("yolo_seed", {})
        return {
            "manifest_id": result["manifest_id"],
            "name": result.get("manifest_name") or str(params.get("manifest_name") or params.get("dataset_name") or "Dataset"),
            "item_count": result.get("total_count", 0),
            "source_type": "iwisc" if mode == "iwisc" else mode,
            "iwisc_ant_id": result.get("iwsc_ant_id"),
            "iwisc_task_id": result.get("iwsc_task_id"),
            "yolo_seed": {
                key: seed[key]
                for key in ("applied", "classes", "reason")
                if key in seed
            },
        }

    def remote_datasets(self, service_url: str) -> list[dict[str, Any]]:
        service_url = self._remote_service_url(service_url)
        try:
            rows = self._process("019").list_datasets(service_url)
        except Exception as exc:
            raise ServiceError(502, f"Could not load remote datasets: {exc}") from exc
        if not isinstance(rows, list):
            raise ServiceError(502, "The remote Service returned an invalid dataset list")
        datasets = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            dataset_id = str(row.get("dataset_id") or "").strip()
            if not dataset_id:
                continue
            try:
                item_count = max(0, int(row.get("item_count") or 0))
            except (TypeError, ValueError):
                item_count = 0
            datasets.append({
                "dataset_id": dataset_id,
                "name": str(row.get("name") or dataset_id),
                "item_count": item_count,
            })
        return datasets

    def _iwisc_domain_service(self):
        try:
            return self._process("026")._get_service()
        except Exception as exc:
            raise ServiceError(500, "The local external-task workspace is not available") from exc

    @staticmethod
    def _public_iwisc_tenant(row: dict[str, Any]) -> dict[str, Any]:
        connector_config = row.get("connector_config")
        return {
            "tenant_id": str(row.get("tenant_id") or ""),
            "system_name": str(row.get("system_name") or ""),
            "server_host_name": str(row.get("server_host_name") or ""),
            "target_format": str(row.get("target_format") or ""),
            "has_api_token": bool(row.get("api_token")),
            "result_delivery_configured": bool(
                isinstance(connector_config, dict) and connector_config.get("result_path")
            ),
        }

    def iwisc_tenants(self) -> list[dict[str, Any]]:
        try:
            with self._annotation_lock:
                iwisc_service = self._iwisc_domain_service()
                sync_host_external_systems(iwisc_service, self.data_dir)
                rows = iwisc_service.list_tenants()
        except ServiceError:
            raise
        except Exception as exc:
            raise ServiceError(502, "Could not load external system connections") from exc
        return [self._public_iwisc_tenant(row) for row in rows]

    def register_iwisc_tenant(self, params: dict[str, Any]) -> dict[str, Any]:
        system_name = str(params.get("system_name") or "").strip()
        server_host_name = self._remote_service_url(params.get("server_host_name"))
        target_format = str(params.get("target_format") or "coco").strip().lower()
        api_token = str(params.get("api_token") or "").strip()
        try:
            delivery_config = normalize_result_delivery_config(
                params.get("result_path"), params.get("result_method", "POST"), params.get("result_task_id_field"),
            )
        except ValueError as exc:
            raise ServiceError(400, str(exc)) from exc
        if not system_name or len(system_name) > 120:
            raise ServiceError(400, "Enter a connection name (up to 120 characters)")
        if target_format not in {"coco", "yolo-detection", "labelme", "isat"}:
            raise ServiceError(400, "Choose a supported annotation format")
        if len(api_token) > 4096 or any(ord(char) < 32 for char in api_token):
            raise ServiceError(400, "The API key is invalid")
        try:
            row = self._iwisc_domain_service().register_tenant(
                system_name=system_name,
                server_host_name=server_host_name,
                target_format=target_format,
                api_token=api_token or None,
                connector_type="rest",
                connector_config=delivery_config,
            )
        except ServiceError:
            raise
        except Exception as exc:
            raise ServiceError(500, "Could not save the external system connection") from exc
        return self._public_iwisc_tenant(row)

    @staticmethod
    def _safe_external_context(value: Any) -> dict[str, str]:
        if not isinstance(value, dict):
            return {}
        result: dict[str, str] = {}
        for key, item in list(value.items())[:3]:
            if isinstance(item, (str, int, float, bool)) or item is None:
                rendered = str(item) if item is not None else ""
            else:
                rendered = json.dumps(item, ensure_ascii=False, default=str)
            result[str(key)[:80]] = rendered[:200]
        return result

    def iwisc_tasks(self, tenant_id: str) -> list[dict[str, Any]]:
        if not _ID_PATTERN.fullmatch(str(tenant_id or "")):
            raise ServiceError(400, "Choose a valid external system")
        service = self._iwisc_domain_service()
        try:
            rows = service.get_ant_list(tenant_id)
        except Exception as exc:
            raise ServiceError(502, f"Could not load external tasks: {exc}") from exc
        try:
            local_state = {
                str(row.get("ant_id") or ""): int(row.get("ant_active", 0))
                for row in service.list_tasks(tenant_id)
            }
        except Exception:
            local_state = {}
        tasks = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            ant_id = str(row.get("ant_id") or "").strip()
            if not _EXTERNAL_TASK_ID_PATTERN.fullmatch(ant_id):
                continue
            try:
                ant_active = local_state.get(ant_id, int(row.get("ant_active", 0)))
            except (TypeError, ValueError):
                ant_active = 0
            if ant_active == 2:
                continue
            tasks.append({
                "ant_id": ant_id,
                "ant_active": ant_active,
                "ant_period": str(row.get("ant_period") or ""),
                "external_context": self._safe_external_context(row.get("external_context")),
            })
        return tasks

    @staticmethod
    def _iwisc_manifest_ref(manifest: dict[str, Any]) -> dict[str, str] | None:
        source = manifest.get("source_config") or {}
        if manifest.get("source_type") not in {"iwsc", "iwisc"} or not isinstance(source, dict):
            return None
        task_id = str(source.get("task_id") or "").strip()
        tenant_id = str(source.get("tenant_id") or "").strip()
        ant_id = str(source.get("ant_id") or "").strip()
        if not task_id or not _ID_PATTERN.fullmatch(task_id):
            return None
        if not _ID_PATTERN.fullmatch(tenant_id) or not _EXTERNAL_TASK_ID_PATTERN.fullmatch(ant_id):
            raise ServiceError(500, "The linked external task reference is invalid")
        return {"task_id": task_id, "tenant_id": tenant_id, "ant_id": ant_id}

    @staticmethod
    def _public_iwisc_task(task: dict[str, Any]) -> dict[str, Any]:
        delivery_status = task.get("delivery_status")
        return {
            "task_id": str(task.get("task_id") or ""),
            "ant_id": str(task.get("ant_id") or ""),
            "ant_active": int(task.get("ant_active") or 0),
            "annotated_by": str(task.get("annotated_by") or ""),
            "new_classification": task.get("new_classification"),
            "delivery_status": str(delivery_status.get("status") or "")
            if isinstance(delivery_status, dict) else "",
        }

    def _linked_iwisc_task(self, manifest: dict[str, Any]) -> dict[str, Any] | None:
        reference = self._iwisc_manifest_ref(manifest)
        if reference is None:
            return None
        try:
            task = self._iwisc_domain_service().get_task(reference["task_id"])
        except Exception as exc:
            raise ServiceError(409, "The linked iWISC task is no longer available") from exc
        if task.get("tenant_id") != reference["tenant_id"] or task.get("ant_id") != reference["ant_id"]:
            raise ServiceError(409, "The linked iWISC task does not match this dataset")
        return self._public_iwisc_task(task)

    def _require_open_iwisc_task(self, manifest: dict[str, Any]) -> dict[str, Any] | None:
        reference = self._iwisc_manifest_ref(manifest)
        if reference is None:
            return None
        try:
            task = self._iwisc_domain_service().get_task(reference["task_id"])
        except Exception as exc:
            raise ServiceError(409, "The linked iWISC task is no longer available") from exc
        if task.get("tenant_id") != reference["tenant_id"] or task.get("ant_id") != reference["ant_id"]:
            raise ServiceError(409, "The linked iWISC task does not match this dataset")
        if int(task.get("ant_active") or 0) == 2:
            raise ServiceError(409, "This iWISC task is complete and read-only")
        return task

    def _sync_iwisc_task_bundle(
        self, manifest_id: str, item_id: str | None = None, *, new_classification: str | None = None,
    ) -> dict[str, Any] | None:
        manifest = self._manifest(manifest_id)
        reference = self._iwisc_manifest_ref(manifest)
        if reference is None:
            return None
        task = self._require_open_iwisc_task(manifest)
        if task is None:
            return None
        domain_service = self._iwisc_domain_service()

        rows = manifest_db.get_manifest_items(self.db_path, manifest_id)
        if item_id is not None:
            if not _ID_PATTERN.fullmatch(item_id):
                raise ServiceError(400, "Invalid image identifier")
            rows = [row for row in rows if row.get("item_id") == item_id]
            if not rows:
                raise ServiceError(404, "Image not found in this dataset")

        annotation_json = task.get("annotation_json")
        annotation_json = dict(annotation_json) if isinstance(annotation_json, dict) else {}
        prior_bundle = annotation_json.get("react_sidecars")
        sidecar_items = dict(prior_bundle.get("items") or {}) if isinstance(prior_bundle, dict) else {}
        annotations = {}
        for row in rows:
            current_id = str(row.get("item_id") or "")
            path = self._local_item_path(manifest, row)
            annotation = self._read_annotation(str(path.with_suffix(".json")))
            annotations[current_id] = annotation
            sidecar_items[current_id] = {
                "image_name": path.name,
                "annotation": annotation,
            }
        classifications = self._resolved_classifications(manifest_id, rows, annotations=annotations)
        for current_id in annotations:
            sidecar_items[current_id]["classification"] = classifications[current_id]
        annotation_json["react_sidecars"] = {
            "format": "annotation-react-sidecar-bundle/v1",
            "items": sidecar_items,
        }
        try:
            return domain_service.save_annotation(
                reference["task_id"], annotation_json, new_classification=new_classification,
            )
        except Exception as exc:
            raise ServiceError(502, "The image was saved locally, but its iWISC task record could not be updated") from exc

    def complete_iwisc_task(
        self, manifest_id: str, annotated_by: str, new_classification: str | None = None,
    ) -> dict[str, Any]:
        worker_id = str(annotated_by or "").strip()
        if not worker_id or len(worker_id) > 128 or any(ord(char) < 32 for char in worker_id):
            raise ServiceError(400, "Enter a valid operator ID before completing this task")
        if new_classification is not None and not isinstance(new_classification, str):
            raise ServiceError(400, "最終分類結果必須是文字。")
        classification = (new_classification or "").strip()
        if len(classification) > 128 or any(ord(char) < 32 for char in classification):
            raise ServiceError(400, "最終分類結果最多可輸入 128 個字元，且需在同一行。")
        manifest = self._manifest(manifest_id)
        reference = self._iwisc_manifest_ref(manifest)
        if reference is None:
            raise ServiceError(400, "This dataset is not linked to an iWISC task")
        with self._annotation_lock:
            self._sync_iwisc_task_bundle(manifest_id, new_classification=classification or None)
            try:
                result = self._iwisc_domain_service().complete_task(reference["task_id"], worker_id)
            except Exception as exc:
                raise ServiceError(502, "The iWISC task could not be marked complete locally") from exc
        delivery = result.get("delivery") if isinstance(result.get("delivery"), dict) else {}
        status = str(delivery.get("status") or "unknown")
        return {
            "task": self._public_iwisc_task(result),
            "delivery": {
                "status": status,
                "error": status == "error",
            },
        }

    def _duplicate_handoff_context(self, manifest: dict[str, Any]) -> dict[str, Any] | None:
        """Read only the typed, path-free pair context beside an LV handoff folder."""
        source = manifest.get("source_config") or {}
        folder_value = source.get("folder_path") if isinstance(source, dict) else None
        if manifest.get("source_type") != "folder" or not folder_value:
            return None
        folder = Path(str(folder_value)).expanduser().resolve()
        if folder.name.lower() != "images":
            return None
        spec_path = folder.parent / "_handoff.json"
        try:
            if spec_path.is_symlink() or not spec_path.is_file() or spec_path.stat().st_size > 2_000_000:
                return None
            spec = json.loads(spec_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return None
        if not isinstance(spec, dict) or spec.get("source") != "duplicate" or spec.get("task") != "verify":
            return None
        payload = spec.get("payload")
        if not isinstance(payload, dict) or payload.get("kind") != "duplicate_pair_review":
            return None

        item_ids_by_sha: dict[str, str] = {}
        for item in manifest_db.get_manifest_items(self.db_path, str(manifest.get("manifest_id") or "")):
            sha = Path(str(item.get("file_path") or "")).stem.lower()
            if re.fullmatch(r"[0-9a-f]{64}", sha):
                item_ids_by_sha[sha] = str(item.get("item_id") or "")

        pairs = []
        raw_pairs = payload.get("pairs")
        if not isinstance(raw_pairs, list):
            return None
        for pair in raw_pairs[:200]:
            if not isinstance(pair, dict):
                continue
            left_sha = str(pair.get("left_sha256") or "").lower()
            right_sha = str(pair.get("right_sha256") or "").lower()
            left_id = item_ids_by_sha.get(left_sha)
            right_id = item_ids_by_sha.get(right_sha)
            distance = pair.get("distance")
            if (
                not left_id or not right_id
                or not re.fullmatch(r"[0-9a-f]{64}", left_sha)
                or not re.fullmatch(r"[0-9a-f]{64}", right_sha)
                or isinstance(distance, bool)
                or not isinstance(distance, (int, float))
            ):
                continue
            try:
                normalized_distance = float(distance)
            except OverflowError:
                continue
            if not math.isfinite(normalized_distance):
                continue
            pairs.append({
                "left_item_id": left_id,
                "right_item_id": right_id,
                "left_filename": (
                    str(pair.get("left_filename") or "Image")
                    .replace("\\", "/").rsplit("/", 1)[-1][:255]
                ),
                "right_filename": (
                    str(pair.get("right_filename") or "Image")
                    .replace("\\", "/").rsplit("/", 1)[-1][:255]
                ),
                "left_split": str(pair.get("left_split") or "")[:128],
                "right_split": str(pair.get("right_split") or "")[:128],
                "distance": normalized_distance,
            })
        if not pairs:
            return None
        method = payload.get("method")
        if method not in {"phash", "embedding"}:
            return None
        return {
            "handoff_id": str(spec.get("handoff_id") or "")[:128],
            "task": "verify",
            "kind": "duplicate_pair_review",
            "method": method,
            "cross_split_only": bool(payload.get("cross_split_only")),
            "instructions": str(spec.get("instructions") or "")[:500],
            "pairs": pairs,
        }

    def _sync_duplicate_handoff_answer(
        self, manifest: dict[str, Any], item: dict[str, Any], label: str,
    ) -> None:
        """Publish image-level keep/drop decisions in LV's existing answers.csv contract."""
        source = manifest.get("source_config") or {}
        folder_value = source.get("folder_path") if isinstance(source, dict) else None
        if manifest.get("source_type") != "folder" or not folder_value:
            return
        raw_images_dir = Path(str(folder_value)).expanduser()
        if raw_images_dir.is_symlink():
            return
        images_dir = raw_images_dir.resolve()
        if images_dir.name.lower() != "images":
            return
        handoff_dir = images_dir.parent
        spec_path = handoff_dir / "_handoff.json"
        try:
            if spec_path.is_symlink() or not spec_path.is_file() or spec_path.stat().st_size > 2_000_000:
                return
            spec = json.loads(spec_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return
        payload = spec.get("payload") if isinstance(spec, dict) else None
        if (
            not isinstance(spec, dict)
            or spec.get("source") != "duplicate"
            or spec.get("task") != "verify"
            or not isinstance(payload, dict)
            or payload.get("kind") != "duplicate_pair_review"
        ):
            return

        sha = Path(str(item.get("file_path") or "")).stem.lower()
        if not re.fullmatch(r"[0-9a-f]{64}", sha):
            return
        spec_items = spec.get("items")
        if not isinstance(spec_items, list):
            return
        matching_item = next((
            row for row in spec_items
            if isinstance(row, dict) and str(row.get("sha256") or "").lower() == sha
        ), None)
        if matching_item is None:
            return
        expected_image = str(matching_item.get("image") or "").replace("\\", "/")
        expected_parts = Path(expected_image).parts
        if (
            len(expected_parts) != 2
            or expected_parts[0].lower() != "images"
            or Path(expected_parts[1]).name != expected_parts[1]
            or (images_dir / expected_parts[1]).resolve() != Path(str(item.get("file_path") or "")).resolve()
        ):
            return

        answers_path = handoff_dir / "answers.csv"
        if answers_path.is_symlink():
            raise ServiceError(409, "The duplicate-review result file cannot be a symbolic link")
        answers: dict[str, str] = {}
        try:
            if answers_path.is_file():
                if answers_path.stat().st_size > 2_000_000:
                    raise ServiceError(409, "The duplicate-review result file is too large")
                with answers_path.open("r", encoding="utf-8", newline="") as handle:
                    for row in csv.DictReader(handle):
                        row_sha = str(row.get("sha256") or "").lower()
                        row_label = str(row.get("label") or "").strip()
                        if re.fullmatch(r"[0-9a-f]{64}", row_sha) and row_label:
                            answers[row_sha] = row_label
        except (OSError, UnicodeDecodeError, csv.Error) as exc:
            raise ServiceError(409, "The duplicate-review result file could not be read") from exc

        if label:
            answers[sha] = label
        else:
            answers.pop(sha, None)
        output = io.StringIO(newline="")
        writer = csv.writer(output)
        writer.writerow(["sha256", "label"])
        for answer_sha, answer_label in sorted(answers.items()):
            writer.writerow([answer_sha, answer_label])
        _atomic_text(answers_path, output.getvalue())

    def _resolved_classifications(
        self, manifest_id: str, rows: list[dict[str, Any]], *,
        annotations: dict[str, dict[str, Any]] | None = None,
    ) -> dict[str, str]:
        """Resolve explicit decisions first, including clears, then portable labels."""
        cfg = self._process("012")._cfg
        saved = cfg.load_classifications(manifest_id)
        by_path = cfg.load_classifications_by_path()
        manifest = None
        results = {}
        for row in rows:
            item_id = row["item_id"]
            value = saved.get(item_id)
            raw_path = str(row.get("file_path") or "")
            if not isinstance(value, str):
                value = by_path.get(raw_path)
            if isinstance(value, str):
                results[item_id] = value.strip()
                continue

            annotation = annotations.get(item_id) if annotations is not None else None
            path = None
            if annotation is None or by_path:
                if manifest is None:
                    manifest = self._manifest(manifest_id)
                try:
                    path = self._local_item_path(manifest, row)
                except (OSError, RuntimeError, ServiceError):
                    pass
            if path is not None:
                indexed_label = by_path.get(str(path))
                if isinstance(indexed_label, str):
                    results[item_id] = indexed_label.strip()
                    continue
            if annotation is None:
                if path is None:
                    results[item_id] = ""
                    continue
                annotation = self._read_annotation(str(path.with_suffix(".json")))
            flags = annotation.get("flags")
            label = flags.get("classification") if isinstance(flags, dict) else None
            image_name = annotation.get("imagePath")
            refers_to_image = not image_name or (
                isinstance(image_name, str) and Path(image_name.replace("\\", "/")).name == Path(raw_path).name
            )
            results[item_id] = label.strip() if isinstance(label, str) and refers_to_image else ""
        return results

    def workspace(self, manifest_id: str, settings: dict[str, Any] | None = None) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        cfg = self._process("012")._cfg
        saved = cfg.load_config()
        values = settings or {}
        result = self._process("012").execute_logic(
            {
                "manifest_id": manifest_id,
                "annotation_tool": values.get("annotation_tool", saved.get("annotation_tool", "x-anylabeling")),
                "labels": values.get("labels", saved.get("annotation_labels", [])),
                "classification_labels": values.get(
                    "classification_labels", saved.get("classification_labels", [])
                ),
                "autorefresh_enabled": bool(
                    values.get("autorefresh_enabled", saved.get("autorefresh_enabled", False))
                ),
                "autorefresh_seconds": int(
                    values.get("autorefresh_seconds", saved.get("autorefresh_seconds", 10))
                ),
            }
        )
        if result.get("mode") != "ready":
            raise ServiceError(400, "Could not open the selected dataset")
        rows = result.get("items", [])
        annotations = {row["item_id"]: self._read_annotation(row.get("ann_path") or "") for row in rows}
        classifications = self._resolved_classifications(manifest_id, rows, annotations=annotations)
        folder_root = self._display_folder_root(manifest)
        items = []
        for item in rows:
            annotation_path = item.get("ann_path") or ""
            ann = oriented_annotation(Path(str(item.get("file_path") or "")), annotations[item["item_id"]])
            classification = classifications[item["item_id"]]
            review = self._review_data(str(item.get("file_path") or ""))
            shapes = ann["shapes"]
            annotation_modified_at = ""
            if annotation_path:
                try:
                    annotation_modified_at = datetime.fromtimestamp(Path(annotation_path).stat().st_mtime, timezone.utc).isoformat()
                except OSError:
                    pass
            items.append(
                self._public_item(
                    item,
                    {
                        "has_annotation": bool(shapes or review.get("review_negative")),
                        "has_classification": bool(classification),
                        "has_bbox": bool(item.get("shape_count") or 0),
                        "shape_count": len(shapes),
                        "annotation_modified_at": annotation_modified_at,
                        "annotation_file_state": "present" if shapes else "empty" if annotation_modified_at else "missing",
                        "classification": classification,
                        **review,
                        "shapes": shapes,
                        "max_conf": self._max_confidence(shapes),
                    },
                    folder_root=folder_root,
                )
            )
        annotated = sum(item["has_annotation"] for item in items)
        return {
            "manifest_id": manifest_id,
            "manifest_name": result.get("manifest_name", manifest_id),
            "total": len(items),
            "annotated": annotated,
            "pending": len(items) - annotated,
            "labels": result.get("labels", []),
            "classification_labels": result.get("classification_labels", []),
            "annotation_tool": result.get("annotation_tool", "x-anylabeling"),
            "iwisc_task": self._linked_iwisc_task(manifest),
            "handoff_context": self._duplicate_handoff_context(manifest),
            "items": items,
        }

    def items(self, manifest_id: str, view: str = "workspace", filters: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        folder_root = self._display_folder_root(self._manifest(manifest_id))
        filters = filters or {}
        requested_filter = filters.get("filter", "全部")
        classification_filter = view == "review" and requested_filter in {"已分類", "未分類"}
        if view == "review":
            result = self._process("018").execute_logic(
                {
                    "manifest_id": manifest_id,
                    "filter": "全部" if classification_filter else requested_filter,
                    "label_filter": filters.get("label_filter", ""),
                    "review_filter": filters.get("review_filter", "全部"),
                    "cols_count": 3,
                    "show_overlay": True,
                }
            )
            rows = result.get("items", [])
        else:
            cfg = self._process("012")._cfg.load_config()
            result = self._process("012").execute_logic(
                {
                    "manifest_id": manifest_id,
                    "annotation_tool": cfg.get("annotation_tool", "x-anylabeling"),
                    "labels": cfg.get("annotation_labels", []),
                    "classification_labels": cfg.get("classification_labels", []),
                    "autorefresh_enabled": bool(cfg.get("autorefresh_enabled", False)),
                    "autorefresh_seconds": int(cfg.get("autorefresh_seconds", 10)),
                }
            )
            rows = result.get("items", [])
        annotations = {row["item_id"]: self._read_annotation(row.get("ann_path") or "") for row in rows}
        classifications = self._resolved_classifications(manifest_id, rows, annotations=annotations)
        public = []
        for row in rows:
            ann = annotations[row["item_id"]]
            classification = classifications[row["item_id"]]
            if classification_filter and bool(classification) != (requested_filter == "已分類"):
                continue
            shapes = ann.get("shapes", [])
            review = self._review_data(str(row.get("file_path") or ""))
            public.append(
                self._public_item(
                    row,
                    {
                        "has_annotation": bool(shapes or review.get("review_negative")),
                        "has_bbox": bool(row.get("has_bbox", row.get("shape_count", 0))),
                        "has_classification": bool(classification),
                        "classification": classification,
                        "shape_count": int(row.get("shape_count") or 0),
                        "labels": row.get("labels") or list(dict.fromkeys(
                            str(shape.get("label") or "") for shape in shapes if shape.get("label")
                        )),
                        "review_status": review["review_status"],
                        "review_comment": review["review_comment"],
                        "review_negative": review.get("review_negative", False),
                        "reviewer": review.get("reviewer", ""),
                        "reviewed_at": review.get("reviewed_at", ""),
                        "max_conf": self._max_confidence(shapes),
                    },
                    folder_root=folder_root,
                )
            )
        return public

    def item_detail(self, manifest_id: str, item_id: str) -> dict[str, Any]:
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        annotation_path = path.with_suffix(".json")
        annotation = oriented_annotation(path, self._read_annotation(str(annotation_path)))
        classification = self._resolved_classifications(
            manifest_id, [item], annotations={item_id: annotation}
        )[item_id]
        annotation["imagePath"] = path.name
        annotation["imageData"] = None
        review = self._review_data(str(path))
        return {
            "item": self._public_item(
                item,
                {
                    "has_annotation": bool(annotation["shapes"] or review.get("review_negative")),
                    "has_bbox": any(shape.get("shape_type") == "rectangle" for shape in annotation.get("shapes", [])),
                    "has_classification": bool(classification),
                    "shape_count": len(annotation.get("shapes", [])),
                    "classification": classification,
                    "class_source_labels": self._canvas_source_labels(manifest, path),
                    **review,
                    "labels": list(dict.fromkeys(
                        str(shape.get("label") or "") for shape in annotation.get("shapes", []) if shape.get("label")
                    )),
                    "max_conf": self._max_confidence(annotation.get("shapes", [])),
                },
                folder_root=self._display_folder_root(manifest),
            ),
            "annotation": annotation,
        }

    def image(self, manifest_id: str, item_id: str) -> tuple[bytes, str]:
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        if path.suffix.lower() in {".tif", ".tiff"}:
            preview = io.BytesIO()
            try:
                with Image.open(path) as source:
                    source.seek(0)
                    source.convert("RGB").save(preview, format="PNG")
            except (OSError, ValueError, Image.DecompressionBombError) as exc:
                raise ServiceError(422, "The selected image could not be previewed") from exc
            return preview.getvalue(), "image/png"
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        return path.read_bytes(), content_type

    def thumbnail(self, manifest_id: str, item_id: str) -> bytes:
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        if not self._thumbnail_slots.acquire(timeout=1):
            raise ServiceError(503, "縮圖仍在處理中，請稍後重試。")
        try:
            return thumbnail_jpeg(path)
        except (OSError, ValueError, Image.DecompressionBombError) as exc:
            raise ServiceError(422, "無法預覽這張影像。") from exc
        finally:
            self._thumbnail_slots.release()

    @staticmethod
    def _read_annotation(path: str) -> dict[str, Any]:
        if not path:
            return {"version": "2.4.0", "flags": {}, "shapes": []}
        annotation_path = Path(path)
        try:
            value = json.loads(annotation_path.read_text(encoding="utf-8"))
            if not isinstance(value, dict):
                return {"flags": {}, "shapes": []}
            if not isinstance(value.get("flags"), dict):
                value["flags"] = {}
            if not isinstance(value.get("shapes"), list):
                value["shapes"] = []
            else:
                value["shapes"] = [shape for shape in value["shapes"] if isinstance(shape, dict)]
            return value
        except (OSError, UnicodeError, json.JSONDecodeError):
            return {"version": "2.4.0", "flags": {}, "shapes": []}

    @staticmethod
    def _max_confidence(shapes: list[dict[str, Any]]) -> float:
        scores: list[float] = []
        for shape in shapes:
            try:
                score = float(shape.get("score"))
            except (TypeError, ValueError):
                continue
            if 0 < score <= 1:
                scores.append(score)
        return max(scores, default=0.0)

    def _review_data(self, file_path: str) -> dict[str, Any]:
        if not file_path:
            return {"review_status": "pending", "review_comment": ""}
        review_path = Path(file_path).parent / (Path(file_path).name + ".review.json")
        try:
            value = json.loads(review_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, AttributeError):
            return {"review_status": "pending", "review_comment": ""}
        if not isinstance(value, dict):
            return {"review_status": "pending", "review_comment": ""}
        status = value.get("status", "pending")
        revision = value.get("negative_sample_revision")
        negative = bool(
            status == "approved" and revision
            and revision == self._process("014").negative_sample_revision(file_path)
        )
        if revision and not negative and status == "approved":
            status = "pending"
        return {
            "review_status": status if status in ("pending", "approved", "rejected") else "pending",
            "review_comment": str(value.get("comment") or "")[:4000],
            "review_negative": negative,
            "reviewer": str(value.get("reviewer") or ""),
            "reviewed_at": str(value.get("timestamp") or ""),
        }

    def _review_status(self, file_path: str) -> str:
        return self._review_data(file_path)["review_status"]

    def save_annotation(self, manifest_id: str, item_id: str, value: dict[str, Any]) -> dict[str, Any]:
        self._require_open_iwisc_task(self._manifest(manifest_id))
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        coordinates = jpeg_coordinates(path)
        width, height = coordinates.displayed if coordinates else (item.get("width"), item.get("height"))
        if coordinates:
            value = coordinates.annotation(value)
        shapes = value.get("shapes")
        if not isinstance(shapes, list) or len(shapes) > 10000:
            raise ServiceError(400, "Annotation must contain a valid shapes list")
        checked_shapes = []
        for shape in shapes:
            if not isinstance(shape, dict):
                raise ServiceError(400, "Each annotation shape must be an object")
            copied = dict(shape)
            if not isinstance(copied.get("label", ""), str):
                raise ServiceError(400, "Shape label must be text")
            if copied.get("shape_type") == "rectangle":
                points = copied.get("points")
                if not isinstance(points, list) or len(points) not in {2, 4}:
                    raise ServiceError(400, "Rectangle shapes need two diagonal points or four corners")
                try:
                    if any(not isinstance(point, (list, tuple)) or len(point) != 2 for point in points):
                        raise ValueError
                    coordinates = [(float(x), float(y)) for x, y in points]
                    if not all(math.isfinite(value) for point in coordinates for value in point):
                        raise ValueError
                    if len(coordinates) == 2:
                        (x1, y1), (x2, y2) = coordinates
                        copied["points"] = [[x1, y1], [x2, y2]]
                    else:
                        xs, ys = zip(*coordinates)
                        x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
                        corners = [(x1, y1), (x2, y1), (x2, y2), (x1, y2)]
                        if set(coordinates) != set(corners):
                            raise ValueError
                        copied["points"] = [list(corner) for corner in corners]
                    if (
                        x1 < 0
                        or y1 < 0
                        or x2 <= x1
                        or y2 <= y1
                        or (width is not None and x2 > float(width))
                        or (height is not None and y2 > float(height))
                    ):
                        raise ValueError
                except (TypeError, ValueError, OverflowError) as exc:
                    raise ServiceError(400, "Rectangle coordinates are invalid") from exc
            checked_shapes.append(copied)
        with self._annotation_lock:
            annotation_path = path.with_suffix(".json")
            existing = self._read_annotation(str(annotation_path))
            updated = {
                **existing,
                "version": str(value.get("version") or existing.get("version") or "2.4.0"),
                "flags": value.get("flags") if isinstance(value.get("flags"), dict) else existing.get("flags", {}),
                "shapes": checked_shapes,
                "imagePath": path.name,
                "imageData": None,
                "imageHeight": int(height or value.get("imageHeight") or 0),
                "imageWidth": int(width or value.get("imageWidth") or 0),
            }
            _atomic_json(annotation_path, updated)
            self._sync_iwisc_task_bundle(manifest_id, item_id)
            review = self._review_data(str(path))
        return {"item_id": item_id, "saved": True, "shape_count": len(checked_shapes), **review}

    @staticmethod
    def _write_classification_flags(image_path: Path, label: str, score: float) -> None:
        sidecar = image_path.with_suffix(".json")
        if sidecar.is_symlink():
            raise prelabel.PrelabelError("標注檔為符號連結，請確認檔案後再套用分類。")
        if sidecar.exists():
            try:
                annotation = json.loads(sidecar.read_text(encoding="utf-8"))
                if not isinstance(annotation, dict) or not isinstance(annotation.get("shapes"), list):
                    raise ValueError
                flags = annotation.get("flags", {})
                if not isinstance(flags, dict):
                    raise ValueError
                stored_name = annotation.get("imagePath")
                if stored_name and Path(stored_name.replace("\\", "/")).name != image_path.name:
                    raise ValueError
            except (AttributeError, TypeError, ValueError) as exc:
                raise prelabel.PrelabelError("無法安全更新現有標注檔，請先檢查標注格式。") from exc
        else:
            with Image.open(image_path) as image:
                coordinates = jpeg_coordinates(image_path)
                width, height = coordinates.displayed if coordinates else image.size
            annotation = {
                "version": "2.4.0", "shapes": [], "imagePath": image_path.name,
                "imageData": None, "imageWidth": width, "imageHeight": height,
            }
            flags = {}
        annotation["flags"] = {**flags, "classification": label, "confidence": round(score, 4)}
        _atomic_json(sidecar, annotation)

    def save_classification(
        self, manifest_id: str, item_id: str, label: str, *, model_score: float | None = None,
    ) -> dict[str, Any]:
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        label = label.strip()
        cfg = self._process("012")._cfg
        with self._annotation_lock:
            self._require_open_iwisc_task(manifest)
            if model_score is not None:
                self._write_classification_flags(path, label, model_score)
            # An empty string records an explicit clear and suppresses both older
            # portable flags and the inherited label of a newly imported manifest.
            classifications = cfg.load_classifications(manifest_id)
            classifications[item_id] = label
            cfg.save_classifications(manifest_id, classifications)
            by_path = cfg.load_classifications_by_path()
            by_path[str(path)] = label
            cfg.save_classifications_by_path(by_path)
            self._sync_duplicate_handoff_answer(manifest, item, label)
            self._sync_iwisc_task_bundle(manifest_id, item_id)
        return {"item_id": item_id, "classification": label}

    def review(
        self, manifest_id: str, item_id: str, status: str, comment: str = "", *,
        negative: bool = False, clear_record: bool = False,
    ) -> dict[str, Any]:
        self._require_open_iwisc_task(self._manifest(manifest_id))
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        if status not in {"pending", "approved", "rejected"}:
            raise ServiceError(400, "Review status must be pending, approved, or rejected")
        review_path = path.parent / (path.name + ".review.json")
        value = {
            "status": status,
            "comment": str(comment)[:4000],
            "reviewer": os.environ.get("USERNAME") or os.environ.get("USER") or "unknown",
            "timestamp": datetime.now().astimezone().isoformat(timespec="seconds"),
        }
        with self._annotation_lock:
            if clear_record:
                if status != "pending" or negative:
                    raise ServiceError(400, "只有重設為待審時可以清除原審核紀錄。")
                self._require_open_iwisc_task(manifest)
                review_path.unlink(missing_ok=True)
                return {"item_id": item_id, "status": "pending", "comment": "", "review_negative": False}
            if negative:
                revision = self._process("014").negative_sample_revision(str(path))
                if status != "approved" or not revision:
                    raise ServiceError(409, "只有無標注且可讀取的圖片可以確認為負樣本。")
                value["negative_sample_revision"] = revision
            _atomic_json(review_path, value)
        return {"item_id": item_id, **{k: v for k, v in value.items() if k != "negative_sample_revision"},
                "review_negative": negative}

    def labels(self, manifest_id: str) -> dict[str, Any]:
        self._manifest(manifest_id)
        result = self._process("017").execute_logic({"manifest_id": manifest_id})
        if result.get("error"):
            raise ServiceError(400, "Could not scan labels in the selected dataset")
        rows = manifest_db.get_manifest_items(self.db_path, manifest_id)
        classifications = self._resolved_classifications(manifest_id, rows)
        return {
            "manifest_id": manifest_id,
            "label_map": {
                str(label): len(files) if isinstance(files, list) else int(files or 0)
                for label, files in result.get("label_map", {}).items()
            },
            "near_dupes": result.get("near_dupes", []),
            "total_items": result.get("total_items", 0),
            "annotated_xany": result.get("annotated_xany", 0),
            "label_counts": result.get("label_counts", {}),
            "classification_counts": dict(Counter(label for label in classifications.values() if label)),
            "export_count": result.get("export_count", 0),
        }

    def exports(self, manifest_id: str) -> list[dict[str, Any]]:
        self._manifest(manifest_id)
        return [
            {
                "export_id": row.get("export_id", ""),
                "format": row.get("format") or row.get("export_format", ""),
                "item_count": row.get("item_count", 0),
                "created_at": row.get("created_at", ""),
                "output_path": row.get("output_path", ""),
            }
            for row in manifest_db.get_exports(self.db_path, manifest_id)
        ]

    def reveal_export(self, manifest_id: str, export_id: str) -> dict[str, Any]:
        self._manifest(manifest_id)
        export = next((row for row in manifest_db.get_exports(self.db_path, manifest_id) if row["export_id"] == export_id), None)
        if not export or not export.get("output_path"):
            raise ServiceError(404, "找不到這筆匯出記錄。")
        path = Path(export["output_path"]).expanduser().resolve()
        if not path.exists():
            raise ServiceError(404, "這筆匯出檔案已移動或刪除。")
        folder = path if path.is_dir() else path.parent
        try:
            if sys.platform == "win32":
                os.startfile(str(folder))
            else:
                command = "open" if sys.platform == "darwin" else "xdg-open"
                subprocess.run([command, str(folder)], check=True, timeout=8, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ServiceError(503, "本機無法開啟檔案總管。") from exc
        return {"opened": True}

    def update_labels(self, manifest_id: str, action: str, params: dict[str, Any]) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        module = self._process("017")
        context = {"manifest_id": manifest_id}
        if action == "rename":
            source, target = str(params.get("old") or ""), str(params.get("new") or "")
            operation, arguments = module.do_rename, (source, target)
            transitions = {source: target} if source and target and source != target else {}
        elif action == "merge":
            sources, target = list(params.get("sources") or []), str(params.get("target") or "")
            operation, arguments = module.do_merge, (sources, target)
            transitions = {source: target for source in sources if isinstance(source, str) and source and target and source != target}
        elif action == "delete":
            source = str(params.get("label") or "")
            operation, arguments = module.do_delete, (source,)
            transitions = {source: ""} if source else {}
        else:
            raise ServiceError(404, "Unknown label operation")

        with self._annotation_lock:
            self._require_open_iwisc_task(manifest)
            cfg = self._process("012")._cfg
            classified = cfg.load_classifications(manifest_id)
            by_path = cfg.load_classifications_by_path()
            linked = []
            if transitions and (classified or by_path):
                for row in manifest_db.get_manifest_items(self.db_path, manifest_id):
                    try:
                        path = self._local_item_path(manifest, row)
                    except (OSError, RuntimeError, ServiceError):
                        continue
                    item_id = row["item_id"]
                    path_key = str(path)
                    if classified.get(item_id) not in transitions and by_path.get(path_key) not in transitions:
                        continue
                    sidecar = path.with_suffix(".json")
                    label = self._read_annotation(str(sidecar))["flags"].get("classification")
                    if isinstance(label, str) and label in transitions:
                        linked.append((item_id, path_key, sidecar, label, transitions[label]))
            count = operation(context, *arguments)
            classified_changed = path_index_changed = False
            for item_id, path_key, sidecar, old, new in linked:
                if self._read_annotation(str(sidecar))["flags"].get("classification") != new:
                    continue
                if classified.get(item_id) == old:
                    classified[item_id] = new
                    classified_changed = True
                if by_path.get(path_key) == old:
                    by_path[path_key] = new
                    path_index_changed = True
            if classified_changed:
                cfg.save_classifications(manifest_id, classified)
            if path_index_changed:
                cfg.save_classifications_by_path(by_path)
        return {"updated": int(count), "labels": self.labels(manifest_id)}

    @staticmethod
    def _export_formats(formats: Any) -> list[str]:
        if not isinstance(formats, list) or not formats or any(
            not isinstance(fmt, str) or fmt not in EXPORT_FORMATS for fmt in formats
        ):
            raise ServiceError(400, "請選擇至少一種支援的匯出格式。")
        return list(dict.fromkeys(formats))

    @staticmethod
    def _export_policy(policy: Any) -> str:
        if policy not in ("streamlit", "qualified"):
            raise ServiceError(400, "請選擇支援的匯出規則。")
        return policy

    def export_preview(
        self, manifest_id: str, formats: list[str], policy: str = "qualified", *, approved_only: bool = False,
    ) -> dict[str, Any]:
        self._manifest(manifest_id)
        with self._annotation_lock:
            items = manifest_db.get_manifest_items(self.db_path, manifest_id)
            classifications = self._resolved_classifications(manifest_id, items)
            return self._process("014").preview_react_export(
                manifest_id, self._export_formats(formats), classifications=classifications, policy=self._export_policy(policy),
                approved_only=approved_only,
            )

    def export(self, manifest_id: str, params: dict[str, Any]) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        if "output_grant_id" in params:
            directory = self.resolve_directory(params, "export_dir", "output_grant_id")
            source = self._display_folder_root(manifest)
            if source is not None and Path(directory).is_relative_to(source):
                raise ServiceError(400, "請選擇影像來源以外的獨立匯出資料夾。")
            params = {**params, "export_dir": directory}
        formats = self._export_formats(params.get("export_formats", ["coco_json"]))
        policy = self._export_policy(params.get("scope_policy", "qualified"))
        approved_only = params.get("approved_only", False)
        if not isinstance(approved_only, bool):
            raise ServiceError(400, "請選擇有效的核准匯出範圍。")
        revision = params.get("scope_revision", "")
        if not isinstance(revision, str) or ((approved_only or revision) and not re.fullmatch(r"[0-9a-f]{64}", revision)):
            raise ServiceError(400, "請重新確認匯出範圍。")
        with self._annotation_lock:
            items = manifest_db.get_manifest_items(self.db_path, manifest_id)
            result = self._process("014").execute_logic({
                **params,
                "manifest_id": manifest_id,
                "export_formats": formats,
                "react_scope": {
                    "allow_partial": params.get("allow_partial") is True,
                    "revision": revision,
                    "policy": policy,
                    "approved_only": approved_only,
                },
            }, classification_lookup=self._resolved_classifications(manifest_id, items))
        result.pop("export_dir", None)
        result.pop("export_paths", None)
        result["handoff_delivered"] = bool(result.pop("lv_handoff_closed", None))
        if result.get("mode") == "error":
            result["error"] = "Export failed. Check the local log for details."
        return result

    def external_tool_paths(self, tool_id: str | None = None, executable: str = "") -> dict[str, Any]:
        try:
            paths = self.external_tools.paths() if tool_id is None else self.external_tools.save_path(tool_id, executable)
        except ExternalToolWorkflowError as exc:
            raise ServiceError(exc.status, exc.message) from exc
        return {"paths": paths}

    def _external_annotation_callbacks(
        self, manifest_id: str,
    ) -> tuple[Callable[[str], Path], Callable[[str, dict[str, Any]], None]]:
        def locate(item_id: str) -> Path:
            try:
                item_manifest, item = self._raw_item(manifest_id, item_id)
                return self._local_item_path(item_manifest, item)
            except ServiceError as exc:
                raise ValueError(exc.message) from exc

        def write(item_id: str, annotation: dict[str, Any]) -> None:
            try:
                self.save_annotation(manifest_id, item_id, annotation)
            except ServiceError as exc:
                raise ValueError(exc.message) from exc

        return locate, write

    def _sync_external_after_exit(self, manifest_id: str, process: subprocess.Popen) -> None:
        try:
            with self._annotation_lock:
                locate, write = self._external_annotation_callbacks(manifest_id)
                self.external_tools.sync_exited(manifest_id, process, locate, write)
        except ExternalToolWorkflowError:
            # The staged sidecars are still available for an explicit retry.
            pass

    def external_tool_session(self, manifest_id: str, action: str = "status", enhanced: bool = False) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        if action != "status":
            self._require_open_iwisc_task(manifest)
        locate, write = self._external_annotation_callbacks(manifest_id)
        try:
            with self._annotation_lock:
                if action == "status":
                    return self.external_tools.status(manifest_id)
                if action == "start":
                    items = [(item["item_id"], self._local_item_path(manifest, item))
                             for item in manifest_db.get_manifest_items(self.db_path, manifest_id)]
                    labels = self._process("012")._cfg.load_config().get("annotation_labels", [])
                    return self.external_tools.start(manifest_id, items, labels, enhanced)
                if action == "browse":
                    return self.external_tools.browse(manifest_id)
                if action == "sync":
                    return self.external_tools.sync(manifest_id, locate, write)
                if action == "stop":
                    return self.external_tools.stop(manifest_id, locate, write)
        except ExternalToolWorkflowError as exc:
            raise ServiceError(exc.status, exc.message) from exc
        raise ServiceError(400, "無法辨識這個外部標注操作。")

    def launch_tool(
        self,
        manifest_id: str,
        item_id: str,
        tool_id: str,
        executable_override: str = "",
    ) -> dict[str, Any]:
        if tool_id not in TOOLS:
            raise ServiceError(400, "Unsupported annotation tool")
        with self._annotation_lock:
            manifest, item = self._raw_item(manifest_id, item_id)
            self._require_open_iwisc_task(manifest)
            result = {"launched": True, "tool": tool_id, "item_id": item_id}
            try:
                if tool_id == "x-anylabeling" and self.external_tools.open_staged_image(manifest_id, item_id, executable_override):
                    return {**result, "managed_folder": True}
            except ExternalToolWorkflowError as exc:
                raise ServiceError(exc.status, exc.message) from exc

            path = self._local_item_path(manifest, item)
            try:
                from domain.tools.registry import get_tool_registry

                labels = self._process("012")._cfg.load_config().get("annotation_labels", [])
                options = self.external_tools.launch_options(tool_id, manifest_id, labels, executable_override)
                _tool, adapter = get_tool_registry().get(tool_id)
                error = adapter.launch_file(str(path), options)
            except ExternalToolWorkflowError as exc:
                raise ServiceError(exc.status, exc.message) from exc
            except Exception as exc:  # tool installation is optional
                raise ServiceError(503, "The selected annotation tool could not be started") from exc
            if error:
                raise ServiceError(503, "無法啟動外部標注工具。請在標注設定確認執行檔路徑與安裝狀態。")
            return result

    def store_yolo_model(
        self, filename: str, reader: Callable[[int], bytes], content_length: int
    ) -> dict[str, Any]:
        """Copy a user-selected model into app data without exposing its path."""
        if not isinstance(filename, str):
            raise ServiceError(400, "Select a local model file")
        display_name = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()
        display_name = "".join(char for char in display_name if char.isprintable())[:255]
        suffix = Path(display_name).suffix.lower()
        if not display_name or suffix not in _YOLO_MODEL_SUFFIXES | _CLASSIFIER_MODEL_SUFFIXES:
            raise ServiceError(415, "Choose a .pt, .pth, .onnx, or .engine model file")
        if content_length <= 0:
            raise ServiceError(400, "The selected model file is empty")
        if content_length > MAX_LOCAL_MODEL_BYTES:
            raise ServiceError(413, "The selected model file exceeds the 256 MiB limit")

        app_data = self.data_dir.resolve()
        model_dir = app_data / "models" / "yolo"
        if any(path.is_symlink() for path in (app_data / "models", model_dir)):
            raise ServiceError(409, "The local model storage directory is not safe to use")
        try:
            model_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise ServiceError(507, "The selected model could not be stored in app data") from exc
        try:
            model_dir.resolve().relative_to(app_data)
        except ValueError as exc:
            raise ServiceError(409, "The local model storage directory is not safe to use") from exc

        fd, temporary_name = tempfile.mkstemp(prefix=".model-upload-", suffix=".tmp", dir=model_dir)
        temporary_path = Path(temporary_name)
        digest = hashlib.sha256()
        remaining = content_length
        try:
            with os.fdopen(fd, "wb") as target:
                while remaining:
                    chunk = reader(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ServiceError(400, "The model upload ended before its declared size")
                    target.write(chunk)
                    digest.update(chunk)
                    remaining -= len(chunk)
                target.flush()
                os.fsync(target.fileno())

            model_hash = digest.hexdigest()
            destination = model_dir / f"{model_hash}{suffix}"
            if destination.is_symlink():
                raise ServiceError(409, "The existing local model entry is not safe to use")
            if destination.exists():
                if not destination.is_file() or destination.stat().st_size != content_length:
                    raise ServiceError(409, "The existing local model entry failed its integrity check")
                existing_digest = hashlib.sha256()
                with destination.open("rb") as existing_model:
                    for chunk in iter(lambda: existing_model.read(1024 * 1024), b""):
                        existing_digest.update(chunk)
                if existing_digest.hexdigest() != model_hash:
                    raise ServiceError(409, "The existing local model entry failed its integrity check")
                temporary_path.unlink()
            else:
                os.replace(temporary_path, destination)
            return {
                "model_ref": f"local-model:{model_hash}{suffix}",
                "name": display_name,
                "size_bytes": content_length,
            }
        except ServiceError:
            raise
        except OSError as exc:
            raise ServiceError(507, "The selected model could not be stored in app data") from exc
        finally:
            temporary_path.unlink(missing_ok=True)

    def _resolve_yolo_model_path(self, model_value: str) -> Path:
        reference = _LOCAL_MODEL_REF.fullmatch(model_value)
        if reference:
            app_data = self.data_dir.resolve()
            stored_dir = app_data / "models" / "yolo"
            if any(path.is_symlink() for path in (app_data / "models", stored_dir)):
                raise ServiceError(400, "Select a local YOLO model file")
            model_dir = stored_dir.resolve()
            try:
                model_dir.relative_to(app_data)
            except ValueError as exc:
                raise ServiceError(400, "Select a local YOLO model file") from exc
            stored_path = model_dir / f"{reference.group(1)}{reference.group(2)}"
            path = stored_path.resolve()
            if stored_path.is_symlink() or path.parent != model_dir or not path.is_file():
                raise ServiceError(400, "Select a local YOLO model file")
            return path
        path = Path(model_value).expanduser().resolve()
        if not path.is_file():
            raise ServiceError(400, "Select a local YOLO model file")
        return path

    def _managed_python_directory(self) -> Path:
        app_data = self.data_dir.resolve()
        models = app_data / "models"
        directory = models / "python"
        if models.is_symlink() or directory.is_symlink():
            raise ServiceError(409, "Python 腳本儲存位置無法使用。請檢查本機應用程式資料夾。")
        try:
            directory.resolve().relative_to(app_data)
        except (OSError, RuntimeError, ValueError) as exc:
            raise ServiceError(409, "Python 腳本儲存位置無法使用。請檢查本機應用程式資料夾。") from exc
        return directory

    def store_python_script(self, filename: str, reader: Callable[[int], bytes], content_length: int) -> dict[str, Any]:
        """Import source into private application data. No script is executed here."""
        name = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()
        name = "".join(char for char in name if char.isprintable())
        if Path(name).suffix.lower() != ".py":
            raise ServiceError(415, "請選擇 .py 格式的 Python 腳本。")
        name = name[:-3][:125] + name[-3:]
        if not 0 < content_length <= MAX_LOCAL_SCRIPT_BYTES:
            raise ServiceError(413, "請選擇小於 256 KiB 且非空白的 Python 腳本。")
        source = reader(content_length)
        if len(source) != content_length:
            raise ServiceError(400, "腳本未完整匯入，請重新選取檔案。")
        try:
            text = source.decode("utf-8-sig")
            compile(text, "<adapter>", "exec", flags=ast.PyCF_ONLY_AST)
        except UnicodeError as exc:
            raise ServiceError(400, "請先將 Python 腳本儲存為 UTF-8 編碼。") from exc
        except (SyntaxError, ValueError, RecursionError) as exc:
            location = f"第 {exc.lineno} 行" if isinstance(exc, SyntaxError) and exc.lineno else "檔案"
            raise ServiceError(400, f"Python 腳本的{location}無法解析。請修正語法後再匯入。") from exc
        if not text.strip():
            raise ServiceError(400, "這份 Python 腳本是空白的，請選擇有程式內容的檔案。")
        directory = self._managed_python_directory()
        digest = hashlib.sha256(source).hexdigest()
        destination = directory / f"{digest}.py"
        try:
            directory.mkdir(parents=True, exist_ok=True)
            if destination.is_symlink():
                raise ServiceError(409, "已有同名腳本，無法驗證完整性。")
            if not destination.exists():
                fd, temporary_name = tempfile.mkstemp(prefix=".script-upload-", suffix=".tmp", dir=directory)
                temporary = Path(temporary_name)
                try:
                    with os.fdopen(fd, "wb") as target:
                        target.write(source)
                    os.replace(temporary, destination)
                finally:
                    temporary.unlink(missing_ok=True)
            elif not destination.is_file() or destination.stat().st_size != len(source) or destination.read_bytes() != source:
                raise ServiceError(409, "已匯入的 Python 腳本已變更。請檢查應用程式資料夾。")
        except OSError as exc:
            raise ServiceError(507, "無法儲存 Python 腳本。請檢查可用空間與資料夾權限。") from exc
        return {"script_ref": f"local-script:{digest}.py", "name": name, "size_bytes": content_length}

    def _configured_yolo(self, params: dict[str, Any]) -> Path:
        try:
            path = self._resolve_yolo_model_path(str(params.get("model_path") or "").strip())
        except (OSError, ValueError, RuntimeError, ServiceError) as exc:
            raise prelabel.PrelabelError("找不到 YOLO 模型。請匯入模型檔，或輸入有效的本機路徑。") from exc
        if path.suffix.lower() not in _YOLO_MODEL_SUFFIXES:
            raise prelabel.PrelabelError("請選擇 .pt、.onnx 或 .engine 格式的 YOLO 模型。")
        return path

    def _configured_classifier(self, params: dict[str, Any]) -> Path:
        try:
            path = self._resolve_yolo_model_path(str(params.get("model_path") or "").strip())
        except (OSError, ValueError, RuntimeError, ServiceError) as exc:
            raise prelabel.PrelabelError("找不到 PyTorch 分類模型。請匯入模型檔，或輸入有效的本機路徑。") from exc
        if path.suffix.lower() not in _CLASSIFIER_MODEL_SUFFIXES:
            raise prelabel.PrelabelError("請選擇 .pt 或 .pth 格式的 PyTorch 分類模型。")
        return path

    def _configured_python(self, params: dict[str, Any]) -> tuple[Path, str]:
        value = str(params.get("script_path") or "").strip()
        reference = _LOCAL_PYTHON_SCRIPT_REF.fullmatch(value)
        if reference:
            script = self._managed_python_directory() / f"{reference.group(1)}.py"
            try:
                valid = (not script.is_symlink() and script.is_file() and
                         script.stat().st_size <= MAX_LOCAL_SCRIPT_BYTES and
                         hashlib.sha256(script.read_bytes()).hexdigest() == reference.group(1))
            except OSError:
                valid = False
            if not valid:
                raise prelabel.PrelabelError("找不到匯入的 Python 腳本或內容已變更。請重新匯入原始檔案。")
        else:
            try:
                script = Path(value).expanduser().resolve()
                valid = script.suffix.lower() == ".py" and script.is_file()
            except (OSError, ValueError, RuntimeError):
                valid = False
            if not valid:
                raise prelabel.PrelabelError("找不到 Python 腳本。請選擇 .py 檔案，或輸入有效的本機路徑。")
        interpreter = prelabel.python_interpreter(str(params.get("python_path") or "").strip())
        if not os.access(interpreter, os.X_OK):
            raise prelabel.PrelabelError("無法執行 Python。請選擇虛擬環境中的 Python 執行檔，或使用預設環境。")
        return script, interpreter

    def check_model_setup(self, params: dict[str, Any]) -> dict[str, Any]:
        """Check selected files and runtime availability without loading model code."""
        try:
            if params.get("provider") == "yolo":
                self._configured_yolo(params)
                if "ultralytics" not in sys.modules and importlib.util.find_spec("ultralytics") is None:
                    raise prelabel.PrelabelError("已找到模型檔。請在服務的 Python 環境執行 pip install -r requirements-web-ai.txt，再重新啟動服務。")
                return {"message": "已找到模型檔和 Ultralytics。試跑一張可驗證模型相容性。"}
            if params.get("provider") == "python":
                self._configured_python(params)
                return {"message": "已找到腳本與 Python。試跑一張可檢查相依套件與輸出格式。"}
            if params.get("provider") == "classifier":
                self._configured_classifier(params)
                if any(module not in sys.modules and importlib.util.find_spec(module) is None
                       for module in ("torch", "torchvision")):
                    raise prelabel.PrelabelError("已找到模型檔。請先在服務的 Python 環境安裝 PyTorch 和 torchvision，再重新啟動服務。")
                return {"message": "已找到分類模型檔和 PyTorch。試跑一張可驗證模型相容性。"}
            raise prelabel.PrelabelError("請選擇 YOLO、PyTorch 分類器或 Python 作為預標注來源。")
        except prelabel.PrelabelError as exc:
            raise ServiceError(400, str(exc)) from exc

    @staticmethod
    def _prediction_ids(value: Any) -> list[str]:
        if not isinstance(value, list) or not value or any(
            not isinstance(item_id, str) or not _ID_PATTERN.fullmatch(item_id) for item_id in value
        ):
            raise ServiceError(400, "請至少選一張圖片。")
        if len(value) > prelabel.MAX_PREVIEW_ITEMS:
            raise ServiceError(413, f"每批最多可預覽 {prelabel.MAX_PREVIEW_ITEMS} 張圖片。")
        return list(dict.fromkeys(value))

    @staticmethod
    def _prediction_file_digest(path: Path) -> str | None:
        try:
            if not stat.S_ISREG(path.lstat().st_mode):
                raise prelabel.PrelabelError("標注或審核檔案不是一般檔案，請先檢查圖片資料夾。")
            with path.open("rb") as current:
                digest = hashlib.sha256()
                for chunk in iter(lambda: current.read(1024 * 1024), b""):
                    digest.update(chunk)
                return digest.hexdigest()
        except FileNotFoundError:
            return None

    def _prediction_revision(self, path: Path) -> prelabel.ImageRevision:
        stat = path.stat()
        return prelabel.ImageRevision(
            path,
            (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns),
            self._prediction_file_digest(path.with_suffix(".json")),
            self._prediction_file_digest(path.with_name(path.name + ".review.json")),
        )

    def _prediction_provider(
        self, params: dict[str, Any], confidence: float, task: prelabel.PredictionTask,
    ) -> tuple[str, str, Callable[[Path], Any]]:
        provider = params.get("provider")
        display = str(params.get("model_name") or "").replace("\\", "/").rsplit("/", 1)[-1].strip()
        display = display.encode("utf-8", errors="replace").decode("utf-8")
        try:
            if provider == "yolo":
                path = self._configured_yolo(params)
                return provider, (display or path.name)[:128], prelabel.yolo_predictor(path, confidence, task)

            if provider == "classifier":
                path = self._configured_classifier(params)
                return provider, (display or path.name)[:128], prelabel.torch_classifier(path)

            if provider == "python":
                if params.get("trust_local_script") is not True:
                    raise prelabel.PrelabelError("請確認你信任這個本機 Python 腳本再執行。")
                script, interpreter = self._configured_python(params)
                def predict(image: Path) -> Any:
                    return prelabel.predict_with_python(script, interpreter, image, task)

                return provider, (display or script.name)[:128], predict
        except prelabel.PrelabelError as exc:
            raise ServiceError(400, str(exc)) from exc
        raise ServiceError(400, "請選擇 YOLO、PyTorch 分類器或 Python 作為預標注來源。")

    def _model_preview_item(
        self,
        manifest: dict[str, Any],
        item: dict[str, Any],
        existing: str,
        predict: Callable[[Path], Any],
        confidence: float,
        task: prelabel.PredictionTask,
        previous_classification: str,
        include_approved: bool,
    ) -> prelabel.PreviewItem:
        item_id = item["item_id"]
        name = Path(str(item.get("file_path") or "")).name or item_id
        try:
            path = self._local_item_path(manifest, item)
            with self._annotation_lock:
                revision = self._prediction_revision(path)
                approved = self._review_status(str(path)) == "approved"
                if approved and not include_approved:
                    return prelabel.PreviewItem(item_id, name, "skipped", [], "影像已審核通過。")
                if existing == "skip":
                    if task == "classification" and previous_classification:
                        return prelabel.PreviewItem(item_id, name, "skipped", [], "保留既有影像分類。",
                                                    previous_classification=previous_classification)
                    if task == "detection" and revision.annotation_digest is not None:
                        return prelabel.PreviewItem(item_id, name, "skipped", [], "保留既有標注。")
            with oriented_prediction_image(path) as model_input:
                if task == "classification":
                    classification = prelabel.validate_classification(predict(model_input), confidence)
                    if classification is None:
                        return prelabel.PreviewItem(item_id, name, "empty", [], "沒有達到信心度門檻的影像分類。")
                    return prelabel.PreviewItem(item_id, name, "ready", [], revision=revision,
                                                classification=classification, previous_classification=previous_classification,
                                                overwrites_approved=approved)
                with Image.open(model_input) as source:
                    width, height = source.size
                predictions = prelabel.validate_predictions(predict(model_input), width, height, confidence)
        except prelabel.PrelabelError as exc:
            return prelabel.PreviewItem(item_id, name, "error", [], str(exc))
        except (OSError, ServiceError):
            return prelabel.PreviewItem(item_id, name, "error", [], "無法讀取影像或標注檔。請確認資料夾仍可使用。")
        except Exception:
            return prelabel.PreviewItem(item_id, name, "error", [], "模型無法處理此影像。請檢查格式或對此圖重試。")
        if not predictions:
            if existing == "replace" and revision.annotation_digest is not None:
                return prelabel.PreviewItem(
                    item_id, name, "ready", [], "套用後會清除既有物件標注。", revision=revision,
                    overwrites_approved=approved,
                )
            return prelabel.PreviewItem(item_id, name, "empty", [], "沒有達到信心度門檻的預測。")
        return prelabel.PreviewItem(
            item_id, name, "ready", predictions, revision=revision, overwrites_approved=approved,
        )

    def _prune_model_previews(self, now: float) -> None:
        for preview_id, preview in list(self._previews.items()):
            if preview.expires <= now:
                del self._previews[preview_id]

    def demo_model_preview(self, manifest_id: str, item_id: str) -> dict[str, Any]:
        """Illustrate the overlay on a real dataset image without creating an applicable preview."""
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        try:
            with Image.open(path) as image:
                coordinates = jpeg_coordinates(path)
                width, height = coordinates.displayed if coordinates else image.size
        except OSError as exc:
            raise ServiceError(400, "無法在這張圖片上顯示範例，請改選可讀取的圖片。") from exc
        prediction = {
            "label": "示範框", "shape_type": "rectangle",
            "points": [[width * 0.24, height * 0.26], [width * 0.76, height * 0.74]],
        }
        return {
            "preview_id": uuid4().hex, "model_name": "操作範例", "demo": True, "labels": [],
            "items": [prelabel.PreviewItem(item_id, path.name, "ready", [prediction]).public()],
        }

    def preview_model(self, manifest_id: str, params: dict[str, Any]) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        self._require_open_iwisc_task(manifest)
        try:
            confidence = float(params.get("confidence", 0.25))
        except (TypeError, ValueError, OverflowError) as exc:
            raise ServiceError(400, "信心度必須介於 0 和 1。") from exc
        if not 0 <= confidence <= 1:
            raise ServiceError(400, "信心度必須介於 0 和 1。")
        task = params.get("task", "classification" if params.get("provider") == "classifier" else "detection")
        if task not in ("classification", "detection") or (params.get("provider") == "classifier" and task != "classification"):
            raise ServiceError(400, "請選擇物件標注或整張圖片分類。PyTorch 分類器只支援整張分類。")
        existing = params.get("existing", "skip")
        if task == "classification" and existing not in ("skip", "replace"):
            raise ServiceError(400, "請選擇保留或覆寫既有影像分類。")
        if task == "detection" and existing not in ("skip", "append", "replace"):
            raise ServiceError(400, "請選擇略過、追加或覆蓋既有物件標注。")
        include_approved = params.get("include_approved", False)
        if type(include_approved) is not bool or (include_approved and existing != "replace"):
            raise ServiceError(400, "只可在覆蓋既有結果時納入已核准影像。")
        selected_ids = self._prediction_ids(params.get("item_ids"))
        all_items = {item["item_id"]: item for item in manifest_db.get_manifest_items(self.db_path, manifest_id)}
        if any(item_id not in all_items for item_id in selected_ids):
            raise ServiceError(400, "選取的影像不在此資料集。請重新掃描後再試。")
        annotation_keys = {
            item_id: os.path.normcase(str(Path(item["file_path"]).with_suffix(".json")))
            for item_id, item in all_items.items() if item.get("file_path")
        }
        sidecar_counts = Counter(annotation_keys.values())
        classifications = self._resolved_classifications(
            manifest_id, [all_items[item_id] for item_id in selected_ids]
        ) if task == "classification" else {}
        provider, model_name, predict = self._prediction_provider(params, confidence, task)
        if not self._prediction_slots.acquire(blocking=False):
            raise ServiceError(429, "已有預標注正在執行。請等候完成後再試。")
        items = {}
        size = 0
        try:
            for item_id in selected_ids:
                source = all_items[item_id]
                if sidecar_counts[annotation_keys.get(item_id, "")] > 1:
                    item = prelabel.PreviewItem(
                        item_id, Path(source["file_path"]).name, "error", [],
                        "同一資料夾有相同檔名的影像，會共用標注檔。請重新命名後再試。",
                    )
                else:
                    item = self._model_preview_item(
                        manifest, source, existing, predict, confidence, task, str(classifications.get(item_id) or ""),
                        include_approved,
                    )
                row_size = len(json.dumps(item.public()).encode("utf-8"))
                if size + row_size > prelabel.MAX_PREVIEW_BYTES:
                    item = prelabel.PreviewItem(item_id, item.name, "error", [], "預覽結果超出容量，請用較小的批次重試。")
                else:
                    size += row_size
                items[item_id] = item
        finally:
            self._prediction_slots.release()

        preview_id = uuid4().hex
        with self._annotation_lock:
            now = time.monotonic()
            self._prune_model_previews(now)
            if len(self._previews) >= prelabel.MAX_SAVED_PREVIEWS:
                del self._previews[next(iter(self._previews))]
            self._previews[preview_id] = prelabel.ModelPreview(
                manifest_id, provider, model_name, existing, now + prelabel.PREVIEW_TTL_SECONDS, items, task=task,
            )
        return {
            "preview_id": preview_id,
            "model_name": model_name,
            "task": task,
            "existing": existing,
            "labels": sorted({label for item in items.values() for label in item.labels()}),
            "items": [item.public() for item in items.values()],
        }

    def _model_label_map(
        self, value: Any, items: list[prelabel.PreviewItem], task: prelabel.PredictionTask,
    ) -> dict[str, str | None]:
        if not isinstance(value, dict):
            raise ServiceError(400, "請確認模型類別與標注標籤的對應。")
        config_key = "classification_labels" if task == "classification" else "annotation_labels"
        configured = self._process("012")._cfg.load_config().get(config_key, [])
        labels = {label for label in configured if isinstance(label, str)} if isinstance(configured, list) else set()
        mapped = {}
        for source in {label for item in items for label in item.labels()}:
            target = value.get(source, source)
            if target is None:
                mapped[source] = None
                continue
            if not isinstance(target, str) or not target.strip() or len(target.strip()) > 128:
                raise ServiceError(400, f"請為「{source}」選擇標籤或略過此類別。")
            target = target.strip()
            try:
                target.encode("utf-8")
            except UnicodeError as exc:
                raise ServiceError(400, f"「{source}」的對應標籤含有無效文字。") from exc
            if labels and target not in labels:
                expected = "整張影像分類" if task == "classification" else "工作區標籤"
                raise ServiceError(400, f"「{source}」尚未對應到有效的{expected}。")
            mapped[source] = target
        return mapped

    @staticmethod
    def _model_shape_identity(shape: Any) -> tuple | None:
        if not isinstance(shape, dict) or not isinstance(shape.get("points"), list):
            return None
        if not isinstance(shape.get("label"), str) or not isinstance(shape.get("shape_type"), str):
            return None
        if any(not isinstance(point, list) or len(point) != 2 or any(
            type(coordinate) not in (float, int) for coordinate in point
        ) for point in shape["points"]):
            return None
        return shape["label"], shape["shape_type"], tuple(tuple(point) for point in shape["points"])

    def _backup_model_replacement(
        self, manifest_id: str, preview_id: str, item: prelabel.PreviewItem,
        image_path: Path, original_annotation: str | None, *, previous_classification: str | None = None,
    ) -> None:
        backup_dir = self.data_dir / "prelabel-backups" / manifest_id / preview_id
        if original_annotation is not None:
            _atomic_text(backup_dir / f"{item.item_id}.json", original_annotation)
        if previous_classification is not None:
            _atomic_json(backup_dir / f"{item.item_id}.classification.json", {"classification": previous_classification})
        if not item.overwrites_approved:
            return

        review_path = image_path.with_name(image_path.name + ".review.json")
        previous_review = review_path.read_bytes()
        if item.revision is None or hashlib.sha256(previous_review).hexdigest() != item.revision.review_digest:
            raise prelabel.PrelabelError("審核已變更。請重新預覽此圖再套用。")
        _atomic_text(backup_dir / f"{item.item_id}.review.json", previous_review.decode("utf-8"))
        if self._prediction_revision(image_path) != item.revision:
            raise prelabel.PrelabelError("影像、標注或審核已變更。請重新預覽此圖再套用。")
        # Invalidate approval before writing new results. A partial disk
        # failure must not leave an unreviewed annotation marked approved.
        self.review(manifest_id, item.item_id, "pending", clear_record=True)

    def _apply_model_item(
        self,
        manifest: dict[str, Any],
        preview: prelabel.ModelPreview,
        item: prelabel.PreviewItem,
        mapped: dict[str, str | None],
        preview_id: str,
        current_classification: str,
    ) -> int | None:
        if item.revision is None:
            raise prelabel.PrelabelError("此影像沒有可套用的預測。")
        try:
            _, raw = self._raw_item(manifest["manifest_id"], item.item_id)
            path = self._local_item_path(manifest, raw)
        except ServiceError as exc:
            raise prelabel.PrelabelError("影像已移動或移除。請重新掃描資料集。") from exc
        if self._prediction_revision(path) != item.revision or (
            self._review_status(str(path)) == "approved" and not item.overwrites_approved
        ):
            raise prelabel.PrelabelError("影像、標注或審核已變更。請重新預覽此圖再套用。")
        if preview.task == "classification":
            if item.classification is None:
                return None
            target = mapped[item.classification["label"]]
            if target is None:
                return None
            if current_classification != item.previous_classification:
                raise prelabel.PrelabelError("影像分類已變更。請重新預覽此圖再套用。")
            if current_classification and preview.existing != "replace":
                raise prelabel.PrelabelError("影像已有分類，請明確允許覆寫後再重新預覽。")
            if item.overwrites_approved or (preview.existing == "replace" and current_classification):
                original = None
                if item.revision.annotation_digest is not None:
                    try:
                        original = path.with_suffix(".json").read_bytes().decode("utf-8")
                    except UnicodeError as exc:
                        raise prelabel.PrelabelError("無法安全更新現有標注檔，請先檢查標注格式。") from exc
                self._backup_model_replacement(
                    manifest["manifest_id"], preview_id, item, path, original,
                    previous_classification=current_classification,
                )
            self.save_classification(
                manifest["manifest_id"], item.item_id, target, model_score=item.classification["score"],
            )
            return 1
        suggestions = [
            {
                **shape,
                "label": mapped[shape["label"]],
                "group_id": None,
                "description": "",
                "difficult": False,
                "flags": {},
                "annotation_source": {
                    "type": "model",
                    "provider": preview.provider,
                    "model_name": preview.model_name,
                    "predicted_label": shape["label"],
                },
            }
            for shape in item.predictions
            if mapped[shape["label"]] is not None
        ]
        replacing = preview.existing == "replace"
        if not suggestions and (not replacing or item.predictions or item.revision.annotation_digest is None):
            return None
        existing = {}
        original_text = None
        if item.revision.annotation_digest is not None:
            if preview.existing not in ("append", "replace"):
                raise prelabel.PrelabelError("影像已有標注。請重新預覽並確認要追加或覆蓋。")
            try:
                original_text = path.with_suffix(".json").read_bytes().decode("utf-8")
                existing = json.loads(original_text)
                if not isinstance(existing, dict) or not isinstance(existing.get("shapes"), list):
                    raise ValueError
                stored_image = existing.get("imagePath")
                if stored_image and Path(stored_image.replace("\\", "/")).name != path.name:
                    raise ValueError
            except (TypeError, ValueError, AttributeError) as exc:
                raise prelabel.PrelabelError("無法合併現有標注檔，請先檢查檔案。") from exc
        existing = oriented_annotation(path, existing)
        current = [] if replacing else existing.get("shapes", [])
        # Repeated append previews can produce identical shapes. Keep the first copy.
        existing_shapes = {self._model_shape_identity(shape) for shape in current}
        additions = []
        for shape in suggestions:
            key = self._model_shape_identity(shape)
            if key not in existing_shapes:
                additions.append(shape)
                existing_shapes.add(key)
        if not additions and not replacing:
            return None
        with Image.open(path) as source:
            coordinates = jpeg_coordinates(path)
            width, height = coordinates.displayed if coordinates else source.size
        if replacing:
            self._backup_model_replacement(manifest["manifest_id"], preview_id, item, path, original_text)
        self.save_annotation(
            manifest["manifest_id"], item.item_id,
            {**existing, "shapes": current + additions, "imageWidth": width, "imageHeight": height},
        )
        return len(additions)

    def apply_model(self, manifest_id: str, params: dict[str, Any]) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        self._require_open_iwisc_task(manifest)
        preview_id = str(params.get("preview_id") or "")
        with self._annotation_lock:
            self._prune_model_previews(time.monotonic())
            preview = self._previews.get(preview_id)
            if preview is None or preview.manifest_id != manifest_id:
                raise ServiceError(409, "預覽已過期、已套用或不屬於此資料集。請重新預覽。")
            if preview.task == "detection" and preview.existing == "replace" and params.get("confirm_replacement") is not True:
                raise ServiceError(400, "請確認覆蓋既有物件標注後再套用。")
            ids = self._prediction_ids(params["item_ids"]) if "item_ids" in params else list(preview.items)
            if any(item_id not in preview.items for item_id in ids):
                raise ServiceError(400, "只能套用這批預覽中的影像。")
            selected = [preview.items[item_id] for item_id in ids]
            if any(item.overwrites_approved for item in selected) and (
                params.get("confirm_replacement") is not True or params.get("confirm_approved_replacement") is not True
            ):
                raise ServiceError(400, "請確認覆蓋已核准影像並重新審核後再套用。")
            mapped = self._model_label_map(params.get("label_map", {}), selected, preview.task)
            if preview.task == "classification":
                requested = set(ids)
                rows = manifest_db.get_manifest_items(self.db_path, manifest_id)
                classifications = self._resolved_classifications(
                    manifest_id, [row for row in rows if row["item_id"] in requested],
                )
            else:
                classifications = {}
            del self._previews[preview_id]

            result = {"applied": 0, "skipped": 0, "errors": 0, "detected": 0, "items": []}
            for item in selected:
                row = {"item_id": item.item_id, "name": item.name, "status": "skipped"}
                if item.status != "ready":
                    row["status"] = "error" if item.status == "error" else "skipped"
                    row["message"] = item.message
                else:
                    try:
                        count = self._apply_model_item(
                            manifest, preview, item, mapped, preview_id, classifications.get(item.item_id, ""),
                        )
                        if count is not None:
                            row["status"] = "applied"
                            result["detected"] += count
                        else:
                            row["message"] = "所有建議已略過，或已存在相同結果。"
                    except prelabel.PrelabelError as exc:
                        row.update(status="error", message=str(exc))
                    except ServiceError as exc:
                        row.update(status="error", message=exc.message)
                    except OSError:
                        row.update(status="error", message="無法儲存標注，請檢查資料夾權限或重新掃描。")
                key = "errors" if row["status"] == "error" else row["status"]
                result[key] += 1
                result["items"].append(row)
        return result

    def run_yolo(self, manifest_id: str, params: dict[str, Any]) -> dict[str, Any]:
        self._require_open_iwisc_task(self._manifest(manifest_id))
        model_path = self._resolve_yolo_model_path(str(params.get("model_path") or ""))
        try:
            confidence = float(params.get("confidence", 0.25))
        except (TypeError, ValueError) as exc:
            raise ServiceError(400, "Confidence must be a number between 0 and 1") from exc
        if not 0 <= confidence <= 1:
            raise ServiceError(400, "Confidence must be between 0 and 1")
        result = self._process("012").execute_logic({"manifest_id": manifest_id})
        items = result.get("items", [])
        selected_ids = set(params.get("item_ids") or [item.get("item_id") for item in items])
        selected = [item for item in items if item.get("item_id") in selected_ids]
        if len(selected) > 500:
            raise ServiceError(413, "Run local pre-labeling on at most 500 images at a time")
        counts = {"ok": 0, "skipped": 0, "errors": 0, "detected": 0}
        overwrite = bool(params.get("overwrite", False))
        model = None
        for item in selected:
            path = Path(item["file_path"])
            annotation_path = path.with_suffix(".json")
            if annotation_path.exists() and not overwrite:
                counts["skipped"] += 1
                continue
            if model is None:
                try:
                    # Keep the optional model runtime out of the base service
                    # bundle. It is imported only after an explicit prelabel
                    # request, and remains independently installable.
                    yolo_module = importlib.import_module("ultralytics")
                    model = yolo_module.YOLO(str(model_path))
                except Exception as exc:
                    raise ServiceError(503, "Could not load the selected local YOLO model") from exc
            try:
                with oriented_prediction_image(path) as model_input:
                    prediction = model(str(model_input), conf=confidence, verbose=False)[0]
                height, width = (int(prediction.orig_shape[0]), int(prediction.orig_shape[1]))
                shapes = []
                for box in prediction.boxes:
                    x1, y1, x2, y2 = [float(v) for v in box.xyxy[0]]
                    class_id = int(box.cls[0])
                    names = model.names
                    label = names.get(class_id, str(class_id)) if isinstance(names, dict) else str(names[class_id])
                    shapes.append(
                        {
                            "label": label,
                            "score": round(float(box.conf[0]), 4),
                            "points": [[x1, y1], [x2, y2]],
                            "group_id": None,
                            "description": "",
                            "difficult": False,
                            "shape_type": "rectangle",
                            "flags": {},
                        }
                    )
                with self._annotation_lock:
                    if annotation_path.exists() and not overwrite:
                        counts["skipped"] += 1
                        continue
                    existing = self._read_annotation(str(annotation_path))
                    existing.update(
                        {
                            "version": "1.0.0",
                            "flags": existing.get("flags", {}),
                            "shapes": shapes,
                            "imagePath": path.name,
                            "imageData": None,
                            "imageHeight": height,
                            "imageWidth": width,
                        }
                    )
                    _atomic_json(annotation_path, existing)
                counts["ok"] += 1
                counts["detected"] += len(shapes)
            except Exception:
                counts["errors"] += 1
        return counts
