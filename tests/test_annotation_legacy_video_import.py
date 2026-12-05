from importlib import import_module
import json
from pathlib import Path

import pytest

from annotation_web.legacy_video_import import apply_import, preview
from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def legacy(tmp_path):
    cv2 = pytest.importorskip("cv2")
    np = pytest.importorskip("numpy")
    media = tmp_path / "source" / "reinspection.avi"
    media.parent.mkdir()
    video = cv2.VideoWriter(str(media), cv2.VideoWriter_fourcc(*"MJPG"), 12, (80, 56))
    if not video.isOpened():
        pytest.skip("This OpenCV build lacks the MJPEG AVI writer.")
    for index in range(9):
        image = np.zeros((56, 80, 3), dtype=np.uint8)
        x = 18 + 2 * index
        cv2.rectangle(image, (x, 14), (x + 23, 38), (210, 200, 215), -1)
        cv2.circle(image, (x + 8, 23), 3, (25, 20, 30), -1)
        video.write(image)
    video.release()

    workspace = tmp_path / "vid_f123abcd_1764590000"
    (workspace / "frames").mkdir(parents=True)
    (workspace / "anchor_labels").mkdir()
    saved_box = {"label": "scratch", "x1": 26, "y1": 14, "x2": 49, "y2": 38}
    (workspace / "session.json").write_text(json.dumps({
        "session_id": workspace.name, "video_path": str(media), "anchor_frame_idx": 4, "fps": 12.0,
        "width": 80, "height": 56, "time_range_sec": [-0.17, 0.25], "labels": ["scratch", "dent"],
        "anchor_bboxes": [saved_box], "state": "propagating",
    }), encoding="utf-8")
    (workspace / "task.json").write_text(json.dumps({
        "state": "done", "progress": 1, "current_frame": 2, "total_frames": 2,
    }), encoding="utf-8")
    legacy_process = import_module("modules.module_008.008_process")
    capture = cv2.VideoCapture(str(media))
    for index in (3, 4, 5):
        capture.set(cv2.CAP_PROP_POS_FRAMES, index)
        ok, image = capture.read()
        assert ok and cv2.imwrite(str(workspace / "frames" / f"frame_{index:06d}.jpg"), image)
        legacy_process.save_correction(workspace, index, [saved_box])
    capture.release()
    tracked = workspace / "annotations" / "frame_000005.json"
    document = json.loads(tracked.read_text())
    document["shapes"][0]["description"] = "confidence=0.615"
    tracked.write_text(json.dumps(document))
    anchor = workspace / "anchor_labels" / "frame_000004.json"
    anchor.write_text(json.dumps({**document, "imagePath": "frame_000004.jpg", "shapes": [{
        **document["shapes"][0], "label": "dent", "description": "Latest manual baseline",
    }]}))
    return media, workspace


def test_imports_008_baseline_results_and_cached_frames_with_original_and_exports_untouched(tmp_path, legacy):
    media, workspace = legacy
    originals = {path: path.read_bytes() for path in workspace.rglob("*") if path.is_file()}
    source_bytes = media.read_bytes()
    service = AnnotationService(tmp_path / "react")
    regular = service.run_video_action("create_session", {"video_path": str(media)})["session_id"]
    args = {"workspace_path": str(workspace), "source_root": str(media.parent)}
    checked = preview(service, args)
    row = checked["sessions"][0]
    assert row["anchor_frame"] == 4 and row["frame_count"] == 3 and not row["already_imported"]
    request = {**args, "revision": checked["revision"], "session_ids": [row["session_id"]]}
    imported = apply_import(service, request)["imported"][0]["video_id"]
    assert imported != regular
    assert apply_import(service, request)["already_imported"][0]["video_id"] == imported

    reopened = AnnotationService(tmp_path / "react")
    session = reopened.run_video_action("session", imported)
    assert session["anchor_frame"] == 4 and session["annotated_frames"] == [3, 4, 5]
    assert session["manual_frames"] == [4] and session["labels"] == ["scratch", "dent"]
    assert session["xany_clip_available"] and session["last_tracking"] == {"before_frames": 2, "after_frames": 3}
    frame = reopened.run_video_action("frame", imported, 4)["annotation"]["shapes"][0]
    assert frame["label"] == "dent" and frame["description"] == "Latest manual baseline"
    assert reopened.run_video_action("frame", imported, 5)["annotation"]["shapes"][0]["description"] == "confidence=0.615"
    assert (reopened.video.root / imported / "frames" / "frame_000004.jpg").read_bytes() == originals[workspace / "frames" / "frame_000004.jpg"]

    export_root = tmp_path / "exports"
    export_root.mkdir()
    for fmt in ("x-anylabeling", "labelme", "isat"):
        output = reopened.run_video_action("export", imported, {"format": fmt, "output_dir": str(export_root)})
        target = export_root / output["folder_name"]
        assert output["annotation_count"] == 3
        document = json.loads((target / "frame_000004.json").read_text())
        image_path = Path(document["info"]["folder"]) / document["info"]["name"] if fmt == "isat" else Path(document["imagePath"])
        assert (target / image_path).read_bytes() == originals[workspace / "frames" / "frame_000004.jpg"]
    exports = {path: path.read_bytes() for path in export_root.rglob("*") if path.is_file()}
    reopened.run_video_action("save_frame", imported, 4, {
        "shapes": [{"label": "scratch", "shape_type": "rectangle", "points": [[27, 15], [49, 38]]}],
    })
    reopened.run_video_action("propagate", imported, {"anchor_frame": 4, "reuse_tracking": True})
    if thread := reopened.video._tracking.get(imported):
        thread.join(timeout=10)
    assert reopened.run_video_action("session", imported)["task"]["state"] == "done"
    assert media.read_bytes() == source_bytes
    assert all(path.read_bytes() == content for path, content in {**originals, **exports}.items())


def test_detects_changed_inputs_and_restores_anchor_only_with_explicit_media(tmp_path, legacy):
    media, workspace = legacy
    service = AnnotationService(tmp_path / "react")
    args = {"workspace_path": str(workspace), "source_root": str(media.parent)}
    checked = preview(service, args)
    annotation = workspace / "annotations" / "frame_000005.json"
    annotation.write_text(annotation.read_text() + "\n")
    with pytest.raises(ServiceError) as stale:
        apply_import(service, {**args, "revision": checked["revision"], "session_ids": [checked["sessions"][0]["session_id"]]})
    assert stale.value.status == 409
    assert service.run_video_action("list_sessions")["sessions"] == []

    anchor_only = tmp_path / "vid_f123abcd_1764590001"
    (anchor_only / "anchor_labels").mkdir(parents=True)
    (anchor_only / "anchor_labels" / "frame_000004.json").write_bytes((workspace / "anchor_labels" / "frame_000004.json").read_bytes())
    args.update(workspace_path=str(anchor_only))
    with pytest.raises(ServiceError, match="指定"):
        preview(service, args)
    checked = preview(service, {**args, "video_path": media.name})
    row = checked["sessions"][0]
    assert row["status"] == "基準影格已標記" and row["frame_count"] == 1
    result = apply_import(service, {**args, "video_path": media.name,
                                    "revision": checked["revision"], "session_ids": [row["session_id"]]})
    session = service.run_video_action("session", result["imported"][0]["video_id"])
    assert session["manual_frames"] == [4] and session["task"]["state"] == "idle"

    outside = tmp_path / "outside.avi"
    outside.write_bytes(media.read_bytes())
    with pytest.raises(ServiceError, match="位於核准"):
        preview(service, {**args, "video_path": str(outside)})
