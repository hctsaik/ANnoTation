"""Non-destructive image recipe contracts."""
from copy import deepcopy

import pytest

from annotation_web import enhancement as enh


def recipe(*steps, name="暗部檢查"):
    return {"schema": 1, "name": name, "steps": list(steps)}


def step(op, enabled=True, **params):
    return {"op": op, "enabled": enabled, "params": params}


def test_digest_canonical_defaults_disabling_and_order():
    add = step("brightness", offset=10)
    invert = step("invert")
    doc = recipe(add, step("gamma", False), invert)
    snapshot = deepcopy(doc)
    digest = enh.recipe_digest(doc)
    assert len(digest) == 64 and int(digest, 16)
    assert digest == enh.recipe_digest(recipe(step("brightness", offset=10.0), invert, name="other"))
    assert digest != enh.recipe_digest(recipe(invert, add))
    assert digest != enh.recipe_digest(recipe(add, step("gamma"), invert))
    assert enh.recipe_digest(recipe(step("contrast"))) == enh.recipe_digest(recipe(step("contrast", factor=1.0)))
    assert enh.recipe_digest(recipe(step("invert", False))) is None
    assert enh.recipe_digest(recipe()) is None
    assert enh.validate_recipe(doc)["steps"][1] == step("gamma", False, gamma=1)
    assert doc == snapshot


@pytest.mark.parametrize("bad", [
    step("gamma", gamma=-1), step("gamma", gamma=1.25), step("contrast", factor=4.1),
    step("saturation", factor=float("nan")), step("sharpness", factor=float("inf")),
    step("brightness", offset=0.5), step("brightness", offset=-101), step("brightness", offset=True),
    step("gaussian", radius=1.1), step("clahe", clip_limit=9), step("invert", path="/tmp/test"),
    step("mirror"), step("invert", enabled=1), {**step("invert"), "code":"text"}, None,
])
def test_invalid_step_identifies_index(bad):
    with pytest.raises(enh.RecipeError, match="第 2 步"):
        enh.validate_recipe(recipe(step("invert"), bad))


@pytest.mark.parametrize("bad", [
    None, {}, {**recipe(),"schema":True}, {**recipe(),"permits":[]}, recipe(name=" "),
    recipe(*[step("invert")]*17), {**recipe(),"steps":{}},
])
def test_invalid_recipe(bad):
    with pytest.raises(enh.RecipeError):
        enh.validate_recipe(bad)


def test_enh_1a_fixed_order_and_unchanged_source(tmp_path):
    import hashlib
    from PIL import Image
    source = tmp_path / "input.png"
    Image.new("RGB", (3, 3), (20, 20, 20)).save(source)
    before = hashlib.sha256(source.read_bytes()).digest()
    add = step("brightness", offset=10)
    invert = step("invert")
    with Image.open(source) as image:
        for steps, value in [([add, invert],225), ([invert, add],245), ([add, step("invert",False)],30)]:
            result = enh.apply_recipe(image, recipe(*steps))
            assert result.tobytes() == bytes([value]*27)
            assert image.tobytes() == bytes([20]*27)
        assert enh.apply_recipe(image, recipe()) is image
    assert hashlib.sha256(source.read_bytes()).digest() == before


@pytest.mark.parametrize("op,params,center,expected", [
    ("brightness", {"offset": 40}, (9,234,255), (49,255,255)),
    ("brightness", {"offset": -40}, (9,234,255), (0,194,215)),
    ("invert", {}, (9,234,255), (246,21,0)),
    ("gamma", {"gamma": 2}, (0,128,255), (0,64,255)),
    ("contrast", {"factor": 2}, (130,130,130), (228,228,228)),
    ("sharpness", {"factor": 0}, (130,130,130), (62,62,62)),
    ("saturation", {"factor": 0}, (255,0,0), (76,76,76)),
])
def test_rgb_operation(op, params, center, expected):
    from PIL import Image
    image = Image.new("RGB",(3,3),(20,20,20))
    image.putpixel((1,1),center)
    original = image.tobytes()
    result = enh.apply_recipe(image, recipe(step(op,**params)))
    assert result.size == image.size and result.mode == "RGB"
    assert result.getpixel((1,1)) == expected
    assert image.tobytes() == original


def test_fixed_grayscale_equalize_blur_and_edges():
    from PIL import Image
    impulse = Image.new("L",(5,5))
    impulse.putpixel((2,2),255)
    levels = Image.new("RGB",(768,1))
    levels.putdata([(v,v,v) for v in [10,30,100] for _ in range(256)])
    for op, source, expected in [
        ("grayscale", Image.new("RGB",(1,1),"red"), [76]),
        ("equalize", levels, [v for v in [0,128,255] for _ in range(256)]),
        ("gaussian", impulse, [0,4,6,4,0,3,14,24,14,3,6,24,42,24,6,3,14,24,14,3,0,4,6,4,0]),
        ("edges", impulse, [0]*12 + [255] + [0]*12),
    ]:
        source_bytes = source.tobytes()
        output = enh.apply_recipe(source, recipe(step(op)))
        assert output.size == source.size and output.mode == "RGB"
        assert output.tobytes() == bytes(v for v in expected for _ in range(3))
        assert source.tobytes() == source_bytes


def test_clahe_absence_is_actionable(monkeypatch):
    import sys
    from PIL import Image
    monkeypatch.setitem(sys.modules, "cv2", None)
    assert not enh.clahe_available()
    image = Image.new("RGB",(16,16))
    with pytest.raises(enh.RecipeError, match="第 2 步.*OpenCV.*重試"):
        enh.apply_recipe(image, recipe(step("invert"), step("clahe")))
    assert enh.apply_recipe(image, recipe(step("clahe", False))) is image


def test_clahe_real_lab_backend_when_installed():
    from PIL import Image
    if not enh.clahe_available():
        with pytest.raises(enh.RecipeError, match="OpenCV"):
            enh.apply_recipe(Image.new("RGB",(32,32)),recipe(step("clahe")))
        return
    import cv2
    import numpy as np
    data = np.arange(96*64*3,dtype=np.uint8).reshape(64,96,3)
    source = Image.fromarray(data)
    lab = cv2.cvtColor(data,cv2.COLOR_RGB2LAB)
    lab[:,:,0] = cv2.createCLAHE(clipLimit=3.5,tileGridSize=(8,8)).apply(lab[:,:,0])
    expected = cv2.cvtColor(lab,cv2.COLOR_LAB2RGB)
    output = enh.apply_recipe(source,recipe(step("clahe",clip_limit=3.5)))
    assert output.mode == "RGB" and output.size == (96,64)
    assert output.tobytes() == expected.tobytes() != source.tobytes()


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    from PIL import Image
    from annotation_web.service import AnnotationService
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path/"state"))
    service = AnnotationService(tmp_path/"state")
    folders = []
    for name in ("one", "two"):
        folder = tmp_path / name
        folder.mkdir()
        for filename in ("a.png", "b.png"):
            Image.new("RGB",(12,8),(20,20,20)).save(folder/filename)
        folders.append(folder)
    manifest = service.create_dataset({"folder_path":str(folders[0])})["manifest_id"]
    return service, manifest, folders


@pytest.fixture
def api(workspace, tmp_path):
    from http.client import HTTPConnection
    from http.server import ThreadingHTTPServer
    import threading
    import json
    from annotation_web.server import make_handler
    service, manifest, _ = workspace
    handler = make_handler(service, "testing", tmp_path, set())
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever,kwargs={"poll_interval":0.02},daemon=True)
        thread.start()
        def call(payload=None, *, route="enhancements", expected=200, token="testing", dataset=manifest):
            conn = HTTPConnection(*server.server_address,timeout=4)
            try:
                conn.request("GET" if payload is None else "POST",f"/api/manifests/{dataset}/{route}",
                             None if payload is None else json.dumps(payload),
                             {"Content-Type":"application/json","X-Annotation-Token":token})
                response = conn.getresponse()
                data = response.read()
                assert response.status == expected, (response.status,data[:180])
                assert str(tmp_path).encode() not in data
                return data if response.getheader("Content-Type") == "image/png" else json.loads(data)
            finally:
                conn.close()
        try:
            yield call
        finally:
            server.shutdown()
            thread.join(2)


def test_enh_2b_2c_persists_by_folder_and_matches_version(workspace, api):
    from annotation_web.service import AnnotationService
    service, manifest, folders = workspace
    doc = recipe(step("brightness",offset=10),step("invert",False))
    api(expected=401, token="")
    assert api()["recipes"] == []
    first = api({"recipe":doc})
    assert first["version"] == 1 and first["recipe_digest"] == enh.recipe_digest(doc)
    assert api()["display_recipe_id"] == first["recipe_id"]
    change = {"recipe_id":first["recipe_id"],"version":1,"recipe":recipe(step("invert"))}
    second = api(change)
    assert second["version"] == 2
    api(change,expected=409)
    api({**change,"version":True},expected=400)
    api({"recipe":doc,"permits":["forbidden"]},expected=400)
    saved_as = api({"recipe":doc})
    assert saved_as["recipe_id"] != first["recipe_id"]
    api({"display_recipe_id":second["recipe_id"]})
    fresh = AnnotationService(service.data_dir)
    other = fresh.create_dataset({"folder_path":str(folders[1])})["manifest_id"]
    assert fresh.enhancements(other)["recipes"] == []
    reopened = fresh.create_dataset({"folder_path":str(folders[0])})["manifest_id"]
    assert reopened != manifest
    state = fresh.enhancements(reopened)
    assert state["recipes"] == [second,saved_as] and state["display_recipe_id"] == first["recipe_id"]
    assert state["recipes"][1]["recipe"] == doc
    assert api({"display_recipe_id":None})["display_recipe_id"] is None
    store = service._enhancements_path(manifest).read_text()
    assert str(folders[0]) not in store and "permits" not in store
    assert sorted(p.name for p in folders[0].iterdir()) == ["a.png","b.png"]


def test_enh_2b_failed_replace_preserves_old_file(workspace,monkeypatch):
    from annotation_web.service import ServiceError
    service,manifest,_ = workspace
    service.save_enhancement(manifest,{"recipe":recipe(step("invert"))})
    path = service._enhancements_path(manifest)
    before = path.read_bytes()
    def fail(*args):
        raise OSError("simulated full device")
    monkeypatch.setattr("annotation_web.service.os.replace", fail)
    with pytest.raises(ServiceError):
        service.save_enhancement(manifest,{"recipe":recipe(step("grayscale"))})
    assert path.read_bytes()==before and not list(path.parent.glob("*.tmp"))


def test_enh_2c_two_services_cannot_both_replace_the_same_version(workspace):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from annotation_web.service import AnnotationService, ServiceError
    service,manifest,_ = workspace
    other = AnnotationService(service.data_dir)
    initial = service.save_enhancement(manifest,{"recipe":recipe(step("invert"))})
    sync = threading.Barrier(2)
    def change(client,op):
        sync.wait(timeout=5)
        try:
            return client.save_enhancement(manifest,{"recipe":recipe(step(op)),
                "recipe_id":initial["recipe_id"],"version":1})["version"]
        except ServiceError as exc:
            return exc.status
    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(change,service,"edges"),pool.submit(change,other,"grayscale")]
        assert sorted(f.result(timeout=5) for f in futures) == [2,409]
    assert service.enhancements(manifest)["recipes"][0]["version"] == 2


def test_enh_2b_preview_revision_permissions_eviction_and_expiry(workspace,api,monkeypatch):
    import io
    from PIL import Image
    from annotation_web import service as svc
    service,manifest,folders=workspace
    a,b = [row["item_id"] for row in service.workspace(manifest)["items"]]
    revision = service.item_detail(manifest,a)["image_revision"]
    route = f"items/{a}/enhancements/"
    body = {"image_revision":revision,"recipe":recipe(step("brightness",offset=10)),"sequence":1,"permits":{}}
    api({**body,"image_revision":"f"*64},route=route+"preview",expected=409)
    api({**body,"path":"foo"},route=route+"preview",expected=400)
    api(body,route=route+"preview",expected=401, token="")
    records = [api({**body,"sequence":i},route=route+"preview") for i in range(4)]
    current = records[-1]
    key = current["preview_id"]
    assert current["sequence"]==3 and current["image_revision"]==revision
    assert current["recipe_digest"]==enh.recipe_digest(body["recipe"])
    api(route=route+records[0]["preview_id"],expected=404)
    for row in records[1:]:
        with Image.open(io.BytesIO(api(route=route+row["preview_id"]))) as result:
            assert result.size==(12,8) and result.getpixel((1,1))==(30,30,30)
    api(route=f"items/{b}/enhancements/{key}",expected=404)
    api(route=route+key,expected=401,token="bad")
    service.folder_grant_resolver = lambda grant: {}
    api(route=route+key,expected=403)
    api(body,route=route+"preview",expected=403)
    service.folder_grant_resolver = None
    now = svc.time.monotonic()
    with monkeypatch.context() as m:
        m.setattr(svc,"_preview_clock",lambda:now+901)
        api(route=route+key,expected=404)
    key=api(body,route=route+"preview")["preview_id"]
    Image.new("RGB",(12,8),"blue").save(folders[0]/"a.png")
    api(route=route+key,expected=409)


def test_enh_2b_scopes_preview_to_one_handler_and_reports_non_rgb8(workspace):
    from PIL import Image
    from annotation_web.service import EnhancementPreviews, ServiceError
    service, manifest, folders = workspace
    a=service.workspace(manifest)["items"][0]["item_id"]
    Image.new("I;16",(12,8),1000).save(folders[0]/"a.png")
    revision=service.item_detail(manifest,a)["image_revision"]
    first,second=EnhancementPreviews(service),EnhancementPreviews(service)
    row=first.create(manifest,a,{"image_revision":revision,"recipe":recipe(step("invert")),"sequence":4})
    assert row["converted_to_rgb8"]
    assert first.read(manifest,a,row["preview_id"]).startswith(b"\x89PNG")
    with pytest.raises(ServiceError) as error:
        second.read(manifest,a,row["preview_id"])
    assert error.value.status==404


def python_step(service, session, replace=None):
    import io
    from pathlib import Path
    code = (Path(__file__).parents[1]/"web/src/samples/enhance_v1.py").read_text()
    if replace:
        code = code.split("    return image.point")[0] + "    " + replace + "\n"
    source = code.encode()
    ref = service.store_python_script("chosen.py",io.BytesIO(source).read,len(source))["script_ref"]
    entry = service.register_extension({"script_ref":ref})
    keys = {k:entry[k] for k in ("extension_id","digest")}
    token = service.extensions.authorize(dict(keys,trust_local_script=True),session)["permit_id"]
    return dict(step("python"),**keys), {entry["extension_id"]:token}


@pytest.mark.parametrize("code,message", [
    (None,None),("return image.resize((2, 3))","尺寸"),("raise RuntimeError('private')","外掛")])
def test_enh_1b_python_step(workspace,tmp_path,monkeypatch,code,message):
    import io
    import tempfile
    from dataclasses import replace
    from PIL import Image
    from annotation_web.service import EnhancementPreviews, ServiceError
    service, manifest, folders = workspace
    session=object()
    py,permits=python_step(service,session,code)
    doc=recipe(step("brightness",offset=3),py,step("invert"))
    a=service.workspace(manifest)["items"][0]["item_id"]
    before=(folders[0]/"a.png").read_bytes()
    revision=service.item_detail(manifest,a)["image_revision"]
    body=dict(recipe=doc,permits=permits,sequence=1,image_revision=revision)
    previews=EnhancementPreviews(service,session)
    monkeypatch.setattr(tempfile,"tempdir",str(tmp_path))
    with pytest.raises(ServiceError,match="第 2 步.*授權"):
        EnhancementPreviews(service,object()).create(manifest,a,body)
    if message:
        with pytest.raises(ServiceError,match=f"第 2 步.*{message}"):
            previews.create(manifest,a,body)
        assert not previews._cache
    else:
        row=previews.create(manifest,a,body)
        with Image.open(io.BytesIO(previews.read(manifest,a,row["preview_id"]))) as im:
            assert im.size==(12,8) and im.getpixel((0,0))==(222,)*3
        saved=service.save_enhancement(manifest,{"recipe":doc})
        assert saved["recipe"]["steps"][1]["params"]=={"offset":10}
        token=next(iter(permits.values()))
        assert saved["recipe_digest"]==row["recipe_digest"] and token not in str(saved)
        service.extensions.permits[token]=replace(service.extensions.permits[token],expires=0)
        with pytest.raises(ServiceError,match="第 2 步.*授權"):
            previews.create(manifest,a,body)
        for patch in [dict(path="bad"),dict(permit_id=token),dict(params={"offset":51}),dict(digest="f"*64)]:
            with pytest.raises(ServiceError,match="第 1 步"):
                service.save_enhancement(manifest,{"recipe":recipe(dict(py,**patch))})
    assert not list(tmp_path.glob("annotation-extension-*"))
    assert before==(folders[0]/"a.png").read_bytes()


def test_enh_3ab_model_pixels_pinned_and_original(workspace,tmp_path,monkeypatch):
    import tempfile
    from annotation_web.service import ServiceError
    service, manifest, folders=workspace
    item=service.workspace(manifest)["items"][0]["item_id"]
    script=tmp_path/"read.py"
    log=tmp_path/"pixels"
    script.write_text(f"""
from PIL import Image
import json, sys
with Image.open(sys.argv[-1]) as im:
    value=im.getpixel((0,0))[0]
with open({str(log)!r},"a") as f: print(value,file=f)
print(json.dumps(dict(predictions=[dict(label="gray",score=.8,points=[[1,2],[4,5]])])))
""")
    monkeypatch.setattr(tempfile,"tempdir",str(tmp_path))
    source=folders[0]
    (source/"a.json").write_text('{"shapes":[]}')
    before={p.name:p.read_bytes() for p in source.iterdir()}
    request=dict(provider="python",script_path=str(script),trust_local_script=True,item_ids=[item],existing="append")
    def save(*steps):
        row=service.save_enhancement(manifest,{"recipe":recipe(*steps)})
        return {k:row[k] for k in ("recipe_id","version","recipe_digest")}
    ref=save(step("brightness",offset=10))
    for i,digest in enumerate([None,ref["recipe_digest"],ref["recipe_digest"]]):
        if i==1:
            request["inference_recipe"]=ref
        if i==2:
            save(step("invert"))
        row=service.preview_model(manifest,request)
        assert row["items"][0]["status"]=="ready",row
        assert row["recipe_digest"]==digest==service.prediction_detail(manifest,row["run_id"],item)["recipe_digest"]
    for patch in [dict(version=True),dict(version=2),dict(recipe_id="gone"),dict(recipe_digest="c"*64)]:
        with pytest.raises(ServiceError,match="配方"):
            service.preview_model(manifest,dict(request,inference_recipe=dict(ref,**patch)))
    py,_=python_step(service,None)
    row=service.preview_model(manifest,dict(request,inference_recipe=save(py)))
    assert row["items"][0]["status"]=="error" and "授權" in row["items"][0]["message"]
    assert log.read_text().split()==["20","30","30"]
    assert before=={p.name:p.read_bytes() for p in source.iterdir()}
    assert not list(tmp_path.glob("annotation-inference-*"))


def test_ai3c_real_prediction_extension_parameters_and_recipe(workspace):
    import io
    from annotation_web.service import ServiceError
    service,manifest,_=workspace
    item=service.workspace(manifest)["items"][0]["item_id"]
    session=object()
    py,permits=python_step(service,session)
    row=service.save_enhancement(manifest,{"recipe":recipe(py)})
    ref={k:row[k] for k in ("recipe_id","version","recipe_digest")}
    code=b"""
PLUGIN={"api_version":1,"id":"test.observe","name":"Probe","kind":"predict","version":"1",
 "task":"detection","parameters":{"offset":{"type":"integer","min":0,"max":10,"step":1,"default":1}}}
def predict(image,offset):
    return dict(predictions=[dict(label=str(image.getpixel((0,0))[0]+offset),score=.9,points=[[1,2],[4,5]])],
                all_classes=True,postprocess_matches=True,candidate_floor=0,coverage="complete")
"""
    script=service.store_python_script("test.py",io.BytesIO(code).read,len(code))["script_ref"]
    entry=service.register_extension({"script_ref":script})
    auth={k:entry[k] for k in ("extension_id","digest")}
    permit=service.extensions.authorize(dict(auth,trust_local_script=True),session)
    request=dict(auth,**permit,provider="extension",item_ids=[item],inference_recipe=ref,permits=permits,params={"offset":7})
    preview=service.preview_model(manifest,request,session=session)
    assert preview["labels"]==["37"] and preview["recipe_digest"]==ref["recipe_digest"]
    history=service.prediction_detail(manifest,preview["run_id"],item)
    assert history["coverage"]=="complete" and history["model_digest"]==entry["digest"]
    assert history["recipe_digest"]==ref["recipe_digest"] and permit["permit_id"] not in str(history)
    for patch,status in [({"permit_id":None},403),({"digest":"f"*64},409),({"params":{"offset":11}},400),
                         ({"task":"classification"},400),({"inference_recipe":dict(ref,version=2)},409)]:
        with pytest.raises(ServiceError) as err:
            service.preview_model(manifest,dict(request,**patch),session=session)
        assert err.value.status==status
    service.extensions.revoke(permit,session)
    with pytest.raises(ServiceError,match="授權"):
        service.preview_model(manifest,request,session=session)
    assert len(service.prediction_summary(manifest)["runs"])==1
