"""Reading training data: labels.csv (docs/archive/real-data-and-model.md §4.3) or Postgres, plus
observations.

A *label* is one departure with the track it actually left from. The model trains on
labels only. Observations (what the old stub predicted) are read just to compare
against in the evaluation report.
"""

from __future__ import annotations

import csv
import json
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from penntrack_model import time as nytime
from penntrack_model.keys import Features, features_for

LABEL_COLUMNS = [
    "train_number",
    "departure_date",
    "line",
    "line_code",
    "destination",
    "scheduled_departure",
    "track",
    "first_captured_at",
    "captured_at",
]


@dataclass(frozen=True)
class Label:
    """One row of track_labels."""

    train_number: str
    departure_date: str  # YYYY-MM-DD, New York date of the departure
    line: str  # as received from NJT
    line_code: str  # as stored; the model recomputes it from `line`
    destination: str  # as received from NJT
    scheduled_departure: datetime  # UTC
    track: str
    first_captured_at: datetime
    captured_at: datetime

    def features(self) -> Features:
        """The model's features for this departure."""
        return features_for(self.train_number, self.line, self.destination, self.scheduled_departure)


@dataclass(frozen=True)
class Observation:
    """The part of a track_observations row the report needs."""

    train_number: str
    service_date: str  # YYYY-MM-DD, same meaning as Label.departure_date
    first_prediction: list[dict] | None  # [{"track": "3", "p": 0.62}, ...] or None


# --- labels.csv ------------------------------------------------------------------------


def label_from_record(record: dict[str, str]) -> Label | None:
    """Build a Label from one CSV/database record. Rows without a track are skipped."""
    track = (record["track"] or "").strip()
    if not track:
        return None
    return Label(
        train_number=record["train_number"].strip(),
        departure_date=record["departure_date"].strip(),
        line=record["line"],
        line_code=record["line_code"],
        destination=record["destination"],
        scheduled_departure=nytime.parse_instant(record["scheduled_departure"]),
        track=track,
        first_captured_at=nytime.parse_instant(record["first_captured_at"]),
        captured_at=nytime.parse_instant(record["captured_at"]),
    )


def read_labels_csv(path: Path) -> list[Label]:
    """Read labels.csv. The header must contain every column of the contract."""
    with open(path, newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        missing = [column for column in LABEL_COLUMNS if column not in (reader.fieldnames or [])]
        if missing:
            raise ValueError(f"{path} is missing columns: {', '.join(missing)}")
        labels = [label_from_record(record) for record in reader]
    return [label for label in labels if label is not None]


def write_labels_csv(labels: list[Label], path: Path) -> None:
    """Write labels in the labels.csv format (used for synthetic data)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(LABEL_COLUMNS)
        for label in labels:
            writer.writerow(
                [
                    label.train_number,
                    label.departure_date,
                    label.line,
                    label.line_code,
                    label.destination,
                    nytime.format_seconds(label.scheduled_departure),
                    label.track,
                    nytime.format_seconds(label.first_captured_at),
                    nytime.format_seconds(label.captured_at),
                ]
            )


# --- observations.csv ------------------------------------------------------------------


def observation_from_record(record: dict[str, str]) -> Observation:
    """Build an Observation; first_prediction is JSON text or empty."""
    raw = (record.get("first_prediction") or "").strip()
    prediction = json.loads(raw) if raw and raw != "null" else None
    return Observation(
        train_number=record["train_number"].strip(),
        service_date=record["service_date"].strip(),
        first_prediction=prediction,
    )


def read_observations_csv(path: Path) -> list[Observation]:
    """Read observations.csv (the track_observations columns)."""
    with open(path, newline="", encoding="utf-8") as handle:
        return [observation_from_record(record) for record in csv.DictReader(handle)]


# --- Postgres (optional extra "db") -------------------------------------------------------

# Timestamps come back as text in the same format as labels.csv, so both paths share
# label_from_record().
_ISO = "to_char({col} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS {col}"

LABELS_QUERY = f"""
SELECT train_number, departure_date::text AS departure_date, line, line_code, destination,
       {_ISO.format(col="scheduled_departure")}, track,
       {_ISO.format(col="first_captured_at")}, {_ISO.format(col="captured_at")}
FROM track_labels
ORDER BY scheduled_departure, train_number
"""

OBSERVATIONS_QUERY = """
SELECT train_number, service_date::text AS service_date, first_prediction::text AS first_prediction
FROM track_observations
"""


def _query(database_url: str, sql: str) -> list[dict[str, str]]:
    """Run a read-only query and return rows as dicts. Needs `pip install -e "model[db]"`."""
    try:
        import psycopg
        from psycopg.rows import dict_row
    except ImportError as error:  # pragma: no cover - depends on the environment
        raise SystemExit('Reading from Postgres needs the db extra: pip install -e "model[db]"') from error
    with psycopg.connect(database_url, row_factory=dict_row) as connection:
        connection.read_only = True
        return list(connection.execute(sql).fetchall())


def read_labels_db(database_url: str) -> list[Label]:
    """Read every row of track_labels."""
    labels = [label_from_record(record) for record in _query(database_url, LABELS_QUERY)]
    return [label for label in labels if label is not None]


def read_observations_db(database_url: str) -> list[Observation]:
    """Read the columns of track_observations the report needs."""
    return [observation_from_record(record) for record in _query(database_url, OBSERVATIONS_QUERY)]
