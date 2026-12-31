"""Turning a departure into model features and lookup keys (docs/archive/real-data-and-model.md
§3.2, §3.3, §4.4).

The TypeScript app (src/lib/predict/model.ts) implements the same functions. The
shared test vectors in tests/fixtures/model/keys.json keep the two in step.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime

from penntrack_model import time as nytime

# --- Text normalization -------------------------------------------------------------

# "&#9992" or "&#9992;". The semicolon is optional because NJT sends "&#9992" without
# one. This mirrors decodeEntities() in src/lib/server/njt-normalize.ts.
_NUMERIC_ENTITY = re.compile(r"&#([0-9]+);?")


def decode_entities(text: str) -> str:
    """Decode "&#NNN;" (semicolon optional) and "&amp;", then trim.

    Only these two entity forms are decoded, on purpose, to match the app exactly.
    That is why this does not use html.unescape(), which knows hundreds of entities.
    """
    decoded = _NUMERIC_ENTITY.sub(lambda match: chr(int(match.group(1))), text)
    decoded = decoded.replace("&amp;", "&")
    return decoded.strip()


def collapse_whitespace(text: str) -> str:
    """Replace every run of whitespace with one space and trim both ends."""
    return " ".join(text.split())


# --- Line code (§3.2) --------------------------------------------------------------------

UNKNOWN_LINE = "??"

LINE_CODES: dict[str, str] = {
    "northeast corridor": "NE",
    "northeast corrdr": "NE",
    "north jersey coast": "NC",
    "no jersey coast": "NC",
    "morris & essex": "ME",
    "morristown": "ME",
    "montclair-boonton": "MC",
    "montclair boonton": "MC",
    "gladstone branch": "GS",
    "gladstone": "GS",
    "raritan valley": "RV",
}


def line_code_for(name: str) -> str:
    """Canonical two-letter line code for a line name, or "??".

    Steps (in the spec's order): lowercase, decode entities, remove a trailing
    " line", collapse whitespace, then look the result up in LINE_CODES.

    >>> line_code_for("Northeast Corrdr")
    'NE'
    >>> line_code_for("Morris & Essex Line")
    'ME'
    """
    text = decode_entities(name.lower())
    if text.endswith(" line"):
        text = text[: -len(" line")]
    text = collapse_whitespace(text)
    return LINE_CODES.get(text, UNKNOWN_LINE)


# --- Destination key (§3.3) ----------------------------------------------------------------

AIRPLANE = "✈"  # ✈, NJT's marker for Newark Airport service
VARIATION_SELECTOR = "️"  # sometimes follows ✈ to request the emoji form


def dest_key(destination: str) -> str:
    """Lookup key for a destination. Never shown to anyone.

    Decode entities, lowercase, drop ✈ and U+FE0F, drop every whitespace-separated
    token that is exactly "-sec", collapse whitespace and trim.

    >>> dest_key("Trenton -SEC &#9992")
    'trenton'
    """
    text = decode_entities(destination).lower()
    text = text.replace(AIRPLANE, "").replace(VARIATION_SELECTOR, "")
    tokens = [token for token in text.split() if token != "-sec"]
    return " ".join(tokens)


# --- Features and level keys (§4.4) ----------------------------------------------------------

# The six levels, most specific first. Their names are also the keys of
# "counts" in model.json.
LEVELS: tuple[str, ...] = (
    "train|daytype",
    "train",
    "line|dest|hour|daytype",
    "line|hourblock",
    "line",
    "global",
)


@dataclass(frozen=True)
class Features:
    """Everything the model looks at for one departure."""

    train: str
    line: str
    dest: str
    hour: int
    hourblock: int
    daytype: str
    operating_day: date
    departure_date: date


def features_for(train_number: str, line: str, destination: str, departs_at: datetime) -> Features:
    """Compute the features of a departure from the raw values NJT sends."""
    day = nytime.operating_day(departs_at)
    hour = nytime.new_york_hour(departs_at)
    return Features(
        train=train_number.strip(),
        line=line_code_for(line),
        dest=dest_key(destination),
        hour=hour,
        hourblock=hour // 3,
        daytype=nytime.daytype(day),
        operating_day=day,
        departure_date=nytime.departure_date(departs_at),
    )


def level_keys(features: Features) -> list[tuple[str, str]]:
    """The (level, key) pair for each of the six levels, most specific first."""
    f = features
    return [
        ("train|daytype", f"{f.train}|{f.daytype}"),
        ("train", f.train),
        ("line|dest|hour|daytype", f"{f.line}|{f.dest}|{f.hour}|{f.daytype}"),
        ("line|hourblock", f"{f.line}|{f.hourblock}"),
        ("line", f.line),
        ("global", ""),
    ]
