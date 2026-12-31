// What NJT's data agreement asks us to tell everyone who sees the data (docs/data-flow.md, "Data
// agreement obligations"). The site footer and every MCP tool result use these, so the
// wording lives in one place.

/** Shown in the site footer and returned with every MCP tool result. */
export const DISCLAIMER =
	'Not affiliated with NJ Transit. Departures come from NJ Transit data, served from this ' +
	"site's server, and may be inaccurate, incomplete or delayed. “Likely” tracks are this " +
	"site's estimates.";

/** NJT's terms: when data is more than a minute old, say it may not be real time. */
export const STALE_AFTER_MS = 60_000;
export const STALE_NOTICE = 'Information may not be real time' as const;

/** True when a board fetched at `fetchedAt` is older than NJT's one-minute line at `now`. */
export const isStale = (fetchedAt: string, now: number) =>
	now - Date.parse(fetchedAt) > STALE_AFTER_MS;
