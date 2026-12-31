import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fromNyWallClock } from '@/lib/time';
import { migrate } from '@/test/pglite-pool';
import {
	checkLabels,
	checkLoggerAlive,
	checkObservations,
	cleanupAuth,
	HEALTH_THRESHOLDS,
	runHealth,
	yesterdayNy
} from './health';
import type { Db } from './observations';

// The route reads CRON_SECRET at import time; no DATABASE_URL, so nothing real is reached.
vi.hoisted(() => {
	process.env.CRON_SECRET = 'test-cron-secret';
	delete process.env.DATABASE_URL;
});
vi.mock('next/server', () => ({ connection: async () => {} }));

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

// Thursday 2027-01-14, 09:00 EST: the workflow's run time. Yesterday is 2027-01-13.
const NOW = Date.parse('2027-01-14T14:00:00Z');
const YESTERDAY = '2027-01-13';
// 2027-01-01 09:00 EST, the first run: yesterday is 2026-12-31, in the holiday list.
const NEW_YEAR = Date.parse('2027-01-01T14:00:00Z');

let pg: PGlite;
let db: Db;

beforeEach(async () => {
	pg = new PGlite();
	for (const file of ['001_track_observations.sql', '002_track_labels.sql', '003_auth.sql']) {
		await migrate(pg, file);
	}
	db = { query: async (text, params) => (await pg.query(text, params)).rows };
});

const ymd = (day: string) => day.split('-').map(Number) as [number, number, number];

/**
 * `count` labels on `day`, every 10 minutes from 05:00, the last one at `lastAt` (NY h:m),
 * all last captured by the late run at 01:50 the next morning unless `capturedAt` says.
 */
async function seedLabels(
	day: string,
	count: number,
	lastAt: [number, number] = [23, 40],
	capturedAt?: number
) {
	const [y, m, d] = ymd(day);
	const last = fromNyWallClock(y, m, d, ...lastAt);
	const captured = new Date(capturedAt ?? fromNyWallClock(y, m, d + 1, 1, 50)).toISOString();
	await pg.query(`DELETE FROM track_labels WHERE departure_date = $1`, [day]);
	for (let i = 0; i < count; i++) {
		const at = new Date(i === count - 1 ? last : fromNyWallClock(y, m, d, 5) + i * 10 * 60_000);
		await pg.query(
			`INSERT INTO track_labels VALUES ($1, $2, 'Northeast Corridor Line', 'NE', 'Trenton', $3, '1', $4, $4)`,
			[String(1000 + i), day, at.toISOString(), captured]
		);
	}
}

/** `count` observation rows on `day`, all last seen at `lastSeen`. */
async function seedObservations(day: string, count: number, lastSeen: number) {
	const [y, m, d] = ymd(day);
	for (let i = 0; i < count; i++) {
		const at = new Date(fromNyWallClock(y, m, d, 6) + i * 10 * 60_000).toISOString();
		await pg.query(
			`INSERT INTO track_observations (train_number, service_date, line, line_color, destination,
				scheduled_departure, first_seen_at, last_seen_at, last_status)
			VALUES ($1, $2, 'Northeast Corrdr', '#f00', 'Trenton', $3, $3, $4, 'on_time')`,
			[String(2000 + i), day, at, new Date(lastSeen).toISOString()]
		);
	}
}

const status = async (day: string) => (await checkLabels(db, day)).map((c) => c.status);

describe('yesterdayNy', () => {
	it('is the New York date before now, whatever the UTC date', () => {
		expect(yesterdayNy(NOW)).toBe(YESTERDAY);
		expect(yesterdayNy(NEW_YEAR)).toBe('2026-12-31');
		// 00:30 UTC on the 14th is still the 13th in New York.
		expect(yesterdayNy(Date.parse('2027-01-14T00:30:00Z'))).toBe('2027-01-12');
		// Across the spring DST change (2027-03-14).
		expect(yesterdayNy(Date.parse('2027-03-15T14:00:00Z'))).toBe('2027-03-14');
	});
});

describe('labels', () => {
	it('fails below 40 on a normal day and passes at 40', async () => {
		await seedLabels(YESTERDAY, 39);
		expect(await status(YESTERDAY)).toEqual(['fail', 'ok']);
		await seedLabels(YESTERDAY, 40);
		expect(await status(YESTERDAY)).toEqual(['ok', 'ok']);
	});

	it('fails with no labels at all and skips late_trains', async () => {
		const [labels, late] = await checkLabels(db, YESTERDAY);
		expect(labels).toEqual({
			name: 'labels',
			status: 'fail',
			detail: '0 labels for 2027-01-13, need at least 40'
		});
		expect(late).toMatchObject({ status: 'ok', detail: 'skipped: labels failed' });
	});

	it('uses 20 on a holiday', async () => {
		await seedLabels('2026-12-31', 19);
		expect((await checkLabels(db, '2026-12-31'))[0]).toMatchObject({
			status: 'fail',
			detail: '19 labels for 2026-12-31 (holiday), need at least 20'
		});
		await seedLabels('2026-12-31', 20);
		expect((await checkLabels(db, '2026-12-31'))[0].status).toBe('ok');
	});

	it('warns below 70% of the median of the last 7 normal days once 3 exist', async () => {
		await seedLabels('2027-01-11', 90);
		await seedLabels('2027-01-12', 100);
		await seedLabels(YESTERDAY, 62); // 70% of the median 95 is 66.5
		// Two earlier days: not enough history, so no warning.
		expect(await status(YESTERDAY)).toEqual(['ok', 'ok']);
		expect((await checkLabels(db, YESTERDAY))[0].detail).toContain(
			'needs 3 earlier normal days, have 2'
		);

		await seedLabels('2027-01-10', 95);
		const [labels] = await checkLabels(db, YESTERDAY);
		expect(labels).toEqual({
			name: 'labels',
			status: 'warn',
			detail: '62 labels for 2027-01-13, below 70% of the median 95 over the last 3 normal days'
		});
	});

	it('passes at exactly 70% of the median', async () => {
		for (const day of ['2027-01-10', '2027-01-11', '2027-01-12']) await seedLabels(day, 100);
		await seedLabels(YESTERDAY, 70);
		expect(await status(YESTERDAY)).toEqual(['ok', 'ok']);
		await pg.query(`DELETE FROM track_labels WHERE departure_date = $1 AND train_number = '1000'`, [
			YESTERDAY
		]);
		expect(await status(YESTERDAY)).toEqual(['warn', 'ok']);
	});

	it('leaves holidays out of the median and uses only the 7 latest normal days', async () => {
		// 2027-01-01 is a holiday with few trains; it must not drag the median down.
		await seedLabels('2027-01-01', 41);
		// Old busy days beyond the latest 7 normal days don't count either.
		for (const day of ['2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05']) {
			await seedLabels(day, 200);
		}
		for (const day of ['2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09']) {
			await seedLabels(day, 60);
		}
		for (const day of ['2027-01-10', '2027-01-11', '2027-01-12']) await seedLabels(day, 200);
		// Latest 7 normal days: four at 60, three at 200 → median 60, floor 42.
		await seedLabels(YESTERDAY, 45);
		const [labels] = await checkLabels(db, YESTERDAY);
		expect(labels).toMatchObject({ status: 'ok' });
		expect(labels.detail).toContain('median of last 7 normal days: 60');
	});

	it('does not apply the median rule to a holiday', async () => {
		for (const day of ['2026-12-28', '2026-12-29', '2026-12-30']) await seedLabels(day, 100);
		await seedLabels('2026-12-31', 25);
		// 25 is above the holiday floor; a holiday's timetable isn't comparable to normal days.
		const [labels] = await checkLabels(db, '2026-12-31');
		expect(labels).toEqual({
			name: 'labels',
			status: 'ok',
			detail: '25 labels for 2026-12-31 (holiday; median rule not applied)'
		});
	});
});

describe('late_trains', () => {
	it('warns when the latest labeled departure is before 23:00 New York', async () => {
		await seedLabels(YESTERDAY, 50, [22, 59]);
		const [, late] = await checkLabels(db, YESTERDAY);
		expect(late).toMatchObject({ name: 'late_trains', status: 'warn' });
		expect(late.detail).toContain('latest labeled departure 22:59, before 23:00');
	});

	it('is ok from 23:00 on', async () => {
		await seedLabels(YESTERDAY, 50, [23, 0]);
		expect((await checkLabels(db, YESTERDAY))[1]).toEqual({
			name: 'late_trains',
			status: 'ok',
			detail: 'latest labeled departure 23:00'
		});
	});

	it('warns when no label was captured after midnight, however late the trains', async () => {
		// Only the evening run (23:20) captured: its 23:03 train passes the 23:00 rule, but the
		// late run never re-captured the day, so the 23:05–23:59 trains are probably missing.
		await seedLabels(YESTERDAY, 50, [23, 3], fromNyWallClock(2027, 1, 13, 23, 20));
		const [, late] = await checkLabels(db, YESTERDAY);
		expect(late).toEqual({
			name: 'late_trains',
			status: 'warn',
			detail:
				'latest labeled departure 23:03, but no label for 2027-01-13 was captured after midnight: the late run probably missed the last trains (timetable rollover, see docs/operations.md#rollover-check), or it didn’t run'
		});
		// One row re-captured at 00:00 exactly is enough.
		await pg.query(`UPDATE track_labels SET captured_at = $1 WHERE train_number = '1000'`, [
			new Date(fromNyWallClock(2027, 1, 14)).toISOString()
		]);
		expect((await checkLabels(db, YESTERDAY))[1].status).toBe('ok');
	});

	it('ignores the next day’s after-midnight trains', async () => {
		await seedLabels(YESTERDAY, 50, [22, 30]);
		await seedLabels('2027-01-14', 3, [0, 45]);
		expect((await checkLabels(db, YESTERDAY))[1].status).toBe('warn');
	});
});

describe('logger_alive', () => {
	it('fails with no observations', async () => {
		expect(await checkLoggerAlive(db, NOW)).toEqual({
			name: 'logger_alive',
			status: 'fail',
			detail: 'no observations at all'
		});
	});

	it('is ok up to 15 minutes of silence and fails after', async () => {
		await seedObservations('2027-01-14', 1, NOW - HEALTH_THRESHOLDS.loggerMaxSilenceMs);
		expect((await checkLoggerAlive(db, NOW)).status).toBe('ok');
		await pg.query(
			`UPDATE track_observations SET last_seen_at = last_seen_at - interval '1 second'`
		);
		const check = await checkLoggerAlive(db, NOW);
		expect(check.status).toBe('fail');
		expect(check.detail).toContain('last observation 15 min ago');
		expect(check.detail).toContain('the minute logger is down');
	});

	it('uses the newest row across all days', async () => {
		await seedObservations(YESTERDAY, 5, NOW - DAY);
		await seedObservations('2027-01-14', 1, NOW - 60_000);
		expect(await checkLoggerAlive(db, NOW)).toEqual({
			name: 'logger_alive',
			status: 'ok',
			detail: 'last observation 1 min ago'
		});
	});
});

describe('observations', () => {
	it('fails below 40 rows for yesterday and passes at 40', async () => {
		await seedObservations(YESTERDAY, 39, NOW);
		await seedObservations('2027-01-14', 30, NOW); // today's rows don't count
		expect(await checkObservations(db, YESTERDAY)).toEqual({
			name: 'observations',
			status: 'fail',
			detail: '39 observed trains for 2027-01-13, need at least 40'
		});
		await pg.query(
			`INSERT INTO track_observations (train_number, service_date, line, line_color, destination,
				scheduled_departure, first_seen_at, last_seen_at, last_status)
			VALUES ('9999', $1, 'x', '#000', 'x', now(), now(), now(), 'on_time')`,
			[YESTERDAY]
		);
		expect((await checkObservations(db, YESTERDAY)).status).toBe('ok');
	});

	it('uses 20 on a holiday', async () => {
		await seedObservations('2026-12-31', 19, NOW);
		expect((await checkObservations(db, '2026-12-31')).status).toBe('fail');
		await pg.query(
			`INSERT INTO track_observations (train_number, service_date, line, line_color, destination,
				scheduled_departure, first_seen_at, last_seen_at, last_status)
			VALUES ('9999', '2026-12-31', 'x', '#000', 'x', now(), now(), now(), 'on_time')`
		);
		expect(await checkObservations(db, '2026-12-31')).toMatchObject({
			status: 'ok',
			detail: '20 observed trains for 2026-12-31 (holiday)'
		});
	});
});

describe('cleanupAuth', () => {
	const ago = (ms: number) => new Date(NOW - ms).toISOString();
	const ahead = (ms: number) => new Date(NOW + ms).toISOString();

	async function seedAuth() {
		await pg.exec(`
			INSERT INTO "user" (id, name, email, "emailVerified") VALUES ('u1', 'Q', 'q@example.com', true);
			INSERT INTO account (id, "accountId", "providerId", "userId", "updatedAt")
				VALUES ('a1', 'gh1', 'github', 'u1', now());
			INSERT INTO jwks (id, "publicKey", "privateKey", "createdAt", "expiresAt")
				VALUES ('k1', 'pub', 'priv', now() - interval '400 days', now() - interval '300 days');
			INSERT INTO "oauthClient" (id, "clientId", "redirectUris", "createdAt")
				VALUES ('c1', 'client-1', '[]', now() - interval '400 days');
			INSERT INTO "oauthResource" (id, identifier, name) VALUES ('r1', 'https://x/api/mcp', 'mcp');
			INSERT INTO "oauthClientResource" (id, "clientId", "resourceId")
				VALUES ('cr1', 'client-1', 'https://x/api/mcp');
			INSERT INTO "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt")
				VALUES ('cs1', 'client-1', 'u1', '[]', now() - interval '400 days', now() - interval '400 days');
		`);
		const session = (id: string, expires: string) =>
			pg.query(
				`INSERT INTO session (id, "expiresAt", token, "updatedAt", "userId") VALUES ($1, $2, $1, now(), 'u1')`,
				[id, expires]
			);
		await session('s-expired-31d', ago(31 * DAY));
		await session('s-expired-29d', ago(29 * DAY));
		await session('s-live', ahead(DAY));

		const refresh = (id: string, expires: string, revoked: string | null) =>
			pg.query(
				`INSERT INTO "oauthRefreshToken" (id, token, "clientId", "userId", "expiresAt", "createdAt", revoked, scopes)
				VALUES ($1, $1, 'client-1', 'u1', $2, $3, $4, '[]')`,
				[id, expires, ago(60 * DAY), revoked]
			);
		await refresh('rt-expired-31d', ago(31 * DAY), null);
		await refresh('rt-expired-29d', ago(29 * DAY), null);
		await refresh('rt-live', ahead(10 * DAY), null);
		// Rotated (revoked) 31 days ago and expired since: reuse detection can't use it.
		await refresh('rt-revoked-31d', ago(DAY), ago(31 * DAY));
		// Rotated 29 days ago: kept.
		await refresh('rt-revoked-29d', ago(DAY), ago(29 * DAY));
		// Revoked long ago but somehow still unexpired: kept for reuse detection.
		await refresh('rt-revoked-31d-unexpired', ahead(DAY), ago(31 * DAY));

		const access = (id: string, expires: string, revoked: string | null, refreshId?: string) =>
			pg.query(
				`INSERT INTO "oauthAccessToken" (id, token, "clientId", "userId", "refreshId", "expiresAt", "createdAt", revoked, scopes)
				VALUES ($1, $1, 'client-1', 'u1', $2, $3, $4, $5, '[]')`,
				[id, refreshId ?? null, expires, ago(60 * DAY), revoked]
			);
		await access('at-expired-31d', ago(31 * DAY), null);
		await access('at-expired-29d', ago(29 * DAY), null, 'rt-live');
		await access('at-revoked-31d', ago(DAY), ago(31 * DAY));
		await access('at-revoked-29d', ago(DAY), ago(29 * DAY));

		const short = (table: string, id: string, expires: string) =>
			pg.query(
				table === 'verification'
					? `INSERT INTO verification (id, identifier, value, "expiresAt") VALUES ($1, 'state', 'v', $2)`
					: `INSERT INTO "oauthClientAssertion" (id, "expiresAt") VALUES ($1, $2)`,
				[id, expires]
			);
		await short('verification', 'v-expired', ago(60_000));
		await short('verification', 'v-live', ahead(5 * 60_000));
		await short('oauthClientAssertion', 'ca-expired', ago(60_000));
		await short('oauthClientAssertion', 'ca-live', ahead(5 * 60_000));
	}

	const TABLES = [
		'user',
		'account',
		'jwks',
		'oauthClient',
		'oauthResource',
		'oauthClientResource',
		'oauthConsent',
		'session',
		'oauthRefreshToken',
		'oauthAccessToken',
		'verification',
		'oauthClientAssertion'
	];
	const counts = async () =>
		Object.fromEntries(
			await Promise.all(
				TABLES.map(async (t) => [
					t,
					(await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n
				])
			)
		);
	const ids = async (table: string) =>
		(await pg.query<{ id: string }>(`SELECT id FROM "${table}" ORDER BY id`)).rows.map((r) => r.id);

	it('deletes only what is past the rules, and never the protected tables', async () => {
		await seedAuth();
		const before = await counts();
		expect(before).toMatchObject({
			session: 3,
			oauthRefreshToken: 6,
			oauthAccessToken: 4,
			verification: 2,
			oauthClientAssertion: 2
		});

		const { deleted, errors } = await cleanupAuth(db, NOW);
		expect(errors).toEqual([]);
		expect(deleted).toEqual({
			oauthAccessToken: 2,
			oauthRefreshToken: 2,
			session: 1,
			verification: 1,
			oauthClientAssertion: 1
		});

		const after = await counts();
		for (const t of [
			'user',
			'account',
			'jwks',
			'oauthClient',
			'oauthResource',
			'oauthClientResource',
			'oauthConsent'
		]) {
			expect(after[t], t).toBe(before[t]);
		}
		expect(await ids('session')).toEqual(['s-expired-29d', 's-live']);
		expect(await ids('oauthRefreshToken')).toEqual([
			'rt-expired-29d',
			'rt-live',
			'rt-revoked-29d',
			'rt-revoked-31d-unexpired'
		]);
		expect(await ids('oauthAccessToken')).toEqual(['at-expired-29d', 'at-revoked-29d']);
		expect(await ids('verification')).toEqual(['v-live']);
		expect(await ids('oauthClientAssertion')).toEqual(['ca-live']);

		// Running again finds nothing more.
		expect((await cleanupAuth(db, NOW)).deleted).toEqual({
			oauthAccessToken: 0,
			oauthRefreshToken: 0,
			session: 0,
			verification: 0,
			oauthClientAssertion: 0
		});
	});

	it('never touches the data tables', async () => {
		await seedLabels(YESTERDAY, 3, [1, 0]);
		await seedObservations('2020-01-01', 3, Date.parse('2020-01-01T12:00:00Z'));
		await cleanupAuth(db, NOW);
		const n = async (t: string) =>
			(await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
		expect(await n('track_labels')).toBe(3);
		expect(await n('track_observations')).toBe(3);
	});

	it('reports a failing table and keeps cleaning the rest', async () => {
		await seedAuth();
		await pg.exec(`DROP TABLE "oauthClientAssertion"`);
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { deleted, errors } = await cleanupAuth(db, NOW);
		quiet.mockRestore();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatch(/^oauthClientAssertion: /);
		expect(deleted).toEqual({
			oauthAccessToken: 2,
			oauthRefreshToken: 2,
			session: 1,
			verification: 1
		});
	});
});

describe('runHealth', () => {
	async function healthyDay() {
		for (const day of ['2027-01-10', '2027-01-11', '2027-01-12']) await seedLabels(day, 85);
		await seedLabels(YESTERDAY, 87, [23, 49]);
		await seedObservations(YESTERDAY, 80, NOW - 2 * 60_000);
	}

	it('reports a healthy day', async () => {
		await healthyDay();
		const report = await runHealth({ db, now: NOW });
		expect(report).toEqual({
			ok: true,
			day: YESTERDAY,
			checks: [
				{
					name: 'labels',
					status: 'ok',
					detail: '87 labels for 2027-01-13 (median of last 3 normal days: 85)'
				},
				{ name: 'late_trains', status: 'ok', detail: 'latest labeled departure 23:49' },
				{ name: 'logger_alive', status: 'ok', detail: 'last observation 2 min ago' },
				{ name: 'observations', status: 'ok', detail: '80 observed trains for 2027-01-13' }
			],
			cleanup: {
				oauthAccessToken: 0,
				oauthRefreshToken: 0,
				session: 0,
				verification: 0,
				oauthClientAssertion: 0
			}
		});
	});

	it('reports a failing day and still cleans up', async () => {
		await seedLabels(YESTERDAY, 30, [21, 10]);
		await seedObservations(YESTERDAY, 12, NOW - 3 * HOUR);
		await pg.query(
			`INSERT INTO verification (id, identifier, value, "expiresAt") VALUES ('v', 'state', 'v', $1)`,
			[new Date(NOW - HOUR).toISOString()]
		);
		const report = await runHealth({ db, now: NOW });
		expect(report.ok).toBe(false);
		expect(report.checks.map((c) => [c.name, c.status])).toEqual([
			['labels', 'fail'],
			['late_trains', 'ok'],
			['logger_alive', 'fail'],
			['observations', 'fail']
		]);
		expect(report.cleanup.verification).toBe(1);
	});

	it('is ok with warnings only', async () => {
		await healthyDay();
		await pg.query(
			`UPDATE track_labels SET scheduled_departure = scheduled_departure - interval '2 hours'
			WHERE departure_date = $1`,
			[YESTERDAY]
		);
		const report = await runHealth({ db, now: NOW });
		expect(report.ok).toBe(true);
		expect(report.checks.find((c) => c.name === 'late_trains')?.status).toBe('warn');
	});

	it('turns a broken check or cleanup into a fail instead of throwing', async () => {
		await pg.exec(`DROP TABLE track_labels; DROP TABLE session CASCADE`);
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		const report = await runHealth({ db, now: NOW });
		quiet.mockRestore();
		expect(report.ok).toBe(false);
		const byName = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
		expect(byName).toEqual({
			labels: 'fail',
			late_trains: 'fail',
			logger_alive: 'fail',
			observations: 'fail',
			cleanup: 'fail'
		});
		expect(report.checks.at(-1)?.detail).toMatch(/^session: /);
		expect(report.cleanup).toMatchObject({ verification: 0, oauthClientAssertion: 0 });
	});

	it('the first run on 2027-01-01 judges New Year’s Eve with holiday floors', async () => {
		// Collection starts the evening of 2026-12-31: one evening and one late run.
		await seedLabels('2026-12-31', 87, [23, 59]);
		await seedObservations('2026-12-31', 25, NEW_YEAR - 60_000);
		const report = await runHealth({ db, now: NEW_YEAR });
		expect(report.day).toBe('2026-12-31');
		expect(report.ok).toBe(true);
		expect(report.checks[0].detail).toBe(
			'87 labels for 2026-12-31 (holiday; median rule not applied)'
		);
		expect(report.checks[3].detail).toBe('25 observed trains for 2026-12-31 (holiday)');
	});
});

describe('GET /api/cron/health', () => {
	const call = async (authorization?: string) => {
		const { GET } = await import('@/app/api/cron/health/route');
		return GET(
			new Request('http://localhost/api/cron/health', {
				headers: authorization ? { authorization } : {}
			})
		);
	};

	it('answers 401 without the secret or with a wrong one', async () => {
		for (const auth of [undefined, 'Bearer nope', 'test-cron-secret']) {
			const res = await call(auth);
			expect(res.status).toBe(401);
			expect(await res.json()).toEqual({ error: 'Unauthorized' });
		}
	});

	it('runs with the secret and reports a missing database as a failure', async () => {
		const res = await call('Bearer test-cron-secret');
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.json()).toEqual({
			ok: false,
			day: null,
			checks: [{ name: 'database', status: 'fail', detail: 'DATABASE_URL is not set' }],
			cleanup: {}
		});
	});
});
