from types import ModuleType
import sys

from annotation_web.service import AnnotationService


def test_iwisc_tenant_list_uses_host_declared_systems_idempotently(tmp_path, monkeypatch):
    host = ModuleType("core")
    loader = ModuleType("core.external_systems")
    declarations = [{
        "system_name": "Declared system",
        "server_host_name": "https://fixture.invalid/",
        "target_format": "coco",
        "api_token_env": "ANNOTATION_TEST_TENANT_TOKEN",
        "connector_type": "rest",
        "rest_mapping": {"result_path": "/results", "result_method": "PUT"},
    }]
    loader.load_declared_systems = lambda: declarations
    monkeypatch.setitem(sys.modules, "core", host)
    monkeypatch.setitem(sys.modules, "core.external_systems", loader)
    monkeypatch.setenv("ANNOTATION_TEST_TENANT_TOKEN", "fixture-token")

    service = AnnotationService(tmp_path)
    local = service.register_iwisc_tenant({
        "system_name": "Locally registered", "server_host_name": "https://other.invalid",
    })
    original = service.iwisc_tenants()
    declared = next(row for row in original if row["system_name"] == "Declared system")
    assert len(original) == 2
    assert declared["server_host_name"] == "https://fixture.invalid"
    assert declared["has_api_token"] and declared["result_delivery_configured"]
    assert "fixture-token" not in str(original)
    assert service.iwisc_tenants() == original

    def load_invalid_config():
        raise ValueError("private configuration")

    loader.load_declared_systems = load_invalid_config
    assert {row["tenant_id"] for row in service.iwisc_tenants()} == {local["tenant_id"], declared["tenant_id"]}


def test_standalone_loads_the_legacy_and_local_declaration_paths(tmp_path, monkeypatch):
    legacy = tmp_path / "old-workspace"
    local = tmp_path / "new-workspace"
    monkeypatch.setitem(sys.modules, "core.external_systems", None)
    monkeypatch.setenv("CIM_LOG_DIR", str(legacy))
    monkeypatch.setenv("ANNOTATION_TEST_TENANT_TOKEN", "local-fixture-token")
    for root, name in ((legacy, "CIM policy"), (local, "Local policy")):
        (root / "config").mkdir(parents=True)
        (root / "config" / "external_systems.yaml").write_text(
            f"systems:\n  - system_name: {name}\n    server_host_name: https://fixture.invalid/\n"
            "    target_format: xanylabeling\n    api_token_env: ANNOTATION_TEST_TENANT_TOKEN\n",
            encoding="utf-8",
        )

    service = AnnotationService(local)
    declared, = service.iwisc_tenants()
    assert declared["system_name"] == "CIM policy"
    assert declared["has_api_token"] and "local-fixture-token" not in str(declared)
    assert service.iwisc_tenants() == [declared]

    (legacy / "config" / "external_systems.yaml").unlink()
    assert {row["system_name"] for row in service.iwisc_tenants()} == {"CIM policy", "Local policy"}
