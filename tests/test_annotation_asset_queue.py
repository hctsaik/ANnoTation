import json
from pathlib import Path

import pytest
from PIL import Image

from annotation_web.asset_queue import AssetQueue
from annotation_web.service import AnnotationService, ServiceError


def _image(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (24, 18)).save(path)


def test_mixed_asset_queue_reuses_manifests_and_opens_next_unannotated(tmp_path, monkeypatch):
    source = tmp_path / "media"
    images = source / "Images"
    _image(images / "01.png")
    _image(images / "02.jpg")
    _image(source / "root.png")
    _image(source / "Ignored" / "nested" / "deep.png")
    _image(tmp_path / "private" / "outside.png")
    try:
        (source / "linked").symlink_to(tmp_path / "private", target_is_directory=True)
    except OSError:
        pass
    video = source / "inspect.mp4"
    video.write_bytes(b"existing video source")
    bad_video = source / "bad.mp4"
    bad_video.write_bytes(b"unsupported")
    service = AnnotationService(tmp_path / "data")
    manifest = service.create_dataset({"folder_path": str(images), "recursive": False})["manifest_id"]
    queue = AssetQueue(service)
    created_videos = []
    video_state = {"session_id": "mock-video", "total_frames": 4, "annotated_frames": [], "task": {"state": "idle"}}

    def run_video(action, argument):
        if action == "create_session":
            if argument["video_path"] == str(bad_video):
                raise ServiceError(422, "無法讀取影片。")
            assert argument["video_path"] == str(video)
            created_videos.append(argument)
        else:
            assert action == "session" and argument == "mock-video"
        return video_state

    monkeypatch.setattr(service, "run_video_action", run_video)
    initial = queue.scan(str(source))
    assert initial["added"] == 3
    assert initial["errors"] == [{"name": "bad.mp4", "message": "無法讀取影片。"}]
    rows = {row["name"]: row for row in initial["assets"]}
    assert set(rows) == {"Images", "media", "inspect.mp4"}
    group = rows["Images"]
    assert group["total_count"] == 2 and group["status"] == "pending" and group["manifest_id"] == manifest
    assert rows["inspect.mp4"]["video_id"] == "mock-video"
    assert queue.scan(str(source))["added"] == 0
    assert len(service.list_manifests()) == 2
    assert len(created_videos) == 1

    service.save_annotation(group["manifest_id"], group["item_id"], {
        "shapes": [{"label": "scratch", "shape_type": "rectangle", "points": [[2, 2], [6, 7]], "score": 0.75},
                   {"label": "scratch", "shape_type": "rectangle", "points": [[6, 7], [10, 11]]}],
    })
    video_state["annotated_frames"] = [0, 1]
    video_state["task"]["state"] = "running"
    video_state["manual_frames"] = [0]
    annotations = service.video.root / "mock-video" / "annotations"
    annotations.mkdir(parents=True)
    (annotations / "frame_000000.json").write_text(json.dumps({"shapes": [{"label": "scratch", "description": "confidence=1.000"}]}))
    (annotations / "frame_000001.json").write_text(json.dumps({"shapes": [
        {"label": "dent", "description": "confidence=0.800"},
        {"label": "dent", "description": "confidence=0.200"},
        {"label": "scratch", "description": "confidence=invalid"},
    ]}))
    _image(images / "03.png")
    refreshed = {row["name"]: row for row in AssetQueue(service).scan(str(source))["assets"]}
    image_group = refreshed["Images"]
    assert image_group["manifest_id"] == group["manifest_id"] and image_group["item_id"] != group["item_id"]
    assert image_group["total_count"] == 3 and image_group["annotated_count"] == 1
    assert image_group["status"] == "in_progress"
    assert image_group["summary"] == {"label_counts": {"scratch": 2}, "scored_shapes": 1, "mean_confidence": 0.75}
    assert service.item_detail(image_group["manifest_id"], image_group["item_id"])["item"]["name"] == "02.jpg"
    assert refreshed["inspect.mp4"]["status"] == "tracking"
    assert refreshed["inspect.mp4"]["summary"] == {"label_counts": {"scratch": 2, "dent": 2}, "scored_shapes": 2, "mean_confidence": 0.5}
    video_state["task"]["state"] = "done"
    assert next(row for row in queue.list_assets()["assets"] if row["kind"] == "video")["status"] == "annotated"
    video_state["task"]["state"] = "idle"
    video_state["xany_starter_clip_annotated"] = True
    assert next(row for row in queue.list_assets()["assets"] if row["kind"] == "video")["status"] == "annotated"
    video_state["xany_clip"] = {"active": True, "frame_count": 2}
    assert next(row for row in queue.list_assets()["assets"] if row["kind"] == "video")["status"] == "labeling"
    assert video.read_bytes() == b"existing video source"
    video.unlink()
    assert next(row for row in queue.list_assets()["assets"] if row["kind"] == "video")["status"] == "missing"


def test_archive_is_a_local_revisioned_snapshot(tmp_path):
    source = tmp_path / "source"
    image = source / "02.png"
    _image(image)
    pixels = image.read_bytes()
    service = AnnotationService(tmp_path / "data")
    queue = AssetQueue(service)
    group = queue.scan(str(source))["assets"][0]

    def annotate(label):
        service.save_annotation(group["manifest_id"], group["item_id"], {
            "shapes": [{"label": label, "shape_type": "rectangle", "points": [[2, 2], [6, 7]]}],
        })

    assert queue.archive([group["id"]])["archived"] == 0
    annotate("scratch")
    service.save_classification(group["manifest_id"], group["item_id"], "Needs review")
    initial = queue.archive([group["id"]])
    assert initial["archived"] == 1 and not initial["errors"]
    asset = initial["assets"][0]
    assert asset["status"] == "archived"
    old_path = Path(asset["archive_path"])
    assert old_path.is_relative_to(service.data_dir)
    assert (old_path / "images" / "02.png").read_bytes() == pixels
    assert (old_path / "images" / "02.json").read_bytes() == image.with_suffix(".json").read_bytes()
    assert json.loads((old_path / "archive.json").read_text())["classifications"] == {"02.png": "Needs review"}
    assert queue.archive([group["id"]])["assets"][0]["archive_path"] == str(old_path)

    service.save_classification(group["manifest_id"], group["item_id"], "Approved")
    assert queue.list_assets()["assets"][0]["status"] == "annotated"
    annotate("dent")
    current = queue.list_assets()["assets"][0]
    assert current["status"] == "annotated" and current["archive_path"] == str(old_path)
    newer_assets = AssetQueue(service).archive([group["id"]])["assets"]
    assert newer_assets[0]["status"] == "archived" and newer_assets[0]["archive_path"] != str(old_path)
    assert json.loads((old_path / "images" / "02.json").read_text())["shapes"][0]["label"] == "scratch"
    assert image.read_bytes() == pixels


def test_archives_saved_work_from_partial_image_folders_without_closing_their_queue(tmp_path, monkeypatch):
    source = tmp_path / "source"
    first, second = source / "01.png", source / "02.png"
    _image(first)
    _image(second)
    service = AnnotationService(tmp_path / "data")
    queue = AssetQueue(service)
    group = queue.scan(str(source))["assets"][0]
    assert not group["archive_ready"] and queue.archive([group["id"]])["archived"] == 0

    def annotate(label):
        service.save_annotation(group["manifest_id"], group["item_id"], {
            "shapes": [{"label": label, "shape_type": "rectangle", "points": [[2, 2], [6, 7]]}],
        })

    annotate("scratch")
    partial = queue.list_assets()["assets"][0]
    assert partial["status"] == "in_progress" and partial["archive_ready"]
    assert partial["annotated_count"] == 1 and partial["item_id"] != group["item_id"]
    native = {"active": True}
    monkeypatch.setattr(service.external_tools, "status", lambda _: native)
    assert queue.archive([group["id"]])["archived"] == 0
    native.update(active=False, sync_pending=True)
    rejected = queue.archive([group["id"]])
    assert rejected["archived"] == 0 and "同步" in rejected["errors"][0]["message"]
    assert rejected["assets"][0]["status"] == "sync_pending" and not rejected["assets"][0]["archive_ready"]

    native.clear()
    saved = queue.archive([group["id"]])
    assert saved["archived"] == 1 and not saved["errors"]
    current = saved["assets"][0]
    assert current["status"] == "in_progress" and not current["archive_ready"]
    assert current["item_id"] == partial["item_id"]
    folder = Path(current["archive_path"]) / "images"
    assert (folder / "01.json").read_bytes() == first.with_suffix(".json").read_bytes()
    assert (folder / "02.png").read_bytes() == second.read_bytes()
    assert not (folder / "02.json").exists()
    assert queue.archive([group["id"]])["assets"][0]["archive_path"] == current["archive_path"]

    annotate("dent")
    edited = queue.list_assets()["assets"][0]
    assert edited["status"] == "in_progress" and edited["archive_ready"]
    assert edited["archive_path"] == current["archive_path"]


def test_restores_only_verified_archive_receipts_and_can_repair_current_revision(tmp_path):
    source = tmp_path / "source"
    image = source / "02.png"
    _image(image)
    service = AnnotationService(tmp_path / "data")
    queue = AssetQueue(service)
    group = queue.scan(str(source))["assets"][0]

    def annotate(label):
        service.save_annotation(group["manifest_id"], group["item_id"], {
            "shapes": [{"label": label, "shape_type": "rectangle", "points": [[2, 2], [6, 7]]}],
        })

    annotate("scratch")
    first = Path(queue.archive([group["id"]])["assets"][0]["archive_path"])
    legacy = json.loads((first / "archive.json").read_text())
    legacy.pop("asset_id")
    legacy.pop("files")
    legacy.pop("source_signatures")
    (first / "archive.json").write_text(json.dumps(legacy))

    annotate("dent")
    newest = Path(queue.archive([group["id"]])["assets"][0]["archive_path"])
    changed = json.loads((newest / "archive.json").read_text())
    changed["classifications"] = {"02.png": "Wrong classification"}
    (newest / "archive.json").write_text(json.dumps(changed))
    display = queue.list_assets()["assets"][0]
    assert display["status"] == "annotated" and display["archive_path"] == str(first)

    (newest / "archive.json").write_text(json.dumps(legacy))
    display = queue.list_assets()["assets"][0]
    assert display["status"] == "annotated" and display["archive_path"] == str(first)

    retry = queue.archive([group["id"]])
    repaired = Path(retry["assets"][0]["archive_path"])
    assert retry["archived"] == 1 and retry["assets"][0]["status"] == "archived"
    assert repaired not in (newest, first) and repaired.name.startswith(f"{newest.name}-")
    assert json.loads((newest / "archive.json").read_text()) == legacy

    source.rename(tmp_path / "relocated")
    restored = AssetQueue(service).list_assets()["assets"][0]
    assert restored["status"] == "missing" and restored["archive_path"] == str(repaired)
    assert queue.archive([group["id"]])["archived"] == 0

    saved_receipt = json.loads((repaired / "archive.json").read_text())
    (repaired / "archive.json").write_text(json.dumps({**saved_receipt, "classifications": changed["classifications"]}))
    assert queue.list_assets()["assets"][0]["archive_path"] == str(first)
    (repaired / "archive.json").write_text(json.dumps(saved_receipt))

    # The corrupted payload falls back to the verified old receipt, followed by no path if neither is usable.
    (repaired / "images" / "02.json").unlink()
    assert queue.list_assets()["assets"][0]["archive_path"] == str(first)
    (first / "archive.json").unlink()
    (first / "archive.json").symlink_to(newest / "archive.json")
    assert "archive_path" not in queue.list_assets()["assets"][0]


def test_archive_locks_video_session_and_uses_exported_frames(tmp_path):
    cv2 = pytest.importorskip("cv2")
    numpy = pytest.importorskip("numpy")
    source = tmp_path / "source"
    source.mkdir()
    movie = source / "clip.mp4"
    writer = cv2.VideoWriter(str(movie), cv2.VideoWriter_fourcc(*"mp4v"), 6, (60, 36))
    if not writer.isOpened():
        pytest.skip("This OpenCV build lacks the MP4 writer")
    for index in range(3):
        writer.write(numpy.full((36, 60, 3), index * 40, dtype=numpy.uint8))
    writer.release()
    original = movie.read_bytes()
    service = AnnotationService(tmp_path / "data")
    queue = AssetQueue(service)
    asset = queue.scan(str(source))["assets"][0]
    label = service.run_video_action("session", asset["video_id"])["labels"][0]
    for index in range(3):
        service.run_video_action("save_frame", asset["video_id"], index, {
            "shapes": [{"label": label, "shape_type": "rectangle", "points": [[4, 4], [10, 11]]}],
        })
    result = queue.archive([asset["id"]])
    assert result["archived"] == 1 and not result["errors"]
    assert result["assets"][0]["status"] == "archived"
    assert result["assets"][0]["summary"] == {"label_counts": {label: 3}, "scored_shapes": 0, "mean_confidence": None}
    archive = Path(result["assets"][0]["archive_path"])
    annotations = sorted(archive.glob("*/frame_*.json"))
    assert len(annotations) == 3
    for annotation_file in annotations:
        annotation = json.loads(annotation_file.read_text())
        assert annotation["shapes"][0]["label"] == label
        assert (annotation_file.parent / annotation["imagePath"]).is_file()
    assert movie.read_bytes() == original

    movie.rename(tmp_path / "relocated.mp4")
    restored = AssetQueue(service).list_assets()["assets"][0]
    assert restored["status"] == "missing" and restored["archive_path"] == str(archive)
    assert restored["video_id"] is None

    movie.write_bytes(original)
    rescanned = queue.scan(str(source))["assets"][0]
    assert rescanned["status"] == "pending" and rescanned["archive_path"] == str(archive)
    assert rescanned["video_id"] != asset["video_id"]
    (annotations[0].parent / "frames" / annotations[0].with_suffix(".jpg").name).unlink()
    assert "archive_path" not in queue.list_assets()["assets"][0]
