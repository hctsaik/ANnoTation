from dataclasses import replace

import pytest

from annotation_web.prediction_runs import PredictionRun, PredictionRuns


def record(**fields):
    return replace(PredictionRun(
        manifest_id="m1", run_id="r1", item_id="i1", image_revision="img1", task="detection",
        model_id="detector", model_digest="a"*64, provider="python", options_digest="b"*64,
        recipe_digest=None, iou=None, candidate_floor=.25, coverage="complete", status="ready",
        created_at="2026-01-01T00:00:00Z", label_map={"defect":"scratch"},
        candidates=[dict(candidate_id=f"c{i}", score=score, label="defect",
                         shape_type="rectangle", points=[[10,20],[40,60]])
                    for i,score in enumerate([.4,.59999,.6,.95])],
    ), **fields)


def test_prediction_run_key_reopen_and_scoped_removal(tmp_path):
    sidecar = tmp_path / "a.json"
    sidecar.write_text("original")
    store = PredictionRuns(tmp_path / "app")
    for row in [record(), record(item_id="i2"), record(manifest_id="m2"),
                record(run_id="r2", model_id="other", created_at="2026-01-02T00:00:00Z")]:
        store.add(row)
    with pytest.raises(ValueError):
        store.add(record(label_map={}))
    store = PredictionRuns(tmp_path / "app")
    assert store.list_runs("m1", ["i1"], "detector") == [record()]
    assert [r.run_id for r in store.list_runs("m1", ["i1"])] == ["r2","r1"]
    assert store.list_runs("m1", []) == []
    assert store.remove("m1","r1") == 2
    assert store.list_runs("m1", ["i1","i2"], "detector") == []
    assert store.list_runs("m2", ["i1"]) == [record(manifest_id="m2")]
    assert len(store.list_runs("m1", ["i1"])) == 1
    assert sidecar.read_text() == "original"


@pytest.mark.parametrize("fields", [
    dict(model_id="/private/model.pt"), dict(model_digest="weights.pt"), dict(provider="demo"),
    dict(status="skipped"),dict(coverage="complete",candidate_floor=None),dict(iou=1.1),
    dict(candidates=[]),dict(candidates=record().candidates*2),dict(task="classification"),
    *[dict(candidates=[dict(record().candidates[0],**bad)]) for bad in [
        dict(permit_id="private"),dict(imageData="image"),dict(label="../data"),
        dict(points=[[1,2]]),dict(score=float("nan")),dict(score=False),dict(score=.1)]],
])
def test_run_validation_before_insert(tmp_path,fields):
    db = PredictionRuns(tmp_path)
    with pytest.raises(ValueError):
        db.add(record(**fields))
    assert not db.list_runs("m1", ["i1"])
