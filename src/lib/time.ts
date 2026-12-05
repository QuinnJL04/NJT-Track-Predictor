// Every New York time conversion goes through here (spec §3.1). The Python model has its
// twin in penntrack_model/time.py; keep the two in step.

const ZONE = 'America/New_York';
/** Trains before 03:00 belong to the previous operating day. */
const OPERATING_DAY_STARTS_AT = 3;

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
 * The operating day (YYYY-MM-DD): the New York date, except that 00:00–02:59 on the wall
 * clock belongs to the previous day. Keys caches, call budgets and the model's day type.
 */
export function operatingDay(t: number | string): string {
	const w = nyWallClock(toMs(t));
	if (w.hour >= OPERATING_DAY_STARTS_AT) return isoDate(w.year, w.month, w.day);
	// Noon on the calendar day before is never near a DST change.
	const prev = new Date(Date.UTC(w.year, w.month - 1, w.day - 1, 12));
	return isoDate(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate());
}

/** weekday / saturday / sunday for an operating day (YYYY-MM-DD). */
export function dayType(day: string): 'weekday' | 'saturday' | 'sunday' {
	const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
	return dow === 6 ? 'saturday' : dow === 0 ? 'sunday' : 'weekday';
}
