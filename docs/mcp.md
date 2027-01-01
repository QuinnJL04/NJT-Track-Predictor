# MCP server

Penn Track serves its board to AI assistants over the
[Model Context Protocol](https://modelcontextprotocol.io) at
`https://njt-track-predictor.vercel.app/api/mcp`. The quick setup for users is in the
[README](../README.md#use-it-from-your-ai-assistant-mcp); this page has the details.

- **Transport:** Streamable HTTP, stateless (no sessions), built with `mcp-handler` 2.6.0
  on the MCP TypeScript SDK v2. Server name `penn-track`, version from `package.json`.
- **Auth:** OAuth 2.1 with Better Auth as the authorization server, inside the same app.
  Any GitHub account can sign up, except logins the owner has blocked.
- **Data:** the tools read the same cached board as the site (`getBoard()`), so a tool
  call never reaches NJ Transit on its own. See [data-flow.md](data-flow.md).

Code: `src/lib/mcp/tools.ts` (the tools as pure functions with their zod schemas),
`src/lib/mcp/server.ts` (registration), `src/lib/mcp/guard.ts` (OAuth gate and rate
limit), `src/app/api/mcp/route.ts` (the endpoint), `src/lib/auth/` (Better Auth).

## Tools

All four are read-only (`readOnlyHint: true`, `openWorldHint: false`). Each result has
`structuredContent` matching a declared output schema **and** a short text rendering for
clients that only read text.

| Tool             | Input                                                                                                                                                                    | Returns                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `get_departures` | `windowMinutes` 15–240 (default 60); `line`: a code (`NE`, `NC`, `ME`, `MC`, `GS`, `RV`) or a name; `destination`: part of the name, any case; `limit` 1–50 (default 20) | `{ station: "NY", fetchedAt, notice?, disclaimer, departures: Departure[] }`, soonest first     |
| `get_train`      | `trainNumber`: 1–5 digits                                                                                                                                                | One `Departure` plus `fetchedAt, notice?, disclaimer`; or an error "Train N isn't on the board" |
| `get_track`      | `trainNumber`                                                                                                                                                            | `{ trainNumber, posted, predicted, model, fetchedAt, notice?, disclaimer }`                     |
| `list_lines`     | none                                                                                                                                                                     | `{ fetchedAt, notice?, disclaimer, lines: [{ code, name, color }] }` for lines on the board now |

A `Departure` in tool output:

| Field                 | Meaning                                                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `trainNumber`         | NJT train number                                                                                                      |
| `line`, `destination` | Exactly as NJ Transit sent them                                                                                       |
| `lineCode`            | `NE`, `NC`, `ME`, `MC`, `GS`, `RV` (or `??`)                                                                          |
| `departsAt`           | Scheduled departure, UTC (`2026-12-31T20:29:00.000Z`)                                                                 |
| `departsAtLocal`      | The same in New York time with offset (`2026-12-31T15:29:00-05:00`)                                                   |
| `status`              | `on_time`, `delayed`, `boarding`, `cancelled`, or `scheduled` (timetable row beyond the live feed)                    |
| `delayMin`            | Minutes late, when known                                                                                              |
| `track`               | `{ kind: "posted", track }`, `{ kind: "predicted", tracks: [{ track, p }], estimate: true }` or `{ kind: "unknown" }` |
| `source`              | `live` (NJT's live feed) or `schedule` (the day's timetable)                                                          |

Notes:

- `get_train` and `get_track` pick the next train with that number that hasn't left
  (the same number can appear on two dates around midnight).
- In `get_track`, `posted` is the announced track or `null`; `predicted` lists up to 3
  tracks with probabilities while nothing is posted, and is empty once a track is. `model`
  is `"stub"` until the first trained model ships, then `"backoff-v1@<trainedAt>"`.
- `notice` is `"Information may not be real time"`, present when the board is over 60 s
  old. `disclaimer` is the text in `src/lib/disclaimer.ts`.
- If the board can't be fetched, a tool returns an error result ("The board is
  unavailable right now. Try again shortly.") rather than failing the request.

Example: `get_track` for a train with no posted track (mock data, stub predictor):

```json
{
	"content": [
		{
			"type": "text",
			"text": "Train 6601 (3:29 PM to Morristown): likely track 4 (70%) or 6 (17%) or 3 (7%), an estimate (model stub); no track posted yet.\n\nFetched 3:16 PM. Not affiliated with NJ Transit. Departures come from NJ Transit data, served from this site's server, and may be inaccurate, incomplete or delayed. “Likely” tracks are this site's estimates."
		}
	],
	"structuredContent": {
		"trainNumber": "6601",
		"posted": null,
		"predicted": [
			{ "track": "4", "p": 0.7 },
			{ "track": "6", "p": 0.17 },
			{ "track": "3", "p": 0.07 }
		],
		"model": "stub",
		"fetchedAt": "2026-12-31T20:16:52.933Z",
		"disclaimer": "Not affiliated with NJ Transit. Departures come from NJ Transit data, served from this site's server, and may be inaccurate, incomplete or delayed. “Likely” tracks are this site's estimates."
	}
}
```

And the text part of `get_departures` with `limit: 3`:

```
New York Penn departures, next 60 min:
3:18 PM  #3801  Northeast Corridor to Jersey Avenue  boarding, track 11
3:25 PM  #3201  North Jersey Coast to Long Branch  boarding, track 4
3:29 PM  #6601  Morris & Essex to Morristown  on time, likely track 4 (70%) or 6 (17%) or 3 (7%), an estimate
```

## The sign-in flow

MCP clients discover and complete this on their own; you only see the browser steps.

1. **401.** A call to `/api/mcp` without a valid token gets 401 with
   `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/api/mcp"`
   (plus `error="invalid_token"` when a token was sent and failed).
2. **Metadata.** The client reads the protected-resource document (RFC 9728;
   `resource` = `<origin>/api/mcp`, `authorization_servers` = `<origin>/api/auth`,
   scope `mcp:read`), then the authorization-server document (RFC 8414) at
   `/.well-known/oauth-authorization-server/api/auth`. Both are also served at the bare
   `/.well-known/...` paths, with CORS open.
3. **Registration.** The client registers itself with dynamic client registration
   (RFC 7591) at `/api/auth/oauth2/register`. Registration is open but limited to 10 an
   hour per IP, and a client gets nothing until a signed-in user approves it.
4. **Authorization code + PKCE.** The client sends the browser to
   `/api/auth/oauth2/authorize` with an S256 code challenge and
   `resource=<origin>/api/mcp`. Only the authorization-code and refresh-token grants
   exist; PKCE is required.
5. **Sign in.** `/sign-in` offers "Sign in with GitHub". A login not on
   `AUTH_BLOCKED_GITHUB_LOGINS` is refused with a plain message, and no account row is
   created. Anyone else gets an account on first sign-in.
6. **Consent.** `/consent` shows "<client name> wants to read Penn Track departures",
   what it may do (read departures, trains, tracks and lines; stay connected until
   revoked) and where the answer goes, with Allow and Deny. The name is whatever the
   client registered as. Clients that send `prompt=consent` (the MCP SDK does) see this
   screen on every authorization.
7. **Tokens.** The client exchanges the code at `/api/auth/oauth2/token`:
   - Access token: a JWT (`typ: at+jwt`), **1 hour**, audience `<origin>/api/mcp`,
     scopes `mcp:read offline_access`.
   - Refresh token: **30 days**, rotated on every use. Reusing an old one revokes the
     whole chain. `offline_access` is added to every authorization, so every client gets
     a refresh token even if it asked only for `mcp:read`.
8. **Every MCP request** is checked for signature, issuer, audience, expiry and scope,
   and then, against the database: the user isn't blocked, and their consent for
   this client still exists and is older than the token. Then the per-user rate limit
   applies: 60 requests a minute and 5,000 a day (429 with `Retry-After`). Then the total
   cap: 3,000 requests a UTC day from everyone together, since anyone can make more
   GitHub accounts. Logins on `AUTH_OWNER_GITHUB_LOGINS` skip it. A request refused by
   the per-user limit doesn't count toward the total.

**Revoke.** `/account` lists the clients you approved, with when each was last used, and
a Revoke button. Revoke deletes the consent and revokes the client's refresh tokens, so
its next call gets 401 and it can't refresh. [Blocking](#block-a-user) someone has the
same effect for all their clients on their next request.

## Client setup

The server URL for every client: `https://njt-track-predictor.vercel.app/api/mcp`.
`/connect` on the site shows the same instructions.

### Claude (claude.ai, Claude Desktop)

1. **Settings → Connectors → Add custom connector.** (On Team and Enterprise plans an
   owner may have to add it for the organization first.)
2. Name: `Penn Track`. URL: the server URL. Leave the advanced OAuth fields empty; the
   client registers itself.
3. Choose **Connect**, sign in with GitHub, choose **Allow**.
4. In a chat, make sure the connector is enabled in the tools menu, then ask away.

### Claude Code

```bash
claude mcp add --transport http penn-track https://njt-track-predictor.vercel.app/api/mcp
```

Run `/mcp` in Claude Code, select `penn-track` and authenticate; a browser opens for
sign-in and consent. Add `--scope user` to the command to have it in every project.

### Meta Muse

Not tested with Penn Track yet; these are the expected steps.

1. **Settings → Connectors → Add custom connector**, name `Penn Track`, the server URL.
2. If that option isn't there, ask Muse in chat: _"Create a custom connector named Penn
   Track at https://njt-track-predictor.vercel.app/api/mcp, Streamable HTTP, OAuth."_
3. Muse opens the sign-in page: **Sign in with GitHub**, then **Allow**.
4. Ask, for example, "What track will train 3855 leave from?" or "When's the next train
   to Trenton and what track?"

If Muse only supports API keys rather than OAuth, it can't connect yet; that would need
a personal-token option on the server.

### Other clients

Any MCP client that supports remote Streamable HTTP servers with OAuth (dynamic client
registration and PKCE) works: add the URL, no API key. To test by hand, the
[MCP Inspector](https://github.com/modelcontextprotocol/inspector)
(`npx @modelcontextprotocol/inspector`) can connect to the URL and run the OAuth flow.

## Troubleshooting

| Symptom                                                          | Cause and fix                                                                                                                                                                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "That GitHub account has been blocked from Penn Track"           | The login is in `AUTH_BLOCKED_GITHUB_LOGINS`. [Unblock it](#block-a-user) if that was a mistake.                                                                                                                               |
| 401 on every call, or the client keeps asking to reconnect       | The token expired, was revoked, or the refresh token was reused. Reconnect from the client. If it persists, revoke the client on `/account` and add it again.                                                                  |
| "This approval link is invalid or has expired"                   | The consent link is signed and short-lived. Start again from the client.                                                                                                                                                       |
| 503 `temporarily_unavailable`, "Sign-in is not configured"       | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` or `DATABASE_URL` is missing in that deployment.                                                                                                                                       |
| 429 "Too many requests"                                          | 60 MCP requests a minute or 5,000 a day per user; 3,000 a day from everyone together (owners exempt; the function logs say `total daily cap reached`); 10 registrations or 20 sign-ins an hour per IP. Wait for `Retry-After`. |
| A hosted assistant (Muse, claude.ai) can't reach your dev server | It runs in the cloud and can't see `localhost`. Use the production URL.                                                                                                                                                        |
| Sign-in on a preview deployment fails                            | Previews have their own URL. They need their own `BETTER_AUTH_URL` and a GitHub OAuth App whose callback points there. Use production.                                                                                         |
| A tool says "The board is unavailable right now"                 | NJT or the cache failed and there's no board to serve. Try again shortly; check the site.                                                                                                                                      |
| Answers say "Information may not be real time"                   | The board is over a minute old (NJT slow, or the daily budget nearly spent).                                                                                                                                                   |

## Block a user

Sign-up is open, so there's no one to add. To shut someone out:

1. Get their exact GitHub login (case doesn't matter). The `user` table's `githubLogin`
   column lists everyone who has signed in.
2. In Vercel → project `njt-track-predictor` → Settings → Environment Variables, set
   `AUTH_BLOCKED_GITHUB_LOGINS` for Production to a comma-separated list, e.g.
   `their-login,another`. From the CLI:

   ```bash
   vercel env rm AUTH_BLOCKED_GITHUB_LOGINS production   # if it's already set
   printf %s 'their-login' | vercel env add AUTH_BLOCKED_GITHUB_LOGINS production
   ```

3. Redeploy (Deployments → the latest → Redeploy, or `vercel --prod`). Environment
   changes only apply to new deployments.

Their tokens stop working on the next request and they can't sign in again. To unblock,
take the login out and redeploy.

`AUTH_OWNER_GITHUB_LOGINS` (default `QuinnJL04`) works the same way and lists the logins
that skip the total daily cap.

## Local testing

Sign-in needs a Postgres (any throwaway one) and the dev login, which signs in as a
fixed local user without GitHub:

```bash
psql "$DATABASE_URL" -f migrations/003_auth.sql
DATA_SOURCE=mock AUTH_DEV_LOGIN=1 BETTER_AUTH_URL=http://localhost:3000 \
  BETTER_AUTH_SECRET=$(openssl rand -base64 32) DATABASE_URL=postgres://... npm run dev
npm run mcp:oauth-e2e -- http://localhost:3000   # the whole flow, with a headless browser
```

`AUTH_DEV_LOGIN` set to anything in production stops the server at startup.
`npm run test:e2e` runs the same flow (`e2e/mcp-oauth.test.ts`) plus every tool through
the MCP SDK client (`e2e/mcp.test.ts`).
