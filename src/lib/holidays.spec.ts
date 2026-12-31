import { describe, expect, it } from 'vitest';
import { HOLIDAYS, holidayOn, isHoliday } from './holidays';
import { operatingDay } from './time';

describe('holidays', () => {
	it('lists 2026 and 2027 in date order, with known kinds', () => {
		const dates = [...HOLIDAYS.keys()];
		expect(dates).toEqual([...dates].sort());
		expect(new Set(dates.map((d) => d.slice(0, 4)))).toEqual(new Set(['2026', '2027']));
		for (const day of HOLIDAYS.values()) expect(['holiday', 'modified']).toContain(day.kind);
	});

	it('knows the fixed holidays', () => {
		expect(holidayOn('2026-12-25')).toMatchObject({ name: 'Christmas Day', kind: 'holiday' });
		expect(holidayOn('2026-12-31')?.kind).toBe('modified');
		expect(isHoliday('2027-01-01')).toBe(true);
		expect(isHoliday('2026-12-26')).toBe(false);
	});

	it('goes by the operating day, so 01:30 on New Year’s Day is New Year’s Eve', () => {
		const ms = Date.parse('2027-01-01T06:30:00Z'); // 01:30 EST
		expect(operatingDay(ms)).toBe('2026-12-31');
		expect(holidayOn(operatingDay(ms))?.name).toMatch(/New Year's Eve/);
	});
});
