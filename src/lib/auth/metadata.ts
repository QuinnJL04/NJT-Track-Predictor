import { oauthProviderAuthServerMetadata } from '@better-auth/oauth-provider';
import { AUTH_BASE_PATH, MCP_PATH } from './config';
import { isConfigured, notConfigured, type getAuthServer } from './server';

// The two discovery documents MCP clients fetch before signing in. Both are public, so any
// origin may read them (no credentials).

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS' };

type Server = ReturnType<typeof getAuthServer>;

const notFound = () => new Response('Not found', { status: 404 });

function withCors(res: Response): Response {
	const headers = new Headers(res.headers);
	for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
	return new Response(res.body, { status: res.status, headers });
}

export const metadataOptions = () => new Response(null, { status: 204, headers: CORS });

/**
 * RFC 9728 protected resource metadata for /api/mcp. Served at the root and at the
 * path-inserted location (/.well-known/oauth-protected-resource/api/mcp) that the 401
 * challenge names. Better Auth's MCP plugin builds the document.
 */
export async function protectedResourceMetadata(server: Server, suffix: string) {
	if (suffix && suffix !== MCP_PATH) return notFound();
	if (!isConfigured(server)) return notConfigured(server.missing);
	const { origin } = new URL(server.resource);
	const req = new Request(`${origin}/.well-known/oauth-protected-resource${suffix}`);
	return withCors(await server.auth.handler(req));
}

/**
 * RFC 8414 authorization server metadata. The issuer is <origin>/api/auth, so its document
 * lives at /.well-known/oauth-authorization-server/api/auth; the root copy is for clients
 * that only look there.
 */
export async function authorizationServerMetadata(server: Server, req: Request, suffix: string) {
	if (suffix && suffix !== AUTH_BASE_PATH) return notFound();
	if (!isConfigured(server)) return notConfigured(server.missing);
	return oauthProviderAuthServerMetadata(server.auth, { headers: CORS })(req);
}
