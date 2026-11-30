from __future__ import annotations

import base64
import json
import threading
import time
from pathlib import Path

import pytest

from annotation_web.video_workflow import MAX_TRACKING_FRAMES, VideoWorkflow, VideoWorkflowError


@pytest.fixture
def video(tmp_path):
    cv2 = pytest.importorskip("cv2")
    np = pytest.importorskip("numpy")
    path = tmp_path / "sample mover.avi"
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"MJPG"), 12, (80, 56))
    if not writer.isOpened():
        pytest.skip("OpenCV in this environment cannot encode MJPEG AVI")
    try:
        for index in range(9):
            image = np.zeros((56, 80, 3), dtype=np.uint8)
            x = 18 + index * 2
            cv2.rectangle(image, (x, 14), (x + 23, 38), (210, 200, 215), -1)
            cv2.circle(image, (x + 8, 23), 3, (25, 20, 30), -1)
            cv2.line(image, (x + 12, 30), (x + 18, 20), (40, 35, 25), 2)
            writer.write(image)
    finally:
        writer.release()
    return path


def box(x, label="marker"):
    return {"shape_type": "rectangle", "label": label, "points": [[x, 14], [x + 23, 38]]}


def done(workflow, session_id):
    until = time.monotonic() + 15
    while time.monotonic() < until:
        result = workflow.session(session_id)
        if result["task"]["state"] == "done":
            return result
        if result["task"]["state"] == "error":
            pytest.fail(result["task"]["error"])
        time.sleep(.02)
    pytest.fail("The tracking worker did not finish")


def test_real_optical_flow_tracks_both_directions_preserves_manual_and_exports(video, tmp_path):
    original = video.read_bytes()
    workflow = VideoWorkflow(tmp_path / "data")
    created = workflow.create_session({"video_path": str(video), "labels": ["marker"]})
    session_id = created["session_id"]
    assert (created["fps"], created["width"], created["height"], created["total_frames"]) == (12, 80, 56, 9)
    assert str(tmp_path) not in json.dumps(created)
    assert workflow.create_session({"video_path": str(video)})["session_id"] == session_id
    first = workflow.frame(session_id, 4)
    assert not first["annotation"]["shapes"] and base64.b64decode(first["jpeg"]).startswith(b"\xff\xd8")
    with pytest.raises(VideoWorkflowError, match="先儲存"):
        workflow.propagate(session_id, {"anchor_frame": 4, "before_frames": 2, "after_frames": 2})
    workflow.save_frame(session_id, 4, {"shapes": [box(26)]})
    with pytest.raises(VideoWorkflowError, match="合計"):
        workflow.propagate(session_id, {"anchor_frame": 4, "before_frames": MAX_TRACKING_FRAMES, "after_frames": 1})

    start = workflow.propagate(session_id, {"anchor_frame": 4, "before_frames": 2, "after_frames": 2})
    assert start["task"]["state"] in ("running", "done")
    tracked = done(workflow, session_id)
    assert tracked["annotated_frames"] == [2, 3, 4, 5, 6]
    assert tracked["manual_frames"] == [4]
    earlier = workflow.frame(session_id, 2)["annotation"]["shapes"][0]["points"][0][0]
    later = workflow.frame(session_id, 6)["annotation"]["shapes"][0]["points"][0][0]
    assert earlier == pytest.approx(22, abs=1.8)
    assert later == pytest.approx(30, abs=1.8)

    workflow.save_frame(session_id, 5, {"shapes": [box(27)]})
    protected = workflow.frame(session_id, 5)["annotation"]
    workflow.propagate(session_id, {"anchor_frame": 4, "before_frames": 0, "after_frames": 3})
    assert done(workflow, session_id)["annotated_frames"] == [2, 3, 4, 5, 6, 7]
    assert workflow.frame(session_id, 5)["annotation"] == protected

    for fmt in ("x-anylabeling", "labelme", "isat"):
        exported = workflow.export(session_id, {"format": fmt, "output_dir": str(tmp_path)})
        assert exported["annotation_count"] == 6
        target = tmp_path / exported["folder_name"]
        manifest = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
        assert "session_dir" not in manifest
        for filename in manifest["files"]:
            payload = json.loads((target / filename).read_text(encoding="utf-8"))
            if fmt == "isat":
                assert (target / payload["info"]["folder"] / payload["info"]["name"]).is_file()
                assert payload["objects"][0]["category"] == "marker"
            else:
                assert (target / payload["imagePath"]).is_file()
                assert payload["shapes"][0]["label"] == "marker"
    reopened = VideoWorkflow(tmp_path / "data")
    assert reopened.list_sessions()["sessions"][0]["manual_frames"] == [4, 5]
    assert reopened.frame(session_id, "5")["annotation"] == protected
    assert video.read_bytes() == original


def test_rejects_invalid_frame_and_path_and_retains_original_session_on_source_change(video, tmp_path):
    workflow = VideoWorkflow(tmp_path / "data")
    with pytest.raises(VideoWorkflowError, match="絕對路徑"):
        workflow.create_session({"video_path": "https://example.test/camera.mp4"})
    created = workflow.create_session({"video_path": str(video), "labels": ["marker"]})
    session_id = created["session_id"]
    with pytest.raises(VideoWorkflowError, match="找不到"):
        workflow.frame("../data", 0)
    with pytest.raises(VideoWorkflowError, match="超出"):
        workflow.frame(session_id, 9)
    with pytest.raises(VideoWorkflowError, match="影像範圍"):
        workflow.save_frame(session_id, 3, {"shapes": [box(75)]})
    workflow.save_frame(session_id, 3, {"shapes": [box(24)]})
    source = video.with_name("archived.avi")
    video.rename(source)
    with pytest.raises(VideoWorkflowError, match="已移除或變更"):
        workflow.propagate(session_id, {"anchor_frame": 3, "after_frames": 2})
    # Cached manually annotated frames and their export remain available.
    assert workflow.frame(session_id, 3)["annotation"]["shapes"][0]["label"] == "marker"
    assert workflow.export(session_id, {"format": "labelme", "output_dir": str(tmp_path)})["annotation_count"] == 1


def test_running_and_interrupted_jobs_are_distinguished(video, tmp_path, monkeypatch):
    workflow = VideoWorkflow(tmp_path / "data")
    session_id = workflow.create_session({"video_path": str(video), "labels": ["marker"]})["session_id"]
    workflow.save_frame(session_id, 3, {"shapes": [box(24)]})
    blocked = threading.Event()
    from modules.module_008 import _worker

    real_run = _worker.run

    def delayed_run(path: Path):
        assert blocked.wait(5)
        return real_run(path)

    monkeypatch.setattr(_worker, "run", delayed_run)
    try:
        workflow.propagate(session_id, {"anchor_frame": 3, "after_frames": 1})
        with pytest.raises(VideoWorkflowError, match="仍在追蹤"):
            workflow.save_frame(session_id, 3, {"shapes": [box(25)]})
        assert workflow.session(session_id)["task"]["state"] == "running"
        assert VideoWorkflow(tmp_path / "data").session(session_id)["task"]["state"] == "error"
    finally:
        blocked.set()
    assert done(workflow, session_id)["task"]["total_frames"] == 1
