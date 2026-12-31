'use client';

import { useEffect, useState } from 'react';
import type { BoardSnapshot, Departure } from '@/lib/types';
import { leavesAt } from '@/lib/format';
import { useBoard } from '@/lib/data/useBoard';
import { WINDOWS, useWindowMinutes } from '@/lib/windows';
import { BoardHeader, type Signal } from './BoardHeader';
import { DepartureRow, DepartureTableRow, type Change } from './DepartureRow';
import styles from './Board.module.css';

// NJT's terms: when data is more than a minute old, say it may not be real time.
const STALE_MS = 60_000;
const CHANGE_MS = 10_000; // how long a change stays marked (the badge pulse runs ~6 s)

type Props = {
	/** The server-rendered board, or null if the server couldn't fetch one. */
	initial: BoardSnapshot | null;
	/** The server's clock when it rendered, so the first client render matches exactly. */
	serverNow: number;
};

/** The whole interactive screen: header, live board, banners. */
export function Board({ initial, serverNow }: Props) {
	const { snapshot, connection } = useBoard(initial);
	const [windowMin, setWindowMin] = useWindowMinutes();
	const now = useClock(serverNow);
	const changes = useChanges(snapshot);

	// The banner hides when dismissed, and comes back the next time the connection drops.
	const offline = connection === 'offline';
	const [dismissed, setDismissed] = useState(false);
	const [wasOffline, setWasOffline] = useState(offline);
	if (offline !== wasOffline) {
		setWasOffline(offline);
		if (!offline) setDismissed(false);
	}

	const fetchedAt = snapshot ? Date.parse(snapshot.fetchedAt) : null;
	const stale = fetchedAt !== null && now - fetchedAt > STALE_MS;
	const signal: Signal = stale ? 'stale' : connection;
	const visible = (snapshot?.departures ?? []).filter(
		(d) => Date.parse(d.departsAt) <= now + windowMin * 60_000 && leavesAt(d) > now
	);
	const phrase = WINDOWS.find((w) => w.minutes === windowMin)?.phrase ?? 'this window';

	return (
		<>
			<BoardHeader
				now={now}
				fetchedAt={fetchedAt}
				signal={signal}
				windowMin={windowMin}
				onPick={setWindowMin}
			>
				{offline && !dismissed && (
					<div className={styles.banner} role="status">
						<span>Connection lost. Retrying…</span>
						<button type="button" aria-label="Dismiss" onClick={() => setDismissed(true)}>
							<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
								<path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" />
							</svg>
						</button>
					</div>
				)}
				{stale && (
					<p className={styles.stale} role="status">
						Information may not be real time
					</p>
				)}
			</BoardHeader>

			<main className={styles.main} aria-busy={!snapshot}>
				{!snapshot ? (
					<SkeletonRows />
				) : visible.length === 0 ? (
					<p className={styles.empty}>No departures in {phrase}</p>
				) : (
					<>
						{/* Phones get the card list, wider screens the table; CSS shows one. */}
						<ul className={styles.list} aria-label="Departures">
							{visible.map((d) => (
								<DepartureRow key={d.id} departure={d} change={changes.get(d.id)} />
							))}
						</ul>
						<table className={styles.table} aria-label="Departures">
							<thead>
								<tr>
									<th scope="col" className={styles.colTime}>
										Time
									</th>
									<th scope="col" className={styles.colTrain}>
										Train
									</th>
									<th scope="col" className={styles.colLine}>
										Line
									</th>
									<th scope="col">To</th>
									<th scope="col" className={styles.colStatus}>
										Status
									</th>
									<th scope="col" className={styles.colTrack}>
										Track
									</th>
								</tr>
							</thead>
							<tbody>
								{visible.map((d) => (
									<DepartureTableRow key={d.id} departure={d} change={changes.get(d.id)} />
								))}
							</tbody>
						</table>
					</>
				)}
			</main>
		</>
	);
}

/** What shows while the server is still fetching the first board. */
export function BoardSkeleton() {
	return (
		<>
			<BoardHeader
				now={null}
				fetchedAt={null}
				signal="connecting"
				windowMin={60}
				onPick={() => {}}
			/>
			<main className={styles.main} aria-busy>
				<SkeletonRows />
			</main>
		</>
	);
}

function SkeletonRows() {
	return (
		<ul className={styles.skeletonList} aria-label="Loading departures">
			{Array.from({ length: 8 }, (_, i) => (
				<li key={i} className={styles.skeleton}>
					<span />
					<span />
					<span />
				</li>
			))}
		</ul>
	);
}

/** The current time, ticking every second for the header clock. Starts from the server's. */
function useClock(serverNow: number) {
	const [now, setNow] = useState(serverNow);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

/**
 * Trains whose track just posted or whose status just changed while the board was open,
 * kept for ~10 s so their rows can highlight once.
 */
function useChanges(snapshot: BoardSnapshot | null): ReadonlyMap<string, Change> {
	const [changes, setChanges] = useState<ReadonlyMap<string, Change>>(new Map());
	const [previous, setPrevious] = useState(snapshot);

	// Compare with the previous snapshot during render (React's pattern for reacting to a
	// changed value without an extra effect pass).
	if (snapshot !== previous) {
		setPrevious(snapshot);
		const before = new Map<string, Departure>((previous?.departures ?? []).map((d) => [d.id, d]));
		const found: [string, Change][] = [];
		for (const d of snapshot?.departures ?? []) {
			const old = before.get(d.id);
			if (!old) continue;
			if (d.track.kind === 'posted' && old.track.kind !== 'posted') found.push([d.id, 'track']);
			else if (d.status !== old.status) found.push([d.id, 'status']);
		}
		if (found.length) setChanges((current) => new Map([...current, ...found]));
	}

	useEffect(() => {
		if (changes.size === 0) return;
		const timer = setTimeout(() => setChanges(new Map()), CHANGE_MS);
		return () => clearTimeout(timer);
	}, [changes]);

	return changes;
}
