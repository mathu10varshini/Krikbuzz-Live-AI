# Krikbuzz-Live

A real-time live cricket scoring platform built on **Node.js** with **zero external runtime dependencies**, a compact **20-file** codebase, native WebSockets with ordered replay, SQLite WAL persistence, quota-aware Gemini AI integration, and an installable Progressive Web App (PWA).

---

## Overview & Production Deployment

The live application is deployed on:

- **Cloud / OS**: Azure Ubuntu 24.04 VM (**Malaysia West**)
- **Runtime**: Node.js 24 (uses built-in `node:sqlite`)
- **Reverse Proxy / TLS**: Caddy (HTTPS and `wss://` WebSocket termination)
- **Process Manager**: PM2
- **Database**: SQLite in WAL mode (persistent local disk, 10 tables)
- **Realtime**: Native RFC 6455 WebSockets with automatic SSE fallback
- **AI**: Google Gemini (`gemini-3.1-flash-lite` primary, `gemini-3.5-flash-lite` fallback) with persistent quota budgets and factual local fallbacks
- **Client**: Installable offline-capable Progressive Web App (Service Worker + `localStorage`)

---

## Features

- **Authentication & Roles (`fan` / `admin`)**: HS256 JWT + salted `scrypt` password hashing. Public signup always assigns `role: "fan"`. Admins are provisioned strictly through environment variables (no hardcoded default password).
- **Continuous `"demo"` Match Simulator**: Runs every **2 seconds** in production, persists monotonic delivery sequence numbers (`seq_counters`), automatically advances innings, and cycles to a fresh demo match after completion.
- **Replayable WebSockets (`/ws?matchId=demo&since=<seq>`)**: Emits `{"type":"ball","seq":<int>,...}` for both live and replayed deliveries with per-client `seq` deduplication and concurrent live-event buffering during replay.
- **Upcoming-Over Predictions & Leaderboard**: Predict `"0-5"`, `"6-10"`, or `"11+"` runs before an over begins. Overs lock immediately on their first delivery — including wides and no-balls (`HTTP 409`) — and `nextOpenOver` advances accordingly (ignoring non-delivery events like `swap_strike`). Duplicate picks within the same match cycle return `HTTP 409`; new `"demo"` cycles use an authoritative `match_cycle` key (`UNIQUE(match_id, match_cycle, innings_number, over_number, user_id)`) so historical records and leaderboard points remain intact. Completed overs score `10` (exact), `3` (adjacent), or `0` (opposite) once only.
- **Moderated Fan Chat**: Persisted match chat rate-limited to **5 messages per 10 seconds per user** (`HTTP 429`), with Gemini/local abuse moderation returning **`HTTP 422`** on flagged messages.
- **Quota-Aware Gemini AI**:
  - Instant factual local commentary on every delivery (`commentaryFallbackUsed: true`), upgraded asynchronously in **batches of up to 12 deliveries per Gemini call** (`AI_COMMENTARY_BATCH_SIZE=12`) when quota and active spectators permit.
  - **Ask the Match** grounded Q&A with match-state caching and post-generation numeric claim verification.
  - **3 AI Innings Highlights** with permanent SQLite caching (`ai_cache`) once an innings completes.
  - Persistent per-model daily counters (`ai_quota_usage`), high-priority reserve for moderation & Ask the Match, spectator-aware pausing, and `Retry-After`/backoff circuit breakers.
  - Honest `provider` and `fallbackUsed` reporting on every response.
- **PWA & Bonus Features**: Offline scorecard caching, Voice Ask the Match (Web Speech API + speech synthesis), and background Web Push wicket notifications (VAPID ES256 + RFC 8291 `aes128gcm` encryption).
- **Accessibility & UX**: Dark/light modes, loading shimmer skeletons, empty states, offline/reconnecting banners, mobile bottom navigation, skip link, keyboard tab navigation, and ARIA live regions.

---

## Measured Performance Results

Actual test results recorded against this codebase:

| Test Environment | Clients | Observed Deliveries | Events Delivered | Max Latency | Duplicates | Missing Replay Events |
| --- | --- | --- | --- | --- | --- | --- |
| **Public deployment (Azure / Caddy HTTPS & WSS)** | `50` | `16` | `800 / 800` | `288.70 ms` | `0` | `0` |
| **Azure VM regression test** | `50` | `30` | `1,500 / 1,500` | `20.36 ms` | `0` | `0` |

> Measured values reflect those specific test runs; latency and throughput depend on network conditions, VM resources, and concurrent workload.

---

## Local Setup

**Prerequisites**: Node.js `>= 22.5.0` (Node.js 24 recommended for built-in `node:sqlite`).

```bash
cd Krikbuzz-Live
cp .env.example .env
# Populate JWT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD, and optional GEMINI_API_KEY
node server.js
```

Open `http://127.0.0.1:3000`. The server binds to `0.0.0.0:${PORT:-3000}`.

### Running Tests & Load Tester

```bash
node --test test.js                                          # Contract, security, quota & 50-WS regression suite (mocked AI, 0 live Gemini quota)
node loadtest.js --url http://127.0.0.1:3000 --ws-clients 50 --wait-balls 30 --mode ws
```

---

## Environment Configuration

Copy `.env.example` to `.env` (never commit `.env` or real credentials):

| Variable | Default / Example | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP server port and bind interface |
| `NODE_ENV` | `production` | Keeps `"demo"` auto-simulation active and non-disableable in production |
| `DB_PATH` | `./data/krikbuzz.db` | Persistent SQLite database path |
| `JWT_SECRET` | *(generate 48 random bytes)* | HS256 JWT signing secret |
| `JWT_EXPIRES_IN_SECONDS` | `604800` | JWT expiration window (seconds) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` | *(required to provision admin)* | Environment-provisioned administrator account (min 8-char password) |
| `GEMINI_API_KEY` | *(optional)* | Google Gemini API key (sent via `x-goog-api-key` header only) |
| `GEMINI_MODEL` | `gemini-3.1-flash-lite` | Primary Gemini model |
| `GEMINI_FALLBACK_MODELS` | `gemini-3.5-flash-lite` | Comma-separated failover model list |
| `AI_TIMEOUT_MS` | `12000` | Per-request Gemini timeout (ms) |
| `AI_MODEL_RPM_LIMIT` | `14` | Per-model requests/minute cap (safety buffer under 15 RPM) |
| `AI_MODEL_DAILY_LIMIT` | `480` | Persistent per-model daily cap (safety buffer under 500 RPD) |
| `AI_DAILY_BUDGET` | `0` | Optional combined daily override (`0` = sum of per-model limits) |
| `AI_RESERVE_HIGH_PRIORITY` | `160` | Daily calls reserved strictly for chat moderation & Ask the Match |
| `AI_RPM_LIMIT` | `28` | Global per-minute cap across models |
| `AI_COMMENTARY_BATCH_SIZE` | `12` | Max deliveries bundled per Gemini commentary request |
| `AI_COMMENTARY_BATCH_INTERVAL_MS` | `24000` | Max wait before flushing a partial commentary batch |
| `AI_COMMENTARY_QUEUE_MAX` | `240` | Bounded commentary queue size |
| `AI_CACHE_TTL_MS` | `120000` | In-memory cache TTL for unchanged match-state Q&A / highlights |
| `AI_LOG_THROTTLE_MS` | `30000` | Minimum interval between repeated failure log lines per model |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | *(optional)* | Persistent Web Push VAPID keys (ephemeral P-256 generated if unset) |
| `AUTO_SIM_INTERVAL_MS` | `2000` | Automatic `"demo"` simulation interval (ms) |

---

## Test Login Instructions

- **Fan account**: Sign up via the UI or `POST /api/auth/signup` with `{"email","password","name"}`.
- **Admin account**: There is no hardcoded default password. Provision your admin credentials via `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env`, then log in via `POST /api/auth/login` or the **Sign In** modal.

---

## API Reference

| Method | Endpoint | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Public | Returns `{"status":"ok"}` |
| `GET` | `/api/metrics` | Public | Runtime, DB, WS, simulator, and sanitized `aiStats` / `aiDiagnostics` |
| `POST` | `/api/auth/signup` | Public | `{"email","password","name"}` -> `201 {"token","user"}` (`role` always `"fan"`) |
| `POST` | `/api/auth/login` | Public | `{"email","password"}` -> `200 {"token","user"}` |
| `GET` | `/api/auth/me` | Bearer JWT | Current user profile |
| `GET` | `/api/matches` | Public | Match list (always includes live `"demo"`) |
| `GET` | `/api/matches/:id` | Public | Full match state + `lastSeq` |
| `GET` | `/api/matches/:id/balls?since=<seq>` | Public | `{"balls":[...]}` strictly ascending (`seq > since`) |
| `GET` | `/api/matches/:id/scorecard` | Public | Batting, bowling, extras, Fall of Wickets |
| `GET` | `/api/matches/:id/chart` | Public | Manhattan & Worm over-by-over series |
| `GET` | `/api/matches/:id/commentary` | Public | Paginated commentary (`?innings=&limit=&offset=`) |
| `GET` | `/api/matches/:id/highlights` | Public | 3 grounded innings highlights (persisted cache once completed) |
| `GET` / `POST` | `/api/matches/:id/predictions` | Optional / JWT | `{"innings":1,"over":2,"bucket":"6-10"}` (`409` if locked) |
| `GET` | `/api/matches/:id/leaderboard` | Public | Ranked prediction leaderboard |
| `GET` / `POST` | `/api/matches/:id/chat` | Public / JWT | `{"text":"..."}` (`422` abuse, `429` on 6th message in 10s) |
| `POST` | `/api/matches/:id/ask` | Public | `{"question":"..."}` -> `{"answer","grounded","provider","fallbackUsed",...}` |
| `POST` | `/api/matches/:id/simulate` | Admin JWT | `401` unauthenticated, `403` fan, `200` admin |
| `POST` | `/api/matches/demo/sim/toggle` | Admin JWT | Cannot disable `"demo"` simulation in production (`409`) |
| `GET` | `/api/push/public-key` | Public | VAPID public key for Web Push |
| `POST` | `/api/push/subscribe` / `unsubscribe` | Public | Save / delete browser `PushSubscription` |
| `WS` | `/ws?matchId=demo&since=0` | Public | `{"type":"ball","seq":<int>,...}` live & replay stream |

---

## Known Limitations

1. **Free-tier AI quota ceiling**: At 1 ball every 2 seconds (`43,200` deliveries/day), free-tier Gemini limits (`15 RPM / 500 RPD` per Flash-Lite model) cannot supply LLM commentary for every ball 24/7 with continuous viewers. Spectator-aware pausing, `12`-ball batching, caching, and priority reserves extend quota significantly while falling back honestly to factual local commentary when exhausted.
2. **Legacy pre-migration prediction rows**: Historical rows created before the `match_cycle` migration are conservatively assigned `match_cycle = 0` so they are preserved verbatim without colliding with active cycles (`>= 1`) or being accidentally re-scored.
3. **Interactive browser verification**: Desktop/mobile live browser checks for microphone capture (Voice Ask) and OS Web Push popups require a real browser session with user permissions.

*(Note: Both previously reported prediction bugs — `getNextPredictableOver` on opening wides/no-balls and `match_cycle` collisions across demo resets — are now fixed and covered by regression tests in `test.js`.)*

See [ARCHITECTURE.md](./ARCHITECTURE.md) for diagrams, database schema, WebSocket replay details, quota design, and future horizontal scaling architecture.
