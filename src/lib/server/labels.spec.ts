import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { memoryStore, type KvStore } from './kv';
import { labelRows, labelTarget, logLabels, runLabels, upsertLabelsQuery } from './labels';
import type { NjtScheduleItem, NjtStationSchedule } from './njt-normalize';
import type { Db } from './observations';
import { scheduleBudget, ScheduleRefusedError } from './station-schedule';

const ROOT = join(import.meta.dirname, '../../..');
const MIGRATION = readFileSync(join(ROOT, 'migrations/002_track_labels.sql'), 'utf8');
const [SCHEDULE] = JSON.parse(
	readFileSync(join(ROOT, 'tests/fixtures/njt-ny-station-schedule-20261205.json'), 'utf8')
) as NjtStationSchedule[];

// The station schedule fixture was captured about 17:14 ET.
const CAPTURED = '2026-12-05T22:14:00.000Z';

function item(over: Partial<NjtScheduleItem> = {}): NjtScheduleItem {
	return {
		SCHED_DEP_DATE: '05-Dec-2026 04:14:00 PM',
		DESTINATION: 'Trenton -SEC &#9992',
		TRACK: '4',
		LINE: 'Northeast Corridor Line',
		TRAIN_ID: '7857',
		DIRECTION: 'Westbound',
		STOP_CODE: 'LV',
		...over
	};
}

describe('labelRows', () => {
	it('labels a departure with a track once it is 15 minutes past its scheduled time', () => {
		const at = (iso: string) => labelRows([item()], iso);
		// Scheduled 21:14Z. Exactly 15 minutes later it isn't departed yet; a second later it is.
		expect(at('2026-12-05T21:29:00.000Z')).toMatchObject({ rows: [], skippedNotDeparted: 1 });
		expect(at('2026-12-05T21:29:01.000Z').rows).toHaveLength(1);
	});

	it('does not label a boarding train just because it has a track', () => {
		const boarding = item({ TRAIN_ID: '6933', SCHED_DEP_DATE: '05-Dec-2026 05:11:00 PM' });
		expect(labelRows([boarding], CAPTURED)).toEqual({
			rows: [],
			skippedNotDeparted: 1,
			skippedNoTrack: 0
		});
	});

	it('skips rows with a blank track, departed or not', () => {
		const result = labelRows(
			[item({ TRACK: '' }), item({ TRACK: ' ' }), item({ TRACK: undefined })],
			CAPTURED
		);
		expect(result).toEqual({ rows: [], skippedNotDeparted: 0, skippedNoTrack: 3 });
	});

	it('stores text exactly as received, with the line code and departure date', () => {
		expect(labelRows([item()], CAPTURED).rows).toEqual([
			{
				train_number: '7857',
				departure_date: '2026-12-05',
				line: 'Northeast Corridor Line',
				line_code: 'NE',
				destination: 'Trenton -SEC &#9992',
				scheduled_departure: '2026-12-05T21:14:00.000Z',
				track: '4',
				first_captured_at: CAPTURED,
				captured_at: CAPTURED
			}
		]);
	});

	it('ignores arrivals entirely', () => {
		const arrivals = [item({ DIRECTION: 'Eastbound' }), item({ STOP_CODE: 'S' })];
		expect(labelRows(arrivals, CAPTURED)).toEqual({
			rows: [],
			skippedNotDeparted: 0,
			skippedNoTrack: 0
		});
	});

	it('labels 50 of the real fixture’s 87 departures', () => {
		// 54 have a track; 7661 (5:01), 7261 (5:07), 6933 (5:11) and 7861 (5:14) are within
		// 15 minutes of 17:14 and may not have left. The other 33 have no track yet.
		const result = labelRows(SCHEDULE.ITEMS ?? [], CAPTURED);
		expect(result.rows).toHaveLength(50);
		expect(result.skippedNotDeparted).toBe(4);
		expect(result.skippedNoTrack).toBe(33);
		const late = result.rows.map((r) => r.train_number);
		for (const train of ['7661', '7261', '6933', '7861']) expect(late).not.toContain(train);
	});

	it('dates the early-morning run of a repeated train number by its own day', () => {
		const rows = labelRows(SCHEDULE.ITEMS ?? [], CAPTURED).rows;
		expect(rows.filter((r) => r.train_number === '7201')).toMatchObject([
			{ departure_date: '2026-12-05', track: '2', scheduled_departure: '2026-12-05T05:05:00.000Z' }
		]);
	});
});

describe('upsertLabelsQuery', () => {
	it('writes one tuple per row', () => {
		const { rows } = labelRows([item(), item({ TRAIN_ID: '7859' })], CAPTURED);
		const { text, params } = upsertLabelsQuery(rows);
		expect(text.match(/\(\$\d+::/g)).toHaveLength(2);
		expect(params).toHaveLength(2 * 9);
	});
});

describe('logLabels (in-memory Postgres)', () => {
	let pg: PGlite;
	let db: Db;
	let queries: number;

	beforeEach(async () => {
		pg = new PGlite();
		await pg.exec(MIGRATION);
		queries = 0;
		db = {
			async query(text, params) {
				queries++;
				return (await pg.query(text, params)).rows;
			}
		};
	});

	const rows = async () =>
		(
			await pg.query<Record<string, unknown>>(
				`SELECT train_number, departure_date::text, line_code, destination, track,
					first_captured_at, captured_at
				FROM track_labels ORDER BY train_number, departure_date`
			)
		).rows;

	it('writes the real fixture in one query', async () => {
		expect(await logLabels(db, SCHEDULE.ITEMS ?? [], CAPTURED)).toEqual({
			labeled: 50,
			skippedNotDeparted: 4,
			skippedNoTrack: 33
		});
		expect(queries).toBe(1);
		expect(await rows()).toHaveLength(50);
	});

	it('does nothing when nothing has departed', async () => {
		expect(await logLabels(db, [item({ TRACK: '' })], CAPTURED)).toEqual({
			labeled: 0,
			skippedNotDeparted: 0,
			skippedNoTrack: 1
		});
		expect(queries).toBe(0);
	});

	it('keeps the latest track and the first capture time', async () => {
		const t1 = '2026-12-05T22:14:00.000Z';
		const t2 = '2026-12-06T04:20:00.000Z';
		await logLabels(db, [item({ TRACK: '4' })], t1);
		await logLabels(db, [item({ TRACK: '3' })], t2); // NJT reassigned the track
		expect(await rows()).toEqual([
			{
				train_number: '7857',
				departure_date: '2026-12-05',
				line_code: 'NE',
				destination: 'Trenton -SEC &#9992',
				track: '3',
				first_captured_at: new Date(t1),
				captured_at: new Date(t2)
			}
		]);
	});

	it('does not regress when an older capture is logged again', async () => {
		await logLabels(db, [item({ TRACK: '3' })], '2026-12-06T04:20:00.000Z');
		const before = await rows();
		await logLabels(db, [item({ TRACK: '4' })], '2026-12-05T22:14:00.000Z');
		expect(await rows()).toEqual(before);
	});

	it('keeps the same train number on different departure dates apart', async () => {
		await logLabels(
			db,
			[
				item({ TRAIN_ID: '7201', SCHED_DEP_DATE: '05-Dec-2026 12:05:00 AM', TRACK: '2' }),
				item({ TRAIN_ID: '7201', SCHED_DEP_DATE: '06-Dec-2026 12:05:00 AM', TRACK: '1' })
			],
			'2026-12-06T07:50:00.000Z'
		);
		expect((await rows()).map((r) => `${r.train_number} ${r.departure_date} ${r.track}`)).toEqual([
			'7201 2026-12-05 2',
			'7201 2026-12-06 1'
		]);
	});
});

describe('labelTarget', () => {
	const ny = (iso: string) => Date.parse(iso);

	it('accepts ±40 minutes around 23:20 and 01:50 New York time', () => {
		// December: New York is UTC-5.
		expect(labelTarget(ny('2026-12-06T04:20:00Z'))).toBe('23:20');
		expect(labelTarget(ny('2026-12-06T03:40:00Z'))).toBe('23:20'); // 22:40
		expect(labelTarget(ny('2026-12-06T03:39:00Z'))).toBeUndefined(); // 22:39
		expect(labelTarget(ny('2026-12-06T05:00:00Z'))).toBe('23:20'); // 00:00, across midnight
		expect(labelTarget(ny('2026-12-06T05:01:00Z'))).toBeUndefined(); // 00:01
		expect(labelTarget(ny('2026-12-06T06:10:00Z'))).toBe('01:50'); // 01:10
		expect(labelTarget(ny('2026-12-06T06:50:00Z'))).toBe('01:50');
		expect(labelTarget(ny('2026-12-06T07:30:00Z'))).toBe('01:50'); // 02:30
		expect(labelTarget(ny('2026-12-06T07:31:00Z'))).toBeUndefined(); // 02:31
		expect(labelTarget(ny('2026-12-05T22:14:00Z'))).toBeUndefined(); // 17:14
	});

	it('picks exactly one UTC cron line per target in each DST season', () => {
		// Cron lines: 20 3,4 * * * and 50 5,6 * * * (UTC).
		const runs = (date: string) =>
			['03:20', '04:20', '05:50', '06:50'].map((hm) => labelTarget(ny(`${date}T${hm}:00Z`)));
		expect(runs('2026-07-02')).toEqual(['23:20', undefined, '01:50', undefined]); // EDT
		expect(runs('2026-12-06')).toEqual([undefined, '23:20', undefined, '01:50']); // EST
	});
});

describe('runLabels', () => {
	let store: KvStore;
	let db: Db;
	let fetches: number;
	const getSchedule = async () => {
		fetches++;
		return SCHEDULE;
	};
	const IN_WINDOW = Date.parse('2026-12-06T04:25:00Z'); // 23:25 New York
	const OUTSIDE = Date.parse('2026-12-05T22:14:00Z'); // 17:14

	beforeEach(async () => {
		const pg = new PGlite();
		await pg.exec(MIGRATION);
		db = { query: async (text, params) => (await pg.query(text, params)).rows };
		store = Object.assign(memoryStore(), { shared: true });
		fetches = 0;
	});

	it('does nothing outside the windows, without spending a call', async () => {
		expect(await runLabels({ db, store, getSchedule, now: OUTSIDE })).toEqual({
			ran: false,
			skipped: 'outside the nightly label windows'
		});
		expect(fetches).toBe(0);
	});

	it('runs inside a window and reports what it labeled', async () => {
		const result = await runLabels({ db, store, getSchedule, now: IN_WINDOW });
		expect(result).toMatchObject({ ran: true, capturedAt: '2026-12-06T04:25:00.000Z' });
		// By 23:25 every train with a track has left.
		expect(result).toMatchObject({ labeled: 54, skippedNotDeparted: 0, skippedNoTrack: 33 });
	});

	it('runs once per target a night, even if a second cron line lands in the window', async () => {
		await runLabels({ db, store, getSchedule, now: IN_WINDOW });
		expect(await runLabels({ db, store, getSchedule, now: IN_WINDOW + 20 * 60_000 })).toEqual({
			ran: false,
			skipped: 'already ran for the 23:20 target'
		});
		// 01:50 is a separate target on the same operating day.
		const late = await runLabels({
			db,
			store,
			getSchedule,
			now: Date.parse('2026-12-06T06:50:00Z')
		});
		expect(late.ran).toBe(true);
		expect(fetches).toBe(2);
	});

	it('lets the other cron line retry when a run fails', async () => {
		const failing = async (): Promise<NjtStationSchedule> => {
			throw new Error('NJT is down');
		};
		await expect(runLabels({ db, store, getSchedule: failing, now: IN_WINDOW })).rejects.toThrow(
			'NJT is down'
		);
		expect((await runLabels({ db, store, getSchedule, now: IN_WINDOW })).ran).toBe(true);
	});

	it('runs any time with force, but never past the budget', async () => {
		const budget = scheduleBudget(store, { now: () => OUTSIDE, production: true });
		const budgeted = async () => {
			await budget.attempt('labels');
			await budget.request();
			return getSchedule();
		};
		const run = () => runLabels({ db, store, getSchedule: budgeted, now: OUTSIDE, force: true });

		expect(await run()).toMatchObject({ ran: true, labeled: 50 });
		expect((await run()).ran).toBe(true);
		await expect(run()).rejects.toBeInstanceOf(ScheduleRefusedError);
		expect(fetches).toBe(2);
	});
});
