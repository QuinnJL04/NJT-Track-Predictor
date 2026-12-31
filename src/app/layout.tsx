import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';
import { DEFAULT_THEME, THEME_COLORS, themeScript } from '@/lib/theme';
import './globals.css';

export const metadata: Metadata = {
	title: 'Penn Track',
	description: 'NJ Transit departures and tracks from New York Penn Station.'
};

export const viewport: Viewport = {
	themeColor: THEME_COLORS[DEFAULT_THEME]
};

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		// The theme script may switch data-theme before React hydrates; that's expected.
		<html
			lang="en"
			data-theme={DEFAULT_THEME}
			className={`${GeistSans.variable} ${GeistMono.variable}`}
			suppressHydrationWarning
		>
			<head>
				<script dangerouslySetInnerHTML={{ __html: themeScript }} />
			</head>
			<body>{children}</body>
		</html>
	);
}
