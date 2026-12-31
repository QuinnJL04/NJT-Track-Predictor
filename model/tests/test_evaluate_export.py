"""Evaluation, the export gate, model.json / golden.json, and the shared fixtures."""

from __future__ import annotations

import dataclasses
import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from penntrack_model import time as nytime
from penntrack_model.__main__ import EXIT_EXPORT_REFUSED, EXIT_NOT_ENOUGH_DATA, main
from penntrack_model.data import Observation, read_labels_csv, write_labels_csv
from penntrack_model.evaluate import NotEnoughData, evaluate, operating_days
from penntrack_model.export import MAX_MODEL_BYTES, ExportRefused, export, load_model
from penntrack_model.fixtures import KEY_CASES, build_keys, write_fixtures
from penntrack_model.holidays import split_holidays
from penntrack_model.keys import LEVELS, features_for
from penntrack_model.synthetic import generate_labels

TRAINED_AT = datetime(2026, 11, 30, 8, 0, tzinfo=timezone.utc)
SHARED_FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "model"


# --- Synthetic data ----------------------------------------------------------------------


def test_synthetic_data_is_deterministic_and_long_enough(synthetic_labels):
    assert generate_labels() == synthetic_labels
    days = operating_days(synthetic_labels)
    assert len(days) >= 21
    kinds = {nytime.daytype(day) for day in days}
    assert kinds == {"weekday", "saturday", "sunday"}
    # Some trains leave after midnight: departure date differs from operating day.
    assert any(label.features().departure_date != label.features().operating_day for label in synthetic_labels)


def test_labels_csv_round_trip(tmp_path, synthetic_labels):
    path = tmp_path / "labels.csv"
    write_labels_csv(synthetic_labels, path)
    assert read_labels_csv(path) == synthetic_labels
    header = path.read_text(encoding="utf-8").splitlines()[0]
    assert header == (
        "train_number,departure_date,line,line_code,destination,"
        "scheduled_departure,track,first_captured_at,captured_at"
    )


# --- Evaluation and the gate ---------------------------------------------------------------


def test_cold_start_refuses_with_fewer_than_14_operating_days(tmp_path):
    labels = generate_labels(days=13)
    with pytest.raises(NotEnoughData):
        evaluate(labels)
    with pytest.raises(NotEnoughData):
        export(labels, tmp_path, TRAINED_AT)
    assert not (tmp_path / "model.json").exists()


def test_fourteen_days_is_enough():
    evaluation = evaluate(generate_labels(days=14))
    assert len(evaluation.train_days) == 7
    assert len(evaluation.test_days) == 7


def test_split_holds_out_the_last_seven_operating_days(synthetic_labels):
    evaluation = evaluate(synthetic_labels)
    regular, _ = split_holidays(synthetic_labels)
    days = operating_days(regular)
    assert evaluation.test_days == days[-7:]
    assert evaluation.train_days == days[:-7]
    assert evaluation.train_rows + evaluation.metrics.test_rows == len(regular)


def test_metrics_are_sane_and_beat_the_baseline(synthetic_labels):
    m = evaluate(synthetic_labels).metrics
    assert 0 <= m.baseline_top1 < m.top1 <= m.top3 <= 1
    assert m.log_loss > 0
    assert m.calibrated is not None and m.calibrated_rows > 0


def test_export_gate_refuses_when_model_does_not_beat_baseline(tmp_path, synthetic_labels):
    # Every line always uses one track: the baseline is perfect, so the model can only tie.
    line_track = {"NE": "1", "NC": "2", "ME": "8", "MC": "7", "GS": "12"}
    boring = [dataclasses.replace(label, track=line_track[label.line_code]) for label in synthetic_labels]
    evaluation = evaluate(boring)
    assert evaluation.metrics.top1 == evaluation.metrics.baseline_top1 == 1.0
    assert not evaluation.beats_baseline
    with pytest.raises(ExportRefused):
        export(boring, tmp_path, TRAINED_AT)
    assert not (tmp_path / "model.json").exists()


def test_stub_comparison_uses_test_week_observations(synthetic_labels):
    test_label = synthetic_labels[-1]
    observations = [
        Observation(test_label.train_number, test_label.departure_date, [{"track": test_label.track, "p": 0.5}]),
        Observation("nope", "2026-01-01", [{"track": "1", "p": 0.5}]),
        Observation(test_label.train_number, test_label.departure_date, None),
    ]
    stub = evaluate(synthetic_labels, observations).stub
    assert stub is not None
    assert (stub.rows, stub.top1) == (1, 1.0)


# --- Export ------------------------------------------------------------------------------------


@pytest.fixture(scope="module")
def exported(tmp_path_factory):
    out = tmp_path_factory.mktemp("export")
    result = export(generate_labels(), out, TRAINED_AT, report_dir=out / "reports")
    return result


def test_model_json_shape(exported):
    document = json.loads(exported.model_path.read_text(encoding="utf-8"))
    assert list(document) == ["schema", "model", "trainedAt", "data", "params", "tracks", "counts", "metrics"]
    assert document["schema"] == 1
    assert document["model"] == "backoff-v2"
    assert document["trainedAt"] == "2026-11-30T08:00:00Z"
    assert document["data"] == {
        "from": "2026-11-02",
        "to": "2026-11-29",
        "labels": 2771,
        "operatingDays": 25,
        "referenceDate": "2026-11-29",
    }
    assert document["params"] == {"alpha": 3, "halfLifeDays": 28}
    assert document["tracks"] == [str(n) for n in range(1, 15)]
    assert list(document["counts"]) == list(LEVELS)
    assert list(document["counts"]["global"]) == [""]
    # Weighted: 2771 labels, all at most 27 days old, count between 2771 * 0.5 ** (27/28) and 2771.
    assert 2771 * 0.5 ** (27 / 28) < sum(document["counts"]["global"][""].values()) < 2771
    for table in document["counts"].values():
        for tracks in table.values():
            assert set(tracks) <= set(document["tracks"])
            assert list(tracks) == sorted(tracks, key=int)
            assert all(isinstance(count, (int, float)) and count > 0 for count in tracks.values())
    assert set(document["metrics"]) == {"top1", "top3", "logLoss", "baselineTop1", "calibrated"}


def test_model_json_is_under_500_kb(exported):
    assert exported.model_path.stat().st_size < MAX_MODEL_BYTES


def test_report_is_written(exported):
    assert exported.report_path is not None
    assert exported.report_path.name == "2026-11-30.md"
    assert "Top-1 accuracy" in exported.report_path.read_text(encoding="utf-8")


def test_golden_round_trip(exported):
    """Export, reload model.json, and get exactly the golden outputs again."""
    reloaded = load_model(exported.model_path)
    golden = json.loads(exported.golden_path.read_text(encoding="utf-8"))
    assert len(golden) == 50
    for case in golden:
        assert list(case) == ["input", "expected"]
        assert list(case["input"]) == ["trainNumber", "line", "destination", "departsAt"]
        given = case["input"]
        features = features_for(
            given["trainNumber"], given["line"], given["destination"], nytime.parse_instant(given["departsAt"])
        )
        assert reloaded.predict(features) == case["expected"]
        assert len(case["expected"]) == 3


def test_golden_sample_is_deterministic(tmp_path, exported):
    again = export(generate_labels(), tmp_path, TRAINED_AT)
    assert again.golden_path.read_text(encoding="utf-8") == exported.golden_path.read_text(encoding="utf-8")
    assert again.model_path.read_text(encoding="utf-8") == exported.model_path.read_text(encoding="utf-8")


# --- CLI -----------------------------------------------------------------------------------------


def test_cli_export_and_exit_codes(tmp_path):
    labels_path = tmp_path / "labels.csv"
    assert main(["synth", "--out", str(labels_path)]) == 0
    out = tmp_path / "out"
    args = ["export", "--labels", str(labels_path), "--out-dir", str(out), "--report-dir", str(tmp_path)]
    assert main(args + ["--trained-at", "2026-11-30T08:00:00Z"]) == 0
    assert (out / "model.json").exists() and (out / "golden.json").exists()

    short = tmp_path / "short.csv"
    assert main(["synth", "--out", str(short), "--days", "10"]) == 0
    assert main(["evaluate", "--labels", str(short), "--report-dir", str(tmp_path)]) == EXIT_NOT_ENOUGH_DATA

    boring = tmp_path / "boring.csv"
    write_labels_csv([dataclasses.replace(label, track="1") for label in generate_labels()], boring)
    refused = ["export", "--labels", str(boring), "--out-dir", str(tmp_path / "x"), "--report-dir", str(tmp_path)]
    assert main(refused) == EXIT_EXPORT_REFUSED


# --- Shared fixtures for TypeScript ------------------------------------------------------------------


def test_keys_vectors_cover_the_required_cases():
    keys = build_keys()
    assert len(keys) >= 40
    codes = {case["expected"]["lineCode"] for case in keys}
    assert {"NE", "NC", "ME", "MC", "GS", "RV", "??"} <= codes
    dates = {case["input"]["departsAt"][:10] for case in keys}
    assert {"2026-03-08", "2026-11-01"} <= dates
    assert any(c["expected"]["operatingDay"] != c["expected"]["departureDate"] for c in keys)
    assert len({tuple(case) for case in KEY_CASES}) == len(KEY_CASES)


def test_committed_fixtures_are_up_to_date(tmp_path):
    """If this fails, run: python -m penntrack_model fixtures --out ../tests/fixtures/model"""
    for fresh in write_fixtures(tmp_path):
        committed = SHARED_FIXTURES / fresh.name
        assert committed.exists(), f"missing {committed}"
        assert committed.read_text(encoding="utf-8") == fresh.read_text(encoding="utf-8"), fresh.name
