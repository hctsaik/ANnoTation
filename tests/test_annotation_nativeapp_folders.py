import json
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.error import HTTPError

from PIL import Image
import pytest

from annotation_web.nativeapp_folders import managed_resolver
from annotation_web.server import make_handler
from annotation_web.service import AnnotationService


def test_managed_folder_grants_import_and_export_with_backend_only_paths(tmp_path, monkeypatch):
    source = (tmp_path / "private-input").resolve()
    output = (tmp_path / "private-output").resolve()
    source.mkdir()
    output.mkdir()
    image = source / "panel.png"
    Image.new("RGB", (30, 24)).save(image)
    original = image.read_bytes()
    grants = {"hostgrant_source": source, "hostgrant_output": output}

    def resolve(grant_id):
        if grant_id not in grants:
            raise HTTPError("http://localhost/host/grants/resolve", 403, "/private/sensitive-detail", {}, None)
        return {"path": str(grants[grant_id]), "display_name": grants[grant_id].name}

    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app"))
    service = AnnotationService(folder_grant_resolver=resolve)
    handler = make_handler(service, "local-session-token", tmp_path, set())
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        client = HTTPConnection("127.0.0.1", server.server_port, timeout=5)

        def request(method, path, data=None):
            headers = {"Content-Type": "application/json", "X-Annotation-Token": "local-session-token"}
            client.request(method, path, None if data is None else json.dumps(data), headers)
            response = client.getresponse()
            raw = response.read()
            assert str(source).encode() not in raw and str(output).encode() not in raw
            assert b"sensitive-detail" not in raw
            return response.status, json.loads(raw)

        try:
            preview = "/api/sources/local/preview"
            assert request("POST", preview, {"folder_path": str(source)})[0] == 403
            assert request("POST", preview, {"folder_grant_id": "hostgrant_expired"})[0] == 403
            assert request("POST", preview, {"folder_grant_id": "hostgrant_source", "folder_path": str(output)})[0] == 400
            source_pick = {"folder_grant_id": "hostgrant_source"}
            status, scanned = request("POST", preview, source_pick)
            assert status == 200 and scanned["samples"][0]["path"] == "panel.png"

            status, dataset = request("POST", "/api/manifests", {"mode": "local", **source_pick})
            assert status == 201 and dataset["item_count"] == 1
            base = f"/api/manifests/{dataset['manifest_id']}"
            status, workspace = request("GET", base + "/workspace")
            item = workspace["items"][0]["item_id"]
            assert status == 200 and workspace["folder_access"] == "authorized"
            resume = dict(manifest_id=dataset["manifest_id"], item_id=item, label="defect", zoom=2, x=.2, y=.8)
            for bad in (dict(zoom=True), dict(x=1.1), dict(y=-1), source_pick, dict(manifest_id="other")):
                assert request("POST", base + "/resume", {**resume, **bad})[0] == 400
            assert request("POST", base + "/resume", resume)[0] == 200
            assert request("GET", "/api/manifests")[1]["resume"] == resume
            assert AnnotationService(folder_grant_resolver=resolve).last_work() == resume
            grants.pop("hostgrant_source")
            assert request("GET", base + "/workspace")[1]["folder_access"] == "renew"
            renew = base + "/folder-access"
            assert request("POST", renew, source_pick)[0] == 403
            assert request("POST", renew, {"folder_grant_id": "hostgrant_output"})[0] == 409
            assert request("POST", renew, {"folder_path": str(source)})[0] == 400
            grants["hostgrant_again"] = source
            assert request("POST", renew, {"folder_grant_id": "hostgrant_again"}) == (200, {"folder_access": "authorized"})
            restored = request("GET", base + "/workspace")[1]
            assert restored["folder_access"] == "authorized" and restored["items"][0]["item_id"] == item
            assert request("GET", "/api/manifests")[1]["resume"] == resume
            grants["hostgrant_source"] = source
            shape = {"label": "defect", "shape_type": "rectangle", "points": [[1, 2], [8, 11]]}
            assert request("PUT", f"{base}/items/{item}/annotation", {"shapes": [shape]})[0] == 200

            export = {"export_formats": ["csv"], "scope_policy": "streamlit"}
            assert request("POST", base + "/exports", {**export, "export_dir": str(output)})[0] == 403
            assert request("POST", base + "/exports", {**export, "output_grant_id": "hostgrant_source"})[0] == 400
            status, exported = request("POST", base + "/exports", {**export, "output_grant_id": "hostgrant_output"})
            assert status == 200 and exported["mode"] == "done"
            assert len(list((output / "csv").glob("*.csv"))) == 1
            assert image.read_bytes() == original
        finally:
            client.close()
            server.shutdown()
            thread.join()


def test_managed_resolver_sends_scoped_grant_directly_and_refuses_redirects(tmp_path, monkeypatch):
    calls = []
    path = str(tmp_path)

    class Host(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, body, self.headers.get("Origin")))
            if body["grant_id"] == "hostgrant_redirected":
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/unexpected")
                self.end_headers()
            else:
                result = json.dumps({"path": path}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(result)))
                self.end_headers()
                self.wfile.write(result)

        def do_GET(self):
            calls.append((self.path, {}, None))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Host) as host:
        thread = Thread(target=host.serve_forever, daemon=True)
        thread.start()
        monkeypatch.setenv("NATIVEAPP_APP_ID", "annotation-react-web")
        monkeypatch.setenv("NATIVEAPP_INSTANCE_ID", "fixture-instance")
        monkeypatch.setenv("NATIVEAPP_API", f"http://127.0.0.1:{host.server_port}")
        monkeypatch.setenv("http_proxy", "http://127.0.0.1:1")
        monkeypatch.setenv("no_proxy", "")
        try:
            resolve = managed_resolver()
            assert resolve("hostgrant_selected") == {"path": path}
            with pytest.raises(HTTPError) as error:
                resolve("hostgrant_redirected")
            assert error.value.code == 302
            assert calls == [
                ("/host/grants/resolve", {"app_id": "annotation-react-web", "instance_id": "fixture-instance",
                                         "grant_id": grant}, None)
                for grant in ("hostgrant_selected", "hostgrant_redirected")
            ]
        finally:
            host.shutdown()
            thread.join()


@pytest.mark.parametrize("api", ["https://127.0.0.1", "http://fixture.invalid", "http://127.0.0.1@fixture.invalid"])
def test_managed_resolver_rejects_non_loopback_host_urls(api, monkeypatch):
    monkeypatch.setenv("NATIVEAPP_APP_ID", "annotation-react-web")
    monkeypatch.setenv("NATIVEAPP_INSTANCE_ID", "fixture-instance")
    monkeypatch.setenv("NATIVEAPP_API", api)
    with pytest.raises(ValueError, match="NativeApp Host API"):
        managed_resolver()("hostgrant_selected")


def test_auto_restore_exact_folder_after_restart_expiry_and_revocation(tmp_path, monkeypatch):
    from annotation_web.inline_sam import SamImage
    from annotation_web.service import ServiceError
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app"))
    folder = tmp_path.resolve() / "dataset"
    folder.mkdir()
    Image.new("RGB", (40, 42)).save(folder / "one.png")
    grants = {"initial": {"path": str(folder)}}
    restored = []
    def resolve(key):
        return grants.get(key)
    def restore(path, scope):
        assert path == str(folder) and scope is None
        restored.append(path)
        return "fresh"
    resolve.restore = restore
    service = AnnotationService(folder_grant_resolver=resolve)
    mid = service.create_dataset({"mode":"local", "folder_grant_id":"initial"})["manifest_id"]
    grants["fresh"] = grants.pop("initial")
    resumed = AnnotationService(folder_grant_resolver=resolve)
    workspace = resumed.workspace(mid)
    assert workspace["folder_access"] == "authorized"
    item = workspace["items"][0]["item_id"]
    assert SamImage.resolve(resumed, mid, item).grant_id == "fresh"
    assert restored == [str(folder)]
    for invalid in [None, {"path":str(folder.parent)}, {"path":str(folder), "lv_handoff":{"batch":"x"}}]:
        grants["fresh"] = invalid
        assert resumed.workspace(mid)["folder_access"] == "renew"
        with pytest.raises(ServiceError):
            SamImage.resolve(resumed, mid, item)


def test_dataset_center_move_preserves_ids_sidecars_and_refuses_wrong_root(tmp_path, monkeypatch):
    from annotation_web.service import ServiceError
    monkeypatch.setenv("APP_DATA_DIR",str(tmp_path/"work"))
    root=tmp_path.resolve()/"photos"
    root.mkdir()
    Image.new("RGB",(40,42)).save(root/"one.png")
    grants={"old":{"path":str(root)}}
    service=AnnotationService(folder_grant_resolver=grants.get)
    mid=service.connect_dataset({"folder_grant_id":"old"})["manifest_id"]
    item=service.workspace(mid)["items"][0]["item_id"]
    service.save_annotation(mid,item,{"shapes":[dict(label="cat",shape_type="rectangle",points=[[2,3],[25,29]])]})
    saved=(root/"one.json").read_bytes()
    moved=root.with_name("new")
    root.rename(moved)
    grants.clear()
    grants["new"]={"path":str(moved)}
    fresh=AnnotationService(folder_grant_resolver=grants.get)
    with pytest.raises(ServiceError):
        fresh.connect_dataset({"folder_grant_id":"new","manifest_id":mid})
    grants["new"]["original_path"]=str(root)
    assert fresh.connect_dataset({"folder_grant_id":"new","manifest_id":mid})["manifest_id"]==mid
    assert fresh.workspace(mid)["items"][0]["item_id"]==item
    assert fresh._authorized_item_path(*fresh._raw_item(mid,item))==moved/"one.png"
    assert (moved/"one.json").read_bytes()==saved and not root.exists()
