import { expect, test } from '@playwright/test';
import { runOAuthFlow, runSdkFlow, testIp } from '../scripts/mcp-oauth-flow.mjs';

// OAuth acceptance (spec mcp-oauth-site.md §4.6) against the running server: the same flow
// as `npm run mcp:oauth-e2e`, with Playwright's browser playing the user.

test.describe('MCP OAuth', () => {
	// The phone/desktop split doesn't apply; once per run is enough.
	test.beforeEach(() => {
		test.skip(test.info().project.name !== 'desktop', 'API test runs once');
	});

	test('a client discovers, registers, authorizes, calls tools, refreshes, and is revoked', async ({
		baseURL,
		page
	}) => {
		const steps: string[] = [];
		await runOAuthFlow({ baseURL, page, log: (line: string) => steps.push(line) });
		expect(steps.filter((l) => /^\d\./.test(l))).toHaveLength(9);
	});

	test('the MCP SDK client’s OAuthClientProvider completes the flow', async ({ baseURL, page }) => {
		await runSdkFlow({ baseURL, page, log: () => {} });
	});

	test('the pages: sign-in offers the dev login, connect shows the URL, account asks to sign in', async ({
		page
	}) => {
		await page.goto('/sign-in');
		await expect(page.getByRole('button', { name: 'Dev sign-in' })).toBeVisible();
		await page.goto('/connect');
		await expect(page.getByText(/\/api\/mcp$/)).toBeVisible();
		await page.context().clearCookies();
		await page.goto('/account');
		await expect(page.getByText('You’re not signed in.')).toBeVisible();
	});

	test('registration floods get 429 after 10 an hour', async ({ baseURL }) => {
		const ip = testIp();
		const register = () =>
			fetch(new URL('/api/auth/oauth2/register', baseURL), {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
				body: JSON.stringify({
					client_name: 'flood',
					redirect_uris: ['http://127.0.0.1:9876/callback'],
					token_endpoint_auth_method: 'none'
				})
			});
		for (let i = 0; i < 10; i++) expect((await register()).status).toBe(201);
		const limited = await register();
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
	});

	test('sign-in floods get 429 after 20 an hour', async ({ baseURL }) => {
		const ip = testIp();
		// The dev sign-in counts like GitHub's (/sign-in/*) toward the same limit.
		const signIn = () =>
			fetch(new URL('/api/auth/dev/sign-in', baseURL), {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, origin: baseURL! },
				body: '{}'
			});
		for (let i = 0; i < 20; i++) expect((await signIn()).status).toBe(200);
		const limited = await signIn();
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
	});
});
