import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStore, type KvStore } from './kv';
import { njtClient } from './njt';
import { callsKey, ScheduleRefusedError } from './station-schedule';

const FIXTURES = join(import.meta.dirname, '../../../tests/fixtures');
const STATION_SCHEDULE = JSON.parse(
	readFileSync(join(FIXTURES, 'njt-ny-station-schedule-20261205.json'), 'utf8')
);

let t: number;
const now = () => t;

type Call = { method: string; fields: Record<string, string> };

/** Stands in for RailData: accepts only `valid` as a token. Records every request. */
function fakeNjt(valid: string) {
	const calls: Call[] = [];
	const fetch = vi.fn(async (url: string, init: { body: FormData }) => {
		const method = url.split('/').at(-1)!;
		const fields = Object.fromEntries(init.body.entries()) as Record<string, string>;
		calls.push({ method, fields });
		const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
		if (method === 'getToken') return json({ Authenticated: 'True', UserToken: valid });
		if (fields.token !== valid) return json({ errorMessage: 'Invalid token.' });
		return json(STATION_SCHEDULE);
	});
	vi.stubGlobal('fetch', fetch);
	return calls;
}

describe('getStationSchedule', () => {
	let store: KvStore;
	const client = (seed: string, production = true) =>
		njtClient(store, {
			seed,
			credentials: { username: 'user', password: 'pass' },
			now,
			production
		});

	beforeEach(() => {
		t = Date.parse('2026-12-05T22:14:00Z');
		store = Object.assign(memoryStore(now), { shared: true });
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('posts token, station=NY and NJTOnly=true, and unwraps the top-level array', async () => {
		const calls = fakeNjt('good');
		const info = await client('good').getStationSchedule('board');
		expect(calls).toEqual([
			{
				method: 'getStationSchedule',
				fields: { token: 'good', station: 'NY', NJTOnly: 'true' }
			}
		]);
		expect(info.STATION_2CHAR).toBe('NY');
		expect(info.ITEMS).toHaveLength(172);
	});

	it('counts the retry after a rejected token as a second request', async () => {
		const calls = fakeNjt('fresh');
		await client('stale').getStationSchedule('labels');
		expect(calls.map((c) => c.method)).toEqual([
			'getStationSchedule',
			'getToken',
			'getStationSchedule'
		]);
		expect(await store.get(callsKey('2026-12-05'))).toBe(2);
	});

	it('stops at a purpose cap without calling NJT', async () => {
		const calls = fakeNjt('good');
		const c = client('good');
		await c.getStationSchedule('board');
		await c.getStationSchedule('board');
		await expect(c.getStationSchedule('board')).rejects.toBeInstanceOf(ScheduleRefusedError);
		expect(calls).toHaveLength(2);
	});

	it('stops at the absolute cap of 4 requests without calling NJT', async () => {
		const calls = fakeNjt('good');
		const c = client('good');
		await c.getStationSchedule('board');
		await c.getStationSchedule('board');
		await store.set('njt:token', 'expired', 60_000); // the next call needs a retry
		await c.getStationSchedule('labels'); // requests 3 and 4
		await expect(c.getStationSchedule('labels')).rejects.toThrow('4 requests already made');
		expect(calls.filter((x) => x.method === 'getStationSchedule')).toHaveLength(4);
	});

	it('refuses in production with an in-memory store, before any request', async () => {
		const calls = fakeNjt('good');
		store = memoryStore(now);
		await expect(client('good').getStationSchedule('board')).rejects.toThrow('no shared KV store');
		expect(calls).toHaveLength(0);
	});

	it('works with an in-memory store in dev', async () => {
		fakeNjt('good');
		store = memoryStore(now);
		const info = await client('good', false).getStationSchedule('board');
		expect(info.ITEMS).toHaveLength(172);
	});
});
