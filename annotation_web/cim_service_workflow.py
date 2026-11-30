"""React workflows for explicitly sending to and re-downloading from a CIM Service."""

from __future__ import annotations

from datetime import date, datetime, timezone
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import tempfile
from typing import TYPE_CHECKING, Any
from urllib.parse import urlencode
from uuid import uuid4
import zipfile

if TYPE_CHECKING:
    from .service import AnnotationService

_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
_ARCHIVE_LIMIT = 2 * 1024**3
_UNPACKED_LIMIT = 8 * 1024**3
_ARCHIVE_FILES_LIMIT = 100_000
_FORMATS = {"none", "coco_json", "yolo_txt"}
_SYSTEMS = {"iWISC", "SMM"}
_DATA_TYPES = {"Simulation", "Issue", "Retrain"}
_LABELME_MAX_BYTES = 16 * 1024**2


def _error(status: int, message: str) -> Exception:
    from .service import ServiceError
    return ServiceError(status, message)


def _text(params: dict[str, Any], key: str, max_length: int) -> str:
    value = params.get(key, "")
    if not isinstance(value, str) or len(value) > max_length or "\0" in value:
        raise _error(400, f"欄位格式或長度不正確：{key}")
    return value.strip()


def sync_history(service: AnnotationService, manifest_id: str) -> dict[str, Any]:
    service._manifest(manifest_id)
    attempts = service._process("013")._cfg.read_sync_history(manifest_id, limit=50)
    return {"attempts": [entry for entry in reversed(attempts) if isinstance(entry, dict)]}


def sync_submit(service: AnnotationService, manifest_id: str, params: dict[str, Any]) -> dict[str, Any]:
    service._manifest(manifest_id)
    service_url = service._remote_service_url(_text(params, "service_url", 2048))
    dataset_id = _text(params, "dataset_id", 128)
    scope = _text(params, "scope", 8)
    export_format = _text(params, "export_format", 16)
    system_name = _text(params, "system_name", 32)
    data_type = _text(params, "data_type", 32)
    nt_account = _text(params, "nt_account", 128)
    description = _text(params, "description", 2000)
    if not _IDENTIFIER.fullmatch(dataset_id):
        raise _error(400, "請輸入有效的遠端資料集 ID。")
    if scope not in {"full", "partial"} or export_format not in _FORMATS:
        raise _error(400, "請選擇送出範圍和訓練格式。")
    if system_name not in _SYSTEMS or data_type not in _DATA_TYPES or not nt_account or any(ord(char) < 32 for char in nt_account):
        raise _error(400, "請填寫系統、資料類型和有效的 NT Account。")

    start = datetime.now(timezone.utc)
    metadata = {
        "system_name": system_name,
        "data_type": data_type,
        "nt_account": nt_account,
        "timestamp": start.astimezone().strftime("%Y-%m-%d %H:%M:%S"),
        "description": description,
    }
    process = service._process("013")
    with service._annotation_lock:
        try:
            result = process.execute_logic({
                "manifest_id": manifest_id, "dataset_id": dataset_id, "service_url": service_url,
                "scope": scope, "export_format": export_format, "record_history": False, **metadata,
            })
        except (OSError, ValueError, KeyError, TypeError) as exc:
            result = {"mode": "error", "error": f"同步中斷：{exc}"}
        export_status = str(result.get("export_upload_status") or "")
        mode = result.get("mode")
        if mode == "done" and export_status.startswith("failed"):
            mode = "partial_fail"
        result = {**result, "mode": mode}
        attempt = {
            "attempt_id": uuid4().hex,
            "submit_id": result.get("submit_id", ""),
            "dataset_id": dataset_id,
            "service_url": service_url,
            "scope": scope,
            "scope_count": result.get("scope_count", 0),
            "ok_count": result.get("ok_count", 0),
            "failed_count": result.get("failed_count", 0),
            "formats": [export_format] if export_format != "none" else [],
            "export_upload_status": export_status,
            "error": result.get("error"),
            "status": "ok" if mode == "done" else mode,
            "started_at": result.get("started_at") or start.isoformat(),
            "finished_at": result.get("finished_at") or datetime.now(timezone.utc).isoformat(),
            **metadata,
        }
        try:
            process._cfg.append_sync_history(manifest_id, attempt)
        except OSError:
            return {**result, "history_error": "無法保存本次同步記錄。畫面仍顯示已收到的送出結果。"}
        return {**result, "attempt_id": attempt["attempt_id"]}


def query_submissions(service: AnnotationService, params: dict[str, Any]) -> dict[str, Any]:
    start = _text(params, "date_from", 10)
    end = _text(params, "date_to", 10)
    try:
        if any(value and date.fromisoformat(value).isoformat() != value for value in (start, end)):
            raise ValueError
        if start and end and start > end:
            raise ValueError
    except ValueError as exc:
        raise _error(400, "請選擇有效的日期區間。") from exc
    page = params.get("page", 1)
    if type(page) is not int or not 1 <= page <= 100_000:
        raise _error(400, "頁碼無效。")
    result = service._process("020").list_submissions({
        "service_url": service._remote_service_url(_text(params, "service_url", 2048)),
        "nt_account": _text(params, "nt_account", 128),
        "system_name": _text(params, "system_name", 32),
        "data_type": _text(params, "data_type", 32),
        "date_from": start, "date_to": end, "page": page,
    })
    if result.get("mode") != "ok":
        raise _error(502, str(result.get("error") or "無法查詢上傳批次。"))
    if (
        type(result.get("total")) is not int or result["total"] < 0
        or type(result.get("page")) is not int or result["page"] < 1
        or type(result.get("page_size")) is not int or result["page_size"] < 1
        or not isinstance(result.get("items"), list)
    ):
        raise _error(502, "Service 回傳的上傳批次格式不正確。")
    result["items"] = [item for item in result["items"] if isinstance(item, dict) and isinstance(item.get("submit_id"), str)]
    return result


def _extract_archive(archive: Path, destination: Path) -> None:
    with zipfile.ZipFile(archive) as bundle:
        entries = bundle.infolist()
        if len(entries) > _ARCHIVE_FILES_LIMIT or sum(entry.file_size for entry in entries) > _UNPACKED_LIMIT:
            raise ValueError("解壓縮後的檔案數或容量超過上限")
        for entry in entries:
            name = entry.filename
            path = PurePosixPath(name)
            if (
                not path.parts or path.is_absolute() or ".." in path.parts or "\\" in name or ":" in name
                or any(not part.strip(". ") or any(ord(char) < 32 for char in part) for part in path.parts)
                or stat.S_IFMT(entry.external_attr >> 16) not in {0, stat.S_IFREG, stat.S_IFDIR}
            ):
                raise ValueError("壓縮檔包含無效的路徑")
            target = destination.joinpath(*path.parts)
            if entry.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with bundle.open(entry) as source, target.open("xb") as output:
                    shutil.copyfileobj(source, output)


def _join_sidecars(root: Path, image_paths: list[Path]) -> None:
    image_root = root / "images"
    annotation_root = root / "annotations"
    if not image_root.is_dir() or not annotation_root.is_dir():
        return
    for image in image_paths:
        if not image.is_relative_to(image_root):
            continue
        adjacent = image.with_suffix(".json")
        source = (annotation_root / image.relative_to(image_root)).with_suffix(".json")
        if adjacent.exists() or not source.is_file() or source.stat().st_size > _LABELME_MAX_BYTES:
            continue
        try:
            content = json.loads(source.read_text(encoding="utf-8"))
        except (ValueError, UnicodeError):
            continue
        if isinstance(content, dict) and isinstance(content.get("shapes"), list):
            shutil.copyfile(source, adjacent)


def download_submission(service: AnnotationService, params: dict[str, Any]) -> dict[str, Any]:
    from .service import IMAGE_EXTENSIONS, ServiceError

    submit_id = _text(params, "submit_id", 128)
    if not _IDENTIFIER.fullmatch(submit_id):
        raise _error(400, "請選擇有效的上傳批次。")
    service_url = service._remote_service_url(_text(params, "service_url", 2048))
    query = urlencode({"nt_account": _text(params, "nt_account", 128)})
    url = f"{service_url}/api/v1/submissions/{submit_id}/download?{query}"
    root = service.data_dir / "cim-submissions"
    if root.is_symlink():
        raise _error(409, "無法安全使用本機下載資料夾。")
    try:
        root.mkdir(parents=True, exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix="download-", dir=root))
    except OSError as exc:
        raise _error(507, "無法建立本機下載資料夾。") from exc

    destination = root / f"{submit_id}-{uuid4().hex[:10]}"
    manifest = None
    ingest_error = None
    try:
        archive = staging / "submission.zip"
        size = service._process("020")._download_stream(url, archive, max_bytes=_ARCHIVE_LIMIT)
        extract_dir = staging / "contents"
        extract_dir.mkdir()
        _extract_archive(archive, extract_dir)
        image_paths = [path for path in extract_dir.rglob("*") if path.suffix.lower() in IMAGE_EXTENSIONS and path.is_file()]
        _join_sidecars(extract_dir, image_paths)
        staging.rename(destination)
        if image_paths:
            try:
                manifest = service.create_dataset({"mode": "local", "folder_path": str(destination / "contents"),
                    "manifest_name": f"CIM · {submit_id}", "recursive": True})
            except ServiceError as exc:
                ingest_error = exc.message
    except (OSError, RuntimeError, ValueError, zipfile.BadZipFile, NotImplementedError) as exc:
        raise _error(502, f"無法下載或解壓上傳批次：{exc}") from exc
    finally:
        shutil.rmtree(staging, ignore_errors=True)

    return {"mode": "done", "submit_id": submit_id, "size_bytes": size,
        "zip_path": str(destination / "submission.zip"), "extract_dir": str(destination / "contents"),
        "manifest": manifest, "ingest_error": ingest_error}
