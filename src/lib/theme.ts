export type Theme = 'dark' | 'light';

/** Dark unless the visitor picked light. The server and the no-JS page are always dark. */
export const DEFAULT_THEME: Theme = 'dark';
export const THEME_KEY = 'penn-track:theme';
export const THEME_COLORS: Record<Theme, string> = { dark: '#0a0c0f', light: '#f4f5f6' };

/**
 * Runs in <head> before the first paint, so a saved light theme never flashes dark.
 * Kept tiny and dependency-free: it's inlined as a string.
 */
export const themeScript = `try{if(localStorage.getItem('${THEME_KEY}')==='light')document.documentElement.dataset.theme='light'}catch(e){}`;
