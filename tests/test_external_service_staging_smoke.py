from contextlib import nullcontext
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import Mock
from zipfile import ZipFile

import httpx
from PIL import Image
import pytest

from annotation_web.service import AnnotationService
from scripts import smoke_external_services as smoke


@pytest.mark.parametrize(("filename", "size", "color", "failure"), [
    ("unrelated.png", (11, 17), "red", "CIM reimport fixture filename"),
    ("annotation-staging.png", (11, 17), "#446688", "CIM reimport fixture pixels"),
    ("annotation-staging.png", (48, 36), "red", "CIM reimport fixture pixels"),
    ("annotation-staging.png", (48, 36), "#446688", None),
])
def test_cim_smoke_verifies_the_returned_fixture(tmp_path, monkeypatch, filename, size, color, failure):
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "app"))
    service = AnnotationService()
    image_bytes = BytesIO()
    Image.new("RGB", size, color).save(image_bytes, format="PNG")
    zipped = BytesIO()
    with ZipFile(zipped, "w") as archive:
        archive.writestr(f"images/{filename}", image_bytes.getvalue())

    monkeypatch.setattr(smoke, "sync_submit", lambda *_: {
        "submit_id": "fixture", "mode": "done", "ok_count": 1, "failed_count": 0, "export_upload_status": "ok",
    })
    monkeypatch.setattr(smoke, "query_submissions", lambda *_: {"items": [{"submit_id": "fixture"}]})
    monkeypatch.setattr(service._process("020"), "_download_stream",
                        lambda _url, path, **_limits: path.write_bytes(zipped.getvalue()))
    args = SimpleNamespace(service_url="http://127.0.0.1:9", nt_account="fixture", system_name="SMM",
                           data_type="Issue", dataset_id="fixture", submit=True)

    with pytest.raises(SystemExit, match=failure) if failure else nullcontext():
        smoke._cim(service, tmp_path, args)


@pytest.mark.parametrize(("changes", "failure"), [
    ({"points": [[5, 6], [22, 20]]}, "iWISC remote rectangle"),
    ({"shape_type": "polygon"}, "iWISC remote rectangle"),
    ({}, None),
])
def test_iwisc_smoke_verifies_rectangle_type_and_coordinates(monkeypatch, changes, failure):
    args = SimpleNamespace(service_url="http://127.0.0.1:9", ant_id="fixture", operator="test-operator",
                           token_env=None, claim_and_deliver=True)
    service = Mock(spec=AnnotationService)
    service._remote_service_url.return_value = args.service_url
    service.register_iwisc_tenant.return_value = {"tenant_id": "fixture-tenant"}
    service.iwisc_tasks.return_value = [{"ant_id": args.ant_id, "ant_active": 0}]
    service.create_dataset.return_value = {"manifest_id": "fixture-manifest", "iwisc_task_id": "fixture-task", "item_count": 1}
    service.workspace.return_value = {"items": [{"item_id": "fixture-item"}]}
    service.complete_iwisc_task.return_value = {"delivery": {"status": "ok"}}

    def handle(request):
        if request.url.path == "/tasks/fixture":
            return httpx.Response(200, json={"antActive": 2 if service.complete_iwisc_task.called else 1})
        assert request.url.path == "/tasks/fixture/result"
        return httpx.Response(200, json=[{
            "platform_task_id": "fixture-task", "new_classification": "NG", "annotated_by": args.operator,
            "annotation_json": {"react_sidecars": {"items": {"fixture-item": {
                "classification": "NG", "annotation": {"shapes": [{**smoke._SHAPE, **changes}]},
            }}}},
        }])

    client = httpx.Client(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(smoke.httpx, "Client", lambda **_: client)
    with pytest.raises(SystemExit, match=failure) if failure else nullcontext():
        smoke._iwisc(service, args)
