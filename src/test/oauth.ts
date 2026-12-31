import { createHash, randomBytes } from 'node:crypto';
import { allowlist } from '@/lib/auth/allowlist';
import { createAuth, mcpResource, type AuthConfig } from '@/lib/auth/config';
import { grants } from '@/lib/auth/grants';
import { memoryStore } from '@/lib/server/kv';
import { migrate, pglitePool } from './pglite-pool';

// An in-process authorization server on PGlite, and the steps a real MCP client takes
// against it, for the OAuth tests.

export const ORIGIN = 'http://localhost:3401';
export const REDIRECT_URI = 'http://127.0.0.1:9876/callback';

export async function authServer(overrides: Partial<AuthConfig> = {}) {
	const pool = pglitePool();
	await migrate(pool.pg, '003_auth.sql');
	const config: AuthConfig = {
		origin: ORIGIN,
		secret: 'test-secret-'.padEnd(48, 'x'),
		database: pool,
		allowedLogins: 'QuinnJL04',
		devLogin: true,
		...overrides
	};
	const auth = createAuth(config);
	const store = memoryStore();
	return {
		auth,
		pool,
		store,
		resource: mcpResource(ORIGIN),
		grants: grants(auth, allowlist(config.allowedLogins, config.devLogin), store),
		/** Better Auth's handler, as /api/auth/[...all] serves it. */
		handle: (path: string, init?: RequestInit) =>
			auth.handler(new Request(`${ORIGIN}${path}`, init))
	};
}

export type TestServer = Awaited<ReturnType<typeof authServer>>;

export function pkce() {
	const verifier = randomBytes(32).toString('base64url');
	return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

const json = (body: unknown): RequestInit => ({
	method: 'POST',
	headers: { 'content-type': 'application/json', origin: ORIGIN },
	body: JSON.stringify(body)
});

const form = (body: Record<string, string>): RequestInit => ({
	method: 'POST',
	headers: { 'content-type': 'application/x-www-form-urlencoded' },
	body: new URLSearchParams(body)
});

export const cookiesOf = (res: Response) =>
	res.headers
		.getSetCookie()
		.map((c) => c.split(';')[0])
		.join('; ');

/** RFC 7591 registration, as an MCP client does it: public client, loopback redirect. */
export async function register(s: TestServer, name = 'Test agent') {
	const res = await s.handle(
		'/api/auth/oauth2/register',
		json({
			client_name: name,
			redirect_uris: [REDIRECT_URI],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token']
		})
	);
	if (res.status !== 201) throw new Error(`register: ${res.status} ${await res.text()}`);
	return (await res.json()) as { client_id: string };
}

/**
 * Authorization code + PKCE through the dev sign-in and the consent screen, then the code
 * exchange. Returns the token response.
 */
export async function authorize(
	s: TestServer,
	clientId: string,
	opts: { resource?: string; scope?: string } = {}
) {
	const { verifier, challenge } = pkce();
	const query = new URLSearchParams({
		response_type: 'code',
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		code_challenge: challenge,
		code_challenge_method: 'S256',
		state: 'state-1',
		scope: opts.scope ?? 'mcp:read offline_access',
		resource: opts.resource ?? s.resource
	});
	const start = await s.handle(`/api/auth/oauth2/authorize?${query}`);
	const login = new URL(start.headers.get('location') ?? '', ORIGIN);
	if (login.pathname !== '/sign-in') throw new Error(`authorize: went to ${login}`);

	const signIn = await s.handle(
		'/api/auth/dev/sign-in',
		json({ oauth_query: login.search.slice(1) })
	);
	const cookie = cookiesOf(signIn);
	const consentUrl = new URL(((await signIn.json()) as { url: string }).url, ORIGIN);
	if (consentUrl.pathname !== '/consent') throw new Error(`sign-in: went to ${consentUrl}`);

	const consent = await s.handle('/api/auth/oauth2/consent', {
		...json({ accept: true, oauth_query: consentUrl.search.slice(1) }),
		headers: { 'content-type': 'application/json', origin: ORIGIN, cookie }
	});
	const back = new URL(((await consent.json()) as { url: string }).url);
	const code = back.searchParams.get('code');
	if (!code) throw new Error(`consent: ${back}`);

	const token = await s.handle(
		'/api/auth/oauth2/token',
		form({
			grant_type: 'authorization_code',
			code,
			redirect_uri: REDIRECT_URI,
			client_id: clientId,
			code_verifier: verifier,
			resource: opts.resource ?? s.resource
		})
	);
	if (token.status !== 200) throw new Error(`token: ${token.status} ${await token.text()}`);
	return {
		cookie,
		tokens: (await token.json()) as {
			access_token: string;
			refresh_token?: string;
			expires_in: number;
			token_type: string;
			scope: string;
		}
	};
}

export async function refresh(s: TestServer, clientId: string, refreshToken: string) {
	return s.handle(
		'/api/auth/oauth2/token',
		form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId })
	);
}

export const claimsOf = (jwt: string) =>
	JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as Record<string, unknown>;

/**
 * Plays the user's part of a browser redirect: follows an authorization URL through the dev
 * sign-in and the consent screen, and returns the callback's query (code, state, iss).
 */
export async function approveInBrowser(
	fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
	authorizationUrl: URL
): Promise<URLSearchParams> {
	const start = await fetchFn(authorizationUrl.href, { redirect: 'manual' });
	const login = new URL(start.headers.get('location') ?? '', ORIGIN);
	const signIn = await fetchFn(
		`${ORIGIN}/api/auth/dev/sign-in`,
		json({ oauth_query: login.search.slice(1) })
	);
	const cookie = cookiesOf(signIn);
	const consentUrl = new URL(((await signIn.json()) as { url: string }).url, ORIGIN);
	const consent = await fetchFn(`${ORIGIN}/api/auth/oauth2/consent`, {
		...json({ accept: true, oauth_query: consentUrl.search.slice(1) }),
		headers: { 'content-type': 'application/json', origin: ORIGIN, cookie }
	});
	return new URL(((await consent.json()) as { url: string }).url).searchParams;
}
