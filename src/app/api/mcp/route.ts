import { parseLogins } from '@/lib/auth/access';
import { getAuthServer, isConfigured, notConfigured } from '@/lib/auth/server';
import { AUTH_OWNER_GITHUB_LOGINS } from '@/lib/server/env';
import { getStore } from '@/lib/server/source';
import { MCP_REQUEST_LIMITS, MCP_TOTAL_LIMITS, rateLimiter } from '@/lib/server/rate-limit';
import { guarded, oauthGate } from '@/lib/mcp/guard';
import { pennTrackMcpHandler } from '@/lib/mcp/server';

// The MCP endpoint, https://<host>/api/mcp (docs/archive/mcp-oauth-site.md §3, §4). Streamable
// HTTP, stateless, behind OAuth: a bearer token from /api/auth, bound to this URL, per-user
// limits, and a total daily cap that owners (AUTH_OWNER_GITHUB_LOGINS) skip.

export const maxDuration = 30;

let handler: ((req: Request) => Promise<Response>) | undefined;

function mcp(req: Request): Promise<Response> {
	const server = getAuthServer();
	if (!isConfigured(server)) return Promise.resolve(notConfigured(server.missing));
	if (!handler) {
		const store = getStore();
		const owners = parseLogins(AUTH_OWNER_GITHUB_LOGINS);
		handler = guarded(
			pennTrackMcpHandler(),
			oauthGate(server.auth, server.resource, server.grants),
			rateLimiter(store, 'mcp', MCP_REQUEST_LIMITS),
			{
				limit: rateLimiter(store, 'mcp-total', MCP_TOTAL_LIMITS),
				exempt: (caller) => !!caller.githubLogin && owners.has(caller.githubLogin.toLowerCase())
			}
		);
	}
	return handler(req);
}

export { mcp as GET, mcp as POST, mcp as DELETE };
