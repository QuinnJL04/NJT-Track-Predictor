# penntrack-model

The Python side of Penn Track's track prediction. It learns, from the history of which
track each NJ Transit train actually left New York Penn from, how likely each track is
for an upcoming departure. It writes `model.json`, which the TypeScript app loads.

The design is in [`docs/archive/real-data-and-model.md`](../docs/archive/real-data-and-model.md)
(§3 and §4.4). This README explains it in plain words.

## Setup

Python 3.10 or newer. From the repository root:

```sh
python3 -m venv model/.venv
. model/.venv/bin/activate
pip install -e "model[dev]"      # add ,db to read straight from Postgres: "model[dev,db]"
pytest model
```

The only runtime dependency is `tzdata` (time zone data for `zoneinfo`).

## Commands

```sh
python -m penntrack_model --help
python -m penntrack_model train    --labels data/labels.csv
python -m penntrack_model evaluate --labels data/labels.csv
python -m penntrack_model export   --labels data/labels.csv --out-dir src/lib/predict
python -m penntrack_model synth    --out data/labels.csv
python -m penntrack_model fixtures --out tests/fixtures/model
```

| Command    | What it does                                                                                                                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `train`    | Fits on every label and prints a summary (label count, tracks, keys per level). Writes nothing.                                                                                                                                             |
| `evaluate` | Holds out the last 7 operating days, prints the metrics and writes `model/reports/<YYYY-MM-DD>.md`. Needs 14 operating days.                                                                                                                |
| `export`   | Runs `evaluate`. If the model beats the baseline, refits on **all** labels and writes `model.json` and `golden.json` to `--out-dir`.                                                                                                        |
| `synth`    | Writes made-up but realistic `labels.csv` so you can try everything without real data.                                                                                                                                                      |
| `fixtures` | Regenerates the shared TypeScript test fixtures (`model.json`, `golden.json`, `keys.json`) from synthetic data. Run it whenever you change anything in `keys.py`, `time.py`, `model.py`, `export.py` or `synthetic.py`; a test checks this. |

Input is either `--labels data/labels.csv` (from `npm run data:export`) or
`--database-url postgres://...` (needs the `db` extra; a read-only role is enough).
`--observations data/observations.csv` adds the old stub's accuracy to the report.
`--current-model src/lib/predict/model.json` (on `evaluate` and `export`) re-scores the
model the app uses now on the same test week and adds it to the report; `export` then
also requires the new top-1 to be at least the current one minus 0.02. The placeholder
`{ "schema": 0 }` counts as no current model, and an older `backoff-v1` file (whole
counts, no half-life) is re-scored as it is.
`--half-life-days N` (on `train`, `evaluate` and `export`, default 28) sets how fast old
labels stop counting; `--half-life-days 0` turns the decay off, for comparison.

Exit codes: `0` ok, `2` not enough data (fewer than 14 operating days), `3` export
refused (the model does not beat the baseline, is more than 0.02 top-1 below the current
model, or `model.json` would be 500 KB or more).

## How the model works

**Features.** For each departure we look at: the train number, the line (a two-letter
code such as `NE`), the destination (simplified, e.g. `"Trenton -SEC &#9992"` becomes
`trenton`), the New York hour, a three-hour block (`hour // 3`), and whether the
operating day is a weekday, Saturday or Sunday. The operating day runs from 03:00 to
02:59, so a train at 00:30 on Sunday counts as Saturday night.

**Training is (weighted) counting.** For every labelled departure, we add its weight
(below) to its track in six tables, from most specific to most general:

| #   | Level                       | Example key               |
| --- | --------------------------- | ------------------------- |
| 1   | `train\|daytype`            | `6933\|saturday`          |
| 2   | `train`                     | `6933`                    |
| 3   | `line\|dest\|hour\|daytype` | `ME\|dover\|17\|saturday` |
| 4   | `line\|hourblock`           | `ME\|5`                   |
| 5   | `line`                      | `ME`                      |
| 6   | `global`                    | (empty string)            |

**Recent labels count more.** NJ Transit changes timetables a few times a year, and the
tracks a train uses can change with them. So a label does not count 1 forever. It counts

```
w = 0.5 ** (age_days / H)
```

where `H` is the half-life (28 days by default, `params.halfLifeDays` in `model.json`)
and `age_days` is how many days the label's operating day lies before the **reference
date**, the last operating day in the training data (`data.referenceDate`). A label from
the reference day counts 1, one from 4 weeks earlier 0.5, from 8 weeks earlier 0.25. The
counts in every table are these weights added up, so they are decimals; they are
rounded to 4 decimals right after counting, and entries that round to 0 are dropped.
Python then predicts from exactly those rounded numbers, the same ones the app reads.
With `H = 28`, a train that used track 1 for 8 weeks and then switches to track 4 is
predicted on track 4 after about 23 days (3 weeks is not quite enough: 0.52 against
0.47); without the decay it would take 8 weeks. A smaller `H` reacts faster but forgets
regular patterns sooner. Model id `backoff-v2` is this model; `backoff-v1` was the same
with every weight 1.

**Predicting blends the tables.** Start with the global table: every track gets its
share of all departures, plus one so no track is ever impossible. Then go up the levels
(5, 4, 3, 2, 1). At each level that has seen this key, mix what it saw with the estimate
so far:

```
p_k(track) = (count at this level + α × p_previous(track)) / (total at this level + α)
```

With α = 3, a level needs about 3 (weighted) departures before its own counts outweigh the
broader estimate. `total at this level` is added up in track order, so Python and
TypeScript get the same float to the last bit. A train seen 20 times is mostly predicted from its own history; a brand-new
train falls back to its line, hour and destination. A level that has never seen the key
is skipped.

Finally we sort tracks by probability (ties: lower track number first), keep the top 3,
and round each probability **down** to 2 decimals (adding 1e-9 first so 0.29 does not
become 0.28 through floating-point error). The TypeScript app does exactly the same
arithmetic, in the same order; `golden.json` proves it.

**Evaluation.** We pretend it is a week ago: train on everything except the last 7
operating days, then predict those 7 days. The reference date for the weights is the
last _training_ day, never a test-week day, so nothing leaks from the test week. The
same split is scored a second time with no decay, and the report shows both (top-1,
top-3 and log loss side by side) so you can see whether the decay helps. The gate is
applied to the decayed model, which is the one exported. We report how often the top track was right
(top-1), how often the right track was in the top 3 (top-3), the mean log loss (how
surprised the model was by the truth; lower is better), and calibration (when the model
says 60 % or more, how often it is right). The baseline is "always guess the line's most
common track". The model is exported only if its top-1 beats the baseline.

## Retraining

1. `npm run data:export` (writes `data/labels.csv` and `data/observations.csv`).
2. `python -m penntrack_model export --labels data/labels.csv --observations data/observations.csv --current-model src/lib/predict/model.json --out-dir src/lib/predict`
3. Read the report in `model/reports/`, run `npm test` and `pytest model`, commit
   `model.json`, `golden.json` and the report.

The weekly retrain workflow (`.github/workflows/retrain.yml`, docs/archive/real-data-and-model.md §4.6) runs exactly
these steps and opens a pull request; [`docs/operations.md`](../docs/operations.md) has its setup.

## Files

| File                            | Purpose                                                                   |
| ------------------------------- | ------------------------------------------------------------------------- |
| `penntrack_model/time.py`       | New York dates: departure date, operating day, hour, daytype              |
| `penntrack_model/keys.py`       | Line codes, destination keys, features, level keys                        |
| `penntrack_model/data.py`       | Read `labels.csv` / `observations.csv` or Postgres                        |
| `penntrack_model/model.py`      | `BackoffModel`: counting and the prediction steps                         |
| `penntrack_model/evaluate.py`   | Split, metrics, baseline, report                                          |
| `penntrack_model/export.py`     | The gate, refit, `model.json` and `golden.json`                           |
| `penntrack_model/synthetic.py`  | Deterministic synthetic labels                                            |
| `penntrack_model/fixtures.py`   | The shared TypeScript fixtures, including the `keys.json` cases           |
| `penntrack_model/holidays.json` | NJT holidays and modified-service days, shared with `src/lib/holidays.ts` |
| `tests/`                        | pytest suite                                                              |

## Decisions

Where the spec left room, these are the choices made. The TypeScript side must make the
same ones (the shared fixtures check most of them).

1. **Operating day across DST.** "New York date of (time − 3 hours)" subtracts 3 hours
   from the absolute instant, then converts to New York. On the two DST days this
   differs from "wall clock minus 3 h" for one hour: on 2026-03-08, trains at 03:00–03:59
   EDT belong to Saturday 03-07; on 2026-11-01, trains at 02:00–02:59 EST belong to
   Sunday 11-01. Both cases are in `keys.json`.
2. **Entity decoding** is exactly `decodeEntities` in `njt-normalize.ts`: `&#NNN` with an
   optional `;`, then `&amp;`, then trim. Nothing else (`&lt;` stays as is).
3. **Line code steps** run in the spec's order: lowercase, decode, strip one trailing
   `" line"`, collapse whitespace (runs of whitespace become one space, ends trimmed),
   look up. The `line_code` column of `labels.csv` is ignored; the code is recomputed
   from `line` so training and serving cannot disagree.
4. **Destination key**: decode, lowercase, remove ✈ (U+2708) and U+FE0F, then drop every
   whitespace-separated token equal to `-sec`, then join with single spaces. Removing ✈
   first means `"Trenton -SEC✈"` also becomes `trenton`. `"Rahway-SEC"` keeps its
   suffix because it is not a separate token.
5. **Hour in keys** is written without padding (`7`, not `07`).
6. **Track order**: tracks made only of digits `0-9` come first, by number (ties by
   string); others follow in plain string order.
7. **Operating days** in the 14-day rule and the 7-day test week are days that have at
   least one label, so a missed night does not shrink the test week.
8. **Log loss** uses the unrounded probability; a test-week track never seen in
   training gets probability 1e-15 instead of 0.
9. **Calibration** counts rows whose displayed top `p` (after flooring) is at least 0.6.
   It is `null` in `model.json` if there are none.
10. **Baseline**: each line's most common track in the training days (ties go to the
    lower track); a line never seen falls back to the overall most common track.
11. **Gate**: top-1 must be strictly greater than the baseline's top-1. With
    `--current-model`, it must also be at least the current model's top-1 minus 0.02
    (compared with 1e-9 of slack, so exactly 0.02 worse passes). The current model is
    scored as committed, not refitted.
12. **500 KB** means 500,000 bytes of the written `model.json`.
13. **`model.json`** is tab-indented JSON, still `schema: 1` (the app reads decimal counts
    the same way as whole ones; `params.halfLifeDays` and `data.referenceDate` are extra
    fields). Counts are sorted by key, tracks inside in track order, and only non-zero
    counts are stored. Counts are rounded to 4 decimals and written as whole numbers when
    they are whole. `metrics` come from the held-out week
    (before the refit), rounded to 4 decimals. `data.from` / `data.to` are operating days.
14. **`golden.json`** is a JSON array. Labels are sorted by (departure time, train
    number), 50 are drawn with `random.Random(7).sample`, and the result is sorted the
    same way. `line` and `destination` are as stored (entities not decoded);
    `departsAt` is formatted like JavaScript's `toISOString()`
    (`2026-11-03T12:25:00.000Z`).
15. **Report** file name is the New York date of `trainedAt`. It is written even when the
    gate fails, so you can see why.
16. **Stub comparison** joins `track_observations` (`train_number`, `service_date`) to the
    test-week labels (`train_number`, `departure_date`) and scores the first track of
    `first_prediction`.
17. `train` writes no files, so an unevaluated model can never be exported by accident.
18. **Holidays.** Labels whose operating day is in `penntrack_model/holidays.json` (NJT
    holidays and early-getaway days, 2026–2027) are left out before the split, so they
    count toward neither the 14 days nor the test week, and out of the refit. The report
    lists them under Notes. Holidays follow the operating day: 01:30 on New Year's Day is
    New Year's Eve's. `src/lib/holidays.ts` reads the same file, and `keys.json` carries a
    `holiday` flag per case so both sides agree. The synthetic month includes Thanksgiving
    (11-25 to 11-27), so the fixtures train on 25 of its 28 days. The 2027 dates follow
    the 2026 pattern; check them against NJT's advisories and edit the JSON (then run
    `fixtures`) when NJT announces its schedules.
19. **Age** is counted in calendar days between operating days (not departure dates, so a
    00:30 train on the reference night is age 0, not -1). Holidays left out of the data
    still count toward a label's age. `data.referenceDate` is `data.to`.
20. **Re-scoring the current model** uses its counts as committed, whatever its half-life
    or model id; a `backoff-v1` file reads as half-life 0.
