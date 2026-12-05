"""Map old absolute media paths to an explicitly selected local directory."""

from pathlib import Path, PurePath, PurePosixPath, PureWindowsPath

from .service import ServiceError


def old_absolute_root(value: object) -> PurePath | None:
    if value in (None, ""):
        return None
    if isinstance(value, str) and value.strip() and "\0" not in value and "://" not in value:
        windows = PureWindowsPath(value.strip())
        root = windows if windows.is_absolute() else PurePosixPath(value.strip())
        if root.is_absolute() and ".." not in root.parts:
            return root
    raise ServiceError(400, "舊版資料夾路徑必須是 Windows 或 macOS／Linux 的絕對路徑。")


def rebased_legacy_path(value: object, former: PurePath | None, root: Path) -> Path | None:
    if former is None or not isinstance(value, str) or not value or "\0" in value:
        return None
    try:
        relative = type(former)(value).relative_to(former)
        if ".." not in relative.parts:
            path = root.joinpath(*relative.parts).resolve()
            if path.is_relative_to(root):
                return path
    except (OSError, ValueError, RuntimeError):
        pass
    return None
