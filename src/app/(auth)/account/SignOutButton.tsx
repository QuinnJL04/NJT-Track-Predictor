'use client';

import { useRouter } from 'next/navigation';
import { authClient } from '@/lib/auth/client';
import styles from '../auth.module.css';

export function SignOutButton() {
	const router = useRouter();
	return (
		<button
			type="button"
			className={styles.secondary}
			onClick={async () => {
				await authClient.signOut();
				router.push('/');
				router.refresh();
			}}
		>
			Sign out
		</button>
	);
}
