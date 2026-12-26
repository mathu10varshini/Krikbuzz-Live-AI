'use strict';

const crypto = require('node:crypto');

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, data]);
}

function decodeWsFrames(buffer) {
  const messages = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const byte1 = buffer[offset];
    const byte2 = buffer[offset + 1];
    const fin = (byte1 & 0x80) !== 0;
    const opcode = byte1 & 0x0f;
    const isMasked = (byte2 & 0x80) !== 0;
    let payloadLen = byte2 & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor);
      if (bigLen > BigInt(1024 * 1024)) {
        return { messages, remaining: Buffer.alloc(0), error: 'Frame too large' };
      }
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    const maskLen = isMasked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    let maskKey = null;
    if (isMasked) {
      maskKey = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }

    const payload = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    if (maskKey) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] ^= maskKey[i & 3];
      }
    }

    messages.push({ fin, opcode, payload });
    offset = cursor + payloadLen;
  }

  return { messages, remaining: buffer.subarray(offset), error: null };
}

function buildBallEnvelope(matchId, seq, payload, replay = false) {
  return {
    type: 'ball',
    seq: Number(seq),
    matchId,
    replay: Boolean(replay),
    ...payload,
    timestamp: Date.now()
  };
}

class RealtimeHub {
  constructor(options = {}) {
    this.wsClients = new Set();
    this.sseClients = new Set();
    this.matchRooms = new Map(); // matchId -> Set<client>
    this.heartbeatMs = Number(options.heartbeatMs) || 25000;
    this.onReplayRequest = typeof options.onReplayRequest === 'function' ? options.onReplayRequest : null;
    this.totalBroadcasts = 0;
    this.totalReplays = 0;
    this.totalConnections = 0;
    this.heartbeatTimer = null;
  }

  startHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const pingFrame = encodeWsFrame('ping', 0x9);
      for (const client of this.wsClients) {
        if (!client.alive) {
          this.removeClient(client);
          try { client.socket.destroy(); } catch { /* ignore */ }
          continue;
        }
        client.alive = false;
        try {
          client.socket.write(pingFrame);
        } catch {
          this.removeClient(client);
        }
      }

      for (const client of this.sseClients) {
        try {
          client.res.write(': keepalive\n\n');
        } catch {
          this.removeClient(client);
        }
      }
    }, this.heartbeatMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of this.wsClients) {
      try { client.socket.end(encodeWsFrame(Buffer.alloc(0), 0x8)); } catch { /* ignore */ }
    }
    for (const client of this.sseClients) {
      try { client.res.end(); } catch { /* ignore */ }
    }
    this.wsClients.clear();
    this.sseClients.clear();
    this.matchRooms.clear();
  }

  subscribe(client, matchId) {
    if (client.matchId === matchId) return;
    this.unsubscribe(client);
    if (!matchId) return;
    client.matchId = matchId;
    client.lastDeliveredSeq = 0;
    client.sentSeqs.clear();
    if (!this.matchRooms.has(matchId)) {
      this.matchRooms.set(matchId, new Set());
    }
    this.matchRooms.get(matchId).add(client);
  }

  unsubscribe(client) {
    if (!client.matchId) return;
    const room = this.matchRooms.get(client.matchId);
    if (room) {
      room.delete(client);
      if (room.size === 0) this.matchRooms.delete(client.matchId);
    }
    client.matchId = null;
  }

  removeClient(client) {
    this.unsubscribe(client);
    this.wsClients.delete(client);
    this.sseClients.delete(client);
  }

  markBallSent(client, seq) {
    const n = Number(seq);
    if (!Number.isInteger(n) || n <= 0) return true;
    if (client.sentSeqs.has(n)) return false;
    client.sentSeqs.add(n);
    if (n > client.lastDeliveredSeq) client.lastDeliveredSeq = n;
    // Keep memory bounded while preventing duplicates during reconnect/replay races
    if (client.sentSeqs.size > 2000) {
      const oldest = client.sentSeqs.values().next().value;
      client.sentSeqs.delete(oldest);
    }
    return true;
  }

  sendRaw(client, eventType, envelope) {
    if (client.type === 'ws') {
      if (client.socket.destroyed || !client.socket.writable) {
        this.removeClient(client);
        return;
      }
      try {
        client.socket.write(encodeWsFrame(JSON.stringify(envelope), 0x1));
      } catch {
        this.removeClient(client);
      }
    } else if (client.type === 'sse') {
      if (client.res.writableEnded || client.res.destroyed) {
        this.removeClient(client);
        return;
      }
      try {
        client.res.write(`event: ${eventType}\ndata: ${JSON.stringify(envelope)}\n\n`);
      } catch {
        this.removeClient(client);
      }
    }
  }

  sendToClient(client, type, data = {}) {
    if (type === 'ball') {
      const seq = Number(data.seq ?? data.ball?.seq ?? 0);
      if (seq > 0 && !this.markBallSent(client, seq)) {
        return; // Deduplicated: never send the same seq twice to the same client
      }
      const envelope = buildBallEnvelope(data.matchId || client.matchId, seq, data, data.replay);
      this.sendRaw(client, 'ball', envelope);
      return;
    }
    this.sendRaw(client, type, {
      type,
      ...data,
      timestamp: Date.now()
    });
  }

  handleUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgradeHeader !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const url = new URL(req.url || '/ws', 'http://localhost');
    const initialMatchId = url.searchParams.get('matchId') || null;
    const sinceParam = url.searchParams.get('since');
    const sinceSeq =
      sinceParam !== null && sinceParam !== '' && Number.isFinite(Number(sinceParam))
        ? Math.max(0, Math.floor(Number(sinceParam)))
        : null;

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_MAGIC_GUID)
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ];
    socket.write(headers.join('\r\n'));

    const client = {
      id: crypto.randomUUID(),
      type: 'ws',
      socket,
      matchId: null,
      alive: true,
      lastDeliveredSeq: 0,
      sentSeqs: new Set(),
      replaying: false,
      pendingLiveQueue: [],
      connectedAt: Date.now()
    };

    this.wsClients.add(client);
    this.totalConnections += 1;
    if (initialMatchId) this.subscribe(client, initialMatchId);

    let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);

    const processBuffer = () => {
      const { messages, remaining, error } = decodeWsFrames(buffer);
      buffer = remaining;
      if (error) {
        this.removeClient(client);
        socket.destroy();
        return;
      }

      for (const msg of messages) {
        client.alive = true;
        if (msg.opcode === 0x8) {
          try { socket.end(encodeWsFrame(Buffer.alloc(0), 0x8)); } catch { /* ignore */ }
          this.removeClient(client);
          return;
        }
        if (msg.opcode === 0x9) {
          try { socket.write(encodeWsFrame(msg.payload, 0xa)); } catch { /* ignore */ }
          continue;
        }
        if (msg.opcode === 0xa) continue;
        if (msg.opcode === 0x1) {
          try {
            const parsed = JSON.parse(msg.payload.toString('utf8'));
            this.handleClientMessage(client, parsed);
          } catch {
            this.sendToClient(client, 'error', { message: 'Invalid JSON frame' });
          }
        }
      }
    };

    if (buffer.length) processBuffer();
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      processBuffer();
    });
    socket.on('close', () => this.removeClient(client));
    socket.on('error', () => this.removeClient(client));
    socket.setNoDelay(true);

    this.sendToClient(client, 'connected', {
      clientId: client.id,
      transport: 'websocket',
      matchId: client.matchId,
      since: sinceSeq
    });

    if (initialMatchId && sinceSeq !== null) {
      this.performReplay(client, initialMatchId, sinceSeq);
    }
  }

  performReplay(client, matchId, sinceSeq) {
    if (!this.onReplayRequest) return;
    client.replaying = true;
    client.pendingLiveQueue = [];
    try {
      const items = this.onReplayRequest(matchId, sinceSeq) || [];
      this.totalReplays += 1;
      for (const item of items) {
        this.sendToClient(client, 'ball', {
          matchId,
          seq: item.seq,
          ball: item,
          replay: true
        });
      }
      // Flush any live deliveries that arrived during replay without duplicates
      const queued = client.pendingLiveQueue;
      client.pendingLiveQueue = [];
      client.replaying = false;
      for (const liveEvt of queued) {
        this.sendToClient(client, liveEvt.type, liveEvt.data);
      }

      const latestSeq = Math.max(
        client.lastDeliveredSeq,
        items.length ? items[items.length - 1].seq : sinceSeq
      );
      this.sendToClient(client, 'replay_complete', {
        matchId,
        since: sinceSeq,
        replayedCount: items.length,
        latestSeq
      });
    } catch {
      client.replaying = false;
      client.pendingLiveQueue = [];
      this.sendToClient(client, 'error', { message: 'Replay failed' });
    }
  }

  handleClientMessage(client, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'subscribe' && typeof msg.matchId === 'string') {
      this.subscribe(client, msg.matchId);
      this.sendToClient(client, 'subscribed', { matchId: msg.matchId });
      if (msg.since !== undefined && Number.isFinite(Number(msg.since))) {
        this.performReplay(client, msg.matchId, Math.max(0, Math.floor(Number(msg.since))));
      }
    } else if (msg.type === 'unsubscribe') {
      this.unsubscribe(client);
      this.sendToClient(client, 'unsubscribed', {});
    } else if (msg.type === 'ping') {
      this.sendToClient(client, 'pong', { t: Date.now() });
    }
  }

  handleSSE(req, res, matchId = null) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();

    const client = {
      id: crypto.randomUUID(),
      type: 'sse',
      res,
      matchId: null,
      alive: true,
      lastDeliveredSeq: 0,
      sentSeqs: new Set(),
      replaying: false,
      pendingLiveQueue: [],
      connectedAt: Date.now()
    };

    this.sseClients.add(client);
    this.totalConnections += 1;
    if (matchId) this.subscribe(client, matchId);

    this.sendToClient(client, 'connected', {
      clientId: client.id,
      transport: 'sse',
      matchId: client.matchId
    });

    const cleanup = () => this.removeClient(client);
    req.on('close', cleanup);
    res.on('error', cleanup);
  }

  broadcastAll(type, data = {}) {
    this.totalBroadcasts += 1;
    for (const client of this.wsClients) {
      this.sendToClient(client, type, data);
    }
    for (const client of this.sseClients) {
      this.sendToClient(client, type, data);
    }
  }

  broadcastToMatch(matchId, type, data = {}) {
    this.totalBroadcasts += 1;
    const room = this.matchRooms.get(matchId);
    if (room) {
      for (const client of room) {
        if (type === 'ball' && client.replaying) {
          client.pendingLiveQueue.push({ type, data });
        } else {
          this.sendToClient(client, type, data);
        }
      }
    }
    // Notify unsubscribed lobby listeners only for non-ball summary updates to avoid duplicates
    if (type !== 'ball') {
      for (const client of this.wsClients) {
        if (!client.matchId) this.sendToClient(client, type, data);
      }
      for (const client of this.sseClients) {
        if (!client.matchId) this.sendToClient(client, type, data);
      }
    }
  }

  getMatchClientCount(matchId) {
    const room = this.matchRooms.get(matchId);
    const roomSize = room ? room.size : 0;
    let lobbySize = 0;
    for (const c of this.wsClients) if (!c.matchId) lobbySize += 1;
    for (const c of this.sseClients) if (!c.matchId) lobbySize += 1;
    return roomSize + lobbySize;
  }

  getStats() {
    return {
      wsClients: this.wsClients.size,
      sseClients: this.sseClients.size,
      totalActiveClients: this.wsClients.size + this.sseClients.size,
      totalConnectionsServed: this.totalConnections,
      totalBroadcasts: this.totalBroadcasts,
      totalReplays: this.totalReplays,
      activeRooms: this.matchRooms.size
    };
  }
}

function b64uEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function b64uDecode(str) {
  let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4 !== 0) s += '=';
  return Buffer.from(s, 'base64');
}

function createOrLoadVapidKeys(options = {}) {
  const pubEnv = options.publicKey || process.env.VAPID_PUBLIC_KEY || '';
  const privEnv = options.privateKey || process.env.VAPID_PRIVATE_KEY || '';
  const subject = options.subject || process.env.VAPID_SUBJECT || 'mailto:alerts@krikbuzz.live';
  if (pubEnv && privEnv) {
    return { publicKey: pubEnv, privateKey: privEnv, subject, configured: true, ephemeral: false };
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  const rawPub = Buffer.concat([Buffer.from([0x04]), b64uDecode(pubJwk.x), b64uDecode(pubJwk.y)]);
  return {
    publicKey: b64uEncode(rawPub),
    privateKey: privJwk.d,
    subject,
    configured: false,
    ephemeral: true
  };
}

function signVapidJwt(endpoint, vapid) {
  const origin = new URL(endpoint).origin;
  const header = b64uEncode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64uEncode(
    JSON.stringify({
      aud: origin,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: vapid.subject
    })
  );
  const rawPub = b64uDecode(vapid.publicKey);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: b64uEncode(rawPub.subarray(1, 33)),
    y: b64uEncode(rawPub.subarray(33, 65)),
    d: vapid.privateKey
  };
  const keyObj = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${body}`), {
    key: keyObj,
    dsaEncoding: 'ieee-p1363'
  });
  return `${header}.${body}.${b64uEncode(sig)}`;
}

function encryptWebPushPayload(payloadString, subscription) {
  const uaPublic = b64uDecode(subscription.keys.p256dh);
  const authSecret = b64uDecode(subscription.keys.auth);

  const localEcdh = crypto.createECDH('prime256v1');
  localEcdh.generateKeys();
  const asPublic = localEcdh.getPublicKey();
  const sharedSecret = localEcdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);

  // RFC 8291 key derivation via built-in HKDF-SHA256
  const prkKeyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, prkKeyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const plaintext = Buffer.concat([Buffer.from(payloadString, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.allocUnsafe(4);
  rs.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic]);
  return Buffer.concat([header, encrypted]);
}

async function sendWebPushNotification(subscription, payloadObj, vapid) {
  const jwt = signVapidJwt(subscription.endpoint, vapid);
  const body = encryptWebPushPayload(JSON.stringify(payloadObj), subscription);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(subscription.endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        TTL: '60',
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`
      },
      body
    });
    return { ok: res.ok, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  RealtimeHub,
  encodeWsFrame,
  decodeWsFrames,
  buildBallEnvelope,
  createOrLoadVapidKeys,
  signVapidJwt,
  encryptWebPushPayload,
  sendWebPushNotification
};
