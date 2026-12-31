import { z } from 'zod';
import type { BoardSnapshot, Departure } from '@/lib/types';
import { DISCLAIMER, isStale, STALE_NOTICE } from '@/lib/disclaimer';
import { clockTime, leavesAt } from '@/lib/format';
import { lineCodeFor } from '@/lib/lines';
import { nyIsoLocal } from '@/lib/time';

// The MCP tools as pure functions of (board, input, now): no Next.js, no I/O, so they are
// tested directly against real and mock boards (docs/archive/mcp-oauth-site.md §3.2, §3.3).
// NJT's terms (docs/data-flow.md, "Data agreement obligations"): line, destination, train number
// and posted tracks pass through exactly as the board holds them; every result carries
// fetchedAt, the disclaimer and, past one minute, the "may not be real time" notice;
// predicted tracks are marked as estimates.

const MIN = 60_000;
export const LINE_CODES = ['NE', 'NC', 'ME', 'MC', 'GS', 'RV'] as const;

// ---- Inputs ---------------------------------------------------------------------------

export const getDeparturesInput = z.object({
	windowMinutes: z
		.number()
		.int()
		.min(15)
		.max(240)
		.default(60)
		.describe('How far ahead to look, in minutes (15–240). Default 60.'),
	line: z
		.string()
		.trim()
		.min(1)
		.max(40)
		.optional()
		.describe(
			`A line code (${LINE_CODES.join(', ')}) or a line name such as "Northeast Corridor".`
		),
	destination: z
		.string()
		.trim()
		.min(1)
		.max(60)
		.optional()
		.describe('Part of the destination name, case-insensitive, e.g. "trenton".'),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.default(20)
		.describe('Most departures to return (1–50). Default 20.')
});

export const trainNumberInput = z.object({
	trainNumber: z
		.string()
		.trim()
		.regex(/^\d{1,5}$/, 'A train number is 1–5 digits')
		.describe('The NJ Transit train number, e.g. "3845".')
});

export const listLinesInput = z.object({});

export type GetDeparturesInput = z.input<typeof getDeparturesInput>;
export type TrainNumberInput = z.input<typeof trainNumberInput>;

// ---- Outputs --------------------------------------------------------------------------

const trackOut = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('posted'), track: z.string() }),
	z.object({
		kind: z.literal('predicted'),
		tracks: z.array(z.object({ track: z.string(), p: z.number() })),
		estimate: z.literal(true)
	}),
	z.object({ kind: z.literal('unknown') })
]);

export const departureOut = z.object({
	trainNumber: z.string(),
	line: z.string().describe('As NJ Transit sent it'),
	lineCode: z.string(),
	destination: z.string().describe('As NJ Transit sent it'),
	departsAt: z.string().describe('Scheduled departure, UTC ISO 8601'),
	departsAtLocal: z.string().describe('Scheduled departure, New York time with offset'),
	status: z.enum(['on_time', 'delayed', 'boarding', 'cancelled', 'scheduled']),
	delayMin: z.number().optional(),
	track: trackOut.describe(
		'posted: announced by NJ Transit. predicted: this site’s estimate, never official.'
	),
	source: z.enum(['live', 'schedule'])
});

/** What every result carries (data agreement). */
const provenance = {
	fetchedAt: z.string().describe('When the board was fetched from NJ Transit, UTC ISO 8601'),
	notice: z.literal(STALE_NOTICE).optional().describe('Present when the data is over 60 s old'),
	disclaimer: z.string()
};

export const getDeparturesOutput = z.object({
	station: z.literal('NY'),
	...provenance,
	departures: z.array(departureOut)
});

export const getTrainOutput = departureOut.extend(provenance);

export const getTrackOutput = z.object({
	trainNumber: z.string(),
	posted: z.string().nullable().describe('The posted track, or null if none yet'),
	predicted: z
		.array(z.object({ track: z.string(), p: z.number() }))
		.describe('This site’s estimate while no track is posted; empty once one is'),
	model: z.string().describe('The prediction model, "stub" or "<model>@<trainedAt>"'),
	...provenance
});

export const listLinesOutput = z.object({
	...provenance,
	lines: z.array(z.object({ code: z.string(), name: z.string(), color: z.string() }))
});

export type DepartureOut = z.infer<typeof departureOut>;
export type GetDeparturesOutput = z.infer<typeof getDeparturesOutput>;
export type GetTrainOutput = z.infer<typeof getTrainOutput>;
export type GetTrackOutput = z.infer<typeof getTrackOutput>;
export type ListLinesOutput = z.infer<typeof listLinesOutput>;

/** A tool's answer: data for `structuredContent` and a short text rendering, or an error. */
export type ToolResult<T> = { ok: true; data: T; text: string } | { ok: false; error: string };

// ---- Helpers --------------------------------------------------------------------------

function provenanceFor(board: BoardSnapshot, now: number) {
	return {
		fetchedAt: board.fetchedAt,
		...(isStale(board.fetchedAt, now) ? { notice: STALE_NOTICE } : {}),
		disclaimer: DISCLAIMER
	};
}

export function toDepartureOut(d: Departure): DepartureOut {
	return {
		trainNumber: d.trainNumber,
		line: d.line,
		lineCode: d.lineCode,
		destination: d.destination,
		departsAt: d.departsAt,
		departsAtLocal: nyIsoLocal(d.departsAt),
		status: d.status,
		...(d.delayMin !== undefined ? { delayMin: d.delayMin } : {}),
		track:
			d.track.kind === 'predicted'
				? { kind: 'predicted', tracks: d.track.tracks, estimate: true }
				: d.track,
		source: d.source
	};
}

/** A line code, or a name we can map to one, else the name itself to compare loosely. */
function lineMatcher(input: string): (d: Departure) => boolean {
	const upper = input.toUpperCase();
	if ((LINE_CODES as readonly string[]).includes(upper)) return (d) => d.lineCode === upper;
	const code = lineCodeFor(input);
	if (code !== '??') return (d) => d.lineCode === code;
	const lower = input.toLowerCase();
	return (d) => d.line.toLowerCase().includes(lower);
}

const byDeparture = (a: Departure, b: Departure) =>
	Date.parse(a.departsAt) - Date.parse(b.departsAt);

/** The train on the board: the next one with this number that hasn't left, else any. */
function findTrain(board: BoardSnapshot, trainNumber: string, now: number) {
	const matches = board.departures.filter((d) => d.trainNumber === trainNumber).sort(byDeparture);
	return matches.find((d) => leavesAt(d) > now) ?? matches[0];
}

const notOnBoard = (n: string) => `Train ${n} isn't on the board`;

const STATUS_TEXT: Record<Departure['status'], string> = {
	on_time: 'on time',
	delayed: 'delayed',
	boarding: 'boarding',
	cancelled: 'cancelled',
	scheduled: 'scheduled'
};

const at = (iso: string) => {
	const { time, period } = clockTime(iso);
	return `${time} ${period}`;
};

const percent = (p: number) => `${Math.round(p * 100)}%`;

function trackText(t: DepartureOut['track']): string {
	switch (t.kind) {
		case 'posted':
			return `track ${t.track}`;
		case 'predicted':
			return t.tracks.length
				? `likely track ${t.tracks.map((x) => `${x.track} (${percent(x.p)})`).join(' or ')}, an estimate`
				: 'track not posted';
		case 'unknown':
			return 'track not known';
	}
}

function departureText(d: DepartureOut): string {
	const status = d.delayMin ? `delayed ${d.delayMin} min` : STATUS_TEXT[d.status];
	return `${at(d.departsAt)}  #${d.trainNumber}  ${d.line} to ${d.destination}  ${status}, ${trackText(d.track)}`;
}

function footerText(p: { fetchedAt: string; notice?: string; disclaimer: string }): string {
	return [`Fetched ${at(p.fetchedAt)}.`, p.notice && `${p.notice}.`, p.disclaimer]
		.filter(Boolean)
		.join(' ');
}

// ---- Tools ----------------------------------------------------------------------------

/** Departures within the window, filtered, as the board shows them. */
export function getDepartures(
	board: BoardSnapshot,
	input: GetDeparturesInput,
	now: number
): ToolResult<GetDeparturesOutput> {
	const { windowMinutes, line, destination, limit } = getDeparturesInput.parse(input);
	const matchLine = line ? lineMatcher(line) : () => true;
	const dest = destination?.toLowerCase();

	const departures = board.departures
		.filter(
			// The same window as the site: scheduled within it, and not yet gone.
			(d) => Date.parse(d.departsAt) <= now + windowMinutes * MIN && leavesAt(d) > now
		)
		.filter(matchLine)
		.filter((d) => !dest || d.destination.toLowerCase().includes(dest))
		.sort(byDeparture)
		.slice(0, limit)
		.map(toDepartureOut);

	const data: GetDeparturesOutput = {
		station: board.station,
		...provenanceFor(board, now),
		departures
	};
	const filters = [line && `line ${line}`, destination && `to "${destination}"`]
		.filter(Boolean)
		.join(', ');
	const head = `New York Penn departures, next ${windowMinutes} min${filters ? ` (${filters})` : ''}:`;
	const body = departures.length ? departures.map(departureText) : ['None.'];
	return { ok: true, data, text: [head, ...body, '', footerText(data)].join('\n') };
}

/** One train on today's board. */
export function getTrain(
	board: BoardSnapshot,
	input: TrainNumberInput,
	now: number
): ToolResult<GetTrainOutput> {
	const { trainNumber } = trainNumberInput.parse(input);
	const train = findTrain(board, trainNumber, now);
	if (!train) return { ok: false, error: notOnBoard(trainNumber) };

	const data: GetTrainOutput = { ...toDepartureOut(train), ...provenanceFor(board, now) };
	return { ok: true, data, text: `${departureText(data)}\n\n${footerText(data)}` };
}

/** A train's posted track, or the model's estimate while none is posted. */
export function getTrack(
	board: BoardSnapshot,
	input: TrainNumberInput,
	now: number,
	model: string
): ToolResult<GetTrackOutput> {
	const { trainNumber } = trainNumberInput.parse(input);
	const train = findTrain(board, trainNumber, now);
	if (!train) return { ok: false, error: notOnBoard(trainNumber) };

	const { track } = train;
	const data: GetTrackOutput = {
		trainNumber: train.trainNumber,
		posted: track.kind === 'posted' ? track.track : null,
		predicted: track.kind === 'predicted' ? track.tracks : [],
		model,
		...provenanceFor(board, now)
	};
	const out = toDepartureOut(train);
	const text =
		`Train ${train.trainNumber} (${at(train.departsAt)} to ${train.destination}): ` +
		(data.posted
			? `track ${data.posted}, posted.`
			: data.predicted.length
				? `${trackText(out.track)} (model ${model}); no track posted yet.`
				: 'no track posted and no estimate.');
	return { ok: true, data, text: `${text}\n\n${footerText(data)}` };
}

/** The lines on the current board, each named as NJT sends it. */
export function listLines(board: BoardSnapshot, now: number): ToolResult<ListLinesOutput> {
	const lines = new Map<string, { code: string; name: string; color: string }>();
	for (const d of board.departures) {
		// Live rows come first on the board, so the live feed's name and color win.
		if (!lines.has(d.lineCode)) {
			lines.set(d.lineCode, { code: d.lineCode, name: d.line, color: d.lineColor });
		}
	}
	const data: ListLinesOutput = { ...provenanceFor(board, now), lines: [...lines.values()] };
	const body = data.lines.map((l) => `${l.code}  ${l.name}`);
	return {
		ok: true,
		data,
		text: ['Lines on the board:', ...body, '', footerText(data)].join('\n')
	};
}
