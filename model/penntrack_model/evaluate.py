"""Evaluation: hold out the last week, measure, compare with a baseline
(docs/archive/real-data-and-model.md §4.4).

1. Drop labels on holidays and modified-service days (holidays.json). Group the rest by
   operating day. Refuse to evaluate with fewer than 14 days.
2. Train on every day except the last 7; test on the last 7.
3. Measure top-1, top-3, mean log loss and calibration on the test week.
4. Compare with a simple baseline: always guess the line's most common track.
5. Score the same model without recency weighting too, so the report shows whether the
   decay helps. The reference date for the weights is the last *training* day, never a
   test-week day.
6. Optionally re-score the model currently in the app on the same test week, so a
   retrain never replaces it with something clearly worse (docs/archive/real-data-and-model.md
   §4.6).
"""

from __future__ import annotations

import math
from collections import Counter
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path

from penntrack_model import time as nytime
from penntrack_model.data import Label, Observation
from penntrack_model.holidays import HOLIDAYS, Holiday, split_holidays
from penntrack_model.keys import Features
from penntrack_model.model import ALPHA, DEFAULT_HALF_LIFE_DAYS, MODEL_NAME, BackoffModel, track_sort_key

MIN_OPERATING_DAYS = 14
TEST_DAYS = 7
CALIBRATION_THRESHOLD = 0.6  # "sure" predictions: the app highlights these
LOG_LOSS_FLOOR = 1e-15  # a track the model has never seen would otherwise cost infinity

# A new model may be at most this much worse (top-1) than the current one on the same week.
CURRENT_MODEL_TOLERANCE = 0.02
# Slack for float rounding, so that e.g. 0.60 >= 0.62 - 0.02 holds.
GATE_EPSILON = 1e-9


class NotEnoughData(Exception):
    """Fewer than MIN_OPERATING_DAYS operating days of labels."""


@dataclass
class Metrics:
    """Test-week results. Fractions are between 0 and 1."""

    top1: float
    top3: float
    log_loss: float
    baseline_top1: float
    calibrated: float | None  # None when no prediction reached the threshold
    calibrated_rows: int
    test_rows: int

    def for_model_json(self) -> dict:
        """The "metrics" object of model.json, rounded to 4 decimals."""
        return {
            "top1": round(self.top1, 4),
            "top3": round(self.top3, 4),
            "logLoss": round(self.log_loss, 4),
            "baselineTop1": round(self.baseline_top1, 4),
            "calibrated": None if self.calibrated is None else round(self.calibrated, 4),
        }


@dataclass
class StubComparison:
    """How the old stub's first prediction did on the same test week."""

    rows: int
    top1: float | None


@dataclass
class Evaluation:
    """Everything the report and the export gate need."""

    train_days: list[date]
    test_days: list[date]
    train_rows: int
    metrics: Metrics  # the model as it would be exported (with recency weighting)
    half_life_days: float = DEFAULT_HALF_LIFE_DAYS
    reference_date: date | None = None  # the last training day: weights are 1 there
    undecayed: Metrics | None = None  # the same model without decay, when half_life_days > 0
    stub: StubComparison | None = None
    current: Metrics | None = None  # the committed model.json on the same test week, if trained
    notes: list[str] = field(default_factory=list)

    @property
    def beats_baseline(self) -> bool:
        """The export gate: top-1 must be strictly better than the baseline."""
        return self.metrics.top1 > self.metrics.baseline_top1

    @property
    def keeps_up_with_current(self) -> bool:
        """Retrain gate: top-1 at least the current model's minus 0.02 (always true without one)."""
        if self.current is None:
            return True
        return self.metrics.top1 + GATE_EPSILON >= self.current.top1 - CURRENT_MODEL_TOLERANCE

    def gate_failures(self) -> list[str]:
        """Why export is refused, in words; empty when every gate passes."""
        failures = []
        if not self.beats_baseline:
            failures.append(
                f"top-1 {self.metrics.top1:.4f} does not beat the baseline {self.metrics.baseline_top1:.4f}"
            )
        if not self.keeps_up_with_current:
            failures.append(
                f"top-1 {self.metrics.top1:.4f} is more than {CURRENT_MODEL_TOLERANCE} below "
                f"the current model's {self.current.top1:.4f}"
            )
        return failures


# --- Splitting ------------------------------------------------------------------------


def operating_days(labels: list[Label]) -> list[date]:
    """Distinct operating days present in the data, oldest first."""
    return sorted({label.features().operating_day for label in labels})


def split_by_operating_day(labels: list[Label]) -> tuple[list[Label], list[Label], list[date], list[date]]:
    """Train on all but the last TEST_DAYS operating days, test on those.

    Only days that have labels count, so a day the logger missed does not shrink the
    test week.
    """
    days = operating_days(labels)
    if len(days) < MIN_OPERATING_DAYS:
        raise NotEnoughData(
            f"need at least {MIN_OPERATING_DAYS} operating days of labels, have {len(days)}"
        )
    test_days = days[-TEST_DAYS:]
    first_test_day = test_days[0]
    train = [label for label in labels if label.features().operating_day < first_test_day]
    test = [label for label in labels if label.features().operating_day >= first_test_day]
    return train, test, days[:-TEST_DAYS], test_days


def examples(labels: list[Label]) -> list[tuple[Features, str]]:
    """(features, actual track) for each label."""
    return [(label.features(), label.track) for label in labels]


# --- Baseline -------------------------------------------------------------------------


def most_common_track(counter: Counter) -> str | None:
    """The track with the highest count; ties go to the lower track (file order)."""
    if not counter:
        return None
    return min(counter, key=lambda track: (-counter[track], track_sort_key(track)))


def line_majority_baseline(train: list[tuple[Features, str]]) -> dict[str, str]:
    """For each line code, its most common track in the training data.

    The entry "" holds the overall most common track, used for lines never seen.
    """
    by_line: dict[str, Counter] = {}
    overall: Counter = Counter()
    for features, track in train:
        by_line.setdefault(features.line, Counter())[track] += 1
        overall[track] += 1
    guesses = {line: most_common_track(counter) for line, counter in by_line.items()}
    guesses[""] = most_common_track(overall)
    return guesses


# --- Metrics ----------------------------------------------------------------------------


def measure(model: BackoffModel, train: list[tuple[Features, str]], test: list[tuple[Features, str]]) -> Metrics:
    """Score the model and the baseline on the test examples."""
    baseline = line_majority_baseline(train)
    top1_hits = top3_hits = baseline_hits = 0
    log_loss_total = 0.0
    sure_rows = sure_hits = 0

    for features, actual in test:
        prediction = model.predict(features)
        predicted_tracks = [entry["track"] for entry in prediction]
        if predicted_tracks[:1] == [actual]:
            top1_hits += 1
        if actual in predicted_tracks:
            top3_hits += 1

        probability_of_actual = dict(zip(model.tracks, model.probabilities(features))).get(actual, 0.0)
        log_loss_total += -math.log(max(probability_of_actual, LOG_LOSS_FLOOR))

        if prediction and prediction[0]["p"] >= CALIBRATION_THRESHOLD:
            sure_rows += 1
            if prediction[0]["track"] == actual:
                sure_hits += 1

        baseline_guess = baseline.get(features.line, baseline[""])
        if baseline_guess == actual:
            baseline_hits += 1

    rows = len(test)
    return Metrics(
        top1=top1_hits / rows,
        top3=top3_hits / rows,
        log_loss=log_loss_total / rows,
        baseline_top1=baseline_hits / rows,
        calibrated=sure_hits / sure_rows if sure_rows else None,
        calibrated_rows=sure_rows,
        test_rows=rows,
    )


def compare_stub(test: list[Label], observations: list[Observation]) -> StubComparison:
    """Top-1 accuracy of the stub's logged first prediction on the test-week labels."""
    truth = {(label.train_number, label.departure_date): label.track for label in test}
    rows = hits = 0
    for observation in observations:
        actual = truth.get((observation.train_number, observation.service_date))
        if actual is None or not observation.first_prediction:
            continue
        rows += 1
        if str(observation.first_prediction[0].get("track")) == actual:
            hits += 1
    return StubComparison(rows=rows, top1=hits / rows if rows else None)


def evaluate(
    labels: list[Label],
    observations: list[Observation] | None = None,
    current_model: BackoffModel | None = None,
    holidays: dict[date, Holiday] = HOLIDAYS,
    half_life_days: float = DEFAULT_HALF_LIFE_DAYS,
) -> Evaluation:
    """Split, train on the earlier days, and measure on the last week.

    Labels on holiday operating days are dropped first, so they count toward neither the
    14 days nor the test week. Recency weights are relative to the last training day, so
    nothing about the test week leaks into training. With a half-life above 0 the same
    split is also scored without decay, for comparison. With `current_model` (the trained
    model.json the app uses now), that model is scored on the same test week too. It is
    used as it is, not refitted.
    """
    labels, excluded = split_holidays(labels, holidays)
    train_labels, test_labels, train_days, test_days = split_by_operating_day(labels)
    train = examples(train_labels)
    test = examples(test_labels)
    reference_date = train_days[-1]
    model = BackoffModel.fit(train, alpha=ALPHA, half_life_days=half_life_days, reference_date=reference_date)
    evaluation = Evaluation(
        train_days=train_days,
        test_days=test_days,
        train_rows=len(train),
        metrics=measure(model, train, test),
        half_life_days=half_life_days,
        reference_date=reference_date,
    )
    if half_life_days > 0:
        undecayed = BackoffModel.fit(train, alpha=ALPHA, half_life_days=0, reference_date=reference_date)
        evaluation.undecayed = measure(undecayed, train, test)
    if observations is not None:
        evaluation.stub = compare_stub(test_labels, observations)
    if current_model is not None:
        evaluation.current = measure(current_model, train, test)
    if excluded:
        days = sorted({label.features().operating_day for label in excluded})
        evaluation.notes.append(
            f"Left out {len(excluded)} labels on {len(days)} holiday operating days: "
            + ", ".join(f"{day} ({holidays[day].name})" for day in days)
            + "."
        )
    unseen = sorted({track for _, track in test if track not in model.tracks}, key=track_sort_key)
    if unseen:
        evaluation.notes.append(f"Test-week tracks never seen in training: {', '.join(unseen)}.")
    return evaluation


# --- Report ------------------------------------------------------------------------------


def _percent(value: float | None) -> str:
    return "n/a" if value is None else f"{value * 100:.1f}%"


def describe_half_life(half_life_days: float) -> str:
    """'28 days' or 'none (every label counts 1)'."""
    if half_life_days == 0:
        return "none (every label counts 1)"
    return f"{half_life_days:g} days"


def render_report(evaluation: Evaluation, generated_at: datetime, model_name: str = MODEL_NAME) -> str:
    """The evaluation as a short Markdown document."""
    m = evaluation.metrics
    failures = evaluation.gate_failures()
    gate = "passed" if not failures else f"FAILED ({'; '.join(failures)})"
    lines = [
        f"# Track model evaluation, {nytime.to_new_york(generated_at).date().isoformat()}",
        "",
        f"Generated at {nytime.format_seconds(generated_at)}. Model `{model_name}`, alpha = {ALPHA}, "
        f"half-life {describe_half_life(evaluation.half_life_days)}, reference date "
        f"{evaluation.reference_date} (the last training day; a label counts 0.5 ** (age in days / half-life)).",
        "",
        "## Data",
        "",
        f"- Training: {len(evaluation.train_days)} operating days "
        f"({evaluation.train_days[0]} to {evaluation.train_days[-1]}), {evaluation.train_rows} labels.",
        f"- Test: {len(evaluation.test_days)} operating days "
        f"({evaluation.test_days[0]} to {evaluation.test_days[-1]}), {m.test_rows} labels.",
        "",
        "## Results on the test week",
        "",
        "| Metric | Value |",
        "| --- | --- |",
        f"| Top-1 accuracy | {_percent(m.top1)} |",
        f"| Top-3 accuracy | {_percent(m.top3)} |",
        f"| Mean log loss | {m.log_loss:.4f} |",
        f"| Baseline top-1 (line's most common track) | {_percent(m.baseline_top1)} |",
        f"| Calibration: top-1 right when top p >= {CALIBRATION_THRESHOLD} | "
        f"{_percent(m.calibrated)} of {m.calibrated_rows} rows |",
    ]
    if evaluation.stub is not None:
        lines.append(
            f"| Stub's first prediction, top-1 | {_percent(evaluation.stub.top1)} of {evaluation.stub.rows} rows |"
        )
    if evaluation.current is not None:
        lines.append(f"| Current model.json, re-scored, top-1 | {_percent(evaluation.current.top1)} |")
    lines += ["", f"Export gate: **{gate}**.", ""]
    if evaluation.undecayed is not None:
        u = evaluation.undecayed
        lines += [
            "## Recency weighting",
            "",
            "The same split scored with and without decay. The exported model uses the decay.",
            "",
            f"| Metric | Half-life {evaluation.half_life_days:g} days | No decay |",
            "| --- | --- | --- |",
            f"| Top-1 accuracy | {_percent(m.top1)} | {_percent(u.top1)} |",
            f"| Top-3 accuracy | {_percent(m.top3)} | {_percent(u.top3)} |",
            f"| Mean log loss | {m.log_loss:.4f} | {u.log_loss:.4f} |",
            "",
        ]
    if evaluation.notes:
        lines += ["## Notes", ""] + [f"- {note}" for note in evaluation.notes] + [""]
    return "\n".join(lines)


def write_report(evaluation: Evaluation, report_dir: Path, generated_at: datetime) -> Path:
    """Write the report to <report_dir>/<YYYY-MM-DD>.md (New York date) and return the path."""
    report_dir.mkdir(parents=True, exist_ok=True)
    path = report_dir / f"{nytime.to_new_york(generated_at).date().isoformat()}.md"
    path.write_text(render_report(evaluation, generated_at), encoding="utf-8")
    return path
