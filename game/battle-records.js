/** Authoritative, ephemeral causal records. Only identity/counters and pending
 * ordnance causes belong in saves; consumers must filter before retaining facts.
 * Resolution collectors are explicitly scoped, never global, and are removed at
 * the outer boundary. Their Symbols survive immutable engine spreads, not JSON.
 */
import { distance, getShip, inRadioContact, isActive, isSpectator, nebulaHides, radioIntegrity, sensorRange } from './state.js';
import { ACE_KILLS } from './constants.js';
import { createRng } from './rng.js';

const COLLECTOR = Symbol('battle resolution collector');
const ACTION = Symbol('battle action context');
const FROZEN = new WeakSet();
const SHIP_SNAPSHOTS = new WeakSet();

const clonePlain = (value) => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = clonePlain(value[i]);
    return out;
  }
  const out = {};
  for (const key in value) {
    if (Object.hasOwn(value, key)) out[key] = clonePlain(value[key]);
  }
  return out;
};

const cloneAndFreeze = (value) => {
  if (value === null || typeof value !== 'object') return value;
  if (FROZEN.has(value)) return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = cloneAndFreeze(value[i]);
    Object.freeze(out);
    FROZEN.add(out);
    return out;
  }
  const out = {};
  for (const key in value) {
    if (Object.hasOwn(value, key)) out[key] = cloneAndFreeze(value[key]);
  }
  Object.freeze(out);
  FROZEN.add(out);
  return out;
};

const markFrozen = (value) => {
  Object.freeze(value);
  FROZEN.add(value);
  return value;
};

const EMPTY_PAYLOAD = markFrozen({});
const STANDARD_DETAIL_KEYS = new Set(['kind', 'actor', 'target', 'payload', 'knowledge', 'simTime', 'actionId', 'source', 'ordnanceId']);

const copy = (value) => (value == null ? value : clonePlain(value));
const timeOf = (game) => game.simTime ?? (game.turn ?? 1) - 1;

/**
 * Deterministic battle identity, derived from the engagement's own seed.
 *
 * Called at battle entry, outside createGame and every gameplay RNG stream: a
 * fresh generator is created and discarded, so no downstream draw shifts.
 *
 * This replaces `crypto.randomUUID`, which was the last authoritative
 * nondeterminism in the engine. It blocked byte-exact state comparison between a
 * live war and a replay of it, and because it requires a secure context it also
 * made play from another device on the LAN throw once served over plain HTTP.
 *
 * `discriminator` exists because a seed alone is NOT a unique engagement
 * identity. A campaign node's battle seed is `${campaign.seed}:battle:${nodeId}`
 * and deliberately omits the turn, so abandoning a node and returning to it
 * later reuses the same seed — measured, not assumed. Since `resolveNodeBattle`
 * dedups on `battleId`, an ID derived from the seed alone would collide and the
 * second engagement would be silently discarded: no result, no service records,
 * no capture. Callers that can re-engage therefore pass the campaign turn, which
 * advances by exactly one per resolved engagement.
 */
export const allocateBattleId = (seed, discriminator = '') => {
  if (seed === undefined || seed === null || seed === '') {
    throw new TypeError('A battle ID is derived from its engagement seed; none was given.');
  }
  return `battle-${createRng(`${seed}#${discriminator}`).next().toString(36).slice(2, 12).padEnd(10, '0')}`;
};

export const enableBattleRecords = (game, { battleId } = {}) => {
  if (game.battleRecordState) return game;
  const id = battleId ?? allocateBattleId(game.seed);
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('A battle ID must be a nonempty string.');
  return { ...game, battleRecordState: { battleId: id, nextAction: 1, nextEvent: 1 } };
};

/** Frozen historical identity, accepting either a hull or an existing snapshot. */
export const snapshotShip = (ship) => {
  if (!ship) return null;
  if (SHIP_SNAPSHOTS.has(ship)) return ship;
  const out = {};
  if (ship.id !== undefined) out.id = ship.id;
  if (ship.name !== undefined) out.name = ship.name;
  if (ship.faction !== undefined) out.faction = ship.faction;
  if (ship.className !== undefined) out.className = ship.className;
  if (ship.captain !== undefined) out.captain = ship.captain;
  if (ship.status !== undefined) out.status = ship.status;
  if (ship.x !== undefined) out.x = ship.x;
  if (ship.y !== undefined) out.y = ship.y;
  markFrozen(out);
  SHIP_SNAPSHOTS.add(out);
  return out;
};

const cloneFlat = (obj) => {
  if (obj == null || typeof obj !== 'object') return obj;
  if (FROZEN.has(obj)) return obj;
  return Object.freeze({ ...obj });
};

const cloneTow = (tow) => {
  if (tow == null || typeof tow !== 'object') return tow;
  const out = {};
  for (const key in tow) {
    if (key !== 'causal' && Object.hasOwn(tow, key)) out[key] = cloneAndFreeze(tow[key]);
  }
  return Object.freeze(out);
};

const condition = (ship) => {
  if (!ship) return null;
  const out = {};
  if (ship.shields !== undefined) out.shields = ship.shields;
  if (ship.crew !== undefined) out.crew = ship.crew;
  if (ship.systems !== undefined) out.systems = cloneFlat(ship.systems);
  if (ship.arcs !== undefined) out.arcs = cloneFlat(ship.arcs);
  if (ship.status !== undefined) out.status = ship.status;
  if (ship.faction !== undefined) out.faction = ship.faction;
  if (ship.x !== undefined) out.x = ship.x;
  if (ship.y !== undefined) out.y = ship.y;
  if (ship.tractorBy !== undefined) out.tractorBy = ship.tractorBy;
  if (ship.kills !== undefined) out.kills = ship.kills;
  if (ship.shotsFired !== undefined) out.shotsFired = ship.shotsFired;
  if (ship.shotsTaken !== undefined) out.shotsTaken = ship.shotsTaken;
  if (ship.dest !== undefined) out.dest = cloneFlat(ship.dest);
  if (ship.tow !== undefined) out.tow = ship.tow ? cloneTow(ship.tow) : ship.tow;
  return Object.freeze(out);
};

const DELTA_SCALARS = ['shields', 'crew', 'x', 'y', 'kills', 'shotsFired', 'shotsTaken'];
const DELTA_MAPS = ['systems', 'arcs'];

/** Actual before/after facts; signed deltas mean after minus before. No rolls. */
export const shipConsequences = (before, after) => {
  const from = condition(before);
  const to = condition(after);
  const delta = {};
  for (let i = 0; i < DELTA_SCALARS.length; i += 1) {
    const key = DELTA_SCALARS[i];
    if (Number.isFinite(from?.[key]) && Number.isFinite(to?.[key])) delta[key] = to[key] - from[key];
  }
  for (let i = 0; i < DELTA_MAPS.length; i += 1) {
    const key = DELTA_MAPS[i];
    const fromMap = from?.[key];
    const toMap = to?.[key];
    if (fromMap || toMap) {
      const diff = {};
      if (fromMap) {
        for (const name in fromMap) {
          if (Object.hasOwn(fromMap, name)) diff[name] = (toMap?.[name] ?? 0) - fromMap[name];
        }
      }
      if (toMap) {
        for (const name in toMap) {
          if (Object.hasOwn(toMap, name) && !Object.hasOwn(diff, name)) diff[name] = toMap[name] - (fromMap?.[name] ?? 0);
        }
      }
      delta[key] = Object.freeze(diff);
    }
  }
  Object.freeze(delta);
  return markFrozen({ before: from, after: to, delta });
};

const GLOBAL_TERMINAL_KINDS = new Set(['destruction', 'surrender', 'battle-outcome', 'command-loss']);
const OPERATION_TERMINAL_KINDS = new Set([
  'hull-extracted', 'rescue-completed', 'rescue-lost', 'rescue-delayed', 'rescue-expired',
  'operation-notice', 'operation-resolved', 'rescue-order', 'recovery-order', 'command-transfer',
]);

/** Event-time policy inputs, not a permission to persist the unrestricted record.
 * Own action, mapper visibility, scanning, radio contact/integrity and terminal
 * broadcast are separate facts so C3 can project only the authorized details.
 */
export const snapshotKnowledge = (game, { actor, target, kind } = {}) => {
  const observer = getShip(game, game.playerShipId);
  const active = isActive(observer);
  const mapperRange = active ? sensorRange(game, observer, 'mapper') : 0;
  const shipKnowledge = (ship) => {
    if (!ship) return null;
    // Attribution may be a saved launch snapshot. Observation must use this
    // event's actual hull position/allegiance, never that historical snapshot.
    const current = getShip(game, ship.id);
    return Object.freeze({
      id: ship.id,
      own: Boolean(current && current.id === game.playerShipId),
      friendly: Boolean(current && observer && current.faction === observer.faction),
      // Match the mapper's unrestricted view when no active command remains.
      // A hull absent from this battlefield has no inferred current sighting.
      visible: Boolean(current && (!active || current.id === observer.id || (distance(observer, current) <= mapperRange && !nebulaHides(game, observer, current)))),
      scanned: Boolean(game.scanned?.[ship.id]),
      radioContact: Boolean(current && active && inRadioContact(game, observer, current)),
    });
  };
  return markFrozen({
    observedAt: timeOf(game), observer: snapshotShip(observer), observerActive: active, spectator: isSpectator(game),
    radioIntegrity: observer ? radioIntegrity(observer) : 0,
    ownAction: actor?.id === game.playerShipId,
    actor: shipKnowledge(actor), target: shipKnowledge(target),
    globalTerminal: GLOBAL_TERMINAL_KINDS.has(kind)
      || Boolean(game.operation && OPERATION_TERMINAL_KINDS.has(kind)),
  });
};

export const beginBattleResolution = (game) => {
  const existing = game[COLLECTOR];
  const records = existing ?? [];
  const owned = !existing;
  return { game: game.battleRecordState && owned ? { ...game, [COLLECTOR]: records } : game, records, owned, start: records.length };
};

export const finishBattleResolution = (scope, game) => {
  let clean = game;
  if (scope.owned && (game[COLLECTOR] || game[ACTION])) {
    clean = { ...game };
    delete clean[COLLECTOR];
    delete clean[ACTION];
  }
  return { game: clean, records: scope.records.slice(scope.start) };
};

/** Capture a complete synchronous resolution without changing its return shape. */
export const withBattleRecords = (game, resolve) => {
  const scope = beginBattleResolution(game);
  const result = resolve(scope.game);
  const wrapped = Boolean(result && Object.hasOwn(result, 'game'));
  const finished = finishBattleResolution(scope, wrapped ? result.game : result);
  return { result: wrapped ? { ...result, game: finished.game } : finished.game, records: finished.records };
};

export const allocateAction = (game, { actor, source = 'manual', command } = {}) => {
  if (!game.battleRecordState) return { game, action: null };
  const state = game.battleRecordState;
  const action = markFrozen({
    actionId: `${state.battleId}:a${state.nextAction}`,
    actor: snapshotShip(actor),
    source,
    command: cloneAndFreeze(command),
    issuedAt: timeOf(game),
    issuingShipId: game.playerShipId,
  });
  return { game: { ...game, battleRecordState: { ...state, nextAction: state.nextAction + 1 } }, action };
};

export const battleActionOf = (game) => game?.[ACTION] ?? null;

/** Observe the existing counter increment while the credited captain's identity
 * is still present. A later capture must not rewrite this threshold crossing.
 */
export const recordAceCrossing = (game, before, after) => {
  const beforeKills = before?.kills ?? 0;
  const kills = after?.kills ?? 0;
  if (!game.reimagined || before?.id !== after?.id || beforeKills >= ACE_KILLS || kills < ACE_KILLS) return game;
  return emitBattleRecord(game, { kind: 'ace', actor: after, payload: { beforeKills, kills } });
};

/** A tow is causal only while its original caster still owns an active beam.
 * Callers must additionally prove this hull moved by that tow this resolution.
 */
export const activeTowCause = (game, ship, cause = ship?.tow?.causal) => {
  const caster = getShip(game, ship?.tractorBy);
  return game.reimagined && cause?.actor?.id === ship?.tractorBy && isActive(caster)
    && caster.faction === cause.actor.faction && caster.systems?.tractor > 0 ? cause : null;
};

/** Report credit is separate from ship.kills, which controls ace/vendetta buffs.
 * Keep one bounded terminal fact per destroyed hull, including launch identity.
 */
export const creditTowCollision = (game, cause, victim) => {
  if (!game.battleRecordState || !cause || victim.status !== 'destroyed' || victim.faction === cause.actor.faction) return game;
  const credits = game.battleRecordState.towCollisionCredits ?? [];
  if (credits.some((entry) => entry.target.id === victim.id)) return game;
  const credit = markFrozen({
    actor: snapshotShip(cause.actor), target: snapshotShip(victim),
    actionId: cause.actionId, source: cause.source, issuingShipId: cause.issuingShipId,
  });
  return { ...game, battleRecordState: { ...game.battleRecordState, towCollisionCredits: [...credits, credit] } };
};

/** Resume a saved launch cause without allocating another accepted action. */
export const withBattleCause = (game, cause, resolve) => {
  if (!game.battleRecordState || !cause) return resolve(game);
  const scope = beginBattleResolution(game);
  const result = resolve({ ...scope.game, [ACTION]: cause });
  const resolved = { ...result.game };
  if (game[ACTION]) resolved[ACTION] = game[ACTION];
  else delete resolved[ACTION];
  return { ...result, ...finishBattleResolution(scope, resolved) };
};

export const emitBattleRecord = (game, details) => {
  if (!game.battleRecordState || !game[COLLECTOR]) return game;
  const state = game.battleRecordState;
  const action = battleActionOf(game);
  const actor = details.actor === undefined ? action?.actor ?? null : details.actor;
  const target = details.target ?? null;
  const record = {};
  for (const key in details) {
    if (Object.hasOwn(details, key)) {
      const value = details[key];
      record[key] = STANDARD_DETAIL_KEYS.has(key) ? value : cloneAndFreeze(value);
    }
  }
  record.battleId = state.battleId;
  record.eventId = `${state.battleId}:e${state.nextEvent}`;
  record.simTime = details.simTime ?? timeOf(game);
  if (action) {
    record.actionId = action.actionId;
    record.source = action.source;
    if (action.ordnanceId) record.ordnanceId = action.ordnanceId;
  }
  if (details.actionId !== undefined) record.actionId = details.actionId;
  record.actor = snapshotShip(actor);
  record.target = snapshotShip(target);
  record.actorId = actor?.id ?? null;
  record.targetId = target?.id ?? null;
  record.payload = details.payload ? cloneAndFreeze(details.payload) : EMPTY_PAYLOAD;
  record.knowledge = details.knowledge ? cloneAndFreeze(details.knowledge) : snapshotKnowledge(game, { actor, target, kind: details.kind });
  Object.freeze(record);
  game[COLLECTOR].push(record);
  return { ...game, battleRecordState: { ...state, nextEvent: state.nextEvent + 1 } };
};

/** One provisional action context, committed only when the resolver accepts it.
 * Validation compares to exactly the prepared input. Rejection discards both
 * provisional identities and emitted records and restores the original game.
 */
export const withBattleAction = (game, options, resolve) => {
  if (!game?.battleRecordState) return resolve(game, null);
  const scope = beginBattleResolution(game);
  const allocated = allocateAction(scope.game, options);
  let prepared = { ...allocated.game, [ACTION]: allocated.action };
  prepared = emitBattleRecord(prepared, { kind: 'action', payload: { command: copy(options.command), ...(options.request ? { request: copy(options.request) } : {}) } });
  const outcome = resolve(prepared, allocated.action);
  const accepted = typeof options.accepted === 'function' ? options.accepted(outcome, prepared)
    : options.accepted ?? outcome.game !== prepared;
  if (!accepted) {
    scope.records.length = scope.start;
    return { ...outcome, game, records: [] };
  }
  let resolved = { ...outcome.game };
  if (game[ACTION]) resolved[ACTION] = game[ACTION];
  else delete resolved[ACTION];
  return { ...outcome, ...finishBattleResolution(scope, resolved) };
};

/** Central parity projection for games/campaigns; leaves all mechanics intact. */
export const stripBattleRecordMetadata = (value) => {
  if (Array.isArray(value)) return value.map(stripBattleRecordMetadata);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['battleRecordState', 'battleId', 'causal', 'campaignShipId', 'serviceRecords', 'serviceRecordState'].includes(key))
    .map(([key, entry]) => [key, stripBattleRecordMetadata(entry)]));
};
