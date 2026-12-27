'use strict';

const FORMAT_CONFIG = {
  T10: { label: 'T10', overs: 10, parScore: 112, maxInnings: 2 },
  T20: { label: 'T20', overs: 20, parScore: 172, maxInnings: 2 },
  ODI: { label: 'ODI', overs: 50, parScore: 282, maxInnings: 2 },
  TEST: { label: 'Test', overs: 90, parScore: 340, maxInnings: 4 }
};

const VALID_EXTRA_TYPES = new Set(['wide', 'noBall', 'bye', 'legBye']);
const VALID_WICKET_TYPES = new Set([
  'caught',
  'bowled',
  'lbw',
  'run_out',
  'stumped',
  'hit_wicket'
]);

const BOWLER_CREDITED_WICKETS = new Set([
  'caught',
  'bowled',
  'lbw',
  'stumped',
  'hit_wicket'
]);

const PREDICTION_BUCKETS = ['0-5', '6-10', '11+'];

function getOverBucket(runs) {
  const n = Math.max(0, Number(runs) || 0);
  if (n <= 5) return '0-5';
  if (n <= 10) return '6-10';
  return '11+';
}

function scorePrediction(predictedBucket, actualRuns) {
  const actualBucket = getOverBucket(actualRuns);
  const pIdx = PREDICTION_BUCKETS.indexOf(predictedBucket);
  const aIdx = PREDICTION_BUCKETS.indexOf(actualBucket);
  if (pIdx === -1 || aIdx === -1) {
    return { actualBucket, points: 0, outcome: 'miss' };
  }
  const dist = Math.abs(pIdx - aIdx);
  if (dist === 0) return { actualBucket, points: 10, outcome: 'exact' };
  if (dist === 1) return { actualBucket, points: 3, outcome: 'close' };
  return { actualBucket, points: 0, outcome: 'miss' };
}

function hasDeliveryInOver(innings, overNumber) {
  if (!innings) return false;
  // Ignore non-delivery events such as swap_strike
  return (innings.balls || []).some(
    (b) => b && b.type !== 'swap_strike' && (Number(b.over) || 0) + 1 === overNumber
  );
}

function isOverLocked(match, overNumber) {
  const target = Number(overNumber);
  if (!Number.isInteger(target) || target < 1) return true;
  if (!match || match.status === 'completed' || match.status === 'innings_break') return true;
  const inn = match.innings[match.currentInnings];
  if (!inn || inn.isCompleted) return true;
  if (target > match.oversPerInnings) return true;
  // Lock once any legal ball exceeds prior overs OR any delivery (incl. wide/no-ball) exists in this over
  if ((inn.legalBalls || 0) > (target - 1) * 6) return true;
  return hasDeliveryInOver(inn, target);
}

function getNextPredictableOver(match) {
  if (!match || match.status === 'completed' || match.status === 'innings_break') return null;
  const inn = match.innings[match.currentInnings];
  if (!inn || inn.isCompleted) return null;

  const completedOvers = Math.floor((inn.legalBalls || 0) / 6);
  let candidate = completedOvers + 1;

  // Advance past any over that already has a delivery (including opening wides/no-balls)
  while (candidate <= match.oversPerInnings && isOverLocked(match, candidate)) {
    candidate += 1;
  }

  return candidate <= match.oversPerInnings ? candidate : null;
}

function getMatchCycle(match) {
  const c = Number(match?.cycle);
  return Number.isInteger(c) && c >= 1 ? c : 1;
}

function formatOvers(legalBalls) {
  const safe = Math.max(0, Math.floor(Number(legalBalls) || 0));
  const completedOvers = Math.floor(safe / 6);
  const ballsInOver = safe % 6;
  return `${completedOvers}.${ballsInOver}`;
}

function calcRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

function formatDismissal(wicketType, bowler, fielder) {
  switch (wicketType) {
    case 'caught':
      return fielder && fielder !== bowler
        ? `c ${fielder} b ${bowler}`
        : `c & b ${bowler}`;
    case 'bowled':
      return `b ${bowler}`;
    case 'lbw':
      return `lbw b ${bowler}`;
    case 'stumped':
      return fielder ? `st ${fielder} b ${bowler}` : `st b ${bowler}`;
    case 'hit_wicket':
      return `hit wkt b ${bowler}`;
    case 'run_out':
      return fielder ? `run out (${fielder})` : 'run out';
    default:
      return `out b ${bowler}`;
  }
}

function createEmptyBatter(name, battedAt) {
  return {
    name,
    runs: 0,
    balls: 0,
    fours: 0,
    sixes: 0,
    strikeRate: 0,
    isOut: false,
    dismissal: 'not out',
    bowler: null,
    fielder: null,
    battedAt
  };
}

function createEmptyBowler(name) {
  return {
    name,
    legalBalls: 0,
    overs: '0.0',
    maidens: 0,
    runs: 0,
    wickets: 0,
    wides: 0,
    noBalls: 0,
    dots: 0,
    economy: 0
  };
}

function getFormatConfig(format) {
  const key = String(format || 'T20').toUpperCase();
  return FORMAT_CONFIG[key] || FORMAT_CONFIG.T20;
}

function createInningsState({
  number,
  battingTeam,
  bowlingTeam,
  battingOrder,
  bowlingLineup,
  target = null,
  openingStriker = null,
  openingNonStriker = null,
  openingBowler = null
}) {
  const order = Array.isArray(battingOrder) ? battingOrder.filter(Boolean) : [];
  const bowlers = Array.isArray(bowlingLineup) ? bowlingLineup.filter(Boolean) : [];

  const striker = openingStriker || order[0] || 'Batter 1';
  const nonStriker =
    openingNonStriker || order.find((p) => p !== striker) || 'Batter 2';
  const currentBowler =
    openingBowler || bowlers[bowlers.length - 1] || bowlers[0] || 'Bowler 1';

  return {
    number,
    battingTeam,
    bowlingTeam,
    battingOrder: order,
    bowlingLineup: bowlers,
    openingStriker: striker,
    openingNonStriker: nonStriker,
    openingBowler: currentBowler,
    target,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    requiredRunRate: null,
    projectedScore: null,
    extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalties: 0, total: 0 },
    striker,
    nonStriker,
    currentBowler,
    previousBowler: null,
    batters: {},
    bowlers: {},
    fallOfWickets: [],
    partnerships: [],
    currentPartnership: { runs: 0, balls: 0, batter1: striker, batter2: nonStriker },
    overRuns: [],
    recentBalls: [],
    balls: [],
    isCompleted: false,
    completedReason: null
  };
}

function createMatch({
  id,
  title,
  series = 'Krikbuzz Live Series',
  venue = 'International Cricket Stadium',
  format = 'T20',
  oversPerInnings = null,
  maxWickets = 10,
  teamA,
  teamB,
  tossWinner = 'teamA',
  tossDecision = 'bat',
  status = 'live'
}) {
  const fmt = String(format || 'T20').toUpperCase();
  const cfg = getFormatConfig(fmt);
  const overs =
    Number.isFinite(Number(oversPerInnings)) && Number(oversPerInnings) > 0
      ? Number(oversPerInnings)
      : cfg.overs;

  const normalizeTeam = (t, fallbackName, fallbackShort, fallbackColor) => {
    const name = (t && t.name ? String(t.name) : fallbackName).trim();
    const shortName = (
      t && t.shortName
        ? String(t.shortName)
        : name
            .split(/\s+/)
            .map((w) => w[0])
            .join('')
            .slice(0, 3) || fallbackShort
    )
      .toUpperCase()
      .slice(0, 4);
    const players =
      t && Array.isArray(t.players) && t.players.length >= 2
        ? t.players.map((p) => String(p).trim()).filter(Boolean)
        : Array.from({ length: 11 }, (_, i) => `${shortName} Player ${i + 1}`);
    return {
      name,
      shortName,
      color: (t && t.color) || fallbackColor,
      players
    };
  };

  const normA = normalizeTeam(teamA, 'Team Alpha', 'ALP', '#10b981');
  const normB = normalizeTeam(teamB, 'Team Bravo', 'BRV', '#3b82f6');
  const tw = tossWinner === 'teamB' ? 'teamB' : 'teamA';
  const td = tossDecision === 'bowl' ? 'bowl' : 'bat';

  const firstBat =
    td === 'bat' ? tw : tw === 'teamA' ? 'teamB' : 'teamA';
  const firstBowl = firstBat === 'teamA' ? 'teamB' : 'teamA';
  const teams = { teamA: normA, teamB: normB };

  const innings1 = createInningsState({
    number: 1,
    battingTeam: firstBat,
    bowlingTeam: firstBowl,
    battingOrder: teams[firstBat].players,
    bowlingLineup: teams[firstBowl].players.slice().reverse()
  });

  const now = new Date().toISOString();
  const match = {
    id,
    title: title ? String(title).trim() : `${normA.name} vs ${normB.name}`,
    series: String(series).trim(),
    venue: String(venue).trim(),
    format: FORMAT_CONFIG[fmt] ? fmt : 'T20',
    oversPerInnings: overs,
    maxWickets: Math.max(1, Math.min(10, Number(maxWickets) || 10)),
    status,
    tossWinner: tw,
    tossDecision: td,
    result: null,
    currentInnings: 0,
    teams,
    innings: [innings1],
    createdAt: now,
    updatedAt: now
  };

  recomputeMatch(match);
  return match;
}

function getNextUnusedBatter(battingOrder, batters, striker, nonStriker) {
  for (const name of battingOrder) {
    if (name === striker || name === nonStriker) continue;
    if (!batters[name]) return name;
  }
  return null;
}

function getBallLabel(ball) {
  if (ball.isWicket) {
    if (ball.extraType === 'wide') return `W+${1 + (ball.batRuns || 0)}wd`;
    if (ball.extraType === 'noBall') return `W+${1 + (ball.batRuns || 0)}nb`;
    return ball.runs > 0 ? `W+${ball.runs}` : 'W';
  }
  if (ball.extraType === 'wide') return ball.extraRuns > 1 ? `${ball.extraRuns}wd` : 'WD';
  if (ball.extraType === 'noBall') return ball.batRuns > 0 ? `${ball.batRuns}+nb` : 'NB';
  if (ball.extraType === 'bye') return `${ball.extraRuns}b`;
  if (ball.extraType === 'legBye') return `${ball.extraRuns}lb`;
  return String(ball.runs);
}

/**
 * Deterministically recomputes an innings from its ordered `balls` log.
 * Using replay guarantees exactness across wides, no-balls, run-outs, maidens, and undo.
 */
function recomputeInnings(innings, match) {
  const maxOvers = match.oversPerInnings;
  const maxLegalBalls = maxOvers * 6;
  const maxWickets = Math.min(
    match.maxWickets || 10,
    Math.max(1, (innings.battingOrder || []).length - 1) || 10
  );

  const batters = {};
  const bowlers = {};
  let battedCounter = 0;

  const ensureBatter = (name) => {
    if (!name) return null;
    if (!batters[name]) {
      battedCounter += 1;
      batters[name] = createEmptyBatter(name, battedCounter);
    }
    return batters[name];
  };

  const ensureBowler = (name) => {
    if (!name) return null;
    if (!bowlers[name]) {
      bowlers[name] = createEmptyBowler(name);
    }
    return bowlers[name];
  };

  let striker = innings.openingStriker || innings.battingOrder[0] || 'Batter 1';
  let nonStriker =
    innings.openingNonStriker ||
    innings.battingOrder.find((p) => p !== striker) ||
    'Batter 2';
  let currentBowler =
    innings.openingBowler ||
    innings.bowlingLineup[0] ||
    'Bowler 1';
  let previousBowler = null;

  ensureBatter(striker);
  ensureBatter(nonStriker);
  ensureBowler(currentBowler);

  const extras = { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalties: 0, total: 0 };
  const fallOfWickets = [];
  const partnerships = [];
  const overMap = new Map();
  let currentPartnership = {
    runs: 0,
    balls: 0,
    batter1: striker,
    batter2: nonStriker
  };

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let isCompleted = false;
  let completedReason = null;

  // Track bowler runs charged per over to compute maidens accurately
  const overBowlerRuns = new Map();
  const overLegalCount = new Map();
  const overBowlerName = new Map();

  for (let i = 0; i < innings.balls.length; i += 1) {
    const raw = innings.balls[i];
    if (raw.type === 'swap_strike') {
      const tmp = striker;
      striker = nonStriker;
      nonStriker = tmp;
      continue;
    }

    const batterName = raw.batter || striker;
    const nonStrikerName = raw.nonStriker || nonStriker;
    const bowlerName = raw.bowler || currentBowler;

    // If scorer explicitly selected a new bowler/batter for this ball, sync active creases
    if (batterName && batterName !== striker && batterName !== nonStriker) {
      striker = batterName;
    }
    if (bowlerName && bowlerName !== currentBowler) {
      previousBowler = currentBowler;
      currentBowler = bowlerName;
    }

    const batterObj = ensureBatter(striker);
    ensureBatter(nonStriker);
    const bowlerObj = ensureBowler(currentBowler);

    const extraType = VALID_EXTRA_TYPES.has(raw.extraType) ? raw.extraType : null;
    const rawRuns = Math.max(0, Math.min(7, Number(raw.inputRuns ?? raw.runs ?? 0) || 0));

    let batRuns = 0;
    let extraRuns = 0;
    let bowlerChargedRuns = 0;
    let isLegal = true;
    let faceBall = true;
    let rotateForRuns = false;

    if (extraType === 'wide') {
      isLegal = false;
      faceBall = false;
      extraRuns = 1 + rawRuns;
      bowlerChargedRuns = extraRuns;
      extras.wides += extraRuns;
      bowlerObj.wides += 1;
      rotateForRuns = rawRuns % 2 === 1;
    } else if (extraType === 'noBall') {
      isLegal = false;
      faceBall = true;
      batRuns = rawRuns;
      extraRuns = 1;
      bowlerChargedRuns = 1 + rawRuns;
      extras.noBalls += 1;
      bowlerObj.noBalls += 1;
      rotateForRuns = rawRuns % 2 === 1;
    } else if (extraType === 'bye') {
      isLegal = true;
      faceBall = true;
      extraRuns = rawRuns;
      bowlerChargedRuns = 0;
      extras.byes += extraRuns;
      rotateForRuns = rawRuns % 2 === 1;
    } else if (extraType === 'legBye') {
      isLegal = true;
      faceBall = true;
      extraRuns = rawRuns;
      bowlerChargedRuns = 0;
      extras.legByes += extraRuns;
      rotateForRuns = rawRuns % 2 === 1;
    } else {
      isLegal = true;
      faceBall = true;
      batRuns = rawRuns;
      bowlerChargedRuns = rawRuns;
      rotateForRuns = rawRuns % 2 === 1;
    }

    const totalRuns = batRuns + extraRuns;
    const overNumber = Math.floor(legalBalls / 6) + 1;
    const ballInOver = isLegal ? (legalBalls % 6) + 1 : (legalBalls % 6);

    runs += totalRuns;
    extras.total += extraRuns;
    batterObj.runs += batRuns;
    if (faceBall) batterObj.balls += 1;
    if (batRuns === 4) batterObj.fours += 1;
    if (batRuns === 6) batterObj.sixes += 1;

    bowlerObj.runs += bowlerChargedRuns;
    if (isLegal) {
      legalBalls += 1;
      bowlerObj.legalBalls += 1;
      if (bowlerChargedRuns === 0) bowlerObj.dots += 1;
    }

    currentPartnership.runs += totalRuns;
    if (isLegal) currentPartnership.balls += 1;

    // Update over summary bucket
    if (!overMap.has(overNumber)) {
      overMap.set(overNumber, {
        over: overNumber,
        runs: 0,
        wickets: 0,
        cumulativeRuns: 0,
        bowler: currentBowler,
        balls: []
      });
    }
    const overEntry = overMap.get(overNumber);
    overEntry.runs += totalRuns;
    overEntry.cumulativeRuns = runs;
    overEntry.bowler = currentBowler;

    if (isLegal) {
      overLegalCount.set(overNumber, (overLegalCount.get(overNumber) || 0) + 1);
    }
    overBowlerRuns.set(
      overNumber,
      (overBowlerRuns.get(overNumber) || 0) + bowlerChargedRuns
    );
    overBowlerName.set(overNumber, currentBowler);

    // Handle wicket
    let dismissalText = null;
    const isWicket = Boolean(raw.isWicket);
    const wicketType = isWicket
      ? VALID_WICKET_TYPES.has(raw.wicketType)
        ? raw.wicketType
        : 'caught'
      : null;
    const fielder = raw.fielder ? String(raw.fielder).trim() : null;

    if (isWicket) {
      wickets += 1;
      overEntry.wickets += 1;

      const outBatterName =
        raw.outBatter && (raw.outBatter === striker || raw.outBatter === nonStriker)
          ? raw.outBatter
          : striker;
      const outBatterObj = ensureBatter(outBatterName);
      outBatterObj.isOut = true;
      dismissalText = formatDismissal(wicketType, currentBowler, fielder);
      outBatterObj.dismissal = dismissalText;
      outBatterObj.bowler = BOWLER_CREDITED_WICKETS.has(wicketType)
        ? currentBowler
        : null;
      outBatterObj.fielder = fielder;

      if (BOWLER_CREDITED_WICKETS.has(wicketType)) {
        bowlerObj.wickets += 1;
      }

      fallOfWickets.push({
        wicket: wickets,
        runs,
        overs: formatOvers(legalBalls),
        batter: outBatterName,
        dismissal: dismissalText
      });

      partnerships.push({ ...currentPartnership });

      if (rotateForRuns) {
        const tmp = striker;
        striker = nonStriker;
        nonStriker = tmp;
      }

      const nextBatter =
        wickets < maxWickets
          ? raw.nextBatter ||
            getNextUnusedBatter(
              innings.battingOrder,
              batters,
              outBatterName === striker ? nonStriker : striker,
              outBatterName
            )
          : null;

      if (outBatterName === striker) {
        striker = nextBatter;
      } else {
        nonStriker = nextBatter;
      }
      if (nextBatter) ensureBatter(nextBatter);

      currentPartnership = {
        runs: 0,
        balls: 0,
        batter1: striker,
        batter2: nonStriker
      };
    } else if (rotateForRuns) {
      const tmp = striker;
      striker = nonStriker;
      nonStriker = tmp;
    }

    // Store normalized metadata back on the delivery record
    raw.over = overNumber - 1;
    raw.ballInOver = ballInOver;
    raw.oversDisplay = formatOvers(legalBalls);
    raw.batRuns = batRuns;
    raw.extraRuns = extraRuns;
    raw.runs = totalRuns;
    raw.extraType = extraType;
    raw.isLegal = isLegal;
    raw.isWicket = isWicket;
    raw.wicketType = wicketType;
    raw.dismissal = dismissalText;
    raw.batter = batterName;
    raw.nonStriker = nonStrikerName;
    raw.bowler = bowlerName;
    raw.label = getBallLabel(raw);
    overEntry.balls.push(raw.label);

    // End of over logic
    if (isLegal && legalBalls % 6 === 0) {
      if (
        (overLegalCount.get(overNumber) || 0) === 6 &&
        (overBowlerRuns.get(overNumber) || 0) === 0
      ) {
        const ovBowler = bowlers[overBowlerName.get(overNumber)];
        if (ovBowler) ovBowler.maidens += 1;
      }

      const tmp = striker;
      striker = nonStriker;
      nonStriker = tmp;
      previousBowler = currentBowler;
      if (raw.nextBowler) {
        currentBowler = raw.nextBowler;
        ensureBowler(currentBowler);
      }
    }

    // Check innings completion conditions
    if (innings.target !== null && runs >= innings.target) {
      isCompleted = true;
      completedReason = 'target_chased';
    } else if (wickets >= maxWickets) {
      isCompleted = true;
      completedReason = 'all_out';
    } else if (match.format !== 'TEST' && legalBalls >= maxLegalBalls) {
      isCompleted = true;
      completedReason = 'overs_completed';
    }
  }

  // Finalize derived batter and bowler rates
  for (const b of Object.values(batters)) {
    b.strikeRate =
      b.balls > 0 ? Number(((b.runs / b.balls) * 100).toFixed(2)) : 0;
  }
  for (const bw of Object.values(bowlers)) {
    bw.overs = formatOvers(bw.legalBalls);
    bw.economy = calcRunRate(bw.runs, bw.legalBalls);
  }

  const runRate = calcRunRate(runs, legalBalls);
  let requiredRunRate = null;
  let runsRemaining = null;
  let ballsRemaining = Math.max(0, maxLegalBalls - legalBalls);

  if (innings.target !== null) {
    runsRemaining = Math.max(0, innings.target - runs);
    requiredRunRate =
      ballsRemaining > 0
        ? Number(((runsRemaining * 6) / ballsRemaining).toFixed(2))
        : runsRemaining > 0
          ? 99.99
          : 0;
  }

  let projectedScore = null;
  if (match.format !== 'TEST' && !isCompleted && innings.target === null) {
    if (legalBalls > 0) {
      projectedScore = Math.round(runs + (runRate * ballsRemaining) / 6);
    } else {
      projectedScore = getFormatConfig(match.format).parScore;
    }
  }

  innings.runs = runs;
  innings.wickets = wickets;
  innings.legalBalls = legalBalls;
  innings.overs = formatOvers(legalBalls);
  innings.runRate = runRate;
  innings.requiredRunRate = requiredRunRate;
  innings.runsRemaining = runsRemaining;
  innings.ballsRemaining = ballsRemaining;
  innings.projectedScore = projectedScore;
  innings.extras = extras;
  innings.striker = striker;
  innings.nonStriker = nonStriker;
  innings.currentBowler = currentBowler;
  innings.previousBowler = previousBowler;
  innings.batters = batters;
  innings.bowlers = bowlers;
  innings.fallOfWickets = fallOfWickets;
  innings.partnerships = partnerships;
  innings.currentPartnership = currentPartnership;
  innings.overRuns = Array.from(overMap.values()).sort((a, b) => a.over - b.over);
  innings.recentBalls = innings.balls
    .filter((b) => b.type !== 'swap_strike')
    .slice(-18)
    .reverse();
  innings.isCompleted = isCompleted || Boolean(innings.declared);
  innings.completedReason = innings.declared ? 'declared' : completedReason;

  return innings;
}

function calculateWinProbability(match) {
  const inn = match.innings[match.currentInnings];
  if (!inn) {
    return { teamA: 50, teamB: 50, confidence: 'low', label: 'Match pending' };
  }

  const battingKey = inn.battingTeam;
  const bowlingKey = inn.bowlingTeam;

  if (match.status === 'completed') {
    if (match.result && /tied|draw/i.test(match.result)) {
      return { teamA: 50, teamB: 50, confidence: 'final', label: 'Match Tied' };
    }
    const teamAName = match.teams.teamA.name;
    const teamAWon = match.result && match.result.startsWith(teamAName);
    return {
      teamA: teamAWon ? 100 : 0,
      teamB: teamAWon ? 0 : 100,
      confidence: 'final',
      label: match.result || 'Final'
    };
  }

  const cfg = getFormatConfig(match.format);
  const scaleFactor = match.oversPerInnings / cfg.overs;
  const parScore = Math.max(40, Math.round(cfg.parScore * scaleFactor));
  const maxBalls = match.oversPerInnings * 6;
  const wicketsLeft = Math.max(0, match.maxWickets - inn.wickets);

  let batProb = 0.5;
  if (inn.target !== null) {
    const runsNeeded = Math.max(0, inn.target - inn.runs);
    const ballsLeft = Math.max(0, maxBalls - inn.legalBalls);
    if (runsNeeded <= 0) {
      batProb = 1;
    } else if (ballsLeft <= 0 || wicketsLeft <= 0) {
      batProb = 0;
    } else {
      const rrr = (runsNeeded * 6) / ballsLeft;
      const baseParRR = (parScore * 6) / maxBalls;
      const wicketBonus = (wicketsLeft - 5) * 0.28;
      const rrDiff = (baseParRR - rrr) * 0.55;
      const momentum =
        inn.legalBalls >= 12 ? (inn.runRate - rrr) * 0.16 : 0;
      const z = rrDiff + wicketBonus + momentum + 0.15;
      batProb = 1 / (1 + Math.exp(-z));
      batProb = Math.max(0.03, Math.min(0.97, batProb));
    }
  } else {
    const projected =
      inn.legalBalls > 0
        ? inn.runs + (inn.runRate * (maxBalls - inn.legalBalls)) / 6
        : parScore;
    const scoreDelta = (projected - parScore) / Math.max(20, parScore * 0.25);
    const wicketsExpectedLost = (inn.legalBalls / Math.max(1, maxBalls)) * 6.5;
    const wicketDelta = (wicketsExpectedLost - inn.wickets) * 0.22;
    const z = scoreDelta * 0.9 + wicketDelta;
    batProb = 1 / (1 + Math.exp(-z));
    batProb = Math.max(0.08, Math.min(0.92, batProb));
  }

  const batPct = Math.round(batProb * 100);
  const bowlPct = 100 - batPct;
  const teamA = battingKey === 'teamA' ? batPct : bowlPct;
  const teamB = 100 - teamA;
  const leading =
    teamA === teamB
      ? 'Even contest'
      : teamA > teamB
        ? `${match.teams.teamA.shortName} favored (${teamA}%)`
        : `${match.teams.teamB.shortName} favored (${teamB}%)`;

  return {
    teamA,
    teamB,
    confidence:
      inn.legalBalls >= 30 ? 'high' : inn.legalBalls >= 12 ? 'medium' : 'early',
    label: leading
  };
}

function recomputeMatch(match) {
  for (const inn of match.innings) {
    recomputeInnings(inn, match);
  }

  const current = match.innings[match.currentInnings];
  if (!current) return match;

  if (match.format !== 'TEST' && match.innings.length === 2 && current.isCompleted) {
    const first = match.innings[0];
    const second = match.innings[1];
    const firstTeam = match.teams[first.battingTeam].name;
    const secondTeam = match.teams[second.battingTeam].name;
    if (second.runs >= second.target) {
      const wktsLeft = match.maxWickets - second.wickets;
      const ballsLeft = Math.max(0, match.oversPerInnings * 6 - second.legalBalls);
      match.result = `${secondTeam} won by ${wktsLeft} ${wktsLeft === 1 ? 'wicket' : 'wickets'} (${ballsLeft} ${ballsLeft === 1 ? 'ball' : 'balls'} remaining)`;
    } else if (second.runs === first.runs) {
      match.result = 'Match Tied';
    } else {
      const margin = first.runs - second.runs;
      match.result = `${firstTeam} won by ${margin} ${margin === 1 ? 'run' : 'runs'}`;
    }
    match.status = 'completed';
  } else if (current.isCompleted && match.innings.length === 1 && match.format !== 'TEST') {
    match.status = 'innings_break';
  } else if (match.status !== 'upcoming' && match.status !== 'completed') {
    match.status = 'live';
  }

  match.winProbability = calculateWinProbability(match);
  match.updatedAt = new Date().toISOString();
  return match;
}

function recordBall(match, payload = {}) {
  const inn = match.innings[match.currentInnings];
  if (!inn) throw new Error('Match has no active innings');
  if (match.status === 'completed') throw new Error('Match is already completed');
  if (inn.isCompleted) {
    throw new Error('Current innings is completed. Start the next innings first.');
  }

  const id = `${match.id}-${inn.number}-${inn.balls.length + 1}-${Date.now()}`;
  const inputRuns =
    payload.runs !== undefined ? Math.max(0, Math.min(7, Number(payload.runs) || 0)) : 0;
  const extraType = VALID_EXTRA_TYPES.has(payload.extraType)
    ? payload.extraType
    : null;
  const isWicket = Boolean(payload.isWicket);
  const wicketType = isWicket
    ? VALID_WICKET_TYPES.has(payload.wicketType)
      ? payload.wicketType
      : 'caught'
    : null;

  const ball = {
    id,
    type: 'delivery',
    inputRuns,
    runs: inputRuns,
    extraType,
    isWicket,
    wicketType,
    outBatter: payload.outBatter || null,
    fielder: payload.fielder ? String(payload.fielder).trim() : null,
    nextBatter: payload.nextBatter ? String(payload.nextBatter).trim() : null,
    nextBowler: payload.nextBowler ? String(payload.nextBowler).trim() : null,
    batter: payload.batter || inn.striker,
    nonStriker: payload.nonStriker || inn.nonStriker,
    bowler: payload.bowler || inn.currentBowler,
    commentary: payload.commentary ? String(payload.commentary).trim() : '',
    timestamp: new Date().toISOString()
  };

  inn.balls.push(ball);
  if (match.status === 'upcoming') match.status = 'live';
  recomputeMatch(match);

  const recorded = inn.balls[inn.balls.length - 1];
  return { ball: recorded, innings: inn, match };
}

function swapStrike(match) {
  const inn = match.innings[match.currentInnings];
  if (!inn) throw new Error('Match has no active innings');
  if (match.status === 'completed' || inn.isCompleted) {
    throw new Error('Cannot swap strike on a completed innings');
  }
  inn.balls.push({
    id: `${match.id}-swap-${Date.now()}`,
    type: 'swap_strike',
    timestamp: new Date().toISOString()
  });
  recomputeMatch(match);
  return match;
}

function undoLastBall(match) {
  const inn = match.innings[match.currentInnings];
  if (!inn) throw new Error('Match has no active innings');
  if (inn.balls.length === 0) {
    throw new Error('No deliveries to undo in the current innings');
  }
  const removed = inn.balls.pop();
  if (match.status === 'completed' || match.status === 'innings_break') {
    match.status = 'live';
    match.result = null;
  }
  inn.declared = false;
  recomputeMatch(match);
  return { removed, match };
}

function startNextInnings(match, options = {}) {
  const prev = match.innings[match.currentInnings];
  if (!prev) throw new Error('No previous innings found');
  const maxInnings = getFormatConfig(match.format).maxInnings;
  if (match.innings.length >= maxInnings) {
    throw new Error(`Maximum innings (${maxInnings}) reached for ${match.format}`);
  }

  prev.isCompleted = true;
  if (!prev.completedReason) prev.completedReason = 'declared';

  const nextBat = prev.bowlingTeam;
  const nextBowl = prev.battingTeam;
  const target =
    match.format !== 'TEST' && match.innings.length === 1 ? prev.runs + 1 : null;

  const nextInnings = createInningsState({
    number: match.innings.length + 1,
    battingTeam: nextBat,
    bowlingTeam: nextBowl,
    battingOrder: match.teams[nextBat].players,
    bowlingLineup: match.teams[nextBowl].players.slice().reverse(),
    target,
    openingStriker: options.openingStriker || null,
    openingNonStriker: options.openingNonStriker || null,
    openingBowler: options.openingBowler || null
  });

  match.innings.push(nextInnings);
  match.currentInnings = match.innings.length - 1;
  match.status = 'live';
  recomputeMatch(match);
  return { innings: nextInnings, match };
}

function getAvailableBowler(match, inn) {
  const lineup = inn.bowlingLineup || [];
  if (lineup.length === 0) return inn.currentBowler;
  const candidates = lineup.filter((p) => p !== inn.previousBowler);
  const pool = candidates.length > 0 ? candidates : lineup;
  const overIdx = Math.floor(inn.legalBalls / 6);
  return pool[overIdx % pool.length];
}

function simulateDeliveryPayload(match) {
  const inn = match.innings[match.currentInnings];
  if (!inn || inn.isCompleted || match.status === 'completed') {
    return null;
  }

  const maxBalls = match.oversPerInnings * 6;
  const progress = inn.legalBalls / Math.max(1, maxBalls);
  const isPowerplay = progress <= 0.3;
  const isDeath = progress >= 0.75;
  const chasingPressure =
    inn.requiredRunRate && inn.requiredRunRate > 10 ? 0.08 : 0;

  const r = Math.random();
  const extraRoll = Math.random();
  let nextBowler = null;

  // If this delivery ends the over, pick the next bowler automatically
  const pickNextBowler = (isLegal) => {
    if (isLegal && (inn.legalBalls + 1) % 6 === 0) {
      return getAvailableBowler(match, inn);
    }
    return null;
  };

  if (extraRoll < 0.045) {
    return {
      runs: Math.random() < 0.12 ? 1 : 0,
      extraType: 'wide',
      isWicket: false
    };
  }
  if (extraRoll < 0.06) {
    return {
      runs: Math.random() < 0.35 ? 4 : Math.random() < 0.6 ? 1 : 0,
      extraType: 'noBall',
      isWicket: false
    };
  }
  if (extraRoll < 0.075) {
    return {
      runs: Math.random() < 0.7 ? 1 : 2,
      extraType: Math.random() < 0.65 ? 'legBye' : 'bye',
      isWicket: false,
      nextBowler: pickNextBowler(true)
    };
  }

  const wicketProb = 0.045 + (isDeath ? 0.03 : 0) + chasingPressure;
  const sixProb = wicketProb + (isDeath ? 0.13 : isPowerplay ? 0.08 : 0.06);
  const fourProb = sixProb + (isPowerplay ? 0.15 : 0.12);
  const dotProb = fourProb + (isDeath ? 0.2 : 0.3);
  const twoProb = dotProb + 0.1;
  const threeProb = twoProb + 0.015;

  nextBowler = pickNextBowler(true);

  if (r < wicketProb) {
    const types = ['caught', 'caught', 'bowled', 'lbw', 'run_out', 'stumped'];
    const wicketType = types[Math.floor(Math.random() * types.length)];
    const fieldPool = inn.bowlingLineup || [];
    const fielder =
      wicketType === 'caught' || wicketType === 'run_out' || wicketType === 'stumped'
        ? fieldPool[Math.floor(Math.random() * Math.max(1, fieldPool.length))] || null
        : null;
    return {
      runs: wicketType === 'run_out' && Math.random() < 0.3 ? 1 : 0,
      extraType: null,
      isWicket: true,
      wicketType,
      fielder,
      nextBowler
    };
  }
  if (r < sixProb) return { runs: 6, extraType: null, isWicket: false, nextBowler };
  if (r < fourProb) return { runs: 4, extraType: null, isWicket: false, nextBowler };
  if (r < dotProb) return { runs: 0, extraType: null, isWicket: false, nextBowler };
  if (r < twoProb) return { runs: 2, extraType: null, isWicket: false, nextBowler };
  if (r < threeProb) return { runs: 3, extraType: null, isWicket: false, nextBowler };
  return { runs: 1, extraType: null, isWicket: false, nextBowler };
}

function getScorecard(match) {
  return {
    matchId: match.id,
    title: match.title,
    status: match.status,
    result: match.result,
    innings: match.innings.map((inn) => {
      const battingList = Object.values(inn.batters).sort(
        (a, b) => a.battedAt - b.battedAt
      );
      const battedSet = new Set(battingList.map((b) => b.name));
      const didNotBat = (inn.battingOrder || []).filter((p) => !battedSet.has(p));
      const bowlingList = Object.values(inn.bowlers);

      return {
        number: inn.number,
        team: match.teams[inn.battingTeam],
        bowlingTeam: match.teams[inn.bowlingTeam],
        runs: inn.runs,
        wickets: inn.wickets,
        overs: inn.overs,
        target: inn.target,
        runRate: inn.runRate,
        requiredRunRate: inn.requiredRunRate,
        extras: inn.extras,
        batting: battingList,
        didNotBat,
        bowling: bowlingList,
        fallOfWickets: inn.fallOfWickets,
        partnerships: inn.partnerships,
        currentPartnership: inn.currentPartnership
      };
    })
  };
}

function getChartData(match) {
  return {
    matchId: match.id,
    oversPerInnings: match.oversPerInnings,
    innings: match.innings.map((inn) => {
      let cumRuns = 0;
      const points = inn.overRuns.map((ov) => {
        cumRuns = ov.cumulativeRuns;
        return {
          over: ov.over,
          runs: ov.runs,
          wickets: ov.wickets,
          cumulativeRuns: cumRuns,
          runRate: Number((cumRuns / ov.over).toFixed(2)),
          bowler: ov.bowler
        };
      });
      return {
        number: inn.number,
        team: match.teams[inn.battingTeam],
        points
      };
    })
  };
}

function summarizeMatchForList(match) {
  const active = match.innings[match.currentInnings];
  return {
    id: match.id,
    title: match.title,
    series: match.series,
    venue: match.venue,
    format: match.format,
    oversPerInnings: match.oversPerInnings,
    status: match.status,
    result: match.result,
    updatedAt: match.updatedAt,
    teams: {
      teamA: {
        name: match.teams.teamA.name,
        shortName: match.teams.teamA.shortName,
        color: match.teams.teamA.color
      },
      teamB: {
        name: match.teams.teamB.name,
        shortName: match.teams.teamB.shortName,
        color: match.teams.teamB.color
      }
    },
    inningsSummary: match.innings.map((inn) => ({
      number: inn.number,
      team: match.teams[inn.battingTeam].shortName,
      teamKey: inn.battingTeam,
      runs: inn.runs,
      wickets: inn.wickets,
      overs: inn.overs,
      target: inn.target
    })),
    currentRunRate: active ? active.runRate : 0,
    requiredRunRate: active ? active.requiredRunRate : null,
    winProbability: match.winProbability
  };
}

module.exports = {
  FORMAT_CONFIG,
  VALID_EXTRA_TYPES,
  VALID_WICKET_TYPES,
  PREDICTION_BUCKETS,
  getOverBucket,
  scorePrediction,
  hasDeliveryInOver,
  getNextPredictableOver,
  isOverLocked,
  getMatchCycle,
  formatOvers,
  calcRunRate,
  getFormatConfig,
  createMatch,
  recomputeInnings,
  recomputeMatch,
  calculateWinProbability,
  recordBall,
  swapStrike,
  undoLastBall,
  startNextInnings,
  simulateDeliveryPayload,
  getScorecard,
  getChartData,
  summarizeMatchForList
};

