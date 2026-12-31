"""Recency weighting: a label counts 0.5 ** (age_days / half-life) (model/README.md)."""

from __future__ import annotations

import json
from collections import Counter
from datetime import date, datetime, timedelta, timezone

import pytest

from penntrack_model.__main__ import main
from penntrack_model.data import write_labels_csv
from penntrack_model.evaluate import evaluate, examples, render_report
from penntrack_model.export import MAX_MODEL_BYTES, export, load_model
from penntrack_model.holidays import split_holidays
from penntrack_model.keys import LEVELS, Features, level_keys
from penntrack_model.model import (
    DEFAULT_HALF_LIFE_DAYS,
    BackoffModel,
    recency_weight,
    round_count,
)

TRAINED_AT = datetime(2026, 11, 30, 8, 0, tzinfo=timezone.utc)
H = DEFAULT_HALF_LIFE_DAYS


def features(day: date, train: str = "100") -> Features:
    return Features(
        train=train,
        line="NE",
        dest="trenton",
        hour=17,
        hourblock=5,
        daytype="weekday",
        operating_day=day,
        departure_date=day,
    )


# --- Weights ------------------------------------------------------------------------------------


def test_default_half_life_is_28_days():
    assert H == 28


@pytest.mark.parametrize(("age", "weight"), [(0, 1.0), (H, 0.5), (2 * H, 0.25), (3 * H, 0.125)])
def test_weights_are_exact_at_whole_half_lives(age, weight):
    assert recency_weight(age, H) == weight


def test_fit_counts_ages_0_h_and_2h_exactly():
    reference = date(2026, 12, 20)
    model = BackoffModel.fit(
        [
            (features(reference), "1"),
            (features(reference - timedelta(days=H)), "2"),
            (features(reference - timedelta(days=2 * H)), "3"),
        ],
        half_life_days=H,
    )
    assert model.reference_date == reference  # the last operating day in the data
    assert model.counts["train"]["100"] == {"1": 1, "2": 0.5, "3": 0.25}
    assert model.counts["global"][""] == {"1": 1, "2": 0.5, "3": 0.25}


def test_half_life_zero_means_no_decay():
    assert recency_weight(0, 0) == recency_weight(10_000, 0) == 1.0
    with pytest.raises(ValueError):
        recency_weight(1, -1)


def test_half_life_zero_equals_the_old_unweighted_counts(synthetic_labels):
    labels, _ = split_holidays(synthetic_labels)
    model = BackoffModel.fit(examples(labels), half_life_days=0)
    expected: dict[str, dict[str, Counter]] = {level: {} for level in LEVELS}
    for label in labels:
        for level, key in level_keys(label.features()):
            expected[level].setdefault(key, Counter())[label.track] += 1
    assert model.counts == {level: {k: dict(c) for k, c in table.items()} for level, table in expected.items()}
    for table in model.counts.values():
        for tracks in table.values():
            assert all(isinstance(count, int) for count in tracks.values())


def test_counts_are_rounded_to_4_decimals_and_zeros_dropped():
    assert round_count(1.23456) == 1.2346
    assert round_count(2.00001) == 2 and isinstance(round_count(2.00001), int)
    reference = date(2026, 12, 20)
    ancient = reference - timedelta(days=40 * H)  # weight 0.5 ** 40, about 1e-12: rounds to 0
    model = BackoffModel.fit(
        [(features(reference), "1"), (features(ancient, train="999"), "2")], half_life_days=H
    )
    assert model.tracks == ["1", "2"]  # still a known track, it just has no counts left
    assert "999" not in model.counts["train"]
    assert model.counts["global"][""] == {"1": 1}


# --- Evaluation never looks at the test week ---------------------------------------------------------


def test_evaluation_reference_is_the_last_training_day(synthetic_labels):
    evaluation = evaluate(synthetic_labels)
    assert evaluation.half_life_days == H
    assert evaluation.reference_date == evaluation.train_days[-1]
    assert evaluation.reference_date < evaluation.test_days[0]
    assert evaluation.reference_date not in evaluation.test_days


def test_evaluation_fits_never_see_a_test_week_date(monkeypatch, synthetic_labels):
    seen = []
    real_fit = BackoffModel.fit.__func__

    def spy(cls, train, *args, **kwargs):
        model = real_fit(cls, train, *args, **kwargs)
        seen.append((max(f.operating_day for f, _ in train), model.reference_date))
        return model

    monkeypatch.setattr(BackoffModel, "fit", classmethod(spy))
    evaluation = evaluate(synthetic_labels)
    assert len(seen) == 2  # decayed and undecayed
    for last_train_day, reference in seen:
        assert reference == last_train_day == evaluation.train_days[-1]
        assert reference < min(evaluation.test_days)


def test_evaluation_scores_both_with_and_without_decay(synthetic_labels):
    decayed = evaluate(synthetic_labels)
    plain = evaluate(synthetic_labels, half_life_days=0)
    assert decayed.undecayed == plain.metrics
    assert plain.undecayed is None
    assert decayed.beats_baseline


def test_report_states_half_life_reference_and_both_evaluations(synthetic_labels):
    evaluation = evaluate(synthetic_labels)
    report = render_report(evaluation, TRAINED_AT)
    assert "Model `backoff-v2`" in report
    assert f"half-life 28 days, reference date {evaluation.reference_date}" in report
    assert "| Metric | Half-life 28 days | No decay |" in report
    for row in ("Top-1 accuracy", "Top-3 accuracy", "Mean log loss"):
        assert sum(line.startswith(f"| {row} |") for line in report.splitlines()) == 2
    plain = render_report(evaluate(synthetic_labels, half_life_days=0), TRAINED_AT)
    assert "half-life none (every label counts 1)" in plain
    assert "No decay |" not in plain


# --- A timetable change -----------------------------------------------------------------------------


def shifted_history(old_weeks: int, new_weeks: int) -> list[tuple[Features, str]]:
    """Train 100 leaves daily from track 1 for `old_weeks`, then from track 4 for `new_weeks`."""
    start = date(2026, 9, 7)
    days = (old_weeks + new_weeks) * 7
    return [
        (features(start + timedelta(days=i)), "1" if i < old_weeks * 7 else "4") for i in range(days)
    ]


def top_track(history, half_life_days) -> str:
    model = BackoffModel.fit(history, half_life_days=half_life_days)
    return model.predict(features(date(2026, 12, 1)))[0]["track"]


def test_shift_8_weeks_then_3_weeks():
    """The spec's case. Undecayed, 56 old labels outvote 21 new ones (track 1, p 0.72).

    With the default 28-day half-life the new track has 16.58 weighted labels against the
    old track's 18.24, so track 1 still leads, narrowly (0.52 against 0.47). A 14-day
    half-life already puts track 4 first.
    """
    history = shifted_history(8, 3)
    assert top_track(history, 0) == "1"
    model = BackoffModel.fit(history, half_life_days=H)
    assert model.counts["train"]["100"] == {"1": 18.2384, "4": 16.5797}
    assert model.predict(features(date(2026, 12, 1))) == [{"track": "1", "p": 0.52}, {"track": "4", "p": 0.47}]
    assert top_track(history, 14) == "4"


def test_shift_8_weeks_then_4_weeks():
    """With the default half-life, a new track takes the lead after about 23 days."""
    history = shifted_history(8, 4)
    assert top_track(history, 0) == "1"
    assert top_track(history, H) == "4"


# --- model.json --------------------------------------------------------------------------------------


@pytest.fixture(scope="module")
def exported(tmp_path_factory):
    from penntrack_model.synthetic import generate_labels

    return export(generate_labels(), tmp_path_factory.mktemp("recency"), TRAINED_AT)


def test_model_json_records_half_life_and_reference_date(exported):
    document = json.loads(exported.model_path.read_text(encoding="utf-8"))
    assert document["model"] == "backoff-v2"
    assert document["params"] == {"alpha": 3, "halfLifeDays": 28}
    assert document["data"]["referenceDate"] == document["data"]["to"]
    counts = [c for table in document["counts"].values() for tracks in table.values() for c in tracks.values()]
    assert any(isinstance(c, float) for c in counts)
    assert all(c > 0 and round(c, 4) == c for c in counts)
    assert exported.model_path.stat().st_size < MAX_MODEL_BYTES


def test_golden_comes_from_the_rounded_counts(exported):
    """The model reloaded from model.json gives the golden answers, and so does a fresh fit
    (the fit rounds too), so Python and TypeScript use the same numbers."""
    from penntrack_model.export import sample_golden_labels
    from penntrack_model.synthetic import generate_labels

    reloaded = load_model(exported.model_path)
    labels, _ = split_holidays(generate_labels())
    fresh = BackoffModel.fit(examples(labels))
    assert fresh.counts == reloaded.counts
    golden = json.loads(exported.golden_path.read_text(encoding="utf-8"))
    for case, label in zip(golden, sample_golden_labels(labels)):
        assert reloaded.predict(label.features()) == case["expected"] == fresh.predict(label.features())


def test_float_sums_do_not_depend_on_python_version():
    """n_k is added in track order with plain float additions (sum() is compensated from 3.12)."""
    model = BackoffModel(tracks=["1", "2", "3"], counts={level: {} for level in LEVELS})
    model.counts["global"][""] = {"3": 0.1, "1": 0.2, "2": 0.3}
    p = model.probabilities(features(date(2026, 12, 1)))
    n = ((0.0 + 0.2) + 0.3) + 0.1
    assert p == [(0.2 + 1) / (n + 3), (0.3 + 1) / (n + 3), (0.1 + 1) / (n + 3)]


# --- CLI ----------------------------------------------------------------------------------------------


def test_cli_half_life_option(tmp_path, synthetic_labels, capsys):
    labels_path = tmp_path / "labels.csv"
    write_labels_csv(synthetic_labels, labels_path)
    reports = ["--report-dir", str(tmp_path / "reports"), "--trained-at", "2026-11-30T08:00:00Z"]

    assert main(["train", "--labels", str(labels_path)]) == 0
    assert "Half-life: 28 days, reference date 2026-11-29" in capsys.readouterr().out
    assert main(["train", "--labels", str(labels_path), "--half-life-days", "0"]) == 0
    assert "Half-life: none" in capsys.readouterr().out

    assert main(["evaluate", "--labels", str(labels_path)] + reports) == 0
    assert "no decay: top-1" in capsys.readouterr().out

    for half_life, expected in (("0", 0), ("14", 14), ("10.5", 10.5)):
        out = tmp_path / f"out-{half_life}"
        args = ["export", "--labels", str(labels_path), "--out-dir", str(out), "--half-life-days", half_life]
        assert main(args + reports) == 0
        assert json.loads((out / "model.json").read_text(encoding="utf-8"))["params"]["halfLifeDays"] == expected

    with pytest.raises(SystemExit):
        main(["train", "--labels", str(labels_path), "--half-life-days", "-1"])
