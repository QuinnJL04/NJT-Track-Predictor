"""New York date and time helpers (docs/archive/real-data-and-model.md §3.1).

Every conversion to New York time in this package goes through this module, so there is
exactly one place that knows about time zones and daylight saving time.

Two dates matter for a train:

- **departure date**: the New York calendar date of its scheduled departure.
- **operating day**: the New York calendar date of (departure - 3 hours). A train at
  00:30 on Sunday belongs to Saturday's operating day.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

NEW_YORK = ZoneInfo("America/New_York")

# Trains in the first three hours after midnight belong to the previous operating day.
OPERATING_DAY_SHIFT = timedelta(hours=3)


def parse_instant(text: str) -> datetime:
    """Parse an ISO 8601 timestamp with a zone ("...Z" or "...+00:00") into UTC.

    Accepts both "2026-12-05T22:11:00Z" (labels.csv) and "2026-12-05T22:11:00.000Z"
    (JavaScript's toISOString, used by the app). A timestamp without a zone is an
    error, because we could not know which instant it means.
    """
    cleaned = text.strip()
    if cleaned.endswith(("Z", "z")):
        cleaned = cleaned[:-1] + "+00:00"
    parsed = datetime.fromisoformat(cleaned)
    if parsed.tzinfo is None:
        raise ValueError(f"timestamp has no time zone: {text!r}")
    return parsed.astimezone(timezone.utc)


def format_instant(moment: datetime) -> str:
    """Format like JavaScript's Date.toISOString(): "2026-12-05T22:11:00.000Z"."""
    utc = moment.astimezone(timezone.utc)
    millis = utc.microsecond // 1000
    return utc.strftime("%Y-%m-%dT%H:%M:%S") + f".{millis:03d}Z"


def format_seconds(moment: datetime) -> str:
    """Format as UTC to the second: "2026-12-05T22:11:00Z" (labels.csv, trainedAt)."""
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def to_new_york(moment: datetime) -> datetime:
    """The same instant, expressed in New York local time."""
    return moment.astimezone(NEW_YORK)


def departure_date(departs_at: datetime) -> date:
    """New York calendar date of the scheduled departure."""
    return to_new_york(departs_at).date()


def operating_day(departs_at: datetime) -> date:
    """New York calendar date of (departure - 3 hours).

    The subtraction happens on the absolute instant (in UTC), then the result is
    converted to New York. On the two daylight-saving days this differs from "wall
    clock minus 3 hours" for one hour; see README.md, "Decisions".
    """
    shifted = departs_at.astimezone(timezone.utc) - OPERATING_DAY_SHIFT
    return to_new_york(shifted).date()


def new_york_hour(departs_at: datetime) -> int:
    """New York hour of the scheduled departure, 0-23."""
    return to_new_york(departs_at).hour


def daytype(day: date) -> str:
    """"weekday", "saturday" or "sunday" for an operating day."""
    weekday_number = day.weekday()  # Monday is 0, Sunday is 6
    if weekday_number == 5:
        return "saturday"
    if weekday_number == 6:
        return "sunday"
    return "weekday"


def new_york_datetime(day: date, hour: int, minute: int) -> datetime:
    """A New York wall-clock time on `day`, returned in UTC.

    Used by the synthetic data generator. Avoid the hour that does not exist when the
    clocks spring forward.
    """
    local = datetime(day.year, day.month, day.day, hour, minute, tzinfo=NEW_YORK)
    return local.astimezone(timezone.utc)
