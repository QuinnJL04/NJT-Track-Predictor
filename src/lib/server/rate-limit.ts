import type { KvStore } from './kv';

// Fixed-window limits on the shared key-value store (docs/archive/mcp-oauth-site.md §5). Counts are
// keyed by a subject string, so the caller decides who is being limited: "ip:<address>"
// before sign-in exists, "user:<id>" once OAuth does. With no Redis configured the store is
// this instance's memory, which limits per instance: weaker, but still a limit.

export type RateWindow = { name: string; max: number; ms: number };

/** MCP requests: 60 a minute and 5,000 a day per subject. */
export const MCP_REQUEST_LIMITS: readonly RateWindow[] = [
	{ name: 'minute', max: 60, ms: 60_000 },
	{ name: 'day', max: 5_000, ms: 24 * 60 * 60_000 }
];

/**
 * MCP requests from everyone together: 3,000 a (UTC) day. Sign-up is open, so the per-user
 * limit alone can be multiplied by making more GitHub accounts; this bounds the total.
 * Owners (AUTH_OWNER_GITHUB_LOGINS) are exempt, so a flood can't lock them out.
 */
export const MCP_TOTAL_LIMITS: readonly RateWindow[] = [
	{ name: 'day', max: 3_000, ms: 24 * 60 * 60_000 }
];

/** OAuth client registrations: 10 an hour per IP. */
export const REGISTRATION_LIMITS: readonly RateWindow[] = [
	{ name: 'hour', max: 10, ms: 60 * 60_000 }
];

/** Sign-in attempts: 20 an hour per IP. */
export const SIGN_IN_LIMITS: readonly RateWindow[] = [{ name: 'hour', max: 20, ms: 60 * 60_000 }];

export type RateDecision = { ok: true } | { ok: false; retryAfterSec: number; window: string };

export type RateLimiter = (subject: string) => Promise<RateDecision>;

/**
 * Counts one request for `subject` in every window. Over any limit, Retry-After is the time
 * until every exceeded window has reset. Windows are aligned to the epoch (UTC days).
 */
export function rateLimiter(
	store: KvStore,
	scope: string,
	windows: readonly RateWindow[],
	now: () => number = Date.now
): RateLimiter {
	return async (subject) => {
		const t = now();
		const counts = await Promise.all(
			windows.map(async (w) => {
				const start = Math.floor(t / w.ms) * w.ms;
				const resetsIn = start + w.ms - t;
				const n = await store.incr(`rl:${scope}:${w.name}:${start}:${subject}`, resetsIn);
				return { w, n, resetsIn };
			})
		);
		const over = counts.filter(({ w, n }) => n > w.max);
		if (over.length === 0) return { ok: true };
		const longest = over.reduce((a, b) => (b.resetsIn > a.resetsIn ? b : a));
		return {
			ok: false,
			retryAfterSec: Math.max(1, Math.ceil(longest.resetsIn / 1000)),
			window: longest.w.name
		};
	};
}

/** HTTP 429 with Retry-After. */
export function tooManyRequests(retryAfterSec: number): Response {
	return Response.json(
		{ error: 'rate_limited', error_description: `Too many requests. Retry in ${retryAfterSec} s.` },
		{ status: 429, headers: { 'retry-after': String(retryAfterSec) } }
	);
}

/**
 * The caller's IP address. On Vercel, x-forwarded-for is set by the platform (a client's
 * own value is overwritten), so its first entry is the client. Anywhere else a client can
 * set it, so run behind a proxy that does the same. M2 keys MCP limits by user instead.
 */
export function clientIp(req: Request): string {
	const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
	return forwarded || req.headers.get('x-real-ip')?.trim() || 'unknown';
}
