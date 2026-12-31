// The CSV contract for model work (docs/archive/real-data-and-model.md §4.3), kept apart from
// export-data.mjs so it can be tested against an in-memory Postgres. Header row, UTF-8,
// comma-separated, RFC 4180 quoting, timestamps ISO 8601 UTC with "Z".

export const LABEL_COLUMNS = [
	'train_number',
	'departure_date',
	'line',
	'line_code',
	'destination',
	'scheduled_departure',
	'track',
	'first_captured_at',
	'captured_at'
];

/** track_observations in table order (migrations/001_track_observations.sql). */
export const OBSERVATION_COLUMNS = [
	'train_number',
	'service_date',
	'line',
	'line_color',
	'destination',
	'scheduled_departure',
	'first_seen_at',
	'last_seen_at',
	'first_prediction',
	'prediction_model',
	'first_posted_track',
	'track_posted_at',
	'posted_track',
	'last_status',
	'last_delay_min'
];

// Everything as text, so dates and JSON come out exactly as Postgres renders them rather
// than through the driver's Date parsing.
const iso = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ${col}`;

export const LABELS_QUERY = `SELECT train_number, departure_date::text AS departure_date, line, line_code,
	destination, ${iso('scheduled_departure')}, track, ${iso('first_captured_at')}, ${iso('captured_at')}
FROM track_labels
ORDER BY departure_date, scheduled_departure, train_number`;

export const OBSERVATIONS_QUERY = `SELECT train_number, service_date::text AS service_date, line, line_color,
	destination, ${iso('scheduled_departure')}, ${iso('first_seen_at')}, ${iso('last_seen_at')},
	first_prediction::text AS first_prediction, prediction_model,
	first_posted_track, ${iso('track_posted_at')}, posted_track,
	last_status, last_delay_min::text AS last_delay_min
FROM track_observations
ORDER BY service_date, scheduled_departure, train_number`;

/** One field: empty for NULL; quoted, with quotes doubled, when it holds , " CR or LF. */
export function csvCell(value) {
	if (value === null || value === undefined) return '';
	const s = String(value);
	return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** A header row plus one line per row object, each value taken by column name. */
export function toCsv(columns, rows) {
	const lines = [columns, ...rows.map((row) => columns.map((c) => row[c]))];
	return lines.map((cells) => cells.map(csvCell).join(',')).join('\n') + '\n';
}

/**
 * Reads both tables through `query(text)` (resolving to row objects) and returns the two
 * files' contents with their row counts.
 */
export async function exportCsv(query) {
	const labels = await query(LABELS_QUERY);
	const observations = await query(OBSERVATIONS_QUERY);
	return {
		'labels.csv': { csv: toCsv(LABEL_COLUMNS, labels), rows: labels.length },
		'observations.csv': { csv: toCsv(OBSERVATION_COLUMNS, observations), rows: observations.length }
	};
}
