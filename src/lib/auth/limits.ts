import type { KvStore } from '@/lib/server/kv';
import {
	clientIp,
	rateLimiter,
	REGISTRATION_LIMITS,
	SIGN_IN_LIMITS,
	tooManyRequests
} from '@/lib/server/rate-limit';
import { AUTH_BASE_PATH } from './config';

// Per-IP limits on the auth endpoints a bot would hammer (docs/archive/mcp-oauth-site.md §5):
// client registration (10 an hour) and sign-in attempts (20 an hour). Over the limit: 429 with
// Retry-After, before Better Auth sees the request.

export function authLimits(store: KvStore, now?: () => number) {
	const register = rateLimiter(store, 'register', REGISTRATION_LIMITS, now);
	const signIn = rateLimiter(store, 'sign-in', SIGN_IN_LIMITS, now);

	/** Undefined to let the request through, or the 429 to answer with. */
	return async (req: Request): Promise<Response | undefined> => {
		if (req.method !== 'POST') return undefined;
		const path = new URL(req.url).pathname.slice(AUTH_BASE_PATH.length);
		const limit =
			path === '/oauth2/register'
				? register
				: path.startsWith('/sign-in/') || path === '/dev/sign-in'
					? signIn
					: undefined;
		if (!limit) return undefined;
		const decision = await limit(`ip:${clientIp(req)}`);
		return decision.ok ? undefined : tooManyRequests(decision.retryAfterSec);
	};
}
