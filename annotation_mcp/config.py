from __future__ import annotations

import os
from pathlib import Path

from annotation_runtime import data_root

WORKSPACE_ROOT = Path(os.environ.get("ANNOTATION_WORKSPACE", data_root() / "annotation_workspace")).expanduser()
