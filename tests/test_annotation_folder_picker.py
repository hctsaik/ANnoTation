from __future__ import annotations

import http.client
import json
import subprocess
import sys
import threading
from http.server import ThreadingHTTPServer

import pytest

from annotation_web import folder_picker
from annotation_web.server import make_handler
from annotation_web.service import AnnotationService, ServiceError


def test_folder_picker_preserves_the_selected_path_and_cancels(monkeypatch, tmp_path):
    folder = tmp_path / ("檢查資料夾" if sys.platform == "win32" else "檢查資料夾 ")
    folder.mkdir()
    prompts = []

    def command_for(prompt, *, default_dir):
        prompts.append((prompt, default_dir))
        return ["folder-picker"], None

    output = iter([f"{folder}\n".encode(), b"\n", b"relative/folder\n"])
    monkeypatch.setattr(folder_picker, "_dialog_command", command_for)
    monkeypatch.setattr(
        folder_picker.subprocess, "run",
        lambda command, **_options: subprocess.CompletedProcess(command, 0, next(output), b""),
    )

    assert folder_picker.pick_directory("model", str(folder)) == str(folder)
    assert folder_picker.pick_directory("export", str(tmp_path / "missing")) is None
    with pytest.raises(ServiceError, match="選取的資料夾不存在"):
        folder_picker.pick_directory()
    with pytest.raises(ServiceError, match="無法辨識資料夾用途"):
        folder_picker.pick_directory({"directory": str(folder)})
    assert prompts == [("選擇模型資料夾", folder.resolve()), ("選擇匯出資料夾", None), ("選擇影像資料夾", None)]


def test_folder_picker_busy_and_timeout(monkeypatch):
    monkeypatch.setattr(folder_picker, "_dialog_command", lambda _prompt, **_options: (["folder-picker"], None))

    def timeout(command, **options):
        raise subprocess.TimeoutExpired(command, options["timeout"])

    monkeypatch.setattr(folder_picker.subprocess, "run", timeout)
    with folder_picker._PICKER_LOCK:
        with pytest.raises(ServiceError) as busy:
            folder_picker.pick_directory()
    assert busy.value.status == 409
    with pytest.raises(ServiceError) as timed_out:
        folder_picker.pick_directory()
    assert timed_out.value.status == 504
    assert not folder_picker._PICKER_LOCK.locked()


def test_video_picker_accepts_only_supported_native_files(monkeypatch, tmp_path):
    video = tmp_path / "產線 01.MOV"
    text_path = tmp_path / "readme.txt"
    video.touch()
    text_path.touch()
    output = iter([f"{video}\n".encode(), b"\n", f"{text_path}\n".encode()])
    monkeypatch.setattr(folder_picker, "_dialog_command",
                        lambda prompt, *, extensions: (["video-picker"], None) if ".mov" in extensions else None)
    monkeypatch.setattr(folder_picker.subprocess, "run",
                        lambda command, **_options: subprocess.CompletedProcess(command, 0, next(output), b""))

    assert folder_picker.video_available()
    assert folder_picker.pick_video() == str(video)
    assert folder_picker.pick_video() is None
    with pytest.raises(ServiceError, match="受支援的影片"):
        folder_picker.pick_video()


def test_single_file_picker_checks_the_purpose_and_selected_path(monkeypatch, tmp_path):
    script = tmp_path / "自有腳本.PY"
    checkpoint = tmp_path / "classifier.pth"
    script.touch()
    checkpoint.touch()
    commands = []

    def command_for(prompt, *, extensions, default_dir):
        commands.append((prompt, extensions, default_dir))
        return ["file-picker"], None

    output = iter([f"{script}\n".encode(), b"\n", f"{checkpoint}\n".encode()])
    monkeypatch.setattr(folder_picker, "_dialog_command", command_for)
    monkeypatch.setattr(folder_picker.subprocess, "run",
                        lambda command, **_options: subprocess.CompletedProcess(command, 0, next(output), b""))

    assert folder_picker.pick_file("script", str(script)) == str(script)
    assert folder_picker.pick_file("interpreter", "model:fixture") is None
    with pytest.raises(ServiceError, match="受支援的檔案"):
        folder_picker.pick_file("model")
    with pytest.raises(ServiceError, match="無法辨識檔案用途"):
        folder_picker.pick_file("unexpected")
    assert commands == [
        ("選擇 Python 腳本", (".py",), tmp_path.resolve()),
        ("選擇 Python 執行檔", (), None),
        ("選擇 YOLO 模型檔", (".pt", ".onnx", ".engine"), None),
    ]


def test_folder_picker_endpoint_requires_trusted_session_and_origin(monkeypatch, tmp_path):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "data"))
    service = AnnotationService(tmp_path / "data")
    calls = []

    def picker(purpose, default_path):
        calls.append((purpose, default_path))
        return str(tmp_path) if purpose == "dataset" else None

    monkeypatch.setattr(folder_picker, "available", lambda: True)
    monkeypatch.setattr(folder_picker, "video_available", lambda: True)
    monkeypatch.setattr(folder_picker, "pick_directory", picker)
    monkeypatch.setattr(folder_picker, "pick_video", lambda: str(tmp_path / "video.mov"))
    monkeypatch.setattr(folder_picker, "pick_file", picker)
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(service, "folder-picker-token", tmp_path, set()))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    origin = f"http://127.0.0.1:{port}"
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)

    def request(method, path, *, headers=None, body=None):
        connection.request(method, path, body, headers=headers or {})
        response = connection.getresponse()
        return response.status, json.loads(response.read())

    try:
        status, session = request("GET", "/api/session", headers={"Origin": origin})
        assert status == 200
        assert session == {
            "token": "folder-picker-token",
            "capabilities": {"pick_directory": True, "pick_video": True, "requires_folder_grant": False},
        }

        url = "/api/pick-directory"
        assert request("POST", url, headers={"Origin": origin}, body="{}")[0] == 401
        headers = {"Origin": origin, "X-Annotation-Token": session["token"], "Content-Type": "application/json"}
        assert request("POST", url, headers={**headers, "Origin": "https://untrusted.example"}, body="{}")[0] == 403
        assert request("POST", url, headers={**headers, "Host": "untrusted.example"}, body="{}")[0] == 403
        assert calls == []

        assert request("POST", url, headers=headers, body="{}") == (200, {"path": str(tmp_path)})
        body = json.dumps({"purpose": "model", "default_path": str(tmp_path)})
        assert request("POST", url, headers=headers, body=body) == (200, {"path": None})
        assert request("POST", "/api/pick-video", headers={"Origin": origin}, body="{}")[0] == 401
        assert request("POST", "/api/pick-video", headers=headers, body="{}") == (200, {"path": str(tmp_path / "video.mov")})
        file_body = json.dumps({"purpose": "script", "default_path": str(tmp_path / "adapter.py")})
        assert request("POST", "/api/pick-file", headers={"Origin": origin}, body=file_body)[0] == 401
        assert request("POST", "/api/pick-file", headers={**headers, "Origin": "https://untrusted.example"}, body=file_body)[0] == 403
        assert request("POST", "/api/pick-file", headers=headers, body=file_body) == (200, {"path": None})
        assert calls == [("dataset", None), ("model", str(tmp_path)), ("script", str(tmp_path / "adapter.py"))]
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
