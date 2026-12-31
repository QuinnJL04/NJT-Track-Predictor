// Opens DATABASE_URL for the data scripts: node-postgres for a Postgres on this machine
// (Neon's HTTP driver can't reach localhost), Neon's HTTP driver for anything else.
import { neon } from '@neondatabase/serverless';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

/** Returns `{ query(text), close() }`; `query` resolves to the result rows. */
export async function openDb(url) {
	if (LOCAL_HOSTS.includes(new URL(url).hostname)) {
		const { default: pg } = await import('pg');
		const client = new pg.Client({ connectionString: url });
		await client.connect();
		return { query: async (text) => (await client.query(text)).rows, close: () => client.end() };
	}
	const sql = neon(url);
	return { query: (text) => sql.query(text, []), close: async () => {} };
}

/** DATABASE_URL from the environment (or .env), or exit with a message. */
export function databaseUrl() {
	const url = process.env.DATABASE_URL;
	if (!url) {
		console.error('DATABASE_URL is not set (put it in .env or the environment)');
		process.exit(1);
	}
	return url;
}
