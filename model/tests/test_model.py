"""The §4.4 prediction steps on tiny hand-computed cases, plus sort, tie and floor rules."""

from __future__ import annotations

from datetime import date
from fractions import Fraction

import pytest

from penntrack_model.keys import Features
from penntrack_model.model import BackoffModel, empty_counts, floor_probability, sort_tracks


def features(train="100", line="NE", dest="trenton", hour=17, daytype="weekday") -> Features:
    return Features(
        train=train,
        line=line,
        dest=dest,
        hour=hour,
        hourblock=hour // 3,
        daytype=daytype,
        operating_day=date(2026, 12, 7),
        departure_date=date(2026, 12, 7),
    )


def model_with(tracks: list[str], levels: dict | None = None) -> BackoffModel:
    """A model with hand-written counts: {level: {key: {track: count}}}."""
    counts = empty_counts()
    counts.update(levels or {})
    return BackoffModel(tracks=tracks, counts=counts, alpha=3)


def test_global_level_is_add_one_smoothed():
    model = model_with(["1", "2"], {"global": {"": {"1": 3, "2": 1}}})
    # p6 = (c + 1) / (n + |T|) = 4/6, 2/6; every other level has n = 0 and passes it through.
    assert model.probabilities(features()) == [4 / 6, 2 / 6]


def test_back_off_through_levels_by_hand():
    model = model_with(
        ["1", "2"],
        {
            "global": {"": {"1": 3, "2": 1}},
            "line": {"NE": {"1": 1}},
            "train": {"100": {"2": 2}},
        },
    )
    # p6 = [2/3, 1/3]
    # p5 (line NE, n=1)  = [(1 + 3*2/3)/4, (0 + 3*1/3)/4] = [3/4, 1/4]
    # p4, p3: no counts, pass through
    # p2 (train 100, n=2) = [(0 + 3*3/4)/5, (2 + 3*1/4)/5] = [9/20, 11/20]
    # p1: no counts, pass through
    p = model.probabilities(features())
    assert p == pytest.approx([9 / 20, 11 / 20], abs=1e-15)
    assert model.predict(features()) == [{"track": "2", "p": 0.55}, {"track": "1", "p": 0.45}]


def test_every_level_contributes_exactly():
    tracks = ["1", "2", "3"]
    model = model_with(
        tracks,
        {
            "global": {"": {"1": 5, "2": 3, "3": 2}},
            "line": {"NE": {"1": 4, "3": 1}},
            "line|hourblock": {"NE|5": {"2": 2}},
            "line|dest|hour|daytype": {"NE|trenton|17|weekday": {"3": 1}},
            "train": {"100": {"1": 1, "2": 1}},
            "train|daytype": {"100|weekday": {"2": 1}},
        },
    )
    alpha = Fraction(3)

    def step(counts, previous):
        n = sum(counts.get(t, 0) for t in tracks)
        if n == 0:
            return previous
        return [(counts.get(t, 0) + alpha * p) / (n + alpha) for t, p in zip(tracks, previous)]

    exact = [Fraction(c + 1, 10 + 3) for c in (5, 3, 2)]
    exact = step({"1": 4, "3": 1}, exact)
    exact = step({"2": 2}, exact)
    exact = step({"3": 1}, exact)
    exact = step({"1": 1, "2": 1}, exact)
    exact = step({"2": 1}, exact)
    assert sum(exact) == 1
    assert model.probabilities(features()) == pytest.approx([float(x) for x in exact], abs=1e-15)


def test_unknown_keys_fall_back_to_broader_levels():
    model = model_with(["1", "2"], {"global": {"": {"1": 1}}, "line": {"NE": {"2": 5}}})
    known = model.probabilities(features(line="NE"))
    unknown = model.probabilities(features(line="??", train="999"))
    assert unknown == [2 / 3, 1 / 3]  # global only
    assert known[1] > known[0]


def test_ties_break_by_numeric_track_then_string():
    tracks = sort_tracks(["10", "9", "B", "A", "2"])
    assert tracks == ["2", "9", "10", "A", "B"]
    model = model_with(tracks)  # no counts: every track has the same p
    assert [entry["track"] for entry in model.predict(features())] == ["2", "9", "10"]

    model = model_with(tracks, {"global": {"": {"A": 1, "B": 1, "10": 1}}})
    assert [entry["track"] for entry in model.predict(features())] == ["10", "A", "B"]


def test_sort_uses_unrounded_probabilities():
    # 0.334 and 0.3345 both show as 0.33, but the larger one must come first.
    model = model_with(["1", "2", "3"])
    model.probabilities = lambda _features: [0.3315, 0.334, 0.3345]
    assert model.predict(features()) == [
        {"track": "3", "p": 0.33},
        {"track": "2", "p": 0.33},
        {"track": "1", "p": 0.33},
    ]


@pytest.mark.parametrize(
    ("p", "shown"),
    [
        (0.29, 0.29),  # 0.29 * 100 = 28.999999999999996 without the epsilon
        (0.57, 0.57),  # 56.99999999999999
        (0.999, 0.99),
        (1.0, 1.0),
        (0.0, 0.0),
        (2 / 3, 0.66),
        (0.12999, 0.12),
    ],
)
def test_floor_with_epsilon(p, shown):
    assert floor_probability(p) == shown


def test_top_three_only_and_fewer_tracks_ok():
    model = model_with(["1", "2", "3", "4"], {"global": {"": {"4": 3, "3": 2, "2": 1}}})
    assert [e["track"] for e in model.predict(features())] == ["4", "3", "2"]
    assert len(model_with(["7"]).predict(features())) == 1
    assert model_with([]).predict(features()) == []


def test_fit_counts_every_level():
    model = BackoffModel.fit([(features(), "3"), (features(), "3"), (features(train="200"), "1")])
    assert model.tracks == ["1", "3"]
    assert model.counts["global"] == {"": {"3": 2, "1": 1}}
    assert model.counts["train|daytype"]["100|weekday"] == {"3": 2}
    assert model.counts["line|dest|hour|daytype"]["NE|trenton|17|weekday"] == {"3": 2, "1": 1}
