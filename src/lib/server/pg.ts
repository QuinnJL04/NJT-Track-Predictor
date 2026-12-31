import 'server-only';
import pg from 'pg';
import { DATABASE_URL } from '@/lib/server/env';

let pool: pg.Pool | undefined;

/**
 * The app's one node-postgres pool on DATABASE_URL, created on first use. Better Auth always
 * uses it (its Kysely adapter needs transactions, which Neon's HTTP driver lacks), and so does
 * db.ts when the database is on this machine. On Vercel, DATABASE_URL should be Neon's pooled
 * connection string; each function instance keeps this one small pool.
 */
export function pgPool(): pg.Pool | undefined {
	if (!DATABASE_URL) return undefined;
	pool ??= new pg.Pool({ connectionString: DATABASE_URL, max: 4, idleTimeoutMillis: 10_000 });
	return pool;
}
