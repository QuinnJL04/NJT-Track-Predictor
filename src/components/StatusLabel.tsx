import type { Departure } from '@/lib/types';
import { cx } from '@/lib/cx';
import styles from './StatusLabel.module.css';

/**
 * The train's status. On-time trains get nothing on the phone card (`showOnTime` off) to
 * keep it quiet, and a muted "On time" in the desktop table so the column stays readable.
 */
export function StatusLabel({
	departure: d,
	showOnTime = false
}: {
	departure: Departure;
	showOnTime?: boolean;
}) {
	// From the timetable, beyond the live feed: no real-time status to show.
	if (d.status === 'scheduled') return <span className={styles.quiet}>Scheduled</span>;
	if (d.status === 'delayed' && d.delayMin) {
		return <span className={cx(styles.pill, styles.delayed)}>Delayed {d.delayMin} min</span>;
	}
	if (d.status === 'cancelled') {
		return <span className={cx(styles.pill, styles.cancelled)}>Cancelled</span>;
	}
	if (d.status === 'boarding') {
		return <span className={cx(styles.pill, styles.boarding)}>Boarding</span>;
	}
	return showOnTime ? <span className={styles.quiet}>On time</span> : null;
}
