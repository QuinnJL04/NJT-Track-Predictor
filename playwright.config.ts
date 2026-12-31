import { defineConfig, devices } from '@playwright/test';

// E2E_PORT lets several worktrees run e2e at once without reusing each other's server.
const PORT = Number(process.env.E2E_PORT ?? 3000);

export default defineConfig({
	testDir: 'e2e',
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
		// MCP_DEV_OPEN opens /api/mcp without sign-in (dev only) so e2e can drive it.
		env: { DATA_SOURCE: 'mock', MCP_DEV_OPEN: '1' },
		reuseExistingServer: !process.env.CI,
		timeout: 120_000
	}
});
