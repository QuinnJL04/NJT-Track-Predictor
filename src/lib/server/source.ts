import {
	DATA_SOURCE,
	KV_REST_API_TOKEN,
	KV_REST_API_URL,
	UPSTASH_REDIS_REST_TOKEN,
	UPSTASH_REDIS_REST_URL
} from '@/lib/server/env';
import type { BoardSnapshot } from '@/lib/types';
import { MockBoard } from '@/lib/data/mock';
import { memoryStore, upstashStore, type KvStore } from './kv';
import { normalize, normalizeStationSchedule, type LiveBoard } from './njt-normalize';
import { sharedCached } from './shared';
import { boardSchedule } from './station-schedule';

export interface BoardSource {
	getBoard(): Promise<BoardSnapshot>;
}

/**
 * Shares one upstream fetch per `ttlMs` across every caller in this server instance,
 * and collapses concurrent misses into a single in-flight request.
 */
export function cached(source: BoardSource, ttlMs: number): BoardSource {
	let value: BoardSnapshot | undefined;
	let fetchedAt = 0;
	let inflight: Promise<BoardSnapshot> | undefined;

	return {
		getBoard() {
			if (value && Date.now() - fetchedAt < ttlMs) return Promise.resolve(value);
			inflight ??= source
				.getBoard()
				.then((v) => {
					value = v;
					fetchedAt = Date.now();
					return v;
				})
				.catch((err) => {
					// Serve the last good board rather than failing every client at once.
					if (value) return value;
					throw err;
				})
				.finally(() => (inflight = undefined));
			return inflight;
		}
	};
}

function mockSource(): BoardSource {
	const board = new MockBoard();
	return {
		async getBoard() {
			board.tick();
			return board.snapshot();
		}
	};
}

/**
 * The board: every live departure, plus timetable departures after the live feed's reach
 * (`liveUntil`) that aren't already listed. Timetable rows inside the live window are
 * dropped, so a train that left the live feed (cancelled, say) doesn't come back. Timetable
 * rows take the live feed's color for their line when it has one.
 */
export function mergeBoard(live: LiveBoard, schedule?: BoardSnapshot): BoardSnapshot {
	const { liveUntil, ...board } = live;
	if (!schedule) return board;

	const after = Date.parse(liveUntil ?? board.fetchedAt);
	const listed = new Set(board.departures.map((d) => d.id));
	const colors = new Map(board.departures.map((d) => [d.lineCode, d.lineColor]));
	const extra = schedule.departures
		.filter((d) => Date.parse(d.departsAt) > after && !listed.has(d.id))
		.map((d) => ({ ...d, lineColor: colors.get(d.lineCode) ?? d.lineColor }));

	return { ...board, departures: [...board.departures, ...extra] };
}

let store: KvStore | undefined;

/** The shared key-value store: Upstash when configured, else this instance's memory. */
export function getStore(): KvStore {
	if (store) return store;
	const url = UPSTASH_REDIS_REST_URL ?? KV_REST_API_URL;
	const token = UPSTASH_REDIS_REST_TOKEN ?? KV_REST_API_TOKEN;
	// Memory is fine for dev and a single server. On Vercel each instance would keep its own
	// token, board and call count, so cold starts spend tokens and scale-out multiplies calls.
	store = url && token ? upstashStore(url, token) : memoryStore();
	return store;
}

async function createSource(): Promise<BoardSource> {
	if (DATA_SOURCE === 'njt') {
		const { njtClient } = await import('./njt');
		const kv = getStore();
		const client = njtClient(kv);
		const timetable = boardSchedule(kv, async () =>
			normalizeStationSchedule(await client.getStationSchedule('board'))
		);
		const merged: BoardSource = {
			async getBoard() {
				const live = normalize(await client.getTrainSchedule());
				return mergeBoard(live, await timetable.get());
			}
		};
		// 20 s here + 15 s at the CDN + a 15 s poll keeps the oldest board on screen
		// under NJT's 1-minute "may not be real time" line in normal operation.
		return sharedCached(merged, kv, { ttlMs: 20_000, key: 'njt:board' });
	}
	return cached(mockSource(), 15_000);
}

let source: Promise<BoardSource> | undefined;

export async function getBoard(): Promise<BoardSnapshot> {
	source ??= createSource();
	return (await source).getBoard();
}
