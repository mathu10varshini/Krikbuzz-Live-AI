# Architecture — Krikbuzz-Live

Krikbuzz-Live is a single-node, zero-runtime-dependency Node.js cricket scoring platform deployed behind Caddy HTTPS on an Azure Ubuntu 24.04 VM. It combines deterministic replay-based cricket scoring, native RFC 6455 WebSockets with ordered catch-up replay, SQLite WAL persistence, quota-aware Gemini AI integration, and an installable Progressive Web App (PWA).

---

## 1. High-Level Architecture & Production Deployment

Production deployment runs on an **Azure Ubuntu 24.04 VM (Malaysia West)** with **Node.js 24**, **PM2** process management, and **Caddy** handling TLS termination and reverse proxying for HTTPS and `wss://` WebSocket upgrades.

```mermaid
flowchart TB
    Browser["PWA Browser Client (public/app.js + public/sw.js)"]
    Caddy["Caddy Reverse Proxy (HTTPS and WSS Termination)"]
    PM2["PM2 Process Manager (Node.js 24)"]
    Server["HTTP and WS Server (server.js on 0.0.0.0:PORT)"]
    Routes["REST Router (routes.js)"]
    Sim["Automatic Cricket Simulator (2s interval on demo)"]
    Cricket["Cricket Scoring Engine (cricket.js)"]
    Realtime["Native WebSocket and SSE Hub (realtime.js)"]
    AI["Quota-Aware AI Engine (ai.js)"]
    DB["SQLite WAL Database (database.js via node:sqlite)"]
    Gemini["Google Gemini API (3.1 / 3.5 Flash-Lite)"]
    PushSvc["Browser Push Services (FCM / Mozilla / Apple)"]

    Browser -->|"HTTPS REST and Static Assets"| Caddy
    Browser -->|"WSS /ws?matchId=demo&since=seq"| Caddy
    Caddy -->|"HTTP Reverse Proxy"| Server
    Caddy -->|"WS Upgrade Proxy"| Realtime
    PM2 -->|"Supervises and Restarts"| Server
    Server --> Routes
    Server --> Sim
    Sim -->|"commitDelivery every 2s"| Cricket
    Routes --> Cricket
    Routes --> AI
    Routes --> DB
    Routes --> Realtime
    Realtime -->|"Ball, Chat, Leaderboard Events"| Caddy
    Realtime -->|"SSE /api/stream Fallback"| Caddy
    Server -->|"Persist Deliveries and Quotas"| DB
    AI -->|"Read/Write ai_quota_usage and ai_cache"| DB
    AI -.->|"Batched Commentary, Moderation, Ask, Highlights"| Gemini
    Server -.->|"VAPID ES256 and RFC 8291 Wicket Alerts"| PushSvc
    PushSvc -.->|"Background Push"| Browser
```

### Runtime Module Responsibilities

| File | Role |
| --- | --- |
| `server.js` | Loads `.env`, serves gzip-compressed static assets with ETags and security headers, mounts REST routes, handles `/ws` upgrades, runs the automatic 2-second `"demo"` simulator, coordinates `commitDelivery`, Web Push dispatch, and graceful shutdown. |
| `routes.js` | REST API router enforcing HS256 JWT authentication, role checks (`fan` vs `admin`), CORS, global per-IP rate limiting, and fan-chat rate limiting (`5 messages / 10 seconds / user`). |
| `cricket.js` | Pure replay-based scoring engine (`T10`, `T20`, `ODI`, `TEST`) computing legal/extra deliveries, strike rotation, maidens, wickets, Fall of Wickets, partnerships, deterministic undo, over buckets, and logistic win probability. |
| `database.js` | Persistent storage layer using built-in `node:sqlite` (`DatabaseSync`) in WAL mode with atomic JSON-file fallback if `node:sqlite` is unavailable. Manages all 10 tables below. |
| `realtime.js` | Native RFC 6455 WebSocket frame codec, per-match rooms, ordered replay buffering, per-client `seq` deduplication, SSE fallback, heartbeat ping/pong, and zero-dependency VAPID ES256 + RFC 8291 `aes128gcm` Web Push helpers. |
| `ai.js` | Quota-aware AI layer with per-model RPM/RPD budgets backed by SQLite, priority reservation (`moderation > ask > commentary > highlights`), commentary batching (`12` balls/request), spectator-aware pausing, response caching, retry-delay circuit breakers, numeric claim verification, and factual local fallbacks. |
| `public/` | Installable PWA (`index.html`, `style.css`, `app.js`, `manifest.json`, `sw.js`, `icon.svg`) supporting dynamic `ws://` / `wss://` URLs, offline scorecards, Voice Ask, top-three leaderboard podium, mobile bottom navigation, and wicket push notifications. |

---

## 2. Database Design (SQLite WAL — 10 Tables)

Configured in `database.js` with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, and `PRAGMA foreign_keys = ON`.

| Table | Primary Key / Unique Constraints | Key Columns | Purpose |
| --- | --- | --- | --- |
| `matches` | `id` (PK) | `title`, `series`, `venue`, `format`, `status`, `result`, `last_seq`, `created_at`, `updated_at`, `state_json` | Canonical match snapshot including each innings' ordered `balls` array for deterministic replay. |
| `seq_counters` | `match_id` (PK) | `last_seq` | Persistent monotonically increasing sequence counter per match; never resets across restarts or `"demo"` cycles. |
| `deliveries` | `id` (PK), `UNIQUE(match_id, seq)` | `match_id`, `innings_number`, `seq`, `over_num`, `ball_in_over`, `label`, `runs`, `bat_runs`, `extra_runs`, `is_wicket`, `extra_type`, `batter`, `bowler`, `commentary`, `commentary_provider`, `timestamp` | Flattened delivery log powering `GET /api/matches/:id/balls?since=<seq>`, WebSocket replay, commentary updates, and grounded Q&A aggregates. |
| `users` | `id` (PK), `UNIQUE(username)`, `UNIQUE(email)` | `password_hash`, `role` (`CHECK IN ('fan','admin')`), `created_at` | Salted `scrypt` password hashes. Public signup always inserts `'fan'`; admins are provisioned only via environment variables. |
| `predictions` | `id` (PK), `UNIQUE(match_id, innings_number, over_number, user_id)` | `innings_number`, `over_number`, `user_id`, `username`, `bucket` (`'0-5'`, `'6-10'`, `'11+'`), `status`, `actual_runs`, `actual_bucket`, `points`, `created_at`, `scored_at` | Upcoming-over run predictions scored automatically when an over completes. *(See Audit Note #2 below regarding multi-cycle demo resets.)* |
| `leaderboard` | `PRIMARY KEY (match_id, user_id)` | `username`, `total_points`, `exact_hits`, `close_hits`, `misses`, `predictions_count`, `updated_at` | Aggregated prediction totals updated transactionally when overs are scored. |
| `chat_messages` | `id` (PK) | `match_id`, `user_id`, `username`, `role`, `message`, `moderation_provider`, `created_at` | Persisted fan chat messages that passed moderation. |
| `push_subscriptions` | `endpoint` (PK) | `p256dh`, `auth`, `match_id`, `user_id`, `created_at` | Browser Web Push subscriptions for background wicket notifications; `404`/`410` responses prune expired rows. |
| `ai_quota_usage` | `PRIMARY KEY (model, day_utc)` | `count`, `updated_at` | Persistent per-model daily Gemini request counter (`UTC YYYY-MM-DD`), ensuring budgets survive process restarts. |
| `ai_cache` | `cache_key` (PK) | `value_json`, `created_at` | Persistent cache for finalized completed-innings AI highlights so each completed innings calls Gemini at most once. |

---

## 3. WebSocket Reconnection, Ordered Replay & Deduplication

Every live and replayed delivery message uses the exact contract envelope:

```json
{
  "type": "ball",
  "seq": 101,
  "matchId": "demo",
  "replay": false,
  "ball": { "...": "..." },
  "match": { "...": "..." },
  "summary": { "...": "..." },
  "timestamp": 1735227600000
}
```

```mermaid
sequenceDiagram
    participant Client as "PWA Client"
    participant Caddy as "Caddy (WSS)"
    participant Hub as "RealtimeHub (realtime.js)"
    participant DB as "SQLite (deliveries)"

    Client->>Caddy: Connect wss://host/ws?matchId=demo&since=100
    Caddy->>Hub: Upgrade WebSocket
    Hub-->>Client: type connected (since=100)
    Note over Hub: Set client.replaying = true and queue concurrent live balls
    Hub->>DB: SELECT deliveries WHERE match_id = demo AND seq > 100 ORDER BY seq ASC
    DB-->>Hub: Rows seq 101, 102, 103
    Hub-->>Client: type ball (seq 101, replay=true)
    Hub-->>Client: type ball (seq 102, replay=true)
    Hub-->>Client: type ball (seq 103, replay=true)
    Note over Hub: Live ball seq 104 arrives during replay and enters pendingLiveQueue
    Note over Hub: Flush pendingLiveQueue and skip any seq already in client.sentSeqs
    Hub-->>Client: type ball (seq 104, replay=false)
    Hub-->>Client: type replay_complete (replayedCount=3, latestSeq=104)
    Client->>Client: Update lastSeq=104 in memory and localStorage
```

- **Deduplication**: Each connected client maintains a bounded `sentSeqs` set (`2,000` most recent sequence numbers). Any attempt to transmit an already-sent `seq` to that client is skipped.
- **Fallback Transport**: If the WebSocket connection closes unexpectedly, the browser falls back to Server-Sent Events (`/api/stream`) and retries WebSocket reconnection with exponential backoff using its persisted `lastSeq`.

---

## 4. AI Grounded Q&A, Commentary Batching & Quota Management

The automatic simulator produces **43,200 deliveries/day** (1 ball every 2 seconds), while typical free-tier Flash-Lite quotas allow **15 RPM / 500 RPD per model** (`gemini-3.1-flash-lite` and `gemini-3.5-flash-lite`). Direct per-ball LLM calls would exhaust quota immediately.

### Quota Control & Fallback Design

- **Non-blocking delivery path**: Every ball is saved and broadcast immediately with factual local commentary tagged `commentaryProvider: "krikbuzz-local-fallback"` and `commentaryFallbackUsed: true`. Template output is never labeled as AI-generated.
- **Commentary batching**: `enqueueCommentary` buffers deliveries per match (bounded queue, default max `240`) and sends **up to 12 deliveries in one Gemini request** (`AI_COMMENTARY_BATCH_SIZE=12`, flush timer `24000 ms`), requesting a JSON array with one line per `seq`. Validated responses update SQLite and emit `commentary_update` (`fallbackUsed: false`).
- **Spectator-aware pausing**: When zero spectators are connected (`hub.getMatchClientCount(matchId) === 0`), background Gemini commentary flushing pauses while deliveries continue recording normally with factual local commentary.
- **Persistent per-model budgets**: `ai_quota_usage` tracks daily usage per model (`AI_MODEL_DAILY_LIMIT=480`, `AI_MODEL_RPM_LIMIT=14`, safety margin under 500 RPD / 15 RPM).
- **Priority reservation**: `AI_RESERVE_HIGH_PRIORITY=160` holds capacity strictly for **chat moderation** (`1`) and **Ask the Match** (`2`). Lower-priority **commentary** (`3`) and **highlights** (`4`) fall back locally once remaining daily quota drops to or below the reserve.
- **Response caching**:
  - In-memory TTL cache (`AI_CACHE_TTL_MS=120000`, max `300` entries) keyed by `(matchId, lastSeq, normalizedQuestion)` for Ask the Match and `(matchId, lastSeq)` for live insights/highlights.
  - Persistent SQLite `ai_cache` table caches finalized **completed-innings highlights** indefinitely keyed by `(matchId, innings, runs, wickets, legalBalls)`.
- **Circuit breaker & HTTP 429 handling**: `parseRetryDelayMs()` reads `Retry-After`, Google RPC `RetryInfo.retryDelay`, and `"Please retry in ..."` error text. Exhausted models open a per-model cooldown circuit (with exponential backoff `15s -> 30s -> 60s ...`, capped at `6h`; `1h` for `404`), fail over to the next eligible model (`gemini-3.5-flash-lite`), and throttle warning logs (`30s`).
- **API key hygiene**: Keys are passed strictly via the `x-goog-api-key` HTTP header (never in URLs or frontend code) and redacted from diagnostic logs and `/api/metrics`.

### Grounded Ask the Match Flow

```mermaid
flowchart TD
    Req["POST /api/matches/:id/ask"]
    Stats["Read Stored Stats from SQLite (matches, deliveries, leaderboard)"]
    CacheCheck{"Cache Hit for (matchId, lastSeq, question)?"}
    CacheOut["Return Cached Answer (cached=true, 0 LLM calls)"]
    QuotaCheck{"Budget, RPM, and Circuit Breaker Open?"}
    GeminiCall["Call Eligible Gemini Model (x-goog-api-key)"]
    NumCheck{"validateNumericClaims() Passes?"}
    AiOut["Return Verified Answer (provider=gemini:model, fallbackUsed=false)"]
    FallbackOut["Return Grounded Local Answer (provider=krikbuzz-local-fallback, fallbackUsed=true)"]

    Req --> Stats
    Stats --> CacheCheck
    CacheCheck -->|"Yes"| CacheOut
    CacheCheck -->|"No"| QuotaCheck
    QuotaCheck -->|"No (cooldown / reserve / no key)"| FallbackOut
    QuotaCheck -->|"Yes"| GeminiCall
    GeminiCall -->|"HTTP 429 / 404 / timeout"| FallbackOut
    GeminiCall -->|"HTTP 200 text"| NumCheck
    NumCheck -->|"Valid numbers"| AiOut
    NumCheck -->|"Unverified number rejected"| FallbackOut
```

---

## 5. Prediction Locking & Scoring Mechanism

```mermaid
flowchart TD
    Submit["POST /api/matches/:id/predictions (innings, over, bucket)"]
    Auth["Verify Bearer JWT (fan or admin)"]
    BucketCheck{"Bucket in 0-5, 6-10, 11+?"}
    LockCheck{"isOverLocked(match, over) or Earlier Innings?"}
    Reject400["Return HTTP 400 Invalid Bucket"]
    Reject409["Return HTTP 409 Over Locked"]
    Upsert["Upsert Pending Prediction in SQLite"]
    WaitOver["Wait for Over Completion (6 legal balls or innings end)"]
    ActualBucket["Compute Actual Bucket (0-5, 6-10, 11+)"]
    Score["Assign Points: Exact=10, Adjacent=3, Opposite=0"]
    TxUpdate["SQLite Transaction: Update predictions and leaderboard"]
    Broadcast["Broadcast prediction_scored and leaderboard_update via WS/SSE"]

    Submit --> Auth
    Auth --> BucketCheck
    BucketCheck -->|"No"| Reject400
    BucketCheck -->|"Yes"| LockCheck
    LockCheck -->|"Yes (ball bowled in over, incl. wide/no-ball)"| Reject409
    LockCheck -->|"No (over not started)"| Upsert
    Upsert --> WaitOver
    WaitOver --> ActualBucket
    ActualBucket --> Score
    Score --> TxUpdate
    TxUpdate --> Broadcast
```

### Audit Findings (Current Functional Behavior — Reported Without Code Changes)

Per review constraints, no application code was modified during this documentation update. Code inspection identified **two real edge-case bugs**:

1. **First-delivery wide / no-ball locking vs. suggested next over (`cricket.js`)**:
   - `isOverLocked(match, overNumber)` **does** lock an over correctly even when the first delivery is a wide or no-ball (including Over 1), because it checks `hasBallInOver = inn.balls.some(b => b.type !== 'swap_strike' && (b.over || 0) + 1 === target)`.
   - **Bug**: `getNextPredictableOver(match)` (`cricket.js:49-56`) checks only `inn.legalBalls` (`if (inn.legalBalls === 0) return 1; return Math.floor((inn.legalBalls - 1) / 6) + 2;`). If the very first ball of Over 1 (or any Over `N`) is a wide or no-ball, `legalBalls` has not incremented yet, so `GET /api/matches/:id/predictions` still suggests the already-locked over until the first **legal** ball is bowled. Submitting to that suggested over then returns `HTTP 409`.
2. **Prediction uniqueness across multiple `"demo"` cycles (`database.js` & `server.js`)**:
   - **Bug**: When `"demo"` completes and `simTick()` resets it to `cycle + 1` (`server.js:292-309`), it reuses `match_id = 'demo'` with `innings_number = 1, 2` and `over_number = 1..20`. The `predictions` table (`database.js:295-311`) uses `UNIQUE(match_id, innings_number, over_number, user_id)` with **no `cycle` column**.
   - As a result, predictions from previous demo cycles collide with subsequent cycles: `upsertPrediction` updates `bucket`/`username`/`created_at` on `ON CONFLICT` without resetting `status` from `'scored'` back to `'pending'`, and `actual_runs`/`actual_bucket`/`points` stay stale from the earlier cycle. Untouched scored rows from cycle 1 also stay `'scored'` in cycle 2.

*(Recommended fix in a follow-up code change: update `getNextPredictableOver` to inspect `hasBallInOver` as well, and add a `cycle` column to `predictions` included in the `UNIQUE` key, or give each demo cycle a distinct match lineage.)*

---

## 6. Actual Performance Benchmarks

Measured results recorded against the current implementation:

| Environment | Concurrent Clients | Observed Deliveries | Delivery Events | Max Latency | Duplicates | Missing Replay Events |
| --- | --- | --- | --- | --- | --- | --- |
| **Public Azure deployment (Caddy HTTPS / WSS, Malaysia West)** | `50` | `16` | `800 / 800` | `288.70 ms` | `0` | `0` |
| **Azure VM regression test (localhost / VM loopback)** | `50` | `30` | `1,500 / 1,500` | `20.36 ms` | `0` | `0` |

> Note: Benchmark numbers reflect the specific test runs above and will vary with network latency, VM sizing, active chat/HTTP load, and external Gemini API latency.

---

## 7. Implemented Functionality vs. Proposed Future Scaling

### Currently Implemented (Single-VM Architecture)

- Single Node.js 24 process supervised by PM2 behind Caddy HTTPS/WSS on Azure Ubuntu 24.04 (Malaysia West).
- SQLite WAL database (`node:sqlite`) on local persistent disk.
- In-memory native RFC 6455 WebSocket rooms, SSE fallback, and `sentSeqs` deduplication.
- Per-IP global rate limiter and per-user `5 messages / 10 seconds` chat sliding-window limiter in process memory.
- Quota-aware Gemini integration with persistent daily counters (`ai_quota_usage`), persistent completed-innings cache (`ai_cache`), commentary batching, spectator-aware pausing, and circuit breakers.
- VAPID ES256 + RFC 8291 `aes128gcm` Web Push dispatch directly from `server.js`.

### Proposed Future Scaling Architecture (Not Yet Implemented)

To scale beyond a single VM toward large concurrent audiences (e.g., 10,000–100,000+ concurrent fans), the following changes would be required:

1. **Horizontal WebSocket gateway tier**: Deploy multiple stateless Node.js WS edge processes behind an L4/L7 load balancer with OS file-descriptor limits (`ulimit -n`) tuned appropriately.
2. **External pub/sub & hot replay log**: Replace the in-memory `RealtimeHub` room map with **Redis Streams / Pub/Sub** (or NATS JetStream) so gateways subscribe once per `matchId` and serve recent `?since=<seq>` replays from memory rather than querying the primary DB.
3. **Managed relational database**: Migrate from single-writer SQLite to **PostgreSQL** with read replicas for scorecards, leaderboard queries, chat history, and historical ball reads. Partition `deliveries` and `chat_messages` by match and time.
4. **Edge caching & CDN**: Cache public read endpoints (`/api/matches`, `/scorecard`, `/leaderboard`, `/highlights`) for `1–2s` with `stale-while-revalidate` and serve static PWA assets from a CDN.
5. **Distributed rate limiting & worker queues**: Move chat/global rate-limit counters to Redis and offload batched AI commentary, moderation retries, and large Web Push fan-outs onto a dedicated background queue with worker processes.

---

## 8. Key Technical Trade-Offs

- **Zero external runtime dependencies**: Using Node's built-in `http`, `node:sqlite`, `crypto`, and native WebSocket framing keeps the deployment compact, avoids native C++ rebuilds, and reduces supply-chain risk. The trade-off is maintaining low-level RFC 6455 framing and RFC 8291 Web Push encryption code directly.
- **Replay-based cricket state engine**: Recomputing innings state from the ordered `balls` log avoids drift across extras, maidens, wickets, and undo operations, at a modest CPU cost per ball (well suited to limited-overs match lengths).
- **SQLite WAL on a single VM**: Simple operations and strong single-node transactional consistency, traded against single-writer concurrency limits and lack of native multi-host replication.
- **Free-tier Gemini budget vs. 24/7 simulation**: Even with `12`-ball batching, a `43,200` deliveries/day simulator exceeds free-tier daily quotas if spectators are continuously connected. Spectator-aware pausing, priority reserves, caching, and honest factual local fallbacks keep interactive features responsive without claiming template text is AI-generated.
