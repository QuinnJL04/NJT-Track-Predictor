"""BackoffModel: count tracks at six levels and blend them (docs/archive/real-data-and-model.md
§4.4).

Training is just counting: for every labelled departure, add 1 to its track at each of
its six level keys. Predicting starts from the broadest level ("global") and moves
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

from penntrack_model.keys import LEVELS, Features, level_keys

ALPHA = 3  # Fixed. Never tune it on the test week.

# Added before flooring so that, e.g., 0.29 (stored as 0.28999...) still shows as 0.29.
FLOOR_EPSILON = 1e-9

_NUMERIC_TRACK = re.compile(r"[0-9]+")

Counts = dict[str, dict[str, dict[str, int]]]  # level -> key -> track -> count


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


@dataclass
class BackoffModel:
    """The whole model: the track list, the counts and alpha."""

    tracks: list[str]
    counts: Counts = field(default_factory=empty_counts)
    alpha: float = ALPHA

    @classmethod
    def fit(cls, examples: Iterable[tuple[Features, str]], alpha: float = ALPHA) -> BackoffModel:
        """Count every (features, track) example at all six levels."""
        examples = list(examples)
        counts = empty_counts()
        for features, track in examples:
            for level, key in level_keys(features):
                tracks_at_key = counts[level].setdefault(key, {})
                tracks_at_key[track] = tracks_at_key.get(track, 0) + 1
        tracks = sort_tracks(track for _, track in examples)
        return cls(tracks=tracks, counts=counts, alpha=alpha)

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
        global_total = sum(global_counts.values())
        p = [(global_counts.get(t, 0) + 1) / (global_total + len(self.tracks)) for t in self.tracks]

        for level, key in reversed(keys[:5]):  # level 5 first, level 1 last
            level_counts = self.counts[level].get(key, {})
            n = sum(level_counts.values())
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
        """Rebuild a model from a parsed model.json."""
        if document.get("schema") != 1:
            raise ValueError(f"unsupported model.json schema: {document.get('schema')!r}")
        counts = empty_counts()
        for level in LEVELS:
            counts[level] = {
                key: {str(t): int(c) for t, c in tracks.items()}
                for key, tracks in document["counts"].get(level, {}).items()
            }
        return cls(tracks=list(document["tracks"]), counts=counts, alpha=document["params"]["alpha"])
