from __future__ import annotations

from annotation_runtime import shared_root, app_root

"""
014_process.py — Export 核心邏輯
無 Streamlit import。

支援格式：
  coco_json   — COCO Detection JSON（train/val/test）
  yolo_txt    — YOLO txt + data.yaml（images/ labels/ structure）
  pascal_voc  — Pascal VOC XML（Annotations/ JPEGImages/ ImageSets/）
  imagefolder — PyTorch ImageFolder（train/class/ structure，依分類標籤）
  csv         — Flat CSV（bbox + 分類）
"""

import csv
import hashlib
import importlib.util as _ilu
import json
import math
import os
import random
import shutil
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import NamedTuple

from domain.image_coordinates import jpeg_coordinates, oriented_annotation, write_oriented_jpeg

_HERE = Path(__file__).parent

_cfg_spec = _ilu.spec_from_file_location("_014_config", _HERE / "_config.py")
_cfg = _ilu.module_from_spec(_cfg_spec)
_cfg_spec.loader.exec_module(_cfg)

_mdb_spec = _ilu.spec_from_file_location(
    "_manifest_db", shared_root() / "_manifest_db.py"
)
_mdb = _ilu.module_from_spec(_mdb_spec)
_mdb_spec.loader.exec_module(_mdb)

_PROJECT_ROOT = app_root()
_CIM_LOG_DIR = Path(os.environ.get("CIM_LOG_DIR", str(_PROJECT_ROOT / "tmp" / "cim_log")))


# ─── VisualLatent 單向交棒收尾 ────────────────────────────────────────────────

def _retire_lv_handoffs(item_paths: list[str] | None = None) -> dict | None:
    """One-way hand-over close-out for the ONE batch this export came from.

    VisualLatent (LV) hands batches to Labeling and does not track them back.
    When a batch reaches export here, that LV-delegated batch is done — mark it
    delivered in the shared on-disk registry so (a) the Source tab (module_026)
    stops re-suggesting it and (b) the output page can show a close-out.

    CRITICAL: close ONLY the hand-off this manifest was built from, identified by
    ``item_paths`` — for an LV batch the manifest is scanned in place from the
    hand-off's ``images_dir`` (module_026 `_run_local`), so each exported item's
    path lives inside that ``images_dir``. Closing every open batch (the previous
    behaviour) would falsely mark unrelated, still-in-flight LV batches as
    delivered. With no ``item_paths``, or none matching a hand-off, close nothing.

    Frame-free: reads/writes <CIM_LOG_DIR>/lv_labeling_handoff/_pending.json
    directly (no import coupling to the LV plugin). Idempotent. Returns the
    retired batch (for the close-out message), or None if there was none.
    """
    reg = _CIM_LOG_DIR / "lv_labeling_handoff" / "_pending.json"
    if not reg.exists():
        return None
    try:
        data = json.loads(reg.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None

    resolved: list[Path] = []
    for p in (item_paths or []):
        try:
            resolved.append(Path(p).resolve())
        except (OSError, ValueError):
            continue

    def _is_source_of_export(row: dict) -> bool:
        idir = row.get("images_dir", "")
        if not idir:
            return False
        try:
            idir_r = Path(idir).resolve()
        except (OSError, ValueError):
            return False
        return any(rp.parent == idir_r or idir_r in rp.parents for rp in resolved)

    open_rows = [v for v in data.values()
                 if v.get("status") != "read_back" and _is_source_of_export(v)]
    if not open_rows:
        return None
    for v in open_rows:
        v["status"] = "read_back"
    try:
        tmp = reg.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(reg)
    except OSError:
        return None
    return max(open_rows, key=lambda r: r.get("created_at", ""))


# ─── 驗證 ─────────────────────────────────────────────────────────────────────

class ValidationIssue(NamedTuple):
    severity: str   # "error" | "warning" | "info"
    code: str
    item_id: str
    message: str


def validate_pre_export(
    items: list[dict],
    shapes_map: dict[str, list[dict]],
    classifications: dict[str, str],
    export_formats: list[str],
) -> list[ValidationIssue]:
    """
    Run pre-export checks and return a list of ValidationIssues.

    Checks:
      - no_json_file: image has no annotation JSON at all (warning)
      - empty_shapes: JSON exists but contains no shapes (info)
      - invalid_bbox: shape has zero or negative area (error)
      - empty_label: shape has an empty label string (warning)
      - no_classification: imagefolder format requested but item has no classification (warning)
    """
    issues: list[ValidationIssue] = []
    need_clf = "imagefolder" in export_formats

    for it in items:
        iid = it["item_id"]
        fp = it.get("file_path", "")
        fname = Path(fp).name if fp else iid

        ann_path = Path(fp).with_suffix(".json") if fp else None
        has_json = ann_path is not None and ann_path.exists()

        if not has_json:
            issues.append(ValidationIssue(
                severity="warning",
                code="no_json_file",
                item_id=iid,
                message=f"{fname} 無標注 JSON，將以空標注匯出",
            ))
        else:
            shapes = shapes_map.get(iid, [])
            if not shapes:
                issues.append(ValidationIssue(
                    severity="info",
                    code="empty_shapes",
                    item_id=iid,
                    message=f"{fname} 的標注為空（無 shapes）",
                ))
            for s in shapes:
                if s.get("x2", 0) <= s.get("x1", 0) or s.get("y2", 0) <= s.get("y1", 0):
                    issues.append(ValidationIssue(
                        severity="error",
                        code="invalid_bbox",
                        item_id=iid,
                        message=f"{fname} 包含面積為零或負的 BBox（label={s.get('label', '')}）",
                    ))
                if not s.get("label", "").strip():
                    issues.append(ValidationIssue(
                        severity="warning",
                        code="empty_label",
                        item_id=iid,
                        message=f"{fname} 包含空標籤的 shape",
                    ))

        if need_clf and not classifications.get(iid, "").strip():
            issues.append(ValidationIssue(
                severity="warning",
                code="no_classification",
                item_id=iid,
                message=f"{fname} 匯出 imagefolder 格式時無分類標籤，將被略過",
            ))

    return issues


# ─── 資料結構輔助 ──────────────────────────────────────────────────────────────

def _load_xany_annotation(file_path: str) -> dict:
    """讀取 X-AnyLabeling JSON（與影像同名同目錄）。"""
    if not file_path:
        return {}
    ann_path = Path(file_path).with_suffix(".json")
    if not ann_path.exists():
        return {}
    try:
        value = json.loads(ann_path.read_text(encoding="utf-8"))
        return oriented_annotation(Path(file_path), value) if isinstance(value, dict) else value
    except Exception:
        return {}


def _export_image_item(item: dict) -> dict:
    coordinates = jpeg_coordinates(Path(item.get("file_path") or ""))
    if coordinates is None:
        return item
    width, height = coordinates.displayed
    return {**item, "width": width, "height": height, "jpeg_orientation": coordinates.orientation}


def _copy_export_image(item: dict, target: Path) -> bool:
    source = Path(item["file_path"])
    if item.get("jpeg_orientation"):
        write_oriented_jpeg(source, target)
        return True
    try:
        shutil.copy2(source, target)
        return True
    except OSError:
        return False


def _parse_shapes(shapes: list[dict]) -> list[dict]:
    """
    解析 X-AnyLabeling shapes，回傳 normalized bbox list。
    每筆：{"label": str, "x1": float, "y1": float, "x2": float, "y2": float,
            "shape_type": str, "polygon_pts": [[x,y],...]}
    只處理 rectangle / polygon；跳過 point / line。
    """
    results: list[dict] = []
    for shape in shapes:
        label = shape.get("label", "")
        points = shape.get("points", [])
        shape_type = shape.get("shape_type", "")

        if shape_type == "rectangle" and len(points) >= 2:
            xs = [p[0] for p in points if len(p) >= 2]
            ys = [p[1] for p in points if len(p) >= 2]
            if xs and ys:
                results.append({
                    "label": label,
                    "x1": float(min(xs)),
                    "y1": float(min(ys)),
                    "x2": float(max(xs)),
                    "y2": float(max(ys)),
                    "shape_type": "rectangle",
                    "polygon_pts": [],
                })
        elif shape_type == "polygon" and len(points) >= 3:
            xs = [p[0] for p in points if len(p) >= 2]
            ys = [p[1] for p in points if len(p) >= 2]
            if xs and ys:
                results.append({
                    "label": label,
                    "x1": float(min(xs)),
                    "y1": float(min(ys)),
                    "x2": float(max(xs)),
                    "y2": float(max(ys)),
                    "shape_type": "polygon",
                    "polygon_pts": [[p[0], p[1]] for p in points if len(p) >= 2],
                })
    return results


def negative_sample_revision(file_path: str) -> str:
    """Return a revision only for a readable image with no raw annotations."""
    path = Path(file_path)
    try:
        if not path.is_file():
            return ""
        image_stat = path.stat()
        sidecar = path.with_suffix(".json")
        try:
            raw = sidecar.read_bytes()
        except FileNotFoundError:
            sidecar_digest = "missing"
        else:
            annotation = json.loads(raw)
            if not isinstance(annotation, dict) or annotation.get("shapes") != []:
                return ""
            sidecar_digest = hashlib.sha256(raw).hexdigest()
    except (OSError, UnicodeError, ValueError):
        return ""
    return f"{image_stat.st_size}:{image_stat.st_mtime_ns}:{sidecar_digest}"


def _review_exclusion(review: dict, *, legacy: bool = False) -> str:
    if review["work_state"] == "excluded":
        return "excluded"
    if review["work_state"] == "needs_review":
        if review.get("legacy_rejected"):
            return "" if legacy else "review_rejected"
        return "needs_review"
    return ""


def _excluded_example(item: dict, review: dict, reason: str) -> dict:
    example = {"name": Path(item.get("file_path") or item["item_id"]).name, "reason": reason}
    if review.get("work_reason"):
        example["work_reason"] = review["work_reason"]
    return example


def _exportable_shapes(raw: list[dict], parsed: list[dict], item: dict) -> bool:
    relevant = sum(isinstance(shape, dict) and shape.get("shape_type") in ("rectangle", "polygon") for shape in raw)
    if not parsed or relevant != len(parsed):
        return False
    width, height = item.get("width"), item.get("height")
    for shape in parsed:
        x1, y1, x2, y2 = (shape[key] for key in ("x1", "y1", "x2", "y2"))
        if (
            not isinstance(shape["label"], str)
            or not shape["label"].strip()
            or not all(math.isfinite(coord) for coord in (x1, y1, x2, y2))
            or not 0 <= x1 < x2
            or not 0 <= y1 < y2
            or (width and x2 > width)
            or (height and y2 > height)
            or not all(isinstance(coord, (int, float)) and math.isfinite(coord)
                       for point in shape["polygon_pts"] for coord in point)
        ):
            return False
    return True


def _mask_conflict(item: dict, raw: object, formats: list[str]) -> dict | None:
    # ImageFolder consumes only image-level classes. The other current writers
    # emit object geometry but cannot preserve a bitmap, even alongside a box.
    unsupported = [fmt for fmt in formats if fmt != "imagefolder"]
    if unsupported and isinstance(raw, list) and any(
        isinstance(shape, dict) and (
            shape.get("shape_type") == "mask" or shape.get("mask") is not None or shape.get("mask_patch") is not None
        ) for shape in raw
    ):
        return {"item_id": item["item_id"], "name": Path(item.get("file_path") or item["item_id"]).name,
                "formats": unsupported}
    return None


def plan_react_export(
    items: list[dict], classifications: dict[str, str], formats: list[str], *, reviews: dict[str, dict],
) -> tuple[dict, dict]:
    """Plan and snapshot the exact rows and annotation shapes used by each selected format."""
    includes_detection = any(fmt in {"coco_json", "yolo_txt", "pascal_voc"} for fmt in formats)
    requires_classification = "imagefolder" in formats
    included_ids: list[str] = []
    shapes_map: dict[str, list[dict]] = {}
    exclusions: dict[str, int] = {}
    examples: list[dict] = []
    scope_hash = hashlib.sha256(json.dumps(formats).encode("utf-8"))
    mask_conflicts = []
    annotated = negative = classified = 0
    for item in items:
        item_id = item["item_id"]
        file_path = item.get("file_path", "")
        review = reviews[item_id]
        classification = str(classifications.get(item_id) or "").strip()
        raw = review["raw"]
        shapes: list[dict] = []
        if isinstance(raw, list):
            try:
                shapes = _parse_shapes(raw)
            except (AttributeError, TypeError, ValueError, OverflowError):
                pass
        has_shapes = isinstance(raw, list) and _exportable_shapes(raw, shapes, item)
        verified_negative = review["review_negative"]
        reason = _review_exclusion(review)
        if not file_path or not Path(file_path).is_file():
            reason = "missing_image"
        elif reason:
            pass
        elif conflict := _mask_conflict(item, raw, formats):
            mask_conflicts.append(conflict)
            reason = "unsupported_mask"
        elif raw and not has_shapes and (includes_detection or not classification):
            reason = "unsupported_annotation"
        elif requires_classification and not classification:
            reason = "missing_classification"
        elif includes_detection and not (has_shapes or verified_negative):
            reason = "unfinished_detection"
        elif not (has_shapes or verified_negative or classification):
            reason = "unfinished"
        scope_hash.update(json.dumps(
            [item_id, review["work_revision"], review["work_state"], classification, reason,
             shapes if has_shapes else [], item.get("width"), item.get("height"), item.get("jpeg_orientation")],
            ensure_ascii=False,
        ).encode("utf-8"))
        if reason:
            exclusions[reason] = exclusions.get(reason, 0) + 1
            if len(examples) < 10:
                examples.append(_excluded_example(item, review, reason))
            continue
        included_ids.append(item_id)
        shapes_map[item_id] = shapes if has_shapes else []
        annotated += int(has_shapes)
        negative += int(verified_negative)
        classified += int(bool(classification))

    return {
        "total_items": len(items),
        "included_items": len(included_ids),
        "annotated_items": annotated,
        "negative_items": negative,
        "classified_items": classified,
        "excluded_items": len(items) - len(included_ids),
        "excluded_by_reason": exclusions,
        "excluded_examples": examples,
        "mask_conflicts": mask_conflicts,
        "revision": scope_hash.hexdigest(),
    }, shapes_map


def plan_streamlit_export(
    items: list[dict], classifications: dict[str, str], formats: list[str], *, reviews: dict[str, dict],
) -> tuple[dict, dict]:
    """Keep the legacy dataset membership and CSV rows, including empty annotations."""
    shapes_map = {}
    scope_hash = hashlib.sha256(json.dumps(["streamlit", formats]).encode("utf-8"))
    mask_conflicts = []
    annotated = negative = classified = 0
    malformed = []
    exclusions: dict[str, int] = {}
    examples = []
    for item in items:
        item_id = item["item_id"]
        review = reviews[item_id]
        raw = review["raw"]
        reason = _review_exclusion(review, legacy=True)
        if not reason and (conflict := _mask_conflict(item, raw, formats)):
            mask_conflicts.append(conflict)
            reason = "unsupported_mask"
        scope_hash.update(json.dumps([item_id, review["work_state"], review["work_revision"], reason]).encode())
        if reason:
            exclusions[reason] = exclusions.get(reason, 0) + 1
            if len(examples) < 10:
                examples.append(_excluded_example(item, review, reason))
            continue
        parse_error = False
        try:
            shapes = _parse_shapes(raw)
        except (AttributeError, TypeError, ValueError, OverflowError):
            shapes = []
            malformed.append(item_id)
            parse_error = True
        shapes_map[item_id] = shapes
        classification = classifications.get(item_id, "")
        annotated += bool(raw)
        classified += bool(classification)
        negative += int(review["review_negative"])
        scope_hash.update(json.dumps([
            item_id, classification, raw, review["review_status"], parse_error,
            item.get("width"), item.get("height"), item.get("jpeg_orientation"),
        ]).encode("utf-8"))
    return {
        "total_items": len(items),
        "included_items": len(shapes_map),
        "annotated_items": annotated,
        "negative_items": negative,
        "classified_items": classified,
        "excluded_items": len(items) - len(shapes_map),
        "excluded_by_reason": exclusions,
        "excluded_examples": examples,
        "mask_conflicts": mask_conflicts,
        "confirmation_items": len(shapes_map) - annotated - negative,
        "malformed_items": malformed,
        "revision": scope_hash.hexdigest(),
    }, shapes_map


def _plan_react_export_scope(
    items: list[dict], classifications: dict[str, str], formats: list[str], policy: str, approved_only: bool,
    *, manifest_id: str, review_reader,
) -> tuple[dict, dict]:
    planner = plan_streamlit_export if policy == "streamlit" else plan_react_export
    reviews = {}
    cohort = []
    classification_only = "imagefolder" in formats and set(formats) <= {"imagefolder", "csv"}
    for item in items:
        iid = item["item_id"]
        review = review_reader(manifest_id, item, classifications.get(iid, ""))
        reviews[iid] = review
        approved = review["review_status"] == "approved" if classification_only else review["work_state"] == "verified"
        if not approved_only or approved:
            cohort.append(item)
    scope, shapes = planner(cohort, classifications, formats, reviews=reviews)
    if approved_only:
        # Changes outside the cohort can also change eligibility.
        scope.update(approved_only=True, source_total_items=len(items))
        scope["revision"] = hashlib.sha256(json.dumps([
            "approved_only", scope["revision"],
            [(iid, row["work_state"], row["work_revision"]) for iid, row in reviews.items()],
        ]).encode("utf-8")).hexdigest()
    return scope, shapes


def preview_react_export(
    manifest_id: str, formats: list[str], *, classifications: dict[str, str] | None = None,
    policy: str = "qualified", approved_only: bool = False, review_reader,
) -> dict:
    items = [_export_image_item(item) for item in _mdb.get_manifest_items(_cfg.get_manifest_db_path(), manifest_id)]
    if classifications is None:
        classifications = _cfg.load_classifications(manifest_id)
    return _plan_react_export_scope(items, classifications, formats, policy, approved_only,
                                    manifest_id=manifest_id, review_reader=review_reader)[0]


# ─── Split 邏輯 ────────────────────────────────────────────────────────────────

def _stratified_split(
    item_ids: list[str],
    item_labels: dict[str, str],
    ratios: dict,
) -> dict[str, list[str]]:
    if not item_ids:
        return {"train": [], "val": [], "test": []}

    train_r = ratios.get("train", 0.7)
    val_r = ratios.get("val", 0.15)

    label_groups: dict[str, list[str]] = {}
    for iid in item_ids:
        lbl = item_labels.get(iid, "__unknown__")
        label_groups.setdefault(lbl, []).append(iid)

    train_ids: list[str] = []
    val_ids: list[str] = []
    test_ids: list[str] = []

    for ids in label_groups.values():
        shuffled = ids[:]
        random.shuffle(shuffled)
        n = len(shuffled)
        if n < 3:
            train_ids.extend(shuffled)
            continue
        n_train = max(1, round(n * train_r))
        n_val = max(0, round(n * val_r))
        if n_train + n_val >= n:
            n_val = max(0, n - n_train - 1)
        train_ids.extend(shuffled[:n_train])
        val_ids.extend(shuffled[n_train: n_train + n_val])
        test_ids.extend(shuffled[n_train + n_val:])

    return {"train": train_ids, "val": val_ids, "test": test_ids}


def _random_split(item_ids: list[str], ratios: dict) -> dict[str, list[str]]:
    shuffled = item_ids[:]
    random.shuffle(shuffled)
    n = len(shuffled)
    if n == 0:
        return {"train": [], "val": [], "test": []}
    train_r = ratios.get("train", 0.7)
    val_r = ratios.get("val", 0.15)
    n_train = max(0, round(n * train_r))
    n_val = max(0, round(n * val_r))
    if n_train + n_val > n:
        n_val = n - n_train
    return {
        "train": shuffled[:n_train],
        "val": shuffled[n_train: n_train + n_val],
        "test": shuffled[n_train + n_val:],
    }


# ─── 匯出：COCO JSON ───────────────────────────────────────────────────────────

def export_coco_json(
    items: list[dict],
    shapes_map: dict[str, list[dict]],
    split_groups: dict[str, list[str]],
    output_dir: Path,
) -> dict[str, str]:
    """
    COCO Detection JSON。
    支援 rectangle（bbox）和 polygon（segmentation）。
    輸出：train.json, val.json, test.json
    """
    output_dir.mkdir(parents=True, exist_ok=True)
    item_map = {it["item_id"]: it for it in items}

    all_labels: set[str] = set()
    for shapes in shapes_map.values():
        for s in shapes:
            if s["label"]:
                all_labels.add(s["label"])

    sorted_labels = sorted(all_labels)
    categories = [
        {"id": i + 1, "name": lbl, "supercategory": "none"}
        for i, lbl in enumerate(sorted_labels)
    ]
    label_to_cat = {lbl: i + 1 for i, lbl in enumerate(sorted_labels)}

    export_paths: dict[str, str] = {}
    for split_name, split_ids in split_groups.items():
        images_list = []
        annotations_list = []
        ann_id = 1

        for img_id, item_id in enumerate(split_ids, start=1):
            it = item_map.get(item_id)
            if it is None:
                continue
            fp = it.get("file_path", "")
            w = it.get("width") or 0
            h = it.get("height") or 0
            filename = Path(fp).name if fp else item_id
            if it.get("jpeg_orientation"):
                relative = Path("images") / split_name / str(img_id) / filename
                destination = output_dir / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                _copy_export_image(it, destination)
                filename = relative.as_posix()
            images_list.append({
                "id": img_id,
                "file_name": filename,
                "width": w,
                "height": h,
            })

            for shape in shapes_map.get(item_id, []):
                x1, y1, x2, y2 = shape["x1"], shape["y1"], shape["x2"], shape["y2"]
                bw, bh = x2 - x1, y2 - y1
                cat_id = label_to_cat.get(shape["label"])
                if cat_id is None:
                    cat_id = len(label_to_cat) + 1
                    label_to_cat[shape["label"]] = cat_id
                    categories.append({
                        "id": cat_id, "name": shape["label"], "supercategory": "none"
                    })

                ann = {
                    "id": ann_id,
                    "image_id": img_id,
                    "category_id": cat_id,
                    "bbox": [x1, y1, bw, bh],
                    "area": bw * bh,
                    "iscrowd": 0,
                }
                if shape["shape_type"] == "polygon" and shape["polygon_pts"]:
                    flat = [coord for pt in shape["polygon_pts"] for coord in pt]
                    ann["segmentation"] = [flat]
                annotations_list.append(ann)
                ann_id += 1

        out_file = output_dir / f"{split_name}.json"
        out_file.write_text(
            json.dumps({
                "info": {"description": f"CIM Export — {split_name}"},
                "images": images_list,
                "annotations": annotations_list,
                "categories": categories,
            }, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        export_paths[split_name] = str(out_file)

    return export_paths


# ─── 匯出：YOLO txt ────────────────────────────────────────────────────────────

def export_yolo_txt(
    items: list[dict],
    shapes_map: dict[str, list[dict]],
    split_groups: dict[str, list[str]],
    output_dir: Path,
) -> dict[str, str]:
    """
    YOLO txt（normalized cx cy w h）+ data.yaml。
    只處理 rectangle（bbox）；polygon 取 bounding box 近似。
    結構：images/train/, labels/train/, classes.txt, data.yaml
    """
    output_dir.mkdir(parents=True, exist_ok=True)
    item_map = {it["item_id"]: it for it in items}

    all_labels: list[str] = []
    seen: set[str] = set()
    for shapes in shapes_map.values():
        for s in shapes:
            if s["label"] and s["label"] not in seen:
                seen.add(s["label"])
                all_labels.append(s["label"])
    sorted_labels = sorted(all_labels)
    label_to_id = {lbl: i for i, lbl in enumerate(sorted_labels)}

    # classes.txt
    classes_file = output_dir / "classes.txt"
    classes_file.write_text("\n".join(sorted_labels), encoding="utf-8")

    export_paths: dict[str, str] = {"classes_txt": str(classes_file)}

    for split_name, split_ids in split_groups.items():
        img_dir = output_dir / "images" / split_name
        lbl_dir = output_dir / "labels" / split_name
        img_dir.mkdir(parents=True, exist_ok=True)
        lbl_dir.mkdir(parents=True, exist_ok=True)

        for item_id in split_ids:
            it = item_map.get(item_id)
            if it is None:
                continue
            fp = it.get("file_path", "")
            iw = it.get("width") or 0
            ih = it.get("height") or 0

            if fp and Path(fp).exists():
                _copy_export_image(it, img_dir / Path(fp).name)

            shapes = shapes_map.get(item_id, [])
            if not shapes:
                continue

            stem = Path(fp).stem if fp else item_id
            lines: list[str] = []
            for s in shapes:
                cls_id = label_to_id.get(s["label"], -1)
                if cls_id < 0:
                    cls_id = len(label_to_id)
                    label_to_id[s["label"]] = cls_id
                if iw > 0 and ih > 0:
                    cx = ((s["x1"] + s["x2"]) / 2) / iw
                    cy = ((s["y1"] + s["y2"]) / 2) / ih
                    bw = (s["x2"] - s["x1"]) / iw
                    bh = (s["y2"] - s["y1"]) / ih
                else:
                    cx = (s["x1"] + s["x2"]) / 2
                    cy = (s["y1"] + s["y2"]) / 2
                    bw = s["x2"] - s["x1"]
                    bh = s["y2"] - s["y1"]
                lines.append(f"{cls_id} {cx:.6f} {cy:.6f} {bw:.6f} {bh:.6f}")

            (lbl_dir / f"{stem}.txt").write_text("\n".join(lines), encoding="utf-8")

        export_paths[split_name] = str(img_dir)

    # data.yaml — split 路徑必須反映「實際存在」的資料夾。未啟用分割時 split_groups
    # 只有 {"all": [...]}，若寫死 train/val/test 會指向不存在的 images/train 等路徑,
    # 拿去訓練會直接找不到資料。YOLO 慣例 train 為必填,val 缺省時指向同一份。
    _splits = set(split_groups.keys())
    if _splits == {"all"}:
        split_lines = "train: images/all\nval: images/all\n"
    else:
        split_lines = ""
        for name in ("train", "val", "test"):
            if name in _splits:
                split_lines += f"{name}: images/{name}\n"
    yaml_content = (
        f"path: {output_dir}\n"
        f"{split_lines}"
        f"nc: {len(sorted_labels)}\n"
        f"names: {json.dumps(sorted_labels, ensure_ascii=False)}\n"
    )
    yaml_file = output_dir / "data.yaml"
    yaml_file.write_text(yaml_content, encoding="utf-8")
    export_paths["data_yaml"] = str(yaml_file)

    return export_paths


# ─── 匯出：Pascal VOC XML ──────────────────────────────────────────────────────

def export_pascal_voc(
    items: list[dict],
    shapes_map: dict[str, list[dict]],
    split_groups: dict[str, list[str]],
    output_dir: Path,
) -> dict[str, str]:
    """
    Pascal VOC XML 格式。
    結構：
      Annotations/<stem>.xml
      JPEGImages/<filename>（複製）
      ImageSets/Main/train.txt, val.txt, test.txt
    """
    output_dir.mkdir(parents=True, exist_ok=True)
    ann_dir = output_dir / "Annotations"
    img_dir = output_dir / "JPEGImages"
    sets_dir = output_dir / "ImageSets" / "Main"
    ann_dir.mkdir(parents=True, exist_ok=True)
    img_dir.mkdir(parents=True, exist_ok=True)
    sets_dir.mkdir(parents=True, exist_ok=True)

    item_map = {it["item_id"]: it for it in items}
    export_paths: dict[str, str] = {}

    for split_name, split_ids in split_groups.items():
        stem_list: list[str] = []

        for item_id in split_ids:
            it = item_map.get(item_id)
            if it is None:
                continue
            fp = it.get("file_path", "")
            iw = it.get("width") or 0
            ih = it.get("height") or 0
            fname = Path(fp).name if fp else f"{item_id}.jpg"
            stem = Path(fp).stem if fp else item_id
            stem_list.append(stem)

            # 複製圖片
            if fp and Path(fp).exists():
                _copy_export_image(it, img_dir / fname)

            # 產生 XML
            annotation = ET.Element("annotation")
            ET.SubElement(annotation, "folder").text = "JPEGImages"
            ET.SubElement(annotation, "filename").text = fname
            size_el = ET.SubElement(annotation, "size")
            ET.SubElement(size_el, "width").text = str(iw)
            ET.SubElement(size_el, "height").text = str(ih)
            ET.SubElement(size_el, "depth").text = "3"
            ET.SubElement(annotation, "segmented").text = "0"

            for s in shapes_map.get(item_id, []):
                obj = ET.SubElement(annotation, "object")
                ET.SubElement(obj, "name").text = s["label"]
                ET.SubElement(obj, "pose").text = "Unspecified"
                ET.SubElement(obj, "truncated").text = "0"
                ET.SubElement(obj, "difficult").text = "0"
                bndbox = ET.SubElement(obj, "bndbox")
                ET.SubElement(bndbox, "xmin").text = str(int(s["x1"]))
                ET.SubElement(bndbox, "ymin").text = str(int(s["y1"]))
                ET.SubElement(bndbox, "xmax").text = str(int(s["x2"]))
                ET.SubElement(bndbox, "ymax").text = str(int(s["y2"]))

            tree = ET.ElementTree(annotation)
            ET.indent(tree, space="  ")
            xml_path = ann_dir / f"{stem}.xml"
            tree.write(str(xml_path), encoding="utf-8", xml_declaration=True)

        # ImageSets/Main/<split>.txt
        set_file = sets_dir / f"{split_name}.txt"
        set_file.write_text("\n".join(stem_list), encoding="utf-8")
        export_paths[split_name] = str(set_file)

    export_paths["annotations_dir"] = str(ann_dir)
    export_paths["images_dir"] = str(img_dir)
    return export_paths


# ─── 匯出：ImageFolder（分類） ─────────────────────────────────────────────────

def export_imagefolder(
    items: list[dict],
    classifications: dict[str, str],
    split_groups: dict[str, list[str]],
    output_dir: Path,
) -> dict[str, str]:
    """
    PyTorch ImageFolder 格式（依分類標籤）。
    結構：
      train/cat/img001.jpg
      val/dog/img002.jpg
      test/cat/img003.jpg
    classifications: {item_id → label}
    """
    output_dir.mkdir(parents=True, exist_ok=True)
    item_map = {it["item_id"]: it for it in items}
    export_paths: dict[str, str] = {}
    copied = 0
    skipped = 0

    for split_name, split_ids in split_groups.items():
        split_dir = output_dir / split_name
        split_dir.mkdir(parents=True, exist_ok=True)
        export_paths[split_name] = str(split_dir)

        for item_id in split_ids:
            it = item_map.get(item_id)
            if it is None:
                continue
            fp = it.get("file_path", "")
            fname = Path(fp).name if fp else ""
            label = classifications.get(item_id, "")
            if not label or not fp or not fname:
                skipped += 1
                continue

            safe_label = label.replace("/", "_").replace("\\", "_").strip()
            class_dir = split_dir / safe_label
            class_dir.mkdir(parents=True, exist_ok=True)
            src = Path(fp)
            if src.exists() and _copy_export_image(it, class_dir / fname):
                copied += 1
            else:
                skipped += 1

    export_paths["_copied"] = str(copied)
    export_paths["_skipped"] = str(skipped)
    return export_paths


# ─── 匯出：CSV ────────────────────────────────────────────────────────────────

def export_csv(
    items: list[dict],
    shapes_map: dict[str, list[dict]],
    classifications: dict[str, str],
    output_dir: Path,
) -> str:
    """
    Flat CSV：item_id, file_path, split, classification, label, x1, y1, x2, y2
    """
    output_dir.mkdir(parents=True, exist_ok=True)
    item_map = {it["item_id"]: it for it in items}
    csv_path = output_dir / "annotations.csv"
    fieldnames = ["item_id", "file_path", "split", "classification",
                  "label", "shape_type", "x1", "y1", "x2", "y2"]

    # split 查找表（由 execute_logic 傳入前不知道，改為空字串）
    with csv_path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()

        for item_id, it in item_map.items():
            fp = it.get("file_path", "")
            clf_label = classifications.get(item_id, "")
            shapes = shapes_map.get(item_id, [])

            if shapes:
                for s in shapes:
                    writer.writerow({
                        "item_id": item_id,
                        "file_path": fp,
                        "split": "",
                        "classification": clf_label,
                        "label": s["label"],
                        "shape_type": s["shape_type"],
                        "x1": f"{s['x1']:.2f}",
                        "y1": f"{s['y1']:.2f}",
                        "x2": f"{s['x2']:.2f}",
                        "y2": f"{s['y2']:.2f}",
                    })
            else:
                writer.writerow({
                    "item_id": item_id,
                    "file_path": fp,
                    "split": "",
                    "classification": clf_label,
                    "label": "",
                    "shape_type": "",
                    "x1": "", "y1": "", "x2": "", "y2": "",
                })

    return str(csv_path)


def _fill_csv_split(csv_path: str, split_groups: dict[str, list[str]]) -> None:
    """將 split 欄位填入 CSV（二次掃描）。"""
    item_to_split: dict[str, str] = {}
    for split_name, ids in split_groups.items():
        for iid in ids:
            item_to_split[iid] = split_name

    rows: list[dict] = []
    with open(csv_path, newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        fieldnames = reader.fieldnames or []
        for row in reader:
            row["split"] = item_to_split.get(row.get("item_id", ""), "")
            rows.append(row)

    with open(csv_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


# ─── 主流程 ───────────────────────────────────────────────────────────────────

def execute_logic(params: dict, *, classification_lookup: dict[str, str] | None = None, review_reader=None) -> dict:
    """
    params:
        manifest_id: str
        export_formats: list[str]
        export_dir: str
        split_train: int
        split_val: int
        split_test: int
        stratified: bool
    """
    manifest_id: str = params.get("manifest_id", "")

    # 「僅回傳，不匯出本地檔案」目前沒有對應的 iWISC 回傳實作——與其讓使用者以為
    # 「僅回傳」真的回傳出去了、同時卻悄悄做了一次完整本地匯出(跟畫面上的選擇矛盾)，
    # 不如誠實告知這條路徑還沒做完，請改走本地匯出。
    if params.get("source_type") == "iwsc" and params.get("deliver_only"):
        return {
            "manifest_id": manifest_id,
            "mode": "not_implemented",
            "error": "「回傳至 iWISC」目前尚未串接外部系統，本次未執行任何匯出。"
                     "如需保留標注結果，請取消勾選「僅回傳，不匯出本地檔案」，改用本地匯出格式。",
            "total_items": 0, "annotated_items": 0, "classified_items": 0,
            "label_counts": {}, "classification_counts": {},
            "split_counts": {"train": 0, "val": 0, "test": 0},
            "export_formats": [], "export_dir": "", "export_paths": {},
        }

    export_formats: list[str] = params.get("export_formats", ["coco_json"])
    export_dir_str: str = params.get("export_dir", "")
    enable_split: bool = bool(params.get("enable_split", False))
    split_train: int = int(params.get("split_train", 100))
    split_val: int = int(params.get("split_val", 0))
    split_test: int = int(params.get("split_test", 0))
    stratified: bool = bool(params.get("stratified", False))

    _base = {
        "manifest_id": manifest_id,
        "total_items": 0,
        "annotated_items": 0,
        "classified_items": 0,
        "label_counts": {},
        "classification_counts": {},
        "split_counts": {"train": 0, "val": 0, "test": 0},
        "export_formats": export_formats,
        "export_dir": export_dir_str,
        "export_paths": {},
    }

    if not manifest_id:
        return {**_base, "mode": "error", "error": "未選擇 Manifest"}

    db_path = _cfg.get_manifest_db_path()
    manifest = _mdb.get_manifest(db_path, manifest_id)
    if manifest is None:
        return {**_base, "mode": "error", "error": f"找不到 Manifest：{manifest_id}"}

    # ── 1. 取得 manifest items ──────────────────────────────────────────────
    items = [_export_image_item(item) for item in _mdb.get_manifest_items(db_path, manifest_id)]
    classifications = _cfg.load_classifications(manifest_id) if classification_lookup is None else classification_lookup
    react_scope = params.get("react_scope")
    scoped_shapes: dict[str, list[dict]] | None = None
    legacy_policy = react_scope is not None and react_scope.get("policy") == "streamlit"
    if react_scope is not None:
        plan, scoped_shapes = _plan_react_export_scope(
            items, classifications, export_formats, react_scope.get("policy", "qualified"),
            react_scope.get("approved_only") is True, manifest_id=manifest_id, review_reader=review_reader,
        )
        _base["scope"] = plan
        if react_scope.get("revision") and react_scope["revision"] != plan["revision"]:
            return {**_base, "mode": "scope_changed",
                    "error": "資料集內容已變更。請重新確認匯出範圍。"}
        if legacy_policy and plan.get("mask_conflicts"):
            return {**_base, "mode": "scope_blocked",
                    "error": "Streamlit 相容匯出無法保留遮罩。請改用符合格式的影像或取消不支援的格式。"}
        if not plan["included_items"]:
            return {**_base, "mode": "scope_blocked", "error": "所選格式目前沒有可匯出的影像。"}
        if plan.get("malformed_items"):
            return {**_base, "mode": "validation_error", "error": "請修正無法讀取的物件標注後再匯出。"}
        if plan.get("confirmation_items", plan["excluded_items"]) and not react_scope.get("allow_partial"):
            return {**_base, "mode": "scope_blocked",
                    "error": ("仍有待標注的影像，請先完成標注或確認依 Streamlit 規則匯出。"
                              if legacy_policy else "仍有影像未符合匯出條件。請先處理，或確認僅匯出符合條件的影像。")}
        items = [item for item in items if item["item_id"] in scoped_shapes]
    total_items = len(items)
    _base["total_items"] = total_items

    # ── 2. 讀取分類結果 ─────────────────────────────────────────────────────
    if scoped_shapes is not None:
        classifications = {item["item_id"]: classifications.get(item["item_id"], "") for item in items}
    classified_items = sum(1 for it in items if classifications.get(it["item_id"]))
    _base["classified_items"] = classified_items

    classification_counts: dict[str, int] = {}
    for iid, lbl in classifications.items():
        if lbl:
            classification_counts[lbl] = classification_counts.get(lbl, 0) + 1
    _base["classification_counts"] = classification_counts

    # ── 3. 讀取 X-AnyLabeling 標注 ─────────────────────────────────────────
    shapes_map: dict[str, list[dict]] = {}
    label_counts: dict[str, int] = {}
    for it in items:
        iid = it["item_id"]
        if scoped_shapes is None:
            ann = _load_xany_annotation(it.get("file_path", ""))
            shapes = _parse_shapes(ann.get("shapes", []))
        else:
            shapes = scoped_shapes[iid]
        shapes_map[iid] = shapes
        for s in shapes:
            label_counts[s["label"]] = label_counts.get(s["label"], 0) + 1

    annotated_items = sum(1 for iid, sh in shapes_map.items() if sh)
    _base["annotated_items"] = annotated_items
    _base["label_counts"] = label_counts

    # ── 4. Split ────────────────────────────────────────────────────────────
    all_ids = [it["item_id"] for it in items]

    if not enable_split:
        # 不分割：全部放進 "all" 群組，各格式 exporter 會用 "all" 當目錄名
        split_groups = {"all": all_ids}
    else:
        total_pct = split_train + split_val + split_test
        if total_pct <= 0:
            total_pct = 100
        ratios = {
            "train": split_train / total_pct,
            "val": split_val / total_pct,
            "test": split_test / total_pct,
        }
        item_primary_labels = {iid: classifications.get(iid, "") for iid in all_ids}
        if stratified:
            split_groups = _stratified_split(all_ids, item_primary_labels, ratios)
        else:
            split_groups = _random_split(all_ids, ratios)

    _base["split_counts"] = {k: len(v) for k, v in split_groups.items()}

    # ── 5. 驗證 ─────────────────────────────────────────────────────────────
    validation_issues = validate_pre_export(items, shapes_map, classifications, export_formats)
    if scoped_shapes is not None and not legacy_policy:
        validation_issues = [
            issue for issue in validation_issues if issue.code not in {"no_json_file", "empty_shapes"}
        ]
    _base["validation_issues"] = [
        {"severity": vi.severity, "code": vi.code, "item_id": vi.item_id, "message": vi.message}
        for vi in validation_issues
    ]
    # Block export if any errors exist
    has_errors = any(vi.severity == "error" for vi in validation_issues)
    if has_errors:
        return {**_base, "mode": "validation_error",
                "error": f"發現 {sum(1 for v in validation_issues if v.severity == 'error')} 個錯誤，請修正後再匯出"}

    # ── 7. 匯出目錄 ─────────────────────────────────────────────────────────
    export_base = Path(export_dir_str).expanduser() if export_dir_str else _cfg.get_default_export_dir(manifest_id)
    # 目錄路徑本身可能不合法（例如含 Windows 不允許的字元 `|`、`:`（非磁碟機代號位置）等），
    # mkdir 會丟出 OSError。曾經：這行沒被 try/except 包住，例外會一路往上炸穿
    # execute_logic()，只被 cv_framework_runner 的外層 handler 接住、顯示在 Input 頁，
    # 但 Output 頁完全沒被更新——使用者切到 Output 頁時看到的是「上一次成功匯出」的
    # 舊結果，卻誤以為那就是這次（帶著錯誤路徑）執行的結果。改成回傳 mode="error"，
    # 讓這次失敗被正確寫入 RESULT_FILE、Output 頁如實顯示「這次失敗了」。
    try:
        export_base.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        return {**_base, "mode": "error",
                "error": f"無法建立匯出目錄「{export_base}」：{exc}"}
    _base["export_dir"] = str(export_base)

    # ── 8. 各格式匯出 ───────────────────────────────────────────────────────
    if scoped_shapes is not None:
        reserved = []
        try:
            for fmt in dict.fromkeys(export_formats):
                folder = export_base / fmt
                folder.mkdir(exist_ok=False)
                reserved.append(folder)
        except OSError:
            for folder in reserved:
                try:
                    folder.rmdir()
                except OSError:
                    pass
            return {**_base, "mode": "destination_in_use",
                    "error": "無法建立格式資料夾。請選擇一個新的空白輸出資料夾後再試。"}

    export_paths: dict = {}
    try:
        for fmt in export_formats:
            if fmt == "coco_json":
                paths = export_coco_json(items, shapes_map, split_groups,
                                         export_base / "coco_json")
                export_paths["coco_json"] = paths
                _mdb.create_export_record(
                    db_path, str(uuid.uuid4()), manifest_id,
                    "coco_json", str(export_base / "coco_json"),
                    total_items if scoped_shapes is not None and not legacy_policy else annotated_items,
                )

            elif fmt == "yolo_txt":
                paths = export_yolo_txt(items, shapes_map, split_groups,
                                        export_base / "yolo_txt")
                export_paths["yolo_txt"] = paths
                _mdb.create_export_record(
                    db_path, str(uuid.uuid4()), manifest_id,
                    "yolo_txt", str(export_base / "yolo_txt"),
                    total_items if scoped_shapes is not None and not legacy_policy else annotated_items,
                )

            elif fmt == "pascal_voc":
                paths = export_pascal_voc(items, shapes_map, split_groups,
                                          export_base / "pascal_voc")
                export_paths["pascal_voc"] = paths
                _mdb.create_export_record(
                    db_path, str(uuid.uuid4()), manifest_id,
                    "pascal_voc", str(export_base / "pascal_voc"),
                    total_items if scoped_shapes is not None and not legacy_policy else annotated_items,
                )

            elif fmt == "imagefolder":
                paths = export_imagefolder(items, classifications, split_groups,
                                           export_base / "imagefolder")
                export_paths["imagefolder"] = paths
                _mdb.create_export_record(
                    db_path, str(uuid.uuid4()), manifest_id,
                    "imagefolder", str(export_base / "imagefolder"), classified_items,
                )

            elif fmt == "csv":
                csv_path = export_csv(items, shapes_map, classifications,
                                      export_base / "csv")
                _fill_csv_split(csv_path, split_groups)
                export_paths["csv"] = csv_path
                _mdb.create_export_record(
                    db_path, str(uuid.uuid4()), manifest_id,
                    "csv", csv_path, total_items,
                )

    except Exception as exc:
        return {**_base, "mode": "error", "error": f"匯出失敗：{exc}",
                "export_paths": export_paths}

    # 單向交棒收尾：匯出成功＝LV 交辦的**這批**已完成，標記已交付（讓 module_026 不再重複帶入）。
    # 只關這次匯出真正來源的 handoff——用本 manifest 的 item 路徑比對各 handoff 的 images_dir，
    # 不再一次關掉所有 open batch（那會誤關其他仍在標的 LV 批次）。
    lv_closed = None
    if scoped_shapes is None or not _base["scope"].get("confirmation_items", _base["scope"]["excluded_items"]):
        lv_closed = _retire_lv_handoffs([it.get("file_path", "") for it in items])
    return {**_base, "mode": "done", "error": None, "export_paths": export_paths,
            "lv_handoff_closed": lv_closed}
