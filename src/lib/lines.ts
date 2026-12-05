// Line identity shared by the board, the label pipeline and the model (spec §3.2).
// The live feed and the station schedule name lines differently ("Northeast Corrdr" vs
// "Northeast Corridor Line"), so the code is always derived from the name.

/** Renders HTML entities (NJT sends e.g. "&#9992" for ✈) and trims. Nothing else changes. */
export function decodeEntities(s: string): string {
	return s
		.replace(/&#(\d+);?/g, (_, n) => String.fromCodePoint(+n))
		.replace(/&amp;/g, '&')
		.trim();
}

const CODES: Record<string, string> = {
	'northeast corridor': 'NE',
	'northeast corrdr': 'NE',
	'north jersey coast': 'NC',
	'no jersey coast': 'NC',
	'morris & essex': 'ME',
	morristown: 'ME',
	'montclair-boonton': 'MC',
	'montclair boonton': 'MC',
	'gladstone branch': 'GS',
	gladstone: 'GS',
	'raritan valley': 'RV'
};

/** The canonical line code for a line name, or "??" for anything unrecognized. */
export function lineCodeFor(name: string): string {
	const key = decodeEntities(name.toLowerCase())
		.replace(/ line$/, '')
		.replace(/\s+/g, ' ')
		.trim();
	return CODES[key] ?? '??';
}

/** NJT's own BACKCOLOR per line where observed (spec §2); used only when a row has none. */
export const FALLBACK_LINE_COLORS: Record<string, string> = {
	NE: '#F7505E',
	NC: '#009CDB',
	ME: '#00953B',
	MC: '#C26ED1',
	GS: '#A1D883'
};

/** For lines with no known color. */
export const UNKNOWN_LINE_COLOR = '#8C9097';

export const fallbackLineColor = (code: string) => FALLBACK_LINE_COLORS[code] ?? UNKNOWN_LINE_COLOR;
