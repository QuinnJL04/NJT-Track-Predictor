import { afterEach, describe, expect, it, vi } from 'vitest';
import { authServer, cookiesOf, ORIGIN, type TestServer } from '@/test/oauth';

// GitHub sign-in and the allowlist (docs/archive/mcp-oauth-site.md §4.3), with GitHub's token and
// profile endpoints mocked: a login on AUTH_ALLOWED_GITHUB_LOGINS gets a user, anyone else
// is sent back to /sign-in with an error and leaves no user or account row behind.

afterEach(() => vi.unstubAllGlobals());

function mockGitHub(profile: { id: number; login: string; email: string }) {
	const realFetch = globalThis.fetch;
	vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.host === 'github.com' && url.pathname === '/login/oauth/access_token') {
			return Response.json({
				access_token: 'gho_test',
				token_type: 'bearer',
				scope: 'read:user,user:email'
			});
		}
		if (url.host === 'api.github.com' && url.pathname === '/user') {
			return Response.json({ ...profile, name: profile.login, avatar_url: '' });
		}
		if (url.host === 'api.github.com' && url.pathname === '/user/emails') {
			return Response.json([{ email: profile.email, primary: true, verified: true }]);
		}
		return realFetch(input, init);
	});
}

/** POST /sign-in/social, then GitHub "redirects back" to the callback with a code. */
async function signInWithGitHub(s: TestServer) {
	const start = await s.handle('/api/auth/sign-in/social', {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin: ORIGIN },
		body: JSON.stringify({
			provider: 'github',
			callbackURL: '/account',
			errorCallbackURL: '/sign-in'
		})
	});
	const { url } = (await start.json()) as { url: string };
	const state = new URL(url).searchParams.get('state')!;
	const callback = await s.handle(`/api/auth/callback/github?code=test-code&state=${state}`, {
		headers: { cookie: cookiesOf(start) }
	});
	return new URL(callback.headers.get('location') ?? '', ORIGIN);
}

const count = async (s: TestServer, table: string) =>
	(await s.pool.pg.query<{ n: number }>(`select count(*)::int as n from "${table}"`)).rows[0].n;

const github = { clientId: 'gh-client', clientSecret: 'gh-secret' };

describe('GitHub sign-in', () => {
	it('lets in an allowlisted login, case-insensitively, and records it', async () => {
		const s = await authServer({ github, allowedLogins: 'someone, quinnjl04' });
		mockGitHub({ id: 1, login: 'QuinnJL04', email: 'quinn@example.com' });
		const landed = await signInWithGitHub(s);
		expect(landed.pathname).toBe('/account');
		const users = await s.pool.pg.query('select "githubLogin" from "user"');
		expect(users.rows).toEqual([{ githubLogin: 'QuinnJL04' }]);
		expect(await count(s, 'account')).toBe(1);
		expect(await count(s, 'session')).toBe(1);
	});

	it('refuses a login that is not on the list, without creating any rows', async () => {
		const s = await authServer({ github, allowedLogins: 'QuinnJL04' });
		mockGitHub({ id: 2, login: 'stranger', email: 'stranger@example.com' });
		const landed = await signInWithGitHub(s);
		expect(landed.pathname).toBe('/sign-in');
		expect(landed.searchParams.get('error')?.toLowerCase()).toBe('not_allowed');
		expect(await count(s, 'user')).toBe(0);
		expect(await count(s, 'account')).toBe(0);
		expect(await count(s, 'session')).toBe(0);
	});

	it('refuses a returning user who was taken off the list', async () => {
		const first = await authServer({ github, allowedLogins: 'QuinnJL04' });
		mockGitHub({ id: 1, login: 'QuinnJL04', email: 'quinn@example.com' });
		expect((await signInWithGitHub(first)).pathname).toBe('/account');

		// Same database, restarted with an allowlist that no longer has the login.
		const { createAuth } = await import('./config');
		const auth = createAuth({
			origin: ORIGIN,
			secret: 'test-secret-'.padEnd(48, 'x'),
			database: first.pool,
			github,
			allowedLogins: 'someone-else',
			devLogin: false
		});
		const later = {
			...first,
			auth,
			handle: (p: string, i?: RequestInit) => auth.handler(new Request(`${ORIGIN}${p}`, i))
		};
		const landed = await signInWithGitHub(later);
		expect(landed.pathname).toBe('/sign-in');
		expect(landed.searchParams.get('error')?.toLowerCase()).toBe('not_allowed');
		expect(await count(first, 'session')).toBe(1);
	});

	it('never lets a user set their own githubLogin', async () => {
		const s = await authServer({ github });
		mockGitHub({ id: 1, login: 'QuinnJL04', email: 'quinn@example.com' });
		const start = await s.handle('/api/auth/sign-in/social', {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: ORIGIN },
			body: JSON.stringify({ provider: 'github', callbackURL: '/account' })
		});
		const state = new URL(((await start.json()) as { url: string }).url).searchParams.get('state');
		const callback = await s.handle(`/api/auth/callback/github?code=c&state=${state}`, {
			headers: { cookie: cookiesOf(start) }
		});
		const res = await s.handle('/api/auth/update-user', {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: cookiesOf(callback) },
			body: JSON.stringify({ githubLogin: 'someone-else' })
		});
		expect(res.status).toBe(404);
		const users = await s.pool.pg.query('select "githubLogin" from "user"');
		expect(users.rows).toEqual([{ githubLogin: 'QuinnJL04' }]);
	});

	it('has no dev sign-in unless AUTH_DEV_LOGIN is on', async () => {
		const s = await authServer({ github, devLogin: false });
		const res = await s.handle('/api/auth/dev/sign-in', {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: ORIGIN },
			body: '{}'
		});
		expect(res.status).toBe(404);
	});
});
