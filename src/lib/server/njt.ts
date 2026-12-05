import { NJT_PASSWORD, NJT_TOKEN, NJT_USERNAME } from '@/lib/server/env';
import type { KvStore } from './kv';
import { dailyBudget, sharedToken } from './shared';
import type { NjtStationInfo, NjtStationSchedule } from './njt-normalize';
import { scheduleBudget, type SchedulePurpose } from './station-schedule';

// NJ Transit RailData API. Every call is a multipart/form-data POST.
// NJT allows only 5 new tokens per day per account, so the token lives in the shared
// store and is reused for as long as NJT accepts it. NJT_TOKEN seeds the store.
const BASE = 'https://raildata.njtransit.com/api/TrainData';
const STATION = 'NY'; // New York Penn Station

class InvalidTokenError extends Error {}

type Options = {
	/** Defaults to NJT_USERNAME / NJT_PASSWORD; tests pass their own. */
	credentials?: { username?: string; password?: string };
	/** Defaults to NJT_TOKEN. */
	seed?: string;
	now?: () => number;
	production?: boolean;
};

export type NjtClient = ReturnType<typeof njtClient>;

export function njtClient(
	store: KvStore,
	{
		credentials = { username: NJT_USERNAME, password: NJT_PASSWORD },
		seed = NJT_TOKEN,
		now,
		production
	}: Options = {}
) {
	const budget = dailyBudget(store, { now });
	const schedule = scheduleBudget(store, { now, production });

	async function post(method: string, fields: Record<string, string>): Promise<unknown> {
		// Every request counts toward NJT's 100,000-a-day cap, getToken included.
		await budget.take();

		const body = new FormData();
		for (const [k, v] of Object.entries(fields)) body.append(k, v);

		const res = await fetch(`${BASE}/${method}`, {
			method: 'POST',
			body,
			signal: AbortSignal.timeout(10_000)
		});
		const text = await res.text();
		let data: unknown;
		try {
			data = JSON.parse(text);
		} catch {
			throw new Error(`NJT ${method}: HTTP ${res.status}, non-JSON response`);
		}

		const message = (data as { errorMessage?: string } | null)?.errorMessage;
		if (message === 'Invalid token.') throw new InvalidTokenError(message);
		if (!res.ok || message) throw new Error(`NJT ${method}: HTTP ${res.status} ${message ?? ''}`);
		return data;
	}

	const tokens = sharedToken(store, {
		seed,
		async issue() {
			const { username, password } = credentials;
			if (!username || !password) {
				throw new Error('NJT_USERNAME and NJT_PASSWORD are required when DATA_SOURCE=njt');
			}
			// Spends one of the account's 5 daily tokens.
			console.warn('NJT: requesting a new API token');
			const res = (await post('getToken', { username, password })) as {
				Authenticated?: string;
				UserToken?: string;
			};
			if (res.Authenticated !== 'True' || !res.UserToken) {
				throw new Error('NJT getToken: credentials rejected');
			}
			return res.UserToken;
		}
	});

	/** Calls with the shared token, and once more with a fresh one if NJT rejects it. */
	async function withToken<T>(call: (token: string) => Promise<T>): Promise<T> {
		const token = (await tokens.current()) ?? (await tokens.refresh());
		try {
			return await call(token);
		} catch (err) {
			if (!(err instanceof InvalidTokenError)) throw err;
			return call(await tokens.refresh(token));
		}
	}

	return {
		/** The next 19 trains from New York (Amtrak included). */
		getTrainSchedule(): Promise<NjtStationInfo> {
			return withToken(
				async (token) =>
					(await post('getTrainSchedule', { token, station: STATION })) as NjtStationInfo
			);
		},

		/**
		 * The whole day's timetable for New York. Limited to 5 calls a day by NJT, so every
		 * call goes through the schedule budget under `purpose`'s share.
		 */
		async getStationSchedule(purpose: SchedulePurpose): Promise<NjtStationSchedule> {
			await schedule.attempt(purpose);
			return withToken(async (token) => {
				await schedule.request();
				const data = await post('getStationSchedule', {
					token,
					station: STATION,
					NJTOnly: 'true'
				});
				// The response is a top-level array of stations; we ask for one.
				return (Array.isArray(data) ? (data[0] ?? {}) : data) as NjtStationSchedule;
			});
		}
	};
}
