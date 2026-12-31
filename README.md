# Penn Track

NJ Transit departures from New York Penn Station, with the track: posted when NJT has
announced it, predicted when it hasn't. One screen, built for a phone.

Next.js 16 (App Router) + React + TypeScript, deployed to Vercel. Predictions come from a
model trained on recorded tracks (`model/`, loaded by `src/lib/predict/model.ts`); until the
first training run commits `src/lib/predict/model.json`, a deterministic stub
(`src/lib/predict/stub.ts`) stands in.

## Develop

Needs Node 22+.

```bash
npm install
cp .env.example .env
npm run dev
```

`DATA_SOURCE=mock` (the default) serves a simulated board that advances in real time:
tracks post about 12 minutes before departure, and some post to a track other than the
top prediction.

```bash
npm test        # unit tests (mock board, stub, NJT normalize, training log)
npm run check   # TypeScript (generates Next's route types first)
npm run lint
```

**Testing:** `npm test` runs the Vitest unit tests; `npm run test:e2e` runs the Playwright
suite in `e2e/` against the mock dev server, in Chromium at phone (390×844) and desktop
(1280×800) sizes (first time: `npx playwright install chromium`). CI
(`.github/workflows/ci.yml`) runs lint, check, unit tests, build and e2e on every push and PR.

## MCP server

The board is also an MCP server at `/api/mcp` (Streamable HTTP, stateless), with four
read-only tools: `get_departures`, `get_train`, `get_track` and `list_lines`
(`docs/spec/mcp-oauth-site.md` §3). Tools read the same cached board as the site, so they
never call NJ Transit themselves. Each result has structured content and a short text
rendering, and carries `fetchedAt`, the disclaimer and, past 60 s, the "may not be real
time" notice.

The endpoint requires OAuth 2.1 (spec §4): an MCP client that gets a 401 discovers the
sign-in server from the `WWW-Authenticate` header, registers itself, sends the user through
GitHub sign-in and a consent screen, and calls the tools with a one-hour access token bound
to `/api/mcp`. Only GitHub logins on `AUTH_ALLOWED_GITHUB_LOGINS` get in. Requests are
limited to 60 a minute and 5,000 a day per user, with 429 and `Retry-After` past that.
`/connect` tells people what to paste into their client; `/account` lists connected clients
with Revoke.

To try it locally you need a Postgres (any throwaway one) and the dev sign-in:

```bash
psql "$DATABASE_URL" -f migrations/003_auth.sql
DATA_SOURCE=mock AUTH_DEV_LOGIN=1 BETTER_AUTH_URL=http://localhost:3000 \
  BETTER_AUTH_SECRET=$(openssl rand -base64 32) DATABASE_URL=postgres://... npm run dev
npm run mcp:oauth-e2e -- http://localhost:3000   # the whole OAuth flow, with a headless browser
npx @modelcontextprotocol/inspector              # or connect the Inspector to http://localhost:3000/api/mcp
```

`npm run test:e2e` needs the same: set `DATABASE_URL` to a throwaway database (the e2e
setup applies migration 003 to it). `AUTH_DEV_LOGIN` is refused in production: the server
won't start with it set.

### Sign-in runbook (production)

Sign-in is off until `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` and `DATABASE_URL` are all set;
until then `/api/mcp` answers 503 and the sign-in pages say it isn't set up.

1. **Database.** Apply the migration to the production Neon database (the one in
   `DATABASE_URL`; use Neon's _pooled_ connection string, host ending `-pooler`):
   `psql "$DATABASE_URL" -f migrations/003_auth.sql`. It only creates tables (`user`,
   `session`, `account`, `verification`, `jwks`, `oauth*`) and is safe to re-run.
2. **GitHub OAuth App.** GitHub → Settings → Developer settings → OAuth Apps → New OAuth
   App. Application name: Penn Track. Homepage URL: the production URL, e.g.
   `https://penn-track.example`. Authorization callback URL:
   `https://penn-track.example/api/auth/callback/github`. Leave "Enable Device Flow" off.
   Copy the Client ID, generate a client secret.
3. **Vercel env (Production).**

   | Variable                     | Value                                                                          |
   | ---------------------------- | ------------------------------------------------------------------------------ |
   | `BETTER_AUTH_SECRET`         | `openssl rand -base64 32`; keep it stable (it encrypts the token-signing keys) |
   | `BETTER_AUTH_URL`            | The production origin, e.g. `https://penn-track.example` (no path)             |
   | `GITHUB_CLIENT_ID`           | From step 2                                                                    |
   | `GITHUB_CLIENT_SECRET`       | From step 2                                                                    |
   | `AUTH_ALLOWED_GITHUB_LOGINS` | `QuinnJL04` (comma-separated, case-insensitive; this is the default)           |
   | `DATABASE_URL`               | Already set for training data                                                  |

   Do not set `AUTH_DEV_LOGIN` (or the old `MCP_DEV_OPEN`, which no longer exists).

4. **Redeploy**, then check: `/.well-known/oauth-protected-resource/api/mcp` names
   `<url>/api/mcp`; `/sign-in` shows "Sign in with GitHub"; add `<url>/api/mcp` as a custom
   connector in Claude and connect.
5. **More users.** Add their GitHub login to `AUTH_ALLOWED_GITHUB_LOGINS` and redeploy.
   Removing a login cuts that user off on their next request (their tokens stop working and
   they can't sign in again).

Preview deployments have a different URL, so sign-in only works there if that preview gets
its own `BETTER_AUTH_URL` and a GitHub OAuth App whose callback points at it.

## How it fits together

| Path                                 | What                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------- |
| `src/lib/types.ts`                   | The data contract: `Departure`, `TrackInfo`, `BoardSnapshot`            |
| `src/lib/time.ts`                    | All New York time: departure date, operating day, hour, DST             |
| `src/lib/lines.ts`                   | `lineCodeFor` (one line code for every spelling), `destKey`, colors     |
| `src/lib/predict/model.ts`           | Track prediction from `model.json` (server only); stub until trained    |
| `src/app/page.tsx`                   | Server Component: static shell, then streams in the first board         |
| `src/components/Board.tsx`           | Client Component: the interactive screen (window, banners, pulses)      |
| `src/components/TrackBadge.tsx`      | Posted (solid) vs predicted (dashed "likely") track badge               |
| `src/lib/data/board.ts`              | Browser live updates: SSE with backoff → polling, tab-pausing           |
| `src/lib/data/useBoard.ts`           | React hook wrapping `board.ts`                                          |
| `src/lib/server/env.ts`              | Every server env var, read once; `server-only` keeps it off clients     |
| `src/lib/server/source.ts`           | Picks mock or NJT by `DATA_SOURCE`, shares one cached fetch             |
| `src/lib/server/shared.ts`           | Cross-instance board cache, token lock, daily call budget               |
| `src/lib/server/kv.ts`               | Key-value store: Upstash Redis, or in-memory when unconfigured          |
| `src/lib/server/njt.ts`              | RailData client: token reuse, `getTrainSchedule`, `getStationSchedule`  |
| `src/lib/server/njt-normalize.ts`    | NJT responses → `Departure[]` (live feed and day timetable)             |
| `src/lib/server/station-schedule.ts` | Timetable cache, call budget and lock (5 calls a day at NJT)            |
| `src/app/api/board/route.ts`         | JSON snapshot (CDN-cached 15 s)                                         |
| `src/app/api/board/stream/route.ts`  | SSE: pushes a snapshot when it changes, closes itself at 55 s           |
| `src/lib/server/observations.ts`     | Board snapshot → training rows, one upsert per snapshot                 |
| `src/app/api/cron/log/route.ts`      | Cron target: logs the current board (needs `CRON_SECRET`)               |
| `src/lib/server/labels.ts`           | Station schedule → track labels (departed trains), nightly run logic    |
| `src/app/api/cron/labels/route.ts`   | Cron target: records labels nightly (21:00–02:59 New York time)         |
| `scripts/export-data.mjs`            | `npm run data:export`: labels and observations to CSV                   |
| `src/lib/mcp/tools.ts`               | MCP tools as pure functions of the board, with their zod schemas        |
| `src/lib/mcp/server.ts`              | Registers the tools on the MCP server; reads the board via `getBoard`   |
| `src/lib/mcp/guard.ts`               | OAuth gate (token, audience, live grant) and per-user rate limit        |
| `src/lib/auth/config.ts`             | Better Auth: GitHub sign-in, allowlist, MCP OAuth provider, dev sign-in |
| `src/lib/auth/server.ts`             | The app's auth instance, built from env (pg pool, KV)                   |
| `src/lib/auth/grants.ts`             | Connected clients, revoke, and the per-request "still allowed?" check   |
| `src/app/api/auth/[...all]/route.ts` | Sign-in and OAuth endpoints, with registration and sign-in limits       |
| `src/app/(auth)/`                    | `/sign-in`, `/consent`, `/account`, `/connect`                          |
| `migrations/003_auth.sql`            | Sign-in and OAuth tables                                                |
| `src/app/api/mcp/route.ts`           | The MCP endpoint                                                        |
| `src/lib/server/rate-limit.ts`       | Fixed-window limits on the shared store, keyed by IP or user            |
| `src/lib/disclaimer.ts`              | Footer disclaimer and the stale-data notice, shared with MCP results    |

Components are styled with CSS Modules (`*.module.css` next to each component; class
names are scoped to that file). Colors are CSS variables in `src/app/globals.css`, redefined
for dark mode. Imports use the `@/` alias for `src/`.

## Training data

The track model needs history: which train got which track. `/api/cron/log` reads the
board through the same cache as `/api/board` and upserts it into Postgres, one row per
train per service day (`migrations/001_track_observations.sql`). It records the board
fields as received, the first and latest time the train was seen, the stub's prediction
at first sight (to compare against the model later), the first posted track and when it
posted, the latest posted track, and the latest status and delay. Repeat polls update
the row; an older or repeated snapshot changes nothing.

Logging is off until `DATABASE_URL` is set; the route then answers `{ logged: 0 }`.

### Setup

1. **Database.** In the Vercel project, add Neon from the Marketplace (Storage → Neon).
   It sets `DATABASE_URL`. (Vercel Postgres no longer exists; it moved to Neon.) Then
   create the tables, with the Neon SQL editor or:
   ```bash
   psql "$DATABASE_URL" -f migrations/001_track_observations.sql
   psql "$DATABASE_URL" -f migrations/002_track_labels.sql
   ```
2. **Secret.** Set `CRON_SECRET` in Vercel to a random string (`openssl rand -hex 32`).
   Requests without `Authorization: Bearer $CRON_SECRET` get a 401, and so does every
   request while it's unset.
3. **Trigger.** Vercel Cron on Hobby runs at most once a day (±59 min), so `vercel.json`
   has only a daily heartbeat. Pick one:
   - **GitHub Actions** (`.github/workflows/training-logger.yml`): set repo variable
     `LOGGER_URL` to `https://<your-app>/api/cron/log` and secret `CRON_SECRET`.
     GitHub schedules run at most every 5 minutes and can be late, so each run calls the
     route 5 times, a minute apart.
   - **An external cron** such as cron-job.org, calling the URL every minute with the
     `Authorization` header. More punctual than GitHub.
   - **Vercel Pro**: change the schedule in `vercel.json` to `* * * * *`; Vercel sends the
     bearer token itself.

At one call a minute that's about 1,440 logger requests a day, each costing at most one
`getTrainSchedule` call (fewer when the 20 s cache is already warm from users), far under
NJT's 100,000 a day. Tracks post roughly 10–15 minutes before departure, so a 1-minute
cadence catches each posting within a minute.

### Labels

Observations come from the live feed, which only shows a track while a train boards.
The model trains on **labels** instead: the track each train actually left from, taken
from the station schedule, which keeps the track on every row once it's posted.
`/api/cron/labels` fetches the schedule (the labels share of its call budget) and upserts
`migrations/002_track_labels.sql`, one row per train per departure date. A row becomes a
label when it has a track **and** its scheduled time is more than 15 minutes before the
capture (boarding trains have a track too). A later capture overwrites `track` and
`captured_at`; `first_captured_at` stays.

`.github/workflows/labels.yml` calls it every 15 minutes from 21:00 to 02:45 New York time
(`*/15 1-7 * * *` UTC, both DST offsets), because GitHub's scheduler is often hours late.
The route runs once in the evening slot (21:00–23:59) and once in the late slot
(00:00–02:59), so any call that lands in a slot counts; the rest return "already ran"
without calling NJT. An external cron (e.g. cron-job.org at 23:20 and 01:50
`America/New_York`) makes it punctual. `?force=1` (or running the workflow with `force`)
skips the slot check but not the budget. Setup: repo variable `LABELS_URL`
(`https://<your-app>/api/cron/labels`) plus the same `CRON_SECRET`. The full go-live
checklist is [`docs/runbook.md`](docs/runbook.md).

### Export

```bash
npm run data:export              # → data/labels.csv and data/observations.csv (gitignored)
npm run data:export -- out-dir
```

Both files have a header row, are UTF-8 and comma-separated with RFC 4180 quoting, and
write timestamps as ISO 8601 UTC with `Z`:

- `labels.csv`: `train_number,departure_date,line,line_code,destination,scheduled_departure,track,first_captured_at,captured_at`
- `observations.csv`: the `track_observations` columns in table order; `first_prediction`
  is JSON text (`[{"p": 0.6, "track": "3"}]`). `last_status` is the app's normalized
  status (`on_time`, `delayed`, `boarding`, `cancelled`), not NJT's raw `STATUS` text.

### Track model

`model/` is a small Python package that learns track probabilities from `track_labels`
and writes `src/lib/predict/model.json` (how it works: [`model/README.md`](model/README.md)).
The app loads that file in `src/lib/predict/model.ts`; while it is the committed
placeholder `{ "schema": 0 }`, predictions come from the stub.

`.github/workflows/retrain.yml` retrains every Monday at 10:00 UTC (or on demand). It
trains, evaluates on the last 7 operating days, re-scores the current model on the same
week, and opens a PR with the new `model.json`, `golden.json` and report only if the new
model beats the baseline and isn't more than 0.02 top-1 worse than the current one.

Setup:

1. Create a read-only Postgres role and store its URL as the repo secret
   `DATABASE_URL_READONLY`:
   ```sql
   CREATE ROLE penntrack_readonly LOGIN PASSWORD '<generated>';
   GRANT USAGE ON SCHEMA public TO penntrack_readonly;
   GRANT SELECT ON track_observations, track_labels TO penntrack_readonly;
   ```
   [`docs/runbook.md`](docs/runbook.md) step 2 does this without printing the password.
2. In the repo settings, allow GitHub Actions to create pull requests (Settings → Actions →
   General → Workflow permissions).

Runs with too little data (fewer than 14 operating days) or a refused export finish
successfully and say why in the job summary.

## Real NJT data

1. Register at <https://developer.njtransit.com> and accept the data access agreement.
2. Put the rail API credentials in `.env` (and in Vercel's project env vars):
   `NJT_USERNAME`, `NJT_PASSWORD`, then `DATA_SOURCE=njt`.
3. Capture a real response as a test fixture: `npm run njt:capture`. It writes to
   `tests/fixtures/`, and `npm test` runs every fixture through `normalize()`.

### Limits

- **Tokens: 5 per account per day.** The token lives in the shared store (below) and is
  reused for as long as NJT accepts it. Only one instance at a time may call `getToken`;
  the others wait and re-read. A failed `getToken` blocks retries for 30 s. `NJT_TOKEN`,
  if set, seeds the store with a token you already have (`npm run njt:capture` prints
  when it issues one).
- **Requests: 100,000 per day across all NJT feeds** (data agreement; exceeding it needs
  NJT's written consent and prompt notice to passcomm@njtransit.com). The latest board is
  kept in the shared store with its `fetchedAt`. An instance calls `getTrainSchedule` only
  when the stored board is over 20 s old and it wins a lock; the rest serve the stored
  board. That's at most about 4,320 calls a day however far Vercel scales out.
  `/api/board` is CDN-cached, so pollers don't add upstream calls either. If NJT fails,
  the last good board is served and nobody retries for 30 s.
- **`getStationSchedule`: 5 calls a day**, on top of the above. The app makes at most 4
  (2 for the board, 2 for labels; see "Full-day board"), leaving 1 for manual captures.
- **Daily budget.** Every NJT request, `getToken` included, is counted per New York
  calendar day in the store. At 80,000 the server logs a warning; past 95,000 it stops
  calling NJT and serves the cached board (flagged "may not be real time") until midnight.

#### Shared store (Upstash Redis)

Without Redis env vars, each server instance keeps the token, board and count in memory.
That's what `npm run dev` and the tests use, and it's fine on one long-lived server. On
Vercel, set up Upstash so instances share them:

1. Create a Redis database: Vercel dashboard → Storage → Upstash for Redis (Marketplace),
   connected to this project, or at <https://console.upstash.com> directly. Pick a region
   close to the Vercel functions (`iad1` by default).
2. Set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in the project's env vars.
   The Vercel integration may name them `KV_REST_API_URL` and `KV_REST_API_TOKEN`
   instead; either pair works. Don't use the read-only token.
3. Redeploy. Keys are `njt:board`, `njt:token`, `njt:calls:YYYY-MM-DD` and their `:lock`s,
   plus the timetable keys under `njt:station-schedule:` (below).

Each instance remembers the board locally until it's 20 s old, so Redis sees a few
commands per instance per 20 s: roughly 25,000–30,000 a day for one busy instance, plus
about 5,000 per extra one. Check that against the Upstash plan's command limit.

### Full-day board

`getTrainSchedule` returns the next 19 trains, Amtrak included: about 3 hours on a
quiet evening, well under 1 hour at rush. To fill the 2 hr view, the board adds rows from
`getStationSchedule`, which returns the whole day's timetable in one call:

- The board is every live departure, plus timetable departures after `liveUntil` (the
  latest scheduled time among all 19 live items) that aren't already listed. Timetable
  rows inside the live window are dropped, so a train that left the live feed doesn't
  come back. Timetable rows show a muted "Scheduled" label instead of a status, keep their
  track badge, and take the live feed's color for their line.
- NJT allows **5 `getStationSchedule` calls a day**. The normalized timetable is cached as
  `njt:station-schedule:<operating day>` for 30 h (an operating day runs 03:00–02:59 New
  York time). Every request, token retries included, is counted in
  `njt:station-schedule:calls:<day>` and refused past 4, leaving one for manual captures.
  The board gets 2 attempts a day (`…:calls:<day>:board`), at least 2 h apart
  (`njt:station-schedule:board-lock`); the label pipeline gets the other 2.
- In production without Redis the calls are refused outright, since a per-instance
  counter can't enforce a daily limit. Dev works without Redis. With no timetable the
  board is the live feed alone.
- `/api/cron/log` logs live rows only.

### Data agreement obligations

What the NJT data access agreement requires, and where the app handles it:

- **Serve from our server, never NJT's.** Browsers only call `/api/board` and
  `/api/board/stream`; only `src/lib/server/` talks to `raildata.njtransit.com`.
- **Say when data may not be real time** (latency over 1 minute). Each snapshot carries
  `fetchedAt`, and the board shows "Information may not be real time" when it's older
  than 60 s. In normal operation the oldest board is about 50 s old (20 s server cache +
  15 s CDN + 15 s poll).
- **Don't modify the data.** `normalize()` passes `DESTINATION`, `LINE`, `BACKCOLOR`,
  `TRACK` and train numbers through as sent, only decoding HTML entities. Values are
  added only where NJT gives none: predicted tracks (shown as "likely", never as posted)
  and a fallback line color. Using a subset (dropping Amtrak, not showing most fields) is
  allowed.
- **Don't imply an NJT license or accuracy.** The footer says the site isn't affiliated
  with NJ Transit, that the data is redistributed from this site's server and may be
  inaccurate, incomplete or delayed, and that "likely" tracks are our estimates.

### What the real data showed

Real captures from 2026-12-05 are in `tests/fixtures/` (see
`docs/spec/real-data-and-model.md` §2): `getTrainSchedule` returns exactly 19 items;
Amtrak rows have `LINECODE "AM"`; `TRACK` is set only while `STATUS` is `"BOARDING"`
(otherwise `STATUS` is `" "`); `SEC_LATE` can be negative; line names differ between
the two endpoints, so `lineCodeFor()` derives one code from either spelling.
