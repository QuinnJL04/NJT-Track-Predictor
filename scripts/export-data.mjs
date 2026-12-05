// Dumps the training data to CSV for the model: data/labels.csv and data/observations.csv.
// Usage: npm run data:export [-- <dir>]   (default dir: data/, gitignored)
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { neon } from '@neondatabase/serverless';
import { exportCsv } from './export-lib.mjs';

const url = process.env.DATABASE_URL;
if (!url) {
	console.error('DATABASE_URL is not set (put it in .env or the environment)');
	process.exit(1);
}
const dir = process.argv[2] ?? 'data';

const sql = neon(url);
const files = await exportCsv((text) => sql.query(text, []));

mkdirSync(dir, { recursive: true });
for (const [name, { csv, rows }] of Object.entries(files)) {
	writeFileSync(join(dir, name), csv, 'utf8');
	console.error(`Wrote ${rows} rows to ${join(dir, name)}`);
}
