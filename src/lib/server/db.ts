import { DATABASE_URL } from '@/lib/server/env';
import { neon } from '@neondatabase/serverless';
import type { Db } from './observations';

let db: Db | undefined;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * True for a Postgres on this machine (the local collector), which Neon's HTTP driver
 * can't reach. Everything else, Neon included, keeps the HTTP driver.
 */
export function isLocalDatabase(url: string): boolean {
	try {
		return LOCAL_HOSTS.has(new URL(url).hostname);
	} catch {
		return false;
	}
}

/**
 * Neon over HTTP (one round trip per query, no pool to keep warm), or node-postgres for a
 * local database. Undefined when DATABASE_URL is unset.
 */
export function getDb(): Db | undefined {
	if (!DATABASE_URL) return undefined;
	if (!db) db = isLocalDatabase(DATABASE_URL) ? localDb(DATABASE_URL) : neonDb(DATABASE_URL);
	return db;
}

function neonDb(url: string): Db {
	const sql = neon(url);
	return { query: (text, params) => sql.query(text, params) };
}

function localDb(url: string): Db {
	// Loaded only here, so the Neon path never pulls in node-postgres.
	const pool = import('pg').then(
		({ default: pg }) => new pg.Pool({ connectionString: url, max: 4 })
	);
	return {
		async query(text, params) {
			const { rows } = await (await pool).query(text, params);
			return rows;
		}
	};
}
