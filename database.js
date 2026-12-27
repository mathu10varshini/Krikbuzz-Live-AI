'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cricket = require('./cricket');

let SqliteDatabase = null;
try {
  const sqlite = require('node:sqlite');
  SqliteDatabase = sqlite.DatabaseSync || sqlite.Database || null;
} catch {
  SqliteDatabase = null;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const stored = Buffer.from(keyHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function createDemoMatchTemplate(cycle = 1) {
  return cricket.createMatch({
    id: 'demo',
    title: `India vs Australia — Live Demo T20${cycle > 1 ? ` (Match #${cycle})` : ''}`,
    series: 'Krikbuzz Live Continuous Series 2026',
    venue: 'M. Chinnaswamy Stadium, Bengaluru',
    format: 'T20',
    oversPerInnings: 20,
    tossWinner: 'teamA',
    tossDecision: 'bat',
    teamA: {
      name: 'India',
      shortName: 'IND',
      color: '#0ea5e9',
      players: [
        'Y. Jaiswal',
        'A. Sharma',
        'S. Yadav',
        'T. Varma',
        'H. Pandya',
        'R. Singh',
        'A. Patel',
        'W. Sundar',
        'A. Singh',
        'J. Bumrah',
        'V. Chakravarthy'
      ]
    },
    teamB: {
      name: 'Australia',
      shortName: 'AUS',
      color: '#f59e0b',
      players: [
        'T. Head',
        'M. Marsh',
        'J. Inglis',
        'G. Maxwell',
        'M. Stoinis',
        'T. David',
        'A. Hardie',
        'P. Cummins',
        'M. Starc',
        'A. Zampa',
        'J. Hazlewood'
      ]
    }
  });
}

function seedDemoMatches(aiEngine) {
  const matches = [];

  // 1. Exact required match ID "demo" (live continuous simulation match)
  const demo = createDemoMatchTemplate(1);
  const introOvers = [
    [0, 4, 1, 0, 2, 1],
    [4, 0, 6, 1, 0, 1],
    [1, 1, 4, 0, 2, 'W']
  ];
  const introBowlers = ['M. Starc', 'J. Hazlewood', 'P. Cummins'];
  for (let ov = 0; ov < introOvers.length; ov += 1) {
    const seqArr = introOvers[ov];
    const nextB = introBowlers[(ov + 1) % introBowlers.length];
    for (let bi = 0; bi < seqArr.length; bi += 1) {
      const ev = seqArr[bi];
      const payload =
        ev === 'W'
          ? {
              runs: 0,
              isWicket: true,
              wicketType: 'caught',
              fielder: 'G. Maxwell',
              nextBowler: bi === seqArr.length - 1 ? nextB : null
            }
          : { runs: ev, nextBowler: bi === seqArr.length - 1 ? nextB : null };
      const { ball, innings } = cricket.recordBall(demo, payload);
      ball.commentary = aiEngine
        ? aiEngine.generateLocalCommentary(demo, ball, innings)
        : `Delivery: ${ball.label}`;
    }
  }
  demo.cycle = 1;
  matches.push(demo);

  // 2. Live ODI showcase match
  const engSa = cricket.createMatch({
    id: 'eng-sa-odi-live',
    title: 'England vs South Africa — 2nd ODI',
    series: 'Royal London ODI Series 2026',
    venue: "Lord's Cricket Ground, London",
    format: 'ODI',
    oversPerInnings: 50,
    tossWinner: 'teamA',
    tossDecision: 'bat',
    teamA: {
      name: 'England',
      shortName: 'ENG',
      color: '#ef4444',
      players: [
        'P. Salt', 'B. Duckett', 'J. Root', 'H. Brook', 'J. Buttler',
        'L. Livingstone', 'S. Curran', 'A. Rashid', 'J. Archer', 'M. Wood', 'R. Topley'
      ]
    },
    teamB: {
      name: 'South Africa',
      shortName: 'SA',
      color: '#16a34a',
      players: [
        'Q. de Kock', 'T. Bavuma', 'R. van der Dussen', 'A. Markram', 'H. Klaasen',
        'D. Miller', 'M. Jansen', 'K. Maharaj', 'K. Rabada', 'A. Nortje', 'L. Ngidi'
      ]
    }
  });
  const engOvers = [
    [0, 1, 0, 4, 0, 0],
    [1, 0, 2, 0, 1, 4],
    [0, 0, 4, 1, 0, 1],
    [2, 1, 0, 0, 'W', 0]
  ];
  const saBowlers = ['K. Rabada', 'M. Jansen', 'A. Nortje', 'L. Ngidi'];
  for (let ov = 0; ov < engOvers.length; ov += 1) {
    const nextB = saBowlers[(ov + 1) % saBowlers.length];
    for (let bi = 0; bi < engOvers[ov].length; bi += 1) {
      const ev = engOvers[ov][bi];
      const payload =
        ev === 'W'
          ? { runs: 0, isWicket: true, wicketType: 'caught', fielder: 'Q. de Kock', nextBowler: bi === 5 ? nextB : null }
          : { runs: ev, nextBowler: bi === 5 ? nextB : null };
      const { ball, innings } = cricket.recordBall(engSa, payload);
      ball.commentary = aiEngine ? aiEngine.generateLocalCommentary(engSa, ball, innings) : ball.label;
    }
  }
  matches.push(engSa);

  // 3. Completed T10 showcase match
  const pakNz = cricket.createMatch({
    id: 'pak-nz-t10-final',
    title: 'Pakistan vs New Zealand — T10 Final',
    series: 'Champions T10 Cup 2026',
    venue: 'Dubai International Stadium',
    format: 'T10',
    oversPerInnings: 2,
    tossWinner: 'teamA',
    tossDecision: 'bat',
    teamA: {
      name: 'Pakistan',
      shortName: 'PAK',
      color: '#10b981',
      players: [
        'B. Azam', 'M. Rizwan', 'F. Zaman', 'S. Ayub', 'I. Ahmed',
        'S. Khan', 'I. Wasim', 'S. Afridi', 'N. Shah', 'H. Rauf', 'A. Ahmed'
      ]
    },
    teamB: {
      name: 'New Zealand',
      shortName: 'NZ',
      color: '#64748b',
      players: [
        'F. Allen', 'D. Conway', 'K. Williamson', 'G. Phillips', 'D. Mitchell',
        'M. Bracewell', 'J. Neesham', 'M. Santner', 'T. Boult', 'T. Southee', 'L. Ferguson'
      ]
    }
  });
  for (const seq of [[4, 1, 6, 0, 2, 1], [6, 0, 'W', 4, 2, 1]]) {
    for (const ev of seq) {
      const payload = ev === 'W' ? { runs: 0, isWicket: true, wicketType: 'caught', fielder: 'G. Phillips' } : { runs: ev };
      const { ball, innings } = cricket.recordBall(pakNz, payload);
      ball.commentary = aiEngine ? aiEngine.generateLocalCommentary(pakNz, ball, innings) : ball.label;
    }
  }
  cricket.startNextInnings(pakNz, {
    openingStriker: 'F. Allen',
    openingNonStriker: 'D. Conway',
    openingBowler: 'S. Afridi'
  });
  for (const seq of [[6, 4, 1, 6, 4, 1], [6, 4]]) {
    for (const ev of seq) {
      if (pakNz.status === 'completed') break;
      const { ball, innings } = cricket.recordBall(pakNz, { runs: ev });
      ball.commentary = aiEngine ? aiEngine.generateLocalCommentary(pakNz, ball, innings) : ball.label;
    }
  }
  matches.push(pakNz);

  return matches;
}

class MatchDatabase {
  constructor(options = {}) {
    this.dbPath = options.dbPath || path.join(process.cwd(), 'data', 'krikbuzz.db');
    this.useSqlite = options.useSqlite !== false && Boolean(SqliteDatabase);
    this.db = null;
    this.backend = this.useSqlite ? 'node:sqlite' : 'json-file';
    this.jsonPath = this.dbPath.replace(/\.db$/i, '') + '.json';
    this.mem = {
      matches: new Map(),
      seqCounters: new Map(),
      deliveries: [],
      users: new Map(),
      predictions: new Map(),
      leaderboard: new Map(),
      chat: [],
      pushSubscriptions: new Map(),
      aiQuotaUsage: new Map(),
      aiCache: new Map()
    };
  }

  init({ seed = true, aiEngine = null } = {}) {
    const dir = path.dirname(this.dbPath);
    fs.mkdirSync(dir, { recursive: true });

    if (this.useSqlite) {
      this.db = new SqliteDatabase(this.dbPath);
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS matches (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          series TEXT,
          venue TEXT,
          format TEXT NOT NULL,
          status TEXT NOT NULL,
          result TEXT,
          last_seq INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          state_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_matches_status ON matches(status);
        CREATE INDEX IF NOT EXISTS idx_matches_updated ON matches(updated_at DESC);

        CREATE TABLE IF NOT EXISTS seq_counters (
          match_id TEXT PRIMARY KEY,
          last_seq INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS deliveries (
          id TEXT PRIMARY KEY,
          match_id TEXT NOT NULL,
          innings_number INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          over_num INTEGER NOT NULL,
          ball_in_over INTEGER NOT NULL,
          label TEXT NOT NULL,
          runs INTEGER NOT NULL,
          bat_runs INTEGER NOT NULL DEFAULT 0,
          extra_runs INTEGER NOT NULL DEFAULT 0,
          is_wicket INTEGER NOT NULL DEFAULT 0,
          extra_type TEXT,
          batter TEXT,
          bowler TEXT,
          commentary TEXT,
          commentary_provider TEXT,
          timestamp TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_match_seq ON deliveries(match_id, seq);
        CREATE INDEX IF NOT EXISTS idx_deliveries_match_comm ON deliveries(match_id, innings_number, seq DESC);

        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('fan', 'admin')),
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS predictions (
          id TEXT PRIMARY KEY,
          match_id TEXT NOT NULL,
          match_cycle INTEGER NOT NULL DEFAULT 1,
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
          UNIQUE(match_id, match_cycle, innings_number, over_number, user_id)
        );

        CREATE TABLE IF NOT EXISTS leaderboard (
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
        CREATE INDEX IF NOT EXISTS idx_leaderboard_rank ON leaderboard(match_id, total_points DESC, exact_hits DESC);

        CREATE TABLE IF NOT EXISTS chat_messages (
          id TEXT PRIMARY KEY,
          match_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          username TEXT NOT NULL,
          role TEXT NOT NULL,
          message TEXT NOT NULL,
          moderation_provider TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_match_time ON chat_messages(match_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS push_subscriptions (
          endpoint TEXT PRIMARY KEY,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          match_id TEXT,
          user_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_push_match ON push_subscriptions(match_id);

        CREATE TABLE IF NOT EXISTS ai_quota_usage (
          model TEXT NOT NULL,
          day_utc TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (model, day_utc)
        );

        CREATE TABLE IF NOT EXISTS ai_cache (
          cache_key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      this.ensureMatchColumns();
      this.migratePredictionsTable();
    } else if (fs.existsSync(this.jsonPath)) {
      this.loadJsonFallback();
    }

    // Provision administrator strictly from environment variables (no hardcoded default password).
    // Rotate or disable any legacy insecure admin@krikbuzz.live/admin123 account automatically.
    const legacyAdmin = this.getUserByEmail('admin@krikbuzz.live');
    if (legacyAdmin && verifyPassword('admin123', legacyAdmin.password_hash)) {
      if (this.useSqlite) {
        this.db.prepare('DELETE FROM users WHERE id = ?').run(legacyAdmin.id);
      } else {
        this.mem.users.delete(legacyAdmin.id);
        this.flushJson();
      }
      console.warn('[SECURITY] Removed insecure legacy default admin@krikbuzz.live account.');
    }

    const envAdminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const envAdminPassword = process.env.ADMIN_PASSWORD || '';
    const envAdminName = (process.env.ADMIN_NAME || 'Administrator').trim();
    if (envAdminEmail && envAdminPassword) {
      if (envAdminPassword === 'admin123' || envAdminPassword.length < 8) {
        console.warn('[SECURITY] Refusing to provision admin with weak ADMIN_PASSWORD (min 8 chars, not "admin123").');
      } else {
        const existingAdmin = this.getUserByEmail(envAdminEmail);
        if (!existingAdmin) {
          this.createUser({
            username: envAdminName,
            email: envAdminEmail,
            password: envAdminPassword,
            role: 'admin'
          });
        } else if (!verifyPassword(envAdminPassword, existingAdmin.password_hash) || existingAdmin.role !== 'admin') {
          const newHash = hashPassword(envAdminPassword);
          if (this.useSqlite) {
            this.db
              .prepare('UPDATE users SET password_hash = ?, role = \'admin\', username = ? WHERE id = ?')
              .run(newHash, envAdminName, existingAdmin.id);
          } else {
            existingAdmin.password_hash = newHash;
            existingAdmin.role = 'admin';
            existingAdmin.username = envAdminName;
            this.flushJson();
          }
        }
      }
    }

    if (seed && this.countMatches() === 0) {
      const demos = seedDemoMatches(aiEngine);
      for (const m of demos) {
        this.saveMatch(m, { assignSeq: true });
      }
    } else if (seed && !this.getMatch('demo')) {
      const demo = createDemoMatchTemplate(1);
      demo.cycle = 1;
      this.saveMatch(demo, { assignSeq: true });
    }
  }

  ensureMatchColumns() {
    if (!this.useSqlite) return;
    const matchCols = this.db.prepare('PRAGMA table_info(matches)').all().map((c) => c.name);
    if (!matchCols.includes('last_seq')) {
      this.db.exec('ALTER TABLE matches ADD COLUMN last_seq INTEGER NOT NULL DEFAULT 0');
    }
    const delivCols = this.db.prepare('PRAGMA table_info(deliveries)').all().map((c) => c.name);
    if (!delivCols.includes('bat_runs')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN bat_runs INTEGER NOT NULL DEFAULT 0');
    }
    if (!delivCols.includes('extra_runs')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN extra_runs INTEGER NOT NULL DEFAULT 0');
    }
    if (!delivCols.includes('commentary_provider')) {
      this.db.exec('ALTER TABLE deliveries ADD COLUMN commentary_provider TEXT');
    }
  }

  /**
   * Idempotent, transactional SQLite migration adding `match_cycle` to `predictions`
   * and rebuilding the table to replace the obsolete UNIQUE constraint with:
   *   UNIQUE(match_id, match_cycle, innings_number, over_number, user_id)
   *
   * Historical pre-migration rows whose exact cycle is unknown are assigned
   * `match_cycle = 0` conservatively so they are preserved verbatim, never collide
   * with active cycles (>= 1), and can never be re-scored accidentally.
   */
  migratePredictionsTable() {
    if (!this.useSqlite) return;

    const tableInfo = this.db.prepare('PRAGMA table_info(predictions)').all();
    const hasMatchCycle = tableInfo.some((c) => c.name === 'match_cycle');
    const ddlRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'predictions'")
      .get();
    const ddl = String(ddlRow?.sql || '').replace(/\s+/g, ' ');
    const hasNewUnique = /UNIQUE\s*\(\s*match_id\s*,\s*match_cycle\s*,\s*innings_number\s*,\s*over_number\s*,\s*user_id\s*\)/i.test(ddl);

    if (hasMatchCycle && hasNewUnique) {
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_predictions_lookup ON predictions(match_id, match_cycle, innings_number, over_number, status)'
      );
      return;
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DROP TABLE IF EXISTS predictions_new');
      this.db.exec(`
        CREATE TABLE predictions_new (
          id TEXT PRIMARY KEY,
          match_id TEXT NOT NULL,
          match_cycle INTEGER NOT NULL DEFAULT 1,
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
          UNIQUE(match_id, match_cycle, innings_number, over_number, user_id)
        )
      `);

      const copyCycleExpr = hasMatchCycle ? 'COALESCE(match_cycle, 0)' : '0';
      this.db.exec(`
        INSERT INTO predictions_new (
          id, match_id, match_cycle, innings_number, over_number, user_id, username,
          bucket, status, actual_runs, actual_bucket, points, created_at, scored_at
        )
        SELECT
          id, match_id, ${copyCycleExpr}, innings_number, over_number, user_id, username,
          bucket, status, actual_runs, actual_bucket, points, created_at, scored_at
        FROM predictions
      `);

      this.db.exec('DROP TABLE predictions');
      this.db.exec('ALTER TABLE predictions_new RENAME TO predictions');
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_predictions_lookup ON predictions(match_id, match_cycle, innings_number, over_number, status)'
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  loadJsonFallback() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.jsonPath, 'utf8'));
      for (const m of raw.matches || []) this.mem.matches.set(m.id, m);
      for (const [k, v] of Object.entries(raw.seqCounters || {})) this.mem.seqCounters.set(k, v);
      this.mem.deliveries = raw.deliveries || [];
      for (const u of raw.users || []) this.mem.users.set(u.id, u);
      // Conservative migration for JSON fallback: unknown legacy cycle -> 0
      for (const p of raw.predictions || []) {
        const cycle = Number.isInteger(Number(p.match_cycle)) ? Number(p.match_cycle) : 0;
        this.mem.predictions.set(p.id, { ...p, match_cycle: cycle });
      }
      for (const l of raw.leaderboard || []) this.mem.leaderboard.set(`${l.match_id}:${l.user_id}`, l);
      this.mem.chat = raw.chat || [];
      for (const s of raw.pushSubscriptions || []) this.mem.pushSubscriptions.set(s.endpoint, s);
      for (const q of raw.aiQuotaUsage || []) this.mem.aiQuotaUsage.set(`${q.model}:${q.day_utc}`, q);
      for (const c of raw.aiCache || []) this.mem.aiCache.set(c.cache_key, c);
    } catch {
      // start fresh
    }
  }

  flushJson() {
    const tmp = `${this.jsonPath}.tmp`;
    const payload = JSON.stringify({
      updatedAt: new Date().toISOString(),
      matches: Array.from(this.mem.matches.values()),
      seqCounters: Object.fromEntries(this.mem.seqCounters.entries()),
      deliveries: this.mem.deliveries,
      users: Array.from(this.mem.users.values()),
      predictions: Array.from(this.mem.predictions.values()),
      leaderboard: Array.from(this.mem.leaderboard.values()),
      chat: this.mem.chat,
      pushSubscriptions: Array.from(this.mem.pushSubscriptions.values()),
      aiQuotaUsage: Array.from(this.mem.aiQuotaUsage.values()),
      aiCache: Array.from(this.mem.aiCache.values())
    });
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.jsonPath);
  }

  /* ---- Persistent Monotonic Sequence Numbers ---- */
  getLastSeq(matchId) {
    if (this.useSqlite) {
      const row = this.db.prepare('SELECT last_seq FROM seq_counters WHERE match_id = ?').get(matchId);
      if (row) return Number(row.last_seq || 0);
      const dRow = this.db.prepare('SELECT MAX(seq) AS max_seq FROM deliveries WHERE match_id = ?').get(matchId);
      return Number(dRow?.max_seq || 0);
    }
    return Number(this.mem.seqCounters.get(matchId) || 0);
  }

  nextSeq(matchId) {
    const current = this.getLastSeq(matchId);
    const next = current + 1;
    if (this.useSqlite) {
      this.db
        .prepare(
          `INSERT INTO seq_counters (match_id, last_seq) VALUES (?, ?)
           ON CONFLICT(match_id) DO UPDATE SET last_seq = MAX(seq_counters.last_seq, excluded.last_seq)`
        )
        .run(matchId, next);
      return next;
    }
    this.mem.seqCounters.set(matchId, next);
    return next;
  }

  /* ---- Users & Auth ---- */
  createUser({ username, email, password, role = 'fan' }) {
    const cleanUsername = String(username || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanRole = role === 'admin' ? 'admin' : 'fan';
    if (!cleanUsername || !cleanEmail || !password) {
      throw new Error('username, email, and password are required');
    }
    if (this.getUserByEmail(cleanEmail)) {
      const err = new Error('Email is already registered');
      err.statusCode = 409;
      throw err;
    }
    // Guarantee unique username handle even if multiple fans choose the same display name
    let finalUsername = cleanUsername;
    if (this.getUserByUsername(finalUsername)) {
      if (cleanRole === 'admin') {
        finalUsername = cleanUsername;
      } else {
        finalUsername = `${cleanUsername}_${crypto.randomBytes(2).toString('hex')}`;
      }
    }

    const user = {
      id: crypto.randomUUID(),
      username: finalUsername,
      email: cleanEmail,
      password_hash: hashPassword(password),
      role: cleanRole,
      created_at: new Date().toISOString()
    };

    if (this.useSqlite) {
      this.db
        .prepare(
          'INSERT INTO users (id, username, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(user.id, user.username, user.email, user.password_hash, user.role, user.created_at);
    } else {
      this.mem.users.set(user.id, user);
      this.flushJson();
    }

    return {
      id: user.id,
      name: user.username,
      username: user.username,
      email: user.email,
      role: user.role,
      createdAt: user.created_at
    };
  }

  getUserByEmail(email) {
    const key = String(email || '').trim().toLowerCase();
    if (this.useSqlite) {
      return this.db.prepare('SELECT * FROM users WHERE email = ?').get(key) || null;
    }
    for (const u of this.mem.users.values()) {
      if (u.email === key) return u;
    }
    return null;
  }

  getUserByUsername(username) {
    const key = String(username || '').trim().toLowerCase();
    if (this.useSqlite) {
      return this.db.prepare('SELECT * FROM users WHERE LOWER(username) = ?').get(key) || null;
    }
    for (const u of this.mem.users.values()) {
      if (u.username.toLowerCase() === key) return u;
    }
    return null;
  }

  getUserById(id) {
    if (this.useSqlite) {
      return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
    }
    return this.mem.users.get(id) || null;
  }

  /* ---- Matches & Deliveries ---- */
  countMatches() {
    if (this.useSqlite) {
      const row = this.db.prepare('SELECT COUNT(*) AS count FROM matches').get();
      return Number(row ? row.count : 0);
    }
    return this.mem.matches.size;
  }

  saveMatch(match, { assignSeq = true, appendOnlyDelivery = null } = {}) {
    cricket.recomputeMatch(match);

    if (assignSeq) {
      for (const inn of match.innings) {
        for (const b of inn.balls) {
          if (b.type === 'swap_strike') continue;
          if (!Number.isInteger(b.seq) || b.seq <= 0) {
            b.seq = this.nextSeq(match.id);
          }
        }
      }
    }

    match.lastSeq = this.getLastSeq(match.id);

    if (this.useSqlite) {
      const upsert = this.db.prepare(`
        INSERT INTO matches (id, title, series, venue, format, status, result, last_seq, created_at, updated_at, state_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          series = excluded.series,
          venue = excluded.venue,
          format = excluded.format,
          status = excluded.status,
          result = excluded.result,
          last_seq = MAX(matches.last_seq, excluded.last_seq),
          updated_at = excluded.updated_at,
          state_json = excluded.state_json
      `);
      const insertDeliv = this.db.prepare(`
        INSERT OR REPLACE INTO deliveries (
          id, match_id, innings_number, seq, over_num, ball_in_over,
          label, runs, bat_runs, extra_runs, is_wicket, extra_type,
          batter, bowler, commentary, commentary_provider, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      this.db.exec('BEGIN');
      try {
        upsert.run(
          match.id,
          match.title,
          match.series || '',
          match.venue || '',
          match.format,
          match.status,
          match.result || null,
          match.lastSeq,
          match.createdAt,
          match.updatedAt,
          JSON.stringify(match)
        );

        if (appendOnlyDelivery) {
          const b = appendOnlyDelivery.ball;
          insertDeliv.run(
            b.id,
            match.id,
            appendOnlyDelivery.inningsNumber,
            b.seq,
            b.over || 0,
            b.ballInOver || 0,
            b.label || String(b.runs || 0),
            b.runs || 0,
            b.batRuns || 0,
            b.extraRuns || 0,
            b.isWicket ? 1 : 0,
            b.extraType || null,
            b.batter || '',
            b.bowler || '',
            b.commentary || '',
            b.commentaryProvider || null,
            b.timestamp || match.updatedAt
          );
        } else {
          for (const inn of match.innings) {
            for (const b of inn.balls) {
              if (b.type === 'swap_strike') continue;
              insertDeliv.run(
                b.id,
                match.id,
                inn.number,
                b.seq,
                b.over || 0,
                b.ballInOver || 0,
                b.label || String(b.runs || 0),
                b.runs || 0,
                b.batRuns || 0,
                b.extraRuns || 0,
                b.isWicket ? 1 : 0,
                b.extraType || null,
                b.batter || '',
                b.bowler || '',
                b.commentary || '',
                b.commentaryProvider || null,
                b.timestamp || match.updatedAt
              );
            }
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
      return match;
    }

    this.mem.matches.set(match.id, match);
    if (appendOnlyDelivery) {
      const b = appendOnlyDelivery.ball;
      this.mem.deliveries.push({
        id: b.id,
        match_id: match.id,
        innings_number: appendOnlyDelivery.inningsNumber,
        seq: b.seq,
        over_num: b.over || 0,
        ball_in_over: b.ballInOver || 0,
        label: b.label || String(b.runs || 0),
        runs: b.runs || 0,
        bat_runs: b.batRuns || 0,
        extra_runs: b.extraRuns || 0,
        is_wicket: b.isWicket ? 1 : 0,
        extra_type: b.extraType || null,
        batter: b.batter || '',
        bowler: b.bowler || '',
        commentary: b.commentary || '',
        commentary_provider: b.commentaryProvider || null,
        timestamp: b.timestamp || match.updatedAt
      });
    } else {
      const seen = new Set(this.mem.deliveries.map((d) => `${d.match_id}:${d.seq}`));
      for (const inn of match.innings) {
        for (const b of inn.balls) {
          if (b.type === 'swap_strike') continue;
          const k = `${match.id}:${b.seq}`;
          if (!seen.has(k)) {
            seen.add(k);
            this.mem.deliveries.push({
              id: b.id,
              match_id: match.id,
              innings_number: inn.number,
              seq: b.seq,
              over_num: b.over || 0,
              ball_in_over: b.ballInOver || 0,
              label: b.label || String(b.runs || 0),
              runs: b.runs || 0,
              bat_runs: b.batRuns || 0,
              extra_runs: b.extraRuns || 0,
              is_wicket: b.isWicket ? 1 : 0,
              extra_type: b.extraType || null,
              batter: b.batter || '',
              bowler: b.bowler || '',
              commentary: b.commentary || '',
              commentary_provider: b.commentaryProvider || null,
              timestamp: b.timestamp || match.updatedAt
            });
          }
        }
      }
    }
    this.flushJson();
    return match;
  }

  recordDeliveryAndPersist(match, ball, innings) {
    if (!Number.isInteger(ball.seq) || ball.seq <= 0) {
      ball.seq = this.nextSeq(match.id);
    }
    match.lastSeq = Math.max(match.lastSeq || 0, ball.seq);
    return this.saveMatch(match, {
      assignSeq: false,
      appendOnlyDelivery: { ball, inningsNumber: innings.number }
    });
  }

  updateDeliveryCommentary(matchId, seq, commentary, provider = 'local') {
    if (this.useSqlite) {
      this.db
        .prepare(
          'UPDATE deliveries SET commentary = ?, commentary_provider = ? WHERE match_id = ? AND seq = ?'
        )
        .run(commentary, provider, matchId, Number(seq));
    } else {
      const found = this.mem.deliveries.find(
        (d) => d.match_id === matchId && d.seq === Number(seq)
      );
      if (found) {
        found.commentary = commentary;
        found.commentary_provider = provider;
      }
    }

    const match = this.getMatch(matchId);
    if (!match) return null;
    for (const inn of match.innings) {
      const ball = inn.balls.find((b) => b.seq === Number(seq));
      if (ball) {
        ball.commentary = commentary;
        ball.commentaryProvider = provider;
        cricket.recomputeMatch(match);
        if (this.useSqlite) {
          this.db
            .prepare('UPDATE matches SET state_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(match), new Date().toISOString(), matchId);
        } else {
          this.mem.matches.set(matchId, match);
          this.flushJson();
        }
        return ball;
      }
    }
    return null;
  }

  deleteDeliveryBySeq(matchId, seq) {
    if (this.useSqlite) {
      this.db
        .prepare('DELETE FROM deliveries WHERE match_id = ? AND seq = ?')
        .run(matchId, Number(seq));
    } else {
      this.mem.deliveries = this.mem.deliveries.filter(
        (d) => !(d.match_id === matchId && d.seq === Number(seq))
      );
      this.flushJson();
    }
  }

  getDeliveriesSince(matchId, sinceSeq = 0, limit = 500) {
    const safeSince = Math.max(0, Number(sinceSeq) || 0);
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 500));
    if (this.useSqlite) {
      const rows = this.db
        .prepare(
          `SELECT id, innings_number, seq, over_num, ball_in_over, label, runs, bat_runs,
                  extra_runs, is_wicket, extra_type, batter, bowler, commentary, commentary_provider, timestamp
           FROM deliveries
           WHERE match_id = ? AND seq > ?
           ORDER BY seq ASC
           LIMIT ?`
        )
        .all(matchId, safeSince, safeLimit);
      return rows.map((r) => ({
        id: r.id,
        innings: r.innings_number,
        seq: r.seq,
        over: r.over_num,
        ballInOver: r.ball_in_over,
        oversDisplay: `${r.over_num}.${r.ball_in_over}`,
        label: r.label,
        runs: r.runs,
        batRuns: r.bat_runs,
        extraRuns: r.extra_runs,
        isWicket: Boolean(r.is_wicket),
        extraType: r.extra_type,
        batter: r.batter,
        bowler: r.bowler,
        commentary: r.commentary,
        commentaryProvider: r.commentary_provider,
        timestamp: r.timestamp
      }));
    }
    return this.mem.deliveries
      .filter((d) => d.match_id === matchId && d.seq > safeSince)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, safeLimit)
      .map((r) => ({
        id: r.id,
        innings: r.innings_number,
        seq: r.seq,
        over: r.over_num,
        ballInOver: r.ball_in_over,
        oversDisplay: `${r.over_num}.${r.ball_in_over}`,
        label: r.label,
        runs: r.runs,
        batRuns: r.bat_runs,
        extraRuns: r.extra_runs,
        isWicket: Boolean(r.is_wicket),
        extraType: r.extra_type,
        batter: r.batter,
        bowler: r.bowler,
        commentary: r.commentary,
        commentaryProvider: r.commentary_provider,
        timestamp: r.timestamp
      }));
  }

  getMatch(id) {
    if (this.useSqlite) {
      const row = this.db.prepare('SELECT state_json FROM matches WHERE id = ?').get(id);
      if (!row) return null;
      return JSON.parse(row.state_json);
    }
    const found = this.mem.matches.get(id);
    return found ? JSON.parse(JSON.stringify(found)) : null;
  }

  listMatches({ status = null, format = null } = {}) {
    let matches = [];
    if (this.useSqlite) {
      const rows = this.db
        .prepare('SELECT state_json FROM matches ORDER BY CASE WHEN id = \'demo\' THEN 0 ELSE 1 END, updated_at DESC')
        .all();
      matches = rows.map((r) => JSON.parse(r.state_json));
    } else {
      matches = Array.from(this.mem.matches.values())
        .map((m) => JSON.parse(JSON.stringify(m)))
        .sort((a, b) => (a.id === 'demo' ? -1 : b.id === 'demo' ? 1 : String(b.updatedAt).localeCompare(String(a.updatedAt))));
    }

    if (status) {
      const s = String(status).toLowerCase();
      matches = matches.filter((m) => m.status.toLowerCase() === s);
    }
    if (format) {
      const f = String(format).toUpperCase();
      matches = matches.filter((m) => m.format.toUpperCase() === f);
    }
    return matches;
  }

  deleteMatch(id) {
    if (this.useSqlite) {
      this.db.prepare('DELETE FROM deliveries WHERE match_id = ?').run(id);
      const info = this.db.prepare('DELETE FROM matches WHERE id = ?').run(id);
      return Number(info.changes || 0) > 0;
    }
    const deleted = this.mem.matches.delete(id);
    if (deleted) this.flushJson();
    return deleted;
  }

  getCommentary(matchId, { innings = null, limit = 40, offset = 0 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
    const safeOffset = Math.max(0, Number(offset) || 0);

    if (this.useSqlite) {
      const whereSql =
        innings !== null
          ? 'WHERE match_id = ? AND innings_number = ?'
          : 'WHERE match_id = ?';
      const params = innings !== null ? [matchId, Number(innings)] : [matchId];
      const rows = this.db
        .prepare(
          `SELECT innings_number, seq, over_num, ball_in_over, label, runs, is_wicket,
                  extra_type, batter, bowler, commentary, commentary_provider, timestamp
           FROM deliveries
           ${whereSql}
           ORDER BY seq DESC
           LIMIT ? OFFSET ?`
        )
        .all(...params, safeLimit, safeOffset);
      const total = this.db
        .prepare(`SELECT COUNT(*) AS count FROM deliveries ${whereSql}`)
        .get(...params);

      return {
        items: rows.map((r) => ({
          innings: r.innings_number,
          seq: r.seq,
          over: r.over_num,
          ballInOver: r.ball_in_over,
          oversDisplay: `${r.over_num}.${r.ball_in_over}`,
          label: r.label,
          runs: r.runs,
          isWicket: Boolean(r.is_wicket),
          extraType: r.extra_type,
          batter: r.batter,
          bowler: r.bowler,
          commentary: r.commentary,
          commentaryProvider: r.commentary_provider,
          timestamp: r.timestamp
        })),
        total: Number(total ? total.count : 0),
        limit: safeLimit,
        offset: safeOffset
      };
    }

    const filtered = this.mem.deliveries
      .filter((d) => d.match_id === matchId && (innings === null || d.innings_number === Number(innings)))
      .sort((a, b) => b.seq - a.seq);
    return {
      items: filtered.slice(safeOffset, safeOffset + safeLimit).map((r) => ({
        innings: r.innings_number,
        seq: r.seq,
        over: r.over_num,
        ballInOver: r.ball_in_over,
        oversDisplay: `${r.over_num}.${r.ball_in_over}`,
        label: r.label,
        runs: r.runs,
        isWicket: Boolean(r.is_wicket),
        extraType: r.extra_type,
        batter: r.batter,
        bowler: r.bowler,
        commentary: r.commentary,
        commentaryProvider: r.commentary_provider,
        timestamp: r.timestamp
      })),
      total: filtered.length,
      limit: safeLimit,
      offset: safeOffset
    };
  }

  getStoredMatchStats(matchId) {
    const match = this.getMatch(matchId);
    const inn = match ? match.innings[match.currentInnings] : null;
    const latestSeq = this.getLastSeq(matchId);
    let totalDeliveries = 0;
    let fours = 0;
    let sixes = 0;
    let wickets = 0;

    if (this.useSqlite) {
      const agg = this.db
        .prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN bat_runs = 4 THEN 1 ELSE 0 END) AS fours,
                  SUM(CASE WHEN bat_runs = 6 THEN 1 ELSE 0 END) AS sixes,
                  SUM(CASE WHEN is_wicket = 1 THEN 1 ELSE 0 END) AS wickets
           FROM deliveries WHERE match_id = ?`
        )
        .get(matchId);
      totalDeliveries = Number(agg?.total || 0);
      fours = Number(agg?.fours || 0);
      sixes = Number(agg?.sixes || 0);
      wickets = Number(agg?.wickets || 0);
    } else {
      const ds = this.mem.deliveries.filter((d) => d.match_id === matchId);
      totalDeliveries = ds.length;
      fours = ds.filter((d) => d.bat_runs === 4).length;
      sixes = ds.filter((d) => d.bat_runs === 6).length;
      wickets = ds.filter((d) => d.is_wicket).length;
    }

    return {
      totalDeliveries,
      latestSeq,
      wicketCount: inn ? inn.wickets : wickets,
      extrasTotal: inn ? inn.extras.total : 0,
      boundaries: { fours, sixes },
      leaderboardTop3: this.getLeaderboard(matchId, 3)
    };
  }

  /* ---- Predictions & Leaderboard ---- */
  createPrediction({ matchId, matchCycle = 1, inningsNumber, overNumber, userId, username, bucket }) {
    const cycle = Number.isInteger(Number(matchCycle)) && Number(matchCycle) >= 1 ? Number(matchCycle) : 1;
    const innNum = Number(inningsNumber);
    const ovNum = Number(overNumber);
    const now = new Date().toISOString();
    const id = `${matchId}:${cycle}:${innNum}:${ovNum}:${userId}`;
    const record = {
      id,
      match_id: matchId,
      match_cycle: cycle,
      innings_number: innNum,
      over_number: ovNum,
      user_id: userId,
      username,
      bucket,
      status: 'pending',
      actual_runs: null,
      actual_bucket: null,
      points: 0,
      created_at: now,
      scored_at: null
    };

    if (this.useSqlite) {
      const existing = this.db
        .prepare(
          `SELECT id FROM predictions
           WHERE match_id = ? AND match_cycle = ? AND innings_number = ? AND over_number = ? AND user_id = ?`
        )
        .get(matchId, cycle, innNum, ovNum, userId);
      if (existing) {
        const err = new Error(
          `You have already submitted a prediction for innings ${innNum}, over ${ovNum} in this match cycle`
        );
        err.statusCode = 409;
        throw err;
      }

      try {
        this.db
          .prepare(
            `INSERT INTO predictions (
              id, match_id, match_cycle, innings_number, over_number, user_id, username, bucket, status, points, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`
          )
          .run(
            record.id,
            record.match_id,
            record.match_cycle,
            record.innings_number,
            record.over_number,
            record.user_id,
            record.username,
            record.bucket,
            record.created_at
          );
      } catch (err) {
        if (/UNIQUE constraint/i.test(String(err.message))) {
          const dupErr = new Error(
            `You have already submitted a prediction for innings ${innNum}, over ${ovNum} in this match cycle`
          );
          dupErr.statusCode = 409;
          throw dupErr;
        }
        throw err;
      }
    } else {
      for (const p of this.mem.predictions.values()) {
        if (
          p.match_id === matchId &&
          Number(p.match_cycle) === cycle &&
          Number(p.innings_number) === innNum &&
          Number(p.over_number) === ovNum &&
          p.user_id === userId
        ) {
          const err = new Error(
            `You have already submitted a prediction for innings ${innNum}, over ${ovNum} in this match cycle`
          );
          err.statusCode = 409;
          throw err;
        }
      }
      this.mem.predictions.set(id, record);
      this.flushJson();
    }

    return {
      id: record.id,
      matchId: record.match_id,
      matchCycle: record.match_cycle,
      inningsNumber: record.innings_number,
      overNumber: record.over_number,
      userId: record.user_id,
      username: record.username,
      bucket: record.bucket,
      status: record.status,
      points: record.points,
      createdAt: record.created_at
    };
  }

  upsertPrediction(args) {
    return this.createPrediction(args);
  }

  getPredictions(matchId, { matchCycle = null, userId = null, inningsNumber = null, overNumber = null } = {}) {
    let rows = [];
    if (this.useSqlite) {
      let sql = 'SELECT * FROM predictions WHERE match_id = ?';
      const params = [matchId];
      if (matchCycle !== null) {
        sql += ' AND match_cycle = ?';
        params.push(Number(matchCycle));
      }
      if (userId) {
        sql += ' AND user_id = ?';
        params.push(userId);
      }
      if (inningsNumber !== null) {
        sql += ' AND innings_number = ?';
        params.push(Number(inningsNumber));
      }
      if (overNumber !== null) {
        sql += ' AND over_number = ?';
        params.push(Number(overNumber));
      }
      sql += ' ORDER BY match_cycle DESC, over_number DESC, created_at DESC';
      rows = this.db.prepare(sql).all(...params);
    } else {
      rows = Array.from(this.mem.predictions.values())
        .filter((p) => p.match_id === matchId)
        .filter((p) => matchCycle === null || Number(p.match_cycle) === Number(matchCycle))
        .filter((p) => !userId || p.user_id === userId)
        .filter((p) => inningsNumber === null || p.innings_number === Number(inningsNumber))
        .filter((p) => overNumber === null || p.over_number === Number(overNumber))
        .sort((a, b) => Number(b.match_cycle) - Number(a.match_cycle) || b.over_number - a.over_number);
    }

    return rows.map((r) => ({
      id: r.id,
      matchId: r.match_id,
      matchCycle: Number(r.match_cycle ?? 0),
      inningsNumber: r.innings_number,
      overNumber: r.over_number,
      userId: r.user_id,
      username: r.username,
      bucket: r.bucket,
      status: r.status,
      actualRuns: r.actual_runs,
      actualBucket: r.actual_bucket,
      points: r.points,
      createdAt: r.created_at,
      scoredAt: r.scored_at
    }));
  }

  getPredictionDistribution(matchId, matchCycle, inningsNumber, overNumber) {
    if (overNumber === null || overNumber === undefined) {
      return { '0-5': 0, '6-10': 0, '11+': 0, total: 0 };
    }
    const preds = this.getPredictions(matchId, { matchCycle, inningsNumber, overNumber });
    const dist = { '0-5': 0, '6-10': 0, '11+': 0, total: preds.length };
    for (const p of preds) {
      if (dist[p.bucket] !== undefined) dist[p.bucket] += 1;
    }
    return dist;
  }

  scoreOverPredictions(matchId, matchCycle, inningsNumber, overNumber, actualRuns) {
    const cycle = Number.isInteger(Number(matchCycle)) && Number(matchCycle) >= 1 ? Number(matchCycle) : 1;
    const pending = this.getPredictions(matchId, { matchCycle: cycle, inningsNumber, overNumber }).filter(
      (p) => p.status === 'pending'
    );
    if (pending.length === 0) return [];

    const scoredResults = [];
    const now = new Date().toISOString();

    if (this.useSqlite) {
      const updatePred = this.db.prepare(`
        UPDATE predictions
        SET status = 'scored', actual_runs = ?, actual_bucket = ?, points = ?, scored_at = ?
        WHERE id = ? AND match_cycle = ? AND status = 'pending'
      `);
      const upsertLb = this.db.prepare(`
        INSERT INTO leaderboard (
          match_id, user_id, username, total_points, exact_hits, close_hits, misses, predictions_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(match_id, user_id) DO UPDATE SET
          username = excluded.username,
          total_points = leaderboard.total_points + excluded.total_points,
          exact_hits = leaderboard.exact_hits + excluded.exact_hits,
          close_hits = leaderboard.close_hits + excluded.close_hits,
          misses = leaderboard.misses + excluded.misses,
          predictions_count = leaderboard.predictions_count + 1,
          updated_at = excluded.updated_at
      `);

      this.db.exec('BEGIN');
      try {
        for (const p of pending) {
          const { actualBucket, points, outcome } = cricket.scorePrediction(p.bucket, actualRuns);
          const info = updatePred.run(actualRuns, actualBucket, points, now, p.id, cycle);
          // Only increment leaderboard if this transaction transitioned pending -> scored
          if (Number(info.changes || 0) !== 1) continue;
          upsertLb.run(
            matchId,
            p.userId,
            p.username,
            points,
            outcome === 'exact' ? 1 : 0,
            outcome === 'close' ? 1 : 0,
            outcome === 'miss' ? 1 : 0,
            now
          );
          scoredResults.push({
            ...p,
            status: 'scored',
            actualRuns,
            actualBucket,
            points,
            outcome,
            scoredAt: now
          });
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
      return scoredResults;
    }

    for (const p of pending) {
      const raw = this.mem.predictions.get(p.id);
      if (!raw || Number(raw.match_cycle) !== cycle || raw.status !== 'pending') continue;
      const { actualBucket, points, outcome } = cricket.scorePrediction(p.bucket, actualRuns);
      raw.status = 'scored';
      raw.actual_runs = actualRuns;
      raw.actual_bucket = actualBucket;
      raw.points = points;
      raw.scored_at = now;
      const lbKey = `${matchId}:${p.userId}`;
      const existing = this.mem.leaderboard.get(lbKey) || {
        match_id: matchId,
        user_id: p.userId,
        username: p.username,
        total_points: 0,
        exact_hits: 0,
        close_hits: 0,
        misses: 0,
        predictions_count: 0,
        updated_at: now
      };
      existing.total_points += points;
      if (outcome === 'exact') existing.exact_hits += 1;
      else if (outcome === 'close') existing.close_hits += 1;
      else existing.misses += 1;
      existing.predictions_count += 1;
      existing.updated_at = now;
      this.mem.leaderboard.set(lbKey, existing);
      scoredResults.push({ ...p, status: 'scored', actualRuns, actualBucket, points, outcome, scoredAt: now });
    }
    this.flushJson();
    return scoredResults;
  }

  getLeaderboard(matchId = null, limit = 25) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    let rows = [];
    if (this.useSqlite) {
      if (matchId) {
        rows = this.db
          .prepare(
            `SELECT user_id, username, total_points, exact_hits, close_hits, misses, predictions_count, updated_at
             FROM leaderboard
             WHERE match_id = ?
             ORDER BY total_points DESC, exact_hits DESC, updated_at ASC
             LIMIT ?`
          )
          .all(matchId, safeLimit);
      } else {
        rows = this.db
          .prepare(
            `SELECT user_id, username,
                    SUM(total_points) AS total_points,
                    SUM(exact_hits) AS exact_hits,
                    SUM(close_hits) AS close_hits,
                    SUM(misses) AS misses,
                    SUM(predictions_count) AS predictions_count,
                    MAX(updated_at) AS updated_at
             FROM leaderboard
             GROUP BY user_id, username
             ORDER BY total_points DESC, exact_hits DESC
             LIMIT ?`
          )
          .all(safeLimit);
      }
    } else {
      const grouped = new Map();
      for (const l of this.mem.leaderboard.values()) {
        if (matchId && l.match_id !== matchId) continue;
        const curr = grouped.get(l.user_id) || {
          user_id: l.user_id,
          username: l.username,
          total_points: 0,
          exact_hits: 0,
          close_hits: 0,
          misses: 0,
          predictions_count: 0,
          updated_at: l.updated_at
        };
        curr.total_points += l.total_points;
        curr.exact_hits += l.exact_hits;
        curr.close_hits += l.close_hits;
        curr.misses += l.misses;
        curr.predictions_count += l.predictions_count;
        grouped.set(l.user_id, curr);
      }
      rows = Array.from(grouped.values())
        .sort((a, b) => b.total_points - a.total_points || b.exact_hits - a.exact_hits)
        .slice(0, safeLimit);
    }

    return rows.map((r, idx) => ({
      rank: idx + 1,
      userId: r.user_id,
      username: r.username,
      totalPoints: Number(r.total_points || 0),
      exactHits: Number(r.exact_hits || 0),
      closeHits: Number(r.close_hits || 0),
      misses: Number(r.misses || 0),
      predictionsCount: Number(r.predictions_count || 0),
      accuracyPct:
        Number(r.predictions_count) > 0
          ? Number(((Number(r.exact_hits) / Number(r.predictions_count)) * 100).toFixed(1))
          : 0,
      updatedAt: r.updated_at
    }));
  }

  /* ---- Fan Chat ---- */
  saveChatMessage({ matchId, userId, username, role, message, moderationProvider = 'local-moderation' }) {
    const entry = {
      id: crypto.randomUUID(),
      match_id: matchId,
      user_id: userId,
      username,
      role,
      message: String(message).trim(),
      moderation_provider: moderationProvider,
      created_at: new Date().toISOString()
    };

    if (this.useSqlite) {
      this.db
        .prepare(
          `INSERT INTO chat_messages (id, match_id, user_id, username, role, message, moderation_provider, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.id,
          entry.match_id,
          entry.user_id,
          entry.username,
          entry.role,
          entry.message,
          entry.moderation_provider,
          entry.created_at
        );
    } else {
      this.mem.chat.push(entry);
      if (this.mem.chat.length > 500) this.mem.chat.shift();
      this.flushJson();
    }

    return {
      id: entry.id,
      matchId: entry.match_id,
      userId: entry.user_id,
      username: entry.username,
      role: entry.role,
      message: entry.message,
      moderationProvider: entry.moderation_provider,
      createdAt: entry.created_at
    };
  }

  getChatMessages(matchId, limit = 50) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    let rows = [];
    if (this.useSqlite) {
      rows = this.db
        .prepare(
          `SELECT id, match_id, user_id, username, role, message, moderation_provider, created_at
           FROM chat_messages
           WHERE match_id = ?
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .all(matchId, safeLimit)
        .reverse();
    } else {
      rows = this.mem.chat
        .filter((c) => c.match_id === matchId)
        .slice(-safeLimit);
    }
    return rows.map((r) => ({
      id: r.id,
      matchId: r.match_id,
      userId: r.user_id,
      username: r.username,
      role: r.role,
      message: r.message,
      moderationProvider: r.moderation_provider,
      createdAt: r.created_at
    }));
  }

  /* ---- Persistent AI Quota Counters & Completed-Innings Cache ---- */
  getAiDailyUsage(model, dayUtc) {
    if (this.useSqlite) {
      const row = this.db
        .prepare('SELECT count FROM ai_quota_usage WHERE model = ? AND day_utc = ?')
        .get(model, dayUtc);
      return Number(row?.count || 0);
    }
    return Number(this.mem.aiQuotaUsage.get(`${model}:${dayUtc}`)?.count || 0);
  }

  incrementAiDailyUsage(model, dayUtc) {
    const now = new Date().toISOString();
    if (this.useSqlite) {
      this.db
        .prepare(
          `INSERT INTO ai_quota_usage (model, day_utc, count, updated_at)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(model, day_utc) DO UPDATE SET
             count = ai_quota_usage.count + 1,
             updated_at = excluded.updated_at`
        )
        .run(model, dayUtc, now);
      return this.getAiDailyUsage(model, dayUtc);
    }
    const key = `${model}:${dayUtc}`;
    const curr = this.mem.aiQuotaUsage.get(key) || { model, day_utc: dayUtc, count: 0, updated_at: now };
    curr.count += 1;
    curr.updated_at = now;
    this.mem.aiQuotaUsage.set(key, curr);
    this.flushJson();
    return curr.count;
  }

  getAiCacheEntry(cacheKey) {
    if (this.useSqlite) {
      const row = this.db
        .prepare('SELECT value_json FROM ai_cache WHERE cache_key = ?')
        .get(cacheKey);
      return row ? JSON.parse(row.value_json) : null;
    }
    const found = this.mem.aiCache.get(cacheKey);
    return found ? JSON.parse(found.value_json) : null;
  }

  setAiCacheEntry(cacheKey, value) {
    const now = new Date().toISOString();
    const json = JSON.stringify(value);
    if (this.useSqlite) {
      this.db
        .prepare(
          `INSERT INTO ai_cache (cache_key, value_json, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             value_json = excluded.value_json,
             created_at = excluded.created_at`
        )
        .run(cacheKey, json, now);
      return;
    }
    this.mem.aiCache.set(cacheKey, { cache_key: cacheKey, value_json: json, created_at: now });
    this.flushJson();
  }

  /* ---- Web Push Subscriptions ---- */
  savePushSubscription({ endpoint, keys, matchId = null, userId = null }) {
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      throw new Error('Invalid PushSubscription: endpoint and keys (p256dh, auth) are required');
    }
    const row = {
      endpoint: String(endpoint),
      p256dh: String(keys.p256dh),
      auth: String(keys.auth),
      match_id: matchId || null,
      user_id: userId || null,
      created_at: new Date().toISOString()
    };
    if (this.useSqlite) {
      this.db
        .prepare(
          `INSERT INTO push_subscriptions (endpoint, p256dh, auth, match_id, user_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(endpoint) DO UPDATE SET
             p256dh = excluded.p256dh,
             auth = excluded.auth,
             match_id = excluded.match_id,
             user_id = excluded.user_id`
        )
        .run(row.endpoint, row.p256dh, row.auth, row.match_id, row.user_id, row.created_at);
    } else {
      this.mem.pushSubscriptions.set(row.endpoint, row);
      this.flushJson();
    }
    return { endpoint: row.endpoint, matchId: row.match_id, createdAt: row.created_at };
  }

  removePushSubscription(endpoint) {
    if (this.useSqlite) {
      const info = this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(String(endpoint));
      return Number(info.changes || 0) > 0;
    }
    const ok = this.mem.pushSubscriptions.delete(String(endpoint));
    if (ok) this.flushJson();
    return ok;
  }

  getPushSubscriptions(matchId = null) {
    let rows = [];
    if (this.useSqlite) {
      rows = matchId
        ? this.db
            .prepare('SELECT * FROM push_subscriptions WHERE match_id IS NULL OR match_id = ?')
            .all(matchId)
        : this.db.prepare('SELECT * FROM push_subscriptions').all();
    } else {
      rows = Array.from(this.mem.pushSubscriptions.values()).filter(
        (s) => !matchId || !s.match_id || s.match_id === matchId
      );
    }
    return rows.map((r) => ({
      endpoint: r.endpoint,
      keys: { p256dh: r.p256dh, auth: r.auth },
      matchId: r.match_id,
      userId: r.user_id
    }));
  }

  getStats() {
    let totalDeliveries = 0;
    let totalUsers = 0;
    let totalPredictions = 0;
    let totalChat = 0;
    let totalPushSubscriptions = 0;

    if (this.useSqlite) {
      totalDeliveries = Number(this.db.prepare('SELECT COUNT(*) AS c FROM deliveries').get()?.c || 0);
      totalUsers = Number(this.db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0);
      totalPredictions = Number(this.db.prepare('SELECT COUNT(*) AS c FROM predictions').get()?.c || 0);
      totalChat = Number(this.db.prepare('SELECT COUNT(*) AS c FROM chat_messages').get()?.c || 0);
      totalPushSubscriptions = Number(this.db.prepare('SELECT COUNT(*) AS c FROM push_subscriptions').get()?.c || 0);
    } else {
      totalDeliveries = this.mem.deliveries.length;
      totalUsers = this.mem.users.size;
      totalPredictions = this.mem.predictions.size;
      totalChat = this.mem.chat.length;
      totalPushSubscriptions = this.mem.pushSubscriptions.size;
    }

    return {
      backend: this.backend,
      dbPath: this.useSqlite ? this.dbPath : this.jsonPath,
      totalMatches: this.countMatches(),
      totalDeliveries,
      totalUsers,
      totalPredictions,
      totalChatMessages: totalChat,
      totalPushSubscriptions
    };
  }

  close() {
    if (this.db && typeof this.db.close === 'function') {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }
}

module.exports = {
  MatchDatabase,
  seedDemoMatches,
  createDemoMatchTemplate,
  hashPassword,
  verifyPassword
};
