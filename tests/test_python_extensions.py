from __future__ import annotations

import pytest

from annotation_web.extensions import read_manifest

BRIGHT = dict(api_version=1,id="demo.bright",version="1.0",name="亮度",kind="enhance",
              parameters={"offset":dict(type="integer",min=-50,max=50,step=1,default=10)})


def plugin(manifest=BRIGHT, code="def enhance(image,offset=10): return image", prefix=""):
    return f"{prefix}\nPLUGIN = {manifest!r}\n{code}\n".encode()


def test_manifest_reads_literal_without_loading_module(tmp_path):
    marker=tmp_path/"executed"
    prefix=f"open({str(marker)!r},'w').close()\nimport missing_dependency"
    assert read_manifest(plugin(prefix=prefix)) == BRIGHT
    assert not marker.exists()


@pytest.mark.parametrize("source", [
    b"PLUGIN = dict(api_version=1)", b"import x as PLUGIN", b"PLUGIN = {'id':'a','id':'b'}",
    plugin(prefix="PLUGIN={}"), plugin(dict(BRIGHT,api_version=True)), plugin(dict(BRIGHT,api_version=2)),
    plugin(dict(BRIGHT,id=".a")), plugin(dict(BRIGHT,kind="predict")),plugin(dict(BRIGHT,extra="no")),
    plugin(code="async def enhance(image,offset): pass"),plugin(code="def enhance(image): pass"),
    plugin(code="def enhance(image,offset,extra): pass"),plugin(code="def enhance(image,offset,/): pass"),
    plugin(code="def enhance(image,offset): pass\ndef enhance(image,offset): pass"),
    plugin(code="if True:\n def enhance(image,offset): pass"),plugin(code="enhance = lambda image: image"),
    plugin(code="def enhance(image,offset): pass\nPLUGIN['kind']='predict'"),b"\xff",
])
def test_invalid_declaration_never_runs(tmp_path,source):
    marker=tmp_path/"bad"
    with pytest.raises(ValueError):
        read_manifest(f"open({str(marker)!r},'w').close()\n".encode()+source)
    assert not marker.exists()


PARAMS={**BRIGHT["parameters"],"flag":dict(type="boolean",default=False),
        "scale":dict(type="number",min=0,max=1,step=.1,default=.3),
        "color":dict(type="enum",choices=["red","green"],default="green")}


def test_extension_parameter_defaults_and_steps():
    from annotation_web.extensions import validate_params
    spec=read_manifest(plugin(dict(BRIGHT,parameters=PARAMS),"def enhance(image, **params): pass"))
    assert validate_params(spec,{})==dict(offset=10,flag=False,scale=.3,color="green")
    assert validate_params(spec,dict(offset=-50,color="red",scale=.7))==dict(offset=-50,color="red",scale=.7,flag=False)
    for invalid in (dict(offset=True),dict(offset=-51),dict(flag=0),dict(scale=False),dict(scale=.35),
                    dict(scale=1.1),dict(scale=float("nan")),dict(scale=float("inf")),dict(scale="0.3"),
                    dict(color="blue"),dict(foo=True),[],None):
        with pytest.raises(ValueError):
            validate_params(spec,invalid)


@pytest.mark.parametrize("bad",[
    dict(type="enum",choices=["a","a"],default="a"),dict(type="enum",choices=[],default="x"),
    dict(type="enum",choices=[1],default=1),dict(type="integer",default=1),dict(type="string",default="x"),
    dict(type="boolean",default=1),dict(type="boolean",default=False,extra=False),dict(type="boolean"),
    dict(PARAMS["offset"],default=True),dict(PARAMS["offset"],min=-50.0),dict(PARAMS["scale"],step=0),
    dict(PARAMS["scale"],min=3),dict(PARAMS["scale"],default=.35),dict(PARAMS["scale"],step=-.1),
])
def test_invalid_parameter_declaration(bad):
    with pytest.raises(ValueError):
        read_manifest(plugin(dict(BRIGHT,parameters={"offset":bad})))


@pytest.fixture
def registered_env(tmp_path,monkeypatch):
    from annotation_web.service import AnnotationService
    root=tmp_path/"plugins"
    root.mkdir()
    app=tmp_path/"app"
    monkeypatch.setenv("APP_DATA_DIR",str(app))
    grants={"approved":{"path":str(root.resolve())}}
    service=AnnotationService(app,folder_grant_resolver=grants.get)
    return service,root,grants


def upload(service,source):
    import io
    return service.store_python_script("chosen.py",io.BytesIO(source).read,len(source))["script_ref"]


def test_discover_lists_without_copy_and_checks_authorization(registered_env,monkeypatch):
    from annotation_web.service import ServiceError
    from annotation_web import extensions
    service,root,grants=registered_env
    (root/"sub").mkdir()
    (root/"sub/deep.py").write_bytes(plugin())
    (root/"test.py").write_bytes(plugin())
    (root/"shortcut.py").symlink_to(root/"test.py")
    (root/"note.txt").write_bytes(plugin())
    grant={"folder_grant_id":"approved"}
    with pytest.raises(ServiceError):
        service.discover_extensions({"folder_path":str(root)})
    now=100
    monkeypatch.setattr(extensions.time,"monotonic",lambda:now)
    rows=service.discover_extensions(grant)["sources"]
    assert [r["name"] for r in rows]==["test.py"]
    assert str(root) not in str(rows) and not service._managed_python_directory().exists()
    body={"source_id":rows[0]["source_id"]}
    saved=grants.pop("approved")
    with pytest.raises(ServiceError):
        service.register_extension(body)
    grants["approved"]=saved
    now+=1000
    with pytest.raises(ServiceError):
        service.register_extension(body)
    body["source_id"]=service.discover_extensions(grant)["sources"][0]["source_id"]
    (root/"test.py").unlink()
    (root/"test.py").symlink_to(root/"sub/deep.py")
    with pytest.raises(ServiceError):
        service.register_extension(body)
    assert not service._managed_python_directory().exists()


def test_register_source_and_script_version_checks(registered_env):
    import hashlib
    from annotation_web.service import ServiceError
    service,root,_=registered_env
    source=plugin()
    (root/"bright.py").write_bytes(source)
    entry=service.discover_extensions({"folder_grant_id":"approved"})["sources"][0]
    result=service.register_extension({"source_id":entry["source_id"]})
    assert result["manifest"]==BRIGHT and result["digest"]==hashlib.sha256(source).hexdigest()
    assert result["extension_id"]==BRIGHT["id"] and str(root) not in str(result)
    ref=upload(service,source)
    assert service.register_extension({"script_ref":ref})==result
    for invalid in ({"script_ref":str(root/"bright.py")},{"script_ref":ref,"source_id":"bad"},
                    {"script_ref":ref,"python_path":"python -c pass"},{}):
        with pytest.raises(ServiceError):
            service.register_extension(invalid)
    different=upload(service,plugin(dict(BRIGHT,version="2.0")))
    with pytest.raises(ServiceError) as conflict:
        service.register_extension({"script_ref":different})
    assert conflict.value.status==409
    assert service.register_extension({"script_ref":ref})==result
    changed=service.register_extension({"script_ref":different,"confirm_update":True})
    assert changed["digest"]!=result["digest"]
    assert (root/"bright.py").read_bytes()==source


@pytest.fixture
def endpoint(tmp_path):
    from contextlib import ExitStack
    import json
    import http.client
    from http.server import ThreadingHTTPServer
    import threading
    from annotation_web.server import make_handler
    with ExitStack() as stack:
        def create(service):
            origin="http://127.0.0.1:5173"
            server=stack.enter_context(ThreadingHTTPServer(("127.0.0.1",0),
                    make_handler(service,"test",tmp_path,{origin})))
            thread=threading.Thread(target=lambda:server.serve_forever(poll_interval=.01),daemon=True)
            thread.start()
            stack.callback(thread.join,2)
            stack.callback(server.shutdown)
            def call(path="",body=None,token="test"):
                client=http.client.HTTPConnection("127.0.0.1",server.server_port,timeout=10)
                try:
                    route=path if path.startswith("/") else "/api/extensions"+("/"+path if path else "")
                    client.request("GET" if body is None else "POST",route,
                                   json.dumps(body) if body is not None else None,
                                   {"X-Annotation-Token":token,"Origin":origin,"Content-Type":"application/json"})
                    reply=client.getresponse()
                    data=reply.read()
                    return reply.status,data if reply.getheader("Content-Type","").startswith("image/") else json.loads(data)
                finally:
                    client.close()
            return call
        yield create


def test_static_extension_http_restart_remove(registered_env,endpoint):
    from annotation_web.service import AnnotationService
    service,root,_=registered_env
    marker=root/"executed"
    code=plugin(prefix=f"open({str(marker)!r},'w').close()")
    original=root/"bright.py"
    original.write_bytes(code)
    call=endpoint(service)
    for path in ("","discover","register","remove"):
        assert call(path,{} if path else None,token="")[0]==401
    status,rows=call("discover",{"folder_grant_id":"approved"})
    assert status==200
    request={"source_id":rows["sources"][0]["source_id"]}
    assert endpoint(service)("register",request)[0]==403
    status,entry=call("register",request)
    assert status==200 and set(entry)=={"extension_id","manifest","digest","environment_label"}
    assert str(root.parent) not in str(entry)
    again=endpoint(AnnotationService(service.data_dir))
    assert again()==(200,{"extensions":[entry]})
    assert again("remove",{"extension_id":entry["extension_id"],"digest":entry["digest"]})[0]==200
    assert call()==(200,{"extensions":[]})
    assert original.read_bytes()==code and not marker.exists()


def test_permit_bound_to_script_environment_and_session(registered_env,monkeypatch):
    import sys
    from annotation_web import extensions
    from annotation_web.service import AnnotationService
    service,root,_=registered_env
    reg=service.extensions
    ref=upload(service,plugin())
    entry=service.register_extension({"script_ref":ref})
    auth=dict(extension_id=entry["extension_id"],digest=entry["digest"],trust_local_script=True)
    session=object()
    now=10
    monkeypatch.setattr(extensions.time,"monotonic",lambda:now)
    def authorize(registry=reg):
        return {**auth,**registry.authorize(auth,session)}
    def denied(body,code=403,registry=reg,scope=session):
        with pytest.raises(extensions.ExtensionError) as exc:
            registry.resolve(body,scope)
        assert exc.value.status==code
    denied(auth)
    granted=authorize()
    assert reg.resolve(granted,session).source==plugin()
    denied(granted,scope=object())
    denied(granted,registry=AnnotationService(service.data_dir).extensions)
    denied(dict(granted,digest="f"*64),409)
    now+=901
    denied(granted)
    granted=authorize()
    path=service._managed_python_directory()/(entry["digest"]+".py")
    path.write_bytes(b"changed")
    denied(granted,409)
    path.write_bytes(plugin())
    old=authorize()
    other=root/"python3"
    other.symlink_to(sys.executable)
    service.register_extension(dict(script_ref=ref,python_path=str(other),confirm_update=True))
    denied(old)
    new=authorize()
    assert reg.resolve(new,session).interpreter==str(other)
    other.unlink()
    other.symlink_to(sys.executable)
    denied(new,409)
    updated=authorize()
    reg.revoke(updated,session)
    denied(updated)
    granted=authorize()
    reg.remove(auth)
    service.register_extension(dict(script_ref=ref,python_path=str(other)))
    denied(granted)


def test_authorization_http_is_explicit_and_revocable(registered_env,endpoint):
    service,_,_=registered_env
    entry=service.register_extension({"script_ref":upload(service,plugin())})
    call=endpoint(service)
    auth=dict(extension_id=entry["extension_id"],digest=entry["digest"])
    assert call("authorize",auth,token="")[0]==401
    assert call("authorize",auth)[0]==403
    auth["trust_local_script"]=True
    status,grant=call("authorize",auth)
    assert status==200 and grant["permit_id"] not in str(call())
    assert endpoint(service)("revoke",grant)[0]==403
    assert call("revoke",grant)[0]==200
    assert call("revoke",grant)[0]==403


def trusted_source(service,code,session=None):
    entry=service.register_extension(dict(script_ref=upload(service,code),confirm_update=True))
    auth=dict(extension_id=entry["extension_id"],digest=entry["digest"],trust_local_script=True)
    return dict(auth,**service.extensions.authorize(auth,session))


@pytest.mark.parametrize("prefix,reason",[
    ("import missing_extension_dependency","missing_extension_dependency"),
    ("import time; time.sleep(1)","逾時"),
    ("print('x'*530000)","stdout"),
    ("import sys; print('x'*530000,file=sys.stderr)","stderr"),
    ("raise RuntimeError('/private/secret')","失敗"),
    ("import time; time.sleep(2)","取消"),
])
def test_isolated_worker_failure_cleanup_and_retry(registered_env,monkeypatch,prefix,reason):
    from annotation_web.extension_runner import run_worker
    import tempfile
    import threading
    from PIL import Image
    service,root,_=registered_env
    jobs=root/"jobs"
    jobs.mkdir()
    monkeypatch.setattr(tempfile,"tempdir",str(jobs))
    monkeypatch.setenv("NATIVEAPP_TOKEN","secret")
    monkeypatch.setenv("OPENAI_API_KEY","secret")
    image=Image.new("RGB",(32,24),(12,34,56))
    original=image.tobytes()
    source=service.extensions.resolve(trusted_source(service,plugin(prefix=prefix)),None)
    cancel=threading.Event()
    if reason=="取消":
        threading.Timer(.08,cancel.set).start()
    with pytest.raises(ValueError,match=reason) as err:
        run_worker(source,image,{"offset":3},timeout=.15 if reason=="逾時" else 5,cancel=cancel)
    assert "/private" not in str(err.value) and not list(jobs.iterdir())
    good=plugin(prefix="""import os
assert not {'NATIVEAPP_TOKEN','OPENAI_API_KEY'} & os.environ.keys()""",
                code="def enhance(image,offset): return image.point(lambda v:v+offset)")
    data=run_worker(service.extensions.resolve(trusted_source(service,good),None),image,{"offset":3})
    assert data.startswith(b"\x89PNG") and not list(jobs.iterdir())
    assert original==image.tobytes()


def test_worker_refuses_oversized_json_or_redirected_result(registered_env):
    from annotation_web.extension_runner import run_worker
    from PIL import Image
    service,root,_=registered_env
    outside=root/"existing"
    outside.write_text("original")
    manifest=dict(BRIGHT,kind="inspect",parameters={})
    for prefix,code in [("", "return {'issues':['x'*4200000]}"),
                        (f"import os;os.symlink({str(outside)!r},'result.json')","return {}")]:
        source=plugin(manifest,"def inspect(image,annotation): "+code,prefix)
        checked=service.extensions.resolve(trusted_source(service,source),None)
        with pytest.raises(ValueError):
            run_worker(checked,Image.new("RGB",(32,24)),{},annotation={"shapes":[]})
    assert outside.read_text()=="original"


@pytest.mark.parametrize("mode",["L","RGB"])
def test_execute_extension_validates_image_and_saved_annotation_copy(registered_env,mode):
    from annotation_web.extensions import execute
    from PIL import Image
    service,_,_=registered_env
    source=plugin(code=f"def enhance(image,offset): return image.convert('{mode}')")
    auth=trusted_source(service,source)
    image=Image.new("RGB",(32,24),(34,34,34))
    result=execute(service.extensions,auth,None,image,{})
    assert result.mode=="RGB" and result.size==image.size and result.tobytes()==image.tobytes()
    spec=dict(BRIGHT,parameters={},kind="inspect")
    source=plugin(spec,"""def inspect(image,annotation):
    assert image.mode=='RGB' and image.size==(32,24)
    assert annotation['imagePath']=='file.png' and not annotation.get('imageData')
    annotation['shapes'].clear()
    return {'issues':[dict(code='tiny',severity='warning',message='框太小',shape_index=0)]}""")
    auth=trusted_source(service,source)
    saved=dict(imagePath="/private/file.png",imageData="original",shapes=[{}])
    assert execute(service.extensions,auth,None,image,{},annotation=saved)["issues"][0]["shape_index"]==0
    assert saved["shapes"]==[{}] and saved["imageData"]=="original"


@pytest.mark.parametrize("task,value,field",[
    ("detection",dict(predictions=[dict(label="bad",score=1.2,points=[[0,0],[5,5]])]),"predictions"),
    ("classification",dict(predictions=[]),"classification"),
    ("detection",dict(classification=None),"predictions"),
    ("classification",dict(classification=dict(label="x",score=-.1)),"classification"),
    ("inspect",dict(issues=[dict(code="x",severity="warning",message="ok",shape_index=1)]),"shape_index"),
    ("inspect",dict(issues=[dict(code="x",severity="info",message="")]),"message"),
    ("inspect",dict(issues=[dict(code="x",severity="high",message="a")]),"severity"),
    ("inspect",dict(issues=[{}]*501),"issues"),
    ("enhance",None,"尺寸"),
])
def test_extension_outputs_fail_as_one(registered_env,task,value,field):
    from annotation_web.extensions import execute
    from PIL import Image
    service,_,_=registered_env
    spec=dict(BRIGHT,parameters={},kind=task if task in ("inspect","enhance") else "predict")
    if spec["kind"]=="predict":
        spec["task"]=task
    args="image,annotation" if task=="inspect" else "image"
    result="image.resize((2,2))" if task=="enhance" else repr(value)
    auth=trusted_source(service,plugin(spec,f"def {spec['kind']}({args}): return {result}"))
    with pytest.raises(ValueError,match=field):
        execute(service.extensions,auth,None,Image.new("RGB",(32,24)),{},annotation={"shapes":[{}]})


def test_preview_requires_current_authorized_image_and_is_never_applicable(tmp_path,monkeypatch,endpoint):
    import io
    from PIL import Image
    from annotation_web import service as module
    from annotation_web.service import AnnotationService
    root=tmp_path/"images"
    root.mkdir()
    for name in ("a.png","b.png"):
        Image.new("RGB",(32,24),(10,12,14)).save(root/name)
    monkeypatch.setenv("APP_DATA_DIR",str(tmp_path/"data"))
    service=AnnotationService(tmp_path/"data")
    mid=service.create_dataset({"folder_path":str(root)})["manifest_id"]
    a,b=[r["item_id"] for r in service.workspace(mid,{})["items"]]
    revision=service.item_detail(mid,a)["revision"]
    call=endpoint(service)
    entry=call("register",{"script_ref":upload(service,plugin(code="def enhance(image,offset): return image.point(lambda x:x+offset)"))})[1]
    auth=dict(extension_id=entry["extension_id"],digest=entry["digest"])
    grant=call("authorize",dict(auth,trust_local_script=True))[1]
    body=dict(auth,**grant,params={},revision=revision)
    base=f"/api/manifests/{mid}/items/{a}/extensions/"
    raw={p:p.read_bytes() for p in root.iterdir()}
    for change,status in [(dict(path="other.png"),400),(dict(permit_id="bad"),403),(dict(revision="old"),409)]:
        assert call(base+"preview",dict(body,**change))[0]==status
    assert call(base.replace(a,b)+"preview",body)[0]==409
    status,reply=call(base+"preview",body)
    assert status==200 and reply["revision"]==revision and reply["kind"]=="enhance"
    key=reply["result"]["preview_id"]
    assert call(base+key,token="")[0]==401
    assert call(base.replace(a,b)+key)[0]==404
    assert endpoint(service)(base+key)[0]==404
    assert Image.open(io.BytesIO(call(base+key)[1])).getpixel((0,0))==(20,22,24)
    assert call(f"/api/manifests/{mid}/prelabel/apply",dict(preview_id=key))[0]==409
    assert call(base+key+"/close",{})[0]==200
    assert call(base+key)[0]==404
    key=call(base+"preview",body)[1]["result"]["preview_id"]
    assert {p:p.read_bytes() for p in root.iterdir()}==raw
    now=module._preview_clock()
    monkeypatch.setattr(module,"_preview_clock",lambda:now+901)
    assert call(base+key)[0]==404
    (root/"a.json").write_text('{"shapes":[]}')
    assert call(base+"preview",body)[0]==409
