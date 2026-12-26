'use strict';

function pick(list, seed) {
  const idx = Math.abs(seed) % list.length;
  return list[idx];
}

function hashSeed(str) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return h;
}

function parseRetryDelayMs(retryAfterHeader, rawBody) {
  // 1. Standard Retry-After header (seconds or HTTP-date)
  if (retryAfterHeader) {
    const asNum = Number(retryAfterHeader);
    if (Number.isFinite(asNum) && asNum > 0) return Math.ceil(asNum * 1000);
    const asDate = Date.parse(retryAfterHeader);
    if (Number.isFinite(asDate) && asDate > Date.now()) return asDate - Date.now();
  }

  // 2. Google RPC RetryInfo.retryDelay (e.g. "42s" or "1.5s")
  try {
    const json = JSON.parse(rawBody);
    const details = json?.error?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (d?.retryDelay) {
          const m = String(d.retryDelay).match(/^(\d+(?:\.\d+)?)s$/i);
          if (m) return Math.ceil(Number(m[1]) * 1000);
        }
      }
    }
  } catch {
    // ignore non-JSON
  }

  // 3. Google message format: "Please retry in 15h42m6.432s" / "Please retry in 45s"
  const text = String(rawBody || '');
  const complex = text.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
  if (complex && (complex[1] || complex[2] || complex[3])) {
    const h = Number(complex[1] || 0);
    const m = Number(complex[2] || 0);
    const s = Number(complex[3] || 0);
    const ms = Math.ceil(((h * 3600) + (m * 60) + s) * 1000);
    if (ms > 0) return ms;
  }
  return 0;
}

const DOT_LINES = [
  '{bowler} hits a nagging length outside off, {batter} defends solidly back down the pitch.',
  'Sharp delivery! {bowler} angles it in and cramps {batter} for room — no run.',
  'Slower ball disguised well by {bowler}, {batter} waits and taps it to point. Dot ball.',
  'Good channel bowling from {bowler}, {batter} shoulders arms safely.',
  'Driven firmly straight to extra cover — crisp fielding prevents the single.'
];

const SINGLE_LINES = [
  '{batter} works it cleanly into the gap at mid-wicket for a quick single.',
  'Soft hands from {batter}, nudges it behind square and scampers across.',
  'Good rotation of strike! {batter} guides {bowler} down to third man for one.',
  'Punched off the back foot to long-on, easy single taken.'
];

const DOUBLE_LINES = [
  'Timed nicely into the deep square pocket — {batter} pushes hard and comes back for two!',
  'Excellent running between the wickets! Placed wide of deep cover for a brace.',
  'Short and pulled into the gap, good chase in the outfield limits it to two.'
];

const THREE_LINES = [
  'Superb placement through extra cover! The outfield slows it just inside the rope — three runs.',
  'Sweet drive straight down the ground, brilliant relay saves a boundary. They pick up three!'
];

const FOUR_LINES = [
  'FOUR! Cracking drive through the covers by {batter} — raced away like a tracer bullet!',
  'FOUR! Short and punished! {batter} swivels and pulls {bowler} cleanly to the mid-wicket fence.',
  'FOUR! Classic timing! Just leans into the half-volley and threads the gap past mid-off.',
  'FOUR! Too full from {bowler}, {batter} flicks it effortlessly past square leg!'
];

const SIX_LINES = [
  'SIX! Huge strike from {batter}! Launched high over long-on and deep into the stands!',
  'SIX! Clean as a whistle! {batter} dances down the track and deposits {bowler} over extra cover.',
  'SIX! Picked the length in a flash — massive pull shot soaring over deep backward square!',
  'SIX! Out of the middle of the bat! That sailed effortlessly past the sight screen.'
];

const WICKET_LINES = {
  caught: [
    'WICKET! {batter} looks to clear the infield but skies it — safely pouched! {dismissal}.',
    'OUT! Huge breakthrough for {bowler}! Thin edge carried straight through. {dismissal}.'
  ],
  bowled: [
    'TIMBER! {bowler} shatters the stumps! {batter} completely beaten by the seam movement. {dismissal}.',
    'CLEANED UP! Right through the gate — off stump cartwheeling! {dismissal}.'
  ],
  lbw: [
    'WICKET! Loud appeal and the finger goes up! Trapped plumb in front by {bowler}. {dismissal}.',
    'OUT! Nipping back sharply into the pads — dead in front! {dismissal}.'
  ],
  run_out: [
    'RUN OUT! Direct hit! Brilliant athleticism in the field catches {batter} short of the crease. {dismissal}.',
    'OUT! Mix-up in the middle and the bails are off in a flash! {dismissal}.'
  ],
  stumped: [
    'STUMPED! {batter} beaten in flight and the keeper whips the bails off instantaneously! {dismissal}.'
  ],
  hit_wicket: [
    'OH NO! {batter} backs too far into the crease and disturbs the stumps! {dismissal}.'
  ]
};

const ABUSIVE_PATTERNS = [
  { regex: /\b(kill\s+(yourself|you|him|her|them)|die\s+you|i\s+will\s+murder|threat|bomb|shoot\s+you)\b/i, category: 'threat', reason: 'Contains violent or threatening language.' },
  { regex: /\b(nigger|faggot|kike|chink|retard|slut|whore|bitch|cunt|motherfucker|fuck\s+you|fuck\s+off|bastard|asshole|dickhead|stfu|kys)\b/i, category: 'harassment', reason: 'Contains abusive or profane language.' },
  { regex: /\b(hate\s+(indians|australians|pakistanis|muslims|hindus|blacks|jews|christians|women))\b/i, category: 'hate_speech', reason: 'Contains hate speech targeting a group.' },
  { regex: /(free\s+crypto|double\s+your\s+money|t\.me\/|whatsapp\s*\+?\d{7,}|bit\.ly\/|click\s+here\s+to\s+win)/i, category: 'spam', reason: 'Flagged as spam or phishing.' },
  { regex: /(.)\1{14,}/, category: 'spam', reason: 'Excessive repeated characters detected.' }
];

// Quota priority: moderation (1) > ask (2) > commentary (3) > highlights (4)
const PRIORITY_RANK = {
  moderation: 1,
  ask: 2,
  commentary: 3,
  highlights: 4
};

class AIEngine {
  constructor(options = {}) {
    this.geminiApiKey = options.geminiApiKey !== undefined ? options.geminiApiKey : (process.env.GEMINI_API_KEY || '');
    this.geminiModel = options.geminiModel || process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
    const rawFallbacks = options.geminiFallbackModels !== undefined
      ? options.geminiFallbackModels
      : (process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.5-flash-lite');
    this.geminiFallbackModels = Array.isArray(rawFallbacks)
      ? rawFallbacks.filter(Boolean)
      : String(rawFallbacks).split(',').map((s) => s.trim()).filter(Boolean);

    this.openaiApiKey = options.openaiApiKey !== undefined ? options.openaiApiKey : (process.env.OPENAI_API_KEY || '');
    this.openaiModel = options.openaiModel || process.env.OPENAI_MODEL || 'gpt-4o-mini';
    this.timeoutMs = Number(options.timeoutMs || process.env.AI_TIMEOUT_MS) || 12000;
    this.fetchImpl = options.fetchImpl || fetch;

    // Configurable per-model quota budgets matching free-tier limits with safety buffer
    // Dashboard: 15 RPM / 500 RPD per Flash-Lite model (safe defaults: 14 RPM / 480 RPD)
    this.modelRpmLimit = options.modelRpmLimit !== undefined
      ? Number(options.modelRpmLimit)
      : Number(process.env.AI_MODEL_RPM_LIMIT ?? 14);
    this.modelDailyLimit = options.modelDailyLimit !== undefined
      ? Number(options.modelDailyLimit)
      : Number(process.env.AI_MODEL_DAILY_LIMIT ?? 480);
    this.dailyBudget = options.dailyBudget !== undefined
      ? Number(options.dailyBudget)
      : Number(process.env.AI_DAILY_BUDGET ?? 0); // 0 = sum of per-model daily limits
    this.highPriorityReserve = options.highPriorityReserve !== undefined
      ? Number(options.highPriorityReserve)
      : Number(process.env.AI_RESERVE_HIGH_PRIORITY ?? 160);
    this.rpmLimit = options.rpmLimit !== undefined
      ? Number(options.rpmLimit)
      : Number(process.env.AI_RPM_LIMIT ?? 28);
    this.commentaryBatchSize = Math.max(
      1,
      Number(options.commentaryBatchSize || process.env.AI_COMMENTARY_BATCH_SIZE || 12)
    );
    this.commentaryBatchIntervalMs = Math.max(
      100,
      Number(options.commentaryBatchIntervalMs || process.env.AI_COMMENTARY_BATCH_INTERVAL_MS || 24000)
    );
    this.commentaryQueueMax = Math.max(
      this.commentaryBatchSize,
      Number(options.commentaryQueueMax || process.env.AI_COMMENTARY_QUEUE_MAX || 240)
    );
    this.cacheTtlMs = Math.max(
      1000,
      Number(options.cacheTtlMs || process.env.AI_CACHE_TTL_MS || 120000)
    );
    this.logThrottleMs = Math.max(
      1000,
      Number(options.logThrottleMs || process.env.AI_LOG_THROTTLE_MS || 30000)
    );

    // Optional persistent storage & spectator count hooks
    this.quotaStore = options.quotaStore || null;
    this.getSpectatorCount = typeof options.getSpectatorCount === 'function' ? options.getSpectatorCount : null;
    this.commentaryPausedNoSpectators = false;

    // Per-model circuit breaker & rolling RPM state
    this.modelState = new Map();
    this.modelMinuteHits = new Map();
    this.modelDailyMemory = new Map(); // fallback if no quotaStore
    this.lastModelUsed = null;
    this.lastDiagnostic = null;

    // Usage telemetry
    this.stats = {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      cachedResponses: 0,
      fallbackCount: 0,
      rateLimitedCount: 0,
      budgetSkippedCount: 0,
      batchedDeliveriesCount: 0,
      batchesSent: 0
    };

    // Rolling windows for budget tracking
    this.dailyTimestamps = [];
    this.minuteTimestamps = [];

    // Bounded response cache for repeated Q&A / highlights / insights on unchanged match state
    this.responseCache = new Map();
    this.maxCacheEntries = 300;

    // Delivery commentary batch queues keyed by matchId
    this.commentaryQueues = new Map();
    this.batchTimers = new Map();
  }

  sanitizeMessage(msg) {
    let out = String(msg || '');
    if (this.geminiApiKey) out = out.replaceAll(this.geminiApiKey, '[REDACTED_GEMINI_KEY]');
    if (this.openaiApiKey) out = out.replaceAll(this.openaiApiKey, '[REDACTED_OPENAI_KEY]');
    out = out.replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]');
    out = out.replace(/key=[^&\s"']+/gi, 'key=[REDACTED]');
    return out.slice(0, 320);
  }

  getModelList() {
    return Array.from(new Set([this.geminiModel, ...this.geminiFallbackModels].filter(Boolean)));
  }

  getOrCreateModelState(model) {
    if (!this.modelState.has(model)) {
      this.modelState.set(model, {
        cooldownUntil: 0,
        consecutiveFailures: 0,
        lastStatus: null,
        lastReason: null,
        lastLoggedAt: 0
      });
    }
    return this.modelState.get(model);
  }

  recordModelFailure(model, status, reason, retryDelayMs = 0) {
    const st = this.getOrCreateModelState(model);
    st.consecutiveFailures += 1;
    st.lastStatus = status;
    st.lastReason = this.sanitizeMessage(reason);

    if (status === 429 || status === 404 || status === 503 || status === 'timeout') {
      const backoffMs =
        status === 404
          ? 60 * 60 * 1000 // Deprecated/missing model: open circuit for 1 hour
          : retryDelayMs > 0
            ? retryDelayMs
            : Math.min(6 * 60 * 60 * 1000, 15_000 * Math.pow(2, st.consecutiveFailures - 1));
      st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + backoffMs);
    }

    const diag = {
      model,
      status: status || 'error',
      reason: st.lastReason,
      cooldownUntil: st.cooldownUntil > Date.now() ? new Date(st.cooldownUntil).toISOString() : null,
      at: new Date().toISOString()
    };
    this.lastDiagnostic = diag;

    const now = Date.now();
    if (process.env.NODE_ENV !== 'test' && now - st.lastLoggedAt >= this.logThrottleMs) {
      st.lastLoggedAt = now;
      const cdSec = st.cooldownUntil > now ? Math.ceil((st.cooldownUntil - now) / 1000) : 0;
      console.warn(
        `[AI][Gemini] model=${model} status=${diag.status} cooldown=${cdSec}s reason=${diag.reason}`
      );
    }
    return diag;
  }

  recordModelSuccess(model) {
    const st = this.getOrCreateModelState(model);
    st.consecutiveFailures = 0;
    st.cooldownUntil = 0;
    st.lastStatus = 200;
    st.lastReason = null;
    this.lastModelUsed = model;
    this.lastDiagnostic = null;
  }

  pruneBudgetWindows() {
    const now = Date.now();
    const dayAgo = now - 86_400_000;
    const minAgo = now - 60_000;
    while (this.dailyTimestamps.length > 0 && this.dailyTimestamps[0] <= dayAgo) {
      this.dailyTimestamps.shift();
    }
    while (this.minuteTimestamps.length > 0 && this.minuteTimestamps[0] <= minAgo) {
      this.minuteTimestamps.shift();
    }
  }

  getTodayUtc() {
    return new Date().toISOString().slice(0, 10);
  }

  getModelDailyUsed(model) {
    const day = this.getTodayUtc();
    if (this.quotaStore && typeof this.quotaStore.getAiDailyUsage === 'function') {
      return this.quotaStore.getAiDailyUsage(model, day);
    }
    return Number(this.modelDailyMemory.get(`${model}:${day}`) || 0);
  }

  incrementModelDailyUsed(model) {
    const day = this.getTodayUtc();
    if (this.quotaStore && typeof this.quotaStore.incrementAiDailyUsage === 'function') {
      return this.quotaStore.incrementAiDailyUsage(model, day);
    }
    const key = `${model}:${day}`;
    const next = Number(this.modelDailyMemory.get(key) || 0) + 1;
    this.modelDailyMemory.set(key, next);
    return next;
  }

  getModelMinuteUsed(model) {
    const minAgo = Date.now() - 60_000;
    let arr = this.modelMinuteHits.get(model);
    if (!arr) {
      arr = [];
      this.modelMinuteHits.set(model, arr);
    }
    while (arr.length > 0 && arr[0] <= minAgo) arr.shift();
    return arr.length;
  }

  recordModelQuotaHit(model) {
    const now = Date.now();
    this.dailyTimestamps.push(now);
    this.minuteTimestamps.push(now);
    if (!this.modelMinuteHits.has(model)) this.modelMinuteHits.set(model, []);
    this.modelMinuteHits.get(model).push(now);
    this.incrementModelDailyUsed(model);
  }

  getCombinedDailyUsed() {
    return this.getModelList().reduce((sum, m) => sum + this.getModelDailyUsed(m), 0);
  }

  getCombinedDailyLimit() {
    if (this.dailyBudget > 0) return this.dailyBudget;
    return this.modelDailyLimit > 0 ? this.getModelList().length * this.modelDailyLimit : 0;
  }

  getEligibleModels() {
    const now = Date.now();
    return this.getModelList().filter((m) => {
      if (this.getOrCreateModelState(m).cooldownUntil > now) return false;
      if (this.modelRpmLimit > 0 && this.getModelMinuteUsed(m) >= this.modelRpmLimit) return false;
      if (this.modelDailyLimit > 0 && this.getModelDailyUsed(m) >= this.modelDailyLimit) return false;
      return true;
    });
  }

  canSpendQuota(priority = 'commentary') {
    if (!this.geminiApiKey && !this.openaiApiKey) {
      return { allowed: false, reason: 'No AI API key configured' };
    }
    this.pruneBudgetWindows();

    // Global per-minute RPM cap
    if (this.rpmLimit > 0 && this.minuteTimestamps.length >= this.rpmLimit) {
      return { allowed: false, reason: `Global RPM budget reached (${this.rpmLimit}/min)` };
    }

    // Persistent combined daily budget + high-priority reserve for moderation & Ask the Match
    const totalLimit = this.getCombinedDailyLimit();
    const totalUsed = this.getCombinedDailyUsed();
    if (totalLimit > 0) {
      const remaining = Math.max(0, totalLimit - totalUsed);
      if (remaining <= 0) {
        return { allowed: false, reason: `Daily AI budget reached (${totalLimit}/day)` };
      }
      const rank = PRIORITY_RANK[priority] ?? 3;
      if (rank >= 3 && remaining <= this.highPriorityReserve) {
        return {
          allowed: false,
          reason: `Remaining daily budget (${remaining}) reserved for moderation & Ask the Match`
        };
      }
    }

    // Per-model circuit breaker, RPM & daily limit check
    if (this.geminiApiKey && this.getEligibleModels().length === 0) {
      return { allowed: false, reason: 'All Gemini models in cooldown or at RPM/daily limit' };
    }

    return { allowed: true, reason: null };
  }

  recordQuotaUsage() {
    const now = Date.now();
    this.dailyTimestamps.push(now);
    this.minuteTimestamps.push(now);
  }

  getCached(key) {
    const entry = this.responseCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.responseCache.delete(key);
      return null;
    }
    this.stats.cachedResponses += 1;
    return entry.value;
  }

  setCached(key, value) {
    if (this.responseCache.size >= this.maxCacheEntries) {
      const oldest = this.responseCache.keys().next().value;
      this.responseCache.delete(oldest);
    }
    this.responseCache.set(key, { value, expiresAt: Date.now() + this.cacheTtlMs });
  }

  isGeminiConfigured() {
    return Boolean(this.geminiApiKey);
  }

  getProviderName() {
    if (this.geminiApiKey) return `gemini:${this.lastModelUsed || this.geminiModel}`;
    if (this.openaiApiKey) return `openai:${this.openaiModel}`;
    return 'krikbuzz-local-fallback';
  }

  isQuotaCooldownActive() {
    if (!this.geminiApiKey) return false;
    const now = Date.now();
    return this.getModelList().every((m) => this.getOrCreateModelState(m).cooldownUntil > now);
  }

  getDiagnostics() {
    this.pruneBudgetWindows();
    const now = Date.now();
    const models = {};
    for (const m of this.getModelList()) {
      const st = this.getOrCreateModelState(m);
      const usedToday = this.getModelDailyUsed(m);
      const usedMin = this.getModelMinuteUsed(m);
      models[m] = {
        circuitOpen: st.cooldownUntil > now,
        cooldownRemainingSec: st.cooldownUntil > now ? Math.ceil((st.cooldownUntil - now) / 1000) : 0,
        consecutiveFailures: st.consecutiveFailures,
        lastStatus: st.lastStatus,
        requestsUsedPerMinute: usedMin,
        rpmLimit: this.modelRpmLimit,
        dailyUsed: usedToday,
        dailyLimit: this.modelDailyLimit,
        estimatedDailyRemaining: this.modelDailyLimit > 0 ? Math.max(0, this.modelDailyLimit - usedToday) : null
      };
    }

    let pendingBatchDeliveries = 0;
    for (const q of this.commentaryQueues.values()) pendingBatchDeliveries += q.length;
    const totalLimit = this.getCombinedDailyLimit();
    const totalUsed = this.getCombinedDailyUsed();

    return {
      configuredModel: this.geminiModel,
      fallbackModels: this.geminiFallbackModels,
      lastModelUsed: this.lastModelUsed,
      geminiConfigured: this.isGeminiConfigured(),
      totalRequests: this.stats.totalRequests,
      successfulRequests: this.stats.successfulRequests,
      failedRequests: this.stats.failedRequests,
      cacheHits: this.stats.cachedResponses,
      cachedResponses: this.stats.cachedResponses,
      fallbackCount: this.stats.fallbackCount,
      rateLimitedCount: this.stats.rateLimitedCount,
      budgetSkippedCount: this.stats.budgetSkippedCount,
      batchedDeliveriesCount: this.stats.batchedDeliveriesCount,
      batchesSent: this.stats.batchesSent,
      requestsUsedPerMinute: this.minuteTimestamps.length,
      estimatedDailyRequestsRemaining: totalLimit > 0 ? Math.max(0, totalLimit - totalUsed) : null,
      commentaryQueueSize: pendingBatchDeliveries,
      pendingBatchDeliveries,
      commentaryPausedNoSpectators: this.commentaryPausedNoSpectators,
      cooldownStatus: this.isQuotaCooldownActive() ? 'cooldown' : 'active',
      budget: {
        dailyLimit: totalLimit,
        dailyUsed: totalUsed,
        dailyRemaining: totalLimit > 0 ? Math.max(0, totalLimit - totalUsed) : null,
        highPriorityReserve: this.highPriorityReserve,
        rpmLimit: this.rpmLimit,
        rpmUsed: this.minuteTimestamps.length,
        modelRpmLimit: this.modelRpmLimit,
        modelDailyLimit: this.modelDailyLimit,
        commentaryBatchSize: this.commentaryBatchSize
      },
      quotaCooldownActive: this.isQuotaCooldownActive(),
      models,
      lastError: this.lastDiagnostic
    };
  }

  /* ---- Batch Commentary Queue ---- */
  enqueueCommentary(match, ball, inn, onBatchReady) {
    if (!match || !ball || !inn) return;
    const matchId = match.id;
    if (!this.commentaryQueues.has(matchId)) {
      this.commentaryQueues.set(matchId, []);
    }
    const queue = this.commentaryQueues.get(matchId);
    queue.push({
      seq: ball.seq,
      oversDisplay: ball.oversDisplay || `${ball.over || 0}.${ball.ballInOver || 0}`,
      bowler: ball.bowler,
      batter: ball.batter,
      label: ball.label,
      dismissal: ball.dismissal || null,
      score: `${match.teams[inn.battingTeam].shortName} ${inn.runs}/${inn.wickets}`,
      matchTitle: match.title,
      format: match.format,
      ballId: ball.id,
      over: ball.over,
      ballInOver: ball.ballInOver,
      onResult: onBatchReady
    });
    // Bounded queue to prevent unbounded memory if AI or spectators stay idle
    while (queue.length > this.commentaryQueueMax) {
      queue.shift();
    }

    const spectators = this.getSpectatorCount ? this.getSpectatorCount(matchId) : 1;
    if (spectators === 0) {
      this.commentaryPausedNoSpectators = true;
      return; // Keep delivery in queue; skip background Gemini flush while zero spectators are watching
    }
    this.commentaryPausedNoSpectators = false;

    if (queue.length >= this.commentaryBatchSize) {
      this.flushCommentaryBatch(matchId);
      return;
    }

    if (!this.batchTimers.has(matchId)) {
      const timer = setTimeout(() => {
        this.batchTimers.delete(matchId);
        this.flushCommentaryBatch(matchId);
      }, this.commentaryBatchIntervalMs);
      if (timer.unref) timer.unref();
      this.batchTimers.set(matchId, timer);
    }
  }

  async flushCommentaryBatch(matchId) {
    const timer = this.batchTimers.get(matchId);
    if (timer) {
      clearTimeout(timer);
      this.batchTimers.delete(matchId);
    }
    const queue = this.commentaryQueues.get(matchId);
    if (!queue || queue.length === 0) return [];

    const batch = queue.splice(0, this.commentaryBatchSize);
    const gate = this.canSpendQuota('commentary');
    if (!gate.allowed) {
      this.stats.budgetSkippedCount += 1;
      this.stats.fallbackCount += 1;
      return []; // Keep already-broadcast instant factual local commentary
    }

    const linesInput = batch.map((b) => ({
      seq: b.seq,
      over: b.oversDisplay,
      bowler: b.bowler,
      batter: b.batter,
      outcome: b.label,
      dismissal: b.dismissal,
      score: b.score
    }));

    const prompt = [
      `Write one crisp, energetic cricket commentary sentence (max 22 words) for EACH delivery below.`,
      `Match: ${batch[0].matchTitle} (${batch[0].format}).`,
      `Respond ONLY with a valid JSON array matching every seq: [{"seq":123,"commentary":"..."}, ...]`,
      `Deliveries: ${JSON.stringify(linesInput)}`
    ].join('\n');

    this.stats.batchesSent += 1;
    this.stats.batchedDeliveriesCount += batch.length;

    try {
      const llmRes = await this.callExternalLLM(prompt, Math.min(600, 90 * batch.length), 'commentary');
      if (!llmRes || !llmRes.text) return [];
      const arrMatch = llmRes.text.match(/\[[\s\S]*\]/);
      if (!arrMatch) return [];
      const parsed = JSON.parse(arrMatch[0]);
      if (!Array.isArray(parsed)) return [];

      const bySeq = new Map(batch.map((b) => [b.seq, b]));
      const updates = [];
      for (const row of parsed) {
        const seq = Number(row?.seq);
        const text = String(row?.commentary || '').trim();
        const item = bySeq.get(seq);
        if (!item || !text) continue;
        const update = {
          matchId,
          seq,
          ballId: item.ballId,
          over: item.over,
          ballInOver: item.ballInOver,
          oversDisplay: item.oversDisplay,
          commentary: text.replace(/^["']|["']$/g, '').trim(),
          provider: `gemini:${llmRes.model}`,
          fallbackUsed: false
        };
        updates.push(update);
        if (typeof item.onResult === 'function') item.onResult(update);
      }
      return updates;
    } catch {
      this.stats.fallbackCount += 1;
      return [];
    }
  }

  stop() {
    for (const timer of this.batchTimers.values()) clearTimeout(timer);
    this.batchTimers.clear();
    this.commentaryQueues.clear();
  }

  /* ---- Numeric Grounding Helpers ---- */
  extractAllowedNumbers(match, storedStats) {
    const allowed = new Set([0, 1, 2, 3, 4, 5, 6, 10, 11, 20, 50, 100, new Date().getFullYear()]);
    const pushNum = (v) => {
      const n = Number(v);
      if (Number.isFinite(n)) {
        allowed.add(n);
        allowed.add(Math.floor(n));
        allowed.add(Math.ceil(n));
        allowed.add(Math.round(n));
        allowed.add(Number(n.toFixed(1)));
        allowed.add(Number(n.toFixed(2)));
      }
    };
    pushNum(match.oversPerInnings);
    pushNum(match.maxWickets);
    pushNum(match.lastSeq);
    if (match.winProbability) {
      pushNum(match.winProbability.teamA);
      pushNum(match.winProbability.teamB);
    }
    for (const inn of match.innings || []) {
      pushNum(inn.number);
      pushNum(inn.runs);
      pushNum(inn.wickets);
      pushNum(inn.legalBalls);
      pushNum(inn.overs);
      pushNum(Math.floor(inn.legalBalls / 6));
      pushNum(inn.legalBalls % 6);
      pushNum(inn.runRate);
      pushNum(inn.requiredRunRate);
      pushNum(inn.target);
      pushNum(inn.runsRemaining);
      pushNum(inn.ballsRemaining);
      pushNum(inn.projectedScore);
      if (inn.target !== null && inn.runs !== undefined) pushNum(Math.max(0, inn.target - inn.runs));
      if (inn.extras) for (const v of Object.values(inn.extras)) pushNum(v);
      if (inn.currentPartnership) {
        pushNum(inn.currentPartnership.runs);
        pushNum(inn.currentPartnership.balls);
      }
      for (const p of inn.partnerships || []) {
        pushNum(p.runs);
        pushNum(p.balls);
      }
      for (const f of inn.fallOfWickets || []) {
        pushNum(f.wicket);
        pushNum(f.runs);
        pushNum(f.overs);
      }
      for (const ov of inn.overRuns || []) {
        pushNum(ov.over);
        pushNum(ov.runs);
        pushNum(ov.wickets);
        pushNum(ov.cumulativeRuns);
      }
      for (const b of Object.values(inn.batters || {})) {
        pushNum(b.runs);
        pushNum(b.balls);
        pushNum(b.fours);
        pushNum(b.sixes);
        pushNum(b.strikeRate);
      }
      for (const bw of Object.values(inn.bowlers || {})) {
        pushNum(bw.legalBalls);
        pushNum(bw.overs);
        pushNum(bw.maidens);
        pushNum(bw.runs);
        pushNum(bw.wickets);
        pushNum(bw.wides);
        pushNum(bw.noBalls);
        pushNum(bw.dots);
        pushNum(bw.economy);
      }
    }
    if (storedStats) {
      pushNum(storedStats.totalDeliveries);
      pushNum(storedStats.latestSeq);
      pushNum(storedStats.wicketCount);
      pushNum(storedStats.extrasTotal);
      if (storedStats.boundaries) {
        pushNum(storedStats.boundaries.fours);
        pushNum(storedStats.boundaries.sixes);
      }
      for (const row of storedStats.leaderboardTop3 || []) {
        pushNum(row.rank);
        pushNum(row.totalPoints);
        pushNum(row.exactHits);
        pushNum(row.closeHits);
      }
    }
    return allowed;
  }

  validateNumericClaims(answerText, match, storedStats) {
    const allowed = this.extractAllowedNumbers(match, storedStats);
    const cleaned = String(answerText || '').replace(/\b(1st|2nd|3rd|4th)\b/gi, '');
    const matches = cleaned.match(/\b\d+(?:\.\d+)?\b/g) || [];
    const checked = [];
    const unverified = [];
    for (const token of matches) {
      const n = Number(token);
      checked.push(n);
      const isOk =
        allowed.has(n) ||
        allowed.has(Math.round(n)) ||
        Array.from(allowed).some((a) => Math.abs(a - n) <= 0.15);
      if (!isOk) unverified.push(n);
    }
    return {
      valid: unverified.length === 0,
      checkedCount: checked.length,
      unverifiedNumbers: unverified
    };
  }

  /* ---- Local Factual Fallbacks ---- */
  generateLocalCommentary(match, ball, inn) {
    const batter = ball.batter || 'The batter';
    const bowler = ball.bowler || 'The bowler';
    const seed = hashSeed(`${match.id}-${inn.legalBalls}-${inn.runs}-${ball.id}`);

    let template = '';
    if (ball.isWicket) {
      template = pick(WICKET_LINES[ball.wicketType] || WICKET_LINES.caught, seed);
    } else if (ball.extraType === 'wide') {
      template = ball.extraRuns > 1
        ? `Wide down the leg side from {bowler} — they sneak an extra run too (${ball.extraRuns}wd).`
        : `WIDE! {bowler} loses radar slightly and drifts outside the tramline.`;
    } else if (ball.extraType === 'noBall') {
      template = ball.batRuns >= 4
        ? `NO BALL and slammed away for ${ball.batRuns}! Costly overstep by {bowler} — Free Hit coming up.`
        : `NO BALL! {bowler} oversteps the popping crease. Extra run and a Free Hit follows!`;
    } else if (ball.extraType === 'bye') {
      template = `Beats everyone past the keeper — ${ball.extraRuns} bye${ball.extraRuns === 1 ? '' : 's'} taken.`;
    } else if (ball.extraType === 'legBye') {
      template = `Deflected off the pads into open space — ${ball.extraRuns} leg bye${ball.extraRuns === 1 ? '' : 's'}.`;
    } else if (ball.batRuns === 6) {
      template = pick(SIX_LINES, seed);
    } else if (ball.batRuns === 4) {
      template = pick(FOUR_LINES, seed);
    } else if (ball.batRuns === 3) {
      template = pick(THREE_LINES, seed);
    } else if (ball.batRuns === 2) {
      template = pick(DOUBLE_LINES, seed);
    } else if (ball.batRuns === 1) {
      template = pick(SINGLE_LINES, seed);
    } else {
      template = pick(DOT_LINES, seed);
    }

    let line = template
      .replace(/\{bowler\}/g, bowler)
      .replace(/\{batter\}/g, batter)
      .replace(/\{dismissal\}/g, ball.dismissal || 'out');

    if (inn.target !== null && inn.runs >= inn.target) {
      line += ` ${match.teams[inn.battingTeam].name} seal a thrilling chase!`;
    } else if (ball.isLegal && inn.legalBalls > 0 && inn.legalBalls % 6 === 0) {
      const latestOver = inn.overRuns[inn.overRuns.length - 1];
      if (latestOver) {
        line += ` [End of Over ${latestOver.over}: ${latestOver.runs} runs, ${match.teams[inn.battingTeam].shortName} ${inn.runs}/${inn.wickets}]`;
      }
    }
    return line;
  }

  async generateBallCommentary(match, ball, inn, { forceLLM = false } = {}) {
    const highImpact =
      forceLLM ||
      ball.isWicket ||
      ball.batRuns === 6 ||
      ball.batRuns === 4 ||
      (inn.target !== null && inn.runs >= inn.target);

    if (highImpact) {
      const gate = this.canSpendQuota('commentary');
      if (gate.allowed) {
        const prompt = [
          `Write one vivid, energetic, broadcast-style cricket commentary sentence (max 28 words).`,
          `Match: ${match.title} (${match.format}).`,
          `Score after ball: ${match.teams[inn.battingTeam].shortName} ${inn.runs}/${inn.wickets} in ${inn.overs} ov.`,
          inn.target ? `Target: ${inn.target}.` : '',
          `Event: ${ball.bowler} to ${ball.batter}, outcome=${ball.label}${ball.dismissal ? `, ${ball.dismissal}` : ''}.`
        ].filter(Boolean).join(' ');
        try {
          const llmRes = await this.callExternalLLM(prompt, 120, 'commentary');
          if (llmRes && llmRes.text) {
            return {
              text: llmRes.text.replace(/^["']|["']$/g, '').trim(),
              provider: `gemini:${llmRes.model}`,
              fallbackUsed: false
            };
          }
        } catch {
          // fall through to local
        }
      } else {
        this.stats.budgetSkippedCount += 1;
      }
    }

    this.stats.fallbackCount += 1;
    return {
      text: this.generateLocalCommentary(match, ball, inn),
      provider: 'krikbuzz-local-fallback',
      fallbackUsed: true
    };
  }

  moderateMessageLocally(text) {
    const clean = String(text || '').trim();
    if (!clean) {
      return { allowed: false, category: 'empty', reason: 'Message cannot be empty.', provider: 'local-moderation-fallback', fallbackUsed: true };
    }
    if (clean.length > 400) {
      return { allowed: false, category: 'length', reason: 'Message exceeds 400 character limit.', provider: 'local-moderation-fallback', fallbackUsed: true };
    }
    for (const rule of ABUSIVE_PATTERNS) {
      if (rule.regex.test(clean)) {
        return {
          allowed: false,
          category: rule.category,
          reason: rule.reason,
          provider: 'local-moderation-fallback',
          fallbackUsed: true
        };
      }
    }
    return { allowed: true, category: 'clean', reason: null, provider: 'local-moderation-fallback', fallbackUsed: true };
  }

  async moderateMessage(text) {
    const local = this.moderateMessageLocally(text);
    if (!local.allowed) return local;

    const gate = this.canSpendQuota('moderation');
    if (!gate.allowed) {
      this.stats.budgetSkippedCount += 1;
      this.stats.fallbackCount += 1;
      return { ...local, fallbackReason: gate.reason };
    }

    const prompt = [
      'You are a strict live sports fan-chat moderator.',
      'Classify whether the following message is abusive, hateful, harassing, sexually explicit, threatening, or spam.',
      'Respond with ONLY compact JSON: {"allowed":true|false,"category":"clean|harassment|hate_speech|threat|spam","reason":"short explanation"}.',
      `Message: ${JSON.stringify(String(text).slice(0, 400))}`
    ].join('\n');

    try {
      const llmRes = await this.callExternalLLM(prompt, 120, 'moderation');
      if (llmRes && llmRes.text) {
        const jsonMatch = llmRes.text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          return {
            allowed: Boolean(parsed.allowed),
            category: String(parsed.category || (parsed.allowed ? 'clean' : 'abuse')),
            reason: parsed.reason ? String(parsed.reason) : null,
            provider: `gemini:${llmRes.model}`,
            fallbackUsed: false
          };
        }
      }
    } catch {
      // fallback below
    }

    this.stats.fallbackCount += 1;
    return local;
  }

  buildMatchContext(match) {
    const inn = match.innings[match.currentInnings];
    const batTeam = inn ? match.teams[inn.battingTeam].name : match.teams.teamA.name;
    const bowlTeam = inn ? match.teams[inn.bowlingTeam].name : match.teams.teamB.name;
    const batters = inn ? Object.values(inn.batters).sort((a, b) => b.runs - a.runs).slice(0, 4) : [];
    const bowlers = inn ? Object.values(inn.bowlers).sort((a, b) => b.wickets - a.wickets || a.economy - b.economy).slice(0, 4) : [];
    const recentOvers = inn ? inn.overRuns.slice(-3) : [];
    return {
      title: match.title,
      format: match.format,
      venue: match.venue,
      status: match.status,
      result: match.result,
      battingTeam: batTeam,
      bowlingTeam: bowlTeam,
      score: inn ? `${inn.runs}/${inn.wickets}` : '0/0',
      overs: inn ? inn.overs : '0.0',
      runRate: inn ? inn.runRate : 0,
      requiredRunRate: inn ? inn.requiredRunRate : null,
      target: inn ? inn.target : null,
      runsRemaining: inn ? inn.runsRemaining : null,
      ballsRemaining: inn ? inn.ballsRemaining : null,
      projectedScore: inn ? inn.projectedScore : null,
      winProbability: match.winProbability,
      topBatters: batters,
      topBowlers: bowlers,
      recentOversCount: recentOvers.length,
      recentRuns: recentOvers.reduce((acc, o) => acc + o.runs, 0),
      recentWickets: recentOvers.reduce((acc, o) => acc + o.wickets, 0),
      currentPartnership: inn ? inn.currentPartnership : null
    };
  }

  generateLocalInsight(match) {
    const ctx = this.buildMatchContext(match);
    const inn = match.innings[match.currentInnings];
    let momentum = 'Balanced';
    if (ctx.recentWickets >= 2) momentum = `${ctx.bowlingTeam} surging with wickets`;
    else if (ctx.recentOversCount > 0 && ctx.recentRuns / ctx.recentOversCount >= 10) momentum = `${ctx.battingTeam} dominating the scoring rate`;
    else if (ctx.recentOversCount > 0 && ctx.recentRuns / ctx.recentOversCount <= 5.5) momentum = `${ctx.bowlingTeam} squeezing the run flow`;

    const headline =
      match.status === 'completed'
        ? match.result || 'Match Completed'
        : ctx.target
          ? `${ctx.battingTeam} need ${ctx.runsRemaining} off ${ctx.ballsRemaining} balls`
          : `${ctx.battingTeam} on pace for ${ctx.projectedScore ?? 0} at ${ctx.runRate} RPO`;

    const keyTalkingPoints = [];
    if (ctx.topBatters[0]) {
      const tb = ctx.topBatters[0];
      keyTalkingPoints.push(`${tb.name} leads the batting chart with ${tb.runs} (${tb.balls}) at SR ${tb.strikeRate}.`);
    }
    if (ctx.topBowlers[0]) {
      const bw = ctx.topBowlers[0];
      keyTalkingPoints.push(`${bw.name} is the standout bowler with ${bw.wickets}/${bw.runs} in ${bw.overs} overs (Econ ${bw.economy}).`);
    }
    if (ctx.currentPartnership && ctx.currentPartnership.runs > 0) {
      keyTalkingPoints.push(`Active partnership: ${ctx.currentPartnership.runs} runs off ${ctx.currentPartnership.balls} balls.`);
    }

    const mvpScores = new Map();
    for (const innings of match.innings) {
      for (const b of Object.values(innings.batters)) {
        mvpScores.set(b.name, (mvpScores.get(b.name) || 0) + b.runs + b.fours + b.sixes * 2 + (b.runs >= 50 ? 8 : 0));
      }
      for (const bw of Object.values(innings.bowlers)) {
        mvpScores.set(bw.name, (mvpScores.get(bw.name) || 0) + bw.wickets * 25 + bw.maidens * 8 + bw.dots);
      }
    }
    let mvp = null;
    for (const [name, points] of mvpScores.entries()) {
      if (!mvp || points > mvp.points) mvp = { name, points };
    }

    const tacticalTip =
      match.status === 'completed'
        ? 'Review the over-by-over Manhattan chart to pinpoint the turning point.'
        : ctx.recentWickets >= 2
          ? `${ctx.battingTeam} should consolidate for 6-8 balls and target bad balls.`
          : inn && inn.runRate >= 9
            ? `${ctx.bowlingTeam} needs a change of pace or tighter hard lengths into the pitch.`
            : 'Middle-overs strike rotation will decide who owns the final flourish.';

    return {
      provider: 'krikbuzz-local-fallback',
      fallbackUsed: true,
      generatedAt: new Date().toISOString(),
      headline,
      momentum,
      winProbability: ctx.winProbability,
      mvpProjection: mvp,
      tacticalTip,
      keyTalkingPoints
    };
  }

  async getMatchInsight(match) {
    const cacheKey = `insight:${match.id}:${match.lastSeq || 0}`;
    const cached = this.getCached(cacheKey);
    if (cached) return { ...cached, cached: true };

    const base = this.generateLocalInsight(match);
    const gate = this.canSpendQuota('highlights');
    if (!gate.allowed) {
      this.stats.budgetSkippedCount += 1;
      this.stats.fallbackCount += 1;
      return { ...base, fallbackReason: gate.reason };
    }

    const ctx = this.buildMatchContext(match);
    const prompt = [
      'You are an expert cricket analyst. Provide a sharp, concise 2-sentence tactical insight.',
      `Context JSON: ${JSON.stringify(ctx)}`
    ].join('\n');

    try {
      const llmRes = await this.callExternalLLM(prompt, 160, 'highlights');
      if (llmRes && llmRes.text) {
        const result = { ...base, provider: `gemini:${llmRes.model}`, model: llmRes.model, fallbackUsed: false, tacticalTip: llmRes.text.trim() };
        this.setCached(cacheKey, result);
        return result;
      }
    } catch {
      // fallback below
    }
    this.stats.fallbackCount += 1;
    return base;
  }

  answerQuestionLocally(match, question) {
    const q = String(question || '').trim().toLowerCase();
    const ctx = this.buildMatchContext(match);
    const inn = match.innings[match.currentInnings];
    if (!inn) return 'This match has not started scoring yet.';

    if (/who.*win|probab|chance|favor|favou/.test(q)) {
      const wp = match.winProbability || { teamA: 50, teamB: 50 };
      const leader = wp.teamA >= wp.teamB ? `${match.teams.teamA.name} (${wp.teamA}%)` : `${match.teams.teamB.name} (${wp.teamB}%)`;
      return `${leader} currently hold the edge. ${ctx.target ? `Need ${ctx.runsRemaining} off ${ctx.ballsRemaining} balls at ${ctx.requiredRunRate} RPO.` : `Current run rate is ${ctx.runRate}, projecting ${ctx.projectedScore}.`}`;
    }
    if (/top.*scor|best.*bat|highest.*run|leading.*bat/.test(q)) {
      const tb = ctx.topBatters[0];
      return tb ? `${tb.name} leads the innings with ${tb.runs} off ${tb.balls} balls (${tb.fours}x4, ${tb.sixes}x6, SR ${tb.strikeRate}).` : 'No batter has opened their account yet.';
    }
    if (/best.*bowl|most.*wick|leading.*wick|econom/.test(q)) {
      const bw = ctx.topBowlers[0];
      return bw ? `${bw.name} is the pick of the bowlers with ${bw.wickets}/${bw.runs} in ${bw.overs} overs (Economy ${bw.economy}).` : 'No overs have been bowled yet.';
    }
    if (/target|need|requir|chase|rrr/.test(q)) {
      if (ctx.target === null) return `This is the first innings — no target set yet. ${ctx.battingTeam} are ${ctx.score} in ${ctx.overs} overs (projected: ${ctx.projectedScore}).`;
      return `${ctx.battingTeam} need ${ctx.runsRemaining} runs from ${ctx.ballsRemaining} balls (Required Rate: ${ctx.requiredRunRate}, Current Rate: ${ctx.runRate}) to chase ${ctx.target}.`;
    }
    if (/extra|wide|no.?ball/.test(q)) {
      const e = inn.extras;
      return `Total extras: ${e.total} (Wides: ${e.wides}, No-balls: ${e.noBalls}, Byes: ${e.byes}, Leg-byes: ${e.legByes}).`;
    }
    if (/partner/.test(q)) {
      const p = inn.currentPartnership;
      return `Current partnership: ${p.runs} runs off ${p.balls} balls (${p.batter1 || 'Striker'} & ${p.batter2 || 'Non-striker'}).`;
    }
    if (/mvp|man of the match|player of the match|potm/.test(q)) {
      const insight = this.generateLocalInsight(match);
      return insight.mvpProjection ? `Projected Player of the Match right now: ${insight.mvpProjection.name} (${insight.mvpProjection.points} impact points).` : 'Too early to project a Player of the Match.';
    }
    const insight = this.generateLocalInsight(match);
    return `${ctx.battingTeam} are ${ctx.score} (${ctx.overs} ov, CRR ${ctx.runRate}). ${insight.headline}. ${insight.keyTalkingPoints[0] || ''} ${insight.tacticalTip}`;
  }

  async ask(match, question, storedStats = null) {
    const cleanQ = String(question || '').trim();
    if (!cleanQ) throw new Error('Question cannot be empty');

    const seqKey = storedStats?.latestSeq ?? match.lastSeq ?? 0;
    const normQ = cleanQ.toLowerCase().replace(/\s+/g, ' ');
    const cacheKey = `ask:${match.id}:${seqKey}:${normQ}`;
    const cached = this.getCached(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }

    const ctx = this.buildMatchContext(match);
    const groundedStats = {
      ...ctx,
      totalDeliveriesStored: storedStats?.totalDeliveries ?? null,
      latestSeq: seqKey,
      wicketCount: storedStats?.wicketCount ?? (match.innings[match.currentInnings]?.wickets || 0),
      extrasTotal: storedStats?.extrasTotal ?? (match.innings[match.currentInnings]?.extras?.total || 0),
      boundaries: storedStats?.boundaries ?? null,
      leaderboardTop3: storedStats?.leaderboardTop3 ?? []
    };

    const citations = {
      matchId: match.id,
      score: groundedStats.score,
      overs: groundedStats.overs,
      runRate: groundedStats.runRate,
      requiredRunRate: groundedStats.requiredRunRate,
      target: groundedStats.target,
      totalDeliveriesStored: groundedStats.totalDeliveriesStored,
      latestSeq: seqKey,
      topBatter: groundedStats.topBatters[0] || null,
      topBowler: groundedStats.topBowlers[0] || null
    };

    const factsUsed = [
      `Score: ${groundedStats.battingTeam} ${groundedStats.score} (${groundedStats.overs} ov, CRR ${groundedStats.runRate})`,
      groundedStats.topBatters[0] ? `Top batter: ${groundedStats.topBatters[0].name} ${groundedStats.topBatters[0].runs}(${groundedStats.topBatters[0].balls})` : null,
      groundedStats.topBowlers[0] ? `Top bowler: ${groundedStats.topBowlers[0].name} ${groundedStats.topBowlers[0].wickets}/${groundedStats.topBowlers[0].runs}` : null,
      groundedStats.totalDeliveriesStored !== null ? `Stored deliveries: ${groundedStats.totalDeliveriesStored} (seq #${seqKey})` : null
    ].filter(Boolean);

    const gate = this.canSpendQuota('ask');
    if (gate.allowed) {
      const prompt = [
        'Answer the user question about this live cricket match concisely in 1-3 sentences.',
        'STRICT GROUNDING RULE: Use ONLY the exact numbers and facts present in the JSON below. If a stat is unavailable, say so explicitly instead of guessing.',
        `Stored Match Data: ${JSON.stringify(groundedStats)}`,
        `Question: ${cleanQ}`
      ].join('\n');
      try {
        const llmRes = await this.callExternalLLM(prompt, 220, 'ask');
        if (llmRes && llmRes.text) {
          const trimmed = llmRes.text.trim();
          const validation = this.validateNumericClaims(trimmed, match, storedStats);
          if (validation.valid) {
            const response = {
              provider: `gemini:${llmRes.model}`,
              model: llmRes.model,
              fallbackUsed: false,
              cached: false,
              grounded: true,
              numericValidation: validation,
              question: cleanQ,
              answer: trimmed,
              factsUsed,
              citations,
              answeredAt: new Date().toISOString()
            };
            this.setCached(cacheKey, response);
            return response;
          }
          this.stats.fallbackCount += 1;
          return {
            provider: 'krikbuzz-local-fallback',
            model: llmRes.model,
            fallbackUsed: true,
            fallbackReason: `Unverified numbers from LLM rejected: ${validation.unverifiedNumbers.join(', ')}`,
            cached: false,
            grounded: true,
            numericValidation: validation,
            question: cleanQ,
            answer: this.answerQuestionLocally(match, cleanQ),
            factsUsed,
            citations,
            answeredAt: new Date().toISOString()
          };
        }
      } catch {
        // fallback below
      }
    } else {
      this.stats.budgetSkippedCount += 1;
    }

    this.stats.fallbackCount += 1;
    const localAnswer = this.answerQuestionLocally(match, cleanQ);
    return {
      provider: 'krikbuzz-local-fallback',
      fallbackUsed: true,
      fallbackReason: !gate.allowed
        ? gate.reason
        : this.lastDiagnostic
          ? `${this.lastDiagnostic.status}: ${this.lastDiagnostic.reason}`
          : 'GEMINI_API_KEY not configured',
      cached: false,
      grounded: true,
      numericValidation: this.validateNumericClaims(localAnswer, match, storedStats),
      question: cleanQ,
      answer: localAnswer,
      factsUsed,
      citations,
      answeredAt: new Date().toISOString()
    };
  }

  generateLocalHighlights(match, inn) {
    if (!inn) {
      return [
        { tag: 'PREVIEW', title: 'Match Ready', detail: 'Waiting for the opening delivery to generate highlights.' },
        { tag: 'FORMAT', title: `${match.format} Contest`, detail: `${match.oversPerInnings} overs per side at ${match.venue}.` },
        { tag: 'TEAMS', title: `${match.teams.teamA.shortName} vs ${match.teams.teamB.shortName}`, detail: 'Live scoring updates push in real time over WebSocket.' }
      ];
    }
    const team = match.teams[inn.battingTeam].name;
    const topBatter = Object.values(inn.batters).sort((a, b) => b.runs - a.runs)[0];
    const topBowler = Object.values(inn.bowlers).sort((a, b) => b.wickets - a.wickets || a.economy - b.economy)[0];
    const bestOver = inn.overRuns.slice().sort((a, b) => b.runs - a.runs)[0];

    const h1 = topBatter
      ? { tag: 'BATTING', title: `${topBatter.name} anchors ${team}`, detail: `Scored ${topBatter.runs} runs off ${topBatter.balls} balls (${topBatter.fours}x4, ${topBatter.sixes}x6, SR ${topBatter.strikeRate}).` }
      : { tag: 'SCORE', title: `${team} at ${inn.runs}/${inn.wickets}`, detail: `Progressing at ${inn.runRate} runs per over after ${inn.overs} overs.` };

    const h2 = topBowler && topBowler.wickets > 0
      ? { tag: 'BOWLING', title: `${topBowler.name} strikes key breakthroughs`, detail: `Figures of ${topBowler.wickets}/${topBowler.runs} in ${topBowler.overs} overs (economy ${topBowler.economy}).` }
      : {
          tag: 'RUN RATE',
          title: inn.target !== null ? `Chase equation: ${inn.runsRemaining} off ${inn.ballsRemaining}` : `Projected total: ${inn.projectedScore ?? inn.runs}`,
          detail: inn.target !== null ? `Required rate is ${inn.requiredRunRate} against a current rate of ${inn.runRate}.` : `Extras contributed ${inn.extras.total} runs so far in ${inn.overs} overs.`
        };

    const h3 = bestOver
      ? { tag: 'MOMENTUM', title: `Biggest over: Over ${bestOver.over} (${bestOver.runs} runs)`, detail: `${bestOver.wickets} wicket${bestOver.wickets === 1 ? '' : 's'} fell in that over off ${bestOver.bowler}.` }
      : { tag: 'PARTNERSHIP', title: `Current stand: ${inn.currentPartnership.runs} (${inn.currentPartnership.balls})`, detail: `${inn.currentPartnership.batter1 || 'Striker'} and ${inn.currentPartnership.batter2 || 'non-striker'} holding the crease.` };

    return [h1, h2, h3];
  }

  async generateInningsHighlights(match, inningsIndex = null) {
    const idx =
      inningsIndex !== null && Number.isInteger(Number(inningsIndex)) && match.innings[Number(inningsIndex)]
        ? Number(inningsIndex)
        : match.currentInnings;
    const inn = match.innings[idx];
    const isFinalInnings = Boolean(inn && inn.isCompleted);
    const cacheKey = isFinalInnings
      ? `hl-done:${match.id}:${inn.number}:${inn.runs}:${inn.wickets}:${inn.legalBalls}`
      : `hl:${match.id}:${match.lastSeq || 0}:${inn ? inn.number : 1}`;

    if (isFinalInnings && this.quotaStore && typeof this.quotaStore.getAiCacheEntry === 'function') {
      const persisted = this.quotaStore.getAiCacheEntry(cacheKey);
      if (persisted) {
        this.stats.cachedResponses += 1;
        return { ...persisted, cached: true, persistedCache: true };
      }
    }
    const cached = this.getCached(cacheKey);
    if (cached) return { ...cached, cached: true };

    const localHighlights = this.generateLocalHighlights(match, inn);
    const gate = this.canSpendQuota('highlights');
    if (!inn || !gate.allowed) {
      if (!gate.allowed) this.stats.budgetSkippedCount += 1;
      this.stats.fallbackCount += 1;
      return {
        provider: 'krikbuzz-local-fallback',
        fallbackUsed: true,
        fallbackReason: gate.reason || null,
        cached: false,
        inningsNumber: inn ? inn.number : 1,
        team: inn ? match.teams[inn.battingTeam].name : match.teams.teamA.name,
        highlights: localHighlights,
        generatedAt: new Date().toISOString()
      };
    }

    const ctx = this.buildMatchContext(match);
    const prompt = [
      'Return EXACTLY 3 concise cricket innings highlights grounded strictly in the JSON stats below.',
      'Respond with ONLY a JSON array: [{"tag":"BATTING|BOWLING|MOMENTUM","title":"max 7 words","detail":"max 22 words"}, ...]',
      `Stats JSON: ${JSON.stringify(ctx)}`
    ].join('\n');

    try {
      const llmRes = await this.callExternalLLM(prompt, 320, 'highlights');
      if (llmRes && llmRes.text) {
        const matchArr = llmRes.text.match(/\[[\s\S]*\]/);
        if (matchArr) {
          const parsed = JSON.parse(matchArr[0]);
          if (Array.isArray(parsed) && parsed.length === 3) {
            const combinedText = parsed.map((h) => `${h.title} ${h.detail}`).join(' ');
            const check = this.validateNumericClaims(combinedText, match, null);
            if (check.valid) {
              const result = {
                provider: `gemini:${llmRes.model}`,
                model: llmRes.model,
                fallbackUsed: false,
                cached: false,
                numericValidation: check,
                inningsNumber: inn.number,
                team: match.teams[inn.battingTeam].name,
                highlights: parsed.map((h) => ({
                  tag: String(h.tag || 'HIGHLIGHT').toUpperCase().slice(0, 12),
                  title: String(h.title || '').slice(0, 80),
                  detail: String(h.detail || '').slice(0, 180)
                })),
                generatedAt: new Date().toISOString()
              };
              this.setCached(cacheKey, result);
              if (isFinalInnings && this.quotaStore && typeof this.quotaStore.setAiCacheEntry === 'function') {
                this.quotaStore.setAiCacheEntry(cacheKey, result);
              }
              return result;
            }
          }
        }
      }
    } catch {
      // fallback below
    }

    this.stats.fallbackCount += 1;
    return {
      provider: 'krikbuzz-local-fallback',
      fallbackUsed: true,
      cached: false,
      inningsNumber: inn.number,
      team: match.teams[inn.battingTeam].name,
      highlights: localHighlights,
      generatedAt: new Date().toISOString()
    };
  }

  /* ---- Transport with Retry-Delay Circuit Breaker ---- */
  async callSingleGeminiModel(model, prompt, maxTokens) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.geminiApiKey
        },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.4 }
        })
      });
      const rawText = await res.text();
      if (!res.ok) {
        const retryDelayMs = res.status === 429
          ? parseRetryDelayMs(res.headers?.get?.('retry-after'), rawText)
          : 0;
        let msg = rawText;
        try {
          const errJson = JSON.parse(rawText);
          msg = `${errJson?.error?.status || ''} ${errJson?.error?.message || rawText}`.trim();
        } catch {
          // raw text
        }
        const err = new Error(this.sanitizeMessage(msg));
        err.status = res.status;
        err.model = model;
        err.retryDelayMs = retryDelayMs;
        throw err;
      }
      const data = JSON.parse(rawText);
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map((p) => p.text || '').join('').trim();
      if (!text) {
        const blockReason = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason || 'empty_response';
        const err = new Error(`Empty Gemini candidate (${blockReason})`);
        err.status = 'empty';
        err.model = model;
        throw err;
      }
      return { text, model };
    } catch (err) {
      if (err.name === 'AbortError') {
        const timeoutErr = new Error(`Gemini request timed out after ${this.timeoutMs}ms`);
        timeoutErr.status = 'timeout';
        timeoutErr.model = model;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async callExternalLLM(prompt, maxTokens = 160, _priority = 'ask') {
    if (this.geminiApiKey) {
      const eligible = this.getEligibleModels();
      if (eligible.length === 0) {
        const err = new Error('All Gemini models are in cooldown or at RPM/daily limit');
        err.status = 429;
        throw err;
      }

      let lastErr = null;
      for (const model of eligible) {
        this.stats.totalRequests += 1;
        this.recordModelQuotaHit(model);
        try {
          const result = await this.callSingleGeminiModel(model, prompt, maxTokens);
          this.stats.successfulRequests += 1;
          this.recordModelSuccess(model);
          return result;
        } catch (err) {
          lastErr = err;
          this.stats.failedRequests += 1;
          if (err.status === 429) this.stats.rateLimitedCount += 1;
          this.recordModelFailure(model, err.status || 'error', err.message, err.retryDelayMs || 0);
          if (err.status === 401 || err.status === 403) {
            throw err;
          }
        }
      }
      throw lastErr || new Error('All Gemini models failed');
    }

    if (this.openaiApiKey) {
      this.stats.totalRequests += 1;
      this.recordQuotaUsage();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.openaiApiKey}`
          },
          signal: controller.signal,
          body: JSON.stringify({
            model: this.openaiModel,
            messages: [
              { role: 'system', content: 'You are a crisp, knowledgeable live cricket commentator and analyst.' },
              { role: 'user', content: prompt }
            ],
            max_tokens: maxTokens,
            temperature: 0.4
          })
        });
        if (!res.ok) {
          this.stats.failedRequests += 1;
          const err = new Error(`OpenAI HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content?.trim() || null;
        if (text) {
          this.stats.successfulRequests += 1;
          return { text, model: this.openaiModel };
        }
        this.stats.failedRequests += 1;
        return null;
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }
}

module.exports = { AIEngine, parseRetryDelayMs };
