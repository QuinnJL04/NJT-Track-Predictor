import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import type { BoardSnapshot } from '@/lib/types';
import { DISCLAIMER } from '@/lib/disclaimer';
import { memoryStore } from '@/lib/server/kv';
import { normalize, type NjtStationInfo } from '@/lib/server/njt-normalize';
import { MCP_REQUEST_LIMITS, rateLimiter } from '@/lib/server/rate-limit';
import { guarded, type Gate } from './guard';
import { pennTrackMcpHandler, type ServerDeps } from './server';

// The whole endpoint as the route builds it (gate → rate limit → mcp-handler), driven by the
// real MCP client over Streamable HTTP, with fetch pointed straight at the handler. The OAuth
// gate itself is tested in oauth.spec.ts; here a stand-in lets everyone in, or no one.

const FETCHED = Date.parse('2026-12-05T22:11:00Z');
const board: BoardSnapshot = normalize(
	JSON.parse(
		readFileSync(
			join(import.meta.dirname, '../../../tests/fixtures/njt-ny-20261205-2211.json'),
			'utf8'
		)
	) as NjtStationInfo,
	FETCHED
);
const URL_ = 'http://localhost/api/mcp';

const openGate: Gate = () => ({ subject: 'test' });
const closedGate: Gate = () =>
	Response.json(
		{ error: 'unauthorized' },
		{ status: 401, headers: { 'www-authenticate': 'Bearer realm="test"' } }
	);

function endpoint(opts: { open?: boolean; deps?: Partial<ServerDeps>; limit?: number } = {}) {
	const deps: ServerDeps = {
		getBoard: async () => board,
		now: () => FETCHED + 10_000,
		model: 'stub',
		...opts.deps
	};
	const windows = opts.limit
		? [{ name: 'minute', max: opts.limit, ms: 60_000 }]
		: MCP_REQUEST_LIMITS;
	return guarded(
		pennTrackMcpHandler(deps),
		(opts.open ?? true) ? openGate : closedGate,
		rateLimiter(memoryStore(), 'mcp', windows)
	);
}

async function connect(handler: (req: Request) => Promise<Response>) {
	const client = new Client({ name: 'penn-track-test', version: '0.0.0' });
	const transport = new StreamableHTTPClientTransport(new URL(URL_), {
		fetch: (url, init) => handler(new Request(url, init))
	});
	await client.connect(transport);
	return client;
}

const initialize = {
	jsonrpc: '2.0',
	id: 1,
	method: 'initialize',
	params: {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: 'raw', version: '0' }
	}
};
const post = (body: unknown) =>
	new Request(URL_, {
		method: 'POST',
		headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
		body: JSON.stringify(body)
	});

describe('the MCP endpoint', () => {
	it('names itself penn-track and lists four read-only tools with output schemas', async () => {
		const client = await connect(endpoint());
		expect(client.getServerVersion()?.name).toBe('penn-track');
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual([
			'get_departures',
			'get_track',
			'get_train',
			'list_lines'
		]);
		for (const tool of tools) {
			expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
			expect(tool.outputSchema).toMatchObject({ type: 'object' });
		}
		await client.close();
	});

	it('answers each tool with structured content and text', async () => {
		const client = await connect(endpoint());

		const departures = await client.callTool({
			name: 'get_departures',
			arguments: { line: 'NE' }
		});
		expect(departures.isError).toBeFalsy();
		expect(departures.structuredContent).toMatchObject({
			station: 'NY',
			fetchedAt: board.fetchedAt,
			disclaimer: DISCLAIMER,
			departures: [{ trainNumber: '7861' }, { trainNumber: '7863' }]
		});
		expect(departures.content).toEqual([
			expect.objectContaining({ type: 'text', text: expect.stringContaining('#7861') })
		]);

		const train = await client.callTool({ name: 'get_train', arguments: { trainNumber: '7861' } });
		expect(train.structuredContent).toMatchObject({ trainNumber: '7861', track: { track: '9' } });

		const track = await client.callTool({ name: 'get_track', arguments: { trainNumber: '7863' } });
		expect(track.structuredContent).toMatchObject({ posted: null, model: 'stub' });

		const lines = await client.callTool({ name: 'list_lines', arguments: {} });
		expect(lines.structuredContent).toMatchObject({
			lines: [{ code: 'ME' }, { code: 'NE' }, { code: 'NC' }]
		});
		await client.close();
	});

	it('reports an unknown train and bad input as tool errors', async () => {
		const client = await connect(endpoint());
		const unknown = await client.callTool({
			name: 'get_train',
			arguments: { trainNumber: '9999' }
		});
		expect(unknown).toMatchObject({
			isError: true,
			content: [{ type: 'text', text: "Train 9999 isn't on the board" }]
		});
		const bad = await client.callTool({
			name: 'get_departures',
			arguments: { windowMinutes: 500 }
		});
		expect(bad.isError).toBe(true);
		await client.close();
	});

	it('turns a board failure into a tool error', async () => {
		const failing = endpoint({
			deps: {
				getBoard: async () => {
					throw new Error('upstream down');
				}
			}
		});
		const client = await connect(failing);
		const result = await client.callTool({ name: 'list_lines', arguments: {} });
		expect(result).toMatchObject({ isError: true });
		await client.close();
	});

	it('lets the gate answer for the handler', async () => {
		const closed = endpoint({ open: false });
		const res = await closed(post(initialize));
		expect(res.status).toBe(401);
		expect(res.headers.get('www-authenticate')).toMatch(/^Bearer /);
		expect((await closed(new Request(URL_))).status).toBe(401);
		await expect(connect(closed)).rejects.toThrow();
	});

	it('answers 429 with Retry-After past the limit', async () => {
		const limited = endpoint({ limit: 2 });
		expect((await limited(post(initialize))).status).toBe(200);
		expect((await limited(post(initialize))).status).toBe(200);
		const res = await limited(post(initialize));
		expect(res.status).toBe(429);
		expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
	});
});
