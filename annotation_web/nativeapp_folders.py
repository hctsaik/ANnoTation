"""Redeem NativeApp-managed folder selections inside the local API process."""

from __future__ import annotations

import json
import os
from typing import Any, Callable
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class _NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def managed_resolver() -> Callable[[str], dict[str, Any]] | None:
    app_id = os.environ.get("NATIVEAPP_APP_ID", "").strip()
    instance_id = os.environ.get("NATIVEAPP_INSTANCE_ID", "").strip()
    if not app_id or not instance_id:
        return None
    api = os.environ.get("NATIVEAPP_API", "").rstrip("/")
    opener = build_opener(ProxyHandler({}), _NoRedirects())

    token = os.environ.get("NATIVEAPP_INSTANCE_TOKEN", "").strip()

    def call(action: str, payload: dict, headers: dict) -> dict[str, Any]:
        parsed = urlsplit(api)
        if (
            parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "::1", "localhost"}
            or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment
        ):
            raise ValueError("Missing managed NativeApp Host API")
        # The managed Host owns grant validity. Call its public backend endpoint
        # directly so a separately packaged launcher SDK cannot change the payload.
        request = Request(
            f"{api}/host/grants/{action}", data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", **headers}, method="POST",
        )
        with opener.open(request, timeout=5) as response:
            result = json.loads(response.read(64 * 1024))
        if not isinstance(result, dict):
            raise ValueError("Invalid NativeApp Host response")
        return result

    def resolve(grant_id: str) -> dict[str, Any]:
        payload = {"app_id": app_id, "instance_id": instance_id, "grant_id": grant_id}
        result = call("resolve", payload, {})
        if "lv_handoff" in result and any(result.get(key) != value for key, value in payload.items()):
            raise ValueError("NativeApp returned a grant for another app or instance")
        return result

    def restore(folder: str, scope: dict | None = None) -> str:
        result = call("restore", {"path": folder, "lv_handoff": scope},
                      {"Authorization": "Bearer " + token})
        return result.get("grant_id", "")

    if token:
        resolve.restore = restore
    return resolve
