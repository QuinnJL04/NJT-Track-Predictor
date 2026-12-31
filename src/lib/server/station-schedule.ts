import type { BoardSnapshot } from '@/lib/types';
import { nyDate, operatingDay } from '@/lib/time';
import type { KvStore } from './kv';

// getStationSchedule returns the whole day's timetable, but NJT allows only 5 calls a day.
// The board and the label pipeline each get 2 attempts per operating day, and every request
// counts toward an absolute cap of 4 per calendar date, leaving one for manual captures.

const HOUR_MS = 60 * 60 * 1000;
const COUNTER_TTL_MS = 48 * HOUR_MS;

export type SchedulePurpose = 'board' | 'labels';

/** Attempts allowed per purpose and operating day. */
export const PURPOSE_CAPS: Record<SchedulePurpose, number> = { board: 2, labels: 2 };
/** getStationSchedule requests allowed per operating day, token retries included. */
export const ABSOLUTE_CAP = 4;

export const SCHEDULE_TTL_MS = 30 * HOUR_MS;
export const BOARD_LOCK_TTL_MS = 2 * HOUR_MS;

export const scheduleKey = (day: string) => `njt:station-schedule:${day}`;
export const callsKey = (day: string) => `njt:station-schedule:calls:${day}`;
export const attemptsKey = (day: string, purpose: SchedulePurpose) =>
	`njt:station-schedule:calls:${day}:${purpose}`;
export const BOARD_LOCK_KEY = 'njt:station-schedule:board-lock';

export class ScheduleRefusedError extends Error {}

type Clock = { now?: () => number };

/**
 * Guards getStationSchedule. `attempt(purpose)` runs once per call and enforces the
 * purpose's share; `request()` runs before every HTTP request and enforces the absolute
 * cap. Refused calls are counted too. With an in-memory store in production the counts
 * would be per instance, so every call is refused there, unless the operator declares the
 * server the only instance with `SINGLE_INSTANCE=1` (the local collector, spec §4.2).
 */
export function scheduleBudget(
	store: KvStore,
	{
		now = Date.now,
		production = process.env.NODE_ENV === 'production',
		singleInstance = process.env.SINGLE_INSTANCE === '1'
	}: Clock & { production?: boolean; singleInstance?: boolean } = {}
) {
	return {
		async attempt(purpose: SchedulePurpose): Promise<void> {
			if (production && !store.shared && !singleInstance) {
				throw new ScheduleRefusedError(
					'getStationSchedule refused: no shared KV store to enforce the daily limit'
				);
			}
			const day = operatingDay(now());
			const n = await store.incr(attemptsKey(day, purpose), COUNTER_TTL_MS);
			if (n > PURPOSE_CAPS[purpose]) {
				throw new ScheduleRefusedError(
					`getStationSchedule refused: ${purpose} used its ${PURPOSE_CAPS[purpose]} attempts for ${day}`
				);
			}
		},
		async request(): Promise<void> {
			// NJT's limit most likely resets at midnight, so the absolute cap counts by
			// calendar date while the per-purpose shares follow the operating day.
			const day = nyDate(now());
			const n = await store.incr(callsKey(day), COUNTER_TTL_MS);
			if (n > ABSOLUTE_CAP) {
				throw new ScheduleRefusedError(
					`getStationSchedule refused: ${ABSOLUTE_CAP} requests already made for ${day}`
				);
			}
		}
	};
}

/**
 * The operating day's timetable for the board, fetched at most once per lock period across
 * instances. Returns undefined when there is none (not fetched yet, refused or failed); the
 * board then shows the live feed alone. Never throws.
 */
export function boardSchedule(
	store: KvStore,
	fetchDay: () => Promise<BoardSnapshot>,
	{ now = Date.now }: Clock = {}
) {
	let local: { day: string; board: BoardSnapshot } | undefined;

	return {
		async get(): Promise<BoardSnapshot | undefined> {
			const day = operatingDay(now());
			if (local?.day === day) return local.board;
			try {
				const stored = await store.get<BoardSnapshot>(scheduleKey(day));
				if (stored) {
					local = { day, board: stored };
					return stored;
				}
				// The lock is left to expire, so attempts are at least 2 h apart.
				if (!(await store.setIfAbsent(BOARD_LOCK_KEY, now(), BOARD_LOCK_TTL_MS))) return;
				const board = await fetchDay();
				await store.set(scheduleKey(day), board, SCHEDULE_TTL_MS);
				local = { day, board };
				return board;
			} catch (err) {
				console.error('station schedule unavailable; showing the live feed only', err);
				return undefined;
			}
		}
	};
}
