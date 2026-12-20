"""Regression checks for private, single-image CV review workspaces."""
import base64
import io
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

from annotation_runtime import _manifest_db as db
from annotation_web.projects import Projects
from annotation_web.service import AnnotationService, ServiceError


class ViewerWorkbenchTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.service = AnnotationService(Path(tmp.name))
        self.projects = Projects(self.service)
        buf = io.BytesIO()
        Image.new("RGB", (200, 100), "white").save(buf, format="PNG")
        self.doc = dict(imageWidth=200, imageHeight=100, imagePath="transport.png", shapes=[])
        self.payload = dict(task="e" * 32, labels=["person", "bear"], annotation=self.doc,
                            preview=base64.b64encode(buf.getvalue()).decode("ascii"))

    def test_private_workbench_edit_and_close(self):
        polygon = dict(label="bear", points=[[20, 10], [100, 80], [5, 70]], shape_type="polygon",
                       flags={}, group_id=None)
        for shapes in ([], [polygon]):
            self.doc["shapes"] = shapes
            handle = self.projects.open_viewer(self.payload)
            mid, iid = handle["manifest"], handle["item"]
            self.assertFalse(self.service.list_manifests())
            workspace = self.service.workspace(mid)
            self.assertEqual(workspace["labels"], self.payload["labels"])
            self.assertEqual(workspace["total"], 1)
            self.assertEqual(workspace["items"][0]["shape_count"], len(shapes))
            self.assertIsNone(self.service.last_work())
            detail = self.service.item_detail(mid, iid)
            self.assertEqual([s["points"] for s in detail["annotation"]["shapes"]],
                             [s["points"] for s in shapes])
            self.projects.close_viewer(handle)
            self.projects.close_viewer(handle)
            self.assertFalse(db.list_manifests(self.service.db_path))
            self.assertFalse(list((self.service.data_dir / "viewer-sessions").iterdir()))

    def test_rejects_wrong_image_or_unrelated_project(self):
        self.doc["imageWidth"] = 1
        with self.assertRaises(ServiceError):
            self.projects.open_viewer(self.payload)
        mid = "a" * 32
        db.create_manifest(self.service.db_path, mid, "existing", "folder", {}, items=[])
        with self.assertRaises(ServiceError):
            self.projects.close_viewer({"manifest": mid})
        self.assertEqual(db.get_manifest(self.service.db_path, mid)["name"], "existing")
