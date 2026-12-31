"""§3.1: New York dates, operating days and daytypes, including DST and midnight."""

from __future__ import annotations

from datetime import date, datetime, timezone

import pytest

from penntrack_model import time as nytime


def at(text: str) -> datetime:
    return nytime.parse_instant(text)


def test_parse_accepts_z_with_and_without_millis():
    assert at("2026-12-05T22:11:00Z") == datetime(2026, 12, 5, 22, 11, tzinfo=timezone.utc)
    assert at("2026-12-05T22:11:00.000Z") == datetime(2026, 12, 5, 22, 11, tzinfo=timezone.utc)
    assert at("2026-12-05T17:11:00-05:00") == datetime(2026, 12, 5, 22, 11, tzinfo=timezone.utc)


def test_parse_rejects_naive_timestamps():
    with pytest.raises(ValueError):
        at("2026-12-05T22:11:00")


def test_format_matches_javascript_to_iso_string():
    assert nytime.format_instant(at("2026-12-05T22:11:00Z")) == "2026-12-05T22:11:00.000Z"
    assert nytime.format_seconds(at("2026-12-05T22:11:00.000Z")) == "2026-12-05T22:11:00Z"


@pytest.mark.parametrize(
    ("instant", "hour", "departure", "operating", "kind"),
    [
        # Saturday evening, from the live fixture: 17:11 EST.
        ("2026-12-05T22:11:00Z", 17, date(2026, 12, 5), date(2026, 12, 5), "saturday"),
        # Friday 23:59 and Saturday 00:00: same operating day (Friday).
        ("2026-12-05T04:59:00Z", 23, date(2026, 12, 4), date(2026, 12, 4), "weekday"),
        ("2026-12-05T05:00:00Z", 0, date(2026, 12, 5), date(2026, 12, 4), "weekday"),
        # 02:59 still belongs to Friday; 03:00 starts Saturday.
        ("2026-12-05T07:59:00Z", 2, date(2026, 12, 5), date(2026, 12, 4), "weekday"),
        ("2026-12-05T08:00:00Z", 3, date(2026, 12, 5), date(2026, 12, 5), "saturday"),
        # A Saturday-night 00:05 train is "saturday" (docs/archive/real-data-and-model.md §3.1).
        ("2026-12-06T05:05:00Z", 0, date(2026, 12, 6), date(2026, 12, 5), "saturday"),
        # Sunday night 00:30 (Monday's date) is still Sunday.
        ("2026-12-07T05:30:00Z", 0, date(2026, 12, 7), date(2026, 12, 6), "sunday"),
    ],
)
def test_dates_around_midnight(instant, hour, departure, operating, kind):
    moment = at(instant)
    assert nytime.new_york_hour(moment) == hour
    assert nytime.departure_date(moment) == departure
    assert nytime.operating_day(moment) == operating
    assert nytime.daytype(nytime.operating_day(moment)) == kind


@pytest.mark.parametrize(
    ("instant", "hour", "operating"),
    [
        # 2026-03-08: 02:00 EST jumps to 03:00 EDT.
        ("2026-03-08T06:30:00Z", 1, date(2026, 3, 7)),  # 01:30 EST
        ("2026-03-08T06:59:00Z", 1, date(2026, 3, 7)),  # 01:59 EST
        ("2026-03-08T07:00:00Z", 3, date(2026, 3, 7)),  # 03:00 EDT, minus 3 h = 23:00 EST Saturday
        ("2026-03-08T07:59:00Z", 3, date(2026, 3, 7)),  # 03:59 EDT
        ("2026-03-08T08:00:00Z", 4, date(2026, 3, 8)),  # 04:00 EDT, minus 3 h = 00:00 EST Sunday
        ("2026-03-08T21:00:00Z", 17, date(2026, 3, 8)),  # 17:00 EDT
    ],
)
def test_spring_forward(instant, hour, operating):
    moment = at(instant)
    assert nytime.new_york_hour(moment) == hour
    assert nytime.departure_date(moment) == date(2026, 3, 8)
    assert nytime.operating_day(moment) == operating


@pytest.mark.parametrize(
    ("instant", "hour", "operating"),
    [
        # 2026-11-01: 02:00 EDT falls back to 01:00 EST, so 01:xx happens twice.
        ("2026-11-01T05:30:00Z", 1, date(2026, 10, 31)),  # first 01:30 (EDT)
        ("2026-11-01T06:30:00Z", 1, date(2026, 10, 31)),  # second 01:30 (EST)
        ("2026-11-01T07:30:00Z", 2, date(2026, 11, 1)),  # 02:30 EST, minus 3 h = 00:30 EDT Sunday
        ("2026-11-01T08:00:00Z", 3, date(2026, 11, 1)),  # 03:00 EST
        ("2026-11-01T22:00:00Z", 17, date(2026, 11, 1)),  # 17:00 EST
    ],
)
def test_fall_back(instant, hour, operating):
    moment = at(instant)
    assert nytime.new_york_hour(moment) == hour
    assert nytime.departure_date(moment) == date(2026, 11, 1)
    assert nytime.operating_day(moment) == operating


def test_daytype_from_operating_day():
    assert nytime.daytype(date(2026, 12, 4)) == "weekday"  # Friday
    assert nytime.daytype(date(2026, 12, 5)) == "saturday"
    assert nytime.daytype(date(2026, 12, 6)) == "sunday"
    assert nytime.daytype(date(2026, 12, 7)) == "weekday"  # Monday


def test_new_york_datetime_round_trips():
    moment = nytime.new_york_datetime(date(2026, 12, 5), 17, 11)
    assert nytime.format_seconds(moment) == "2026-12-05T22:11:00Z"
