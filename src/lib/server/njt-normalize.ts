import type { BoardSnapshot, Departure } from '@/lib/types';
import { decodeEntities, fallbackLineColor, lineCodeFor } from '@/lib/lines';
import { departureDateCompact, fromNyWallClock } from '@/lib/time';
import { predictTrack } from '@/lib/predict/stub';

// Pure mapping from the RailData getTrainSchedule response to our contract.
// Kept apart from njt.ts so it can be tested without env vars or network.
// NJT's terms forbid modifying the data: text fields pass through as sent (only HTML
// entities are decoded for display), and we add values only where NJT gives none.

/** The subset of a getTrainSchedule ITEMS entry we read. Every value arrives as a string. */
export type NjtItem = {
	SCHED_DEP_DATE: string; // "30-Oct-2026 07:42:00 PM", New York time
	DESTINATION: string;
	TRACK?: string;
	LINE?: string;
	LINECODE?: string;
	LINEABBREVIATION?: string;
	TRAIN_ID: string;
	STATUS?: string;
	SEC_LATE?: string;
	BACKCOLOR?: string;
};

export type NjtStationInfo = {
	STATION_2CHAR?: string;
	STATIONNAME?: string;
	ITEMS?: NjtItem[] | null;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "30-Oct-2026 07:42:00 PM" in New York time → epoch ms. */
export function parseNjtDate(s: string): number {
	const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) ([AP]M)$/.exec(s.trim());
	if (!m) throw new Error(`Unrecognized NJT date: ${s}`);
	const [, dd, mon, yyyy, hh, mi, ss, ap] = m;
	const month = MONTHS.indexOf(mon[0].toUpperCase() + mon.slice(1).toLowerCase());
	if (month < 0) throw new Error(`Unrecognized NJT month: ${mon}`);
	const hour = (+hh % 12) + (ap === 'PM' ? 12 : 0);
	return fromNyWallClock(+yyyy, month + 1, +dd, hour, +mi, +ss);
}

function status(item: NjtItem): Pick<Departure, 'status' | 'delayMin'> {
	const text = (item.STATUS ?? '').toLowerCase();
	if (text.includes('cancel')) return { status: 'cancelled' };
	const late = Math.round(Number(item.SEC_LATE ?? 0) / 60);
	if (late >= 2 || text.includes('delay')) {
		return late >= 1 ? { status: 'delayed', delayMin: late } : { status: 'delayed' };
	}
	if (text.includes('board') || text.includes('all aboard')) return { status: 'boarding' };
	return { status: 'on_time' };
}

const isHex = (s: string | undefined): s is string => !!s && /^#[0-9a-f]{6}$/i.test(s.trim());

/** Amtrak by its line code; the text check catches rows that come without one. */
export const isAmtrak = (item: Pick<NjtItem, 'LINE' | 'LINECODE' | 'LINEABBREVIATION'>) =>
	item.LINECODE?.trim().toUpperCase() === 'AM' ||
	/amtrak|amtk/i.test(`${item.LINE ?? ''} ${item.LINEABBREVIATION ?? ''}`);

export function normalize(info: NjtStationInfo, fetchedAt = Date.now()): BoardSnapshot {
	const departures: Departure[] = [];
	for (const item of info.ITEMS ?? []) {
		if (!item?.TRAIN_ID || !item.SCHED_DEP_DATE || isAmtrak(item)) continue;

		const departsAtMs = parseNjtDate(item.SCHED_DEP_DATE);
		const trainNumber = item.TRAIN_ID.trim();
		const line = decodeEntities(item.LINE ?? '');
		const lineCode = lineCodeFor(line);

		const base: Omit<Departure, 'track'> = {
			id: `${trainNumber}-${departureDateCompact(departsAtMs)}`,
			trainNumber,
			line,
			lineCode,
			lineColor: isHex(item.BACKCOLOR) ? item.BACKCOLOR.trim() : fallbackLineColor(lineCode),
			destination: decodeEntities(item.DESTINATION ?? ''),
			departsAt: new Date(departsAtMs).toISOString(),
			source: 'live',
			...status(item)
		};

		const track = item.TRACK?.trim();
		departures.push({
			...base,
			track:
				base.status === 'cancelled'
					? { kind: 'unknown' }
					: track
						? { kind: 'posted', track }
						: predictTrack(base)
		});
	}

	departures.sort((a, b) => Date.parse(a.departsAt) - Date.parse(b.departsAt));
	return { station: 'NY', fetchedAt: new Date(fetchedAt).toISOString(), departures };
}
