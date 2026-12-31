import type { TrackInfo } from '@/lib/types';
import { predictedLabel, predictedShare, trackAriaLabel } from '@/lib/format';
import { cx } from '@/lib/cx';
import styles from './TrackBadge.module.css';

type Props = {
	track: TrackInfo;
	/** The track just posted: pulse once to draw the eye. */
	fresh?: boolean;
	/** `stack` (phone card, number over label) or `inline` (desktop table row). */
	layout?: 'stack' | 'inline';
};

/**
 * Posted tracks are solid and high contrast. Predicted tracks are a dashed outline with
 * "likely" and a small bar for how sure the model is. The two never look alike.
 */
export function TrackBadge({ track, fresh = false, layout = 'stack' }: Props) {
	const share = track.kind === 'predicted' ? predictedShare(track.tracks) : 0;
	const label =
		track.kind === 'predicted'
			? `${trackAriaLabel(track)}, ${confidence(share)}`
			: trackAriaLabel(track);

	return (
		<div
			className={cx(styles.badge, styles[layout], styles[track.kind], fresh && styles.fresh)}
			data-track={track.kind}
			role="img"
			aria-label={label}
		>
			{track.kind === 'posted' && (
				<>
					<span className={styles.label}>Trk</span>
					<span className={styles.num}>{track.track}</span>
				</>
			)}
			{track.kind === 'predicted' && (
				<>
					<span className={styles.num}>{predictedLabel(track.tracks)}</span>
					<span className={styles.likely}>
						likely
						<span className={styles.meter}>
							<span style={{ width: `${Math.round(share * 100)}%` }} />
						</span>
					</span>
				</>
			)}
			{track.kind === 'unknown' && <span className={styles.num}>—</span>}
		</div>
	);
}

function confidence(p: number): string {
	if (p >= 0.8) return 'high confidence';
	if (p >= 0.6) return 'medium confidence';
	return 'low confidence';
}
