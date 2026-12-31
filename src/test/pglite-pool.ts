import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

// PGlite dressed as a node-postgres Pool, which is all Kysely's PostgresDialect (and so
// Better Auth) needs: connect() → { query, release }, and end(). PGlite is one session, so
// connections are handed out one at a time; a transaction can't interleave with other queries.

type Client = {
	query: (
		sql: string,
		params?: unknown[]
	) => Promise<{ rows: unknown[]; rowCount: number; command: string }>;
	release: () => void;
};

export type PglitePool = {
	pg: PGlite;
	connect: () => Promise<Client>;
	end: () => Promise<void>;
};

export function pglitePool(pg: PGlite = new PGlite()): PglitePool {
	let queue: Promise<void> = Promise.resolve();
	const client = (done: () => void): Client => ({
		async query(sql, params) {
			const result = await pg.query(sql, params);
			return {
				rows: result.rows,
				rowCount: result.affectedRows ?? result.rows.length,
				command: sql.trim().split(/\s+/)[0].toUpperCase()
			};
		},
		release: done
	});
	return {
		pg,
		connect() {
			let release!: () => void;
			const mine = new Promise<void>((resolve) => (release = resolve));
			const turn = queue.then(() => client(release));
			queue = queue.then(() => mine);
			return turn;
		},
		end: async () => {}
	};
}

/** Applies a migration file from migrations/ to a PGlite database. */
export async function migrate(pg: PGlite, file: string): Promise<void> {
	await pg.exec(readFileSync(join(import.meta.dirname, '../../migrations', file), 'utf8'));
}
