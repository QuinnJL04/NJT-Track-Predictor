import 'server-only';

// Every environment variable the server reads, checked in one place. Next.js loads `.env`
// into process.env in dev; on Vercel they come from the project settings. Nothing here is
// prefixed NEXT_PUBLIC_, so none of it can reach the browser, and `server-only` makes the
// build fail if a client component ever imports this file.

const optional = (name: string) => process.env[name] || undefined;

function dataSource(): 'mock' | 'njt' {
	const source = process.env.DATA_SOURCE || 'mock';
	if (source !== 'mock' && source !== 'njt') {
		throw new Error('DATA_SOURCE must be "mock" or "njt"');
	}
	return source;
}

/** Where the board comes from: "mock" (default) or "njt". */
export const DATA_SOURCE = dataSource();

/** NJ Transit rail API credentials. */
export const NJT_USERNAME = optional('NJT_USERNAME');
export const NJT_PASSWORD = optional('NJT_PASSWORD');
/** Optional pre-issued RailData token, seeding the shared token store. */
export const NJT_TOKEN = optional('NJT_TOKEN');

// Upstash Redis shares the NJT token, board and daily call count across serverless
// instances. Unset, each instance keeps its own in memory (fine for dev). The Vercel
// integration may name them KV_REST_API_* instead.
export const UPSTASH_REDIS_REST_URL = optional('UPSTASH_REDIS_REST_URL');
export const UPSTASH_REDIS_REST_TOKEN = optional('UPSTASH_REDIS_REST_TOKEN');
export const KV_REST_API_URL = optional('KV_REST_API_URL');
export const KV_REST_API_TOKEN = optional('KV_REST_API_TOKEN');

/** Postgres (Neon) connection string for training data; logging is off when unset. */
export const DATABASE_URL = optional('DATABASE_URL');
/** Bearer token required by /api/cron/log (Vercel Cron sends it automatically). */
export const CRON_SECRET = optional('CRON_SECRET');

// Sign-in for the MCP server (docs/archive/mcp-oauth-site.md §4.5). Better Auth issues the OAuth
// tokens; GitHub is the only identity provider. Sign-in is off unless the secret, the public
// URL and the database are all set (lib/auth/server.ts).

/** Signs sessions and the OAuth signed queries. Generate with: openssl rand -base64 32 */
export const BETTER_AUTH_SECRET = optional('BETTER_AUTH_SECRET');
/** The site's public origin, e.g. https://penn-track.example. The MCP resource is <this>/api/mcp. */
export const BETTER_AUTH_URL = optional('BETTER_AUTH_URL');
/** The GitHub OAuth App's credentials. Without them only the dev sign-in exists. */
export const GITHUB_CLIENT_ID = optional('GITHUB_CLIENT_ID');
export const GITHUB_CLIENT_SECRET = optional('GITHUB_CLIENT_SECRET');
/** GitHub logins refused sign-in, comma-separated, case-insensitive. Anyone else may sign in. */
export const AUTH_BLOCKED_GITHUB_LOGINS = process.env.AUTH_BLOCKED_GITHUB_LOGINS ?? '';
/** GitHub logins exempt from the total MCP cap, comma-separated. Default: QuinnJL04. */
export const AUTH_OWNER_GITHUB_LOGINS = process.env.AUTH_OWNER_GITHUB_LOGINS ?? 'QuinnJL04';

/**
 * A development-only switch: true when `name` is "1". Any value at all is refused in
 * production (the server won't start), so a dev shortcut can never reach a deployment.
 */
export function devOnlyFlag(
	name: string,
	env: Record<string, string | undefined> = process.env
): boolean {
	const value = env[name];
	if (!value) return false;
	if (env.NODE_ENV === 'production') {
		throw new Error(`${name} is for local development only; unset it in production`);
	}
	return value === '1';
}

/**
 * AUTH_DEV_LOGIN=1 adds a "Dev sign-in" button that signs in as a fixed local user without
 * GitHub, so the OAuth flow can be tested locally and in e2e (docs/archive/mcp-oauth-site.md §4.5).
 */
export const AUTH_DEV_LOGIN = devOnlyFlag('AUTH_DEV_LOGIN');
