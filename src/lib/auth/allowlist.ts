// Who may sign in (docs/archive/mcp-oauth-site.md §4.3): GitHub logins on
// AUTH_ALLOWED_GITHUB_LOGINS, compared case-insensitively, plus the fixed dev user when
// AUTH_DEV_LOGIN is on.

/** The local user the dev sign-in creates. Its email is on a reserved domain, so no GitHub
 * account can ever share it. */
export const DEV_USER = { email: 'dev@penn-track.invalid', name: 'Dev user' } as const;

export type Allowlist = (user: { githubLogin?: string | null; email?: string | null }) => boolean;

/** Parses "QuinnJL04, someone" into a lower-case set, ignoring blanks. */
export function parseLogins(value: string): Set<string> {
	return new Set(
		value
			.split(',')
			.map((login) => login.trim().toLowerCase())
			.filter(Boolean)
	);
}

export function allowlist(logins: string, devLogin: boolean): Allowlist {
	const allowed = parseLogins(logins);
	return (user) => {
		if (user.githubLogin) return allowed.has(user.githubLogin.toLowerCase());
		return devLogin && user.email === DEV_USER.email;
	};
}
