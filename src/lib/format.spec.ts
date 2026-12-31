import { describe, expect, it } from 'vitest';
import { ageLabel, clockSeconds, clockTime, predictedLabel, predictedShare } from './format';

describe('predictedLabel', () => {
	it('shows the top track when confident', () => {
		expect(predictedLabel([{ track: '7', p: 0.72 }])).toBe('7');
	});

	it('hedges between nearby tracks as a range', () => {
		expect(
			predictedLabel([
				{ track: '3', p: 0.45 },
				{ track: '1', p: 0.3 }
			])
		).toBe('1–3');
	});

	it('hedges between distant tracks with a slash', () => {
		expect(
			predictedLabel([
				{ track: '2', p: 0.41 },
				{ track: '11', p: 0.3 }
			])
		).toBe('2/11');
	});
});

describe('clockTime', () => {
	it('formats in New York time without seconds', () => {
		expect(clockTime('2026-10-29T23:42:31Z')).toEqual({ time: '7:42', period: 'PM' });
	});
});

describe('clockSeconds', () => {
	it('formats in New York time with seconds', () => {
		expect(clockSeconds(Date.parse('2026-10-29T23:42:31Z'))).toEqual({
			time: '7:42:31',
			period: 'PM'
		});
	});
});

describe('ageLabel', () => {
	it('counts seconds, then minutes, then hours', () => {
		expect(ageLabel(-500)).toBe('0 s ago');
		expect(ageLabel(12_400)).toBe('12 s ago');
		expect(ageLabel(59_999)).toBe('59 s ago');
		expect(ageLabel(60_000)).toBe('1 min ago');
		expect(ageLabel(3_599_000)).toBe('59 min ago');
		expect(ageLabel(7_200_000)).toBe('2 h ago');
	});
});

describe('predictedShare', () => {
	it('uses the top track when confident', () => {
		expect(
			predictedShare([
				{ track: '7', p: 0.72 },
				{ track: '8', p: 0.2 }
			])
		).toBe(0.72);
	});

	it('adds the second track when the label hedges', () => {
		expect(
			predictedShare([
				{ track: '3', p: 0.45 },
				{ track: '1', p: 0.3 }
			])
		).toBeCloseTo(0.75);
	});

	it('is 0 with no tracks', () => {
		expect(predictedShare([])).toBe(0);
	});
});
