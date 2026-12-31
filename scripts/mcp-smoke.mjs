// Drives a running Penn Track MCP endpoint with the official MCP client: initialize,
// tools/list, then one call per tool. For local checks against a dev server started with
// MCP_DEV_OPEN=1 (spec mcp-oauth-site.md §3.4):
//
//   DATA_SOURCE=mock MCP_DEV_OPEN=1 npm run dev -- --port 3201
//   npm run mcp:smoke -- http://localhost:3201/api/mcp
//
// Exits non-zero if anything fails.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const url = new URL(process.argv[2] ?? 'http://localhost:3000/api/mcp');
const client = new Client({ name: 'penn-track-smoke', version: '0.0.0' });
await client.connect(new StreamableHTTPClientTransport(url));

const server = client.getServerVersion();
console.log(`connected: ${server?.name} ${server?.version}`);

const { tools } = await client.listTools();
console.log(`tools: ${tools.map((t) => t.name).join(', ')}`);

const call = async (name, args = {}) => {
	const result = await client.callTool({ name, arguments: args });
	console.log(`\n--- ${name} ${JSON.stringify(args)}${result.isError ? ' (error)' : ''}`);
	console.log(result.content.map((c) => c.text).join('\n'));
	return result;
};

const departures = await call('get_departures', { windowMinutes: 60, limit: 5 });
const first = departures.structuredContent?.departures?.[0]?.trainNumber;
if (!first) throw new Error('get_departures returned no trains');
await call('get_train', { trainNumber: first });
await call('get_track', { trainNumber: first });
await call('list_lines');
const missing = await call('get_train', { trainNumber: '99999' });
if (!missing.isError) throw new Error('an unknown train should be a tool error');

await client.close();
