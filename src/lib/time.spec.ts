import { describe, expect, it } from 'vitest';
import {
	dayType,
	departureDate,
	departureDateCompact,
	fromNyWallClock,
	nyDate,
	nyHour,
	nyIsoLocal,
	nyMinuteOfDay,
	operatingDay
} from './time';

const at = (iso: string) => Date.parse(iso);

describe('departureDate', () => {
	it('is the New York calendar date, not the UTC one', () => {
		expect(departureDate('2026-12-06T04:59:00Z')).toBe('2026-12-05'); // 11:59 PM EST
		expect(departureDate('2026-12-06T05:00:00Z')).toBe('2026-12-06'); // midnight EST
		expect(departureDate(at('2026-07-01T03:59:00Z'))).toBe('2026-06-30'); // 11:59 PM EDT
		expect(departureDate(at('2026-07-01T04:00:00Z'))).toBe('2026-07-01');
	});

	it('follows the DST change', () => {
		expect(departureDate('2026-10-31T03:59:00Z')).toBe('2026-10-30'); // EDT
		expect(departureDate('2026-11-02T04:30:00Z')).toBe('2026-11-01'); // EST
		expect(departureDate('2026-11-02T05:00:00Z')).toBe('2026-11-02');
	});

	it('gives the 12:05 AM train after midnight the next date, as in its id', () => {
		// 7201 runs at 12:05 AM on both Dec 5 and Dec 6 (docs/archive/real-data-and-model.md §2).
		expect(departureDateCompact('2026-12-05T05:05:00Z')).toBe('20261205');
		expect(departureDateCompact('2026-12-06T05:05:00Z')).toBe('20261206');
	});

	it('is the same function as nyDate', () => {
		expect(nyDate('2026-12-05T22:11:00Z')).toBe('2026-12-05');
	});
});

describe('nyHour', () => {
	it('reads the New York hour in standard and daylight time', () => {
		expect(nyHour('2026-12-05T22:11:00Z')).toBe(17);
		expect(nyHour('2026-07-01T22:11:00Z')).toBe(18);
		expect(nyHour('2026-12-06T05:05:00Z')).toBe(0);
		expect(nyHour('2026-12-06T04:59:00Z')).toBe(23);
	});

	it('repeats 1 AM when the clocks fall back', () => {
		expect(nyHour('2026-11-01T05:30:00Z')).toBe(1); // 1:30 EDT
		expect(nyHour('2026-11-01T06:30:00Z')).toBe(1); // 1:30 EST
		expect(nyHour('2026-11-01T07:30:00Z')).toBe(2);
	});

	it('skips 2 AM when the clocks spring forward', () => {
		expect(nyHour('2027-03-14T06:59:00Z')).toBe(1); // 1:59 EST
		expect(nyHour('2027-03-14T07:00:00Z')).toBe(3); // 3:00 EDT
	});
});

describe('nyMinuteOfDay', () => {
	it('counts minutes on the New York wall clock', () => {
		expect(nyMinuteOfDay('2026-12-06T04:20:00Z')).toBe(23 * 60 + 20); // EST
		expect(nyMinuteOfDay('2026-07-02T03:20:00Z')).toBe(23 * 60 + 20); // EDT
		expect(nyMinuteOfDay('2026-12-06T05:00:00Z')).toBe(0);
	});
});

describe('operatingDay', () => {
	it('puts 00:00–02:59 on the previous day', () => {
		expect(operatingDay('2026-12-06T05:05:00Z')).toBe('2026-12-05'); // 12:05 AM Sun
		expect(operatingDay('2026-12-06T07:59:59Z')).toBe('2026-12-05'); // 2:59:59 AM
		expect(operatingDay('2026-12-06T08:00:00Z')).toBe('2026-12-06'); // 3:00 AM
		expect(operatingDay('2026-12-06T04:59:00Z')).toBe('2026-12-05'); // 11:59 PM Sat
		expect(operatingDay('2026-12-05T22:11:00Z')).toBe('2026-12-05');
	});

	it('rolls back across month and year ends', () => {
		expect(operatingDay('2027-01-01T06:00:00Z')).toBe('2026-12-31'); // 1 AM Jan 1
		expect(operatingDay('2026-12-01T05:30:00Z')).toBe('2026-11-30'); // 12:30 AM Dec 1
	});

	it('subtracts three hours from the instant on DST days', () => {
		// Fall back, Nov 1 2026: the day starts at 2:00 EST (three hours earlier is midnight EDT).
		expect(operatingDay('2026-11-01T05:30:00Z')).toBe('2026-10-31'); // 1:30 EDT
		expect(operatingDay('2026-11-01T06:30:00Z')).toBe('2026-10-31'); // 1:30 EST
		expect(operatingDay('2026-11-01T07:30:00Z')).toBe('2026-11-01'); // 2:30 EST
		expect(operatingDay('2026-11-01T08:00:00Z')).toBe('2026-11-01'); // 3:00 EST
		// Spring forward, Mar 14 2027: the day starts at 4:00 EDT (three hours earlier is midnight EST).
		expect(operatingDay('2027-03-14T06:59:00Z')).toBe('2027-03-13'); // 1:59 EST
		expect(operatingDay('2027-03-14T07:00:00Z')).toBe('2027-03-13'); // 3:00 EDT
		expect(operatingDay('2027-03-14T08:00:00Z')).toBe('2027-03-14'); // 4:00 EDT
	});

	it('takes ISO strings and epoch ms alike', () => {
		expect(operatingDay(at('2026-12-06T05:05:00Z'))).toBe('2026-12-05');
	});
});

describe('dayType', () => {
	it('names the operating day', () => {
		expect(dayType('2026-12-04')).toBe('weekday'); // Friday
		expect(dayType('2026-12-05')).toBe('saturday');
		expect(dayType('2026-12-06')).toBe('sunday');
		expect(dayType('2026-12-07')).toBe('weekday'); // Monday
	});

	it('calls a Saturday-night 12:05 AM train "saturday"', () => {
		expect(dayType(operatingDay('2026-12-06T05:05:00Z'))).toBe('saturday');
	});
});

describe('fromNyWallClock', () => {
	it('converts New York wall time in standard and daylight time', () => {
		expect(new Date(fromNyWallClock(2026, 12, 5, 17, 11)).toISOString()).toBe(
			'2026-12-05T22:11:00.000Z'
		);
		expect(new Date(fromNyWallClock(2026, 7, 1, 18, 11)).toISOString()).toBe(
			'2026-07-01T22:11:00.000Z'
		);
	});

	it('round-trips through the date helpers around midnight', () => {
		const t = fromNyWallClock(2026, 12, 6, 0, 5);
		expect(departureDate(t)).toBe('2026-12-06');
		expect(operatingDay(t)).toBe('2026-12-05');
		expect(nyHour(t)).toBe(0);
	});
});

describe('nyIsoLocal', () => {
	it('writes New York wall time with its offset', () => {
		expect(nyIsoLocal('2026-12-31T22:42:00Z')).toBe('2026-12-31T17:42:00-05:00');
		expect(nyIsoLocal(at('2026-07-01T03:59:30.250Z'))).toBe('2026-06-30T23:59:30-04:00');
	});

	it('follows the DST change and round-trips to the same instant', () => {
		// 2026-11-01: 1:30 AM happens twice, first in EDT, then in EST.
		expect(nyIsoLocal('2026-11-01T05:30:00Z')).toBe('2026-11-01T01:30:00-04:00');
		expect(nyIsoLocal('2026-11-01T06:30:00Z')).toBe('2026-11-01T01:30:00-05:00');
		for (const iso of ['2026-03-08T06:59:00Z', '2026-03-08T07:00:00Z', '2026-11-01T06:00:00Z']) {
			expect(Date.parse(nyIsoLocal(iso))).toBe(Date.parse(iso));
		}
	});
});
