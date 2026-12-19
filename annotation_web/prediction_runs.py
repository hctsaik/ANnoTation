"""Local prediction evidence. These records never grant permission to apply edits."""
from __future__ import annotations

import json
import re
import sqlite3
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

from . import prelabel


def _text(value: Any) -> bool:
    return (isinstance(value, str) and 0 < len(value.strip()) <= 256 and value.isprintable()
            and not value.startswith(("/", "~", "../")) and "\\" not in value
            and not re.match(r"^[a-zA-Z]:/", value))


def _fraction(value: Any) -> bool:
    return type(value) in (int, float) and 0 <= value <= 1


@dataclass(frozen=True)
class PredictionRun:
    manifest_id: str
    run_id: str
    item_id: str
    image_revision: str
    model_id: str
    model_digest: str
    provider: str
    options_digest: str
    recipe_digest: str | None
    task: str
    iou: float | None
    candidate_floor: float | None
    coverage: str
    status: str
    created_at: str
    label_map: dict[str, str | None]
    candidates: list[dict[str, Any]]
    dependencies: str = "unknown"
    accepted_classification: dict[str,str] | None = None

    def validate(self) -> None:
        if self.accepted_classification is not None:
            raise ValueError("New predictions must not claim acceptance")
        if not all(map(_text, (self.manifest_id, self.run_id, self.item_id, self.model_id, self.image_revision))):
            raise ValueError("Invalid prediction identity")
        if self.provider not in ("yolo", "classifier", "python", "extension") or self.dependencies != "unknown":
            raise ValueError("Invalid source")
        digests = [self.model_digest,self.options_digest]
        if self.recipe_digest is not None:
            digests.append(self.recipe_digest)
        if not all(isinstance(v,str) and re.fullmatch("[a-f0-9]{64}",v) for v in digests):
            raise ValueError("Invalid digest")
        if not _text(self.created_at) or datetime.fromisoformat(self.created_at.replace("Z","+00:00")).tzinfo is None:
            raise ValueError("Missing timestamp")
        if self.task not in ("detection","classification") or self.status not in ("ready","empty","error","skipped"):
            raise ValueError("Invalid task or status")
        if self.coverage not in ("complete","partial","unknown") or (
            self.coverage == "complete" and (self.candidate_floor is None or self.status in ("error","skipped"))
        ) or any(v is not None and not _fraction(v) for v in (self.candidate_floor,self.iou)):
            raise ValueError("Invalid coverage")
        if not isinstance(self.label_map,dict) or any(not _text(k) or (v is not None and not _text(v))
                                                       for k,v in self.label_map.items()):
            raise ValueError("Invalid mapping")
        if not isinstance(self.candidates,list) or bool(self.candidates) != (self.status == "ready"):
            raise ValueError("Invalid candidate status")
        if len(self.candidates) > (1 if self.task == "classification" else 500):
            raise ValueError("Too many candidates")
        keys = {"candidate_id","label","score"}
        if self.task == "detection":
            keys.update(("shape_type","points"))
        seen = set()
        for candidate in self.candidates:
            mask = self.task == "detection" and isinstance(candidate,dict) and candidate.get("shape_type") == "mask"
            if not isinstance(candidate,dict) or set(candidate) != (keys | {"mask"} if mask else keys):
                raise ValueError("Invalid candidate fields")
            identity = candidate["candidate_id"]
            if not _text(identity) or identity in seen or not _text(candidate["label"]):
                raise ValueError("Invalid candidate identity")
            seen.add(identity)
            if not _fraction(candidate["score"]) or candidate["score"] < (self.candidate_floor or 0):
                raise ValueError("Invalid candidate score")
            if self.task == "detection":
                # The provider also validates against the actual oriented image dimensions.
                prelabel.validate_predictions([candidate], 2**31-1, 2**31-1, 0, normalized=True)
            else:
                prelabel.validate_classification(candidate,0)


class PredictionRuns:
    def __init__(self, data_dir: Path):
        self.path = data_dir / "prediction-runs-v1.sqlite3"

    @contextmanager
    def connection(self):
        self.path.parent.mkdir(parents=True,exist_ok=True)
        if self.path.is_symlink():
            raise ValueError("Unsafe history path")
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS runs (
                manifest TEXT, run TEXT, item TEXT, model TEXT, created TEXT, body TEXT,
                PRIMARY KEY (manifest,run,item))""")
            db.execute("""CREATE TABLE IF NOT EXISTS mappings (
                manifest TEXT, run TEXT, labels TEXT, PRIMARY KEY (manifest,run))""")
            yield db

    def add(self, row: PredictionRun) -> None:
        row.validate()
        body = json.dumps(asdict(row),ensure_ascii=False,allow_nan=False,separators=(",",":"))
        if len(body.encode()) > prelabel.MAX_PREVIEW_BYTES:
            raise ValueError("Prediction record too large")
        with self.connection() as db:
            try:
                db.execute("INSERT INTO runs VALUES (?,?,?,?,?,?)",
                           (row.manifest_id,row.run_id,row.item_id,row.model_id,row.created_at,body))
            except sqlite3.IntegrityError as exc:
                raise ValueError("Prediction already recorded") from exc

    def list_runs(self, manifest_id: str, item_ids: Iterable[str], model_id: str | None = None) -> list[PredictionRun]:
        ids = set(item_ids)
        if not ids:
            return []
        with self.connection() as db:
            db.execute("CREATE TEMP TABLE selection (item TEXT PRIMARY KEY)")
            db.executemany("INSERT INTO selection VALUES (?)", ((item,) for item in ids))
            rows = db.execute("""SELECT body, labels FROM runs JOIN selection USING(item) LEFT JOIN mappings USING(manifest,run)
                WHERE manifest=? AND (? IS NULL OR model=?) ORDER BY created DESC, runs.rowid DESC""",
                (manifest_id,model_id,model_id))
            return [self._decode(body, labels) for body, labels in rows]

    @staticmethod
    def _decode(body: str, labels: str | None) -> PredictionRun:
        data = json.loads(body)
        if labels is not None:
            data["label_map"] = json.loads(labels)
        return PredictionRun(**data)

    def get(self, manifest_id: str, run_id: str, item_id: str) -> PredictionRun | None:
        with self.connection() as db:
            row = db.execute("""SELECT body,labels FROM runs LEFT JOIN mappings USING(manifest,run)
                WHERE manifest=? AND run=? AND item=?""",(manifest_id,run_id,item_id)).fetchone()
            return self._decode(*row) if row else None

    def summaries(self, manifest_id: str) -> list[dict]:
        with self.connection() as db:
            rows = db.execute("""SELECT run, MAX(created), model, COUNT(*), body FROM runs
                WHERE manifest=? GROUP BY run ORDER BY MAX(created) DESC""",(manifest_id,))
            return [dict(run_id=run, created_at=created, model_id=model, item_count=count,
                         task=json.loads(body)["task"]) for run,created,model,count,body in rows]

    def sources(self, manifest_id: str, run_id: str) -> tuple[str | None, set[str]]:
        task, labels = None, set()
        with self.connection() as db:
            for body, in db.execute("SELECT body FROM runs WHERE manifest=? AND run=?", (manifest_id,run_id)):
                row = json.loads(body)
                task = row["task"]
                labels.update(c["label"] for c in row["candidates"])
        return task, labels

    def map_labels(self, manifest_id: str, run_id: str, mapping: dict[str, str | None]) -> None:
        if any(not _text(k) or (v is not None and not _text(v)) for k,v in mapping.items()):
            raise ValueError("Invalid mapping")
        with self.connection() as db:
            result = db.execute("""INSERT OR REPLACE INTO mappings SELECT ?,?,? WHERE EXISTS
                (SELECT 1 FROM runs WHERE manifest=? AND run=?)""",
                (manifest_id,run_id,json.dumps(mapping),manifest_id,run_id))
            if not result.rowcount:
                raise ValueError("Unknown run")

    def accepted(self, manifest: str, run: str, item: str, mapping: dict[str,str | None],
                 classification: str | None = None) -> None:
        """Merge only confirmed labels, keeping raw candidates and independent manual mappings."""
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            result = db.execute("""SELECT body,labels FROM runs LEFT JOIN mappings USING(manifest,run)
                WHERE manifest=? AND run=? AND item=?""", (manifest,run,item)).fetchone()
            if not result:
                raise ValueError("Missing history")
            row = self._decode(*result)
            updates = {c["label"]:mapping[c["label"]] for c in row.candidates if c["label"] in mapping}
            if any(v is not None and not _text(v) for v in updates.values()):
                raise ValueError("Invalid target")
            db.execute("INSERT OR REPLACE INTO mappings VALUES (?,?,?)",
                       (manifest,run,json.dumps({**row.label_map,**updates})))
            if classification is not None:
                if row.task != "classification" or row.candidates[0]["candidate_id"] != classification:
                    raise ValueError("Invalid classification")
                body = json.loads(result[0])
                body["accepted_classification"] = {"candidate_id":classification,
                                                   "label":updates[row.candidates[0]["label"]]}
                db.execute("UPDATE runs SET body=? WHERE manifest=? AND run=? AND item=?",
                           (json.dumps(body),manifest,run,item))

    def remove(self, manifest_id: str, run_id: str) -> int:
        with self.connection() as db:
            db.execute("DELETE FROM mappings WHERE manifest=? AND run=?", (manifest_id,run_id))
            return db.execute("DELETE FROM runs WHERE manifest=? AND run=?", (manifest_id,run_id)).rowcount
