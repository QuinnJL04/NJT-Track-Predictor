import type { Departure, TrackInfo } from '@/lib/types';

const timeParts = new Intl.DateTimeFormat('en-US', {
	timeZone: 'America/New_York',
	hour: 'numeric',
	minute: '2-digit',
	hour12: true
});

/** "7:42" and "PM", always in New York time so server and client render the same. */
export function clockTime(iso: string): { time: string; period: string } {
	const parts = timeParts.formatToParts(new Date(iso));
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
	return { time: `${get('hour')}:${get('minute')}`, period: get('dayPeriod') };
}

const secondsParts = new Intl.DateTimeFormat('en-US', {
	timeZone: 'America/New_York',
	hour: 'numeric',
	minute: '2-digit',
	second: '2-digit',
	hour12: true
});

/** The header clock: "7:42:31" and "PM", New York time. */
export function clockSeconds(ms: number): { time: string; period: string } {
	const parts = secondsParts.formatToParts(new Date(ms));
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
	return { time: `${get('hour')}:${get('minute')}:${get('second')}`, period: get('dayPeriod') };
}

/** How old the data is, for the header: "4 s ago", "2 min ago", "1 h ago". */
export function ageLabel(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s} s ago`;
	const min = Math.floor(s / 60);
	if (min < 60) return `${min} min ago`;
	return `${Math.floor(min / 60)} h ago`;
}

/** Below this, the board hedges between the top two tracks. */
export const CONFIDENT_P = 0.6;

/** What the predicted badge says: "7", "1–3" or "4/9". Never a percentage. */
export function predictedLabel(tracks: { track: string; p: number }[]): string {
	const [top, second] = tracks;
	if (!top) return '—';
	if (top.p >= CONFIDENT_P || !second) return top.track;
	const a = Number(top.track);
	const b = Number(second.track);
	if (Number.isInteger(a) && Number.isInteger(b) && Math.abs(a - b) <= 3) {
		return `${Math.min(a, b)}–${Math.max(a, b)}`;
	}
	return `${top.track}/${second.track}`;
}

/** The probability behind the predicted label: the top track, or the top two when hedged. */
export function predictedShare(tracks: { track: string; p: number }[]): number {
	const [top, second] = tracks;
	if (!top) return 0;
	const p = top.p >= CONFIDENT_P || !second ? top.p : top.p + second.p;
	return Math.min(1, Math.max(0, p));
}

export function trackAriaLabel(track: TrackInfo): string {
	switch (track.kind) {
		case 'posted':
			return `Track ${track.track}, posted`;
		case 'predicted':
			return `Likely track ${predictedLabel(track.tracks).replace('–', ' to ').replace('/', ' or ')}, not yet posted`;
		case 'unknown':
			return 'Track not known';
	}
}

/** When the train actually leaves, including any delay. */
export const leavesAt = (d: Departure) => Date.parse(d.departsAt) + (d.delayMin ?? 0) * 60_000;
