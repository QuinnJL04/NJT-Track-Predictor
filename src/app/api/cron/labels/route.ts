import { connection } from 'next/server';
import { authorized } from '@/lib/server/cron';
import { getDb } from '@/lib/server/db';
import { runLabels } from '@/lib/server/labels';
import { njtClient } from '@/lib/server/njt';
import { getStore } from '@/lib/server/source';
import { ScheduleRefusedError } from '@/lib/server/station-schedule';

// Records the tracks departed trains used, from the station schedule. Called nightly by
// Vercel Cron (vercel.json, evening slot) and .github/workflows/labels.yml, both with
// `Authorization: Bearer $CRON_SECRET`. Runs once in each nightly slot (21:00–23:59 and
// 00:00–02:59 New York time) unless `?force=1`; the call budget applies either way. It
// fetches the schedule itself, under the labels share of the budget.

export const maxDuration = 30;

export async function GET(request: Request) {
	await connection();
	if (!authorized(request.headers.get('authorization'))) {
		return Response.json({ error: 'Unauthorized' }, { status: 401 });
	}

	const headers = { 'cache-control': 'no-store' };
	const db = getDb();
	if (!db) return Response.json({ labeled: 0, skipped: 'DATABASE_URL is not set' }, { headers });

	try {
		const store = getStore();
		const client = njtClient(store);
		const result = await runLabels({
			db,
			store,
			getSchedule: () => client.getStationSchedule('labels'),
			force: new URL(request.url).searchParams.get('force') === '1'
		});
		return Response.json(result, { headers });
	} catch (err) {
		if (err instanceof ScheduleRefusedError) {
			console.warn('label run refused', err.message);
			return Response.json({ error: err.message }, { status: 429, headers });
		}
		console.error('label run failed', err);
		return Response.json({ error: 'Label run failed' }, { status: 500, headers });
	}
}
