import { betterAuth, type BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { jwt } from 'better-auth/plugins';
import { mcp } from '@better-auth/mcp';
import { allowlist, DEV_USER, type Allowlist } from './allowlist';

// The OAuth 2.1 authorization server in front of /api/mcp (docs/archive/mcp-oauth-site.md §4),
// built with Better Auth's MCP plugin (@better-auth/mcp, the OAuth Provider configured for MCP).
// No Next.js imports: the app builds it from env in server.ts, tests build it on PGlite.

export const AUTH_BASE_PATH = '/api/auth';
export const MCP_PATH = '/api/mcp';
/** The one scope the tools need; offline_access is what gets a refresh token. */
export const MCP_SCOPE = 'mcp:read';

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

export type AuthConfig = {
	/** The site's public origin, e.g. https://penn-track.example (no path). */
	origin: string;
	secret: string;
	/** A pg Pool, or anything with the same connect() (tests pass a PGlite shim). */
	database: unknown;
	github?: { clientId: string; clientSecret: string };
	/** AUTH_ALLOWED_GITHUB_LOGINS. */
	allowedLogins: string;
	/** AUTH_DEV_LOGIN: adds POST /api/auth/dev/sign-in, never in production (env.ts). */
	devLogin: boolean;
};

/** The MCP resource identifier: what clients send as `resource` and tokens carry as `aud`. */
export const mcpResource = (origin: string) => `${origin}${MCP_PATH}`;

const notAllowed = () =>
	new APIError('FORBIDDEN', {
		code: 'NOT_ALLOWED',
		message: 'This GitHub account is not on the Penn Track allowlist.'
	});

/**
 * Signs in as the fixed local dev user, creating it on first use. A plugin endpoint rather
 * than a page action so that, like a GitHub sign-in, the OAuth provider's after-hook sees the
 * new session cookie and continues a pending authorization request (oauth_query).
 */
function devSignIn(): BetterAuthPlugin {
	return {
		id: 'penn-track-dev-sign-in',
		endpoints: {
			devSignIn: createAuthEndpoint('/dev/sign-in', { method: 'POST' }, async (ctx) => {
				const adapter = ctx.context.internalAdapter;
				const found = await adapter.findUserByEmail(DEV_USER.email);
				const user =
					found?.user ??
					(await adapter.createUser({ ...DEV_USER, emailVerified: true }, { method: 'dev' }));
				const session = await adapter.createSession(user.id);
				await setSessionCookie(ctx, { session, user });
				return ctx.json({ ok: true });
			})
		}
	};
}

/**
 * Every authorization includes offline_access, so every MCP client gets a refresh token
 * (docs/archive/mcp-oauth-site.md §4.2: 1 h access, 30-day rotating refresh). Better Auth only
 * issues one for that scope, and MCP clients add it only when they think to (SEP-2207), so a client
 * asking for just mcp:read would otherwise have to send the user back through sign-in every hour.
 * Registered clients always hold the scope: registration grants the configured set.
 */
function alwaysOfflineAccess(): BetterAuthPlugin {
	return {
		id: 'penn-track-offline-access',
		hooks: {
			before: [
				{
					matcher: (ctx) => ctx.path === '/oauth2/authorize',
					handler: createAuthMiddleware(async (ctx) => {
						const scope = ctx.query?.scope;
						if (typeof scope !== 'string' || scope.split(' ').includes('offline_access')) return;
						return { context: { query: { ...ctx.query, scope: `${scope} offline_access` } } };
					})
				}
			]
		}
	};
}

export function createAuth(config: AuthConfig) {
	const allowed: Allowlist = allowlist(config.allowedLogins, config.devLogin);
	const resource = mcpResource(config.origin);

	return betterAuth({
		appName: 'Penn Track',
		baseURL: config.origin,
		basePath: AUTH_BASE_PATH,
		secret: config.secret,
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a pg Pool or a shim of one
		database: config.database as any,
		telemetry: { enabled: false },
		// Better Auth's own per-endpoint rate limits (on in production) key by client IP. On
		// Vercel x-forwarded-for is set by the platform (see clientIp in rate-limit.ts).
		advanced: { ipAddress: { ipAddressHeaders: ['x-forwarded-for'] } },
		// The JWT plugin's own /token would hand out session JWTs signed with the access-token
		// key; MCP clients only ever need OAuth access tokens. Users never edit their profile,
		// and githubLogin must only ever come from GitHub (see additionalFields).
		disabledPaths: ['/token', '/update-user'],
		emailAndPassword: { enabled: false },
		// GitHub's token is only used at sign-in to read the profile; keep it encrypted at rest.
		account: { accountLinking: { enabled: false }, encryptOAuthTokens: true },
		socialProviders: config.github
			? {
					github: {
						clientId: config.github.clientId,
						clientSecret: config.github.clientSecret,
						// Keep the login current: the allowlist is by login.
						overrideUserInfoOnSignIn: true,
						mapProfileToUser: (profile) => ({ githubLogin: profile.login })
					}
				}
			: undefined,
		user: {
			additionalFields: {
				// `input: true` only so mapProfileToUser can set it (Better Auth drops server-only
				// fields from provider profiles); /update-user, the one route users could set it
				// through, is disabled.
				githubLogin: { type: 'string', required: false, input: true }
			}
		},
		databaseHooks: {
			user: {
				create: {
					// Refuse before the row exists, so a stranger leaves no user or account behind.
					before: async (user) => {
						if (!allowed(user as { githubLogin?: string; email?: string })) throw notAllowed();
						return { data: user };
					}
				},
				update: {
					// A returning user whose login was renamed off the list.
					before: async (user) => {
						const login = (user as { githubLogin?: string }).githubLogin;
						if (login !== undefined && !allowed({ githubLogin: login })) throw notAllowed();
						return { data: user };
					}
				}
			},
			session: {
				create: {
					// A returning user removed from the allowlist gets no new session.
					before: async (session, ctx) => {
						const user = await ctx?.context.internalAdapter.findUserById(session.userId);
						if (!user || !allowed(user as { githubLogin?: string; email?: string })) {
							throw notAllowed();
						}
						return { data: session };
					}
				}
			}
		},
		onAPIError: { errorURL: '/sign-in' },
		plugins: [
			jwt({ disableSettingJwtHeader: true }),
			mcp({
				resource,
				loginPage: '/sign-in',
				consentPage: '/consent',
				scopes: [MCP_SCOPE, 'offline_access'],
				// Authorization code (+ PKCE, always required) and refresh only.
				grantTypes: ['authorization_code', 'refresh_token'],
				// Agents register themselves (RFC 7591). Registration is open by design; it is
				// rate limited per IP (route.ts) and a client gets nothing until an allowlisted
				// user consents.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				clientRegistrationDefaultApplicationType: 'infer',
				accessTokenExpiresIn: HOUR,
				refreshTokenExpiresIn: 30 * DAY,
				// Strict rotation: a reused refresh token revokes the whole family.
				refreshTokenReuseInterval: 0
			}),
			alwaysOfflineAccess(),
			...(config.devLogin ? [devSignIn()] : [])
		]
	});
}

export type Auth = ReturnType<typeof createAuth>;
