"""Drive the installed X-AnyLabeling GUI via Qt in the opt-in Playwright run."""

import json
import os
from pathlib import Path
import sys
import time
import traceback


def install_driver(directory):
    import anylabeling.app  # Initialize the official CLI's runtime environment first.
    from PyQt6 import QtCore, QtTest, QtWidgets

    target = Path(sys.argv[sys.argv.index("--filename") + 1])
    folder = target.is_dir()
    managed = "--work-dir" in sys.argv
    if folder and "xany-clips" in target.parts:
        first = next(iter(sorted(target.glob("frame_*.json"))))
        name = "video-clip" if json.loads(first.read_text(encoding="utf-8"))["shapes"] else "video-starter"
    elif folder:
        name = "browse" if (directory / "folder.json").exists() else "folder"
    else:
        name = "jump" if "external-tool-sessions" in target.parts else "single"
    result = directory / f"{name}.json"
    if not managed:
        # Keep the installed tool's ordinary user profile out of this test.
        profile = directory / "single-profile"
        profile.mkdir()
        sys.argv.extend(["--work-dir", str(profile)])

    native_settings = QtCore.QSettings

    class TestSettings(native_settings):
        def __init__(self, *args):
            if args == ("anylabeling", "anylabeling"):
                args = (str(directory / f"{name}.ini"), native_settings.Format.IniFormat)
            super().__init__(*args)

    QtCore.QSettings = TestSettings
    from anylabeling.views.mainwindow import MainWindow

    original_init = MainWindow.__init__

    def initialize(window, *args, **kwargs):
        original_init(window, *args, **kwargs)
        view = window.labeling_widget.view
        canvas = view.canvas
        deadline = time.monotonic() + 75

        def finish():
            image = Path(view.filename)
            expected = "dent" if folder else "scratch"
            sidecar = image.with_suffix(".json")
            annotation = json.loads(sidecar.read_text(encoding="utf-8"))
            assert annotation["shapes"][-1]["label"] == expected, annotation
            screenshot = directory / f"{name}.png"
            assert window.grab().save(str(screenshot))
            publish({
                "title": window.windowTitle(),
                "platform": window.app.platformName(),
                "version": window.app.applicationVersion(),
                "image": str(image),
                "annotation": annotation,
                "files": [view.file_list_widget.item(index).text() for index in range(view.file_list_widget.count())],
            })
            if name in {"single", "browse", "video-clip", "video-starter"}:
                window.close()

        def publish(value):
            temporary = result.with_suffix(".tmp")
            temporary.write_text(json.dumps(value), encoding="utf-8")
            temporary.replace(result)

        def draw():
            try:
                if not (window.isVisible() and view.filename and canvas.pixmap and not canvas.pixmap.isNull()):
                    if time.monotonic() > deadline:
                        raise TimeoutError("X-AnyLabeling did not display the requested image")
                    QtCore.QTimer.singleShot(250, draw)
                    return
                image = Path(view.filename)
                assert image.parent == target if folder else image == target
                width, height = canvas.pixmap.width(), canvas.pixmap.height()
                assert width >= 300 and height >= 200
                if name == "browse":
                    assert [shape.label for shape in canvas.shapes] == ["scratch", "dent"]
                    finish()
                    return
                assert [shape.label for shape in canvas.shapes] == (["scratch"] if folder and name != "video-starter" else [])
                first = (0.52, 0.48) if folder else (0.12, 0.19)
                second = (0.86, 0.79) if folder else (0.41, 0.44)
                view.actions.create_rectangle_mode.trigger()

                def click(position):
                    point = QtCore.QPointF(width * position[0], height * position[1])
                    pixel = ((point + canvas.offset_to_center()) * canvas.scale).toPoint()
                    QtTest.QTest.mouseMove(canvas, pixel)
                    QtTest.QTest.mouseClick(canvas, QtCore.Qt.MouseButton.LeftButton, pos=pixel)

                def enter_label():
                    dialog = view.label_dialog
                    if not dialog.isVisible():
                        return
                    dialog.edit.setFocus()
                    dialog.edit.selectAll()
                    QtTest.QTest.keyClicks(dialog.edit, "dent" if folder else "scratch")
                    QtTest.QTest.keyClick(dialog.edit, QtCore.Qt.Key.Key_Return)
                    if dialog.isVisible():
                        dialog.validate()

                click(first)
                QtCore.QTimer.singleShot(150, enter_label)
                click(second)
                view.actions.save.trigger()
                QtCore.QTimer.singleShot(300, verify)
            except Exception:
                fail()

        def fail():
            error = traceback.format_exc()
            print(error, file=sys.stderr, flush=True)
            publish({"error": error})
            window.close()

        def verify():
            try:
                finish()
            except Exception:
                fail()

        # The folder process normally closes via React. This only handles failed test runs.
        cleanup = QtCore.QTimer(window)
        cleanup.timeout.connect(lambda: window.close() if not directory.exists() else None)
        cleanup.start(1000)
        QtCore.QTimer.singleShot(250, draw)

    MainWindow.__init__ = initialize


if os.environ.get("ANNOTATION_XANY_QT_OUTPUT") and Path(sys.argv[0]).name == "xanylabeling" and "--filename" in sys.argv:
    install_driver(Path(os.environ["ANNOTATION_XANY_QT_OUTPUT"]))
