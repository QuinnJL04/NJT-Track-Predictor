// Progress of the local collector: observations per day, the last observation, labels per
// departure date and per night, and today's NJT call counts. Prints no secrets.
// Usage: npm run collector:status [-- <env file>]
//   (default env file: $PENNTRACK_ENV, else ../data/run/collector.env)
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

const envFile = process.argv[2] ?? process.env.PENNTRACK_ENV ?? '../data/run/collector.env';
if (!existsSync(envFile)) {
	console.error(`No env file at ${envFile}; pass its path as the first argument.`);
	process.exit(1);
}
process.loadEnvFile(envFile);

const nyDate = (ms) =>
	new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ms));
// Operating day: three hours before the instant, in New York (spec §3.1).
const operatingDay = (ms) => nyDate(ms - 3 * 60 * 60 * 1000);

const now = Date.now();
const today = nyDate(now);
const opDay = operatingDay(now);
const print = (title, rows) => {
	console.log(`\n${title}`);
	if (rows.length) console.table(rows);
	else console.log('  (none yet)');
};

console.log(`Penn Track collector status, ${new Date(now).toISOString()} (New York date ${today})`);

// systemd units, when systemctl is there.
try {
	const units = [
		'penntrack-postgres.service',
		'penntrack-collector.service',
		'penntrack-log.timer',
		'penntrack-labels.timer'
	];
	const states = execFileSync('systemctl', ['--user', 'is-active', ...units], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore']
	}).trim();
	console.log('\nUnits: ' + units.map((u, i) => `${u}=${states.split('\n')[i]}`).join('  '));
} catch (err) {
	const out = String(err.stdout ?? '').trim();
	console.log(`\nUnits: ${out ? out.split('\n').join(' ') : 'systemctl unavailable'}`);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
	const q = async (text) => (await client.query(text)).rows;

	print(
		'Observations per service date (live board, every minute)',
		await q(`SELECT service_date::text AS date, count(*)::int AS trains,
			count(posted_track)::int AS posted, count(first_prediction)::int AS predicted,
			to_char(max(last_seen_at) AT TIME ZONE 'America/New_York', 'HH24:MI:SS') AS last_seen_ny
			FROM track_observations GROUP BY 1 ORDER BY 1`)
	);
	const [last] = await q(`SELECT max(last_seen_at) AS at FROM track_observations`);
	const age = last?.at ? Math.round((now - last.at.getTime()) / 1000) : undefined;
	console.log(`Last observation: ${last?.at ? `${last.at.toISOString()} (${age} s ago)` : 'none'}`);

	print(
		'Labels per departure date (station schedule, nightly 21:00–02:59 New York)',
		await q(`SELECT departure_date::text AS date, count(*)::int AS labels,
			count(DISTINCT line_code)::int AS lines, count(DISTINCT track)::int AS tracks
			FROM track_labels GROUP BY 1 ORDER BY 1`)
	);
	print(
		'Label captures (one row per run)',
		await q(`SELECT to_char(captured_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI') AS run_ny,
			count(*)::int AS labels_last_written FROM track_labels GROUP BY 1 ORDER BY 1`)
	);
	// Operating day (spec §3.1): three hours before the instant, as a New York date.
	const [days] = await q(`SELECT count(DISTINCT ((scheduled_departure - interval '3 hours')
		AT TIME ZONE 'America/New_York')::date)::int AS n FROM track_labels`);
	console.log(`Operating days with labels: ${days?.n ?? 0} (the model needs 14)`);
} finally {
	await client.end();
}

// NJT call counts from the collector's saved store (KV_FILE).
const kvFile = process.env.KV_FILE;
if (kvFile && existsSync(kvFile)) {
	const kv = JSON.parse(readFileSync(kvFile, 'utf8'));
	const count = (key) => (kv[key] && kv[key].expiresAt > now ? JSON.parse(kv[key].value) : 0);
	console.log(`\nNJT calls counted by this collector (calendar date ${today}):`);
	console.log(`  all requests:           ${count(`njt:calls:${today}`)} of 100,000`);
	console.log(
		`  getStationSchedule:     ${count(`njt:station-schedule:calls:${today}`)} of NJT's 5 (cap 4)`
	);
	console.log(
		`  labels attempts (${opDay}): ${count(`njt:station-schedule:calls:${opDay}:labels`)} of 2`
	);
	console.log(
		`  board attempts (${opDay}):  ${count(`njt:station-schedule:calls:${opDay}:board`)} of 2`
	);
	console.log(
		`  token in store:         ${kv['njt:token'] ? 'yes (refreshed)' : 'no (NJT_TOKEN)'}`
	);
	console.log('  Calls made elsewhere (production, captures) are not in these counts.');
} else {
	console.log('\nNo KV_FILE, so no NJT call counts.');
}
