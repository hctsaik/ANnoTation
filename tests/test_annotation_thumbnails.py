from __future__ import annotations

import http.client
import io
import json
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

from PIL import Image

from annotation_runtime import _manifest_db as manifest_db
from annotation_web.server import make_handler
from annotation_web.service import AnnotationService


def test_thumbnail_route_is_bounded_and_scoped_to_item_and_source(tmp_path, monkeypatch):
    dataset = tmp_path / "dataset"
    for name, color in [("first", "#ff0000"), ("second", "#0000ff")]:
        subfolder = dataset / name
        subfolder.mkdir(parents=True)
        exif = Image.Exif()
        exif[274] = 6  # A portrait file displayed in landscape.
        Image.new("RGB", (300, 600), color).save(subfolder / "same.jpg", exif=exif)
    service = AnnotationService(tmp_path / "data")
    manifest = service.create_dataset({"folder_path": str(dataset), "recursive": True})["manifest_id"]
    manifest_db.create_manifest(service.db_path, "different", "Different", "folder", {"folder_path": str(dataset)})
    ids = {
        Path(item["file_path"]).parent.name: item["item_id"]
        for item in manifest_db.get_manifest_items(service.db_path, manifest)
    }
    items = service.workspace(manifest)["items"]
    assert {(item["relative_folder"], item["name"]) for item in items} == {("first", "same.jpg"), ("second", "same.jpg")}
    assert str(dataset) not in json.dumps(items)

    def reject_unindexed_lookup(*_args):
        raise AssertionError("Thumbnail lookup should not scan the dataset")

    monkeypatch.setattr(manifest_db, "get_manifest_items", reject_unindexed_lookup)
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0),
        make_handler(service, "thumb-session", tmp_path, set()),
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def request(dataset_id, item_id, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        try:
            connection.request("GET", f"/api/manifests/{dataset_id}/items/{item_id}/thumbnail", headers=headers or {})
            response = connection.getresponse()
            return response.status, response.getheader("Content-Type"), response.read()
        finally:
            connection.close()

    auth = {"X-Annotation-Token": "thumb-session"}
    try:
        assert request(manifest, ids["first"])[0] == 401
        assert request(manifest, ids["first"], {**auth, "Origin": "https://external.example"})[0] == 403
        assert request("different", ids["first"], auth)[0] == 404
        for name, dominant in [("first", 0), ("second", 2)]:
            status, mime, payload = request(manifest, ids[name], auth)
            assert (status, mime) == (200, "image/jpeg")
            with Image.open(io.BytesIO(payload)) as thumbnail:
                assert thumbnail.size == (160, 80)
                assert thumbnail.getpixel((40, 40))[dominant] > 245
                assert not thumbnail.getexif()

        source = dataset / "first" / "same.jpg"
        replacement = source.with_name("replacement.jpg")
        Image.new("RGB", (300, 600), "#00ff00").save(replacement)
        replacement.replace(source)
        status, _, payload = request(manifest, ids["first"], auth)
        assert status == 200
        with Image.open(io.BytesIO(payload)) as thumbnail:
            assert thumbnail.size == (80, 160)
            assert thumbnail.getpixel((40, 40))[1] > 245

        source.write_bytes(b"corrupt image")
        status, _, payload = request(manifest, ids["first"], auth)
        assert status == 422
        assert str(source).encode() not in payload
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
