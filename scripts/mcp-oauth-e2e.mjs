// The OAuth acceptance run (docs/archive/mcp-oauth-site.md §4.6) against a running server, the way
// a real MCP client does it, with a headless browser playing the user. Start the server with
// sign-in configured and the dev login on, e.g.:
//
//   DATA_SOURCE=mock AUTH_DEV_LOGIN=1 BETTER_AUTH_URL=http://localhost:3401 \
//     BETTER_AUTH_SECRET=$(openssl rand -base64 32) DATABASE_URL=postgres://... \
//     npm run dev -- --port 3401
//   npm run mcp:oauth-e2e -- http://localhost:3401
//
// Prints each step; exits non-zero on the first failure.
import { chromium } from '@playwright/test';
import { runOAuthFlow, runSdkFlow } from './mcp-oauth-flow.mjs';

const baseURL = process.argv[2] ?? 'http://localhost:3401';
const browser = await chromium.launch();
try {
	const page = await browser.newPage();
	await runOAuthFlow({ baseURL, page });
	const sdkPage = await browser.newPage();
	await runSdkFlow({ baseURL, page: sdkPage });
	console.log('\nOK: the OAuth flow works end to end.');
} catch (err) {
	console.error(err);
	process.exitCode = 1;
} finally {
	await browser.close();
}
