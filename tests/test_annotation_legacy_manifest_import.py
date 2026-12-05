from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
from threading import Thread

from PIL import Image
import pytest

from annotation_runtime import _manifest_db
from annotation_runtime._config_base import manifest_key
from annotation_web.legacy_manifest_import import apply_import, preview
from annotation_web.server import make_handler
from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def legacy(tmp_path, monkeypatch):
    app = tmp_path / "react"
    monkeypatch.setenv("APP_DATA_DIR", str(app))
    source = tmp_path / "legacy"
    database = source / "db" / "manifest.sqlite"
    root = source / "images"
    config = source / "config"
    exports = source / "exports"
    for folder in (root, config, exports):
        folder.mkdir(parents=True)

    for filename in ("second.png", "first.png", "other.png"):
        Image.new("RGB", (80, 60)).save(root / filename)
    Image.new("RGB", (15, 15)).save(source / "outside.png")
    annotation = root / "second.json"
    annotation.write_text(json.dumps({
        "imagePath": "second.png",
        "shapes": [{"label": "scratch", "shape_type": "rectangle", "points": [[1, 2], [20, 30]]}],
    }))
    review = root / "second.png.review.json"
    review.write_text(json.dumps({"status": "rejected", "comment": "legacy reason", "reviewer": "operator"}))
    outcome = exports / "retained.csv"
    outcome.write_text("name,class\nfirst.png,OK\n")

    _manifest_db.init_db(database)
    with sqlite3.connect(database) as db:
        db.executemany("INSERT INTO manifests VALUES (?,?,?,?,?)", [
            ("source_newer", "Newer", "folder", "{}", "2026-01-02T00:00:00+00:00"),
            ("source_older", "Older", "folder", "{}", "2026-01-01T00:00:00+00:00"),
        ])
        for item_id, manifest_id, path in [
            ("old_second", "source_newer", root / "second.png"),
            ("old_first", "source_newer", root / "first.png"),
            ("old_missing", "source_newer", root / "missing.png"),
            ("old_outside", "source_newer", source / "outside.png"),
            ("old_other", "source_older", root / "other.png"),
        ]:
            db.execute("INSERT INTO items VALUES (?,?,?)", (item_id, manifest_id, json.dumps({
                "item_id": item_id, "file_path": str(path), "width": 80, "height": 60,
            })))
        db.execute("INSERT INTO exports VALUES (?,?,?,?,?,?)", (
            "history", "source_newer", "csv", str(outcome), 2, "2026-01-03T00:00:00+00:00",
        ))
    per_manifest = config / f"module_012_classifications_{manifest_key('source_newer')}.json"
    per_manifest.write_text('{"old_second":"NG"}')
    by_path = config / "module_012_classifications_by_path.json"
    by_path.write_text(json.dumps({str(root / "first.png"): "OK", str(root / "second.png"): "lower-priority"}))
    params = {"database_path": str(database), "image_root": str(root), "export_root": str(exports)}
    return AnnotationService(app), params, (database, annotation, review, per_manifest, by_path, outcome)


def test_preview_import_preserves_order_classifications_review_and_export_history(legacy):
    service, params, originals = legacy
    before = {path: path.read_bytes() for path in originals}
    plan = preview(service, params)
    assert plan["profile"] == "annotation-v1"
    assert [row["name"] for row in plan["manifests"]] == ["Newer", "Older"]
    assert Path(plan["config_directory"]).name == "config"
    assert service.list_manifests() == []
    first = plan["manifests"][0]
    assert first["item_count"] == 4 and first["classification_count"] == 2 and first["review_count"] == 1
    assert first["excluded_by_reason"] == {"missing_file": 1, "outside_root": 1}
    request = {**params, "revision": plan["revision"], "manifest_ids": ["source_older", "source_newer"]}
    result = apply_import(service, request)
    assert [row["name"] for row in result["imported"]] == ["Newer", "Older"]
    assert [row["name"] for row in service.list_manifests()] == ["Newer", "Older"]
    manifest_id = result["imported"][0]["manifest_id"]
    items = service.workspace(manifest_id)["items"]
    assert [(row["name"], row["classification"]) for row in items] == [("second.png", "NG"), ("first.png", "OK")]
    assert items[0]["review_status"] == "rejected" and items[0]["review_comment"] == "legacy reason"
    assert items[0]["shapes"][0]["label"] == "scratch"
    assert service.exports(manifest_id)[0]["output_path"] == str(originals[-1])
    assert {path: path.read_bytes() for path in originals} == before

    service.save_classification(manifest_id, items[0]["item_id"], "operator change")
    retry = apply_import(service, request)
    assert retry["imported"] == [] and retry["already_imported"] == result["imported"]
    assert service.workspace(manifest_id)["items"][0]["classification"] == "operator change"


def test_matching_unversioned_profile_unlinked_exports_and_stale_preview(legacy):
    service, params, originals = legacy
    database, _annotation, review, *_rest = originals
    with sqlite3.connect(database) as db:
        db.execute("PRAGMA application_id = 0")
        db.execute("PRAGMA user_version = 0")
    params.pop("export_root")
    plan = preview(service, params)
    assert plan["profile"] == "matching-sqlite-v1"
    request = {**params, "revision": plan["revision"], "manifest_ids": ["source_newer"]}
    review.write_text('{"status":"approved","reviewer":"operator 2"}')
    with pytest.raises(ServiceError) as stale:
        apply_import(service, request)
    assert stale.value.status == 409
    assert service.list_manifests() == []
    current = preview(service, params)
    result = apply_import(service, {**request, "revision": current["revision"]})
    assert service.exports(result["imported"][0]["manifest_id"])[0]["output_path"] == ""


@pytest.mark.parametrize("has_hashed_config", [False, True])
def test_imports_older_prefix_classifications_when_hashed_config_is_absent(legacy, has_hashed_config):
    service, params, originals = legacy
    per_manifest = originals[3]
    old_config = per_manifest.with_name("module_012_classifications_source_newer.json")
    old_config.write_text('{"old_second":"from historical config"}')
    if has_hashed_config:
        per_manifest.write_text('{"old_second":""}')
    else:
        per_manifest.unlink()
    plan = preview(service, params)
    result = apply_import(service, {**params, "revision": plan["revision"], "manifest_ids": ["source_newer"]})
    items = service.workspace(result["imported"][0]["manifest_id"])["items"]
    assert items[0]["classification"] == ("" if has_hashed_config else "from historical config")
    assert old_config.read_text() == '{"old_second":"from historical config"}'


def test_manifest_import_maps_old_absolute_paths_to_moved_media_root(legacy):
    service, params, originals = legacy
    database, _annotation, _review, _per_manifest, by_path, _outcome = originals
    mappings = {
        "old_second": r"D:\Line\Images\second.png",
        "old_first": r"D:\Line\Images\first.png",
        "old_outside": r"D:\Line\Images\..\outside.png",
    }
    with sqlite3.connect(database) as db:
        for item_id, media in mappings.items():
            payload, = db.execute("SELECT payload FROM items WHERE item_id=?", (item_id,)).fetchone()
            db.execute("UPDATE items SET payload=? WHERE item_id=?",
                       (json.dumps({**json.loads(payload), "file_path": media}), item_id))
    by_path.write_text(json.dumps({mappings["old_first"]: "OK from old path"}))
    params["former_media_root"] = r"d:\line\images"
    plan = preview(service, params)
    summary = plan["manifests"][0]
    assert summary["importable_items"] == summary["classification_count"] == 2
    assert summary["excluded_items"] == 2
    result = apply_import(service, {**params, "revision": plan["revision"], "manifest_ids": ["source_newer"]})
    items = service.workspace(result["imported"][0]["manifest_id"])["items"]
    assert [(item["name"], item["classification"]) for item in items] == [
        ("second.png", "NG"), ("first.png", "OK from old path"),
    ]


def test_incompatible_database_and_active_rollback_journal_are_refused(legacy, tmp_path):
    service, params, originals = legacy
    foreign = tmp_path / "unrelated.sqlite"
    with sqlite3.connect(foreign) as db:
        db.execute("CREATE TABLE manifests (different_id TEXT)")
    before = foreign.read_bytes()
    with pytest.raises(ServiceError) as incompatible:
        preview(service, {**params, "database_path": str(foreign)})
    assert incompatible.value.status == 422
    assert foreign.read_bytes() == before
    database = originals[0]
    database.with_name(database.name + "-journal").write_bytes(b"unreconciled journal")
    with pytest.raises(ServiceError) as dirty:
        preview(service, params)
    assert dirty.value.status == 409


def test_preview_and_import_read_committed_wal_without_modifying_source(legacy):
    service, params, originals = legacy
    database = originals[0]
    source_files = [database, database.with_name(database.name + "-wal"), database.with_name(database.name + "-shm")]
    writer = sqlite3.connect(database)
    try:
        writer.execute("PRAGMA journal_mode = WAL")
        writer.execute("PRAGMA wal_autocheckpoint = 0")
        writer.execute("UPDATE manifests SET name=? WHERE manifest_id=?", ("From active WAL", "source_newer"))
        writer.commit()
        before = {path: path.read_bytes() for path in source_files}
        plan = preview(service, params)
        assert plan["manifests"][0]["name"] == "From active WAL"
        assert {path: path.read_bytes() for path in source_files} == before

        writer.execute("UPDATE manifests SET name=? WHERE manifest_id=?", ("Updated WAL", "source_newer"))
        writer.commit()
        before = {path: path.read_bytes() for path in source_files}
        request = {**params, "revision": plan["revision"], "manifest_ids": ["source_newer"]}
        with pytest.raises(ServiceError, match="已變更") as stale:
            apply_import(service, request)
        assert stale.value.status == 409
        assert service.list_manifests() == []

        current = preview(service, params)
        result = apply_import(service, {**request, "revision": current["revision"]})
        assert result["imported"][0]["name"] == "Updated WAL"
        assert {path: path.read_bytes() for path in source_files} == before
    finally:
        writer.close()


def test_imports_nativeapp_shared_dal_and_keeps_source_bytes(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "react"))
    media = tmp_path / "original" / "images"
    exported = tmp_path / "original" / "exports"
    media.mkdir(parents=True)
    exported.mkdir()
    database = tmp_path / "original" / "manifest.sqlite"
    for name in ("db-only.png", "current.png", "moved.png"):
        Image.new("RGB", (80, 60)).save(media / name)

    def annotation(label, path, flags=None):
        return json.dumps({
            "imagePath": str(path), "flags": flags or {},
            "shapes": [{"label": label, "shape_type": "rectangle", "points": [[1, 2], [20, 30]]}],
        })

    # The original widget stored an absolute imagePath. The app-owned copy needs the new basename.
    (media / "current.json").write_text(annotation("current geometry", media / "current.png", {"classification": ""}))
    (media / "current.png.review.json").write_text('{"status":"approved","comment":"source review","reviewer":"operator"}')
    former_root = r"D:\OldApp\Images"
    former_image = former_root + r"\moved.png"
    (media / "moved.json").write_text(annotation("portable geometry", former_image, {"classification": "CURRENT"}))
    export_file = exported / "run.csv"
    export_file.write_text("name,label\ncurrent,current geometry\n")
    # NativeApp main _manifest_db.py, Git blob 93ab0bcdeb4c690332001df853e7eee6460c1d4a.
    with sqlite3.connect(database) as db:
        db.executescript("""
            CREATE TABLE dataset_manifests (
                id INTEGER PRIMARY KEY, manifest_id TEXT UNIQUE, name TEXT, source_type TEXT,
                source_config TEXT, schema_version TEXT, item_count INTEGER, status TEXT,
                created_at TEXT, updated_at TEXT
            );
            CREATE TABLE manifest_items (
                id INTEGER PRIMARY KEY, manifest_id TEXT, item_id TEXT, file_path TEXT,
                width INTEGER, height INTEGER, file_hash TEXT, metadata TEXT, created_at TEXT
            );
            CREATE TABLE annotation_results (
                id INTEGER PRIMARY KEY, run_id TEXT, manifest_id TEXT, item_id TEXT, annotation_json TEXT,
                label TEXT, confidence REAL, source TEXT, annotator TEXT, created_at TEXT, updated_at TEXT
            );
            CREATE TABLE annotation_exports (
                id INTEGER PRIMARY KEY, run_id TEXT, manifest_id TEXT, export_format TEXT,
                export_path TEXT, item_count INTEGER, schema_version TEXT, created_at TEXT
            );
            CREATE TABLE annotation_snapshots (
                id INTEGER PRIMARY KEY, manifest_id TEXT, item_id TEXT, trigger TEXT,
                model_path TEXT, annotator_id TEXT, created_at TEXT, label_json TEXT
            );
            CREATE TABLE sync_queue (
                id INTEGER PRIMARY KEY, manifest_id TEXT, item_id TEXT, remote_id TEXT, payload_json TEXT,
                status TEXT, attempts INTEGER, last_error TEXT, created_at TEXT, synced_at TEXT
            );
        """)
        db.execute("INSERT INTO dataset_manifests VALUES (1,'legacy','NativeApp host','folder','{}','1.0',2,'ready',?,?)",
                   ("2026-01-01 11:22:33", "2026-01-05 11:22:33"))
        db.execute("INSERT INTO dataset_manifests VALUES (2,'moved','Relocated NativeApp','folder','{}','1.0',1,'ready',?,?)",
                   ("2026-01-02 11:22:33", "2026-01-05 11:22:33"))
        for index, item_id in enumerate(("db-only", "current"), 1):
            db.execute("INSERT INTO manifest_items VALUES (?, 'legacy', ?, ?, 80, 60, ?, ?, '2026-01-01 11:22:33')",
                       (index, item_id, str(media / f"{item_id}.png"), "test-hash", '{"source":"legacy"}'))
        db.execute("INSERT INTO manifest_items VALUES (3,'moved','moved',?,80,60,NULL,'{}','2026-01-02 11:22:33')",
                   (former_image,))
        for index, item_id, shape, label in [
            (1, "db-only", "earlier geometry", "EARLIER"),
            (2, "db-only", "database geometry", "RESULT"),
            (3, "current", "historical geometry", "HISTORIC"),
        ]:
            db.execute("INSERT INTO annotation_results VALUES (?, ?, 'legacy', ?, ?, ?, .9, 'manual', 'operator', ?, ?)",
                       (index, f"run-{index}", item_id, annotation(shape, "legacy.png"), label,
                        "2026-01-01 11:22:33", "2026-01-03 11:22:33"))
        db.execute("INSERT INTO annotation_exports VALUES (1, 'run-2', 'legacy', 'csv', ?, 2, '1.0', '2026-01-04 11:22:33')",
                   (str(export_file),))
        db.execute("INSERT INTO annotation_snapshots VALUES (1, 'legacy', 'current', 'prelabel', NULL, NULL, ?, ?)",
                   ("2026-01-01 11:22:33", annotation("snapshot geometry", "current.png")))
        db.execute("INSERT INTO sync_queue VALUES (1, 'legacy', 'current', 'remote-fixture', '{}', 'pending', 0, NULL, ?, NULL)",
                   ("2026-01-01 11:22:33",))

    originals = {path: path.read_bytes() for path in (tmp_path / "original").rglob("*") if path.is_file()}
    service = AnnotationService(tmp_path / "react")
    params = {"database_path": str(database), "image_root": str(media), "export_root": str(exported),
              "former_media_root": former_root}
    checked = preview(service, params)
    planned = {row["manifest_id"]: row for row in checked["manifests"]}
    row = planned["legacy"]
    assert checked["profile"] == "nativeapp-host-v1" and row["working_copy"]
    assert row["database_annotation_count"] == 1 and row["classification_count"] == 1 and row["review_count"] == 1
    assert row["legacy_history_counts"] == {"annotation_results": 3, "annotation_snapshots": 1, "sync_queue": 1}
    assert planned["moved"]["working_copy"] and planned["moved"]["database_annotation_count"] == 0
    request = {**params, "manifest_ids": ["legacy", "moved"], "revision": checked["revision"]}
    result = apply_import(service, request)
    imported = {row["name"]: row["manifest_id"] for row in result["imported"]}
    target_id = imported["NativeApp host"]
    items = service.workspace(target_id)["items"]
    assert [(row["name"], row["classification"], row["shapes"][0]["label"]) for row in items] == [
        ("db-only.png", "RESULT", "database geometry"), ("current.png", "", "current geometry"),
    ]
    assert items[1]["review_status"] == "approved" and items[1]["review_comment"] == "source review"
    assert service.exports(target_id)[0]["output_path"] == str(export_file)
    target = _manifest_db.get_manifest(service.db_path, target_id)["source_config"]
    working = Path(target["folder_path"])
    assert working.is_relative_to(service.data_dir)
    assert (working / "current.png").read_bytes() == originals[media / "current.png"]
    history = json.loads(Path(target["legacy_history_path"]).read_text())
    assert history["manifest"]["status"] == "ready" and history["manifest"]["schema_version"] == "1.0"
    assert history["annotation_results"][0]["label"] == "EARLIER"
    assert history["annotation_snapshots"][0]["trigger"] == "prelabel"
    assert history["sync_queue"][0]["status"] == "pending"
    assert history["manifest_items"][0]["file_hash"] == "test-hash"
    moved = service.workspace(imported["Relocated NativeApp"])["items"][0]
    assert moved["classification"] == "CURRENT" and moved["shapes"][0]["label"] == "portable geometry"
    retry = apply_import(service, request)
    assert retry["imported"] == [] and retry["already_imported"] == result["imported"]
    assert not (media / "db-only.json").exists()
    assert all(path.read_bytes() == content for path, content in originals.items())


def test_preview_and_import_are_exposed_only_to_authorized_local_clients(legacy, tmp_path):
    service, params, _ = legacy
    handler = make_handler(service, "fixture-only-token", tmp_path, set())
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        client = HTTPConnection("127.0.0.1", server.server_port, timeout=5)

        def request(action, payload, token=None):
            headers = {"Content-Type": "application/json"}
            if token:
                headers["X-Annotation-Token"] = token
            client.request("POST", f"/api/legacy/manifests/{action}", json.dumps(payload), headers)
            response = client.getresponse()
            return response.status, json.loads(response.read())

        try:
            assert request("preview", params)[0] == 401
            status, plan = request("preview", params, "fixture-only-token")
            assert status == 200 and plan["manifests"][0]["name"] == "Newer"
            status, result = request("import", {**params, "revision": plan["revision"],
                                               "manifest_ids": ["source_older"]}, "fixture-only-token")
            assert status == 200 and result["imported"][0]["name"] == "Older"
        finally:
            client.close()
            server.shutdown()
            thread.join()
