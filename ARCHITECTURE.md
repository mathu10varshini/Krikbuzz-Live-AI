# Architecture — Krikbuzz-Live

## High-Level Architecture Diagram

```mermaid
flowchart LR
    Browser["PWA Client\n(public/app.js + sw.js)"]
    WS["WebSocket /ws\n(type: 'ball', seq: int)"]
    SSE["SSE /api/stream"]
    HTTP["HTTP Server\n(0.0.0.0:PORT)"]
    Routes["REST Router\n(routes.js)"]
    Cricket["Scoring Engine\n(cricket.js)"]
    AI["AI Engine\n(Gemini + Numeric Guard)"]
    Push["Web Push Dispatcher\n(VAPID + RFC 8291)"]
    DB["SQLite Persistence\n(node:sqlite WAL)"]
    Gemini["Google Gemini API\n(Optional)"]
    PushSvc["Browser Push Service\n(FCM / Mozilla / Apple)"]

    Browser <-->|wss:// or ws://| WS
    Browser <--|Event Stream| SSE
    Browser <-->|REST / Offline SW| HTTP
    HTTP --> Routes
    HTTP --> WS
    Routes --> SSE
    Routes --> Cricket
    Routes --> AI
    Routes --> DB
    Routes --> Push
    AI -.->|Async Commentary, Highlights, Moderation, Ask| Gemini
    Push -.->|Encrypted Wicket Alerts| PushSvc
    PushSvc -.-> Browser
```

## Database Design (`node:sqlite`, WAL Mode)

1. **`matches`**: canonical match state snapshot (`state_json`), `status`, `result`, `last_seq`, indexed on `status` and `updated_at DESC`.
2. **`seq_counters`**: monotonic integer counter per `match_id`, ensuring `seq` only increases across restarts and infinite `"demo"` match cycles.
3. **`deliveries`**: flattened per-ball log with `UNIQUE(match_id, seq)` and index `(match_id, innings_number, seq DESC)` for fast `/api/matches/:id/balls?since=<seq>`, WS replay, pagination, and grounded Q&A aggregates.
4. **`users`**: salted `scrypt` password hashes with `CHECK(role IN ('fan','admin'))`. Public signup always inserts `'fan'`.
5. **`predictions`**: unique per `(match_id, innings_number, over_number, user_id)`, `CHECK(bucket IN ('0-5','6-10','11+'))`, stores `actual_runs`, `actual_bucket`, `points`, and `status`.
6. **`leaderboard`**: aggregated user points, exact hits, close hits, and misses per match, updated inside the same transaction as over prediction scoring.
7. **`chat_messages`**: persisted moderated chat history indexed by `(match_id, created_at DESC)`.
8. **`push_subscriptions`**: browser Web Push endpoints with `p256dh` and `auth` keys for background wicket alerts.

## WebSocket Replay & Deduplication

1. Clients connect to `/ws?matchId=demo&since=<lastSeq>`.
2. During replay, `client.replaying = true` buffers any live `{ type: "ball" }` events generated concurrently while SQLite rows (`seq > since`, `ORDER BY seq ASC`) are streamed.
3. After replay finishes, queued live events are flushed and `{ "type": "replay_complete", "replayedCount": ..., "latestSeq": ... }` is emitted.
4. Every client tracks `sentSeqs` (bounded sliding set of 2,000 seq IDs) so the same `seq` is **never** delivered twice.

## AI Hallucination Prevention

- **Strict Grounding Context**: `POST /api/matches/:id/ask` and `GET /api/matches/:id/highlights` query real stored SQLite aggregates (`deliveries`, `seq`, boundaries, wickets, batters, bowlers, leaderboard) and inject them as JSON with a strict non-fabrication prompt.
- **Post-Generation Numeric Guard**: `ai.validateNumericClaims()` parses every numeric token from the LLM output and checks it against the set of allowed match numbers. If any unverified/hallucinated number appears, the response is automatically replaced with the verified local grounded answer and labeled `fallbackUsed: true`.
- **Non-Blocking Isolation**: Live deliveries save and broadcast `{ type: "ball", seq }` synchronously first; AI commentary enrichment runs asynchronously via `setImmediate`, updating SQLite and broadcasting `commentary_update` later without delaying score delivery.

## Prediction Locking Mechanism

- Over `1` accepts picks while `legalBalls === 0`.
- Over `N` accepts picks until its first delivery is recorded (`legalBalls > (N - 1) * 6` or any ball exists with `over + 1 === N`).
- Once locked, `POST /api/matches/:id/predictions` returns **`HTTP 409 Conflict`**.
- When an over completes (6 legal balls, or innings ends), `commitDelivery` atomically scores all pending predictions for `(matchId, inningsNumber, completedOver)`:
  - Exact bucket match: **`10` pts**
  - Adjacent bucket match (`0-5`↔`6-10` or `6-10`↔`11+`): **`3` pts**
  - Opposite bucket match (`0-5`↔`11+`): **`0` pts**
- Emits `prediction_scored` and `leaderboard_update` immediately over WS/SSE.

## Technical Trade-Offs

- **Zero External Runtime Dependencies**: Using Node's built-in `http`, `node:sqlite`, `crypto` (HS256 JWT, `scrypt`, ES256 VAPID, ECDH/HKDF/AES-128-GCM Web Push), and native RFC 6455 WebSocket framing eliminates supply-chain bloat and native C++ build failures on Windows/Linux, at the cost of maintaining custom low-level framing/encryption helpers.
- **Replay-Based Scoring Engine**: Replaying an innings' `balls` array guarantees mathematically exact stats across wides, no-balls, byes, maidens, and undo with zero state drift, trading negligible CPU (sub-millisecond for T20/ODI sizes).
- **SQLite WAL Single-Node Storage**: Fast, atomic, persistent on a mounted disk volume with zero external DB ops overhead; ideal for single-container deployments (Render/Railway).

## Scaling Strategy for 100,000 Concurrent Fans

1. **WebSocket Edge Tier (Stateless Fan-Out)**: Deploy horizontally behind an L4/L7 load balancer (ALB / Envoy / Cloudflare) with `ulimit -n` tuned and 5–10 WS gateway nodes (~10k–20k connections per Node process using `uWebSockets.js` or clustered workers).
2. **Pub/Sub Backbone**: Replace the in-memory `RealtimeHub` map with **Redis Streams / Pub/Sub** (or NATS JetStream). Each gateway subscribes once per active `matchId` and fans out locally to its connected sockets. Redis Streams also serve hot replay buffers (`?since=<seq>`) without hammering the primary DB.
3. **Database Tier**: Migrate from SQLite to **PostgreSQL** (primary + read replicas for scorecards, chat history, leaderboard, and `/balls?since=<seq>`). Partition `deliveries` and `chat_messages` by `match_id` and date.
4. **Caching & CDN**: Put Cloudflare/Fastly in front of static PWA assets and cache public read endpoints (`/api/matches`, `/scorecard`, `/leaderboard`, `/highlights`) for `1–2s` with `stale-while-revalidate`.
5. **Distributed Rate Limiting & AI Queue**: Move chat rate limiting (`5 msgs / 10s / user`) to Redis Lua sliding-window counters, and move async Gemini commentary/highlights & Web Push fan-out onto a durable worker queue (BullMQ / SQS) with circuit breakers.
