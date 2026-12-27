'use strict';

const crypto = require('node:crypto');
const cricket = require('./cricket');
const { verifyPassword } = require('./database');

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  let padded = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (padded.length % 4 !== 0) padded += '=';
  return Buffer.from(padded, 'base64');
}

function signJwt(payload, secret, expiresInSeconds = 604800) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(
    JSON.stringify({
      ...payload,
      iat: now,
      exp: now + expiresInSeconds
    })
  );
  const signingInput = `${header}.${body}`;
  const sig = crypto.createHmac('sha256', secret).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const signingInput = `${header}.${body}`;
  const expected = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(signingInput).digest()
  );
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(base64UrlDecode(body).toString('utf8'));
    if (payload.exp && Math.floor(Date.now() / 1000) >= payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) return resolve({});
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function slugify(input) {
  return String(input || 'match')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

class RateLimiter {
  constructor(maxRequests = 240, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  allow(key) {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    let timestamps = this.hits.get(key);
    if (!timestamps) {
      timestamps = [];
      this.hits.set(key, timestamps);
    }
    while (timestamps.length > 0 && timestamps[0] <= windowStart) {
      timestamps.shift();
    }
    if (timestamps.length >= this.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    timestamps.push(now);
    if (this.hits.size > 5000) {
      for (const [k, arr] of this.hits.entries()) {
        if (!arr.length || arr[arr.length - 1] <= windowStart) this.hits.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }
}

function createApiHandler({
  db,
  ai,
  hub,
  config = {},
  metrics = {},
  commitDelivery,
  simControl = null,
  vapidKeys = null
}) {
  const jwtSecret = config.jwtSecret;
  if (!jwtSecret) {
    throw new Error('JWT secret must be supplied via config.jwtSecret or process.env.JWT_SECRET');
  }
  const jwtExpiresIn = Number(config.jwtExpiresInSeconds || process.env.JWT_EXPIRES_IN_SECONDS || 604800);
  const corsOrigin = config.corsOrigin || '*';
  const isProduction = (config.nodeEnv || process.env.NODE_ENV) === 'production';

  const globalLimiter = new RateLimiter(config.rateLimitMax || 1200, 60_000);
  // Mandatory rule: 5 chat messages per 10 seconds per user (6th -> HTTP 429)
  const chatLimiter = new RateLimiter(5, 10_000);

  function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Key'
    );
  }

  function extractAuthUser(req) {
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) {
      const token = auth.slice(7).trim();
      const claims = verifyJwt(token, jwtSecret);
      if (claims && claims.sub) {
        return {
          id: claims.sub,
          username: claims.username,
          email: claims.email,
          role: claims.role
        };
      }
    }
    return null;
  }

  function requireAdmin(req, res) {
    const user = extractAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: 'Admin authentication required (Bearer JWT)' });
      return null;
    }
    if (user.role !== 'admin') {
      sendJson(res, 403, { error: 'Forbidden: admin role required' });
      return null;
    }
    return user;
  }

  function requireAuth(req, res) {
    const user = extractAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: 'Authentication required (Bearer JWT)' });
      return null;
    }
    return user;
  }

  function broadcastMatchUpdate(match, event = 'match_update', extra = {}) {
    const summary = cricket.summarizeMatchForList(match);
    hub.broadcastToMatch(match.id, event, {
      matchId: match.id,
      seq: match.lastSeq || db.getLastSeq(match.id),
      match,
      summary,
      ...extra
    });
    hub.broadcastAll('matches_summary', { summary });
  }

  return async function handleApi(req, res, url) {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return true;
    }

    const pathname = url.pathname;
    if (!pathname.startsWith('/api/')) return false;

    const ip =
      req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'unknown';
    const rl = globalLimiter.allow(ip);
    if (!rl.allowed) {
      sendJson(res, 429, { error: 'Too many requests. Please slow down.' }, { 'Retry-After': String(rl.retryAfterSec) });
      return true;
    }

    try {
      // GET /api/stream (SSE)
      if (req.method === 'GET' && pathname === '/api/stream') {
        const matchId = url.searchParams.get('matchId') || null;
        hub.handleSSE(req, res, matchId);
        return true;
      }

      // GET /api/health (exact required contract: {"status":"ok"})
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { status: 'ok' });
        return true;
      }

      // GET /api/metrics (diagnostics moved here so /api/health stays exact)
      if (req.method === 'GET' && pathname === '/api/metrics') {
        const mem = process.memoryUsage();
        sendJson(res, 200, {
          uptimeSeconds: Math.floor(process.uptime()),
          requestsServed: metrics.requestsServed || 0,
          autoSimRunning: simControl ? simControl.isRunning() : false,
          autoSimIntervalMs: simControl ? simControl.getIntervalMs() : 0,
          demoLatestSeq: db.getLastSeq('demo'),
          memoryMB: {
            rss: Number((mem.rss / 1048576).toFixed(2)),
            heapUsed: Number((mem.heapUsed / 1048576).toFixed(2)),
            heapTotal: Number((mem.heapTotal / 1048576).toFixed(2))
          },
          realtime: hub.getStats(),
          database: db.getStats(),
          aiProvider: ai.getProviderName(),
          geminiConfigured: ai.isGeminiConfigured(),
          aiStats: typeof ai.getDiagnostics === 'function' ? ai.getDiagnostics() : null,
          aiDiagnostics: typeof ai.getDiagnostics === 'function' ? ai.getDiagnostics() : null
        });
        return true;
      }

      /* ---- Auth Endpoints ---- */
      // POST /api/auth/signup — ALWAYS creates "fan" role (public admin signup is impossible)
      if (req.method === 'POST' && pathname === '/api/auth/signup') {
        const body = await readJsonBody(req);
        const displayName = String(body.name || body.username || '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        if (!displayName || displayName.length < 2) {
          sendJson(res, 400, { error: 'name must be at least 2 characters' });
          return true;
        }
        if (!email || !email.includes('@')) {
          sendJson(res, 400, { error: 'Valid email is required' });
          return true;
        }
        if (password.length < 6) {
          sendJson(res, 400, { error: 'password must be at least 6 characters' });
          return true;
        }

        // Security enforcement: ignore any client-supplied role/privilege fields
        const user = db.createUser({
          username: displayName,
          email,
          password,
          role: 'fan'
        });
        const token = signJwt(
          { sub: user.id, username: user.username, name: user.name, email: user.email, role: 'fan' },
          jwtSecret,
          jwtExpiresIn
        );
        sendJson(res, 201, { token, user });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const identifier = String(body.email || body.username || '').trim();
        const password = String(body.password || '');
        if (!identifier || !password) {
          sendJson(res, 400, { error: 'email and password are required' });
          return true;
        }
        const userRecord = identifier.includes('@')
          ? db.getUserByEmail(identifier)
          : db.getUserByUsername(identifier);
        if (!userRecord || !verifyPassword(password, userRecord.password_hash)) {
          sendJson(res, 401, { error: 'Invalid credentials' });
          return true;
        }
        const user = {
          id: userRecord.id,
          name: userRecord.username,
          username: userRecord.username,
          email: userRecord.email,
          role: userRecord.role,
          createdAt: userRecord.created_at
        };
        const token = signJwt(
          { sub: user.id, username: user.username, name: user.name, email: user.email, role: user.role },
          jwtSecret,
          jwtExpiresIn
        );
        sendJson(res, 200, { token, user });
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const user = requireAuth(req, res);
        if (!user) return true;
        sendJson(res, 200, { user });
        return true;
      }

      /* ---- Global Leaderboard ---- */
      if (req.method === 'GET' && pathname === '/api/leaderboard') {
        const limit = Number(url.searchParams.get('limit') || 25);
        sendJson(res, 200, { leaderboard: db.getLeaderboard(null, limit) });
        return true;
      }

      /* ---- Background Web Push Endpoints ---- */
      if (req.method === 'GET' && pathname === '/api/push/public-key') {
        sendJson(res, 200, {
          publicKey: vapidKeys ? vapidKeys.publicKey : '',
          configured: vapidKeys ? vapidKeys.configured : false,
          ephemeral: vapidKeys ? vapidKeys.ephemeral : true
        });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/push/subscribe') {
        const body = await readJsonBody(req);
        const sub = body.subscription || body;
        if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
          sendJson(res, 400, { error: 'Valid PushSubscription (endpoint, keys.p256dh, keys.auth) is required' });
          return true;
        }
        const user = extractAuthUser(req);
        const saved = db.savePushSubscription({
          endpoint: sub.endpoint,
          keys: sub.keys,
          matchId: body.matchId || null,
          userId: user ? user.id : null
        });
        sendJson(res, 201, { subscribed: true, subscription: saved });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/push/unsubscribe') {
        const body = await readJsonBody(req);
        if (!body.endpoint) {
          sendJson(res, 400, { error: 'endpoint is required' });
          return true;
        }
        const removed = db.removePushSubscription(body.endpoint);
        sendJson(res, 200, { unsubscribed: removed });
        return true;
      }

      /* ---- Matches List & Create ---- */
      if (req.method === 'GET' && pathname === '/api/matches') {
        const status = url.searchParams.get('status') || null;
        const format = url.searchParams.get('format') || null;
        const matches = db
          .listMatches({ status, format })
          .map((m) => ({
            ...cricket.summarizeMatchForList(m),
            lastSeq: m.lastSeq || db.getLastSeq(m.id)
          }));
        sendJson(res, 200, { matches, count: matches.length });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/matches') {
        if (!requireAdmin(req, res)) return true;
        const body = await readJsonBody(req);
        if (!body.teamA?.name || !body.teamB?.name) {
          sendJson(res, 400, { error: 'teamA.name and teamB.name are required' });
          return true;
        }
        const id =
          body.id && /^[a-z0-9-]+$/i.test(body.id)
            ? slugify(body.id)
            : `${slugify(body.teamA.shortName || body.teamA.name)}-${slugify(body.teamB.shortName || body.teamB.name)}-${Date.now().toString(36)}`;

        if (db.getMatch(id)) {
          sendJson(res, 409, { error: `Match with id "${id}" already exists` });
          return true;
        }

        const match = cricket.createMatch({ ...body, id });
        db.saveMatch(match);
        broadcastMatchUpdate(match, 'match_created');
        sendJson(res, 201, { match, summary: cricket.summarizeMatchForList(match) });
        return true;
      }

      /* ---- Match-scoped Routes: /api/matches/:id[/...] ---- */
      const matchRoute = pathname.match(/^\/api\/matches\/([^/]+)(?:\/(.+))?$/);
      if (!matchRoute) {
        sendJson(res, 404, { error: 'API endpoint not found' });
        return true;
      }

      const matchId = decodeURIComponent(matchRoute[1]);
      const subPath = matchRoute[2] || '';

      // GET /api/matches/:id
      if (req.method === 'GET' && subPath === '') {
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        match.lastSeq = db.getLastSeq(matchId);
        sendJson(res, 200, { match });
        return true;
      }

      // PATCH /api/matches/:id (admin)
      if (req.method === 'PATCH' && subPath === '') {
        if (!requireAdmin(req, res)) return true;
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const body = await readJsonBody(req);
        if (typeof body.title === 'string' && body.title.trim()) match.title = body.title.trim();
        if (typeof body.venue === 'string' && body.venue.trim()) match.venue = body.venue.trim();
        if (typeof body.series === 'string' && body.series.trim()) match.series = body.series.trim();
        if (
          typeof body.status === 'string' &&
          ['upcoming', 'live', 'innings_break', 'completed'].includes(body.status)
        ) {
          match.status = body.status;
        }
        db.saveMatch(match);
        broadcastMatchUpdate(match, 'match_update');
        sendJson(res, 200, { match });
        return true;
      }

      // DELETE /api/matches/:id (admin)
      if (req.method === 'DELETE' && subPath === '') {
        if (!requireAdmin(req, res)) return true;
        if (matchId === 'demo') {
          sendJson(res, 400, { error: 'Cannot delete the protected "demo" match' });
          return true;
        }
        const removed = db.deleteMatch(matchId);
        if (!removed) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        hub.broadcastAll('match_deleted', { matchId });
        sendJson(res, 200, { deleted: true, matchId });
        return true;
      }

      // GET /api/matches/:id/scorecard
      if (req.method === 'GET' && subPath === 'scorecard') {
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        sendJson(res, 200, {
          ...cricket.getScorecard(match),
          lastSeq: db.getLastSeq(matchId),
          cachedAt: new Date().toISOString()
        });
        return true;
      }

      // GET /api/matches/:id/chart
      if (req.method === 'GET' && subPath === 'chart') {
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        sendJson(res, 200, cricket.getChartData(match));
        return true;
      }

      // GET /api/matches/:id/commentary
      if (req.method === 'GET' && subPath === 'commentary') {
        if (!db.getMatch(matchId)) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const inningsParam = url.searchParams.get('innings');
        const limit = Number(url.searchParams.get('limit') || 40);
        const offset = Number(url.searchParams.get('offset') || 0);
        sendJson(
          res,
          200,
          db.getCommentary(matchId, {
            innings: inningsParam ? Number(inningsParam) : null,
            limit,
            offset
          })
        );
        return true;
      }

      // GET /api/matches/:id/balls?since=<seq> (exact contract: {"balls":[...]})
      // Also aliased at /api/matches/:id/deliveries?since=<seq>
      if (req.method === 'GET' && (subPath === 'balls' || subPath === 'deliveries')) {
        if (!db.getMatch(matchId)) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const since = Number(url.searchParams.get('since') || 0);
        const balls = db.getDeliveriesSince(matchId, since);
        sendJson(res, 200, { balls });
        return true;
      }

      /* ---- Predictions & Leaderboard ---- */
      if (req.method === 'GET' && subPath === 'predictions') {
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const inn = match.innings[match.currentInnings];
        const matchCycle = cricket.getMatchCycle(match);
        const nextOpenOver = cricket.getNextPredictableOver(match);
        const isNextOverLocked =
          nextOpenOver === null || cricket.isOverLocked(match, nextOpenOver);
        const user = extractAuthUser(req);
        const currentCyclePreds = db.getPredictions(matchId, {
          matchCycle,
          inningsNumber: inn ? inn.number : 1
        });
        const allUserPreds = user ? db.getPredictions(matchId, { userId: user.id }) : [];
        sendJson(res, 200, {
          matchId,
          matchCycle,
          inningsNumber: inn ? inn.number : 1,
          nextOpenOver,
          isNextOverLocked,
          buckets: cricket.PREDICTION_BUCKETS,
          scoring: { exact: 10, adjacent: 3, miss: 0 },
          distribution:
            inn && nextOpenOver !== null
              ? db.getPredictionDistribution(matchId, matchCycle, inn.number, nextOpenOver)
              : { '0-5': 0, '6-10': 0, '11+': 0, total: 0 },
          myPredictions: allUserPreds,
          recentScored: currentCyclePreds.filter((p) => p.status === 'scored').slice(0, 20)
        });
        return true;
      }

      if (req.method === 'POST' && subPath === 'predictions') {
        const user = requireAuth(req, res);
        if (!user) return true;
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const inn = match.innings[match.currentInnings];
        if (!inn || match.status === 'completed' || match.status === 'innings_break' || inn.isCompleted) {
          sendJson(res, 409, { error: 'Match is not accepting predictions right now' });
          return true;
        }

        const body = await readJsonBody(req);
        const bucket = String(body.bucket || '').trim();
        if (!cricket.PREDICTION_BUCKETS.includes(bucket)) {
          sendJson(res, 400, {
            error: `Invalid bucket "${bucket}". Must be one of: ${cricket.PREDICTION_BUCKETS.join(', ')}`
          });
          return true;
        }

        const matchCycle = cricket.getMatchCycle(match);
        const inningsNumber =
          body.innings !== undefined && body.innings !== null
            ? Number(body.innings)
            : body.inningsNumber !== undefined && body.inningsNumber !== null
              ? Number(body.inningsNumber)
              : inn.number;

        const nextOpenOver = cricket.getNextPredictableOver(match);
        const overNumber =
          body.over !== undefined && body.over !== null
            ? Number(body.over)
            : body.overNumber !== undefined && body.overNumber !== null
              ? Number(body.overNumber)
              : nextOpenOver;

        const targetInningsObj = match.innings.find((x) => x.number === inningsNumber);
        const locked =
          !Number.isInteger(inningsNumber) ||
          inningsNumber < inn.number ||
          (targetInningsObj && targetInningsObj.isCompleted) ||
          !Number.isInteger(overNumber) ||
          overNumber < 1 ||
          overNumber > match.oversPerInnings ||
          (inningsNumber === inn.number && cricket.isOverLocked(match, overNumber));

        if (locked) {
          sendJson(res, 409, {
            error: `Predictions for innings ${inningsNumber}, over ${overNumber} are locked`,
            nextOpenOver
          });
          return true;
        }

        const prediction = db.createPrediction({
          matchId,
          matchCycle,
          inningsNumber,
          overNumber,
          userId: user.id,
          username: user.username,
          bucket
        });
        const distribution = db.getPredictionDistribution(
          matchId,
          matchCycle,
          inningsNumber,
          overNumber
        );
        hub.broadcastToMatch(matchId, 'prediction_update', {
          matchId,
          matchCycle,
          inningsNumber,
          overNumber,
          distribution
        });
        sendJson(res, 201, { prediction, distribution });
        return true;
      }

      if (req.method === 'GET' && subPath === 'leaderboard') {
        const limit = Number(url.searchParams.get('limit') || 25);
        sendJson(res, 200, {
          matchId,
          leaderboard: db.getLeaderboard(matchId, limit)
        });
        return true;
      }

      /* ---- Real-Time Fan Chat (5 msg / 10s + Gemini Moderation 422) ---- */
      if (req.method === 'GET' && subPath === 'chat') {
        if (!db.getMatch(matchId)) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const limit = Number(url.searchParams.get('limit') || 50);
        sendJson(res, 200, { matchId, messages: db.getChatMessages(matchId, limit) });
        return true;
      }

      if (req.method === 'POST' && subPath === 'chat') {
        const user = requireAuth(req, res);
        if (!user) return true;
        if (!db.getMatch(matchId)) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }

        // Enforce 5 messages per 10 seconds per user
        const chatRl = chatLimiter.allow(`${user.id}`);
        if (!chatRl.allowed) {
          sendJson(
            res,
            429,
            { error: 'Rate limit exceeded: maximum 5 messages per 10 seconds per user' },
            { 'Retry-After': String(chatRl.retryAfterSec) }
          );
          return true;
        }

        const body = await readJsonBody(req);
        const text = String(body.text !== undefined ? body.text : body.message || '').trim();
        if (!text) {
          sendJson(res, 400, { error: 'text cannot be empty' });
          return true;
        }

        // Gemini AI moderation (with local abuse fallback) -> HTTP 422 on violation
        const moderation = await ai.moderateMessage(text);
        if (!moderation.allowed) {
          sendJson(res, 422, {
            error: 'Message rejected by moderation',
            moderation
          });
          return true;
        }

        const saved = db.saveChatMessage({
          matchId,
          userId: user.id,
          username: user.username,
          role: user.role,
          message: text,
          moderationProvider: moderation.provider
        });
        hub.broadcastToMatch(matchId, 'chat_message', saved);
        sendJson(res, 201, { message: saved, moderation });
        return true;
      }

      /* ---- AI Insight, 3 Innings Highlights & Grounded Ask the Match ---- */
      if (req.method === 'GET' && subPath === 'highlights') {
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const innParam = url.searchParams.get('innings');
        const idx = innParam !== null ? Math.max(0, Number(innParam) - 1) : null;
        const result = await ai.generateInningsHighlights(match, idx);
        sendJson(res, 200, result);
        return true;
      }

      if (req.method === 'GET' && subPath === 'ai/insight') {
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const insight = await ai.getMatchInsight(match);
        const hl = await ai.generateInningsHighlights(match);
        sendJson(res, 200, { ...insight, highlights: hl.highlights, fallbackUsed: !ai.isGeminiConfigured() });
        return true;
      }

      // POST /api/matches/:id/ask (canonical contract) + /ai/ask alias
      if (req.method === 'POST' && (subPath === 'ask' || subPath === 'ai/ask')) {
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const body = await readJsonBody(req);
        if (!body.question || !String(body.question).trim()) {
          sendJson(res, 400, { error: 'question is required' });
          return true;
        }
        const storedStats = db.getStoredMatchStats(matchId);
        const answer = await ai.ask(match, body.question, storedStats);
        sendJson(res, 200, answer);
        return true;
      }

      /* ---- Admin Scoring & Simulation Endpoints ---- */
      if (req.method === 'POST' && subPath === 'ball') {
        if (!requireAdmin(req, res)) return true;
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const body = await readJsonBody(req);
        const result = commitDelivery(match, body);
        sendJson(res, 200, {
          ball: result.ball,
          seq: result.ball.seq,
          scoredPredictions: result.scoredPredictions,
          match: result.match
        });
        return true;
      }

      if (req.method === 'POST' && subPath === 'undo') {
        if (!requireAdmin(req, res)) return true;
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const { removed } = cricket.undoLastBall(match);
        if (removed && Number.isInteger(removed.seq)) {
          db.deleteDeliveryBySeq(matchId, removed.seq);
        }
        db.saveMatch(match, { assignSeq: false });
        broadcastMatchUpdate(match, 'ball_undone', { removed });
        sendJson(res, 200, { removed, match });
        return true;
      }

      if (req.method === 'POST' && subPath === 'swap-strike') {
        if (!requireAdmin(req, res)) return true;
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        cricket.swapStrike(match);
        db.saveMatch(match, { assignSeq: false });
        broadcastMatchUpdate(match, 'strike_swapped');
        sendJson(res, 200, { match });
        return true;
      }

      if (req.method === 'POST' && subPath === 'new-innings') {
        if (!requireAdmin(req, res)) return true;
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const body = await readJsonBody(req);
        const { innings } = cricket.startNextInnings(match, body);
        db.saveMatch(match, { assignSeq: false });
        broadcastMatchUpdate(match, 'innings_started', { inningsNumber: innings.number });
        sendJson(res, 200, { match });
        return true;
      }

      // Admin-only simulation endpoint
      if (req.method === 'POST' && subPath === 'simulate') {
        if (!requireAdmin(req, res)) return true;
        const match = db.getMatch(matchId);
        if (!match) {
          sendJson(res, 404, { error: 'Match not found' });
          return true;
        }
        const body = await readJsonBody(req);
        const count = Math.max(1, Math.min(30, Number(body.balls) || 1));
        const recordedBalls = [];
        let latestMatch = match;

        for (let i = 0; i < count; i += 1) {
          const activeInn = latestMatch.innings[latestMatch.currentInnings];
          if (latestMatch.status === 'completed') break;
          if (activeInn && activeInn.isCompleted) {
            if (latestMatch.status === 'innings_break') {
              cricket.startNextInnings(latestMatch);
            } else {
              break;
            }
          }
          const payload = cricket.simulateDeliveryPayload(latestMatch);
          if (!payload) break;
          const resObj = commitDelivery(latestMatch, payload);
          recordedBalls.push(resObj.ball);
          latestMatch = resObj.match;
        }

        sendJson(res, 200, {
          simulated: recordedBalls.length,
          balls: recordedBalls,
          match: latestMatch
        });
        return true;
      }

      // Admin-only toggle for infinite demo auto-simulation (cannot be permanently disabled in production)
      if (req.method === 'POST' && subPath === 'sim/toggle') {
        if (!requireAdmin(req, res)) return true;
        if (!simControl) {
          sendJson(res, 400, { error: 'Auto-simulation controller unavailable' });
          return true;
        }
        const body = await readJsonBody(req);
        const running =
          body.running !== undefined ? Boolean(body.running) : !simControl.isRunning();
        if (!running && isProduction && matchId === 'demo') {
          sendJson(res, 409, {
            error: 'Demo auto-simulation cannot be disabled in production',
            running: simControl.isRunning(),
            intervalMs: simControl.getIntervalMs()
          });
          return true;
        }
        if (running) simControl.start();
        else simControl.stop();
        sendJson(res, 200, {
          running: simControl.isRunning(),
          intervalMs: simControl.getIntervalMs()
        });
        return true;
      }

      sendJson(res, 404, { error: 'API endpoint not found' });
      return true;
    } catch (err) {
      const code =
        err.statusCode ||
        (/already|completed|required|empty|no deliveries|maximum|locked/i.test(err.message) ? 400 : 500);
      sendJson(res, code, { error: err.message || 'Internal server error' });
      return true;
    }
  };
}

module.exports = { createApiHandler, RateLimiter, signJwt, verifyJwt };
