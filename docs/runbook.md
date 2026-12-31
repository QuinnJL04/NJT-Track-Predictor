# Runbook: going live with real data

Spec §6 as commands. **Owner** steps need QuinnJL04's own clicks (account terms, OAuth,
passwords); everything else an operator can run. Commands run from the repo root with the
[Vercel CLI](https://vercel.com/docs/cli) (`vercel link` done once) and `gh` logged in.
No command here prints a secret.

## 1. Storage (owner)

In the Vercel dashboard → project `njt-track-predictor` → **Storage**:

1. Create **Neon Postgres** and connect it to the project. This sets `DATABASE_URL`.
2. Create **Upstash for Redis** and connect it to the project. This sets
   `KV_REST_API_URL` and `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_*`).

Without Redis the production board never calls `getStationSchedule` (shows the live
19 trains only) and the label route answers 429.

## 2. Database (operator)

```bash
vercel env pull .env.production.local --environment=production   # gitignored
set -a; . ./.env.production.local; set +a

psql "$DATABASE_URL" -f migrations/001_track_observations.sql
psql "$DATABASE_URL" -f migrations/002_track_labels.sql
```

Create a read-only role for the retrain workflow and store its URL as a GitHub secret.
The password is generated and piped, never shown:

```bash
ro_password=$(openssl rand -hex 24)
psql "$DATABASE_URL" -v pw="$ro_password" <<'SQL'
CREATE ROLE penntrack_readonly LOGIN PASSWORD :'pw';
GRANT USAGE ON SCHEMA public TO penntrack_readonly;
GRANT SELECT ON track_observations, track_labels TO penntrack_readonly;
SQL
# Same host and database as DATABASE_URL, with the new user and password.
node -e 'const u = new URL(process.env.DATABASE_URL); u.username = "penntrack_readonly";
u.password = process.argv[1]; process.stdout.write(u.toString())' "$ro_password" |
	gh secret set DATABASE_URL_READONLY
unset ro_password
```

Check: `psql "$DATABASE_URL" -c '\dt'` lists both tables.

## 3. NJT credentials (owner)

Copies `NJT_USERNAME`, `NJT_PASSWORD` and `NJT_TOKEN` from the local `.env` into Vercel
without echoing them:

```bash
for name in NJT_USERNAME NJT_PASSWORD NJT_TOKEN; do
	grep "^$name=" .env | cut -d= -f2- | tr -d '\r\n' | vercel env add "$name" production
done
```

## 4. Secrets and switches (operator)

```bash
# One CRON_SECRET for Vercel and GitHub, never printed.
cron_secret=$(openssl rand -hex 32)
printf %s "$cron_secret" | vercel env add CRON_SECRET production
printf %s "$cron_secret" | gh secret set CRON_SECRET
unset cron_secret

# Where the GitHub workflows call (use the production domain).
gh variable set LOGGER_URL --body 'https://<app-domain>/api/cron/log'
gh variable set LABELS_URL --body 'https://<app-domain>/api/cron/labels'

# Real data instead of the mock board.
printf njt | vercel env add DATA_SOURCE production
```

## 5. Deploy and verify (operator)

```bash
vercel --prod
```

Then check, in order:

1. **Real trains, including timetable rows beyond the live window.** The board's JSON has
   live rows and `scheduled` rows (the latter appear as "Scheduled" on the site):

   ```bash
   curl -s https://<app-domain>/api/board |
   	node -e 'const b = JSON.parse(require("fs").readFileSync(0, "utf8"));
   	const n = (s) => b.departures.filter((d) => d.source === s).length;
   	console.log(b.fetchedAt, "live", n("live"), "schedule", n("schedule"))'
   ```

   `schedule` can be 0 for up to 2 h if the first timetable attempt failed (the board lock
   spaces attempts). Vercel's function logs say why (`station schedule unavailable`).

2. **`track_observations` gains rows within 10 minutes** (the training-logger workflow
   runs every 5 minutes; trigger it now with `gh workflow run training-logger.yml`):

   ```bash
   psql "$DATABASE_URL" -c 'SELECT count(*), max(last_seen_at) FROM track_observations'
   ```

3. **`track_labels` gains rows after the first nightly run** (23:20 New York time):

   ```bash
   gh run list --workflow labels.yml --limit 4
   psql "$DATABASE_URL" -c 'SELECT departure_date, count(*) FROM track_labels GROUP BY 1 ORDER BY 1'
   ```

   A backfill outside the windows: `gh workflow run labels.yml -f force=true`. It still
   spends one of the 2 daily label calls, and only labels what has departed.

### Week 1 check: when does the schedule roll over?

The 01:50 run only helps if `getStationSchedule` still returns the evening's trains then.
After a few nights, compare the latest labeled departure per day:

```bash
psql "$DATABASE_URL" -c "SELECT departure_date, max(scheduled_departure AT TIME ZONE 'America/New_York')
	FROM track_labels GROUP BY 1 ORDER BY 1"
```

If the last trains of the day (after about 23:05) are missing, the response rolled over
before 01:50: move the second run earlier and accept losing the last few trains. For
00:20, change the `'01:50'` target in `src/lib/server/labels.ts` to `'00:20'` and the
workflow's cron lines to `20 3,4,5 * * *` (00:20 EDT is 04:20 UTC, 00:20 EST is 05:20 UTC).

## 6. Retrain (after 14 operating days)

`.github/workflows/retrain.yml` runs every Monday at 10:00 UTC and on demand. It exports
the labels with `DATABASE_URL_READONLY` (step 2), trains and evaluates the model, re-scores
the committed `src/lib/predict/model.json` on the same test week, and continues only if
the new model beats the line baseline **and** its top-1 is at least the current model's
minus 0.02 (the placeholder always loses). It then runs `npm test` and `pytest model` and
opens a PR from `github-actions[bot]` with `model.json`, `golden.json` and the report.

One-time setup (owner, repo settings): **Settings → Actions → General → Workflow
permissions → "Allow GitHub Actions to create and approve pull requests"**. Without it
the last step fails with "GitHub Actions is not permitted to create or approve pull
requests". The workflow also needs the `DATABASE_URL_READONLY` secret from step 2.

```bash
gh secret list | grep DATABASE_URL_READONLY    # set in step 2
psql "$DATABASE_URL" -c 'SELECT count(DISTINCT departure_date) FROM track_labels'
gh workflow run retrain.yml
gh run watch "$(gh run list --workflow retrain.yml --limit 1 --json databaseId -q '.[0].databaseId')"
```

A run that stops early still succeeds; its summary says why: the secret is not set, fewer
than 14 operating days of labels (exit 2), or the export was refused (exit 3, with the
report). Otherwise review the PR (the report is in its description) and merge it. The PR
does not trigger CI, because GitHub does not start workflows for `GITHUB_TOKEN` pushes;
the parity tests already ran in the retrain run.

To try the same steps locally:

```bash
npm run data:export
python -m penntrack_model export --labels data/labels.csv --observations data/observations.csv \
	--current-model src/lib/predict/model.json --out-dir src/lib/predict
npm test && pytest model
```

## 7. Local collector (until production collects)

While the Vercel storage doesn't exist, one local server collects with the same code:
`next start` on `127.0.0.1:3100` against a local Postgres 16, driven by systemd user
timers. Everything lives under `~/git/NJT/data/` (outside the repo):

| Path                 | What                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `pg/`                | Postgres data (port 54329, `127.0.0.1` only, password auth), migrations 001 and 002       |
| `run/collector.env`  | Mode 600: `DATABASE_URL`, `CRON_SECRET`, `NJT_*` and the switches below. Never print it.  |
| `run/kv.json`        | Mode 600: the saved KV store (`KV_FILE`): NJT token if refreshed, call counters and locks |
| `logs/*.log`         | Server, Postgres and one line per cron call (`cron-log.log`, `cron-labels.log`)           |
| `bin/penntrack-call` | Calls a cron route; the secret goes to curl on stdin                                      |

The server runs from its own detached worktree, `~/git/NJT/collector-app`, so builds in
other checkouts don't change it. The units are in `scripts/local-collector/`
(`~/.config/systemd/user/`): `penntrack-postgres.service`, `penntrack-collector.service`
(restart on failure), `penntrack-log.timer` (every minute) and `penntrack-labels.timer`
(23:20 and 01:50 `America/New_York`).

Switches in `collector.env`, all for **a single instance only**:

- `SINGLE_INSTANCE=1`: lets the unshared store enforce the `getStationSchedule` limit
  in production. Without it the guard refuses every schedule call (§4.2). Two servers
  with this flag would each count their own calls.
- `KV_FILE`: saves the store, so restarts don't reset the counters or lose a refreshed token.
- `BOARD_SCHEDULE=off`: the board is the live feed only, so the collector spends
  `getStationSchedule` calls only on labels (at most 2 per calendar date).
- `DATABASE_URL` on `127.0.0.1` makes `db.ts` use node-postgres instead of Neon's HTTP driver.

Check progress and NJT call counts:

```bash
npm run collector:status -- ~/git/NJT/data/run/collector.env
systemctl --user list-timers 'penntrack-*'
tail -f ~/git/NJT/data/logs/cron-log.log
```

**Stop it once production collects.** Both would share the account's 5 tokens and 5
station-schedule calls a day:

```bash
systemctl --user disable --now penntrack-log.timer penntrack-labels.timer \
	penntrack-collector.service penntrack-postgres.service
```

To keep the local data, export it first (`npm run data:export -- <dir>` with the local
`DATABASE_URL`) or leave `~/git/NJT/data/pg` in place.
