from __future__ import annotations

import http.client
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest
from PIL import Image

from annotation_web.server import make_handler
from annotation_web.service import AnnotationService, ServiceError


def with_default_range(value):
    return {**value, "rangeMin": 40, "rangeMax": 60}


@pytest.fixture
def workspaces(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    data = tmp_path / "app-data"
    monkeypatch.setenv("APP_DATA_DIR", str(data))
    service = AnnotationService(data)
    ids = []
    for name in ("first", "second"):
        folder = tmp_path / name
        folder.mkdir()
        Image.new("RGB", (16, 12)).save(folder / "image.png")
        ids.append(service.create_dataset({"folder_path": str(folder)})["manifest_id"])
    return service, data, ids


def test_preferences_survive_service_restart_and_remain_per_workspace(workspaces):
    service, data, (first, second) = workspaces
    defaults = with_default_range({"mode": "all", "threshold": 50, "percentile": 20, "sortLowest": False})
    changed = {"mode": "threshold", "threshold": 67.25, "percentile": 0, "sortLowest": True}
    assert service.confidence_preferences(first) == defaults
    assert service.save_confidence_preferences(first, changed) == with_default_range(changed)
    assert service.confidence_preferences(second) == defaults
    fresh = AnnotationService(data)
    assert fresh.confidence_preferences(first) == with_default_range(changed)
    assert fresh.confidence_preferences(second) == defaults
    assert not (data.parent / "first" / "confidence-preferences-v1").exists()


def test_reopening_folder_and_resolving_symlink_preserves_preferences(workspaces):
    service, data, (first, second) = workspaces
    changed = {"mode": "percentile", "threshold": 33, "percentile": 12.5, "sortLowest": True}
    service.save_confidence_preferences(first, changed)
    folder = data.parent / "first"
    reopened = service.create_dataset({"folder_path": str(folder)})["manifest_id"]
    alias = data.parent / "alias"
    alias.symlink_to(folder, target_is_directory=True)
    via_alias = service.create_dataset({"folder_path": str(alias)})["manifest_id"]
    assert len({first, reopened, via_alias}) == 3
    assert service.confidence_preferences(reopened) == with_default_range(changed)
    assert AnnotationService(data).confidence_preferences(via_alias) == with_default_range(changed)
    assert service.confidence_preferences(second) != with_default_range(changed)
    preference_path = service._confidence_preferences_path(first)
    assert preference_path == service._confidence_preferences_path(reopened) == service._confidence_preferences_path(via_alias)
    assert str(folder) not in preference_path.name
    assert preference_path.parent == data / "confidence-preferences-v1"
    assert not (folder / "confidence-preferences-v1").exists()


def test_granted_folder_reopen_shares_preferences_but_unknown_grant_is_denied(workspaces):
    service, data, (first, _) = workspaces
    folder = (data.parent / "first").resolve(strict=True)
    service.folder_grant_resolver = lambda grant: {"path": str(folder)} if grant == "valid-grant" else None
    settings = {"mode": "threshold", "threshold": 83, "percentile": 20, "sortLowest": False}
    service.save_confidence_preferences(first, settings)
    reopened = service.create_dataset({"folder_grant_id": "valid-grant"})["manifest_id"]
    assert service.confidence_preferences(reopened) == with_default_range(settings)
    with pytest.raises(ServiceError) as exc:
        service.create_dataset({"folder_grant_id": "invalid-grant"})
    assert exc.value.status == 403


def test_nonlocal_and_invalid_folder_sources_remain_per_manifest(workspaces, monkeypatch):
    service, _, _ = workspaces
    manifests = {
        "remote-one": {"source_type": "remote", "source_config": {"folder_path": "/same/cache"}},
        "remote-two": {"source_type": "remote", "source_config": {"folder_path": "/same/cache"}},
        "legacy-one": {"source_type": "folder", "source_config": {}},
        "legacy-two": {"source_type": "folder", "source_config": {}},
    }
    monkeypatch.setattr(service, "_manifest", lambda manifest_id: manifests[manifest_id])
    changed = {"mode": "threshold", "threshold": 77, "percentile": 20, "sortLowest": True}
    service.save_confidence_preferences("remote-one", changed)
    service.save_confidence_preferences("legacy-one", changed)
    assert service.confidence_preferences("remote-two") != with_default_range(changed)
    assert service.confidence_preferences("legacy-two") != with_default_range(changed)


def test_old_preferences_upgrade_and_old_window_updates_preserve_new_range(workspaces):
    service, data, (first, second) = workspaces
    legacy = {"mode": "threshold", "threshold": 73.5, "percentile": 35, "sortLowest": True}
    path = service._confidence_preferences_path(first)
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(legacy), encoding="utf-8")
    assert service.confidence_preferences(first) == with_default_range(legacy)
    saved = {**legacy, "mode": "range", "rangeMin": 42.5, "rangeMax": 68.75}
    assert service.save_confidence_preferences(first, saved) == saved
    assert AnnotationService(data).confidence_preferences(first) == saved
    # An old window knows only the four original fields. Updating its mode
    # must not discard the range chosen in the newer window.
    old_window = {**legacy, "mode": "all", "threshold": 80}
    expected = {**old_window, "rangeMin": 42.5, "rangeMax": 68.75}
    assert service.save_confidence_preferences(first, old_window) == expected
    assert service.confidence_preferences(first) == expected
    assert service.confidence_preferences(second) == with_default_range({"mode": "all", "threshold": 50, "percentile": 20, "sortLowest": False})


def test_range_allows_endpoints_and_equal_bounds_but_rejects_invalid_ranges(workspaces):
    service, _, (first, _) = workspaces
    base = {"mode": "range", "threshold": 50, "percentile": 20, "sortLowest": False}
    for lo, hi in ((0, 100), (0, 0), (100, 100), (40.25, 60.75)):
        value = {**base, "rangeMin": lo, "rangeMax": hi}
        assert service.save_confidence_preferences(first, value) == value
        assert service.confidence_preferences(first) == value
    valid = service.confidence_preferences(first)
    for override in (
        {"rangeMin": 80, "rangeMax": 20}, {"rangeMin": -1, "rangeMax": 40},
        {"rangeMin": 40, "rangeMax": 101}, {"rangeMin": True, "rangeMax": 60},
        {"rangeMin": float("nan"), "rangeMax": 60}, {"rangeMin": 40, "rangeMax": float("inf")},
    ):
        with pytest.raises(ServiceError) as error:
            service.save_confidence_preferences(first, {**base, **override})
        assert error.value.status == 400
        assert service.confidence_preferences(first) == valid
    with pytest.raises(ServiceError):
        service.save_confidence_preferences(first, {**base, "rangeMin": 40})


def test_concurrent_legacy_updates_do_not_clear_saved_range(workspaces):
    service, _, (first, _) = workspaces
    settings = {"mode": "range", "threshold": 50, "percentile": 20, "sortLowest": False, "rangeMin": 12, "rangeMax": 87}
    service.save_confidence_preferences(first, settings)
    legacy_values = [
        {"mode": "threshold", "threshold": i, "percentile": 20, "sortLowest": bool(i % 2)}
        for i in range(20)
    ]
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(lambda value: service.save_confidence_preferences(first, value), legacy_values))
    saved = service.confidence_preferences(first)
    assert saved["rangeMin"] == 12 and saved["rangeMax"] == 87
    assert {key: saved[key] for key in ("mode", "threshold", "percentile", "sortLowest")} in legacy_values


def test_preferences_directory_symlink_is_rejected(workspaces, tmp_path):
    service, data, (first, _) = workspaces
    target = tmp_path / "elsewhere"
    target.mkdir()
    (data / "confidence-preferences-v1").symlink_to(target, target_is_directory=True)
    settings = {"mode": "all", "threshold": 50, "percentile": 20, "sortLowest": False}
    with pytest.raises(ServiceError, match="安全"):
        service.save_confidence_preferences(first, settings)
    assert list(target.iterdir()) == []


@pytest.mark.parametrize("override", [
    {"mode": "unknown"}, {"mode": []}, {"threshold": -1}, {"threshold": 101},
    {"threshold": float("nan")}, {"percentile": float("inf")}, {"percentile": True},
    {"threshold": 10**400}, {"sortLowest": 1}, {"unexpected": "field"},
])
def test_preferences_validate_values_without_overwriting(workspaces, override):
    service, _, (first, _) = workspaces
    good = {"mode": "percentile", "threshold": 100, "percentile": 12.5, "sortLowest": True}
    service.save_confidence_preferences(first, good)
    with pytest.raises(ServiceError) as error:
        service.save_confidence_preferences(first, {**good, **override})
    assert error.value.status == 400
    assert service.confidence_preferences(first) == with_default_range(good)


def test_bad_preferences_fall_back_and_symlinks_are_rejected(workspaces, tmp_path):
    service, data, (first, _) = workspaces
    default = with_default_range({"mode": "all", "threshold": 50, "percentile": 20, "sortLowest": False})
    path = service._confidence_preferences_path(first)
    path.parent.mkdir()
    for content in (b"{", b"[]", b"x" * 4097, b'{"mode":"all"}'):
        path.write_bytes(content)
        assert service.confidence_preferences(first) == default
    path.unlink()
    target = tmp_path / "do-not-touch"
    target.write_text("original")
    path.symlink_to(target)
    with pytest.raises(ServiceError, match="安全"):
        service.confidence_preferences(first)
    with pytest.raises(ServiceError, match="安全"):
        service.save_confidence_preferences(first, default)
    assert target.read_text() == "original"


def test_parallel_writes_are_valid_and_unknown_workspaces_rejected(workspaces):
    service, _, (first, _) = workspaces
    values = [{"mode": "threshold", "threshold": i, "percentile": 20, "sortLowest": bool(i % 2)} for i in range(20)]
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(lambda value: service.save_confidence_preferences(first, value), values))
    assert service.confidence_preferences(first) in [with_default_range(value) for value in values]
    with pytest.raises(ServiceError) as error:
        service.confidence_preferences("missing-workspace")
    assert error.value.status == 404


def test_preferences_http_requires_session_and_round_trips(workspaces, tmp_path):
    service, _, (first, _) = workspaces
    static = tmp_path / "web"
    static.mkdir()
    origin = "http://127.0.0.1:5173"
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(service, "test-session", static, {origin}))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
    path = f"/api/manifests/{first}/confidence-preferences"
    value = {"mode": "percentile", "threshold": 50, "percentile": 20.5, "sortLowest": True}
    try:
        connection.request("GET", path, headers={"Origin": origin})
        response = connection.getresponse()
        assert response.status == 401
        response.read()
        headers = {"Origin": origin, "X-Annotation-Token": "test-session", "Content-Type": "application/json"}
        connection.request("POST", path, body=json.dumps(value), headers=headers)
        response = connection.getresponse()
        assert response.status == 200
        assert json.loads(response.read()) == with_default_range(value)
        connection.request("GET", path, headers=headers)
        response = connection.getresponse()
        assert response.status == 200
        assert json.loads(response.read()) == with_default_range(value)
        connection.request("GET", path, headers={**headers, "Origin": "https://untrusted.example"})
        response = connection.getresponse()
        assert response.status == 403
        response.read()
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
