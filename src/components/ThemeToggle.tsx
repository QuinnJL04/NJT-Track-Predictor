'use client';

import { useTheme } from '@/lib/useTheme';
import styles from './ThemeToggle.module.css';

/** Switches between the dark (default) and light themes. */
export function ThemeToggle() {
	const [theme, setTheme] = useTheme();
	const next = theme === 'dark' ? 'light' : 'dark';

	return (
		<button
			type="button"
			className={styles.toggle}
			aria-label={`Switch to ${next} theme`}
			onClick={() => setTheme(next)}
		>
			<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
				{theme === 'dark' ? (
					// Sun: what you'd switch to.
					<g stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round">
						<circle cx="8" cy="8" r="3" />
						<path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" />
					</g>
				) : (
					<path
						d="M13.5 9.6A5.5 5.5 0 0 1 6.4 2.5a5.5 5.5 0 1 0 7.1 7.1z"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.4"
						strokeLinejoin="round"
					/>
				)}
			</svg>
		</button>
	);
}
