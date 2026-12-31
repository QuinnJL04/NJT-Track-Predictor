"""The retrain gate (docs/archive/real-data-and-model.md §4.6): re-score the app's current
model.json on the new test week."""

from __future__ import annotations

import dataclasses
import json
import random
from datetime import datetime, timezone

import pytest

from penntrack_model.__main__ import EXIT_EXPORT_REFUSED, main
from penntrack_model.data import write_labels_csv
from penntrack_model.evaluate import Evaluation, Metrics, evaluate, examples, split_by_operating_day
from penntrack_model.export import ExportRefused, export, load_current_model, to_json_text
from penntrack_model.holidays import split_holidays
from penntrack_model.keys import LEVELS
from penntrack_model.model import BackoffModel, track_sort_key

TRAINED_AT = datetime(2026, 11, 30, 8, 0, tzinfo=timezone.utc)
PLACEHOLDER = '{ "schema": 0 }\n'


def metrics(top1: float, baseline_top1: float = 0.3) -> Metrics:
    return Metrics(
        top1=top1, top3=0.9, log_loss=1.0, baseline_top1=baseline_top1, calibrated=None, calibrated_rows=0, test_rows=100
    )


def evaluation_with(new_top1: float, current_top1: float | None) -> Evaluation:
    return Evaluation(
        train_days=[],
        test_days=[],
        train_rows=0,
        metrics=metrics(new_top1),
        current=None if current_top1 is None else metrics(current_top1),
    )


def noisy_training_days(labels, fraction: float, seed: int = 1):
    """Replace a fraction of the training days' tracks with random ones; keep the test week."""
    train, test, _, _ = split_by_operating_day(labels)
    tracks = sorted({label.track for label in labels})
    rng = random.Random(seed)
    noisy = [dataclasses.replace(label, track=rng.choice(tracks)) if rng.random() < fraction else label for label in train]
    return noisy + test


@pytest.fixture(scope="module")
def current_model(synthetic_labels) -> BackoffModel:
    """A good model of the same data, standing in for the app's committed model.json."""
    return BackoffModel.fit(examples(synthetic_labels))


# --- The rule ----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("new", "current", "passes"),
    [
        (0.70, None, True),  # no current model (placeholder): nothing to keep up with
        (0.70, 0.60, True),  # better
        (0.62, 0.62, True),  # equal
        (0.60, 0.62, True),  # exactly 0.02 worse is still allowed
        (0.5999, 0.62, False),  # just over 0.02 worse
        (0.40, 0.80, False),
    ],
)
def test_new_top1_must_reach_current_minus_two_points(new, current, passes):
    evaluation = evaluation_with(new, current)
    assert evaluation.keeps_up_with_current is passes
    assert (evaluation.gate_failures() == []) is passes


def test_gate_failures_name_every_reason():
    evaluation = evaluation_with(0.2, 0.8)  # below the baseline (0.3) and the current model
    failures = evaluation.gate_failures()
    assert len(failures) == 2
    assert "baseline" in failures[0]
    assert "current model" in failures[1]


# --- Re-scoring ------------------------------------------------------------------------------


def test_current_model_is_scored_on_the_same_test_week(synthetic_labels):
    regular, _ = split_holidays(synthetic_labels)
    train, _, _, _ = split_by_operating_day(regular)
    same_as_new = BackoffModel.fit(examples(train))
    evaluation = evaluate(synthetic_labels, current_model=same_as_new)
    assert evaluation.current is not None
    assert evaluation.current == evaluation.metrics
    assert evaluation.keeps_up_with_current


def test_without_a_current_model_nothing_is_re_scored(synthetic_labels):
    assert evaluate(synthetic_labels).current is None


def test_export_refuses_a_clearly_worse_model(tmp_path, synthetic_labels, current_model):
    labels = noisy_training_days(synthetic_labels, fraction=0.7)
    evaluation = evaluate(labels, current_model=current_model)
    assert evaluation.beats_baseline  # so only the retrain gate can refuse it
    assert not evaluation.keeps_up_with_current
    with pytest.raises(ExportRefused, match="current model"):
        export(labels, tmp_path, TRAINED_AT, report_dir=tmp_path / "reports", current_model=current_model)
    assert not (tmp_path / "model.json").exists()
    report = (tmp_path / "reports" / "2026-11-30.md").read_text(encoding="utf-8")
    assert "Current model.json, re-scored" in report
    assert "FAILED" in report


def test_export_accepts_a_comparable_model(tmp_path, synthetic_labels, current_model):
    result = export(synthetic_labels, tmp_path, TRAINED_AT, current_model=current_model)
    assert result.evaluation.current is not None
    assert result.model_path.exists()


# --- Loading the app's model.json ---------------------------------------------------------------


def test_placeholder_means_no_current_model(tmp_path):
    path = tmp_path / "model.json"
    path.write_text(PLACEHOLDER, encoding="utf-8")
    assert load_current_model(path) is None


def test_trained_model_json_is_loaded(tmp_path, synthetic_labels):
    exported = export(synthetic_labels, tmp_path, TRAINED_AT)
    loaded = load_current_model(exported.model_path)
    assert loaded is not None
    assert loaded.tracks == BackoffModel.fit(examples(synthetic_labels)).tracks


def test_unknown_schema_is_an_error(tmp_path):
    path = tmp_path / "model.json"
    path.write_text(json.dumps({"schema": 2}), encoding="utf-8")
    with pytest.raises(ValueError):
        load_current_model(path)


# --- A backoff-v1 model.json (before recency weighting) --------------------------------------------


def v1_document(model: BackoffModel) -> dict:
    """What a backoff-v1 export looked like: integer counts, no half-life, no reference date."""
    return {
        "schema": 1,
        "model": "backoff-v1",
        "trainedAt": "2026-11-23T08:00:00Z",
        "data": {"from": "2026-11-02", "to": "2026-11-22", "labels": 1, "operatingDays": 1},
        "params": {"alpha": 3},
        "tracks": model.tracks,
        "counts": {
            level: {key: {t: model.counts[level][key][t] for t in sorted(tracks, key=track_sort_key)}
                    for key, tracks in sorted(model.counts[level].items())}
            for level in LEVELS
        },
        "metrics": {"top1": 0.8, "top3": 0.9, "logLoss": 1.0, "baselineTop1": 0.4, "calibrated": None},
    }


def test_a_backoff_v1_model_json_is_re_scored_as_committed(tmp_path, synthetic_labels):
    labels, _ = split_holidays(synthetic_labels)
    v1 = BackoffModel.fit(examples(labels), half_life_days=0)
    path = tmp_path / "model.json"
    path.write_text(to_json_text(v1_document(v1)), encoding="utf-8")
    loaded = load_current_model(path)
    assert loaded is not None
    assert loaded.half_life_days == 0 and loaded.reference_date is None
    assert loaded.counts == v1.counts
    evaluation = evaluate(synthetic_labels, current_model=loaded)
    assert evaluation.current is not None
    assert evaluation.keeps_up_with_current
    result = export(synthetic_labels, tmp_path / "out", TRAINED_AT, current_model=loaded)
    assert json.loads(result.model_path.read_text(encoding="utf-8"))["model"] == "backoff-v2"


# --- CLI ----------------------------------------------------------------------------------------


def test_cli_current_model_option(tmp_path, synthetic_labels, current_model):
    # Like the workflow: the app's model.json is both the current model and the output.
    app = tmp_path / "app"
    app.mkdir()
    app_model = app / "model.json"
    app_model.write_text(PLACEHOLDER, encoding="utf-8")
    good = tmp_path / "labels.csv"
    write_labels_csv(synthetic_labels, good)
    options = ["--report-dir", str(tmp_path / "reports"), "--current-model", str(app_model)]

    # Placeholder: only the baseline gate applies, and the trained model replaces it.
    assert main(["export", "--labels", str(good), "--out-dir", str(app)] + options) == 0
    assert json.loads(app_model.read_text(encoding="utf-8"))["schema"] == 1

    # A clearly better current model: refused with exit code 3, nothing written.
    app_model.write_text(
        to_json_text({"schema": 1, "params": {"alpha": 3}, "tracks": current_model.tracks, "counts": current_model.counts}),
        encoding="utf-8",
    )
    before = app_model.read_text(encoding="utf-8")
    worse = tmp_path / "worse.csv"
    write_labels_csv(noisy_training_days(synthetic_labels, fraction=0.7), worse)
    assert main(["export", "--labels", str(worse), "--out-dir", str(app)] + options) == EXIT_EXPORT_REFUSED
    assert app_model.read_text(encoding="utf-8") == before
    assert main(["evaluate", "--labels", str(worse)] + options) == 0  # evaluate reports, never refuses
