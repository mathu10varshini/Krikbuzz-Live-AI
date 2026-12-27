(() => {
  'use strict';

  const STORAGE_KEYS = {
    token: 'krikbuzz-jwt',
    user: 'krikbuzz-user',
    theme: 'krikbuzz-theme',
    alerts: 'krikbuzz-wicket-alerts',
    seqPrefix: 'krikbuzz-seq-',
    matchPrefix: 'krikbuzz-cache-match-',
    scorecardPrefix: 'krikbuzz-cache-sc-'
  };

  const state = {
    token: localStorage.getItem(STORAGE_KEYS.token) || '',
    user: JSON.parse(localStorage.getItem(STORAGE_KEYS.user) || 'null'),
    alertsEnabled: localStorage.getItem(STORAGE_KEYS.alerts) === '1',
    matches: [],
    activeMatchId: null,
    activeMatch: null,
    lastSeq: 0,
    seenSeqs: new Set(),
    activeTab: 'live',
    chartInnings: 0,
    predictions: null,
    leaderboard: [],
    chatMessages: [],
    aiInsight: null,
    aiHistory: [],
    ws: null,
    sse: null,
    reconnectAttempts: 0,
    deferredInstallPrompt: null,
    recognition: null,
    isListening: false,
    swReg: null
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function showToast(msg, isError = false) {
    const el = $('toast');
    el.textContent = msg;
    el.className = isError ? 'toast error' : 'toast';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  function playWicketChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.16);
      gain.gain.setValueAtTime(0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
    } catch {
      // ignore autoplay restrictions
    }
  }

  function triggerWicketNotification(match, ball) {
    if (!ball || !ball.isWicket) return;
    playWicketChime();
    const title = `WICKET! ${match ? match.title : 'Live Cricket'}`;
    const body = ball.commentary || `${ball.batter || 'Batter'} is out (${ball.dismissal || 'W'})!`;
    showToast(`WICKET! ${body}`);

    if (!state.alertsEnabled || !('Notification' in window) || Notification.permission !== 'granted') {
      return;
    }

    const opts = { body, icon: '/icon.svg', badge: '/icon.svg', tag: `wkt-${ball.seq || Date.now()}` };
    if (state.swReg && state.swReg.showNotification) {
      state.swReg.showNotification(title, opts).catch(() => {});
    } else {
      try {
        new Notification(title, opts);
      } catch {
        // ignore
      }
    }
  }

  function getApiHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    return headers;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: {
        ...getApiHeaders(),
        ...(options.headers || {})
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  /* Offline Scorecard Persistence */
  function cacheMatchOffline(match) {
    if (!match || !match.id) return;
    try {
      const stamp = new Date().toISOString();
      localStorage.setItem(
        STORAGE_KEYS.matchPrefix + match.id,
        JSON.stringify({ match, cachedAt: stamp })
      );
      if (Number.isInteger(match.lastSeq) && match.lastSeq > 0) {
        localStorage.setItem(STORAGE_KEYS.seqPrefix + match.id, String(match.lastSeq));
      }
    } catch {
      // storage quota
    }
  }

  function readCachedMatch(matchId) {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.matchPrefix + matchId);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function updateOfflineBanner(isOffline) {
    $('offlineBanner').classList.toggle('hidden', !isOffline);
  }

  /* Auth UI */
  function renderAuthState() {
    if (state.user && state.token) {
      $('authOpenBtn').classList.add('hidden');
      $('userBadge').classList.remove('hidden');
      $('userBadgeText').textContent = `${state.user.username} (${state.user.role})`;
      $('adminRoleBadge').textContent =
        state.user.role === 'admin' ? 'Admin Authenticated' : 'Logged in as Fan (Admin required)';
    } else {
      $('authOpenBtn').classList.remove('hidden');
      $('userBadge').classList.add('hidden');
      $('adminRoleBadge').textContent = 'Requires Admin JWT';
    }
  }

  function saveAuth(token, user) {
    state.token = token;
    state.user = user;
    localStorage.setItem(STORAGE_KEYS.token, token);
    localStorage.setItem(STORAGE_KEYS.user, JSON.stringify(user));
    renderAuthState();
    loadPredictions();
  }

  function clearAuth() {
    state.token = '';
    state.user = null;
    localStorage.removeItem(STORAGE_KEYS.token);
    localStorage.removeItem(STORAGE_KEYS.user);
    renderAuthState();
    showToast('Signed out');
  }

  function ballClass(ball) {
    if (ball.isWicket) return 'ball-pill ball-W';
    if (ball.batRuns === 6) return 'ball-pill ball-6';
    if (ball.batRuns === 4) return 'ball-pill ball-4';
    if (ball.extraType) return 'ball-pill ball-extra';
    return 'ball-pill';
  }

  function setConnStatus(status, label) {
    const badge = $('connBadge');
    badge.className = `conn-badge conn-${status}`;
    $('connLabel').textContent = label;
  }

  /* Realtime: WebSocket /ws?matchId=demo&since=<seq> with SSE fallback */
  function connectRealtime() {
    cleanupRealtime();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const matchId = state.activeMatchId || 'demo';
    const since = state.lastSeq || Number(localStorage.getItem(STORAGE_KEYS.seqPrefix + matchId) || 0);
    const query = `?matchId=${encodeURIComponent(matchId)}&since=${encodeURIComponent(since)}`;

    try {
      const ws = new WebSocket(`${proto}//${location.host}/ws${query}`);
      state.ws = ws;

      ws.addEventListener('open', () => {
        state.reconnectAttempts = 0;
        updateOfflineBanner(false);
        setConnStatus('live', 'Live WS');
      });

      ws.addEventListener('message', (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          handleRealtimeEvent(msg.type || msg.event, msg);
        } catch {
          // ignore
        }
      });

      ws.addEventListener('close', () => {
        if (state.ws === ws) {
          state.ws = null;
          connectSSEFallback();
        }
      });

      ws.addEventListener('error', () => ws.close());
    } catch {
      connectSSEFallback();
    }
  }

  function connectSSEFallback() {
    if (state.sse) return;
    setConnStatus('connecting', 'Reconnecting');
    const query = state.activeMatchId ? `?matchId=${encodeURIComponent(state.activeMatchId)}` : '';
    const sse = new EventSource(`/api/stream${query}`);
    state.sse = sse;

    const events = [
      'connected',
      'ball',
      'commentary_update',
      'ball_undone',
      'match_update',
      'match_reset',
      'match_created',
      'match_deleted',
      'innings_started',
      'strike_swapped',
      'prediction_update',
      'prediction_scored',
      'leaderboard_update',
      'chat_message',
      'matches_summary'
    ];
    for (const ev of events) {
      sse.addEventListener(ev, (evt) => {
        try {
          handleRealtimeEvent(ev, JSON.parse(evt.data));
        } catch {
          // ignore
        }
      });
    }

    sse.addEventListener('open', () => {
      state.reconnectAttempts = 0;
      setConnStatus('live', 'Live SSE');
    });

    sse.addEventListener('error', () => {
      setConnStatus('offline', 'Offline');
      sse.close();
      state.sse = null;
      const delay = Math.min(12000, 1000 * Math.pow(1.6, state.reconnectAttempts));
      state.reconnectAttempts += 1;
      setTimeout(connectRealtime, delay);
    });
  }

  function cleanupRealtime() {
    if (state.ws) {
      try { state.ws.close(); } catch { /* ignore */ }
      state.ws = null;
    }
    if (state.sse) {
      try { state.sse.close(); } catch { /* ignore */ }
      state.sse = null;
    }
  }

  function subscribeRealtime(matchId) {
    const since = Number(localStorage.getItem(STORAGE_KEYS.seqPrefix + matchId) || 0);
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'subscribe', matchId, since }));
    } else if (state.sse) {
      state.sse.close();
      state.sse = null;
      connectSSEFallback();
    }
  }

  function handleRealtimeEvent(event, data) {
    if (!data) return;

    if (event === 'matches_summary' && data.summary) {
      const idx = state.matches.findIndex((m) => m.id === data.summary.id);
      if (idx >= 0) state.matches[idx] = data.summary;
      else state.matches.unshift(data.summary);
      renderMatchStrip();
      return;
    }

    if (event === 'replay_complete' && data.matchId === state.activeMatchId) {
      if (data.replayedCount > 0) {
        showToast(`Replayed ${data.replayedCount} missed delivery(s) via WS`);
      }
      if (Number.isInteger(data.latestSeq)) {
        state.lastSeq = Math.max(state.lastSeq, data.latestSeq);
        localStorage.setItem(STORAGE_KEYS.seqPrefix + data.matchId, String(state.lastSeq));
      }
      return;
    }

    if (event === 'commentary_update' && data.matchId === state.activeMatchId && state.activeMatch) {
      for (const inn of state.activeMatch.innings) {
        const ball = inn.balls.find((b) => b.seq === data.seq);
        if (ball) {
          ball.commentary = data.commentary;
          ball.commentaryProvider = data.provider;
        }
        const recent = (inn.recentBalls || []).find((b) => b.seq === data.seq);
        if (recent) {
          recent.commentary = data.commentary;
          recent.commentaryProvider = data.provider;
        }
      }
      renderLivePanels(state.activeMatch, state.activeMatch.innings[state.activeMatch.currentInnings]);
      return;
    }

    if (event === 'chat_message' && data.matchId === state.activeMatchId) {
      if (!state.chatMessages.some((m) => m.id === data.id)) {
        state.chatMessages.push(data);
        renderChat();
      }
      return;
    }

    if (event === 'leaderboard_update' && data.matchId === state.activeMatchId) {
      state.leaderboard = data.leaderboard || [];
      renderLeaderboard();
      return;
    }

    if (event === 'prediction_update' && data.matchId === state.activeMatchId) {
      if (
        state.predictions &&
        state.predictions.nextOpenOver === data.overNumber &&
        state.predictions.inningsNumber === data.inningsNumber &&
        (data.matchCycle === undefined || state.predictions.matchCycle === data.matchCycle)
      ) {
        state.predictions.distribution = data.distribution;
        renderPredictions();
      }
      return;
    }

    if (event === 'prediction_scored' && data.matchId === state.activeMatchId) {
      const mine = (data.results || []).find((r) => state.user && r.userId === state.user.id);
      if (mine) {
        showToast(`Over ${data.overNumber} scored! Actual: ${data.actualRuns} runs (+${mine.points} pts)`);
      }
      loadPredictions();
      return;
    }

    if (event === 'match_deleted' && data.matchId) {
      state.matches = state.matches.filter((m) => m.id !== data.matchId);
      if (state.activeMatchId === data.matchId && state.matches[0]) {
        selectMatch(state.matches[0].id);
      } else {
        renderMatchStrip();
      }
      return;
    }

    if (data.summary) {
      const idx = state.matches.findIndex((m) => m.id === data.summary.id);
      if (idx >= 0) state.matches[idx] = data.summary;
      else state.matches.unshift(data.summary);
      renderMatchStrip();
    }

    if (data.seq && data.matchId === state.activeMatchId) {
      state.lastSeq = Math.max(state.lastSeq, Number(data.seq));
      localStorage.setItem(STORAGE_KEYS.seqPrefix + data.matchId, String(state.lastSeq));
    }

    if (event === 'ball') {
      if (data.matchId !== state.activeMatchId) return;
      const seq = Number(data.seq || data.ball?.seq || 0);
      if (seq > 0) {
        if (state.seenSeqs.has(seq)) return;
        state.seenSeqs.add(seq);
        if (state.seenSeqs.size > 2000) {
          state.seenSeqs.delete(state.seenSeqs.values().next().value);
        }
        state.lastSeq = Math.max(state.lastSeq, seq);
        localStorage.setItem(STORAGE_KEYS.seqPrefix + data.matchId, String(state.lastSeq));
      }
      if (data.summary) {
        const idx = state.matches.findIndex((m) => m.id === data.summary.id);
        if (idx >= 0) state.matches[idx] = data.summary;
        else state.matches.unshift(data.summary);
        renderMatchStrip();
      }
      if (data.match) {
        state.activeMatch = data.match;
        cacheMatchOffline(data.match);
        renderActiveMatch();
      }
      if (!data.replay && data.ball && data.ball.isWicket) {
        triggerWicketNotification(state.activeMatch, data.ball);
      }
      if (state.activeTab === 'predict') loadPredictions();
      return;
    }

    if (data.match && data.match.id === state.activeMatchId) {
      state.activeMatch = data.match;
      cacheMatchOffline(data.match);
      renderActiveMatch();
      if (event === 'match_reset') {
        showToast(`Demo cycle #${data.cycle || ''} started!`);
        loadPredictions();
      } else if (event === 'innings_started') {
        loadPredictions();
      }
      if (state.activeTab === 'predict') loadPredictions();
    }
  }

  /* Data Loading */
  async function loadMatches() {
    try {
      const data = await api('/api/matches');
      updateOfflineBanner(false);
      state.matches = data.matches || [];
      renderMatchStrip();
      if (!state.activeMatchId && state.matches.length > 0) {
        const demo = state.matches.find((m) => m.id === 'demo') || state.matches[0];
        await selectMatch(demo.id);
      }
    } catch {
      updateOfflineBanner(true);
      const fallback = readCachedMatch('demo');
      if (fallback) {
        state.activeMatchId = 'demo';
        state.activeMatch = fallback.match;
        renderActiveMatch(`Offline cached snapshot (${new Date(fallback.cachedAt).toLocaleTimeString()})`);
      }
    }
  }

  async function selectMatch(matchId) {
    state.activeMatchId = matchId;
    state.lastSeq = Number(localStorage.getItem(STORAGE_KEYS.seqPrefix + matchId) || 0);
    state.seenSeqs.clear();
    state.chartInnings = 0;
    state.aiInsight = null;
    state.aiHistory = [];
    renderMatchStrip();
    subscribeRealtime(matchId);

    try {
      const data = await api(`/api/matches/${encodeURIComponent(matchId)}`);
      updateOfflineBanner(false);
      state.activeMatch = data.match;
      state.lastSeq = Math.max(state.lastSeq, data.match.lastSeq || 0);
      cacheMatchOffline(data.match);
      renderActiveMatch();
      await Promise.allSettled([loadPredictions(), loadLeaderboard(), loadChat(), loadInsight(false)]);
    } catch (err) {
      updateOfflineBanner(true);
      const cached = readCachedMatch(matchId);
      if (cached) {
        state.activeMatch = cached.match;
        renderActiveMatch(`Offline cached scorecard from ${new Date(cached.cachedAt).toLocaleString()}`);
        showToast('Showing cached offline scorecard');
      } else {
        showToast(err.message, true);
      }
    }
  }

  async function loadPredictions() {
    if (!state.activeMatchId) return;
    try {
      state.predictions = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/predictions`);
      renderPredictions();
    } catch {
      // ignore offline
    }
  }

  async function loadLeaderboard() {
    if (!state.activeMatchId) return;
    try {
      const data = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/leaderboard`);
      state.leaderboard = data.leaderboard || [];
      renderLeaderboard();
    } catch {
      // ignore
    }
  }

  async function loadChat() {
    if (!state.activeMatchId) return;
    try {
      const data = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/chat?limit=60`);
      state.chatMessages = data.messages || [];
      renderChat();
    } catch {
      // ignore
    }
  }

  async function loadInsight(showDone = false) {
    if (!state.activeMatchId) return;
    try {
      state.aiInsight = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/ai/insight`);
      renderAIInsight();
      if (showDone) showToast('AI analysis refreshed');
    } catch {
      // ignore
    }
  }

  /* Rendering */
  function renderMatchStrip() {
    const el = $('matchStrip');
    if (state.matches.length === 0) {
      el.innerHTML = '<div class="skeleton-card">No matches available.</div>';
      return;
    }

    el.innerHTML = state.matches
      .map((m) => {
        const innA = m.inningsSummary.find((i) => i.teamKey === 'teamA');
        const innB = m.inningsSummary.find((i) => i.teamKey === 'teamB');
        const statusText = m.status.replace('_', ' ').toUpperCase();
        const footer = m.result || (m.winProbability ? m.winProbability.label : m.venue);
        return `
          <button class="strip-card ${m.id === state.activeMatchId ? 'active' : ''}" data-match-id="${escapeHtml(m.id)}" type="button">
            <div class="strip-top">
              <span>${escapeHtml(m.id === 'demo' ? 'DEMO • ' : '')}${escapeHtml(m.format)} • ${escapeHtml(statusText)}</span>
              <span>${escapeHtml(m.oversPerInnings)} ov</span>
            </div>
            <div class="strip-team-row">
              <span>${escapeHtml(m.teams.teamA.shortName)}</span>
              <span class="strip-score">${innA ? `${innA.runs}/${innA.wickets}<span class="strip-overs">(${innA.overs})</span>` : '—'}</span>
            </div>
            <div class="strip-team-row">
              <span>${escapeHtml(m.teams.teamB.shortName)}</span>
              <span class="strip-score">${innB ? `${innB.runs}/${innB.wickets}<span class="strip-overs">(${innB.overs})</span>` : '—'}</span>
            </div>
            <div class="strip-footer">${escapeHtml(footer)}</div>
          </button>
        `;
      })
      .join('');

    el.querySelectorAll('[data-match-id]').forEach((btn) => {
      btn.addEventListener('click', () => selectMatch(btn.dataset.matchId));
    });
  }

  function renderActiveMatch(cacheNote = '') {
    const m = state.activeMatch;
    if (!m) return;
    const inn = m.innings[m.currentInnings];

    $('matchTitle').textContent = m.title;
    $('matchSeries').textContent = m.series;
    $('matchVenue').textContent = m.venue;
    $('matchFormatBadge').textContent = `${m.format} • ${m.oversPerInnings} ov`;
    $('matchSeqBadge').textContent = `Seq #${m.lastSeq || state.lastSeq || 0}`;

    const badge = $('matchStatusBadge');
    badge.className = `status-badge ${m.status}`;
    badge.textContent = m.status.replace('_', ' ').toUpperCase();

    $('scoreGrid').innerHTML = ['teamA', 'teamB']
      .map((key) => {
        const team = m.teams[key];
        const teamInns = m.innings.filter((i) => i.battingTeam === key);
        const latest = teamInns[teamInns.length - 1];
        const isBatting = inn && inn.battingTeam === key && !inn.isCompleted;
        return `
          <div class="score-box">
            <div class="score-team">
              <span class="team-dot" style="background:${escapeHtml(team.color)}"></span>
              <span>${escapeHtml(team.name)}</span>
              ${isBatting ? '<span class="chip">Batting</span>' : ''}
            </div>
            <div class="score-big">${latest ? `${latest.runs}/${latest.wickets}` : 'Yet to bat'}</div>
            <div class="score-sub">
              ${
                latest
                  ? `Overs ${latest.overs} • CRR ${latest.runRate}${latest.target ? ` • Target ${latest.target}` : latest.projectedScore ? ` • Proj ${latest.projectedScore}` : ''}`
                  : `Toss: ${escapeHtml(m.teams[m.tossWinner].shortName)} chose to ${escapeHtml(m.tossDecision)}`
              }
            </div>
          </div>
        `;
      })
      .join('');

    const eqBar = $('matchEquation');
    if (m.result) {
      eqBar.textContent = m.result;
      eqBar.classList.remove('hidden');
    } else if (m.status === 'innings_break' && inn) {
      eqBar.textContent = `Innings Break — ${m.teams[inn.bowlingTeam].name} need ${inn.runs + 1} runs to win.`;
      eqBar.classList.remove('hidden');
    } else if (inn && inn.target !== null) {
      eqBar.textContent = `${m.teams[inn.battingTeam].name} need ${inn.runsRemaining} runs in ${inn.ballsRemaining} balls (RRR ${inn.requiredRunRate})`;
      eqBar.classList.remove('hidden');
    } else {
      eqBar.classList.add('hidden');
    }

    const wp = m.winProbability || { teamA: 50, teamB: 50, label: 'Even' };
    $('wpTeamALabel').textContent = `${m.teams.teamA.shortName} ${wp.teamA}%`;
    $('wpTeamBLabel').textContent = `${wp.teamB}% ${m.teams.teamB.shortName}`;
    $('wpCenterLabel').textContent = wp.label;
    $('wpTeamABar').style.width = `${wp.teamA}%`;
    $('wpTeamBBar').style.width = `${wp.teamB}%`;
    $('wpTeamABar').style.background = m.teams.teamA.color;
    $('wpTeamBBar').style.background = m.teams.teamB.color;

    const recent = inn ? inn.recentBalls.slice(0, 14).reverse() : [];
    $('ballTicker').innerHTML = recent.length
      ? recent.map((b) => `<span class="${ballClass(b)}" title="#${b.seq || ''} ${escapeHtml(b.oversDisplay)}">${escapeHtml(b.label)}</span>`).join('')
      : '<span class="chip">Waiting for first ball</span>';

    $('scorecardCacheMeta').textContent =
      cacheNote || `Scorecard synced and cached offline for ${m.id} (Seq #${m.lastSeq || state.lastSeq || 0}).`;

    renderLivePanels(m, inn);
    renderScorecard(m);
    renderCharts(m);
    renderScorerDropdowns(m, inn);
    renderAIInsight();
  }

  function renderLivePanels(m, inn) {
    if (!inn) return;
    const activeBatters = [
      { obj: inn.batters[inn.striker], isStriker: true },
      { obj: inn.batters[inn.nonStriker], isStriker: false }
    ].filter((x) => x.obj);

    $('creasePanel').innerHTML = activeBatters.length
      ? `<div class="table-scroll"><table class="data-table">
          <thead><tr><th>Batter</th><th class="num">R</th><th class="num">B</th><th class="num">4s</th><th class="num">6s</th><th class="num">SR</th></tr></thead>
          <tbody>${activeBatters
            .map(({ obj, isStriker }) => `<tr><td>${escapeHtml(obj.name)} ${isStriker ? '<span class="striker-mark">*</span>' : ''}</td><td class="num"><strong>${obj.runs}</strong></td><td class="num">${obj.balls}</td><td class="num">${obj.fours}</td><td class="num">${obj.sixes}</td><td class="num">${obj.strikeRate}</td></tr>`)
            .join('')}</tbody>
        </table></div>`
      : '<p class="hero-series">No batters at the crease.</p>';

    const bowler = inn.bowlers[inn.currentBowler];
    const pship = inn.currentPartnership || { runs: 0, balls: 0 };
    $('bowlerPanel').innerHTML = `
      ${
        bowler
          ? `<div class="table-scroll"><table class="data-table">
              <thead><tr><th>Bowler</th><th class="num">O</th><th class="num">M</th><th class="num">R</th><th class="num">W</th><th class="num">Econ</th></tr></thead>
              <tbody><tr><td>${escapeHtml(bowler.name)}</td><td class="num">${bowler.overs}</td><td class="num">${bowler.maidens}</td><td class="num">${bowler.runs}</td><td class="num"><strong>${bowler.wickets}</strong></td><td class="num">${bowler.economy}</td></tr></tbody>
            </table></div>`
          : '<p class="hero-series">No active bowler yet.</p>'
      }
      <div class="stat-row">
        <div class="stat-chip"><span>Partnership</span><strong>${pship.runs} (${pship.balls})</strong></div>
        <div class="stat-chip"><span>Extras</span><strong>${inn.extras.total} (wd ${inn.extras.wides}, nb ${inn.extras.noBalls})</strong></div>
        <div class="stat-chip"><span>Run Rate</span><strong>${inn.runRate}</strong></div>
      </div>
    `;

    const balls = inn.recentBalls || [];
    $('commentaryFeed').innerHTML = balls.length
      ? balls
          .map(
            (b) => `
          <div class="comm-item">
            <div class="comm-over">${escapeHtml(b.oversDisplay)}<br><small>#${b.seq || '-'}</small></div>
            <span class="${ballClass(b)}">${escapeHtml(b.label)}</span>
            <div>
              <div class="comm-text">${escapeHtml(b.commentary || `${b.bowler} to ${b.batter}: ${b.label}`)}</div>
              <div class="comm-meta">${escapeHtml(b.bowler)} → ${escapeHtml(b.batter)}${b.commentaryProvider ? ` • ${escapeHtml(b.commentaryProvider)}` : ''}</div>
            </div>
          </div>`
          )
          .join('')
      : '<p class="hero-series">Deliveries will appear here live.</p>';
  }

  function renderScorecard(m) {
    $('scorecardContainer').innerHTML = m.innings
      .map((inn) => {
        const team = m.teams[inn.battingTeam];
        const batters = Object.values(inn.batters).sort((a, b) => a.battedAt - b.battedAt);
        const battedSet = new Set(batters.map((b) => b.name));
        const didNotBat = (inn.battingOrder || []).filter((p) => !battedSet.has(p));
        const bowlers = Object.values(inn.bowlers);

        return `
          <div class="card mt-16">
            <div class="card-head">
              <h2 class="card-title">${escapeHtml(team.name)} — Innings ${inn.number}</h2>
              <strong>${inn.runs}/${inn.wickets} (${inn.overs} ov) • CRR ${inn.runRate}</strong>
            </div>
            <div class="table-scroll">
              <table class="data-table">
                <thead><tr><th>Batter</th><th class="num">R</th><th class="num">B</th><th class="num">4s</th><th class="num">6s</th><th class="num">SR</th></tr></thead>
                <tbody>${batters
                  .map(
                    (b) => `<tr><td><strong>${escapeHtml(b.name)}</strong>${!b.isOut && (b.name === inn.striker || b.name === inn.nonStriker) ? ' <span class="striker-mark">*</span>' : ''}<span class="dismissal-text">${escapeHtml(b.isOut ? b.dismissal : 'not out')}</span></td><td class="num"><strong>${b.runs}</strong></td><td class="num">${b.balls}</td><td class="num">${b.fours}</td><td class="num">${b.sixes}</td><td class="num">${b.strikeRate}</td></tr>`
                  )
                  .join('')}</tbody>
              </table>
            </div>
            <div class="stat-row">
              <div class="stat-chip"><span>Extras</span><strong>${inn.extras.total} (wd ${inn.extras.wides}, nb ${inn.extras.noBalls}, b ${inn.extras.byes}, lb ${inn.extras.legByes})</strong></div>
              <div class="stat-chip"><span>Total</span><strong>${inn.runs}/${inn.wickets} (${inn.overs} ov)</strong></div>
            </div>
            ${didNotBat.length ? `<p class="hero-series mt-12"><strong>Yet to bat:</strong> ${escapeHtml(didNotBat.join(', '))}</p>` : ''}
            ${
              inn.fallOfWickets.length
                ? `<div class="mt-12"><span class="sub-title">Fall of Wickets</span><div class="fow-wrap">${inn.fallOfWickets
                    .map((f) => `<span class="fow-chip">${f.runs}/${f.wicket} (${escapeHtml(f.batter)}, ${f.overs})</span>`)
                    .join('')}</div></div>`
                : ''
            }
            <h3 class="sub-title mt-16">Bowling</h3>
            <div class="table-scroll">
              <table class="data-table">
                <thead><tr><th>Bowler</th><th class="num">O</th><th class="num">M</th><th class="num">R</th><th class="num">W</th><th class="num">Econ</th><th class="num">WD</th><th class="num">NB</th></tr></thead>
                <tbody>${bowlers
                  .map(
                    (bw) => `<tr><td>${escapeHtml(bw.name)}</td><td class="num">${bw.overs}</td><td class="num">${bw.maidens}</td><td class="num">${bw.runs}</td><td class="num"><strong>${bw.wickets}</strong></td><td class="num">${bw.economy}</td><td class="num">${bw.wides}</td><td class="num">${bw.noBalls}</td></tr>`
                  )
                  .join('')}</tbody>
              </table>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderPredictions() {
    const p = state.predictions;
    if (!p) return;
    const hasOpenOver = p.nextOpenOver !== null && p.nextOpenOver !== undefined && !p.isNextOverLocked;
    $('predOverBadge').textContent = hasOpenOver
      ? `Over ${p.nextOpenOver} (Inn ${p.inningsNumber})`
      : 'Predictions Closed';
    $('predLockNote').textContent = !hasOpenOver
      ? 'No upcoming overs are currently open for predictions.'
      : state.user
        ? `Open for predictions! Pick runs for Over ${p.nextOpenOver} before its first delivery.`
        : `Sign in as a fan or admin to submit your prediction for Over ${p.nextOpenOver}.`;

    const dist = p.distribution || { '0-5': 0, '6-10': 0, '11+': 0 };
    $('dist-0-5').textContent = `${dist['0-5'] || 0} picks`;
    $('dist-6-10').textContent = `${dist['6-10'] || 0} picks`;
    $('dist-11+').textContent = `${dist['11+'] || 0} picks`;

    const myActive = hasOpenOver
      ? (p.myPredictions || []).find(
          (x) =>
            x.overNumber === p.nextOpenOver &&
            x.inningsNumber === p.inningsNumber &&
            (p.matchCycle === undefined || x.matchCycle === p.matchCycle)
        )
      : null;
    document.querySelectorAll('.bucket-btn').forEach((btn) => {
      btn.disabled = !hasOpenOver || Boolean(myActive);
      btn.classList.toggle('selected', Boolean(myActive && myActive.bucket === btn.dataset.bucket));
    });

    const list = (p.myPredictions || []).slice(0, 8);
    $('myPredictionsList').innerHTML = list.length
      ? list
          .map(
            (x) => `<div class="ai-qa"><strong>Cycle #${x.matchCycle ?? 0} • Inn ${x.inningsNumber} Over ${x.overNumber}:</strong> Picked <code>${escapeHtml(x.bucket)}</code> — ${
              x.status === 'scored'
                ? `Actual <strong>${x.actualRuns}</strong> (${x.actualBucket}) • <strong>+${x.points} pts</strong>`
                : '<em>Pending</em>'
            }</div>`
          )
          .join('')
      : '<p class="hero-series">No predictions submitted yet.</p>';
  }

  function renderLeaderboard() {
    const podium = $('leaderboardPodium');
    const wrap = $('leaderboardTableWrap');
    if (!state.leaderboard.length) {
      podium.innerHTML = '';
      wrap.innerHTML = '<p class="hero-series">No scored predictions yet. Pick an upcoming over bucket to claim #1 on the podium!</p>';
      return;
    }

    const top3 = state.leaderboard.slice(0, 3);
    podium.innerHTML = top3
      .map(
        (r) => `
      <div class="podium-card podium-${r.rank}">
        <span class="podium-rank">${r.rank}</span>
        <span class="podium-name">${escapeHtml(r.username)}</span>
        <span class="podium-pts">${r.totalPoints} pts</span>
        <span class="podium-meta">${r.exactHits} exact • ${r.closeHits} close</span>
      </div>`
      )
      .join('');

    wrap.innerHTML = `
      <table class="data-table">
        <thead><tr><th>#</th><th>Player</th><th class="num">Pts</th><th class="num">Exact</th><th class="num">Close</th><th class="num">Picks</th></tr></thead>
        <tbody>${state.leaderboard
          .map(
            (r) => `<tr><td><strong>${r.rank}</strong></td><td>${escapeHtml(r.username)}</td><td class="num"><strong>${r.totalPoints}</strong></td><td class="num">${r.exactHits}</td><td class="num">${r.closeHits}</td><td class="num">${r.predictionsCount}</td></tr>`
          )
          .join('')}</tbody>
      </table>
    `;
  }

  function renderChat() {
    const box = $('chatMessages');
    if (!state.chatMessages.length) {
      box.innerHTML = '<p class="hero-series">No chat messages yet. Say hello!</p>';
      return;
    }
    box.innerHTML = state.chatMessages
      .map(
        (m) => `
      <div class="chat-msg">
        <div class="chat-msg-head">
          <span class="chat-user">${escapeHtml(m.username)}</span>
          ${m.role === 'admin' ? '<span class="chat-role-admin">[ADMIN]</span>' : ''}
          <span>${new Date(m.createdAt).toLocaleTimeString()}</span>
        </div>
        <div>${escapeHtml(m.message)}</div>
      </div>`
      )
      .join('');
    box.scrollTop = box.scrollHeight;
  }

  function renderCharts(m) {
    const toggle = $('chartInningsToggle');
    if (state.chartInnings >= m.innings.length) state.chartInnings = 0;
    toggle.innerHTML = m.innings
      .map((inn, idx) => `<button class="btn btn-sm ${idx === state.chartInnings ? 'btn-primary' : 'btn-outline'}" data-chart-inn="${idx}" type="button">${escapeHtml(m.teams[inn.battingTeam].shortName)} Inn ${inn.number}</button>`)
      .join('');
    toggle.querySelectorAll('[data-chart-inn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.chartInnings = Number(btn.dataset.chartInn);
        renderCharts(m);
      });
    });

    const inn = m.innings[state.chartInnings];
    const overs = inn ? inn.overRuns : [];
    const manBox = $('manhattanChart');
    if (!overs.length) {
      manBox.innerHTML = '<p class="hero-series">No overs yet.</p>';
    } else {
      const w = 720, h = 230, pad = { top: 24, right: 16, bottom: 32, left: 36 };
      const maxRun = Math.max(12, ...overs.map((o) => o.runs));
      const slot = (w - pad.left - pad.right) / Math.max(overs.length, 6);
      const barW = Math.max(10, Math.min(34, slot * 0.68));
      const color = m.teams[inn.battingTeam].color || '#10b981';
      const bars = overs
        .map((o, i) => {
          const x = pad.left + i * slot + (slot - barW) / 2;
          const barH = (o.runs / maxRun) * (h - pad.top - pad.bottom);
          const y = h - pad.bottom - barH;
          const dots = Array.from({ length: o.wickets }, (_, wi) => `<circle cx="${x + barW / 2}" cy="${Math.max(10, y - 9 - wi * 9)}" r="3.8" fill="#ef4444" />`).join('');
          return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, barH).toFixed(1)}" rx="4" fill="${color}" opacity="0.9"><title>Over ${o.over}: ${o.runs} runs, ${o.wickets} wkts</title></rect>${dots}<text x="${(x + barW / 2).toFixed(1)}" y="${h - 12}" text-anchor="middle" fill="#94a3b8" font-size="11">${o.over}</text>`;
        })
        .join('');
      manBox.innerHTML = `<svg viewBox="0 0 ${w} ${h}" class="chart-svg"><line x1="${pad.left}" y1="${h - pad.bottom}" x2="${w - pad.right}" y2="${h - pad.bottom}" stroke="rgba(148,163,184,0.28)" /><line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${h - pad.bottom}" stroke="rgba(148,163,184,0.28)" />${bars}</svg>`;
    }

    const wormBox = $('wormChart');
    const maxOvers = Math.max(...m.innings.map((i) => (i.overRuns.length ? i.overRuns[i.overRuns.length - 1].over : 1)), 6);
    const maxCum = Math.max(40, ...m.innings.map((i) => i.runs));
    const w = 720, h = 220, pad = { top: 20, right: 20, bottom: 30, left: 42 };
    const xPos = (ov) => pad.left + (ov / maxOvers) * (w - pad.left - pad.right);
    const yPos = (r) => h - pad.bottom - (r / maxCum) * (h - pad.top - pad.bottom);
    const lines = m.innings
      .map((i) => {
        if (!i.overRuns.length) return '';
        const pts = [[0, 0], ...i.overRuns.map((o) => [o.over, o.cumulativeRuns])];
        const pathD = pts.map(([ov, r], idx) => `${idx === 0 ? 'M' : 'L'} ${xPos(ov).toFixed(1)} ${yPos(r).toFixed(1)}`).join(' ');
        return `<path d="${pathD}" fill="none" stroke="${m.teams[i.battingTeam].color}" stroke-width="3" />`;
      })
      .join('');
    wormBox.innerHTML = `<svg viewBox="0 0 ${w} ${h}" class="chart-svg"><line x1="${pad.left}" y1="${h - pad.bottom}" x2="${w - pad.right}" y2="${h - pad.bottom}" stroke="rgba(148,163,184,0.28)" /><line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${h - pad.bottom}" stroke="rgba(148,163,184,0.28)" />${lines}</svg>`;
  }

  function renderAIInsight() {
    const panel = $('aiInsightPanel');
    const ins = state.aiInsight;
    if (!ins) {
      panel.innerHTML = '<p class="hero-series">Analyzing match statistics...</p>';
    } else {
      $('aiProviderBadge').textContent = ins.provider.includes('gemini') ? 'Gemini AI' : 'Local AI (Fallback)';
      panel.innerHTML = `
        <div class="ai-headline">${escapeHtml(ins.headline)}</div>
        <div class="ai-momentum">Momentum: ${escapeHtml(ins.momentum)}</div>
        <p style="margin:6px 0;font-size:0.9rem;">${escapeHtml(ins.tacticalTip)}</p>
        <ul class="ai-list">${(ins.keyTalkingPoints || []).map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>
        ${ins.mvpProjection ? `<div class="ai-mvp"><strong>Projected MVP:</strong> ${escapeHtml(ins.mvpProjection.name)} (${ins.mvpProjection.points} pts)</div>` : ''}
      `;
    }

    $('aiAnswersList').innerHTML = state.aiHistory
      .map(
        (item) => `
      <div class="ai-qa">
        <div class="ai-q">Q: ${escapeHtml(item.question)}</div>
        <div>${escapeHtml(item.answer)}</div>
        <div class="ai-citations">Source: ${escapeHtml(item.provider || 'local')}${item.fallbackUsed ? ' (fallback)' : ''} • ${(item.factsUsed || []).map(escapeHtml).join(' • ')}</div>
      </div>`
      )
      .join('');

    const hlPanel = $('aiHighlightsPanel');
    const highlights = (ins && Array.isArray(ins.highlights)) ? ins.highlights : [];
    if (hlPanel) {
      hlPanel.innerHTML = highlights.length
        ? highlights
            .map(
              (h) => `
          <div class="highlight-card">
            <div class="highlight-tag">${escapeHtml(h.tag || 'HIGHLIGHT')}</div>
            <div class="highlight-title">${escapeHtml(h.title)}</div>
            <div class="highlight-detail">${escapeHtml(h.detail)}</div>
          </div>`
            )
            .join('')
        : '<div class="skeleton-shimmer" style="min-height:64px"></div>';
    }
  }

  function renderScorerDropdowns(m, inn) {
    const note = $('scorerStatusNote');
    if (m.status === 'completed') note.textContent = `Match completed: ${m.result}.`;
    else if (m.status === 'innings_break') note.textContent = 'Innings break — click "Start Next Innings".';
    else if (inn) note.textContent = `Striker: ${inn.striker} • Non-striker: ${inn.nonStriker} • Bowler: ${inn.currentBowler} (${inn.overs} ov)`;

    if (!inn) return;
    const bowlers = (inn.bowlingLineup || []).filter((p) => p !== inn.previousBowler);
    $('nextBowlerSelect').innerHTML = ['<option value="">Auto / Keep current</option>', ...(bowlers.length ? bowlers : inn.bowlingLineup).map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`)].join('');
    const unused = (inn.battingOrder || []).filter((p) => !inn.batters[p] && p !== inn.striker && p !== inn.nonStriker);
    $('nextBatterSelect').innerHTML = ['<option value="">Auto next in order</option>', ...unused.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`)].join('');
  }

  /* Actions */
  async function sendBall({ runs = 0, isWicket = false }) {
    if (!state.activeMatchId) return;
    const extraType = document.querySelector('input[name="extraType"]:checked')?.value || null;
    try {
      const data = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/ball`, {
        method: 'POST',
        body: JSON.stringify({
          runs,
          extraType: extraType || null,
          isWicket,
          wicketType: isWicket ? $('wicketTypeSelect').value : null,
          fielder: isWicket ? $('fielderInput').value.trim() || null : null,
          nextBowler: $('nextBowlerSelect').value || null,
          nextBatter: isWicket ? $('nextBatterSelect').value || null : null
        })
      });
      state.activeMatch = data.match;
      renderActiveMatch();
      const legalRadio = document.querySelector('input[name="extraType"][value=""]');
      if (legalRadio) legalRadio.checked = true;
      $('fielderInput').value = '';
      showToast(`Recorded #${data.seq}: ${data.ball.label}`);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function simulateBalls(count) {
    if (!state.activeMatchId) return;
    try {
      const data = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/simulate`, {
        method: 'POST',
        body: JSON.stringify({ balls: count })
      });
      state.activeMatch = data.match;
      renderActiveMatch();
      showToast(`Simulated ${data.simulated} ball(s)`);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function speakText(text) {
    if (!$('speakToggle').checked || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = 1.04;
      window.speechSynthesis.speak(utter);
    } catch {
      // ignore
    }
  }

  function startVoiceAsk() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const status = $('voiceStatus');
    const btn = $('voiceAskBtn');

    if (!SpeechRec) {
      status.textContent = 'Voice recognition is not supported in this browser (try Chrome/Edge).';
      status.classList.remove('hidden');
      showToast('SpeechRecognition not supported in this browser', true);
      return;
    }

    if (state.isListening && state.recognition) {
      state.recognition.stop();
      return;
    }

    const rec = new SpeechRec();
    rec.lang = 'en-US';
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    state.recognition = rec;
    state.isListening = true;
    btn.classList.add('listening');
    btn.textContent = 'Listening...';
    status.textContent = 'Listening for your cricket question...';
    status.classList.remove('hidden');

    rec.onresult = (event) => {
      const transcript = Array.from(event.results).map((r) => r[0].transcript).join(' ');
      $('aiQuestionInput').value = transcript;
      if (event.results[event.results.length - 1].isFinal) {
        status.textContent = `Heard: "${transcript}" — asking match...`;
        $('aiAskForm').dispatchEvent(new Event('submit', { cancelable: true }));
      }
    };
    rec.onerror = (e) => {
      status.textContent = `Voice error: ${e.error}`;
      showToast(`Voice error: ${e.error}`, true);
    };
    rec.onend = () => {
      state.isListening = false;
      btn.classList.remove('listening');
      btn.textContent = 'Mic';
    };
    rec.start();
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-btn, .mbn-btn').forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle('active', active);
      if (btn.getAttribute('role') === 'tab') {
        btn.setAttribute('aria-selected', String(active));
      }
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    });
    if (tabName === 'predict') {
      loadPredictions();
      loadLeaderboard();
    }
    if (tabName === 'chat') loadChat();
    if (tabName === 'ai' && !state.aiInsight) loadInsight(false);
    if (tabName === 'charts' && state.activeMatch) renderCharts(state.activeMatch);
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) arr[i] = raw.charCodeAt(i);
    return arr;
  }

  async function subscribeBackgroundWebPush() {
    if (!state.swReg || !('PushManager' in window)) return false;
    try {
      const keyData = await api('/api/push/public-key');
      if (!keyData.publicKey) return false;
      let sub = await state.swReg.pushManager.getSubscription();
      if (!sub) {
        sub = await state.swReg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyData.publicKey)
        });
      }
      await api('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({ subscription: sub.toJSON(), matchId: state.activeMatchId || 'demo' })
      });
      return true;
    } catch {
      return false;
    }
  }

  function bindEvents() {
    const tabBtns = Array.from(document.querySelectorAll('.tab-btn'));
    tabBtns.forEach((btn, idx) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight') tabBtns[(idx + 1) % tabBtns.length].focus();
        if (e.key === 'ArrowLeft') tabBtns[(idx - 1 + tabBtns.length) % tabBtns.length].focus();
      });
    });
    document.querySelectorAll('.mbn-btn').forEach((btn) =>
      btn.addEventListener('click', () => switchTab(btn.dataset.tab))
    );
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        $('authModal').classList.add('hidden');
        $('newMatchModal').classList.add('hidden');
      }
    });
    document.querySelectorAll('.pad-btn').forEach((btn) => btn.addEventListener('click', () => sendBall({ runs: Number(btn.dataset.run) })));
    $('recordWicketBtn').addEventListener('click', () => sendBall({ runs: 0, isWicket: true }));
    $('quickSim1').addEventListener('click', () => simulateBalls(1));
    $('quickSim6').addEventListener('click', () => simulateBalls(6));
    $('voiceAskBtn').addEventListener('click', startVoiceAsk);

    // Wicket alerts permission toggle
    const updateAlertsLabel = () => {
      $('alertsToggleBtn').textContent = state.alertsEnabled ? 'Alerts: On' : 'Wicket Alerts';
    };
    updateAlertsLabel();
    $('alertsToggleBtn').addEventListener('click', async () => {
      if (!('Notification' in window)) {
        showToast('Browser notifications not supported', true);
        return;
      }
      if (state.alertsEnabled) {
        state.alertsEnabled = false;
        localStorage.setItem(STORAGE_KEYS.alerts, '0');
        updateAlertsLabel();
        showToast('Wicket alerts turned off');
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        state.alertsEnabled = true;
        localStorage.setItem(STORAGE_KEYS.alerts, '1');
        updateAlertsLabel();
        const pushOk = await subscribeBackgroundWebPush();
        showToast(
          pushOk
            ? 'Background Web Push wicket alerts enabled!'
            : 'Wicket alerts enabled (in-tab Notification API)'
        );
      } else {
        showToast('Notification permission denied', true);
      }
    });

    // Server 2s auto-sim toggle
    $('autoSimToggleBtn').addEventListener('click', async () => {
      try {
        const res = await api('/api/matches/demo/sim/toggle', { method: 'POST', body: JSON.stringify({}) });
        $('autoSimToggleBtn').textContent = res.running ? `Server 2s Sim: On` : `Server 2s Sim: Off`;
        showToast(res.running ? 'Demo 2s infinite simulation started' : 'Demo auto-simulation paused');
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Prediction bucket clicks
    document.querySelectorAll('.bucket-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!state.activeMatchId) return;
        if (!state.token) {
          $('authModal').classList.remove('hidden');
          showToast('Please sign in to submit a prediction');
          return;
        }
        try {
          if (!state.predictions || state.predictions.nextOpenOver === null || state.predictions.isNextOverLocked) {
            showToast('No upcoming over is currently open for predictions', true);
            return;
          }
          const innings = state.predictions.inningsNumber;
          const over = state.predictions.nextOpenOver;
          const res = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/predictions`, {
            method: 'POST',
            body: JSON.stringify({ innings, over, bucket: btn.dataset.bucket })
          });
          showToast(`Locked pick "${res.prediction.bucket}" for Over ${res.prediction.overNumber}!`);
          loadPredictions();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });

    // Fan chat form
    $('chatForm').addEventListener('submit', async (evt) => {
      evt.preventDefault();
      const input = $('chatInput');
      const feedback = $('chatFeedback');
      feedback.classList.add('hidden');
      const msg = input.value.trim();
      if (!msg || !state.activeMatchId) return;
      if (!state.token) {
        $('authModal').classList.remove('hidden');
        showToast('Sign in to send fan chat messages');
        return;
      }
      try {
        await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/chat`, {
          method: 'POST',
          body: JSON.stringify({ text: msg })
        });
        input.value = '';
      } catch (err) {
        const prefix = err.status === 422 ? 'Moderation blocked (HTTP 422): ' : err.status === 429 ? 'Rate limit (HTTP 429): ' : '';
        feedback.textContent = `${prefix}${err.message}`;
        feedback.classList.remove('hidden');
        showToast(err.message, true);
      }
    });

    // Undo / Swap / New innings
    $('undoBallBtn').addEventListener('click', async () => {
      try {
        const data = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/undo`, { method: 'POST' });
        state.activeMatch = data.match;
        renderActiveMatch();
        showToast('Last delivery undone');
      } catch (err) { showToast(err.message, true); }
    });
    $('swapStrikeBtn').addEventListener('click', async () => {
      try {
        const data = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/swap-strike`, { method: 'POST' });
        state.activeMatch = data.match;
        renderActiveMatch();
        showToast('Strike swapped');
      } catch (err) { showToast(err.message, true); }
    });
    $('newInningsBtn').addEventListener('click', async () => {
      try {
        const data = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/new-innings`, { method: 'POST', body: JSON.stringify({}) });
        state.activeMatch = data.match;
        renderActiveMatch();
        showToast('Next innings started');
      } catch (err) { showToast(err.message, true); }
    });

    // AI Ask
    $('refreshInsightBtn').addEventListener('click', () => loadInsight(true));
    document.querySelectorAll('.chip-btn[data-q]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('aiQuestionInput').value = btn.dataset.q;
        $('aiAskForm').dispatchEvent(new Event('submit', { cancelable: true }));
      });
    });
    $('aiAskForm').addEventListener('submit', async (evt) => {
      evt.preventDefault();
      const input = $('aiQuestionInput');
      const question = input.value.trim();
      if (!question || !state.activeMatchId) return;
      input.value = '';
      try {
        const res = await api(`/api/matches/${encodeURIComponent(state.activeMatchId)}/ask`, {
          method: 'POST',
          body: JSON.stringify({ question })
        });
        state.aiHistory.unshift(res);
        renderAIInsight();
        speakText(res.answer);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Auth Modal
    const authModal = $('authModal');
    $('authOpenBtn').addEventListener('click', () => authModal.classList.remove('hidden'));
    $('closeAuthBtn').addEventListener('click', () => authModal.classList.add('hidden'));
    authModal.querySelectorAll('[data-close-auth]').forEach((el) => el.addEventListener('click', () => authModal.classList.add('hidden')));
    $('logoutBtn').addEventListener('click', clearAuth);

    $('authTabLogin').addEventListener('click', () => {
      $('authTabLogin').className = 'btn btn-sm btn-primary';
      $('authTabSignup').className = 'btn btn-sm btn-outline';
      $('loginForm').classList.remove('hidden');
      $('signupForm').classList.add('hidden');
    });
    $('authTabSignup').addEventListener('click', () => {
      $('authTabSignup').className = 'btn btn-sm btn-primary';
      $('authTabLogin').className = 'btn btn-sm btn-outline';
      $('signupForm').classList.remove('hidden');
      $('loginForm').classList.add('hidden');
    });

    $('loginForm').addEventListener('submit', async (evt) => {
      evt.preventDefault();
      const fd = new FormData(evt.target);
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email: fd.get('email'), password: fd.get('password') })
        });
        saveAuth(res.token, res.user);
        authModal.classList.add('hidden');
        showToast(`Welcome back, ${res.user.username}!`);
      } catch (err) { showToast(err.message, true); }
    });

    $('signupForm').addEventListener('submit', async (evt) => {
      evt.preventDefault();
      const fd = new FormData(evt.target);
      try {
        const res = await api('/api/auth/signup', {
          method: 'POST',
          body: JSON.stringify({
            name: fd.get('name'),
            email: fd.get('email'),
            password: fd.get('password')
          })
        });
        saveAuth(res.token, res.user);
        authModal.classList.add('hidden');
        showToast(`Account created as ${res.user.role}!`);
      } catch (err) { showToast(err.message, true); }
    });

    // New Match Modal
    const modal = $('newMatchModal');
    $('newMatchBtn').addEventListener('click', () => modal.classList.remove('hidden'));
    $('closeModalBtn').addEventListener('click', () => modal.classList.add('hidden'));
    modal.querySelectorAll('[data-close-modal]').forEach((el) => el.addEventListener('click', () => modal.classList.add('hidden')));
    $('newMatchForm').addEventListener('submit', async (evt) => {
      evt.preventDefault();
      const fd = new FormData(evt.target);
      try {
        const res = await api('/api/matches', {
          method: 'POST',
          body: JSON.stringify({
            title: fd.get('title'),
            format: fd.get('format'),
            oversPerInnings: Number(fd.get('oversPerInnings')) || 20,
            venue: fd.get('venue') || 'International Cricket Ground',
            tossWinner: fd.get('tossWinner'),
            tossDecision: fd.get('tossDecision'),
            teamA: { name: fd.get('teamAName'), shortName: fd.get('teamAShort') || undefined, color: '#0ea5e9' },
            teamB: { name: fd.get('teamBName'), shortName: fd.get('teamBShort') || undefined, color: '#f59e0b' }
          })
        });
        modal.classList.add('hidden');
        evt.target.reset();
        await loadMatches();
        await selectMatch(res.match.id);
        switchTab('scorer');
        showToast('Match created!');
      } catch (err) { showToast(err.message, true); }
    });

    // Theme toggle & offline listener
    $('themeToggle').addEventListener('click', () => {
      const root = document.documentElement;
      const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      localStorage.setItem(STORAGE_KEYS.theme, next);
      $('themeToggle').textContent = next === 'dark' ? 'Light' : 'Dark';
    });
    const savedTheme = localStorage.getItem(STORAGE_KEYS.theme);
    if (savedTheme === 'light' || savedTheme === 'dark') {
      document.documentElement.setAttribute('data-theme', savedTheme);
      $('themeToggle').textContent = savedTheme === 'dark' ? 'Light' : 'Dark';
    }

    window.addEventListener('online', () => {
      updateOfflineBanner(false);
      connectRealtime();
    });
    window.addEventListener('offline', () => {
      updateOfflineBanner(true);
      setConnStatus('offline', 'Offline');
    });

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      $('installBtn').classList.remove('hidden');
    });
    $('installBtn').addEventListener('click', async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      $('installBtn').classList.add('hidden');
    });
  }

  async function init() {
    renderAuthState();
    bindEvents();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').then((reg) => { state.swReg = reg; }).catch(() => {});
    }
    await loadMatches();
    connectRealtime();
  }

  init();
})();
