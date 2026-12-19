"""Read-only diagnostics. All indices refer to the original saved shapes array."""
from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class Rect:
    index: int
    label: str
    bounds: tuple[float,float,float,float]
    candidate_id: str = ""
    score: float | None = None


def issue(code, message, indices=(), *, severity="warning", **evidence):
    return dict(code=code, message=message, severity=severity, shape_indices=list(indices), evidence=evidence)


def rectangle(shape, size, index):
    from .service import _rectangle_points
    corners = _rectangle_points(shape, size)
    (x,y),(a,b) = corners[0],corners[2 if len(corners)==4 else 1]
    return Rect(index,shape.get("label",""),(x,y,a,b))


def geometry(shapes, size, min_side_px=3):
    from .service import ServiceError, _polygon_error, _obb_flag
    issues, rectangles, unsupported = [], [], []
    for index,shape in enumerate(shapes):
        def invalid(code, message):
            issues.append(issue(code,message,[index],severity="error"))

        if not isinstance(shape,dict):
            invalid("invalid_shape","無法辨認物件格式。")
            continue
        kind,points=shape.get("shape_type"),shape.get("points")
        if (kind not in ("rectangle","polygon") or _obb_flag(shape)
                or shape.get("mask") is not None or shape.get("mask_patch") is not None):
            unsupported.append(index)
            continue
        if (not isinstance(points,list) or any(not isinstance(p,list) or len(p)!=2 or
                any(type(x) not in (int,float) or (type(x) is float and not math.isfinite(x)) for x in p)
                for p in points)):
            invalid("invalid_coordinates","座標須為有限數值。")
        elif any(not 0<=x<=limit for p in points for x,limit in zip(p,size)):
            invalid("out_of_bounds","座標超出影像範圍。")
        elif kind=="polygon":
            error=_polygon_error(points,size,imported=True)
            if error:
                code=("self_intersection" if "自交" in error else
                      "zero_area" if "面積" in error or "共線" in error else "invalid_polygon")
                invalid(code,error)
        else:
            try:
                box=rectangle(shape,size,index)
            except ServiceError:
                if len(points) in (2,4) and any(len(set(axis))==1 for axis in zip(*points)):
                    invalid("zero_area","矩形面積為零。")
                else:
                    invalid("invalid_rectangle","矩形須由兩個對角點或四個直角頂點組成。")
                continue
            rectangles.append(box)
            x,y,a,b=box.bounds
            if min(a-x,b-y)<min_side_px:
                issues.append(issue("tiny","矩形短邊小於設定值。",[index],width=a-x,height=b-y,minimum=min_side_px))
    return issues,rectangles,unsupported


def iou(first: Rect, second: Rect) -> float:
    x,y,a,b=first.bounds
    u,v,c,d=second.bounds
    overlap=max(0,min(a,c)-max(x,u))*max(0,min(b,d)-max(y,v))
    area=(a-x)*(b-y)+(c-u)*(d-v)-overlap
    return overlap/area if area>0 else 0.0


def overlaps(rectangles, threshold=.90):
    from itertools import combinations
    for first,second in combinations(rectangles,2):
        score=iou(first,second)
        if score>=threshold:
            same=first.label==second.label
            yield issue("duplicate" if same else "class_conflict",
                        "同類矩形高度重疊。" if same else "重疊矩形的類別不同。",
                        [first.index,second.index],iou=score,threshold=threshold)


class Unavailable(ValueError):
    """Comparison cannot be justified by the selected evidence."""


def match_rectangles(left, right):
    """Greedy one-to-one, strongest overlap first, deterministic on ties."""
    scores=[]
    for a in left:
        for b in right:
            score=iou(a,b)
            if score>=.5:
                scores.append((score,a,b))
    scores.sort(key=lambda row:(-row[0],row[1].index,row[2].candidate_id))
    pairs=[]
    used_left=set()
    used_right=set()
    for score,a,b in scores:
        if a.index in used_left or b.index in used_right:
            continue
        pairs.append((a,b,score))
        used_left.add(a.index)
        used_right.add(b.index)
    return pairs,[a for a in left if a.index not in used_left],[b for b in right if b.index not in used_right]


def model_boxes(run,source,threshold):
    if not run or run.task!="detection" or run.status not in ("ready","empty"):
        raise Unavailable("無可用的偵測批次。")
    if run.image_revision!=source["image_revision"]:
        raise Unavailable("推論影像版本已過期。")
    if run.coverage!="complete" or run.candidate_floor is None or not 0<=run.candidate_floor<=threshold:
        raise Unavailable("候選覆蓋不完整或收集下限高於比較門檻。")
    boxes=[]
    for index,candidate in enumerate(run.candidates):
        score=candidate.get("score")
        if type(score) not in (int,float) or not 0<=score<=1:
            raise Unavailable("缺少有效的候選分數。")
        if score<threshold:
            continue
        label=run.label_map.get(candidate["label"])
        if not label:
            raise Unavailable("請先在候選紀錄完成類別對應。")
        if candidate.get("shape_type")!="rectangle":
            raise Unavailable("僅支援矩形候選比較。")
        from .service import ServiceError
        try:
            raw=rectangle(candidate,source["size"],index)
        except ServiceError as exc:
            raise Unavailable("候選幾何無效。") from exc
        boxes.append(Rect(index,label,raw.bounds,candidate["candidate_id"],score))
    return boxes


def compare_model(source,run,threshold):
    shapes=source["annotation"]["shapes"]
    negative=source["review_negative"] and source["work_state"] in ("negative","verified") and not shapes
    if not negative and (not shapes or source["work_state"] not in ("labeled","verified")):
        raise Unavailable("尚無可比較的人工標註或已確認負樣本。")
    candidates=model_boxes(run,source,threshold)
    issues,human,unsupported=geometry(shapes,source["size"])
    if (unsupported or len(human)!=len(shapes) or any(not isinstance(r.label,str) or not r.label.strip() for r in human)):
        raise Unavailable("人工標註含非矩形或無效物件。")
    pairs,unmatched,extra=match_rectangles(human,candidates)
    result=[]
    for a,b,score in pairs:
        if a.label!=b.label:
            result.append(issue("label_mismatch","人工與模型類別不同。",[a.index],iou=score,
                                candidate_id=b.candidate_id,score=b.score,run_id=run.run_id))
    for candidate in extra:
        result.append(issue("possible_false_positive" if negative else "possible_missing_label",
                            "負樣本出現模型候選。" if negative else "模型候選未配對到人工框。",
                            candidate_id=candidate.candidate_id,score=candidate.score,run_id=run.run_id))
    for rect in unmatched:
        result.append(issue("possible_false_negative","人工框未配對到候選。",[rect.index],run_id=run.run_id))
    return result


def inspect_saved(registry, config, session, source):
    from PIL import Image, ImageOps
    from . import extensions

    if not config:
        raise Unavailable("未啟用 inspect 外掛，請選擇已授權的外掛。")
    try:
        with Image.open(source["path"]) as image, ImageOps.exif_transpose(image) as oriented:
            response=extensions.execute(registry,config,session,oriented.convert("RGB"),config["params"],
                                        annotation=source["annotation"],kind="inspect")
        issues=[]
        for entry in response["issues"]:
            if any("/" in entry[k] or chr(92) in entry[k] for k in ("code","message")):
                raise Unavailable("外掛提示含路徑分隔符號，請只回傳問題代碼和原因。")
            indices=[entry["shape_index"]] if "shape_index" in entry else []
            issues.append(issue(config["extension_id"]+"."+entry["code"],entry["message"],
                                indices,severity=entry["severity"]))
        return issues
    except extensions.ExtensionError as exc:
        raise Unavailable(str(exc)) from exc
    except (ValueError,OSError,Image.DecompressionBombError) as exc:
        raise Unavailable("檢查外掛無法讀取這張影像。") from exc


def identify(issues, manifest_id, iid, work_revision, params, dismissed, run=None, extension=None):
    """Only the evidence for this rule forms its identity, regardless of other enabled rules."""
    import hashlib
    import json
    counts={}
    for finding in issues:
        code=finding["code"]
        if "run_id" in finding["evidence"]:
            rule=["model",float(params["model_min_score"]),run.run_id,run.model_digest,run.label_map]
        elif code=="similar_label_mismatch":
            rule=["lv"]
        elif extension and code.startswith(extension["extension_id"]+"."):
            rule=["extension",extension["digest"],extension["params"]]
        else:
            rule=["geometry",float(params.get("min_side_px",3)),float(params.get("overlap_iou",.9))]
        encoded=json.dumps(["quality:v1",manifest_id,iid,work_revision,rule,finding],
                           ensure_ascii=False,allow_nan=False,sort_keys=True,separators=(",",":")).encode()
        ordinal=counts.get(encoded,0)
        counts[encoded]=ordinal+1
        key=hashlib.sha256(encoded+b":"+str(ordinal).encode()).hexdigest()
        finding.update(issue_id=key,dismissed=(iid,key) in dismissed)


def dismissals(root, manifest):
    import sqlite3
    from contextlib import closing
    path=root/"quality-dismissals-v1.sqlite3"
    if not path.is_file():
        return set()
    with closing(sqlite3.connect(path)) as db:
        return set(db.execute("SELECT item,issue FROM dismissed WHERE manifest=?",(manifest,)))


def set_dismissed(root,manifest,item,key,value):
    import sqlite3
    from contextlib import closing
    with closing(sqlite3.connect(root/"quality-dismissals-v1.sqlite3")) as db,db:
        db.execute("CREATE TABLE IF NOT EXISTS dismissed(manifest TEXT,item TEXT,issue TEXT,PRIMARY KEY(manifest,item,issue))")
        db.execute("INSERT OR IGNORE INTO dismissed VALUES (?,?,?)" if value else
                   "DELETE FROM dismissed WHERE manifest=? AND item=? AND issue=?",(manifest,item,key))
