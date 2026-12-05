"""External-system declarations in standalone and CIM-hosted workspaces."""

from importlib import import_module
import logging
import os
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from domain.services import AnnotationService


_logger = logging.getLogger(__name__)


def _standalone_declarations(data_dir: Path) -> list[dict]:
    legacy_dir = os.environ.get("CIM_LOG_DIR")
    roots = (Path(legacy_dir).expanduser(), data_dir) if legacy_dir else (data_dir,)
    for root in roots:
        config = root / "config" / "external_systems.yaml"
        try:
            content = config.read_text(encoding="utf-8")
        except FileNotFoundError:
            continue
        import yaml

        data = yaml.safe_load(content) or {}
        if not isinstance(data, dict):
            raise ValueError("Invalid external-system declaration file")
        return data.get("systems", [])
    return []


def sync_host_external_systems(service: "AnnotationService", data_dir: Path) -> None:
    try:
        try:
            loader = import_module("core.external_systems")
        except ModuleNotFoundError as exc:
            if exc.name not in {"core", "core.external_systems"}:
                raise
            declared = _standalone_declarations(data_dir)
        else:
            declared = loader.load_declared_systems()
        if declared is None:
            return
        if not isinstance(declared, list) or not all(isinstance(entry, dict) for entry in declared):
            raise ValueError("Invalid external-system declarations")
        service.sync_external_systems(declared)
    except Exception:
        _logger.warning("Could not load declared external systems.")
