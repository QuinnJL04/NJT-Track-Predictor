import { memo, type CSSProperties } from 'react';
import type { Departure } from '@/lib/types';
import { clockTime } from '@/lib/format';
import { cx } from '@/lib/cx';
import { StatusLabel } from './StatusLabel';
import { TrackBadge } from './TrackBadge';
import styles from './DepartureRow.module.css';

/** What just changed on a train, for a one-off highlight. */
export type Change = 'track' | 'status';

type Props = { departure: Departure; change?: Change };

const lineStyle = (d: Departure) => ({ '--line-color': d.lineColor }) as CSSProperties;

/** One departure as a phone card: time, line bar, destination and status, track. */
export const DepartureRow = memo(function DepartureRow({ departure: d, change }: Props) {
	const when = clockTime(d.departsAt);

	return (
		<li
			className={cx(
				styles.row,
				d.status === 'cancelled' && styles.cancelled,
				change && styles.flash
			)}
			style={lineStyle(d)}
		>
			<div className={styles.time}>
				<span className={styles.hm}>{when.time}</span>
				<span className={styles.period}>{when.period}</span>
			</div>

			<div className={styles.trip}>
				<div className={styles.name}>{d.destination}</div>
				<div className={styles.meta}>
					<StatusLabel departure={d} />
					<span className={styles.train}>
						<span className="visually-hidden">{d.line} train </span>#{d.trainNumber}
					</span>
				</div>
			</div>

			<TrackBadge track={d.track} fresh={change === 'track'} />
		</li>
	);
});

/** The same departure as a desktop table row. */
export const DepartureTableRow = memo(function DepartureTableRow({ departure: d, change }: Props) {
	const when = clockTime(d.departsAt);

	return (
		<tr
			className={cx(
				styles.tr,
				d.status === 'cancelled' && styles.cancelled,
				change && styles.flash
			)}
			style={lineStyle(d)}
		>
			<td className={styles.time}>
				<span className={styles.hm}>{when.time}</span>
				<span className={styles.period}>{when.period}</span>
			</td>
			<td className={styles.train}>{d.trainNumber}</td>
			<td className={styles.line}>{d.line}</td>
			<td className={styles.name}>{d.destination}</td>
			<td>
				<StatusLabel departure={d} showOnTime />
			</td>
			<td className={styles.track}>
				<TrackBadge track={d.track} fresh={change === 'track'} layout="inline" />
			</td>
		</tr>
	);
});
