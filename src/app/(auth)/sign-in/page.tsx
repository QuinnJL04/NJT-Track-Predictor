import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { getAuthServer, GITHUB_ENABLED, isConfigured } from '@/lib/auth/server';
import { SignInButtons } from './SignInButtons';
import styles from '../auth.module.css';

export const metadata: Metadata = { title: 'Sign in · Penn Track' };

// Sign-in, and the login page of the OAuth flow (spec mcp-oauth-site.md §4.4). Only GitHub
// accounts on the owner's allowlist get in.

const ERRORS: Record<string, string> = {
	not_allowed:
		'That GitHub account isn’t on the Penn Track allowlist, so it can’t sign in. Ask the ' +
		'site owner to add it.',
	access_denied: 'GitHub sign-in was cancelled.'
};

export default function SignInPage({ searchParams }: PageProps<'/sign-in'>) {
	return (
		<main className={styles.page}>
			<Link href="/" className={styles.brand}>
				Penn Track
			</Link>
			<h1 className={styles.title}>Sign in</h1>
			<p className={styles.lead}>
				Signing in lets an AI agent read Penn Track departures for you through the MCP server. The
				departure board itself needs no account.
			</p>
			<Suspense>
				<Options searchParams={searchParams} />
			</Suspense>
		</main>
	);
}

async function Options({ searchParams }: Pick<PageProps<'/sign-in'>, 'searchParams'>) {
	const params = await searchParams;
	const server = getAuthServer();
	if (!isConfigured(server)) {
		return <p className={styles.error}>Sign-in isn’t set up on this server yet.</p>;
	}
	const code = typeof params.error === 'string' ? params.error.toLowerCase() : undefined;
	return (
		<>
			{code && (
				<p className={styles.error} role="alert">
					{ERRORS[code] ?? `Sign-in failed (${code}).`}
				</p>
			)}
			<SignInButtons github={GITHUB_ENABLED} dev={server.devLogin} />
			{!GITHUB_ENABLED && !server.devLogin && (
				<p className={styles.muted}>GitHub sign-in isn’t configured on this server.</p>
			)}
		</>
	);
}
