import type { KvStore } from '@/lib/server/kv';
import type { Access } from './access';
import type { Auth } from './config';

// What a user has granted MCP clients, and taking it back (docs/archive/mcp-oauth-site.md §4.4).
//
// Access tokens are JWTs checked against the signing keys, so on their own they stay valid
// for their hour even after a revoke. The MCP gate therefore also asks `isActive` on every
// request: the user must not be blocked and the client's consent must still exist and
// predate the token. Revoking deletes the consent and revokes the refresh tokens, so the
// very next call is a 401 and the client can't refresh its way back in.

export type ConnectedClient = {
	clientId: string;
	name: string;
	/** When the user approved it (ms since epoch). */
	grantedAt: number;
	/** The last MCP request with one of its tokens, if any. */
	lastUsedAt?: number;
};

type ConsentRow = { id: string; clientId: string; userId: string; createdAt: Date };
type ClientRow = { clientId: string; name?: string | null };

const LAST_USED_TTL_MS = 90 * 24 * 60 * 60_000;
const lastUsedKey = (userId: string, clientId: string) => `mcp:last-used:${userId}:${clientId}`;

export function grants(auth: Auth, allowed: Access, store: KvStore) {
	const ctx = () => auth.$context;

	async function consents(userId: string, clientId?: string): Promise<ConsentRow[]> {
		const { adapter } = await ctx();
		return adapter.findMany<ConsentRow>({
			model: 'oauthConsent',
			where: [
				{ field: 'userId', value: userId },
				...(clientId ? [{ field: 'clientId', value: clientId }] : [])
			]
		});
	}

	return {
		/**
		 * Whether a verified access token may still be used: its user is not blocked, and the
		 * client's consent exists and was given no later than the token was issued (so a token
		 * from before a revoke stays dead even if the user approves the client again). Records
		 * the use for /account. Returns the user's GitHub login (null for the dev user) when
		 * the token is live, or null when it isn't.
		 */
		async isActive(token: {
			userId: string;
			clientId: string;
			issuedAt: number;
		}): Promise<{ githubLogin: string | null } | null> {
			const { internalAdapter } = await ctx();
			const [user, rows] = await Promise.all([
				internalAdapter.findUserById(token.userId),
				consents(token.userId, token.clientId)
			]);
			if (!user || !allowed(user as { githubLogin?: string; email?: string })) return null;
			if (rows.length === 0) return null;
			const grantedAt = Math.min(...rows.map((r) => new Date(r.createdAt).getTime()));
			if (Math.floor(grantedAt / 1000) > token.issuedAt) return null;
			await store.set(lastUsedKey(token.userId, token.clientId), Date.now(), LAST_USED_TTL_MS);
			return { githubLogin: (user as { githubLogin?: string | null }).githubLogin ?? null };
		},

		/** The clients this user has approved, newest first. */
		async list(userId: string): Promise<ConnectedClient[]> {
			const { adapter } = await ctx();
			const rows = await consents(userId);
			const byClient = new Map<string, number>();
			for (const r of rows) {
				const t = new Date(r.createdAt).getTime();
				byClient.set(r.clientId, Math.min(t, byClient.get(r.clientId) ?? t));
			}
			const list = await Promise.all(
				[...byClient].map(async ([clientId, grantedAt]) => {
					const client = await adapter.findOne<ClientRow>({
						model: 'oauthClient',
						where: [{ field: 'clientId', value: clientId }]
					});
					const lastUsedAt = await store.get<number>(lastUsedKey(userId, clientId));
					return { clientId, name: client?.name || 'Unnamed client', grantedAt, lastUsedAt };
				})
			);
			return list.sort((a, b) => b.grantedAt - a.grantedAt);
		},

		/** Ends the client's access for this user: consent gone, refresh tokens revoked. */
		async revoke(userId: string, clientId: string): Promise<void> {
			const { adapter } = await ctx();
			const where = [
				{ field: 'userId', value: userId },
				{ field: 'clientId', value: clientId }
			];
			await adapter.updateMany({
				model: 'oauthRefreshToken',
				where: [...where, { field: 'revoked', value: null }],
				update: { revoked: new Date() }
			});
			await adapter.deleteMany({ model: 'oauthAccessToken', where });
			await adapter.deleteMany({ model: 'oauthConsent', where });
			await store.del(lastUsedKey(userId, clientId));
		}
	};
}

export type Grants = ReturnType<typeof grants>;
