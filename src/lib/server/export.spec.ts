import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Departure } from '@/lib/types';
import { PREDICTION_MODEL } from '@/lib/predict/model';
import {
	csvCell,
	exportCsv,
	LABEL_COLUMNS,
	OBSERVATION_COLUMNS,
	toCsv
} from '../../../scripts/export-lib.mjs';
import { logLabels } from './labels';
import { logSnapshot, type Db } from './observations';

const ROOT = join(import.meta.dirname, '../../..');
const migration = (name: string) => readFileSync(join(ROOT, 'migrations', name), 'utf8');

describe('csvCell (RFC 4180)', () => {
	it('quotes only fields with a comma, quote or line break, doubling quotes', () => {
		expect(csvCell('Trenton')).toBe('Trenton');
		expect(csvCell('Bay Head, NJ')).toBe('"Bay Head, NJ"');
		expect(csvCell('say "hi"')).toBe('"say ""hi"""');
		expect(csvCell('a\nb')).toBe('"a\nb"');
		expect(csvCell('a\rb')).toBe('"a\rb"');
		expect(csvCell(null)).toBe('');
		expect(csvCell(undefined)).toBe('');
		expect(csvCell(0)).toBe('0');
	});

	it('writes a header row and takes values by column name', () => {
		expect(toCsv(['a', 'b'], [{ b: 2, a: 'x,y' }])).toBe('a,b\n"x,y",2\n');
		expect(toCsv(['a', 'b'], [])).toBe('a,b\n');
	});
});

describe('exportCsv (in-memory Postgres)', () => {
	let pg: PGlite;
	let files: Awaited<ReturnType<typeof exportCsv>>;
	const lines = (name: 'labels.csv' | 'observations.csv') => files[name].csv.trimEnd().split('\n');

	beforeAll(async () => {
		pg = new PGlite();
		await pg.exec(migration('001_track_observations.sql'));
		await pg.exec(migration('002_track_labels.sql'));
		const db: Db = { query: async (text, params) => (await pg.query(text, params)).rows };

		await logLabels(
			db,
			[
				{
					SCHED_DEP_DATE: '05-Dec-2026 04:14:00 PM',
					DESTINATION: 'Trenton -SEC &#9992',
					TRACK: '4',
					LINE: 'Northeast Corridor Line',
					TRAIN_ID: '7857',
					DIRECTION: 'Westbound',
					STOP_CODE: 'LV'
				},
				{
					SCHED_DEP_DATE: '05-Dec-2026 04:07:00 PM',
					DESTINATION: 'Bay Head, "BH" ✈',
					TRACK: '9',
					LINE: 'North Jersey Coast Line',
					TRAIN_ID: '7257',
					DIRECTION: 'Westbound',
					STOP_CODE: 'LV'
				}
			],
			'2026-12-05T22:14:00.123Z'
		);

		const departure: Departure = {
			id: '7863-20261205',
			trainNumber: '7863',
			line: 'Northeast Corrdr',
			lineCode: 'NE',
			lineColor: '#F7505E',
			destination: 'Trenton ✈',
			departsAt: '2026-12-05T22:58:00.000Z',
			status: 'on_time',
			track: { kind: 'predicted', tracks: [{ track: '3', p: 0.6 }] },
			source: 'live'
		};
		await logSnapshot(db, {
			station: 'NY',
			fetchedAt: '2026-12-05T22:11:00.000Z',
			departures: [departure]
		});

		files = await exportCsv(async (text: string) => (await pg.query(text)).rows);
	});

	it('writes labels.csv with the contract header', () => {
		expect(lines('labels.csv')[0]).toBe(
			'train_number,departure_date,line,line_code,destination,scheduled_departure,track,first_captured_at,captured_at'
		);
		expect(LABEL_COLUMNS.join(',')).toBe(lines('labels.csv')[0]);
		expect(files['labels.csv'].rows).toBe(2);
	});

	it('orders labels by date and time, quotes per RFC 4180, keeps UTF-8 and raw text', () => {
		expect(lines('labels.csv').slice(1)).toEqual([
			'7257,2026-12-05,North Jersey Coast Line,NC,"Bay Head, ""BH"" ✈",2026-12-05T21:07:00Z,9,2026-12-05T22:14:00Z,2026-12-05T22:14:00Z',
			'7857,2026-12-05,Northeast Corridor Line,NE,Trenton -SEC &#9992,2026-12-05T21:14:00Z,4,2026-12-05T22:14:00Z,2026-12-05T22:14:00Z'
		]);
	});

	it('writes observations.csv with the table’s columns in table order', async () => {
		const { rows } = await pg.query<{ column_name: string }>(
			`SELECT column_name FROM information_schema.columns
			WHERE table_name = 'track_observations' ORDER BY ordinal_position`
		);
		expect(OBSERVATION_COLUMNS).toEqual(rows.map((r) => r.column_name));
		expect(lines('observations.csv')[0]).toBe(OBSERVATION_COLUMNS.join(','));
	});

	it('writes first_prediction as JSON text, timestamps in UTC with Z, NULL as empty', () => {
		const [, row] = lines('observations.csv');
		expect(row).toBe(
			'7863,2026-12-05,Northeast Corrdr,#F7505E,Trenton ✈,2026-12-05T22:58:00Z,' +
				`2026-12-05T22:11:00Z,2026-12-05T22:11:00Z,"[{""p"": 0.6, ""track"": ""3""}]",${PREDICTION_MODEL},` +
				',,,on_time,'
		);
	});

	it('ends every file with a newline', () => {
		expect(files['labels.csv'].csv.endsWith('\n')).toBe(true);
		expect(files['observations.csv'].csv.endsWith('\n')).toBe(true);
	});
});
