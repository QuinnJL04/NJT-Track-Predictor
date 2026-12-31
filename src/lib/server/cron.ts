import { timingSafeEqual } from 'node:crypto';
import { CRON_SECRET } from '@/lib/server/env';

/** True when the request carries `Authorization: Bearer $CRON_SECRET`. Always false unset. */
export function authorized(header: string | null): boolean {
	if (!CRON_SECRET || !header) return false;
	const expected = Buffer.from(`Bearer ${CRON_SECRET}`);
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}
