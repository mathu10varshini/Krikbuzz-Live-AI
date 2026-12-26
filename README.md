# Krikbuzz-Live

A production-ready real-time cricket scoring platform built on Node.js with **zero external runtime dependencies** and a compact **20-file** architecture.

## Features

- **JWT Auth & Roles (`fan` / `admin`)**: Public signup always assigns `role: "fan"`. Admins are provisioned solely via environment variables (no hardcoded default passwords).
- **Live Match Center & Infinite `"demo"` Simulator**: Always-live match ID `"demo"` automatically advances every 2 seconds in production and seamlessly cycles across innings and matches with persistent monotonic `seq` numbers.
- **Replayable WebSockets (`/ws?matchId=demo&since=<seq>`)**: Emits exact `{"type":"ball","seq":<int>}` frames with per-client deduplication and ordered catch-up replay. Automatic SSE fallback (`/api/stream`).
- **Upcoming-Over Predictions & Real-Time Leaderboard**: Predict `"0-5"`, `"6-10"`, or `"11+"` runs before an over starts; auto-locks (`HTTP 409`) once the first ball is bowled; auto-scores `10` (exact) / `3` (adjacent) / `0` (miss) with a live top-three podium.
- **Moderated Fan Chat**: Real-time persisted chat rate-limited to **5 messages per 10 seconds per user** (`HTTP 429`), moderated by Gemini (with local fallback) rejecting abuse with `HTTP 422`.
- **Grounded Gemini AI Suite**: Asynchronous per-delivery commentary, **3 AI innings highlights**, chat moderation, and grounded **Ask the Match** Q&A with numeric claim validation against stored SQLite statistics. Explicitly reports `fallbackUsed`.
- **Bonus Features**: Installable offline PWA scorecard (Service Worker + `localStorage`), **Voice Ask the Match** (Web Speech API + speech readout), and **background Web Push wicket notifications** with VAPID ES256 signing and RFC 8291 `aes128gcm` encryption.
- **Responsive Accessible UI**: Dark/light themes, shimmer skeletons, empty states, offline/reconnect banners, mobile bottom navigation bar, skip link, keyboard tab navigation, and ARIA live regions.

## Setup Instructions

**Requirement**: Node.js `>= 22.5.0` (uses built-in `node:sqlite`; tested on Node `v26.14.0`).

```bash
cd Krikbuzz-Live
cp .env.example .env
# Edit .env with strong values for JWT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD, and optional GEMINI_API_KEY
node server.js
```

Open `http://127.0.0.1:3000` (server binds to `0.0.0.0:${PORT:-3000}`).

## Environment Configuration

See `.env.example`:

| Variable | Description |
| --- | --- |
| `PORT` / `HOST` | HTTP port (`3000`) and bind address (`0.0.0.0`) |
| `NODE_ENV` | Set `production` to enforce non-disableable `"demo"` auto-simulation |
| `DB_PATH` | Persistent SQLite file path (e.g. `/var/data/krikbuzz.db`) |
| `JWT_SECRET` | HS256 signing secret (generate via `crypto.randomBytes(48).toString('hex')`) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` | Environment-provisioned administrator account (min 8-char password) |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Optional Gemini key & model (default `gemini-4-hydrogen`; swap to any supported model e.g. `gemini-3.5-flash-lite` or `gemini-2.5-flash`) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Optional persistent Web Push VAPID keys (ephemeral P-256 keys generated at boot if unset) |
| `AUTO_SIM_INTERVAL_MS` | `"demo"` simulation tick interval in ms (default `2000`) |

## Test Login Instructions

- **Fan account**: Register freely in the UI or via `POST /api/auth/signup` with `{"email","password","name"}`.
- **Admin account**: There is **no default hardcoded password**. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` before booting, then sign in with those credentials to access **Admin Scorer** and `POST /api/matches/:id/simulate`.

## API Documentation

| Method | Endpoint | Auth | Contract |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Public | `{"status":"ok"}` |
| `GET` | `/api/metrics` | Public | Diagnostics (uptime, DB, WS stats, simulator, AI provider) |
| `POST` | `/api/auth/signup` | Public | `{"email","password","name"}` → `201 {"token","user"}` (`role` always `"fan"`) |
| `POST` | `/api/auth/login` | Public | `{"email","password"}` → `200 {"token","user"}` |
| `GET` | `/api/auth/me` | Bearer JWT | Current authenticated user |
| `GET` | `/api/matches` | Public | Match list (always contains live `"demo"`) |
| `GET` | `/api/matches/:id` | Public | Full match snapshot + `lastSeq` |
| `GET` | `/api/matches/:id/balls?since=<seq>` | Public | `{"balls":[...]}` strictly ascending |
| `GET` | `/api/matches/:id/scorecard` | Public | Full batting, bowling, extras, Fall of Wickets |
| `GET` | `/api/matches/:id/chart` | Public | Manhattan & Worm chart series |
| `GET` | `/api/matches/:id/commentary` | Public | Paginated delivery commentary |
| `GET` | `/api/matches/:id/highlights` | Public | 3 grounded AI innings highlights |
| `GET` / `POST` | `/api/matches/:id/predictions` | Optional / JWT | `{"innings":1,"over":2,"bucket":"6-10"}` (`409` if locked) |
| `GET` | `/api/matches/:id/leaderboard` | Public | Ranked prediction leaderboard |
| `GET` / `POST` | `/api/matches/:id/chat` | Public / JWT | `{"text":"..."}` (`422` abuse, `429` >5 msgs/10s) |
| `POST` | `/api/matches/:id/ask` | Public | `{"question":"..."}` → `{"answer","grounded","fallbackUsed",...}` |
| `POST` | `/api/matches/:id/simulate` | Admin JWT | `401` unauth / `403` fan / `200` admin |
| `POST` | `/api/matches/demo/sim/toggle` | Admin JWT | Toggle sim (cannot disable `"demo"` in production: `409`) |
| `GET` | `/api/push/public-key` | Public | VAPID public key for Web Push subscription |
| `POST` | `/api/push/subscribe` / `unsubscribe` | Public | Persist / remove browser `PushSubscription` |
| `WS` | `/ws?matchId=demo&since=0` | Public | `{"type":"ball","seq":<int>,...}` live & replay |

## Deployment (GitHub → Railway / Render)

1. Push the repository to GitHub (`.gitignore` excludes `.env`, `data/`, `*.db*`, `*.sqlite*`, and JSON backups).
2. Create a new Node service connected to the GitHub repo:
   - **Node version**: `>= 22.5.0`
   - **Start command**: `node server.js`
   - **Health check path**: `/api/health`
   - **Persistent volume**: mount at `/var/data` and set `DB_PATH=/var/data/krikbuzz.db`
   - **Environment variables**: `NODE_ENV=production`, `HOST=0.0.0.0`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `GEMINI_API_KEY`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `AUTO_SIM_INTERVAL_MS=2000`.
3. HTTPS terminates at Railway/Render so the client dynamically connects over `wss://`.

## Feature Status

| Area | Status |
| --- | --- |
| M1 Auth & roles | Complete & tested (`test.js`) |
| M2 Sequenced deliveries & scorecard | Complete & tested (`test.js`) |
| M3 WebSocket fan-out (50 clients × 30 balls = 1,500) & replay | Complete & tested (`test.js`, `loadtest.js`) |
| M4 Prediction locking (`409`), scoring (`10/3/0`), leaderboard & podium | Complete & tested (`test.js`) |
| M5 Fan chat, `5/10s` rate limit (`429`), moderation (`422`) | Complete & tested (local moderation; Gemini awaiting API key) |
| M6 Async AI commentary, 3 highlights, grounded Q&A & numeric guard | Complete & tested (fallback verified; live Gemini awaiting API key) |
| M7 Responsive UI, dark/light, mobile nav, a11y, offline PWA | Complete (`node --check` passed; desktop/mobile browser visual check noted below) |
| Bonus: Voice Ask & Background Web Push | Complete (unit/API/encryption tested; live OS popup & mic require real browser + VAPID keys) |

## Honest AI Usage Log

- **Development assistance**: This codebase was authored and iteratively audited with an AI coding assistant. All cricket scoring rules, security fixes, WebSocket framing/replay deduplication, RFC 8291 Web Push encryption, and API contract tests were executed and verified locally in Node `v26.14.0`.
- **Runtime AI status**: No `GEMINI_API_KEY` was present in the test environment, so live Google Gemini HTTP calls were **not** executed during automated verification. When `GEMINI_API_KEY` is configured in production, `ai.js` calls Gemini directly for async commentary, 3 innings highlights, chat moderation, and grounded Q&A, while explicitly setting `fallbackUsed: true` whenever the key is absent or an API request fails.
