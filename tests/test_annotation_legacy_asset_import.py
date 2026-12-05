import hashlib
import json
import sqlite3
from pathlib import Path

import pytest
from PIL import Image

from annotation_web.asset_queue import AssetQueue
from annotation_web.legacy_asset_import import load_legacy_assets
from annotation_web.service import AnnotationService, ServiceError


_SCHEMA = """
CREATE TABLE video_assets (
    id INTEGER PRIMARY KEY, file_path TEXT NOT NULL, asset_type TEXT NOT NULL, file_hash TEXT,
    fps REAL, total_frames INTEGER, display_name TEXT
);
CREATE TABLE annotation_sessions (
    id INTEGER PRIMARY KEY, asset_id INTEGER NOT NULL, status TEXT, xany_project_dir TEXT,
    last_summary TEXT, last_updated TEXT, synced_at TEXT
);
CREATE TABLE frame_annotations (
    session_id INTEGER NOT NULL, frame_idx INTEGER NOT NULL, annotation_json TEXT NOT NULL,
    confidence_avg REAL, source TEXT, created_at TEXT, updated_at TEXT,
    UNIQUE(session_id, frame_idx)
);
"""


def test_legacy_asset_preview_and_selection_see_committed_wal_without_touching_source(tmp_path):
    legacy_root = tmp_path / "legacy"
    project = legacy_root / "annotation-sessions" / "session_0001"
    project.mkdir(parents=True)
    media_root = tmp_path / "media"
    media_root.mkdir()
    video = media_root / "inspection.avi"
    video.write_bytes(b"video bytes")
    database = legacy_root / "db" / "annotation.sqlite"
    database.parent.mkdir()
    writer = sqlite3.connect(database)
    try:
        writer.execute("PRAGMA journal_mode = WAL")
        writer.execute("PRAGMA wal_autocheckpoint = 0")
        writer.executescript(_SCHEMA)
        writer.execute("INSERT INTO video_assets VALUES (1, ?, 'video', '5e795c3b1df9ab10', 30, 12, 'Inspection')", (str(video),))
        writer.execute(
            "INSERT INTO annotation_sessions VALUES (1, 1, '已同步', ?, '{}', '2026-11-01', '2026-11-02')",
            (str(project),),
        )
        annotation = '{\n "flags": {}, "shapes": [{"label": "測試"}], "custom": true\n}'
        writer.execute(
            "INSERT INTO frame_annotations VALUES (1, 3, ?, 0.91, 'tracking', '2026-11-01', '2026-11-02')",
            (annotation,),
        )
        writer.commit()
        wal = Path(str(database) + "-wal")
        shared_memory = Path(str(database) + "-shm")
        before = {path.name: path.read_bytes() for path in [database, wal, shared_memory]}

        preview = load_legacy_assets(str(legacy_root), str(media_root))
        public = preview.public()["sessions"][0]
        assert public["frame_count"] == 1
        assert public["status"] == "已同步" and public["synced_at"] == "2026-11-02"
        assert str(tmp_path) not in str(public)
        assert preview.sessions[0].frames == ()

        selection = load_legacy_assets(str(legacy_root), str(media_root), session_ids=[1], expected_revision=preview.revision)
        session, = selection.sessions
        frame, = session.frames
        assert session.path == video
        assert session.project_dir == project
        assert session.file_hash == "5e795c3b1df9ab10"
        assert frame.index == 3 and frame.annotation_json == annotation
        assert frame.source == "tracking" and frame.confidence_avg == 0.91
        assert before == {path.name: path.read_bytes() for path in [database, wal, shared_memory]}

        writer.execute("UPDATE frame_annotations SET updated_at = '2026-11-03'")
        writer.commit()
        with pytest.raises(ServiceError, match="已變更") as stale:
            load_legacy_assets(str(legacy_root), str(media_root), session_ids=[1], expected_revision=preview.revision)
        assert stale.value.status == 409
    finally:
        writer.close()


def test_legacy_asset_cannot_import_sources_outside_chosen_root(tmp_path):
    media_root = tmp_path / "selected"
    media_root.mkdir()
    image_dir = media_root / "images"
    image_dir.mkdir()
    (image_dir / "sample.png").write_bytes(b"image 1")
    outside = tmp_path / "unselected.avi"
    outside.write_bytes(b"video")
    database = tmp_path / "annotation.sqlite"
    with sqlite3.connect(database) as writer:
        writer.executescript(_SCHEMA)
        writer.executemany("INSERT INTO video_assets (id, file_path, asset_type) VALUES (?, ?, ?)", [
            (1, str(outside), "video"), (2, str(image_dir), "image_dir"),
        ])
        writer.executemany("INSERT INTO annotation_sessions (id, asset_id, status) VALUES (?, ?, ?)", [
            (1, 1, "未標記"), (2, 2, "已標記"),
        ])

    preview = load_legacy_assets(str(database), str(media_root))
    assert preview.sessions[0].path is None and preview.sessions[0].issue
    assert preview.sessions[1].path == image_dir and preview.sessions[1].kind == "image"
    with pytest.raises(ServiceError, match="無法載入"):
        load_legacy_assets(str(database), str(media_root), session_ids=[1], expected_revision=preview.revision)
    (image_dir / "sample.png").write_bytes(b"changed image")
    with pytest.raises(ServiceError, match="已變更"):
        load_legacy_assets(str(database), str(media_root), session_ids=[2], expected_revision=preview.revision)


def test_import_legacy_image_session_uses_historical_frame_mapping(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "new-workspace"))
    legacy = tmp_path / "legacy"
    frames = legacy / "project" / "frames"
    frames.mkdir(parents=True)
    images = tmp_path / "images"
    images.mkdir()
    Image.new("RGB", (32, 24), "white").save(images / "new-name.png")
    Image.new("RGB", (32, 24), "red").save(frames / "frame_000000.jpg", format="PNG")
    database = legacy / "annotation.sqlite"
    annotation = {
        "imagePath": "frame_000000.jpg", "flags": {"classification": "NG"},
        "shapes": [{"label": "scratch", "shape_type": "rectangle", "points": [[1, 2], [9, 10]], "description": "原本的備註"}],
    }
    raw_annotation = json.dumps(annotation, ensure_ascii=False, indent=4)
    with sqlite3.connect(database) as connection:
        connection.executescript(_SCHEMA)
        connection.execute(
            "INSERT INTO video_assets (id,file_path,asset_type,total_frames,display_name) VALUES (1,?,'image_dir',1,'產線 A')",
            (r"D:\Inspection\images",),
        )
        connection.execute(
            "INSERT INTO annotation_sessions VALUES (3,1,'已同步',?,'{}','2026-11-02','2026-11-03')",
            (r"C:\LegacyCIM\project",),
        )
        connection.execute("INSERT INTO frame_annotations VALUES (3,0,?,0.75,'manual',NULL,NULL)", (raw_annotation,))
    original = database.read_bytes()
    service = AnnotationService()
    queue = AssetQueue(service)
    payload = {
        "database_path": str(legacy), "source_root": str(tmp_path),
        "former_media_root": r"D:\Inspection", "former_workspace_root": r"C:\LegacyCIM",
    }
    scope = queue.preview_legacy(payload)
    params = {**payload, "session_ids": [3], "revision": scope["revision"]}
    assert queue.import_legacy(params) == {
        "imported": [{"session_id": 3, "name": "產線 A"}], "already_imported": [], "errors": [],
    }
    imported, = queue.list_assets()["assets"]
    assert imported["legacy_status"] == "已同步" and imported["legacy_synced_at"] == "2026-11-03"
    detail = service.item_detail(imported["manifest_id"], imported["item_id"])
    assert detail["item"]["classification"] == "NG"
    assert detail["annotation"]["shapes"] == annotation["shapes"]
    historical = service.data_dir / "legacy-009" / imported["id"]
    assert (historical / "images" / "frame_000000.png").read_bytes() == (frames / "frame_000000.jpg").read_bytes()
    assert json.loads((historical / "history.json").read_text())["frames"][0]["annotation_json"] == raw_annotation
    assert queue.import_legacy(params)["already_imported"] == [{"session_id": 3, "name": "產線 A"}]
    assert database.read_bytes() == original
    assert list(images.iterdir()) == [images / "new-name.png"]


def test_import_legacy_video_session_is_distinct_from_open_workbench(tmp_path, monkeypatch):
    cv2 = pytest.importorskip("cv2")
    numpy = pytest.importorskip("numpy")
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "new-workspace"))
    video = tmp_path / "record.avi"
    writer = cv2.VideoWriter(str(video), cv2.VideoWriter_fourcc(*"MJPG"), 12, (80, 56))
    if not writer.isOpened():
        pytest.skip("OpenCV MJPEG writer unavailable")
    try:
        for index in range(3):
            writer.write(numpy.full((56, 80, 3), index * 40, dtype=numpy.uint8))
    finally:
        writer.release()
    original_video = video.read_bytes()
    digest = hashlib.sha256(original_video).hexdigest()[:16]
    database = tmp_path / "annotation.sqlite"
    annotation = {"flags": {"reviewed": True}, "shapes": [
        {"label": "dent", "shape_type": "rectangle", "points": [[5, 10], [30, 20]], "description": "舊版修正"},
    ]}
    with sqlite3.connect(database) as connection:
        connection.executescript(_SCHEMA)
        connection.execute(
            "INSERT INTO video_assets VALUES (1,?,'video',?,12,3,'歷史影片')", (str(video), digest),
        )
        connection.execute("INSERT INTO annotation_sessions VALUES (3,1,'已標記',NULL,'{}','2026-11-02',NULL)")
        connection.execute("INSERT INTO frame_annotations VALUES (3,1,?,NULL,'xanylabeling',NULL,NULL)",
                           (json.dumps(annotation, ensure_ascii=False),))
    service = AnnotationService()
    open_session = service.run_video_action("create_session", {"video_path": str(video)})
    queue = AssetQueue(service)
    payload = {"database_path": str(database), "source_root": str(tmp_path)}
    result = queue.import_legacy({**payload, "session_ids": [3], "revision": queue.preview_legacy(payload)["revision"]})
    assert result["imported"] and not result["errors"]
    asset, = queue.list_assets()["assets"]
    assert asset["name"] == "歷史影片" and asset["video_id"] != open_session["session_id"]
    saved = service.run_video_action("frame", asset["video_id"], 1)["annotation"]
    assert saved["shapes"] == annotation["shapes"] and saved["flags"] == annotation["flags"]
    assert service.run_video_action("session", open_session["session_id"])["annotated_frames"] == []
    assert video.read_bytes() == original_video
