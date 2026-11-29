"""Small, ephemeral image previews for the workbench queue."""

from functools import lru_cache
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageOps


_MAX_EDGE = 160
_MAX_PIXELS = 48_000_000


def thumbnail_jpeg(path: Path) -> bytes:
    info = path.stat()
    # Replacing or editing the source invalidates its cached thumbnail.
    signature = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    return _render_jpeg(path, signature)


@lru_cache(maxsize=256)
def _render_jpeg(path: Path, _signature: tuple[int, int, int, int, int]) -> bytes:
    with Image.open(path) as source:
        if source.width * source.height > _MAX_PIXELS:
            raise ValueError("Image is too large for a thumbnail")
        source.thumbnail((_MAX_EDGE, _MAX_EDGE), Image.Resampling.LANCZOS)
        preview = ImageOps.exif_transpose(source)
        if "A" in preview.getbands() or "transparency" in preview.info:
            transparent = preview.convert("RGBA")
            rgb = Image.new("RGB", preview.size, "#eef3f0")
            rgb.paste(transparent, mask=transparent.getchannel("A"))
        else:
            rgb = preview.convert("RGB")
        buffer = BytesIO()
        rgb.save(buffer, format="JPEG", quality=78, optimize=True)
        return buffer.getvalue()
