import { getAuthServer, isConfigured, notConfigured } from '@/lib/auth/server';
import { getStore } from '@/lib/server/source';
import { MCP_REQUEST_LIMITS, rateLimiter } from '@/lib/server/rate-limit';
import { guarded, oauthGate } from '@/lib/mcp/guard';
import { pennTrackMcpHandler } from '@/lib/mcp/server';

// The MCP endpoint, https://<host>/api/mcp (docs/archive/mcp-oauth-site.md §3, §4). Streamable
// HTTP, stateless, behind OAuth: a bearer token from /api/auth, bound to this URL, per-user limits.

export const maxDuration = 30;

let handler: ((req: Request) => Promise<Response>) | undefined;

function mcp(req: Request): Promise<Response> {
	const server = getAuthServer();
	if (!isConfigured(server)) return Promise.resolve(notConfigured(server.missing));
	handler ??= guarded(
		pennTrackMcpHandler(),
		oauthGate(server.auth, server.resource, server.grants),
		rateLimiter(getStore(), 'mcp', MCP_REQUEST_LIMITS)
	);
	return handler(req);
}

export { mcp as GET, mcp as POST, mcp as DELETE };
