from __future__ import annotations

import ast
from contextlib import contextmanager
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
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter
from dataclasses import asdict, replace
from datetime import datetime, timezone
from functools import cached_property
from pathlib import Path
from types import ModuleType
from typing import Any, Callable
from urllib.parse import urlparse
from uuid import uuid4

from PIL import Image, ImageOps

from annotation_runtime import data_root
from annotation_runtime import _manifest_db as manifest_db, lv_handoff
from annotation_runtime.external_systems import sync_host_external_systems
from domain.image_coordinates import jpeg_coordinates, oriented_annotation, oriented_prediction_image
from domain.integrations.configuration import normalize_result_delivery_config
from domain.yolo_xany_seed import find_class_source

from . import enhancement, extensions, mask_codec, prelabel, quality_checks as qc, sample_queues as sq
from . import recipe_coordinates
from .prediction_runs import PredictionRun, PredictionRuns
from .review_state import resolve_review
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
_DEFAULT_CONFIDENCE_PREFERENCES = {
    "mode": "all", "threshold": 50, "percentile": 20, "sortLowest": False,
    "rangeMin": 40, "rangeMax": 60,
}
_CONFIDENCE_LEGACY_FIELDS = {"mode", "threshold", "percentile", "sortLowest"}
_CONFIDENCE_RANGE_FIELDS = {"rangeMin", "rangeMax"}


class ServiceError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _unique_fields(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON field")
    return result


def _finite_float(token: str) -> float:
    value = float(token)
    if not math.isfinite(value):
        raise ValueError("non-finite JSON number")
    return value


def _annotation_size(path: Path) -> tuple[int, int]:
    coordinates = jpeg_coordinates(path)
    if coordinates:
        return coordinates.displayed
    try:
        with Image.open(path) as image:
            return image.size
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise ServiceError(422, "無法確認影像尺寸，請先檢查原圖。") from exc


def _check_annotation_space(path: Path, value: dict[str, Any], size: tuple[int, int]) -> None:
    if value.get("imageData") not in (None, ""):
        raise ServiceError(422, "標注檔含內嵌影像，請先另存不含 imageData 的副本。")
    declared = value.get("imageWidth"), value.get("imageHeight")
    coordinates = jpeg_coordinates(path)
    allowed = (size, coordinates.raw) if coordinates else (size,)
    if not any(all(actual is None or (type(actual) is int and actual == expected)
                   for actual, expected in zip(declared, dimensions)) for dimensions in allowed):
        raise ServiceError(422, "標注尺寸與原圖不符，無法安全對應座標。請先檢查影像與 JSON。")


def _valid_points(points: Any, size: tuple[int, int]) -> bool:
    return isinstance(points, list) and all(
        isinstance(point, (list, tuple)) and len(point) == 2
        and all(type(n) in (int, float) and 0 <= n <= bound for n, bound in zip(point, size))
        for point in points
    )


def _rectangle_points(shape: dict[str, Any], size: tuple[int, int]) -> list[list[float]]:
    points = shape.get("points")
    if not isinstance(points, list) or len(points) not in (2, 4):
        raise ServiceError(400, "Rectangle shapes need two diagonal points or four corners")
    if not _valid_points(points, size):
        raise ServiceError(400, "Rectangle coordinates are invalid")
    corners = [(float(x), float(y)) for x, y in points]
    if len(corners) == 2:
        (x1, y1), (x2, y2) = corners
    else:
        xs, ys = zip(*corners)
        x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
        canonical = [(x1, y1), (x2, y1), (x2, y2), (x1, y2)]
        if set(corners) != set(canonical):
            raise ServiceError(400, "Rectangle coordinates are invalid")
        corners = canonical
    if x2 <= x1 or y2 <= y1:
        raise ServiceError(400, "Rectangle coordinates are invalid")
    return [list(point) for point in corners]


def _polygon_error(points: Any, size: tuple[int, int], *, imported: bool = False) -> str | None:
    """Match the editor's simple polygon rules in displayed image coordinates."""
    if not isinstance(points, list):
        return "缺少頂點座標。"
    vertices = []
    for index, point in enumerate(points, 1):
        if (not isinstance(point, (list, tuple)) or len(point) != 2
                or any(type(v) not in (int, float) or (type(v) is float and not math.isfinite(v)) for v in point)):
            return f"第 {index} 個頂點的座標必須是兩個有限數值。"
        if not all(0 <= v <= bound for v, bound in zip(point, size)):
            return f"第 {index} 個頂點超出影像範圍。"
        vertices.append((float(point[0]), float(point[1])))
    if imported and len(vertices) >= 4 and vertices[0] == vertices[-1]:
        vertices.pop()  # Only this local copy. Keep the original sidecar points intact.
    n = len(vertices)
    if n < 3:
        return "多邊形至少需要三個頂點。"
    if len(set(vertices)) != n:
        return "多邊形的頂點不可重複。"

    def cross(a, b, c):
        return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

    if all(cross(vertices[0], vertices[1], p) == 0 for p in vertices):
        return "所有頂點共線，無法形成多邊形。"
    edges = []
    twice_area = 0.0
    for i, a in enumerate(vertices):
        b = vertices[(i + 1) % n]
        twice_area += cross(vertices[0], a, b)
        edges.append((min(a[0], b[0]), max(a[0], b[0]), min(a[1], b[1]), max(a[1], b[1]), i))

    # Compare overlapping bounds only. A bow tie can have zero signed area,
    # so report crossing or touching non-neighbouring edges before testing area.
    edges.sort(key=lambda edge: edge[0])
    for index, (_, right, top, bottom, i) in enumerate(edges):
        a, b = vertices[i], vertices[(i + 1) % n]
        for j in range(index + 1, n):
            left, _, other_top, other_bottom, k = edges[j]
            if left > right:
                break
            if abs(i - k) in (1, n - 1) or other_top > bottom or other_bottom < top:
                continue
            c, d = vertices[k], vertices[(k + 1) % n]
            ab_c, ab_d = cross(a, b, c), cross(a, b, d)
            cd_a, cd_b = cross(c, d, a), cross(c, d, b)
            if (min(ab_c, ab_d) <= 0 <= max(ab_c, ab_d) and min(cd_a, cd_b) <= 0 <= max(cd_a, cd_b)):
                return f"多邊形自交，請檢查第 {i + 1} 和第 {k + 1} 條邊。"
    if not math.isfinite(twice_area) or twice_area == 0:
        return "多邊形面積必須是非零的有限數值。"
    return None


def _obb_flag(shape: dict[str, Any]) -> bool:
    flags = shape.get("flags")
    return isinstance(flags, dict) and flags.get("annotation_obb") is True


def _valid_obb(shape: dict[str, Any], size: tuple[int, int]) -> bool:
    points = shape.get("points")
    if (shape.get("shape_type") != "polygon" or not isinstance(points, list) or len(points) != 4
            or not _valid_points(points, size)):
        return False
    a, b, c, d = points
    if math.hypot(a[0]+c[0]-b[0]-d[0], a[1]+c[1]-b[1]-d[1]) / 2 > 0.001:
        return False
    axes = []
    for start, end in zip(points, points[1:] + points[:1]):
        x, y = end[0] - start[0], end[1] - start[1]
        length = math.hypot(x, y)
        if not length:
            return False
        axes.append((x/length, y/length))
    return all(x*v - y*u > 0 and abs(x*u + y*v) <= 0.00001
               for (x, y), (u, v) in zip(axes, axes[1:] + axes[:1]))


def _protected_shape(shape: dict[str, Any], size: tuple[int, int]) -> bool:
    """Opaque or malformed geometry can only be carried through unchanged."""
    kind = shape.get("shape_type")
    if (shape.get("mask") is not None or shape.get("mask_patch") is not None
            or (_obb_flag(shape) and not _valid_obb(shape, size))
            or not isinstance(shape.get("label"), str) or not shape["label"].strip()):
        return True
    if kind == "rectangle":
        return False  # Both original and submitted rectangles are checked separately.
    points = shape.get("points")
    if kind == "polygon":
        return _polygon_error(points, size, imported=True) is not None
    if not _valid_points(points, size):
        return True
    if kind == "point":
        return len(points) != 1
    if kind in ("line", "circle"):
        if len(points) != 2 or tuple(points[0]) == tuple(points[1]):
            return True
        if kind == "line":
            return False
        (x, y), (a, b) = points
        return math.hypot(a-x, b-y) > min(x, y, size[0]-x, size[1]-y)
    if kind == "linestrip":
        return len(points) < 2 or len(set(map(tuple, points))) < 2
    return True


def _closed_polygon_key(shape: dict[str, Any]) -> tuple | None:
    """Identify a validated legacy ring, including Python callers mixing lists and tuples."""
    if shape.get("shape_type") != "polygon":
        return None
    points = shape["points"]
    return tuple(map(tuple, points)) if tuple(points[0]) == tuple(points[-1]) else None


def _same_json(left: Any, right: Any) -> bool:
    # Browser JSON can round-trip 1.0 as 1, but a boolean must never match a number.
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(_same_json(v, right[k]) for k, v in left.items())
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_same_json(a, b) for a, b in zip(left, right))
    return isinstance(left, bool) == isinstance(right, bool) and left == right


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


def _atomic_text(path: Path, value: str, *, before_replace: Callable[[], object] | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f"{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(value)
            handle.flush()
            os.fsync(handle.fileno())
        if before_replace is not None:
            before_replace()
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
        self._lv_handoff_lock = threading.Lock()
        self.folder_grant_resolver = folder_grant_resolver
        # NativeApp grants are session credentials. Never persist them in a manifest.
        self._scoped_grants: dict[Path, dict[str, str]] = {}
        self._review_grants: dict[Path, dict[str, str]] = {}
        self.repo_root = Path(__file__).resolve().parents[1]
        self.external_tools = ExternalToolWorkflow(self.data_dir, self.repo_root, self._sync_external_after_exit)
        if str(self.repo_root) not in sys.path:
            sys.path.insert(0, str(self.repo_root))
        self._instance = uuid4().hex[:12]
        self._modules: dict[str, ModuleType] = {}
        self._annotation_lock = threading.RLock()
        self._prediction_slots = threading.BoundedSemaphore(2)
        self._thumbnail_slots = threading.BoundedSemaphore(3)
        self._quality_results = {}
        self._previews: dict[str, prelabel.ModelPreview] = {}
        self._background_previews: dict[str, prelabel.ModelPreview] = {}
        self.prediction_runs = PredictionRuns(self.data_dir)
        self.extensions = extensions.Registry(self.data_dir)
        self._continuations: dict[str, prelabel.Continuation] = {}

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

    @staticmethod
    def _valid_resume(value: Any) -> bool:
        return (
            isinstance(value, dict)
            and set(value) == {"manifest_id", "item_id", "label", "zoom", "x", "y"}
            and all(isinstance(value[k], str) and _ID_PATTERN.fullmatch(value[k]) for k in ("manifest_id", "item_id"))
            and isinstance(value["label"], str) and len(value["label"]) <= 256
            and all(type(value[k]) in (int, float) and 0 <= value[k] <= 1 for k in ("x", "y"))
            and type(value["zoom"]) in (int, float) and 0.25 <= value["zoom"] <= 40
        )

    def annotation_auto_save(self) -> bool | None:
        # NativeApp assigns a new loopback port on launch. Keep this preference
        # with the application, independent of both the origin and the dataset.
        path = self.data_dir / "annotation-auto-save-v1.json"
        try:
            if path.is_symlink() or path.stat().st_size > 1024:
                return None
            value = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(value, dict) and isinstance(value.get("enabled"), bool):
                return value["enabled"]
        except FileNotFoundError:
            return True
        except (OSError, ValueError, RecursionError):
            pass
        # An unreadable preference must not silently re-enable automatic writes.
        return None

    def save_annotation_auto_save(self, body: dict) -> dict:
        if set(body) != {"enabled"} or not isinstance(body["enabled"], bool):
            raise ServiceError(400, "自動保存設定必須為開啟或關閉。")
        try:
            _atomic_json(self.data_dir / "annotation-auto-save-v1.json", body)
        except OSError as exc:
            raise ServiceError(409, "無法寫入本機設定，請確認磁碟空間與權限。") from exc
        return body

    def last_work(self) -> dict | None:
        path = self.data_dir / "last-work-v1.json"
        try:
            if path.is_symlink() or path.stat().st_size > 8192:
                return None
            value = json.loads(path.read_text(encoding="utf-8"))
            return value if self._valid_resume(value) else None
        except (OSError, ValueError, RecursionError):
            return None

    def remember_work(self, manifest_id: str, body: dict) -> dict:
        if not self._valid_resume(body) or body["manifest_id"] != manifest_id:
            raise ServiceError(400, "無效的工作位置。")
        with self._annotation_lock:
            self._raw_item(manifest_id, body["item_id"])
            try:
                _atomic_json(self.data_dir / "last-work-v1.json", body)
            except OSError as exc:
                raise ServiceError(409, "無法記住工作位置，請檢查磁碟空間。") from exc
        return {"saved": True}

    def _folder_grant(self, manifest: dict) -> dict | None:
        source = manifest.get("source_config") or {}
        folder, scope = source.get("folder_path"), source.get("lv_handoff")
        if not folder or self.folder_grant_resolver is None:
            return None
        path = Path(folder)
        cache = self._scoped_grants if scope else self._review_grants
        grant = cache.get(path, {})
        if not scope and "lv_handoff_id" in grant:
            return grant  # legacy handoff still checked by _local_source_settings

        def valid(candidate):
            try:
                root, record = self._redeem_directory_grant(candidate)
                return root == path and record.get("lv_handoff") == scope
            except ServiceError:
                return False

        if grant:
            if valid(grant.get("folder_grant_id")):
                return grant
            if scope and cache.get(path) is grant:
                cache.pop(path, None)
        restore = getattr(self.folder_grant_resolver, "restore", None)
        if restore:
            # The host revokes the opening grant before it records the batch.
            # Retry that short transition only, never request an unscoped grant.
            for delay in ((0, .15, .4) if scope and grant else (0,)):
                if delay:
                    time.sleep(delay)
                try:
                    fresh = restore(str(path), scope)
                except (OSError, RuntimeError, ValueError):
                    continue
                if not valid(fresh):
                    return None
                cache[path] = {"folder_grant_id": fresh}
                return cache[path]
        return None

    def folder_access(self, manifest: dict) -> str:
        source = manifest.get("source_config") or {}
        if self.folder_grant_resolver is None or not source.get("folder_path"):
            return "local"
        grant = self._folder_grant(manifest)
        if grant and grant.get("folder_grant_id"):
            return "authorized"
        if source.get("lv_handoff"):
            # A new general-purpose grant must never replace a scoped transfer.
            return "resend"
        return "renew"

    def renew_folder_access(self, manifest_id: str, body: dict) -> dict:
        manifest = self._manifest(manifest_id)
        folder = (manifest.get("source_config") or {}).get("folder_path")
        if (manifest.get("source_config") or {}).get("lv_handoff"):
            raise ServiceError(403, "請從 VisualLatent 重新送出這批影像。")
        if not folder or self.folder_grant_resolver is None or set(body) != {"folder_grant_id"}:
            raise ServiceError(400, "請用 NativeApp 選取原影像資料夾。")
        root, _, _ = self._local_source_settings(body)
        if root != Path(folder):
            raise ServiceError(409, "選到不同的資料夾，請重新選取原影像資料夾。")
        self._review_grants[root] = {"folder_grant_id": body["folder_grant_id"]}
        return {"folder_access": "authorized"}

    def _folder_scope(self, manifest_id: str) -> str:
        manifest = self._manifest(manifest_id)
        # Reopening a folder creates a new manifest.  Keep its preferences
        # under a stable, non-reversible identifier without storing the path
        # in the preference filename or writing anything into the dataset.
        name = manifest_id
        source = manifest.get("source_config")
        folder = source.get("folder_path") if isinstance(source, dict) else None
        if manifest.get("source_type") == "folder" and isinstance(folder, str) and folder:
            try:
                canonical = Path(folder).expanduser().resolve()
                if canonical.is_absolute():
                    name = "folder-" + hashlib.sha256(os.fsencode(str(canonical))).hexdigest()
            except (OSError, RuntimeError, ValueError):
                # Invalid legacy manifest data must not share another scope.
                pass
        return name

    def _confidence_preferences_path(self, manifest_id: str) -> Path:
        name = self._folder_scope(manifest_id)
        directory = self.data_dir / "confidence-preferences-v1"
        path = directory / f"{name}.json"
        if directory.is_symlink() or path.is_symlink():
            raise ServiceError(409, "無法安全存取此資料集的分數篩選設定。")
        return path

    @staticmethod
    def _validate_confidence_preferences(value: Any) -> dict[str, Any]:
        if not isinstance(value, dict) or set(value) not in (
            _CONFIDENCE_LEGACY_FIELDS, _CONFIDENCE_LEGACY_FIELDS | _CONFIDENCE_RANGE_FIELDS,
        ):
            raise ServiceError(400, "分數篩選設定無效。")
        value = {**_DEFAULT_CONFIDENCE_PREFERENCES, **value}
        if value["mode"] not in ("all", "threshold", "percentile", "unscored", "range"):
            raise ServiceError(400, "分數篩選模式無效。")
        for key in ("threshold", "percentile", "rangeMin", "rangeMax"):
            number = value[key]
            if type(number) not in (int, float) or not 0 <= number <= 100 or not math.isfinite(number):
                raise ServiceError(400, "分數與比例必須介於 0 和 100。")
        if value["rangeMin"] > value["rangeMax"]:
            raise ServiceError(400, "區間下限不能大於上限。")
        if type(value["sortLowest"]) is not bool:
            raise ServiceError(400, "排序設定無效。")
        return {key: value[key] for key in ("mode", "threshold", "percentile", "sortLowest", "rangeMin", "rangeMax")}

    def confidence_preferences(self, manifest_id: str) -> dict[str, Any]:
        with self._annotation_lock:
            path = self._confidence_preferences_path(manifest_id)
            try:
                with path.open("rb") as handle:
                    data = handle.read(4097)
                if len(data) > 4096:
                    return dict(_DEFAULT_CONFIDENCE_PREFERENCES)
                return self._validate_confidence_preferences(json.loads(data))
            except FileNotFoundError:
                return dict(_DEFAULT_CONFIDENCE_PREFERENCES)
            except (UnicodeError, json.JSONDecodeError, ServiceError):
                return dict(_DEFAULT_CONFIDENCE_PREFERENCES)
            except OSError as exc:
                raise ServiceError(409, "無法讀取分數篩選設定。") from exc

    def save_confidence_preferences(self, manifest_id: str, value: Any) -> dict[str, Any]:
        with self._annotation_lock:
            # Old application windows still submit the four original fields.
            # Preserve any newer range settings rather than silently resetting
            # them when such a window updates a different filter.
            if isinstance(value, dict) and set(value) == _CONFIDENCE_LEGACY_FIELDS:
                existing = self.confidence_preferences(manifest_id)
                value = {**value, "rangeMin": existing["rangeMin"], "rangeMax": existing["rangeMax"]}
            checked = self._validate_confidence_preferences(value)
            path = self._confidence_preferences_path(manifest_id)
            try:
                _atomic_json(path, checked)
            except OSError as exc:
                raise ServiceError(409, "無法保存分數篩選設定。") from exc
        return checked

    def _enhancements_path(self, manifest_id: str) -> Path:
        directory = self.data_dir / "enhancements-v1"
        path = directory / (self._folder_scope(manifest_id) + ".json")
        if directory.is_symlink() or path.is_symlink():
            raise ServiceError(409, "無法安全存取影像強化配方。")
        return path

    @staticmethod
    def _load_enhancements(path: Path) -> dict:
        try:
            data = json.loads(path.read_bytes())
            if set(data) != {"recipes", "display_recipe_id"} or not isinstance(data["recipes"], list):
                raise ValueError()
            ids = set()
            for row in data["recipes"]:
                if (set(row) != {"recipe_id", "version", "recipe", "recipe_digest"}
                        or not _SAVED_SLICE_ID_PATTERN.fullmatch(row["recipe_id"]) or row["recipe_id"] in ids
                        or type(row["version"]) is not int or row["version"] < 1
                        or enhancement.recipe_digest(row["recipe"]) != row["recipe_digest"]):
                    raise ValueError()
                ids.add(row["recipe_id"])
            if data["display_recipe_id"] is not None and data["display_recipe_id"] not in ids:
                raise ValueError()
            return data
        except FileNotFoundError:
            return {"recipes": [], "display_recipe_id": None}
        except (OSError, KeyError, TypeError, ValueError) as exc:
            raise ServiceError(409, "無法驗證已存配方，請檢查配方檔案後重試。") from exc

    def enhancements(self, manifest_id: str) -> dict:
        state = self._load_enhancements(self._enhancements_path(manifest_id))
        return {**state, "clahe_available": enhancement.clahe_available()}

    def _checked_recipe(self, raw):
        recipe = enhancement.validate_recipe(raw)
        entries = None
        for index, step in enumerate(recipe["steps"], 1):
            if step["op"] != "python":
                continue
            if entries is None:
                entries = {row["extension_id"]: row for row in self.extensions.entries()}
            entry = entries.get(step["extension_id"])
            if not entry or entry["digest"] != step["digest"] or entry["manifest"]["kind"] != "enhance":
                if not step["enabled"]:
                    continue
                raise enhancement.RecipeError(f"第 {index} 步：請重新選擇相符版本的影像強化外掛。")
            try:
                step["params"] = extensions.validate_params(entry["manifest"], step["params"])
            except extensions.ExtensionError as exc:
                raise enhancement.RecipeError(f"第 {index} 步：{exc}") from exc
        return enhancement.validate_recipe(recipe)

    def _render_recipe(self, image, recipe, permits, session):
        active = {s["extension_id"] for s in recipe["steps"] if s["enabled"] and s["op"] == "python"}
        if not isinstance(permits, dict) or permits.keys() - active:
            raise ServiceError(400, "請檢查配方授權。")

        def run(pixels, step):
            key = step["extension_id"]
            credentials = dict(extension_id=key, digest=step["digest"], permit_id=permits.get(key))
            try:
                return extensions.execute(self.extensions, credentials, session, pixels, step["params"], kind="enhance")
            except extensions.ExtensionError as exc:
                raise enhancement.RecipeError(f"外掛執行失敗。{exc} 請修正或停用後重試。") from exc

        return enhancement.apply_recipe(image, recipe, python_step=run)

    def save_enhancement(self, manifest_id: str, body: dict) -> dict:
        if not isinstance(body, dict) or set(body) not in ({"display_recipe_id"}, {"recipe"},
                                                         {"recipe", "recipe_id", "version"}):
            raise ServiceError(400, "請提供配方或顯示選擇。")
        with self._annotation_lock:
            path = self._enhancements_path(manifest_id)
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                # Serialize version checks across local service processes as well as threads.
                with path.with_suffix(".lock").open("a+b") as guard:
                    if os.name == "posix":
                        import fcntl
                        fcntl.flock(guard, fcntl.LOCK_EX)
                    state = self._load_enhancements(path)
                    recipes = state["recipes"]
                    if "display_recipe_id" in body:
                        chosen = body["display_recipe_id"]
                        if chosen is not None and not any(r["recipe_id"] == chosen for r in recipes):
                            raise ServiceError(409, "找不到顯示配方，請重新載入。")
                        state["display_recipe_id"] = chosen
                        result = {"display_recipe_id": chosen}
                    else:
                        recipe = self._checked_recipe(body["recipe"])
                        version = 0
                        key = uuid4().hex
                        slot = len(recipes)
                        if "recipe_id" in body:
                            version, key = body["version"], body["recipe_id"]
                            if type(version) is not int or version < 1 or not isinstance(key, str):
                                raise ServiceError(400, "配方版本無效。")
                            slot = next((i for i, r in enumerate(recipes) if r["recipe_id"] == key), -1)
                            if slot < 0 or recipes[slot]["version"] != version:
                                raise ServiceError(409, "此配方已更新，請重新載入或另存新配方。")
                            if recipes[slot]["recipe"]["schema"] != recipe["schema"]:
                                raise ServiceError(409, "不同格式的配方請另存副本，原配方仍可重播。")
                        result = {"recipe_id": key, "version": version+1, "recipe": recipe,
                                  "recipe_digest": enhancement.recipe_digest(recipe)}
                        recipes[slot:slot+1] = [result]
                        state["display_recipe_id"] = key
                    _atomic_json(path, state)
                    return result
            except enhancement.RecipeError as exc:
                raise ServiceError(422, str(exc)) from exc
            except OSError as exc:
                raise ServiceError(409, "無法保存影像強化配方，請檢查可用空間或權限。") from exc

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
        if source.get("lv_handoff") and (path != Path(raw) or path.parent != Path(str(root_value))):
            raise ServiceError(403, "LV 交接影像不在原授權範圍。")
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
        if scope := source.get("lv_handoff"):
            return lv_handoff.class_options(root, scope)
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
            for row in rows if row["source_type"] != "cv_review"
        ]

    def resolve_directory(
        self, params: dict[str, Any], path_field: str, grant_field: str, *, require_grant: bool = False,
    ) -> Any:
        if grant_field not in params:
            if require_grant and self.folder_grant_resolver is not None:
                raise ServiceError(403, "請使用 NativeApp 選擇資料夾並授權存取。")
            return params.get(path_field)
        if params.get(path_field):
            raise ServiceError(400, "資料夾授權格式不正確，請重新選擇。")
        path, result = self._redeem_directory_grant(params[grant_field])
        if "lv_handoff" in result:
            raise ServiceError(403, "這個資料夾授權只適用於指定的 LV 標註交接。")
        return str(path)

    def _redeem_directory_grant(self, grant: Any) -> tuple[Path, dict]:
        if not isinstance(grant, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", grant):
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
            return path, result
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
        if not isinstance(requested, list) or len(requested) > 32:
            raise ServiceError(400, "請選擇支援的圖片格式。")
        if any(not isinstance(extension, str) or not re.fullmatch(r"\.[a-zA-Z0-9]{1,16}", extension) for extension in requested):
            raise ServiceError(400, "副檔名須以 . 開頭，並包含 1 到 16 個英文字母或數字。")
        extensions = list(dict.fromkeys(extension.lower() for extension in requested))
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

    def open_lv_handoff(self, params: dict[str, Any]) -> dict[str, Any]:
        """Redeem a host-scoped grant and select the exact staged LV dataset."""
        handoff_id = params.get("handoff_id")
        if set(params) != {"handoff_id", "folder_grant_id"} or not isinstance(handoff_id, str) or not lv_handoff.HANDOFF_ID.fullmatch(handoff_id):
            raise ServiceError(400, "LV 交接批次識別或資料夾授權格式不正確。")
        folder, grant = self._redeem_directory_grant(params["folder_grant_id"])
        try:
            scope = lv_handoff.authorized_scope(grant.get("lv_handoff"), handoff_id)
        except ValueError as exc:
            raise ServiceError(403, "資料夾授權不適用於指定的 LV 交接批次。") from exc
        with self._lv_handoff_lock:
            try:
                images = lv_handoff.staged_images(folder, scope)
            except (OSError, RuntimeError, ValueError) as exc:
                raise ServiceError(409, "LV 交接的影像名稱或內容已變更。請回 LV 重新送出這批影像。") from exc
            if self.db_path.is_symlink() or self.db_path.parent.resolve() != self.db_path.parent:
                raise ServiceError(403, "標註資料庫位置不安全。")
            self._scoped_grants[folder] = {"folder_grant_id": params["folder_grant_id"]}
            paths = {str(image) for image in images}
            manifests = manifest_db.list_manifests(self.db_path) if self.db_path.is_file() else []
            for row in manifests:
                config = row.get("source_config") or {}
                if row.get("source_type") != "folder" or config.get("folder_path") != str(folder):
                    continue
                bound = config.get("lv_handoff")
                if bound is not None and bound != scope:
                    raise ServiceError(409, "既有工作區的授權與這批 LV 影像不符。")
                items = manifest_db.get_manifest_items(self.db_path, row["manifest_id"])
                if len(items) == len(paths) and {item.get("file_path") for item in items} == paths:
                    if bound is None:
                        manifest_db.attach_lv_handoff(self.db_path, row["manifest_id"], str(folder), scope)
                    return {"handoff_id": handoff_id, "manifest_id": row["manifest_id"], "name": row["name"],
                            "item_count": len(images), "reused": True}
                if bound is not None:
                    raise ServiceError(409, "既有工作區的影像清單與這批 LV 影像不符。")
            try:
                items = []
                for image in images:
                    with os.fdopen(os.open(image, lv_handoff.IMAGE_OPEN_FLAGS), "rb") as stream, Image.open(stream) as picture:
                        items.append({
                            "item_id": uuid4().hex, "file_path": str(image), "width": picture.width,
                            "height": picture.height, "file_hash": None, "metadata": {},
                        })
            except (OSError, ValueError, Image.DecompressionBombError) as exc:
                raise ServiceError(422, "LV 交接內有無法讀取的影像。請回 LV 檢查並重新送出。") from exc
            manifest_id = uuid4().hex
            name = f"LV 標註交接 · {handoff_id}"
            manifest_db.create_manifest(
                self.db_path, manifest_id, name, "folder",
                {"folder_path": str(folder), "recursive": False, "lv_handoff": scope}, items=items,
            )
            return {"handoff_id": handoff_id, "manifest_id": manifest_id, "name": name,
                    "item_count": len(images), "reused": False}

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
        if mode == "local" and self.folder_grant_resolver is not None:
            for key in ("folder_grant_id", "lv_handoff_id"):
                if key in params:
                    self._review_grants[path] = {key: params[key]}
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

    def _lv_spec(self, manifest):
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

        return spec

    def _outlier_context(self,manifest,records):
        data = (self._lv_spec(manifest) or {}).get("outlier_scores_v1")
        if (not isinstance(data,dict) or set(data)!={"method","batch_id","rows"}
                or any(not isinstance(data[k],str) or not _EXTERNAL_TASK_ID_PATTERN.fullmatch(data[k])
                       for k in ("method","batch_id"))
                or not isinstance(data["rows"],list) or len(data["rows"])!=len(records)):
            return None
        index = {Path(str(r.get("file_path") or "")).stem.lower():r["item_id"] for r in records}
        if len(index)!=len(records):
            return None
        scores = {}
        for row in data["rows"]:
            if not isinstance(row,dict) or set(row)!={"sha256","score"}:
                return None
            key,score = row["sha256"],row["score"]
            if not isinstance(key,str) or not re.fullmatch(r"[a-fA-F0-9]{64}",key):
                return None
            iid = index.get(key.lower())
            if (not iid or iid in scores or type(score) not in (int,float)
                    or abs(score)>1.7976931348623157e308 or not math.isfinite(score)):
                return None
            scores[iid] = score
        return dict(method=data["method"],batch_id=data["batch_id"],scores=scores)

    def _duplicate_handoff_context(self, manifest: dict[str, Any]) -> dict[str, Any] | None:
        spec = self._lv_spec(manifest)
        if not spec:
            return None
        payload = spec["payload"]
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
                not left_id or not right_id or left_id == right_id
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
            if not math.isfinite(normalized_distance) or normalized_distance < 0:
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
        if method not in ("phash", "embedding"):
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

    def _list_annotations(self, rows: list[dict]) -> tuple[dict[str, dict], dict[str, str]]:
        annotations, errors = {}, {}
        for row in rows:
            item_id = row["item_id"]
            path = Path(str(row.get("file_path") or ""))
            source = {"flags": {}, "shapes": []}
            try:
                if not path.is_file():
                    raise ServiceError(422, "無法讀取影像，請檢查來源。")
                source = self._read_annotation_source(path)
                if source["shapes"] or "imageWidth" in source or source.get("imageData"):
                    width, height = row.get("width"), row.get("height")
                    size = (width, height) if width and height and not jpeg_coordinates(path) else _annotation_size(path)
                    source = self._check_source_geometry(path, source, size)
            except ServiceError as exc:
                errors[item_id] = exc.message
            annotations[item_id] = source
        return annotations, errors

    @staticmethod
    def _verify_lv_images(manifest: dict, *, verify_bytes: bool) -> None:
        source = manifest.get("source_config") or {}
        if scope := source.get("lv_handoff"):
            try:
                lv_handoff.staged_images(Path(source["folder_path"]), scope, verify_bytes=verify_bytes)
            except (OSError, RuntimeError, ValueError) as exc:
                raise ServiceError(409, "LV 交接影像已變更，請重新送出。") from exc

    def workspace(self, manifest_id: str, settings: dict[str, Any] | None = None) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        self._verify_lv_images(manifest, verify_bytes=False)
        source = manifest.get("source_config") or {}
        scope = source.get("lv_handoff")
        batch_labels = lv_handoff.class_options(Path(source["folder_path"]), scope) if scope else []
        cfg = self._process("012")._cfg
        saved = cfg.load_config()
        values = settings or {}
        result = self._process("012").execute_logic(
            {
                "manifest_id": manifest_id,
                "annotation_tool": values.get("annotation_tool", saved.get("annotation_tool", "x-anylabeling")),
                "labels": source.get("viewer_labels") or batch_labels or values.get("labels", saved.get("annotation_labels", [])),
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
        annotations, errors = self._list_annotations(rows)
        classifications = self._resolved_classifications(manifest_id, rows, annotations=annotations)
        folder_root = self._display_folder_root(manifest)
        items = []
        for item in rows:
            annotation_path = item.get("ann_path") or ""
            ann = annotations[item["item_id"]]
            classification = classifications[item["item_id"]]
            review = self._review_data(str(item.get("file_path") or ""), annotation=ann,
                                       error=errors.get(item["item_id"], ""))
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
            "lv_handoff_id": (scope or {}).get("handoff_id"),
            "manifest_name": result.get("manifest_name", manifest_id),
            "folder_access": self.folder_access(manifest),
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
        annotations, errors = self._list_annotations(rows)
        classifications = self._resolved_classifications(manifest_id, rows, annotations=annotations)
        public = []
        for row in rows:
            ann = annotations[row["item_id"]]
            classification = classifications[row["item_id"]]
            if classification_filter and bool(classification) != (requested_filter == "已分類"):
                continue
            shapes = ann.get("shapes", [])
            review = self._review_data(str(row.get("file_path") or ""), annotation=ann,
                                       error=errors.get(row["item_id"], ""))
            public.append(
                self._public_item(
                    row,
                    {
                        "has_annotation": bool(shapes or review.get("review_negative")),
                        "has_bbox": bool(row.get("has_bbox", row.get("shape_count", 0))),
                        "has_classification": bool(classification),
                        "classification": classification,
                        "shape_count": len(shapes),
                        "labels": row.get("labels") or list(dict.fromkeys(
                            str(shape.get("label") or "") for shape in shapes if shape.get("label")
                        )),
                        **review,
                        "max_conf": self._max_confidence(shapes),
                    },
                    folder_root=folder_root,
                )
            )
        return public

    @cached_property
    def recovery(self):
        from .annotation_recovery import AnnotationRecovery
        return AnnotationRecovery(self)

    def _editor_path(self, manifest: dict, item: dict) -> Path:
        self._require_open_iwisc_task(manifest)
        self._verify_lv_images(manifest, verify_bytes=True)
        if manifest.get("source_type") == "folder" and not (manifest.get("source_config") or {}).get("lv_handoff"):
            return self._authorized_item_path(manifest, item)
        return self._local_item_path(manifest, item)

    def _item_revisions(self, manifest_id: str, item_id: str, path: Path) -> tuple[str, str]:
        """Content versions for the editor. Review changes only invalidate model previews."""
        return self._editor_versions(manifest_id, item_id, path)[:2]

    def _editor_versions(self, manifest_id: str, item_id: str, path: Path) -> tuple[str, str, str, str]:
        try:
            image_digest = self._prediction_file_digest(path)
        except (OSError, prelabel.PrelabelError) as exc:
            raise ServiceError(422, "無法讀取影像版本，請檢查原圖。") from exc
        if image_digest is None:
            raise ServiceError(409, "原圖已移動或移除，請重新載入。")
        try:
            annotation_digest = self._prediction_file_digest(path.with_suffix(".json"))
        except (OSError, prelabel.PrelabelError):
            # Keep inaccessible files distinct from missing ones. The strict reader
            # reports the specific read-only reason without following a symlink.
            annotation_digest = "unreadable"
        image_revision = self._image_revision(manifest_id, item_id, image_digest)
        # A renewed folder can receive new manifest/item IDs. Private history
        # still belongs to the exact same file and bytes, never a replacement.
        image_key = hashlib.sha256(os.fsencode(path) + b"\0" + image_digest.encode("ascii")).hexdigest()
        return image_revision, self._document_revision(image_revision, annotation_digest), image_key, annotation_digest or "missing"

    @staticmethod
    def _image_revision(manifest_id: str, item_id: str, image_digest: str) -> str:
        identity = f"image:v1:{manifest_id}:{item_id}:{image_digest}"
        return hashlib.sha256(identity.encode("utf-8")).hexdigest()

    @staticmethod
    def _document_revision(image_revision: str, annotation_digest: str | None) -> str:
        document = f"annotation:v1:{image_revision}:{annotation_digest or 'missing'}"
        return hashlib.sha256(document.encode("ascii")).hexdigest()

    def item_detail(self, manifest_id: str, item_id: str) -> dict[str, Any]:
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        for _ in range(2):
            before = self._item_revisions(manifest_id, item_id, path)
            detail = self._item_detail_snapshot(manifest, item, path, before[1])
            if before == self._item_revisions(manifest_id, item_id, path):
                return {**detail, "image_revision": before[0], "revision": before[1]}
        raise ServiceError(409, "讀取期間影像或標注已變更，請重新載入。")

    def _item_detail_snapshot(
        self, manifest: dict[str, Any], item: dict[str, Any], path: Path, revision: str,
    ) -> dict[str, Any]:
        manifest_id, item_id = manifest["manifest_id"], item["item_id"]
        read_only_reason = None
        annotation = {"flags": {}, "shapes": []}
        try:
            size = _annotation_size(path)
            item = {**item, "width": size[0], "height": size[1]}
            annotation = self._read_annotation_source(path)
            annotation = self._check_source_geometry(path, annotation, size)
        except ServiceError as exc:
            read_only_reason = exc.message
        classification = self._resolved_classifications(
            manifest_id, [item], annotations={item_id: annotation}
        )[item_id]
        annotation["imagePath"] = path.name
        annotation["imageData"] = None
        review = self._review_data(str(path), annotation=annotation, revision=revision,
                                   classification=classification, error=read_only_reason or "")
        return {
            "work_revision": review.pop("work_revision"),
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
            **({"annotation_read_only_reason": read_only_reason} if read_only_reason else {}),
        }

    def image(self, manifest_id: str, item_id: str) -> tuple[bytes, str]:
        payload, content_type, _ = self.image_with_revision(manifest_id, item_id)
        return payload, content_type

    def image_with_revision(self, manifest_id: str, item_id: str) -> tuple[bytes, str, str]:
        manifest, item = self._raw_item(manifest_id, item_id)
        path = self._local_item_path(manifest, item)
        # Bind the version to the same bytes we display, even for converted previews.
        data = path.read_bytes()
        revision = self._image_revision(manifest_id, item_id, hashlib.sha256(data).hexdigest())
        if path.suffix.lower() not in {".jpg", ".jpeg", ".png", ".bmp", ".webp"}:
            preview = io.BytesIO()
            try:
                with Image.open(io.BytesIO(data)) as source:
                    source.seek(0)
                    image = ImageOps.exif_transpose(source)
                    mode = "RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB"
                    image.convert(mode).save(preview, format="PNG")
            except (OSError, ValueError, Image.DecompressionBombError) as exc:
                raise ServiceError(422, "The selected image could not be previewed") from exc
            return preview.getvalue(), "image/png", revision
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        return data, content_type, revision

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
        if annotation_path.is_symlink():
            return {"flags": {}, "shapes": []}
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
    def _read_annotation_source(image_path: Path) -> dict[str, Any]:
        """Refuse to overwrite a damaged or unrelated LabelMe sidecar."""
        sidecar = image_path.with_suffix(".json")
        try:
            mode = sidecar.lstat().st_mode
            if stat.S_ISLNK(mode):
                raise ServiceError(422, "原標注檔為符號連結，請先確認 JSON。")
            if not stat.S_ISREG(mode):
                raise ServiceError(422, "原標注檔不是一般檔案，請先確認 JSON。")
            value = json.loads(
                sidecar.read_text(encoding="utf-8"), object_pairs_hook=_unique_fields,
                parse_float=_finite_float, parse_constant=_finite_float,
            )
        except FileNotFoundError:
            return {"version": "2.4.0", "flags": {}, "shapes": []}
        except (OSError, UnicodeError, ValueError) as exc:
            raise ServiceError(422, "原標注檔無法讀取，請先檢查該 JSON；原檔未變更。") from exc
        if (
            not isinstance(value, dict)
            or not isinstance(value.get("shapes"), list)
            or any(not isinstance(shape, dict) for shape in value["shapes"])
            or ("flags" in value and not isinstance(value["flags"], dict))
        ):
            raise ServiceError(422, "原標注檔格式無效，請先檢查該 JSON；原檔未變更。")
        image_name = value.get("imagePath")
        if image_name is not None and image_name != "":
            if not isinstance(image_name, str):
                raise ServiceError(422, "原標注檔的影像名稱無效，請先檢查該 JSON；原檔未變更。")
            name = Path(image_name.replace("\\", "/")).name
            matches = name == image_path.name
            if not matches and name:
                # On a case-insensitive filesystem a LabelMe path may have
                # different capitalization but still identify this same file.
                try:
                    matches = image_path.samefile(image_path.with_name(name))
                except (OSError, ValueError):
                    matches = False
            if not matches:
                raise ServiceError(422, "原標注檔屬於另一張影像，請檢查同名圖片；原檔未變更。")
        return {**value, "flags": value.get("flags", {})}

    @staticmethod
    def _check_source_geometry(path: Path, source: dict[str, Any], size: tuple[int, int]) -> dict[str, Any]:
        _check_annotation_space(path, source, size)
        try:
            displayed = oriented_annotation(path, source, strict_masks=True)
        except mask_codec.MaskCodecError as exc:
            raise ServiceError(422, str(exc)) from exc
        for raw, shape in zip(source["shapes"], displayed["shapes"]):
            if shape.get("shape_type") == "mask":
                try:
                    if "mask_patch" in shape:
                        raise mask_codec.MaskCodecError("遮罩不可含兩套像素資料。")
                    mask_codec.labelme_to_mask_patch(shape, *size)
                except mask_codec.MaskCodecError as exc:
                    raise ServiceError(422, f"原標注檔的遮罩無效。{exc}") from exc
                continue
            if shape.get("shape_type") == "rectangle":
                try:
                    _rectangle_points(shape, size)
                except ServiceError as exc:
                    raise ServiceError(422, f"原標注檔的矩形無效，請先檢查座標。{exc.message}") from exc
            if raw != shape and _protected_shape(shape, size):
                raise ServiceError(422, "受保護圖形無法安全轉換 EXIF 座標，請先檢查原圖與 JSON。")

        return displayed

    @classmethod
    def _read_annotation_for_write(cls, image_path: Path, size: tuple[int, int] | None = None) -> dict[str, Any]:
        source = cls._read_annotation_source(image_path)
        cls._check_source_geometry(image_path, source, size or _annotation_size(image_path))
        return source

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

    @staticmethod
    def _decision_stat(path: Path) -> list[int] | None:
        try:
            image = path.stat()
            try:
                sidecar = path.with_suffix(".json").stat()
            except FileNotFoundError:
                return [image.st_size, image.st_mtime_ns, -1, -1]
            return [image.st_size, image.st_mtime_ns, sidecar.st_size, sidecar.st_mtime_ns]
        except OSError:
            return None

    @staticmethod
    def _review_record(path: Path) -> tuple[dict, str, str]:
        review_path = path.with_name(path.name + ".review.json")
        digest = "unreadable"
        try:
            if not stat.S_ISREG(review_path.lstat().st_mode):
                raise ValueError
            data = review_path.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            record = json.loads(data, object_pairs_hook=_unique_fields, parse_constant=_finite_float)
            if not isinstance(record, dict) or record.get("status") not in ("approved", "rejected", "pending"):
                raise ValueError
            return record, digest, ""
        except FileNotFoundError:
            return {}, "missing", ""
        except (OSError, UnicodeError, ValueError):
            return {}, digest, "無法安全讀取審核紀錄，請檢查 review.json。"

    def _review_data(
        self, file_path: str, *, annotation: dict | None = None, revision: str | None = None,
        classification: str = "", error: str = "", review_snapshot: tuple[dict, str, str] | None = None,
    ) -> dict[str, Any]:
        if not file_path:
            return resolve_review({}, has_shapes=False, error="找不到影像。")
        path = Path(file_path)
        if annotation is None:
            try:
                annotation = self._read_annotation_source(path)
            except ServiceError as exc:
                annotation, error = {"shapes": []}, exc.message
        record, digest, record_error = review_snapshot or self._review_record(path)
        negative = ""
        if record.get("negative_sample_revision") and not (error or record_error or annotation["shapes"]):
            negative = self._process("014").negative_sample_revision(file_path)
        state = resolve_review(
            record, has_shapes=bool(annotation["shapes"]), revision=revision, negative_revision=negative,
            decision_stat=self._decision_stat(path) if revision is None and "decision_stat" in record else None,
            error=error or record_error,
        )
        if revision is not None:
            identity = json.dumps(["work:v1", revision, digest, classification], ensure_ascii=False)
            state["work_revision"] = hashlib.sha256(identity.encode("utf-8")).hexdigest()
        return state

    def _review_status(self, file_path: str) -> str:
        return self._review_data(file_path)["review_status"]

    def save_reviewed_annotation(self, manifest_id, item_id, value, revision, work_revision):
        """Check both review and editor state in the same critical section as a batch write."""
        with self._annotation_lock:
            _, item = self._raw_item(manifest_id, item_id)
            key = str(Path(item["file_path"]).with_suffix(".json")).casefold()
            if any(r["item_id"] != item_id and r.get("file_path") and
                   str(Path(r["file_path"]).with_suffix(".json")).casefold() == key
                   for r in manifest_db.get_manifest_items(self.db_path, manifest_id)):
                raise ServiceError(409, "多張影像共用同一標註檔，已略過。")
            current = self.item_detail(manifest_id, item_id)
            if (not revision or not work_revision or not isinstance(value, dict)
                    or revision != current["revision"] or work_revision != current["work_revision"]
                    or current.get("annotation_read_only_reason")
                    or current["item"].get("work_state") in ("verified", "negative", "excluded")
                    or current["item"].get("review_status") == "approved"):
                raise ServiceError(409, "影像、標註或審核狀態已變更，請重新檢查。")
            return self.save_annotation(manifest_id, item_id, value, expected_revision=revision)

    def save_annotation(
        self, manifest_id: str, item_id: str, value: dict[str, Any], *, expected_revision: str | None = None,
    ) -> dict[str, Any]:
        manifest, item = self._raw_item(manifest_id, item_id)
        with self._annotation_lock:
            path = self._editor_path(manifest, item)
            annotation_path = path.with_suffix(".json")

            image_revision, current, image_key, original_digest = self._editor_versions(manifest_id, item_id, path)
            if expected_revision is not None and current != expected_revision:
                raise ServiceError(409, "影像或標注已變更，請先比對最新內容再儲存。")
            shapes = value.get("shapes")
            if not isinstance(shapes, list) or len(shapes) > 10000:
                raise ServiceError(400, "Annotation must contain a valid shapes list")
            if any(not isinstance(shape, dict) for shape in shapes):
                raise ServiceError(400, "Each annotation shape must be an object")
            if (manifest.get("source_config") or {}).get("lv_handoff"):
                allowed = set(self._canvas_source_labels(manifest, path))
                for index, shape in enumerate(shapes, 1):
                    label = shape.get("label")
                    if allowed and (not isinstance(label, str) or label not in allowed):
                        raise ServiceError(422, f"第 {index} 個物件的類別不在這批 LV 清單中，請重新選擇類別再儲存。")
            size = _annotation_size(path)
            existing = self._read_annotation_source(path)
            displayed = self._check_source_geometry(path, existing, size)
            previous = displayed["shapes"]
            _check_annotation_space(path, value, size)
            coordinates = jpeg_coordinates(path)
            if coordinates and coordinates.raw == size and any(s.get("shape_type") == "mask" for s in shapes):
                # React edits in display space. Store the orientation when dimensions
                # alone cannot distinguish a new file from an ambiguous legacy one.
                value = {**value, "annotation_exif_orientation": coordinates.orientation}
            try:
                submitted = oriented_annotation(path, value, strict_masks=True)["shapes"]
            except mask_codec.MaskCodecError as exc:
                raise ServiceError(422, str(exc)) from exc
            unchanged_masks = Counter(
                (s["mask"], tuple(map(tuple, s["points"]))) for s in previous if s.get("shape_type") == "mask"
            )
            protected = []
            legacy_closed: dict[tuple, list[dict[str, Any]]] = {}
            for position, shape in enumerate(previous, 1):
                if shape.get("shape_type") == "mask":
                    continue
                if _protected_shape(shape, size):
                    protected.append((position, shape))
                elif (key := _closed_polygon_key(shape)) is not None:
                    legacy_closed.setdefault(key, []).append(shape)
            remaining = iter(protected)
            # Keep the native vertex order of untouched four-corner rectangles.
            existing_corners = {
                tuple(map(tuple, shape["points"])) for shape in previous
                if shape.get("shape_type") == "rectangle" and len(shape["points"]) == 4
            }
            checked_shapes = []
            for position, shape in enumerate(submitted, 1):
                if shape.get("shape_type") == "mask":
                    if "mask_patch" in shape or not isinstance(shape.get("label"), str) or not shape["label"].strip():
                        raise ServiceError(422, f"第 {position} 個遮罩需要類別和唯一的 mask 欄位。")
                    try:
                        patch = mask_codec.labelme_patch_fields(shape)
                        identity = (shape["mask"], tuple(map(tuple, shape["points"])))
                        if unchanged_masks[identity]:
                            unchanged_masks[identity] -= 1
                            checked_shapes.append(shape)
                        else:
                            metadata = {k: v for k, v in shape.items() if k != "mask"}
                            checked_shapes.append(mask_codec.mask_patch_to_labelme(patch, *size, shape=metadata))
                    except mask_codec.MaskCodecError as exc:
                        raise ServiceError(422, f"第 {position} 個遮罩無效。{exc}") from exc
                elif _protected_shape(shape, size):
                    original = next(remaining, None)
                    if original is None or not _same_json(original[1], shape):
                        reason = _polygon_error(shape.get("points"), size) if shape.get("shape_type") == "polygon" else None
                        if _obb_flag(shape) and not reason:
                            reason = "旋轉框須有四個順時針直角頂點且對角線中點一致。"
                        raise ServiceError(422, f"第 {position} 個物件：{reason or ''}受保護圖形不可新增、修改或重新排序。")
                    checked_shapes.append(original[1])
                elif (key := _closed_polygon_key(shape)) is not None:
                    # One unchanged legacy occurrence can be retained once, even after reordering.
                    matches = legacy_closed.get(key, [])
                    match = next((i for i, old in enumerate(matches) if _same_json(old, shape)), None)
                    if match is None:
                        raise ServiceError(422, f"第 {position} 個物件：新建或修改的多邊形不可重複首點。")
                    checked_shapes.append(matches.pop(match))
                elif shape.get("shape_type") == "rectangle":
                    points = _rectangle_points(shape, size)
                    if len(points) == 4 and tuple(map(tuple, shape["points"])) in existing_corners:
                        points = shape["points"]
                    checked_shapes.append({**shape, "points": points})
                else:
                    checked_shapes.append(shape)
            missing = next(remaining, None)
            if missing is not None:
                raise ServiceError(422, f"原檔第 {missing[0]} 個物件為受保護圖形，不可移除或修改。")
            updated = {
                **existing,
                "version": str(value.get("version") or existing.get("version") or "2.4.0"),
                "flags": value.get("flags") if isinstance(value.get("flags"), dict) else existing.get("flags", {}),
                "shapes": checked_shapes,
                "imagePath": path.name,
                "imageData": None,
                "imageHeight": size[1],
                "imageWidth": size[0],
            }
            if coordinates and coordinates.raw == size and any(s.get("shape_type") == "mask" for s in checked_shapes):
                updated["annotation_exif_orientation"] = coordinates.orientation
            # Bind the response to our own bytes, even if an external editor
            # replaces the file immediately after our rename.
            payload = json.dumps(updated, ensure_ascii=False, indent=2) + "\n"
            revision = self._document_revision(image_revision, hashlib.sha256(payload.encode("utf-8")).hexdigest())
            def check_revision() -> None:
                if self._editor_path(manifest, item) != path or self._item_revisions(manifest_id, item_id, path)[1] != current:
                    raise ServiceError(409, "影像或標注已變更，請先比對最新內容再儲存。")

            self.recovery.archive(image_key, original_digest, displayed, value)
            _atomic_text(annotation_path, payload, before_replace=check_revision)
            self.recovery.saved(image_key, value)
            self._sync_iwisc_task_bundle(manifest_id, item_id)
            classification = self._resolved_classifications(manifest_id, [item], annotations={item_id: updated})[item_id]
            review = self._review_data(str(path), annotation=updated, revision=revision, classification=classification)
        return {"item_id": item_id, "saved": True, "shape_count": len(checked_shapes), "revision": revision, **review}

    def _write_classification_flags(self, image_path: Path, label: str, score: float) -> None:
        sidecar = image_path.with_suffix(".json")
        size = _annotation_size(image_path)
        annotation = self._read_annotation_for_write(image_path, size)
        if not sidecar.exists():
            annotation.update(imagePath=image_path.name, imageData=None, imageWidth=size[0], imageHeight=size[1])
        annotation["flags"] = {**annotation["flags"], "classification": label, "confidence": score}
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
            _, revision = self._item_revisions(manifest_id, item_id, path)
            review = self._review_data(str(path), revision=revision, classification=label)
        return {"item_id": item_id, "classification": label, "revision": revision, **review}

    def _check_review_access(self, manifest: dict, path: Path, review_path: Path) -> None:
        self._require_open_iwisc_task(manifest)
        if self.folder_grant_resolver is not None and manifest.get("source_type") == "folder":
            folder = (manifest.get("source_config") or {}).get("folder_path")
            grant = self._folder_grant(manifest)
            if not grant:
                raise ServiceError(403, "請先用 NativeApp 重新選擇影像資料夾並授權。")
            try:
                root, _, _ = self._local_source_settings(grant)
            except ServiceError as exc:
                raise ServiceError(403, "無法驗證已選資料夾，請重新授權。") from exc
            if root != Path(folder) or not path.is_relative_to(root):
                raise ServiceError(403, "資料夾授權已改變，請重新選擇。")
        try:
            for target in (review_path.parent, review_path):
                if target == review_path and not target.exists() and not target.is_symlink():
                    continue
                mode = target.lstat().st_mode
                if stat.S_ISLNK(mode) or not mode & 0o222 or not os.access(target, os.W_OK):
                    raise ServiceError(403, "審核來源唯讀或無法安全寫入，請確認資料夾權限。")
        except OSError as exc:
            raise ServiceError(403, "無法確認審核來源的寫入權限。") from exc

    def review(
        self, manifest_id: str, item_id: str, status: str | None = None, comment: str = "", *,
        negative: bool = False, clear_record: bool = False, action: str | None = None,
        expected_work_revision: str | None = None,
    ) -> dict[str, Any]:
        actions = {"confirm_negative": "pending", "verify": "approved", "flag": "rejected",
                   "exclude": "rejected", "reset": "pending"}
        if action is not None or expected_work_revision is not None:
            if (not isinstance(action, str) or action not in actions or status is not None or negative or clear_record
                    or not isinstance(expected_work_revision, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_work_revision)
                    or not _slice_text(comment, 4000)):
                raise ServiceError(400, "工作狀態、版本或備註格式無效。")
            if action == "exclude" and not comment.strip():
                raise ServiceError(400, "請填寫排除原因。")
            status = actions[action]
        elif status not in ("pending", "approved", "rejected"):
            raise ServiceError(400, "Review status must be pending, approved, or rejected")
        if clear_record and (status != "pending" or negative):
            raise ServiceError(400, "只有重設為待審時可以清除原審核紀錄。")

        with self._annotation_lock:
            manifest, item = self._raw_item(manifest_id, item_id)
            path = self._local_item_path(manifest, item)
            review_path = path.with_name(path.name + ".review.json")
            self._check_review_access(manifest, path, review_path)
            detail = self.item_detail(manifest_id, item_id)
            record, _, error = self._review_record(path)
            if error or detail.get("annotation_read_only_reason"):
                raise ServiceError(409, error or detail["annotation_read_only_reason"])

            def recheck() -> None:
                latest_manifest, latest_item = self._raw_item(manifest_id, item_id)
                if self._local_item_path(latest_manifest, latest_item) != path:
                    raise ServiceError(409, "影像來源已變更，請重新載入。")
                self._check_review_access(latest_manifest, path, review_path)
                latest = self.item_detail(manifest_id, item_id)
                if latest.get("annotation_read_only_reason") or latest["work_revision"] != detail["work_revision"]:
                    raise ServiceError(409, "影像、標註、分類或審核已變更，請重新載入比對。")

            current = detail["item"]
            state = current["work_state"]
            if action is not None:
                if expected_work_revision != detail["work_revision"]:
                    raise ServiceError(409, "工作版本已變更，請重新載入比對。")
                if action == "confirm_negative" and state != "unlabeled":
                    raise ServiceError(409, "只有未標註的空圖可確認為正常。")
                if action == "verify" and state not in ("labeled", "negative"):
                    raise ServiceError(409, "請先保存標註或確認正常，再核驗。")
                negative = action == "confirm_negative" or (action == "verify" and current["review_negative"])
            if state == "excluded" and action != "reset":
                raise ServiceError(409, "已排除的影像必須先重設。")
            if clear_record:
                recheck()
                review_path.unlink(missing_ok=True)
            else:
                decision_fields = {"work_intent", "decision_revision", "decision_stat", "negative_sample_revision"}
                value = {k: v for k, v in record.items() if k not in decision_fields}
                value.update(status=status, comment="" if action == "reset" else str(comment)[:4000],
                             reviewer=os.environ.get("USERNAME") or os.environ.get("USER") or "unknown",
                             timestamp=datetime.now().astimezone().isoformat(timespec="seconds"))
                if action is not None:
                    value.update(work_intent=action, decision_revision=detail["revision"],
                                 decision_stat=self._decision_stat(path))
                if negative:
                    evidence = self._process("014").negative_sample_revision(str(path))
                    if (action is None and status != "approved") or not evidence:
                        raise ServiceError(409, "只有無標注且可讀取的圖片可以確認為負樣本。")
                    value["negative_sample_revision"] = evidence
                payload = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
                _atomic_text(review_path, payload, before_replace=recheck)
            saved = self.item_detail(manifest_id, item_id)
            result = saved["item"]
            return {"item_id": item_id, "status": result["review_status"], "comment": result["review_comment"],
                    "reviewer": result["reviewer"], "timestamp": result["reviewed_at"],
                    "work_state": result["work_state"], "work_reason": result["work_reason"],
                    "work_revision": saved["work_revision"], "review_negative": result["review_negative"]}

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
            if transitions:
                # Preflight the affected files before the bulk operation writes its first file.
                for row in manifest_db.get_manifest_items(self.db_path, manifest_id):
                    raw = row.get("file_path")
                    if not raw or urlparse(raw).scheme in {"http", "https"}:
                        continue
                    sidecar = Path(raw).with_suffix(".json")
                    if sidecar.is_symlink():
                        raise ServiceError(422, "標注檔為符號連結，請先確認 JSON。")
                    if not sidecar.exists():
                        continue
                    path = self._local_item_path(manifest, row)
                    if path.with_suffix(".json") != sidecar.resolve():
                        raise ServiceError(422, "標注檔與原圖路徑不符，請先確認 JSON。")
                    annotation = self._read_annotation(str(sidecar))
                    label = annotation["flags"].get("classification")
                    changing_class = isinstance(label, str) and label in transitions
                    if not changing_class and not any(
                        isinstance(shape.get("label"), str) and shape["label"] in transitions
                        for shape in annotation["shapes"]
                    ):
                        continue
                    size = _annotation_size(path)
                    source = self._read_annotation_for_write(path, size)
                    for shape in oriented_annotation(path, source)["shapes"]:
                        if isinstance(shape.get("label"), str) and shape["label"] in transitions and _protected_shape(shape, size):
                            raise ServiceError(422, "受保護圖形不可批次改名或移除，請保留原始內容。")
                    item_id = row["item_id"]
                    path_key = str(path)
                    if changing_class and (classified.get(item_id) in transitions or by_path.get(path_key) in transitions):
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

    def _export_review(self, manifest_id: str, item: dict, classification: str) -> dict:
        """Resolve one coherent source snapshot for both the planner and the writers."""
        file_path = item.get("file_path")
        if not file_path:
            return {**resolve_review({}, has_shapes=False, error="找不到影像。"), "raw": [], "work_revision": "missing"}
        path = Path(file_path)
        record = self._review_record(path)
        annotation = {"shapes": []}
        revision, error = "unreadable", ""
        try:
            before = self._item_revisions(manifest_id, item["item_id"], path)
            revision = before[1]
            annotation = self._read_annotation_source(path)
            annotation = self._check_source_geometry(path, annotation, _annotation_size(path))
            if before != self._item_revisions(manifest_id, item["item_id"], path):
                raise ServiceError(409, "讀取期間影像或標注已變更，請重新預覽。")
        except ServiceError as exc:
            if exc.status == 409 and revision != "unreadable":
                raise
            error = exc.message
        state = self._review_data(file_path, annotation=annotation, revision=revision, classification=classification,
                                  error=error, review_snapshot=record)
        return {**state, "raw": annotation["shapes"], "legacy_rejected": not error and not record[2]
                and record[0].get("status") == "rejected" and not record[0].get("work_intent")}

    def export_preview(
        self, manifest_id: str, formats: list[str], policy: str = "qualified", *, approved_only: bool = False,
    ) -> dict[str, Any]:
        self._manifest(manifest_id)
        with self._annotation_lock:
            items = manifest_db.get_manifest_items(self.db_path, manifest_id)
            classifications = self._resolved_classifications(manifest_id, items)
            return self._process("014").preview_react_export(
                manifest_id, self._export_formats(formats), classifications=classifications, policy=self._export_policy(policy),
                approved_only=approved_only, review_reader=self._export_review,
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
            }, classification_lookup=self._resolved_classifications(manifest_id, items), review_reader=self._export_review)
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

    def _extension_directory(self, body: dict) -> Path:
        raw = self.resolve_directory(body,"folder_path","folder_grant_id",require_grant=True)
        if not isinstance(raw,str) or not Path(raw).is_absolute() or not Path(raw).is_dir():
            raise ServiceError(400,"請重新選擇外掛資料夾。")
        return Path(raw).resolve(strict=True)

    def discover_extensions(self, body: dict, *, session: object | None = None) -> dict:
        if set(body) not in ({"folder_path"},{"folder_grant_id"}):
            raise ServiceError(400,"請選擇一個外掛資料夾。")
        try:
            folder = self._extension_directory(body)
            return {"sources":self.extensions.discover(folder,body,session)}
        except (OSError,RuntimeError,ValueError) as exc:
            raise ServiceError(403,"無法列出外掛，請重新選擇資料夾。") from exc

    def register_extension(self, body: dict, *, session: object | None = None) -> dict:
        if (len({"script_ref","source_id"} & body.keys()) != 1 or
                body.keys()-{"script_ref","source_id","python_path","confirm_update"}
                or not isinstance(body.get("python_path",""),str)):
            raise ServiceError(400,"請先匯入或選擇單一 Python 外掛。")
        try:
            if "source_id" in body:
                name,source = self.extensions.selected(body["source_id"],session,self._extension_directory)
                extensions.read_manifest(source)
                ref = self.store_python_script(name,io.BytesIO(source).read,len(source))["script_ref"]
            else:
                ref = body["script_ref"]
            match = _LOCAL_PYTHON_SCRIPT_REF.fullmatch(ref) if isinstance(ref,str) else None
            if not match:
                raise ServiceError(400,"請先匯入 Python 外掛。")
            path,interpreter = self._configured_python({"script_path":ref,"python_path":body.get("python_path","")})
            data = path.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            if digest != match[1]:
                raise ServiceError(409,"腳本內容已變更，請重新匯入。")
            return self.extensions.register(extensions.read_manifest(data),ref,digest,interpreter,
                                            body.get("confirm_update") is True)
        except extensions.ExtensionError as exc:
            raise ServiceError(exc.status,str(exc)) from exc
        except prelabel.PrelabelError as exc:
            raise ServiceError(400,str(exc)) from exc
        except (OSError,ValueError,sqlite3.Error) as exc:
            raise ServiceError(409,"無法讀取或保存外掛，請重新選取。") from exc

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
        self, params: dict[str, Any], confidence: float, task: prelabel.PredictionTask, *, session=None,
    ) -> tuple[str, str, Callable[[Path], Any]]:
        provider = params.get("provider")
        display = str(params.get("model_name") or "").replace("\\", "/").rsplit("/", 1)[-1].strip()
        display = display.encode("utf-8", errors="replace").decode("utf-8")
        try:
            if provider == "extension":
                credentials = {key: params.get(key) for key in ("extension_id", "digest", "permit_id")}
                try:
                    manifest = self.extensions.resolve(credentials, session).manifest
                    if manifest["kind"] != "predict" or manifest["task"] != task:
                        raise ServiceError(400, "請選擇符合推論類型的預測外掛。")
                    inputs = extensions.validate_params(manifest, params.get("params", {}))
                except extensions.ExtensionError as exc:
                    raise ServiceError(exc.status, str(exc)) from exc

                def predict_extension(path):
                    try:
                        with Image.open(path) as image:
                            result = extensions.execute(self.extensions, credentials, session, image.convert("RGB"),
                                                        inputs, kind="predict")
                    except extensions.ExtensionError as exc:
                        raise prelabel.PrelabelError(str(exc)) from exc
                    field = "classification" if task == "classification" else "predictions"
                    return prelabel.ProviderResult(result[field], result)

                return provider, manifest["id"], predict_extension
            if provider == "yolo":
                path = self._configured_yolo(params)
                return provider, (display or path.name)[:128], prelabel.yolo_predictor(path, confidence, task, **({"iou": params["iou"]} if "iou" in params else {}))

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

    def _inference_recipe(self, manifest_id, params):
        ref = params.get("inference_recipe")
        permits = params.get("permits", {})
        if ref is None and not permits:
            return None, None
        if (not isinstance(ref, dict) or set(ref) != {"recipe_id", "version", "recipe_digest"}
                or type(ref["version"]) is not int or not isinstance(permits, dict)):
            raise ServiceError(400, "請重新選擇推論配方。")
        state = self._load_enhancements(self._enhancements_path(manifest_id))
        saved = next((row for row in state["recipes"] if all(row[k] == v for k, v in ref.items())), None)
        if not saved:
            raise ServiceError(409, "推論配方已變更或不存在，請重新選擇配方。")
        try:
            recipe = self._checked_recipe(saved["recipe"])
        except enhancement.RecipeError as exc:
            raise ServiceError(422, str(exc)) from exc
        digest = enhancement.recipe_digest(recipe)
        if digest != ref["recipe_digest"]:
            raise ServiceError(409, "推論配方內容已變更，請重新選擇配方。")
        return recipe if digest else None, digest

    @contextmanager
    def _prediction_input(self, path, recipe, permits, session):
        if not recipe:
            with oriented_prediction_image(path) as original:
                yield original, None
            return
        with tempfile.TemporaryDirectory(prefix="annotation-inference-") as directory:
            target = Path(directory) / (path.stem + ".png")
            with Image.open(path) as source, ImageOps.exif_transpose(source) as oriented:
                trace = recipe_coordinates.source_trace(source, oriented.size, recipe)
                self._render_recipe(oriented, recipe, permits, session).save(target, format="PNG")
            yield target, trace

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
        roi: list[int] | None = None,
        candidate_floor: float | None = None,
        *, recipe=None, permits=None, session=None, normalized=False,
    ) -> prelabel.PreviewItem:
        requested = confidence if candidate_floor is None else candidate_floor
        evidence: dict[str, Any] = {}
        geometry = recipe_coordinates.geometry_ops(recipe)

        def collect(image: Path) -> tuple[Any, float]:
            result = predict(image)
            if not isinstance(result, prelabel.ProviderResult):
                result = prelabel.ProviderResult(result, {"top_k": 1} if task == "classification" else {})
            floor, coverage = result.coverage(requested, region=roi is not None or "crop" in geometry)
            if "heatmap" in result.metadata:
                if geometry:
                    raise prelabel.PrelabelError("熱圖需保留原始數值與範圍，請停用裁切、縮放與補邊。")
                if roi is not None:
                    raise prelabel.PrelabelError("熱圖需使用完整影像，請取消區域限制。")
                with Image.open(image) as original:
                    evidence["heatmap"] = prelabel.validate_heatmap(result.metadata["heatmap"], original.size)
            evidence.update(candidate_floor=floor, coverage=coverage)
            return result.value, requested if floor is None else floor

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
            with self._prediction_input(path, recipe, permits, session) as (model_input, trace):
                if task == "classification":
                    classification = prelabel.validate_classification(*collect(model_input))
                    candidates = [dict(classification, candidate_id=uuid4().hex)] if classification else []
                    if not candidates or candidates[0]["score"] < confidence:
                        return prelabel.PreviewItem(item_id, name, "empty", [], "沒有達到信心度門檻的影像分類。", candidates=candidates, **evidence)
                    return prelabel.PreviewItem(item_id, name, "ready", [], revision=revision,
                                                classification=candidates[0], candidates=candidates, **evidence, previous_classification=previous_classification,
                                                overwrites_approved=approved)
                with Image.open(model_input) as source:
                    width, height = source.size
                    if roi is not None:
                        left, top, right, bottom = roi
                        if right > width or bottom > height:
                            raise prelabel.PrelabelError("選取區域超出影像範圍，請重新框選。")
                        with tempfile.TemporaryDirectory(prefix="annotation-roi-") as folder:
                            crop = Path(folder) / "region.png"
                            source.crop(tuple(roi)).convert("RGB").save(crop)
                            raw, floor = collect(crop)
                            predictions = prelabel.validate_predictions(
                                raw, right - left, bottom - top, floor, normalized=normalized,
                            )
                        for shape in predictions:
                            shape["points"] = [[x + left, y + top] for x, y in shape["points"]]
                if roi is None:
                    raw, floor = collect(model_input)
                    predictions = prelabel.validate_predictions(raw, width, height, floor, normalized=normalized,
                                                                round_points=not geometry)
                    if geometry:
                        predictions = recipe_coordinates.restore_predictions(predictions, trace)
        except (prelabel.PrelabelError, enhancement.RecipeError) as exc:
            return prelabel.PreviewItem(item_id, name, "error", [], str(exc))
        except (OSError, ServiceError):
            return prelabel.PreviewItem(item_id, name, "error", [], "無法讀取影像或標注檔。請確認資料夾仍可使用。")
        except Exception:
            return prelabel.PreviewItem(item_id, name, "error", [], "模型無法處理此影像。請檢查格式或對此圖重試。")
        candidates = [dict(shape, candidate_id=uuid4().hex) for shape in predictions]
        predictions = [shape for shape in candidates if shape["score"] >= confidence]
        if not predictions:
            if existing == "replace" and revision.annotation_digest is not None:
                return prelabel.PreviewItem(
                    item_id, name, "ready", [], "套用後會清除既有物件標注。", revision=revision,
                    overwrites_approved=approved, candidates=candidates, **evidence,
                )
            return prelabel.PreviewItem(item_id, name, "empty", [], "沒有達到信心度門檻的預測。", candidates=candidates, **evidence)
        return prelabel.PreviewItem(
            item_id, name, "ready", predictions, revision=revision, overwrites_approved=approved, candidates=candidates, **evidence,
        )

    def _prune_model_previews(self, now: float) -> None:
        for cache in (self._previews, self._background_previews):
            for preview_id, preview in list(cache.items()):
                if preview.expires <= now:
                    del cache[preview_id]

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
            "items": [{**prelabel.PreviewItem(item_id, path.name, "ready", [prediction]).public(), "run_status": "skipped"}],
        }

    def _start_prediction_batch(self, manifest_id: str, session: object | None, options: str,
                                token: Any, ids: list[str]) -> tuple[str, prelabel.Continuation]:
        with self._annotation_lock:
            now = time.monotonic()
            self._continuations = {k:v for k,v in self._continuations.items() if v.expires > now}
            if token is None:
                if len(self._continuations) >= 128:
                    del self._continuations[next(iter(self._continuations))]
                token = uuid4().hex
                self._continuations[token] = prelabel.Continuation(uuid4().hex,session,manifest_id,options,now)
            batch = self._continuations.get(token) if isinstance(token,str) else None
            if (not batch or batch.session is not session or batch.manifest_id != manifest_id
                    or batch.options_digest != options or batch.items.intersection(ids)):
                raise ServiceError(409,"續批已失效、設定變更或含重複影像。請建立新批次。")
            batch.items.update(ids)
            batch.expires = now + prelabel.PREVIEW_TTL_SECONDS
            return token, batch

    @staticmethod
    def _model_stat(path: Path) -> tuple[int, int, int, int, int]:
        info = path.stat()
        return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns

    def _model_file(self, provider: str, params: dict[str,Any]) -> Path | None:
        if provider == "extension":
            # The registry already validated this content-addressed key and its interpreter.
            return self.data_dir / "models" / "python" / (params["digest"] + ".py")
        if provider == "python" and params.get("script_path"):
            return self._configured_python(params)[0]
        if provider == "yolo":
            return self._configured_yolo(params)
        if provider == "classifier":
            return self._configured_classifier(params)
        return None

    def _authorized_item_path(self, manifest, item):
        path = self._local_item_path(manifest, item)
        if self.folder_grant_resolver is not None:
            folder = (manifest.get("source_config") or {}).get("folder_path")
            grant = self._folder_grant(manifest)
            if not grant:
                raise ServiceError(403, "請在 NativeApp 授權影像資料夾後再試。")
            root, _, _ = self._local_source_settings(grant)
            if root != Path(folder) or not path.is_relative_to(root):
                raise ServiceError(403, "影像資料夾授權已變更，請重新選擇。")
        return path

    def sample_queue(self, manifest_id, body):
        manifest = self._manifest(manifest_id)
        self._require_open_iwisc_task(manifest)
        records = manifest_db.get_manifest_items(self.db_path,manifest_id)
        try:
            sq.validate(body)
            ids = [r["item_id"] for r in records]
            def selected(key):
                return sq.batch(self.prediction_runs,manifest_id,ids,body[key]) if key in body else {}
            runs, other = selected("run_id"), selected("compare_run_id")
        except ValueError as exc:
            raise ServiceError(400,str(exc)) from exc
        sources, unavailable = {}, []
        for item in records:
            iid = item["item_id"]
            try:
                source = self._quality_source(manifest,item)
                if source["work_state"] != "excluded":
                    sources[iid] = source
            except (ServiceError,OSError,ValueError,TypeError,KeyError,OverflowError,RecursionError) as exc:
                if isinstance(exc,ServiceError) and exc.status==403:
                    raise
                unavailable.append(dict(item_id=iid,reason="無法讀取原圖或標註。"))
        if body["kind"] == "mixed":
            return sq.mixed(body, sources, runs, other, unavailable, self._outlier_context(manifest, records),
                            self._duplicate_handoff_context(manifest))
        if body["kind"]=="similar":
            if body["seed_item_id"] not in sources:
                raise ServiceError(400,"此資料集沒有可用的參考影像。")
            return sq.lv(body,sources,unavailable,self._duplicate_handoff_context(manifest))
        if body["kind"]=="outlier":
            return sq.lv(body,sources,unavailable,self._outlier_context(manifest,records))
        dismissed = qc.dismissals(self.data_dir,manifest_id) if body["kind"] in sq.QUALITY else ()
        return sq.query(body,sources,runs,unavailable,other=other,dismissed=dismissed)

    def _quality_source(self, manifest, item):
        mid, iid = manifest["manifest_id"], item["item_id"]
        path = self._editor_path(manifest, item)
        image, revision = self._item_revisions(mid,iid,path)
        size = _annotation_size(path)
        raw = self._read_annotation_source(path)
        _check_annotation_space(path,raw,size)
        annotation = oriented_annotation(path,raw,strict_masks=True)
        classification = self._resolved_classifications(mid,[item],annotations={iid:annotation})[iid]
        review = self._review_data(str(path),annotation=annotation,revision=revision,classification=classification)
        if (image,revision) != self._item_revisions(mid,iid,path):
            raise ServiceError(409,"檢查期間原圖或標註已變更。")
        return dict(review,annotation=annotation,size=size,image_revision=image,path=path,classification=classification)

    def _quality_lv(self, manifest, records, iid, source, context, issues, unavailable):
        def labels(row):
            return {shape["label"] for shape in row["annotation"]["shapes"]
                    if isinstance(shape.get("label"),str) and shape["label"].strip()}

        ours=labels(source)
        compared=False
        for pair in (context or {}).get("pairs",[]):
            left,right=pair["left_item_id"],pair["right_item_id"]
            if iid not in (left,right) or not ours:
                continue
            other=right if iid==left else left
            try:
                peer=self._quality_source(manifest,records[other])
            except (ServiceError,OSError,ValueError,KeyError,TypeError):
                unavailable["lv"]="無法讀取相似影像的標註。"
                continue
            theirs=labels(peer)
            if not theirs:
                unavailable["lv"]="相似影像缺少標註。"
                continue
            compared=True
            if theirs!=ours:
                issues.append(qc.issue("similar_label_mismatch","相似影像的已標註類別不同。",
                                       item_id=other,method=context["method"],distance=pair["distance"],
                                       related_revision=peer["work_revision"]))
        if not compared:
            unavailable["lv"]="缺少已配對且兩端均有標註的 LV 相似影像。"

    def quality_disposition(self, manifest_id, body, *, session=None):
        if (set(body)!={"item_id","issue_id","expected_work_revision","dismissed"}
                or type(body["dismissed"]) is not bool
                or any(not isinstance(body[k],str) for k in ("item_id","issue_id","expected_work_revision"))):
            raise ServiceError(400,"請提供影像、問題、版本與忽略狀態。")
        iid, key = body["item_id"],body["issue_id"]
        scope=(session,manifest_id,iid)
        previous=self._quality_results.get(scope)
        if not previous or key not in previous[1]:
            raise ServiceError(409,"檢查結果已失效，請重新檢查。")
        request=dict(previous[0],item_ids=[iid])
        row=self.quality_check(manifest_id,request,session=session,remember=False)["items"][0]
        with self._annotation_lock:
            if (self._quality_results.get(scope) is not previous or row["work_revision"]!=body["expected_work_revision"]
                    or not any(i["issue_id"]==key for i in row["issues"])):
                raise ServiceError(409,"影像或規則已變更，請重新檢查。")
            qc.set_dismissed(self.data_dir,manifest_id,iid,key,body["dismissed"])
        return {"issue_id":key,"dismissed":body["dismissed"]}

    def quality_check(self, manifest_id, body, *, session=None, remember=True):
        manifest = self._manifest(manifest_id)
        self._require_open_iwisc_task(manifest)
        ids,rules,params = body.get("item_ids"),body.get("rules"),body.get("params",{})
        if (set(body)-{"item_ids","rules","params","run_id","extension"}
                or not isinstance(ids,list) or not 1<=len(ids)<=100
                or any(not isinstance(i,str) or not _ID_PATTERN.fullmatch(i) for i in ids)
                or len(set(ids))!=len(ids) or not isinstance(rules,list) or not rules
                or any(r not in ("geometry","model","lv","extension") for r in rules)
                or len(set(rules))!=len(rules) or not isinstance(params,dict)
                or set(params)-{"min_side_px","overlap_iou","model_min_score"}
                or any(type(v) not in (float,int) or (type(v) is float and not math.isfinite(v))
                       or not (v>0 if k=="min_side_px" else 0<=v<=1) for k,v in params.items())
                or ("model" in rules and "model_min_score" not in params)):
            raise ServiceError(400,"請檢查規則、門檻與每批 1 至 100 個不重複影像 ID。")
        records = {r["item_id"]:r for r in manifest_db.get_manifest_items(self.db_path,manifest_id)}
        if not set(ids)<=records.keys():
            raise ServiceError(400,"選取的影像不在此資料集。")
        ext=body.get("extension")
        if "extension" in body and ("extension" not in rules or not isinstance(ext,dict)
                or set(ext)!={"extension_id","digest","permit_id","params"} or not isinstance(ext["params"],dict)):
            raise ServiceError(400,"請檢查 inspect 外掛設定。")
        context=self._duplicate_handoff_context(manifest) if "lv" in rules else None
        runs={}
        if "model" in rules:
            if not isinstance(body.get("run_id"),str) or not body["run_id"].strip():
                raise ServiceError(400,"請指定推論批次。")
            runs={r.item_id:r for r in self.prediction_runs.list_runs(manifest_id,ids) if r.run_id==body["run_id"]}
        dismissed=qc.dismissals(self.data_dir,manifest_id)
        results=[]
        for iid in ids:
            unavailable={}
            issues=[]
            try:
                source=self._quality_source(manifest,records[iid])
                if "geometry" in rules:
                    findings,rects,unsupported=qc.geometry(source["annotation"]["shapes"],source["size"],
                                                          params.get("min_side_px",3))
                    issues.extend(findings)
                    issues.extend(qc.overlaps(rects,params.get("overlap_iou",.9)))
                    if unsupported:
                        unavailable["geometry"]="未涵蓋物件 " + "、".join(str(i+1) for i in unsupported)
                if "model" in rules:
                    try:
                        issues.extend(qc.compare_model(source,runs.get(iid),params["model_min_score"]))
                    except qc.Unavailable as exc:
                        unavailable["model"]=str(exc)
                if "lv" in rules:
                    self._quality_lv(manifest,records,iid,source,context,issues,unavailable)
                if "extension" in rules:
                    try:
                        issues.extend(qc.inspect_saved(self.extensions,body.get("extension"),session,source))
                    except qc.Unavailable as exc:
                        unavailable["extension"]=str(exc)
                qc.identify(issues,manifest_id,iid,source["work_revision"],params,dismissed,runs.get(iid),ext)
                results.append(dict(item_id=iid,work_revision=source["work_revision"],
                                    status="partial" if unavailable else "complete",
                                    issues=issues,unavailable_rules=unavailable))
            except (ServiceError,OSError,ValueError,TypeError,KeyError,OverflowError,RecursionError) as exc:
                if isinstance(exc,ServiceError) and exc.status==403:
                    raise
                results.append(dict(item_id=iid,work_revision=None,status="error",issues=[],
                                    unavailable_rules={r:"無法讀取影像或已儲存的標註，請檢查原檔。" for r in rules}))
        if remember:
            with self._annotation_lock:
                for row in results:
                    scope=(session,manifest_id,row["item_id"])
                    self._quality_results.pop(scope,None)
                    if row["issues"]:
                        self._quality_results[scope]=(body,{i["issue_id"] for i in row["issues"]})
        return {"items":results}

    def _prefetch_target(self, manifest_id, item_id):
        manifest, item = self._raw_item(manifest_id, item_id)
        self._require_open_iwisc_task(manifest)
        path = self._local_item_path(manifest,item)
        image, document = self._item_revisions(manifest_id,item_id,path)
        review = self._review_data(str(path), revision=document)
        return dict(item_id=item_id, image_revision=image, revision=document,
                    review_revision=review["work_revision"], approved=review["review_status"]=="approved")

    def prefetch_context(self, manifest_id, params, session):
        ids = self._prediction_ids(params.get("item_ids"))
        if len(ids)>6:
            raise ServiceError(400, "僅能預取目前與接下來五張影像。")
        recipe,_ = self._inference_recipe(manifest_id,params)
        provider = params.get("provider")
        if provider=="python" and params.get("trust_local_script") is not True:
            raise ServiceError(403, "請先確認信任 Python 腳本。")
        ttl = prelabel.PREVIEW_TTL_SECONDS
        try:
            if provider=="extension":
                ttl = min(ttl,self.extensions.remaining(params,session))
            for step in recipe["steps"] if recipe else []:
                if step["enabled"] and step["op"]=="python":
                    credentials = dict(step,permit_id=params.get("permits",{}).get(step["extension_id"]))
                    ttl = min(ttl,self.extensions.remaining(credentials,session))
            path = self._model_file(provider,params)
            digest = self._prediction_file_digest(path) if path else None
            if not digest:
                raise ServiceError(409,"請重新選取可驗證的模型。")
        except extensions.ExtensionError as exc:
            raise ServiceError(exc.status,str(exc)) from exc
        except (OSError,prelabel.PrelabelError) as exc:
            raise ServiceError(409,"無法核對模型版本，請重新選取。") from exc
        return dict(model_digest=digest,ttl=ttl,targets=[self._prefetch_target(manifest_id,i) for i in ids])

    def preview_model(self, manifest_id: str, params: dict[str, Any], *,
                      session: object | None = None) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        self._require_open_iwisc_task(manifest)
        try:
            confidence = float(params.get("confidence", 0.25))
        except (TypeError, ValueError, OverflowError) as exc:
            raise ServiceError(400, "信心度必須介於 0 和 1。") from exc
        if not 0 <= confidence <= 1:
            raise ServiceError(400, "信心度必須介於 0 和 1。")
        floor = params.get("candidate_floor", confidence)
        if type(floor) not in (int, float) or not 0 <= floor <= confidence:
            raise ServiceError(400, "收集下限必須介於 0 和建議顯示門檻之間。")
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
        pipeline = "pipeline_target" in params
        background = "prefetch" in params or pipeline
        if background:
            ref = params["pipeline_target" if pipeline else "prefetch"]
            if (not isinstance(ref,dict) or len(selected_ids)!=1 or existing=="replace" or include_approved
                    or ("continuation_id" in params and not pipeline) or (pipeline and "prefetch" in params) or "roi" in params):
                raise ServiceError(400,"自動預覽僅支援單圖唯讀推論。")
            target = self._prefetch_target(manifest_id,selected_ids[0])
            if target["approved"] or ref.get("target") != target:
                raise ServiceError(409,"影像或審核已變更，請更新預覽。")
        roi = params.get("roi")
        if roi is not None:
            if task != "detection" or existing != "append" or len(selected_ids) != 1:
                raise ServiceError(400, "區域預框僅支援對目前一張影像追加物件。")
            if (not isinstance(roi, list) or len(roi) != 4 or any(type(n) is not int for n in roi)
                    or not (0 <= roi[0] < roi[2] and 0 <= roi[1] < roi[3])):
                raise ServiceError(400, "請在影像內框選有效的像素區域。")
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
        if "iou" in params and (params.get("provider") != "yolo" or task != "detection"
                                or type(params["iou"]) not in (int, float) or not 0 <= params["iou"] <= 1):
            raise ServiceError(400, "只有 YOLO 偵測可設定 IoU，範圍為 0 到 1。")
        recipe, recipe_digest = self._inference_recipe(manifest_id, params)
        geometry = recipe_coordinates.geometry_ops(recipe)
        if roi is not None and geometry:
            raise ServiceError(400, "區域預框與幾何配方不能同時使用，請清除區域或停用裁切、縮放與補邊。")
        if existing == "replace" and task == "detection" and "crop" in geometry:
            raise ServiceError(400, "裁切配方只涵蓋部分影像，請選擇追加或略過，避免覆蓋區域外的標註。")
        provider, model_name, predict = self._prediction_provider(
            params, floor, task, **({"session":session} if params.get("provider") == "extension" else {}))
        try:
            model_file = self._model_file(provider, params)
            model_stat = self._model_stat(model_file) if model_file else None
            model_digest = self._prediction_file_digest(model_file) if model_file else None
        except (OSError, prelabel.PrelabelError) as exc:
            raise ServiceError(409,"無法確認模型版本，請重新選取。") from exc
        if background and (not model_digest or ref.get("model_digest") != model_digest):
            raise ServiceError(409,"模型已變更，請重新啟用預覽。")
        options = dict(provider=provider, model=model_name, digest=model_digest, task=task,
                       confidence=confidence, candidate_floor=float(floor), existing=existing,
                       include_approved=include_approved, roi=roi, python=params.get("python_path"),
                       iou=params.get("iou"), recipe=params.get("inference_recipe"), params=params.get("params"))
        options_digest = hashlib.sha256(json.dumps(options,sort_keys=True).encode()).hexdigest()
        if not self._prediction_slots.acquire(blocking=False):
            raise ServiceError(429, "已有預標注正在執行。請等候完成後再試。")
        items = {}
        size = 0
        try:
            token, batch = self._start_prediction_batch(manifest_id,session,options_digest,
                                                         params.get("continuation_id"),selected_ids)
            for item_id in selected_ids:
                source = all_items[item_id]
                try:
                    image_path = self._local_item_path(manifest,source)
                    image_revision = self._item_revisions(manifest_id,item_id,image_path)[0]
                except (ServiceError, OSError):
                    image_revision = "unavailable"
                if image_revision == "unavailable":
                    item = prelabel.PreviewItem(item_id,item_id,"error",[],"無法讀取影像版本。")
                elif sidecar_counts[annotation_keys.get(item_id, "")] > 1:
                    item = prelabel.PreviewItem(
                        item_id, Path(source["file_path"]).name, "error", [],
                        "同一資料夾有相同檔名的影像，會共用標注檔。請重新命名後再試。",
                    )
                else:
                    item = self._model_preview_item(
                        manifest, source, existing, predict, confidence, task, str(classifications.get(item_id) or ""),
                        include_approved, roi, floor, recipe=recipe, permits=params.get("permits", {}), session=session,
                        normalized=provider == "extension",
                    )
                if item.status not in ("error","skipped"):
                    try:
                        if ((model_file and self._model_stat(model_file) != model_stat) or
                                self._item_revisions(manifest_id,item_id,image_path)[0] != image_revision):
                            raise ServiceError(409,"版本變更")
                    except (ServiceError, OSError):
                        item = prelabel.PreviewItem(item_id,item.name,"error",[],"模型或影像已變更，請重新預覽。")
                if background and self._prefetch_target(manifest_id,item_id) != target:
                    raise ServiceError(409,"影像或審核已變更，請更新預覽。")
                if item.heatmap:
                    item.heatmap_revision = image_revision
                row_size = len(item.heatmap or b"") + max(len(json.dumps(value).encode("utf-8")) for value in (item.public(), item.candidates))
                if size + row_size > prelabel.MAX_PREVIEW_BYTES:
                    item = prelabel.PreviewItem(item_id, item.name, "error", [], "預覽結果超出容量，請用較小的批次重試。")
                else:
                    size += row_size
                with self._annotation_lock:
                    if self._continuations.get(token) is not batch:
                        raise ServiceError(409,"此續批已移除。")
                    try:
                        if not model_digest:
                            raise ValueError("Unknown model")
                        self.prediction_runs.add(PredictionRun(
                            manifest_id=manifest_id, run_id=batch.run_id, item_id=item_id,
                            image_revision=image_revision, model_id=model_name, model_digest=model_digest,
                            provider=provider, task=task, options_digest=options_digest, recipe_digest=recipe_digest,
                            iou=params.get("iou"), candidate_floor=item.candidate_floor, coverage=item.coverage,
                            status=item.run_status, created_at=datetime.now(timezone.utc).isoformat(),
                            candidates=item.candidates,label_map={},
                        ))
                    except (OSError, ValueError, sqlite3.Error):
                        item.history_error = "本張無歷史紀錄。請確認儲存空間與權限，重新預覽。"
                items[item_id] = item
        finally:
            self._prediction_slots.release()

        preview_id = uuid4().hex
        with self._annotation_lock:
            now = time.monotonic()
            self._prune_model_previews(now)
            if self._continuations.get(token) is not batch:
                raise ServiceError(409,"此續批已移除。")
            cache = self._background_previews if background else self._previews
            if background and not pipeline:
                self._continuations.pop(token,None)
            if len(cache) >= prelabel.MAX_SAVED_PREVIEWS:
                del cache[next(iter(cache))]
            cache[preview_id] = prelabel.ModelPreview(
                manifest_id, provider, model_name, existing, now + prelabel.PREVIEW_TTL_SECONDS, items, task=task,
                run_id=batch.run_id, model_digest=model_digest, recipe_digest=recipe_digest, session=session,
            )
        return {
            "run_id": batch.run_id, "continuation_id": token, "recipe_digest": recipe_digest,
            "preview_id": preview_id,
            "model_name": model_name,
            "task": task,
            "existing": existing,
            "labels": sorted({label for item in items.values() for label in item.labels()}),
            "items": [item.public() for item in items.values()],
        }

    def prediction_heatmap(self, manifest_id, item_id, preview_id, session):
        with self._annotation_lock:
            self._prune_model_previews(time.monotonic())
            preview = self._previews.get(preview_id) or self._background_previews.get(preview_id)
            if not preview or preview.manifest_id != manifest_id or preview.session is not session:
                raise ServiceError(404, "熱圖預覽已失效。")
            row = preview.items.get(item_id)
            if not row or not row.heatmap:
                raise ServiceError(404, "找不到熱圖。")
            manifest,item = self._raw_item(manifest_id,item_id)
            self._require_open_iwisc_task(manifest)
            path = self._local_item_path(manifest,item)
            if self._item_revisions(manifest_id,item_id,path)[0] != row.heatmap_revision:
                raise ServiceError(409, "影像已變更，請重新預覽。")
            return row.heatmap

    def prediction_summary(self, manifest_id: str) -> dict:
        self._manifest(manifest_id)
        return {"runs": self.prediction_runs.summaries(manifest_id)}

    def prediction_detail(self, manifest_id: str, run_id: str, item_id: str) -> dict:
        self._manifest(manifest_id)
        row = self.prediction_runs.get(manifest_id,run_id,item_id)
        if row is None:
            raise ServiceError(404,"找不到這筆模型紀錄。")
        return asdict(row)

    def map_prediction_labels(self, manifest_id: str, run_id: str, params: dict) -> dict:
        self._manifest(manifest_id)
        with self._annotation_lock:
            task, sources = self.prediction_runs.sources(manifest_id,run_id)
            if not task:
                raise ServiceError(404,"找不到此推論批次。")
            value = params.get("label_map")
            if not isinstance(value,dict) or not value.keys() <= sources:
                raise ServiceError(400,"請只設定本批次的模型類別。")
            mapped = self._validate_model_map(value, set(value), task)
            try:
                self.prediction_runs.map_labels(manifest_id,run_id,mapped)
            except ValueError as exc:
                raise ServiceError(400,"類別對應無效。") from exc
            return {"label_map":mapped}

    def remove_prediction_run(self, manifest_id: str, run_id: str, params: dict) -> dict:
        self._manifest(manifest_id)
        if params.get("confirm") is not True:
            raise ServiceError(400,"請確認移除此批次的模型紀錄。")
        with self._annotation_lock:
            count = self.prediction_runs.remove(manifest_id,run_id)
            if not count:
                raise ServiceError(404,"找不到此推論批次。")
            for records in (self._previews,self._continuations):
                for key,entry in list(records.items()):
                    if entry.manifest_id == manifest_id and entry.run_id == run_id:
                        del records[key]
            return {"removed":count}

    def _model_label_map(
        self, value: Any, items: list[prelabel.PreviewItem], task: prelabel.PredictionTask,
    ) -> dict[str, str | None]:
        if not isinstance(value, dict):
            raise ServiceError(400, "請確認模型類別與標注標籤的對應。")
        return self._validate_model_map(value, {label for item in items for label in item.labels()}, task)

    def _validate_model_map(self, value: dict, sources: set[str], task: str) -> dict[str,str | None]:
        config_key = "classification_labels" if task == "classification" else "annotation_labels"
        configured = self._process("012")._cfg.load_config().get(config_key, [])
        labels = {label for label in configured if isinstance(label, str)} if isinstance(configured, list) else set()
        mapped = {}
        for source in sources:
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
        if shape["shape_type"] == "mask":
            try:
                patch = mask_codec.labelme_patch_fields(shape)
                pixels = mask_codec.decode_mask_patch(patch, 2**31-1, 2**31-1, allow_legacy=True)
                left, top, right, bottom = pixels.getbbox()
                content = hashlib.sha256(pixels.crop((left,top,right,bottom)).tobytes()).digest()
                return (shape["label"], "mask", patch["x"]+left, patch["y"]+top,
                        right-left, bottom-top, content)
            except mask_codec.MaskCodecError:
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
                **{k:v for k,v in shape.items() if k != "candidate_id"},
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
                    "run_id": preview.run_id,
                    "candidate_id": shape["candidate_id"],
                    "model_digest": preview.model_digest,
                    "recipe_digest": preview.recipe_digest,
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

    @staticmethod
    def _selected_suggestions(params: dict, items: list[prelabel.PreviewItem]) -> list[prelabel.PreviewItem]:
        # New clients can send identifiers only. Legacy preview/index payloads use a separate path.
        allowed = {"preview_id", "item_ids", "label_map", "selected_candidate_ids",
                   "confirm_replacement", "confirm_approved_replacement"}
        choices = params["selected_candidate_ids"]
        mapping = params.get("label_map", {})
        if (set(params) - allowed or not isinstance(choices, dict) or not isinstance(mapping, dict)
                or choices.keys() != {row.item_id for row in items}
                or len(params.get("item_ids", [])) != len(items)):
            raise ServiceError(400,"請按影像選擇預覽中的候選，勿傳送座標或重複項目。")
        selected = []
        for row in items:
            ids = choices[row.item_id]
            available = [row.classification] if row.classification else row.predictions
            if (not isinstance(ids, list) or len(ids) > len(available)
                    or not all(isinstance(key, str) for key in ids) or len(set(ids)) != len(ids)
                    or (ids and row.status != "ready")):
                raise ServiceError(400,"候選編號無效或重複。")
            keys = set(ids)
            chosen = [c for c in available if c["candidate_id"] in keys]
            if len(chosen) != len(keys) or any(c["label"] not in mapping for c in chosen):
                raise ServiceError(400,"請確認本張候選與模型類別對應。")
            if not chosen:
                selected.append(replace(row, status="skipped", predictions=[], classification=None,
                                        message="未採納任何候選。", overwrites_approved=False))
            elif row.classification:
                selected.append(row)
            else:
                selected.append(replace(row, predictions=chosen))
        return selected

    def apply_model(self, manifest_id: str, params: dict[str, Any], *,
                    session: object | None = None) -> dict[str, Any]:
        manifest = self._manifest(manifest_id)
        self._require_open_iwisc_task(manifest)
        preview_id = str(params.get("preview_id") or "")
        with self._annotation_lock:
            self._prune_model_previews(time.monotonic())
            preview = self._previews.get(preview_id)
            if preview is None or preview.manifest_id != manifest_id or preview.session is not session:
                raise ServiceError(409, "預覽已過期、已套用或不屬於此資料集。請重新預覽。")
            if preview.task == "detection" and preview.existing == "replace" and params.get("confirm_replacement") is not True:
                raise ServiceError(400, "請確認覆蓋既有物件標注後再套用。")
            ids = self._prediction_ids(params["item_ids"]) if "item_ids" in params else list(preview.items)
            if any(item_id not in preview.items for item_id in ids):
                raise ServiceError(400, "只能套用這批預覽中的影像。")
            selected = [preview.items[item_id] for item_id in ids]
            if "selected_candidate_ids" in params:
                selected = self._selected_suggestions(params, selected)
            # Only indices into the server-owned preview are accepted. Never trust
            # replacement geometry or scores submitted by a browser.
            indices = params.get("prediction_indices", {})
            if not isinstance(indices, dict) or not indices.keys() <= set(ids):
                raise ServiceError(400, "請重新確認所選影像與建議。")
            if indices:
                if preview.task != "detection" or preview.existing == "replace":
                    raise ServiceError(400, "逐框採用僅支援追加或略過既有標注。")
                for slot, item in enumerate(selected):
                    if item.item_id not in indices:
                        continue
                    keep = indices[item.item_id]
                    if (item.status != "ready" or not isinstance(keep, list) or not keep
                            or len(keep) > len(item.predictions)
                            or any(type(i) is not int or not 0 <= i < len(item.predictions) for i in keep)
                            or len(set(keep)) != len(keep)):
                        raise ServiceError(400, "建議編號無效，請重新檢查。")
                    selected[slot] = replace(item, predictions=[item.predictions[i] for i in sorted(keep)])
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
                            if count:
                                try:
                                    self.prediction_runs.accepted(
                                        manifest_id, preview.run_id, item.item_id, mapped,
                                        item.classification["candidate_id"] if item.classification else None,
                                    )
                                except (ValueError, OSError, sqlite3.Error):
                                    row["message"] = "標註已保存，但無法更新模型採納紀錄。"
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
                    size = _annotation_size(path)
                    existing = self._read_annotation_for_write(path, size)
                    # The legacy overwrite option also replaces label-only placeholders.
                    if any(set(shape) != {"label"} and _protected_shape(shape, size)
                           for shape in oriented_annotation(path, existing)["shapes"]):
                        raise ServiceError(422, "受保護圖形不可由 YOLO 覆寫。")
                    if (width, height) != size:
                        raise ServiceError(422, "預測尺寸與原圖不符。")
                    for shape in shapes:
                        _rectangle_points(shape, size)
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


_preview_clock = time.monotonic


class EnhancementPreviews:
    """One instance per authenticated local HTTP session. Never persist pixels or permits."""

    def __init__(self, service: AnnotationService, session=None):
        self.session = session
        self.service = service
        self._lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(2)
        self._cache: dict[str, tuple[float, str, str, str, bytes]] = {}

    def _prune(self):
        for key, entry in list(self._cache.items()):
            if entry[0] <= _preview_clock():
                self._cache.pop(key)

    def _source(self, manifest_id: str, item_id: str) -> Path:
        service = self.service
        manifest, item = service._raw_item(manifest_id, item_id)
        service._require_open_iwisc_task(manifest)
        return service._authorized_item_path(manifest, item)

    def _check(self, manifest_id: str, item_id: str, revision: str):
        path = self._source(manifest_id, item_id)
        if self.service._item_revisions(manifest_id, item_id, path)[0] != revision:
            raise ServiceError(409, "原圖已變更，請重新載入。")

    def create(self, manifest_id: str, item_id: str, body: dict) -> dict:
        seq = body.get("sequence")
        view = body.get("view", "canvas")
        if (view not in ("canvas", "output") or set(body) - {"image_revision", "recipe", "sequence", "permits", "view"} or
                not isinstance(body.get("image_revision"), str) or type(seq) is not int or seq < 0 or
                not isinstance(body.get("permits", {}), dict)):
            raise ServiceError(400, "請檢查影像版本及預覽請求。")
        if not self._slots.acquire(timeout=1):
            raise ServiceError(503, "預覽仍在處理中，請稍後重試。")
        try:
            path = self._source(manifest_id, item_id)
            raw = path.read_bytes()
            revision = self.service._image_revision(manifest_id, item_id, hashlib.sha256(raw).hexdigest())
            if body["image_revision"] != revision:
                raise ServiceError(409, "原圖已變更，請重新載入。")
            recipe = self.service._checked_recipe(body.get("recipe"))
            digest = enhancement.recipe_digest(recipe)
            with Image.open(io.BytesIO(raw)) as source:
                converted = source.mode not in ("L", "LA", "P", "RGB", "RGBA") or (
                    raw.startswith(b"\x89PNG\r\n\x1a\n") and raw[24] != 8)
                with ImageOps.exif_transpose(source) as oriented:
                    trace = recipe_coordinates.source_trace(source, oriented.size, recipe)
                    result = self.service._render_recipe(oriented, recipe, body.get("permits", {}), self.session)
                    if view == "canvas" and recipe_coordinates.geometry_ops(recipe):
                        result = enhancement.display_image(oriented, result, trace)
                    buffer = io.BytesIO()
                    result.save(buffer, format="PNG")
            self._check(manifest_id, item_id, revision)
            key = uuid4().hex
            with self._lock:
                self._prune()
                while len(self._cache) >= 3:
                    self._cache.pop(next(iter(self._cache)))
                self._cache[key] = (_preview_clock()+900, manifest_id, item_id, revision, buffer.getvalue())
            return {"image_revision": revision, "sequence": seq, "recipe_digest": digest,
                    "preview_id": key, "converted_to_rgb8": converted, "view": view, "trace": trace}
        except enhancement.RecipeError as exc:
            raise ServiceError(422, str(exc)) from exc
        except (OSError, ValueError, Image.DecompressionBombError) as exc:
            raise ServiceError(422, "無法處理影像，請檢查格式後重試。") from exc
        finally:
            self._slots.release()

    def read(self, manifest_id: str, item_id: str, key: str) -> bytes:
        with self._lock:
            self._prune()
            entry = self._cache.get(key)
        if not entry or entry[1:3] != (manifest_id, item_id):
            raise ServiceError(404, "找不到預覽或預覽已過期，請重試。")
        self._check(manifest_id, item_id, entry[3])
        return entry[4]


class ExtensionPreviews(EnhancementPreviews):
    """An ephemeral test image belongs to one session and one saved document."""

    def __init__(self, service: AnnotationService, session: object):
        super().__init__(service)
        self.session = session

    def _check(self, manifest_id: str, item_id: str, revision: str):
        path = self._source(manifest_id,item_id)
        if self.service._item_revisions(manifest_id,item_id,path)[1] != revision:
            raise ServiceError(409,"影像或標註版本已變更，請重新載入後試跑。")
        return path

    def create(self, manifest_id: str, item_id: str, body: dict) -> dict:
        if set(body)-{"extension_id","digest","permit_id","params","revision"} or not isinstance(body.get("revision"),str):
            raise ServiceError(400,"請提供目前影像版本和外掛資訊，勿傳入路徑。")
        if not self._slots.acquire(timeout=1):
            raise ServiceError(429,"仍有試跑進行中，請稍後重試。")
        try:
            service = self.service
            manifest = service.extensions.resolve(body,self.session).manifest
            revision = body["revision"]
            path = self._check(manifest_id,item_id,revision)
            document = None
            if manifest["kind"] == "inspect":
                detail = service.item_detail(manifest_id,item_id)
                if detail.get("annotation_read_only_reason") or detail["revision"] != revision:
                    raise ServiceError(409,"請確認已存標註可讀取並重新載入。")
                document = detail["annotation"]
            with oriented_prediction_image(path) as oriented, Image.open(oriented) as source:
                result = extensions.execute(service.extensions,body,self.session,source,
                                            body.get("params",{}),annotation=document)
            self._check(manifest_id,item_id,revision)
            if isinstance(result,Image.Image):
                buffer=io.BytesIO()
                result.save(buffer,format="PNG")
                key=uuid4().hex
                with self._lock:
                    self._prune()
                    while len(self._cache)>=3:
                        self._cache.pop(next(iter(self._cache)))
                    self._cache[key]=(_preview_clock()+900,manifest_id,item_id,revision,buffer.getvalue())
                result={"preview_id":key}
            if "heatmap" in result:
                result = dict(result, heatmap=True)
            return {"kind":manifest["kind"],"revision":revision,"result":result}
        except (OSError,Image.DecompressionBombError) as exc:
            raise ServiceError(422,"無法讀取試跑影像，請檢查格式後重試。") from exc
        finally:
            self._slots.release()

    def close(self, manifest_id: str, item_id: str, key: str) -> dict:
        with self._lock:
            entry=self._cache.get(key)
            if entry and entry[1:3]==(manifest_id,item_id):
                del self._cache[key]
        return {"closed":True}
