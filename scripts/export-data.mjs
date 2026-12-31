// Dumps the training data to CSV for the model: data/labels.csv and data/observations.csv.
// Usage: npm run data:export [-- <dir>]   (default dir: data/, gitignored)
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { databaseUrl, openDb } from './db.mjs';
import { exportCsv } from './export-lib.mjs';

const db = await openDb(databaseUrl());
const dir = process.argv[2] ?? 'data';
const files = await exportCsv(db.query);
await db.close();

mkdirSync(dir, { recursive: true });
for (const [name, { csv, rows }] of Object.entries(files)) {
	writeFileSync(join(dir, name), csv, 'utf8');
	console.error(`Wrote ${rows} rows to ${join(dir, name)}`);
}
