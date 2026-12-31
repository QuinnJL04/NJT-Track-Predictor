import 'server-only';
import { createMcpHandler } from 'mcp-handler';
import type { McpServer } from '@modelcontextprotocol/server';
import type { BoardSnapshot } from '@/lib/types';
import { PREDICTION_MODEL } from '@/lib/predict/model';
import { getBoard } from '@/lib/server/source';
import { version } from '../../../package.json';
import {
	getDepartures,
	getDeparturesInput,
	getDeparturesOutput,
	getTrack,
	getTrackOutput,
	getTrain,
	getTrainOutput,
	listLines,
	listLinesInput,
	listLinesOutput,
	trainNumberInput,
	type ToolResult
} from './tools';

// The Penn Track MCP server (docs/archive/mcp-oauth-site.md §3). Tools read the board through
// getBoard(), the same shared, cached, budgeted path the site uses, so no tool call ever
// reaches NJ Transit on its own.

export type ServerDeps = {
	getBoard: () => Promise<BoardSnapshot>;
	now: () => number;
	model: string;
};

const defaults: ServerDeps = { getBoard, now: Date.now, model: PREDICTION_MODEL };

// Read-only, and only about our own board: the data never leaves this server's cache.
const annotations = { readOnlyHint: true, openWorldHint: false } as const;

const UNAVAILABLE = 'The board is unavailable right now. Try again shortly.';

function reply<T extends Record<string, unknown>>(result: ToolResult<T>) {
	return result.ok
		? { content: [{ type: 'text' as const, text: result.text }], structuredContent: result.data }
		: { content: [{ type: 'text' as const, text: result.error }], isError: true };
}

/** Runs a tool against the current board; a board failure is a tool error, not a crash. */
async function withBoard<T extends Record<string, unknown>>(
	deps: ServerDeps,
	run: (board: BoardSnapshot, now: number) => ToolResult<T>
) {
	let board: BoardSnapshot;
	try {
		board = await deps.getBoard();
	} catch (err) {
		console.error('mcp: board fetch failed', err);
		return reply({ ok: false, error: UNAVAILABLE });
	}
	return reply(run(board, deps.now()));
}

export function registerTools(server: McpServer, deps: ServerDeps = defaults): void {
	server.registerTool(
		'get_departures',
		{
			title: 'NJ Transit departures from New York Penn',
			description:
				'Upcoming NJ Transit trains from New York Penn Station within a time window, ' +
				'optionally filtered by line or destination. Tracks are either posted by NJ Transit ' +
				'or, before posting, this site’s estimate (marked estimate: true).',
			inputSchema: getDeparturesInput,
			outputSchema: getDeparturesOutput,
			annotations
		},
		(input) => withBoard(deps, (board, now) => getDepartures(board, input, now))
	);

	server.registerTool(
		'get_train',
		{
			title: 'One train at New York Penn',
			description: 'A single NJ Transit train on today’s New York Penn board, by train number.',
			inputSchema: trainNumberInput,
			outputSchema: getTrainOutput,
			annotations
		},
		(input) => withBoard(deps, (board, now) => getTrain(board, input, now))
	);

	server.registerTool(
		'get_track',
		{
			title: 'Track for a train at New York Penn',
			description:
				'The posted track for a train, or, until NJ Transit posts one, this site’s estimated ' +
				'tracks with probabilities. Estimates are not official.',
			inputSchema: trainNumberInput,
			outputSchema: getTrackOutput,
			annotations
		},
		(input) => withBoard(deps, (board, now) => getTrack(board, input, now, deps.model))
	);

	server.registerTool(
		'list_lines',
		{
			title: 'Lines at New York Penn',
			description: 'The NJ Transit lines on the current New York Penn board: code, name, color.',
			inputSchema: listLinesInput,
			outputSchema: listLinesOutput,
			annotations
		},
		() => withBoard(deps, (board, now) => listLines(board, now))
	);
}

/** The MCP endpoint's request handler (Streamable HTTP, stateless). */
export function pennTrackMcpHandler(deps: ServerDeps = defaults) {
	return createMcpHandler((server) => registerTools(server, deps), {
		serverInfo: { name: 'penn-track', version }
	});
}
