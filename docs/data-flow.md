# Data flow

How departures get from NJ Transit to the board and to MCP clients, how training data is
collected, and how it turns into predictions. Code paths are in [server.md](server.md);
tables are in [database.md](database.md).

```
                         NJ Transit RailData API (raildata.njtransit.com)
                     getToken · getTrainSchedule · getStationSchedule
                                         │
                                         ▼
 ┌──────────────────────────── Next.js on Vercel ─────────────────────────────┐
 │  njt.ts ── token, budgets ──► Upstash Redis (token, board cache, counters) │
 │     │                                                                      │
 │     ▼                                                                      │
 │  source.ts: live feed + day timetable → BoardSnapshot (cached 20 s)        │
 │     │                 │                         │                          │
 │     ▼                 ▼                         ▼                          │
 │  /api/board      /api/board/stream          /api/mcp (4 tools)             │
 │  (CDN ~15 s)     (SSE, every 5 s)           (OAuth, see mcp.md)            │
 │     │                 │                                                    │
 │     └──► browser board (SSE, falls back to polling)                        │
 │                                                                            │
 │  /api/cron/log ──► track_observations ─┐                                   │
 │  /api/cron/labels ─► track_labels ─────┤   Neon Postgres                   │
 └────────▲────────────────▲──────────────┼───────────────────────────────────┘
          │                │              │ read-only role
   training-logger.yml  labels.yml        ▼
   (GitHub Actions)    (GitHub Actions)  retrain.yml (Mondays) ─► PR with model.json
                                                                   │ merge + deploy
                                                                   ▼
                                                   predictTrack() uses the new model
```

## The live board

1. **Fetch.** `getTrainSchedule` returns the next 19 departures from New York Penn,
   Amtrak included. Amtrak rows are dropped (`LINECODE "AM"`), leaving about 12 NJ
   Transit trains. On a quiet evening that covers about 3 hours; at rush hour, less
   than one.
2. **Fill the rest of the day.** To fill the board's 2-hour view, the server adds rows
   from `getStationSchedule`, which returns the whole day's timetable in one call. Only
   timetable rows scheduled after the last live item (`liveUntil`, counted across all 19
   raw items) are added, and only if not already listed. Timetable rows inside the live
   window are dropped, so a train that left the live feed (cancelled, say) doesn't come
   back. They show a muted "Scheduled" label and take the live feed's color for their
   line. The timetable is fetched at most twice per operating day (at least 2 hours
   apart) and cached for 30 hours.
3. **Normalize.** NJT's fields become a `Departure` (`src/lib/types.ts`). Line,
   destination, train number and posted track are passed through as sent (only HTML
   entities are decoded). A train with no posted track gets a prediction from
   `predictTrack()`, always shown as "likely".
4. **Share.** The finished board is stored in Redis (`njt:board`) with its `fetchedAt`.
   Any server instance serves the stored board while it's under 20 s old. When it's
   older, one instance wins a lock and refetches while the rest keep serving the old one.
   If NJT fails, the last good board is served and nobody retries for 30 s.
5. **Deliver.**
   - `/api/board` returns the board as JSON. Vercel's CDN caches it (`s-maxage=10`,
     `stale-while-revalidate=5`), so pollers don't add upstream calls.
   - `/api/board/stream` is Server-Sent Events. It checks the board every 5 s, pushes it
     only when it changed, sends a keep-alive every 20 s and closes itself at 55 s (the
     browser reconnects).
   - The browser (`src/lib/data/board.ts`) uses SSE first. After 3 failed connections it
     polls `/api/board` every 15 s, and tries SSE again every 2 minutes. It pauses while
     the tab is hidden.
   - MCP tools read the same board through `getBoard()`, so they never call NJT
     themselves.
6. **Stale notice.** Server cache (20 s) + CDN (15 s) + poll (15 s) keeps the oldest
   board on screen at about 50 s. When `fetchedAt` is over 60 s old, the board and every
   MCP answer say "Information may not be real time."

With `DATA_SOURCE=mock` (the default), a simulated board stands in for NJT: it advances
in real time, posts tracks about 12 minutes before departure, and sometimes posts a
track other than the top prediction.

## Collecting training data

Two GitHub Actions workflows call cron routes on the production site with
`Authorization: Bearer $CRON_SECRET`. Vercel Cron on the Hobby plan runs each job at most
once a day (at some point within the scheduled hour), so `vercel.json` has a daily
heartbeat to `/api/cron/log` and a nightly call to `/api/cron/labels` at 03:30 UTC. That
lands in the evening slot (22:00–23:59 New York in either DST season), so the evening
label run no longer depends on GitHub's scheduler, which can skip a whole night; the
`labels.yml` workflow stays as a backup and for the late slot.

| Workflow              | Schedule                                         | Calls                                   | Writes                                                |
| --------------------- | ------------------------------------------------ | --------------------------------------- | ----------------------------------------------------- |
| `training-logger.yml` | every 5 min (`*/5 * * * *`), 5 calls 1 min apart | `/api/cron/log` (`LOGGER_URL`)          | `track_observations`                                  |
| `labels.yml`          | every 15 min, 01:00–07:45 UTC (`*/15 1-7 * * *`) | `/api/cron/labels` (`LABELS_URL`)       | `track_labels`                                        |
| `retrain.yml`         | Mondays 10:00 UTC, or on demand                  | reads both tables with a read-only role | a pull request                                        |
| `data-health.yml`     | daily 14:00 UTC                                  | `/api/cron/health` (`HEALTH_URL`)       | deletes expired tokens; a failed run emails the owner |

GitHub runs schedules on a best-effort basis: in practice the 5-minute logger fires only
a few times a day, and runs can be hours late. Neither job needs exact timing. Rows date
themselves, so a late run still records the right trains, and nothing is lost by
running twice.

### Observations (`/api/cron/log`)

Each call reads the board through the same cache as the site (at most one NJT call) and
upserts every **live** row into `track_observations`, one row per train per service
date. It records when the train was first and last seen, the prediction shown at first
sight, the first and latest posted track, and the latest status and delay. Timetable
rows are skipped. Observations are a secondary record: the model doesn't train on them;
the report uses them to score the predictions the site showed. Merge rules are in
[database.md](database.md#track_observations).

### Labels (`/api/cron/labels`)

The live feed only shows a track while a train boards, so the model trains on **labels**
instead: the track each train actually left from, read from `getStationSchedule`, which
keeps the track on every row once it's posted.

- A timetable row becomes a label when it has a track **and** was scheduled more than
  15 minutes before the capture (boarding trains have a track too).
- The route runs at most once in each of two nightly slots, New York time: **evening**
  21:00–23:59 and **late** 00:00–02:59. The workflow tries every 15 minutes across both
  (the UTC cron covers both DST offsets); the first call in a slot runs, the rest answer
  `already ran in the … slot` without calling NJT. A failed run releases its slot so the
  next call can retry.
- The evening run gets the day up to about 15 minutes before it ran. The late run gets
  the last trains, if NJT's response hasn't rolled over to the next day yet (see
  [operations.md](operations.md#rollover-check)).
- `?force=1` (or running the workflow with `force`) skips the slot check, never the
  call budget.

## Retraining

`retrain.yml` exports both tables with `DATABASE_URL_READONLY`, then runs the Python
model in `model/`:

1. It needs **14 operating days** of labels (holidays excluded). With fewer, the run ends
   successfully and says so in the job summary.
2. It trains on all but the last 7 operating days, tests on those 7, and re-scores the
   committed `model.json` on the same week.
3. It exports only if the new model's top-1 accuracy beats the per-line baseline **and**
   is at least the current model's minus 0.02. It then refits on all data.
4. It runs `npm test` (TypeScript/Python parity) and `pytest`, then opens a pull request
   from `github-actions[bot]` with `src/lib/predict/model.json`, `golden.json` and the
   report in `model/reports/`.
5. You review and merge. Vercel deploys, and `predictTrack()` starts using the model.

Until then `model.json` is the placeholder `{ "schema": 0 }` and predictions come from a
stub: a fixed pseudo-random guess per train number, weighted toward tracks 1–4. It says
nothing real about tracks. Details: [server.md](server.md#track-prediction).

## NJ Transit limits and budgets

| Limit (from NJT)                              | How the app stays under it                                                                                                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **5 tokens** per account per day              | One token in Redis (`njt:token`), reused until NJT rejects it. Only the instance holding `njt:token:lock` calls `getToken`; a failure blocks retries for 30 s. `NJT_TOKEN` seeds the store.                                                                         |
| **5 `getStationSchedule` calls** per day      | Every request, token retries included, is counted per New York calendar date and refused past **4**, leaving 1 for manual captures. The board gets 2 attempts per operating day (at least 2 h apart); labels get the other 2.                                       |
| **100,000 requests** per day across all feeds | Every NJT request is counted per New York date (`njt:calls:<date>`). At 80,000 the server logs a warning; past 95,000 it stops calling NJT and serves the cached board, flagged as not real time, until midnight. Normal use is at most ~4,320 board fetches a day. |

Without Redis in production, `getStationSchedule` calls are refused outright, because a
per-instance counter can't enforce a daily limit: the board is then the live feed alone
and the label route answers 429. Local development works without Redis.

An "operating day" runs 03:00–02:59 New York time (the instant minus 3 hours, as a New
York date), so trains just after midnight belong to the previous evening.

## Data agreement obligations

What NJT's data access agreement requires, and where the app handles it:

- **Serve from our server, never NJT's.** Browsers only call `/api/board` and
  `/api/board/stream`; only `src/lib/server/` talks to `raildata.njtransit.com`.
- **Say when data may not be real time** (over 1 minute old). Every snapshot and MCP
  answer carries `fetchedAt`, and the notice appears past 60 s.
- **Don't modify the data.** Line, destination, line color, posted track and train
  number pass through as sent; only HTML entities are decoded. Values are added only
  where NJT gives none: predicted tracks (always "likely", never shown as posted) and a
  fallback line color. Showing a subset (no Amtrak, few fields) is allowed.
- **Don't imply an NJT license or accuracy.** The footer and every MCP answer carry the
  disclaimer in `src/lib/disclaimer.ts`.
- **Stay under the request cap**, or get NJT's written consent first (notice to
  passcomm@njtransit.com). See the budgets above.

## What the real data showed

Captured on 2026-12-05 (`tests/fixtures/njt-ny-20261205-2211.json` and
`njt-ny-station-schedule-20261205.json`); `npm test` runs both through the normalizers.

- `getTrainSchedule` returns **exactly 19 items**, not a time window. 7 of them were
  Amtrak (`LINECODE "AM"`).
- Live `TRACK` is set only while `STATUS` is `"BOARDING"`; otherwise `STATUS` is `" "`.
  `SEC_LATE` can be negative.
- `getStationSchedule` returns a top-level array with one station: 87 departures and 85
  arrivals, from just after midnight to about 1:20 AM the next day. Departures already
  boarding carry a track too, which is why "departed" is time-based.
- **Rollover:** the response covers one service day plus its after-midnight trains. When
  it switches to the next day is what the late label run depends on (still to be
  confirmed; see [operations.md](operations.md#rollover-check)).
- **Train numbers repeat across dates.** 7201, 7205, 7801, 7803 and 7805 each appeared
  twice: early Dec 5 (with tracks) and early Dec 6 (no track yet). Every key therefore
  pairs the train number with the New York date of its scheduled departure.
- Line names differ by endpoint (`"Northeast Corrdr"` live vs `"Northeast Corridor
Line"` in the timetable), so `lineCodeFor()` derives one code (`NE`, `NC`, `ME`, `MC`,
  `GS`, `RV`) from either spelling.
- Of 54 labeled rows, tracks 1–4 made up 43.

To capture a fresh fixture: `npm run njt:capture` (spends NJT calls; it writes to
`tests/fixtures/`).
