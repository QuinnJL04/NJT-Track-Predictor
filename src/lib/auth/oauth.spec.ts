import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	Client,
	StreamableHTTPClientTransport,
	UnauthorizedError,
	type OAuthClientProvider
} from '@modelcontextprotocol/client';
import { signJWT } from 'better-auth/plugins/jwt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot } from '@/lib/types';
import { guarded, oauthGate } from '@/lib/mcp/guard';
import { pennTrackMcpHandler } from '@/lib/mcp/server';
import { memoryStore } from '@/lib/server/kv';
import { normalize, type NjtStationInfo } from '@/lib/server/njt-normalize';
import { MCP_REQUEST_LIMITS, rateLimiter } from '@/lib/server/rate-limit';
import {
	approveInBrowser,
	authorize,
	authServer,
	claimsOf,
	ORIGIN,
	REDIRECT_URI,
	refresh,
	register,
	type TestServer
} from '@/test/oauth';
import { access } from './access';
import { grants } from './grants';
import { authLimits } from './limits';
import { authorizationServerMetadata, protectedResourceMetadata } from './metadata';

// OAuth 2.1 in front of /api/mcp (docs/archive/mcp-oauth-site.md §4.2, §4.6), in process: Better
// Auth on PGlite, the gate, and the MCP handler, driven by plain requests and by the MCP
// client's own OAuth support.

const FETCHED = Date.parse('2026-12-05T22:11:00Z');
const board: BoardSnapshot = normalize(
	JSON.parse(
		readFileSync(
			join(import.meta.dirname, '../../../tests/fixtures/njt-ny-20261205-2211.json'),
			'utf8'
		)
	) as NjtStationInfo,
	FETCHED
);
const MCP_URL = `${ORIGIN}/api/mcp`;

let s: TestServer;
beforeEach(async () => {
	s = await authServer();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** /api/mcp as the route builds it, on the test auth server. */
function mcpEndpoint(server: TestServer = s) {
	return guarded(
		pennTrackMcpHandler({ getBoard: async () => board, now: () => FETCHED, model: 'stub' }),
		oauthGate(server.auth, server.resource, server.grants),
		rateLimiter(memoryStore(), 'mcp', MCP_REQUEST_LIMITS)
	);
}

/** The whole site's routing for the paths an MCP client touches. */
function site(server: TestServer = s) {
	const mcp = mcpEndpoint(server);
	const app = { ...server, devLogin: true };
	return async (url: string | URL, init?: RequestInit): Promise<Response> => {
		const req = new Request(url, init);
		const { pathname } = new URL(req.url);
		const prm = '/.well-known/oauth-protected-resource';
		const asm = '/.well-known/oauth-authorization-server';
		if (pathname.startsWith(prm)) return protectedResourceMetadata(app, pathname.slice(prm.length));
		if (pathname.startsWith(asm))
			return authorizationServerMetadata(app, req, pathname.slice(asm.length));
		if (pathname.startsWith('/api/auth/')) return server.auth.handler(req);
		if (pathname === '/api/mcp') return mcp(req);
		return new Response('Not found', { status: 404 });
	};
}

const initialize = (token?: string) =>
	new Request(MCP_URL, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			...(token ? { authorization: `Bearer ${token}` } : {})
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'raw', version: '0' }
			}
		})
	});

async function connectWithToken(token: string, server: TestServer = s) {
	const endpoint = mcpEndpoint(server);
	const client = new Client({ name: 'penn-track-test', version: '0.0.0' });
	await client.connect(
		new StreamableHTTPClientTransport(new URL(MCP_URL), {
			requestInit: { headers: { authorization: `Bearer ${token}` } },
			fetch: (url, init) => endpoint(new Request(url, init))
		})
	);
	return client;
}

/** Signs a token with the server's own key, as the provider would, but with chosen claims. */
async function mint(claims: Record<string, unknown>) {
	const context = await s.auth.$context;
	const now = Math.floor(Date.now() / 1000);
	return signJWT(
		{ context } as never,
		{
			options: {},
			header: { typ: 'at+jwt' },
			payload: {
				iss: `${ORIGIN}/api/auth`,
				iat: now,
				exp: now + 3600,
				scope: 'mcp:read',
				...claims
			}
		} as never
	) as Promise<string>;
}

const RESOURCE_METADATA = `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`;

describe('discovery', () => {
	it('answers an unauthenticated MCP call with 401 and the resource metadata link', async () => {
		const res = await mcpEndpoint()(initialize());
		expect(res.status).toBe(401);
		const challenge = res.headers.get('www-authenticate') ?? '';
		expect(challenge).toMatch(/^Bearer /);
		expect(challenge).toContain(RESOURCE_METADATA);
		expect(challenge).not.toContain('error=');
	});

	it('serves protected resource metadata (RFC 9728) at the root and path-inserted', async () => {
		const app = site();
		for (const path of ['', '/api/mcp']) {
			const res = await app(`${ORIGIN}/.well-known/oauth-protected-resource${path}`);
			expect(res.status).toBe(200);
			expect(res.headers.get('access-control-allow-origin')).toBe('*');
			expect(await res.json()).toMatchObject({
				resource: MCP_URL,
				authorization_servers: [`${ORIGIN}/api/auth`],
				scopes_supported: ['mcp:read']
			});
		}
		expect((await app(`${ORIGIN}/.well-known/oauth-protected-resource/other`)).status).toBe(404);
	});

	it('serves authorization server metadata (RFC 8414): code + S256 only, DCR', async () => {
		const res = await site()(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`);
		expect(res.status).toBe(200);
		const doc = await res.json();
		expect(doc).toMatchObject({
			issuer: `${ORIGIN}/api/auth`,
			authorization_endpoint: `${ORIGIN}/api/auth/oauth2/authorize`,
			token_endpoint: `${ORIGIN}/api/auth/oauth2/token`,
			registration_endpoint: `${ORIGIN}/api/auth/oauth2/register`,
			response_types_supported: ['code'],
			code_challenge_methods_supported: ['S256']
		});
		expect(doc.grant_types_supported.sort()).toEqual(['authorization_code', 'refresh_token']);
		expect(doc.scopes_supported).toEqual(['mcp:read', 'offline_access']);
		expect((await site()(`${ORIGIN}/.well-known/oauth-authorization-server`)).status).toBe(200);
	});
});

describe('the OAuth flow', () => {
	it('registers, authorizes with PKCE, and calls the tools with a resource-bound token', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id);
		expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
		expect(tokens.refresh_token).toBeTruthy();
		const claims = claimsOf(tokens.access_token);
		expect(claims).toMatchObject({ aud: MCP_URL, azp: client_id, iss: `${ORIGIN}/api/auth` });
		expect(Number(claims.exp) - Number(claims.iat)).toBe(3600);

		const client = await connectWithToken(tokens.access_token);
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name)).toContain('get_departures');
		const result = await client.callTool({ name: 'get_departures', arguments: { line: 'NE' } });
		expect(result.isError).toBeFalsy();
		expect(result.structuredContent).toMatchObject({ station: 'NY' });
		await client.close();
	});

	it('gives a refresh token even to a client that asks only for mcp:read', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id, { scope: 'mcp:read' });
		expect(tokens.refresh_token).toBeTruthy();
	});

	it('remembers consent: a second authorization skips the consent screen', async () => {
		const { client_id } = await register(s);
		const { cookie } = await authorize(s, client_id);
		const query = new URLSearchParams({
			response_type: 'code',
			client_id,
			redirect_uri: REDIRECT_URI,
			code_challenge: 'x'.repeat(43),
			code_challenge_method: 'S256',
			scope: 'mcp:read offline_access',
			resource: s.resource
		});
		const again = await s.handle(`/api/auth/oauth2/authorize?${query}`, { headers: { cookie } });
		const location = new URL(again.headers.get('location') ?? '', ORIGIN);
		expect(location.href.startsWith(REDIRECT_URI)).toBe(true);
		expect(location.searchParams.get('code')).toBeTruthy();
	});

	it('refuses a plain PKCE method and a missing challenge', async () => {
		const { client_id } = await register(s);
		const cases: Record<string, string>[] = [
			{ code_challenge: 'abc', code_challenge_method: 'plain' },
			{}
		];
		for (const extra of cases) {
			const query = new URLSearchParams({
				response_type: 'code',
				client_id,
				redirect_uri: REDIRECT_URI,
				resource: s.resource,
				...extra
			});
			const res = await s.handle(`/api/auth/oauth2/authorize?${query}`);
			const location = new URL(res.headers.get('location') ?? '', ORIGIN);
			expect(location.searchParams.get('error')).toBeTruthy();
			expect(location.searchParams.get('code')).toBeNull();
		}
	});

	it('rotates refresh tokens, and a reused one is refused', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id);
		const first = await refresh(s, client_id, tokens.refresh_token!);
		expect(first.status).toBe(200);
		const rotated = await first.json();
		expect(rotated.refresh_token).toBeTruthy();
		expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
		expect(claimsOf(rotated.access_token).aud).toBe(MCP_URL);
		const client = await connectWithToken(rotated.access_token);
		await client.listTools();
		await client.close();

		expect((await refresh(s, client_id, tokens.refresh_token!)).status).toBe(400);
	});

	it('refuses a token request for a resource other than /api/mcp', async () => {
		const { client_id } = await register(s);
		await expect(authorize(s, client_id, { resource: `${ORIGIN}/api/other` })).rejects.toThrow();
	});
});

describe('the gate', () => {
	it('refuses a token minted for another audience', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id);
		const sub = String(claimsOf(tokens.access_token).sub);
		const valid = await mint({ sub, azp: client_id, aud: MCP_URL });
		expect((await mcpEndpoint()(initialize(valid))).status).toBe(200);

		const other = await mint({ sub, azp: client_id, aud: `${ORIGIN}/api/other` });
		const res = await mcpEndpoint()(initialize(other));
		expect(res.status).toBe(401);
		expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
		expect(res.headers.get('www-authenticate')).toContain(RESOURCE_METADATA);
	});

	it('refuses an expired token', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id);
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.now() + 61 * 60_000);
		const res = await mcpEndpoint()(initialize(tokens.access_token));
		expect(res.status).toBe(401);
		expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
	});

	it('refuses a JWT that is not an OAuth access token', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id);
		const context = await s.auth.$context;
		const sessionLike = (await signJWT(
			{ context } as never,
			{
				options: {},
				payload: {
					sub: claimsOf(tokens.access_token).sub,
					azp: client_id,
					aud: MCP_URL,
					scope: 'mcp:read'
				}
			} as never
		)) as string;
		expect((await mcpEndpoint()(initialize(sessionLike))).status).toBe(401);
	});

	it('refuses a token without mcp:read with 403 insufficient_scope', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id);
		const sub = claimsOf(tokens.access_token).sub;
		const res = await mcpEndpoint()(
			initialize(await mint({ sub, azp: client_id, aud: MCP_URL, scope: 'offline_access' }))
		);
		expect(res.status).toBe(403);
		expect(res.headers.get('www-authenticate')).toContain('insufficient_scope');
	});

	it('refuses garbage and a token from another server', async () => {
		expect((await mcpEndpoint()(initialize('not-a-jwt'))).status).toBe(401);
		const other = await authServer();
		const { client_id } = await register(other);
		const { tokens } = await authorize(other, client_id);
		expect((await mcpEndpoint()(initialize(tokens.access_token))).status).toBe(401);
	});

	it('keys the rate limit by user and hands the tools the auth info', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id);
		const seen: string[] = [];
		const gate = oauthGate(s.auth, s.resource, s.grants);
		const req = initialize(tokens.access_token);
		const caller = await gate(req);
		expect(caller).toMatchObject({
			subject: `user:${claimsOf(tokens.access_token).sub}`,
			githubLogin: null, // the dev user
			auth: { clientId: client_id, scopes: ['mcp:read', 'offline_access'] }
		});
		await guarded(
			async (r) => {
				seen.push((r as Request & { auth?: { clientId: string } }).auth!.clientId);
				return new Response('ok');
			},
			gate,
			async () => ({ ok: true })
		)(initialize(tokens.access_token));
		expect(seen).toEqual([client_id]);
	});
});

describe('revoking', () => {
	it('ends access at once, stops refresh, and survives re-approval', async () => {
		const { client_id } = await register(s, 'Revoke me');
		const { tokens } = await authorize(s, client_id);
		const userId = String(claimsOf(tokens.access_token).sub);
		expect((await mcpEndpoint()(initialize(tokens.access_token))).status).toBe(200);

		const listed = await s.grants.list(userId);
		expect(listed).toEqual([
			expect.objectContaining({
				clientId: client_id,
				name: 'Revoke me',
				lastUsedAt: expect.any(Number)
			})
		]);

		await s.grants.revoke(userId, client_id);
		expect(await s.grants.list(userId)).toEqual([]);
		const res = await mcpEndpoint()(initialize(tokens.access_token));
		expect(res.status).toBe(401);
		expect(res.headers.get('www-authenticate')).toContain(RESOURCE_METADATA);
		expect((await refresh(s, client_id, tokens.refresh_token!)).status).toBe(400);

		// Approving the client again issues new tokens; the old one stays dead.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.now() + 2000);
		const { tokens: fresh } = await authorize(s, client_id);
		expect((await mcpEndpoint()(initialize(fresh.access_token))).status).toBe(200);
		expect((await mcpEndpoint()(initialize(tokens.access_token))).status).toBe(401);
	});

	it('cuts off a user who is no longer allowed in', async () => {
		const { client_id } = await register(s);
		const { tokens } = await authorize(s, client_id);
		// The same server restarted without AUTH_DEV_LOGIN: the dev user is no longer allowed.
		const restarted = { ...s, grants: grants(s.auth, access('', false), s.store) };
		expect((await mcpEndpoint(restarted)(initialize(tokens.access_token))).status).toBe(401);
	});
});

describe('limits', () => {
	it('answers 429 after 10 registrations an hour from one IP', async () => {
		const limit = authLimits(memoryStore());
		const req = (ip: string) =>
			new Request(`${ORIGIN}/api/auth/oauth2/register`, {
				method: 'POST',
				headers: { 'x-forwarded-for': ip }
			});
		for (let i = 0; i < 10; i++) expect(await limit(req('1.1.1.1'))).toBeUndefined();
		const res = await limit(req('1.1.1.1'));
		expect(res?.status).toBe(429);
		expect(Number(res?.headers.get('retry-after'))).toBeGreaterThan(0);
		expect(await limit(req('2.2.2.2'))).toBeUndefined();
	});

	it('answers 429 after 20 sign-in attempts an hour from one IP', async () => {
		const limit = authLimits(memoryStore());
		const req = (path: string) =>
			new Request(`${ORIGIN}/api/auth${path}`, {
				method: 'POST',
				headers: { 'x-forwarded-for': '3.3.3.3' }
			});
		for (let i = 0; i < 10; i++) {
			expect(await limit(req('/sign-in/social'))).toBeUndefined();
			expect(await limit(req('/dev/sign-in'))).toBeUndefined();
		}
		expect((await limit(req('/sign-in/social')))?.status).toBe(429);
		// Other endpoints aren't counted.
		expect(await limit(req('/oauth2/token'))).toBeUndefined();
		expect(await limit(new Request(`${ORIGIN}/api/auth/get-session`))).toBeUndefined();
	});
});

describe('the MCP client’s own OAuth support', () => {
	it('discovers, registers, authorizes, calls tools and refreshes through an OAuthClientProvider', async () => {
		const app = site();
		const fetchFn = (url: string | URL, init?: RequestInit) => app(url, init);
		const stored: Record<string, unknown> = {};
		let callback: URLSearchParams | undefined;
		const provider: OAuthClientProvider = {
			redirectUrl: REDIRECT_URI,
			clientMetadata: {
				client_name: 'SDK client',
				redirect_uris: [REDIRECT_URI],
				token_endpoint_auth_method: 'none'
			},
			clientInformation: () => stored.client as never,
			saveClientInformation: (info) => void (stored.client = info),
			tokens: () => stored.tokens as never,
			saveTokens: (tokens) => void (stored.tokens = tokens),
			saveCodeVerifier: (v) => void (stored.verifier = v),
			codeVerifier: () => stored.verifier as string,
			state: () => 'sdk-state',
			saveDiscoveryState: (state) => void (stored.discovery = state),
			discoveryState: () => stored.discovery as never,
			redirectToAuthorization: async (url) => {
				callback = await approveInBrowser(fetchFn, url);
			}
		};
		const transport = () =>
			new StreamableHTTPClientTransport(new URL(MCP_URL), {
				authProvider: provider,
				fetch: fetchFn
			});

		const first = new Client({ name: 'sdk', version: '0' });
		const t1 = transport();
		await expect(first.connect(t1)).rejects.toBeInstanceOf(UnauthorizedError);
		expect(callback?.get('code')).toBeTruthy();
		await t1.finishAuth(callback!);
		expect((stored.tokens as { refresh_token?: string }).refresh_token).toBeTruthy();

		const client = new Client({ name: 'sdk', version: '0' });
		await client.connect(transport());
		const result = await client.callTool({ name: 'get_departures', arguments: {} });
		expect(result.isError).toBeFalsy();
		await client.close();

		// An hour later the access token has expired; the client refreshes on its own.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.now() + 61 * 60_000);
		const before = (stored.tokens as { access_token: string }).access_token;
		const later = new Client({ name: 'sdk', version: '0' });
		await later.connect(transport());
		await later.listTools();
		expect((stored.tokens as { access_token: string }).access_token).not.toBe(before);
		await later.close();
	});
});
