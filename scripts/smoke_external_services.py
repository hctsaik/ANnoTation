"""Check an explicitly supplied disposable CIM or iWISC staging target."""

from __future__ import annotations

import argparse
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
from urllib.parse import quote

import httpx
from PIL import Image

from annotation_web.cim_service_workflow import download_submission, query_submissions, sync_preview, sync_submit
from annotation_web.service import AnnotationService, ServiceError


_LABEL = "annotation-staging-smoke"
_SHAPE = {"label": _LABEL, "shape_type": "rectangle", "points": [[5, 6], [21, 20]]}
_CIM_IMAGE_NAME = "annotation-staging.png"


def _report(**values):
    print(json.dumps(values), flush=True)


def _check(condition, step):
    if not condition:
        raise SystemExit(f"Staging acceptance failed at {step}.")


def _mark(service, manifest_id):
    item = service.workspace(manifest_id)["items"][0]["item_id"]
    service.save_annotation(manifest_id, item, {"shapes": [_SHAPE]})
    service.save_classification(manifest_id, item, "NG")
    return item


def _cim(service, root, args):
    images = root / "synthetic-images"
    images.mkdir()
    fixture_image = Image.new("RGB", (48, 36), "#446688")
    fixture_image.save(images / _CIM_IMAGE_NAME)
    manifest = service.create_dataset({"mode": "local", "folder_path": str(images)})["manifest_id"]
    _mark(service, manifest)

    query = {"service_url": args.service_url, "nt_account": args.nt_account,
             "system_name": args.system_name, "data_type": args.data_type}
    options = {**query, "dataset_id": args.dataset_id, "scope": "full", "export_format": "coco_json",
               "description": "ANnoTation disposable staging smoke"}
    plan = sync_preview(service, manifest, options)
    _check(plan["can_submit"] and plan["scope_count"] == 1, "CIM validate")
    _report(step="cim-preview", included=plan["scope_count"])
    if not args.submit:
        return

    sent = sync_submit(service, manifest, {**options, "preview_id": plan["preview_id"]})
    submit_id = sent.get("submit_id")
    _report(step="cim-submit", submit_id=submit_id, mode=sent["mode"], items=sent.get("ok_count"),
            format_uploaded=sent.get("export_upload_status") == "ok")
    _check(sent["ok_count"] == 1 and sent["failed_count"] == 0 and submit_id, "CIM submit")
    _check(sent["mode"] == "done" and sent["export_upload_status"] == "ok", "CIM COCO upload")
    found = query_submissions(service, query)
    _check(any(row["submit_id"] == submit_id for row in found["items"]), "CIM list submitted batch")
    downloaded = download_submission(service, {**query, "submit_id": submit_id})
    reimported = downloaded["manifest"] or {}
    _check(downloaded["size_bytes"] > 0 and not downloaded["ingest_error"], "CIM download and unpack")
    _check(reimported.get("item_count", 0) > 0, "CIM download and reimport fixture images")
    reimported_id = reimported["manifest_id"]
    fixture_items = [row for row in service.workspace(reimported_id)["items"] if row["name"] == _CIM_IMAGE_NAME]
    _check(len(fixture_items) == 1, "CIM reimport fixture filename")
    payload, _ = service.image(reimported_id, fixture_items[0]["item_id"])
    with Image.open(BytesIO(payload)) as restored_image:
        _check(restored_image.size == fixture_image.size and restored_image.convert("RGB").tobytes() == fixture_image.tobytes(),
               "CIM reimport fixture pixels")
    _report(step="cim-download", submit_id=submit_id, bytes=downloaded["size_bytes"],
            reimported_images=reimported["item_count"])


def _iwisc(service, args):
    token = os.environ.get(args.token_env) if args.token_env else None
    _check(not args.token_env or token, "configured iWISC staging token availability")
    tenant = service.register_iwisc_tenant({
        "system_name": "iWISC staging acceptance",
        "server_host_name": args.service_url, "target_format": "coco", "api_token": token,
        "result_path": "/tasks/{ant_id}/result", "result_method": "POST",
        "result_task_id_field": "platform_task_id",
    })
    tasks = service.iwisc_tasks(tenant["tenant_id"])
    _check(any(row["ant_id"] == args.ant_id and row["ant_active"] == 0 for row in tasks), "iWISC pending task")
    _report(step="iwisc-list", pending_task_found=True)
    if not args.claim_and_deliver:
        return

    root = service._remote_service_url(args.service_url)
    task_path = f"{root}/tasks/{quote(args.ant_id, safe='')}"
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    with httpx.Client(headers=headers, timeout=30) as client:
        manifest = service.create_dataset({
            "mode": "iwisc", "tenant_id": tenant["tenant_id"], "ant_id": args.ant_id, "user_id": args.operator,
        })
        task_id = manifest["iwisc_task_id"]
        _report(step="iwisc-claim", task_id=task_id, imported_images=manifest["item_count"])
        _check(manifest["item_count"] > 0, "iWISC download and import")
        status = client.get(task_path)
        _check(status.is_success and status.json()["antActive"] == 1, "iWISC remote claim")
        item = _mark(service, manifest["manifest_id"])
        completed = service.complete_iwisc_task(manifest["manifest_id"], args.operator, "NG")
        _check(completed["delivery"]["status"] == "ok", "iWISC deliver result")
        status = client.get(task_path)
        _check(status.is_success and status.json()["antActive"] == 2, "iWISC remote completion")
        readback = client.get(f"{task_path}/result")
        _check(readback.is_success, "iWISC remote result readback")
        record = next((row for row in readback.json() if row.get("platform_task_id") == task_id), {})
        _check(record.get("new_classification") == "NG" and record.get("annotated_by") == args.operator,
               "iWISC remote task metadata")
        bundle = record["annotation_json"]["react_sidecars"]["items"][item]
        shapes = bundle["annotation"]["shapes"]
        _check(
            bundle["classification"] == "NG" and isinstance(shapes, list) and len(shapes) == 1
            and isinstance(shapes[0], dict),
            "iWISC remote annotation",
        )
        _check(all(shapes[0].get(key) == value for key, value in _SHAPE.items()), "iWISC remote rectangle")
    _report(step="iwisc-result-verified", task_id=task_id, remote_state=2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="system", required=True)
    cim = subcommands.add_parser("cim", help="Preview a synthetic batch. Submit only when requested.")
    cim.add_argument("--service-url", required=True)
    cim.add_argument("--dataset-id", required=True)
    cim.add_argument("--nt-account", required=True)
    cim.add_argument("--system-name", required=True, choices=["SMM", "iWISC"])
    cim.add_argument("--data-type", required=True, choices=["Issue", "Simulation", "Retrain"])
    cim.add_argument("--submit", action="store_true")
    iwisc = subcommands.add_parser("iwisc", help="Find a pending task. Claim and return results only when requested.")
    iwisc.add_argument("--service-url", required=True)
    iwisc.add_argument("--ant-id", required=True)
    iwisc.add_argument("--operator", required=True)
    iwisc.add_argument("--token-env")
    iwisc.add_argument("--claim-and-deliver", action="store_true")
    args = parser.parse_args()

    try:
        with tempfile.TemporaryDirectory(prefix="annotation-staging-smoke-") as workspace:
            root = Path(workspace)
            service = AnnotationService(root / "app-data")
            if args.system == "cim":
                _cim(service, root, args)
            else:
                _iwisc(service, args)
    except ServiceError as exc:
        raise SystemExit(f"Staging acceptance failed (service status {exc.status}).") from None
    except (KeyError, OSError, TypeError, ValueError, RuntimeError, httpx.HTTPError) as exc:
        raise SystemExit(f"Staging acceptance failed ({type(exc).__name__}).") from None


if __name__ == "__main__":
    main()
