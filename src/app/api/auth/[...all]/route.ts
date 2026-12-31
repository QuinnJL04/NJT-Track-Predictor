import { getAuthServer, isConfigured, notConfigured } from '@/lib/auth/server';
import { authLimits } from '@/lib/auth/limits';
import { getStore } from '@/lib/server/source';

// Better Auth: GitHub (and dev) sign-in, and the OAuth 2.1 endpoints MCP clients use
// (/api/auth/oauth2/register, authorize, token, revoke, ...). docs/archive/mcp-oauth-site.md §4.

const limited = authLimits(getStore());

async function handler(req: Request): Promise<Response> {
	const server = getAuthServer();
	if (!isConfigured(server)) return notConfigured(server.missing);
	return (await limited(req)) ?? server.auth.handler(req);
}

export { handler as GET, handler as POST };
