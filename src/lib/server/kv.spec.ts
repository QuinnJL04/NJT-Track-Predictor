import { describe, expect, it } from 'vitest';
import { memoryStore } from './kv';

describe('memoryStore', () => {
	it('is not shared, counts atomically and expires keys', async () => {
		let t = Date.parse('2026-12-31T18:00:00Z');
		const store = memoryStore(() => t);
		expect(store.shared).toBe(false);
		expect(await store.incr('n', 1_000)).toBe(1);
		expect(await store.incr('n', 1_000)).toBe(2);
		expect(await store.setIfAbsent('lock', 1, 1_000)).toBe(true);
		expect(await store.setIfAbsent('lock', 2, 1_000)).toBe(false);
		t += 1_000;
		expect(await store.get('n')).toBeUndefined();
		expect(await store.setIfAbsent('lock', 3, 1_000)).toBe(true);
	});
});
