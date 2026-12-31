import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, test } from '@playwright/test';
import { getAccessToken } from '../scripts/mcp-oauth-flow.mjs';

// The MCP endpoint on the running dev server, driven by the official MCP client over
// Streamable HTTP with a token from the OAuth flow (dev sign-in, AUTH_DEV_LOGIN=1).

test('an MCP client lists the tools and calls each one', async ({ baseURL, page }) => {
	// The phone/desktop split doesn't apply to an API; once per run is enough.
	test.skip(test.info().project.name !== 'desktop', 'API test runs once');
	const token = await getAccessToken({ baseURL, page });
	const client = new Client({ name: 'penn-track-e2e', version: '0.0.0' });
	await client.connect(
		new StreamableHTTPClientTransport(new URL('/api/mcp', baseURL), {
			requestInit: { headers: { authorization: `Bearer ${token}` } }
		})
	);
	expect(client.getServerVersion()?.name).toBe('penn-track');

	const { tools } = await client.listTools();
	expect(tools.map((t) => t.name).sort()).toEqual([
		'get_departures',
		'get_track',
		'get_train',
		'list_lines'
	]);

	const departures = await client.callTool({
		name: 'get_departures',
		arguments: { windowMinutes: 120 }
	});
	const data = departures.structuredContent as {
		station: string;
		disclaimer: string;
		departures: { trainNumber: string; track: { kind: string; estimate?: boolean } }[];
	};
	expect(data.station).toBe('NY');
	expect(data.disclaimer).toContain('Not affiliated with NJ Transit');
	expect(data.departures.length).toBeGreaterThan(0);
	for (const d of data.departures) {
		if (d.track.kind === 'predicted') expect(d.track.estimate).toBe(true);
	}

	const trainNumber = data.departures[0].trainNumber;
	const train = await client.callTool({ name: 'get_train', arguments: { trainNumber } });
	expect(train.structuredContent).toMatchObject({ trainNumber });
	const track = await client.callTool({ name: 'get_track', arguments: { trainNumber } });
	expect(track.structuredContent).toMatchObject({ trainNumber });
	const lines = await client.callTool({ name: 'list_lines', arguments: {} });
	expect((lines.structuredContent as { lines: unknown[] }).lines.length).toBeGreaterThan(0);

	const missing = await client.callTool({ name: 'get_train', arguments: { trainNumber: '99999' } });
	expect(missing.isError).toBe(true);
	await client.close();
});
