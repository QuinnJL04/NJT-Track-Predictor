'use client';

import type { ReactNode } from 'react';
import type { Connection } from '@/lib/data/board';
import { ageLabel, clockSeconds } from '@/lib/format';
import type { WindowMinutes } from '@/lib/windows';
import { ThemeToggle } from './ThemeToggle';
import { WindowPicker } from './WindowPicker';
import styles from './BoardHeader.module.css';

/** The header's connection readout: the transport's state, or "stale" past a minute. */
export type Signal = Connection | 'stale';

const SIGNAL_LABEL: Record<Signal, string> = {
	connecting: 'Connecting',
	live: 'Live',
	polling: 'Polling',
	offline: 'Offline',
	stale: 'Stale'
};

type Props = {
	/** The current time, or null in the static shell (no clock yet). */
	now: number | null;
	/** When the shown board was fetched upstream, or null before the first board. */
	fetchedAt: number | null;
	signal: Signal;
	windowMin: WindowMinutes;
	onPick: (minutes: WindowMinutes) => void;
	/** Notices under the bar: the connection banner and the stale notice. */
	children?: ReactNode;
};

export function BoardHeader({ now, fetchedAt, signal, windowMin, onPick, children }: Props) {
	const clock = now === null ? null : clockSeconds(now);

	return (
		<header className={styles.header}>
			<div className={styles.bar}>
				<div className={styles.station}>
					<h1 className={styles.title}>NY Penn Station</h1>
					<p className={styles.sub}>NJ Transit departures</p>
				</div>

				<p className={styles.signal} data-signal={signal}>
					<span className={styles.dot} aria-hidden="true" />
					<span className={styles.state}>{SIGNAL_LABEL[signal]}</span>
					{now !== null && fetchedAt !== null && (
						<span className={styles.age}>
							<span className={styles.ageWord}>updated </span>
							{ageLabel(now - fetchedAt)}
						</span>
					)}
				</p>

				<p className={styles.clock}>
					<span className="visually-hidden">Time now </span>
					{clock ? (
						<>
							{clock.time}
							<span className={styles.period}> {clock.period}</span>
						</>
					) : (
						<span aria-hidden="true">--:--:--</span>
					)}
				</p>

				<div className={styles.picker}>
					<WindowPicker value={windowMin} onChange={onPick} />
				</div>
				<div className={styles.toggle}>
					<ThemeToggle />
				</div>
			</div>
			{children}
		</header>
	);
}
