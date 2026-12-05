"""§3.2 line codes, §3.3 destination keys, and the §4.4 level keys."""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path

import pytest

from penntrack_model import time as nytime
from penntrack_model.keys import (
    LEVELS,
    decode_entities,
    dest_key,
    features_for,
    level_keys,
    line_code_for,
)

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


@pytest.mark.parametrize(
    ("name", "code"),
    [
        # Live spellings (getTrainSchedule)
        ("Northeast Corrdr", "NE"),
        ("No Jersey Coast", "NC"),
        ("Morristown Line", "ME"),
        # Schedule spellings (getStationSchedule)
        ("Northeast Corridor Line", "NE"),
        ("North Jersey Coast Line", "NC"),
        ("Morris & Essex Line", "ME"),
        ("Montclair-Boonton Line", "MC"),
        # The rest of the table
        ("Montclair Boonton", "MC"),
        ("Gladstone Branch", "GS"),
        ("Gladstone", "GS"),
        ("Raritan Valley Line", "RV"),
        # Normalization
        ("Morris &amp; Essex Line", "ME"),
        ("Morris &#38; Essex Line", "ME"),
        ("NORTHEAST CORRIDOR LINE", "NE"),
        ("  Northeast   Corridor   Line  ", "NE"),
        # Unknown
        ("KEYSTONE", "??"),
        ("ACELA", "??"),
        ("Pascack Valley Line", "??"),
        ("Line", "??"),
        ("", "??"),
    ],
)
def test_line_code_for(name, code):
    assert line_code_for(name) == code


def test_line_code_matches_linecode_on_every_live_njt_row():
    items = json.loads((FIXTURES / "njt-ny-20261205-2211.json").read_text(encoding="utf-8"))["ITEMS"]
    njt_rows = [item for item in items if item["LINECODE"] != "AM"]
    assert len(njt_rows) == 12
    for item in njt_rows:
        assert line_code_for(item["LINE"]) == item["LINECODE"], item["LINE"]


def test_every_schedule_departure_has_a_known_line():
    stations = json.loads((FIXTURES / "njt-ny-station-schedule-20261205.json").read_text(encoding="utf-8"))
    departures = [i for i in stations[0]["ITEMS"] if i["DIRECTION"] == "Westbound" and i["STOP_CODE"] == "LV"]
    assert len(departures) == 87
    assert {line_code_for(i["LINE"]) for i in departures} <= {"NE", "NC", "ME", "MC", "GS", "RV"}


@pytest.mark.parametrize(
    ("destination", "key"),
    [
        ("Trenton -SEC &#9992", "trenton"),
        ("Trenton &#9992", "trenton"),
        ("Trenton -SEC &#9992;", "trenton"),
        ("Dover -SEC", "dover"),
        ("MSU -SEC", "msu"),
        ("Long Branch-BH -SEC &#9992", "long branch-bh"),
        ("Jersey Ave. -SEC &#9992", "jersey ave."),
        ("Trenton -SEC ✈️", "trenton"),
        ("Trenton -SEC✈", "trenton"),  # ✈ goes first, so "-SEC✈" loses its token too
        ("Rahway-SEC", "rahway-sec"),  # not a separate token: kept
        ("Summit &amp; Points West", "summit & points west"),
        ("  MSU   -SEC  ", "msu"),
        ("", ""),
    ],
)
def test_dest_key(destination, key):
    assert dest_key(destination) == key


def test_decode_entities_handles_only_numeric_and_amp():
    assert decode_entities("A &lt; B &#9992 &amp; C") == "A &lt; B ✈ & C"
    # Numeric first, then &amp;, each once: "&amp;#38;" becomes "&#38;", not "&".
    assert decode_entities("&amp;#38;") == "&#38;"


def test_features_and_level_keys_for_a_real_departure():
    departs = nytime.parse_instant("2026-12-05T22:11:00.000Z")
    features = features_for("6933", "Morristown Line", "Dover -SEC", departs)
    assert features.line == "ME"
    assert features.dest == "dover"
    assert (features.hour, features.hourblock, features.daytype) == (17, 5, "saturday")
    assert features.operating_day == date(2026, 12, 5)
    assert level_keys(features) == [
        ("train|daytype", "6933|saturday"),
        ("train", "6933"),
        ("line|dest|hour|daytype", "ME|dover|17|saturday"),
        ("line|hourblock", "ME|5"),
        ("line", "ME"),
        ("global", ""),
    ]
    assert [level for level, _ in level_keys(features)] == list(LEVELS)


def test_hour_is_not_zero_padded_in_keys():
    departs = nytime.parse_instant("2026-12-07T12:05:00Z")  # 07:05 EST Monday
    features = features_for("3801", "Northeast Corridor Line", "Trenton", departs)
    assert level_keys(features)[2] == ("line|dest|hour|daytype", "NE|trenton|7|weekday")
    assert features.hourblock == 2
