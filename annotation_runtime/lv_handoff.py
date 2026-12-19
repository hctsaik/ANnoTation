"""Validate the exact staged image set authorized by the NativeApp Host."""

import hashlib
import json
import os
import re
import stat
from pathlib import Path

HANDOFF_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png"}
IMAGE_OPEN_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)


def authorized_scope(value, handoff_id: str) -> dict:
    if not isinstance(value, dict) or value.get("handoff_id") != handoff_id:
        raise ValueError("Invalid LV handoff identity")
    count, digest = value.get("image_count"), value.get("images_sha256")
    if type(count) is not int or not 1 <= count <= 10000:
        raise ValueError("Invalid LV handoff image count")
    if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("Invalid LV handoff digest")
    return {"handoff_id": handoff_id, "image_count": count, "images_sha256": digest}


def staged_images(folder: Path, scope: dict, *, verify_bytes: bool = True) -> list[Path]:
    handoff_id = scope.get("handoff_id")
    if (
        not isinstance(handoff_id, str) or not HANDOFF_ID.fullmatch(handoff_id)
        or folder.name != "images" or folder.parent.name != handoff_id
        or folder.parent.parent.name != "lv_labeling_handoff"
        or not folder.is_absolute() or folder.resolve(strict=True) != folder or not folder.is_dir()
    ):
        raise ValueError("Invalid LV handoff location")
    entries = list(folder.iterdir())
    if any(entry.is_symlink() for entry in entries):
        raise ValueError("Linked LV handoff entry")
    images = sorted(entry for entry in entries if entry.suffix.lower() in IMAGE_SUFFIXES)
    if len(images) != scope["image_count"] or len({image.stem for image in images}) != len(images):
        raise ValueError("LV handoff image names differ from the grant")

    fingerprints = []
    for image in images:
        if "\\" in image.name or any(ord(char) < 32 for char in image.name):
            raise ValueError("Invalid LV handoff image name")
        if not stat.S_ISREG(image.lstat().st_mode):
            raise ValueError("Nonregular LV handoff image")
        if not verify_bytes:
            continue
        with os.fdopen(os.open(image, IMAGE_OPEN_FLAGS), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("Nonregular LV handoff image")
            digest = hashlib.sha256()
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        fingerprints.append((image.name, digest.hexdigest()))
    encoded = json.dumps(sorted(fingerprints), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if verify_bytes and hashlib.sha256(encoded).hexdigest() != scope["images_sha256"]:
        raise ValueError("LV handoff image contents differ from the grant")
    return images


def class_options(folder: Path, scope: dict) -> list[str]:
    """Only read the fixed palette beside this verified batch's images."""
    if (folder.parent.name != scope["handoff_id"] or folder.name != "images"
            or folder.parent.parent.name != "lv_labeling_handoff" or folder.resolve() != folder):
        return []
    palette = folder.parent / "classes.txt"
    try:
        with os.fdopen(os.open(palette, IMAGE_OPEN_FLAGS), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return []
            raw = stream.read(1_000_001)
        if len(raw) > 1_000_000:
            return []
        return list(dict.fromkeys(line.strip() for line in raw.decode("utf-8-sig").splitlines() if line.strip()))
    except (OSError, UnicodeError):
        return []
