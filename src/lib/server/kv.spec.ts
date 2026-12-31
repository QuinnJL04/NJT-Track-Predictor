import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileStore, memoryStore } from './kv';

describe('fileStore (single instance only)', () => {
	let dir: string;
	let path: string;
	let t: number;
	const now = () => t;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'kv-'));
		path = join(dir, 'kv.json');
		t = Date.parse('2026-12-31T18:00:00Z');
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('starts empty without a file and is not shared', async () => {
		const store = fileStore(path, now);
		expect(store.shared).toBe(false);
		expect(await store.get('x')).toBeUndefined();
		expect(existsSync(path)).toBe(false);
	});

	it('keeps the token, counters and locks across a restart', async () => {
		const first = fileStore(path, now);
		await first.set('njt:token', 'abc', 60_000);
		await first.incr('njt:calls:2026-12-31', 60_000);
		await first.incr('njt:calls:2026-12-31', 60_000);
		expect(await first.setIfAbsent('lock', 1, 60_000)).toBe(true);

		const second = fileStore(path, now);
		expect(await second.get('njt:token')).toBe('abc');
		expect(await second.incr('njt:calls:2026-12-31', 60_000)).toBe(3);
		expect(await second.setIfAbsent('lock', 2, 60_000)).toBe(false);
	});

	it('drops entries that expired while the server was down', async () => {
		const first = fileStore(path, now);
		await first.set('short', 1, 1_000);
		await first.set('long', 2, 60_000);
		t += 5_000;
		const second = fileStore(path, now);
		expect(await second.get('short')).toBeUndefined();
		expect(await second.get('long')).toBe(2);
	});

	it('forgets deleted keys and writes the file owner-only', async () => {
		const first = fileStore(path, now);
		await first.set('a', 1, 60_000);
		await first.del('a');
		expect(await fileStore(path, now).get('a')).toBeUndefined();
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({});
	});

	it('behaves like the memory store', async () => {
		for (const store of [fileStore(path, now), memoryStore(now)]) {
			expect(await store.incr('n', 1_000)).toBe(1);
			expect(await store.incr('n', 1_000)).toBe(2);
			t += 1_000;
			expect(await store.get('n')).toBeUndefined();
		}
	});
});
