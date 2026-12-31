import type { ReactNode } from 'react';
import Link from 'next/link';
import { ThemeToggle } from '@/components/ThemeToggle';
import styles from './auth.module.css';

// The frame shared by /sign-in, /consent, /account and /connect: the board's header language
// (mono label, hairline rule, theme switch) around a narrow column.

export default function AuthLayout({ children }: { children: ReactNode }) {
	return (
		<>
			<header className={styles.header}>
				<div className={styles.bar}>
					<Link href="/" className={styles.brand}>
						<span className={styles.brandName}>Penn Track</span>
						<span className={styles.brandSub}>NY Penn departures</span>
					</Link>
					<nav className={styles.nav} aria-label="Site">
						<Link href="/connect">Connect</Link>
						<Link href="/account">Account</Link>
					</nav>
					<ThemeToggle />
				</div>
			</header>
			{children}
		</>
	);
}
