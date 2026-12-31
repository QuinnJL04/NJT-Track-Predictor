import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isHoliday } from '@/lib/holidays';
import committedModel from './model.json';
import {
	PREDICTION_MODEL,
	featuresFor,
	isTrained,
	levelKeys,
	modelName,
	predictTrack,
	predictTrackWith,
	predictWithModel,
	type ModelFile,
	type ModelInput,
	type TrackModel,
	type TrackProbability
} from './model';
import { predictTrack as stubPredictTrack } from './stub';

// The shared fixtures are written by the Python package (python -m penntrack_model fixtures)
// from synthetic data. They are read from disk, never imported, so they stay out of the app.
const FIXTURES = join(import.meta.dirname, '../../../tests/fixtures/model');
const load = <T>(dir: string, name: string) =>
	JSON.parse(readFileSync(join(dir, name), 'utf8')) as T;

type GoldenCase = { input: ModelInput; expected: TrackProbability[] };
type KeyCase = {
	input: ModelInput;
	expected: {
		lineCode: string;
		dest: string;
		hour: number;
		hourblock: number;
		daytype: string;
		operatingDay: string;
		departureDate: string;
		holiday: boolean;
	};
};

const fixtureModel = load<TrackModel>(FIXTURES, 'model.json');
const MAX_MODEL_BYTES = 500_000; // "under 500 KB", as the exporter counts it

const departure = (over: Partial<ModelInput> = {}) => ({
	id: 'x',
	trainNumber: '6933',
	line: 'Morristown Line',
	lineCode: 'ME',
	lineColor: '#00953B',
	destination: 'Dover -SEC',
	departsAt: '2026-12-05T22:11:00.000Z',
	status: 'on_time' as const,
	source: 'live' as const,
	...over
});

describe('golden parity with the Python model', () => {
	const golden = load<GoldenCase[]>(FIXTURES, 'golden.json');

	it('has the 50 sampled departures', () => {
		expect(golden).toHaveLength(50);
	});

	it.each(golden.map((c) => [c.input.trainNumber, c.input.departsAt, c] as const))(
		'train %s at %s gives exactly the same top 3',
		(_train, _at, c) => {
			expect(predictWithModel(fixtureModel, c.input)).toEqual(c.expected);
		}
	);
});

describe('features match the shared key vectors', () => {
	const cases = load<KeyCase[]>(FIXTURES, 'keys.json');

	it('covers every case', () => {
		expect(cases).toHaveLength(59);
	});

	it.each(cases.map((c, i) => [i, c.input.line, c.input.departsAt, c] as const))(
		'case %i (%s, %s)',
		(_i, _line, _at, c) => {
			const f = featuresFor(c.input);
			expect({
				lineCode: f.line,
				dest: f.dest,
				hour: f.hour,
				hourblock: f.hourblock,
				daytype: f.daytype,
				operatingDay: f.operatingDay,
				departureDate: f.departureDate,
				holiday: isHoliday(f.operatingDay)
			}).toEqual(c.expected);
		}
	);
});

describe('levelKeys', () => {
	it('builds the spec’s example keys, most specific first', () => {
		expect(levelKeys(featuresFor(departure()))).toEqual([
			['train|daytype', '6933|saturday'],
			['train', '6933'],
			['line|dest|hour|daytype', 'ME|dover|17|saturday'],
			['line|hourblock', 'ME|5'],
			['line', 'ME'],
			['global', '']
		]);
	});

	it('writes the hour without a leading zero', () => {
		// 7:30 AM EST on a Monday.
		const keys = levelKeys(featuresFor(departure({ departsAt: '2026-12-07T12:30:00.000Z' })));
		expect(keys[2][1]).toBe('ME|dover|7|weekday');
	});
});

describe('predictWithModel', () => {
	const tiny = (over: Partial<TrackModel['counts']>, tracks = ['1', '2']): TrackModel => ({
		...fixtureModel,
		tracks,
		counts: {
			'train|daytype': {},
			train: {},
			'line|dest|hour|daytype': {},
			'line|hourblock': {},
			line: {},
			global: {},
			...over
		}
	});

	it('blends the line level into the smoothed global level', () => {
		// p6 = (3+1)/(4+2) = 2/3 and (1+1)/6 = 1/3; the line has seen track 2 twice:
		// p5(1) = (0 + 3·2/3) / (2+3) = 0.4, p5(2) = (2 + 3·1/3) / 5 = 0.6.
		const model = tiny({ global: { '': { '1': 3, '2': 1 } }, line: { ME: { '2': 2 } } });
		expect(predictWithModel(model, departure())).toEqual([
			{ track: '2', p: 0.6 },
			{ track: '1', p: 0.4 }
		]);
	});

	it('skips levels that have never seen the key', () => {
		const model = tiny({ global: { '': { '1': 3, '2': 1 } }, line: { NE: { '2': 50 } } });
		expect(predictWithModel(model, departure())).toEqual([
			{ track: '1', p: 0.66 },
			{ track: '2', p: 0.33 }
		]);
	});

	it('breaks ties by track order: numbers first, by value', () => {
		const model = tiny({}, ['1', '2', '10', 'A']);
		expect(predictWithModel(model, departure()).map((t) => t.track)).toEqual(['1', '2', '10']);
	});

	it('gives an unknown train a full top 3 from the broader levels', () => {
		const result = predictWithModel(fixtureModel, departure({ trainNumber: '99999' }));
		expect(result).toHaveLength(3);
		expect(result.reduce((sum, t) => sum + t.p, 0)).toBeLessThanOrEqual(1);
	});
});

describe('recency-weighted counts (backoff-v2)', () => {
	const all = Object.values(fixtureModel.counts).flatMap((table) =>
		Object.values(table).flatMap((tracks) => Object.values(tracks))
	);

	it('the fixture is a decayed model with fractional counts, 4 decimals at most', () => {
		expect(fixtureModel.model).toBe('backoff-v2');
		expect(fixtureModel.params).toEqual({ alpha: 3, halfLifeDays: 28 });
		expect(fixtureModel.data.referenceDate).toBe(fixtureModel.data.to);
		expect(all.some((c) => !Number.isInteger(c))).toBe(true);
		for (const c of all) {
			expect(c).toBeGreaterThan(0);
			expect(Math.round(c * 1e4) / 1e4).toBe(c);
		}
	});

	it('blends fractional counts with the same formula', () => {
		const model: TrackModel = {
			...fixtureModel,
			tracks: ['1', '2'],
			counts: {
				'train|daytype': {},
				train: {},
				'line|dest|hour|daytype': {},
				'line|hourblock': {},
				line: { ME: { '2': 1.5 } },
				global: { '': { '1': 2.25, '2': 0.75 } }
			}
		};
		// p6 = (2.25+1)/(3+2) = 0.65 and (0.75+1)/5 = 0.35;
		// p5(1) = (0 + 3·0.65)/(1.5+3) = 0.4333…, p5(2) = (1.5 + 3·0.35)/4.5 = 0.5666…
		expect(predictWithModel(model, departure())).toEqual([
			{ track: '2', p: 0.56 },
			{ track: '1', p: 0.43 }
		]);
	});

	it('still reads a backoff-v1 file: whole counts, no half-life, no reference date', () => {
		const v1 = {
			schema: 1,
			model: 'backoff-v1',
			trainedAt: '2026-12-20T03:00:00Z',
			data: { from: '2026-12-06', to: '2026-12-19', labels: 4, operatingDays: 2 },
			params: { alpha: 3 },
			tracks: ['1', '2'],
			counts: {
				'train|daytype': {},
				train: {},
				'line|dest|hour|daytype': {},
				'line|hourblock': {},
				line: { ME: { '2': 2 } },
				global: { '': { '1': 3, '2': 1 } }
			},
			metrics: { top1: 0.6, top3: 0.9, logLoss: 1.2, baselineTop1: 0.4, calibrated: null }
		} as const;
		const file = JSON.parse(JSON.stringify(v1)) as ModelFile;
		expect(isTrained(file)).toBe(true);
		expect(modelName(file)).toBe('backoff-v1@2026-12-20T03:00:00Z');
		const d = departure();
		expect(predictTrackWith(file, d)).toEqual({
			kind: 'predicted',
			tracks: [
				{ track: '2', p: 0.6 },
				{ track: '1', p: 0.4 }
			]
		});
	});
});

describe('predictTrackWith', () => {
	it('falls back to the stub for the placeholder', () => {
		for (const trainNumber of ['3843', '6933', '7861']) {
			const d = departure({ trainNumber });
			expect(predictTrackWith({ schema: 0 }, d)).toEqual(stubPredictTrack(d));
		}
	});

	it('uses the model when the file is trained', () => {
		const d = departure();
		expect(predictTrackWith(fixtureModel, d)).toEqual({
			kind: 'predicted',
			tracks: predictWithModel(fixtureModel, d)
		});
	});

	it('falls back to the stub if a model has no tracks', () => {
		const d = departure();
		expect(predictTrackWith({ ...fixtureModel, tracks: [] }, d)).toEqual(stubPredictTrack(d));
	});
});

describe('modelName', () => {
	it('is "<model>@<trainedAt>" for a trained model and "stub" otherwise', () => {
		expect(modelName(fixtureModel)).toBe('backoff-v2@2026-11-30T08:00:00Z');
		expect(modelName({ schema: 0 })).toBe('stub');
	});
});

describe('model.json size', () => {
	it('keeps the fixture and the committed model under 500 KB', () => {
		expect(statSync(join(FIXTURES, 'model.json')).size).toBeLessThan(MAX_MODEL_BYTES);
		expect(statSync(join(import.meta.dirname, 'model.json')).size).toBeLessThan(MAX_MODEL_BYTES);
	});
});

describe('the committed model', () => {
	const committed = committedModel as ModelFile;

	it('names itself in PREDICTION_MODEL', () => {
		expect(PREDICTION_MODEL).toBe(modelName(committed));
	});

	it.runIf(!isTrained(committed))('is the placeholder, so predictTrack is the stub', () => {
		const d = departure();
		expect(PREDICTION_MODEL).toBe('stub');
		expect(predictTrack(d)).toEqual(stubPredictTrack(d));
	});

	// A retrain PR commits model.json and golden.json together; this checks they agree.
	it.runIf(isTrained(committed))('matches its own golden.json exactly', () => {
		const golden = load<GoldenCase[]>(import.meta.dirname, 'golden.json');
		expect(golden.length).toBeGreaterThan(0);
		for (const c of golden) {
			expect(predictWithModel(committed as TrackModel, c.input)).toEqual(c.expected);
			expect(predictTrack({ ...departure(), ...c.input })).toEqual({
				kind: 'predicted',
				tracks: c.expected
			});
		}
	});
});
