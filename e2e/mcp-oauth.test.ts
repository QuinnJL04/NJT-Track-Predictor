import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import {
	approve,
	authorizationRequest,
	runOAuthFlow,
	runSdkFlow,
	testIp
} from '../scripts/mcp-oauth-flow.mjs';

// OAuth acceptance (docs/archive/mcp-oauth-site.md §4.6) against the running server: the same flow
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

/** WCAG A/AA violations on the current page, as `id: targets` lines. */
async function axe(page: Page) {
	const { violations } = await new AxeBuilder({ page })
		.withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
		.analyze();
	return violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`);
}

// The sign-in, consent, account and connect pages, at both sizes and in both themes, in
// every state the OAuth flow shows them: signed out, with an error, mid-consent, signed in.
for (const theme of ['dark', 'light'] as const) {
	test(`auth pages have no accessibility violations (${theme})`, async ({ page, baseURL }) => {
		const ip = testIp();
		await page.setExtraHTTPHeaders({ 'x-forwarded-for': ip });
		await page.addInitScript((t) => localStorage.setItem('penn-track:theme', t), theme);
		const found: Record<string, string[]> = {};
		const scan = async (name: string) => {
			await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
			found[name] = await axe(page);
		};

		await page.goto('/sign-in');
		await expect(page.getByRole('button', { name: 'Dev sign-in' })).toBeVisible();
		await scan('/sign-in');

		await page.goto('/sign-in?error=NOT_ALLOWED');
		await expect(page.getByText(/isn’t on the Penn Track allowlist/)).toBeVisible();
		await scan('/sign-in?error');

		await page.goto('/connect');
		await expect(page.getByText(/\/api\/mcp$/)).toBeVisible();
		await scan('/connect');

		await page.goto('/account');
		await expect(page.getByText('You’re not signed in.')).toBeVisible();
		await scan('/account (signed out)');

		const { url } = await authorizationRequest({ baseURL, ip, name: `a11y ${theme}` });
		await approve(page, url, { onConsent: () => scan('/consent') });

		await page.goto('/account');
		await expect(page.getByRole('list', { name: 'Connected clients' })).toBeVisible();
		await scan('/account (signed in)');

		expect(found).toEqual(Object.fromEntries(Object.keys(found).map((k) => [k, []])));
	});
}
