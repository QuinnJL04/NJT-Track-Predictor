export type TrackInfo =
	| { kind: 'posted'; track: string } // official, announced
	| { kind: 'predicted'; tracks: { track: string; p: number }[] } // top 1–3, p sums ≤ 1
	| { kind: 'unknown' };

export type Departure = {
	id: string; // stable key: train number + departure date (New York), "<train>-<YYYYMMDD>"
	trainNumber: string;
	line: string; // e.g. "Northeast Corridor", as NJT sent it
	lineCode: string; // canonical code from lineCodeFor(line): NE, NC, ME, MC, GS, RV or ??
	lineColor: string; // hex, for a small color dot
	destination: string; // e.g. "Trenton"
	departsAt: string; // ISO timestamp (scheduled)
	status: 'on_time' | 'delayed' | 'boarding' | 'cancelled' | 'scheduled'; // scheduled: timetable only
	delayMin?: number;
	track: TrackInfo;
	source: 'live' | 'schedule'; // the live feed, or the day's timetable beyond it
};

export type BoardSnapshot = {
	station: 'NY';
	departures: Departure[];
	fetchedAt: string; // ISO timestamp of the upstream fetch; NJT terms require a notice past 1 min
};
