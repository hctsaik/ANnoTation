from dataclasses import replace

import pytest

from annotation_web import sample_queues as sq

TABLE = dict(A=[.40], B=[.60], C=[.50,.95], D=[.20,.55], E=[.39], F=[], G=[.50,None], H=[.55])
RULE = dict(lower=.4,upper=.6,alarm=.6,operator="gt")


def test_que01a():
    def check(operator):
        hits, missing = [], []
        for iid, scores in TABLE.items():
            try:
                result = sq.near(scores, .5 if iid=="H" else .25, **{**RULE,"operator":operator})
            except sq.Unknown:
                missing.append(iid)
                continue
            if result:
                hits.append(dict(item_id=iid, **result))
        assert missing == ["G","H"]
        return "".join(row["item_id"] for row in sorted(hits,key=lambda m:m["rank_value"]))
    assert check("gt") == "BDA"
    assert check("gte") == "DA"


def test_que01b():
    assert sq.near([.2,.349999],0,.2,.35,.35,"gte")["evidence"]["count"] == 2
    assert not sq.near([.2,.35],0,.2,.35,.35,"gte")
    assert sq.near([.1+.2],0,.3,.3,.3,"gt")["rank_value"] == 0
    assert not sq.near([.3-1e-16],0,.3,.3,.3,"gte")
    assert not sq.near([.3+1e-9],0,.3,.3,.3,"gt")
    for bad in [dict(lower=False),dict(alarm=2),dict(lower=.61),dict(upper=.7),dict(lower=-1),
                dict(operator="="),dict(upper=float("inf")),dict(alarm=float("nan")),dict(alarm=None)]:
        with pytest.raises(ValueError):
            sq.near([],0,**{**RULE,**bad})

from annotation_web.prediction_runs import PredictionRuns
from test_quality_checks import box, hashes, run_record, workspace


def test_que02_evidence(tmp_path):
    store = PredictionRuns(tmp_path)
    row = run_record()
    for record in [row,replace(row,item_id="j",run_id="other"),replace(row,item_id="k",manifest_id="other"),
                   replace(row,item_id="z",candidate_floor=0,candidates=[dict(row.candidates[0],score=0)]),
                   replace(row,item_id="e",candidates=[],status="empty")]:
        store.add(record)
    batch = sq.batch(store,"m","ijkez","r")
    assert set(batch)=={"i","z","e"}
    assert sq.scores(batch["e"],"img")==[]
    assert sq.scores(batch["z"],"img")==[0]
    for bad, reason in [(None,"未推論"),(replace(row,image_revision="old"),"過期"),
            (replace(row,coverage="partial"),"截斷"),(replace(row,candidate_floor=None),"保留門檻"),
            (replace(row,status="error"),"失敗"),(replace(row,status="skipped"),"跳過"),
            (replace(row,candidates=[dict(row.candidates[0],score=None)]),"缺漏")]:
        with pytest.raises(sq.Unknown,match=reason):
            sq.scores(bad,"img")
    store.add(replace(row,item_id="j",model_digest="f"*64))
    with pytest.raises(ValueError):
        sq.batch(store,"m","ij","r")

import http.client
import json
import threading
from http.server import ThreadingHTTPServer

from annotation_web.server import make_handler


def test_que01b_02b_http(workspace,tmp_path,monkeypatch):
    service,mid,root,ids=workspace
    foreign=service.create_dataset({"folder_path":str(root)})["manifest_id"]
    (root/"000.json").write_text(json.dumps(dict(shapes=[box()])))
    for index,cs in [(0,[]),(2,[0]),(3,[.5,.95]),(4,[.35]),(5,[.24])]:
        candidates=[dict(box(label="AB"[n]),score=s,candidate_id=str(n)) for n,s in enumerate(cs)]
        service.prediction_runs.add(run_record(manifest_id=mid,item_id=ids[index],candidate_floor=0,
            image_revision=service.item_detail(mid,ids[index])["image_revision"],label_map={"A":"A","B":None},
            candidates=candidates,status="ready" if cs else "empty"))
    before=hashes(root)
    monkeypatch.setattr(service,"preview_model",lambda *a,**kw:pytest.fail("inference"))
    origin="http://127.0.0.1:5173"
    with ThreadingHTTPServer(("127.0.0.1",0),make_handler(service,"test",tmp_path,{origin})) as server:
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        def query(body,manifest=mid):
            client=http.client.HTTPConnection("127.0.0.1",server.server_port,timeout=12)
            try:
                client.request("POST",f"/api/manifests/{manifest}/sample-queues/query",json.dumps(body),
                    {"X-Annotation-Token":"test","Origin":origin,"Content-Type":"application/json"})
                response=client.getresponse()
                data=json.loads(response.read())
                assert str(root) not in json.dumps(data)
                return response.status,data
            finally:
                client.close()
        try:
            empty=dict(kind="empty_run",run_id="r")
            status,result=query(empty)
            assert status==200 and result["total"]==1 and result["matches"][0]["item_id"]==ids[0]
            assert len(result["unavailable"])==96
            assert [m["item_id"] for m in query(dict(kind="unlabeled"))[1]["matches"]]==ids[1:]
            near=dict(kind="near_threshold",run_id="r",**RULE)
            assert query(near)[1]["matches"]==[]
            custom=dict(near,lower=.2,upper=.35,alarm=.35,operator="gte")
            assert [r["item_id"] for r in query(custom)[1]["matches"]]==[ids[5]]
            for invalid in [dict(kind="bad"),dict(kind="unlabeled",run_id="r"),dict(near,lower=.8),
                            dict(empty,run_id="../r"),dict(kind="near_threshold"),dict(near,extra=True)]:
                assert query(invalid)[0]==400
            assert query(empty,foreign)[0]==400
            assert hashes(root)==before and not list((tmp_path/"data").rglob("*confidence*"))
        finally:
            server.shutdown()
            thread.join()


def test_que03b_rare(workspace):
    service,mid,root,ids=workspace
    for n,labels in enumerate(["XX","AAAAAB","C","AX","X"]):
        (root/f"{n:03}.json").write_text(json.dumps(dict(shapes=[box(label=v) for v in labels])))
    service.review(mid,ids[3],action="exclude",comment="test",
                   expected_work_revision=service.item_detail(mid,ids[3])["work_revision"])
    def rare(limit):
        return service.sample_queue(mid,dict(kind="rare",rare_max_images=limit))["matches"]
    assert [r["item_id"] for r in rare(2)] == [ids[1],ids[2],ids[0],ids[4]]
    result=rare(1)
    assert len(result)==2 and result[0]["evidence"]["counts"]=={"A":1,"B":1}
    for bad in (True,0,1.5):
        with pytest.raises(ValueError):
            sq.validate(dict(kind="rare",rare_max_images=bad))


def test_que03a_quality_disagreement(workspace):
    service,mid,root,ids=workspace
    service.review(mid,ids[0],action="confirm_negative",
                   expected_work_revision=service.item_detail(mid,ids[0])["work_revision"])
    (root/"001.json").write_text(json.dumps(dict(shapes=[box(1,1,6,7)])))
    for n in range(5):
        run=run_record(manifest_id=mid,item_id=ids[n],image_revision=service.item_detail(mid,ids[n])["image_revision"])
        if n==4:
            run=replace(run,status="empty",candidates=[])
        service.prediction_runs.add(run)
        if n==2:
            continue
        cs=[dict(box(label="B"),score=.8,candidate_id="other")]
        if n==1:
            cs.append(dict(box(40,40,50,50),score=.7,candidate_id="extra"))
        service.prediction_runs.add(replace(run,run_id="other",model_digest="c"*64,
             candidate_floor=.7 if n==3 else .4,candidates=cs if n!=4 else []))
    before=hashes(root)
    def query(kind,**opts):
        return service.sample_queue(mid,dict(kind=kind,run_id="r",alarm=.6,**opts))
    assert query("possible_false_positive")["matches"][0]["item_id"]==ids[0]
    check=service.quality_check(mid,dict(item_ids=ids[:1],rules=["model"],run_id="r",
                                       params={"model_min_score":.6}))["items"][0]
    service.quality_disposition(mid,dict(item_id=ids[0],issue_id=check["issues"][0]["issue_id"],
                                       expected_work_revision=check["work_revision"],dismissed=True))
    assert not query("possible_false_positive")["matches"]
    for kind in ("possible_false_negative","possible_missing_label"):
        row,=query(kind)["matches"]
        assert row["item_id"]==ids[1] and row["evidence"]["issues"][0]["code"]==kind
    diff=query("disagreement",compare_run_id="other")
    assert [m["item_id"] for m in diff["matches"]]==[ids[1],ids[0]]
    event=diff["matches"][0]["evidence"]["differences"][0]
    assert (event["a"]["label"],event["b"]["label"])==("A","B")
    assert {ids[2],ids[3]} <= {m["item_id"] for m in diff["unavailable"]}
    assert ids[4] not in {m["item_id"] for m in diff["unavailable"]}
    assert hashes(root)==before


def test_que03b_lv(tmp_path,monkeypatch):
    from PIL import Image
    from annotation_web.service import AnnotationService
    monkeypatch.setenv("APP_DATA_DIR",str(tmp_path/"data"))
    root=tmp_path/"images"
    root.mkdir()
    keys=[v*64 for v in "abcd"]
    for key in keys:
        Image.new("RGB",(12,12)).save(root/(key+".png"))
    service=AnnotationService(tmp_path/"data")
    mid=service.create_dataset({"folder_path":str(root)})["manifest_id"]
    ids=[i["item_id"] for i in service.workspace(mid)["items"]]
    spec=tmp_path/"_handoff.json"
    rows=[dict(sha256=key,score=v) for key,v in zip(keys,[1,3,9,3])]
    def write(data=None):
        pairs=[dict(left_sha256=keys[0],right_sha256=keys[i],distance=d) for i,d in [(1,3),(2,2),(1,1)]]
        body=dict(source="duplicate",task="verify",payload=dict(kind="duplicate_pair_review",method="phash",pairs=pairs))
        if data is not None:
            body["outlier_scores_v1"]=dict(method="embedding",batch_id="lv01",rows=data)
        spec.write_text(json.dumps(body))
    def query():
        before=spec.read_bytes()
        response=service.sample_queue(mid,dict(kind="outlier",limit=2))
        assert spec.read_bytes()==before
        return response
    write()
    similar=service.sample_queue(mid,dict(kind="similar",seed_item_id=ids[0]))
    assert [i["item_id"] for i in similar["matches"]]==ids[1:3]
    assert [i["rank_value"] for i in similar["matches"]]==[1,2]
    assert similar["source"]["partial"]
    for invalid in (None,rows[:-1],rows[:3]+[rows[0]],rows[:3]+[dict(sha256="f"*64,score=5)],
                    rows[:3]+[dict(sha256=keys[3])],rows[:3]+[dict(sha256=keys[3],score=True)],
                    rows[:3]+[dict(sha256=keys[3],score=float("inf"))]):
        write(invalid)
        answer=query()
        assert answer["source"]["disabled"] and len(answer["unavailable"])==4 and not answer["matches"]
    write(rows)
    assert [i["item_id"] for i in query()["matches"]]==[ids[2],ids[1]]
    target=tmp_path/"copy"
    spec.rename(target)
    spec.symlink_to(target)
    assert query()["source"]["disabled"]


def test_mixed_mining_groups_dedup_and_unknown(tmp_path):
    from PIL import Image
    sources, records = {}, {}
    for i, tone in enumerate((40, 40, 44, 90, 140, 200)):
        path = tmp_path / f"{i}.png"
        Image.new("L", (12, 12), tone).save(path)
        sources[str(i)] = dict(path=path, image_revision="img")
        if i < 4:
            records[str(i)] = run_record(item_id=str(i))
    records["4"] = run_record(item_id="4", candidates=[], status="empty")
    body = dict(kind="mixed", run_id="r", limit=5, deduplicate=True, **RULE)
    sq.validate(body)
    result = sq.mixed(body, sources, records, {}, [], None, None)
    assert [r["item_id"] for r in result["matches"]] == ["0", "3", "4"]
    assert result["source"]["counts"] == [2, 0, 0, 0, 1]
    assert result["source"]["duplicates"] == 2
    assert result["unavailable"][0]["item_id"] == "5"
    assert sq.mixed(dict(body, operator="gte"), sources, records, {}, [], None, None)["total"] == 1
    for bad in (dict(limit=0), dict(limit=2001), dict(compare_run_id="r"), dict(upper=.8)):
        with pytest.raises(ValueError):
            sq.validate(dict(body, **bad))
