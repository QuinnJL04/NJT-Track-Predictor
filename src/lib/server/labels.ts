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

/** Nightly run targets, New York wall time, and how far off a run may be. */
export const LABEL_TARGETS = { '23:20': 23 * 60 + 20, '01:50': 1 * 60 + 50 } as const;
export const LABEL_WINDOW_MIN = 40;

/** The target `ms` is within ±40 minutes of in New York time, if any. */
export function labelTarget(ms: number): keyof typeof LABEL_TARGETS | undefined {
	const minute = nyMinuteOfDay(ms);
	for (const [name, target] of Object.entries(LABEL_TARGETS)) {
		const off = Math.abs(minute - target);
		if (Math.min(off, 24 * 60 - off) <= LABEL_WINDOW_MIN) {
			return name as keyof typeof LABEL_TARGETS;
		}
	}
	return undefined;
}

export type LabelRun =
	({ ran: true; capturedAt: string } & LabelResult) | { ran: false; skipped: string };

/**
 * One nightly label run. Outside the ±40 min windows it does nothing; inside, only the
 * first run per target and operating day goes ahead (the UTC cron lines for both DST
 * offsets, and late GitHub runs, can land in the same window). `force` skips both checks,
 * never the call budget, which `getSchedule` enforces.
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
		const target = labelTarget(now);
		if (!target) return { ran: false, skipped: 'outside the nightly label windows' };
		claim = `njt:labels:run:${operatingDay(now)}:${target}`;
		if (!(await store.setIfAbsent(claim, now, 6 * 60 * 60_000))) {
			return { ran: false, skipped: `already ran for the ${target} target` };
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
