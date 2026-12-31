import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

// Sign-in needs Postgres. The e2e server uses DATABASE_URL (a throwaway database: CI starts
// one, locally start your own); this applies migration 003 to it first. It's idempotent.
export default async function globalSetup() {
	const url = process.env.DATABASE_URL;
	if (!url) {
		throw new Error(
			'e2e needs DATABASE_URL pointing at a throwaway Postgres (sign-in stores its data there)'
		);
	}
	const client = new Client({ connectionString: url });
	await client.connect();
	try {
		await client.query(
			readFileSync(join(import.meta.dirname, '../migrations/003_auth.sql'), 'utf8')
		);
	} finally {
		await client.end();
	}
}
