import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeEntities, destKey, fallbackLineColor, lineCodeFor } from './lines';

const FIXTURES = join(import.meta.dirname, '../../tests/fixtures');
const load = <T>(name: string) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as T;

type Item = { LINE: string; LINECODE?: string };

describe('lineCodeFor', () => {
	it('accepts every name in the spec table, with or without " Line"', () => {
		const table: [string, string][] = [
			['Northeast Corridor', 'NE'],
			['Northeast Corrdr', 'NE'],
			['North Jersey Coast', 'NC'],
			['No Jersey Coast', 'NC'],
			['Morris & Essex', 'ME'],
			['Morristown', 'ME'],
			['Montclair-Boonton', 'MC'],
			['Montclair Boonton', 'MC'],
			['Gladstone Branch', 'GS'],
			['Gladstone', 'GS'],
			['Raritan Valley', 'RV']
		];
		for (const [name, code] of table) {
			expect(lineCodeFor(name)).toBe(code);
			expect(lineCodeFor(`${name} Line`)).toBe(code);
		}
	});

	it('maps both endpoints’ spellings to the same code', () => {
		expect(lineCodeFor('Northeast Corridor Line')).toBe(lineCodeFor('Northeast Corrdr'));
		expect(lineCodeFor('North Jersey Coast Line')).toBe(lineCodeFor('No Jersey Coast'));
		expect(lineCodeFor('Morris & Essex Line')).toBe(lineCodeFor('Morristown Line'));
	});

	it('ignores case, entities and extra whitespace', () => {
		expect(lineCodeFor('MORRIS &amp; ESSEX LINE')).toBe('ME');
		expect(lineCodeFor('Morris &#38; Essex')).toBe('ME');
		expect(lineCodeFor('  Northeast   Corridor  Line ')).toBe('NE');
	});

	it('returns ?? for anything else', () => {
		for (const name of ['', 'KEYSTONE', 'AMTRAK', 'Pascack Valley Line', 'Northeast', 'Line']) {
			expect(lineCodeFor(name)).toBe('??');
		}
	});

	it('equals LINECODE on every NJ Transit row of the live fixture', () => {
		const items = load<{ ITEMS: Item[] }>('njt-ny-20261205-2211.json').ITEMS;
		const njt = items.filter((i) => i.LINECODE !== 'AM');
		expect(njt).toHaveLength(12);
		for (const i of njt) expect(lineCodeFor(i.LINE)).toBe(i.LINECODE);
	});

	it('knows every line in the station schedule fixture', () => {
		const [day] = load<{ ITEMS: Item[] }[]>('njt-ny-station-schedule-20261205.json');
		for (const i of day.ITEMS) expect(lineCodeFor(i.LINE)).not.toBe('??');
	});
});

describe('decodeEntities', () => {
	it('decodes numeric entities and &amp; only', () => {
		expect(decodeEntities('Trenton -SEC &#9992')).toBe('Trenton -SEC ✈');
		expect(decodeEntities('M&amp;E')).toBe('M&E');
		expect(decodeEntities('a &lt; b')).toBe('a &lt; b');
	});
});

describe('destKey', () => {
	it('turns the spec example into a plain key', () => {
		expect(destKey('Trenton -SEC &#9992')).toBe('trenton');
	});

	it('drops ✈ with or without the emoji selector, and the -sec token', () => {
		expect(destKey('Trenton -SEC ✈️')).toBe('trenton');
		expect(destKey('Trenton -SEC✈')).toBe('trenton');
		expect(destKey('Long Branch -SEC &#9992;')).toBe('long branch');
	});

	it('keeps -sec when it is glued to a word, and other entities as they are', () => {
		expect(destKey('Rahway-SEC')).toBe('rahway-sec');
		expect(destKey('A &lt; B')).toBe('a &lt; b');
		expect(destKey('Summit &amp; Points West')).toBe('summit & points west');
	});

	it('collapses whitespace and can be empty', () => {
		expect(destKey('  Trenton   -SEC  ')).toBe('trenton');
		expect(destKey('-SEC')).toBe('');
		expect(destKey('')).toBe('');
	});
});

describe('fallbackLineColor', () => {
	it('uses NJT’s observed colors and grey for unknown lines', () => {
		expect(fallbackLineColor('NE')).toBe('#F7505E');
		expect(fallbackLineColor('NC')).toBe('#009CDB');
		expect(fallbackLineColor('ME')).toBe('#00953B');
		expect(fallbackLineColor('??')).toBe('#8C9097');
	});
});
