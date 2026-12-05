from __future__ import annotations

import base64
import json
import threading
import time
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image

from annotation_web.video_workflow import VideoWorkflow, VideoWorkflowError


@pytest.fixture
def video(tmp_path, request):
    cv2 = pytest.importorskip("cv2")
    np = pytest.importorskip("numpy")
    path = tmp_path / "sample mover.avi"
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"MJPG"), 12, (80, 56))
    if not writer.isOpened():
        pytest.skip("OpenCV in this environment cannot encode MJPEG AVI")
    try:
        for index in range(getattr(request, "param", 9)):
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


class NativeProcess:
    def __init__(self):
        self.closed = threading.Event()

    def poll(self):
        return 0 if self.closed.is_set() else None

    def wait(self):
        self.closed.wait(timeout=15)


@pytest.mark.parametrize("video", [36], indirect=True)
def test_opens_a_centered_unlabeled_clip_and_syncs_native_saves_without_tracking(video, tmp_path, monkeypatch):
    from annotation_web import video_workflow

    launches = []

    def launch(args, **_kwargs):
        process = NativeProcess()
        launches.append((args, process))
        return process

    monkeypatch.setattr(video_workflow.subprocess, "Popen", launch)
    original = video.read_bytes()
    workflow = VideoWorkflow(tmp_path / "data", lambda: "/test/xanylabeling")
    session_id = workflow.create_session({"video_path": str(video), "labels": ["marker"]})["session_id"]
    with pytest.raises(VideoWorkflowError, match="先完成追蹤"):
        workflow.xany_clip(session_id, {"action": "open"})
    opened = workflow.xany_clip(session_id, {"action": "start"})
    args, process = launches[-1]
    target = Path(args[args.index("--filename") + 1])
    try:
        assert opened["opened"] and opened["session"]["xany_clip"] == {"active": True, "frame_count": 25}
        assert opened["session"]["xany_clip_available"] and not opened["session"]["xany_starter_clip_annotated"]
        assert [path.stem for path in sorted(target.glob("*.jpg"))] == [f"frame_{index:06d}" for index in range(6, 31)]
        center = target / "frame_000018.json"
        document = json.loads(center.read_text())
        assert document["shapes"] == [] and workflow.session(session_id)["annotated_frames"] == []
        center.write_text(json.dumps({**document, "shapes": [box(22)]}))
    finally:
        process.closed.set()
    synced = workflow.session(session_id)
    assert synced["manual_frames"] == [18] and synced["annotated_frames"] == [18]
    assert synced["xany_starter_clip_annotated"] and synced["task"]["state"] == "idle"
    assert workflow.export(session_id, {"format": "x-anylabeling", "output_dir": str(tmp_path)})["annotation_count"] == 1

    reopened = VideoWorkflow(tmp_path / "data", lambda: "/test/xanylabeling")
    assert reopened.xany_clip(session_id, {"action": "open"})["opened"]
    launches[-1][1].closed.set()
    assert len(launches) == 2 and video.read_bytes() == original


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
    thumb = workflow.thumbnail(session_id, 4)
    with Image.open(BytesIO(base64.b64decode(thumb["jpeg"]))) as preview:
        assert preview.format == "JPEG" and preview.size == (80, 56)
    assert thumb["frame_index"] == 4 and not (workflow.root / session_id / "frames").exists()
    with pytest.raises(VideoWorkflowError, match="先儲存"):
        workflow.propagate(session_id, {"anchor_frame": 4, "before_frames": 2, "after_frames": 2})
    workflow.save_frame(session_id, 4, {"shapes": [box(26)]})
    with pytest.raises(VideoWorkflowError, match="60 秒"):
        workflow.propagate(session_id, {"anchor_frame": 4, "before_seconds": 61, "after_seconds": 1})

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


def test_native_editor_stages_only_one_frame_and_imports_its_saved_rectangles(video, tmp_path, monkeypatch):
    from annotation_web import video_workflow

    launches = []

    def launch(args, **kwargs):
        launches.append(args)
        return process

    process = NativeProcess()
    monkeypatch.setattr(video_workflow.subprocess, "Popen", launch)
    original_video = video.read_bytes()
    workflow = VideoWorkflow(tmp_path / "data", lambda: "/test/xanylabeling")
    session_id = workflow.create_session({"video_path": str(video), "labels": ["marker"]})["session_id"]
    workflow.save_frame(session_id, 4, {"shapes": [box(26)]})
    opened = workflow.xany_frame(session_id, "4", {"action": "open"})
    assert opened["opened"] and opened["session"]["xany_frames"] == [4]
    args = launches[0]
    assert args[0] == "/test/xanylabeling"
    image = Path(args[args.index("--filename") + 1])
    assert image.name == "frame_000004.jpg" and image.read_bytes().startswith(b"\xff\xd8")
    assert Path(args[args.index("--output") + 1]) == image.parent
    assert Path(args[args.index("--work-dir") + 1]).parent == image.parent
    assert Path(args[args.index("--labels") + 1]).read_text() == "marker\n"
    sidecar = image.with_suffix(".json")
    seeded = json.loads(sidecar.read_text())
    assert seeded["imagePath"] == image.name and seeded["imageData"] is None
    assert not workflow.xany_frame(session_id, 4, {"action": "sync"})["updated"]

    shape = {**box(25), "points": [[48, 38], [48, 14], [25, 14], [25, 38]], "description": "原生工具備註"}
    sidecar.write_text(json.dumps({**seeded, "shapes": [shape]}))
    process.closed.set()
    saved_session = workflow.root / session_id / "session.json"
    until = time.monotonic() + 5
    while json.loads(saved_session.read_text()).get("xany_revision", 0) == 0 and time.monotonic() < until:
        time.sleep(.01)
    assert json.loads(saved_session.read_text()).get("xany_revision") == 1
    reopened = VideoWorkflow(tmp_path / "data")
    session = reopened.session(session_id)
    assert session["xany_frames"] == session["manual_frames"] == [4]
    shape = reopened.frame(session_id, 4)["annotation"]["shapes"][0]
    assert shape["points"] == box(25)["points"]
    assert shape["description"] == "原生工具備註"
    assert not reopened.xany_frame(session_id, 4, {"action": "sync"})["updated"]

    process = NativeProcess()
    workflow.xany_frame(session_id, 4, {"action": "open"})
    updated = json.loads(sidecar.read_text())
    updated["shapes"][0].update(group_id=0, flags={"audited": True})
    sidecar.write_text(json.dumps(updated))
    process.closed.set()
    current = workflow.frame(session_id, 4)["annotation"]["shapes"][0]
    assert current["points"] == box(25)["points"] and current["group_id"] == 0 and current["flags"] == {"audited": True}

    reopened.save_frame(session_id, 4, {"shapes": [box(27)]})
    sidecar.write_text(json.dumps({**seeded, "shapes": [box(28)]}))
    with pytest.raises(VideoWorkflowError, match="兩邊"):
        reopened.xany_frame(session_id, 4, {"action": "sync"})
    assert reopened.frame(session_id, 4)["annotation"]["shapes"][0]["points"] == box(27)["points"]
    assert json.loads(sidecar.read_text())["shapes"] == [box(28)]
    assert video.read_bytes() == original_video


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


def test_native_shapes_round_trip_without_becoming_tracking_rectangles(video, tmp_path, monkeypatch):
    from annotation_web import video_workflow

    process = NativeProcess()
    launches = []

    def launch(args, **kwargs):
        launches.append(args)
        return process

    monkeypatch.setattr(video_workflow.subprocess, "Popen", launch)
    workflow = VideoWorkflow(tmp_path / "data", lambda: "/test/xanylabeling")
    session_id = workflow.create_session({"video_path": str(video), "labels": ["marker"]})["session_id"]
    rectangle = {**box(24), "points": [[24, 14], [47, 14], [47, 38], [24, 38]], "score": .88}
    polygon = {"label": "marker", "shape_type": "polygon", "points": [[4, 5], [8, 5], [6, 10]],
               "group_id": 0, "description": "校正輪廓", "attributes": {"occluded": False}}
    workflow.save_frame(session_id, 4, {"shapes": [rectangle, polygon]})
    loaded = workflow.frame(session_id, 4)
    assert loaded["annotation"]["shapes"][0]["points"] == box(24)["points"]
    workflow.xany_frame(session_id, 4, {"action": "open"})
    target = Path(launches[0][launches[0].index("--filename") + 1]).with_suffix(".json")
    staged = json.loads(target.read_text())
    assert staged["shapes"][1]["attributes"] == polygon["attributes"]
    staged["shapes"][1]["points"][2] = [7, 10]
    point = {"label": "marker", "shape_type": "point", "points": [[2, 3]], "description": "比較點"}
    staged["shapes"].append(point)
    target.write_text(json.dumps(staged))
    process.closed.set()

    with pytest.raises(VideoWorkflowError, match="已儲存標注已變更"):
        workflow.save_frame(session_id, 4, {"shapes": [rectangle], "expected_revision": loaded["frame_revision"]})
    current = workflow.frame(session_id, 4)["annotation"]["shapes"]
    assert current[1]["shape_type"] == "polygon" and current[1]["points"][2] == [7, 10]
    assert current[1]["attributes"] == polygon["attributes"] and current[1]["group_id"] == 0
    assert current[2]["points"] == point["points"] and current[2]["description"] == point["description"]

    workflow.propagate(session_id, {"anchor_frame": 4, "after_frames": 1})
    done(workflow, session_id)
    tracked = workflow.frame(session_id, 5)["annotation"]["shapes"]
    assert [shape["shape_type"] for shape in tracked] == ["rectangle"]
    workflow.save_frame(session_id, 6, {"shapes": [polygon, point]})
    with pytest.raises(VideoWorkflowError, match="矩形框"):
        workflow.propagate(session_id, {"anchor_frame": 6, "after_frames": 1})


def test_tracking_uses_legacy_seconds_and_can_reuse_last_range_on_a_correction(video, tmp_path):
    workflow = VideoWorkflow(tmp_path / "data")
    session_id = workflow.create_session({"video_path": str(video), "labels": ["marker"]})["session_id"]
    workflow.save_frame(session_id, 3, {"shapes": [box(23)]})
    workflow.propagate(session_id, {"anchor_frame": 3, "before_seconds": 60, "after_seconds": .25})
    tracked = done(workflow, session_id)
    assert tracked["last_tracking"] == {"before_frames": 720, "after_frames": 3}
    assert tracked["annotated_frames"] == list(range(7))
    workflow.save_frame(session_id, 5, {"shapes": [box(28)]})
    workflow.propagate(session_id, {"anchor_frame": 5, "reuse_tracking": True})
    corrected = done(workflow, session_id)
    assert corrected["last_tracking"] == tracked["last_tracking"]
    assert corrected["annotated_frames"] == list(range(9))
    assert corrected["anchor_frame"] == 5
    assert workflow.frame(session_id, 3)["annotation"]["shapes"][0]["points"] == box(23)["points"]


def test_native_clip_stages_tracking_range_and_preserves_conflicting_edits(video, tmp_path, monkeypatch):
    from annotation_web import video_workflow

    process = NativeProcess()
    launches = []

    def launch(args, **kwargs):
        launches.append(args)
        return process

    monkeypatch.setattr(video_workflow.subprocess, "Popen", launch)
    workflow = VideoWorkflow(tmp_path / "data", lambda: "/test/xanylabeling")
    session_id = workflow.create_session({"video_path": str(video), "labels": ["marker"]})["session_id"]
    with pytest.raises(VideoWorkflowError, match="先完成追蹤"):
        workflow.xany_clip(session_id, {"action": "open"})
    workflow.save_frame(session_id, 0, {"shapes": [box(18)]})
    workflow.save_frame(session_id, 4, {"shapes": [box(26)]})
    workflow.propagate(session_id, {"anchor_frame": 4, "before_frames": 2, "after_frames": 2})
    done(workflow, session_id)
    result = workflow.xany_clip(session_id, {"action": "open"})
    assert result["opened"] and result["session"]["xany_clip"] == {"active": True, "frame_count": 5}
    assert not workflow.xany_clip(session_id, {"action": "open"})["opened"]
    assert len(launches) == 1
    args = launches[0]
    workspace = Path(args[args.index("--filename") + 1])
    assert sorted(path.name for path in workspace.glob("*.jpg")) == [f"frame_{index:06d}.jpg" for index in range(2, 7)]
    assert not workflow.xany_clip(session_id, {"action": "sync"})["synced_frames"]
    with pytest.raises(VideoWorkflowError, match="儲存並關閉"):
        workflow.propagate(session_id, {"anchor_frame": 4, "before_frames": 2, "after_frames": 2})

    def save_native(index, shapes):
        sidecar = workspace / f"frame_{index:06d}.json"
        payload = json.loads(sidecar.read_text())
        assert payload["imagePath"] == sidecar.with_suffix(".jpg").name
        sidecar.write_text(json.dumps({**payload, "shapes": shapes}))

    save_native(2, [box(21)])
    save_native(3, [box(22)])
    workflow.save_frame(session_id, 3, {"shapes": [box(23)]})
    save_native(5, [box(85)])
    process.closed.set()
    synced = workflow.session(session_id)
    assert synced["xany_sync"] == {"conflict_frames": [3], "invalid_frames": [5], "revision": 1}
    assert synced["xany_clip"] == {"active": False, "frame_count": 5}
    assert workflow.frame(session_id, 3)["annotation"]["shapes"][0]["points"] == box(23)["points"]
    assert workflow.frame(session_id, 2)["annotation"]["shapes"][0]["points"] == box(21)["points"]
    assert synced["manual_frames"] == [0, 2, 3, 4]
    with pytest.raises(VideoWorkflowError, match="未解決"):
        workflow.export(session_id, {"format": "x-anylabeling", "output_dir": str(tmp_path)})
    reopened = VideoWorkflow(tmp_path / "data")
    assert reopened.xany_clip(session_id, {"action": "sync"})["synced_frames"] == []


def test_archive_reconciles_saved_clip_and_blocks_an_unresolved_conflict(video, tmp_path, monkeypatch):
    from annotation_web import video_workflow
    from annotation_web.asset_queue import AssetQueue
    from annotation_web.service import AnnotationService

    service = AnnotationService(tmp_path / "data")
    queue = AssetQueue(service)
    row = queue.scan(str(video.parent))["assets"][0]
    session_id = row["video_id"]
    workflow = service.video
    workflow._xany_executable = lambda: "/test/xanylabeling"
    label = workflow.session(session_id)["labels"][0]
    workflow.save_frame(session_id, 4, {"shapes": [box(26, label)]})
    workflow.propagate(session_id, {"anchor_frame": 4, "before_frames": 2, "after_frames": 2})
    done(workflow, session_id)
    process = NativeProcess()
    paths = []

    def launch(args, **kwargs):
        paths.append(Path(args[args.index("--filename") + 1]))
        return process

    monkeypatch.setattr(video_workflow.subprocess, "Popen", launch)
    workflow.xany_clip(session_id, {"action": "open"})
    for index, x in [(2, 20), (3, 23)]:
        sidecar = paths[0] / f"frame_{index:06d}.json"
        sidecar.write_text(json.dumps({**json.loads(sidecar.read_text()), "shapes": [box(x, label)]}))
    workflow.save_frame(session_id, 3, {"shapes": [box(29, label)]})
    assert queue.list_assets()["assets"][0]["status"] == "labeling"
    process.closed.set()
    assert queue.list_assets()["assets"][0]["status"] == "sync_pending"
    rejected = queue.archive([row["id"]])
    assert rejected["archived"] == 0 and "同步" in rejected["errors"][0]["message"]
    workflow.save_frame(session_id, 3, {"shapes": [box(23, label)]})
    archived = queue.archive([row["id"]])
    assert archived["archived"] == 1
    archive = Path(archived["assets"][0]["archive_path"])
    saved = json.loads(next(archive.rglob("frame_000002.json")).read_text())
    assert saved["shapes"][0]["points"] == box(20, label)["points"]


def test_automatic_native_startup_failure_preserves_completed_tracking(video, tmp_path):
    def missing_tool():
        raise VideoWorkflowError(404, "找不到 X-AnyLabeling。")

    workflow = VideoWorkflow(tmp_path / "data", missing_tool)
    session_id = workflow.create_session({"video_path": str(video), "labels": ["marker"]})["session_id"]
    workflow.save_frame(session_id, 4, {"shapes": [box(26)]})
    workflow.propagate(session_id, {"anchor_frame": 4, "after_frames": 1, "open_xany_on_completion": True})
    result = done(workflow, session_id)
    assert result["annotated_frames"] == [4, 5]
    assert result["task"]["native_error"] == "找不到 X-AnyLabeling。"
