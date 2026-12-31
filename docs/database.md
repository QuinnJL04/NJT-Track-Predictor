# Database

Production uses **Neon Postgres**, connected to the Vercel project (it sets
`DATABASE_URL`). Three migrations create everything; there is no ORM. Short-lived
coordination data (NJT token, board cache, counters, locks) lives in Redis instead; see
[server.md](server.md#shared-store-upstash-redis).

| Table                | Written by                 | Read by                                       |
| -------------------- | -------------------------- | --------------------------------------------- |
| `track_observations` | `/api/cron/log`            | retrain report (scores the predictions shown) |
| `track_labels`       | `/api/cron/labels`         | retrain (the training data)                   |
| Better Auth tables   | sign-in, OAuth, `/account` | the MCP gate and the sign-in pages            |

The app reaches Postgres two ways: the cron routes use Neon's HTTP driver (one round trip
per query; `src/lib/server/db.ts`), and Better Auth uses a small node-postgres pool,
because it needs transactions (`src/lib/server/pg.ts`). For a database on `localhost`,
`db.ts` uses that pool too, since the HTTP driver can't reach it.

## `track_observations`

What the live board showed, one row per train per service date
(`migrations/001_track_observations.sql`). Text is stored as the board delivered it.

| Column                | Type        | Meaning                                                                                                  |
| --------------------- | ----------- | -------------------------------------------------------------------------------------------------------- |
| `train_number`        | text        | NJT train number. **Key**, with `service_date`                                                           |
| `service_date`        | date        | New York date of the scheduled departure. **Key**                                                        |
| `line`                | text        | Line name as sent (e.g. `Northeast Corrdr`)                                                              |
| `line_color`          | text        | Hex color as sent, or the fallback                                                                       |
| `destination`         | text        | As sent                                                                                                  |
| `scheduled_departure` | timestamptz | Scheduled departure                                                                                      |
| `first_seen_at`       | timestamptz | `fetchedAt` of the first board that listed the train                                                     |
| `last_seen_at`        | timestamptz | `fetchedAt` of the latest board that listed it                                                           |
| `first_prediction`    | jsonb       | Prediction at first sight, best first: `[{"track":"3","p":0.62}, …]`. NULL if a track was already posted |
| `prediction_model`    | text        | What made it: `stub` or `backoff-v1@<trainedAt>`                                                         |
| `first_posted_track`  | text        | The first track NJT posted                                                                               |
| `track_posted_at`     | timestamptz | `fetchedAt` of the first board showing a posted track                                                    |
| `posted_track`        | text        | The latest posted track (NJT sometimes reassigns)                                                        |
| `last_status`         | text        | `on_time`, `delayed`, `boarding` or `cancelled` (the app's status, not NJT's text)                       |
| `last_delay_min`      | integer     | Latest delay in minutes                                                                                  |

Primary key `(train_number, service_date)`; index on `scheduled_departure`.

**Upsert rules** (`src/lib/server/observations.ts`), one multi-row statement per
snapshot, live rows only:

- A new train inserts a full row.
- A repeat sighting updates line, color, destination, scheduled time, `last_seen_at`,
  status and delay; sets `first_posted_track` and `track_posted_at` only if still NULL;
  updates `posted_track` only when the new snapshot has one.
- `first_seen_at` and `first_prediction` never change.
- A snapshot older than the stored `last_seen_at` changes nothing, so re-logging a
  cached board is harmless.

## `track_labels`

The track each train actually left from, from the station schedule, one row per train
per departure date (`migrations/002_track_labels.sql`). This is the model's training
data.

| Column                | Type        | Meaning                                                         |
| --------------------- | ----------- | --------------------------------------------------------------- |
| `train_number`        | text        | **Key**, with `departure_date`                                  |
| `departure_date`      | date        | New York date of the scheduled departure. **Key**               |
| `line`                | text        | As sent (e.g. `Northeast Corridor Line`)                        |
| `line_code`           | text        | `lineCodeFor(line)`: `NE`, `NC`, `ME`, `MC`, `GS`, `RV` or `??` |
| `destination`         | text        | As sent                                                         |
| `scheduled_departure` | timestamptz | Scheduled departure                                             |
| `track`               | text        | The track it left from (latest capture wins)                    |
| `first_captured_at`   | timestamptz | First run that recorded it                                      |
| `captured_at`         | timestamptz | Latest run that recorded it                                     |

Primary key `(train_number, departure_date)`. Train numbers repeat across dates (the
same number runs every day, and early-morning trains share numbers with the next day's),
so the date is always part of the key.

**Upsert rules** (`src/lib/server/labels.ts`): a row is written only when the timetable
gives a track **and** the train was scheduled more than 15 minutes before the capture. A
later capture overwrites every column except `first_captured_at` and the key, so a
reassigned track is corrected; an older capture changes nothing.

## Better Auth tables

`migrations/003_auth.sql`, generated by Better Auth 1.7.32's CLI from
`scripts/auth-schema.config.ts` and reviewed. You never write to these by hand.

| Table                                  | Holds                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------- |
| `user`                                 | One row per person who signed in; `githubLogin` is what the allowlist checks                 |
| `session`                              | Browser sessions on the sign-in pages                                                        |
| `account`                              | The GitHub link per user; GitHub's token is encrypted and only used to read the profile      |
| `verification`                         | Short-lived values during sign-in (OAuth state)                                              |
| `jwks`                                 | Keys that sign access tokens; private keys encrypted with `BETTER_AUTH_SECRET`               |
| `oauthClient`                          | MCP clients that registered themselves (name, redirect URIs, grant types)                    |
| `oauthResource`, `oauthClientResource` | Protected-resource settings used by the OAuth plugin                                         |
| `oauthConsent`                         | Which user allowed which client, and when; `/account` Revoke deletes the row                 |
| `oauthRefreshToken`                    | Refresh tokens (hashed), 30 days, rotated; `revoked` set on Revoke                           |
| `oauthAccessToken`                     | Opaque access tokens (hashed) if any; the JWT access tokens MCP clients use are never stored |

Because `jwks` private keys are encrypted with `BETTER_AUTH_SECRET`, changing the secret
makes the existing keys unreadable; see [operations.md](operations.md#rotating-secrets).

### Token cleanup

Better Auth never deletes expired rows itself, so the daily health route
(`/api/cron/health`, [operations.md](operations.md#data-health-alert)) prunes them after
its checks, through the same pool Better Auth uses. The rules are `CLEANUP_RULES` in
`src/lib/server/health.ts`; "30 days" is `TOKEN_RETENTION_DAYS`.

| Table                  | Deleted when                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `oauthAccessToken`     | `expiresAt` over 30 days ago, or `revoked` over 30 days ago and `expiresAt` passed |
| `oauthRefreshToken`    | the same                                                                           |
| `session`              | `expiresAt` over 30 days ago                                                       |
| `verification`         | `expiresAt` passed                                                                 |
| `oauthClientAssertion` | `expiresAt` passed                                                                 |

Never touched: `user`, `account`, `oauthClient`, `oauthConsent`, `jwks`, `oauthResource`,
`oauthClientResource` and the two data tables.

Why 30 days is enough for refresh-token reuse detection: rotation sets `revoked` (and
`rotatedAt`) on the old row. When a client presents a refresh token, Better Auth 1.7.32
rejects an expired row before it looks at `revoked`, and treats a missing row as plain
`invalid_grant`; only a revoked row that is **still unexpired** triggers reuse detection
(deleting the whole token family, since `refreshTokenReuseInterval` is 0). Refresh tokens
live 30 days from creation and are revoked after creation, so a row revoked over 30 days
ago has already expired. The `expiresAt` condition on the revoked rule keeps this true
even if the refresh-token lifetime is raised later.

## Migrations

Plain SQL in `migrations/`, applied by hand with `psql`. Each uses `IF NOT EXISTS`, so
re-running is safe.

```bash
psql "$DATABASE_URL" -f migrations/001_track_observations.sql
psql "$DATABASE_URL" -f migrations/002_track_labels.sql
psql "$DATABASE_URL" -f migrations/003_auth.sql
```

The e2e setup (`e2e/global-setup.ts`) applies 003 to the `DATABASE_URL` it's given. To
regenerate 003 after a Better Auth upgrade:
`npx auth@<version> generate --config scripts/auth-schema.config.ts`, then review the
diff by hand (keep `IF NOT EXISTS` and the transaction).

## Read-only role

The retrain workflow reads the data as `penntrack_ro`, a login role with `SELECT` on the
two data tables and nothing else. Its connection string is the GitHub secret
`DATABASE_URL_READONLY`. Use the same role for ad-hoc checks when you don't need to
write. Creating or rotating it: [operations.md](operations.md#read-only-role).

## Checking the data

Quickest: `npm run data:status` with `DATABASE_URL` set (in `.env` or the shell). It
prints observations and labels per day, the latest timestamps, and how many operating
days of labels exist. For anything else, run SQL with `psql "$DATABASE_URL"` or Neon's
SQL editor.

Rows per day:

```sql
SELECT service_date, count(*) AS trains, count(posted_track) AS with_posted_track,
       max(last_seen_at) AT TIME ZONE 'America/New_York' AS last_seen_ny
FROM track_observations GROUP BY 1 ORDER BY 1 DESC LIMIT 14;

SELECT departure_date, count(*) AS labels,
       max(scheduled_departure) AT TIME ZONE 'America/New_York' AS last_departure_ny,
       max(captured_at) AT TIME ZONE 'America/New_York' AS last_capture_ny
FROM track_labels GROUP BY 1 ORDER BY 1 DESC LIMIT 14;
```

Recent labels:

```sql
SELECT train_number, departure_date, line_code, destination,
       scheduled_departure AT TIME ZONE 'America/New_York' AS departs_ny, track,
       captured_at AT TIME ZONE 'America/New_York' AS captured_ny
FROM track_labels ORDER BY captured_at DESC, scheduled_departure DESC LIMIT 20;
```

Operating days toward the 14 the retrain needs (the model also leaves out holidays):

```sql
SELECT count(DISTINCT ((scheduled_departure - interval '3 hours')
       AT TIME ZONE 'America/New_York')::date) AS operating_days
FROM track_labels;
```

Prediction accuracy: how often the track shown before posting was right, per predictor.
`top1` is the share where the first guess matched the label; `top3` where any of the
guesses did.

```sql
SELECT o.prediction_model, count(*) AS trains,
       round(avg((o.first_prediction -> 0 ->> 'track' = l.track)::int), 3) AS top1,
       round(avg((EXISTS (SELECT 1 FROM jsonb_array_elements(o.first_prediction) p
                          WHERE p ->> 'track' = l.track))::int), 3) AS top3
FROM track_observations o
JOIN track_labels l ON l.train_number = o.train_number AND l.departure_date = o.service_date
WHERE o.first_prediction IS NOT NULL
GROUP BY 1 ORDER BY 1;
```

Do the live feed and the timetable agree on the track?

```sql
SELECT count(*) AS both_seen, count(*) FILTER (WHERE o.posted_track <> l.track) AS disagree
FROM track_observations o
JOIN track_labels l ON l.train_number = o.train_number AND l.departure_date = o.service_date
WHERE o.posted_track IS NOT NULL;
```

Tracks per line:

```sql
SELECT line_code, track, count(*) AS departures
FROM track_labels GROUP BY 1, 2 ORDER BY 1, 3 DESC;
```

## CSV export

```bash
npm run data:export              # → data/labels.csv and data/observations.csv (gitignored)
npm run data:export -- out-dir
```

Both files have a header row, UTF-8, commas, RFC 4180 quoting, and timestamps in ISO
8601 UTC with `Z`.

- `labels.csv`: `train_number,departure_date,line,line_code,destination,scheduled_departure,track,first_captured_at,captured_at`
- `observations.csv`: the `track_observations` columns in table order;
  `first_prediction` is JSON text.

The Python model reads these files (`python -m penntrack_model … --labels
data/labels.csv`); the retrain workflow exports them the same way.
