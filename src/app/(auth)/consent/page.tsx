import type { Metadata } from 'next';
import Link from 'next/link';
import { headers } from 'next/headers';
import { Suspense } from 'react';
import { verifyOAuthQueryParams } from '@better-auth/oauth-provider';
import { getAuthServer, isConfigured } from '@/lib/auth/server';
import { ConsentButtons } from './ConsentButtons';
import styles from '../auth.module.css';

export const metadata: Metadata = { title: 'Allow access · Penn Track' };

// The consent screen (spec mcp-oauth-site.md §4.2): shown once per client per user, unless
// the client asks again (prompt=consent). Better Auth sends users here with a signed copy of
// the authorization request; anything unsigned or expired is refused.

export default function ConsentPage({ searchParams }: PageProps<'/consent'>) {
	return (
		<main className={styles.page}>
			<Link href="/" className={styles.brand}>
				Penn Track
			</Link>
			<Suspense>
				<Consent searchParams={searchParams} />
			</Suspense>
		</main>
	);
}

/** Only the signed parameters (sig, ba_param and the names it lists), or null if the
 * signature doesn't check out. */
async function signedQuery(params: Record<string, string | string[] | undefined>, secret: string) {
	const all = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) {
		for (const value of Array.isArray(v) ? v : v === undefined ? [] : [v]) all.append(k, value);
	}
	const signed = new Set(['sig', 'ba_param', ...all.getAll('ba_param')]);
	const query = new URLSearchParams([...all].filter(([k]) => signed.has(k))).toString();
	return (await verifyOAuthQueryParams(query, secret)) ? new URLSearchParams(query) : null;
}

/** Where the answer goes: the redirect URI's host, or the whole URI for app schemes. */
function destination(redirectUri: string | null): string {
	if (!redirectUri) return 'unknown';
	try {
		const url = new URL(redirectUri);
		return url.host || redirectUri;
	} catch {
		return redirectUri;
	}
}

async function Consent({ searchParams }: Pick<PageProps<'/consent'>, 'searchParams'>) {
	// Read the request first, so this is rendered per request even when sign-in is off.
	const params = await searchParams;
	const requestHeaders = await headers();
	const server = getAuthServer();
	if (!isConfigured(server)) return <p className={styles.error}>Sign-in isn’t set up yet.</p>;
	const { secret } = await server.auth.$context;
	const query = await signedQuery(params, secret);
	if (!query) {
		return (
			<p className={styles.error}>
				This approval link is invalid or has expired. Start again from your agent.
			</p>
		);
	}
	const session = await server.auth.api.getSession({ headers: requestHeaders });
	if (!session) {
		return (
			<p className={styles.error}>
				Your session has ended. Start again from your agent to sign in.
			</p>
		);
	}
	const client = await server.auth.api
		.getOAuthClientPublic({
			query: { client_id: query.get('client_id')! },
			headers: requestHeaders
		})
		.catch(() => null);
	if (!client) return <p className={styles.error}>This client is unknown or disabled.</p>;

	// The client chose its own name when it registered, so it's shown as its claim.
	const name = client.client_name || 'An unnamed client';
	const scopes = (query.get('scope') ?? '').split(' ').filter(Boolean);
	return (
		<>
			<h1 className={styles.title}>{name} wants to read Penn Track departures</h1>
			<div className={styles.card}>
				<p>
					Signed in as <strong>{session.user.name}</strong>
				</p>
				<p>It will be able to:</p>
				<ul>
					<li>read departures, trains, tracks and lines from New York Penn</li>
					{scopes.includes('offline_access') && (
						<li>stay connected (refresh its access) until you revoke it</li>
					)}
				</ul>
				<p className={styles.muted}>
					“{name}” is the name the client gave itself. The answer goes to{' '}
					<strong>{destination(query.get('redirect_uri'))}</strong>. You can revoke access any time
					on your <Link href="/account">account page</Link>.
				</p>
			</div>
			<ConsentButtons />
		</>
	);
}
