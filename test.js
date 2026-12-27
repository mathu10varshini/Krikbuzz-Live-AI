'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const cricket = require('./cricket');
const { AIEngine } = require('./ai');
const { decodeWsFrames } = require('./realtime');
const { createAppServer } = require('./server');
const { runWebSocketLoadTest } = require('./loadtest');

function makeTempDbPath(label) {
  return path.join(os.tmpdir(), `krikbuzz-final-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

function cleanupDb(dbPath) {
  for (const suffix of ['', '-wal', '-shm', '.json']) {
    const file = suffix === '.json' ? dbPath.replace(/\.db$/i, '.json') : dbPath + suffix;
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

function openWs(port, urlPath) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13'
      }
    });
    req.on('upgrade', (_res, socket, head) => {
      let buf = head ? Buffer.from(head) : Buffer.alloc(0);
      const parse = (chunk) => {
        if (chunk) buf = Buffer.concat([buf, chunk]);
        const out = decodeWsFrames(buf);
        buf = out.remaining;
        for (const msg of out.messages) {
          if (msg.opcode === 0x1) events.push(JSON.parse(msg.payload.toString('utf8')));
        }
      };
      if (buf.length) parse(null);
      socket.on('data', parse);
      resolve({ socket, events });
    });
    req.on('error', reject);
    req.end();
  });
}

test('1. Exact API contracts (health, signup/login, demo, balls?since, WS type="ball", predictions, leaderboard, chat, ask, simulate)', async () => {
  const prevAdminEmail = process.env.ADMIN_EMAIL;
  const prevAdminPass = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_EMAIL = 'ops-admin@example.com';
  process.env.ADMIN_PASSWORD = 'StrongTestAdminPassword!99';

  const dbPath = makeTempDbPath('contracts');
  const app = createAppServer({ dbPath, autoSimIntervalMs: 0, jwtSecret: 'contract-test-secret-0123456789' });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. GET /api/health -> exact {"status":"ok"}
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok' });

    // 2. POST /api/auth/signup -> ALWAYS fan, even if role:"admin" supplied!
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'fan@example.com',
        password: 'SecurePass123!',
        name: 'Fan',
        role: 'admin'
      })
    });
    assert.equal(signupRes.status, 201);
    const signupData = await signupRes.json();
    assert.ok(signupData.token);
    assert.equal(signupData.user.role, 'fan', 'Public signup must NEVER grant admin role');
    assert.equal(signupData.user.email, 'fan@example.com');
    const fanToken = signupData.token;

    // Verify insecure legacy admin@krikbuzz.live / admin123 cannot log in
    const legacyLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'admin123' })
    });
    assert.equal(legacyLogin.status, 401);

    // 3. POST /api/auth/login -> fan & env-provisioned admin
    const fanLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'fan@example.com', password: 'SecurePass123!' })
    });
    assert.equal(fanLogin.status, 200);
    assert.ok((await fanLogin.json()).token);

    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ops-admin@example.com', password: 'StrongTestAdminPassword!99' })
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = (await adminLogin.json()).token;

    // 4. GET /api/matches contains always-live "demo"
    const matchesRes = await fetch(`${baseUrl}/api/matches`);
    assert.equal(matchesRes.status, 200);
    const { matches } = await matchesRes.json();
    const demo = matches.find((m) => m.id === 'demo');
    assert.ok(demo, 'Expected match ID "demo" in GET /api/matches');
    const startSeq = demo.lastSeq;

    // 11. POST /api/matches/:id/simulate -> 401 / 403 / 200
    assert.equal((await fetch(`${baseUrl}/api/matches/demo/simulate`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
        body: JSON.stringify({ balls: 1 })
      })).status,
      403
    );

    // 6. WebSocket /ws?matchId=demo&since=<startSeq> -> exact type:"ball", increasing seq, ZERO duplicates
    const ws = await openWs(port, `/ws?matchId=demo&since=${startSeq}`);
    const simRes = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ balls: 3 })
    });
    assert.equal(simRes.status, 200);
    await new Promise((r) => setTimeout(r, 150));

    const ballMsgs = ws.events.filter((e) => e.type === 'ball');
    assert.equal(ballMsgs.length, 3, 'Expected exactly 3 ball frames with zero duplicates');
    assert.deepEqual(
      ballMsgs.map((e) => e.seq),
      [startSeq + 1, startSeq + 2, startSeq + 3]
    );
    ws.socket.destroy();

    // 5. GET /api/matches/:id/balls?since=<startSeq> -> {"balls":[...]} ascending
    const ballsRes = await fetch(`${baseUrl}/api/matches/demo/balls?since=${startSeq}`);
    assert.equal(ballsRes.status, 200);
    const ballsBody = await ballsRes.json();
    assert.ok(Array.isArray(ballsBody.balls));
    assert.deepEqual(
      ballsBody.balls.map((b) => b.seq),
      [startSeq + 1, startSeq + 2, startSeq + 3]
    );

    // 7. POST /api/matches/:id/predictions -> {"innings":1,"over":...,"bucket":"6-10"}
    const predGet = await (await fetch(`${baseUrl}/api/matches/demo/predictions`)).json();
    const predRes = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: predGet.nextOpenOver, bucket: '6-10' })
    });
    assert.equal(predRes.status, 201);

    // 8. GET /api/matches/:id/leaderboard
    const lbRes = await fetch(`${baseUrl}/api/matches/demo/leaderboard`);
    assert.equal(lbRes.status, 200);
    assert.ok(Array.isArray((await lbRes.json()).leaderboard));

    // 9. POST /api/matches/:id/chat -> {"text":"..."} + 422 abuse + 429 on 6th in 10s
    const chatUser = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'chatter@example.com', password: 'SecurePass123!', name: 'Chatter' })
    });
    const chatToken = (await chatUser.json()).token;

    const sendChat = (text) =>
      fetch(`${baseUrl}/api/matches/demo/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${chatToken}` },
        body: JSON.stringify({ text })
      });

    // First 5 messages succeed (201) -> 6th returns 429!
    for (let i = 1; i <= 5; i += 1) {
      const r = await sendChat(`Excellent batting #${i}!`);
      assert.equal(r.status, 201, `Message #${i} should succeed`);
    }
    const sixth = await sendChat('One more message too fast!');
    assert.equal(sixth.status, 429, '6th message within 10s must return HTTP 429');

    // Separate user checks abuse -> HTTP 422
    const abuseRes = await fetch(`${baseUrl}/api/matches/demo/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'fuck you loser' })
    });
    assert.equal(abuseRes.status, 422, 'Abusive message must return HTTP 422');

    // 10. POST /api/matches/:id/ask -> {"answer":"..."} + fallback reporting
    const askRes = await fetch(`${baseUrl}/api/matches/demo/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Who is the top scorer?' })
    });
    assert.equal(askRes.status, 200);
    const askBody = await askRes.json();
    assert.equal(typeof askBody.answer, 'string');
    assert.equal(askBody.grounded, true);
    assert.equal(askBody.fallbackUsed, true); // no GEMINI_API_KEY in test sandbox
  } finally {
    await app.close();
    cleanupDb(dbPath);
    if (prevAdminEmail === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = prevAdminEmail;
    if (prevAdminPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPass;
  }
});

test('2. AI numeric validation catches hallucinated numbers & reports fallbackUsed', () => {
  const ai = new AIEngine({ geminiApiKey: '' });
  const m = cricket.createMatch({
    id: 'ai-val',
    format: 'T20',
    teamA: { name: 'India', shortName: 'IND', players: ['Rohit', 'Virat', 'Surya'] },
    teamB: { name: 'Australia', shortName: 'AUS', players: ['Starc', 'Cummins', 'Head'] }
  });
  cricket.recordBall(m, { runs: 4 });
  const stats = { totalDeliveries: 1, latestSeq: 1, wicketCount: 0, extrasTotal: 0, boundaries: { fours: 1, sixes: 0 }, leaderboardTop3: [] };
  assert.equal(ai.validateNumericClaims('India are 4/0 in 0.1 overs.', m, stats).valid, true);
  assert.equal(ai.validateNumericClaims('India smashed 999 runs already!', m, stats).valid, false);
});

test('3. Production mode keeps demo auto-simulator active & prevents disabling', async () => {
  const dbPath = makeTempDbPath('prod');
  const prevEmail = process.env.ADMIN_EMAIL;
  const prevPass = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_EMAIL = 'prod-admin@example.com';
  process.env.ADMIN_PASSWORD = 'ProdAdminStrongPassword!99';

  const app = createAppServer({
    dbPath,
    nodeEnv: 'production',
    autoSimIntervalMs: 0, // must be overridden to 2000 in production
    jwtSecret: 'prod-secret-0123456789'
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    assert.equal(app.simControl.isRunning(), true);
    assert.equal(app.simControl.getIntervalMs(), 2000);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'prod-admin@example.com', password: 'ProdAdminStrongPassword!99' })
    });
    const adminToken = (await loginRes.json()).token;

    const disableRes = await fetch(`${baseUrl}/api/matches/demo/sim/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ running: false })
    });
    assert.equal(disableRes.status, 409, 'Demo simulator must not be disabled in production');
  } finally {
    await app.close();
    cleanupDb(dbPath);
    if (prevEmail === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = prevEmail;
    if (prevPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevPass;
  }
});

test('4. 50 simultaneous WebSocket clients x 30 auto-generated deliveries = 1,500 events, replay, max latency < 1s', async () => {
  const dbPath = makeTempDbPath('ws50x30');
  const app = createAppServer({
    dbPath,
    autoSimIntervalMs: 250, // automatic simulator generates 30 real deliveries in ~7.5s
    jwtSecret: 'ws50x30-secret-0123456789'
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const result = await runWebSocketLoadTest({
      url: baseUrl,
      matchId: 'demo',
      wsClients: 50,
      waitBalls: 30,
      timeoutMs: 20_000
    });
    console.log('WS_50x30_RESULT=' + JSON.stringify(result));

    assert.equal(result.connectedClients, 50);
    assert.equal(result.connectErrors, 0);
    assert.equal(result.observedAutoDeliveries, 30);
    assert.equal(result.expectedClientDeliveryEvents, 1500);
    assert.equal(result.receivedClientDeliveryEvents, 1500);
    assert.equal(result.duplicateEvents, 0);
    assert.equal(result.invalidTypeCount, 0);
    assert.equal(result.maxLatencyUnder1000Ms, true);
    assert.ok(result.reconnectReplay?.replayComplete);
    assert.equal(result.reconnectReplay.missingCount, 0);
    assert.equal(result.reconnectReplay.duplicates, 0);
  } finally {
    await app.close();
    cleanupDb(dbPath);
  }
});

test('5. AI 3 innings highlights + Background Web Push VAPID subscribe/unsubscribe & encryption', async () => {
  const { encryptWebPushPayload, createOrLoadVapidKeys } = require('./realtime');
  const dbPath = makeTempDbPath('bonus');
  const app = createAppServer({ dbPath, autoSimIntervalMs: 0, jwtSecret: 'bonus-secret-0123456789' });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 3 AI innings highlights
    const hlRes = await fetch(`${baseUrl}/api/matches/demo/highlights`);
    assert.equal(hlRes.status, 200);
    const hlData = await hlRes.json();
    assert.equal(hlData.highlights.length, 3);
    assert.equal(typeof hlData.fallbackUsed, 'boolean');

    // Web Push public key & subscription lifecycle
    const pkRes = await fetch(`${baseUrl}/api/push/public-key`);
    assert.equal(pkRes.status, 200);
    const pkData = await pkRes.json();
    assert.ok(pkData.publicKey.length > 40);

    // Build a valid test P-256 ECDH subscription key pair
    const ua = crypto.createECDH('prime256v1');
    ua.generateKeys();
    const fakeSub = {
      endpoint: 'https://push.example.invalid/sub/test-1',
      keys: {
        p256dh: ua.getPublicKey().toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url')
      }
    };

    const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: fakeSub, matchId: 'demo' })
    });
    assert.equal(subRes.status, 201);
    assert.equal(app.db.getPushSubscriptions('demo').length, 1);

    // Verify RFC 8291 aes128gcm payload encryption succeeds cleanly
    const encrypted = encryptWebPushPayload(JSON.stringify({ title: 'WICKET!', body: 'Out!' }), fakeSub);
    assert.ok(Buffer.isBuffer(encrypted) && encrypted.length > 90);
    const vapid = createOrLoadVapidKeys();
    assert.ok(vapid.publicKey && vapid.privateKey);

    const unsubRes = await fetch(`${baseUrl}/api/push/unsubscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: fakeSub.endpoint })
    });
    assert.equal(unsubRes.status, 200);
    assert.equal(app.db.getPushSubscriptions('demo').length, 0);
  } finally {
    await app.close();
    cleanupDb(dbPath);
  }
});

test('6. AI quota optimization: batching (6->1), caching, priority reserve, 429 retry-delay circuit breaker, & metrics (0 live quota)', async () => {
  const { parseRetryDelayMs } = require('./ai');
  assert.equal(parseRetryDelayMs('42', ''), 42_000);
  assert.equal(parseRetryDelayMs('', 'Please retry in 1h2m3s.'), (3600 + 120 + 3) * 1000);
  assert.equal(parseRetryDelayMs('', JSON.stringify({ error: { details: [{ retryDelay: '15.5s' }] } })), 15_500);

  let fetchCalls = [];
  let force429Model = null;
  const mockFetch = async (url, init) => {
    const model = decodeURIComponent(url.match(/\/models\/([^:]+):/)[1]);
    const body = JSON.parse(init.body);
    const prompt = body.contents[0].parts[0].text;
    fetchCalls.push({ model, prompt });

    if (force429Model === model) {
      return {
        ok: false,
        status: 429,
        headers: { get: () => '30' },
        text: async () => JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded. Please retry in 30s.' } })
      };
    }

    // Batch commentary response
    if (prompt.includes('Deliveries:')) {
      const jsonPart = prompt.split('Deliveries: ')[1];
      const deliveries = JSON.parse(jsonPart);
      const reply = deliveries.map((d) => ({ seq: d.seq, commentary: `AI line for seq ${d.seq}` }));
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] })
      };
    }

    // Moderation response
    if (prompt.includes('fan-chat moderator')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"allowed":true,"category":"clean","reason":"sports cheer"}' }] } }] })
      };
    }

    // Ask response
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: 'India are 4/0 in 0.1 overs.' }] } }] })
    };
  };

  const ai = new AIEngine({
    geminiApiKey: 'test-mock-key-never-real',
    geminiModel: 'gemini-3.1-flash-lite',
    geminiFallbackModels: ['gemini-3.5-flash-lite'],
    dailyBudget: 4,
    highPriorityReserve: 2,
    rpmLimit: 20,
    commentaryBatchSize: 6,
    commentaryBatchIntervalMs: 60_000,
    fetchImpl: mockFetch
  });

  const m = cricket.createMatch({
    id: 'opt-test',
    format: 'T20',
    teamA: { name: 'India', shortName: 'IND', players: ['Rohit', 'Virat', 'Surya'] },
    teamB: { name: 'Australia', shortName: 'AUS', players: ['Starc', 'Cummins', 'Head'] }
  });

  try {
    // 1. Batch 6 deliveries -> EXACTLY 1 Gemini request producing 6 separate lines!
    const receivedUpdates = [];
    for (let i = 1; i <= 6; i += 1) {
      const { ball, innings } = cricket.recordBall(m, { runs: i === 1 ? 4 : 0 });
      ball.seq = i;
      ai.enqueueCommentary(m, ball, innings, (u) => receivedUpdates.push(u));
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fetchCalls.length, 1, '6 deliveries must batch into 1 Gemini request');
    assert.equal(receivedUpdates.length, 6);
    assert.equal(receivedUpdates[0].provider, 'gemini:gemini-3.1-flash-lite');
    assert.equal(receivedUpdates[0].fallbackUsed, false);

    // 2. Repeated Ask on unchanged match state -> cache hit (0 extra calls!)
    m.lastSeq = 6;
    const ask1 = await ai.ask(m, 'What is the score?');
    const ask2 = await ai.ask(m, '  what is the   score? ');
    assert.equal(ask1.fallbackUsed, false);
    assert.equal(ask2.cached, true);
    assert.equal(fetchCalls.length, 2, 'Cached Ask must NOT send another Gemini request');

    // 3. Remaining daily budget = 2 (== highPriorityReserve):
    //    Low-priority highlights MUST be skipped (honest fallback),
    //    High-priority moderation MUST STILL be allowed!
    const hl = await ai.generateInningsHighlights(m);
    assert.equal(hl.fallbackUsed, true);
    assert.equal(hl.provider, 'krikbuzz-local-fallback');
    assert.equal(fetchCalls.length, 2, 'Reserve must block low-priority highlights');

    const mod = await ai.moderateMessage('Awesome bowling!');
    assert.equal(mod.fallbackUsed, false);
    assert.equal(mod.provider, 'gemini:gemini-3.1-flash-lite');
    assert.equal(fetchCalls.length, 3, 'High-priority moderation must use reserved quota');

    // 4. Circuit breaker on 429: opens model circuit immediately and falls back to next model
    const ai429 = new AIEngine({
      geminiApiKey: 'test-mock-key-never-real',
      geminiModel: 'gemini-3.1-flash-lite',
      geminiFallbackModels: ['gemini-3.5-flash-lite'],
      dailyBudget: 50,
      highPriorityReserve: 0,
      fetchImpl: mockFetch
    });
    force429Model = 'gemini-3.1-flash-lite';
    const r1 = await ai429.ask(m, 'Score?');
    assert.equal(r1.provider, 'gemini:gemini-3.5-flash-lite', 'Should failover to fallback model on 429');
    const callsBefore = fetchCalls.length;
    const r2 = await ai429.ask(m, 'Top score?');
    assert.equal(r2.provider, 'gemini:gemini-3.5-flash-lite');
    assert.equal(fetchCalls.length - callsBefore, 1, 'Exhausted model must NOT be retried while circuit is open');
    ai429.stop();

    const stats = ai.getDiagnostics();
    assert.equal(stats.totalRequests, 3);
    assert.equal(stats.successfulRequests, 3);
    assert.equal(stats.cachedResponses, 1);
    assert.equal(stats.fallbackCount, 1);
    assert.equal(stats.batchesSent, 1);
    assert.equal(stats.batchedDeliveriesCount, 6);
    assert.equal(stats.budget.dailyLimit, 4);
    assert.equal(stats.budget.dailyUsed, 3);
    assert.equal(stats.budget.dailyRemaining, 1);
    assert.equal(stats.requestsUsedPerMinute, 3);
    assert.equal(stats.estimatedDailyRequestsRemaining, 1);
    assert.equal(stats.cacheHits, 1);
    assert.equal(stats.cooldownStatus, 'active');
    assert.equal(stats.commentaryQueueSize, 0);
    assert.equal(JSON.stringify(stats).includes('test-mock-key-never-real'), false);

    // 5. Persistent per-model daily quota counters + permanent completed-innings highlights cache
    const { MatchDatabase } = require('./database');
    const persistPath = makeTempDbPath('ai-persist');
    let persistCalls = 0;
    const persistFetch = async () => {
      persistCalls += 1;
      const hlArr = [
        { tag: 'BATTING', title: 'Strong start', detail: 'India reached 4/0.' },
        { tag: 'BOWLING', title: 'Tight lines', detail: '0 wickets so far.' },
        { tag: 'MOMENTUM', title: 'Over 1 steady', detail: '4 runs scored.' }
      ];
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(hlArr) }] } }] })
      };
    };

    const db1 = new MatchDatabase({ dbPath: persistPath });
    db1.init({ seed: false });
    const aiP1 = new AIEngine({
      geminiApiKey: 'mock-persist-key',
      geminiModel: 'gemini-3.1-flash-lite',
      geminiFallbackModels: ['gemini-3.5-flash-lite'],
      modelRpmLimit: 1,
      modelDailyLimit: 500,
      highPriorityReserve: 0,
      quotaStore: db1,
      fetchImpl: persistFetch
    });
    const doneMatch = cricket.createMatch({
      id: 'done-hl',
      format: 'T10',
      oversPerInnings: 1,
      teamA: { name: 'India', shortName: 'IND', players: ['Rohit', 'Virat', 'Surya'] },
      teamB: { name: 'Australia', shortName: 'AUS', players: ['Starc', 'Cummins', 'Head'] }
    });
    cricket.recordBall(doneMatch, { runs: 4 });
    doneMatch.innings[0].isCompleted = true;
    const hlFirst = await aiP1.generateInningsHighlights(doneMatch);
    assert.equal(hlFirst.fallbackUsed, false);
    assert.equal(persistCalls, 1);
    const usedBeforeClose = aiP1.getModelDailyUsed('gemini-3.1-flash-lite');
    assert.equal(usedBeforeClose, 1);
    aiP1.stop();
    db1.close();

    // Reopen DB: daily usage counter AND completed-innings highlights MUST persist!
    const db2 = new MatchDatabase({ dbPath: persistPath });
    db2.init({ seed: false });
    const aiP2 = new AIEngine({
      geminiApiKey: 'mock-persist-key',
      geminiModel: 'gemini-3.1-flash-lite',
      geminiFallbackModels: ['gemini-3.5-flash-lite'],
      modelRpmLimit: 1,
      modelDailyLimit: 500,
      highPriorityReserve: 0,
      quotaStore: db2,
      fetchImpl: persistFetch
    });
    assert.equal(aiP2.getModelDailyUsed('gemini-3.1-flash-lite'), 1, 'Daily quota counter must persist across restarts');
    const hlReopen = await aiP2.generateInningsHighlights(doneMatch);
    assert.equal(hlReopen.persistedCache, true);
    assert.equal(persistCalls, 1, 'Completed-innings highlights must NOT re-call Gemini after restart');
    aiP2.stop();
    db2.close();
    cleanupDb(persistPath);

    // 6. Spectator-aware pausing: 0 spectators -> pause & keep queued; >0 spectators -> resume flush
    let specCount = 0;
    let specCalls = 0;
    const aiSpec = new AIEngine({
      geminiApiKey: 'mock-spec-key',
      geminiModel: 'gemini-3.1-flash-lite',
      geminiFallbackModels: [],
      commentaryBatchSize: 2,
      commentaryBatchIntervalMs: 60_000,
      highPriorityReserve: 0,
      getSpectatorCount: () => specCount,
      fetchImpl: async () => {
        specCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"seq":1,"commentary":"Nice"},{"seq":2,"commentary":"Shot"}]' }] } }] })
        };
      }
    });
    const inn0 = m.innings[0];
    aiSpec.enqueueCommentary(m, { id: 'b1', seq: 1, bowler: 'Starc', batter: 'Rohit', label: '1', over: 0, ballInOver: 1 }, inn0, () => {});
    aiSpec.enqueueCommentary(m, { id: 'b2', seq: 2, bowler: 'Starc', batter: 'Virat', label: '4', over: 0, ballInOver: 2 }, inn0, () => {});
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(specCalls, 0, 'Must pause Gemini commentary calls when zero spectators connected');
    assert.equal(aiSpec.getDiagnostics().commentaryPausedNoSpectators, true);
    assert.equal(aiSpec.getDiagnostics().commentaryQueueSize, 2);

    specCount = 1;
    aiSpec.enqueueCommentary(m, { id: 'b3', seq: 3, bowler: 'Starc', batter: 'Virat', label: '0', over: 0, ballInOver: 3 }, inn0, () => {});
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(specCalls, 1, 'Must resume batch flushing once spectator joins');
    assert.equal(aiSpec.getDiagnostics().commentaryPausedNoSpectators, false);
    aiSpec.stop();
  } finally {
    ai.stop();
  }
});

test('7. Bug 1 & Bug 2 regressions: match_cycle uniqueness, duplicate rejection, no double-score, wide/no-ball locking, innings/final over, & SQLite migration', async () => {
  const { MatchDatabase } = require('./database');
  const { DatabaseSync } = require('node:sqlite');

  // --- Part A: cricket.js opening wide/no-ball locking, swap_strike, final over, & innings transition ---
  const m1 = cricket.createMatch({
    id: 'lock-wide',
    format: 'T10',
    oversPerInnings: 2,
    teamA: { name: 'Alpha', shortName: 'ALP', players: ['A1', 'A2', 'A3'] },
    teamB: { name: 'Beta', shortName: 'BET', players: ['B1', 'B2', 'B3'] }
  });
  // Non-delivery swap_strike must NOT lock over 1
  cricket.swapStrike(m1);
  assert.equal(cricket.isOverLocked(m1, 1), false);
  assert.equal(cricket.getNextPredictableOver(m1), 1);

  // First-delivery wide locks over 1 and advances suggestion to over 2
  cricket.recordBall(m1, { runs: 0, extraType: 'wide' });
  assert.equal(cricket.isOverLocked(m1, 1), true);
  assert.equal(cricket.getNextPredictableOver(m1), 2);

  // Complete over 1 -> over 2 is now open (still 0 balls in over 2)
  for (let i = 0; i < 6; i += 1) cricket.recordBall(m1, { runs: 1 });
  assert.equal(cricket.isOverLocked(m1, 2), false);
  assert.equal(cricket.getNextPredictableOver(m1), 2);

  // Opening wide in over 2 (final over) locks over 2 and returns null (never suggests nonexistent over 3)
  cricket.recordBall(m1, { runs: 0, extraType: 'wide' });
  assert.equal(cricket.isOverLocked(m1, 2), true);
  assert.equal(cricket.getNextPredictableOver(m1), null);

  // Complete over 2 -> innings_break returns null
  for (let i = 0; i < 6; i += 1) cricket.recordBall(m1, { runs: 0 });
  assert.equal(m1.status, 'innings_break');
  assert.equal(cricket.getNextPredictableOver(m1), null);

  // Start innings 2 -> over 1 is open again
  cricket.startNextInnings(m1);
  assert.equal(cricket.isOverLocked(m1, 1), false);
  assert.equal(cricket.getNextPredictableOver(m1), 1);

  // Opening no-ball in innings 2 over 1 locks over 1 and advances suggestion to over 2
  cricket.recordBall(m1, { runs: 0, extraType: 'noBall' });
  assert.equal(cricket.isOverLocked(m1, 1), true);
  assert.equal(cricket.getNextPredictableOver(m1), 2);

  // Complete innings 2 over 1 -> opening no-ball in later over (over 2, final) locks it and returns null
  for (let i = 0; i < 6; i += 1) cricket.recordBall(m1, { runs: 0 });
  assert.equal(cricket.getNextPredictableOver(m1), 2);
  cricket.recordBall(m1, { runs: 0, extraType: 'noBall' });
  assert.equal(cricket.isOverLocked(m1, 2), true);
  assert.equal(cricket.getNextPredictableOver(m1), null);

  // --- Part B: Legacy SQLite migration & idempotency ---
  const migPath = makeTempDbPath('pred-mig');
  try {
    const rawDb = new DatabaseSync(migPath);
    rawDb.exec(`
      CREATE TABLE predictions (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        innings_number INTEGER NOT NULL,
        over_number INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        bucket TEXT NOT NULL CHECK(bucket IN ('0-5', '6-10', '11+')),
        status TEXT NOT NULL DEFAULT 'pending',
        actual_runs INTEGER,
        actual_bucket TEXT,
        points INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        scored_at TEXT,
        UNIQUE(match_id, innings_number, over_number, user_id)
      );
      INSERT INTO predictions VALUES (
        'legacy-1', 'demo', 1, 2, 'u-legacy', 'LegacyFan', '6-10', 'scored', 8, '6-10', 10,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z'
      );
      CREATE TABLE leaderboard (
        match_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        total_points INTEGER NOT NULL DEFAULT 0,
        exact_hits INTEGER NOT NULL DEFAULT 0,
        close_hits INTEGER NOT NULL DEFAULT 0,
        misses INTEGER NOT NULL DEFAULT 0,
        predictions_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (match_id, user_id)
      );
      INSERT INTO leaderboard VALUES ('demo', 'u-legacy', 'LegacyFan', 10, 1, 0, 0, 1, '2026-01-01T00:05:00.000Z');
    `);
    rawDb.close();

    // First init runs migration
    const db1 = new MatchDatabase({ dbPath: migPath });
    db1.init({ seed: false });
    const migratedRows = db1.getPredictions('demo');
    assert.equal(migratedRows.length, 1);
    assert.equal(migratedRows[0].matchCycle, 0, 'Historical legacy predictions must migrate conservatively to match_cycle=0');
    assert.equal(migratedRows[0].points, 10);
    assert.equal(db1.getLeaderboard('demo')[0].totalPoints, 10, 'Historical leaderboard points must remain intact');

    // Second init (idempotent repeated migration) must lose zero data
    db1.close();
    const db2 = new MatchDatabase({ dbPath: migPath });
    db2.init({ seed: false });
    assert.equal(db2.getPredictions('demo').length, 1);
    assert.equal(db2.getLeaderboard('demo')[0].totalPoints, 10);
    // Scoring cycle 1 over 2 must NOT touch legacy match_cycle=0 row
    assert.equal(db2.scoreOverPredictions('demo', 1, 1, 2, 12).length, 0);
    db2.close();
  } finally {
    cleanupDb(migPath);
  }

  // --- Part C: End-to-end API: duplicate rejection (409), multi-cycle isolation, exact-once scoring, persistence across restart ---
  const apiDbPath = makeTempDbPath('pred-cycles');
  const prevEmail = process.env.ADMIN_EMAIL;
  const prevPass = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_EMAIL = 'cycle-admin@example.com';
  process.env.ADMIN_PASSWORD = 'StrongCyclePassword!99';

  const startApp = async () => {
    const app = createAppServer({ dbPath: apiDbPath, autoSimIntervalMs: 0, jwtSecret: 'cycle-secret-0123456789' });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const { port } = app.server.address();
    return { app, baseUrl: `http://127.0.0.1:${port}` };
  };

  try {
    let { app, baseUrl } = await startApp();
    const fanRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cyclefan@example.com', password: 'SecurePass123!', name: 'CycleFan' })
    });
    const fanToken = (await fanRes.json()).token;
    const adminRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cycle-admin@example.com', password: 'StrongCyclePassword!99' })
    });
    const adminToken = (await adminRes.json()).token;

    // Reset demo to fresh cycle 1 over 1 with 0 balls for clean testing
    const fresh1 = cricket.createMatch({
      id: 'demo',
      format: 'T10',
      oversPerInnings: 2,
      teamA: { name: 'India', shortName: 'IND', players: ['A1', 'A2', 'A3'] },
      teamB: { name: 'Australia', shortName: 'AUS', players: ['B1', 'B2', 'B3'] }
    });
    fresh1.cycle = 1;
    app.db.saveMatch(fresh1, { assignSeq: false });

    // Cycle 1: submit prediction for innings 1 over 1 -> 201 pending
    const p1 = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' })
    });
    assert.equal(p1.status, 201);
    const p1Body = await p1.json();
    assert.equal(p1Body.prediction.matchCycle, 1);
    assert.equal(p1Body.prediction.status, 'pending');

    // Duplicate prediction within same cycle -> HTTP 409 (no silent overwrite!)
    const dup = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' })
    });
    assert.equal(dup.status, 409, 'Duplicate prediction in same cycle must be rejected with 409');

    // Verify opening wide locks over 1 and API returns nextOpenOver=2
    await fetch(`${baseUrl}/api/matches/demo/ball`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ runs: 0, extraType: 'wide' })
    });
    const predAfterWide = await (await fetch(`${baseUrl}/api/matches/demo/predictions`)).json();
    assert.equal(predAfterWide.nextOpenOver, 2, 'Opening wide must advance nextOpenOver to 2');

    // Complete over 1 with 7 more runs (total 8 -> bucket '6-10' => +10 pts)
    for (const runs of [1, 1, 1, 2, 1, 1]) {
      await fetch(`${baseUrl}/api/matches/demo/ball`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ runs })
      });
    }
    assert.equal(app.db.getLeaderboard('demo')[0].totalPoints, 10);
    // Double scoring guard: calling scoreOverPredictions again must award 0 additional points
    assert.equal(app.db.scoreOverPredictions('demo', 1, 1, 1, 8).length, 0);
    assert.equal(app.db.getLeaderboard('demo')[0].totalPoints, 10);

    // Advance to Cycle 2 on match_id="demo"
    const fresh2 = cricket.createMatch({
      id: 'demo',
      format: 'T10',
      oversPerInnings: 2,
      teamA: { name: 'India', shortName: 'IND', players: ['A1', 'A2', 'A3'] },
      teamB: { name: 'Australia', shortName: 'AUS', players: ['B1', 'B2', 'B3'] }
    });
    fresh2.cycle = 2;
    app.db.saveMatch(fresh2, { assignSeq: false });

    // Same user can predict SAME innings 1, over 1 in Cycle 2 with status='pending'!
    const p2 = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' })
    });
    assert.equal(p2.status, 201);
    const p2Body = await p2.json();
    assert.equal(p2Body.prediction.matchCycle, 2);
    assert.equal(p2Body.prediction.status, 'pending');

    // Score Cycle 2 over 1 (3 runs -> '0-5' => +10 pts, cumulative total 20; Cycle 1 row unchanged)
    for (const runs of [1, 0, 1, 0, 1, 0]) {
      await fetch(`${baseUrl}/api/matches/demo/ball`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ runs })
      });
    }
    assert.equal(app.db.getLeaderboard('demo')[0].totalPoints, 20);
    const allPreds = app.db.getPredictions('demo');
    assert.equal(allPreds.length, 2);
    assert.equal(allPreds.find((x) => x.matchCycle === 1).points, 10);
    assert.equal(allPreds.find((x) => x.matchCycle === 2).points, 10);

    // Restart server & verify persistence across restart
    await app.close();
    ({ app, baseUrl } = await startApp());
    assert.equal(app.db.getLeaderboard('demo')[0].totalPoints, 20);
    assert.equal(app.db.getPredictions('demo').length, 2);
    await app.close();
  } finally {
    cleanupDb(apiDbPath);
    if (prevEmail === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = prevEmail;
    if (prevPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevPass;
  }
});
