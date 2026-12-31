// How much training data there is: observations and labels per day, the latest timestamps,
// and operating days toward the model's 14. Read-only; prints no secrets.
// Usage: npm run data:status   (uses DATABASE_URL from the environment or .env)
import { databaseUrl, openDb } from './db.mjs';

const db = await openDb(databaseUrl());
const table = (title, rows) => {
	console.log(`\n${title}`);
	if (rows.length) console.table(rows);
	else console.log('  (none yet)');
};
const ny = (column) => `to_char(${column} AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI')`;

try {
	table(
		'Observations per service date (live board, from /api/cron/log)',
		await db.query(`SELECT service_date::text AS date, count(*)::int AS trains,
			count(posted_track)::int AS posted, ${ny('max(last_seen_at)')} AS last_seen_ny
			FROM track_observations GROUP BY 1 ORDER BY 1 DESC LIMIT 14`)
	);
	table(
		'Labels per departure date (station schedule, from /api/cron/labels)',
		await db.query(`SELECT departure_date::text AS date, count(*)::int AS labels,
			${ny('max(scheduled_departure)')} AS last_departure_ny,
			${ny('max(captured_at)')} AS last_capture_ny
			FROM track_labels GROUP BY 1 ORDER BY 1 DESC LIMIT 14`)
	);
	// Operating day: three hours before the departure, as a New York date.
	const [latest] = await db.query(`SELECT
		(SELECT ${ny('max(last_seen_at)')} FROM track_observations) AS last_observation_ny,
		(SELECT ${ny('max(captured_at)')} FROM track_labels) AS last_label_ny,
		(SELECT count(DISTINCT ((scheduled_departure - interval '3 hours')
			AT TIME ZONE 'America/New_York')::date)::int FROM track_labels) AS operating_days`);
	console.log(`\nLatest observation: ${latest.last_observation_ny ?? 'none'} (New York)`);
	console.log(`Latest label capture: ${latest.last_label_ny ?? 'none'} (New York)`);
	console.log(`Operating days with labels: ${latest.operating_days} (retraining needs 14)`);
} finally {
	await db.close();
}
