> Historical design spec; current docs are in [docs/](../).

# Spec: real data, training pipeline and track model

Status: revised after review (rev 2) · Owner: QuinnJL04 · 2026-12-05

## 1. Goal

Finish Penn Track v1:

1. The live board runs on real NJ Transit data and shows a full 2 hours of departures.
2. Every NJT departure from New York Penn is recorded with the track it actually used,
   every day.
3. A Python program learns from that history and produces track predictions.
4. The app uses those predictions instead of the stub.

## 2. What the real data showed (2026-12-05)

Fixtures: `tests/fixtures/njt-ny-20261205-2211.json` (live `getTrainSchedule`, captured
17:11 ET) and `tests/fixtures/njt-ny-station-schedule-20261205.json` (`getStationSchedule`,
captured about 17:14 ET).

| Finding                                                                                                                                                                                                                                                                                                                         | Consequence                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `getTrainSchedule` returns **exactly 19 items**, Amtrak included, not a time window. That was about 3 hours on a Saturday evening; at weekday rush it can be well under 1 hour.                                                                                                                                                 | The live feed alone can't fill the 2 hr view (§4.2).                                                |
| 7 of the 19 were Amtrak: `LINECODE "AM"`, `LINEABBREVIATION "AMTK"`, `LINE` `KEYSTONE` / `REGIONAL` / `AMTRAK` / `ACELA`.                                                                                                                                                                                                       | Filter on `LINECODE === "AM"` explicitly (§4.1).                                                    |
| Live `TRACK` is set only while `STATUS` is `"BOARDING"`; otherwise `STATUS` is `" "`. `SEC_LATE` can be negative (`"-60"`).                                                                                                                                                                                                     | `normalize()` handles these; lock them in with tests.                                               |
| `getStationSchedule` (sent with `NJTOnly=true`; every row came back NJ Transit) returns a **top-level array** `[{ STATION_2CHAR, STATIONNAME, ITEMS }]` of 172 rows: 87 departures (`DIRECTION "Westbound"`, `STOP_CODE "LV"`) and 85 arrivals (`"Eastbound"`, `"S"`). The rows run from 12:02 AM on Dec 5 to 1:22 AM on Dec 6. | One call gives the whole timetable.                                                                 |
| 54 of the 87 departures carry a `TRACK`: every train scheduled before 17:11 (52), plus 6933 (5:11 PM) and 7861 (5:14 PM), which were **still boarding**.                                                                                                                                                                        | A track does not mean the train has left. "Departed" must be time-based (§4.3).                     |
| Train numbers repeat across midnight. 7201, 7205, 7801, 7803 and 7805 each appear twice: early Dec 5 (with tracks) and early Dec 6 (no track yet).                                                                                                                                                                              | Every key uses the **calendar date of the scheduled departure** (§3), never the train number alone. |
| Line names differ by endpoint: live `"Northeast Corrdr"`, `"No Jersey Coast"`, `"Morristown Line"` vs schedule `"Northeast Corridor Line"`, `"North Jersey Coast Line"`, `"Morris & Essex Line"`, `"Montclair-Boonton Line"`. The schedule has no `LINECODE` or colors.                                                         | A canonical line code is derived from the name everywhere (§3.2).                                   |
| Live `BACKCOLOR` per line: NE `#F7505E`, NC `#009CDB`, ME `#00953B`.                                                                                                                                                                                                                                                            | These become the fallback colors, so one line never shows in two colors.                            |

Tracks on the 54 labeled rows: 1–4 make up 43; the others were 7, 8, 9, 10, 12, 13 and 14.

## 3. Definitions (shared by every component)

### 3.1 Dates

- **Departure date**: the New York calendar date of a train's scheduled departure
  (`YYYY-MM-DD`). It's part of `Departure.id` (already `<train>-<YYYYMMDD>`), the label key,
  the observation key and the merge key. Two rows are the same train only if
  `trainNumber` **and** departure date match.
- **Operating day**: subtract 3 hours from the instant (UTC), then take the New York
  calendar date. Normally trains from 00:00 to 02:59 belong to the previous operating day.
  On DST change days the boundary moves by an hour (2026-03-08: 03:00–03:59 count as
  Saturday; 2026-11-01: 02:00–02:59 count as Sunday); `tests/fixtures/model/keys.json`
  pins both. Used for cache keys, call budgets and the model's `daytype` feature. A
  Saturday-night 12:05 AM train is "saturday".
- All New York conversions go through one helper per language:
  `src/lib/time.ts` (TS) and `penntrack_model/time.py` (Python, `zoneinfo` + `tzdata`).

### 3.2 Line code

`lineCodeFor(name)`: lowercase, decode entities, remove a trailing `" line"`, collapse
whitespace, then look it up exactly:

| Code | Accepted names (after normalizing)       |
| ---- | ---------------------------------------- |
| `NE` | `northeast corridor`, `northeast corrdr` |
| `NC` | `north jersey coast`, `no jersey coast`  |
| `ME` | `morris & essex`, `morristown`           |
| `MC` | `montclair-boonton`, `montclair boonton` |
| `GS` | `gladstone branch`, `gladstone`          |
| `RV` | `raritan valley`                         |

Anything else → `"??"`. `lineCode` comes from this function only, even when NJT sends
`LINECODE`. A test asserts it equals `LINECODE` on every NJT row of the live fixture, so
training (schedule names) and serving (live names) always agree.

### 3.3 Destination key

A lookup key, never displayed: decode `&#NNN;` and `&amp;` exactly as
`decodeEntities` does today (no other entities), lowercase, remove the token `-sec`,
remove `✈` (U+2708) and U+FE0F, collapse whitespace, trim. `"Trenton -SEC &#9992"` → `"trenton"`.

## 4. Design

### 4.1 Live data fixes (PR B1)

- `Departure` gains `lineCode: string` and `source: 'live' | 'schedule'`. The mock sets
  both (`source: 'live'`).
- Amtrak filter: `LINECODE === "AM"` (keep the existing text check as a fallback).
- Fallback colors switch to NJT's observed `BACKCOLOR` values (§2). They apply only when
  a row has no `BACKCOLOR`.
- Tests run `normalize()` on the real fixture: 12 departures, 2 posted (6933 → 1,
  7861 → 9), `lineCode` equals `LINECODE`, no Amtrak.

### 4.2 Full-day board (PR B2)

- `getStationSchedule()` in `src/lib/server/njt.ts`: POST `token`, `station=NY`,
  `NJTOnly=true`. It unwraps the top-level array.
- `normalizeStationSchedule(info, fetchedAt)` in `njt-normalize.ts`: keeps rows with
  `DIRECTION === "Westbound"` and `STOP_CODE === "LV"`, and maps them to `Departure`:
  - `source: 'schedule'`, `status: 'scheduled'` (a new status value);
  - `track` posted if `TRACK` is non-blank, else `predictTrack()`;
  - `line` and `destination` as received (entities decoded only);
  - `lineCode` per §3.2; `lineColor` from a live row with the same `lineCode` on the
    board if any, else the fallback.
- **Merge** (in `source.ts`): `normalize()` also returns `liveUntil`, the latest
  `SCHED_DEP_DATE` across **all 19 raw items, Amtrak included**. The board is every live
  departure, plus schedule departures with `departsAt > liveUntil` whose `Departure.id`
  isn't already listed. Schedule rows inside the live window are dropped, so a train that
  vanished from the live feed (cancelled, say) doesn't come back.
- **UI**: rows with `status: 'scheduled'` show a small muted "Scheduled" label in place of
  a status pill. Their track badge works as usual. This is honest about where the row came
  from, and it satisfies the "may not be real time" rule for timetable rows. The
  board-level stale notice keeps using the live `fetchedAt`.
- **Cache and budget**, all in KV:
  - `njt:station-schedule:<operatingDay>`: the normalized day, TTL 30 h.
  - `njt:station-schedule:calls:<NY calendar date>`: an atomic counter for every
    `getStationSchedule` request, token retries included. It counts by **calendar date**,
    because NJT's limit is assumed to reset at midnight.
  - Board share: at most **2 attempts** per operating day, at least 2 h apart (lock key
    `njt:station-schedule:board-lock`, TTL 2 h). Labels share: at most **2** per operating
    day (§4.3). Absolute cap **4** per calendar date, leaving 1 of NJT's 5 for manual
    captures. With the 23:20 and 01:50 label runs, no calendar date can exceed it.
  - When the KV store is in-memory (no Redis configured) **and** `NODE_ENV ===
"production"`, schedule calls are refused, because a per-instance counter can't
    enforce a daily limit. Dev still works.
  - If no schedule is available, the board is the live 19 only, as today.
- `/api/cron/log` writes only `source === 'live'` departures to `track_observations`.

### 4.3 Label pipeline (PR C)

- `migrations/002_track_labels.sql`:

  ```sql
  CREATE TABLE IF NOT EXISTS track_labels (
    train_number        text        NOT NULL,
    departure_date      date        NOT NULL,  -- §3.1
    line                text        NOT NULL,  -- as received
    line_code           text        NOT NULL,  -- §3.2
    destination         text        NOT NULL,  -- as received
    scheduled_departure timestamptz NOT NULL,
    track               text        NOT NULL,
    first_captured_at   timestamptz NOT NULL,
    captured_at         timestamptz NOT NULL,  -- latest capture; track is last-writer-wins
    PRIMARY KEY (train_number, departure_date)
  );
  ```

- **Departed**: a schedule row is a label when `TRACK` is non-blank **and**
  `scheduled_departure < captured_at − 15 minutes`. A later capture overwrites `track`
  (NJT can reassign tracks) and `captured_at`, but never `first_captured_at`.
- `logLabels(db, rows, capturedAt)` in `src/lib/server/labels.ts`: one multi-row upsert.
  It returns `{ labeled, skippedNotDeparted, skippedNoTrack }`.
- `GET /api/cron/labels`, protected by `CRON_SECRET` like `/api/cron/log`. It calls
  `getStationSchedule()` directly (labels share of the budget, §4.2; it doesn't read the
  board cache) and logs labels. `?force=1` bypasses the time-of-day check but not the
  budget.
- **Schedule** (rev 3, 2026-12-31: GitHub's scheduler proved too late for ±40 min windows;
  the route now accepts one run in each of two slots, **evening 21:00–23:59** and **late
  00:00–02:59** New York time, and the workflow tries every 15 minutes across them. The
  original design follows.) `.github/workflows/labels.yml` targets **23:20** and **01:50** New York
  time. Rows date themselves (§3.1), so a run on either side of midnight is safe: it labels
  whatever has departed. The two runs cover each other's misses (23:20 gets the day up to
  about 23:05; 01:50 gets the late trains, _if_ the response hasn't rolled over yet).
  - Cron lines in UTC for both offsets: `20 3,4 * * *` and `50 5,6 * * *`.
  - The route runs only within ±40 min of a target in New York time, so each night does
    one real run per target.
- **To verify during week 1** (operator): when the response rolls over to the next day.
  If the 01:50 run shows the late trains already gone, move it earlier (e.g. 00:20) and
  accept losing the last few trains.
- `npm run data:export` (replaces `logger:export`) writes `data/labels.csv` and
  `data/observations.csv`. **CSV contract** (header row, UTF-8, comma-separated, RFC 4180
  quoting, timestamps ISO 8601 UTC with `Z`):
  - `labels.csv`: `train_number,departure_date,line,line_code,destination,scheduled_departure,track,first_captured_at,captured_at`
  - `observations.csv`: the `track_observations` columns in table order, with `first_prediction` as JSON text.
- `docs/runbook.md`: §6 as step-by-step commands.

### 4.4 Python model (PR D)

> **Current behaviour (`backoff-v2`):** counts are now recency-weighted. Each label adds
> `0.5 ** (age_days / params.halfLifeDays)` (default 28) instead of 1, relative to
> `data.referenceDate`, the last operating day in the training data (in evaluation, the
> last training day). Counts are stored and used rounded to 4 decimals; the prediction
> steps below are unchanged, and `n_k` is added in `T` order. `schema` stays 1. See
> [model/README.md](../../model/README.md).

Layout (Python ≥ 3.10; runtime dependency `tzdata` only; `psycopg[binary]` as an optional
`db` extra; `pytest` as dev):

```
model/
  pyproject.toml
  README.md
  penntrack_model/
    time.py        # §3.1
    keys.py        # §3.2, §3.3, feature keys
    data.py        # read labels.csv (or Postgres with --database-url)
    model.py       # BackoffModel
    evaluate.py    # split, metrics, baseline, report
    export.py      # model.json, golden.json
    __main__.py    # python -m penntrack_model {train,evaluate,export}
  tests/
```

**Features** for a departure: `train` (number), `line` (§3.2), `dest` (§3.3), `hour`
(New York hour of the scheduled departure, 0–23), `hourblock` (`hour // 3`), `daytype`
(`weekday` / `saturday` / `sunday` from the operating day, §3.1).

**Levels**, most specific first. Each key joins parts with `|`:

1. `train|daytype`, e.g. `6933|saturday`
2. `train`, e.g. `6933`
3. `line|dest|hour|daytype`, e.g. `ME|dover|17|saturday` (hour has no leading zero)
4. `line|hourblock`, e.g. `ME|5`
5. `line`, e.g. `ME`
6. `global`: the key is the empty string

**Prediction** (normative; TS and Python implement it exactly):

1. `T` = `tracks` from the model file, in file order (sorted numerically, non-numeric last).
2. `p6(t) = (c6(t) + 1) / (n6 + |T|)`.
3. For k = 5 down to 1: if `n_k > 0`, `p_k(t) = (c_k(t) + α · p_{k+1}(t)) / (n_k + α)`;
   otherwise `p_k = p_{k+1}`. Compute in float64, iterating `T` in order.
4. Sort `T` by `p1` descending; ties by numeric track ascending, then string.
5. Return the top 3 as `{ track, p: floor(p1 · 100 + 1e-9) / 100 }`.

`α = 3`, fixed (never tuned on the test week).

**Data rules**: the model trains on `track_labels` only. `track_observations` is used to
compare the stub's logged `first_prediction` with the truth in the report. It isn't used
for training. Labels whose operating day is in `model/penntrack_model/holidays.json`
(NJT holidays and early-getaway days, 2026–2027, shared with `src/lib/holidays.ts`) are
left out of training, evaluation and the refit; they don't count toward the 14 days. The
logger and label pipeline still record them.

**Evaluation**: needs **≥ 14 operating days** of labels.

- Train on all but the last 7 operating days; test on those 7.
- Report top-1 and top-3 accuracy, mean log loss, and calibration (rows with top
  `p ≥ 0.6`: how often top-1 was right).
- Baseline: most common track for the line.
- Report written to `model/reports/<YYYY-MM-DD>.md`.

**Export**: allowed only if evaluation passed and top-1 beats the baseline. It then
**refits on all data** and writes:

- `model.json` (shape below, `schema: 1`), under 500 KB;
- `golden.json`: 50 departures sampled deterministically (seed 7) from the data, with
  the refit model's outputs. Fields: `{ input: { trainNumber, line, destination, departsAt },
expected: [{ track, p }] }`.

```json
{
	"schema": 1,
	"model": "backoff-v1",
	"trainedAt": "2026-12-20T03:00:00Z",
	"data": { "from": "2026-12-06", "to": "2026-12-19", "labels": 2140, "operatingDays": 14 },
	"params": { "alpha": 3 },
	"tracks": ["1", "2", "3", "4", "7", "8", "9", "10", "12", "13", "14"],
	"counts": {
		"train|daytype": { "6933|saturday": { "1": 3, "2": 1 } },
		"train": {},
		"line|dest|hour|daytype": {},
		"line|hourblock": {},
		"line": {},
		"global": { "": { "1": 410, "2": 388 } }
	},
	"metrics": { "top1": 0.61, "top3": 0.9, "logLoss": 1.2, "baselineTop1": 0.38, "calibrated": 0.74 }
}
```

Tests use synthetic data only and include the golden round-trip (export, reload, same
outputs).

### 4.5 TypeScript integration (PR E)

- `src/lib/predict/model.json` is committed as a placeholder `{ "schema": 0 }` and
  imported statically, so the build never depends on a missing file.
- `src/lib/predict/model.ts` (first line `import 'server-only'`) implements §3 and the
  §4.4 prediction steps.
- `predictTrack()` uses the model when `schema === 1`, else the stub. Signature
  unchanged. `src/lib/data/mock.ts` keeps using the stub directly.
- `PREDICTION_MODEL` becomes `"<model>@<trainedAt>"`, or `"stub"`.
- Tests: golden parity against `tests/fixtures/model/{model,golden}.json`, which D's code
  generates from synthetic data. Every case matches exactly (2 decimals). Also: size
  under 500 KB, placeholder falls back to the stub, and §3 helpers agree with the shared
  vectors in `tests/fixtures/model/keys.json` (also generated by D).

### 4.6 Retraining (PR F)

`.github/workflows/retrain.yml`, weekly (Monday 10:00 UTC) and on demand:

1. Export with `DATABASE_URL_READONLY`, a read-only Postgres role. That's a repo secret
   the operator creates (§6).
2. Train, evaluate, and **re-score the current `model.json` on the same new test week**.
   Continue only if the new top-1 ≥ current top-1 − 0.02, or the current model is the
   placeholder.
3. Export, then run `npm test` and `pytest` **in this workflow**. A PR opened with
   `GITHUB_TOKEN` doesn't trigger CI, so parity is checked here.
4. Open a PR with `model.json`, `golden.json` and the report. Its author is
   `github-actions[bot]`. This is the only automated author in the repo, and it's not an AI
   assistant. The owner reviews and merges.

## 5. Delivery: stacked PRs

| #   | Branch                     | Contents                                           | Base                                       |
| --- | -------------------------- | -------------------------------------------------- | ------------------------------------------ |
| A   | `spec/real-data-and-model` | This spec, both fixtures, capture-script token fix | `main`                                     |
| B1  | `feat/live-data-fixes`     | §3.1 `time.ts`, §3.2, §4.1                         | A                                          |
| B2  | `feat/full-day-board`      | §4.2                                               | B1                                         |
| C   | `feat/label-pipeline`      | §4.3                                               | B2                                         |
| D   | `feat/track-model-python`  | §3 (Python), §4.4, Python CI job                   | C (built in parallel from A, then rebased) |
| E   | `feat/track-model-ts`      | §4.5                                               | D                                          |
| F   | `feat/retrain-workflow`    | §4.6                                               | E                                          |

Rules for every PR:

- Commits are authored by the owner's git identity. **No AI attribution** in commit
  messages or PR descriptions.
- `npm run lint`, `npm run check`, `npm test` and `npm run build` pass.
  `npm run test:e2e` passes when `src/app` or `src/components` change. `pytest` passes
  from D on.
- No secrets in code, fixtures, logs or PR text.

## 6. Runbook (owner / operator)

**Owner** steps need QuinnJL04's own clicks (account terms, OAuth, passwords).

1. **Owner:** Vercel → Storage: create Neon Postgres and Upstash Redis and connect both to
   `njt-track-predictor`.
2. Operator: run migrations 001 and 002. Create a read-only role and store its URL as the
   GitHub secret `DATABASE_URL_READONLY`.
3. **Owner:** copy `NJT_USERNAME`, `NJT_PASSWORD` and `NJT_TOKEN` from `.env` into Vercel
   with the provided command (values never shown).
4. Operator:
   - generate `CRON_SECRET` and set it in Vercel and GitHub;
   - set the GitHub variables `LOGGER_URL` and `LABELS_URL`;
   - set `DATA_SOURCE=njt` in Vercel.
5. Operator: redeploy, then verify:
   - real trains on the site, including "Scheduled" rows beyond the live window;
   - `track_observations` gains rows within 10 minutes;
   - `track_labels` gains rows after the first nightly run.
6. After 14 operating days, run the retrain workflow and merge its PR.

## 7. Owner decisions

- The repo is **public**. NJT's terms allow hosting the data on a third-party server
  without modifying it, so committing raw fixtures and per-train track counts looks
  allowed. Making the repo private removes the question entirely.

## 8. Non-goals (v1)

Stations other than New York Penn; Amtrak; holiday-specific predictions (holidays are only
excluded from training, §4.4); non-backoff models (a v2
can reuse the `model.json` interface by bumping `schema`); accounts and notifications.

## 9. Risks

| Risk                                          | Mitigation                                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| The schedule response rolls over before 01:50 | Week-1 check (§4.3); move the second run earlier                                                       |
| The 5-a-day limit                             | Per-purpose caps, an absolute cap of 4, every attempt counted, refused without shared KV in production |
| GitHub schedules run late or are skipped      | Rows date themselves; two runs a night; `?force=1` for backfill                                        |
| DST                                           | UTC cron lines for both offsets, plus a New York time-of-day check in the route                        |
| Too little data                               | Stub until 14 operating days; the report states its own metrics                                        |
| TS and Python drift apart                     | One normative algorithm (§4.4), golden and key vectors, parity tests in CI and in the retrain workflow |
| Track reassignment after capture              | Last-writer-wins `track`, plus `first_captured_at` kept for audits                                     |
