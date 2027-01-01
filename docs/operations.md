# Operations

Running Penn Track in production. Commands run from the repo root with the
[Vercel CLI](https://vercel.com/docs/cli) (`vercel link` done once) and `gh` logged in.
No command here prints a secret. What each setting does is in
[server.md](server.md#environment-variables).

## Production setup checklist

Already done for `https://njt-track-predictor.vercel.app`; kept for rebuilding or a
second deployment.

1. **Storage.** Vercel → project → Storage: create **Neon Postgres** (sets
   `DATABASE_URL`) and **Upstash for Redis** (sets `KV_REST_API_URL` and
   `KV_REST_API_TOKEN`), both connected to the project. Use Neon's pooled connection
   string (host ending `-pooler`).
2. **Tables.** Pull the env and run the migrations
   ([database.md](database.md#migrations)):

   ```bash
   vercel env pull .env.production.local --environment=production   # gitignored
   set -a; . ./.env.production.local; set +a
   for f in migrations/00*.sql; do psql "$DATABASE_URL" -f "$f"; done
   ```

3. **Read-only role** for the retrain workflow: see [below](#read-only-role).
4. **NJT credentials.** Register at <https://developer.njtransit.com> and accept the data
   agreement. Copy them from your local `.env` into Vercel without echoing:

   ```bash
   for name in NJT_USERNAME NJT_PASSWORD NJT_TOKEN; do
   	grep "^$name=" .env | cut -d= -f2- | tr -d '\r\n' | vercel env add "$name" production
   done
   printf njt | vercel env add DATA_SOURCE production
   ```

5. **Cron secret and workflow URLs.**

   ```bash
   cron_secret=$(openssl rand -hex 32)
   printf %s "$cron_secret" | vercel env add CRON_SECRET production
   printf %s "$cron_secret" | gh secret set CRON_SECRET
   unset cron_secret
   gh variable set LOGGER_URL --body 'https://njt-track-predictor.vercel.app/api/cron/log'
   gh variable set LABELS_URL --body 'https://njt-track-predictor.vercel.app/api/cron/labels'
   gh variable set HEALTH_URL --body 'https://njt-track-predictor.vercel.app/api/cron/health'
   ```

6. **Sign-in.** Create a GitHub OAuth App (GitHub → Settings → Developer settings →
   OAuth Apps): homepage the production URL, callback
   `https://njt-track-predictor.vercel.app/api/auth/callback/github`, device flow off.
   Then set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `BETTER_AUTH_URL` (the origin,
   no path), `BETTER_AUTH_SECRET` (`openssl rand -base64 32`) and
   `AUTH_OWNER_GITHUB_LOGINS` (only if it isn't `QuinnJL04`) in Vercel. Sign-up is
   open; `AUTH_BLOCKED_GITHUB_LOGINS` shuts out specific logins. Never set
   `AUTH_DEV_LOGIN` there.
7. **Retrain permission.** Repo Settings → Actions → General → Workflow permissions →
   **Allow GitHub Actions to create and approve pull requests**.
8. **Deploy and verify.** `vercel --prod`, then:
   - `curl -s https://njt-track-predictor.vercel.app/api/board` shows real trains, and
     after the first timetable fetch, rows with `"source":"schedule"` beyond the live
     ones (up to 2 h later if the first attempt failed; the function logs say
     `station schedule unavailable`);
   - `/.well-known/oauth-protected-resource/api/mcp` names `<url>/api/mcp`, and
     `/sign-in` shows "Sign in with GitHub";
   - collection works ([next section](#checking-collection)).

## Checking collection

```bash
npm run data:status                 # with DATABASE_URL in .env (or the read-only URL)
gh run list --workflow training-logger.yml --limit 5
gh run list --workflow labels.yml --limit 8
```

- **Observations** should grow on days the logger workflow ran. GitHub fires it only a
  few times a day; that's expected. Trigger one now with
  `gh workflow run training-logger.yml`.
- **Labels** should grow every night: one evening run (21:00–23:59 New York) and one
  late run (00:00–02:59). Most workflow runs answer `already ran in the … slot`; that's
  normal. A 429 means the day's `getStationSchedule` budget was spent.
- **Backfill** outside the slots: `gh workflow run labels.yml -f force=true`. It still
  spends one of the 2 daily label calls and only labels trains that have left.
- More queries: [database.md](database.md#checking-the-data).

## Data health alert

`data-health.yml` runs every day at 14:00 UTC (9 AM EST / 10 AM EDT), after both label
runs for the night before. It calls `/api/cron/health` (repo variable `HEALTH_URL`, secret
`CRON_SECRET`; the job is skipped while `HEALTH_URL` is empty). The route checks
**yesterday**, the New York calendar date before the run, then deletes expired sign-in
tokens ([database.md](database.md#token-cleanup)). When any check fails, or the route
can't be reached, the run fails and GitHub emails you. Warnings show in the run summary
but don't fail it. Labels can only be captured the night they happen, so act the same day.

| Check          | Fails / warns when                                                                                                                                                                                        | Likely cause                                                                 | What to do                                                                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `labels`       | **fail**: under 40 labels for yesterday (20 on a [holiday](../src/lib/holidays.ts)). **warn**: under 70% of the median of the last 7 normal days with labels (needs 3 such days; not applied on holidays) | The label runs didn't happen, got 429 (call budget), or NJT failed           | Check cron-job.org's history for `/api/cron/labels` and `gh run list --workflow labels.yml`, and the Vercel logs. Yesterday's trains can't be recovered; make sure tonight's runs work |
| `late_trains`  | **warn**: yesterday's latest label departs before 23:00 New York, or no label of yesterday was captured after midnight (the late run didn't re-capture the day). Skipped when `labels` failed             | The timetable rolled over before the late run, or the late run didn't happen | Check cron-job.org's 01:50 `/api/cron/labels` call, then see [Rollover check](#rollover-check)                                                                                         |
| `logger_alive` | **fail**: no observation seen in the last 15 minutes                                                                                                                                                      | The minute logger stopped, or the board is stale (NJT down)                  | Check cron-job.org's `/api/cron/log` job, `curl` the route with the secret, and `/api/board`'s `fetchedAt`                                                                             |
| `observations` | **fail**: under 40 observed trains for yesterday (20 on a holiday)                                                                                                                                        | The logger was down for much of yesterday                                    | As for `logger_alive`; observations aren't training data, so nothing else is lost                                                                                                      |
| `cleanup`      | **fail**: deleting from a sign-in table raised an error (the other tables are still cleaned)                                                                                                              | Schema changed (Better Auth upgrade) or a database error                     | Read the detail and the function logs; compare `migrations/003_auth.sql` with the new schema                                                                                           |
| `database`     | **fail**: `DATABASE_URL` isn't set on the deployment                                                                                                                                                      | Env misconfigured                                                            | Fix the Vercel env and redeploy                                                                                                                                                        |

A check that can't run (a query error) is reported as a failure of that check with the
error message. The thresholds are `HEALTH_THRESHOLDS` in `src/lib/server/health.ts`.

Run it by hand, and read the result:

```bash
gh workflow run data-health.yml
gh run watch "$(gh run list --workflow data-health.yml --limit 1 --json databaseId -q '.[0].databaseId')"
gh run view --log "$(gh run list --workflow data-health.yml --limit 1 --json databaseId -q '.[0].databaseId')"
```

Or call the route directly (prints the JSON; the secret comes from your local `.env`
without being echoed):

```bash
curl -s -H "Authorization: Bearer $(grep '^CRON_SECRET=' .env | cut -d= -f2-)" \
	https://njt-track-predictor.vercel.app/api/cron/health
```

## Rollover check

The late run only helps if `getStationSchedule` still returns the evening's trains after
midnight. After a few nights, compare the latest labeled departure per day:

```sql
SELECT departure_date, max(scheduled_departure AT TIME ZONE 'America/New_York') AS last_ny
FROM track_labels GROUP BY 1 ORDER BY 1;
```

If the last trains of each day (after about 23:05) are missing, the response rolled over
before the late run. Move the start of the late slot earlier in `LABEL_SLOTS`
(`src/lib/server/labels.ts`) and accept losing the last few trains. The workflow's cron
already covers 21:00–02:45 New York time.

## Retrain and merge

`retrain.yml` runs every Monday at 10:00 UTC. Once there are 14 operating days of labels
(`npm run data:status` prints the count), it opens a pull request titled "Retrain the
track model (<date>)" with `model.json`, `golden.json` and the report. To run it now:

```bash
gh workflow run retrain.yml
gh run watch "$(gh run list --workflow retrain.yml --limit 1 --json databaseId -q '.[0].databaseId')"
```

A run that stops early still succeeds; its summary says why: the secret isn't set, too
few days (exit 2), or the model didn't pass the gate (exit 3, with the report). When a PR
opens, read the report in its description and merge it; Vercel deploys and the site
starts using the model. The PR doesn't trigger CI (GitHub doesn't run workflows for
`GITHUB_TOKEN` pushes), but the retrain run already ran `npm test` and `pytest`.

To do the same locally:

```bash
npm run data:export
python -m penntrack_model export --labels data/labels.csv --observations data/observations.csv \
	--current-model src/lib/predict/model.json --out-dir src/lib/predict
npm test && pytest model
```

## Read-only role

`penntrack_ro` can read the two data tables and nothing else. Create it (or reset its
password) and store its URL as `DATABASE_URL_READONLY`; the password is generated and
piped, never shown:

```bash
ro_password=$(openssl rand -hex 24)
psql "$DATABASE_URL" -v pw="$ro_password" <<'SQL'
DO $$ BEGIN
	IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'penntrack_ro') THEN
		CREATE ROLE penntrack_ro LOGIN;
	END IF;
END $$;
ALTER ROLE penntrack_ro PASSWORD :'pw';
GRANT USAGE ON SCHEMA public TO penntrack_ro;
GRANT SELECT ON track_observations, track_labels TO penntrack_ro;
SQL
node -e 'const u = new URL(process.env.DATABASE_URL); u.username = "penntrack_ro";
u.password = process.argv[1]; process.stdout.write(u.toString())' "$ro_password" |
	gh secret set DATABASE_URL_READONLY
unset ro_password
```

## Rotating secrets

Redeploy after any Vercel env change; running deployments keep the old values.

| Secret                 | How                                                                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CRON_SECRET`          | Re-run step 5's first four lines (`vercel env rm CRON_SECRET production` first), then redeploy. The workflows pick up the new GitHub secret on their next run.                                            |
| Read-only password     | Re-run [Read-only role](#read-only-role); it resets the password and the GitHub secret.                                                                                                                   |
| Neon owner password    | Reset it in the Neon console, update `DATABASE_URL` in Vercel if the integration didn't, redeploy. Re-run the read-only role step only if you changed that role too.                                      |
| NJT password           | Change it at developer.njtransit.com, then update `NJT_PASSWORD` in Vercel. The stored token keeps working until NJT rejects it; the next one is issued with the new password.                            |
| `GITHUB_CLIENT_SECRET` | Generate a new secret in the GitHub OAuth App, update Vercel, redeploy, then delete the old secret on GitHub.                                                                                             |
| `BETTER_AUTH_SECRET`   | It also encrypts the token-signing keys, so rotate together with them: set the new value, run `DELETE FROM jwks;`, redeploy. A new key is created on first use. Every user signs in and reconnects again. |
