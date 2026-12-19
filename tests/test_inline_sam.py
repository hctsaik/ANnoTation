"""Prompt validation and offline doubles. These tests never claim model availability."""

from __future__ import annotations

import pytest
from PIL import Image

from annotation_web.inline_sam import SamImage, capabilities, validate_request
from annotation_web.service import AnnotationService, ServiceError


@pytest.fixture
def source(tmp_path):
    folder = tmp_path / "images"
    folder.mkdir()
    for name in ("one", "two"):
        Image.new("RGB", (13, 7), "blue").save(folder / f"{name}.png")
    service = AnnotationService(tmp_path / "data")
    manifest = service.create_dataset({"folder_path": str(folder)})["manifest_id"]
    ids = [row["item_id"] for row in service.workspace(manifest)["items"]]
    return service, manifest, ids


def request(**fields):
    return {"request_id": "test-1", "revision": "b" * 64, "points": [{"x": 2, "y": 1, "kind": "fg"}], **fields}


def test_sam_01b_no_model_and_grant_revocation(source):
    service, manifest, ids = source
    image = SamImage.resolve(service, manifest, ids[0])
    assert image.size == (13, 7) and image.media_type == "image/png"
    caps = capabilities(image)
    assert not any(caps[key] for key in ("points", "box", "mask_prompt"))
    assert "模型" in " ".join(caps["reasons"])
    service.folder_grant_resolver = lambda _: {}
    with pytest.raises(ServiceError, match="授權"):
        SamImage.resolve(service, manifest, ids[0])


@pytest.mark.parametrize("fields", [
    {"file_path": "/tmp/other.png"}, {"url": "http://example.invalid"}, {"grant_id": "other"},
    {"request_id": "../one"}, {"revision": "broken"}, {"points": []}, {"points": None},
    {"roi_xyxy": [0, 0, 14, 7]}, {"roi_xyxy": [0, 1, 2, 1]}, {"roi_xyxy": [-1, 0, 2, 2]},
    {"roi_xyxy": [False, 0, 13, 7]}, {"roi_xyxy": [0, 0, 0.8, 0.6]}, {"roi_xyxy": [0, 3, 2]},
    {"points": [{"x": 13, "y": 6, "kind": "fg"}]}, {"points": [{"x": 0.4, "y": 1, "kind": "fg"}]},
    {"points": [{"x": 2, "y": 1, "kind": "bg"}]}, {"points": [{"x": 0, "y": 1, "kind": "fg", "path": "x"}]},
    {"points": [{"x": 0, "y": 1, "kind": "fg"}] * 65}, {"points": [{"x": 1, "y": 2, "kind": []}]},
    {"seed_shape_index": True}, {"seed_shape_index": -1}, {"previous_id": "../bad"},
])
def test_sam_02b_refuses_untrusted_coordinates_and_sources(fields):
    with pytest.raises(ServiceError) as exc:
        validate_request(request(**fields), (13, 7))
    assert exc.value.status == 400


def test_sam_02b_conflict_identifies_pixel_and_new_point():
    with pytest.raises(ServiceError, match=r"第 2 點.*2, 1"):
        validate_request(request(points=[{"x": 2, "y": 1, "kind": kind} for kind in ("fg", "bg")]), (13, 7))
    prompt = validate_request(request(roi_xyxy=[0, 0, 13, 7], points=[]), (13, 7))
    assert prompt.roi == (0, 0, 13, 7) and not prompt.points
    assert validate_request(request(), (13, 7)).points == ((2, 1, "fg"),)
    assert validate_request(request(points=[{"x": 12, "y": 6, "kind": "fg"}] * 64), (13, 7)).roi is None


def _box_case(source):
    import base64
    import zlib
    from dataclasses import replace
    from unittest.mock import Mock
    from annotation_web.sam_provider import BoxProvider

    service, manifest, ids = source
    image = replace(SamImage.resolve(service, manifest, ids[0]), grant_id="hostgrant_" + "a" * 32, relative_path="one.png")
    client = Mock()
    client.resolve_capability.return_value = {
        "capability_id": "vision.mask.propose", "operation_id": "mobilesam.propose_by_box",
        "contract_version": "1.0.0", "provider_app_id": "mobilesam-provider",
        "provider_model_set_id": "mobilesam-local-eval-v1", "mode": "compute",
    }
    packed = (1 << 12 | 1 << 13 | 1 << 90).to_bytes(12, "little")
    output = {"width": 13, "height": 7, "score": .82,
              "mask_base64": base64.b64encode(zlib.compress(packed)).decode("ascii"),
              "checkpoint_sha256": "6dbb90523a35330fedd7f1d3dfc66f995213d81b29a5ca8108dbcdd4e37d6c2f",
              "mask_encoding": "row-major-packbits-little-zlib-base64-v1"}
    client.invoke_capability.return_value = {"job_id": "job", "status": "succeeded", "output": output}
    prompt = validate_request(request(roi_xyxy=[1, 0, 13, 7], points=[]), image.size)
    return image, client, prompt, BoxProvider(client, local_evaluation=True), output


def test_sam_01a_granted_box_little_endian_unaligned_rows(source):
    from annotation_web.mask_codec import decode_mask_patch
    image, client, prompt, provider, _ = _box_case(source)
    caps = capabilities(image, (provider,))
    assert caps["box"] and not caps["points"] and not caps["mask_prompt"]
    value = provider.propose(image, prompt)
    assert value["score"] == .82
    bitmap = decode_mask_patch(value["mask_patch"], 13, 7)
    assert [i for i, byte in enumerate(bitmap.tobytes()) if byte] == [12, 13, 90]
    args, kwargs = client.invoke_capability.call_args
    assert args == ("vision.mask.propose", {"roi_xyxy": [1, 0, 13, 7]})
    assert kwargs["assets"] == [{"relative_path": "one.png", "grant_id": image.grant_id, "media_type": "image/png"}]
    assert kwargs["resolved_selection"] == client.resolve_capability.return_value
    assert str(image.path) not in str(kwargs)


def test_sam_01b_refuses_ungranted_wrong_model_or_incompatible_input(source):
    from dataclasses import replace
    from annotation_web.sam_provider import BoxProvider
    image, client, prompt, provider, _ = _box_case(source)
    assert not capabilities(image, (BoxProvider(client),))["box"]
    for change in (dict(grant_id=""), dict(relative_path="../outside.png"), dict(media_type="image/gif"),
                   dict(depth=16), dict(size=(2049, 5)), dict(orientation=6)):
        item = replace(image, **change)
        assert not capabilities(item, (provider,))["box"]
        with pytest.raises(ServiceError):
            provider.propose(item, prompt)
    client.resolve_capability.return_value["provider_model_set_id"] = "other"
    assert not capabilities(image, (provider,))["box"]
    client.invoke_capability.assert_not_called()


@pytest.mark.parametrize("key,bad", [
    ("width", 12), ("height", 7.0), ("score", float("nan")), ("score", 1.5), ("score", True),
    ("checkpoint_sha256", "0" * 64), ("mask_encoding", "logits"), ("mask_base64", "?"),
    ("raw", bytes(11)), ("raw", bytes(12)), ("raw", bytes(1024 * 1024)), ("raw", b"\xff" * 12),
    ("tail", b"extra"), ("truncated", None),
])
def test_sam_01b_rejects_invalid_or_oversized_results(source, key, bad):
    import base64
    import zlib
    image, _, prompt, provider, output = _box_case(source)
    original = base64.b64decode(output["mask_base64"])
    if key in ("raw", "tail", "truncated"):
        stream = zlib.compress(bad) if key == "raw" else original + bad if key == "tail" else original[:-1]
        output["mask_base64"] = base64.b64encode(stream).decode()
    else:
        output[key] = bad
    with pytest.raises(ServiceError) as exc:
        provider.propose(image, prompt)
    assert exc.value.status == 502


def test_sam_01a_timeout_cancels_a_queued_provider_job(source):
    image, client, prompt, provider, _ = _box_case(source)
    client.invoke_capability.return_value = {"job_id": "abc", "status": "queued"}
    provider.timeout = .02
    with pytest.raises(ServiceError) as exc:
        provider.propose(image, prompt)
    assert exc.value.status == 504
    client.cancel_capability_job.assert_called_once_with("abc")


class PointDouble:
    supports_mask = True

    def __init__(self):
        self.ledger = []

    def encode(self, image, revision):
        self.ledger.append(("encode", image.size, revision))
        return image.size

    def mask_prompt_from_binary(self, encoded, seed):
        self.ledger.append(("seed", seed.getbbox()))
        return "converted"

    def decode(self, encoded, roi, points, previous):
        self.ledger.append(("decode", roi, points, previous))
        mask = Image.new("L", encoded, 0)
        mask.putpixel((2, 1), 255)
        if len(points) < 2:
            mask.putpixel((5, 2), 255)
        return [(Image.new("L", encoded, 0), .99, None), (mask, .83, "logits")]

    def release(self, encoded):
        self.ledger.append(("release", encoded))


def test_sam_02a_foreground_background_replay_and_release():
    from annotation_web.sam_worker import PointSession
    backend = PointDouble()
    session = PointSession(backend)
    image = Image.new("RGB", (13, 7))
    fg = [(2, 1, "fg")]
    both = [*fg, (5, 2, "bg")]
    first, _ = session.run(image, "v1", None, fg)
    second, _ = session.run(image, "v1", None, both)
    undone, _ = session.run(image, "v1", None, fg)
    assert first.getpixel((5, 2)) and not second.getpixel((5, 2))
    assert undone.tobytes() == first.tobytes()
    assert backend.ledger[1:4] == [
        ("decode", (0, 0, 13, 7), fg, None), ("decode", (0, 0, 13, 7), both, "logits"),
        ("decode", (0, 0, 13, 7), fg, None)]
    session.run(image, "v2", None, fg)
    session.release()
    session.release()
    assert [op[0] for op in backend.ledger].count("release") == 2


def test_sam_02b_seed_conversion_and_failed_point_keeps_valid_state():
    from annotation_web.sam_worker import PointSession
    backend = PointDouble()
    session = PointSession(backend)
    image = Image.new("RGB", (13, 7))
    fg = [(2, 1, "fg")]
    seed = Image.new("L", image.size, 0)
    seed.putpixel((2, 1), 255)
    backend.supports_mask = False
    with pytest.raises(ValueError, match="unsupported"):
        session.run(image, "v1", None, fg, seed)
    backend.supports_mask = True
    session.run(image, "v1", None, fg, seed)
    assert backend.ledger[-2:] == [("seed", (2, 1, 3, 2)), ("decode", (0, 0, 13, 7), fg, "converted")]
    with pytest.raises(ValueError, match="POINT_CONSTRAINT_VIOLATION"):
        session.run(image, "v1", None, [*fg, (6, 2, "fg")])
    session.run(image, "v1", None, [*fg, (5, 2, "bg")])
    assert backend.ledger[-1][-1] == "logits"
    session.release()


def test_sam_01b_unconfigured_or_unapproved_point_worker_never_reports_ready(monkeypatch, tmp_path, source):
    import sys
    from annotation_web.sam_worker import SamWorker
    monkeypatch.delenv("SEGVISION_MOBILESAM_CONFIG", raising=False)
    assert SamWorker.configured() is None
    config = tmp_path / "invalid.json"
    config.write_text("{}")
    worker = SamWorker(sys.executable, str(config))
    service, manifest, ids = source
    assert not capabilities(SamImage.resolve(service, manifest, ids[0]), (worker,))["points"]
    assert worker.child is None


class OfflineProvider:
    supports_orientation = supports_mask = supports_points = True

    def __init__(self):
        self.calls = []
        self.released = 0

    def unavailable(self, image):
        return ""

    def propose(self, image, prompt, *, cancelled, seed):
        from annotation_web.mask_codec import _encode_png
        self.calls.append((image.item_id, prompt, seed))
        return {"provider": "offline-test", "score": .7, "mask_patch": {
            "x": 2, "y": 1, "width": 1, "height": 1, "png_base64": _encode_png(Image.new("L", (1, 1), 255))}}

    def release(self):
        self.released += 1


def test_sam_03b_proposal_session_is_bound_to_version_and_image(source):
    from annotation_web.inline_sam import InlineSam
    service, manifest, (a, b) = source
    provider = OfflineProvider()
    api = InlineSam(service, (provider,))
    version = service.item_detail(manifest, a)["revision"]
    other = service.item_detail(manifest, b)["revision"]
    with pytest.raises(ServiceError) as stale:
        api.propose(manifest, a, request())
    assert stale.value.status == 409 and not provider.calls
    first = api.propose(manifest, a, request(revision=version))
    assert first["request_id"] == "test-1" and first["revision"] == version
    update = request(request_id="test-2", revision=version, previous_id=first["proposal_id"])
    with pytest.raises(ServiceError):
        InlineSam(service, (provider,)).propose(manifest, a, update)
    with pytest.raises(ServiceError):
        api.propose(manifest, b, {**update, "revision": other})
    assert len(provider.calls) == 1
    second = api.propose(manifest, a, update)
    assert first["proposal_id"] != second["proposal_id"]
    api.cancel(manifest, a, {"request_id": "test-1"})
    assert not provider.released
    api.cancel(manifest, a, {"request_id": "test-2"})
    api.cancel(manifest, a, {"request_id": "test-2"})
    assert provider.released == 1
    with pytest.raises(ServiceError):
        api.propose(manifest, a, {**update, "previous_id": second["proposal_id"]})
    api.release()
    assert provider.released == 1


def test_sam_03b_timeout_and_idle_release(source):
    import time
    from annotation_web.inline_sam import InlineSam
    service, manifest, ids = source
    provider = OfflineProvider()
    api = InlineSam(service, (provider,), timeout=.04, idle=.05)
    body = request(revision=service.item_detail(manifest, ids[0])["revision"])
    api.propose(manifest, ids[0], body)
    time.sleep(.12)
    assert provider.released == 1
    original = provider.propose

    def delayed(*args, **kwargs):
        kwargs["cancelled"].wait(.25)
        return original(*args, **kwargs)

    provider.propose = delayed
    with pytest.raises(ServiceError) as exc:
        api.propose(manifest, ids[0], {**body, "request_id": "timeout"})
    assert exc.value.status == 504
    api.release()
    assert provider.released == 2


def test_sam_03b_post_inference_revision_check_and_live_cancel(source):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from annotation_web.inline_sam import InlineSam
    service, manifest, ids = source
    provider = OfflineProvider()
    api = InlineSam(service, (provider,))
    body = request(revision=service.item_detail(manifest, ids[0])["revision"])
    entered = threading.Event()
    original = provider.propose

    def delayed(*args, **kwargs):
        entered.set()
        kwargs["cancelled"].wait(2)
        return original(*args, **kwargs)

    provider.propose = delayed
    with ThreadPoolExecutor() as pool:
        job = pool.submit(api.propose, manifest, ids[0], body)
        assert entered.wait(1)
        api.cancel(manifest, ids[0], {"request_id": "test-1"})
        with pytest.raises(ServiceError) as exc:
            job.result(timeout=1)
        assert exc.value.status == 409 and provider.released == 1

    def changed(image, *args, **kwargs):
        image.path.with_suffix(".json").write_text('{"shapes":[]}')
        return original(image, *args, **kwargs)

    provider.propose = changed
    with pytest.raises(ServiceError) as exc:
        api.propose(manifest, ids[0], {**body, "request_id": "second"})
    assert exc.value.status == 409 and provider.released == 2


def test_sam_03b_token_protected_http_and_seed(source, tmp_path):
    import http.client
    import json
    import threading
    from http.server import ThreadingHTTPServer
    from annotation_web.server import make_handler
    from annotation_web.inline_sam import InlineSam
    from annotation_web.mask_codec import _encode_png
    service, manifest, ids = source
    image = SamImage.resolve(service, manifest, ids[0])
    seed = {"shape_type": "mask", "label": "m", "points": [[2, 1], [3, 2]],
            "mask": _encode_png(Image.new("L", (2, 2), 1))}
    image.path.with_suffix(".json").write_text(json.dumps({"shapes": [seed]}))
    body = request(revision=service.item_detail(manifest, ids[0])["revision"], seed_shape_index=0)
    provider = OfflineProvider()
    api = InlineSam(service, (provider,))
    handler = make_handler(service, "testing", tmp_path, set(), inline_sam=api)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        connection = http.client.HTTPConnection(*server.server_address, timeout=3)
        try:
            def call(action, status, payload=None, token="testing"):
                connection.request("POST" if payload else "GET",
                                   f"/api/manifests/{manifest}/items/{ids[0]}/sam/{action}",
                                   json.dumps(payload) if payload else None,
                                   {"Content-Type": "application/json", "X-Annotation-Token": token})
                res = connection.getresponse()
                data = json.loads(res.read())
                assert res.status == status, data
                return data
            call("capabilities", 401, token="")
            assert call("capabilities", 200)["mask_prompt"]
            call("proposals", 401, body, token="")
            call("proposals", 400, {**body, "file_path": "other.png"})
            call("proposals", 400, {**body, "seed_shape_index": 9})
            assert call("proposals", 200, body)["provider"] == "offline-test"
            assert provider.calls[0][2]["x"] == 2
            for _ in range(2):
                call("cancel", 200, {"request_id": body["request_id"]})
            assert provider.released == 1
        finally:
            connection.close()
            server.shutdown()
            thread.join(2)


def test_sam_03b_violation_preserves_previous_session_until_next_image(source):
    from annotation_web.inline_sam import InlineSam
    service, manifest, (a, b) = source
    provider = OfflineProvider()
    api = InlineSam(service, (provider,))
    body = request(revision=service.item_detail(manifest, a)["revision"])
    first = api.propose(manifest, a, body)
    retry = {**body, "request_id": "retry", "previous_id": first["proposal_id"]}
    with pytest.raises(ServiceError, match="POINT_CONSTRAINT_VIOLATION"):
        api.propose(manifest, a, {**retry, "points": [{"x": 1, "y": 1, "kind": "fg"}]})
    assert not provider.released
    assert api.propose(manifest, a, {**retry, "request_id": "retry2"})["proposal_id"] != first["proposal_id"]
    api.capabilities(manifest, b)
    assert provider.released == 1
    api.release()
    assert provider.released == 1
