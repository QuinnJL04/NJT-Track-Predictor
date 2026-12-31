"""Deterministic synthetic labels for tests and the shared TypeScript fixtures.

The data is made up but shaped like the real thing:

- five lines with real NJT schedule names and destinations (with "-SEC" and "&#9992");
- separate weekday and weekend timetables; weekend trains mostly run both days;
- departures from 05:00 to 01:59, so some trains leave after midnight and belong to
  the previous operating day;
- each train has a habitual track, picked from tracks its line favours at that time
  of day; it uses it most days, and sometimes another track ("noise");
- some weekend trains use a different habitual track on Sunday;
- a few departures are missing, as if the nightly job missed them.

The same seed always produces the same rows.
"""

from __future__ import annotations

import random
from dataclasses import dataclass
from datetime import date, timedelta

from penntrack_model import time as nytime
from penntrack_model.data import Label
from penntrack_model.keys import line_code_for

DEFAULT_SEED = 2026
DEFAULT_START = date(2026, 11, 2)  # a Monday, clear of daylight-saving changes
DEFAULT_DAYS = 28

ALL_TRACKS = [str(n) for n in range(1, 15)]


@dataclass(frozen=True)
class LinePlan:
    """How one line behaves in the synthetic world."""

    name: str  # schedule spelling, as stored in track_labels
    destinations: tuple[str, ...]
    peak_tracks: tuple[str, ...]  # favoured 16:00-19:59
    offpeak_tracks: tuple[str, ...]
    weekday_base: int  # first weekday train number
    weekend_base: int
    trains_per_hour: int  # off-peak weekday; peak gets one more


LINES = (
    LinePlan(
        "Northeast Corridor Line",
        ("Trenton -SEC &#9992", "Trenton &#9992", "Jersey Ave. -SEC &#9992", "Rahway -SEC"),
        ("3", "4", "1"),
        ("1", "2", "3"),
        3801,
        7801,
        2,
    ),
    LinePlan(
        "North Jersey Coast Line",
        ("Long Branch -SEC &#9992", "Bay Head -SEC &#9992", "Rahway &#9992", "Long Branch-BH -SEC &#9992"),
        ("2", "1"),
        ("2", "3", "4"),
        3201,
        7201,
        1,
    ),
    LinePlan("Morris & Essex Line", ("Dover -SEC", "Summit -SEC", "Hackettstown -SEC"), ("8", "9", "10"), ("9", "12"), 6301, 6901, 1),
    LinePlan("Montclair-Boonton Line", ("MSU -SEC", "Little Falls -SEC"), ("7", "13"), ("7", "9", "13"), 6201, 6401, 1),
    LinePlan("Gladstone Branch", ("Gladstone -SEC",), ("12", "14"), ("13", "14"), 6501, 6701, 1),
)

# Service hours in operating-day order: 05:00 ... 23:00, then 00:00 and 01:00 next day.
SERVICE_HOURS = list(range(5, 24)) + [0, 1]
PEAK_HOURS = range(16, 20)


@dataclass(frozen=True)
class TrainPlan:
    """One scheduled train in the synthetic timetable."""

    number: str
    line: LinePlan
    destination: str
    hour: int
    minute: int
    days: frozenset[str]  # daytypes it runs on
    habitual: dict[str, str]  # daytype -> its usual track
    alternatives: tuple[str, ...]  # the line's other favoured tracks


def favoured_tracks(line: LinePlan, hour: int) -> tuple[str, ...]:
    """The tracks a line favours at a given hour."""
    return line.peak_tracks if hour in PEAK_HOURS else line.offpeak_tracks


def build_timetable(rng: random.Random) -> list[TrainPlan]:
    """Weekday and weekend trains for every line."""
    trains: list[TrainPlan] = []
    for line in LINES:
        weekday_number = line.weekday_base
        weekend_number = line.weekend_base
        for hour in SERVICE_HOURS:
            weekday_count = line.trains_per_hour + (1 if hour in PEAK_HOURS else 0)
            for _ in range(weekday_count):
                trains.append(make_train(rng, str(weekday_number), line, hour, frozenset({"weekday"})))
                weekday_number += 2
            if hour % 2 == 0 or line.trains_per_hour > 1:  # weekends: roughly every other hour
                days = rng.choice([{"saturday", "sunday"}] * 4 + [{"saturday"}, {"sunday"}])
                trains.append(make_train(rng, str(weekend_number), line, hour, frozenset(days)))
                weekend_number += 2
    return trains


def make_train(rng: random.Random, number: str, line: LinePlan, hour: int, days: frozenset[str]) -> TrainPlan:
    """One train with its destination, minute and habitual track(s)."""
    favoured = favoured_tracks(line, hour)
    habitual = rng.choice(favoured)
    habits = {daytype: habitual for daytype in days}
    if "sunday" in days and rng.random() < 0.3:
        habits["sunday"] = rng.choice(favoured)
    return TrainPlan(
        number=number,
        line=line,
        destination=rng.choice(line.destinations),
        hour=hour,
        minute=rng.randrange(0, 60),
        days=days,
        habitual=habits,
        alternatives=favoured,
    )


def draw_track(rng: random.Random, train: TrainPlan, daytype: str) -> str:
    """Usually the habitual track; sometimes another favoured one; rarely anything."""
    roll = rng.random()
    if roll < 0.75:
        return train.habitual[daytype]
    if roll < 0.92:
        return rng.choice(train.alternatives)
    return rng.choice(ALL_TRACKS)


def label_for(train: TrainPlan, day: date, track: str) -> Label:
    """The Label the nightly job would have stored for this train on this operating day."""
    calendar_day = day + timedelta(days=1) if train.hour < 3 else day
    departs = nytime.new_york_datetime(calendar_day, train.hour, train.minute)
    captured = departs + timedelta(minutes=45)
    return Label(
        train_number=train.number,
        departure_date=nytime.departure_date(departs).isoformat(),
        line=train.line.name,
        line_code=line_code_for(train.line.name),
        destination=train.destination,
        scheduled_departure=departs,
        track=track,
        first_captured_at=captured,
        captured_at=captured,
    )


def generate_labels(seed: int = DEFAULT_SEED, start: date = DEFAULT_START, days: int = DEFAULT_DAYS) -> list[Label]:
    """Synthetic labels for `days` operating days starting at `start`, sorted by time."""
    rng = random.Random(seed)
    timetable = build_timetable(rng)
    labels: list[Label] = []
    for offset in range(days):
        day = start + timedelta(days=offset)
        today = nytime.daytype(day)
        for train in timetable:
            if today not in train.days:
                continue
            track = draw_track(rng, train, today)
            if rng.random() < 0.04:  # the nightly job missed this one
                continue
            labels.append(label_for(train, day, track))
    return sorted(labels, key=lambda label: (label.scheduled_departure, label.train_number))
