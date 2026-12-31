import { defineConfig, devices } from '@playwright/test';

// E2E_PORT lets several worktrees run e2e at once without reusing each other's server.
const PORT = Number(process.env.E2E_PORT ?? 3000);

export default defineConfig({
	testDir: 'e2e',
	// Applies migration 003 to DATABASE_URL, which sign-in needs.
	globalSetup: './e2e/global-setup.ts',
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 2 : 0,
	reporter: process.env.CI ? [['github'], ['list']] : 'list',
	use: {
		baseURL: `http://localhost:${PORT}`,
		trace: 'retain-on-failure'
	},
	projects: [
		{
			name: 'phone',
			use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 } }
		},
		{
			name: 'desktop',
			use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } }
		}
	],
	webServer: {
		command: `npm run dev -- --port ${PORT}`,
		url: `http://localhost:${PORT}`,
		// Sign-in on, with the dev login (dev only) so e2e can drive the OAuth flow, and
		// DATABASE_URL passed through from the environment. The secret is a fixed test value,
		// not a real one: it only has to match the signing keys it encrypted in the e2e
		// database on earlier runs.
		env: {
			DATA_SOURCE: 'mock',
			AUTH_DEV_LOGIN: '1',
			BETTER_AUTH_URL: `http://localhost:${PORT}`,
			BETTER_AUTH_SECRET: 'e2e-only-not-a-secret-0123456789abcdef'
		},
		reuseExistingServer: !process.env.CI,
		timeout: 120_000
	}
});
