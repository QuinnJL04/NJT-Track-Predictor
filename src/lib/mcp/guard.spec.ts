import { describe, expect, it } from 'vitest';
import { memoryStore } from '@/lib/server/kv';
import { MCP_TOTAL_LIMITS, rateLimiter } from '@/lib/server/rate-limit';
import { guarded, type Caller, type Gate } from './guard';

// The total cap in front of the MCP handler: everyone's requests together share one daily
// count, owners skip it, and a request the caller's own limit refuses isn't counted. The
// OAuth gate is tested in oauth.spec.ts; here a stand-in gate names the caller per request.

const ok = async () => new Response('ok');

/** A gate that reads the caller from test headers. */
const gate: Gate = (req) => ({
	subject: `user:${req.headers.get('x-user')}`,
	githubLogin: req.headers.get('x-login')
});

const call = (user: string, login: string | null = user) =>
	new Request('http://localhost/api/mcp', {
		method: 'POST',
		headers: { 'x-user': user, ...(login ? { 'x-login': login } : {}) }
	});

function endpoint(opts: { total: number; perUser?: number }) {
	const store = memoryStore();
	const owners = new Set(['quinnjl04']);
	return guarded(
		ok,
		gate,
		rateLimiter(store, 'mcp', [{ name: 'day', max: opts.perUser ?? 1_000, ms: 86_400_000 }]),
		{
			limit: rateLimiter(store, 'mcp-total', [{ name: 'day', max: opts.total, ms: 86_400_000 }]),
			exempt: (c: Caller) => !!c.githubLogin && owners.has(c.githubLogin.toLowerCase())
		}
	);
}

describe('total MCP cap', () => {
	it('is 3,000 requests a day', () => {
		expect(MCP_TOTAL_LIMITS).toEqual([{ name: 'day', max: 3_000, ms: 86_400_000 }]);
	});

	it('counts every user together, so many accounts cannot get past it', async () => {
		const mcp = endpoint({ total: 3 });
		for (const user of ['a', 'b', 'c']) expect((await mcp(call(user))).status).toBe(200);
		const refused = await mcp(call('d'));
		expect(refused.status).toBe(429);
		expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
		expect((await mcp(call('a'))).status).toBe(429);
	});

	it('lets owners through after the cap is reached, whatever the case of their login', async () => {
		const mcp = endpoint({ total: 1 });
		expect((await mcp(call('a'))).status).toBe(200);
		expect((await mcp(call('b'))).status).toBe(429);
		expect((await mcp(call('owner', 'QuinnJL04'))).status).toBe(200);
		expect((await mcp(call('owner', 'QuinnJL04'))).status).toBe(200);
	});

	it('applies to the dev user, who has no GitHub login', async () => {
		const mcp = endpoint({ total: 1 });
		expect((await mcp(call('dev', null))).status).toBe(200);
		expect((await mcp(call('dev', null))).status).toBe(429);
	});

	it('does not count requests the caller’s own limit refused', async () => {
		const mcp = endpoint({ total: 3, perUser: 1 });
		expect((await mcp(call('a'))).status).toBe(200);
		for (let i = 0; i < 5; i++) expect((await mcp(call('a'))).status).toBe(429);
		// a's refused requests left room for two more people.
		expect((await mcp(call('b'))).status).toBe(200);
		expect((await mcp(call('c'))).status).toBe(200);
		expect((await mcp(call('d'))).status).toBe(429);
	});
});
