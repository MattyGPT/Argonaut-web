import { ARC, FACTIONS, FACTION_TRAITS } from './constants.js';
import { arcSplit, createGame, createShip, distance, effectiveDetectionRange, getShip, inRadioContact, isActive, maintainedTowPair, maintainedTowPairs, nebulaHides, scarsOf, systemUnits } from './state.js';
import { reconcileMaintainedTow } from './maintained-tow.js';
import { createRng } from './rng.js';
import { allocateBattleId, emitBattleRecord, enableBattleRecords, snapshotShip, withBattleRecords } from './battle-records.js';

const FED = FACTIONS.FEDERATION;
export const OPERATION_SEEDS = Object.freeze(Array.from({ length: 6 }, (_, i) => `rescue-${i + 1}`));
export const RESCUE_BRIEFING = 'Recover Sentinel from beyond the belt, then withdraw through the beacon at 38, 160. The central gap is direct; the northern nebula offers a longer approach. The artillery derelict to the north is optional. Select Sentinel, Maintain tow, then move toward the beacon. A valid maintained pair evacuates together when either linked ship enters the ring.';
export const RESCUE_RULES = 'Turn-based prototype. Engines travel independently of field size (Argonaut: 50 units at normal power). Aim to rescue by elapsed stardate 16; late rescue is still possible through the final evacuation at 22. Ships inside the 16-unit beacon ring automatically evacuate after damage at a boundary and leave the map. A valid maintained tow evacuates both linked ships together, even if one is outside the ring. Single pulls still require Sentinel itself inside; its tug stays until delivery or the final deadline. If the last command ship evacuates without Sentinel, the rescue fails. The beacon supplies no repairs or protection. Reinforcements arrive at elapsed 6 from 290, 160. Your other captains hold and defend until ordered; Withdraw sends them to the exit. End operation lists ships left behind.';
export const RECOVERY_BRIEFING = 'Board and extract the drifting derelict Sovereign from contested space through the extraction beacon at 40, 160 before enemy raiders claim or destroy it. Board via Transporter, then fly it out under damaged engines or establish a Maintained tow to haul both ships out together.';
export const RECOVERY_RULES = 'Turn-based operation. Board Sovereign via Transporter and evacuate it through the western beacon at 40, 160 by elapsed stardate 18 (final evacuation closes at 24). A maintained tow evacuates both linked ships together when either enters the ring. If Sovereign is destroyed before extraction, the recovery fails. Enemy reinforcements arrive at elapsed 6 from 290, 160.';
export const BLOCKADE_BRIEFING = 'Punch the convoy ship Halcyon and your task group across the fortified enemy cordon to the eastern extraction beacon at 282, 160. Break through the central gap or flank around the hazards before the blockade closes.';
export const BLOCKADE_RULES = 'Turn-based operation. Escort Halcyon across the enemy cordon into the eastern extraction beacon at 282, 160 by elapsed stardate 16 (final evacuation closes at 22). Ships inside the 22-unit beacon ring automatically evacuate after combat. Losing Halcyon fails the primary objective. Enemy flankers arrive at elapsed 6.';

export const OPERATION_TEMPLATES = Object.freeze({
  rescue: Object.freeze({
    key: 'rescue',
    id: 'rescue-at-the-belt',
    title: 'Rescue at the Belt',
    targetName: 'Sentinel',
    briefing: RESCUE_BRIEFING,
    rules: RESCUE_RULES,
    deadline: 16,
    withdrawalDeadline: 22,
    defaultEnemy: FACTIONS.AXIS,
  }),
  recovery: Object.freeze({
    key: 'recovery',
    id: 'contested-recovery',
    title: 'Contested Recovery',
    targetName: 'Sovereign',
    briefing: RECOVERY_BRIEFING,
    rules: RECOVERY_RULES,
    deadline: 18,
    withdrawalDeadline: 24,
    defaultEnemy: FACTIONS.BLOC,
  }),
  blockade: Object.freeze({
    key: 'blockade',
    id: 'break-the-blockade',
    title: 'Break the Blockade',
    targetName: 'Halcyon',
    briefing: BLOCKADE_BRIEFING,
    rules: BLOCKADE_RULES,
    deadline: 16,
    withdrawalDeadline: 22,
    defaultEnemy: FACTIONS.CABAL,
  }),
});

export const OPERATION_TEMPLATE_IDS = Object.freeze(Object.keys(OPERATION_TEMPLATES));
const VALID_OPERATION_IDS = new Set(Object.values(OPERATION_TEMPLATES).map((entry) => entry.id));

export const operationTemplateOf = (gameOrKey) => {
  const raw = typeof gameOrKey === 'string' ? gameOrKey : gameOrKey?.operation?.id ?? gameOrKey?.operation?.template;
  if (!raw) return null;
  if (OPERATION_TEMPLATES[raw]) return OPERATION_TEMPLATES[raw];
  return Object.values(OPERATION_TEMPLATES).find((entry) => entry.id === raw) ?? null;
};

export const isOperation = (game) => Boolean(game?.reimagined && game.operation?.version === 1 && VALID_OPERATION_IDS.has(game.operation.id));

const WESTERN_VETERAN_SLOTS = Object.freeze([
  { x: 64, y: 160 }, { x: 64, y: 126 }, { x: 70, y: 196 }, { x: 74, y: 96 }, { x: 74, y: 224 },
  { x: 84, y: 144 }, { x: 84, y: 176 }, { x: 86, y: 112 }, { x: 86, y: 208 }, { x: 78, y: 74 },
  { x: 78, y: 246 }, { x: 96, y: 160 },
]);

const BLOCKADE_VETERAN_SLOTS = Object.freeze([
  { x: 74, y: 160 }, { x: 66, y: 132 }, { x: 66, y: 188 }, { x: 46, y: 120 }, { x: 46, y: 200 },
  { x: 78, y: 106 }, { x: 78, y: 214 }, { x: 52, y: 94 }, { x: 52, y: 226 }, { x: 88, y: 140 },
  { x: 88, y: 180 }, { x: 34, y: 144 },
]);

const deployOperationVeterans = (veterans, slots) => veterans.map((record, index) => {
  const slot = slots[index] ?? { x: 64 + (index % 4) * 12, y: 72 + Math.floor(index / 4) * 24 };
  const hull = createShip({ id: record.id, name: record.name, faction: FED, kind: record.kind, x: slot.x, y: slot.y, reimagined: true });
  const shields = Math.max(0, Math.min(Math.round(record.shields ?? hull.shields), hull.shields));
  const crew = Math.max(1, Math.min(Math.round(record.crew ?? hull.crew), hull.crew));
  const originFaction = record.originFaction ?? record.prize?.from ?? FED;
  const arcWeights = FACTION_TRAITS[originFaction]?.arcWeights ?? ARC.weights;
  const carriedArcs = record.arcs && Object.values(record.arcs).reduce((sum, value) => sum + value, 0) === shields ? { ...record.arcs } : null;
  return {
    ...hull,
    ...(record.campaignShipId ? { campaignShipId: record.campaignShipId } : {}),
    originFaction,
    shields,
    crew,
    systems: { ...hull.systems, ...record.systems },
    kills: record.kills ?? 0,
    shotsFired: record.shotsFired ?? 0,
    ...(hull.arcs ? { arcs: carriedArcs ?? arcSplit(shields, arcWeights) } : {}),
    ...(hull.scars ? { scars: scarsOf({ scars: record.scars }) } : {}),
    captain: record.captain ?? record.name,
    ...(record.prize ? { prize: { ...record.prize } } : {}),
    ...(record.dronesLaunched ? { dronesLaunched: true } : {}),
    ...(record.specialization ? { specialization: record.specialization } : {}),
  };
});

const strongestVeteranId = (veterans) => [...veterans]
  .sort((a, b) => ((b.shields ?? 0) + (b.crew ?? 0)) - ((a.shields ?? 0) + (a.crew ?? 0)))[0]?.id ?? veterans[0]?.id;

const buildRecoveryOperation = ({ seed, movementScale, gridSize, battleId, enemyFaction, veterans, budget, campaignContext }) => {
  const enemy = enemyFaction ?? OPERATION_TEMPLATES.recovery.defaultEnemy;
  const base = createGame({ seed: `operation-v1:recovery:${seed}`, reimagined: true, loadout: { factions: [FED, enemy], xanadu: false } });
  const rng = createRng(`${seed}:operation-layout`);
  const offset = rng.integer(-8, 8);
  const hull = (id, name, kind, faction, x, y, changes = {}) => ({
    ...createShip({ id, name, kind, faction, x, y, reimagined: true }),
    captain: name === 'Argonaut' ? 'Jason' : name,
    ...changes,
  });
  const fedShips = veterans?.length
    ? deployOperationVeterans(veterans, WESTERN_VETERAN_SLOTS)
    : [
      hull('op-command', 'Argonaut', 'battle-cruiser', FED, 64, 160),
      hull('op-scout', 'Swift', 'scout', FED, 64, 126),
      hull('op-escort', 'Bulwark', 'cruiser', FED, 70, 196),
    ];
  const derelict = hull('op-derelict', 'Sovereign', 'artillery', enemy, 172, 160 + offset, {
    status: 'vacant', crew: 0, operationRole: 'recovery',
  });
  derelict.systems = { ...derelict.systems, engines: 1 };
  derelict.shields = 60;
  derelict.arcs = arcSplit(60, FACTION_TRAITS[enemy]?.arcWeights ?? ARC.weights);
  const raider1 = hull('op-raider-1', 'Reaver', 'cruiser', enemy, 224, 122 + offset);
  const raider2 = hull('op-raider-2', 'Corsair', 'interceptor', enemy, 230, 198 + offset);
  const extraEnemies = (budget ?? 0) >= 18 ? [hull('op-raider-3', 'Vulture', 'scout', enemy, 248, 160 + offset)] : [];
  const assignments = {
    [raider1.id]: { home: { x: 196, y: 140 + offset }, radius: 75, points: [{ x: 184, y: 146 + offset }, { x: 234, y: 118 + offset }] },
    [raider2.id]: { home: { x: 202, y: 182 + offset }, radius: 75, points: [{ x: 188, y: 176 + offset }, { x: 238, y: 204 + offset }] },
    ...(extraEnemies.length ? { [extraEnemies[0].id]: { home: { x: 232, y: 160 + offset }, radius: 80, points: [{ x: 204, y: 160 + offset }, { x: 256, y: 160 + offset }] } } : {}),
  };
  const playerShipId = veterans?.length ? strongestVeteranId(veterans) : 'op-command';
  const ships = [...fedShips, derelict, raider1, raider2, ...extraEnemies];
  return enableBattleRecords({
    ...base, ships, gridSize, playerShipId, vendettaShipId: null, objectiveShipId: null,
    orders: {}, pendingOrders: {}, terrain: [
      { id: 'op-rec-rocks-north', type: 'asteroids', x: 122, y: 108, radius: 22 },
      { id: 'op-rec-rocks-south', type: 'asteroids', x: 126, y: 214, radius: 24 },
      { id: 'op-rec-nebula', type: 'nebula', x: 166, y: 92, radius: 28 },
    ],
    log: [RECOVERY_BRIEFING, RECOVERY_RULES],
    operation: {
      version: 1, id: 'contested-recovery', template: 'recovery', revision: 2, seed, movementScale,
      enemyFaction: enemy,
      phase: 'approach', elapsed: 0, lastBoundary: 0,
      deadline: OPERATION_TEMPLATES.recovery.deadline,
      withdrawalDeadline: OPERATION_TEMPLATES.recovery.withdrawalDeadline,
      targetId: derelict.id, prizeId: derelict.id,
      initialFleetIds: fedShips.map((ship) => ship.id),
      exit: { x: 40, y: 160, radius: 18 },
      briefingPoints: [{ label: 'Derelict beacon', x: derelict.x, y: derelict.y }],
      extracted: [], facts: [], assists: {}, contacts: {}, primary: 'pending', result: null,
      arrivals: { warned: false, arrived: false },
      assignments,
      ...(campaignContext ? { campaign: { ...campaignContext } } : {}),
    },
  }, { battleId: battleId ?? `operation:${allocateBattleId(base.seed)}` });
};

const buildBlockadeOperation = ({ seed, movementScale, gridSize, battleId, enemyFaction, veterans, budget, campaignContext }) => {
  const enemy = enemyFaction ?? OPERATION_TEMPLATES.blockade.defaultEnemy;
  const base = createGame({ seed: `operation-v1:blockade:${seed}`, reimagined: true, loadout: { factions: [FED, enemy], xanadu: false } });
  const rng = createRng(`${seed}:operation-layout`);
  const offset = rng.integer(-8, 8);
  const hull = (id, name, kind, faction, x, y, changes = {}) => ({
    ...createShip({ id, name, kind, faction, x, y, reimagined: true }),
    captain: name === 'Argonaut' ? 'Jason' : name,
    ...changes,
  });
  const fedShips = veterans?.length
    ? deployOperationVeterans(veterans, BLOCKADE_VETERAN_SLOTS)
    : [
      hull('op-command', 'Argonaut', 'battle-cruiser', FED, 74, 160),
      hull('op-scout', 'Swift', 'scout', FED, 66, 132),
      hull('op-escort', 'Bulwark', 'cruiser', FED, 66, 188),
    ];
  const convoy = hull('op-convoy', 'Halcyon', 'cruiser', FED, 52, 160, { operationRole: 'convoy' });
  convoy.shields = 120;
  convoy.arcs = arcSplit(120);
  convoy.crew = 100;
  const north = hull('op-cordon-north', 'Bastion North', 'cruiser', enemy, 182, 108 + offset);
  const center = hull('op-cordon-center', 'Ironwall', 'artillery', enemy, 196, 160 + offset);
  const south = hull('op-cordon-south', 'Bastion South', 'cruiser', enemy, 182, 212 + offset);
  const extraEnemies = (budget ?? 0) >= 18 ? [hull('op-cordon-flank', 'Lancer', 'interceptor', enemy, 232, 134 + offset)] : [];
  const assignments = {
    [north.id]: { home: { x: 184, y: 112 + offset }, radius: 68, points: [{ x: 172, y: 118 + offset }, { x: 204, y: 100 + offset }] },
    [center.id]: { home: { x: 196, y: 160 + offset }, radius: 64, points: [{ x: 186, y: 160 + offset }, { x: 212, y: 160 + offset }] },
    [south.id]: { home: { x: 184, y: 208 + offset }, radius: 68, points: [{ x: 172, y: 202 + offset }, { x: 204, y: 220 + offset }] },
    ...(extraEnemies.length ? { [extraEnemies[0].id]: { home: { x: 230, y: 146 + offset }, radius: 75, points: [{ x: 218, y: 132 + offset }, { x: 248, y: 166 + offset }] } } : {}),
  };
  const playerShipId = veterans?.length ? strongestVeteranId(veterans) : 'op-command';
  const ships = [...fedShips, convoy, north, center, south, ...extraEnemies];
  return enableBattleRecords({
    ...base, ships, gridSize, playerShipId, vendettaShipId: null, objectiveShipId: null,
    orders: {}, pendingOrders: {}, terrain: [
      { id: 'op-blk-rocks-north', type: 'asteroids', x: 132, y: 82, radius: 22 },
      { id: 'op-blk-storm-south', type: 'ion-storm', x: 138, y: 232, radius: 26 },
      { id: 'op-blk-nebula', type: 'nebula', x: 224, y: 88, radius: 26 },
    ],
    log: [BLOCKADE_BRIEFING, BLOCKADE_RULES],
    operation: {
      version: 1, id: 'break-the-blockade', template: 'blockade', revision: 2, seed, movementScale,
      enemyFaction: enemy,
      phase: 'approach', elapsed: 0, lastBoundary: 0,
      deadline: OPERATION_TEMPLATES.blockade.deadline,
      withdrawalDeadline: OPERATION_TEMPLATES.blockade.withdrawalDeadline,
      targetId: convoy.id, prizeId: null,
      initialFleetIds: [...fedShips.map((ship) => ship.id), convoy.id],
      exit: { x: 282, y: 160, radius: 22 },
      briefingPoints: [{ label: 'Blockade cordon', x: center.x, y: center.y }, { label: 'Extraction beacon', x: 282, y: 160 }],
      extracted: [], facts: [], assists: {}, contacts: {}, primary: 'pending', result: null,
      arrivals: { warned: false, arrived: false },
      assignments,
      ...(campaignContext ? { campaign: { ...campaignContext } } : {}),
    },
  }, { battleId: battleId ?? `operation:${allocateBattleId(base.seed)}` });
};

export const createOperationGame = ({
  seed = OPERATION_SEEDS[0],
  template = 'rescue',
  operationId = null,
  movementScale = 1,
  gridSize = 320,
  realtime = false,
  reimagined = true,
  battleId,
  enemyFaction = null,
  veterans = null,
  budget = null,
  campaignContext = null,
} = {}) => {
  const chosen = operationTemplateOf(operationId ?? template);
  if (!chosen) throw new RangeError(`Unknown operation template: ${String(operationId ?? template)}.`);
  if (!reimagined || realtime) throw new RangeError(`${chosen.title} currently supports Reimagined turn-based play only.`);
  if (![0.75, 1, 1.5].includes(movementScale) || ![320, 480].includes(gridSize)) throw new RangeError('Unsupported operation movement profile.');
  if (chosen.key === 'recovery') {
    return buildRecoveryOperation({ seed, movementScale, gridSize, battleId, enemyFaction, veterans, budget, campaignContext });
  }
  if (chosen.key === 'blockade') {
    return buildBlockadeOperation({ seed, movementScale, gridSize, battleId, enemyFaction, veterans, budget, campaignContext });
  }
  const enemy = enemyFaction ?? FACTIONS.AXIS;
  const isCampaign = Boolean(veterans?.length || campaignContext);
  const base = createGame({ seed: `operation-v1:${seed}`, reimagined: true, loadout: { factions: [FED, enemy], xanadu: false } });
  const rng = createRng(`${seed}:operation-layout`);
  const offset = !isCampaign && seed === OPERATION_SEEDS[0] ? 0 : rng.integer(-6, 6);
  const hull = (id, name, kind, faction, x, y, changes = {}) => ({ ...createShip({ id, name, kind, faction, x, y, reimagined: true }), captain: name === 'Argonaut' ? 'Jason' : name, ...changes });
  const sentinel = hull('op-sentinel', 'Sentinel', 'cruiser', FED, 150, 160 + offset, { operationRole: 'rescue', encounter: { type: 'distress', turn: 1 } });
  sentinel.systems = { ...sentinel.systems, engines: 0 };
  sentinel.shields = 100;
  sentinel.arcs = arcSplit(100);
  sentinel.crew = 100;
  const prize = hull('op-prize', 'Wayfarer', 'artillery', FACTIONS.BLOC, 170, 74 + offset, { status: 'vacant', crew: 0, operationRole: 'prize' });
  prize.shields = 40;
  prize.arcs = arcSplit(40);
  const fedShips = veterans?.length
    ? deployOperationVeterans(veterans, WESTERN_VETERAN_SLOTS)
    : [
      hull('op-command', 'Argonaut', 'battle-cruiser', FED, 62, 160),
      hull('op-scout', 'Swift', 'scout', FED, 62, 126),
      hull('op-escort', 'Bulwark', 'cruiser', FED, 70, 196),
    ];
  const extraEnemies = isCampaign && (budget ?? 0) >= 18 ? [hull('op-interceptor', 'Prowler', 'interceptor', enemy, 240, 148 + offset)] : [];
  const ships = [
    ...fedShips, sentinel, prize,
    hull('op-guard', 'Gatekeeper', 'cruiser', enemy, 218, 186 + offset),
    hull('op-patrol', 'Lookout', 'scout', enemy, 232, 90 + offset),
    ...extraEnemies,
  ];
  const playerShipId = veterans?.length ? strongestVeteranId(veterans) : 'op-command';
  const assignments = {
    'op-guard': { home: { x: 218, y: 186 + offset }, radius: 70, points: [{ x: 174, y: 170 + offset }, { x: 236, y: 198 + offset }] },
    'op-patrol': { home: { x: 232, y: 90 + offset }, radius: 65, points: [{ x: 202, y: 100 + offset }, { x: 248, y: 72 + offset }] },
    ...(extraEnemies.length ? { 'op-interceptor': { home: { x: 232, y: 148 + offset }, radius: 75, points: [{ x: 194, y: 148 + offset }, { x: 250, y: 148 + offset }] } } : {}),
  };
  return enableBattleRecords({
    ...base, ships, gridSize, playerShipId, vendettaShipId: null, objectiveShipId: null,
    orders: {}, pendingOrders: {}, terrain: [
      { id: 'op-rocks-north', type: 'asteroids', x: 111, y: 110, radius: 23 },
      { id: 'op-rocks-south', type: 'asteroids', x: 116, y: 215, radius: 28 },
      { id: 'op-nebula', type: 'nebula', x: 153, y: 78, radius: 30 },
    ],
    log: [RESCUE_BRIEFING, RESCUE_RULES],
    operation: {
      version: 1, id: 'rescue-at-the-belt', revision: 2, seed, movementScale,
      ...(isCampaign ? { template: 'rescue', enemyFaction: enemy, initialFleetIds: [...fedShips.map((ship) => ship.id), sentinel.id] } : {}),
      phase: 'approach', elapsed: 0, lastBoundary: 0, deadline: 16, withdrawalDeadline: 22,
      targetId: sentinel.id, prizeId: prize.id, exit: { x: 38, y: 160, radius: 16 },
      briefingPoints: [{ label: 'Distress signal', x: sentinel.x, y: sentinel.y }, { label: 'Salvage report', x: prize.x, y: prize.y }],
      extracted: [], facts: [], assists: {}, contacts: {}, primary: 'pending', result: null,
      arrivals: { warned: false, arrived: false },
      assignments,
      ...(campaignContext ? { campaign: { ...campaignContext } } : {}),
    },
  }, { battleId: battleId ?? `operation:${allocateBattleId(base.seed)}` });
};

/** Used for local AI decisions; stale coordinates never follow hidden hulls. */
export const operationVisible = (game, observer, target) => Boolean(observer && target && distance(observer, target) <= effectiveDetectionRange(game, observer, 'mapper', target) && !nebulaHides(game, observer, target));
export const observeOperationActor = (game, actorId) => {
  if (!isOperation(game)) return game;
  const actor = getShip(game, actorId);
  if (!isActive(actor)) return game;
  const op = game.operation;
  const memory = Object.fromEntries(Object.entries(op.contacts[actorId] ?? {}).filter(([, sight]) => op.elapsed - sight.seenAt <= 2));
  // Share only already-recorded observations over a currently working radio link.
  for (const friend of game.ships.filter((ship) => ship.id !== actorId && ship.faction === actor.faction && isActive(ship) && inRadioContact(game, ship, actor))) {
    for (const [id, sight] of Object.entries(op.contacts[friend.id] ?? {})) {
      if (op.elapsed - sight.seenAt <= 2 && (!memory[id] || memory[id].seenAt < sight.seenAt)) memory[id] = { ...sight };
    }
  }
  for (const target of game.ships.filter((ship) => ship.faction !== actor.faction && (isActive(ship) || ship.status === 'vacant') && !ship.neutral && operationVisible(game, actor, ship))) {
    memory[target.id] = { id: target.id, x: target.x, y: target.y, faction: target.faction, seenAt: op.elapsed };
  }
  return { ...game, operation: { ...op, contacts: { ...op.contacts, [actorId]: memory } } };
};

const fact = (game, kind, target, payload = {}) => {
  const entry = { id: `${game.battleRecordState?.battleId ?? game.seed}:operation:${game.operation.facts.length + 1}`, kind, elapsed: game.operation.elapsed, target: snapshotShip(target), ...payload };
  const next = { ...game, operation: { ...game.operation, facts: [...game.operation.facts, entry] } };
  return emitBattleRecord(next, { kind, source: 'system', actor: payload.fromId ? getShip(game, payload.fromId) ?? game.operation.extracted.find((ship) => ship.id === payload.fromId) : null, target, payload: entry });
};

/** Confirmed displacement is captured at the action seam, before journal truncation. */
export const recordOperationAssist = (before, after, actorId, action) => {
  const targetId = action.type === 'move' ? maintainedTowPair(before, actorId)?.target.id : action.type === 'tractor' ? action.targetId : null;
  if (!isOperation(after) || targetId !== after.operation.targetId) return after;
  const first = getShip(before, targetId);
  const last = getShip(after, targetId);
  if (!first || !last || distance(first, last) <= 0 || first.faction !== FED) return after;
  const assists = { ...after.operation.assists, [actorId]: (after.operation.assists[actorId] ?? 0) + distance(first, last) };
  return { ...after, operation: { ...after.operation, assists, phase: after.operation.primary === 'pending' ? 'recovery' : after.operation.phase } };
};

export const operationFieldFleet = (game) => game.ships.filter((ship) => isActive(ship) && ship.faction === FED && ship.className !== 'Drone');

/** Public extraction geometry, shared by the boundary and its explanation. */
export const operationExtraction = (game) => {
  if (!isOperation(game)) return { ready: [], heldTugs: [], linked: [] };
  const op = game.operation;
  const linked = maintainedTowPairs(game).flatMap((pair) => op.elapsed <= op.withdrawalDeadline && [pair.tug, pair.target].some((ship) => distance(ship, op.exit) <= op.exit.radius)
    ? [pair.tug, pair.target] : []);
  const candidates = operationFieldFleet(game).filter((ship) => (distance(ship, op.exit) <= op.exit.radius || linked.includes(ship))
    && (ship.id !== op.targetId || (op.primary === 'pending' && op.elapsed <= op.withdrawalDeadline))
    && ship.crew > 0 && (!ship.tractorBy || getShip(game, ship.tractorBy)?.faction === FED));
  const target = getShip(game, op.targetId);
  const stillRescuing = op.primary === 'pending' && op.elapsed <= op.withdrawalDeadline && isActive(target) && target.faction === FED && target.crew > 0;
  const heldTugs = stillRescuing && !candidates.some((ship) => ship.id === target.id)
    ? candidates.filter((ship) => ship.id === target.tractorBy) : [];
  return { ready: candidates.filter((ship) => !heldTugs.includes(ship)), heldTugs, linked };
};

export const operationResultExplanation = (game) => {
  const { primary, result } = game.operation;
  if (!result) return '';
  const template = operationTemplateOf(game) ?? OPERATION_TEMPLATES.rescue;
  const targetName = template.targetName;
  const verb = template.key === 'blockade' ? 'broke through' : 'was recovered';
  if (result.primary === 'success') {
    if (template.key === 'blockade') {
      return result.rescueTiming === 'late'
        ? `${targetName} broke through late at elapsed stardate ${game.operation.rescuedAt}, before final evacuation closed at ${game.operation.withdrawalDeadline}.`
        : `${targetName} punched across the cordon and extracted through the eastern beacon.`;
    }
    return result.rescueTiming === 'late'
      ? `${targetName} ${verb} late at elapsed stardate ${game.operation.rescuedAt}, before final evacuation closed at ${game.operation.withdrawalDeadline}.`
      : `${targetName} evacuated through the beacon and ${verb}.`;
  }
  if (primary === 'lost') {
    const target = result.lost.find((ship) => ship.id === game.operation.targetId) ?? getShip(game, game.operation.targetId);
    if (target?.status === 'destroyed') return `${targetName} was destroyed before extraction.`;
    if (target && target.faction !== FED && template.key !== 'recovery') return `${targetName} fell out of Federation control before extraction.`;
    if (target?.crew === 0 || target?.status === 'vacant') return `${targetName} lost its crew before extraction.`;
    return `${targetName} was lost before extraction.`;
  }
  if (primary === 'expired') return game.operation.revision === 1
    ? `Under the previous prototype rules, ${targetName} missed the hard rescue deadline at ${game.operation.deadline}. Retry uses updated rules: maintained pairs evacuate together and rescue remains possible through ${game.operation.withdrawalDeadline}.`
    : `${targetName} did not evacuate before the final deadline at elapsed stardate ${game.operation.withdrawalDeadline}.`;
  if (result.reason === 'fleet-withdrawn-or-lost') return template.key === 'blockade'
    ? `No command-capable ship remained in the field to escort ${targetName}. Ships listed as returned evacuated through the beacon; ${targetName} did not break through.`
    : `No command-capable ship remained in the field to recover ${targetName}. Ships listed as returned evacuated through the beacon; ${targetName} was left behind.`;
  if (result.reason === 'deadline') return template.key === 'blockade'
    ? `The blockade window closed before ${targetName} reached the eastern beacon.`
    : `The operation window closed before ${targetName} was recovered.`;
  return `The operation was ended before ${targetName} ${verb}; ships still in the field were left behind.`;
};

export const finishOperation = (game, reason = 'withdrawal', options = {}) => {
  if (!isOperation(game) || game.operation.result) return game;
  const { result, records } = withBattleRecords(game, (prepared) => finishOperationRules(prepared, reason));
  options.onRecords?.(records);
  return result;
};

const finishOperationRules = (game, reason) => {
  if (!isOperation(game) || game.operation.result) return game;
  const op = game.operation;
  const template = operationTemplateOf(game) ?? OPERATION_TEMPLATES.rescue;
  const abandoned = operationFieldFleet(game).map(snapshotShip);
  const initialFleet = op.initialFleetIds ?? ['op-command', 'op-scout', 'op-escort', op.targetId];
  const lost = game.ships.filter((ship) => (ship.faction === FED && !isActive(ship))
    || (initialFleet.includes(ship.id) && ship.faction !== FED)
    || (template.key === 'recovery' && ship.id === op.targetId && ship.status === 'destroyed')).map(snapshotShip);
  const result = {
    reason,
    primary: op.primary === 'secured' ? 'success' : 'failure',
    elapsed: op.elapsed,
    rescueTiming: op.primary === 'secured' ? (op.rescuedAt > op.deadline ? 'late' : 'on-time') : null,
    returned: op.extracted.map(snapshotShip),
    abandoned,
    lost,
    prizeRecovered: Boolean(op.prizeId && op.extracted.some((ship) => ship.id === op.prizeId)),
    fleetSurvived: op.extracted.some((ship) => ship.id !== op.targetId && systemUnits(ship, 'engines') > 0)
      || (template.key === 'blockade' && op.extracted.some((ship) => systemUnits(ship, 'engines') > 0)),
  };
  const lead = template.key === 'blockade'
    ? (result.primary === 'success' ? `${template.targetName} broke the blockade.` : 'Blockade run unsuccessful.')
    : template.key === 'recovery'
      ? (result.primary === 'success' ? `${template.targetName} recovered.` : 'Recovery unsuccessful.')
      : (result.primary === 'success' ? 'Sentinel recovered.' : 'Rescue unsuccessful.');
  const message = `${lead} ${result.returned.length} hulls returned; ${abandoned.length} left behind. ${reason === 'deadline' ? 'The operation window closed.' : ''}`.trim();
  let next = { ...game, phase: 'ended', outcome: { kind: result.primary === 'success' ? 'scenario-win' : 'scenario-loss', message }, operation: { ...op, phase: 'resolved', result } };
  next = fact(next, 'operation-resolved', null, { result });
  return next;
};

/** Pure outcome query, including during a computer phase; deadlines commit at boundaries. */
export const operationOutcome = (game) => {
  if (!isOperation(game)) return null;
  if (game.operation.result) return game.outcome;
  return { kind: 'active' };
};

export const resolveOperationBoundary = (game) => {
  if (!isOperation(game) || game.operation.result || game.operation.lastBoundary >= game.turn) return game;
  game = upgradeOperationGame(game);
  let next = reconcileMaintainedTow({ ...game, operation: { ...game.operation, elapsed: game.operation.elapsed + 1, lastBoundary: game.turn } });
  const op = next.operation;
  const template = operationTemplateOf(next) ?? OPERATION_TEMPLATES.rescue;
  const { ready: eligible } = operationExtraction(next);
  // Leave the deployment area freely. Automatic extraction arms after the first
  // boundary, avoiding accidental exits on creation; no hull starts inside it.
  for (const ship of eligible) {
    const saved = { ...ship, tractorBy: null, dest: null, tow: null };
    next = fact(next, 'hull-extracted', ship);
    next = { ...next, ships: next.ships.filter((entry) => entry.id !== ship.id).map((entry) => entry.tractorBy === ship.id ? { ...entry, tractorBy: null, tow: null } : entry),
      operation: { ...next.operation, extracted: [...next.operation.extracted, saved] } };
    if (ship.id === op.targetId) {
      next = { ...next, operation: { ...next.operation, primary: 'secured', phase: 'withdrawal', rescuedAt: op.elapsed } };
      next = fact(next, 'rescue-completed', ship, { timing: op.elapsed > op.deadline ? 'late' : 'on-time', contributors: Object.keys(op.assists).map((id) => ({ id, distance: op.assists[id] })) });
    }
  }
  const target = getShip(next, op.targetId);
  next = reconcileMaintainedTow(next);
  const targetLost = template.key === 'recovery'
    ? (!target || target.status === 'destroyed')
    : (!target || !isActive(target) || target.faction !== FED);
  if (next.operation.primary === 'pending' && targetLost) {
    next = { ...next, operation: { ...next.operation, primary: 'lost', phase: 'withdrawal' } };
    next = fact(next, 'rescue-lost', target);
  }
  if (next.operation.primary === 'pending' && op.elapsed >= op.deadline && op.elapsed < op.withdrawalDeadline && !op.rescueDelayed) {
    next = { ...next, operation: { ...next.operation, rescueDelayed: true } };
    next = fact(next, 'rescue-delayed', target);
  }
  if (next.operation.primary === 'pending' && op.elapsed >= op.withdrawalDeadline) {
    next = { ...next, operation: { ...next.operation, primary: 'expired', phase: 'withdrawal' } };
    next = fact(next, 'rescue-expired', target);
  }
  const commandable = template.key === 'rescue'
    ? operationFieldFleet(next).filter((ship) => ship.id !== op.targetId)
    : operationFieldFleet(next);
  if (!commandable.some((ship) => ship.id === next.playerShipId)) {
    const successor = commandable.sort((a, b) => (b.shields + b.crew) - (a.shields + a.crew))[0];
    if (successor) {
      next = { ...next, playerShipId: successor.id, commandLost: false };
      next = fact(next, 'command-transfer', successor, { fromId: game.playerShipId, toId: successor.id, cause: 'operation-command' });
    }
  }
  if (op.elapsed >= op.withdrawalDeadline) return finishOperation(next, 'deadline');
  if (!commandable.length) return finishOperation(next, 'fleet-withdrawn-or-lost');
  const reinforcementFaction = op.enemyFaction ?? template.defaultEnemy;
  const reinforcementEntries = template.key === 'blockade'
    ? [{ x: 274, y: 52 }, { x: 274, y: 268 }, { x: 258, y: 52 }]
    : [{ x: 290, y: 160 }, { x: 296, y: 170 }, { x: 296, y: 148 }];
  if (op.elapsed >= 4 && !op.arrivals.warned) {
    next = { ...next, operation: { ...next.operation, arrivals: { ...next.operation.arrivals, warned: true } } };
    const warning = template.key === 'blockade'
      ? `${reinforcementFaction} flanker arrives at elapsed 6, near ${reinforcementEntries[0].x}, ${reinforcementEntries[0].y}.`
      : `${reinforcementFaction} reinforcement arrives at elapsed 6, near 290, 160.`;
    next = fact(next, 'operation-notice', null, { message: warning });
  }
  if (op.elapsed >= 6 && !op.arrivals.arrived) {
    // Occupied entry delays arrival; it never overlaps or teleports through a hull.
    const entry = reinforcementEntries.find((point) => next.ships.every((ship) => distance(ship, point) > 5));
    if (entry) {
      const name = template.key === 'blockade' ? 'Outrider' : template.key === 'recovery' ? 'Claimant' : 'Pursuer';
      const kind = template.key === 'blockade' ? 'interceptor' : 'cruiser';
      const ship = { ...createShip({ id: 'op-reinforcement', name, faction: reinforcementFaction, kind, ...entry, reimagined: true }), captain: name };
      const patrol = template.key === 'blockade'
        ? { home: { x: 244, y: 150 }, radius: 110, points: [{ x: 224, y: 136 }, { x: 258, y: 176 }] }
        : { home: { x: 205, y: 160 }, radius: 100, points: [{ x: 180, y: 150 }, { x: 220, y: 170 }] };
      next = { ...next, ships: [...next.ships, ship], operation: { ...next.operation,
        arrivals: { ...next.operation.arrivals, arrived: true },
        assignments: { ...next.operation.assignments, [ship.id]: patrol } } };
      next = fact(next, 'operation-notice', null, { message: 'The announced reinforcement has entered at the eastern boundary area.' });
    }
  }
  return next;
};

/** Upgrade unfinished prototype sessions; never rewrite a completed result. */
export const upgradeOperationGame = (game) => {
  if (!isOperation(game) || game.operation.revision !== 1 || game.operation.result) return game;
  const reopen = game.operation.primary === 'expired' && game.operation.elapsed < game.operation.withdrawalDeadline;
  return { ...game, operation: { ...game.operation, revision: 2, rulesUpdated: true,
    ...(reopen ? { primary: 'pending', phase: 'recovery', rescueDelayed: true } : {}) } };
};

const validRescueOrderState = (game) => {
  const op = game.operation;
  const ids = new Set([...game.ships, ...op.extracted].map((s) => s.id));
  const used = new Set(game.maintainedTow ? [game.maintainedTow.tugId, game.maintainedTow.targetId] : []);
  for (const key of ['tows', 'rescueReports', 'recoveryReports']) {
    const map = op[key];
    if (map === undefined) continue;
    if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length > ids.size) return false;
    for (const [id, value] of Object.entries(map)) {
      if (!ids.has(id) || !value || value.targetId !== (key === 'recoveryReports' ? op.prizeId : op.targetId)) return false;
      if (key === 'tows') {
        if (value.tugId !== id || id === value.targetId || used.has(id) || used.has(value.targetId)
          || !Number.isFinite(value.offsetX) || !Number.isFinite(value.offsetY)) return false;
        used.add(id); used.add(value.targetId);
      } else if (!['approaching', 'connecting', 'hauling', 'boarding', 'blocked', 'awaiting-extraction', 'withdrawing', 'completed', 'failed', 'ended', 'cancelled'].includes(value.phase)
        || typeof value.reason !== 'string' || value.reason.length > 400 || !Number.isInteger(value.elapsed) || value.elapsed < 0) return false;
    }
  }
  for (const [id, order] of [...Object.entries(game.orders ?? {}), ...Object.entries(game.pendingOrders ?? {})]) {
    if (order.type === 'recover' && (!ids.has(id) || order.targetId !== op.prizeId
      || order.captureTimes !== undefined && (!Number.isInteger(order.captureTimes) || order.captureTimes < 1))) return false;
    if (order.recovery !== undefined && (id !== op.prizeId || order.type !== 'withdraw' || !order.recovery
      || !ids.has(order.recovery.captainId) || !Number.isInteger(order.recovery.captureTimes) || order.recovery.captureTimes < 1)) return false;
  }
  return true;
};

export const validOperationSave = (saved) => {
  if (!(saved?.version === 1 && saved.resume && isOperation(saved.game))) return false;
  const template = operationTemplateOf(saved.game);
  if (!template) return false;
  return Boolean([1, 2].includes(saved.game.operation.revision) && !saved.game.realtime && [0.75, 1, 1.5].includes(saved.game.operation.movementScale)
    && Array.isArray(saved.game.ships) && Array.isArray(saved.game.operation.extracted) && Array.isArray(saved.game.operation.facts)
    && saved.game.operation.contacts && saved.game.operation.assignments
    && saved.game.operation.arrivals && saved.game.battleRecordState?.battleId
    && [320, 480].includes(saved.game.gridSize)
    && Number.isInteger(saved.game.operation.elapsed) && saved.game.operation.elapsed >= 0
    && Number.isInteger(saved.game.operation.lastBoundary)
    && saved.game.operation.deadline === template.deadline && saved.game.operation.withdrawalDeadline === template.withdrawalDeadline
    && ['pending', 'secured', 'lost', 'expired'].includes(saved.game.operation.primary)
    && ['x', 'y', 'radius'].every((key) => Number.isFinite(saved.game.operation.exit?.[key]))
    && validRescueOrderState(saved.game)
    && (saved.resume.game === null || Array.isArray(saved.resume.game?.ships)) && saved.resume.view);
};
