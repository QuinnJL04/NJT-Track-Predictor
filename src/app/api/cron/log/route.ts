import { connection } from 'next/server';
import { authorized } from '@/lib/server/cron';
import { getDb } from '@/lib/server/db';
import { logSnapshot } from '@/lib/server/observations';
import { getBoard } from '@/lib/server/source';

// Records the current board for training data. Called by Vercel Cron or an external
// scheduler with `Authorization: Bearer $CRON_SECRET`. Goes through the shared board
// cache, so it costs at most one upstream call per cache window. Only live rows are
// logged; timetable rows beyond the live feed are left to the label pipeline.

export async function GET(request: Request) {
	await connection();
	if (!authorized(request.headers.get('authorization'))) {
		return Response.json({ error: 'Unauthorized' }, { status: 401 });
	}

	const db = getDb();
	if (!db) return Response.json({ logged: 0, skipped: 'DATABASE_URL is not set' });

	try {
		const snapshot = await getBoard();
		const logged = await logSnapshot(db, snapshot);
		return Response.json(
			{ logged, fetchedAt: snapshot.fetchedAt },
			{ headers: { 'cache-control': 'no-store' } }
		);
	} catch (err) {
		console.error('training log failed', err);
		return Response.json({ error: 'Logging failed' }, { status: 500 });
	}
}
