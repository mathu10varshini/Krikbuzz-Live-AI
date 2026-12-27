'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const { MatchDatabase, createDemoMatchTemplate } = require('./database');
const { AIEngine } = require('./ai');
const { RealtimeHub, createOrLoadVapidKeys, sendWebPushNotification } = require('./realtime');
const { createApiHandler } = require('./routes');
const cricket = require('./cricket');

function loadDotEnv(envPath = path.join(__dirname, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

const COMPRESSIBLE_EXT = new Set(['.html', '.css', '.js', '.json', '.svg']);

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function serveStaticFile(req, res, publicDir, urlPath) {
  const safePath = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath);
  const resolved = path.resolve(publicDir, '.' + safePath);

  if (!resolved.startsWith(publicDir + path.sep) && resolved !== path.join(publicDir, 'index.html')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    if (!path.extname(safePath)) {
      filePath = path.join(publicDir, 'index.html');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const raw = fs.readFileSync(filePath);
  const etag = `"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  const cacheControl =
    ext === '.html' || path.basename(filePath) === 'sw.js'
      ? 'no-cache'
      : 'public, max-age=3600';

  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    ETag: etag
  };

  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (COMPRESSIBLE_EXT.has(ext) && raw.length > 512 && acceptEncoding.includes('gzip')) {
    const gzipped = zlib.gzipSync(raw);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
    res.writeHead(200, headers);
    res.end(gzipped);
    return;
  }

  res.writeHead(200, headers);
  res.end(raw);
}

function createAppServer(options = {}) {
  const publicDir = options.publicDir || path.join(__dirname, 'public');
  const dbPath =
    options.dbPath ||
    process.env.DB_PATH ||
    path.join(__dirname, 'data', 'krikbuzz.db');
  const nodeEnv = options.nodeEnv || process.env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production';

  let autoSimIntervalMs = Number(
    options.autoSimIntervalMs !== undefined
      ? options.autoSimIntervalMs
      : process.env.AUTO_SIM_INTERVAL_MS !== undefined
        ? process.env.AUTO_SIM_INTERVAL_MS
        : 2000 // Mandatory default: infinite simulation every 2 seconds on match "demo"
  );
  // Prevent automatic simulation from being disabled in production
  if (isProduction && autoSimIntervalMs <= 0) {
    autoSimIntervalMs = 2000;
  }

  let jwtSecret = options.jwtSecret || process.env.JWT_SECRET || '';
  if (!jwtSecret) {
    jwtSecret = crypto.randomBytes(48).toString('hex');
    if (require.main === module) {
      console.warn('[SECURITY] JWT_SECRET is unset; generated a cryptographically random ephemeral secret. Set JWT_SECRET in env for persistent sessions.');
    }
  }

  const config = {
    nodeEnv,
    jwtSecret,
    jwtExpiresInSeconds: Number(options.jwtExpiresInSeconds || process.env.JWT_EXPIRES_IN_SECONDS || 604800),
    corsOrigin: options.corsOrigin || process.env.CORS_ORIGIN || '*',
    rateLimitMax: Number(options.rateLimitMax || process.env.RATE_LIMIT_MAX || 1200)
  };

  const db = new MatchDatabase({ dbPath });
  db.init({ seed: options.seed !== false, aiEngine: new AIEngine({ geminiApiKey: '', openaiApiKey: '' }) });

  const hub = new RealtimeHub({
    heartbeatMs: options.heartbeatMs || 25000,
    onReplayRequest: (matchId, sinceSeq) => db.getDeliveriesSince(matchId, sinceSeq)
  });
  hub.startHeartbeat();

  const ai = options.ai || new AIEngine({
    quotaStore: db,
    getSpectatorCount: (matchId) => hub.getMatchClientCount(matchId)
  });
  if (options.seed !== false && !db.getMatch('demo')) {
    const demo = createDemoMatchTemplate(1);
    demo.cycle = 1;
    db.saveMatch(demo, { assignSeq: true });
  }
  const vapidKeys = createOrLoadVapidKeys(options.vapid || {});

  let closed = false;

  /**
   * Central delivery pipeline used by BOTH manual scoring and 2-second auto-sim:
   * 1. Records delivery & assigns persistent monotonic seq
   * 2. Saves immediately with fast non-blocking local commentary
   * 3. Scores completed over's predictions (10/3/0 pts) & broadcasts leaderboard_update
   * 4. Broadcasts ball_update immediately
   * 5. Fires non-blocking async AI commentary generation & broadcasts commentary_update
   */
  function commitDelivery(match, payload = {}) {
    const prevInn = match.innings[match.currentInnings];
    const prevLegalBalls = prevInn ? prevInn.legalBalls : 0;

    const { ball, innings } = cricket.recordBall(match, payload);
    const seq = db.nextSeq(match.id);
    ball.seq = seq;

    if (!ball.commentary) {
      ball.commentary = ai.generateLocalCommentary(match, ball, innings);
      ball.commentaryProvider = 'krikbuzz-local-fallback';
      ball.commentaryFallbackUsed = true;
    }

    db.recordDeliveryAndPersist(match, ball, innings);

    // Check if an over just completed (or innings completed mid-over) to lock & score predictions
    let scoredPredictions = [];
    const overCompletedNow =
      (ball.isLegal && innings.legalBalls > prevLegalBalls && innings.legalBalls % 6 === 0) ||
      (innings.isCompleted && innings.legalBalls % 6 !== 0);

    if (overCompletedNow) {
      const completedOverNum = Math.ceil(innings.legalBalls / 6);
      const overEntry = innings.overRuns.find((o) => o.over === completedOverNum);
      if (overEntry) {
        const matchCycle = cricket.getMatchCycle(match);
        scoredPredictions = db.scoreOverPredictions(
          match.id,
          matchCycle,
          innings.number,
          completedOverNum,
          overEntry.runs
        );
        if (scoredPredictions.length > 0) {
          hub.broadcastToMatch(match.id, 'prediction_scored', {
            matchId: match.id,
            matchCycle,
            inningsNumber: innings.number,
            overNumber: completedOverNum,
            actualRuns: overEntry.runs,
            results: scoredPredictions
          });
          const leaderboard = db.getLeaderboard(match.id);
          hub.broadcastToMatch(match.id, 'leaderboard_update', {
            matchId: match.id,
            leaderboard
          });
        }
      }
    }

    const summary = cricket.summarizeMatchForList(match);
    hub.broadcastToMatch(match.id, 'ball', {
      matchId: match.id,
      seq,
      ball,
      match,
      summary,
      replay: false
    });
    hub.broadcastAll('matches_summary', { summary });

    // Non-blocking background Web Push notifications on live wickets
    if (!closed && ball.isWicket) {
      const subs = db.getPushSubscriptions(match.id);
      if (subs.length > 0) {
        const pushPayload = {
          title: `WICKET! ${match.teams[innings.battingTeam].shortName} ${innings.runs}/${innings.wickets}`,
          body: `${ball.batter} ${ball.dismissal || 'out'}! (${innings.overs} ov) — ${match.title}`,
          matchId: match.id,
          seq,
          tag: `wicket-${match.id}-${seq}`,
          url: '/'
        };
        setImmediate(() => {
          for (const sub of subs) {
            sendWebPushNotification(sub, pushPayload, vapidKeys)
              .then((res) => {
                if (res.status === 404 || res.status === 410) {
                  db.removePushSubscription(sub.endpoint);
                }
              })
              .catch(() => {
                // Keep scoring loop isolated from push gateway errors
              });
          }
        });
      }
    }

    // Non-blocking BATCHED AI commentary enrichment (preserves quota while upgrading every delivery when capacity allows)
    if (!closed && ai && typeof ai.enqueueCommentary === 'function') {
      ai.enqueueCommentary(match, ball, innings, (update) => {
        if (closed || !update) return;
        db.updateDeliveryCommentary(update.matchId, update.seq, update.commentary, update.provider);
        hub.broadcastToMatch(update.matchId, 'commentary_update', update);
      });
    }

    return { ball, innings, match, scoredPredictions };
  }

  let autoSimTimer = null;
  function simTick() {
    if (closed) return;
    let demo = db.getMatch('demo');
    if (!demo) {
      demo = createDemoMatchTemplate(1);
      demo.cycle = 1;
      db.saveMatch(demo, { assignSeq: false });
    }

    // Infinite cycling: when completed, start a fresh demo match while preserving persistent monotonic seq!
    if (demo.status === 'completed') {
      const nextCycle = (demo.cycle || 1) + 1;
      const fresh = createDemoMatchTemplate(nextCycle);
      fresh.cycle = nextCycle;
      fresh.lastSeq = db.getLastSeq('demo');
      db.saveMatch(fresh, { assignSeq: false });
      const summary = cricket.summarizeMatchForList(fresh);
      hub.broadcastToMatch('demo', 'match_reset', {
        matchId: 'demo',
        cycle: nextCycle,
        seq: fresh.lastSeq,
        match: fresh,
        summary
      });
      hub.broadcastAll('matches_summary', { summary });
      return;
    }

    const activeInn = demo.innings[demo.currentInnings];
    if (activeInn && activeInn.isCompleted && demo.status === 'innings_break') {
      cricket.startNextInnings(demo);
      db.saveMatch(demo, { assignSeq: false });
      hub.broadcastToMatch('demo', 'innings_started', {
        matchId: 'demo',
        inningsNumber: demo.innings[demo.currentInnings].number,
        seq: db.getLastSeq('demo'),
        match: demo,
        summary: cricket.summarizeMatchForList(demo)
      });
      return;
    }

    const payload = cricket.simulateDeliveryPayload(demo);
    if (!payload) return;
    commitDelivery(demo, payload);
  }

  const simControl = {
    isRunning: () => Boolean(autoSimTimer),
    getIntervalMs: () => autoSimIntervalMs,
    start: () => {
      if (autoSimTimer || autoSimIntervalMs < 250) return;
      autoSimTimer = setInterval(simTick, autoSimIntervalMs);
      if (autoSimTimer.unref) autoSimTimer.unref();
    },
    stop: () => {
      if (autoSimTimer) {
        clearInterval(autoSimTimer);
        autoSimTimer = null;
      }
    },
    tickOnce: simTick
  };

  if (autoSimIntervalMs >= 250) {
    simControl.start();
  }

  const metrics = { requestsServed: 0 };
  const handleApi = createApiHandler({
    db,
    ai,
    hub,
    config,
    metrics,
    commitDelivery,
    simControl,
    vapidKeys
  });

  const server = http.createServer(async (req, res) => {
    metrics.requestsServed += 1;
    applySecurityHeaders(res);

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Malformed URL' }));
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    serveStaticFile(req, res, publicDir, url.pathname);
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/ws', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname === '/ws') {
        hub.handleUpgrade(req, socket, head);
      } else {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
      }
    } catch {
      socket.destroy();
    }
  });

  function close() {
    closed = true;
    simControl.stop();
    if (ai && typeof ai.stop === 'function') ai.stop();
    hub.stop();
    db.close();
    return new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  }

  return { server, db, ai, hub, simControl, commitDelivery, close };
}

if (require.main === module) {
  loadDotEnv();
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const app = createAppServer();

  app.server.listen(port, host, () => {
    console.log(`Krikbuzz-Live running at http://${host}:${port}`);
    console.log(`  Database : ${app.db.backend} (${app.db.dbPath})`);
    console.log(`  AI Engine: ${app.ai.getProviderName()} (fallback=${!app.ai.isGeminiConfigured()})`);
    console.log(`  Demo Sim : ${app.simControl.isRunning() ? `active every ${app.simControl.getIntervalMs()}ms` : 'paused'}`);
    console.log(`  Realtime : WebSocket (/ws?matchId=demo&since=0) + SSE (/api/stream)`);
  });

  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { createAppServer, loadDotEnv };
