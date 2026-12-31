import type { Metadata } from 'next';
import Link from 'next/link';
import { headers } from 'next/headers';
import { Suspense } from 'react';
import { getAuthServer, isConfigured } from '@/lib/auth/server';
import { revokeClient } from './actions';
import { SignOutButton } from './SignOutButton';
import styles from '../auth.module.css';

export const metadata: Metadata = { title: 'Account · Penn Track' };

// Connected MCP clients, when each was last used, and Revoke (docs/archive/mcp-oauth-site.md §4.4).

const when = (ms: number) =>
	new Intl.DateTimeFormat('en-US', {
		dateStyle: 'medium',
		timeStyle: 'short',
		timeZone: 'America/New_York'
	}).format(ms);

export default function AccountPage() {
	return (
		<main className={styles.page}>
			<p className={styles.eyebrow}>MCP access</p>
			<h1 className={styles.title}>Account</h1>
			<Suspense>
				<Account />
			</Suspense>
		</main>
	);
}

async function Account() {
	// Read the request first, so this is rendered per request even when sign-in is off.
	const requestHeaders = await headers();
	const server = getAuthServer();
	if (!isConfigured(server)) return <p className={styles.error}>Sign-in isn’t set up yet.</p>;
	const session = await server.auth.api.getSession({ headers: requestHeaders });
	if (!session) {
		return (
			<p className={styles.lead}>
				You’re not signed in. <Link href="/sign-in">Sign in</Link> to see your connected clients.
			</p>
		);
	}
	const clients = await server.grants.list(session.user.id);
	return (
		<>
			<p className={styles.lead}>Signed in as {session.user.name}.</p>
			<h2 className={styles.section}>Connected clients</h2>
			{clients.length === 0 ? (
				<p className={styles.muted}>
					None yet. See <Link href="/connect">how to connect an agent</Link>.
				</p>
			) : (
				<ul className={styles.list} aria-label="Connected clients">
					{clients.map((c) => (
						<li key={c.clientId} className={styles.item}>
							<div>
								<strong className={styles.clientName}>{c.name}</strong>
								<div className={styles.meta}>
									Allowed {when(c.grantedAt)} · Last used{' '}
									{c.lastUsedAt ? when(c.lastUsedAt) : 'never'}
								</div>
							</div>
							<form action={revokeClient}>
								<input type="hidden" name="clientId" value={c.clientId} />
								<button type="submit" className={styles.secondary}>
									Revoke
								</button>
							</form>
						</li>
					))}
				</ul>
			)}
			<SignOutButton />
		</>
	);
}
