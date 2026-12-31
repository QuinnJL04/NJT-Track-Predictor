'use client';

import { useState } from 'react';
import { authClient } from '@/lib/auth/client';
import styles from '../auth.module.css';

/** Allow or Deny; Better Auth answers with the redirect back to the client, which the auth
 * client follows. */
export function ConsentButtons() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function answer(accept: boolean) {
		setBusy(true);
		setError(null);
		const { error } = await authClient.oauth2.consent({ accept });
		if (error) {
			setError(error.message || 'Something went wrong. Start again from your agent.');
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
				<button
					type="button"
					className={styles.button}
					disabled={busy}
					onClick={() => answer(true)}
				>
					Allow
				</button>
				<button
					type="button"
					className={styles.secondary}
					disabled={busy}
					onClick={() => answer(false)}
				>
					Deny
				</button>
			</div>
		</>
	);
}
