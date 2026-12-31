"""NJ Transit holidays and modified-service days (shared with src/lib/holidays.ts).

The list lives in holidays.json next to this file. Each date is an *operating day*
(docs/archive/real-data-and-model.md §3.1), so the 00:00-02:59 trains after a holiday count as the
holiday too. Labels on these days are left out of training and evaluation: their tracks follow a
different timetable, and one odd day in a 7-day test week would distort the metrics.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import date
from importlib import resources
from typing import TYPE_CHECKING, Iterable

if TYPE_CHECKING:
    from penntrack_model.data import Label

KINDS = ("holiday", "modified")


@dataclass(frozen=True)
class Holiday:
    day: date
    name: str
    kind: str  # "holiday" (weekend/holiday schedule) or "modified" (early getaway, extra service)


def parse_holidays(document: dict) -> dict[date, Holiday]:
    """Validate holidays.json and index it by date."""
    holidays: dict[date, Holiday] = {}
    for entry in document["days"]:
        day = date.fromisoformat(entry["date"])
        if entry["kind"] not in KINDS:
            raise ValueError(f"unknown holiday kind {entry['kind']!r} on {day}")
        if day in holidays:
            raise ValueError(f"duplicate holiday {day}")
        holidays[day] = Holiday(day=day, name=entry["name"], kind=entry["kind"])
    return holidays


def load_holidays() -> dict[date, Holiday]:
    """The shipped list."""
    text = resources.files("penntrack_model").joinpath("holidays.json").read_text(encoding="utf-8")
    return parse_holidays(json.loads(text))


HOLIDAYS = load_holidays()


def is_holiday(operating_day: date, holidays: dict[date, Holiday] = HOLIDAYS) -> bool:
    """True when the operating day runs a holiday or modified schedule."""
    return operating_day in holidays


def split_holidays(
    labels: Iterable["Label"], holidays: dict[date, Holiday] = HOLIDAYS
) -> tuple[list["Label"], list["Label"]]:
    """(regular, holiday) labels, by each label's operating day."""
    regular: list[Label] = []
    excluded: list[Label] = []
    for label in labels:
        (excluded if is_holiday(label.features().operating_day, holidays) else regular).append(label)
    return regular, excluded
