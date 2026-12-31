import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	normalize,
	normalizeStationSchedule,
	parseNjtDate,
	scheduleDepartures,
	type NjtItem,
	type NjtStationInfo,
	type NjtStationSchedule
} from './njt-normalize';

const FIXTURES = join(import.meta.dirname, '../../../tests/fixtures');
const load = (name: string) =>
	JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as NjtStationInfo;

describe('parseNjtDate', () => {
	it('reads New York wall time in daylight and standard time', () => {
		expect(new Date(parseNjtDate('29-Oct-2026 07:42:00 PM')).toISOString()).toBe(
			'2026-10-29T23:42:00.000Z'
		);
		expect(new Date(parseNjtDate('05-Jan-2027 12:05:00 AM')).toISOString()).toBe(
			'2027-01-05T05:05:00.000Z'
		);
	});
});

// Hand-written to the documented response shape. Replace or add real captures
// (npm run njt:capture) alongside it; every fixture runs through the shape checks below.
describe('normalize (synthetic fixture)', () => {
	const fetchedAt = Date.parse('2026-10-29T23:40:00Z');
	const snapshot = normalize(load('njt-ny-synthetic.json'), fetchedAt);
	const { departures } = snapshot;
	const byTrain = Object.fromEntries(departures.map((d) => [d.trainNumber, d]));

	it('stamps the fetch time', () => {
		expect(snapshot.fetchedAt).toBe('2026-10-29T23:40:00.000Z');
	});

	it("passes NJT's text through unmodified apart from decoding entities", () => {
		expect(byTrain['3843'].destination).toBe('Trenton ✈');
		expect(byTrain['3843'].line).toBe('Northeast Corrdr');
		expect(byTrain['3277'].destination).toBe('Long Branch -SEC');
		expect(byTrain['3277'].line).toBe('No Jersey Coast');
	});

	it('drops Amtrak and keeps NJ Transit trains in time order', () => {
		expect(departures.map((d) => d.trainNumber)).toEqual(['3843', '3277', '6655', '6231']);
	});

	it('maps a present track to posted', () => {
		expect(byTrain['3843'].track).toEqual({ kind: 'posted', track: '7' });
		expect(byTrain['3843'].status).toBe('boarding');
		expect(byTrain['3843'].id).toBe('3843-20261029');
	});

	it('predicts when the track is missing or blank', () => {
		expect(byTrain['3277'].track.kind).toBe('predicted');
		expect(byTrain['6231'].track.kind).toBe('predicted');
	});

	it('maps lateness and cancellations', () => {
		expect(byTrain['3277']).toMatchObject({ status: 'delayed', delayMin: 8 });
		expect(byTrain['6655']).toMatchObject({ status: 'cancelled', track: { kind: 'unknown' } });
	});

	it('falls back to the line color when NJT sends none', () => {
		expect(byTrain['6231'].lineColor).toBe('#C26ED1');
		expect(byTrain['3277'].lineColor).toBe('#00A4E4');
	});

	it('derives the line code from the name and marks rows live', () => {
		expect(departures.map((d) => d.lineCode)).toEqual(['NE', 'NC', 'ME', 'MC']);
		expect(departures.every((d) => d.source === 'live')).toBe(true);
	});
});

// getTrainSchedule as captured at 17:11 ET on Saturday 2026-12-05
// (docs/archive/real-data-and-model.md §2).
describe('normalize (real fixture, 2026-12-05 17:11 ET)', () => {
	const raw = load('njt-ny-20261205-2211.json');
	const fetchedAt = Date.parse('2026-12-05T22:11:00Z');
	const { departures } = normalize(raw, fetchedAt);
	const byTrain = Object.fromEntries(departures.map((d) => [d.trainNumber, d]));

	it('keeps the 12 NJ Transit departures of 19 items and drops the 7 Amtrak', () => {
		expect(raw.ITEMS).toHaveLength(19);
		expect(departures).toHaveLength(12);
		expect(departures.some((d) => d.trainNumber.startsWith('A'))).toBe(false);
		expect(departures.map((d) => d.trainNumber)).toEqual([
			'6933',
			'7861',
			'7863',
			'7665',
			'7265',
			'6935',
			'7865',
			'7867',
			'7269',
			'6937',
			'7869',
			'7673'
		]);
	});

	it('posts exactly the two boarding tracks', () => {
		const posted = departures.filter((d) => d.track.kind === 'posted');
		expect(posted.map((d) => [d.trainNumber, d.track])).toEqual([
			['6933', { kind: 'posted', track: '1' }],
			['7861', { kind: 'posted', track: '9' }]
		]);
		expect(byTrain['6933'].status).toBe('boarding');
		expect(byTrain['7861'].status).toBe('boarding');
		for (const d of departures.filter((d) => d.track.kind !== 'posted')) {
			expect(d.track.kind).toBe('predicted');
		}
	});

	it('reads a blank STATUS and a negative SEC_LATE as on time', () => {
		expect(byTrain['7863']).toMatchObject({ status: 'on_time' }); // STATUS " ", SEC_LATE -60
		expect(byTrain['7863'].delayMin).toBeUndefined();
		expect(departures.filter((d) => d.status === 'on_time')).toHaveLength(10);
	});

	it('derives lineCode equal to NJT’s LINECODE on every row', () => {
		const sent = new Map(raw.ITEMS!.map((i) => [i.TRAIN_ID, i.LINECODE]));
		for (const d of departures) expect(d.lineCode).toBe(sent.get(d.trainNumber));
	});

	it('keys each train by its New York departure date', () => {
		expect(byTrain['6933']).toMatchObject({
			id: '6933-20261205',
			departsAt: '2026-12-05T22:11:00.000Z',
			line: 'Morristown Line',
			destination: 'Dover -SEC'
		});
		expect(byTrain['7861'].destination).toBe('Trenton -SEC ✈');
	});

	it('uses BACKCOLOR, and the fallback matches it when BACKCOLOR is missing', () => {
		expect(byTrain['6933'].lineColor).toBe('#00953B');
		const bare = normalize(
			{ ...raw, ITEMS: raw.ITEMS!.map((i) => ({ ...i, BACKCOLOR: undefined })) },
			fetchedAt
		);
		expect(bare.departures.map((d) => d.lineColor)).toEqual(departures.map((d) => d.lineColor));
	});
});

describe('normalize (liveUntil)', () => {
	it('is the latest departure across all 19 items, Amtrak included', () => {
		// The last NJ Transit train is 7673 at 7:51 PM; Amtrak A165 at 8:01 PM is later.
		const live = normalize(load('njt-ny-20261205-2211.json'));
		expect(live.departures.at(-1)?.departsAt).toBe('2026-12-06T00:51:00.000Z');
		expect(live.liveUntil).toBe('2026-12-06T01:01:00.000Z');
	});

	it('is null for an empty feed', () => {
		expect(normalize({ ITEMS: [] }).liveUntil).toBeNull();
		expect(normalize({}).liveUntil).toBeNull();
	});
});

// getStationSchedule as captured about 17:14 ET on 2026-12-05, unwrapped from its array.
describe('normalizeStationSchedule (real fixture)', () => {
	const [info] = JSON.parse(
		readFileSync(join(FIXTURES, 'njt-ny-station-schedule-20261205.json'), 'utf8')
	) as NjtStationSchedule[];
	const fetchedAt = Date.parse('2026-12-05T22:14:00Z');
	const { departures, fetchedAt: stamped } = normalizeStationSchedule(info, fetchedAt);

	it('keeps the 87 departures and drops the 85 arrivals', () => {
		expect(info.ITEMS).toHaveLength(172);
		expect(scheduleDepartures(info)).toHaveLength(87);
		expect(departures).toHaveLength(87);
		expect(departures.some((d) => d.destination === 'New York')).toBe(false);
		expect(stamped).toBe('2026-12-05T22:14:00.000Z');
	});

	it('gives a train number that repeats after midnight a different id', () => {
		for (const train of ['7201', '7205', '7801', '7803', '7805']) {
			const runs = departures.filter((d) => d.trainNumber === train);
			expect(runs).toHaveLength(2);
			expect(runs[0].id).not.toBe(runs[1].id);
		}
		const [early, late] = departures.filter((d) => d.trainNumber === '7201');
		expect(early).toMatchObject({ id: '7201-20261205', track: { kind: 'posted', track: '2' } });
		expect(late.id).toBe('7201-20261206');
		expect(late.track.kind).toBe('predicted');
		expect(new Set(departures.map((d) => d.id)).size).toBe(87);
	});

	it('posts the 54 rows with a TRACK and predicts the rest', () => {
		expect(departures.filter((d) => d.track.kind === 'posted')).toHaveLength(54);
		expect(departures.filter((d) => d.track.kind === 'predicted')).toHaveLength(33);
	});

	it('marks every row as a scheduled timetable row', () => {
		for (const d of departures) {
			expect(d).toMatchObject({ source: 'schedule', status: 'scheduled' });
			expect(d.delayMin).toBeUndefined();
		}
	});

	it('passes text through with entities decoded, and derives the line code', () => {
		const train = departures.find((d) => d.id === '7801-20261205');
		expect(train).toMatchObject({
			line: 'Northeast Corridor Line',
			lineCode: 'NE',
			lineColor: '#F7505E',
			destination: 'Trenton -SEC ✈',
			departsAt: '2026-12-05T05:14:00.000Z'
		});
		expect(new Set(departures.map((d) => d.lineCode))).toEqual(new Set(['NE', 'NC', 'ME', 'MC']));
	});

	it('runs from 12:02 AM Dec 5 to 1:22 AM Dec 6 in time order', () => {
		expect(departures[0].departsAt).toBe('2026-12-05T05:02:00.000Z');
		expect(departures.at(-1)?.departsAt).toBe('2026-12-06T06:22:00.000Z');
		const times = departures.map((d) => Date.parse(d.departsAt));
		expect(times).toEqual([...times].sort((a, b) => a - b));
	});

	it('ignores rows that do not leave New York', () => {
		const { departures } = normalizeStationSchedule({
			ITEMS: [
				{ ...info.ITEMS![1], DIRECTION: 'Eastbound' },
				{ ...info.ITEMS![1], STOP_CODE: 'S' },
				info.ITEMS![1]
			]
		});
		expect(departures).toHaveLength(1);
	});
});

describe('normalize (Amtrak filter)', () => {
	const item = (over: Partial<NjtItem>): NjtItem => ({
		SCHED_DEP_DATE: '05-Dec-2026 05:17:00 PM',
		DESTINATION: 'Harrisburg',
		TRAIN_ID: 'X1',
		...over
	});

	it('drops LINECODE "AM" whatever the line is called', () => {
		const { departures } = normalize({
			ITEMS: [
				item({ TRAIN_ID: 'A669', LINE: 'KEYSTONE', LINECODE: 'AM', LINEABBREVIATION: '' }),
				item({ TRAIN_ID: 'A57', LINE: 'Amtrak' }),
				item({ TRAIN_ID: '7861', LINE: 'Northeast Corrdr', LINECODE: 'NE' })
			]
		});
		expect(departures.map((d) => d.trainNumber)).toEqual(['7861']);
	});
});

describe('normalize (every fixture)', () => {
	const trainSchedules = readdirSync(FIXTURES).filter(
		(f) => f.endsWith('.json') && !f.includes('station-schedule')
	);
	for (const file of trainSchedules) {
		it(`produces valid departures from ${file}`, () => {
			const { station, departures } = normalize(load(file));
			expect(station).toBe('NY');
			for (const d of departures) {
				expect(d.trainNumber).not.toBe('');
				expect(d.destination).not.toBe('');
				expect(Number.isNaN(Date.parse(d.departsAt))).toBe(false);
				expect(d.lineColor).toMatch(/^#[0-9a-f]{6}$/i);
			}
		});
	}
});
