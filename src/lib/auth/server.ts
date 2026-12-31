import 'server-only';
import {
	AUTH_ALLOWED_GITHUB_LOGINS,
	AUTH_DEV_LOGIN,
	BETTER_AUTH_SECRET,
	BETTER_AUTH_URL,
	DATABASE_URL,
	GITHUB_CLIENT_ID,
	GITHUB_CLIENT_SECRET
} from '@/lib/server/env';
import { pgPool } from '@/lib/server/pg';
import { getStore } from '@/lib/server/source';
import { allowlist } from './allowlist';
import { createAuth, mcpResource, type Auth } from './config';
import { grants, type Grants } from './grants';

// The app's one auth instance, built from env on first use (so `next build` never needs the
// secrets). Unconfigured, sign-in is off: the MCP endpoint answers 503 and the pages say so.
//
// Database: node-postgres over TCP, because Better Auth's Kysely adapter needs a driver with
// transactions, which Neon's HTTP driver (db.ts) doesn't give it. The pool is the app's one
// pg pool (pg.ts), shared with db.ts for a local database. On Vercel, use Neon's pooled
// connection string (host with -pooler); one small pool per function instance.

export type AuthServer = { auth: Auth; grants: Grants; resource: string; devLogin: boolean };

type Missing = { missing: string[] };

let built: AuthServer | Missing | undefined;

function build(): AuthServer | Missing {
	const missing = Object.entries({ BETTER_AUTH_SECRET, BETTER_AUTH_URL, DATABASE_URL })
		.filter(([, v]) => !v)
		.map(([k]) => k);
	if (missing.length) return { missing };

	const origin = new URL(BETTER_AUTH_URL!).origin;
	const auth = createAuth({
		origin,
		secret: BETTER_AUTH_SECRET!,
		database: pgPool()!,
		github:
			GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET
				? { clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_CLIENT_SECRET }
				: undefined,
		allowedLogins: AUTH_ALLOWED_GITHUB_LOGINS,
		devLogin: AUTH_DEV_LOGIN
	});
	return {
		auth,
		grants: grants(auth, allowlist(AUTH_ALLOWED_GITHUB_LOGINS, AUTH_DEV_LOGIN), getStore()),
		resource: mcpResource(origin),
		devLogin: AUTH_DEV_LOGIN
	};
}

/** The auth server, or which env vars are missing. */
export function getAuthServer(): AuthServer | Missing {
	built ??= build();
	return built;
}

export const isConfigured = (a: AuthServer | Missing): a is AuthServer => 'auth' in a;

/** Whether GitHub sign-in is available (its app credentials are set). */
export const GITHUB_ENABLED = Boolean(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET);

export function notConfigured(missing: string[]): Response {
	console.error(`auth: sign-in is off; set ${missing.join(', ')}`);
	return Response.json(
		{ error: 'temporarily_unavailable', error_description: 'Sign-in is not configured.' },
		{ status: 503 }
	);
}
