"""Single-file local Python extensions. Registration never imports the module."""
from __future__ import annotations

import ast
import hashlib
import io
import json
import keyword
import math
import os
import re
import sqlite3
import stat
import threading
import time
from contextlib import closing, contextmanager
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any
from uuid import uuid4

from PIL import Image

from . import prelabel
from .extension_runner import run_worker


class ExtensionError(ValueError):
    def __init__(self, message: str, status: int = 400):
        self.status = status
        super().__init__(message)


def _name(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip()) and value.isprintable()


def _literal(node: ast.AST, depth: int = 0) -> Any:
    if depth > 6:
        raise ExtensionError("PLUGIN 宣告階層過深。")
    if isinstance(node, ast.Dict):
        result = {}
        for key,value in zip(node.keys,node.values):
            if not isinstance(key,ast.Constant) or type(key.value) is not str or key.value in result:
                raise ExtensionError("PLUGIN 只接受不重複的字串欄位名稱。")
            result[key.value] = _literal(value,depth+1)
        return result
    if isinstance(node,ast.List):
        return [_literal(value,depth+1) for value in node.elts]
    if isinstance(node,ast.Constant) and type(node.value) in (int,float,str,bool):
        return node.value
    if (isinstance(node,ast.UnaryOp) and isinstance(node.op,(ast.UAdd,ast.USub))
            and isinstance(node.operand,ast.Constant) and type(node.operand.value) in (int,float)):
        return -node.operand.value if isinstance(node.op,ast.USub) else node.operand.value
    raise ExtensionError("請用純資料宣告 PLUGIN，不可執行函式或運算式。")


def _check_signature(tree: ast.Module, kind: str, params: dict) -> None:
    targets = [f for f in tree.body if isinstance(f,(ast.FunctionDef,ast.AsyncFunctionDef)) and f.name == kind]
    if len(targets) != 1 or not isinstance(targets[0],ast.FunctionDef):
        raise ExtensionError(f"請提供唯一的頂層同步函式 {kind}。")
    args = targets[0].args
    inputs = {"image","annotation"} if kind == "inspect" else {"image"}
    declared = inputs | set(params)
    accepted = {a.arg for a in args.args + args.kwonlyargs}
    required = {a.arg for a in args.args[:len(args.args)-len(args.defaults)]}
    required.update(a.arg for a,default in zip(args.kwonlyargs,args.kw_defaults) if default is None)
    if (args.posonlyargs or not inputs <= accepted or not required <= declared
            or (args.kwarg is None and not declared <= accepted)):
        raise ExtensionError(f"請確認 {kind} 的輸入及參數名稱與 PLUGIN 一致。")


def read_manifest(source: bytes) -> dict[str, Any]:
    if not 0 < len(source) <= 256 * 1024:
        raise ExtensionError("請選擇 256 KiB 以內的 Python 檔案。")
    try:
        tree = ast.parse(source.decode("utf-8-sig"),filename="<extension>")
    except (UnicodeError,SyntaxError,ValueError,RecursionError) as exc:
        raise ExtensionError("請確認外掛使用 UTF-8 及正確的 Python 語法。") from exc
    declarations = [node for node in tree.body if isinstance(node,ast.Assign)
                    and len(node.targets)==1 and isinstance(node.targets[0],ast.Name)
                    and node.targets[0].id=="PLUGIN"]
    if len(declarations)!=1:
        raise ExtensionError("請在檔案頂層宣告一次 PLUGIN 字典。")
    declaration = declarations[0]
    for node in ast.walk(tree):
        if isinstance(node,(ast.Name,ast.Subscript,ast.Attribute)) and isinstance(node.ctx,(ast.Store,ast.Del)):
            root = node
            while isinstance(root,(ast.Subscript,ast.Attribute)):
                root=root.value
            if isinstance(root,ast.Name) and root.id=="PLUGIN" and node is not declaration.targets[0]:
                raise ExtensionError("PLUGIN 宣告不能重複或動態修改。")
    value = _literal(declaration.value)
    if not isinstance(value,dict) or type(value.get("api_version")) is not int or value["api_version"]!=1:
        raise ExtensionError("僅支援 PLUGIN api_version = 1。")
    kind = value.get("kind")
    keys = {"api_version","name","id","version","kind","parameters"}
    if kind == "predict":
        keys.add("task")
        if value.get("task") not in ("classification","detection"):
            raise ExtensionError("請指定 predict 的 task 為 detection 或 classification。")
    if kind not in ("enhance","inspect","predict") or set(value)!=keys:
        raise ExtensionError("請檢查 PLUGIN 必填欄位、kind 或多餘欄位。")
    if (not _name(value["name"]) or not _name(value["version"]) or not _name(value["id"])
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}",value["id"])):
        raise ExtensionError("請檢查外掛 id、name 和 version。")
    params = value["parameters"]
    if not isinstance(params,dict) or len(params)>32 or any(
        not name.isidentifier() or keyword.iskeyword(name) or name in ("image","annotation") for name in params
    ):
        raise ExtensionError("parameters 最多 32 項，須為有效且未保留的 Python 參數名稱。")
    _check_signature(tree,kind,params)
    validate_params(value, {})
    return value


def _valid_parameter(rule: dict, value: Any) -> bool:
    kind = rule.get("type")
    if kind == "boolean":
        return set(rule)=={"type","default"} and type(value) is bool
    if kind == "enum":
        choices = rule.get("choices")
        return (set(rule)=={"type","choices","default"} and isinstance(choices,list)
                and bool(choices) and all(map(_name,choices)) and len(set(choices))==len(choices)
                and type(value) is str and value in choices)
    if kind not in ("integer","number") or set(rule)!={"type","min","max","step","default"}:
        return False
    allowed = (int,) if kind=="integer" else (int,float)
    numbers = [rule["min"],rule["max"],rule["step"],value]
    if any(type(v) not in allowed or (type(v) is float and not math.isfinite(v)) for v in numbers):
        return False
    # Use the submitted decimal representation, so 0.3 is exactly three 0.1 steps.
    low,high,step,current = (Fraction(str(v)) for v in numbers)
    return low <= current <= high and step > 0 and (current-low) % step == 0


def validate_params(manifest: dict, supplied: Any) -> dict:
    schema = manifest["parameters"]
    if not isinstance(supplied,dict) or not supplied.keys() <= schema.keys():
        raise ExtensionError("請移除外掛未宣告的參數。")
    result = {}
    for name,rule in schema.items():
        if not isinstance(rule,dict) or not _valid_parameter(rule,rule.get("default")):
            raise ExtensionError(f"請檢查 {name} 的型別、選項、範圍、步進與預設值。")
        value = supplied.get(name,rule["default"])
        if not _valid_parameter(rule,value):
            raise ExtensionError(f"參數 {name} 的值、範圍或步進不符。")
        result[name] = value
    return result


def public_entry(entry: dict) -> dict:
    return {key:entry[key] for key in ("extension_id","digest","manifest","environment_label")}


@dataclass(frozen=True)
class VerifiedSource:
    manifest: dict
    interpreter: str
    source: bytes
    identity: tuple


@dataclass(frozen=True)
class Permit:
    key: str
    session: object | None
    expires: float
    identity: tuple


def _file_identity(info: os.stat_result) -> tuple:
    return info.st_dev,info.st_ino,info.st_size,info.st_ctime_ns,info.st_mtime_ns


class Registry:
    def __init__(self, data_dir: Path):
        self.path = data_dir / "python-extensions-v1.sqlite3"
        self.lock = threading.RLock()
        self.sources: dict[str, tuple] = {}
        self.permits: dict[str, Permit] = {}

    @contextmanager
    def connection(self):
        self.path.parent.mkdir(parents=True,exist_ok=True)
        if self.path.is_symlink():
            raise ExtensionError("請檢查外掛登錄檔。",409)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS extensions (id TEXT PRIMARY KEY, value TEXT)")
            yield db

    def discover(self, folder: Path, grant: dict, session: object | None) -> list[dict]:
        rows = []
        with self.lock:
            now = time.monotonic()
            self.sources = {k:v for k,v in self.sources.items() if now < v[0]}
            for path in sorted(folder.iterdir()):
                if path.suffix.lower() != ".py":
                    continue
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode):
                    continue
                key = uuid4().hex
                self.sources[key] = (now+900,session,grant.copy(),path,info.st_dev,info.st_ino)
                rows.append({"source_id":key,"name":path.name})
        return rows

    def selected(self, key: str, session: object | None, resolve) -> tuple[str,bytes]:
        with self.lock:
            record = self.sources.get(key) if isinstance(key,str) else None
        if not record or time.monotonic() >= record[0] or record[1] is not session:
            raise ExtensionError("外掛清單已過期，請重新選擇資料夾。",403)
        _,_,grant,path,dev,ino = record
        if resolve(grant) != path.parent:
            raise ExtensionError("請重新選擇外掛資料夾。",403)
        fd = os.open(path,os.O_RDONLY | getattr(os,"O_NOFOLLOW",0) | getattr(os,"O_NONBLOCK",0))
        with os.fdopen(fd,"rb") as f:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or (dev,ino)!=(info.st_dev,info.st_ino) or path.is_symlink():
                raise ExtensionError("外掛來源已變更，請重新選取。",409)
            return path.name,f.read(256*1024+1)

    def register(self, manifest: dict, ref: str, digest: str, interpreter: str, confirm: bool) -> dict:
        key = manifest["id"]
        with self.lock,self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            prior = db.execute("SELECT value FROM extensions WHERE id=?",(key,)).fetchone()
            if prior:
                old = json.loads(prior[0])
                if old["digest"]==digest and old["interpreter"]==interpreter:
                    return public_entry(old)
                if not confirm:
                    raise ExtensionError("外掛內容或 Python 環境不同，請確認更新。",409)
            python = Path(interpreter)
            entry = dict(extension_id=key,digest=digest,manifest=manifest,script_ref=ref,
                         interpreter=interpreter,environment_label=f"{python.parent.parent.name} · {python.name}",
                         generation=uuid4().hex)
            db.execute("INSERT OR REPLACE INTO extensions VALUES (?,?)",(key,json.dumps(entry)))
            self._invalidate(key)
            return public_entry(entry)

    def entries(self) -> list[dict]:
        with self.connection() as db:
            return [public_entry(json.loads(row)) for row, in db.execute("SELECT value FROM extensions ORDER BY id")]

    def remove(self, body: dict) -> dict:
        key=body.get("extension_id")
        if not isinstance(key,str):
            raise ExtensionError("請選擇要移除的外掛。")
        with self.lock,self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row=db.execute("SELECT value FROM extensions WHERE id=?",(key,)).fetchone()
            if not row:
                raise ExtensionError("外掛已移除，請重新整理。",404)
            if body.get("digest") != json.loads(row[0])["digest"]:
                raise ExtensionError("外掛已更新，請重新確認。",409)
            db.execute("DELETE FROM extensions WHERE id=?",(key,))
            self._invalidate(key)
            return {"removed":True}

    def _invalidate(self, key: str) -> None:
        self.permits = {token:p for token,p in self.permits.items() if p.key != key}

    def _verify(self, body: dict) -> VerifiedSource:
        key = body.get("extension_id")
        if not isinstance(key,str):
            raise ExtensionError("請先選擇已登錄的外掛。",403)
        with self.connection() as db:
            row=db.execute("SELECT value FROM extensions WHERE id=?",(key,)).fetchone()
        if not row:
            raise ExtensionError("外掛已移除，請重新加入。",409)
        entry=json.loads(row[0])
        digest=entry["digest"]
        if body.get("digest") != digest or not re.fullmatch("[a-f0-9]{64}",digest):
            raise ExtensionError("外掛版本不符，請重新選擇。",409)
        path=self.path.parent/"models"/"python"/(digest+".py")
        interpreter=Path(entry["interpreter"])
        try:
            if path.parent.is_symlink() or path.parent.parent.is_symlink() or not stat.S_ISREG(path.lstat().st_mode):
                raise OSError()
            with path.open("rb") as f:
                source=f.read(256*1024+1)
            if hashlib.sha256(source).hexdigest()!=digest:
                raise OSError()
            if not interpreter.is_file() or not os.access(interpreter,os.X_OK):
                raise OSError()
            identity=(entry["generation"],digest,str(interpreter),_file_identity(interpreter.lstat()),
                      _file_identity(interpreter.stat()))
        except OSError as exc:
            self._invalidate(key)
            raise ExtensionError("腳本或 Python 已變更，請重新加入並授權。",409) from exc
        return VerifiedSource(entry["manifest"],str(interpreter),source,identity)

    def authorize(self, body: dict, session: object | None) -> dict:
        if body.get("trust_local_script") is not True:
            raise ExtensionError("請確認信任本機外掛後再執行。",403)
        with self.lock:
            source=self._verify(body)
            now=time.monotonic()
            self.permits={k:p for k,p in self.permits.items() if p.expires>now and not (
                p.key==body["extension_id"] and p.session is session)}
            token=uuid4().hex
            self.permits[token]=Permit(body["extension_id"],session,now+900,source.identity)
            return {"permit_id":token}

    def _permit(self, body: dict, session: object | None) -> Permit:
        token=body.get("permit_id")
        p=self.permits.get(token) if isinstance(token,str) else None
        if not p or p.session is not session or time.monotonic()>=p.expires:
            raise ExtensionError("執行許可已失效，請重新授權。",403)
        return p

    def remaining(self, credentials: dict, session: object | None) -> float:
        with self.lock:
            self.resolve(credentials,session)
            return max(0.0,self._permit(credentials,session).expires-time.monotonic())

    def revoke(self, body: dict, session: object | None) -> dict:
        with self.lock:
            self._permit(body,session)
            del self.permits[body["permit_id"]]
            return {"revoked":True}

    def resolve(self, body: dict, session: object | None) -> VerifiedSource:
        with self.lock:
            permit=self._permit(body,session)
            if permit.key!=body.get("extension_id"):
                raise ExtensionError("請重新授權這個外掛。",403)
            source=self._verify(body)
            if permit.identity != source.identity:
                self.revoke(body,session)
                raise ExtensionError("執行環境已變更，請重新授權。",409)
            return source


def _issues(result: dict, count: int) -> dict:
    issues=result.get("issues")
    if set(result)!={"issues"} or not isinstance(issues,list) or len(issues)>500:
        raise ExtensionError("inspect 的 issues 必須是最多 500 項的陣列。")
    for index,issue in enumerate(issues):
        prefix=f"issues[{index}]"
        if not isinstance(issue,dict) or issue.keys()-{"code","severity","message","shape_index"}:
            raise ExtensionError(f"請檢查 {prefix} 欄位。")
        for key in ("message","code"):
            if not _name(issue.get(key)):
                raise ExtensionError(f"{prefix}.{key} 必須是非空白文字。")
        if issue.get("severity") not in ("info","warning","error"):
            raise ExtensionError(f"{prefix}.severity 必須是 info、warning 或 error。")
        if "shape_index" in issue and (type(issue["shape_index"]) is not int or not 0<=issue["shape_index"]<count):
            raise ExtensionError(f"{prefix}.shape_index 超出已存圖形範圍。")
    return result


def _prediction(result: dict, task: str, size: tuple[int,int]) -> dict:
    field="predictions" if task=="detection" else "classification"
    optional={"heatmap","candidate_floor","coverage","all_classes","postprocess_matches","top_k","truncated","class_filter"}
    if field not in result or result.keys() - optional - {field}:
        raise ExtensionError(f"請依照 {task} 格式回傳 {field}。")
    if (result.get("coverage","unknown") not in ("unknown","partial","complete") or
            any(type(result[key]) is not bool for key in ("all_classes","postprocess_matches","truncated") if key in result)
            or ("top_k" in result and (type(result["top_k"]) is not int or result["top_k"]<1))
            or ("class_filter" in result and (not isinstance(result["class_filter"],list)
                                              or not all(map(_name,result["class_filter"]))))):
        raise ExtensionError("請檢查 coverage、類別與截斷資訊。")
    try:
        if "heatmap" in result:
            prelabel.validate_heatmap(result["heatmap"],size)
        prelabel.ProviderResult(None,result).coverage(0)
        raw=result[field]
        checked=(prelabel.validate_predictions(raw,*size,0) if task=="detection"
                 else prelabel.validate_classification(raw,0))
    except prelabel.PrelabelError as exc:
        raise ExtensionError(f"{field} 無效。{exc}") from exc
    return {**result,field:checked}


def execute(registry: Registry, credentials: dict, session: object | None, image: Image.Image,
            params: dict, *, annotation: dict | None = None, kind: str | None = None,
            cancel: threading.Event | None = None) -> Image.Image | dict:
    source=registry.resolve(credentials,session)
    manifest=source.manifest
    if kind and kind != manifest["kind"]:
        raise ExtensionError("外掛 kind 與操作不符，請重新選擇。")
    kind=manifest["kind"]
    inputs=validate_params(manifest,params)
    document=None
    if kind=="inspect":
        if not isinstance(annotation,dict) or not isinstance(annotation.get("shapes"),list):
            raise ExtensionError("inspect 需要已儲存的標註副本。")
        name=str(annotation.get("imagePath") or "").replace("\\","/").split("/")[-1]
        document=dict(annotation,imagePath=name,imageData=None)
    data=run_worker(source,image,inputs,annotation=document,cancel=cancel)
    registry.resolve(credentials,session)
    if kind=="enhance":
        try:
            with Image.open(io.BytesIO(data),formats=["PNG"]) as rendered:
                if rendered.size!=image.size or rendered.mode not in ("L","RGB") or rendered.n_frames!=1:
                    raise ValueError
                return rendered.convert("RGB")
        except (OSError,ValueError,Image.DecompressionBombError) as exc:
            raise ExtensionError("enhance 必須是與原圖同尺寸的 RGB 或 L 影像。") from exc
    try:
        result=json.loads(data)
        if not isinstance(result,dict):
            raise ValueError
        json.dumps(result,allow_nan=False,ensure_ascii=False).encode()
    except (ValueError,RecursionError) as exc:
        raise ExtensionError("請回傳可讀取的 JSON 物件。") from exc
    if kind=="inspect":
        return _issues(result,len(document["shapes"]))
    return _prediction(result,manifest["task"],image.size)
