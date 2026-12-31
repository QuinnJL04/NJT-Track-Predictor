"""BackoffModel: count tracks at six levels and blend them (docs/archive/real-data-and-model.md
§4.4, plus recency weighting, model/README.md).

Training is just counting: for every labelled departure, add its weight to its track at
each of its six level keys. The weight is 0.5 ** (age_days / half_life_days), where
age_days is how many days the label's operating day lies before the reference date (the
last operating day in the training data), so a label loses half its say every
`half_life_days`. A half-life of 0 means no decay: every label weighs 1. Weighted counts
are rounded to 4 decimals right after counting, so every prediction here uses exactly
the numbers that model.json stores and the app reads. Predicting starts from the broadest level ("global") and moves
toward the most specific ("train|daytype"). At each level the counts pull the estimate
toward what that level has seen; with few counts the broader estimate dominates.

The prediction steps below are normative: the TypeScript app must produce exactly the
same numbers, so keep the arithmetic in the same order if you change anything.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import date

from penntrack_model.keys import LEVELS, Features, level_keys

ALPHA = 3  # Fixed. Never tune it on the test week.

MODEL_NAME = "backoff-v2"  # v1: unweighted counts; v2: recency-weighted counts

DEFAULT_HALF_LIFE_DAYS = 28  # a label counts half after 4 weeks; 0 turns decay off
COUNT_DECIMALS = 4  # weighted counts are stored (and used) rounded to this many decimals

# Added before flooring so that, e.g., 0.29 (stored as 0.28999...) still shows as 0.29.
FLOOR_EPSILON = 1e-9

_NUMERIC_TRACK = re.compile(r"[0-9]+")

Count = float | int  # an int only when read from a backoff-v1 model.json
Counts = dict[str, dict[str, dict[str, Count]]]  # level -> key -> track -> weighted count


def track_sort_key(track: str) -> tuple[int, int, str]:
    """Numeric tracks first, in numeric order, then the rest in string order."""
    if _NUMERIC_TRACK.fullmatch(track):
        return (0, int(track), track)
    return (1, 0, track)


def sort_tracks(tracks: Iterable[str]) -> list[str]:
    """Distinct tracks in model-file order: "1", "2", ..., "10", ..., then non-numeric."""
    return sorted(set(tracks), key=track_sort_key)


def floor_probability(p: float) -> float:
    """Round down to 2 decimals, the way the app displays probabilities."""
    return math.floor(p * 100 + FLOOR_EPSILON) / 100


def empty_counts() -> Counts:
    """One empty table per level, in level order."""
    return {level: {} for level in LEVELS}


def recency_weight(age_days: int, half_life_days: float) -> float:
    """How much a label `age_days` before the reference date counts: 0.5 ** (age / H).

    1 at age 0, 0.5 at age H, 0.25 at age 2H. With H = 0 (no decay) it is always 1.
    """
    if half_life_days < 0:
        raise ValueError(f"half-life must be 0 (no decay) or positive, not {half_life_days}")
    if half_life_days == 0:
        return 1.0
    return 0.5 ** (age_days / half_life_days)


def round_count(count: float) -> float | int:
    """A weighted count as stored: 4 decimals, written as an int when it is whole."""
    rounded = round(count, COUNT_DECIMALS)
    return int(rounded) if rounded == int(rounded) else rounded


def total(tracks: list[str], counts: dict[str, Count]) -> float:
    """n_k: the counts under one key, added in track order with a plain loop.

    The order is fixed (the order of `tracks`, as in TypeScript) and `sum()` is avoided on
    purpose: from Python 3.12 it adds floats with extra precision, which JavaScript does not.
    """
    n = 0
    for t in tracks:
        n += counts.get(t, 0)
    return n


@dataclass
class BackoffModel:
    """The whole model: the track list, the counts, alpha and how the counts were weighted."""

    tracks: list[str]
    counts: Counts = field(default_factory=empty_counts)
    alpha: float = ALPHA
    half_life_days: float = 0  # 0: unweighted (also what a backoff-v1 model.json means)
    reference_date: date | None = None  # the day whose labels weigh 1

    @classmethod
    def fit(
        cls,
        examples: Iterable[tuple[Features, str]],
        alpha: float = ALPHA,
        half_life_days: float = DEFAULT_HALF_LIFE_DAYS,
        reference_date: date | None = None,
    ) -> BackoffModel:
        """Add every (features, track) example's recency weight at all six levels.

        The reference date defaults to the last operating day among the examples. Counts
        are rounded to 4 decimals at the end and zero entries dropped, exactly as model.json
        stores them.
        """
        examples = list(examples)
        if reference_date is None and examples:
            reference_date = max(features.operating_day for features, _ in examples)
        raw: dict[str, dict[str, dict[str, float]]] = empty_counts()
        for features, track in examples:
            age_days = (reference_date - features.operating_day).days
            weight = recency_weight(age_days, half_life_days)
            for level, key in level_keys(features):
                tracks_at_key = raw[level].setdefault(key, {})
                tracks_at_key[track] = tracks_at_key.get(track, 0.0) + weight
        counts = empty_counts()
        for level, table in raw.items():
            for key, tracks_at_key in table.items():
                rounded = {t: round_count(c) for t, c in tracks_at_key.items()}
                rounded = {t: c for t, c in rounded.items() if c > 0}
                if rounded:
                    counts[level][key] = rounded
        tracks = sort_tracks(track for _, track in examples)
        return cls(
            tracks=tracks, counts=counts, alpha=alpha, half_life_days=half_life_days, reference_date=reference_date
        )

    def probabilities(self, features: Features) -> list[float]:
        """p1(t) for every track t, in the order of self.tracks (steps 1-3).

        Step 2: the global level, with add-one smoothing:
            p6(t) = (c6(t) + 1) / (n6 + |T|)
        Step 3: for k = 5 down to 1, if level k has seen this key (n_k > 0):
            p_k(t) = (c_k(t) + alpha * p_{k+1}(t)) / (n_k + alpha)
        otherwise the level is skipped: p_k = p_{k+1}.
        """
        if not self.tracks:
            return []
        keys = level_keys(features)  # [(level 1), ..., (level 6)]

        global_level, global_key = keys[5]
        global_counts = self.counts[global_level].get(global_key, {})
        global_total = total(self.tracks, global_counts)
        p = [(global_counts.get(t, 0) + 1) / (global_total + len(self.tracks)) for t in self.tracks]

        for level, key in reversed(keys[:5]):  # level 5 first, level 1 last
            level_counts = self.counts[level].get(key, {})
            n = total(self.tracks, level_counts)
            if n > 0:
                p = [
                    (level_counts.get(t, 0) + self.alpha * p_broader) / (n + self.alpha)
                    for t, p_broader in zip(self.tracks, p)
                ]
        return p

    def ranked(self, features: Features) -> list[tuple[str, float]]:
        """Every track with its unrounded p1, best first (step 4)."""
        pairs = zip(self.tracks, self.probabilities(features))
        return sorted(pairs, key=lambda pair: (-pair[1], track_sort_key(pair[0])))

    def predict(self, features: Features, top: int = 3) -> list[dict]:
        """The top 3 as [{"track": ..., "p": ...}] with p floored to 2 decimals (step 5)."""
        return [{"track": track, "p": floor_probability(p)} for track, p in self.ranked(features)[:top]]

    # --- model.json ---------------------------------------------------------------

    def counts_for_json(self) -> Counts:
        """Counts with keys sorted and tracks in file order, so output is deterministic."""
        result: Counts = {}
        for level in LEVELS:
            table = self.counts.get(level, {})
            result[level] = {
                key: {t: table[key][t] for t in sorted(table[key], key=track_sort_key)}
                for key in sorted(table)
            }
        return result

    @classmethod
    def from_json(cls, document: dict) -> BackoffModel:
        """Rebuild a model from a parsed model.json: backoff-v2 (weighted, float counts) or
        backoff-v1 (integer counts, no half-life). Counts are used exactly as stored."""
        if document.get("schema") != 1:
            raise ValueError(f"unsupported model.json schema: {document.get('schema')!r}")
        counts = empty_counts()
        for level in LEVELS:
            counts[level] = {
                key: {str(t): _count(c) for t, c in tracks.items()}
                for key, tracks in document["counts"].get(level, {}).items()
            }
        params = document["params"]
        reference = document.get("data", {}).get("referenceDate")
        return cls(
            tracks=list(document["tracks"]),
            counts=counts,
            alpha=params["alpha"],
            half_life_days=params.get("halfLifeDays", 0),
            reference_date=date.fromisoformat(reference) if reference else None,
        )


def _count(value: object) -> Count:
    """One count from model.json: an int (backoff-v1) or a float (backoff-v2), kept as is."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"model.json count is not a number: {value!r}")
    return value
