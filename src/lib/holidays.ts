// NJ Transit holidays and modified-service days, shared with the Python model
// (model/penntrack_model/holidays.json is the one list). Dates are operating days
// (docs/archive/real-data-and-model.md §3.1). The model leaves these days out of training and
// evaluation.
import list from '../../model/penntrack_model/holidays.json';

export type HolidayKind = 'holiday' | 'modified';
export type Holiday = { date: string; name: string; kind: HolidayKind };

export const HOLIDAYS: ReadonlyMap<string, Holiday> = new Map(
	(list.days as Holiday[]).map((day) => [day.date, day])
);

/** The holiday on this operating day (YYYY-MM-DD), if any. */
export function holidayOn(operatingDay: string): Holiday | undefined {
	return HOLIDAYS.get(operatingDay);
}

/** True when the operating day runs a holiday or modified schedule. */
export function isHoliday(operatingDay: string): boolean {
	return HOLIDAYS.has(operatingDay);
}
