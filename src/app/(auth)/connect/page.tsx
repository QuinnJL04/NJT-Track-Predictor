import type { Metadata } from 'next';
import Link from 'next/link';
import { headers } from 'next/headers';
import { Suspense } from 'react';
import { MCP_PATH } from '@/lib/auth/config';
import { BETTER_AUTH_URL } from '@/lib/server/env';
import styles from '../auth.module.css';

export const metadata: Metadata = { title: 'Connect an agent · Penn Track' };

// Public: how to add Penn Track to an MCP client (spec mcp-oauth-site.md §4.4).

export default function ConnectPage() {
	return (
		<main className={styles.page}>
			<Link href="/" className={styles.brand}>
				Penn Track
			</Link>
			<h1 className={styles.title}>Connect an agent</h1>
			<p className={styles.lead}>
				Penn Track is also an MCP server. Agents that support remote MCP servers with OAuth can read
				the same departures the board shows: upcoming trains, a single train, its track (posted, or
				this site’s estimate) and the lines at New York Penn.
			</p>
			<h2 className={styles.section}>Server URL</h2>
			<Suspense fallback={<code className={styles.code}>https://…{MCP_PATH}</code>}>
				<ServerUrl />
			</Suspense>
			<p className={styles.muted}>
				Streamable HTTP. Access is limited to approved GitHub accounts; your agent will open a
				sign-in page the first time.
			</p>

			<h2 className={styles.section}>Claude</h2>
			<ol>
				<li>Open Settings → Connectors and choose “Add custom connector”.</li>
				<li>Paste the server URL above and add it.</li>
				<li>Choose Connect, sign in with GitHub, and allow access.</li>
			</ol>

			<h2 className={styles.section}>Other MCP clients</h2>
			<ul>
				<li>Add a remote (HTTP) server with the URL above; no API key is needed.</li>
				<li>
					The client discovers sign-in on its own: the server answers 401 with a link to its OAuth
					metadata, and the client registers itself and opens the sign-in page.
				</li>
				<li>Tokens last an hour and refresh for up to 30 days.</li>
			</ul>

			<p className={styles.muted}>
				See and revoke connected clients on your <Link href="/account">account page</Link>.
			</p>
		</main>
	);
}

async function ServerUrl() {
	const h = await headers();
	const host = h.get('x-forwarded-host') ?? h.get('host') ?? 'localhost';
	const proto = h.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https');
	const origin = BETTER_AUTH_URL ? new URL(BETTER_AUTH_URL).origin : `${proto}://${host}`;
	return <code className={styles.code}>{`${origin}${MCP_PATH}`}</code>;
}
