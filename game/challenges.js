/**
 * S3 — Seed Challenges & Verifiable Score Export (Stream 5).
 *
 * Pure, zero-dependency, deterministic module:
 *  - `encodeChallenge(options)` / `decodeChallenge(code)` produce compact,
 *    URL-safe challenge codes with an FNV-1a integrity checksum so players can
 *    share identical seeded battles across Classic, Reimagined, Real-Time,
 *    Scenarios, Volatile Space, and Precision Fire.
 *  - `scoreWar(game)` computes a transparent post-war score, efficiency grade
 *    (`S`/`A`/`B`/`C`/`D`), deterministic FNV-1a verification checksum, and
 *    ready-to-share plain-text and JSON exports without mutating game state.
 */
import { FACTIONS, RULES_REVISION, SCENARIO_IDS } from './constants.js';
import { allocateBattleId } from './battle-records.js';
import { isDrone, isNeutral, scarsOf } from './state.js';

export const CHALLENGE_VERSION = 1;
const CHALLENGE_PREFIX = 'ARG1-';

/** Deterministic 32-bit FNV-1a hash returned as an 8-char lowercase hex string. */
export const fnv1aHex = (text) => {
  const input = String(text ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
};

const toBase64Url = (text) => {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromBase64Url = (encoded) => {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
};

const normalizeChallengeOptions = (options = {}) => {
  const seed = String(options?.seed ?? 'xanadu').trim() || 'xanadu';
  const realtime = Boolean(options?.realtime);
  const reimagined = Boolean(options?.reimagined) || realtime;
  const scenario = reimagined && SCENARIO_IDS.includes(options?.scenario) ? options.scenario : 'annihilation';
  const volatileSpace = Boolean(reimagined && options?.volatileSpace);
  const precision = Boolean(options?.precision);
  const rulesRevision = typeof options?.rulesRevision === 'string' && options.rulesRevision.trim()
    ? options.rulesRevision.trim()
    : RULES_REVISION;
  return { seed, reimagined, realtime, scenario, volatileSpace, precision, rulesRevision };
};

/**
 * Encodes battle creation options (or a game object) into a compact, URL-safe
 * challenge code (`ARG1-<base64url>-<fnv1a8>`).
 */
export const encodeChallenge = (options = {}) => {
  const normalized = normalizeChallengeOptions(options);
  const compact = {
    v: CHALLENGE_VERSION,
    s: normalized.seed,
    ...(normalized.reimagined ? { r: 1 } : {}),
    ...(normalized.realtime ? { t: 1 } : {}),
    ...(normalized.scenario !== 'annihilation' ? { c: normalized.scenario } : {}),
    ...(normalized.volatileSpace ? { x: 1 } : {}),
    ...(normalized.precision ? { p: 1 } : {}),
    rev: normalized.rulesRevision,
  };
  const body = toBase64Url(JSON.stringify(compact));
  const tag = fnv1aHex(`${CHALLENGE_PREFIX}${body}`);
  return `${CHALLENGE_PREFIX}${body}-${tag}`;
};

const extractChallengeToken = (raw) => {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const queryMatch = trimmed.match(/(?:^|[#?&])challenge=([A-Za-z0-9_-]+)/);
  if (queryMatch) return queryMatch[1];
  return trimmed.replace(/^#/, '');
};

/**
 * Decodes a shared challenge code (or URL fragment/query carrying `challenge=`).
 * Returns normalized options plus `compatible` (`rulesRevision === RULES_REVISION`),
 * or `null` on any malformed, truncated, or checksum-failing input. Never throws.
 */
export const decodeChallenge = (code) => {
  try {
    const token = extractChallengeToken(code);
    if (!token.startsWith(CHALLENGE_PREFIX)) return null;
    const rest = token.slice(CHALLENGE_PREFIX.length);
    const sep = rest.lastIndexOf('-');
    if (sep <= 0) return null;
    const body = rest.slice(0, sep);
    const tag = rest.slice(sep + 1);
    if (!/^[A-Za-z0-9_-]+$/.test(body) || !/^[0-9a-f]{8}$/.test(tag)) return null;
    if (fnv1aHex(`${CHALLENGE_PREFIX}${body}`) !== tag) return null;
    const parsed = JSON.parse(fromBase64Url(body));
    if (!parsed || typeof parsed !== 'object' || parsed.v !== CHALLENGE_VERSION) return null;
    if (typeof parsed.s !== 'string' || !parsed.s.trim()) return null;
    if (parsed.c !== undefined && !SCENARIO_IDS.includes(parsed.c)) return null;
    if (typeof parsed.rev !== 'string' || !parsed.rev.trim()) return null;
    const realtime = Boolean(parsed.t);
    const reimagined = Boolean(parsed.r) || realtime;
    const scenario = reimagined && typeof parsed.c === 'string' ? parsed.c : 'annihilation';
    const volatileSpace = Boolean(reimagined && parsed.x);
    const precision = Boolean(parsed.p);
    const rulesRevision = parsed.rev.trim();
    return {
      seed: parsed.s.trim(),
      reimagined,
      realtime,
      scenario,
      volatileSpace,
      precision,
      rulesRevision,
      compatible: rulesRevision === RULES_REVISION,
    };
  } catch {
    return null;
  }
};

const originalFactionOf = (ship) => ship?.originFaction ?? ship?.prize?.from ?? ship?.faction ?? null;

const scoreCanonicalString = (summary) => [
  summary.battleId ?? '',
  summary.seed ?? '',
  summary.rulesRevision ?? '',
  summary.ruleset ?? '',
  summary.scenario ?? '',
  summary.volatileSpace ? '1' : '0',
  summary.precision ? '1' : '0',
  summary.outcome ?? '',
  summary.stardates ?? 0,
  summary.score ?? 0,
  summary.grade ?? '',
  summary.casualties?.federationLost ?? 0,
  summary.casualties?.federationSurvived ?? 0,
  summary.casualties?.enemyDestroyed ?? 0,
  summary.casualties?.enemyDisabled ?? 0,
  summary.prizes?.captured ?? 0,
  summary.prizes?.held ?? 0,
  summary.prizes?.lost ?? 0,
  summary.scars?.marks ?? 0,
  summary.scars?.weight ?? 0,
].join('|');

/** Verifies that a score summary (or parsed JSON export) matches its FNV-1a checksum. */
export const verifyScoreChecksum = (summary) => Boolean(
  summary && typeof summary === 'object'
  && typeof summary.checksum === 'string'
  && summary.checksum === fnv1aHex(scoreCanonicalString(summary)),
);

/** Formats a `scoreWar` summary into a clean, shareable plain-text battle card. */
export const formatScoreText = (summary) => {
  if (!summary) return '';
  const mods = [
    summary.scenario !== 'annihilation' ? `scenario=${summary.scenario}` : null,
    summary.volatileSpace ? 'volatile-space' : null,
    summary.precision ? 'precision' : null,
  ].filter(Boolean);
  return [
    'ARGONAUT — BATTLE SCORE CARD',
    `Challenge: ${summary.challengeCode}`,
    `Mode: ${summary.ruleset}${mods.length ? ` (${mods.join(', ')})` : ''}`,
    `Outcome: ${summary.outcomeMessage ?? summary.outcome}`,
    `Grade: ${summary.grade} (${summary.score} pts) · Stardates: ${summary.stardates}`,
    `Federation: ${summary.casualties.federationSurvived} survived, ${summary.casualties.federationLost} lost${summary.casualties.xanaduSurvived === false ? ' (Xanadu lost)' : ''}`,
    `Opposing forces: ${summary.casualties.enemyDestroyed} destroyed, ${summary.casualties.enemyDisabled} disabled/vacant`,
    `Prizes: ${summary.prizes.captured} captured (${summary.prizes.held} held), ${summary.prizes.lost} lost`,
    `Scars endured: ${summary.scars.marks} marks (depth ${summary.scars.weight}) across ${summary.scars.scarredHulls} hull${summary.scars.scarredHulls === 1 ? '' : 's'}`,
    `Battle ID: ${summary.battleId ?? 'none'} · Rules: ${summary.rulesRevision} · Checksum: ${summary.checksum}`,
  ].join('\n');
};

/** Formats the pure verifiable fields of a `scoreWar` summary as pretty JSON. */
export const formatScoreJson = (summary) => {
  if (!summary) return '{}';
  const { text: _text, json: _json, ...payload } = summary;
  return JSON.stringify(payload, null, 2);
};

/**
 * Pure post-war scoring and verifiable export summary. Reads only authoritative
 * fields on `game` (never mutates state, consumes no RNG).
 */
export const scoreWar = (game, { battleId = null, rulesRevision = RULES_REVISION } = {}) => {
  const ships = Array.isArray(game?.ships) ? game.ships : [];
  const lineHulls = ships.filter((ship) => ship && !isDrone(ship) && !isNeutral(ship));
  const outcome = game?.outcome?.kind ?? 'active';
  const outcomeMessage = game?.outcome?.message ?? null;
  const victory = outcome === 'federation-win' || outcome === 'scenario-win';
  const draw = outcome === 'draw' || outcome === 'hopeless-draw';
  const stardates = Math.max(1, Math.round(Number(game?.turn) || 1));

  const fedOrigin = lineHulls.filter((ship) => originalFactionOf(ship) === FACTIONS.FEDERATION);
  const enemyOrigin = lineHulls.filter((ship) => originalFactionOf(ship) !== FACTIONS.FEDERATION);
  const federationSurvived = lineHulls.filter((ship) => ship.status === 'active' && ship.faction === FACTIONS.FEDERATION).length;
  const federationLost = fedOrigin.filter((ship) => ship.status !== 'active' || ship.faction !== FACTIONS.FEDERATION).length;
  const enemyDestroyed = enemyOrigin.filter((ship) => ship.status === 'destroyed').length;
  const enemyDisabled = enemyOrigin.filter((ship) => ship.status === 'vacant' || ship.status === 'surrendered').length;
  const totalLost = lineHulls.filter((ship) => ship.status !== 'active').length;
  const xanadu = ships.find((ship) => ship.id === 'xanadu');
  const xanaduSurvived = xanadu ? (xanadu.status === 'active' && xanadu.faction === FACTIONS.FEDERATION) : null;

  const heldPrizes = lineHulls.filter((ship) => ship.status === 'active'
    && ship.faction === FACTIONS.FEDERATION && ship.prize?.byFaction === FACTIONS.FEDERATION).length;
  const prizesCaptured = Math.max(
    Number(game?.prizesTaken?.[FACTIONS.FEDERATION]) || 0,
    lineHulls.filter((ship) => ship.prize?.byFaction === FACTIONS.FEDERATION).length,
  );
  // Prizes lost: originally-Federation hulls flying enemy colors plus captured
  // Federation prizes that did not survive under Federation colors.
  const fedHullsTakenByEnemy = fedOrigin.filter((ship) => ship.faction !== FACTIONS.FEDERATION && Boolean(ship.prize)).length;
  const prizesLost = fedHullsTakenByEnemy + Math.max(0, prizesCaptured - heldPrizes);

  const fedRelated = lineHulls.filter((ship) => ship.faction === FACTIONS.FEDERATION || originalFactionOf(ship) === FACTIONS.FEDERATION);
  let scarMarks = 0;
  let scarWeight = 0;
  let scarredHulls = 0;
  for (const ship of fedRelated) {
    const marks = scarsOf(ship);
    if (marks.length > 0) {
      scarredHulls += 1;
      scarMarks += marks.length;
      scarWeight += marks.reduce((sum, mark) => sum + mark.weight, 0);
    }
  }

  const basePoints = victory ? 1000 : draw ? 250 : 100;
  const speedBonus = victory ? Math.max(0, 400 - stardates * 5) : 0;
  const survivalBonus = federationSurvived * 60 - federationLost * 80;
  const combatBonus = (enemyDestroyed + enemyDisabled) * 25;
  const prizeBonus = prizesCaptured * 75 + heldPrizes * 40 - prizesLost * 45;
  const volatileBonus = victory && game?.volatileSpace ? 150 : 0;
  const score = Math.max(0, Math.round(basePoints + speedBonus + survivalBonus + combatBonus + prizeBonus + volatileBonus));

  const grade = victory && score >= 1700 && federationLost <= 1
    ? 'S'
    : victory && score >= 1350
      ? 'A'
      : victory && score >= 1000
        ? 'B'
        : (victory || score >= 600)
          ? 'C'
          : 'D';

  const resolvedBattleId = battleId
    ?? game?.battleRecordState?.battleId
    ?? (game?.seed ? allocateBattleId(game.seed) : null);
  const ruleset = game?.realtime ? 'Reimagined (Real-Time)' : game?.reimagined ? 'Reimagined' : 'Classic';
  const scenario = game?.scenario ?? 'annihilation';
  const volatileSpace = Boolean(game?.volatileSpace);
  const precision = Boolean(game?.precision);
  const challengeCode = encodeChallenge({
    seed: game?.seed ?? 'xanadu',
    reimagined: Boolean(game?.reimagined),
    realtime: Boolean(game?.realtime),
    scenario,
    volatileSpace,
    precision,
    rulesRevision,
  });

  const core = {
    version: CHALLENGE_VERSION,
    battleId: resolvedBattleId,
    seed: game?.seed ?? null,
    rulesRevision,
    ruleset,
    scenario,
    volatileSpace,
    precision,
    challengeCode,
    outcome,
    outcomeMessage,
    victory,
    stardates,
    casualties: {
      federationLost,
      federationSurvived,
      enemyDestroyed,
      enemyDisabled,
      totalLost,
      xanaduSurvived,
    },
    prizes: {
      captured: prizesCaptured,
      held: heldPrizes,
      lost: prizesLost,
    },
    scars: {
      marks: scarMarks,
      weight: scarWeight,
      scarredHulls,
    },
    score,
    grade,
  };
  const checksum = fnv1aHex(scoreCanonicalString(core));
  const summary = { ...core, checksum };
  return {
    ...summary,
    text: formatScoreText(summary),
    json: formatScoreJson(summary),
  };
};
