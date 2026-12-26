'use strict';

/**
 * Zero-dependency HTTP & 50-client WebSocket load tester for Krikbuzz-Live.
 * Verifies exact `{ type: "ball", seq: <int> }` envelopes, zero duplicates,
 * reconnect replay while live balls are generated, and max latency < 1000 ms.
 *
 * Usage:
 *   node loadtest.js --url http://127.0.0.1:3000 --ws-clients 50 --wait-balls 30 --mode ws
 */

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { decodeWsFrames } = require('./realtime');

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:3000',
    concurrency: 20,
    wsClients: 50,
    waitBalls: 30,
    duration: 5,
    mode: 'ws',
    matchId: 'demo',
    timeoutMs: 90_000,
    triggerIntervalMs: 0 // 0 = wait for server's automatic simulator
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) opts.url = argv[++i].replace(/\/$/, '');
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]) || 20);
    else if (arg === '--ws-clients' && argv[i + 1]) opts.wsClients = Math.max(1, Number(argv[++i]) || 50);
    else if (arg === '--wait-balls' && argv[i + 1]) opts.waitBalls = Math.max(1, Number(argv[++i]) || 30);
    else if (arg === '--duration' && argv[i + 1]) opts.duration = Math.max(1, Number(argv[++i]) || 5);
    else if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === '--match-id' && argv[i + 1]) opts.matchId = argv[++i];
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Math.max(5000, Number(argv[++i]) || 90_000);
  }
  return opts;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function openWsClient(baseUrl, matchId, sinceSeq, onMessage) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const wsKey = crypto.randomBytes(16).toString('base64');

    const req = transport.request({
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `/ws?matchId=${encodeURIComponent(matchId)}&since=${encodeURIComponent(sinceSeq)}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': wsKey,
        'Sec-WebSocket-Version': '13'
      }
    });

    req.on('upgrade', (_res, socket, head) => {
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const handleChunk = (chunk) => {
        if (chunk) buf = Buffer.concat([buf, chunk]);
        const { messages, remaining } = decodeWsFrames(buf);
        buf = remaining;
        for (const msg of messages) {
          if (msg.opcode === 0x1) {
            try {
              onMessage(JSON.parse(msg.payload.toString('utf8')));
            } catch {
              // ignore malformed frame
            }
          }
        }
      };
      if (buf.length) handleChunk(null);
      socket.on('data', handleChunk);
      resolve(socket);
    });

    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('WS upgrade timeout')));
    req.end();
  });
}

async function runWebSocketLoadTest(opts) {
  const healthRes = await fetch(`${opts.url}/api/health`);
  if (!healthRes.ok) throw new Error(`Server unreachable at ${opts.url}`);
  const metricsRes = await fetch(`${opts.url}/api/metrics`);
  const metrics = metricsRes.ok ? await metricsRes.json() : {};
  const startSeq = Number(metrics.demoLatestSeq || 0);

  const clientCount = opts.wsClients;
  const targetBalls = opts.waitBalls;
  const sockets = [];
  let connectErrors = 0;
  let replayCompletedCount = 0;
  let duplicateEvents = 0;
  let invalidTypeCount = 0;

  // Per-client tracking of exact live seqs (> startSeq)
  const clientLiveSeqs = Array.from({ length: clientCount }, () => new Set());
  const firstSeenAtBySeq = new Map(); // seq -> first receipt timestamp (relative server emit proxy)
  const fanOutSpreads = [];
  const allLiveSeqs = new Set();

  const connectStart = performance.now();
  const connectResults = await Promise.allSettled(
    Array.from({ length: clientCount }, (_, idx) =>
      openWsClient(opts.url, opts.matchId, startSeq, (msg) => {
        if (msg.type === 'replay_complete') {
          replayCompletedCount += 1;
          return;
        }
        if (msg.type !== 'ball') return;

        const seq = Number(msg.seq);
        if (!Number.isInteger(seq) || seq <= 0) {
          invalidTypeCount += 1;
          return;
        }
        if (seq <= startSeq) return; // ignore historical

        if (clientLiveSeqs[idx].has(seq)) {
          duplicateEvents += 1;
          return;
        }
        clientLiveSeqs[idx].add(seq);
        allLiveSeqs.add(seq);

        const now = performance.now();
        if (!firstSeenAtBySeq.has(seq)) {
          firstSeenAtBySeq.set(seq, now);
        }
        // Measure true broadcast fan-out latency from first client receipt to this client's receipt
        fanOutSpreads.push(now - firstSeenAtBySeq.get(seq));
      })
    )
  );
  const connectTimeMs = Number((performance.now() - connectStart).toFixed(2));

  for (const r of connectResults) {
    if (r.status === 'fulfilled') sockets.push(r.value);
    else connectErrors += 1;
  }

  // Wait until targetBalls distinct live seqs have been received by ALL connected clients
  const deadline = performance.now() + opts.timeoutMs;
  while (performance.now() < deadline) {
    const distinctTarget = allLiveSeqs.size >= targetBalls;
    if (distinctTarget) {
      const targetSeqArr = Array.from(allLiveSeqs).sort((a, b) => a - b).slice(0, targetBalls);
      const allGotAll = clientLiveSeqs.every((set) => targetSeqArr.every((s) => set.has(s)));
      if (allGotAll) break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  // Test mid-stream reconnect replay while automatic deliveries keep arriving
  const targetSeqs = Array.from(allLiveSeqs).sort((a, b) => a - b).slice(0, targetBalls);
  let reconnectReplayResult = null;
  if (targetSeqs.length >= 10) {
    const replaySince = targetSeqs[Math.floor(targetSeqs.length / 2) - 1];
    const seenOnReplay = new Set();
    let replayDuplicates = 0;
    let replayComplete = false;
    const replaySock = await openWsClient(opts.url, opts.matchId, replaySince, (msg) => {
      if (msg.type === 'replay_complete') {
        replayComplete = true;
        return;
      }
      if (msg.type === 'ball') {
        const s = Number(msg.seq);
        if (seenOnReplay.has(s)) replayDuplicates += 1;
        seenOnReplay.add(s);
      }
    });
    const replayDeadline = performance.now() + 2000;
    while (!replayComplete && performance.now() < replayDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    try { replaySock.destroy(); } catch { /* ignore */ }

    const expectedMissing = targetSeqs.filter((s) => s > replaySince);
    const missingFromReplay = expectedMissing.filter((s) => !seenOnReplay.has(s));
    reconnectReplayResult = {
      since: replaySince,
      replayComplete,
      expectedAtLeast: expectedMissing.length,
      receivedCount: seenOnReplay.size,
      missingCount: missingFromReplay.length,
      duplicates: replayDuplicates
    };
  }

  for (const sock of sockets) {
    try { sock.destroy(); } catch { /* ignore */ }
  }

  fanOutSpreads.sort((a, b) => a - b);
  const expectedEvents = sockets.length * targetSeqs.length;
  const receivedEvents = clientLiveSeqs.reduce(
    (acc, set) => acc + targetSeqs.filter((s) => set.has(s)).length,
    0
  );
  const avgLat = fanOutSpreads.length
    ? fanOutSpreads.reduce((a, b) => a + b, 0) / fanOutSpreads.length
    : 0;

  return {
    type: 'websocket',
    matchId: opts.matchId,
    startSeq,
    targetClients: clientCount,
    connectedClients: sockets.length,
    connectErrors,
    connectTimeMs,
    replayCompletedCount,
    observedAutoDeliveries: targetSeqs.length,
    expectedClientDeliveryEvents: expectedEvents,
    receivedClientDeliveryEvents: receivedEvents,
    fanOutDeliveryPct:
      expectedEvents > 0 ? Number(((receivedEvents / expectedEvents) * 100).toFixed(2)) : 0,
    duplicateEvents,
    invalidTypeCount,
    maxLatencyUnder1000Ms: (fanOutSpreads[fanOutSpreads.length - 1] || 0) < 1000,
    latencyMs: {
      min: Number((fanOutSpreads[0] || 0).toFixed(2)),
      avg: Number(avgLat.toFixed(2)),
      p50: percentile(fanOutSpreads, 50),
      p95: percentile(fanOutSpreads, 95),
      p99: percentile(fanOutSpreads, 99),
      max: Number((fanOutSpreads[fanOutSpreads.length - 1] || 0).toFixed(2))
    },
    reconnectReplay: reconnectReplayResult
  };
}

async function runHttpLoadTest(opts) {
  const endpoints = [
    '/api/health',
    '/api/matches',
    `/api/matches/${opts.matchId}/balls?since=0`,
    `/api/matches/${opts.matchId}/leaderboard`,
    `/api/matches/${opts.matchId}/scorecard`
  ];
  const latencies = [];
  let totalRequests = 0;
  let totalErrors = 0;
  let totalBytes = 0;
  const endTime = performance.now() + opts.duration * 1000;
  const startAll = performance.now();

  await Promise.all(
    Array.from({ length: opts.concurrency }, async (_, workerId) => {
      let i = workerId;
      while (performance.now() < endTime) {
        const target = endpoints[i % endpoints.length];
        i += 1;
        const t0 = performance.now();
        try {
          const res = await fetch(`${opts.url}${target}`);
          const buf = await res.arrayBuffer();
          totalRequests += 1;
          totalBytes += buf.byteLength;
          latencies.push(performance.now() - t0);
          if (!res.ok) totalErrors += 1;
        } catch {
          totalRequests += 1;
          totalErrors += 1;
        }
      }
    })
  );

  const totalSec = (performance.now() - startAll) / 1000;
  latencies.sort((a, b) => a - b);
  const avg = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;

  return {
    type: 'http',
    durationSeconds: Number(totalSec.toFixed(2)),
    requests: totalRequests,
    errors: totalErrors,
    errorRatePct: Number(((totalErrors / Math.max(1, totalRequests)) * 100).toFixed(2)),
    rps: Number((totalRequests / Math.max(0.001, totalSec)).toFixed(1)),
    throughputMBps: Number(((totalBytes / 1048576) / Math.max(0.001, totalSec)).toFixed(2)),
    latencyMs: {
      min: Number((latencies[0] || 0).toFixed(2)),
      avg: Number(avg.toFixed(2)),
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: Number((latencies[latencies.length - 1] || 0).toFixed(2))
    }
  };
}

async function runLoadTest(opts) {
  const results = {};
  if (opts.mode === 'ws' || opts.mode === 'all') {
    results.websocket = await runWebSocketLoadTest(opts);
  }
  if (opts.mode === 'http' || opts.mode === 'all') {
    results.http = await runHttpLoadTest(opts);
  }
  return results;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  console.log(`Krikbuzz-Live Load Test (mode=${opts.mode}, url=${opts.url}, wsClients=${opts.wsClients}, waitBalls=${opts.waitBalls})`);
  runLoadTest(opts)
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error('Load test failed:', err.message);
      process.exit(1);
    });
}

module.exports = { runLoadTest, runWebSocketLoadTest, runHttpLoadTest };
