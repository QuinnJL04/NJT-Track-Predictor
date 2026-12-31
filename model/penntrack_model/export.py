"""Export: gate on the evaluation, refit on all data, write model.json and golden.json.

model.json is what the app loads. golden.json is 50 real departures with the refit
model's answers; the TypeScript tests check that the app gives exactly the same answers.
The golden answers come from the model reloaded from the model.json text, so they use
exactly the rounded counts the app reads.
"""

from __future__ import annotations

import json
import random
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path

from penntrack_model import time as nytime
from penntrack_model.data import Label, Observation
from penntrack_model.evaluate import Evaluation, evaluate, examples, operating_days, write_report
from penntrack_model.holidays import HOLIDAYS, Holiday, split_holidays
from penntrack_model.model import ALPHA, DEFAULT_HALF_LIFE_DAYS, MODEL_NAME, BackoffModel

# Still 1 for backoff-v2: the shape is the same, counts may now be decimals, and
# params.halfLifeDays / data.referenceDate are extra fields older readers ignore.
SCHEMA = 1
PLACEHOLDER_SCHEMA = 0  # the committed src/lib/predict/model.json before the first retrain
MAX_MODEL_BYTES = 500_000  # "under 500 KB"
GOLDEN_SAMPLES = 50
GOLDEN_SEED = 7


class ExportRefused(Exception):
    """The model did not beat the baseline, or the file would be too large."""


@dataclass
class ExportResult:
    """Where things were written, and the evaluation behind them."""

    model_path: Path
    golden_path: Path
    report_path: Path | None
    evaluation: Evaluation


def build_model_document(model: BackoffModel, labels: list[Label], evaluation: Evaluation, trained_at: datetime) -> dict:
    """The model.json object, keys in the spec's order."""
    days = operating_days(labels)
    return {
        "schema": SCHEMA,
        "model": MODEL_NAME,
        "trainedAt": nytime.format_seconds(trained_at),
        "data": {
            "from": days[0].isoformat(),
            "to": days[-1].isoformat(),
            "labels": len(labels),
            "operatingDays": len(days),
            "referenceDate": model.reference_date.isoformat(),
        },
        "params": {"alpha": model.alpha, "halfLifeDays": model.half_life_days},
        "tracks": model.tracks,
        "counts": model.counts_for_json(),
        "metrics": evaluation.metrics.for_model_json(),
    }


def golden_input(label: Label) -> dict:
    """A departure as the app sees it: raw line and destination, departsAt from toISOString()."""
    return {
        "trainNumber": label.train_number,
        "line": label.line,
        "destination": label.destination,
        "departsAt": nytime.format_instant(label.scheduled_departure),
    }


def sample_golden_labels(labels: list[Label]) -> list[Label]:
    """50 labels chosen with random.Random(7) from the data, sorted by departure time."""
    ordered = sorted(labels, key=lambda label: (label.scheduled_departure, label.train_number))
    chosen = random.Random(GOLDEN_SEED).sample(ordered, min(GOLDEN_SAMPLES, len(ordered)))
    return sorted(chosen, key=lambda label: (label.scheduled_departure, label.train_number))


def build_golden(model: BackoffModel, labels: list[Label]) -> list[dict]:
    """[{input, expected}] for the sampled departures."""
    return [
        {"input": golden_input(label), "expected": model.predict(label.features())}
        for label in sample_golden_labels(labels)
    ]


def to_json_text(document: object) -> str:
    """Tab-indented JSON with a trailing newline; non-ASCII kept as is."""
    return json.dumps(document, indent="\t", ensure_ascii=False) + "\n"


def export(
    labels: list[Label],
    out_dir: Path,
    trained_at: datetime,
    report_dir: Path | None = None,
    observations: list[Observation] | None = None,
    current_model: BackoffModel | None = None,
    holidays: dict[date, Holiday] = HOLIDAYS,
    half_life_days: float = DEFAULT_HALF_LIFE_DAYS,
) -> ExportResult:
    """Evaluate, check the gates, refit on all labels and write the files.

    The gates apply to the model with recency weighting (`half_life_days`; 0 for none).
    With `current_model`, the new model must also reach the current model's top-1 minus
    0.02 on the same test week. Raises NotEnoughData (fewer than 14 operating days) or
    ExportRefused.
    """
    evaluation = evaluate(labels, observations, current_model, holidays, half_life_days)
    report_path = write_report(evaluation, report_dir, trained_at) if report_dir else None
    failures = evaluation.gate_failures()
    if failures:
        raise ExportRefused(f"{'; '.join(failures)}; nothing exported")

    labels, _ = split_holidays(labels, holidays)  # holidays stay out of the refit too
    # Refit on all data; the reference date is now the last operating day overall.
    model = BackoffModel.fit(examples(labels), alpha=ALPHA, half_life_days=half_life_days)
    model_text = to_json_text(build_model_document(model, labels, evaluation, trained_at))
    served = BackoffModel.from_json(json.loads(model_text))  # exactly what the app will read
    size = len(model_text.encode("utf-8"))
    if size >= MAX_MODEL_BYTES:
        raise ExportRefused(f"model.json would be {size} bytes; the limit is {MAX_MODEL_BYTES}")

    out_dir.mkdir(parents=True, exist_ok=True)
    model_path = out_dir / "model.json"
    golden_path = out_dir / "golden.json"
    model_path.write_text(model_text, encoding="utf-8")
    golden_path.write_text(to_json_text(build_golden(served, labels)), encoding="utf-8")
    return ExportResult(model_path, golden_path, report_path, evaluation)


def load_model(path: Path) -> BackoffModel:
    """Read a model.json written by export()."""
    return BackoffModel.from_json(json.loads(path.read_text(encoding="utf-8")))


def load_current_model(path: Path) -> BackoffModel | None:
    """The model in the app's model.json, or None while it is the placeholder { "schema": 0 }."""
    document = json.loads(path.read_text(encoding="utf-8"))
    if document.get("schema") == PLACEHOLDER_SCHEMA:
        return None
    return BackoffModel.from_json(document)  # raises on a schema it does not know
