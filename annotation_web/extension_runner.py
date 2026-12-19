"""Disposable process for a trusted extension. This is not an OS sandbox."""
from __future__ import annotations

import json
import os
from pathlib import Path
import runpy
import stat
import subprocess
import tempfile
import time
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from PIL.Image import Image
    from threading import Event
    from .extensions import VerifiedSource


def _worker() -> None:
    from PIL import Image
    request = json.loads(Path("input.json").read_bytes())
    with Image.open("image.png") as source:
        image = source.convert("RGB")
    kind = request["kind"]
    kwargs = dict(request["params"],image=image)
    if kind=="inspect":
        kwargs["annotation"] = request["annotation"]
    entry = runpy.run_path("plugin.py")[kind]
    result = entry(**kwargs)
    if kind == "enhance":
        if not isinstance(result,Image.Image) or result.mode not in ("RGB","L") or result.size != image.size:
            raise SystemExit(42)
        with open("result.png","xb") as output:
            result.save(output,format="PNG")
    else:
        with open("result.json","x",encoding="utf-8") as output:
            json.dump(result,output,ensure_ascii=False,allow_nan=False)


def _read_result(path: Path, limit: int) -> bytes:
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError("結果必須是一般檔案。")
    fd = os.open(path,os.O_RDONLY | getattr(os,"O_NOFOLLOW",0) | getattr(os,"O_NONBLOCK",0))
    with os.fdopen(fd,"rb") as output:
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= limit:
            raise ValueError("請減少外掛輸出並檢查格式。")
        data=output.read(limit+1)
        if len(data)!=info.st_size:
            raise ValueError("外掛結果不完整，請重新試跑。")
        return data


def run_worker(source: VerifiedSource, image: Image, params: dict, *, annotation: dict | None = None,
               timeout: float = 60, cancel: Event | None = None) -> bytes:
    from . import prelabel
    from .extensions import ExtensionError

    def check_cancelled():
        if cancel and cancel.is_set():
            raise ExtensionError("外掛已取消，可以重新試跑。",409)

    check_cancelled()
    kind=source.manifest["kind"]
    try:
        with tempfile.TemporaryDirectory(prefix="annotation-extension-") as temp:
            root=Path(temp)
            (root/"plugin.py").write_bytes(source.source)
            payload={"kind":kind,"params":params}
            if kind=="inspect":
                payload["annotation"]=annotation
            (root/"input.json").write_text(json.dumps(payload,allow_nan=False),encoding="utf-8")
            # Rebuild from pixels so EXIF, filename and private image metadata don't follow.
            from PIL import Image as PILImage
            PILImage.frombytes("RGB",image.size,image.convert("RGB").tobytes()).save(root/"image.png")
            env={k:os.environ[k] for k in ("PATH","SYSTEMROOT","LANG","LC_ALL") if k in os.environ}
            env.update(TMPDIR=temp,TMP=temp,TEMP=temp,HOME=temp)
            with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
                process=subprocess.Popen(
                    [source.interpreter,"-I","-B","-u","-X","utf8",str(Path(__file__).resolve())],
                    cwd=root,env=env,stdin=subprocess.DEVNULL,stdout=out,stderr=err,
                    shell=False,start_new_session=os.name!="nt")
                deadline=time.monotonic()+min(60,timeout)
                with process:
                    try:
                        while True:
                            check_cancelled()
                            for name,file in (("stdout",out),("stderr",err)):
                                if os.fstat(file.fileno()).st_size>512*1024:
                                    raise ExtensionError(f"外掛 {name} 超出 512 KiB，請減少輸出。")
                            if process.returncode is not None:
                                break
                            remaining=deadline-time.monotonic()
                            if remaining<=0:
                                raise ExtensionError("外掛執行逾時，請縮短運算後重試。",408)
                            try:
                                process.wait(timeout=min(.04,remaining))
                            except subprocess.TimeoutExpired:
                                continue
                    finally:
                        # Also end any children still attached to the worker's process group.
                        prelabel._stop_script(process)
                if process.returncode==42 and kind=="enhance":
                    raise ExtensionError("enhance 必須回傳與原圖同尺寸的 RGB 或 L 影像。")
                if process.returncode:
                    err.seek(0)
                    missing=prelabel._MISSING_MODULE.search(err.read().decode("utf-8","replace"))
                    if missing:
                        raise ExtensionError(f"請在選定的 Python 安裝 {missing[1]} 後重試。")
                    raise ExtensionError("外掛執行失敗，請檢查函式、參數及回傳格式後重試。")
            check_cancelled()
            if kind=="enhance":
                return _read_result(root/"result.png",image.width*image.height*4+1024*1024)
            return _read_result(root/"result.json",4*1024*1024)
    except ExtensionError:
        raise
    except (OSError,ValueError,TypeError,RecursionError) as exc:
        raise ExtensionError("請確認 Python 環境及外掛結果，JSON 上限為 4 MiB。") from exc


if __name__ == "__main__":
    _worker()
