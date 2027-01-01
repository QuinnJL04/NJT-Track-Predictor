import type { AuthInfo } from '@modelcontextprotocol/server';
import { requireMcpAuth } from '@better-auth/mcp';
import { createResourceServerChallenge } from '@better-auth/oauth-provider';
import { APIError } from 'better-auth/api';
import { decodeProtectedHeader, type JWTPayload } from 'jose';
import { tooManyRequests, type RateLimiter } from '@/lib/server/rate-limit';
import { MCP_SCOPE, type Auth } from '@/lib/auth/config';
import type { Grants } from '@/lib/auth/grants';

// What stands in front of the MCP handler: first a gate that decides who is calling (or
// answers for them), then the rate limit for that caller (docs/archive/mcp-oauth-site.md §4, §5).
// No Next.js imports, so the whole chain is tested with plain Requests.

/**
 * Who is calling. `subject` keys their rate limits ("user:<id>"); `auth` reaches the tools;
 * `githubLogin` decides whether the total cap applies (null for the dev user).
 */
export type Caller = { subject: string; auth?: AuthInfo; githubLogin?: string | null };

/** Lets a request through as a caller, or answers it (401, 403) itself. */
export type Gate = (req: Request) => Caller | Response | Promise<Caller | Response>;

/** A 401 with the RFC 9728 challenge, for a token that verified but may no longer be used. */
function invalidToken(req: Request, resource: string, description: string): Response {
	const challenge = createResourceServerChallenge(
		new APIError('UNAUTHORIZED', { error: 'invalid_token', error_description: description }),
		resource,
		{ request: req }
	);
	const headers = new Headers(challenge?.headers);
	headers.set('content-type', 'application/json');
	return new Response(
		JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: description }, id: null }),
		{ status: 401, headers }
	);
}

/**
 * OAuth: the request must carry an access token from our authorization server, signed with
 * its current keys, unexpired, bound to this resource (aud = <origin>/api/mcp) and carrying
 * mcp:read; Better Auth's requireMcpAuth checks all of that and answers failures with
 * `WWW-Authenticate: Bearer resource_metadata=...`. On top of that, the token must be an
 * OAuth access token (typ at+jwt), and its grant must still be live (user not blocked,
 * consent not revoked).
 */
export function oauthGate(auth: Auth, resource: string, grants: Pick<Grants, 'isActive'>): Gate {
	const callers = new WeakMap<Request, Caller>();
	const verify = requireMcpAuth(
		auth,
		async (req: Request, claims: JWTPayload) => {
			const token = req.headers.get('authorization')!.replace(/^\S+\s+/, '');
			if (decodeProtectedHeader(token).typ !== 'at+jwt') {
				return invalidToken(req, resource, 'not an OAuth access token');
			}
			const userId = String(claims.sub);
			const clientId = String(claims.azp);
			const live = await grants.isActive({ userId, clientId, issuedAt: claims.iat ?? 0 });
			if (!live) return invalidToken(req, resource, 'access was revoked');
			callers.set(req, {
				subject: `user:${userId}`,
				githubLogin: live.githubLogin,
				auth: {
					token,
					clientId,
					scopes: typeof claims.scope === 'string' ? claims.scope.split(' ') : [],
					expiresAt: claims.exp,
					resource: new URL(resource),
					extra: { userId }
				}
			});
			return new Response(null, { status: 204 });
		},
		{ resource, requiredScopes: [MCP_SCOPE] }
	);
	return async (req) => {
		const res = await verify(req);
		return callers.get(req) ?? res;
	};
}

/** A limit on everyone's requests together, which callers it skips (`exempt`) aside. */
export type TotalLimit = { limit: RateLimiter; exempt: (caller: Caller) => boolean };

/**
 * The handler behind the gate, the caller's own rate limit and, if given, the total limit.
 * A request refused by the caller's own limit isn't counted toward the total.
 */
export function guarded(
	handler: (req: Request) => Promise<Response>,
	gate: Gate,
	limit: RateLimiter,
	total?: TotalLimit
): (req: Request) => Promise<Response> {
	return async (req) => {
		const caller = await gate(req);
		if (caller instanceof Response) return caller;
		const decision = await limit(caller.subject);
		if (!decision.ok) return tooManyRequests(decision.retryAfterSec);
		if (total && !total.exempt(caller)) {
			const overall = await total.limit('all');
			if (!overall.ok) {
				console.warn('mcp: total daily cap reached; refusing non-owner requests');
				return tooManyRequests(overall.retryAfterSec);
			}
		}
		// mcp-handler hands req.auth to the tools as ctx.http.authInfo.
		if (caller.auth) (req as Request & { auth?: AuthInfo }).auth = caller.auth;
		return handler(req);
	};
}
