// Runs once when the server starts. Loading env.ts here makes its checks fail the start
// itself: a dev-only switch such as AUTH_DEV_LOGIN set in production stops the server
// instead of breaking requests one by one.
export async function register() {
	if (process.env.NEXT_RUNTIME === 'nodejs') await import('./lib/server/env');
}
