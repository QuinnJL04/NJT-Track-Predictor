import { isHoliday } from '@/lib/holidays';
import { fromNyWallClock, nyDate, nyIsoLocal, nyMinuteOfDay, nyWallClock } from '@/lib/time';
import type { Db } from './observations';

// The daily data-health check behind /api/cron/health and .github/workflows/data-health.yml.
// It looks at yesterday's collection (New York calendar date before `now`) and at whether the
// minute logger is still running, then prunes expired sign-in tokens. Pure apart from the
// injected Db handles, so the tests drive it with PGlite and a fixed `now`.

/** Every threshold the checks use, in one place. */
export const HEALTH_THRESHOLDS = {
	/** Fewer labels than this for yesterday fails (about 87 NJT departures on a Saturday). */
	minLabels: 40,
	/** The same on a holiday or modified-service day (src/lib/holidays.ts). */
	minLabelsHoliday: 20,
	/** Warn below this share of the median of recent normal days… */
	labelsMedianShare: 0.7,
	/** …taken over at most this many previous non-holiday days that have labels… */
	labelsMedianDays: 7,
	/** …once at least this many such days exist. */
	labelsMedianMinDays: 3,
	/** How far back to look for those days. */
	labelsHistoryLookbackDays: 28,
	/** Warn if yesterday's latest labeled departure is earlier than this (New York, minutes). */
	lateTrainsAfterMinute: 23 * 60,
	/** Fail if no observation was seen within this long before `now`. */
	loggerMaxSilenceMs: 15 * 60_000,
	/** Fewer observation rows than this for yesterday fails. */
	minObservations: 40,
	minObservationsHoliday: 20
} as const;

/**
 * How long expired or revoked sign-in tokens are kept. Better Auth only runs refresh-token
 * reuse detection on a revoked (rotated) row that hasn't expired yet; an expired row is
 * rejected before that check. With 30-day refresh tokens, a row revoked over 30 days ago has
 * expired, so this margin keeps every row reuse detection can still use.
 */
export const TOKEN_RETENTION_DAYS = 30;

export type CheckStatus = 'ok' | 'warn' | 'fail';
export type Check = { name: string; status: CheckStatus; detail: string };
export type HealthReport = {
	ok: boolean;
	day: string;
	checks: Check[];
	cleanup: Record<string, number>;
};

/** The New York calendar date before the one `now` falls on. */
export function yesterdayNy(now: number): string {
	const w = nyWallClock(now);
	// Noon avoids any DST edge when stepping back a day.
	return nyDate(fromNyWallClock(w.year, w.month, w.day, 12) - 24 * 60 * 60_000);
}

const hhmm = (minute: number) =>
	`${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	const mid = s.length >> 1;
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const toIso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));

type LabelDay = { day: string; n: number; last: unknown; captured: unknown };

/** `labels` and `late_trains` for `day`, from one query over the recent label days. */
export async function checkLabels(db: Db, day: string): Promise<Check[]> {
	const t = HEALTH_THRESHOLDS;
	const rows = (await db.query(
		`SELECT departure_date::text AS day, count(*)::int AS n, max(scheduled_departure) AS last,
			max(captured_at) AS captured
		FROM track_labels
		WHERE departure_date BETWEEN $1::date - $2::int AND $1::date
		GROUP BY departure_date`,
		[day, t.labelsHistoryLookbackDays]
	)) as LabelDay[];

	const today = rows.find((r) => r.day === day);
	const count = today ? Number(today.n) : 0;
	const holiday = isHoliday(day);
	const min = holiday ? t.minLabelsHoliday : t.minLabels;
	const history = rows
		.filter((r) => r.day < day && !isHoliday(r.day) && Number(r.n) > 0)
		.sort((a, b) => b.day.localeCompare(a.day))
		.slice(0, t.labelsMedianDays)
		.map((r) => Number(r.n));
	const what = `${count} labels for ${day}${holiday ? ' (holiday)' : ''}`;

	let labels: Check;
	if (count < min) {
		labels = { name: 'labels', status: 'fail', detail: `${what}, need at least ${min}` };
	} else if (holiday) {
		// A holiday timetable isn't comparable to normal days, so only the floor applies.
		labels = {
			name: 'labels',
			status: 'ok',
			detail: `${what.replace(' (holiday)', '')} (holiday; median rule not applied)`
		};
	} else if (history.length >= t.labelsMedianMinDays) {
		const m = median(history);
		const floor = m * t.labelsMedianShare;
		labels =
			count < floor
				? {
						name: 'labels',
						status: 'warn',
						detail: `${what}, below ${Math.round(t.labelsMedianShare * 100)}% of the median ${m} over the last ${history.length} normal days`
					}
				: {
						name: 'labels',
						status: 'ok',
						detail: `${what} (median of last ${history.length} normal days: ${m})`
					};
	} else {
		labels = {
			name: 'labels',
			status: 'ok',
			detail: `${what} (median rule needs ${t.labelsMedianMinDays} earlier normal days, have ${history.length})`
		};
	}

	let late: Check;
	if (labels.status === 'fail' || !today) {
		late = { name: 'late_trains', status: 'ok', detail: 'skipped: labels failed' };
	} else {
		const lastIso = toIso(today.last);
		const minute = nyMinuteOfDay(lastIso);
		const at = nyIsoLocal(lastIso).slice(11, 16);
		// The evening run (about 23:20) already reaches trains up to about 23:05, so a late
		// departure alone doesn't prove the late run worked. It re-captures the whole day when
		// the timetable hasn't rolled over, so some label of `day` must be captured after
		// midnight that ended it.
		const [y, m, d] = day.split('-').map(Number);
		const midnight = fromNyWallClock(y, m, d + 1);
		const lateRun = Date.parse(toIso(today.captured)) >= midnight;
		const why =
			'the late run probably missed the last trains (timetable rollover, see docs/operations.md#rollover-check)';
		late =
			minute < t.lateTrainsAfterMinute
				? {
						name: 'late_trains',
						status: 'warn',
						detail: `latest labeled departure ${at}, before ${hhmm(t.lateTrainsAfterMinute)}: ${why}`
					}
				: !lateRun
					? {
							name: 'late_trains',
							status: 'warn',
							detail: `latest labeled departure ${at}, but no label for ${day} was captured after midnight: ${why}, or it didn’t run`
						}
					: { name: 'late_trains', status: 'ok', detail: `latest labeled departure ${at}` };
	}
	return [labels, late];
}

/** `logger_alive`: some observation was seen in the last 15 minutes. */
export async function checkLoggerAlive(db: Db, now: number): Promise<Check> {
	const [row] = (await db.query(
		`SELECT max(last_seen_at) AS last FROM track_observations`,
		[]
	)) as {
		last: unknown;
	}[];
	const maxMin = HEALTH_THRESHOLDS.loggerMaxSilenceMs / 60_000;
	if (!row?.last) {
		return { name: 'logger_alive', status: 'fail', detail: 'no observations at all' };
	}
	const last = Date.parse(toIso(row.last));
	const ago = Math.floor((now - last) / 60_000);
	return now - last > HEALTH_THRESHOLDS.loggerMaxSilenceMs
		? {
				name: 'logger_alive',
				status: 'fail',
				detail: `last observation ${ago} min ago (${nyIsoLocal(last)}), more than ${maxMin} min: the minute logger is down`
			}
		: { name: 'logger_alive', status: 'ok', detail: `last observation ${ago} min ago` };
}

/** `observations`: enough observation rows for `day`. */
export async function checkObservations(db: Db, day: string): Promise<Check> {
	const [row] = (await db.query(
		`SELECT count(*)::int AS n FROM track_observations WHERE service_date = $1::date`,
		[day]
	)) as { n: number }[];
	const count = Number(row?.n ?? 0);
	const holiday = isHoliday(day);
	const min = holiday
		? HEALTH_THRESHOLDS.minObservationsHoliday
		: HEALTH_THRESHOLDS.minObservations;
	const what = `${count} observed trains for ${day}${holiday ? ' (holiday)' : ''}`;
	return count < min
		? { name: 'observations', status: 'fail', detail: `${what}, need at least ${min}` }
		: { name: 'observations', status: 'ok', detail: what };
}

const NOW = '$1::timestamptz';
const CUTOFF = `($1::timestamptz - interval '${TOKEN_RETENTION_DAYS} days')`;

/**
 * What the cleanup deletes, per table, in order. NOW is `now`, CUTOFF is `now` minus
 * TOKEN_RETENTION_DAYS. Access tokens go before refresh tokens, which cascade to them.
 * Never touched: user, account, oauthClient, oauthConsent, jwks, oauthResource,
 * oauthClientResource and the data tables.
 */
export const CLEANUP_RULES = [
	{
		table: 'oauthAccessToken',
		where: `"expiresAt" < ${CUTOFF} OR ("revoked" < ${CUTOFF} AND "expiresAt" < ${NOW})`
	},
	{
		table: 'oauthRefreshToken',
		where: `"expiresAt" < ${CUTOFF} OR ("revoked" < ${CUTOFF} AND "expiresAt" < ${NOW})`
	},
	{ table: 'session', where: `"expiresAt" < ${CUTOFF}` },
	{ table: 'verification', where: `"expiresAt" < ${NOW}` },
	{ table: 'oauthClientAssertion', where: `"expiresAt" < ${NOW}` }
] as const;

/**
 * Deletes expired sign-in rows. Each table is its own statement, so one failure doesn't stop
 * the rest; failed tables come back in `errors` and are left out of `deleted`.
 */
export async function cleanupAuth(
	db: Db,
	now: number
): Promise<{ deleted: Record<string, number>; errors: string[] }> {
	const params = [new Date(now).toISOString()];
	const deleted: Record<string, number> = {};
	const errors: string[] = [];
	for (const { table, where } of CLEANUP_RULES) {
		try {
			const [row] = (await db.query(
				`WITH d AS (DELETE FROM "${table}" WHERE ${where} RETURNING 1) SELECT count(*)::int AS n FROM d`,
				params
			)) as { n: number }[];
			deleted[table] = Number(row?.n ?? 0);
		} catch (err) {
			console.error(`health cleanup of ${table} failed`, err);
			errors.push(`${table}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return { deleted, errors };
}

/** Runs a check, turning a thrown error into a `fail` with the check's name. */
async function guarded(names: string[], run: () => Promise<Check[]>): Promise<Check[]> {
	try {
		return await run();
	} catch (err) {
		console.error(`health check ${names.join('/')} failed`, err);
		const detail = `check could not run: ${err instanceof Error ? err.message : String(err)}`;
		return names.map((name) => ({ name, status: 'fail' as const, detail }));
	}
}

/**
 * The whole report: checks on `db` (the data tables), then the cleanup on `authDb` (the
 * sign-in tables), which runs whatever the checks found. `ok` is false if anything failed.
 */
export async function runHealth({
	db,
	authDb = db,
	now = Date.now()
}: {
	db: Db;
	authDb?: Db;
	now?: number;
}): Promise<HealthReport> {
	const day = yesterdayNy(now);
	const checks = [
		...(await guarded(['labels', 'late_trains'], () => checkLabels(db, day))),
		...(await guarded(['logger_alive'], async () => [await checkLoggerAlive(db, now)])),
		...(await guarded(['observations'], async () => [await checkObservations(db, day)]))
	];
	const { deleted, errors } = await cleanupAuth(authDb, now);
	if (errors.length) checks.push({ name: 'cleanup', status: 'fail', detail: errors.join('; ') });
	return { ok: checks.every((c) => c.status !== 'fail'), day, checks, cleanup: deleted };
}
