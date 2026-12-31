// What a real MCP client does to reach Penn Track's MCP server, against a running server
// started with AUTH_DEV_LOGIN=1 (docs/archive/mcp-oauth-site.md §4.6). The HTTP steps use fetch;
// a Playwright page plays the user (dev sign-in, consent, revoke on /account).
// Used by scripts/mcp-oauth-e2e.mjs and e2e/mcp-oauth.test.ts.
import { createHash, randomBytes } from 'node:crypto';
import {
	Client,
	StreamableHTTPClientTransport,
	UnauthorizedError
} from '@modelcontextprotocol/client';

const REDIRECT_URI = 'http://127.0.0.1:9876/callback';

/**
 * Rate limits are per IP and the local server sees every run as the same address, so each
 * run presents its own (from the documentation range) to stay clear of earlier runs' counts.
 */
export const testIp = () => `198.51.100.${1 + Math.floor(Math.random() * 254)}`;

function check(ok, message) {
	if (!ok) throw new Error(`FAILED: ${message}`);
}

const pkce = () => {
	const verifier = randomBytes(32).toString('base64url');
	return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

async function initialize(mcpUrl, token) {
	return fetch(mcpUrl, {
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
				clientInfo: { name: 'oauth-e2e', version: '0' }
			}
		})
	});
}

/**
 * Sends the browser to an authorization URL, signs in with the dev button, allows on the
 * consent screen, and returns the query the client's redirect URI received. `onConsent`
 * runs while the consent screen shows, before Allow.
 */
export async function approve(page, authorizationUrl, { onConsent } = {}) {
	let callback;
	await page.route(`${REDIRECT_URI}**`, (route) => {
		callback = new URL(route.request().url()).searchParams;
		return route.fulfill({ status: 200, contentType: 'text/plain', body: 'Authorized.' });
	});
	await page.goto(String(authorizationUrl));
	// Already signed in (an earlier flow in the same browser), it goes straight to consent.
	await page.waitForURL(/\/(sign-in|consent)\?/);
	if (new URL(page.url()).pathname === '/sign-in') {
		await page.getByRole('button', { name: 'Dev sign-in' }).click();
		await page.waitForURL(/\/consent\?/);
	}
	await page.getByRole('heading', { name: /wants to read Penn Track departures/ }).waitFor();
	await onConsent?.();
	await page.getByRole('button', { name: 'Allow' }).click();
	await page.waitForURL(`${REDIRECT_URI}**`);
	await page.unroute(`${REDIRECT_URI}**`);
	check(callback?.get('code'), 'the redirect URI received a code');
	return callback;
}

/** The whole flow, step by step. Throws on the first failure. */
export async function runOAuthFlow({ baseURL, page, log = console.log }) {
	const base = new URL(baseURL).origin;
	const mcpUrl = `${base}/api/mcp`;
	const ip = testIp();
	await page.setExtraHTTPHeaders({ 'x-forwarded-for': ip });

	// 1. No token: 401 pointing at the resource metadata.
	const unauth = await initialize(mcpUrl);
	const challenge = unauth.headers.get('www-authenticate') ?? '';
	check(unauth.status === 401, `unauthenticated call is 401 (got ${unauth.status})`);
	const prmUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
	check(prmUrl, `WWW-Authenticate names resource_metadata (got "${challenge}")`);
	log(`1. POST /api/mcp without a token → 401, ${challenge}`);

	// 2. Both metadata documents.
	const prm = await (await fetch(prmUrl)).json();
	check(prm.resource === mcpUrl, `protected resource is ${mcpUrl}`);
	const issuer = prm.authorization_servers?.[0];
	const issuerPath = new URL(issuer).pathname.replace(/\/$/, '');
	const asmUrl = `${new URL(issuer).origin}/.well-known/oauth-authorization-server${issuerPath}`;
	const asm = await (await fetch(asmUrl)).json();
	check(asm.issuer === issuer, 'authorization server metadata names the same issuer');
	check(asm.code_challenge_methods_supported?.join() === 'S256', 'PKCE is S256 only');
	check(asm.registration_endpoint, 'dynamic registration is offered');
	log(`2. ${prmUrl} → resource ${prm.resource}, authorization server ${issuer}`);
	log(`   ${asmUrl} → token ${asm.token_endpoint}, grants ${asm.grant_types_supported}`);

	// 3. Dynamic client registration.
	const clientName = `OAuth e2e ${Date.now()}`;
	const registered = await fetch(asm.registration_endpoint, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
		body: JSON.stringify({
			client_name: clientName,
			redirect_uris: [REDIRECT_URI],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token']
		})
	});
	check(registered.status === 201, `registration is 201 (got ${registered.status})`);
	const { client_id: clientId } = await registered.json();
	log(`3. registered "${clientName}" → client_id ${clientId}`);

	// 4. Authorization code + PKCE through dev sign-in and consent.
	const { verifier, challenge: codeChallenge } = pkce();
	const authorizeUrl = new URL(asm.authorization_endpoint);
	authorizeUrl.search = new URLSearchParams({
		response_type: 'code',
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		code_challenge: codeChallenge,
		code_challenge_method: 'S256',
		state: 'e2e-state',
		scope: prm.scopes_supported.join(' '),
		resource: prm.resource
	}).toString();
	const callback = await approve(page, authorizeUrl);
	check(callback.get('state') === 'e2e-state', 'state round-trips');
	check(callback.get('iss') === issuer, 'the response names the issuer (RFC 9207)');
	log(`4. authorize → /sign-in → Dev sign-in → /consent → Allow → code (state, iss ok)`);

	// 5. Code for tokens.
	const tokenRes = await fetch(asm.token_endpoint, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code: callback.get('code'),
			redirect_uri: REDIRECT_URI,
			client_id: clientId,
			code_verifier: verifier,
			resource: prm.resource
		})
	});
	check(tokenRes.status === 200, `token exchange is 200 (got ${tokenRes.status})`);
	const tokens = await tokenRes.json();
	const claims = claimsOf(tokens.access_token);
	check(claims.aud === mcpUrl, `access token audience is ${mcpUrl}`);
	check(tokens.expires_in === 3600, 'access token lasts an hour');
	check(tokens.refresh_token, 'a refresh token is issued');
	log(`5. token → ${tokens.token_type}, expires_in ${tokens.expires_in}, aud ${claims.aud}`);

	// 6. The tools, with the token.
	const client = new Client({ name: 'oauth-e2e', version: '0' });
	await client.connect(
		new StreamableHTTPClientTransport(new URL(mcpUrl), {
			requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } }
		})
	);
	const { tools } = await client.listTools();
	const departures = await client.callTool({ name: 'get_departures', arguments: { limit: 3 } });
	check(!departures.isError, 'get_departures succeeds');
	check(departures.structuredContent?.station === 'NY', 'get_departures returns the NY board');
	await client.close();
	log(
		`6. tools/list → ${tools.map((t) => t.name).join(', ')}; get_departures → ` +
			`${departures.structuredContent.departures.length} trains`
	);

	// 7. Refresh: a new pair, the old refresh token spent.
	const refreshRes = await fetch(asm.token_endpoint, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			refresh_token: tokens.refresh_token,
			client_id: clientId
		})
	});
	check(refreshRes.status === 200, `refresh is 200 (got ${refreshRes.status})`);
	const refreshed = await refreshRes.json();
	check(refreshed.refresh_token !== tokens.refresh_token, 'the refresh token rotated');
	check((await initialize(mcpUrl, refreshed.access_token)).status === 200, 'new token works');
	log('7. refresh → new access and refresh tokens; the new access token works');

	// 8. Revoke on /account.
	await page.goto(`${base}/account`);
	const row = page.getByRole('listitem').filter({ hasText: clientName });
	await row.getByRole('button', { name: 'Revoke' }).click();
	await row.waitFor({ state: 'detached' });
	log(`8. /account → Revoke "${clientName}"`);

	// 9. Nothing works any more.
	const after = await initialize(mcpUrl, refreshed.access_token);
	check(after.status === 401, `the next call is 401 (got ${after.status})`);
	check(
		/error="invalid_token"/.test(after.headers.get('www-authenticate') ?? ''),
		'and says invalid_token'
	);
	const refreshAfter = await fetch(asm.token_endpoint, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			refresh_token: refreshed.refresh_token,
			client_id: clientId
		})
	});
	check(
		refreshAfter.status === 400,
		`refresh after revoke is refused (got ${refreshAfter.status})`
	);
	log(`9. after revoke: MCP call → 401 invalid_token; refresh → ${refreshAfter.status}`);

	// A token for another resource is never issued (asked as the signed-in user).
	const otherUrl = new URL(authorizeUrl);
	otherUrl.searchParams.set('resource', `${base}/api/other`);
	const cookie = (await page.context().cookies(base)).map((c) => `${c.name}=${c.value}`).join('; ');
	const other = await fetch(otherUrl, { redirect: 'manual', headers: { cookie } });
	// A fetch (not a navigation) gets the redirect as JSON.
	const otherTarget = other.headers.get('location') ?? (await other.json()).url;
	const otherError = new URL(otherTarget, base).searchParams.get('error');
	check(otherError === 'invalid_target', `another resource is invalid_target (got ${otherError})`);
	log(`   authorize for ${base}/api/other → ${otherError}`);

	return { clientId, tools: tools.map((t) => t.name) };
}

/**
 * The MCP SDK client's own OAuth support (an OAuthClientProvider), as real agents use it:
 * it discovers, registers and authorizes by itself; the page only plays the user.
 */
export async function runSdkFlow({ baseURL, page, log = console.log }) {
	const mcpUrl = new URL('/api/mcp', baseURL);
	await page.setExtraHTTPHeaders({ 'x-forwarded-for': testIp() });
	const stored = {};
	let callback;
	const provider = {
		redirectUrl: REDIRECT_URI,
		clientMetadata: {
			client_name: `SDK e2e ${Date.now()}`,
			redirect_uris: [REDIRECT_URI],
			grant_types: ['authorization_code', 'refresh_token'],
			token_endpoint_auth_method: 'none'
		},
		clientInformation: () => stored.client,
		saveClientInformation: (info) => void (stored.client = info),
		tokens: () => stored.tokens,
		saveTokens: (tokens) => void (stored.tokens = tokens),
		saveCodeVerifier: (v) => void (stored.verifier = v),
		codeVerifier: () => stored.verifier,
		saveDiscoveryState: (s) => void (stored.discovery = s),
		discoveryState: () => stored.discovery,
		state: () => 'sdk-e2e',
		redirectToAuthorization: async (url) => {
			callback = await approve(page, url);
		}
	};
	const transport = () => new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });

	const first = transport();
	try {
		await new Client({ name: 'sdk-e2e', version: '0' }).connect(first);
		throw new Error('FAILED: the first connect should need authorization');
	} catch (err) {
		if (!(err instanceof UnauthorizedError)) throw err;
	}
	await first.finishAuth(callback);
	check(stored.tokens?.refresh_token, 'the SDK client got a refresh token');

	const client = new Client({ name: 'sdk-e2e', version: '0' });
	await client.connect(transport());
	const lines = await client.callTool({ name: 'list_lines', arguments: {} });
	check(!lines.isError, 'list_lines succeeds through the SDK client');
	await client.close();
	log(
		`SDK OAuthClientProvider: discovered, registered ${stored.client.client_id}, authorized, ` +
			`list_lines → ${lines.structuredContent.lines.length} lines`
	);
}

/** Registers a public client and builds an authorization request (PKCE) for it. */
export async function authorizationRequest({ baseURL, ip, name = `e2e ${Date.now()}` }) {
	const base = new URL(baseURL).origin;
	const registered = await fetch(`${base}/api/auth/oauth2/register`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
		body: JSON.stringify({
			client_name: name,
			redirect_uris: [REDIRECT_URI],
			token_endpoint_auth_method: 'none'
		})
	});
	check(registered.status === 201, `registration is 201 (got ${registered.status})`);
	const { client_id: clientId } = await registered.json();
	const { verifier, challenge } = pkce();
	const resource = `${base}/api/mcp`;
	const url = new URL(`${base}/api/auth/oauth2/authorize`);
	url.search = new URLSearchParams({
		response_type: 'code',
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		code_challenge: challenge,
		code_challenge_method: 'S256',
		scope: 'mcp:read',
		resource
	}).toString();
	return { clientId, verifier, resource, url };
}

/** Registers a client and authorizes it through the browser; returns its access token. */
export async function getAccessToken({ baseURL, page }) {
	const base = new URL(baseURL).origin;
	const ip = testIp();
	await page.setExtraHTTPHeaders({ 'x-forwarded-for': ip });
	const { clientId, verifier, resource, url } = await authorizationRequest({ baseURL, ip });
	const callback = await approve(page, url);
	const res = await fetch(`${base}/api/auth/oauth2/token`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code: callback.get('code'),
			redirect_uri: REDIRECT_URI,
			client_id: clientId,
			code_verifier: verifier,
			resource
		})
	});
	check(res.status === 200, `token exchange is 200 (got ${res.status})`);
	return (await res.json()).access_token;
}
