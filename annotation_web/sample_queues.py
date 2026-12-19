"""Read-only sample queues. All scores use original fractions, never rounded percentages."""
from __future__ import annotations

import re
from collections import Counter
from sys import float_info

from . import quality_checks as qc

EPS = float_info.epsilon  # Same closed interval as confidenceFilter.ts


class Unknown(Exception):
    """Inadequate evidence is distinct from a valid non-match."""


def fraction(value):
    return type(value) in (int,float) and 0 <= value <= 1


def validate_rule(lower, upper, alarm, operator):
    if (not all(map(fraction,(lower,upper,alarm))) or not lower <= upper <= alarm
            or operator not in ("gt","gte")):
        raise ValueError("請指定有效比較方式及 0 ≤ 下限 ≤ 上限 ≤ 警報門檻 ≤ 100%。")


def check_scores(scores, floor, lower=None):
    if not fraction(floor):
        raise Unknown("缺少有效保留門檻。")
    if lower is not None and floor > lower + EPS:
        raise Unknown("保留門檻高於查詢下限，請自行選擇較低門檻重新推論。")
    if not all(map(fraction,scores)):
        raise Unknown("候選分數缺漏或無效。")


def near(scores, floor, lower, upper, alarm, operator):
    validate_rule(lower,upper,alarm,operator)
    check_scores(scores,floor,lower)
    if not scores:
        return None
    peak = max(scores)
    if peak - EPS > alarm or (operator == "gte" and peak + EPS >= alarm):
        return None
    count = sum(s + EPS >= lower and s - EPS <= upper for s in scores)
    if count:
        gap = 0 if peak + EPS >= alarm else alarm - peak
        return dict(reason="依規則未警報",rank_value=gap,
                    evidence=dict(count=count,highest=peak,gap=gap,candidate_floor=floor))


def batch(store, mid, ids, run_id):
    rows = [r for r in store.list_runs(mid,ids) if r.run_id == run_id and r.manifest_id == mid]
    if not rows:
        raise ValueError("此資料集沒有指定批次，請重新選擇。")
    if (len({(r.model_digest,r.model_id,r.provider,r.task) for r in rows}) != 1
            or rows[0].task != "detection" or len({r.item_id for r in rows}) != len(rows)):
        raise ValueError("請選擇單一模型的偵測批次。")
    return {r.item_id:r for r in rows}


def scores(run, image_revision, lower=None):
    if run is None:
        raise Unknown("此圖在選定批次未推論。")
    if run.status not in ("ready","empty"):
        raise Unknown("推論已跳過。" if run.status=="skipped" else "推論失敗。")
    if run.image_revision != image_revision:
        raise Unknown("影像版本已過期。")
    if run.coverage != "complete":
        raise Unknown("涵蓋不完整，候選可能被截斷或類別受限。")
    if bool(run.candidates) != (run.status == "ready"):
        raise Unknown("推論狀態與候選不一致。")
    values = [c.get("score") for c in run.candidates]
    check_scores(values,run.candidate_floor,lower)
    return values


QUALITY = {"possible_false_negative","possible_false_positive","possible_missing_label"}
FIELDS = {**{k:{"run_id","alarm"} for k in QUALITY},
          "disagreement":{"run_id","compare_run_id","alarm"},
          "near_threshold":{"run_id","lower","upper","alarm","operator"},
          "similar":{"seed_item_id"},"outlier":{"limit"},
          "rare":{"rare_max_images"},"empty_run":{"run_id"},"unlabeled":set()}


def validate(body):
    kind = body.get("kind")
    if not isinstance(kind,str) or kind not in FIELDS or set(body) != FIELDS[kind] | {"kind"}:
        raise ValueError("請檢查樣本佇列參數。")
    for key in ("run_id","compare_run_id","seed_item_id"):
        if key in body:
            if not isinstance(body[key],str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,256}",body[key]):
                raise ValueError("請提供有效識別碼。")
    for key in ("rare_max_images","limit"):
        if key in body and (type(body[key]) is not int or body[key] < 1):
            raise ValueError("張數請輸入正整數。")
    if "alarm" in body and not fraction(body["alarm"]):
        raise ValueError("請輸入有效比較門檻。")
    if kind=="near_threshold":
        validate_rule(body["lower"],body["upper"],body["alarm"],body["operator"])


def metadata(runs):
    first = next(iter(runs.values()))
    return dict(run_id=first.run_id,model_id=first.model_id,
                floors=sorted({r.candidate_floor for r in runs.values() if fraction(r.candidate_floor)}))


def rare_labels(sources,limit):
    labels = {iid:{s["label"] for s in src["annotation"]["shapes"]
                   if isinstance(s.get("label"),str) and s["label"].strip()}
              for iid,src in sources.items()}
    counts = Counter(label for names in labels.values() for label in names)
    return {iid:{label:counts[label] for label in sorted(names) if counts[label]<=limit}
            for iid,names in labels.items()}


def quality(kind,src,run,alarm,dismissed):
    scores(run,src["image_revision"],alarm)
    issues = qc.compare_model(src,run,alarm)
    qc.identify(issues,run.manifest_id,run.item_id,src["work_revision"],{"model_min_score":alarm},dismissed,run)
    relevant = [i for i in issues if i["code"]==kind and not i["dismissed"]]
    if relevant:
        for finding in relevant:
            finding["labels"] = [src["annotation"]["shapes"][n]["label"] for n in finding["shape_indices"]]
            candidate = finding["evidence"].get("candidate_id")
            if candidate:
                label = next(c["label"] for c in run.candidates if c["candidate_id"]==candidate)
                finding["labels"].append(run.label_map[label])
        return dict(reason=relevant[0]["message"],evidence=dict(issues=relevant))


def disagreement(src,a,b,alarm):
    def evidence(rect):
        return dict(label=rect.label,candidate_id=rect.candidate_id,score=rect.score,bounds=rect.bounds)
    for run in (a,b):
        scores(run,src["image_revision"],alarm)
    if a.model_digest==b.model_digest:
        raise Unknown("請選擇不同模型摘要的兩個批次。")
    if set(filter(None,a.label_map.values())) != set(filter(None,b.label_map.values())):
        raise Unknown("兩個批次的對應類別空間不同。")
    left,right = (qc.model_boxes(r,src,alarm) for r in (a,b))
    pairs,only_a,only_b = qc.match_rectangles(left,right)
    differences = [dict(a=evidence(x),b=evidence(y),iou=iou) for x,y,iou in pairs if x.label!=y.label]
    differences.extend(dict(a=evidence(x)) for x in only_a)
    differences.extend(dict(b=evidence(y)) for y in only_b)
    if differences:
        return dict(reason="模型分歧",rank_value=len(differences),evidence=dict(differences=differences))


def query(body,sources,runs,unavailable,*,other=None,dismissed=()):
    kind = body["kind"]
    info = dict(body)
    if runs:
        info.update(metadata(runs))
    if other:
        info["compare"] = metadata(other)
    rare = rare_labels(sources,body["rare_max_images"]) if kind=="rare" else {}
    matches = []
    for iid,src in sources.items():
        run = runs.get(iid)
        try:
            result = None
            if kind in QUALITY:
                result = quality(kind,src,run,body["alarm"],dismissed)
            elif kind=="disagreement":
                result = disagreement(src,run,other.get(iid),body["alarm"])
            elif kind=="unlabeled":
                if src["work_state"]=="unlabeled":
                    result = dict(reason="尚未標註",evidence={"work_state":"unlabeled"})
            elif kind=="rare" and rare[iid]:
                result = dict(reason="稀有類別",rank_value=min(rare[iid].values()),evidence=dict(counts=rare[iid]))
            elif kind=="empty_run":
                if not scores(run,src["image_revision"]):
                    result = dict(reason="此保留門檻下無候選",evidence={"candidate_floor":run.candidate_floor})
            elif kind=="near_threshold":
                values = scores(run,src["image_revision"])
                result = near(values,run.candidate_floor,body["lower"],body["upper"],body["alarm"],body["operator"])
            if result:
                matches.append(dict(item_id=iid,**result))
        except (Unknown,qc.Unavailable) as exc:
            unavailable.append(dict(item_id=iid,reason=str(exc)))
    matches.sort(key=lambda row:row.get("rank_value",0),reverse=kind=="disagreement")
    return dict(matches=matches,unavailable=unavailable,total=len(matches),source=info)


def lv(body,sources,unavailable,context):
    info = dict(body)
    matches = []
    outlier = body["kind"]=="outlier"
    if not context:
        message = "缺少完整 LV 離群分數。" if outlier else "缺少有效 LV 相似配對。"
        info["disabled"] = message
        unavailable.extend(dict(item_id=iid,reason=message) for iid in sources)
    else:
        info["method"] = context["method"]
        if outlier:
            info["batch_id"] = context["batch_id"]
            ranks = context["scores"]
        else:
            ranks = {}
            seed = body["seed_item_id"]
            for pair in context["pairs"]:
                a,b = pair["left_item_id"],pair["right_item_id"]
                if seed in (a,b):
                    peer = a if seed==b else b
                    ranks[peer] = min(pair["distance"],ranks.get(peer,float("inf")))
            info["partial"] = not set(sources).difference({seed}).issubset(ranks)
            info["covered"] = len(set(sources).intersection(ranks))
        for iid in sources:
            if iid in ranks:
                evidence = {"score" if outlier else "distance":ranks[iid],"method":context["method"]}
                matches.append(dict(item_id=iid,reason="LV 離群" if outlier else "LV 相似配對",
                                    rank_value=ranks[iid],evidence=evidence))
            elif not outlier and iid!=seed:
                unavailable.append(dict(item_id=iid,reason="LV 未提供與參考圖的配對。"))
        matches.sort(key=lambda m:m["rank_value"],reverse=outlier)
        if outlier:
            matches = matches[:body["limit"]]
    return dict(matches=matches,total=len(matches),unavailable=unavailable,source=info)
