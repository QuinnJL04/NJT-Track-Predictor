# Penn Track

NJ Transit departures from New York Penn Station, with the track each train leaves from:
the posted track once NJ Transit announces it, and a predicted ("likely") track before
that. One screen, built for a phone, and an MCP server so AI assistants can answer the
same questions.

**Live:** <https://njt-track-predictor.vercel.app>

<img src="docs/design/board-390-dark.png" alt="The Penn Track board on a phone, dark theme" width="320">

> Predictions come from a placeholder (a fixed guess per train number, weighted toward
> tracks 1–4) until the model has 14 days of real data and the first weekly retrain is
> merged. Treat "likely" tracks as rough until then. See
> [docs/data-flow.md](docs/data-flow.md#retraining).

## Use it from your AI assistant (MCP)

Penn Track is an MCP server at `https://njt-track-predictor.vercel.app/api/mcp`. Once
your assistant is connected, you can ask it about trains out of Penn in plain words.

### 1. Before you start

- You need a **GitHub account**. Any account can sign in; there's nothing to request.
- The server URL is `https://njt-track-predictor.vercel.app/api/mcp`. No API key is
  needed: you sign in with GitHub instead.

### 2. Connect your assistant

**Meta Muse** (not tested with Penn Track yet)

1. In Muse, open **Settings → Connectors → Add custom connector**.
2. Name it `Penn Track` and paste the server URL.
3. If you don't see that option, ask Muse in chat: _"Create a custom connector named Penn
   Track at https://njt-track-predictor.vercel.app/api/mcp, Streamable HTTP, OAuth."_

**Claude (claude.ai or Claude Desktop)**

1. Open **Settings → Connectors** and choose **Add custom connector**.
2. Name it `Penn Track`, paste the server URL and choose **Add**.
3. Choose **Connect** next to it.

**Claude Code**

```bash
claude mcp add --transport http penn-track https://njt-track-predictor.vercel.app/api/mcp
```

Then type `/mcp` in Claude Code, pick `penn-track` and choose to authenticate.

### 3. Sign in

A browser window opens Penn Track's sign-in page.

1. Choose **Sign in with GitHub** and approve on GitHub if asked.
2. The consent screen shows what the assistant can do: read departures, trains, tracks
   and lines from New York Penn, and stay connected until you revoke it. Choose **Allow**.

<img src="docs/design/consent-390-dark.png" alt="The consent screen: 'Your AI assistant wants to read Penn Track departures', with Allow and Deny buttons" width="320">

The browser then hands you back to your assistant.

### 4. Ask questions

| You ask                                        | What the assistant calls                                                                        |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| "What track will train 3855 leave from?"       | `get_track`: the posted track, or up to 3 likely tracks with probabilities, marked as estimates |
| "When's the next train to Trenton?"            | `get_departures` with `destination: "trenton"`                                                  |
| "Is the 5:14 to Dover delayed?"                | `get_departures` (to find the train), then `get_train`: status and delay in minutes             |
| "Which lines run out of Penn right now?"       | `list_lines`: the lines on the current board, with their codes and colors                       |
| "What's leaving on the Coast line in 2 hours?" | `get_departures` with `line: "NC"` and `windowMinutes: 120`                                     |

An example exchange:

> **You:** What track will train 3855 leave from?
>
> **Assistant:** Train 3855 to Trenton leaves at 5:42 PM. NJ Transit hasn't posted its
> track yet. Penn Track's estimate is track 3 (about 62%), then 1 (20%) or 2 (9%). That's
> a prediction, not an announcement, so check the board before you go. The data was
> fetched at 5:31 PM, and Penn Track isn't affiliated with NJ Transit.

Every answer carries the time the data was fetched and the disclaimer. When the data is
more than a minute old it also says "Information may not be real time."

### 5. Manage access

See connected assistants and revoke any of them at
<https://njt-track-predictor.vercel.app/account>. Access tokens last 1 hour and refresh
on their own for up to 30 days; after that, or after a revoke, you sign in again.

### 6. Troubleshooting

- **"That GitHub account has been blocked from Penn Track"**: the owner blocked your
  login. Contact them if you think it's a mistake.
- **429 "Too many requests"**: you hit your own limit, or everyone together hit the
  day's total. Wait for the time in `Retry-After`.
- **401 errors or repeated "reconnect" prompts**: the token expired or was revoked.
  Reconnect from the assistant (in Claude Code, `/mcp` → authenticate).
- **Muse (or any hosted assistant) can't connect to `localhost`**: hosted assistants run
  in the cloud. Use the production URL above.
- **"Too many requests"**: each user gets 60 requests a minute and 5,000 a day.

More in [docs/mcp.md](docs/mcp.md#troubleshooting).

## Disclaimer

Penn Track is not affiliated with, endorsed by or licensed by NJ Transit. Departures come
from NJ Transit data, served from this site's server, and may be inaccurate, incomplete
or delayed. "Likely" tracks are this site's estimates.

## Develop

Needs Node 22+.

```bash
npm install
npm run dev     # http://localhost:3000 with a simulated board (DATA_SOURCE=mock, the default)
npm test        # unit tests
```

`npm run lint`, `npm run check` (TypeScript) and `npm run test:e2e` (Playwright; needs
`DATABASE_URL` for a throwaway Postgres) run in CI too. Configuration is in
[`.env.example`](.env.example) and [docs/server.md](docs/server.md#environment-variables).

## Docs

| File                                     | What it covers                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| [docs/data-flow.md](docs/data-flow.md)   | NJ Transit → server → board, the collection jobs, retraining, NJT limits             |
| [docs/server.md](docs/server.md)         | Code layout, routes, environment variables, Redis keys, the predictor and model      |
| [docs/database.md](docs/database.md)     | Tables, keys, upsert rules, migrations, and queries for checking the data            |
| [docs/mcp.md](docs/mcp.md)               | MCP tools and schemas, the OAuth flow, client setup, blocking users, troubleshooting |
| [docs/operations.md](docs/operations.md) | Production setup, checking collection, retraining, rotating secrets                  |
| [model/README.md](model/README.md)       | The Python track model in detail                                                     |
| [docs/archive/](docs/archive/)           | The original design specs (historical)                                               |
