import { clientIp, tooManyRequests, type RateLimiter } from '@/lib/server/rate-limit';

// What stands in front of the MCP handler: first a gate that decides who is calling (or
// answers for them), then the rate limit for that caller (spec mcp-oauth-site.md §3.4, §5).
// No Next.js imports, so the whole chain is tested with plain Requests.

/** Who is calling. `subject` keys their rate limits: "ip:<address>" now, "user:<id>" in M2. */
export type Caller = { subject: string };

/** Lets a request through as a caller, or answers it (401, 403) itself. */
export type Gate = (req: Request) => Caller | Response | Promise<Caller | Response>;

export function unauthorized(description: string): Response {
	return Response.json(
		{ error: 'unauthorized', error_description: description },
		{ status: 401, headers: { 'www-authenticate': 'Bearer realm="penn-track"' } }
	);
}

/**
 * Before OAuth exists: closed to everyone, unless MCP_DEV_OPEN opened it for local testing,
 * in which case callers are told apart by IP.
 */
export function devOpenGate(open: boolean): Gate {
	return (req) =>
		open
			? { subject: `ip:${clientIp(req)}` }
			: unauthorized('Sign-in is not available yet. Set MCP_DEV_OPEN=1 to test locally.');
}

/** The handler behind the gate and the caller's rate limit. */
export function guarded(
	handler: (req: Request) => Promise<Response>,
	gate: Gate,
	limit: RateLimiter
): (req: Request) => Promise<Response> {
	return async (req) => {
		const caller = await gate(req);
		if (caller instanceof Response) return caller;
		const decision = await limit(caller.subject);
		if (!decision.ok) return tooManyRequests(decision.retryAfterSec);
		return handler(req);
	};
}
