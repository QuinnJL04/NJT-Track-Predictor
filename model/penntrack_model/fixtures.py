"""Shared fixtures for the TypeScript parity tests (docs/archive/real-data-and-model.md §4.5).

`python -m penntrack_model fixtures --out ../tests/fixtures/model` writes:

- model.json and golden.json: synthetic labels run through the real export path;
- keys.json: inputs and the expected §3 values (line code, destination key, hour, ...).

Everything here is deterministic, so running it twice gives identical files. A test
checks that the committed files match what this module produces.
"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

from penntrack_model import time as nytime
from penntrack_model.export import export, to_json_text
from penntrack_model.holidays import is_holiday
from penntrack_model.keys import features_for
from penntrack_model.synthetic import generate_labels

# Fixed so the fixtures do not change from run to run.
FIXTURE_TRAINED_AT = datetime(2026, 11, 30, 8, 0, tzinfo=timezone.utc)

# (trainNumber, line, destination, departsAt). Grouped by what they exercise.
KEY_CASES: list[tuple[str, str, str, str]] = [
    # Real rows from the live fixture (njt-ny-20261205-2211.json): live line spellings.
    ("6933", "Morristown Line", "Dover -SEC", "2026-12-05T22:11:00.000Z"),
    ("7861", "Northeast Corrdr", "Trenton -SEC &#9992", "2026-12-05T22:14:00.000Z"),
    ("7863", "Northeast Corrdr", "Trenton &#9992", "2026-12-05T22:58:00.000Z"),
    ("7665", "No Jersey Coast", "Rahway &#9992", "2026-12-05T23:01:00.000Z"),
    ("7265", "No Jersey Coast", "Long Branch -SEC &#9992", "2026-12-05T23:07:00.000Z"),
    # Real rows from the station schedule fixture: schedule spellings, after midnight.
    ("6601", "Morris & Essex Line", "Dover -SEC", "2026-12-05T05:02:00.000Z"),
    ("7201", "North Jersey Coast Line", "Long Branch -SEC &#9992", "2026-12-05T05:05:00.000Z"),
    ("7801", "Northeast Corridor Line", "Trenton -SEC &#9992", "2026-12-05T05:14:00.000Z"),
    ("6201", "Montclair-Boonton Line", "MSU -SEC", "2026-12-05T05:34:00.000Z"),
    ("7201", "North Jersey Coast Line", "Long Branch-BH -SEC &#9992", "2026-12-06T05:05:00.000Z"),
    ("3711", "Northeast Corridor Line", "Rahway -SEC", "2026-12-05T13:30:00.000Z"),
    # Other line spellings.
    ("6501", "Gladstone Branch", "Gladstone -SEC", "2026-12-07T15:00:00.000Z"),
    ("6503", "Gladstone", "Gladstone", "2026-12-07T16:00:00.000Z"),
    ("5401", "Raritan Valley Line", "Raritan -SEC", "2026-12-07T17:00:00.000Z"),
    ("6205", "Montclair Boonton Line", "Montclair State U", "2026-12-07T18:00:00.000Z"),
    ("6305", "Morris &amp; Essex Line", "Summit &amp; Points West", "2026-12-07T19:00:00.000Z"),
    ("6307", "Morris &#38; Essex Line", "Hackettstown -SEC", "2026-12-07T20:00:00.000Z"),
    ("3801", "NORTHEAST CORRIDOR LINE", "TRENTON -SEC", "2026-12-07T21:00:00.000Z"),
    ("3803", "  Northeast   Corridor   Line  ", "  Trenton   -SEC  ", "2026-12-07T22:00:00.000Z"),
    ("3805", "Northeast Corridor", "Trenton", "2026-12-07T23:00:00.000Z"),
    ("3205", "North Jersey Coast", "Bay Head -SEC &#9992;", "2026-12-08T00:00:00.000Z"),
    # Unknown lines.
    ("A669", "KEYSTONE", "Harrisburg", "2026-12-05T22:17:00.000Z"),
    ("A2271", "ACELA", "Washington", "2026-12-06T00:57:00.000Z"),
    ("1601", "Pascack Valley Line", "Spring Valley", "2026-12-07T12:00:00.000Z"),
    ("9999", "", "", "2026-12-07T12:30:00.000Z"),
    ("9998", "Line", "-SEC", "2026-12-07T13:00:00.000Z"),
    # Destination edge cases.
    ("3807", "Northeast Corridor Line", "Trenton -SEC ✈️", "2026-12-08T01:00:00.000Z"),
    ("3809", "Northeast Corridor Line", "Trenton -SEC✈", "2026-12-08T02:00:00.000Z"),
    ("3811", "Northeast Corridor Line", "Rahway-SEC", "2026-12-08T03:00:00.000Z"),
    ("3813", "Northeast Corridor Line", "Jersey Ave. -SEC &#9992", "2026-12-08T04:00:00.000Z"),
    ("3815", "Northeast Corridor Line", "A &lt; B", "2026-12-08T04:30:00.000Z"),
    # Midnight and the 03:00 operating-day boundary (EST, no DST change).
    ("3817", "Northeast Corridor Line", "Trenton", "2026-12-05T04:59:00.000Z"),
    ("3819", "Northeast Corridor Line", "Trenton", "2026-12-05T05:00:00.000Z"),
    ("3821", "Northeast Corridor Line", "Trenton", "2026-12-05T07:59:00.000Z"),
    ("3823", "Northeast Corridor Line", "Trenton", "2026-12-05T08:00:00.000Z"),
    ("3825", "Northeast Corridor Line", "Trenton", "2026-12-07T05:30:00.000Z"),
    ("3827", "Northeast Corridor Line", "Trenton", "2026-12-08T05:30:00.000Z"),
    # Clocks spring forward: 2026-03-08 02:00 EST becomes 03:00 EDT.
    ("7871", "Northeast Corridor Line", "Trenton", "2026-03-07T22:00:00.000Z"),
    ("7873", "Northeast Corridor Line", "Trenton", "2026-03-08T06:30:00.000Z"),
    ("7875", "Northeast Corridor Line", "Trenton", "2026-03-08T06:59:00.000Z"),
    ("7877", "Northeast Corridor Line", "Trenton", "2026-03-08T07:00:00.000Z"),
    ("7879", "Northeast Corridor Line", "Trenton", "2026-03-08T07:59:00.000Z"),
    ("7881", "Northeast Corridor Line", "Trenton", "2026-03-08T08:00:00.000Z"),
    ("7883", "Northeast Corridor Line", "Trenton", "2026-03-08T21:00:00.000Z"),
    ("7885", "Northeast Corridor Line", "Trenton", "2026-03-09T05:30:00.000Z"),
    # Clocks fall back: 2026-11-01 02:00 EDT becomes 01:00 EST (01:xx happens twice).
    ("7887", "No Jersey Coast", "Long Branch", "2026-10-31T21:00:00.000Z"),
    ("7889", "No Jersey Coast", "Long Branch", "2026-11-01T05:30:00.000Z"),
    ("7891", "No Jersey Coast", "Long Branch", "2026-11-01T06:30:00.000Z"),
    ("7893", "No Jersey Coast", "Long Branch", "2026-11-01T07:30:00.000Z"),
    ("7895", "No Jersey Coast", "Long Branch", "2026-11-01T07:59:00.000Z"),
    ("7897", "No Jersey Coast", "Long Branch", "2026-11-01T08:00:00.000Z"),
    ("7899", "No Jersey Coast", "Long Branch", "2026-11-01T22:00:00.000Z"),
    ("7901", "No Jersey Coast", "Long Branch", "2026-11-02T05:00:00.000Z"),
    # Holidays (holidays.json) follow the operating day.
    ("3829", "Northeast Corridor Line", "Trenton", "2026-11-26T22:00:00.000Z"),
    ("3831", "Northeast Corridor Line", "Trenton", "2026-12-26T22:00:00.000Z"),
    ("3833", "Northeast Corridor Line", "Trenton", "2026-12-31T07:30:00.000Z"),
    ("3835", "Northeast Corridor Line", "Trenton", "2027-01-01T06:30:00.000Z"),
    ("3837", "Northeast Corridor Line", "Trenton", "2027-01-01T08:00:00.000Z"),
    ("3839", "Northeast Corridor Line", "Trenton", "2027-01-02T08:00:00.000Z"),
]


def key_case(train_number: str, line: str, destination: str, departs_at: str) -> dict:
    """One keys.json entry: the input and what §3 says it maps to."""
    features = features_for(train_number, line, destination, nytime.parse_instant(departs_at))
    return {
        "input": {
            "trainNumber": train_number,
            "line": line,
            "destination": destination,
            "departsAt": departs_at,
        },
        "expected": {
            "lineCode": features.line,
            "dest": features.dest,
            "hour": features.hour,
            "hourblock": features.hourblock,
            "daytype": features.daytype,
            "operatingDay": features.operating_day.isoformat(),
            "departureDate": features.departure_date.isoformat(),
            "holiday": is_holiday(features.operating_day),
        },
    }


def build_keys() -> list[dict]:
    """All keys.json entries."""
    return [key_case(*case) for case in KEY_CASES]


def write_fixtures(out_dir: Path) -> list[Path]:
    """Write model.json, golden.json and keys.json to out_dir. Returns the paths."""
    result = export(generate_labels(), out_dir, FIXTURE_TRAINED_AT)
    keys_path = out_dir / "keys.json"
    keys_path.write_text(to_json_text(build_keys()), encoding="utf-8")
    return [result.model_path, result.golden_path, keys_path]
