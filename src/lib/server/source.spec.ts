import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, Departure } from '@/lib/types';
import {
	normalize,
	normalizeStationSchedule,
	type LiveBoard,
	type NjtStationInfo,
	type NjtStationSchedule
} from './njt-normalize';
import { mergeBoard, njtBoard } from './source';

const FIXTURES = join(import.meta.dirname, '../../../tests/fixtures');
const load = <T>(name: string) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as T;

describe('mergeBoard (real fixtures, 2026-12-05)', () => {
	const live = normalize(
		load<NjtStationInfo>('njt-ny-20261205-2211.json'),
		Date.parse('2026-12-05T22:11:00Z')
	);
	const [day] = load<NjtStationSchedule[]>('njt-ny-station-schedule-20261205.json');
	const schedule = normalizeStationSchedule(day, Date.parse('2026-12-05T22:14:00Z'));
	const board = mergeBoard(live, schedule);
	const fromSchedule = board.departures.filter((d) => d.source === 'schedule');

	it('lists every live departure first, unchanged', () => {
		expect(board.departures.slice(0, 12)).toEqual(live.departures);
		expect(board.fetchedAt).toBe(live.fetchedAt);
		expect(board).not.toHaveProperty('liveUntil');
	});

	it('adds timetable rows only after liveUntil, which counts the Amtrak trains', () => {
		// liveUntil is Amtrak A165 at 8:01 PM; NJT's last live train is 7673 at 7:51 PM.
		const until = Date.parse(live.liveUntil!);
		expect(fromSchedule.length).toBeGreaterThan(0);
		for (const d of fromSchedule) expect(Date.parse(d.departsAt)).toBeGreaterThan(until);
		expect(fromSchedule[0]).toMatchObject({ trainNumber: '7871', status: 'scheduled' });
		expect(fromSchedule.at(-1)?.id).toBe('7805-20261206');
		const expected = schedule.departures.filter((d) => Date.parse(d.departsAt) > until);
		expect(fromSchedule.map((d) => d.id)).toEqual(expected.map((d) => d.id));
	});

	it('drops timetable rows inside the live window, listed live or not', () => {
		const ids = board.departures.map((d) => d.id);
		expect(new Set(ids).size).toBe(ids.length);
		// Departed and boarding trains from the timetable don't reappear.
		expect(ids).not.toContain('7859-20261205');
		expect(board.departures.filter((d) => d.trainNumber === '6933')).toHaveLength(1);
		expect(board.departures.find((d) => d.trainNumber === '6933')?.source).toBe('live');
	});

	it('colors timetable rows like the live rows of the same line', () => {
		const liveColor = new Map(live.departures.map((d) => [d.lineCode, d.lineColor]));
		for (const d of fromSchedule) {
			if (liveColor.has(d.lineCode)) expect(d.lineColor).toBe(liveColor.get(d.lineCode));
		}
	});

	it('keeps both runs of a train number that repeats after midnight apart', () => {
		const ids = fromSchedule.filter((d) => d.trainNumber === '7201').map((d) => d.id);
		expect(ids).toEqual(['7201-20261206']); // the Dec 5 run left long before
	});
});

describe('mergeBoard (synthetic)', () => {
	const dep = (over: Partial<Departure>): Departure => ({
		id: '1-20261205',
		trainNumber: '1',
		line: 'Northeast Corrdr',
		lineCode: 'NE',
		lineColor: '#111111',
		destination: 'Trenton',
		departsAt: '2026-12-05T23:00:00.000Z',
		status: 'on_time',
		track: { kind: 'unknown' },
		source: 'live',
		...over
	});
	const live = (liveUntil: string | null, ...departures: Departure[]): LiveBoard => ({
		station: 'NY',
		fetchedAt: '2026-12-05T22:00:00.000Z',
		departures,
		liveUntil
	});
	const timetable = (...departures: Departure[]): BoardSnapshot => ({
		station: 'NY',
		fetchedAt: '2026-12-05T08:00:00.000Z',
		departures: departures.map((d) => ({ ...d, source: 'schedule', status: 'scheduled' }))
	});

	it('is the live board alone when there is no timetable', () => {
		const board = mergeBoard(live('2026-12-05T23:00:00.000Z', dep({})));
		expect(board).toEqual({
			station: 'NY',
			fetchedAt: '2026-12-05T22:00:00.000Z',
			departures: [dep({})]
		});
	});

	it('drops a cancelled train that vanished from the live feed', () => {
		const board = mergeBoard(
			live('2026-12-05T23:30:00.000Z', dep({})),
			timetable(dep({ id: '2-20261205', trainNumber: '2', departsAt: '2026-12-05T23:15:00.000Z' }))
		);
		expect(board.departures.map((d) => d.id)).toEqual(['1-20261205']);
	});

	it('keeps a row exactly at liveUntil out, and the next one in', () => {
		const board = mergeBoard(
			live('2026-12-05T23:30:00.000Z', dep({})),
			timetable(
				dep({ id: '3-20261205', departsAt: '2026-12-05T23:30:00.000Z' }),
				dep({ id: '4-20261205', departsAt: '2026-12-05T23:31:00.000Z', lineCode: 'RV' })
			)
		);
		expect(board.departures.map((d) => d.id)).toEqual(['1-20261205', '4-20261205']);
		expect(board.departures[1].lineColor).toBe('#111111'); // no live RV row: own color
	});

	it('never lists the same id twice', () => {
		const board = mergeBoard(
			live('2026-12-05T22:30:00.000Z', dep({})), // live feed listed beyond its own reach
			timetable(dep({}))
		);
		expect(board.departures).toHaveLength(1);
		expect(board.departures[0].source).toBe('live');
	});

	it('uses the fetch time when the live feed is empty', () => {
		const board = mergeBoard(
			live(null),
			timetable(
				dep({ id: '5-20261205', departsAt: '2026-12-05T21:00:00.000Z' }),
				dep({ id: '6-20261205', departsAt: '2026-12-05T22:30:00.000Z' })
			)
		);
		expect(board.departures.map((d) => d.id)).toEqual(['6-20261205']);
	});
});

describe('njtBoard', () => {
	const live = JSON.parse(readFileSync(join(FIXTURES, 'njt-ny-20261205-2211.json'), 'utf8'));

	it('is the live feed alone without a timetable (BOARD_SCHEDULE=off)', async () => {
		const board = await njtBoard(async () => live).getBoard();
		expect(board.departures).toHaveLength(12);
		expect(board.departures.every((d) => d.source === 'live')).toBe(true);
		expect(board).not.toHaveProperty('liveUntil');
	});

	it('merges the timetable when there is one', async () => {
		let asked = 0;
		const timetable = {
			async get() {
				asked++;
				return undefined;
			}
		};
		await njtBoard(async () => live, timetable).getBoard();
		expect(asked).toBe(1);
	});
});
