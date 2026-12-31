import { describe, expect, it } from 'vitest';
import { memoryStore } from './kv';
import { clientIp, MCP_REQUEST_LIMITS, rateLimiter, tooManyRequests } from './rate-limit';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function clock(start: number) {
	const c = { t: start, now: () => c.t };
	return c;
}

describe('rateLimiter', () => {
	it('allows 60 MCP requests a minute per subject, then says when to retry', async () => {
		const c = clock(Date.parse('2026-12-31T17:00:15Z'));
		const limit = rateLimiter(memoryStore(c.now), 'mcp', MCP_REQUEST_LIMITS, c.now);
		for (let i = 0; i < 60; i++) expect(await limit('ip:1.2.3.4')).toEqual({ ok: true });
		expect(await limit('ip:1.2.3.4')).toEqual({ ok: false, retryAfterSec: 45, window: 'minute' });
		expect(await limit('ip:5.6.7.8')).toEqual({ ok: true }); // someone else

		c.t += 45_000; // the next minute
		expect(await limit('ip:1.2.3.4')).toEqual({ ok: true });
	});

	it('allows 5,000 a day, then waits for the day to reset', async () => {
		const c = clock(Date.parse('2026-12-31T00:00:00Z'));
		const store = memoryStore(c.now);
		const limit = rateLimiter(store, 'mcp', MCP_REQUEST_LIMITS, c.now);
		// 50 a minute stays under the minute limit; 100 minutes of it uses the day.
		for (let minute = 0; minute < 100; minute++) {
			for (let i = 0; i < 50; i++) expect((await limit('user:1')).ok).toBe(true);
			c.t += MIN;
		}
		const over = await limit('user:1');
		expect(over).toEqual({ ok: false, retryAfterSec: (DAY - 100 * MIN) / 1000, window: 'day' });

		c.t = Date.parse('2027-01-01T00:00:00Z');
		expect(await limit('user:1')).toEqual({ ok: true });
	});

	it('keeps scopes apart', async () => {
		const c = clock(0);
		const store = memoryStore(c.now);
		const a = rateLimiter(store, 'a', [{ name: 'minute', max: 1, ms: MIN }], c.now);
		const b = rateLimiter(store, 'b', [{ name: 'minute', max: 1, ms: MIN }], c.now);
		expect((await a('x')).ok).toBe(true);
		expect((await b('x')).ok).toBe(true);
		expect((await a('x')).ok).toBe(false);
	});
});

describe('tooManyRequests', () => {
	it('is a 429 with Retry-After', async () => {
		const res = tooManyRequests(45);
		expect(res.status).toBe(429);
		expect(res.headers.get('retry-after')).toBe('45');
		expect(await res.json()).toMatchObject({ error: 'rate_limited' });
	});
});

describe('clientIp', () => {
	const req = (headers: Record<string, string>) => new Request('http://x/', { headers });

	it('takes the first x-forwarded-for entry, then x-real-ip', () => {
		expect(clientIp(req({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }))).toBe('1.2.3.4');
		expect(clientIp(req({ 'x-real-ip': '5.6.7.8' }))).toBe('5.6.7.8');
		expect(clientIp(req({}))).toBe('unknown');
	});
});
