import 'server-only';
import type { Departure, TrackInfo } from '@/lib/types';
import { destKey, lineCodeFor } from '@/lib/lines';
import { dayType, departureDate, nyHour, operatingDay } from '@/lib/time';
import { predictTrack as stubPredictTrack } from './stub';
import committedModel from './model.json';

// The trained track model (docs/archive/real-data-and-model.md §4.4, §4.5). The Python package in
// model/ learns it and writes model.json; this file does the prediction steps exactly as Python
// does, in the same arithmetic order, so both give the same numbers (golden.json checks it).
//
// model.json is committed as the placeholder { "schema": 0 } until the first retrain, and
// predictTrack() falls back to the stub while it is. `server-only` keeps the file (which
// holds per-train counts) out of the browser bundle.

/** The six levels, most specific first. Their names are the keys of `counts` in model.json. */
export const LEVELS = [
	'train|daytype',
	'train',
	'line|dest|hour|daytype',
	'line|hourblock',
	'line',
	'global'
] as const;

export type Level = (typeof LEVELS)[number];

/**
 * A trained model.json (schema 1). "backoff-v2" counts are recency-weighted (each label adds
 * 0.5 ** (age in days / halfLifeDays), rounded to 4 decimals); "backoff-v1" counts are whole
 * numbers and have no half-life or reference date. Prediction reads both the same way.
 */
export type TrackModel = {
	schema: 1;
	model: string; // e.g. "backoff-v2"
	trainedAt: string; // e.g. "2026-12-20T03:00:00Z"
	data: {
		from: string;
		to: string;
		labels: number;
		operatingDays: number;
		referenceDate?: string; // backoff-v2: the day whose labels count 1
	};
	params: { alpha: number; halfLifeDays?: number }; // halfLifeDays: backoff-v2; 0 = no decay
	tracks: string[]; // numeric tracks first, in numeric order, then the rest
	counts: Record<Level, Record<string, Record<string, number>>>; // level → key → track → count (may be fractional)
	metrics: Record<string, number | null>;
};

/** What model.json can hold: a trained model, or the placeholder { "schema": 0 }. */
export type ModelFile = TrackModel | { schema: number };

export type TrackProbability = { track: string; p: number };

/** The departure fields the model reads. */
export type ModelInput = Pick<Departure, 'trainNumber' | 'line' | 'destination' | 'departsAt'>;

/** Everything the model looks at for one departure (docs/archive/real-data-and-model.md §4.4). */
export type Features = {
	train: string;
	line: string; // line code, §3.2
	dest: string; // destination key, §3.3
	hour: number; // New York hour of the scheduled departure, 0–23
	hourblock: number; // hour // 3
	daytype: 'weekday' | 'saturday' | 'sunday'; // of the operating day, §3.1
	operatingDay: string;
	departureDate: string;
};

export function isTrained(file: ModelFile): file is TrackModel {
	return file.schema === 1;
}

export function featuresFor(d: ModelInput): Features {
	const day = operatingDay(d.departsAt);
	const hour = nyHour(d.departsAt);
	return {
		train: d.trainNumber.trim(),
		line: lineCodeFor(d.line),
		dest: destKey(d.destination),
		hour,
		hourblock: Math.floor(hour / 3),
		daytype: dayType(day),
		operatingDay: day,
		departureDate: departureDate(d.departsAt)
	};
}

/** The key at each level, most specific first. Parts join with "|"; the hour is unpadded. */
export function levelKeys(f: Features): [Level, string][] {
	return [
		['train|daytype', `${f.train}|${f.daytype}`],
		['train', f.train],
		['line|dest|hour|daytype', `${f.line}|${f.dest}|${f.hour}|${f.daytype}`],
		['line|hourblock', `${f.line}|${f.hourblock}`],
		['line', f.line],
		['global', '']
	];
}

const NUMERIC_TRACK = /^[0-9]+$/;

/** Numeric tracks first, by number (ties by text), then the rest in plain text order. */
export function compareTracks(a: string, b: string): number {
	const aNumeric = NUMERIC_TRACK.test(a);
	const bNumeric = NUMERIC_TRACK.test(b);
	if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
	if (aNumeric && Number(a) !== Number(b)) return Number(a) - Number(b);
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Round down to 2 decimals. The 1e-9 keeps 0.29 (stored as 0.28999…) from showing as 0.28. */
export const floorProbability = (p: number) => Math.floor(p * 100 + 1e-9) / 100;

/**
 * Sum of every count under one key: n_k in the spec. Added in `tracks` order, as Python does:
 * with fractional counts the order of the additions can change the last bit.
 */
const total = (tracks: string[], counts: Record<string, number>) =>
	tracks.reduce((sum, t) => sum + (counts[t] ?? 0), 0);

/**
 * p1(t) for every track, in the order of `model.tracks` (docs/archive/real-data-and-model.md §4.4
 * steps 1–3).
 *
 * Step 2, the global level with add-one smoothing: p6(t) = (c6(t) + 1) / (n6 + |T|).
 * Step 3, for levels 5 down to 1 that have seen their key (n_k > 0):
 *   p_k(t) = (c_k(t) + α · p_{k+1}(t)) / (n_k + α); a level with n_k = 0 is skipped.
 */
export function probabilities(model: TrackModel, f: Features): number[] {
	const { tracks } = model;
	const alpha = model.params.alpha;
	const keys = levelKeys(f);

	const [globalLevel, globalKey] = keys[5];
	const globalCounts = model.counts[globalLevel][globalKey] ?? {};
	const globalTotal = total(tracks, globalCounts);
	let p = tracks.map((t) => ((globalCounts[t] ?? 0) + 1) / (globalTotal + tracks.length));

	for (const [level, key] of keys.slice(0, 5).reverse()) {
		const counts = model.counts[level]?.[key] ?? {};
		const n = total(tracks, counts);
		if (n > 0) {
			p = tracks.map((t, i) => ((counts[t] ?? 0) + alpha * p[i]) / (n + alpha));
		}
	}
	return p;
}

/**
 * The top 3 tracks for a departure (docs/archive/real-data-and-model.md §4.4 steps 4–5): sorted by
 * the unrounded p, ties by track order, then p floored to 2 decimals. The model is passed in so
 * tests can use any model file.
 */
export function predictWithModel(model: TrackModel, d: ModelInput): TrackProbability[] {
	const p = probabilities(model, featuresFor(d));
	return model.tracks
		.map((track, i) => ({ track, p: p[i] }))
		.sort((a, b) => (a.p !== b.p ? b.p - a.p : compareTracks(a.track, b.track)))
		.slice(0, 3)
		.map(({ track, p }) => ({ track, p: floorProbability(p) }));
}

/** predictTrack() for a given model file: the model when trained, otherwise the stub. */
export function predictTrackWith(file: ModelFile, d: Omit<Departure, 'track'>): TrackInfo {
	if (!isTrained(file)) return stubPredictTrack(d);
	const tracks = predictWithModel(file, d);
	return tracks.length > 0 ? { kind: 'predicted', tracks } : stubPredictTrack(d);
}

/** How a prediction is labelled in track_observations: "<model>@<trainedAt>" or "stub". */
export function modelName(file: ModelFile): string {
	return isTrained(file) ? `${file.model}@${file.trainedAt}` : 'stub';
}

const MODEL = committedModel as ModelFile;

/** The predictor the app records with each prediction. */
export const PREDICTION_MODEL = modelName(MODEL);

/** The app's track prediction for a departure with no posted track. */
export function predictTrack(d: Omit<Departure, 'track'>): TrackInfo {
	return predictTrackWith(MODEL, d);
}
