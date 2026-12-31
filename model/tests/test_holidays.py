from __future__ import annotations

import json
from datetime import date
from pathlib import Path

import pytest

from penntrack_model.evaluate import evaluate, operating_days
from penntrack_model.holidays import HOLIDAYS, is_holiday, parse_holidays, split_holidays
from penntrack_model.synthetic import generate_labels

HOLIDAYS_JSON = Path(__file__).resolve().parents[1] / "penntrack_model" / "holidays.json"


def test_the_list_covers_2026_and_2027_in_order():
    days = [entry["date"] for entry in json.loads(HOLIDAYS_JSON.read_text(encoding="utf-8"))["days"]]
    assert days == sorted(days)
    assert {day[:4] for day in days} == {"2026", "2027"}
    for fixed in ["2026-01-01", "2026-11-26", "2026-12-25", "2026-12-31", "2027-01-01", "2027-11-25"]:
        assert date.fromisoformat(fixed) in HOLIDAYS


def test_kinds():
    assert HOLIDAYS[date(2026, 12, 25)].kind == "holiday"
    assert HOLIDAYS[date(2026, 12, 31)].kind == "modified"
    assert {holiday.kind for holiday in HOLIDAYS.values()} == {"holiday", "modified"}


def test_is_holiday_takes_an_operating_day():
    assert is_holiday(date(2026, 11, 26))
    assert not is_holiday(date(2026, 11, 30))
    assert not is_holiday(date(2026, 12, 26))


def test_parse_rejects_bad_entries():
    with pytest.raises(ValueError, match="kind"):
        parse_holidays({"days": [{"date": "2026-01-01", "name": "x", "kind": "party"}]})
    with pytest.raises(ValueError, match="duplicate"):
        entry = {"date": "2026-01-01", "name": "x", "kind": "holiday"}
        parse_holidays({"days": [entry, entry]})


def test_split_uses_the_operating_day(synthetic_labels):
    regular, excluded = split_holidays(synthetic_labels)
    assert len(regular) + len(excluded) == len(synthetic_labels)
    # The synthetic month (2026-11-02 to 2026-11-29) holds Thanksgiving and the days around it.
    assert operating_days(excluded) == [date(2026, 11, 25), date(2026, 11, 26), date(2026, 11, 27)]
    assert not any(is_holiday(day) for day in operating_days(regular))


def test_late_trains_belong_to_the_day_before():
    labels = generate_labels(start=date(2026, 12, 29), days=5)
    regular, excluded = split_holidays(labels)
    assert {label.features().operating_day for label in excluded} == {date(2026, 12, 31), date(2027, 1, 1)}
    # After midnight on 12-31 is still 12-30's operating day (kept); after midnight on
    # 01-01 is New Year's Eve's (left out).
    after_midnight = [label for label in labels if label.features().hour < 3]
    assert any(label.departure_date == "2026-12-31" for label in after_midnight)
    for label in after_midnight:
        if label.departure_date == "2026-12-31":
            assert label in regular
        if label.departure_date == "2027-01-01":
            assert label in excluded and label.features().operating_day == date(2026, 12, 31)


def test_evaluation_leaves_holidays_out_and_says_so(synthetic_labels):
    evaluation = evaluate(synthetic_labels)
    assert not set(evaluation.train_days + evaluation.test_days) & set(HOLIDAYS)
    assert len(evaluation.train_days) + len(evaluation.test_days) == 25
    assert any("Thanksgiving Day" in note and "3 holiday operating days" in note for note in evaluation.notes)


def test_a_custom_list_can_turn_exclusion_off(synthetic_labels):
    evaluation = evaluate(synthetic_labels, holidays={})
    assert len(evaluation.train_days) + len(evaluation.test_days) == 28
    assert not any("holiday" in note for note in evaluation.notes)


def test_holidays_json_ships_with_the_package():
    from importlib import resources

    assert resources.files("penntrack_model").joinpath("holidays.json").is_file()
