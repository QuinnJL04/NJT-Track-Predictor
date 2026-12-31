'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { authClient } from '@/lib/auth/client';
import styles from '../auth.module.css';

// When this page was reached from an MCP client's authorization request, its URL carries
// the signed OAuth query; the auth client sends it along, and Better Auth continues to the
// consent screen once the session exists. Reached directly, sign-in ends on /account.

export function SignInButtons({ github, dev }: { github: boolean; dev: boolean }) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function run(action: () => Promise<{ error?: { message?: string } | null } | unknown>) {
		setBusy(true);
		setError(null);
		const result = (await action()) as { error?: { message?: string } | null; data?: unknown };
		if (result?.error) {
			setError(result.error.message || 'Sign-in failed.');
			setBusy(false);
		}
	}

	return (
		<>
			{error && (
				<p className={styles.error} role="alert">
					{error}
				</p>
			)}
			<div className={styles.actions}>
				{github && (
					<button
						type="button"
						className={styles.button}
						disabled={busy}
						onClick={() =>
							run(() =>
								authClient.signIn.social({
									provider: 'github',
									callbackURL: '/account',
									errorCallbackURL: '/sign-in'
								})
							)
						}
					>
						Sign in with GitHub
					</button>
				)}
				{dev && (
					<button
						type="button"
						className={styles.secondary}
						disabled={busy}
						onClick={() =>
							run(async () => {
								const res = await authClient.$fetch<{ ok?: boolean }>('/dev/sign-in', {
									method: 'POST',
									body: {}
								});
								// Mid-authorization the response is a redirect the client follows itself.
								if (res.data?.ok) router.push('/account');
								return res;
							})
						}
					>
						Dev sign-in
					</button>
				)}
			</div>
		</>
	);
}
