// Every New York time conversion goes through here (docs/archive/real-data-and-model.md §3.1). The
// Python model has its twin in penntrack_model/time.py; keep the two in step.

const ZONE = 'America/New_York';
/** The operating day is the New York date three hours earlier (archived spec §3.1). */
const OPERATING_DAY_OFFSET_MS = 3 * 60 * 60 * 1000;

const parts = new Intl.DateTimeFormat('en-US', {
	timeZone: ZONE,
	hourCycle: 'h23',
	year: 'numeric',
	month: 'numeric',
	day: 'numeric',
	hour: 'numeric',
	minute: 'numeric',
	second: 'numeric'
});

/** New York wall-clock fields at `ms` (month 1–12). */
export function nyWallClock(ms: number) {
	const p = Object.fromEntries(parts.formatToParts(ms).map((x) => [x.type, x.value]));
	return {
		year: +p.year,
		month: +p.month,
		day: +p.day,
		hour: +p.hour,
		minute: +p.minute,
		second: +p.second
	};
}

/** Milliseconds New York is ahead of UTC at `ms` (negative: -4 h or -5 h). */
function nyOffset(ms: number): number {
	const w = nyWallClock(ms);
	const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
	return asUtc - (ms - (ms % 1000));
}

/** A New York wall-clock time (month 1–12) → epoch ms. */
export function fromNyWallClock(
	year: number,
	month: number,
	day: number,
	hour = 0,
	minute = 0,
	second = 0
): number {
	const wall = Date.UTC(year, month - 1, day, hour, minute, second);
	// Two passes settle the offset across DST changes.
	let utc = wall - nyOffset(wall);
	utc = wall - nyOffset(utc);
	return utc;
}

const pad = (n: number) => String(n).padStart(2, '0');
const isoDate = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const toMs = (t: number | string) => (typeof t === 'number' ? t : Date.parse(t));

/** The New York calendar date (YYYY-MM-DD) of an instant. */
export function nyDate(t: number | string): string {
	const w = nyWallClock(toMs(t));
	return isoDate(w.year, w.month, w.day);
}

/**
 * The departure date of a train: the New York calendar date of its scheduled departure.
 * Two rows are the same train only if train number and departure date both match.
 */
export const departureDate = nyDate;

/** The departure date without dashes, as used in `Departure.id`. */
export const departureDateCompact = (t: number | string) => departureDate(t).replaceAll('-', '');

/** The New York hour (0–23) of an instant. */
export function nyHour(t: number | string): number {
	return nyWallClock(toMs(t)).hour;
}

/**
 * The operating day (YYYY-MM-DD): the New York date of the instant three hours earlier, so
 * trains from 00:00 to 02:59 normally belong to the previous day. On DST change days the
 * boundary moves by an hour; Python's penntrack_model/time.py computes it the same way.
 * Keys caches, the per-purpose call shares and the model's day type.
 */
export function operatingDay(t: number | string): string {
	return nyDate(toMs(t) - OPERATING_DAY_OFFSET_MS);
}

/** Minutes since midnight on the New York wall clock (0–1439). */
export function nyMinuteOfDay(t: number | string): number {
	const w = nyWallClock(toMs(t));
	return w.hour * 60 + w.minute;
}

/** weekday / saturday / sunday for an operating day (YYYY-MM-DD). */
export function dayType(day: string): 'weekday' | 'saturday' | 'sunday' {
	const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
	return dow === 6 ? 'saturday' : dow === 0 ? 'sunday' : 'weekday';
}

/** An instant as New York local ISO 8601 with its offset: "2026-12-31T17:42:00-05:00". */
export function nyIsoLocal(t: number | string): string {
	const ms = toMs(t);
	const w = nyWallClock(ms);
	const offsetMin = Math.round(nyOffset(ms) / 60_000);
	const sign = offsetMin < 0 ? '-' : '+';
	const abs = Math.abs(offsetMin);
	return (
		`${isoDate(w.year, w.month, w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}` +
		`${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
	);
}
