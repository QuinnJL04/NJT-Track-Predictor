# Spec: MCP server, OAuth and the site redesign

Status: draft (rev 1) · Owner: QuinnJL04 · 2026-12-31 · Builds on `real-data-and-model.md`

## 1. Goal

Penn Track becomes two things on one Next.js deployment:

1. **A site**: the Penn departures board, redesigned to look clean and technical, with no
   login required to read it.
2. **An MCP server** at `https://<host>/api/mcp`. Agents (Claude, Muse and any other
   MCP client that supports remote servers with OAuth) connect to it, sign in once through
   OAuth, and call tools that return the same data the board shows.

The MCP server requires OAuth 2.1 and only lets in GitHub accounts the owner has approved,
so bots can't use the tools, and NJ Transit's upstream call budget can't be spent by
strangers.

## 2. Constraints carried over

- **NJT data agreement** (README, "Data agreement obligations"). MCP responses are served
  from our server and keep the data unmodified: `line`, `destination`, `trainNumber` and
  posted tracks exactly as `Departure` holds them. Every tool result carries `fetchedAt`,
  a `notice` when the data is over 60 s old ("Information may not be real time"), and the
  disclaimer (§4.3). Predicted tracks are always labelled as estimates.
- **Upstream budget.** MCP tools never call NJT directly. They read through the existing
  `getBoard()` (shared 20 s cache, call budget, token lock). A thousand tool calls cost NJT
  nothing extra.
- **Stack**: Next.js 16 App Router, TypeScript, Vercel, Neon Postgres, Upstash Redis. The
  same CI gates apply (lint, check, unit, build, e2e).
- **Commits and PRs** follow `real-data-and-model.md` §5: authored by the owner's identity,
  **no AI attribution** in commit messages or PR text, no secrets anywhere.

## 3. MCP server (PR M1)

### 3.1 Transport

- Route `src/app/api/mcp/[transport]/route.ts` using Vercel's `mcp-handler` package (it
  wraps `@modelcontextprotocol/sdk`). **Streamable HTTP only**; no SSE transport, no Redis
  session state (tools are stateless).
- Server info: name `penn-track`, version from `package.json`.
- `maxDuration = 30`.

### 3.2 Tools

All inputs are validated with `zod`. Times in outputs are ISO 8601 with offset, New York
time (`2026-12-31T17:42:00-05:00`), plus the original UTC `departsAt`. Every result returns
`structuredContent` (declared `outputSchema`) **and** a short text rendering for clients
that only read text.

| Tool             | Input                                                                                                                                                                  | Output                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `get_departures` | `windowMinutes?` (15–240, default 60), `line?` (code from §3.2 of the data spec, or a name), `destination?` (substring, case-insensitive), `limit?` (1–50, default 20) | `{ station, fetchedAt, notice?, disclaimer, departures: DepartureOut[] }`                                |
| `get_train`      | `trainNumber` (string, 1–5 digits)                                                                                                                                     | the matching `DepartureOut` on today's board, or `isError` "Train N isn't on the board"                  |
| `get_track`      | `trainNumber`                                                                                                                                                          | `{ trainNumber, posted: string \| null, predicted: {track,p}[], model, fetchedAt, notice?, disclaimer }` |
| `list_lines`     | none                                                                                                                                                                   | `[{ code, name, color }]` for lines on the current board                                                 |

`DepartureOut = { trainNumber, line, lineCode, destination, departsAt, departsAtLocal,
status, delayMin?, track: { kind: 'posted', track } | { kind: 'predicted', tracks, estimate: true } | { kind: 'unknown' }, source }`.

`model` is `PREDICTION_MODEL` (`"stub"` or `"backoff-v1@<trainedAt>"`).

Tool annotations: all four are `readOnlyHint: true`, `openWorldHint: false`.

### 3.3 Code layout

- `src/lib/mcp/tools.ts`: pure functions `(board: BoardSnapshot, input, now) => output`.
  No Next imports, fully unit-tested against the real fixture and the mock board.
- `src/lib/mcp/server.ts`: registers the tools on an `McpServer`, gets the board through
  `getBoard()`.
- `src/app/api/mcp/[transport]/route.ts`: the handler, wrapped by auth (§4) and the rate
  limit (§5).

### 3.4 Before auth exists

M1 ships **closed**: the route answers 401 to everything unless `MCP_DEV_OPEN=1` **and**
`NODE_ENV !== 'production'`. That lets M1 merge and be tested locally with the MCP
Inspector before M2 lands. `MCP_DEV_OPEN` is refused (startup error) in production.

## 4. OAuth (PR M2)

### 4.1 Roles

- **Resource server**: `/api/mcp`.
- **Authorization server**: the same app, using **Better Auth** with its MCP / OAuth
  provider plugin (use whichever plugin current Better Auth docs recommend for MCP; verify
  against the docs, don't rely on memory). Chosen because it runs inside the app, stores
  everything in the Neon database we already have, and supports what MCP clients need
  without a third-party account.
- **Identity**: users sign in with **GitHub** (a GitHub OAuth App the owner creates, §8).

### 4.2 What MCP clients need (MCP authorization spec, 2025-06-18 or later)

- `GET /.well-known/oauth-protected-resource` (RFC 9728): `resource` = the MCP URL,
  `authorization_servers` = [the site origin].
- `GET /.well-known/oauth-authorization-server` (RFC 8414) metadata.
- 401 from `/api/mcp` carries `WWW-Authenticate: Bearer resource_metadata="<url>"`.
- **Dynamic client registration** (RFC 7591), because agent clients register themselves.
- **Authorization code + PKCE (S256)** only. No implicit, no password grant.
- Tokens are **audience-bound** to the MCP resource (RFC 8707 `resource` parameter) and
  checked on every request. Access token lifetime 1 h; refresh tokens 30 days, rotated.
- A consent screen: "<client name> wants to read Penn Track departures" with Allow/Deny,
  shown once per client per user.

### 4.3 Who gets in

- **Allowlist**: `AUTH_ALLOWED_GITHUB_LOGINS` (comma-separated, case-insensitive). A GitHub
  login not on the list is refused at sign-in with a plain message, and no account row is
  created. Default (owner decision §8): only `QuinnJL04`.
- Registered clients are rate limited at registration: 10 per IP per hour (§5).
- **Disclaimer text** used by the site footer and every tool result, one constant in
  `src/lib/disclaimer.ts`.

### 4.4 Pages

- `/sign-in`: "Sign in with GitHub". Also used as the OAuth login page.
- `/consent`: the consent screen.
- `/account` (signed in): connected clients with last-used time and a **Revoke** button;
  sign out.
- `/connect` (public): how to add the server: the URL to paste, and short notes for Claude
  and for generic MCP clients.

### 4.5 Storage and env

- `migrations/003_auth.sql`: Better Auth's tables (generate with its CLI, then commit the
  SQL), plus whatever the OAuth plugin needs.
- Env: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`,
  `AUTH_ALLOWED_GITHUB_LOGINS`. All server-only, in `env.ts`.
- **Local testing without GitHub**: `AUTH_DEV_LOGIN=1` adds a "Dev sign-in" button that
  signs in as a fixed user, only when `NODE_ENV !== 'production'`; refused in production
  like `MCP_DEV_OPEN`. Tests and e2e use it.

### 4.6 Acceptance

An end-to-end script (`scripts/mcp-oauth-e2e.mjs`, also run in Playwright e2e) does what a
real client does against a local server: unauthenticated call → 401 with the metadata
header → fetch both metadata documents → register a client → authorization code + PKCE via
the dev sign-in and the consent page → token → `tools/list` and `get_departures` succeed →
revoke on `/account` → the next call is 401. Plus: a token minted for another audience is
rejected; a non-allowlisted login is refused.

## 5. Abuse limits (in M1 and M2)

Fixed windows in KV (`kv.ts` already has atomic counters), keyed by user id once M2 lands
(by IP before):

| What                        | Limit             |
| --------------------------- | ----------------- |
| MCP requests per user       | 60/min, 5,000/day |
| Client registrations per IP | 10/hour           |
| Sign-in attempts per IP     | 20/hour           |

Over the limit: HTTP 429 with `Retry-After`. In production without Redis, limits use the
in-memory store per instance (weaker but not refused; the upstream NJT budget is protected
separately).

The public site keeps its current protection: `/api/board` is CDN-cached and reads the
shared cache. Owner may add a Vercel Firewall rate-limit rule on `/api/*` (§8); no code
needed.

## 6. Site redesign (PR M3, independent of M1/M2)

Direction: **"departure board, engineered."** Dark by default (light mode kept), a
technical feel without gimmicks.

- Type: a monospace face for numerals, times, train numbers and tracks (tabular figures,
  e.g. JetBrains Mono or Geist Mono via `next/font`), a clean sans for text (Geist or
  Inter).
- Layout: a dense, aligned table on desktop; the existing single-column card list on
  phones (390 px stays the primary target). Columns: time, train, line (color bar), to,
  status, track.
- Track badge: posted = solid, high contrast; predicted = outlined with the probability
  as a small bar or percentage, labelled "likely". Never confusable with posted.
- Header: station, live clock (seconds), data age ("updated 12 s ago"), connection state
  (live / polling / stale). The stale notice stays as required.
- Motion: only when it means something: a brief highlight when a track posts or a status
  changes; respects `prefers-reduced-motion`.
- Footer: the disclaimer (§4.3) and a link to `/connect`.
- Accessibility: WCAG AA contrast in both themes, keyboard focus visible, the table is a
  real `<table>` on desktop.
- Done when: Playwright screenshots at 390×844 and 1280×800 in both themes are attached to
  the PR, e2e passes, and Lighthouse accessibility ≥ 95 on the home page.

`/connect`, `/sign-in`, `/consent` and `/account` use the same design language (M2
builds them on M3's tokens; if M3 isn't merged yet, M2 uses plain styles and M3 restyles
them).

## 7. Delivery

Stacked on `feat/retrain-workflow` (the top of the data stack, PR #13).

| #   | Branch                | Contents                   | Base                             |
| --- | --------------------- | -------------------------- | -------------------------------- |
| S   | `spec/mcp-oauth-site` | This spec                  | `feat/retrain-workflow`          |
| M1  | `feat/mcp-server`     | §3, §5 (IP-keyed)          | S                                |
| M3  | `feat/site-redesign`  | §6                         | S (parallel with M1)             |
| M2  | `feat/mcp-oauth`      | §4, §5 (user-keyed), pages | M1, rebased on M3 when it merges |

Each PR passes `npm run lint`, `check`, `test`, `build` and `test:e2e`, and is reviewed
against this spec before the next starts.

## 8. Owner decisions and steps

Defaults are in bold; the work proceeds on them unless changed.

1. Allowlist: **only `QuinnJL04`**. Add logins to `AUTH_ALLOWED_GITHUB_LOGINS` later.
2. Owner step: create a GitHub OAuth App (GitHub → Settings → Developer settings → OAuth
   Apps). Homepage = the production URL; callback = `<url>/api/auth/callback/github`. Put
   the ID and secret in Vercel env.
3. Owner step, optional: Vercel Firewall rule, 100 requests/min per IP on `/api/*`.
4. Which "Muse" client: confirm it supports remote MCP servers with OAuth (Streamable
   HTTP). If it only supports API keys, add a personal-access-token path in a later PR.

## 9. Non-goals

Writing to NJT or any user data beyond auth; stations other than New York Penn; push
notifications; a public, open MCP server.

## 10. Risks

| Risk                                           | Mitigation                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| MCP auth spec and client support keep changing | Use maintained libraries (`mcp-handler`, Better Auth plugin); e2e script exercises the real flow |
| A leaked token                                 | 1 h access tokens, rotated refresh tokens, revoke on `/account`, audience binding                |
| Agents hammering the server                    | Per-user limits (§5); tools never reach NJT directly                                             |
| Dev shortcuts reaching production              | `MCP_DEV_OPEN` and `AUTH_DEV_LOGIN` refused at startup when `NODE_ENV=production`, with tests    |
