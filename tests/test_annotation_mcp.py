import asyncio
import json
from pathlib import Path
import sys

import pytest

from annotation_web.service import AnnotationService


def test_stdio_registers_workspace_tenant_without_disclosing_token(tmp_path):
    pytest.importorskip("mcp")
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    async def exercise():
        parameters = StdioServerParameters(
            command=sys.executable,
            args=["-m", "annotation_mcp.server"],
            cwd=Path(__file__).resolve().parents[1],
            env={"APP_DATA_DIR": str(tmp_path)},
        )
        async with stdio_client(parameters) as (incoming, outgoing):
            async with ClientSession(incoming, outgoing) as client:
                await client.initialize()
                available = {tool.name for tool in (await client.list_tools()).tools}
                assert {"register_tenant", "annotation_prepare_xanylabeling_project", "annotation_list_datasets"} <= available
                result = await client.call_tool("register_tenant", {
                    "system_name": "Fixture system",
                    "server_host_name": "https://fixture.invalid",
                    "target_format": "coco",
                    "api_token": "fixture-token",
                })
                assert not result.isError
                wire = result.content[0].text
                record = json.loads(wire)
                assert record["ok"] and record["data"]["system_name"] == "Fixture system"
                assert "fixture-token" not in wire and "api_token" not in record["data"]
                return record["data"]["tenant_id"]

    tenant_id = asyncio.run(exercise())
    rows = AnnotationService(tmp_path).iwisc_tenants()
    assert [(row["tenant_id"], row["has_api_token"]) for row in rows] == [(tenant_id, True)]
