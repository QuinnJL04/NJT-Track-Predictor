import { lineCodeFor } from '@/lib/lines';
import { departureDate, nyMinuteOfDay, operatingDay } from '@/lib/time';
import type { KvStore } from './kv';
import {
	isScheduleDeparture,
	parseNjtDate,
	type NjtScheduleItem,
	type NjtStationSchedule
} from './njt-normalize';
import type { Db } from './observations';

// Turns the station schedule into track labels (migrations/002_track_labels.sql): the
// track each train actually left from. Pure apart from the injected Db and store.

/** A train counts as departed this long after its scheduled time. */
export const DEPARTED_AFTER_MS = 15 * 60_000;

export type LabelRow = {
	train_number: string;
	departure_date: string; // YYYY-MM-DD, New York
	line: string; // as received
	line_code: string;
	destination: string; // as received
	scheduled_departure: string;
	track: string;
	first_captured_at: string;
	captured_at: string;
};

export type LabelResult = { labeled: number; skippedNotDeparted: number; skippedNoTrack: number };

const COLUMNS = [
	['train_number', 'text'],
	['departure_date', 'date'],
	['line', 'text'],
	['line_code', 'text'],
	['destination', 'text'],
	['scheduled_departure', 'timestamptz'],
	['track', 'text'],
	['first_captured_at', 'timestamptz'],
	['captured_at', 'timestamptz']
] as const satisfies readonly (readonly [keyof LabelRow, string])[];

// A later capture overwrites the track (NJT can reassign) and captured_at, never
// first_captured_at. The WHERE skips captures older than what is stored.
const ON_CONFLICT = `
ON CONFLICT (train_number, departure_date) DO UPDATE SET
	line = EXCLUDED.line,
	line_code = EXCLUDED.line_code,
	destination = EXCLUDED.destination,
	scheduled_departure = EXCLUDED.scheduled_departure,
	track = EXCLUDED.track,
	captured_at = EXCLUDED.captured_at
WHERE EXCLUDED.captured_at >= l.captured_at`;

/**
 * Sorts timetable departures into labels and skips. A row is a label when its TRACK is
 * non-blank and it was scheduled more than 15 minutes before the capture (a track alone
 * doesn't mean the train has left: boarding trains have one too). Arrivals are ignored.
 */
export function labelRows(
	items: NjtScheduleItem[],
	capturedAt: number | string
): { rows: LabelRow[] } & Omit<LabelResult, 'labeled'> {
	const captured = new Date(capturedAt).toISOString();
	const cutoff = Date.parse(captured) - DEPARTED_AFTER_MS;
	const rows = new Map<string, LabelRow>();
	let skippedNotDeparted = 0;
	let skippedNoTrack = 0;

	for (const item of items) {
		if (!isScheduleDeparture(item)) continue;
		const track = item.TRACK?.trim();
		if (!track) {
			skippedNoTrack++;
			continue;
		}
		const scheduled = parseNjtDate(item.SCHED_DEP_DATE);
		if (!(scheduled < cutoff)) {
			skippedNotDeparted++;
			continue;
		}
		const row: LabelRow = {
			train_number: item.TRAIN_ID.trim(),
			departure_date: departureDate(scheduled),
			line: item.LINE ?? '',
			line_code: lineCodeFor(item.LINE ?? ''),
			destination: item.DESTINATION ?? '',
			scheduled_departure: new Date(scheduled).toISOString(),
			track,
			first_captured_at: captured,
			captured_at: captured
		};
		// Postgres rejects an upsert that hits the same key twice, so keep the last listing.
		rows.set(`${row.train_number}|${row.departure_date}`, row);
	}
	return { rows: [...rows.values()], skippedNotDeparted, skippedNoTrack };
}

/** Builds one multi-row upsert. Exported for tests. */
export function upsertLabelsQuery(rows: LabelRow[]): { text: string; params: unknown[] } {
	const params: unknown[] = [];
	const tuples = rows.map((row) => {
		const slots = COLUMNS.map(([name, type]) => {
			params.push(row[name]);
			return `$${params.length}::${type}`;
		});
		return `(${slots.join(', ')})`;
	});
	const text =
		`INSERT INTO track_labels AS l (${COLUMNS.map(([name]) => name).join(', ')})\n` +
		`VALUES\n\t${tuples.join(',\n\t')}${ON_CONFLICT}`;
	return { text, params };
}

/** Upserts the departed, track-bearing rows of a station schedule in one query. */
export async function logLabels(
	db: Db,
	items: NjtScheduleItem[],
	capturedAt: number | string
): Promise<LabelResult> {
	const { rows, ...skipped } = labelRows(items, capturedAt);
	if (rows.length) {
		const { text, params } = upsertLabelsQuery(rows);
		await db.query(text, params);
	}
	return { labeled: rows.length, ...skipped };
}

/**
 * Nightly run slots, New York wall time, as [start, end) minutes of the day. GitHub's
 * scheduler can run hours late, so the slots are wide: any run that lands in one counts.
 * - evening, 21:00–23:59: gets the day up to about 15 minutes before the run.
 * - late, 00:00–02:59: gets the last trains, if the response hasn't rolled over yet.
 * Both end before 03:00, so they share one operating day (and its 2 label calls). The
 * split at midnight keeps each calendar date to one label call from each night, which
 * with the board's 2 stays within the absolute cap of 4 per calendar date.
 */
export const LABEL_SLOTS = {
	evening: [[21 * 60, 24 * 60]],
	late: [[0, 3 * 60]]
} as const satisfies Record<string, readonly (readonly [number, number])[]>;

export type LabelSlot = keyof typeof LABEL_SLOTS;

/** The slot `ms` falls in, New York time, if any. */
export function labelSlot(ms: number): LabelSlot | undefined {
	const minute = nyMinuteOfDay(ms);
	for (const [name, ranges] of Object.entries(LABEL_SLOTS)) {
		if (ranges.some(([start, end]) => minute >= start && minute < end)) return name as LabelSlot;
	}
	return undefined;
}

export type LabelRun =
	({ ran: true; capturedAt: string } & LabelResult) | { ran: false; skipped: string };

/**
 * One nightly label run. Outside the slots it does nothing; inside, only the first run per
 * slot and operating day goes ahead (the workflow tries every 15 minutes, so many calls
 * land in each slot). `force` skips both checks, never the call budget, which
 * `getSchedule` enforces.
 */
export async function runLabels({
	db,
	store,
	getSchedule,
	now = Date.now(),
	force = false
}: {
	db: Db;
	store: KvStore;
	getSchedule: () => Promise<NjtStationSchedule>;
	now?: number;
	force?: boolean;
}): Promise<LabelRun> {
	let claim: string | undefined;
	if (!force) {
		const slot = labelSlot(now);
		if (!slot) return { ran: false, skipped: 'outside the nightly label slots' };
		claim = `njt:labels:run:${operatingDay(now)}:${slot}`;
		if (!(await store.setIfAbsent(claim, now, 8 * 60 * 60_000))) {
			return { ran: false, skipped: `already ran in the ${slot} slot` };
		}
	}
	try {
		const info = await getSchedule();
		const result = await logLabels(db, info.ITEMS ?? [], now);
		return { ran: true, capturedAt: new Date(now).toISOString(), ...result };
	} catch (err) {
		// Let the other cron line for this target try again.
		if (claim) await store.del(claim);
		throw err;
	}
}
