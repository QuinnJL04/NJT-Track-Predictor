import { useSyncExternalStore } from 'react';
import { DEFAULT_THEME, THEME_COLORS, THEME_KEY, type Theme } from './theme';

const listeners = new Set<() => void>();

function read(): Theme {
	return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function subscribe(onChange: () => void) {
	listeners.add(onChange);
	return () => {
		listeners.delete(onChange);
	};
}

/** The active theme and a setter that applies it at once and remembers it per device. */
export function useTheme(): [Theme, (theme: Theme) => void] {
	const theme = useSyncExternalStore(subscribe, read, () => DEFAULT_THEME);
	const set = (next: Theme) => {
		document.documentElement.dataset.theme = next;
		document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[next]);
		try {
			localStorage.setItem(THEME_KEY, next);
		} catch {
			// storage blocked: the choice lasts for this page only
		}
		listeners.forEach((notify) => notify());
	};
	return [theme, set];
}
