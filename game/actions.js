import { isOperation, operationVisible, recordOperationAssist } from './operations.js';
import { endMaintainedTow, establishMaintainedTow, maintainedTowMove, maintainedTowStartReason, reconcileMaintainedTow } from './maintained-tow.js';
import { prepareRescuePower, recoverOrderReason, rescueOrderReason, updateOperationOrderReports } from './operation-orders.js';
import {
  ACE_KILLS,
  ARC,
  ARCS,
  CAPTAIN_NAMES,
  CREW_DAMAGE_WEIGHT,
  CRIPPLE,
  DEFAULT_CREW_TRANSFER,
  DRONE,
  DRONE_MODES,
  FLEET_SIGNALS,
  FLEET_SIGNAL_IDS,
  GRID_SIZE,
  HYPERSPACE_BURN_CHANCE,
  HYPERSPACE_MIN_SHIELD_LOSS,
  HYPERSPACE_SHIELD_LOSS,
  MANEUVER,
  ORDER_TYPES,
  OVERKILL_DESTROY_MARGIN,
  POWER_SINKS,
  PRIZE,
  RANGES,
  REALTIME,
  REFITS,
  REFIT_OVER_TEMPLATE,
  REIMAGINED_WEAPON_DAMAGE_SCALE,
  SCENARIOS,
  SHIELD_PER_ENGINE,
  SHRAPNEL_DAMAGE,
  SHRAPNEL_EXTRA_RANGE,
  SPREAD,
  STANCES,
  SURGICAL_DAMAGE_FACTOR,
  TARGETED_ORDERS,
  TERRAIN,
  TRACTOR_PULL_PER_UNIT,
  VENDETTA,
  WEAPONS,
} from './constants.js';
import { createRng } from './rng.js';
import { noteFieldCollision, withFieldAction } from './field-diagnostics.js';
import { simTimeOf } from './realtime.js';
import { computePrizeScores, flightRecorderReady } from './scenarios.js';
import { activeTowCause, battleActionOf, creditTowCollision, emitBattleRecord, recordAceCrossing, shipConsequences, snapshotShip, withBattleAction, withBattleCause } from './battle-records.js';
import {
  alertLevel,
  applyHeading,
  arcFocusOf,
  arcsOf,
  autoDistributeFleetSurplus,
  blastRadius,
  captainOf,
  clampPowerAllocation,
  crewCapacity,
  deductArcsProportionally,
  describeOrder,
  describePower,
  distance,
  distributePowerSurplus,
  dockedAt,
  dronesOf,
  effectiveDetectionRange,
  factionTrait,
  movementCapacity,
  maintainedTowPair,
  facePoint,
  facingOf,
  getLivingShips,
  getShip,
  grownArcs,
  hasArcs,
  hasLaunchedDrones,
  heldRelaysOf,
  inRadioContact,
  insideFeature,
  ionStormZone,
  isAce,
  isActive,
  isDrone,
  isImmovable,
  isNeutral,
  isSensorPingActive,
  isSpectator,
  isTractorHeld,
  nebulaHides,
  normalizeDegrees,
  plotCourse,
  powerAllocation,
  powerEffect,
  radioReaches,
  radioStormFactor,
  reactorOutput,
  relayRadioCovers,
  scarShip,
  segmentCrossesFeature,
  sensorRange,
  shieldCapacity,
  shortestAngleDelta,
  spawnDrone,
  stanceOf,
  struckArc,
  strongestFederation,
  systemUnits,
  templateSystems,
  turnBudgetRemaining,
  turnRateOf,
  vendettaGrudge,
  volleyMissChance,
  weaponRange,
} from './state.js';

const unitName = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * Rolls one volley's damage. Shared by the player's shots and the autopilots'.
 * `grudge` is the vendetta captain's escalation against your command ship; at zero
 * the roll is exactly what it has always been, so a classic war is untouched.
 * `powerEff` is the weapons-sink multiplier (1 outside a Reimagined war, so parity
 * holds): routing reactor power into the guns scales the whole band up or down.
 * `durabilityScale` is the Reimagined durability lever (1 elsewhere): the whole
 * band scales with it, so the wide war's battles last long enough for terrain and
 * objectives to matter while the manual's spread ratio is preserved.
 */
export const weaponDamage = (type, shooter, rng, grudge = 0, powerEff = 1, durabilityScale = 1) => {
  const { base, perUnit, spread } = WEAPONS[type];
  const nominal = (base + systemUnits(shooter, type) * perUnit) * (1 + grudge * VENDETTA.damagePerStep) * powerEff * durabilityScale;
  const low = nominal * (1 - spread);
  return Math.max(1, Math.round(low + rng.next() * nominal * 2 * spread));
};

/**
 * What the narrative adds when a volley destroys a hull. Captains are named only in
 * a Reimagined war, so a classic war's log stays exactly as calibrated. `shooter`
 * still carries its pre-kill tally here.
 */
export const killLines = (game, shooter, victim) => {
  if (!game.reimagined) return [];
  const credited = (shooter.kills ?? 0) + 1;
  // A hull whose crew is killed but whose subsystems survive goes dark rather than
  // breaking up: it is a vacant prize the winner can board, not wreckage.
  const fate = victim.status === 'vacant'
    ? `${victim.name} is adrift, its crew dead.`
    : `${victim.name} is destroyed.`;
  // A drone has nobody aboard (round 20): the hull itself is credited, and there
  // is no captain to make an ace, hunt a vendetta, or read as "undefined".
  if (isDrone(shooter)) {
    return [fate, `${shooter.name} is credited with ${credited} kill${credited === 1 ? '' : 's'}.`];
  }
  const lines = [
    fate,
    `${captainOf(shooter)} is credited with ${credited} kill${credited === 1 ? '' : 's'}.`,
  ];
  if (credited === ACE_KILLS) lines.push(`${captainOf(shooter)} is now an ace.`);
  if (shooter.id === game.vendettaShipId && credited % VENDETTA.killsPerStep === 0) {
    lines.push(`${captainOf(shooter)} hunts you still, and every kill makes those volleys bite harder.`);
  }
  return lines;
};

const replaceShip = (game, replacement) => ({
  ...game,
  ships: game.ships.map((ship) => ship.id === replacement.id ? replacement : ship),
});

const completeTurn = (game) => (game.realtime ? game : { ...game, phase: 'computer' });

const result = (game, messages, options = {}) => ({
  game,
  messages: Array.isArray(messages) ? messages : [messages],
  requiresTarget: Boolean(options.requiresTarget),
  ...(options.report ? { report: options.report } : {}),
  ...(options.events ? { events: options.events } : {}),
});

export const fireEvent = (kind, shooter, target, hit, details = {}) => ({
  kind,
  fromId: shooter.id,
  toId: target.id,
  x1: shooter.x,
  y1: shooter.y,
  x2: target.x,
  y2: target.y,
  hit,
  // Called system and power percentage, so the FX layer and the round replay
  // draw a focused beam as something distinct from a standard volley.
  ...details,
});

export const terminalEvent = (kind, cause, ship, options = {}) => ({
  kind,
  shipId: ship.id,
  shipName: ship.name,
  faction: ship.faction,
  x: ship.x,
  y: ship.y,
  cause,
  ...(options.attacker ? {
    attackerId: options.attacker.id,
    attackerName: options.attacker.name,
    attackerFaction: options.attacker.faction,
  } : {}),
  ...(options.surrenderedTo ? { surrenderedTo: options.surrenderedTo } : {}),
});

const invalid = (game, message, requiresTarget = false) => result(game, message, { requiresTarget });

const usableActor = (game) => {
  const ship = getShip(game, game.playerShipId);
  if (!isActive(ship)) return { error: 'Your current command ship is no longer active.' };
  return { ship };
};

const seededRng = (game) => createRng(`${game.seed}:${game.randomStep ?? 0}`);
const advanceRandom = (game) => ({ ...game, randomStep: (game.randomStep ?? 0) + 1 });

const consequenceMilestones = (game, actor, target, consequences, cause, details = {}) => {
  if (!consequences) return game;
  let next = game;
  const { before, after } = consequences;
  if (before.status !== after.status && ['destroyed', 'vacant'].includes(after.status)) {
    next = emitBattleRecord(next, {
      kind: after.status === 'destroyed' ? 'destruction' : 'vacancy', actor, target,
      payload: { cause, status: after.status, ...details },
    });
  }
  const disabled = Object.keys(before.systems ?? {}).filter((name) => before.systems[name] > 0 && after.systems?.[name] === 0);
  if (disabled.length) next = emitBattleRecord(next, {
    kind: 'system-disabled', actor, target, payload: { cause, systems: disabled },
  });
  return next;
};

const resolvedWeapon = (game, actor, target, weapon, outcome, details = {}) => {
  if (!game.battleRecordState) return game;
  return consequenceMilestones(emitBattleRecord(game, {
    kind: 'weapon-resolution', actor, target,
    payload: { weapon, result: outcome, ...details },
  }), actor, target, details.consequences, weapon);
};

const resolvedDamage = (game, actor, before, after, cause, details = {}) => {
  if (!game.battleRecordState) return game;
  const consequences = shipConsequences(before, after);
  const context = battleActionOf(game);
  const creditedActor = context?.ordnanceId ? context.actor : actor;
  return consequenceMilestones(emitBattleRecord(game, {
    kind: 'damage', actor: creditedActor, target: before,
    payload: { cause, ...details, consequences },
  }), creditedActor, before, consequences, cause, cause === 'tractor-collision' ? details : {});
};

// Record only execution inputs, never menu state, DOM nodes or presentation data.
// Exported so the retained action log (game/action-log.js) re-applies the exact
// same whitelist instead of keeping a second copy of it that could drift.
export const commandRequest = (action) => {
  const request = {};
  for (const key of ['targetId', 'shipId', 'dx', 'dy', 'x', 'y', 'towardId', 'towardX', 'towardY', 'power', 'focus', 'amount', 'transferCommand', 'kind', 'sink', 'delta', 'stance', 'degrees', 'deltaDegrees', 'arc', 'signal', 'mode', 'relayId', 'slingshot', 'autoSurplus', 'fleet']) {
    const value = action[key];
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || value === null) request[key] = value;
  }
  if (typeof action.order?.type === 'string') {
    const order = { type: action.order.type };
    if (typeof action.order.relayId === 'string') order.relayId = action.order.relayId;
    if (typeof action.order.x === 'number' && Number.isFinite(action.order.x)) order.x = action.order.x;
    if (typeof action.order.y === 'number' && Number.isFinite(action.order.y)) order.y = action.order.y;
    request.order = order;
  }
  if (action.allocation && typeof action.allocation === 'object') request.allocation = Object.fromEntries(
    POWER_SINKS.filter((sink) => Number.isFinite(action.allocation[sink])).map((sink) => [sink, action.allocation[sink]]),
  );
  if (action.queued && typeof action.queued === 'object' && typeof action.queued.type === 'string') {
    const inner = { type: action.queued.type };
    for (const key of ['targetId', 'shipId', 'dx', 'dy', 'x', 'y', 'towardId', 'towardX', 'towardY', 'power', 'focus', 'amount', 'kind', 'sink', 'delta', 'stance', 'degrees', 'deltaDegrees', 'arc', 'signal', 'mode', 'relayId']) {
      const val = action.queued[key];
      if (typeof val === 'string' || (typeof val === 'number' && Number.isFinite(val))) inner[key] = val;
    }
    request.queued = inner;
  }
  return request;
};

const targetFor = (game, action, actor) => {
  if (!action.targetId) return { reasonCode: 'target-required', error: 'A target is required.', requiresTarget: true };
  const target = getShip(game, action.targetId);
  const recorderWreck = Boolean(target && action.type === 'scan' && target.status === 'destroyed'
    && target.id === game.objectiveShipId && flightRecorderReady(game));
  if (!target || (target.status === 'destroyed' && !recorderWreck)) return { reasonCode: 'target-unavailable', error: 'That target is no longer available.' };
  if (target.id === actor.id) return { reasonCode: 'self-target', error: 'A ship cannot target itself.' };
  if (isOperation(game) && target.faction !== actor.faction && !operationVisible(game, actor, target)) return { reasonCode: 'target-hidden', error: 'That contact is outside local sensor visibility.' };
  return { target, recorderWreck };
};

const hostileTarget = (game, action, actor) => {
  const found = targetFor(game, action, actor);
  if (found.error) return found;
  if (found.target.faction === actor.faction) return { reasonCode: 'wrong-allegiance', error: 'Weapons cannot fire on a friendly target.' };
  if (!isActive(found.target)) return { reasonCode: 'wrong-status', error: 'That target is not an active enemy ship.' };
  return found;
};

const TARGET_ACTIONS = new Set(['phasers', 'photons', 'spread', 'ion', 'tractor', 'scan', 'transport', 'tow-start']);
const ACTION_SYSTEM = { phasers: 'phasers', photons: 'photons', spread: 'spread', ion: 'ion', tractor: 'tractor', scan: 'scanner', transport: 'transporter', move: 'engines', disengage: 'engines', hyperspace: 'engines', map: 'mapper', radio: 'radio' };
const unavailable = (reasonCode, error, extra = {}) => ({ reasonCode, error, ...extra });
const actionRange = (game, actor, type) => type === 'scan' || type === 'transport'
  ? sensorRange(game, actor, ACTION_SYSTEM[type])
  : weaponRange(game, actor, type);

/** Pure own-ship checks, in the same order as command execution. */
const actionHardware = (game, action, actor) => {
  if (action.type === 'disengage' && !game.reimagined) return unavailable('mode-unavailable', 'Disengage is only available in a Reimagined war.');
  const system = ACTION_SYSTEM[action.type];
  if (system && systemUnits(actor, system) <= 0) return unavailable('hardware-unavailable', `${system[0].toUpperCase()}${system.slice(1)} are disabled.`);
  if (['phasers', 'photons', 'spread', 'ion'].includes(action.type) && ionStormZone(game, actor) === 'core') {
    const noun = { phasers: 'weapons', photons: 'weapons', spread: 'torpedo tubes', ion: 'ion emitter' }[action.type];
    return unavailable('ion-storm', `${actor.name}'s ${noun} ${action.type === 'ion' ? 'is' : 'are'} offline in the ion storm.`);
  }
  if (game.reimagined && ['phasers', 'photons', 'spread', 'ion'].includes(action.type) && stanceOf(game, actor) === 'silent') {
    return unavailable('silent-running', `${actor.name} cannot fire weapons while running silent. Switch stance first.`);
  }
  return {};
};

const ownActionEligibility = (game, action, actor) => {
  if (['tow-start', 'tow-release'].includes(action.type) && !game.reimagined) return unavailable('mode-unavailable', 'Maintained towing is only available in Reimagined.');
  if (action.type === 'tow-release' && (!game.maintainedTow || game.maintainedTow.tugId !== actor.id)) return unavailable('no-tow', 'No maintained tow is attached to your command ship.');
  if (maintainedTowPair(game) && ['tractor', 'hyperspace', 'disengage', 'autopilot'].includes(action.type)) return unavailable('tow-attached', 'Release the maintained tow before using that command.');
  if (action.type === 'sensor-ping') {
    if (!game.reimagined) return unavailable('mode-unavailable', 'Active sensor ping is only available in a Reimagined war.');
    const pinger = action.shipId ? getShip(game, action.shipId) : actor;
    if (!pinger || !isActive(pinger) || pinger.faction !== actor.faction) return unavailable('actor-unavailable', 'No active Federation ship selected for sensor ping.');
    if (pinger.id !== actor.id && !inRadioContact(game, actor, pinger)) return unavailable('no-radio', `${pinger.name} is out of radio contact for a sensor ping.`);
    if (systemUnits(pinger, 'scanner') <= 0) return unavailable('hardware-unavailable', 'Scanner are disabled.');
    if (powerEffect(game, pinger, 'sensors') <= 0) return unavailable('hardware-unavailable', `${pinger.name} has no sensor power to emit a ping.`);
    if (ionStormZone(game, pinger) === 'core') return unavailable('ion-storm', `${pinger.name}'s sensors are jammed inside the ion storm core.`);
    if (isSensorPingActive(game, pinger)) return unavailable('already-pinged', `${pinger.name} is already broadcasting an active sensor ping this stardate.`);
    return {};
  }
  if (action.type === 'fleet-signal') {
    if (!game.reimagined) return unavailable('mode-unavailable', 'Fleet signals are only available in a Reimagined war.');
    if (systemUnits(actor, 'radio') <= 0) return unavailable('hardware-unavailable', 'Radio are disabled.');
    if (ionStormZone(game, actor) === 'core') return unavailable('ion-storm', `${actor.name}'s radio is offline in the ion storm.`);
    if (!FLEET_SIGNAL_IDS.includes(action.signal)) return unavailable('invalid-signal', `Unknown fleet signal: ${action.signal}.`);
    return {};
  }
  if (action.type === 'drone-mode') {
    if (!game.reimagined) return unavailable('mode-unavailable', 'Drone wing commands are only available in a Reimagined war.');
    if (!DRONE_MODES.includes(action.mode)) return unavailable('invalid-drone-mode', `Unknown drone mode: ${action.mode}.`);
    const subject = action.shipId ? getShip(game, action.shipId) : actor;
    const carrier = subject?.droneOf ? getShip(game, subject.droneOf) : subject;
    if (!carrier || !isActive(carrier) || carrier.faction !== actor.faction || carrier.className !== 'Carrier') {
      return unavailable('hardware-unavailable', 'An active friendly carrier is required to re-task a drone wing.');
    }
    if (dronesOf(game, carrier.id).length === 0) return unavailable('no-drones', `${carrier.name} has no live drones deployed.`);
    return {};
  }
  const hardware = actionHardware(game, action, actor);
  if (hardware.error) return hardware;
  if (action.type === 'radio' && ionStormZone(game, actor) === 'core') return unavailable('ion-storm', `${actor.name}'s radio is offline in the ion storm.`);
  if (action.type === 'shields' && !flushShields(actor, game)) return systemUnits(actor, 'engines') <= 0
    ? unavailable('hardware-unavailable', `${actor.name} cannot flush engines for shield power.`)
    : unavailable('shields-full', 'Shields are already at full strength.');
  if (action.type === 'launch') {
    if (!game.reimagined) return unavailable('mode-unavailable', 'Fighter drones fly only in a Reimagined war.');
    if (actor.className !== 'Carrier') return unavailable('hardware-unavailable', `${actor.name} carries no drone bay.`);
    if (hasLaunchedDrones(game, actor)) return unavailable('bay-empty', `${actor.name}'s bay is empty — its drones are already away.`);
  }
  if (action.type === 'move' && isTractorHeld(game, actor)) return unavailable('tractor-held', `${actor.name} cannot move while held by a tractor lock. Hyperspace shakes it off.`);
  if (action.type === 'move' && action.dx !== undefined && action.dy !== undefined) {
    const plan = maintainedTowMove(game, Number(action.dx), Number(action.dy), { course: game.realtime });
    if (plan?.error) return unavailable('tow-move-blocked', plan.error);
  }
  if (action.type === 'disengage') {
    if (isTractorHeld(game, actor)) return unavailable('tractor-held', `${actor.name} cannot disengage while held by a tractor lock.`);
    if (!nearestThreat(game, actor)) return unavailable('no-threat', `${actor.name} has no enemy to disengage from.`);
  }
  return {};
};

/**
 * Authoritative target validation shared by inspection and execution. It reads
 * no random values and returns a ship only to engine callers, never to the UI.
 * Keep the validation order: in particular transports check range before crew.
 */
const targetEligibility = (game, action, actor) => {
  const type = action.type;
  if (type === 'tractor' && !action.targetId) return {}; // Release an existing lock.
  const found = ['phasers', 'photons', 'spread', 'ion'].includes(type)
    ? hostileTarget(game, action, actor) : targetFor(game, action, actor);
  if (found.error) return found;
  const target = found.target;
  if (type === 'tow-start') {
    const error = maintainedTowStartReason(game, actor, target, { slingshot: Boolean(action.slingshot) });
    return error ? unavailable('tow-unavailable', error) : found;
  }
  if (type === 'tractor') {
    if (isOperation(game) && action.towardId) {
      const destination = getShip(game, action.towardId);
      if (!destination || (destination.faction !== actor.faction && !operationVisible(game, actor, destination))) return unavailable('target-hidden', 'The tow destination is not in local sensor contact.');
    }
    const rescueTow = target.encounter?.type === 'distress' && target.faction === actor.faction;
    if (target.faction === actor.faction && !rescueTow) return unavailable('wrong-allegiance', 'Weapons cannot fire on a friendly target.');
    if (!isActive(target)) return unavailable('wrong-status', 'That target is not an active enemy ship.');
  }
  const effectiveRange = type === 'scan'
    ? (found.recorderWreck
      ? Math.min(effectiveDetectionRange(game, actor, 'scanner', target), SCENARIOS['hunt-the-vendetta'].recorderRange ?? 15)
      : effectiveDetectionRange(game, actor, 'scanner', target))
    : actionRange(game, actor, type);
  if (distance(actor, target) > effectiveRange) {
    const message = {
      phasers: `${target.name} is out of range for phasers.`, photons: `${target.name} is out of range for photons.`,
      spread: `${target.name} is out of range for the spread torpedoes.`, ion: `${target.name} is out of range for the ion emitter.`,
      tractor: `${target.name} is out of tractor range.`, scan: `${target.name} is out of scanner range.`, transport: `${target.name} is out of transporter range.`,
    }[type];
    return unavailable('out-of-range', message);
  }
  if (type === 'tractor' && isImmovable(target)) return unavailable('target-immovable', `${target.name} is far too massive for the tractor beam to move.`);
  if (type === 'scan' && nebulaHides(game, actor, target)) return unavailable('nebula-obscured', `${target.name} is lost in the static of a nebula.`);
  if (type === 'transport') {
    if (isActive(target) && target.faction !== actor.faction && !isNeutral(target)) return unavailable('wrong-allegiance', 'Cannot transport onto a live enemy ship.');
    const amount = Number(action.amount ?? DEFAULT_CREW_TRANSFER);
    if (!Number.isInteger(amount) || amount < 1) return unavailable('invalid-crew-amount', 'Transport crew amount must be a positive whole number.');
    if (actor.crew <= amount) return unavailable('insufficient-crew', 'Insufficient crew to complete that transport.');
    if (isActive(target) && !isNeutral(target) && Math.min(amount, Math.max(0, crewCapacity(target) - target.crew)) === 0) return unavailable('crew-capacity', `${target.name} has no space for additional crew.`);
    if (!isActive(target) && target.status !== 'vacant') return unavailable('wrong-status', 'Only a vacant ship can be occupied.');
  }
  return found;
};

const commandEligibility = (game, action) => {
  // The real-time cycle precedes other checks in the existing command path.
  const cd = realtimeCooldownFor(game, action.type);
  if (cd.cycles && cd.readyAt > simTimeOf(game)) {
    return unavailable('cooldown', `${getShip(game, game.playerShipId)?.name ?? 'Your ship'} is still cycling — ready again at stardate ${Math.floor(cd.readyAt) + 1}.`);
  }
  if (!game || !action.type) return unavailable('command-required', 'Choose a command.');
  if (isOperation(game) && action.type === 'resign') return unavailable('operation-withdrawal', 'Use End operation to withdraw and account for ships left behind.');
  if (game.outcome || game.phase === 'ended') return unavailable('battle-ended', 'The war has already ended.');
  if (game.phase !== 'player') return unavailable('not-player-turn', 'Wait for the player turn.');
  const usable = usableActor(game);
  if (usable.error) return unavailable('actor-unavailable', usable.error);
  return { actor: usable.ship };
};

/**
 * Read-only command/target availability. Callers must supply targetKnown:false
 * for a contact whose current geometry is not known; this suppresses all target
 * facts and target-dependent reasons. No target systems, shield values, accuracy
 * or damage estimates cross this boundary. Non-target parameterized commands
 * expose their shared readiness/hardware gates; final input validation remains
 * authoritative in execution.
 */
export const actionAvailability = (game, action = {}, { targetKnown = true } = {}) => {
  const actor = game ? getShip(game, game.playerShipId) : null;
  const target = game && targetKnown && action.targetId ? getShip(game, action.targetId) : null;
  const now = game ? simTimeOf(game) : 0;
  const cd = realtimeCooldownFor(game, action.type);
  const readyAt = cd.cycles ? cd.readyAt : now;
  const facts = {
    range: actor && TARGET_ACTIONS.has(action.type) ? actionRange(game, actor, action.type) : null,
    distance: actor && target && target.status !== 'destroyed' ? distance(actor, target) : null,
    readiness: { ready: readyAt <= now, readyAt, simTime: now, remaining: Math.max(0, readyAt - now) },
  };
  let check = commandEligibility(game, action);
  if (!check.error && (action.type === 'queue-action' || action.type === 'clear-queue')) {
    if (!game?.realtime) check = unavailable('mode-unavailable', 'Follow-up order queueing is only available in a real-time war.');
    else if (action.type === 'queue-action') {
      const qCheck = validateQueuedAction(game, action.queued, actor);
      if (qCheck.error) check = qCheck;
    } else if (!game.queuedAction) {
      check = unavailable('no-queue', 'No follow-up action is currently queued.');
    }
    return { available: !check.error, reasonCode: check.reasonCode ?? 'available', reason: check.error ?? '', requiresTarget: Boolean(check.requiresTarget), facts };
  }
  // Slice 3: the maneuver and volley slots gate availability too, so the
  // console, the operations sim, and the execution refusal share one truth.
  if (!check.error && game?.reimagined && !game.realtime && game.phase === 'player') {
    const acted = game.playerActed ?? {};
    if (COMPOSITE_MANEUVER.has(action.type) && (acted.move || acted.volley)) {
      check = unavailable('slot-spent', 'The conn has already acted this stardate.');
    } else if (COMPOSITE_VOLLEY.has(action.type) && acted.volley) {
      check = unavailable('slot-spent', 'The guns have already fired this stardate.');
    }
  }
  if (!check.error) check = ownActionEligibility(game, action, actor);
  if (!check.error && TARGET_ACTIONS.has(action.type)) {
    check = action.targetId && !targetKnown
      ? unavailable('target-unknown', 'Current target position is not known.')
      : targetEligibility(game, action, actor);
  }
  return { available: !check.error, reasonCode: check.reasonCode ?? 'available', reason: check.error ?? '', requiresTarget: Boolean(check.requiresTarget), facts };
};

/**
 * The scan a resting sensor sweep earns: resting the pointer on a hull inside
 * working scanner reach identifies it, because the scan command was already free
 * and the only thing it cost was the click.
 *
 * The gate is the Scan command's own eligibility, so the sweep can never learn
 * something the command would have refused — no wreck (a destroyed hull is not a
 * target), no hull behind nebula static, nothing outside scanner reach or with a
 * dead scanner, nothing while the war is over, paused for resolution, or observed
 * rather than commanded. It is silent by contract: no log line, no report, no
 * journal card, no stardate spent, and the SAME game object back whenever there
 * is nothing new to learn, so a caller in a per-frame loop can compare by identity.
 */
export const sensorSweep = (game, targetId) => {
  if (!game || !targetId || game.scanned?.[targetId]) return game;
  if (!actionAvailability(game, { type: 'scan', targetId }).available) return game;
  const recovered = targetId === game.objectiveShipId && flightRecorderReady(game);
  return {
    ...game,
    scanned: { ...(game.scanned ?? {}), [targetId]: true },
    ...(recovered ? { flightRecorderRecovered: true } : {}),
  };
};

/**
 * Whether a working scanner resolves a hull right now — the sensor card's gate,
 * and deliberately wider than `sensorSweep`: a wreck reads on the sensors as a
 * hulk even though it can never be scanned. Null when the sensors cannot resolve
 * the hull at all, so a mapper-only contact keeps the plain tooltip it always had.
 */
export const sensorContact = (game, targetId) => {
  const actor = getShip(game, game.playerShipId);
  const target = getShip(game, targetId);
  if (!actor || !target || !isActive(actor) || isSpectator(game)) return null;
  if (systemUnits(actor, 'scanner') <= 0) return null;
  const range = effectiveDetectionRange(game, actor, 'scanner', target);
  if (!(range > 0)) return null;
  const reach = distance(actor, target);
  if (reach > range || nebulaHides(game, actor, target)) return null;
  return { range, distance: reach };
};

/**
 * Applies combat damage and marks the frame where it landed (P3).
 *
 * Every damaging path in the engine funnels through here — an aimed volley, a
 * spread salvo's splash, a collision's cripple, self-destruct shrapnel — so this
 * is the one place battle scarring has to be recorded, and the six call sites
 * never have to remember to. `options.cause` names what did the damage for the
 * mark it leaves; `options.arc` is the arc an aimed volley struck, already
 * computed for the shield breakdown, so the scarring costs no extra geometry.
 *
 * A hull with no `scars` list — a classic hull, or one restored from a save
 * written before the field existed — comes back byte-identical, which is how
 * classic parity holds without a branch at any call site.
 */
export const damageShip = (ship, amount, rng = createRng('damage'), options = {}) => {
  const hit = damageShipRules(ship, amount, rng, options);
  return hit === ship ? ship : scarShip(hit, ship, { cause: options.cause ?? 'volley', arc: options.arc ?? null });
};

/**
 * Applies combat damage without changing its ship argument. Shields absorb damage
 * first; each exposed point then removes one crew member or one live subsystem unit,
 * weighted by CREW_DAMAGE_WEIGHT so the crew takes the bulk and the subsystems survive
 * to make a prize worth boarding. When the last crewman dies the volley stops: the hull
 * is left `vacant` and capturable unless its overkill reaches OVERKILL_DESTROY_MARGIN x
 * the surviving subsystems, which tears the frame apart (`destroyed`). A hull with
 * neither crew nor subsystems left is destroyed outright.
 */
const damageShipRules = (ship, amount, rng = createRng('damage'), options = {}) => {
  if (!isActive(ship) || !Number.isFinite(amount) || amount <= 0) return ship;

  let remaining = Math.floor(amount);
  // Directional shields (round 23): an aimed volley carries the arc it struck —
  // that arc's OWN pool absorbs first, then `ARC.spillFraction` of the overflow
  // bleeds into the other arcs in proportion (the 23e durability lever: at 0 one
  // worn flank exposed the crew to every volley, measured far too lethal), and
  // only the rest reaches the internals lottery. A gutted arc still lets the
  // enemy through sooner — its own pool is gone and there is less left to spill
  // into — so presenting the wrong arc genuinely hurts. Any other hit on a hull
  // with arcs is positional: the total absorbs as always and the arcs burn down
  // proportionally. A hull without arcs (classic, a drone, an old save)
  // keeps the single-pool math byte-identically, which is how parity holds.
  const arc = options.arc && ship.arcs ? options.arc : null;
  let arcs = ship.arcs;
  let shields;
  if (arc) {
    const pool = Math.max(0, ship.arcs[arc] ?? 0);
    const absorbed = Math.min(pool, remaining);
    remaining -= absorbed;
    const others = { ...ship.arcs, [arc]: 0 };
    const spill = Math.min(remaining, Math.round(remaining * ARC.spillFraction));
    const bled = deductArcsProportionally(others, spill);
    const othersSum = ARCS.reduce((sum, name) => sum + others[name], 0);
    const spillAbsorbed = Math.min(spill, othersSum);
    arcs = { ...bled, [arc]: pool - absorbed };
    shields = ship.shields - absorbed - spillAbsorbed;
    remaining -= spillAbsorbed;
  } else {
    const absorbed = Math.min(ship.shields, remaining);
    shields = ship.shields - absorbed;
    remaining -= absorbed;
    if (ship.arcs) arcs = deductArcsProportionally(ship.arcs, absorbed);
  }
  const withArcs = (update) => ({ ...update, ...(arcs ? { arcs } : {}) });
  let crew = ship.crew;
  let systems = { ...ship.systems };

  // A called volley burns only the system it was called to: no crew casualties,
  // and the beam checks fire once that system is dead, so whatever damage the
  // roll left over is lost. Shields still absorb the volley first, as always.
  if (options.focus) {
    const burn = Math.min(remaining, systems[options.focus] ?? 0);
    if (burn > 0) systems = { ...systems, [options.focus]: systems[options.focus] - burn };
    return withArcs({ ...ship, shields, crew, systems });
  }

  while (remaining > 0) {
    const live = Object.keys(systems).filter((name) => systems[name] > 0);
    const systemUnits = live.reduce((total, name) => total + systems[name], 0);
    // Each crew member holds CREW_DAMAGE_WEIGHT candidate slots against one per
    // surviving subsystem unit, so a volley can kill the crew before the hull is
    // stripped — see the constant. Without the weight the complement is outranked
    // by the subsystems and every knockout guts the ship instead of leaving a prize.
    const crewSlots = crew > 0 ? crew * CREW_DAMAGE_WEIGHT : 0;
    const slots = crewSlots + systemUnits;
    if (slots === 0) {
      return withArcs({ ...ship, shields, crew: 0, systems, status: 'destroyed', tractorBy: null });
    }
    const roll = rng.next() * slots;
    if (roll < crewSlots) {
      crew -= 1;
      // The volley stops the instant the last crewman falls. The hull is a boardable
      // prize unless this shot overshot the crew hard enough to tear the frame apart
      // too: leftover damage at or past OVERKILL_DESTROY_MARGIN x the surviving
      // subsystems breaks it up. So a precise phaser finish captures an armed hull
      // while a photon spread that overshoots destroys it — see the constant.
      if (crew === 0) {
        const overkill = remaining - 1;
        const shattered = systemUnits === 0 || overkill >= OVERKILL_DESTROY_MARGIN * systemUnits;
        return withArcs({ ...ship, shields, crew: 0, systems, status: shattered ? 'destroyed' : 'vacant', tractorBy: null });
      }
    } else {
      let offset = roll - crewSlots;
      let hit = live[live.length - 1];
      for (const name of live) {
        if (offset < systems[name]) { hit = name; break; }
        offset -= systems[name];
      }
      systems = { ...systems, [hit]: systems[hit] - 1 };
    }
    remaining -= 1;
  }

  return withArcs({
    ...ship,
    shields,
    crew,
    systems,
    // `vacant` means a crew was killed from above zero and the frame survived —
    // a hull that never carried a crew (a round-20 drone) can never be adrift
    // and boardable, so a scratch that only burns its shields leaves it active,
    // and stripping its systems destroys it outright via the empty-lottery path.
    ...(crew <= 0 && ship.crew > 0 ? { status: 'vacant', tractorBy: null } : {}),
  });
};

/**
 * Ion/EMP damage (round 22a, Reimagined): shields absorb the burst first, and the
 * overflow strips subsystem units one at a time — and never touches the crew. This
 * is the disable-not-destroy identity: a hull burned to zero systems is left an
 * intact, still-`active` hulk with its crew alive (never `vacant`, never
 * `destroyed`), which the dockyard rebuilds, a precision war strikes its colors, or
 * an enemy finishes off or boards. Leftover burst past the last system unit is
 * wasted. The system lottery matches `damageShip` (one slot per live unit, same walk
 * order), so ion degrades a hull exactly the way lethal fire would, minus the killing.
 *
 * A burst that reaches the hardware leaves an ion burn on the frame (P3). It is
 * recorded unaimed, because the charge sidesteps facing entirely and soaks against
 * the whole pool — a mark that claimed an arc would be a lie about how ion works.
 */
export const ionDamage = (ship, amount, rng = createRng('ion')) => {
  const hit = ionDamageRules(ship, amount, rng);
  return hit === ship ? ship : scarShip(hit, ship, { cause: 'ion' });
};

const ionDamageRules = (ship, amount, rng = createRng('ion')) => {
  if (!isActive(ship) || !Number.isFinite(amount) || amount <= 0) return ship;
  let remaining = Math.floor(amount);
  // Round 23: an ion burst is not a kinetic hit — it sidesteps facing entirely,
  // soaking against the total pool and burning the arcs down proportionally.
  const soaked = Math.min(ship.shields, remaining);
  const shields = ship.shields - soaked;
  remaining -= soaked;
  const arcs = ship.arcs ? deductArcsProportionally(ship.arcs, soaked) : undefined;
  const systems = { ...ship.systems };
  while (remaining > 0) {
    const live = Object.keys(systems).filter((name) => systems[name] > 0);
    const units = live.reduce((total, name) => total + systems[name], 0);
    if (units === 0) break; // fully disabled — the rest of the charge bleeds into space
    let offset = rng.next() * units;
    let hit = live[live.length - 1];
    for (const name of live) {
      if (offset < systems[name]) { hit = name; break; }
      offset -= systems[name];
    }
    systems[hit] -= 1;
    remaining -= 1;
  }
  // A crewed hull gutted of systems is left an inert hulk to strike its colors or
  // be finished. A crew-0 hull (a round-20 drone) has nobody to surrender it, so
  // stripping its last system breaks it up, exactly as lethal fire would.
  if (ship.crew <= 0 && Object.values(systems).every((units) => units <= 0)) {
    return { ...ship, shields, systems, ...(arcs ? { arcs } : {}), status: 'destroyed', tractorBy: null };
  }
  return { ...ship, shields, systems, ...(arcs ? { arcs } : {}) };
};

/**
 * Ships a fleet order may name: enemies for an intercept, friendlies for escort
 * and screen. Only active hulls can be given as a target.
 */
export const orderTargets = (game, shipId, orderType) => {
  const actor = getShip(game, shipId);
  if (!actor || !isActive(actor)) return [];
  const living = getLivingShips(game).filter((ship) => ship.id !== actor.id);
  // A board order names a derelict — any alliance's, including a struck-colors
  // friendly — which is the one targeted order that does not name an active ship.
  if (orderType === 'board') return living.filter((ship) => ship.status === 'vacant');
  const candidates = living.filter((ship) => isActive(ship));
  return orderType === 'intercept'
    ? candidates.filter((ship) => ship.faction !== actor.faction)
    : candidates.filter((ship) => ship.faction === actor.faction);
};

/**
 * Turns a clicked point on the tactical map into an engine displacement. The move is
 * clamped to what the ship can actually reach this stardate, so clicking past the
 * engine ring burns the full capacity toward that point instead of being refused —
 * the ring is already drawn on the map, so the player can see the limit.
 * Null when the ship cannot maneuver at all.
 */
export const maneuverTo = (game, x, y) => {
  if (game.phase !== 'player' || game.outcome || isSpectator(game)) return null;
  const actor = getShip(game, game.playerShipId);
  if (!isActive(actor) || systemUnits(actor, 'engines') <= 0 || isTractorHeld(game, actor)) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const dx = x - actor.x;
  const dy = y - actor.y;
  const span = Math.hypot(dx, dy);
  if (span < 0.5) return null; // a click on your own hull is not an order
  // Round 31: a real-time destination may lie past this stardate's reach — the
  // hull burns toward it across as many stardates as the drive needs, so the
  // engine ring reads as this stardate's reach, not as an order limit.
  if (game.realtime) {
    const grid = game.gridSize ?? GRID_SIZE;
    return { dx: Math.max(0, Math.min(grid, x)) - actor.x, dy: Math.max(0, Math.min(grid, y)) - actor.y };
  }
  const capacity = movementCapacity(game, actor);
  const reach = Math.min(capacity, span);
  let moveX = Math.round((dx / span) * reach);
  let moveY = Math.round((dy / span) * reach);
  // Rounding both legs independently can push the vector just past the capacity the
  // move command enforces, which would refuse a click that looked perfectly legal.
  const rounded = Math.hypot(moveX, moveY);
  if (rounded > capacity) {
    moveX = Math.trunc((moveX / rounded) * capacity);
    moveY = Math.trunc((moveY / rounded) * capacity);
  }
  return { dx: moveX, dy: moveY };
};

export const eligibleTargets = (game, actionType) => {
  const actor = getShip(game, game.playerShipId);
  if (!actor) return [];
  const ships = getLivingShips(game).filter((ship) => ship.id !== actor.id);
  if (['phasers', 'photons', 'tractor', 'ion', 'spread'].includes(actionType)) {
    return ships.filter((ship) => isActive(ship) && ship.faction !== actor.faction);
  }
  // A drone is never a transporter subject (round 20): no crew to reinforce, and
  // an uncrewed hull is never `vacant`, so it can never be boarded.
  if (actionType === 'transport') return ships.filter((ship) => ship.status !== 'destroyed' && !isDrone(ship));
  if (actionType === 'scan') return ships;
  return ships;
};

/**
 * Picks a sensible preselected target: the nearest hostile inside range for
 * weapons and tractor, the nearest contact for scans, and the nearest friendly
 * for transports. The player can always pick someone else in the prompt.
 */
export const defaultTargetFor = (game, actionType) => {
  const actor = getShip(game, game.playerShipId);
  const targets = eligibleTargets(game, actionType);
  if (!actor || targets.length === 0) return undefined;
  const byDistance = (a, b) => distance(actor, a) - distance(actor, b);
  if (actionType === 'transport') {
    const friendly = targets
      .filter((ship) => isActive(ship) && ship.faction === actor.faction)
      .sort(byDistance)[0];
    return friendly?.id ?? [...targets].sort(byDistance)[0]?.id;
  }
  const enemies = targets.filter((ship) => isActive(ship) && ship.faction !== actor.faction);
  const sorted = [...(enemies.length ? enemies : targets)].sort(byDistance);
  const range = weaponRange(game, actor, actionType);
  if (range) return sorted.find((ship) => distance(actor, ship) <= range)?.id ?? sorted[0].id;
  return sorted[0].id;
};

/**
 * The commands a clicked hull offers in its ship menu: everything your command
 * ship can actually do to it right now — the right kind of target, working
 * hardware, and inside the reach of the system involved. A command that could
 * not land never appears as a button, so the menu reads as a list of what the
 * situation allows rather than a list of refusals.
 */
export const shipCommands = (game, targetId) => {
  const actor = getShip(game, game.playerShipId);
  const target = getShip(game, targetId);
  if (!isActive(actor) || !target || target.status === 'destroyed' || target.id === actor.id) return [];
  const reach = distance(actor, target);
  const hostile = target.faction !== actor.faction;
  // An ion storm's core kills the guns for the stardate (15d), and silent running
  // holds weapon fire (Stream 4), so a jammed or silent command ship is never
  // offered a volley it cannot fire.
  const jammed = ionStormZone(game, actor) === 'core' || (game.reimagined && stanceOf(game, actor) === 'silent');
  const phaserRange = weaponRange(game, actor, 'phasers');
  const tractorRange = weaponRange(game, actor, 'tractor');
  const commands = [];
  const offer = (type, label, available, range) => {
    if (available && reach <= range) commands.push({ type, label });
  };
  if (hostile && isActive(target)) {
    offer('phasers', 'Fire phasers', !jammed && systemUnits(actor, 'phasers') > 0, phaserRange);
    offer('photons', 'Fire photons', !jammed && systemUnits(actor, 'photons') > 0, RANGES.photons);
    // Spread torpedoes (round 22c): only a hull with the tubes is offered the salvo.
    offer('spread', 'Fire spread', !jammed && systemUnits(actor, 'spread') > 0, RANGES.spread);
    // Ion/EMP (round 22a): only a hull that carries the emitter is offered it, so
    // this is Reimagined-gated by construction (no classic hull has ion units).
    offer('ion', 'Fire ion', !jammed && systemUnits(actor, 'ion') > 0, RANGES.ion);
    offer('tractor', 'Tractor beam', systemUnits(actor, 'tractor') > 0 && !isImmovable(target), tractorRange);
    // A directed tow is a Reimagined option: aim the pull at a point or a hull to
    // slam the target into, rather than reeling it straight toward you.
    if (game.reimagined) {
      offer('tractor-direct', 'Direct tow…', systemUnits(actor, 'tractor') > 0 && !isImmovable(target), tractorRange);
    }
  }
  offer('scan', 'Scan', systemUnits(actor, 'scanner') > 0, effectiveDetectionRange(game, actor, 'scanner', target));
  // A drone has no crew berths and never will (round 20), so the transfer that
  // could not land is never offered.
  if (!hostile && isActive(target) && !isDrone(target)) {
    offer('transport', 'Transport crew', systemUnits(actor, 'transporter') > 0, sensorRange(game, actor, 'transporter'));
    if (game.reimagined && !isImmovable(target)) {
      const pair = maintainedTowPair(game);
      if (pair?.target.id === target.id) {
        commands.push({ type: 'tow-release', label: 'Release tow' });
      } else if (!maintainedTowStartReason(game, actor, target)) {
        commands.push({ type: 'tow-start', label: 'Maintain tow' });
      }
    }
  }
  if (target.status === 'vacant') {
    offer('transport', 'Board ship', systemUnits(actor, 'transporter') > 0, sensorRange(game, actor, 'transporter'));
  }
  // Round 24: an active neutral merchant can be seized outright — a transporter
  // party across and the civilian crew strikes its colors.
  if (isActive(target) && isNeutral(target)) {
    offer('transport', 'Seize merchant', systemUnits(actor, 'transporter') > 0, sensorRange(game, actor, 'transporter'));
  }
  return commands;
};

const computerReport = (game, actor) => {
  // A standard command must not out-see the mapper. The hidden reports are the ones
  // the manual says give information your enemies do not have; this one is not.
  // The mapper does not out-see the nebula rule either (15b): a hull hidden in one
  // is absent from the counts and the nearest-contact lines, exactly as on the map.
  const mapped = game.ships.filter((ship) => isActive(ship)
    && (ship.id === actor.id || (distance(actor, ship) <= effectiveDetectionRange(game, actor, 'mapper', ship) && !nebulaHides(game, actor, ship))));
  const allies = mapped.filter((ship) => ship.id !== actor.id && ship.faction === actor.faction);
  // A neutral merchant shows in the mapper counts but is no one's "enemy" (round 24).
  const enemies = mapped.filter((ship) => ship.faction !== actor.faction && !isNeutral(ship));
  const nearest = (ships) => ships
    .map((ship) => ({ ship, range: distance(actor, ship) }))
    .sort((a, b) => a.range - b.range)[0];
  const nearestEnemy = nearest(enemies);
  const nearestAlly = nearest(allies);
  const counts = Object.entries(mapped.reduce((totals, ship) => {
    totals[ship.faction] = (totals[ship.faction] ?? 0) + 1;
    return totals;
  }, {})).map(([faction, count]) => `${faction}: ${unitName(count, 'ship')} on the mapper`);
  const xanadu = getShip(game, 'xanadu');
  return {
    title: 'Ship computer',
    lines: [
      ...(counts.length ? counts : ['Nothing on the mapper.']),
      nearestEnemy ? `Nearest enemy: ${nearestEnemy.ship.name} at ${nearestEnemy.range.toFixed(1)}` : 'Nearest enemy: none within mapper range',
      nearestAlly ? `Nearest ally: ${nearestAlly.ship.name} at ${nearestAlly.range.toFixed(1)}` : 'Nearest ally: none within mapper range',
      // Your own base's bearing is not sensor-limited; the original's computer
      // reports the distance to Xanadu unconditionally.
      xanadu ? `Distance to Xanadu: ${distance(actor, xanadu).toFixed(1)}` : 'Distance to Xanadu: unknown',
    ],
  };
};

/**
 * The directional-shield intel a scan earns (round 23): the arc breakdown and
 * the heading of a hull that fights with arcs. Empty in a classic
 * war, for a drone, and for an old save — `arcsOf` returns null there, so the
 * line reads exactly as it always did.
 */
const arcScanNote = (game, target) => {
  const arcs = arcsOf(game, target);
  if (!arcs) return '';
  return ` (arcs F${arcs.fore} S${arcs.starboard} A${arcs.aft} P${arcs.port}), heading ${Math.round(facingOf(game, target))}°`;
};

const scanReport = (game, target) => ({
  title: `Scan: ${target.name}`,
  lines: [
    `Class: ${target.className}`,
    `Affiliation: ${target.faction}`,
    // Scanning is how you learn who is aboard — in a Reimagined war that is the only
    // way to work out which hull has sworn to hunt Captain Jason. A drone has
    // nobody aboard (round 20), and must never read as "Captain undefined".
    ...(game.reimagined
      ? (isDrone(target)
        ? ['Command: none — an unmanned fighter drone.']
        : [`Captain: ${target.captain}${isAce(target) ? ` — an ace, ${target.kills} kills` : ''}`])
      : []),
    `Status: ${target.status}`,
    ...(isNeutral(target) ? ['Notes: an unarmed neutral merchant — it will run from warships.'] : []),
    ...(target.encounter?.type === 'distress' && isActive(target) && systemUnits(target, 'engines') === 0
      ? ['Notes: broadcasting distress — engines gone, pleading for a tow.']
      : []),
    `Shields: ${target.shields}${arcScanNote(game, target)}`,
    `Crew: ${target.crew}`,
    ...Object.entries(target.systems).map(([name, units]) => `${name}: ${units}`),
  ],
});

const mapReport = (game, actor) => {
  const visible = getLivingShips(game)
    .filter((ship) => ship.id === actor.id || (distance(actor, ship) <= effectiveDetectionRange(game, actor, 'mapper', ship) && !nebulaHides(game, actor, ship)))
    .sort((left, right) => distance(actor, left) - distance(actor, right));
  return {
    title: 'Local tactical map',
    lines: visible.map((ship) => `${ship.name} (${ship.faction}) — ${ship.x},${ship.y} at ${distance(actor, ship).toFixed(1)}`),
  };
};

/**
 * The manual has the radio report "the location and condition of allied ships",
 * so each contact answers with its alert level as well as its range.
 */
const radioReport = (game, actor) => {
  // Radio degrades with the terrain between the hulls (15b + 15d): a contact in a
  // nebula only answers within the reveal range, one in a storm's core never
  // answers, and one in the ring hears at half reach. In Reimagined, held relay
  // nodes extend instant radio coverage across their relay radius as well.
  const senderLive = sensorRange(game, actor, 'radio') * radioStormFactor(game, actor) > 0;
  const relays = game.reimagined && senderLive ? heldRelaysOf(game, actor.faction) : [];
  const contacts = getLivingShips(game)
    .filter((ship) => ship.id !== actor.id && ship.faction === actor.faction
      && (radioReaches(game, actor, ship) || relays.some((relay) => relayRadioCovers(game, relay, ship))));
  return {
    title: 'Radio traffic',
    lines: contacts.length
      ? contacts.map((ship) => `${ship.name}: condition ${alertLevel(ship)} at ${distance(actor, ship).toFixed(1)}; shields ${ship.shields}, crew ${ship.crew}, ${ship.status}.`)
      : ['No allied stations answer within radio range.'],
  };
};

/**
 * Reads the precision-fire dials off a weapon action. Only a precision war gives
 * the player them, and only phasers can be throttled or called — photons scatter
 * by nature — so anything else falls back to a standard volley at full power,
 * exactly what a classic war has always fired.
 */
const precisionSettings = (game, action, type, target) => {
  if (!game.precision || type !== 'phasers') return { power: 100, focus: null };
  const power = Number.isFinite(action.power) ? Math.max(0, Math.min(100, action.power)) : 100;
  const focus = action.focus && Object.keys(target.systems).includes(action.focus) ? action.focus : null;
  return { power, focus };
};

const weaponAction = (game, action, actor, type) => {
  const found = targetEligibility(game, action, actor);
  if (found.error) return invalid(game, found.error, found.requiresTarget);
  if (game.realtime && type === 'photons') {
    // Round 32: the torpedo enters flight — a ballistic run aimed where the
    // target is NOW. Beams (phasers) stay instant. The rolls wait for the
    // detonation, and a target that burns out of the impact radius lives.
    const launched = launchWarhead(game, actor, found.target, 'photons');
    return result(completeTurn(launched), `${actor.name} fires photons at ${found.target.name}.`);
  }
  const { power, focus } = precisionSettings(game, action, type, found.target);
  const details = {
    ...(focus ? { focus } : {}),
    ...(power !== 100 ? { power } : {}),
  };
  const rng = seededRng(game);
  // Terrain accuracy (15c + 15d), one seeded roll against the shared threshold:
  // a volley whose shot line crosses an asteroid field can splash on a rock, and a
  // shooter fighting from an ion storm's ring works its guns through static.
  // Symmetric with the autopilots' volleys; terrain is [] outside a Reimagined
  // war, so the calibrated 12% miss stands untouched there.
  const covered = segmentCrossesFeature(game, actor, found.target, 'asteroids');
  const shooterMissed = rng.next() < volleyMissChance(game, actor, found.target);
  if (shooterMissed) {
    const shooter = { ...actor, shotsFired: actor.shotsFired + 1 };
    const updated = completeTurn(advanceRandom(replaceShip(game, shooter)));
    return result(resolvedWeapon(updated, actor, found.target, type, 'miss', details), `${actor.name} fires ${type} at ${found.target.name}. Missed!${covered ? ' The volley splashes into asteroids.' : ''}`, { events: [fireEvent(type, actor, found.target, false, details)] });
  }
  const grudge = vendettaGrudge(game, actor, found.target);
  const roll = weaponDamage(type, actor, rng, grudge, powerEffect(game, actor, 'weapons'), game.reimagined ? REIMAGINED_WEAPON_DAMAGE_SCALE : 1);
  const damage = focus
    ? Math.round(roll * (power / 100) * SURGICAL_DAMAGE_FACTOR)
    : Math.round(roll * (power / 100));
  const calledUnits = focus ? found.target.systems[focus] : 0;
  const before = found.target.status;
  // Round 23: an aimed volley strikes the target's arc the shooter bears on —
  // null outside a Reimagined war or against a drone, so the hit resolves
  // against the single pool exactly as before.
  const arc = struckArc(game, actor, found.target);
  const hit = damageShip(found.target, damage, rng, { cause: type, ...(focus ? { focus } : {}), ...(arc ? { arc } : {}) });
  const kill = before === 'active' && hit.status !== 'active' ? 1 : 0;
  const shooter = { ...actor, shotsFired: actor.shotsFired + 1, kills: actor.kills + kill };
  const victim = { ...hit, shotsTaken: hit.shotsTaken + 1 };
  const updated = completeTurn(advanceRandom({
    ...game,
    ships: game.ships.map((ship) => {
      if (ship.id === shooter.id) return shooter;
      if (ship.id === victim.id) return victim;
      return ship;
    }),
  }));
  const events = [fireEvent(type, actor, found.target, true, { ...details, ...(arc ? { arc } : {}) })];
  // A hull whose crew is killed but whose frame survives goes dark as a vacant
  // prize, not wreckage: only outright destruction draws the blast and the marker.
  if (hit.status === 'destroyed') {
    events.push({ kind: 'explosion', fromId: actor.id, toId: victim.id, x1: victim.x, y1: victim.y, x2: victim.x, y2: victim.y, hit: true });
    events.push(terminalEvent('destruction', type, victim, { attacker: actor }));
  }
  const powerNote = power !== 100 ? ` at ${power}% power` : '';
  return result(resolvedWeapon(recordAceCrossing(updated, actor, shooter), actor, found.target, type, 'hit', {
    damage, arc, focus, power, consequences: shipConsequences(found.target, victim),
    actorConsequences: shipConsequences(actor, shooter),
  }), [
    focus
      ? `${actor.name} fires a focused phaser beam${powerNote} at ${found.target.name}'s ${focus} for ${damage} damage.`
      : `${actor.name} fires ${type} at ${found.target.name}${powerNote} for ${damage} damage.`,
    ...(arc && hit.arcs ? [`The hit lands on ${found.target.name}'s ${arc} arc.`] : []),
    ...(focus && calledUnits > 0 && hit.systems[focus] === 0
      ? [`${found.target.name}'s ${focus} are disabled.`]
      : []),
    ...(focus && calledUnits === 0 ? [`${found.target.name} has no ${focus} left to burn.`] : []),
    ...(kill ? killLines(game, actor, victim) : []),
  ], { events });
};

/**
 * Fires the ion/EMP emitter (round 22a, Reimagined): a suppression volley that
 * rides the shared accuracy roll and the weapons power sink like the lethal guns,
 * but disables rather than destroys — shields absorb it and the overflow strips
 * subsystems with no crew casualties, so it never scores a kill or a wreck. The
 * player's command; the autopilots' mirror lives in turns.js.
 */
const ionAction = (game, action, actor) => {
  const found = targetEligibility(game, action, actor);
  if (found.error) return invalid(game, found.error, found.requiresTarget);
  const rng = seededRng(game);
  if (rng.next() < volleyMissChance(game, actor, found.target)) {
    const shooter = { ...actor, shotsFired: actor.shotsFired + 1 };
    return result(resolvedWeapon(completeTurn(advanceRandom(replaceShip(game, shooter))), actor, found.target, 'ion', 'miss'),
      `${actor.name} fires an ion burst at ${found.target.name}. Missed!`,
      { events: [fireEvent('ion', actor, found.target, false)] });
  }
  const grudge = vendettaGrudge(game, actor, found.target);
  const amount = weaponDamage('ion', actor, rng, grudge, powerEffect(game, actor, 'weapons'), game.reimagined ? REIMAGINED_WEAPON_DAMAGE_SCALE : 1);
  const before = found.target;
  const hit = ionDamage(before, amount, rng);
  const shooter = { ...actor, shotsFired: actor.shotsFired + 1 };
  const victim = { ...hit, shotsTaken: hit.shotsTaken + 1 };
  const updated = completeTurn(advanceRandom({
    ...game,
    ships: game.ships.map((ship) => (ship.id === shooter.id ? shooter : ship.id === victim.id ? victim : ship)),
  }));
  const stripped = Object.values(before.systems).reduce((total, units) => total + units, 0)
    - Object.values(hit.systems).reduce((total, units) => total + units, 0);
  const burned = Object.keys(hit.systems).filter((name) => before.systems[name] > 0 && hit.systems[name] === 0);
  return result(resolvedWeapon(updated, actor, before, 'ion', 'hit', {
    damage: amount, consequences: shipConsequences(before, victim), actorConsequences: shipConsequences(actor, shooter),
  }), [
    stripped > 0
      ? `${actor.name}'s ion burst tears through ${found.target.name}'s shields, burning out ${unitName(stripped, 'subsystem unit')}.`
      : `${actor.name} fires an ion burst at ${found.target.name}; its shields absorb the charge.`,
    ...(burned.length ? [`${found.target.name}'s ${burned.join(', ')} ${burned.length === 1 ? 'is' : 'are'} disabled.`] : []),
  ], { events: [fireEvent('ion', actor, found.target, true)] });
};

/**
 * Applies one spread-torpedo hit (round 22c): the full rolled damage at the impact
 * point (the target's position) falls off linearly to zero at `SPREAD.splashRadius`,
 * hitting EVERY active hull inside — the primary hardest, and any friendly wingman
 * caught in the blast too (the shooter spares its own hull). Lethal: each hit runs
 * the normal `damageShip` lottery, so a hull in the splash can be gutted, left
 * vacant, or destroyed, and the shooter is credited with every enemy hull the salvo
 * finishes. Shared by the player's command and the autopilots' so both splashes are
 * identical. Returns the raw game (no turn completion); the caller wraps it.
 */
export const spreadSplash = (game, actor, target, full, rng) => spreadSplashAt(game, actor, target, { x: target.x, y: target.y }, full, rng);

/**
 * Round 32: the splash centered on an arbitrary IMPACT POINT — a ballistic
 * warhead detonates where it flew to, not where its target has since moved.
 * `spreadSplash` is the turn-based delegate (impact = the target's position),
 * byte-identical to before; the real-time continuum calls this directly.
 */
export const spreadSplashAt = (game, actor, target, impact, full, rng, creditShooter = true) => {
  const radius = SPREAD.splashRadius;
  const messages = [];
  const events = [];
  let kills = 0;
  let recorded = game;
  const splashed = game.ships.map((ship) => {
    if (!isActive(ship) || ship.id === actor.id) return ship; // the shooter spares itself
    const dist = distance(impact, ship);
    if (dist > radius) return ship;
    const factor = Math.max(0, 1 - dist / radius);
    const amount = Math.max(1, Math.round(full * factor));
    const before = ship.status;
    // Round 23: only the salvo's primary hit is aimed — it lands on the target's
    // arc the launcher bears on. The splash on secondary hulls is positional:
    // it hits the total pool and burns the arcs proportionally.
    const hit = damageShip(ship, amount, rng, ship.id === target?.id ? { cause: 'spread', arc: struckArc(game, actor, target) } : { cause: 'spread' });
    recorded = resolvedDamage(recorded, actor, ship, { ...hit, shotsTaken: hit.shotsTaken + 1 }, 'spread', {
      damage: amount, arc: ship.id === target?.id ? struckArc(game, actor, target) : null,
    });
    if (before === 'active' && hit.status !== 'active') {
      if (ship.faction !== actor.faction) kills += 1;
      events.push({ kind: 'explosion', fromId: actor.id, toId: ship.id, x1: ship.x, y1: ship.y, x2: ship.x, y2: ship.y, hit: true });
      events.push(terminalEvent('destruction', 'spread', hit, { attacker: actor }));
    }
    messages.push(ship.id === target?.id
      ? `${ship.name} takes the full spread for ${amount} damage.`
      : `${ship.name} is caught in the spread for ${amount} damage.`);
    return { ...hit, shotsTaken: hit.shotsTaken + 1 };
  });
  // Round 32: a ballistic warhead already counted its shot at LAUNCH, so the
  // detonation credits kills only — `creditShooter` false. The turn-based path
  // delegates with the default and keeps its byte-identical bookkeeping.
  const ships = splashed.map((ship) => (ship.id === actor.id
    ? { ...ship, ...(creditShooter ? { shotsFired: ship.shotsFired + 1 } : {}), kills: ship.kills + kills }
    : ship));
  return { game: recordAceCrossing({ ...recorded, ships }, getShip(game, actor.id), ships.find((ship) => ship.id === actor.id)), messages, events, kills };
};

/**
 * Round 32: a torpedo enters flight. The warhead is ballistic — aimed at the
 * target's position at launch, no homing — and carries its shooter snapshot so
 * the detonation can resolve the volley even if the launcher dies in flight.
 * The shot is COUNTED here (shotsFired); the rolls wait for the impact, in the
 * continuum. The id rides a counter, never the RNG stream.
 */
export const launchWarhead = (game, actor, target, kind, actionContext = null, aimPoint = null) => {
  const destX = Number.isFinite(aimPoint?.x) ? aimPoint.x : target.x;
  const destY = Number.isFinite(aimPoint?.y) ? aimPoint.y : target.y;
  const dx = destX - actor.x;
  const dy = destY - actor.y;
  const span = Math.hypot(dx, dy) || 1;
  const context = actionContext ?? battleActionOf(game);
  const causal = context ? { ...context, ordnanceId: `${context.actionId}:ordnance` } : null;
  const warhead = {
    id: `ord-${game.ordnanceCount ?? 0}`,
    kind,
    shooterId: actor.id,
    shooter: actor,
    targetId: target.id,
    x: actor.x,
    y: actor.y,
    ux: dx / span,
    uy: dy / span,
    remaining: span,
    ...(causal ? { causal } : {}),
  };
  const launched = {
    ...game,
    ordnance: [...(game.ordnance ?? []), warhead],
    ordnanceCount: (game.ordnanceCount ?? 0) + 1,
    ships: game.ships.map((ship) => (ship.id === actor.id ? { ...ship, shotsFired: ship.shotsFired + 1 } : ship)),
  };
  return emitBattleRecord(launched, {
    kind: 'ordnance-launch', actor: causal?.actor ?? actor, target,
    actionId: causal?.actionId, ordnanceId: causal?.ordnanceId,
    payload: { weapon: kind, result: 'pending', ordnanceId: warhead.id, destination: { x: destX, y: destY } },
  });
};

const spreadAction = (game, action, actor) => {
  const found = targetEligibility(game, action, actor);
  if (found.error) return invalid(game, found.error, found.requiresTarget);
  if (game.realtime) {
    // Round 32: the salvo enters flight — a ballistic spread aimed where the
    // target is NOW. The rolls wait for the detonation; a target that burns
    // out of the blast point is splashed by nothing but vacuum.
    const launched = launchWarhead(game, actor, found.target, 'spread');
    return result(completeTurn(launched), `${actor.name} fires a spread of torpedoes at ${found.target.name}.`);
  }
  const rng = seededRng(game);
  if (rng.next() < volleyMissChance(game, actor, found.target)) {
    const shooter = { ...actor, shotsFired: actor.shotsFired + 1 };
    return result(resolvedWeapon(completeTurn(advanceRandom(replaceShip(game, shooter))), actor, found.target, 'spread', 'miss'),
      `${actor.name} fires a spread of torpedoes at ${found.target.name}. Missed — the salvo splashes nothing.`,
      { events: [fireEvent('spread', actor, found.target, false)] });
  }
  const grudge = vendettaGrudge(game, actor, found.target);
  const full = weaponDamage('spread', actor, rng, grudge, powerEffect(game, actor, 'weapons'), game.reimagined ? REIMAGINED_WEAPON_DAMAGE_SCALE : 1);
  const splash = spreadSplash(game, actor, found.target, full, rng);
  // The salvo's primary hit is aimed, so it struck an arc and the FX can show
  // which; the splash on secondary hulls is positional and stays unaimed.
  const primaryArc = struckArc(game, actor, found.target);
  return result(resolvedWeapon(completeTurn(advanceRandom(splash.game)), actor, found.target, 'spread', 'hit', { damage: full }), [
    `${actor.name} fires a spread of torpedoes at ${found.target.name}.`,
    ...splash.messages,
  ], { events: [fireEvent('spread', actor, found.target, true, primaryArc ? { arc: primaryArc } : {}), ...splash.events] });
};

/** Counts a collision on both hulls; the battle report names the clumsiest captain. */
const collided = (ship) => ({ ...ship, collisions: (ship.collisions ?? 0) + 1 });

/**
 * Cripples a collision survivor: shields burned off and about half its crew and
 * subsystems gone. The share is taken of what the ship actually has left, so it
 * cannot reduce a hull to nothing — the survivor always lives, as the manual says.
 */
const cripple = (ship, rng) => {
  const internals = ship.crew + Object.values(ship.systems).reduce((total, units) => total + units, 0);
  return damageShip(ship, ship.shields + Math.ceil(internals * CRIPPLE.fraction), rng, { cause: 'collision' });
};

const oneCollision = (game, first, second, towCauses = {}) => {
  const causes = [first, second].flatMap((ship) => {
    const cause = activeTowCause(game, ship, towCauses[ship.id]);
    return towCauses[ship.id] && cause ? [{ cause, shipId: ship.id }] : [];
  });
  // Two independently moving tows do not establish a single responsible beam.
  const tow = causes.length === 1 ? causes[0] : null;
  const rng = seededRng(game);
  const destroyedId = rng.pick([first.id, second.id]);
  const destroyed = collided(destroyedShip(getShip(game, destroyedId)));
  const survivor = collided(cripple(getShip(game, destroyedId === first.id ? second.id : first.id), rng));
  let updated = advanceRandom({
    ...game,
    ships: game.ships.map((ship) => ship.id === destroyed.id ? destroyed : ship.id === survivor.id ? survivor : ship),
  });
  const events = [
    { kind: 'explosion', fromId: survivor.id, toId: destroyed.id, x1: destroyed.x, y1: destroyed.y, x2: destroyed.x, y2: destroyed.y, hit: true },
    terminalEvent('destruction', 'collision', destroyed, { attacker: survivor }),
  ];
  const recorded = withBattleCause(updated, tow?.cause, (prepared) => {
    let next = emitBattleRecord(prepared, {
      kind: 'collision', actor: tow?.cause.actor ?? first, target: second,
      payload: { destroyedId: destroyed.id, survivorId: survivor.id, firstId: first.id, secondId: second.id,
        ...(tow ? { cause: 'tractor-collision', towTargetId: tow.shipId } : {}) },
    });
    const cause = tow ? 'tractor-collision' : 'collision';
    for (const [before, other] of [[first, second], [second, first]]) {
      const after = getShip(next, before.id);
      const details = tow ? { towTargetId: tow.shipId, issuingShipId: tow.cause.issuingShipId,
        creditedKill: after.status === 'destroyed' && before.faction !== tow.cause.actor.faction } : {};
      next = resolvedDamage(next, tow?.cause.actor ?? other, before, after, cause, details);
    }
    return { game: tow ? creditTowCollision(next, tow.cause, destroyed) : next };
  });
  updated = recorded.game;
  noteFieldCollision(game, updated, first, second);
  return {
    game: updated,
    messages: [`Collision: ${destroyed.name} is destroyed; ${survivor.name} is crippled.`],
    events,
  };
};

/**
 * Every collision at the actor's position, resolved one pair at a time. Only the
 * first overlapping pair used to be handled, so a ship that arrived on top of two
 * others passed through the second; and a hull destroyed in the first impact
 * cannot collide again.
 */
export const resolveCollision = (game, actor, { towCauses = {} } = {}) => {
  const messages = [];
  const events = [];
  let next = game;
  let current = actor;
  for (const other of game.ships) {
    if (other.id === current.id || !isActive(current)) continue;
    const victim = getShip(next, other.id);
    if (!isActive(victim) || distance(current, victim) >= 1) continue;
    const resolved = oneCollision(next, current, victim, towCauses);
    next = resolved.game;
    messages.push(...resolved.messages);
    events.push(...resolved.events);
    current = getShip(next, current.id);
  }
  return { game: next, messages, events };
};

/**
 * Rock strikes (15c): a hull that ENDS a move or a tractor tow inside an asteroid
 * field rolls a seeded strike for `asteroidStrike.min`–`max` shield damage. Passing
 * through at speed is safe — parking, or being tractor-dumped inside, is not, which
 * is what makes towing an enemy into a field lethal and gives the engines sink a
 * defensive use (outrun the field). The strike burns shields only; the frame itself
 * absorbs rocks once a hull is already dark, and collisions remain the killing blow
 * a tow into the field sets up. Narrated and drawn as an impact burst. Terrain is
 * [] outside a Reimagined war, so this never fires there and no roll is consumed —
 * a classic war keeps its exact seeded sequence (parity).
 */
export const resolveAsteroidStrike = (game, ship) => {
  const current = getShip(game, ship?.id);
  if (!isActive(current) || !insideFeature(game, current, 'asteroids')) return { game, messages: [], events: [] };
  const rng = seededRng(game);
  const rolled = advanceRandom(game);
  if (rng.next() >= TERRAIN.asteroidStrike.chance) return { game: rolled, messages: [], events: [] };
  const amount = rng.integer(TERRAIN.asteroidStrike.min, TERRAIN.asteroidStrike.max);
  const struck = Math.min(current.shields, amount);
  if (struck <= 0) return { game: rolled, messages: [], events: [] };
  // Round 23: a rock strike is positional — it rakes the whole hull, burning the
  // arcs proportionally rather than the one facing the impact.
  const raked = { ...current, shields: current.shields - struck };
  const updated = replaceShip(rolled, current.arcs
    ? { ...raked, arcs: deductArcsProportionally(current.arcs, struck) }
    : raked);
  return {
    game: resolvedDamage(updated, null, current, getShip(updated, current.id), 'asteroids', { damage: struck }),
    messages: [`Asteroid strike: rocks rake ${current.name} for ${struck} shield damage.`],
    events: [{ kind: 'explosion', fromId: current.id, toId: current.id, x1: current.x, y1: current.y, x2: current.x, y2: current.y, hit: true }],
  };
};

/**
 * Locks a Reimagined hull's remaining helm turn budget after a committed maneuver
 * (move, tow-move, disengage, or real-time course plot). Ensures the combined
 * rotation of pre-maneuver helm orders, the maneuver itself, and any post-maneuver
 * helm order never exceeds `MANEUVER.turnRate` (120°) in one stardate. Inert for
 * classic hulls and drones.
 */
const lockTurnBudget = (game, before, after, available) => {
  if (!hasArcs(game, before)) return game;
  const rate = turnRateOf(game, before);
  const turned = Math.round(Math.abs(shortestAngleDelta(facingOf(game, before), facingOf(game, after))));
  if (!game.turnBudget?.[before.id] && turned === 0) return game;
  const remaining = Math.max(0, Math.min(rate, Math.round(available - turned)));
  return {
    ...game,
    turnBudget: {
      ...(game.turnBudget ?? {}),
      [before.id]: { origin: Math.round(facingOf(game, after)), budget: remaining },
    },
  };
};

const moveAction = (game, action, actor) => {
  const dx = Number(action.dx);
  const dy = Number(action.dy);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return invalid(game, 'Movement requires numeric displacement coordinates.');
  const grid = game.gridSize ?? GRID_SIZE;
  const x = actor.x + dx;
  const y = actor.y + dy;
  const towPlan = maintainedTowMove(game, dx, dy, { course: game.realtime });
  if (towPlan?.error) return invalid(game, towPlan.error);
  const availableTurn = turnBudgetRemaining(game, actor) ?? turnRateOf(game, actor);
  // Round 31: a real-time burn plots a destination — the integrator flies it,
  // early arrivals hold, and the boundary resolves what the arrival meets. No
  // capacity gate: speed limits the motion, not the order.
  if (game.realtime) {
    if (x < 0 || x > grid || y < 0 || y > grid) return invalid(game, 'Movement would leave the tactical map.');
    const plotted = plotCourse(game, actor, x, y, availableTurn);
    const turned = lockTurnBudget(replaceShip(game, plotted), actor, plotted, availableTurn);
    return result(emitBattleRecord(completeTurn(turned), {
      kind: 'course-plotted', actor, target: actor,
      payload: { destination: { x, y }, consequences: shipConsequences(actor, plotted) },
    }), [`${actor.name} sets course for ${Math.round(x)},${Math.round(y)}.`]);
  }
  const displacement = Math.hypot(dx, dy);
  const capacity = movementCapacity(game, actor);
  if (displacement > capacity) return invalid(game, `Movement exceeds engine capacity of ${capacity}.`);
  if (x < 0 || x > grid || y < 0 || y > grid) return invalid(game, 'Movement would leave the tactical map.');
  if (towPlan) {
    const movedTug = { ...applyHeading(game, actor, x, y, availableTurn), ...(game.reimagined ? { maneuvered: true } : {}) };
    const movedTarget = applyHeading(game, towPlan.target, towPlan.targetEnd.x, towPlan.targetEnd.y);
    let next = lockTurnBudget(replaceShip(replaceShip(game, movedTug), movedTarget), actor, movedTug, availableTurn);
    next = emitBattleRecord(next, { kind: 'maintained-tow-move', actor, target: towPlan.target,
      payload: { destination: towPlan.targetEnd, consequences: shipConsequences(towPlan.target, movedTarget) } });
    const events = [], messages = [`${actor.name} moves to ${x}, ${y}, towing ${towPlan.target.name} to ${towPlan.targetEnd.x}, ${towPlan.targetEnd.y}.`];
    for (const id of [actor.id, towPlan.target.id]) {
      const ship = getShip(next, id);
      if (!isActive(ship)) continue;
      const collision = resolveCollision(next, ship);
      const strike = resolveAsteroidStrike(collision.game, getShip(collision.game, id));
      next = strike.game;
      messages.push(...collision.messages, ...strike.messages);
      events.push(...collision.events, ...strike.events);
    }
    return result(completeTurn(reconcileMaintainedTow(next)), messages, { events });
  }
  // Round 23: the move implies the heading — a Reimagined hull ends the burn
  // facing the direction it traveled (inert elsewhere, so parity holds).
  // Slice 3: the maneuver prices a volley fired after it (composite miss).
  const movedActor = { ...applyHeading(game, actor, x, y, availableTurn), ...(game.reimagined ? { maneuvered: true } : {}) };
  const withMove = lockTurnBudget(replaceShip(game, movedActor), actor, movedActor, availableTurn);
  const moved = emitBattleRecord(withMove, {
    kind: 'movement', actor, target: actor, payload: { cause: 'move', consequences: shipConsequences(actor, movedActor) },
  });
  const collision = resolveCollision(moved, movedActor);
  // Ending the move inside an asteroid field risks a rock strike (15c).
  const strike = resolveAsteroidStrike(collision.game, movedActor);
  return result(completeTurn(strike.game), [`${actor.name} moves to ${x},${y}.`, ...collision.messages, ...strike.messages], { events: [...collision.events, ...strike.events] });
};

const pullToward = (actor, target, pull, gridSize) => {
  const dx = actor.x - target.x;
  const dy = actor.y - target.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= 0) return { x: target.x, y: target.y };
  const step = Math.min(pull, dist);
  return {
    x: Math.max(0, Math.min(gridSize, Math.round(target.x + (dx / dist) * step))),
    y: Math.max(0, Math.min(gridSize, Math.round(target.y + (dy / dist) * step))),
  };
};

/**
 * One tractor lock: how hard the beam pulls and where it lands the target.
 * Shared by the player's command and the autopilots' so both beams behave alike.
 * Reimagined Cabal `gravitic` hulls (and captured Cabal prizes) gain +20% pull.
 */
export const tractorLock = (actor, target, gridSize = GRID_SIZE, destination = null, tractorEff = 1) => {
  const pullMult = factionTrait(actor)?.tractorPullMultiplier ?? 1;
  const pull = Math.round(systemUnits(actor, 'tractor') * TRACTOR_PULL_PER_UNIT * tractorEff * pullMult * 100) / 100;
  // A directed tow aims the pull at `destination`; otherwise the target is reeled
  // straight toward the caster. The pull budget is the same either way.
  return { pull, position: pullToward(destination ?? actor, target, pull, gridSize) };
};

/**
 * Where a directed tractor tow is aimed: a hull to slam into (`towardId`), or a
 * coordinate (`towardX`/`towardY`), clamped to the field. Null when the action names
 * neither, so the beam falls back to the classic pull toward the caster.
 */
const towDestination = (game, action, grid) => {
  if (action.towardId) {
    const hull = getShip(game, action.towardId);
    if (hull && hull.status !== 'destroyed') return { x: hull.x, y: hull.y };
  }
  if (action.towardX !== undefined && action.towardY !== undefined) {
    const x = Number(action.towardX);
    const y = Number(action.towardY);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { x: Math.max(0, Math.min(grid, Math.round(x))), y: Math.max(0, Math.min(grid, Math.round(y))) };
    }
  }
  return null;
};

const tractorAction = (game, action, actor) => {
  const found = targetEligibility(game, action, actor);
  if (found.error) return invalid(game, found.error, found.requiresTarget);
  if (!action.targetId) {
    const released = game.ships.map((ship) => ship.tractorBy === actor.id ? { ...ship, tractorBy: null } : ship);
    return result(emitBattleRecord(completeTurn({ ...game, ships: released }), {
      kind: 'tractor-release', actor, payload: { targetIds: game.ships.filter((ship) => ship.tractorBy === actor.id).map((ship) => ship.id) },
    }), `${actor.name} releases its tractor lock.`);
  }
  // The beam is a weapon — aimed at enemies — with one exception (round 24): a
  // friendly hull broadcasting distress may be towed, which is the rescue.
  const rescueTow = found.target.encounter?.type === 'distress' && found.target.faction === actor.faction;
  const grid = game.gridSize ?? GRID_SIZE;
  // A directed tow is Reimagined-only; a classic war ignores the fields
  // and pulls toward the caster exactly as calibrated.
  const destination = game.reimagined ? towDestination(game, action, grid) : null;
  const { pull, position } = tractorLock(actor, found.target, grid, destination, powerEffect(game, actor, 'tractor'));
  if (game.realtime) {
    // Round 32: the lock schedules a TOW — the same per-stardate pull total,
    // hauled smoothly across the sub-ticks instead of teleporting. The slam's
    // collision resolves mid-flight in the sweep, and the rock strike rolls
    // when the tow runs out, exactly like a turn-based tow's end.
    const towed = {
      ...facePoint(game, found.target, position.x, position.y),
      tractorBy: actor.id,
      tow: { x: position.x, y: position.y, rate: pull / REALTIME.ticksPerStardate, remaining: pull,
        ...(game.reimagined && battleActionOf(game) ? { causal: battleActionOf(game) } : {}) },
    };
    return result(emitBattleRecord(completeTurn(replaceShip(game, towed)), {
      kind: 'tractor-lock', actor, target: found.target,
      payload: { pull, result: 'hauling', destination: position, distressTow: rescueTow, consequences: shipConsequences(found.target, towed) },
    }), [
      `${actor.name} locks a tractor beam on ${found.target.name}.`,
      `Tractor beam good for ${pull} units pull. ${actor.name} is hauling ${found.target.name} toward ${Math.round(position.x)},${Math.round(position.y)}.`,
    ]);
  }
  // Round 23: a towed hull heads the way it was dragged (Reimagined only).
  const pulled = { ...applyHeading(game, found.target, position.x, position.y), tractorBy: actor.id };
  // A beam can drag a hull straight into another one, and that is a collision like
  // any other — which makes towing an enemy into a friend a real tactic.
  const locked = emitBattleRecord(completeTurn(replaceShip(game, pulled)), {
    kind: 'tractor-lock', actor, target: found.target,
    payload: { pull, result: 'pulled', destination: position, distressTow: rescueTow, consequences: shipConsequences(found.target, pulled) },
  });
  const moved = pulled.x !== found.target.x || pulled.y !== found.target.y;
  const collision = resolveCollision(locked, pulled, { towCauses: moved ? { [pulled.id]: battleActionOf(game) } : {} });
  // A tow that ends inside an asteroid field exposes the victim to a rock strike
  // (15c) — towing an enemy into the rocks is a deliberate weapon.
  const strike = resolveAsteroidStrike(collision.game, pulled);
  return result(strike.game, [
    `${actor.name} locks a tractor beam on ${found.target.name}.`,
    destination
      ? `Tractor beam good for ${pull} units pull. ${actor.name} hauls ${found.target.name} toward ${destination.x}, ${destination.y} — now at ${position.x}, ${position.y}.`
      : `Tractor beam good for ${pull} units pull. ${actor.name} has beamed ${found.target.name} to ${position.x}, ${position.y}.`,
    ...collision.messages,
    ...strike.messages,
  ], { events: [...collision.events, ...strike.events] });
};

/**
 * One capture, whichever path produced it (round 17): the boarding party beams
 * over and the hull comes alive under the boarder's colors. Shared by the
 * player's transporter, a `board` standing order, and an AI captain's
 * opportunistic boarding, so every prize is identical and the vendetta ends on
 * any allegiance flip, exactly as player boarding has always done.
 *
 * In a Reimagined war a flip also stamps the **prize record** — origin, boarder,
 * stardate, and the captain the hull serves no more (kept so the hunt scenario
 * can still name who hunted you) — deals it a new prize captain off the
 * `${seed}:prizes` sub-stream advanced by `game.prizeDraws` (deterministic, and
 * no existing stream shifts), and auto-issues `withdraw` straight onto its
 * orders, so the prize limps rearward until ordered up. Re-manning a friendly
 * derelict (no flip) restores it to service but is not a capture and stamps
 * nothing. Consumes no RNG draws.
 */
export const captureHull = (game, boarder, target, party) => {
  const placed = Math.min(party, boarder.crew - 1, crewCapacity(target));
  const flip = target.faction !== boarder.faction;
  // A seized neutral merchant (round 24) sheds its stamp: from here it is an
  // ordinary hull of the captor's alliance, counted in the war like any prize.
  let captured = { ...target, faction: boarder.faction, status: 'active', crew: placed, tractorBy: null, ...(target.neutral ? { neutral: false } : {}) };
  let next = {
    ...game,
    // Boarding the vendetta ship ends the vendetta; otherwise that hull would
    // keep hunting Captain Jason in its new colors' hands.
    vendettaShipId: flip && game.vendettaShipId === captured.id ? null : game.vendettaShipId,
  };
  const messages = [];
  if (game.reimagined && flip) {
    const draw = game.prizeDraws ?? 0;
    const captain = createRng(`${game.seed}:prizes:${draw}`).pick(CAPTAIN_NAMES);
    const times = (target.prize?.times ?? 0) + 1;
    captured = {
      ...captured,
      captain,
      prize: { from: target.faction, by: boarder.id, byFaction: boarder.faction, turn: game.turn, captain: target.captain, times },
    };
    next = {
      ...next,
      prizeDraws: draw + 1,
      // The cumulative ledger the battle report reads: the per-ship record only
      // remembers the last capture, so "taken, ever" lives here.
      prizesTaken: { ...(next.prizesTaken ?? {}), [boarder.faction]: (next.prizesTaken?.[boarder.faction] ?? 0) + 1 },
      // Direct onto `orders`, not pending: the capturing hull is standing next to
      // its prize, so radio contact is a given.
      orders: { ...(next.orders ?? {}), [captured.id]: { type: 'withdraw', targetId: null } },
    };
    const base = getShip(game, 'xanadu');
    const dest = isOperation(game) ? 'toward the extraction beacon' : base && isActive(base) && base.faction === boarder.faction ? `toward ${base.name}` : 'toward the fleet';
    messages.push(
      `${captured.name} is taken as a prize of the ${boarder.faction} — Captain ${captain} commands her now, and she withdraws ${dest}.`,
      ...(times > 1 ? [`${captured.name} has changed hands ${times} times.`] : []),
    );
    // The bay comes with the hull (round 20): a captured carrier keeps whatever
    // drone complement it launched, and the drones fly for whoever flies her.
    // The prize layer itself never sees a drone — an uncrewed hull is never
    // `vacant`, so it is structurally unprizeable.
    const wing = dronesOf(game, captured.id);
    if (wing.length > 0) messages.push(`The drones of ${captured.name} come over with the prize.`);
  } else if (game.reimagined) {
    messages.push(`A party from ${boarder.name} brings ${captured.name} back into the fight.`);
  }
  const source = { ...boarder, crew: boarder.crew - placed };
  next = {
    ...next,
    ships: next.ships.map((ship) => {
      if (ship.id === captured.id) return captured;
      if (ship.id === source.id) return source;
      // The launched complement follows its carrier's colors (round 20).
      if (flip && isDrone(ship) && ship.droneOf === captured.id && isActive(ship)) return { ...ship, faction: captured.faction };
      return ship;
    }),
  };
  if (next.scenario === 'prize-war') {
    next = { ...next, prizeScores: computePrizeScores(next) };
  }
  next = emitBattleRecord(next, {
    kind: flip ? 'capture' : 'crew-transfer', actor: boarder, target,
    payload: {
      placed, fromFaction: target.faction, toFaction: captured.faction,
      before: snapshotShip(target), after: snapshotShip(captured),
      consequences: shipConsequences(target, captured),
    },
  });
  return { game: next, captured, source, placed, messages };
};

/**
 * Whether a hull can open its bay (round 20): a Reimagined war, an active
 * carrier, and its one complement still aboard. Shared by the player's command,
 * the ship menu, the `launch` order's validation, and the AI branch, so every
 * path reads the same rule.
 */
export const canLaunchDrones = (game, ship) => game.reimagined && isActive(ship)
  && ship.className === 'Carrier' && !hasLaunchedDrones(game, ship);

/**
 * Opens the bay: the carrier's one complement of `DRONE.baySize` fighter drones
 * takes the field at deterministic posts around it, and the bay is marked empty
 * for the rest of the war. Rides the ships array, so every reader — targeting,
 * combat, terrain, fog, reports, the minimap, warSignature — sees the drones
 * like any hull. Consumes NO RNG draws (the board pattern): posts are tried in
 * `DRONE.spawnOffsets` order and skipped only when an active hull already sits
 * there, so the same war state always launches the same complement to the same
 * coordinates and no seeded stream shifts. Returns the raw game (no turn
 * completion) for the AI branch; the player's command wraps it.
 */
export const launchDrones = (game, carrier) => {
  const grid = game.gridSize ?? GRID_SIZE;
  const clamp = (value) => Math.max(0, Math.min(grid, value));
  const taken = (list, x, y) => list.some((hull) => isActive(hull) && Math.hypot(hull.x - x, hull.y - y) < 1);
  const posts = DRONE.spawnOffsets.map(([ox, oy]) => ({ x: clamp(carrier.x + ox), y: clamp(carrier.y + oy) }));
  const open = posts.filter((post) => !taken(game.ships, post.x, post.y));
  // Every post blocked is a field edge case, not a launch failure: the bay flies
  // anyway, at its deterministic posts, and any overlap resolves like the
  // collision it is the moment anything moves.
  const chosen = [...open, ...posts.filter((post) => !open.includes(post))].slice(0, DRONE.baySize);
  const drones = chosen.map((post, index) => spawnDrone(carrier, index + 1, post.x, post.y));
  const flown = { ...carrier, dronesLaunched: true };
  return {
    game: emitBattleRecord({ ...game, ships: [...game.ships.map((ship) => (ship.id === flown.id ? flown : ship)), ...drones] }, {
      kind: 'drone-launch', actor: carrier, payload: { drones: drones.map(snapshotShip) },
    }),
    drones,
    messages: [`${carrier.name} opens its bay and launches ${unitName(drones.length, 'fighter drone')}: ${drones.map((drone) => drone.name).join(', ')}.`],
  };
};

const launchAction = (game, actor) => {
  const out = launchDrones(game, actor);
  return result(completeTurn(out.game), out.messages);
};

const transportAction = (game, action, actor) => {
  const found = targetEligibility(game, action, actor);
  if (found.error) return invalid(game, found.error, found.requiresTarget);
  const amount = Number(action.amount ?? DEFAULT_CREW_TRANSFER);
  // Seizing an active neutral merchant (round 24): the civilian crew strikes its
  // colors rather than fight, and the hull becomes a round-17 prize — cargo hold,
  // complement, and all. Attacking one instead works too, and costs nothing yet:
  // the reputation price is round 25's morale hook.
  if (isActive(found.target) && isNeutral(found.target)) {
    const capture = captureHull(game, actor, found.target, amount);
    return result(completeTurn({
      ...capture.game,
      playerShipId: action.transferCommand ? capture.captured.id : game.playerShipId,
    }), [
      `${capture.captured.name} is seized by ${capture.placed} of ${actor.name}'s crew${action.transferCommand ? '; command transferred.' : '.'}`,
      ...capture.messages,
    ]);
  }
  if (isActive(found.target)) {
    const added = Math.min(amount, Math.max(0, crewCapacity(found.target) - found.target.crew));
    const source = { ...actor, crew: actor.crew - added };
    const target = { ...found.target, crew: found.target.crew + added };
    const updated = completeTurn({ ...game, ships: game.ships.map((ship) => ship.id === source.id ? source : ship.id === target.id ? target : ship) });
    return result(emitBattleRecord(updated, {
      kind: 'crew-transfer', actor, target: found.target,
      payload: { placed: added, sourceCrew: { before: actor.crew, after: source.crew }, targetCrew: { before: found.target.crew, after: target.crew } },
    }), `${added} crew beam from ${actor.name} to ${target.name}.`);
  }
  const capture = captureHull(game, actor, found.target, amount);
  const base = {
    ...capture.game,
    playerShipId: action.transferCommand ? capture.captured.id : game.playerShipId,
  };
  return result(completeTurn(base), [
    `${capture.captured.name} is occupied by ${capture.placed} crew${action.transferCommand ? '; command transferred.' : '.'}`,
    ...capture.messages,
  ]);
};

const destroyedShip = (ship) => ({
  ...ship,
  status: 'destroyed',
  crew: 0,
  shields: 0,
  tractorBy: null,
  // Round 23: a wreck holds no arcs — keep the breakdown consistent with the pool.
  ...(ship.arcs ? { arcs: Object.fromEntries(ARCS.map((arc) => [arc, 0])) } : {}),
});

/**
 * The blast itself, without ending a turn: everything inside the radius dies and a
 * wider ring takes shrapnel. Shared by the player's `=` and by an Axis captain who
 * would rather take the enemy fleet with them.
 */
export const detonate = (game, actor) => {
  const rng = seededRng(game);
  const blast = blastRadius(actor, game);
  const shrapnel = blast + SHRAPNEL_EXTRA_RANGE;
  const messages = [`${actor.name} is self-destructing.  Blast range ${blast}.`];
  const events = [];
  // The detonator's captain is credited with every enemy hull the blast finishes off,
  // exactly as a weapon kill is; friendlies caught in the same blast are not.
  let kills = 0;
  let recorded = emitBattleRecord(game, { kind: 'self-destruct', actor, payload: { blastRadius: blast, shrapnelRadius: shrapnel } });
  const damageFacts = [];
  const victims = game.ships.map((ship) => {
    if (ship.id === actor.id) {
      events.push(terminalEvent('destruction', 'self-destruct', ship));
      const destroyed = destroyedShip(ship);
      damageFacts.push({ before: ship });
      return destroyed;
    }
    if (!isActive(ship)) return ship;
    const range = distance(actor, ship);
    if (range <= blast) {
      messages.push(`${ship.name} falls within blast range.`);
      events.push(terminalEvent('destruction', 'self-destruct', ship, { attacker: actor }));
      if (ship.faction !== actor.faction) kills += 1;
      const destroyed = destroyedShip(ship);
      damageFacts.push({ before: ship });
      return destroyed;
    }
    if (range <= shrapnel) {
      const damage = SHRAPNEL_DAMAGE.base + rng.integer(SHRAPNEL_DAMAGE.min, SHRAPNEL_DAMAGE.max);
      messages.push(`${ship.name} has been hit by shrapnel.  Damage to shields: ${damage} units.`);
      const damaged = damageShip(ship, damage, rng, { cause: 'shrapnel' });
      damageFacts.push({ before: ship, damage });
      if (damaged.status === 'destroyed') {
        events.push(terminalEvent('destruction', 'self-destruct', damaged, { attacker: actor }));
        if (ship.faction !== actor.faction) kills += 1;
      }
      return damaged;
    }
    return ship;
  });
  // Fold the tally into the detonator's own record: it is destroyed, but its kills
  // still count toward aces, the top gun, and the alliance statistics.
  const ships = victims.map((ship) => ship.id === actor.id
    ? { ...ship, kills: (ship.kills ?? 0) + kills }
    : ship);
  for (const fact of damageFacts) {
    recorded = resolvedDamage(recorded, actor, fact.before, ships.find((ship) => ship.id === fact.before.id), 'self-destruct',
      fact.damage === undefined ? {} : { damage: fact.damage });
  }
  return { game: recordAceCrossing(advanceRandom({ ...recorded, ships }), getShip(game, actor.id), ships.find((ship) => ship.id === actor.id)), messages, events };
};

const selfDestructAction = (game, actor) => {
  const blast = detonate(game, actor);
  return result(completeTurn(blast.game), blast.messages, { events: blast.events });
};

const hyperspaceAction = (game, action, actor) => {
  const rng = seededRng(game);
  if (rng.next() < HYPERSPACE_BURN_CHANCE) {
    return result(
      resolvedDamage(completeTurn(advanceRandom(replaceShip(game, destroyedShip(actor)))), actor, actor, destroyedShip(actor), 'hyperspace'),
      `${actor.name} has burnt up trying to hyperspace.`,
      { events: [terminalEvent('destruction', 'hyperspace', actor)] },
    );
  }
  const grid = game.gridSize ?? GRID_SIZE;
  const x = action.x === undefined ? rng.integer(1, grid - 1) : Number(action.x);
  const y = action.y === undefined ? rng.integer(1, grid - 1) : Number(action.y);
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > grid || y < 0 || y > grid) {
    return invalid(game, 'Hyperspace destination must be valid map coordinates.');
  }
  const shieldDamage = Math.max(HYPERSPACE_MIN_SHIELD_LOSS, Math.ceil(shieldCapacity(actor) * HYPERSPACE_SHIELD_LOSS));
  // Round 23: a jump has no meaningful heading — the hull keeps its prior facing —
  // and its shield loss is positional, burning the arcs proportionally.
  const emerged = { ...actor, x, y, shields: Math.max(0, actor.shields - shieldDamage), tractorBy: null };
  const relocated = actor.arcs
    ? { ...emerged, arcs: deductArcsProportionally(actor.arcs, actor.shields - emerged.shields) }
    : emerged;
  // Materializing inside another hull is a collision like any other, which makes a
  // jump onto an enemy a suicide ram.
  const jumped = resolvedDamage(completeTurn(advanceRandom(replaceShip(game, relocated))), actor, actor, relocated, 'hyperspace', { damage: actor.shields - relocated.shields });
  const collision = resolveCollision(jumped, relocated);
  return result(
    collision.game,
    [`${actor.name} enters hyperspace and emerges at ${x},${y}; shields lose ${shieldDamage}.`, ...collision.messages],
    { events: collision.events },
  );
};

/**
 * Engine power flushed into shields. Shared by the player's `1` and the
 * autopilots', so an enemy captain reinforces its shields exactly as you do. Null
 * when there are no engines to flush or the shields are already full.
 */
export const flushShields = (actor, game = null) => {
  if (systemUnits(actor, 'engines') <= 0) return null;
  const shields = Math.min(shieldCapacity(actor), actor.shields + systemUnits(actor, 'engines') * SHIELD_PER_ENGINE);
  if (shields === actor.shields) return null;
  // Round 23: the flushed gain pours into the breakdown — the focused arc first,
  // then the weakest — exactly like the reactor regen and the dockyard top-up.
  const arcs = grownArcs(game, actor, shields);
  return { ship: { ...actor, shields, ...(arcs ? { arcs } : {}) }, gained: shields - actor.shields };
};

/**
 * Issues a standing fleet order. Orders cost no turn — but they travel by radio,
 * so a ship out of contact (and out of Xanadu's relay) does not act on one until
 * the next stardate.
 */
const setOrder = (game, action, actor) => {
  if (!game.reimagined) return invalid(game, 'Fleet orders are only issued in a Reimagined war.');
  const ship = getShip(game, action.shipId);
  if (!ship) return invalid(game, 'No such ship.');
  if (ship.faction !== actor.faction) return invalid(game, 'Only Federation ships take your orders.');
  if (!isActive(ship)) return invalid(game, `${ship.name} cannot take orders.`);
  const type = action.order?.type;
  if (!ORDER_TYPES.includes(type)) return invalid(game, `Unknown order: ${type}.`);

  const order = { type, targetId: null };
  if (['rescue', 'recover'].includes(type)) {
    if (isOperation(game)) {
      const reason = type === 'recover' ? recoverOrderReason(game, ship) : rescueOrderReason(game, ship);
      if (reason) return invalid(game, reason);
      order.targetId = type === 'recover' ? game.operation.prizeId : game.operation.targetId;
    } else if (type === 'rescue') {
      if (ship.id === game.playerShipId || isImmovable(ship) || isDrone(ship)) {
        return invalid(game, 'Choose an active mobile wingman to run a rescue tow.');
      }
      if (systemUnits(ship, 'tractor') <= 0 || systemUnits(ship, 'engines') <= 0) {
        return invalid(game, 'The rescue tug needs working engines and tractor hardware.');
      }
      let target = action.targetId ? getShip(game, action.targetId) : null;
      if (action.targetId) {
        if (!target || !isActive(target) || target.faction !== ship.faction || target.id === ship.id || isImmovable(target) || isDrone(target) || target.crew <= 0) {
          return invalid(game, 'A rescue order names an active friendly hull that can be towed.', true);
        }
      } else {
        target = game.ships
          .filter((s) => isActive(s) && s.faction === ship.faction && s.id !== ship.id && !isImmovable(s) && !isDrone(s) && s.crew > 0
            && (s.encounter?.type === 'distress' || systemUnits(s, 'engines') === 0))
          .sort((a, b) => (a.encounter?.type === 'distress' ? 0 : 1) - (b.encounter?.type === 'distress' ? 0 : 1)
            || distance(ship, a) - distance(ship, b) || a.id.localeCompare(b.id))[0] ?? null;
        if (!target) return invalid(game, 'No stranded friendly hull found to rescue.');
      }
      order.targetId = target.id;
    } else {
      // Ordinary Reimagined war `recover`: board a vacant derelict and escort it home.
      if (isImmovable(ship) || isDrone(ship)) return invalid(game, 'Choose an active mobile hull to recover a prize.');
      if (systemUnits(ship, 'engines') <= 0 || systemUnits(ship, 'transporter') <= 0 || ship.crew <= 1) {
        return invalid(game, 'Recovery needs working engines, transporters, and crew to spare.');
      }
      let target = action.targetId ? getShip(game, action.targetId) : null;
      if (action.targetId) {
        if (!target || target.status !== 'vacant' || isImmovable(target)) {
          return invalid(game, 'A recover order names a vacant derelict hull.', true);
        }
      } else {
        target = game.ships
          .filter((s) => s.status === 'vacant' && !isImmovable(s))
          .sort((a, b) => distance(ship, a) - distance(ship, b) || a.id.localeCompare(b.id))[0] ?? null;
        if (!target) return invalid(game, 'No vacant derelict hull available to recover.');
      }
      order.targetId = target.id;
    }
  } else if (type === 'relay') {
    const relays = (game.terrain ?? []).filter((feature) => feature.type === 'relay');
    if (relays.length === 0) return invalid(game, 'There are no relay nodes in this sector.');
    const requestedId = action.order?.relayId ?? action.relayId ?? action.targetId ?? null;
    const relay = requestedId
      ? relays.find((feature) => feature.id === requestedId)
      : [...relays].sort((a, b) => ((game.held?.[a.id] === ship.faction ? 1 : 0) - (game.held?.[b.id] === ship.faction ? 1 : 0))
        || distance(ship, a) - distance(ship, b) || a.id.localeCompare(b.id))[0];
    if (!relay) return invalid(game, 'Choose a valid relay node to hold or contest.');
    order.targetId = relay.id;
    order.relayId = relay.id;
  } else if (type === 'rally') {
    const grid = game.gridSize ?? GRID_SIZE;
    const rawX = action.order?.x ?? action.x;
    const rawY = action.order?.y ?? action.y;
    const x = Number(rawX);
    const y = Number(rawY);
    if (rawX === undefined || rawY === undefined || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > grid || y < 0 || y > grid) {
      return invalid(game, 'Rally order requires valid map coordinates.');
    }
    order.x = Math.round(x);
    order.y = Math.round(y);
  } else if (type === 'board') {
    // The one targeted order whose subject is a derelict rather than an active
    // ship — and a Reimagined-war order only, so a classic war never
    // musters a boarding party (round 17).
    if (!game.reimagined) return invalid(game, 'Boarding parties are only mustered in a Reimagined war.');
    const target = getShip(game, action.targetId);
    if (!target || target.status !== 'vacant') return invalid(game, 'A board order names a derelict hull.', true);
    order.targetId = target.id;
  } else if (type === 'launch') {
    // The bay order (round 20), Reimagined-only like board: it names no target —
    // the carrier looses its complement when the enemy closes inside
    // DRONE.launchRange — and only a carrier with drones still aboard can take it.
    if (!game.reimagined) return invalid(game, 'Fighter drones fly only in a Reimagined war.');
    if (ship.className !== 'Carrier') return invalid(game, `${ship.name} carries no drone bay.`);
    if (hasLaunchedDrones(game, ship)) return invalid(game, `${ship.name}'s bay is empty — its drones are already away.`);
  } else if (TARGETED_ORDERS.includes(type)) {
    const target = getShip(game, action.targetId);
    if (!target || !isActive(target)) return invalid(game, 'That order needs an active ship to name.', true);
    if (target.id === ship.id) return invalid(game, `${ship.name} cannot be ordered against itself.`);
    const wantsFriendly = type !== 'intercept';
    if (wantsFriendly && target.faction !== ship.faction) return invalid(game, 'Escort and screen name a friendly ship.');
    if (!wantsFriendly && target.faction === ship.faction) return invalid(game, 'Intercept names an enemy ship.');
    order.targetId = target.id;
  }

  const label = describeOrder(game, order);
  const autoEvasive = type === 'withdraw' && game.stances?.[ship.id] !== 'silent'
    ? { stances: { ...(game.stances ?? {}), [ship.id]: 'evasive' } }
    : {};
  let ordered = { ...game, ...autoEvasive, orders: { ...(game.orders ?? {}), [ship.id]: order } };
  if (isOperation(game) && [type, game.orders?.[ship.id]?.type, game.pendingOrders?.[ship.id]?.type].some((value) => ['rescue', 'recover'].includes(value))) {
    const pendingOrders = { ...game.pendingOrders };
    delete pendingOrders[ship.id];
    ordered = { ...ordered, pendingOrders };
  }
  const delivered = () => isOperation(game) ? updateOperationOrderReports(reconcileMaintainedTow(prepareRescuePower(ordered))) : reconcileMaintainedTow(ordered);
  if (ship.id === actor.id) return result(delivered(), `${ship.name} will ${label}.`);
  if (inRadioContact(game, actor, ship)) return result(delivered(), `${ship.name} acknowledges: ${label}.`);
  return result(
    { ...game, pendingOrders: { ...(game.pendingOrders ?? {}), [ship.id]: order } },
    `${ship.name} is out of radio contact; the order to ${label} will reach it next stardate.`,
  );
};

/**
 * A one-time dockyard refit: extra system units rather than hull capacity, so
 * nothing downstream needs a capacity override. The hull must be inside the
 * dockyard ring, and one refit per hull per war keeps it a choice rather than a
 * treadmill.
 */
const setRefit = (game, action, actor) => {
  if (!game.reimagined) return invalid(game, 'Refits are a Reimagined option.');
  const ship = getShip(game, action.shipId);
  if (!ship || ship.faction !== actor.faction || !isActive(ship)) return invalid(game, 'That hull cannot be refitted.');
  if (game.refits?.[ship.id]) return invalid(game, `${ship.name} has already taken its refit this war.`);
  const refit = REFITS[action.kind];
  if (!refit) return invalid(game, `Unknown refit: ${action.kind}.`);
  // A reactor upgrade needs a reactor to upgrade, which only Reimagined hulls carry.
  if ('reactor' in refit.systems && !game.reimagined) return invalid(game, 'A reactor upgrade is only available in a Reimagined war.');
  const base = dockedAt(game, ship);
  if (!base) return invalid(game, `${ship.name} must be inside the dockyard ring to be refitted.`);
  const template = templateSystems(ship);
  for (const [system, units] of Object.entries(refit.systems)) {
    if ((ship.systems[system] ?? 0) + units > (template[system] ?? 0) + REFIT_OVER_TEMPLATE) {
      return invalid(game, `${ship.name} cannot carry more ${system}.`);
    }
  }
  const systems = { ...ship.systems };
  for (const [system, units] of Object.entries(refit.systems)) systems[system] = (systems[system] ?? 0) + units;
  const updated = {
    ...game,
    refits: { ...(game.refits ?? {}), [ship.id]: action.kind },
    ships: game.ships.map((entry) => (entry.id === ship.id ? { ...entry, systems } : entry)),
  };
  const detail = Object.entries(refit.systems).map(([system, units]) => `${system} +${units}`).join(', ');
  return result(updated, `${ship.name} is refitted at ${base.name}: ${detail}.`);
};

/**
 * Sets a hull's reactor power allocation. Like a fleet order it costs no turn — it is
 * a bridge decision, not a maneuver — and it persists until changed. Reimagined only.
 *
 * Takes either a whole `allocation`, or a `sink` + `delta` nudge from the console pips.
 * A nudge never redistributes the other sinks: increasing past the live reactor budget
 * is refused outright rather than silently stealing from another system, and a sink
 * never drops below zero.
 */
const setPower = (game, action, actor) => {
  if (!game.reimagined) return invalid(game, 'Power management is only available in a Reimagined war.');
  if (action.autoSurplus && action.fleet) {
    const boosted = autoDistributeFleetSurplus(game, actor.faction);
    if (boosted === game) return invalid(game, 'No unspent reactor surplus available to distribute.');
    return result(boosted, 'Federation fleet distributes surplus reactor power across priority sinks.');
  }
  const ship = getShip(game, action.shipId ?? game.playerShipId);
  if (!ship || !isActive(ship)) return invalid(game, 'No such hull to set power for.');
  if (ship.faction !== actor.faction) return invalid(game, 'Only Federation hulls take your power settings.');

  if (action.autoSurplus || action.mode === 'auto-surplus') {
    const allocation = distributePowerSurplus(game, ship);
    return result(
      { ...game, power: { ...(game.power ?? {}), [ship.id]: allocation } },
      `${ship.name} distributes surplus power: ${describePower(allocation)}.`,
    );
  }

  let requested = action.allocation;
  if (!requested && POWER_SINKS.includes(action.sink) && Number.isFinite(Number(action.delta))) {
    const current = powerAllocation(game, ship);
    const proposed = { ...current, [action.sink]: Math.max(0, (current[action.sink] ?? 0) + Math.trunc(Number(action.delta))) };
    const total = POWER_SINKS.reduce((sum, sink) => sum + proposed[sink], 0);
    // The budget includes any relay-node bonus the alliance holds (round 16).
    if (total > reactorOutput(ship, game)) return invalid(game, `${ship.name}'s reactor cannot spare the power.`);
    requested = proposed;
  }
  if (!requested) return invalid(game, 'Specify a power allocation or a sink to adjust.');

  const allocation = clampPowerAllocation(requested, ship, game);
  return result(
    { ...game, power: { ...(game.power ?? {}), [ship.id]: allocation } },
    `${ship.name} sets power: ${describePower(allocation)}.`,
  );
};

/**
 * Sets a hull's combat stance (round 21). Like power and fleet orders it costs no
 * turn — a bridge decision, not a maneuver — and persists until changed. Reimagined
 * only, and only Federation hulls take your stance orders (the AI captains hold
 * theirs by doctrine). The stance biases the shared `volleyMissChance` roll: firing
 * sharpens the hull's own guns but leaves it easier to hit, evasive does the reverse.
 */
const setStance = (game, action, actor) => {
  if (!game.reimagined) return invalid(game, 'Combat stances are only available in a Reimagined war.');
  const ship = getShip(game, action.shipId ?? game.playerShipId);
  if (!ship || !isActive(ship)) return invalid(game, 'No such hull to set a stance for.');
  if (ship.faction !== actor.faction) return invalid(game, 'Only Federation hulls take your stance orders.');
  const stance = action.stance;
  if (!STANCES.includes(stance)) return invalid(game, `Unknown stance: ${stance}.`);
  return result(
    { ...game, stances: { ...(game.stances ?? {}), [ship.id]: stance } },
    `${ship.name} sets ${stance} stance.`,
  );
};

/**
 * Turns a hull to a new heading (round 23, rate-limited per `MANEUVER.turnRate`).
 * Like stance and power it costs no turn — a helm order, not a maneuver — and
 * persists until the next move or turn. Reimagined only, and only Federation hulls
 * take your helm orders (the AI captains face their threats by doctrine).
 *
 * Enforces the 120°/stardate helm rate across explicit helm orders and maneuvers
 * via `game.turnBudget` (never attached to classic hulls). Requests beyond the
 * remaining budget clamp to the limit with an explicit notice, and further turns
 * once exhausted are refused until the next stardate.
 */
const setFacing = (game, action, actor) => {
  if (!game.reimagined) return invalid(game, 'Directional shields are only available in a Reimagined war.');
  const ship = getShip(game, action.shipId ?? game.playerShipId);
  if (!ship || !isActive(ship)) return invalid(game, 'No such hull to turn.');
  if (ship.faction !== actor.faction) return invalid(game, 'Only Federation hulls take your helm orders.');
  if (isDrone(ship)) return invalid(game, `${ship.name} has no heading to set.`);
  const rate = turnRateOf(game, ship);
  const currentFacing = Math.round(facingOf(game, ship));
  const entry = game.turnBudget?.[ship.id];
  const origin = entry && Number.isFinite(entry.origin) ? Math.round(normalizeDegrees(entry.origin)) : currentFacing;
  const budget = entry && Number.isFinite(entry.budget)
    ? Math.max(0, Math.min(rate, Math.round(entry.budget)))
    : rate;
  // An absolute heading, or a relative turn (the console/menu helm buttons nudge
  // by ±45°): both normalize into [0, 360) whole degrees and obey the stardate rate.
  const isAbsolute = action.degrees !== undefined && Number.isFinite(Number(action.degrees));
  const isDelta = !isAbsolute && action.deltaDegrees !== undefined && Number.isFinite(Number(action.deltaDegrees));
  if (!isAbsolute && !isDelta) return invalid(game, 'Turning requires a heading in degrees.');

  let requested;
  let clampedOffset;
  let clamped = false;
  if (isAbsolute) {
    requested = Math.round(normalizeDegrees(Number(action.degrees)));
    const deltaFromOrigin = shortestAngleDelta(origin, requested);
    if (Math.abs(deltaFromOrigin) > budget) {
      clamped = true;
      clampedOffset = Math.sign(deltaFromOrigin) * budget;
    } else {
      clampedOffset = deltaFromOrigin;
    }
  } else {
    const delta = Math.round(Number(action.deltaDegrees));
    requested = Math.round(normalizeDegrees(currentFacing + delta));
    const currentOffset = shortestAngleDelta(origin, currentFacing);
    const desiredOffset = currentOffset + delta;
    if (Math.abs(desiredOffset) > budget) {
      clamped = true;
      clampedOffset = Math.sign(desiredOffset) * budget;
    } else {
      clampedOffset = desiredOffset;
    }
  }

  const facing = Math.round(normalizeDegrees(origin + clampedOffset));
  const applied = Math.round(Math.abs(shortestAngleDelta(currentFacing, facing)));
  if (clamped && applied === 0) {
    return invalid(game, `${ship.name} has reached its ${rate}°/stardate helm turn limit — wait for the next stardate to turn further.`);
  }
  const nextTurnBudget = entry
    ? game.turnBudget
    : (applied > 0 ? { ...(game.turnBudget ?? {}), [ship.id]: { origin, budget } } : game.turnBudget);
  const turned = replaceShip(nextTurnBudget ? { ...game, turnBudget: nextTurnBudget } : game, { ...ship, facing });
  const message = clamped
    ? `${ship.name} turns ${applied}° toward ${requested}°, facing ${facing} degrees (${rate}°/stardate helm limit reached).`
    : `${ship.name} comes about, facing ${facing} degrees.`;
  return result(turned, message);
};

/**
 * Focuses a hull's shield recovery on one arc (round 23). Like stance, power, and
 * the helm order it costs no turn and persists. Shield gains — the reactor regen,
 * the dockyard top-up, an engine flush — fill the focused arc first up to its
 * weighted capacity, the remainder going weakest-arc-first; with no focus stored,
 * weakest-arc-first is the whole rule. Reimagined only, Federation hulls only; the
 * AI captains never focus (the default covers them).
 */
const setArcFocus = (game, action, actor) => {
  if (!game.reimagined) return invalid(game, 'Directional shields are only available in a Reimagined war.');
  const ship = getShip(game, action.shipId ?? game.playerShipId);
  if (!ship || !isActive(ship)) return invalid(game, 'No such hull to focus shields for.');
  if (ship.faction !== actor.faction) return invalid(game, 'Only Federation hulls take your shield orders.');
  if (isDrone(ship)) return invalid(game, `${ship.name} has no shield arcs to focus.`);
  const arc = action.arc === undefined ? null : action.arc;
  if (arc !== null && !ARCS.includes(arc)) return invalid(game, `Unknown shield arc: ${arc}.`);
  const arcFocus = { ...(game.arcFocus ?? {}) };
  if (arc === null) delete arcFocus[ship.id];
  else arcFocus[ship.id] = arc;
  return result(
    { ...game, arcFocus },
    arc ? `${ship.name} routes shield recovery to its ${arc} arc.` : `${ship.name} balances its shield recovery.`,
  );
};

/** The nearest active enemy hull to `actor`, ties by id, or null in a field with none. */
const nearestThreat = (game, actor) => game.ships
  .filter((ship) => isActive(ship) && ship.faction !== actor.faction && !isNeutral(ship))
  .map((ship) => ({ ship, range: distance(actor, ship) }))
  .sort((a, b) => a.range - b.range || a.ship.id.localeCompare(b.ship.id))[0]?.ship ?? null;

/**
 * Disengage (round 21, Reimagined): the player-facing twin of the AI's break-off —
 * a full engine burn straight away from the nearest threat, computed for you rather
 * than clicked. It IS the turn's maneuver (it spends the stardate like any move and
 * resolves collisions and rock strikes on arrival), so it never stacks a free
 * escape on top of another action. The retreat is clamped to the field edge rather
 * than refused, so a cornered hull runs along the boundary instead of stalling.
 * Pair it with the evasive stance (free) to break off under fire.
 */
const disengageAction = (game, actor) => {
  const threat = nearestThreat(game, actor);
  const grid = game.gridSize ?? GRID_SIZE;
  const capacity = movementCapacity(game, actor);
  const span = distance(actor, threat) || 1;
  const x = Math.max(0, Math.min(grid, Math.round(actor.x + ((actor.x - threat.x) / span) * capacity)));
  const y = Math.max(0, Math.min(grid, Math.round(actor.y + ((actor.y - threat.y) / span) * capacity)));
  const availableTurn = turnBudgetRemaining(game, actor) ?? turnRateOf(game, actor);
  // Round 23: the escape burn sets the heading — the runner presents its weak aft
  // arc to whatever is chasing (Reimagined only; inert elsewhere).
  if (game.realtime) {
    // Round 31: the escape run plots a destination; the integrator flies it and
    // the boundary resolves what the runner arrives into.
    const plotted = plotCourse(game, actor, x, y, availableTurn);
    const turned = lockTurnBudget(replaceShip(game, plotted), actor, plotted, availableTurn);
    return result(emitBattleRecord(completeTurn(turned), {
      kind: 'course-plotted', actor, target: actor,
      payload: { cause: 'disengage', threatId: threat.id, destination: { x, y }, consequences: shipConsequences(actor, plotted) },
    }), [`${actor.name} disengages from ${threat.name}, running to ${Math.round(x)},${Math.round(y)}.`]);
  }
  // Stamp `maneuvered` so a post-disengage volley in the composite window pays
  // composite aim pricing just like any other maneuver.
  const movedActor = { ...applyHeading(game, actor, x, y, availableTurn), ...(game.reimagined ? { maneuvered: true } : {}) };
  const withMove = lockTurnBudget(replaceShip(game, movedActor), actor, movedActor, availableTurn);
  const moved = emitBattleRecord(withMove, {
    kind: 'movement', actor, target: actor,
    payload: { cause: 'disengage', threatId: threat.id, consequences: shipConsequences(actor, movedActor) },
  });
  const collision = resolveCollision(moved, movedActor);
  const strike = resolveAsteroidStrike(collision.game, movedActor);
  return result(completeTurn(strike.game), [
    `${actor.name} disengages from ${threat.name}, running to ${x},${y}.`,
    ...collision.messages,
    ...strike.messages,
  ], { events: [...collision.events, ...strike.events] });
};

/**
 * Active Sensor Ping (Stream 4, Reimagined only): free once-per-stardate sensor
 * pulse that doubles nebula reveal range and pushes scanner/mapper reveal to 1.5x
 * for 1 stardate while stamping `pingedTurn` on the emitter so enemies receive
 * its bearing and can lock on even through nebula/silent cover.
 */
const sensorPingAction = (game, action, actor) => {
  const pinger = action.shipId ? getShip(game, action.shipId) : actor;
  const updatedShip = { ...pinger, pingedTurn: game.turn };
  let next = replaceShip(game, updatedShip);
  const brokeSilence = stanceOf(game, pinger) === 'silent';
  if (brokeSilence) {
    next = { ...next, stances: { ...(next.stances ?? {}), [pinger.id]: 'standard' } };
  }
  next = emitBattleRecord(next, {
    kind: 'sensor-ping',
    actor: pinger,
    target: pinger,
    payload: { turn: game.turn, brokeSilence },
  });
  return result(
    next,
    `${pinger.name} emits an active sensor ping — scanner/mapper boosted 1.5× and nebula reveal doubled for 1 stardate (bearing exposed to hostiles).${brokeSilence ? ' Silent running broken.' : ''}`,
  );
};

/**
 * Radio-gated one-click Fleet Signals (Stream 4, Reimagined only): broadcasts a
 * doctrine signal assigning standing orders and combat stances to all Federation
 * wingmen currently in radio contact with the command ship. Costs no stardate.
 */
const fleetSignalAction = (game, action, actor) => {
  const signal = FLEET_SIGNALS[action.signal];
  const wingmen = game.ships
    .filter((ship) => ship.id !== actor.id && ship.faction === actor.faction && isActive(ship) && !isImmovable(ship) && !isDrone(ship))
    .sort((a, b) => a.id.localeCompare(b.id));
  const inContact = wingmen.filter((ship) => inRadioContact(game, actor, ship));
  if (inContact.length === 0) {
    return invalid(game, 'No Federation wingmen in radio contact to receive the fleet signal.');
  }
  const relays = (game.terrain ?? []).filter((feature) => feature.type === 'relay').sort((a, b) => a.id.localeCompare(b.id));
  if (signal.id === 'relay-surge' && relays.length === 0) {
    return invalid(game, 'There are no relay nodes in this sector to surge.');
  }

  const orders = { ...(game.orders ?? {}) };
  const stances = { ...(game.stances ?? {}) };
  const assigned = [];
  const prioritizedRelays = signal.id === 'relay-surge'
    ? [...relays].sort((a, b) => ((game.held?.[a.id] === actor.faction ? 1 : 0) - (game.held?.[b.id] === actor.faction ? 1 : 0)) || a.id.localeCompare(b.id))
    : [];

  inContact.forEach((ship, index) => {
    let order = null;
    let stance = null;
    if (signal.id === 'line-abreast') {
      const isSupport = ship.className === 'Carrier' || ship.className === 'Artillery';
      order = { type: isSupport ? 'escort' : 'screen', targetId: actor.id };
      stance = 'standard';
    } else if (signal.id === 'general-pursuit') {
      order = { type: 'focus', targetId: null };
      stance = 'firing';
    } else if (signal.id === 'damage-control') {
      const cap = shieldCapacity(ship);
      const template = templateSystems(ship);
      const hardwareDamaged = Object.keys(template).some((sys) => systemUnits(ship, sys) < template[sys]);
      const wounded = (cap > 0 && ship.shields < cap * 0.5) || hardwareDamaged;
      if (wounded) order = { type: 'withdraw', targetId: null };
      stance = 'evasive';
    } else if (signal.id === 'relay-surge') {
      const relay = prioritizedRelays[index % prioritizedRelays.length];
      order = { type: 'relay', targetId: relay.id, relayId: relay.id };
      stance = 'standard';
    }
    if (order) orders[ship.id] = order;
    if (stance) stances[ship.id] = stance;
    assigned.push(ship.id);
  });

  let next = reconcileMaintainedTow({ ...game, orders, stances });
  next = emitBattleRecord(next, {
    kind: 'fleet-signal',
    actor,
    target: actor,
    payload: { signal: signal.id, assigned, outOfContact: wingmen.length - inContact.length },
  });
  const missed = wingmen.length - inContact.length;
  return result(
    next,
    `Fleet signal "${signal.label}" acknowledged by ${unitName(inContact.length, 'wingman')}${missed > 0 ? ` (${missed} out of radio contact)` : ''}.`,
  );
};

/**
 * Drone Wing Commands (Stream 4, Reimagined only): re-tasks a carrier's live
 * fighter drones between `'screen'` (escort carrier), `'harass'` (disrupt an
 * enemy's flank/firing stance), and `'scout'` (push ahead into fog/nebulae to
 * spot contacts for the fleet). Costs no stardate.
 */
const droneModeAction = (game, action, actor) => {
  const subject = action.shipId ? getShip(game, action.shipId) : actor;
  const carrier = subject?.droneOf ? getShip(game, subject.droneOf) : subject;
  const mode = action.mode;
  let targetId = null;
  if (mode === 'harass' && action.targetId) {
    const target = getShip(game, action.targetId);
    if (!target || !isActive(target) || target.faction === actor.faction) {
      return invalid(game, 'Harass mode requires an active enemy target.', true);
    }
    targetId = target.id;
  }
  const entry = { mode, targetId };
  let next = {
    ...game,
    droneModes: { ...(game.droneModes ?? {}), [carrier.id]: entry },
  };
  next = emitBattleRecord(next, {
    kind: 'drone-mode',
    actor,
    target: targetId ? getShip(game, targetId) : carrier,
    payload: { carrierId: carrier.id, mode, targetId },
  });
  const targetName = targetId ? ` on ${getShip(game, targetId)?.name}` : '';
  return result(next, `${carrier.name}'s drone wing tasked to ${mode}${targetName}.`);
};

const applyCommand = (game, action = {}) => {
  const usable = commandEligibility(game, action);
  if (usable.error) return invalid(game, usable.error);
  const actor = usable.actor;
  const own = ownActionEligibility(game, action, actor);
  if (own.error) return invalid(game, own.error);

  switch (action.type) {
    case 'tow-start': {
      const found = targetEligibility(game, action, actor);
      if (found.error) return invalid(game, found.error, found.requiresTarget);
      const target = found.target;
      const slingshot = Boolean(action.slingshot);
      const stopped = establishMaintainedTow(game, actor, target, { slingshot }).game;
      return result(completeTurn(stopped),
        slingshot
          ? `${actor.name} establishes a tractor slingshot on ${target.name}. Normal movement now slings both ships at up to ${movementCapacity(stopped, actor)} units per stardate.`
          : `${actor.name} establishes a maintained tow on ${target.name}. Normal movement now carries both ships at up to ${movementCapacity(stopped, actor)} units per stardate.`);
    }
    case 'tow-release': return result(completeTurn(endMaintainedTow(game, 'Maintained tow released by the captain.')), `${actor.name} releases the maintained tow.`);
    case 'sensor-ping': return sensorPingAction(game, action, actor);
    case 'fleet-signal': return fleetSignalAction(game, action, actor);
    case 'drone-mode': return droneModeAction(game, action, actor);
    case 'shields': {
      const flushed = flushShields(actor, game);
      return result(emitBattleRecord(completeTurn(replaceShip(game, flushed.ship)), {
        kind: 'shield-recovery', actor, target: actor,
        payload: { cause: 'engines-flush', gained: flushed.gained, consequences: shipConsequences(actor, flushed.ship) },
      }), `Engines flushed for ${flushed.gained} units of shield power.`);
    }
    case 'move': return moveAction(game, action, actor);
    case 'disengage': return disengageAction(game, actor);
    case 'phasers': return weaponAction(game, action, actor, 'phasers');
    case 'photons': return weaponAction(game, action, actor, 'photons');
    case 'spread': return spreadAction(game, action, actor);
    case 'ion': return ionAction(game, action, actor);
    case 'tractor': return tractorAction(game, action, actor);
    case 'hyperspace': return hyperspaceAction(game, action, actor);
    case 'self-destruct': return selfDestructAction(game, actor);
    case 'pass':
      // Round 31: holding position in a real-time war kills the burn — a plotted
      // destination left standing would carry the hull on through the pause.
      return result(
        completeTurn(game.realtime ? replaceShip(game, { ...actor, dest: null }) : game),
        `${actor.name} holds position.`,
      );
    case 'computer': return result(game, 'Computer report ready.', { report: computerReport(game, actor) });
    case 'scan': {
      const found = targetEligibility(game, action, actor);
      if (found.error) return invalid(game, found.error, found.requiresTarget);
      const recovered = Boolean(found.recorderWreck);
      return result(
        {
          ...game,
          scanned: { ...(game.scanned ?? {}), [found.target.id]: true },
          ...(recovered ? { flightRecorderRecovered: true } : {}),
        },
        recovered
          ? `Flight recorder recovered from the wreck of ${found.target.name} — Captain ${found.target.captain} confirmed.`
          : `Scan of ${found.target.name} complete.`,
        { report: scanReport(game, found.target) },
      );
    }
    case 'map': {
      return result(game, 'Local map updated.', { report: mapReport(game, actor) });
    }
    case 'radio': {
      return result(game, 'Radio report ready.', { report: radioReport(game, actor) });
    }
    case 'transport': return transportAction(game, action, actor);
    case 'launch': return launchAction(game, actor);
    case 'orders': return setOrder(game, action, actor);
    case 'refit': return setRefit(game, action, actor);
    case 'power': return setPower(game, action, actor);
    case 'stance': return setStance(game, action, actor);
    case 'facing': return setFacing(game, action, actor);
    case 'arcFocus': return setArcFocus(game, action, actor);
    case 'autopilot':
      // Round 31: in a real-time war the autopilot is a conn toggle, not a
      // one-stardate stand-in — it flies the command ship at each boundary
      // until a manual burn or volley takes the conn back.
      if (game.realtime) {
        return result(
          { ...game, autoConn: !game.autoConn },
          game.autoConn
            ? `${actor.name} resumes manual conn.`
            : `${actor.name} autopilot has the conn; any manual burn or volley takes it back.`,
        );
      }
      return result(completeTurn(game), `${actor.name} autopilot holds course.`);
    case 'resign': {
      if (game.resigned) return invalid(game, 'You have already resigned command; the autopilot has the conn.');
      // The same rule as losing your ship, rather than a second copy of it that can
      // drift — and it prefers a hull that can move, so resigning onto Xanadu is not
      // the default outcome any more.
      const successor = strongestFederation(game, actor.id);
      const resigned = { ...game, resigned: true, vendettaShipId: null };
      if (!successor) {
        return result(resigned, `Captain Jason of the ${actor.name} has resigned.`);
      }
      return result(
        { ...resigned, playerShipId: successor.id },
        `Captain Jason of the ${actor.name} has resigned. Federation command shifted to ${successor.name}. Welcome aboard your new ship, Captain.`,
      );
    }
    default: return invalid(game, `Unknown command: ${action.type}.`);
  }
};

/**
 * Round 31 + Stream 5: real-time command cycles split cleanly into two
 * uncoupled lanes — full combat/weapon actions (`REALTIME_COOLDOWN`, 1.0
 * stardate via `readyAt`) and bridge utility actions (`REALTIME_UTILITY_COOLDOWN`,
 * 0.5 stardates via `utilityReadyAt`). Firing phasers no longer locks out
 * shield flushes, boarding transports, towing, or drone launches (and vice
 * versa). Movement remains free: drive speed limits travel, not the order book.
 */
const REALTIME_COOLDOWN = new Set(['phasers', 'photons', 'spread', 'ion', 'tractor', 'hyperspace', 'self-destruct']);
const REALTIME_UTILITY_COOLDOWN = new Set(['shields', 'transport', 'tow-start', 'tow-release', 'launch']);
export { REALTIME_COOLDOWN, REALTIME_UTILITY_COOLDOWN };

export const realtimeCooldownFor = (game, actionType, shipId = game?.playerShipId) => {
  const now = game ? simTimeOf(game) : 0;
  if (!game?.realtime) return { cycles: false, kind: null, interval: 0, readyAt: now };
  if (REALTIME_COOLDOWN.has(actionType)) {
    return { cycles: true, kind: 'weapon', interval: REALTIME.volleyInterval, readyAt: game.readyAt?.[shipId] ?? 0 };
  }
  if (REALTIME_UTILITY_COOLDOWN.has(actionType)) {
    return { cycles: true, kind: 'utility', interval: REALTIME.utilityInterval ?? 0.5, readyAt: game.utilityReadyAt?.[shipId] ?? 0 };
  }
  return { cycles: false, kind: null, interval: 0, readyAt: now };
};

const QUEUEABLE_ACTIONS = new Set([
  'move', 'disengage', 'phasers', 'photons', 'spread', 'ion', 'tractor',
  'transport', 'shields', 'launch', 'tow-start', 'tow-release', 'hyperspace',
  'self-destruct', 'pass',
]);

const sanitizeQueuedAction = (queued, actorId) => {
  const clean = { type: queued.type, ...commandRequest(queued), actorId };
  if (queued.transferCommand === true) clean.transferCommand = true;
  if (queued.slingshot === true) clean.slingshot = true;
  return clean;
};

const validateQueuedAction = (game, queued, actor) => {
  if (!queued || typeof queued !== 'object' || typeof queued.type !== 'string' || !QUEUEABLE_ACTIONS.has(queued.type)) {
    return unavailable('invalid-queue', 'Choose a valid follow-up action to queue.');
  }
  if (TARGET_ACTIONS.has(queued.type) && !(queued.type === 'tractor' && !queued.targetId)) {
    if (!queued.targetId) return unavailable('target-required', 'A target is required for that queued action.', { requiresTarget: true });
    const target = getShip(game, queued.targetId);
    if (!target || target.status === 'destroyed') return unavailable('target-unavailable', 'That target is no longer available.');
    if (target.id === actor.id) return unavailable('self-target', 'A ship cannot target itself.');
    if (['phasers', 'photons', 'spread', 'ion'].includes(queued.type)) {
      if (target.faction === actor.faction) return unavailable('wrong-allegiance', 'Weapons cannot fire on a friendly target.');
      if (!isActive(target)) return unavailable('wrong-status', 'That target is not an active enemy ship.');
    }
  }
  if (queued.type === 'move') {
    if (!Number.isFinite(Number(queued.dx)) || !Number.isFinite(Number(queued.dy))) {
      return unavailable('invalid-move', 'Queued movement requires numeric displacement coordinates.');
    }
  }
  return {};
};

const queueFollowUpAction = (game, action) => {
  const usable = commandEligibility(game, { type: 'pass' });
  if (usable.error) return invalid(game, usable.error);
  if (!game.realtime) return invalid(game, 'Follow-up order queueing is only available in a real-time war.');
  const actor = usable.actor;
  if (action.type === 'clear-queue') {
    if (!game.queuedAction) return invalid(game, 'No follow-up action is currently queued.');
    const cleared = { ...game };
    delete cleared.queuedAction;
    return result(cleared, `${actor.name} clears its queued follow-up order.`);
  }
  const check = validateQueuedAction(game, action.queued, actor);
  if (check.error) return invalid(game, check.error, check.requiresTarget);
  const queued = sanitizeQueuedAction(action.queued, actor.id);
  const target = queued.targetId ? getShip(game, queued.targetId) : null;
  const detail = target ? `${queued.type} on ${target.name}` : queued.type;
  return result(
    { ...game, queuedAction: queued, ...(game.autoConn ? { autoConn: false } : {}) },
    `${actor.name} queues follow-up order: ${detail}.`,
  );
};

/** Manual burns and volleys take the conn back from a real-time autopilot. */
const REALTIME_MANUAL_CONN = new Set(['move', 'disengage', 'phasers', 'photons', 'spread', 'ion', 'tractor', 'hyperspace']);

const applyManualCommand = (game, action = {}) => {
  if (action.type === 'queue-action' || action.type === 'clear-queue') {
    return queueFollowUpAction(game, action);
  }
  // Slice 3: one maneuver slot and one volley slot per stardate in a
  // turn-based Reimagined war, maneuver first — a spent slot is refused, not
  // queued, and a volley always spends what is left of the stardate.
  if (game?.reimagined && !game.realtime && game.phase === 'player') {
    const acted = game.playerActed ?? {};
    if (COMPOSITE_MANEUVER.has(action.type) && (acted.move || acted.volley)) {
      return invalid(game, acted.move ? 'The conn has already maneuvered this stardate.' : 'The guns have already fired — the stardate is spent.');
    }
    if (COMPOSITE_VOLLEY.has(action.type) && acted.volley) return invalid(game, 'The guns have already fired this stardate.');
  }
  const outcome = applyCommand(game, action);
  if (!game?.realtime || outcome.game === game) return outcome;
  let next = outcome.game;
  if (REALTIME_COOLDOWN.has(action.type)) {
    next = { ...next, readyAt: { ...(next.readyAt ?? {}), [game.playerShipId]: simTimeOf(game) + REALTIME.volleyInterval } };
  } else if (REALTIME_UTILITY_COOLDOWN.has(action.type)) {
    next = { ...next, utilityReadyAt: { ...(next.utilityReadyAt ?? {}), [game.playerShipId]: simTimeOf(game) + (REALTIME.utilityInterval ?? 0.5) } };
  }
  if (next.autoConn && REALTIME_MANUAL_CONN.has(action.type)) next = { ...next, autoConn: false };
  if (next.queuedAction && (action.type === 'pass' || action.type === 'resign' || next.autoConn)) {
    const cleared = { ...next };
    delete cleared.queuedAction;
    next = cleared;
  }
  return next === outcome.game ? outcome : { ...outcome, game: next };
};

const confirmedCommandState = (game, ship) => ({
  playerShipId: game.playerShipId,
  resigned: Boolean(game.resigned),
  autoConn: Boolean(game.autoConn),
  heading: facingOf(game, ship),
  ...(game.reimagined ? { power: powerAllocation(game, ship), stance: stanceOf(game, ship), arcFocus: arcFocusOf(game, ship) } : {}),
  order: game.orders?.[ship?.id] ?? null,
  pendingOrder: game.pendingOrders?.[ship?.id] ?? null,
  refit: game.refits?.[ship?.id] ?? null,
  readyAt: game.readyAt?.[ship?.id] ?? null,
});

export const applyPlayerAction = (game, action = {}) => withFieldAction(game, game ? getShip(game, game.playerShipId) : null, action, 'manual', () => withBattleAction(game, {
  actor: game ? getShip(game, game.playerShipId) : null, source: 'manual', command: action.type, request: commandRequest(action),
}, (prepared) => {
  let outcome = applyManualCommand(prepared, action);
  outcome = { ...outcome, game: recordOperationAssist(prepared, outcome.game, prepared.playerShipId, action) };
  if (outcome.game === prepared) return outcome;
  outcome = { ...outcome, game: reconcileMaintainedTow(outcome.game) };
  const issuer = getShip(prepared, prepared.playerShipId);
  const subjectId = action.shipId ?? prepared.playerShipId;
  const subjectBefore = getShip(prepared, subjectId);
  const subjectAfter = getShip(outcome.game, subjectId);
  let next = emitBattleRecord(outcome.game, {
    kind: 'action-resolution', actor: issuer, target: subjectBefore,
    payload: {
      command: action.type, result: 'resolved',
      before: confirmedCommandState(prepared, subjectBefore),
      after: confirmedCommandState(outcome.game, subjectAfter),
      consequences: shipConsequences(subjectBefore, subjectAfter),
    },
  });
  if (prepared.playerShipId !== next.playerShipId) next = emitBattleRecord(next, {
    kind: 'command-transfer', actor: issuer, target: getShip(next, next.playerShipId),
    payload: { cause: action.type, fromId: prepared.playerShipId, toId: next.playerShipId },
  });
  return { ...outcome, game: compositeSlot(next, prepared, action) };
}));

/**
 * Engagement-shape slice 3: the turn-based Reimagined conn may maneuver AND
 * volley within one stardate — maneuver first, then fire from where the burn
 * left it, paying the composite miss. The maneuver opens the volley window
 * (the console says a volley remains, and Pass ends the stardate without
 * one); a volley always spends what is left of the stardate, so firing first
 * keeps the old one-command rhythm exactly. Real-time is untouched: its helm
 * is already continuous and its volleys cycle on the boundary cooldown.
 */
const COMPOSITE_MANEUVER = new Set(['move', 'disengage']);
const COMPOSITE_VOLLEY = new Set(['phasers', 'photons', 'spread', 'ion']);
/**
 * Whether the conn could volley right now with any carried gun (slice 3). The
 * maneuver window opens only when the answer is yes at the burn's landing —
 * otherwise the maneuver ends the stardate exactly as it always has. Play-test
 * 2026-11-11: an empty window on stardate 1 read as a dead game, because every
 * habitual click after the burn was a silent refusal and the only way out was
 * a Pass button against a decade of one-command rhythm.
 */
const volleyInRange = (game) => {
  const actor = getShip(game, game.playerShipId);
  if (!actor || !isActive(actor)) return false;
  if (ionStormZone(game, actor) === 'core') return false;
  if (game.reimagined && stanceOf(game, actor) === 'silent') return false;
  const reach = Math.max(0, ...[['phasers', weaponRange(game, actor, 'phasers')], ['photons', RANGES.photons], ['spread', RANGES.spread], ['ion', RANGES.ion]]
    .filter(([system]) => systemUnits(actor, system) > 0)
    .map(([, range]) => range));
  return reach > 0 && game.ships.some((ship) => isActive(ship)
    && !isNeutral(ship)
    && ship.faction !== actor.faction
    && distance(actor, ship) <= reach
    && !nebulaHides(game, actor, ship)
    && (!isOperation(game) || operationVisible(game, actor, ship)));
};
const compositeSlot = (game, prepared, action) => {
  if (!prepared.reimagined || prepared.realtime || game.phase !== 'computer') return game;
  if (!COMPOSITE_MANEUVER.has(action.type)) return game;
  if (!volleyInRange(game)) return game;
  return { ...game, phase: 'player', playerActed: { move: true, volley: false } };
};
