# GapShap

**Live:** https://gapshap.callroom.workers.dev/ · **Code:** https://github.com/ankit-cybertron/voiceapp

Anonymous 1:1 voice-only random calls in the browser, with a small text chat beside the call while you talk. No signup, no video, no profile — open the page, tap once, and talk to a stranger. Tap again for the next person.

GapShap is a small, deliberately simple take on random voice chat: everything happens on a single-page dashboard (idle, searching, in-call, and ended states all live on the same page), the servers stay light, and the actual voice never touches a server at all — it flows peer-to-peer over WebRTC with the Opus codec.

## Why

Random voice chat is fun, but the usual versions ask for a lot: an account, a camera, a profile, an app install. GapShap asks for a microphone and nothing else. Voice-only also changes the feel of it — no appearance to judge, just a conversation — and it keeps bandwidth and server costs tiny, which is what makes running it on a free tier realistic.

## Features

- **Voice first** — no video, no images. A small text chat sits beside the call while you talk; messages are never stored and disappear when the call ends.
- **No signup** — no account, no email, no profile. You are anonymous by default.
- **Friends, still no signup** — your browser silently generates a keypair; your friend code (like `GAP-XXXX-XXXX`) is derived from it. Add someone during a call (they get a popup and can accept or decline), or share your code/invite link and accept their request when you next visit. Friends see each other's online status and can call each other directly, skipping the random queue. Nicknames are stored only in your own browser. The server stores only hashed IDs, friend edges and pending code requests — never names, chat or calls.
- **Single-page dashboard** — searching, connected, and call-ended states swap in place; no navigation, no new tabs.
- **Peer-to-peer audio** — WebRTC + Opus, so voice goes directly between the two browsers.
- **Light backend** — one Cloudflare Worker, one hibernating Durable Object for matchmaking and signalling, static assets for the frontend.
- **Exact online count** — the header shows how many people are connected right now, no inflated numbers.
- **Peer-muted state** — when the other person mutes, their waves freeze red on your screen.
- **Report and block** — report disconnects first, then returns you to searching; reported people are not matched with you again.
- **Remembered 18+ confirmation** — confirmed once, stored only in your browser, no checkbox on return visits.
- **Optional TURN relay** — Cloudflare Realtime TURN can be enabled as a fallback for peers whose NAT blocks a direct connection.

## Architecture

```
┌─────────────────────────────┐        ┌─────────────────────────────┐
│  Browser A                  │        │  Browser B                  │
│  Svelte single-page app     │        │  Svelte single-page app     │
│  WebRTC (Opus audio)        │        │  WebRTC (Opus audio)        │
└──────┬───────────────▲──────┘        └──────▲───────────────┬──────┘
       │               │                      │               │
       │  WebSocket    │   signalling only    │  WebSocket    │
       │  (/api)       │   (SDP + ICE)        │  (/api)       │
       ▼               │                      │               ▼
┌──────────────────────────────────────────────────────────────────┐
│  Cloudflare Worker                                               │
│  ├─ Static assets (the built Svelte app, ./dist)                 │
│  ├─ /api routes (matchmaking, signalling, report/block)          │
│  └─ MatchmakerRoom Durable Object (hibernating)                  │
│       - waiting queue                                            │
│       - pairs two waiting peers                                  │
│       - relays signalling between a pair                         │
└───────────────────────────────┬──────────────────────────────────┘
                                │
                                ▼
                     ┌────────────────────┐
                     │  D1                │
                     │  reports, friends  │
                     └────────────────────┘

       Voice media:  Browser A  <══════ WebRTC / Opus ══════>  Browser B
                     (peer-to-peer; relayed via TURN only if a
                      direct path cannot be established)
```

The pieces:

- **Frontend** — Svelte + Vite, built to static files and served by the Worker via Workers Static Assets, so the page and the API share one origin.
- **Worker** (`worker/index.ts`) — serves the app, handles the `/api` routes, and upgrades matchmaking connections to WebSockets.
- **MatchmakerRoom Durable Object** — holds the queue of people waiting for a call and the state of active pairs. It hibernates when idle, so it costs nothing while nobody is waiting.
- **D1** — stores report records, hashed browser identities, friend edges and pending friend-code requests. Chat and voice are never stored.
- **Realtime TURN (optional)** — a relay fallback for the minority of pairs who cannot connect directly. Without it the app still works; those pairs simply fail to connect.

## How matching works

1. You open the page and tap to start. The browser asks for microphone permission and opens a WebSocket to `/api`.
2. The Worker hands your connection to the MatchmakerRoom, which puts you in the waiting queue.
3. As soon as another person is waiting, the room pairs you: one side is told to create the WebRTC offer, the other to answer.
4. The two browsers exchange session descriptions (SDP) and network candidates (ICE) through the room. That signalling is all the server ever sees of the call setup.
5. Once the peer connection is up, audio flows directly between the browsers. The room only stays in the loop for control events: hang up, next, report, block.
6. Ending a call (or tapping "next") tears down the peer connection and, if you chose next, puts you straight back in the queue for a new match. Reported or blocked peers are not matched with you again.

If your partner disconnects mid-call, you are returned to the dashboard and can search again.

## Local development

You need Node.js (a current LTS) and npm.

```sh
npm install
```

Then run the frontend and the Worker in **two terminals**:

```sh
# Terminal 1 — frontend (Vite)
npm run dev

# Terminal 2 — Worker (Wrangler, port 8787)
npm run dev:worker
```

Open the Vite URL (usually `http://localhost:5173`). Vite proxies `/api` — including the WebSocket — to the Worker on port 8787, so locally it behaves like the single-origin production setup.

**Testing a call takes two browser windows.** A match needs two peers, so open the app in two separate windows (or one normal window and one private/incognito window), allow the microphone in both, and start a search in each. They should pair with each other. Headphones help avoid echo when both windows are on the same machine.

## Build, test, and checks

```sh
npm run build       # build the frontend into dist/
npm run preview     # preview the production build locally
npm test            # run the test suite (Vitest)
npm run typecheck   # TypeScript, no emit
npm run check       # svelte-check against tsconfig.json
```

## Versioning

The app shows its version (from `package.json`) at the bottom of the page.
Before every push, bump it by one patch point:

```bash
npm run version:bump   # 0.1.0 -> 0.1.1 -> 0.1.2 ...
```

This updates `package.json` and `package-lock.json`. Include both files in
the push so the deployed app shows the new version.

## Deploying to Cloudflare (free tier)

GapShap is designed to run on Cloudflare's free plan: Workers, Durable Objects, D1, and static assets all have free allowances, and peer-to-peer audio means media bandwidth is not billed to the server. (Free-tier limits change over time — check Cloudflare's current pricing page if you expect real traffic.)

1. **Log in to Wrangler** (opens a browser to authorise):

   ```sh
   npx wrangler login
   ```

2. **Create the D1 database** (optional, but needed for reports/bans):

   ```sh
   npx wrangler d1 create gapshap
   ```

   Copy the `database_id` it prints into `wrangler.toml`, replacing the placeholder, then apply the schema:

   ```sh
   npx wrangler d1 migrations apply gapshap --remote
   ```

   If you skip D1, remove or comment out the `[[d1_databases]]` block in `wrangler.toml` before deploying.

3. **Set TURN secrets** (optional). If you want the Realtime TURN relay fallback, create a TURN key in the Cloudflare dashboard, then store its credentials as secrets — never in `wrangler.toml` or any committed file:

   ```sh
   npx wrangler secret put TURN_KEY_ID
   npx wrangler secret put TURN_API_TOKEN
   ```

4. **Deploy:**

   ```sh
   npm run deploy
   ```

   This builds the frontend and runs `wrangler deploy`. The Durable Object class and its migration are declared in `wrangler.toml`, so the first deploy creates them. Wrangler prints the live URL when it finishes.

## Environment and secrets

| Name             | Where it lives                          | Required | Purpose                                                                 |
| ---------------- | --------------------------------------- | -------- | ----------------------------------------------------------------------- |
| `TURN_KEY_ID`    | Worker secret (`wrangler secret put`)   | No       | Cloudflare Realtime TURN key ID, for minting relay credentials.         |
| `TURN_API_TOKEN` | Worker secret (`wrangler secret put`)   | No       | API token paired with the TURN key. Keep it secret; never commit it.    |
| `DB`             | D1 binding in `wrangler.toml`           | No       | Report records and ban entries.                                         |
| `MATCHMAKER`     | Durable Object binding in `wrangler.toml` | Yes    | The MatchmakerRoom queue/signalling room.                               |
| `ASSETS`         | Static assets binding in `wrangler.toml` | Yes     | Serves the built frontend from `./dist`.                                |

For local development, put secrets in a `.dev.vars` file (already covered by `.gitignore`) instead of committing them anywhere.

## Safety and privacy

- **18+ only.** GapShap is for adults. Random voice chat with strangers is not suitable for minors, and the app says so up front.
- **In-call chat is not stored.** Chat messages are relayed to the other person during the call and kept only in page memory. They are never written to a database and are cleared when the call ends, you tap Next, or you report.
- **No recording.** Calls are peer-to-peer and are not recorded, transcribed, or stored by the server. There is no call history to leak because none is kept.
- **Report and block.** If someone is abusive, end the call and report them. Reports can lead to bans, and blocked peers are kept out of your future matches.
- **An honest note on IP exposure:** peer-to-peer WebRTC means the two browsers connect directly, so each side can technically learn the other's IP address from the connection. This is inherent to how WebRTC works, not something GapShap adds. A TURN relay (when enabled and used) hides this, but direct connections are preferred for latency and cost. Do not share personal details — your real name, address, school, workplace, social handles — with strangers on a call.
- **Microphone permission** is requested only when you start a search, and the mic is released when the call ends.
- **No accounts, minimal data.** Without signups there are no passwords or profiles to protect. What little state exists (queue position, active pairings, reports) lives in the Durable Object and, for reports/bans, D1.

No anonymous chat system can be made perfectly safe. Use the report button, hang up on anything that feels wrong, and treat the other person as exactly what they are: a stranger.

## Roadmap

Ideas, roughly in the order they would be tackled:

- Interest tags so matches can share a topic, not just a queue.
- Language preference in matchmaking.
- Better abuse tooling: rate limits on queue joins, stronger ban enforcement, report review.
- Connection quality indicator and automatic re-match on repeated ICE failure.
- Optional TURN enabled by default once usage justifies it.
- A structured English-practice mode — timed turns and topic prompts for people who want conversation practice rather than pure randomness.

## License

MIT — see [LICENSE](LICENSE).

Copyright (c) 2026 Ankit Kumar Tiwari.
