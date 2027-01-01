// Who may sign in: any GitHub account except the logins on AUTH_BLOCKED_GITHUB_LOGINS,
// compared case-insensitively, plus the fixed dev user when AUTH_DEV_LOGIN is on. Sign-up is
// open; the per-user and total MCP limits (rate-limit.ts) bound what any one account, or
// many, can cost.

/** The local user the dev sign-in creates. Its email is on a reserved domain, so no GitHub
 * account can ever share it. */
export const DEV_USER = { email: 'dev@penn-track.invalid', name: 'Dev user' } as const;

export type Access = (user: { githubLogin?: string | null; email?: string | null }) => boolean;

/** Parses "QuinnJL04, someone" into a lower-case set, ignoring blanks. */
export function parseLogins(value: string): Set<string> {
	return new Set(
		value
			.split(',')
			.map((login) => login.trim().toLowerCase())
			.filter(Boolean)
	);
}

export function access(blockedLogins: string, devLogin: boolean): Access {
	const blocked = parseLogins(blockedLogins);
	return (user) => {
		if (user.githubLogin) return !blocked.has(user.githubLogin.toLowerCase());
		return devLogin && user.email === DEV_USER.email;
	};
}
