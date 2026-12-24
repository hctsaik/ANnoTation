from __future__ import annotations

import argparse
import os
import hmac
import json
import mimetypes
import re
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from . import cim_service_workflow, folder_picker, legacy_manifest_import, legacy_video_import, nativeapp_folders
from .extensions import ExtensionError
from .asset_queue import AssetQueue
from .projects import Projects
from .inline_sam import InlineSam
from .annotation_assistant import AnnotationAssistant
from .workbench_preferences import WorkbenchPreferences
from .segmentation_handoff import SegmentationHandoffs
from .service import AnnotationService, EnhancementPreviews, ExtensionPreviews, MAX_LOCAL_MODEL_BYTES, MAX_LOCAL_SCRIPT_BYTES, ServiceError


_MAX_BODY = 10 * 1024 * 1024
_DEFAULT_DEV_ORIGINS = {"http://127.0.0.1:5173", "http://localhost:5173"}


def _watch_parent_process(server: ThreadingHTTPServer, parent_pid: int) -> None:
    """Stop the service if its desktop host exits without orderly cleanup."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        handle = kernel32.OpenProcess(0x00100000, False, parent_pid)  # SYNCHRONIZE
        if handle:
            try:
                while True:
                    result = kernel32.WaitForSingleObject(handle, 500)
                    if result == 0:  # WAIT_OBJECT_0
                        server.shutdown()
                        return
                    if result != 0x00000102:  # WAIT_TIMEOUT
                        break
            finally:
                kernel32.CloseHandle(handle)

    while True:
        try:
            os.kill(parent_pid, 0)
        except PermissionError:
            pass
        except OSError:
            server.shutdown()
            return
        time.sleep(0.5)


def make_handler(
    service: AnnotationService,
    token: str,
    static_dir: Path,
    allowed_origins: set[str],
    *, inline_sam: InlineSam | None = None,
) -> type[BaseHTTPRequestHandler]:
    projects = Projects(service)
    asset_queue = AssetQueue(service)
    preferences = WorkbenchPreferences(service.data_dir)
    segmentation_handoffs = SegmentationHandoffs(service)
    sam = inline_sam or InlineSam(service)
    assistant = AnnotationAssistant(service, sam)
    prediction_session = extension_session = object()
    previews = EnhancementPreviews(service, extension_session)
    trials = ExtensionPreviews(service,extension_session)

    class Handler(BaseHTTPRequestHandler):
        server_version = "ANnoTationWeb/1.0"

        def log_message(self, fmt: str, *args: Any) -> None:
            sys.stderr.write("[annotation-web] " + (fmt % args) + "\n")

        def _origin(self) -> str:
            return self.headers.get("Origin", "")

        def _check_host(self) -> bool:
            host = self.headers.get("Host", "").lower().split(":", 1)[0].strip("[]")
            return host in {"localhost", "127.0.0.1", "::1", "tauri.localhost"}

        def _check_origin(self) -> bool:
            origin = self._origin()
            if not origin:
                return True
            if origin in allowed_origins:
                return True
            if origin == f"http://{self.headers.get('Host', '')}" and self._check_host():
                return True
            return origin in {"tauri://localhost", "http://tauri.localhost"}

        def _cors_headers(self) -> None:
            origin = self._origin()
            if origin and self._check_origin():
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")

        def _send(
            self, status: int, body: bytes, content_type: str = "application/json; charset=utf-8",
            *, image_revision: str | None = None,
        ) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            if image_revision is not None:
                self.send_header("X-Image-Revision", image_revision)
                self.send_header("Access-Control-Expose-Headers", "X-Image-Revision")
            self._cors_headers()
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status: int, value: dict[str, Any]) -> None:
            self._send(status, json.dumps(value, ensure_ascii=False).encode("utf-8"))

        def _read_json(self, limit=_MAX_BODY) -> dict[str, Any]:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError as exc:
                raise ServiceError(400, "Invalid request length") from exc
            if length < 0 or length > limit:
                raise ServiceError(413, "Request body is too large")
            try:
                value = json.loads(self.rfile.read(length) or b"{}")
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                raise ServiceError(400, "Request body must be valid JSON") from exc
            if not isinstance(value, dict):
                raise ServiceError(400, "Request body must be a JSON object")
            return value

        def _annotation_if_match(self) -> str | None:
            values = self.headers.get_all("If-Match")
            if values is None:
                return None  # Legacy clients do not send a precondition.
            match = re.fullmatch(r'"([0-9a-f]{64})"', values[0].strip(" \t"))
            if len(values) != 1 or not match:
                raise ServiceError(400, "If-Match 必須是單一以雙引號包住的標注版本。")
            return match.group(1)

        def _require_managed_folder(self, body: dict[str, Any], grant_field: str) -> None:
            if service.folder_grant_resolver is not None and grant_field not in body:
                raise ServiceError(403, "請使用 NativeApp 選擇資料夾並授權存取。")

        def _legacy_media_root(self, body: dict[str, Any], field: str) -> dict[str, Any]:
            if "media_folder_grant_id" not in body:
                return body
            return {**body, field: service.resolve_directory(body, field, "media_folder_grant_id")}

        def _authorize(self) -> bool:
            if not self._check_host():
                self._json(403, {"error": "Requests must use the local ANnoTation host"})
                return False
            if not self._check_origin():
                self._json(403, {"error": "This browser origin is not allowed"})
                return False
            if not hmac.compare_digest(self.headers.get("X-Annotation-Token", ""), token):
                self._json(401, {"error": "Missing or invalid local session token"})
                return False
            return True

        def _segments(self) -> tuple[list[str], dict[str, list[str]]]:
            parsed = urlsplit(self.path)
            return [unquote(part) for part in parsed.path.strip("/").split("/") if part], parse_qs(parsed.query)

        def _static(self, url_path: str) -> None:
            if url_path in {"", "/"}:
                relative = "index.html"
            else:
                relative = unquote(url_path.lstrip("/"))
            root = static_dir.resolve()
            candidate = (root / relative).resolve()
            try:
                candidate.relative_to(root)
            except ValueError:
                self._json(404, {"error": "Not found"})
                return
            if not candidate.is_file():
                candidate = root / "index.html"
            if not candidate.is_file():
                self._json(503, {"error": "Build the React app with npm run build before launching the local server"})
                return
            content_type = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
            self._send(200, candidate.read_bytes(), content_type)

        def do_OPTIONS(self) -> None:
            if not self._check_host() or not self._check_origin():
                self._json(403, {"error": "This browser origin is not allowed"})
                return
            self.send_response(204)
            self._cors_headers()
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Annotation-Token, If-Match")
            self.send_header("Access-Control-Max-Age", "600")
            self.end_headers()

        def do_GET(self) -> None:
            parts, query = self._segments()
            if parts == ["api", "health"]:
                self._json(200, {"ok": True, "app": "annotation"})
                return
            if parts == ["api", "session"]:
                if not self._check_host() or not self._check_origin():
                    self._json(403, {"error": "This browser origin is not allowed"})
                    return
                self._json(200, {"token": token, "capabilities": {
                    "pick_directory": folder_picker.available(), "pick_video": folder_picker.video_available(),
                    "requires_folder_grant": service.folder_grant_resolver is not None,
                }})
                return
            if not parts or parts[0] != "api":
                if not self._check_host() or not self._check_origin():
                    self._json(403, {"error": "This browser origin is not allowed"})
                    return
                self._static(urlsplit(self.path).path)
                return
            if not self._authorize():
                return
            try:
                if parts == ["api", "projects"]:
                    self._json(200, projects.summary())
                    return
                if len(parts) == 3 and parts[:2] == ["api", "projects"]:
                    self._json(200, projects.board(parts[2]))
                    return
                if parts == ["api","extensions"]:
                    self._json(200,{"extensions": service.extensions.entries()})
                    return
                if parts == ["api", "preferences", "workbench"]:
                    self._json(200, preferences.read())
                    return
                if parts == ["api", "cim", "settings"]:
                    self._json(200, cim_service_workflow.connection_settings(service))
                    return
                if parts == ["api", "sources", "remote"]:
                    service_url = query.get("service_url", [""])[0]
                    self._json(200, {"datasets": service.remote_datasets(service_url)})
                    return
                if parts == ["api", "sources", "iwisc", "tenants"]:
                    self._json(200, {"tenants": service.iwisc_tenants()})
                    return
                if parts == ["api", "sources", "lv", "pending"]:
                    self._json(200, {"handoffs": service.pending_lv_handoffs()})
                    return
                if parts == ["api", "sources", "iwisc", "tasks"]:
                    tenant_id = query.get("tenant_id", [""])[0]
                    self._json(200, {"tasks": service.iwisc_tasks(tenant_id)})
                    return
                if parts == ["api", "manifests"]:
                    self._json(200, {"manifests": service.list_manifests(), "resume": service.last_work(),
                                     "annotation_auto_save": service.annotation_auto_save()})
                    return
                if parts == ["api", "external-tools"]:
                    self._json(200, service.external_tool_paths())
                    return
                if parts == ["api", "asset-queue"]:
                    self._json(200, asset_queue.list_assets())
                    return
                if parts == ["api", "videos"]:
                    self._json(200, service.run_video_action("list_sessions"))
                    return
                if parts[:2] == ["api", "videos"]:
                    if len(parts) == 3:
                        self._json(200, service.run_video_action("session", parts[2]))
                        return
                    if len(parts) == 6 and parts[3] == "frames" and parts[5] == "thumbnail":
                        self._json(200, service.run_video_action("thumbnail", parts[2], parts[4]))
                        return
                    if len(parts) == 5 and parts[3] == "frames":
                        if not parts[4].isascii() or not parts[4].isdigit() or len(parts[4]) > 9:
                            raise ServiceError(400, "影格編號無效。")
                        self._json(200, service.run_video_action("frame", parts[2], int(parts[4])))
                        return
                if len(parts) >= 4 and parts[1] == "manifests":
                    manifest_id = parts[2]
                    if parts[3:] == ["prediction-runs"]:
                        self._json(200, service.prediction_summary(manifest_id))
                        return
                    if len(parts) == 7 and parts[3] == "prediction-runs" and parts[5] == "items":
                        self._json(200, service.prediction_detail(manifest_id, parts[4], parts[6]))
                        return
                    if parts[3:] == ["enhancements"]:
                        self._json(200, service.enhancements(manifest_id))
                        return
                    if parts[3:] == ["confidence-preferences"]:
                        self._json(200, service.confidence_preferences(manifest_id))
                        return
                    if parts[3:] == ["external-tool-session"]:
                        self._json(200, service.external_tool_session(manifest_id))
                        return
                    if parts[3:] == ["cim-sync"]:
                        self._json(200, cim_service_workflow.sync_history(service, manifest_id))
                        return
                    if parts[3:] == ["analysis-slices"]:
                        self._json(200, service.list_analysis_slices(manifest_id))
                        return
                    if parts[3] == "items" and len(parts) == 4:
                        view = query.get("view", ["workspace"])[0]
                        filters = {key: values[0] for key, values in query.items()}
                        self._json(200, {"items": service.items(manifest_id, view, filters)})
                        return
                    if len(parts)==7 and parts[3]=="items" and parts[5]=="heatmaps":
                        self._send(200,service.prediction_heatmap(manifest_id,parts[4],parts[6],prediction_session),"image/png")
                        return
                    if len(parts)==7 and parts[3]=="items" and parts[5]=="extensions":
                        self._send(200,trials.read(manifest_id,parts[4],parts[6]),"image/png")
                        return
                    if len(parts) == 7 and parts[3] == "items" and parts[5] == "enhancements":
                        self._send(200, previews.read(manifest_id, parts[4], parts[6]), "image/png")
                        return
                    if len(parts) == 7 and parts[3] == "items" and parts[5:] == ["sam", "capabilities"]:
                        self._json(200, sam.capabilities(manifest_id, parts[4]))
                        return
                    if len(parts) in (6, 7) and parts[3] == "items" and parts[5] == "recovery":
                        self._json(200, service.recovery.read(
                            manifest_id, parts[4], self._annotation_if_match(), parts[6] if len(parts) == 7 else None,
                        ))
                        return
                    if parts[3] == "items" and len(parts) == 5:
                        self._json(200, service.item_detail(manifest_id, parts[4]))
                        return
                    if len(parts) == 8 and parts[3] == "items" and parts[5] == "segmentation-handoff" and parts[7] == "image":
                        image, content_type = segmentation_handoffs.image(manifest_id, parts[4], parts[6])
                        self._send(200, image, content_type)
                        return
                    if parts[3] == "items" and len(parts) == 6 and parts[5] == "image":
                        image, content_type, revision = service.image_with_revision(manifest_id, parts[4])
                        self._send(200, image, content_type, image_revision=revision)
                        return
                    if parts[3] == "items" and len(parts) == 6 and parts[5] == "thumbnail":
                        self._send(200, service.thumbnail(manifest_id, parts[4]), "image/jpeg")
                        return
                    if parts[3] == "workspace" and len(parts) == 4:
                        self._json(200, service.workspace(manifest_id))
                        return
                    if parts[3] == "labels" and len(parts) == 4:
                        self._json(200, service.labels(manifest_id))
                        return
                    if parts[3] == "exports" and len(parts) == 4:
                        self._json(200, {"exports": service.exports(manifest_id)})
                        return
                    if parts[3:] == ["exports", "preview"]:
                        formats = query.get("formats", ["coco_json"])[0].split(",")
                        policy = query.get("policy", ["qualified"])[0]
                        approval = parse_qs(urlsplit(self.path).query, keep_blank_values=True).get(
                            "approved_only", ["false"],
                        )
                        if approval not in (["false"], ["true"]):
                            raise ServiceError(400, "請選擇有效的核准匯出範圍。")
                        self._json(200, service.export_preview(
                            manifest_id, formats, policy, approved_only=approval == ["true"],
                        ))
                        return
                self._json(404, {"error": "Not found"})
            except ExtensionError as exc:
                self._json(exc.status, {"error": str(exc)})
            except ServiceError as exc:
                self._json(exc.status, {"error": exc.message})
            except Exception:
                self._json(500, {"error": "The local ANnoTation service could not complete the request"})

        def do_POST(self) -> None:
            if not self._authorize():
                return
            parts, query = self._segments()
            try:
                if parts in (["api", "models", "local"], ["api", "models", "python"]):
                    self.close_connection = True
                    is_script = parts[-1] == "python"
                    if self.headers.get_content_type() != "application/octet-stream":
                        raise ServiceError(415, "Model uploads must use application/octet-stream")
                    raw_length = self.headers.get("Content-Length")
                    if raw_length is None:
                        raise ServiceError(411, "Model upload length is required")
                    try:
                        content_length = int(raw_length)
                    except ValueError as exc:
                        raise ServiceError(400, "Invalid model upload length") from exc
                    if content_length < 0:
                        raise ServiceError(400, "Invalid model upload length")
                    limit = MAX_LOCAL_SCRIPT_BYTES if is_script else MAX_LOCAL_MODEL_BYTES
                    if content_length > limit:
                        message = "Python 腳本超過 256 KiB。" if is_script else "The selected model file exceeds the 256 MiB limit"
                        raise ServiceError(413, message)
                    store = service.store_python_script if is_script else service.store_yolo_model
                    self._json(201, store(query.get("filename", [""])[0], self.rfile.read, content_length))
                    return
                if parts == ["api", "projects", "viewer-session"]:
                    # Base64-encoded 8 MiB NativeApp preview plus the task metadata.
                    self._json(201, projects.open_viewer(self._read_json(13 * 1024 * 1024)))
                    return
                body = self._read_json()
                if parts == ["api", "projects", "viewer-session", "close"]:
                    self._json(200, projects.close_viewer(body))
                    return
                if parts == ["api", "projects"]:
                    self._json(200, projects.update(body))
                    return
                if parts == ["api", "projects", "viewer-copy"]:
                    self._json(200, projects.viewer_copy(body))
                    return
                if parts == ["api", "preferences", "workbench"]:
                    self._json(200, preferences.update(body))
                    return
                if parts == ["api", "preferences", "annotation-auto-save"]:
                    self._json(200, service.save_annotation_auto_save(body))
                    return
                if parts == ["api", "handoffs", "lv", "open"]:
                    self._json(200, service.open_lv_handoff(body))
                    return
                if len(parts)>=7 and parts[:2]==["api","manifests"] and parts[3]=="items" and parts[5]=="extensions":
                    if parts[6:]==["preview"]:
                        self._json(200,trials.create(parts[2],parts[4],body))
                        return
                    if len(parts)==8 and parts[7]=="close":
                        self._json(200,trials.close(parts[2],parts[4],parts[6]))
                        return
                if parts == ["api","extensions","discover"]:
                    self._json(200,service.discover_extensions(body,session=extension_session))
                    return
                if parts == ["api","extensions","register"]:
                    self._json(200,service.register_extension(body,session=extension_session))
                    return
                if parts == ["api","extensions","authorize"]:
                    self._json(200,service.extensions.authorize(body,extension_session))
                    return
                if parts == ["api","extensions","revoke"]:
                    self._json(200,service.extensions.revoke(body,extension_session))
                    return
                if parts == ["api","extensions","remove"]:
                    self._json(200,service.extensions.remove(body))
                    return
                if parts == ["api", "pick-directory"]:
                    self._json(200, {"path": folder_picker.pick_directory(body.get("purpose", "dataset"), body.get("default_path"))})
                    return
                if parts == ["api", "pick-video"]:
                    self._json(200, {"path": folder_picker.pick_video()})
                    return
                if parts == ["api", "pick-file"]:
                    self._json(200, {"path": folder_picker.pick_file(body.get("purpose"), body.get("default_path"))})
                    return
                if parts == ["api", "asset-queue"]:
                    self._json(200, asset_queue.scan(service.resolve_directory(body, "folder_path", "folder_grant_id", require_grant=True)))
                    return
                if parts == ["api", "asset-queue", "archive"]:
                    self._json(200, asset_queue.archive(body.get("asset_ids")))
                    return
                if parts == ["api", "legacy", "assets", "preview"]:
                    self._json(200, asset_queue.preview_legacy(self._legacy_media_root(body, "source_root")))
                    return
                if parts == ["api", "legacy", "assets", "import"]:
                    self._json(201, asset_queue.import_legacy(self._legacy_media_root(body, "source_root")))
                    return
                if parts[:3] == ["api", "legacy", "videos"] and len(parts) == 4 and parts[3] in {"preview", "import"}:
                    for field, grant in (("workspace_path", "workspace_folder_grant_id"), ("source_root", "media_folder_grant_id")):
                        body[field] = service.resolve_directory(body, field, grant, require_grant=True)
                    handler = legacy_video_import.preview if parts[3] == "preview" else legacy_video_import.apply_import
                    self._json(200, handler(service, body))
                    return
                if parts == ["api", "models", "check"]:
                    self._json(200, service.check_model_setup(body))
                    return
                if parts == ["api", "legacy", "manifests", "preview"]:
                    result = legacy_manifest_import.preview(service, self._legacy_media_root(body, "image_root"))
                    if "media_folder_grant_id" in body:
                        result.pop("image_root", None)
                    self._json(200, result)
                    return
                if parts == ["api", "legacy", "manifests", "import"]:
                    self._json(200, legacy_manifest_import.apply_import(service, self._legacy_media_root(body, "image_root")))
                    return
                if parts == ["api", "manifests"]:
                    if body.get("mode", "local") == "local" and "lv_handoff_id" not in body:
                        self._require_managed_folder(body, "folder_grant_id")
                    self._json(201, service.create_dataset(body))
                    return
                if parts == ["api", "sources", "local", "preview"]:
                    if "lv_handoff_id" not in body:
                        self._require_managed_folder(body, "folder_grant_id")
                    self._json(200, service.preview_local_source(body))
                    return
                if parts == ["api", "cim", "submissions", "query"]:
                    self._json(200, cim_service_workflow.query_submissions(service, body))
                    return
                if parts == ["api", "cim", "submissions", "download"]:
                    self._json(200, cim_service_workflow.download_submission(service, body))
                    return
                if parts == ["api", "sources", "iwisc", "tenants"]:
                    self._json(201, service.register_iwisc_tenant(body))
                    return
                if parts == ["api", "workspace"]:
                    self._json(200, service.workspace(str(body.get("manifest_id") or ""), body))
                    return
                if parts == ["api", "videos"]:
                    self._json(201, service.run_video_action("create_session", body))
                    return
                if len(parts) == 4 and parts[:2] == ["api", "videos"]:
                    if parts[3] == "propagate":
                        if body.get("dino_model_path") or "dino_folder_grant_id" in body:
                            body["dino_model_path"] = service.resolve_directory(
                                body, "dino_model_path", "dino_folder_grant_id", require_grant=True,
                            )
                        self._json(200, service.run_video_action("propagate", parts[2], body))
                        return
                    if parts[3] == "exports":
                        body["output_dir"] = service.resolve_directory(body, "output_dir", "output_grant_id", require_grant=True)
                        self._json(200, service.run_video_action("export", parts[2], body))
                        return
                    if parts[3] == "x-anylabeling":
                        self._json(200, service.run_video_action("xany_clip", parts[2], body))
                        return
                if len(parts) == 6 and parts[:2] == ["api", "videos"] and parts[3] == "frames" and parts[5] == "x-anylabeling":
                    self._json(200, service.run_video_action("xany_frame", parts[2], parts[4], body))
                    return
                if len(parts) == 4 and parts[:2] == ["api", "manifests"] and parts[3] == "external-tool-session":
                    self._json(200, service.external_tool_session(parts[2], str(body.get("action") or ""), body.get("enhanced") is True))
                    return
                if (len(parts) == 6 and parts[:2] == ["api","manifests"]
                        and parts[3] == "prediction-runs" and parts[5] == "remove"):
                    self._json(200, service.remove_prediction_run(parts[2],parts[4],body))
                    return
                if len(parts) == 4 and parts[:2] == ["api", "manifests"] and parts[3] == "enhancements":
                    self._json(200, service.save_enhancement(parts[2], body))
                    return
                if len(parts) == 4 and parts[:2] == ["api", "manifests"] and parts[3] == "resume":
                    self._json(200, service.remember_work(parts[2], body))
                    return
                if len(parts) == 4 and parts[:2] == ["api", "manifests"] and parts[3] == "folder-access":
                    self._json(200, service.renew_folder_access(parts[2], body))
                    return
                if len(parts) == 4 and parts[:2] == ["api", "manifests"] and parts[3] == "confidence-preferences":
                    self._json(200, service.save_confidence_preferences(parts[2], body))
                    return
                if len(parts) == 4 and parts[:2] == ["api", "manifests"] and parts[3] == "cim-sync":
                    self._json(200, cim_service_workflow.sync_submit(service, parts[2], body))
                    return
                if len(parts) == 5 and parts[:2] == ["api", "manifests"] and parts[3:] == ["cim-sync", "preview"]:
                    self._json(200, cim_service_workflow.sync_preview(service, parts[2], body))
                    return
                if len(parts) == 4 and parts[:2] == ["api", "manifests"] and parts[3] == "analysis-slices":
                    self._json(201, {"slice": service.save_analysis_slice(parts[2], body)})
                    return
                if len(parts) == 6 and parts[:2] == ["api", "manifests"] and parts[3] == "analysis-slices" and parts[5] == "delete":
                    service.delete_analysis_slice(parts[2], parts[4])
                    self._send(204, b"")
                    return
                if len(parts) == 5 and parts[1] == "manifests" and parts[3] == "labels":
                    self._json(200, service.update_labels(parts[2], parts[4], body))
                    return
                if len(parts) == 4 and parts[1] == "manifests" and parts[3] == "exports":
                    self._require_managed_folder(body, "output_grant_id")
                    self._json(200, service.export(parts[2], body))
                    return
                if len(parts) == 6 and parts[:2] == ["api", "manifests"] and parts[3] == "exports" and parts[5] == "reveal":
                    self._json(200, service.reveal_export(parts[2], parts[4]))
                    return
                if len(parts) == 4 and parts[1] == "manifests" and parts[3] == "prelabel":
                    self._json(200, service.run_yolo(parts[2], body))
                    return
                if len(parts) == 5 and parts[:2] == ["api", "manifests"] and parts[3] == "assistant":
                    action = {"preview": assistant.preview, "refine": assistant.refine, "apply": assistant.apply}.get(parts[4])
                    if action is None:
                        raise ServiceError(404, "未知的標註助手操作。")
                    self._json(200, action(parts[2], body))
                    return
                if (len(parts) == 6 and parts[:2] == ["api", "manifests"] and parts[3] == "items"
                        and parts[5] == "save-reviewed"):
                    self._json(200, service.save_reviewed_annotation(
                        parts[2], parts[4], body.get("annotation"), body.get("revision"), body.get("work_revision")))
                    return
                if len(parts) == 5 and parts[:2] == ["api", "manifests"] and parts[3] == "versions":
                    from .dataset_versions import handle
                    self._json(200, handle(service, parts[2], parts[4], body))
                    return
                if len(parts)==5 and parts[:2]==["api","manifests"] and parts[3:]==["sample-queues","query"]:
                    self._json(200,service.sample_queue(parts[2],body))
                    return
                if len(parts)==5 and parts[1]=="manifests" and parts[3:]==["quality","check"]:
                    self._json(200,service.quality_check(parts[2],body,session=extension_session))
                    return
                if len(parts) == 5 and parts[:2] == ["api", "manifests"] and parts[3] == "prelabel":
                    if parts[4] == "demo":
                        self._json(200, service.demo_model_preview(parts[2], str(body.get("item_id") or "")))
                        return
                    if parts[4] == "context":
                        self._json(200,service.prefetch_context(parts[2],body,prediction_session))
                        return
                    if parts[4] == "preview":
                        self._json(200, service.preview_model(parts[2], body, session=prediction_session))
                        return
                    if parts[4] == "apply":
                        self._json(200, service.apply_model(parts[2], body, session=prediction_session))
                        return
                if len(parts) == 5 and parts[1] == "manifests" and parts[3:] == ["iwisc", "complete"]:
                    self._json(200, service.complete_iwisc_task(
                        parts[2], str(body.get("annotated_by") or ""), body.get("new_classification"),
                    ))
                    return
                if (len(parts) == 8 and parts[:2] == ["api", "manifests"] and parts[3] == "items"
                        and parts[5] == "recovery" and parts[6] in {"draft", "discard"}):
                    self._json(200, service.recovery.update(
                        parts[2], parts[4], self._annotation_if_match(), parts[6], parts[7], body,
                    ))
                    return
                if (len(parts) == 7 and parts[:2] == ["api", "manifests"] and parts[3] == "items"
                        and parts[5:] == ["enhancements", "preview"]):
                    self._json(200, previews.create(parts[2], parts[4], body))
                    return
                if len(parts) == 7 and parts[:2] == ["api", "manifests"] and parts[3] == "items" and parts[5] == "sam":
                    if parts[6] in ("proposals", "cancel"):
                        method = sam.cancel if parts[6] == "cancel" else sam.propose
                        self._json(200, method(parts[2], parts[4], body))
                        return
                if len(parts) in (6, 7) and parts[:2] == ["api", "manifests"] and parts[3] == "items" and parts[5] == "segmentation-handoff":
                    if len(parts) == 6:
                        self._json(201, segmentation_handoffs.start(
                            parts[2], parts[4], body.get("selected_shape_index"), expected_revision=self._annotation_if_match(),
                        ))
                    else:
                        self._json(200, segmentation_handoffs.apply(parts[2], parts[4], parts[6], body))
                    return
                if len(parts) == 6 and parts[1] == "manifests" and parts[3] == "items" and parts[5] == "launch":
                    self._json(
                        200,
                        service.launch_tool(
                            parts[2],
                            parts[4],
                            str(body.get("tool") or ""),
                            str(body.get("executable_override") or ""),
                        ),
                    )
                    return
                self._json(404, {"error": "Not found"})
            except ExtensionError as exc:
                self._json(exc.status, {"error": str(exc)})
            except ServiceError as exc:
                self._json(exc.status, {"error": exc.message})
            except Exception:
                self._json(500, {"error": "The local ANnoTation service could not complete the request"})

        def do_PUT(self) -> None:
            if not self._authorize():
                return
            parts, _query = self._segments()
            try:
                body = self._read_json()
                if len(parts)==5 and parts[:2]==["api","manifests"] and parts[3:]==["quality","disposition"]:
                    self._json(200,service.quality_disposition(parts[2],body,session=extension_session))
                    return
                if (len(parts) == 6 and parts[:2] == ["api","manifests"]
                        and parts[3] == "prediction-runs" and parts[5] == "label-map"):
                    self._json(200, service.map_prediction_labels(parts[2],parts[4],body))
                    return
                if parts == ["api", "external-tools"]:
                    self._json(200, service.external_tool_paths(str(body.get("tool") or ""), str(body.get("executable") or "")))
                    return
                if len(parts) == 5 and parts[:2] == ["api", "videos"] and parts[3] == "frames":
                    if not parts[4].isascii() or not parts[4].isdigit() or len(parts[4]) > 9:
                        raise ServiceError(400, "影格編號無效。")
                    self._json(200, service.run_video_action("save_frame", parts[2], int(parts[4]), body))
                    return
                if len(parts) == 6 and parts[1] == "manifests" and parts[3] == "items":
                    manifest_id, item_id, action = parts[2], parts[4], parts[5]
                    if action == "annotation":
                        self._json(200, service.save_annotation(
                            manifest_id, item_id, body, expected_revision=self._annotation_if_match(),
                        ))
                        return
                    if action == "classification":
                        self._json(200, service.save_classification(manifest_id, item_id, str(body.get("label") or "")))
                        return
                    if action == "review":
                        if "action" in body or "expected_work_revision" in body:
                            if (set(body) - {"action", "expected_work_revision", "comment"}
                                    or not isinstance(body.get("action"), str)
                                    or not isinstance(body.get("expected_work_revision"), str)):
                                raise ServiceError(400, "請分開使用工作狀態與舊版審核欄位。")
                            self._json(200, service.review(
                                manifest_id, item_id, action=body["action"],
                                expected_work_revision=body["expected_work_revision"], comment=body.get("comment", ""),
                            ))
                            return
                        self._json(
                            200,
                            service.review(
                                manifest_id,
                                item_id,
                                str(body.get("status") or ""),
                                str(body.get("comment") or ""),
                                negative=body.get("negative") is True,
                                clear_record=body.get("clear_record") is True,
                            ),
                        )
                        return
                self._json(404, {"error": "Not found"})
            except ExtensionError as exc:
                self._json(exc.status, {"error": str(exc)})
            except ServiceError as exc:
                self._json(exc.status, {"error": exc.message})
            except Exception:
                self._json(500, {"error": "The local ANnoTation service could not complete the request"})

        def do_DELETE(self) -> None:
            if not self._authorize():
                return
            parts, _query = self._segments()
            try:
                if len(parts) == 5 and parts[:2] == ["api", "manifests"] and parts[3] == "analysis-slices":
                    service.delete_analysis_slice(parts[2], parts[4])
                    self._send(204, b"")
                    return
                self._json(404, {"error": "Not found"})
            except ExtensionError as exc:
                self._json(exc.status, {"error": str(exc)})
            except ServiceError as exc:
                self._json(exc.status, {"error": exc.message})
            except Exception:
                self._json(500, {"error": "The local ANnoTation service could not complete the request"})

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the local ANnoTation React web app and API")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--app-data-dir", type=Path)
    parser.add_argument("--web-dir", type=Path, default=Path(__file__).resolve().parents[1] / "web" / "dist")
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--token", default="")
    parser.add_argument("--allowed-origin", action="append", default=[])
    args = parser.parse_args()
    if args.host not in {"127.0.0.1", "localhost"}:
        parser.error("The local web API must bind to a loopback address")
    service = AnnotationService(args.app_data_dir, folder_grant_resolver=nativeapp_folders.managed_resolver())
    token = args.token or secrets.token_urlsafe(32)
    origins = _DEFAULT_DEV_ORIGINS | set(args.allowed_origin)
    static_dir = args.web_dir.expanduser().resolve()
    sam = InlineSam(service)
    handler = make_handler(service, token, static_dir, origins, inline_sam=sam)
    server = ThreadingHTTPServer((args.host, args.port), handler)
    server.daemon_threads = True
    if args.parent_pid > 0:
        threading.Thread(
            target=_watch_parent_process,
            args=(server, args.parent_pid),
            name="annotation-parent-watchdog",
            daemon=True,
        ).start()
    port = server.server_address[1]
    print(json.dumps({"event": "ready", "host": args.host, "port": port, "token": token}), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        sam.release()
        server.server_close()


if __name__ == "__main__":
    main()
