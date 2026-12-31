import { connection } from 'next/server';
import { authorized } from '@/lib/server/cron';
import { getDb } from '@/lib/server/db';
import { runHealth } from '@/lib/server/health';
import type { Db } from '@/lib/server/observations';
import { pgPool } from '@/lib/server/pg';

// The daily data-health check (src/lib/server/health.ts): yesterday's labels and
// observations, whether the minute logger is alive, then a cleanup of expired sign-in tokens.
// Called by .github/workflows/data-health.yml with `Authorization: Bearer $CRON_SECRET`; the
// workflow fails (and GitHub emails the owner) when `ok` is false. Answers 200 whenever the
// checks ran, 401 without the secret, 500 only if the route itself breaks.

export const maxDuration = 30;

export async function GET(request: Request) {
	await connection();
	const headers = { 'cache-control': 'no-store' };
	if (!authorized(request.headers.get('authorization'))) {
		return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
	}

	try {
		const db = getDb();
		const pool = pgPool();
		if (!db || !pool) {
			return Response.json(
				{
					ok: false,
					day: null,
					checks: [{ name: 'database', status: 'fail', detail: 'DATABASE_URL is not set' }],
					cleanup: {}
				},
				{ headers }
			);
		}
		// Data tables over Neon HTTP like the other cron routes; the sign-in tables through the
		// node-postgres pool Better Auth itself uses.
		const authDb: Db = { query: async (text, params) => (await pool.query(text, params)).rows };
		return Response.json(await runHealth({ db, authDb }), { headers });
	} catch (err) {
		console.error('health check failed', err);
		return Response.json({ error: 'Health check failed' }, { status: 500, headers });
	}
}
