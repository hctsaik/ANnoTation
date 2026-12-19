from copy import deepcopy

import pytest

from annotation_web import quality_checks as qc


def box(x=10,y=10,a=30,b=30,label="A"):
    return dict(shape_type="rectangle",label=label,points=[[x,y],[a,b]])


def test_qc01a_original_indices_invalid_and_unsupported():
    shapes=[box(),box(),box(label="B"),box(0,0,2,10),box(10,70,13,80),box(0,2,101,10),
            dict(label="A",shape_type="polygon",points=[[0,0],[10,10],[0,10],[10,0]]),
            dict(label="A",shape_type="line",points=[[1,2],[1,3]]),box(0,0,0,8),
            box(float("inf")),dict(box(),points=[[2,2],[4,2],[6,7],[2,7]]),
            dict(box(),points=[[40,50],[50,50],[50,60],[40,60]])]
    original=deepcopy(shapes)
    issues,rects,unsupported=qc.geometry(shapes,(100,80))
    assert [(i["code"],i["shape_indices"]) for i in issues]==[
        ("tiny",[3]),("out_of_bounds",[5]),("self_intersection",[6]),("zero_area",[8]),
        ("invalid_coordinates",[9]),("invalid_rectangle",[10])]
    assert unsupported==[7]
    assert [r.index for r in rects]==[0,1,2,3,4,11]
    assert rects[-1].bounds==(40,50,50,60)
    assert shapes==original


def test_qc01a_unique_pairs_and_inclusive_threshold():
    _,rects,_=qc.geometry([box(),box(),box(label="B"),box(0,0,0,0)],(100,80))
    assert [(r["code"],r["shape_indices"]) for r in qc.overlaps(rects)]==[
        ("duplicate",[0,1]),("class_conflict",[0,2]),("class_conflict",[1,2])]
    for end,matched in [(9,True),(8.9999,False),(10,True)]:
        _,pair,_=qc.geometry([box(0,0,10,10),box(0,0,end,10)],(100,80))
        assert bool(list(qc.overlaps(pair)))==matched
        assert qc.iou(*pair)==pytest.approx(end/10,abs=1e-14)
    assert list(qc.overlaps(qc.geometry([box(),box(30,10,50,30)],(100,80))[1]))==[]


import hashlib
import http.client
import json
import threading
from http.server import ThreadingHTTPServer
from PIL import Image
from annotation_web.server import make_handler
from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def workspace(tmp_path,monkeypatch):
    monkeypatch.setenv("APP_DATA_DIR",str(tmp_path/"data"))
    root=tmp_path/"images"
    root.mkdir()
    for n in range(101):
        Image.new("RGB",(100,80),(n,20,30)).save(root/f"{n:03}.png")
    service=AnnotationService(tmp_path/"data")
    mid=service.create_dataset({"folder_path":str(root)})["manifest_id"]
    ids=[row["item_id"] for row in service.workspace(mid)["items"]]
    return service,mid,root,ids


def hashes(root):
    return {p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in root.iterdir()}


def test_qc01b_qc03b_batch_http_validation_and_isolation(workspace,tmp_path):
    service,mid,root,ids=workspace
    foreign=service.create_dataset({"folder_path":str(root)})["manifest_id"]
    other=service.workspace(foreign)["items"][0]["item_id"]
    (root/"001.json").write_text("{")
    (root/"002.json").write_text(json.dumps(dict(shapes=[dict(label="x",shape_type="point",points=[[1,1]])])))
    (root/"003.json").write_text(json.dumps(dict(shapes=[box(),box(),box(1,2,120,6)])))
    before=hashes(root)
    origin="http://127.0.0.1:5173"
    with ThreadingHTTPServer(("127.0.0.1",0),make_handler(service,"test",tmp_path,{origin})) as server:
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        def check(selected,**patch):
            client=http.client.HTTPConnection("127.0.0.1",server.server_port,timeout=10)
            body=dict(dict(item_ids=selected,rules=["geometry"]),**patch)
            try:
                client.request("POST",f"/api/manifests/{mid}/quality/check",json.dumps(body),
                    {"X-Annotation-Token":"test","Origin":origin,"Content-Type":"application/json"})
                reply=client.getresponse()
                return reply.status,json.loads(reply.read())
            finally:
                client.close()
        try:
            assert check(ids[:1])[0]==200
            for bad in [[],ids,[ids[0]]*2,["unknown"],[other]]:
                assert check(bad)[0]==400
            for patch in [dict(rules=[]),dict(rules=["model"]),dict(rules=["bad"]),dict(params={"bad":0}),
                          dict(params={"min_side_px":0}),dict(params={"overlap_iou":1.1}),dict(write=True)]:
                assert check(ids[:1],**patch)[0]==400
            status,data=check(ids[:100])
            assert status==200 and str(root) not in str(data)
            rows=data["items"]
            assert [r["item_id"] for r in rows]==ids[:100]
            assert [r["status"] for r in rows[:4]]==["complete","error","partial","complete"]
            assert "geometry" in rows[2]["unavailable_rules"]
            assert [i["code"] for i in rows[3]["issues"]]==["out_of_bounds","duplicate"]
            assert rows[0]["work_revision"]==service.item_detail(mid,ids[0])["work_revision"]
        finally:
            server.shutdown()
            thread.join()
    assert before==hashes(root)


from annotation_web.prediction_runs import PredictionRun


def run_record(**kwargs):
    return PredictionRun(**dict(dict(manifest_id="m",run_id="r",item_id="i",image_revision="img",task="detection",
        model_id="detector",model_digest="a"*64,provider="python",options_digest="b"*64,
        recipe_digest=None,iou=None,candidate_floor=.25,coverage="complete",status="ready",
        created_at="2026-01-01T00:00:00Z",label_map={"A":"A","B":"B"},
        candidates=[dict(box(),candidate_id="c",score=.6)]),**kwargs))


def test_qc02a_matching_ties_and_evidence():
    source=dict(image_revision="img",size=(100,80),annotation={"shapes":[box(),box()]},
                work_state="labeled",review_negative=False)
    candidates=[dict(box(label="B"),candidate_id=i,score=.6) for i in ["z","a","b"]]
    candidates.append(dict(box(),candidate_id="ignored",score=.59999))
    result=qc.compare_model(source,run_record(candidates=candidates),.6)
    assert [(r["code"],r["shape_indices"],r["evidence"]["candidate_id"]) for r in result]==[
        ("label_mismatch",[0],"a"),("label_mismatch",[1],"b"),("possible_missing_label",[],"z")]
    empty=run_record(candidates=[],status="empty")
    assert [r["code"] for r in qc.compare_model(source,empty,.6)]==["possible_false_negative"]*2
    source.update(annotation={"shapes":[]},work_state="unlabeled")
    with pytest.raises(qc.Unavailable):
        qc.compare_model(source,run_record(),.6)
    source.update(work_state="verified",review_negative=True)
    assert qc.compare_model(source,run_record(),.6)[0]["code"]=="possible_false_positive"
    for options in (dict(coverage="partial"),dict(coverage="unknown"),dict(image_revision="old"),
                    dict(candidate_floor=.61),dict(label_map={"A":None}),dict(candidates=[box()])):
        with pytest.raises(qc.Unavailable):
            qc.compare_model(source,run_record(**options),.6)


def test_qc02b_only_chosen_run_and_preserve_geometry(workspace):
    service,mid,root,ids=workspace
    (root/"000.json").write_text(json.dumps(dict(shapes=[box(0,0,2,5)])))
    rev=service.item_detail(mid,ids[0])["image_revision"]
    for rid,cov in [("r","complete"),("old","partial")]:
        service.prediction_runs.add(run_record(manifest_id=mid,item_id=ids[0],run_id=rid,image_revision=rev,coverage=cov))
    def check(rid):
        return service.quality_check(mid,dict(item_ids=ids[:1],rules=["geometry","model"],params={"model_min_score":.6},run_id=rid))["items"][0]
    assert [i["code"] for i in check("r")["issues"]]==["tiny","possible_missing_label","possible_false_negative"]
    assert "model" in check("old")["unavailable_rules"]
    assert [i["code"] for i in check("old")["issues"]]==["tiny"]


def test_qc02b_lv_saved_pairs_only(tmp_path,monkeypatch):
    monkeypatch.setenv("APP_DATA_DIR",str(tmp_path/"data"))
    root=tmp_path/"images"
    root.mkdir()
    sha=["a"*64,"b"*64]
    for i,key in enumerate(sha):
        Image.new("RGB",(100,80)).save(root/(key+".png"))
        (root/(key+".json")).write_text(json.dumps(dict(shapes=[box(label="AB"[i])])))
    pair=dict(left_sha256=sha[0],right_sha256=sha[1],distance=.0125)
    spec=tmp_path/"_handoff.json"
    def handoff(value):
        spec.write_text(json.dumps(dict(source="duplicate",task="verify",payload=dict(
            kind="duplicate_pair_review",method="embedding",pairs=[value]))))
    handoff(pair)
    answers=tmp_path/"answers.csv"
    answers.write_text("untouched")
    service=AnnotationService(tmp_path/"data")
    mid=service.create_dataset({"folder_path":str(root)})["manifest_id"]
    ids=[row["item_id"] for row in service.workspace(mid)["items"]]
    def check():
        return service.quality_check(mid,dict(item_ids=ids[:1],rules=["geometry","lv"]))["items"][0]
    row=check()
    assert row["status"]=="complete"
    finding,=row["issues"]
    assert finding["code"]=="similar_label_mismatch"
    assert finding["evidence"]["distance"]==.0125 and finding["evidence"]["method"]=="embedding"
    assert finding["evidence"]["item_id"]==ids[1]
    for bad in [dict(pair,distance=True),dict(pair,distance=-1),dict(pair,right_sha256=sha[0]),dict(pair,right_sha256="c"*64)]:
        handoff(bad)
        assert check()["status"]=="partial" and not check()["issues"]
    handoff(pair)
    (root/(sha[1]+".json")).write_text(json.dumps(dict(shapes=[box(),box()])))
    assert check()["status"]=="complete" and not check()["issues"]
    (root/(sha[1]+".json")).unlink()
    assert "lv" in check()["unavailable_rules"]
    assert answers.read_text()=="untouched"


def test_qc02b_inspect_success_invalid_timeout_and_not_enabled(workspace,monkeypatch):
    import io
    from annotation_web import extensions
    service,mid,root,ids=workspace
    (root/"000.json").write_text(json.dumps(dict(shapes=[box(1,1,3,8)])))
    before=hashes(root)
    session=object()
    def check(code=None):
        req=dict(item_ids=ids[:1],rules=["geometry","extension"])
        if code:
            script=('''PLUGIN={"api_version":1,"id":"local.check","kind":"inspect","version":"1","name":"QC","parameters":{}}
def inspect(image,annotation):
    assert image.size==(100,80) and annotation["shapes"][0]["label"]=="A"
    '''+code).encode()
            ref=service.store_python_script("qc.py",io.BytesIO(script).read,len(script))["script_ref"]
            row=service.register_extension(dict(script_ref=ref,confirm_update=True))
            key={k:row[k] for k in ("extension_id","digest")}
            permit=service.extensions.authorize(dict(key,trust_local_script=True),session)
            req["extension"]=dict(key,**permit,params={})
        row=service.quality_check(mid,req,session=session)["items"][0]
        assert row["issues"][0]["code"]=="tiny"
        return row
    assert check()["status"]=="partial"
    valid="return dict(issues=[dict(code='mark',message='check',severity='info',shape_index=0)])"
    result=check(valid)
    assert result["issues"][1]["code"]=="local.check.mark" and result["issues"][1]["shape_indices"]==[0]
    for bad in (valid.replace("index=0","index=2"),valid.replace("issues=","write=True,issues=")):
        assert check(bad)["status"]=="partial"
    worker=extensions.run_worker
    monkeypatch.setattr(extensions,"run_worker",lambda *a,**kw:worker(*a,timeout=.2,**kw))
    assert "逾時" in check("import time;time.sleep(10)")["unavailable_rules"]["extension"]
    assert hashes(root)==before


def test_qc03a_version_isolation_restart_and_restore(workspace):
    service,mid,root,ids=workspace
    for filename in ("000","001"):
        (root/(filename+".json")).write_text(json.dumps(dict(shapes=[box(0,0,2,8),box(3,1,5,8)])))
    before=hashes(root)
    training=service.export_preview(mid,["yolo_txt"])
    def check(minimum=3):
        return service.quality_check(mid,dict(rules=["geometry"],params={"min_side_px":minimum},item_ids=ids[:2]))["items"]
    row=check()[0]
    key=row["issues"][0]["issue_id"]
    request=dict(item_id=ids[0],issue_id=key,expected_work_revision=row["work_revision"],dismissed=True)
    service.quality_disposition(mid,request)
    service=AnnotationService(service.data_dir)
    assert [[i["dismissed"] for i in r["issues"]] for r in check()]==[[True,False],[False,False]]
    service.quality_disposition(mid,dict(request,dismissed=False))
    assert not check()[0]["issues"][0]["dismissed"]
    service.quality_disposition(mid,request)
    assert not check(4)[0]["issues"][0]["dismissed"]
    with pytest.raises(ServiceError) as stale:
        service.quality_disposition(mid,request)
    assert stale.value.status==409
    check()
    with pytest.raises(ServiceError):
        service.quality_disposition(mid,dict(request,item_id=ids[1]))
    assert hashes(root)==before
    assert service.export_preview(mid,["yolo_txt"])==training
    (root/"000.json").write_text(json.dumps(dict(shapes=[box(0,0,1,8)])))
    with pytest.raises(ServiceError) as expired:
        service.quality_disposition(mid,request)
    assert expired.value.status==409
    assert not check()[0]["issues"][0]["dismissed"]
