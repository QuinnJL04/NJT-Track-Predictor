import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot } from '@/lib/types';
import { memoryStore, type KvStore } from './kv';
import {
	BOARD_LOCK_KEY,
	ScheduleRefusedError,
	boardSchedule,
	callsKey,
	scheduleBudget,
	scheduleKey
} from './station-schedule';

const HOUR = 60 * 60 * 1000;
let t: number;
const now = () => t;

/** A KvStore that says it's shared (stands in for Redis), over one memory store. */
const sharedMemory = (): KvStore => Object.assign(memoryStore(now), { shared: true });

beforeEach(() => {
	t = Date.parse('2026-12-05T15:00:00Z'); // 10 AM Saturday in New York
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('scheduleBudget', () => {
	let store: KvStore;
	let budget: ReturnType<typeof scheduleBudget>;

	beforeEach(() => {
		store = sharedMemory();
		budget = scheduleBudget(store, { now, production: true });
	});

	/** One call: an attempt plus `requests` HTTP requests (2 with a token retry). */
	const call = async (purpose: 'board' | 'labels', requests = 1) => {
		await budget.attempt(purpose);
		for (let i = 0; i < requests; i++) await budget.request();
	};

	it('allows each purpose 2 attempts per operating day', async () => {
		await call('board');
		await call('board');
		await expect(budget.attempt('board')).rejects.toBeInstanceOf(ScheduleRefusedError);
		await call('labels');
		await call('labels');
		await expect(budget.attempt('labels')).rejects.toBeInstanceOf(ScheduleRefusedError);
	});

	it('counts attempts even when they are refused', async () => {
		await call('board');
		await call('board');
		await expect(budget.attempt('board')).rejects.toThrow('board used its 2 attempts');
		expect(await store.get('njt:station-schedule:calls:2026-12-05:board')).toBe(3);
	});

	it('caps all requests at 4 a day, token retries included', async () => {
		await call('board');
		await call('board');
		await call('labels', 2); // rejected token, then a retry
		await budget.attempt('labels'); // the labels share still has room...
		await expect(budget.request()).rejects.toThrow('4 requests already made'); // ...the day doesn't
		expect(await store.get(callsKey('2026-12-05'))).toBe(5);
	});

	it('resets the purpose shares at 3 AM New York time, not midnight', async () => {
		await call('labels');
		await call('labels');
		t = Date.parse('2026-12-06T07:50:00Z'); // 2:50 AM Sunday: still Saturday's operating day
		await expect(budget.attempt('labels')).rejects.toBeInstanceOf(ScheduleRefusedError);
		t = Date.parse('2026-12-06T08:00:00Z'); // 3:00 AM
		await expect(call('labels')).resolves.toBeUndefined();
	});

	it('counts the absolute cap per calendar date', async () => {
		// Saturday: board twice in the day, labels at 23:20.
		await call('board');
		await call('board');
		t = Date.parse('2026-12-06T04:20:00Z'); // 11:20 PM Saturday
		await call('labels');
		expect(await store.get(callsKey('2026-12-05'))).toBe(3);
		// 01:50 Sunday is still Saturday's operating day, but a new calendar date.
		t = Date.parse('2026-12-06T06:50:00Z');
		await call('labels');
		expect(await store.get(callsKey('2026-12-05'))).toBe(3);
		expect(await store.get(callsKey('2026-12-06'))).toBe(1);
	});

	it('refuses every call in production without a shared store', async () => {
		const local = memoryStore(now);
		const prod = scheduleBudget(local, { now, production: true });
		await expect(prod.attempt('board')).rejects.toThrow('no shared KV store');
		await expect(prod.attempt('labels')).rejects.toBeInstanceOf(ScheduleRefusedError);
		expect(await local.get('njt:station-schedule:calls:2026-12-05:board')).toBeUndefined();
	});

	it('takes production from NODE_ENV by default', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		try {
			await expect(scheduleBudget(memoryStore(now), { now }).attempt('board')).rejects.toThrow(
				'no shared KV store'
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('allows an unshared store in production when declared the single instance', async () => {
		const local = memoryStore(now);
		const single = scheduleBudget(local, { now, production: true, singleInstance: true });
		await expect(single.attempt('labels')).resolves.toBeUndefined();
		await expect(single.request()).resolves.toBeUndefined();
		// The caps still apply.
		await single.attempt('labels');
		await expect(single.attempt('labels')).rejects.toThrow('labels used its 2 attempts');
	});

	it('takes the single-instance flag from SINGLE_INSTANCE=1 only', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		try {
			vi.stubEnv('SINGLE_INSTANCE', 'true');
			await expect(scheduleBudget(memoryStore(now), { now }).attempt('board')).rejects.toThrow(
				'no shared KV store'
			);
			vi.stubEnv('SINGLE_INSTANCE', '1');
			await expect(
				scheduleBudget(memoryStore(now), { now }).attempt('board')
			).resolves.toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('works with a memory store outside production (dev)', async () => {
		const dev = scheduleBudget(memoryStore(now), { now, production: false });
		await expect(dev.attempt('board')).resolves.toBeUndefined();
		await expect(dev.request()).resolves.toBeUndefined();
	});
});

describe('boardSchedule', () => {
	let store: KvStore;
	let fetches: number;
	let fail: boolean;

	const day = (fetchedAt: number): BoardSnapshot => ({
		station: 'NY',
		fetchedAt: new Date(fetchedAt).toISOString(),
		departures: []
	});
	const instance = () =>
		boardSchedule(
			store,
			async () => {
				fetches++;
				if (fail) throw new Error('NJT is down');
				return day(t);
			},
			{ now }
		);

	beforeEach(() => {
		store = sharedMemory();
		fetches = 0;
		fail = false;
	});

	it('fetches once per operating day and shares it across instances', async () => {
		const first = await instance().get();
		expect(first).toEqual(day(t));
		expect(await store.get(scheduleKey('2026-12-05'))).toEqual(first);

		t += 10 * HOUR;
		expect(await instance().get()).toEqual(first);
		expect(fetches).toBe(1);
	});

	it('keeps the day for 30 hours', async () => {
		await instance().get();
		t += 29 * HOUR;
		expect(await store.get(scheduleKey('2026-12-05'))).toBeDefined();
		t += 2 * HOUR;
		expect(await store.get(scheduleKey('2026-12-05'))).toBeUndefined();
	});

	it('fetches a new day after 3 AM', async () => {
		const a = instance();
		await a.get();
		t = Date.parse('2026-12-06T07:30:00Z'); // 2:30 AM: same operating day
		await a.get();
		expect(fetches).toBe(1);
		t = Date.parse('2026-12-06T08:30:00Z'); // 3:30 AM
		await a.get();
		expect(fetches).toBe(2);
		expect(await store.get(scheduleKey('2026-12-06'))).toBeDefined();
	});

	it('spaces failed attempts at least 2 hours apart with the board lock', async () => {
		fail = true;
		expect(await instance().get()).toBeUndefined();
		expect(await store.get(BOARD_LOCK_KEY)).toBeDefined();

		t += HOUR + 59 * 60_000;
		expect(await instance().get()).toBeUndefined();
		expect(fetches).toBe(1);

		t += 60_000;
		fail = false;
		expect(await instance().get()).toEqual(day(t));
		expect(fetches).toBe(2);
	});

	it('makes one attempt when many instances miss at once', async () => {
		const results = await Promise.all(Array.from({ length: 5 }, () => instance().get()));
		expect(fetches).toBe(1);
		expect(results.filter(Boolean)).toHaveLength(1);
	});

	it('returns nothing, without throwing, when the budget refuses', async () => {
		const budget = scheduleBudget(memoryStore(now), { now, production: true });
		const refused = boardSchedule(
			store,
			async () => {
				await budget.attempt('board');
				return day(t);
			},
			{ now }
		);
		expect(await refused.get()).toBeUndefined();
		expect(console.error).toHaveBeenCalled();
	});
});
