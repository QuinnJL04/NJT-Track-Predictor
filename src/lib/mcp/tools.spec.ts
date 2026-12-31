import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, Departure } from '@/lib/types';
import { MockBoard } from '@/lib/data/mock';
import { DISCLAIMER, STALE_NOTICE } from '@/lib/disclaimer';
import { normalize, type NjtStationInfo } from '@/lib/server/njt-normalize';
import {
	getDepartures,
	getDeparturesOutput,
	getTrack,
	getTrackOutput,
	getTrain,
	getTrainOutput,
	listLines,
	listLinesOutput,
	type ToolResult
} from './tools';

const MIN = 60_000;
const FIXTURES = join(import.meta.dirname, '../../../tests/fixtures');

// The real capture: fetched 2026-12-05 5:11 PM New York time (docs/archive/real-data-and-model.md
// §2).
const FETCHED = Date.parse('2026-12-05T22:11:00Z');
const real: BoardSnapshot = normalize(
	JSON.parse(readFileSync(join(FIXTURES, 'njt-ny-20261205-2211.json'), 'utf8')) as NjtStationInfo,
	FETCHED
);
const NOW = FETCHED + 10_000;
const byTrain = (n: string) => real.departures.find((d) => d.trainNumber === n) as Departure;

function ok<T>(result: ToolResult<T>): { data: T; text: string } {
	if (!result.ok) throw new Error(`expected a result, got: ${result.error}`);
	return result;
}

const trains = (r: ToolResult<{ departures: { trainNumber: string }[] }>) =>
	ok(r).data.departures.map((d) => d.trainNumber);

describe('get_departures on the real fixture', () => {
	it('lists the next hour by default, in departure order, skipping trains that left', () => {
		// 6933 left at 5:11 PM; the window ends at 6:11 PM inclusive. Amtrak never appears.
		expect(trains(getDepartures(real, {}, NOW))).toEqual(['7861', '7863', '7665', '7265', '6935']);
	});

	it('honors the window bounds', () => {
		expect(trains(getDepartures(real, { windowMinutes: 15 }, NOW))).toEqual(['7861']);
		expect(trains(getDepartures(real, { windowMinutes: 240 }, NOW))).toHaveLength(11);
		for (const windowMinutes of [14, 241, 30.5]) {
			expect(() => getDepartures(real, { windowMinutes }, NOW)).toThrow();
		}
	});

	it('filters by line code or name and by destination substring', () => {
		const ne = ['7861', '7863'];
		expect(trains(getDepartures(real, { line: 'NE' }, NOW))).toEqual(ne);
		expect(trains(getDepartures(real, { line: 'ne' }, NOW))).toEqual(ne);
		expect(trains(getDepartures(real, { line: 'Northeast Corridor' }, NOW))).toEqual(ne);
		expect(trains(getDepartures(real, { line: 'Morris & Essex Line' }, NOW))).toEqual(['6935']);
		expect(trains(getDepartures(real, { line: 'RV' }, NOW))).toEqual([]);
		expect(trains(getDepartures(real, { destination: 'LONG br' }, NOW))).toEqual(['7265']);
		expect(
			trains(getDepartures(real, { line: 'NC', destination: 'rahway', windowMinutes: 240 }, NOW))
		).toEqual(['7665', '7673']);
	});

	it('caps the count with limit', () => {
		expect(trains(getDepartures(real, { limit: 2 }, NOW))).toEqual(['7861', '7863']);
		for (const limit of [0, 51]) expect(() => getDepartures(real, { limit }, NOW)).toThrow();
	});

	it('passes the data through unmodified', () => {
		const { data } = ok(getDepartures(real, { windowMinutes: 240 }, NOW));
		for (const out of data.departures) {
			const d = byTrain(out.trainNumber);
			expect(out.line).toBe(d.line);
			expect(out.destination).toBe(d.destination);
			expect(out.lineCode).toBe(d.lineCode);
			expect(out.departsAt).toBe(d.departsAt);
			expect(out.status).toBe(d.status);
			expect(out.source).toBe(d.source);
		}
		const first = data.departures[0];
		expect(first).toMatchObject({
			trainNumber: '7861',
			line: 'Northeast Corrdr',
			destination: 'Trenton -SEC ✈',
			departsAt: '2026-12-05T22:14:00.000Z',
			departsAtLocal: '2026-12-05T17:14:00-05:00',
			track: { kind: 'posted', track: '9' }
		});
	});

	it('flags every predicted track as an estimate and keeps its numbers', () => {
		const { data } = ok(getDepartures(real, { windowMinutes: 240 }, NOW));
		const predicted = data.departures.filter((d) => d.track.kind === 'predicted');
		expect(predicted.length).toBeGreaterThan(0);
		for (const out of predicted) {
			const d = byTrain(out.trainNumber);
			expect(d.track.kind).toBe('predicted');
			expect(out.track).toEqual({ ...d.track, estimate: true });
		}
		const posted = data.departures.filter((d) => d.track.kind === 'posted');
		for (const out of posted) expect(out.track).not.toHaveProperty('estimate');
	});

	it('carries fetchedAt and the disclaimer, and the notice only past 60 s', () => {
		const fresh = ok(getDepartures(real, {}, FETCHED + 60_000));
		expect(fresh.data).toMatchObject({ station: 'NY', fetchedAt: real.fetchedAt });
		expect(fresh.data.disclaimer).toBe(DISCLAIMER);
		expect(fresh.data).not.toHaveProperty('notice');
		expect(fresh.text).not.toContain(STALE_NOTICE);

		const stale = ok(getDepartures(real, {}, FETCHED + 61_000));
		expect(stale.data.notice).toBe(STALE_NOTICE);
		expect(stale.text).toContain(STALE_NOTICE);
	});

	it('matches its output schema and renders text with the disclaimer', () => {
		const { data, text } = ok(getDepartures(real, {}, NOW));
		expect(getDeparturesOutput.parse(data)).toEqual(data);
		expect(text).toContain('5:14 PM  #7861  Northeast Corrdr to Trenton -SEC ✈  boarding, track 9');
		expect(text).toMatch(/#7863 .*likely track \S+ \(\d+%\).*an estimate/);
		expect(text).toContain(DISCLAIMER);
	});
});

describe('get_train and get_track on the real fixture', () => {
	it('returns the train with provenance', () => {
		const { data, text } = ok(getTrain(real, { trainNumber: '7861' }, NOW));
		expect(getTrainOutput.parse(data)).toEqual(data);
		expect(data).toMatchObject({
			trainNumber: '7861',
			destination: 'Trenton -SEC ✈',
			track: { kind: 'posted', track: '9' },
			fetchedAt: real.fetchedAt,
			disclaimer: DISCLAIMER
		});
		expect(text).toContain('#7861');
	});

	it("says when a train isn't on the board", () => {
		expect(getTrain(real, { trainNumber: '9999' }, NOW)).toEqual({
			ok: false,
			error: "Train 9999 isn't on the board"
		});
		expect(getTrack(real, { trainNumber: '9999' }, NOW, 'stub')).toEqual({
			ok: false,
			error: "Train 9999 isn't on the board"
		});
	});

	it('rejects malformed train numbers', () => {
		for (const trainNumber of ['', 'A669', '123456', '78 61']) {
			expect(() => getTrain(real, { trainNumber }, NOW)).toThrow();
		}
	});

	it('gives the posted track and no estimate once posted', () => {
		const { data } = ok(getTrack(real, { trainNumber: '7861' }, NOW, 'backoff-v1@x'));
		expect(getTrackOutput.parse(data)).toEqual(data);
		expect(data).toMatchObject({ posted: '9', predicted: [], model: 'backoff-v1@x' });
	});

	it("gives the model's estimate while no track is posted", () => {
		const board = byTrain('7863');
		if (board.track.kind !== 'predicted') throw new Error('fixture: 7863 should be predicted');
		const { data, text } = ok(getTrack(real, { trainNumber: '7863' }, NOW, 'stub'));
		expect(data).toMatchObject({ trainNumber: '7863', posted: null, model: 'stub' });
		expect(data.predicted).toEqual(board.track.tracks);
		expect(text).toContain('an estimate');
		expect(text).toContain('no track posted yet');
	});
});

describe('list_lines on the real fixture', () => {
	it('lists each line once, named as the live feed sends it', () => {
		const { data } = ok(listLines(real, NOW));
		expect(listLinesOutput.parse(data)).toEqual(data);
		expect(data.lines.map((l) => [l.code, l.name])).toEqual([
			['ME', 'Morristown Line'],
			['NE', 'Northeast Corrdr'],
			['NC', 'No Jersey Coast']
		]);
		for (const l of data.lines) expect(l.color).toMatch(/^#[0-9a-f]{6}$/i);
		expect(data.disclaimer).toBe(DISCLAIMER);
	});
});

describe('the tools on the mock board', () => {
	const START = Date.parse('2026-10-29T21:00:00Z');
	const mock = new MockBoard(START).snapshot();
	const later = START + 5_000;

	it('lists what the site shows for the same window', () => {
		const { data } = ok(getDepartures(mock, { windowMinutes: 120, limit: 50 }, later));
		expect(getDeparturesOutput.parse(data)).toEqual(data);
		const site = mock.departures.filter(
			(d) => Date.parse(d.departsAt) <= later + 120 * MIN && Date.parse(d.departsAt) > START
		);
		expect(data.departures.map((d) => d.trainNumber)).toEqual(site.map((d) => d.trainNumber));
	});

	it('reports a cancelled train with no track, and estimates as estimates', () => {
		const { data } = ok(getDepartures(mock, { windowMinutes: 240, limit: 50 }, later));
		const cancelled = data.departures.filter((d) => d.status === 'cancelled');
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0].track).toEqual({ kind: 'unknown' });
		for (const d of data.departures) {
			if (d.track.kind === 'predicted') expect(d.track.estimate).toBe(true);
		}
	});

	it('finds every train on the board', () => {
		for (const d of mock.departures) {
			const { data } = ok(getTrain(mock, { trainNumber: d.trainNumber }, later));
			expect(data.trainNumber).toBe(d.trainNumber);
			expect(data.departsAt).toBe(d.departsAt);
		}
	});

	it('lists the mock lines', () => {
		const codes = ok(listLines(mock, later)).data.lines.map((l) => l.code);
		expect(new Set(codes)).toEqual(new Set(mock.departures.map((d) => d.lineCode)));
	});
});
