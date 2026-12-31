# Server

Penn Track is one Next.js 16 app (App Router, React 19, TypeScript) deployed on Vercel.
It serves the board, the cron routes that collect training data, the sign-in pages and
the MCP endpoint. How data moves between them is in [data-flow.md](data-flow.md); the
MCP and OAuth details are in [mcp.md](mcp.md).

## Code layout

```
src/
├── app/                              Next.js routes
│   ├── page.tsx                      the board (server shell, streams in the first snapshot)
│   ├── layout.tsx, globals.css       fonts, theme, color tokens (dark by default)
│   ├── (auth)/                       sign-in pages, sharing auth.module.css
│   │   ├── sign-in/                  "Sign in with GitHub"; also the OAuth login page
│   │   ├── consent/                  "<client> wants to read Penn Track departures"
│   │   ├── account/                  connected clients, Revoke, sign out
│   │   └── connect/                  public: how to add the MCP server to a client
│   ├── api/
│   │   ├── board/route.ts            GET board JSON (CDN-cached)
│   │   ├── board/stream/route.ts     GET board as Server-Sent Events
│   │   ├── cron/log/route.ts         GET: log the board to track_observations
│   │   ├── cron/labels/route.ts      GET: record labels from the station schedule
│   │   ├── cron/health/route.ts      GET: daily data-health check + token cleanup
│   │   ├── auth/[...all]/route.ts    Better Auth: sign-in and OAuth endpoints
│   │   └── mcp/route.ts              the MCP endpoint
│   └── .well-known/                  OAuth discovery documents (RFC 9728, RFC 8414)
├── components/                       the board UI, each with a *.module.css
│   ├── Board.tsx                     client component: window picker, banners, rows
│   ├── BoardHeader.tsx               station, live clock, data age, connection state
│   ├── DepartureRow.tsx              one train (table row on desktop, card on phones)
│   ├── TrackBadge.tsx                posted (solid) vs predicted (outlined, "likely")
│   └── StatusLabel, ThemeToggle, WindowPicker
├── lib/
│   ├── types.ts                      Departure, TrackInfo, BoardSnapshot
│   ├── time.ts                       all New York time: dates, operating day, DST
│   ├── lines.ts                      lineCodeFor(), destination key, fallback colors
│   ├── holidays.ts                   NJT holidays (shared with model/), left out of training
│   ├── disclaimer.ts                 the disclaimer and the stale-data notice
│   ├── format.ts, windows.ts, ...    display helpers
│   ├── data/                         browser side
│   │   ├── board.ts, useBoard.ts     live updates: SSE, polling fallback, tab pausing
│   │   └── mock.ts                   the simulated board (DATA_SOURCE=mock)
│   ├── predict/
│   │   ├── model.ts                  predictTrack(): model.json when trained, else the stub
│   │   ├── model.json                the trained model (placeholder { "schema": 0 } for now)
│   │   └── stub.ts                   the placeholder predictor
│   ├── server/                       server only
│   │   ├── env.ts                    every environment variable, read once
│   │   ├── source.ts                 getBoard(): mock or NJT, merged and cached
│   │   ├── njt.ts                    RailData client: token reuse, call budgets
│   │   ├── njt-normalize.ts          NJT responses → Departure[]
│   │   ├── station-schedule.ts       getStationSchedule caps and the board's timetable
│   │   ├── shared.ts                 cross-instance board cache, token lock, daily budget
│   │   ├── kv.ts                     key-value store: Upstash Redis, or memory
│   │   ├── observations.ts           board → track_observations upsert
│   │   ├── labels.ts                 station schedule → track_labels upsert, nightly slots
│   │   ├── db.ts, pg.ts              Postgres: Neon HTTP driver, node-postgres pool
│   │   ├── cron.ts                   CRON_SECRET check
│   │   ├── health.ts                 data-health checks and sign-in token cleanup
│   │   └── rate-limit.ts             fixed-window limits on the store
│   ├── auth/                         Better Auth setup, allowlist, grants, auth rate limits
│   └── mcp/                          tools (pure functions), server registration, OAuth gate
├── test/                             test helpers (PGlite pool, OAuth helpers, server-only stub)
└── instrumentation.ts                loads env.ts at startup so bad settings stop the server
```

Other top-level folders: `e2e/` (Playwright), `migrations/` (SQL, see
[database.md](database.md)), `model/` (Python, below), `scripts/` (below),
`tests/fixtures/` (real NJT captures and the model's shared test vectors) and
`docs/design/` (screenshots).

Components use CSS Modules. Colors are CSS variables in `src/app/globals.css`, redefined
for the light theme. Imports use `@/` for `src/`. Files under `src/lib/server/` and the
predictor import `server-only`, so the build fails if a client component pulls them in.

## Routes

| Route                                                | Auth               | What it does                                                                            |
| ---------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------- |
| `/`                                                  | public             | The board                                                                               |
| `GET /api/board`                                     | public             | Board JSON; `s-maxage=10, stale-while-revalidate=5`; 503 if no board                    |
| `GET /api/board/stream`                              | public             | SSE: pushes the board when it changes (checks every 5 s), closes at 55 s                |
| `GET /api/cron/log`                                  | `CRON_SECRET`      | Logs live rows; `{ logged, fetchedAt }`, or `{ logged: 0, skipped }` without DB         |
| `GET /api/cron/labels[?force=1]`                     | `CRON_SECRET`      | One nightly label run; 429 when the call budget refuses                                 |
| `GET /api/cron/health`                               | `CRON_SECRET`      | Data-health checks + token cleanup; `{ ok, day, checks, cleanup }`, 200 once checks ran |
| `/api/auth/*`                                        | varies             | Better Auth: GitHub sign-in, `oauth2/register`, `authorize`, `token`, `revoke`          |
| `GET/POST/DELETE /api/mcp`                           | OAuth bearer token | MCP (Streamable HTTP, stateless); 503 until sign-in is configured                       |
| `/.well-known/oauth-protected-resource[/api/mcp]`    | public             | RFC 9728 metadata for `/api/mcp`                                                        |
| `/.well-known/oauth-authorization-server[/api/auth]` | public             | RFC 8414 metadata for the issuer `<origin>/api/auth`                                    |
| `/sign-in`, `/consent`, `/account`, `/connect`       | pages              | See [mcp.md](mcp.md#the-sign-in-flow)                                                   |

### Cron auth

All three cron routes require `Authorization: Bearer $CRON_SECRET`, compared in constant
time (`src/lib/server/cron.ts`). While `CRON_SECRET` is unset, every request gets 401.
Vercel Cron sends the header itself; the GitHub workflows send it from the repo secret.

## Environment variables

All are read in `src/lib/server/env.ts`; none is `NEXT_PUBLIC_`, so none reaches the
browser. Copy [`.env.example`](../.env.example) to `.env` for local work.

| Name                                                 | Required                   | Purpose                                                                                                                                        |
| ---------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATA_SOURCE`                                        | no (default `mock`)        | `mock` (simulated board) or `njt` (real data). Anything else stops the server.                                                                 |
| `NJT_USERNAME`, `NJT_PASSWORD`                       | with `DATA_SOURCE=njt`     | RailData API credentials, used only when a new token is needed                                                                                 |
| `NJT_TOKEN`                                          | no                         | A token you already have; seeds the store so a cold start doesn't spend one of the 5 daily tokens                                              |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | in production              | Shared store across instances. `KV_REST_API_URL`/`KV_REST_API_TOKEN` (the Vercel integration's names) also work. Unset: in-memory per instance |
| `DATABASE_URL`                                       | for collection and sign-in | Postgres. Neon's pooled string (host ending `-pooler`) on Vercel. Unset: cron routes skip, sign-in is off                                      |
| `CRON_SECRET`                                        | for the cron routes        | Bearer token for `/api/cron/*`. `openssl rand -hex 32`                                                                                         |
| `BETTER_AUTH_SECRET`                                 | for sign-in                | Signs sessions and encrypts the token-signing keys. Keep it stable. `openssl rand -base64 32`                                                  |
| `BETTER_AUTH_URL`                                    | for sign-in                | The public origin, no path (`https://njt-track-predictor.vercel.app`). The MCP resource is `<this>/api/mcp`                                    |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`           | for GitHub sign-in         | The GitHub OAuth App. Callback `<BETTER_AUTH_URL>/api/auth/callback/github`                                                                    |
| `AUTH_ALLOWED_GITHUB_LOGINS`                         | no (default `QuinnJL04`)   | Who may sign in: comma-separated GitHub logins, case-insensitive                                                                               |
| `AUTH_DEV_LOGIN`                                     | dev only                   | `1` adds a "Dev sign-in" button (no GitHub). Any value in production stops the server                                                          |

Sign-in (and so `/api/mcp`) is off until `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` and
`DATABASE_URL` are all set; until then those routes answer 503.

GitHub Actions use their own settings: repo variables `LOGGER_URL` and `LABELS_URL`,
and secrets `CRON_SECRET` and `DATABASE_URL_READONLY` (see
[operations.md](operations.md)).

## Shared store (Upstash Redis)

`src/lib/server/kv.ts` wraps Upstash's REST API (works from serverless functions without
a connection pool). Values are JSON and every key expires. Without Redis settings each
instance keeps its own in-memory store: fine for `npm run dev` and tests, but in
production that would multiply NJT calls, so `getStationSchedule` is refused there.

| Key                                                        | Holds                                                        | Expires       |
| ---------------------------------------------------------- | ------------------------------------------------------------ | ------------- |
| `njt:board`, `njt:board:lock`                              | The latest board snapshot; refresh lock                      | 24 h; 30 s    |
| `njt:token`, `njt:token:lock`                              | The NJT API token; `getToken` lock (also the retry cooldown) | 30 days; 30 s |
| `njt:calls:<YYYY-MM-DD>`                                   | NJT requests that New York date                              | 48 h          |
| `njt:station-schedule:<operating day>`                     | The normalized day timetable for the board                   | 30 h          |
| `njt:station-schedule:calls:<YYYY-MM-DD>`                  | `getStationSchedule` requests that date (cap 4)              | 48 h          |
| `njt:station-schedule:calls:<operating day>:board\|labels` | Attempts per purpose (cap 2 each)                            | 48 h          |
| `njt:station-schedule:board-lock`                          | Spaces the board's timetable attempts                        | 2 h           |
| `njt:labels:run:<operating day>:evening\|late`             | "This nightly slot already ran"                              | 8 h           |
| `rl:<scope>:<window>:<start>:<subject>`                    | Rate-limit counters (`mcp`, `register`, `sign-in`)           | end of window |
| `mcp:last-used:<user>:<client>`                            | Last MCP call per connected client, for `/account`           | 90 days       |

Each instance also keeps the board in memory until it's 20 s old, so Redis sees a few
commands per instance per 20 s.

## Rate limits

Fixed windows in the store (`src/lib/server/rate-limit.ts`). Over a limit: HTTP 429
with `Retry-After`.

| What                       | Limit                    | Keyed by       |
| -------------------------- | ------------------------ | -------------- |
| MCP requests               | 60 a minute, 5,000 a day | signed-in user |
| OAuth client registrations | 10 an hour               | IP             |
| Sign-in attempts           | 20 an hour               | IP             |

Better Auth adds its own per-endpoint limits in production. The client IP comes from
`x-forwarded-for`, which Vercel sets.

## Track prediction

`predictTrack()` in `src/lib/predict/model.ts` is called for every departure without a
posted track.

- **Stub** (now): while `model.json` is `{ "schema": 0 }`, predictions come from
  `stub.ts`, a seeded pseudo-random pick per train number, weighted toward tracks 1–4,
  with made-up probabilities. It keeps the UI and data pipeline honest about shape, not
  about tracks. `PREDICTION_MODEL` is `"stub"`.
- **Model** (after the first retrain is merged): `model.json` with `schema: 1` holds
  track counts at six levels. Since `backoff-v2` the counts are recency-weighted
  decimals (4 places); a `backoff-v1` file with whole counts still loads. `model.ts`
  implements the same arithmetic as the Python code, step for step, and `golden.json`
  checks that both give identical results. `PREDICTION_MODEL` becomes
  `"backoff-v2@<trainedAt>"`, which `track_observations` and `get_track` record.

The file is imported statically, so the build never depends on a missing file, and
`server-only` keeps its per-train counts out of the browser bundle.

## The Python model (`model/`)

A small package (`penntrack_model`, Python 3.10+, runtime dependency `tzdata` only)
that learns track probabilities from `track_labels`. Full explanation:
[model/README.md](../model/README.md).

- **Features** per departure: train number, line code, destination key (simplified
  name), New York hour, 3-hour block, and day type (`weekday`/`saturday`/`sunday` of
  the operating day).
- **Back-off levels**, most specific first: `train|daytype`, `train`,
  `line|dest|hour|daytype`, `line|hourblock`, `line`, `global`. Training counts tracks
  at each level. Each label counts `0.5 ** (age_days / 28)`: 1 on the last operating day
  in the data (`data.referenceDate`), 0.5 four weeks earlier, so the model follows
  timetable changes (half-life `params.halfLifeDays`, `--half-life-days`; 0 = no decay).
  Prediction starts from the global counts (plus one per track) and
  blends in each more specific level that has seen the key, with weight α = 3. The top
  3 tracks are returned, probabilities floored to 2 decimals.
- **Evaluation gate**: needs 14 operating days (holidays excluded). Tests on the last 7,
  reports top-1, top-3, log loss and calibration in `model/reports/<date>.md`, with
  and without the decay side by side (weights relative to the last training day). Exports
  only if top-1 beats the per-line most-common-track baseline and isn't more than 0.02
  below the current model's, and `model.json` stays under 500 KB.

```bash
python3 -m venv model/.venv && . model/.venv/bin/activate
pip install -e "model[dev]"
pytest model
```

## Scripts

| Command                         | What it does                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------- |
| `npm run dev`                   | Dev server (mock board unless `.env` says otherwise)                                               |
| `npm test`, `npm run test:e2e`  | Vitest unit tests; Playwright e2e at 390 and 1280 px (needs `DATABASE_URL`, applies migration 003) |
| `npm run lint`, `npm run check` | Prettier + ESLint; TypeScript (generates route types first)                                        |
| `npm run data:status`           | Rows per day and latest timestamps in both tables, for any `DATABASE_URL`                          |
| `npm run data:export [dir]`     | Both tables to CSV (`data/` by default); see [database.md](database.md#csv-export)                 |
| `npm run njt:capture`           | Saves a real `getTrainSchedule` response to `tests/fixtures/` (spends NJT calls)                   |
| `npm run mcp:oauth-e2e [url]`   | Runs the full OAuth flow and tool calls against a running server with `AUTH_DEV_LOGIN=1`           |
| `scripts/auth-schema.config.ts` | Config for regenerating migration 003 with `npx auth@1.7.32 generate`                              |

`data:status` and `data:export` use node-postgres for a database on `localhost` and
Neon's HTTP driver for anything else; so does the app's `db.ts`.
