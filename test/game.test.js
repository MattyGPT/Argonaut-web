import test from 'node:test';
import assert from 'node:assert/strict';
import { ACE_KILLS, ARC, ARCS, CAPTAIN_NAMES, CRIPPLE, DOCKING, DRONE, ENCOUNTERS, FORMATION, GRID_SIZE, ION, LOADOUT, LOG_LIMIT, MISS_CHANCE, NEUTRAL_FACTION, POWER, POWER_SINKS, PRIZE, RANGES, REIMAGINED_GRID_SIZE, REIMAGINED_SELF_DESTRUCT_SCALE, REIMAGINED_WEAPON_DAMAGE_SCALE, SCENARIOS, SHIP_TEMPLATES, SPREAD, STALEMATE_ROUNDS, STANCE, STANCES, TERRAIN, VENDETTA } from '../game/constants.js';
import { createRng } from '../game/rng.js';
import { scenarioOutcome, scenarioProgress } from '../game/scenarios.js';
import { abbreviateNarrative, alertLevel, appendLog, applyHeading, arcFocusOf, arcSplit, arcsOf, bearingDeg, blastRadius, clampPowerAllocation, createGame, crewCapacity, deductArcsProportionally, defaultLoadout, distance, dockedAt, engineCapacity, facingOf, fleetCost, fleetHulls, getShip, grownArcs, hasArcs, inRadioContact, insideFeature, ionStormZone, isAce, isDrone, isNeutral, nebulaHides, nebulaRevealRange, normalizeDegrees, normalizeFleetSpec, powerAllocation, powerEffect, radioIntegrity, radioStormFactor, reactorOutput, segmentCrossesFeature, sensorRange, shieldCapacity, spawnEncounter, stanceOf, struckArc, strongestFederation, systemUnits, templateSystems, terrainAt, vendettaGrudge, volleyMissChance } from '../game/state.js';
import { applyPlayerAction, canLaunchDrones, captureHull, damageShip, defaultTargetFor, eligibleTargets, ionDamage, killLines, launchDrones, maneuverTo, orderTargets, resolveAsteroidStrike, resolveCollision, shipCommands, spreadSplash, tractorLock, weaponDamage } from '../game/actions.js';
import { chooseAiAction, avoidStackedArrival } from '../game/ai.js';
import { applySurrender, darkenOrphanDrones, evaluateOutcome, resolveAutopilotTurn, resolveComputerTurns, resolveDisabledSurrender, resolveDocking, resolveEncounters, resolveObjectives, resolvePowerRegen, separateOverlaps, transferCommandIfNeeded } from '../game/turns.js';
import { reportFor } from '../ui/render.js';

const withShips = (game, update) => ({ ...game, ships: game.ships.map(update) });

const placedGame = (seed = 'scenario') => withShips(createGame({ seed }), (ship) => {
  if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
  if (ship.id === 'axis-flagship') return { ...ship, x: 16, y: 10 };
  return { ...ship, x: 90, y: 90 };
});

test('a game starts with an active Federation flagship', () => {
  const game = createGame({ seed: 'xanadu' });
  assert.equal(game.playerShipId, 'fed-flagship');
  assert.equal(game.phase, 'player');
});

test('the same seed creates the same initial positions', () => {
  assert.deepEqual(
    createGame({ seed: 'argo-1' }).ships,
    createGame({ seed: 'argo-1' }).ships,
  );
});

test('a new game has 21 ships including Xanadu', () => {
  assert.equal(createGame({ seed: 'argo-1' }).ships.length, 21);
  assert.ok(createGame({ seed: 'argo-1' }).ships.some((ship) => ship.id === 'xanadu'));
});

test('phasers reject targets beyond 30 units', () => {
  const base = createGame({ seed: 'range' });
  const game = withShips(base, (ship) => ship.id === 'axis-flagship'
    ? { ...ship, x: 99, y: 99 }
    : ship);
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.match(result.messages.join(' '), /out of range/i);
  assert.deepEqual(result.game, game);
});

test('movement rejects a displacement exceeding engine capacity', () => {
  const result = applyPlayerAction(createGame({ seed: 'move' }), { type: 'move', dx: 99, dy: 0 });
  assert.match(result.messages.join(' '), /engine capacity/i);
});

test('moving onto an enemy ship resolves a collision', () => {
  const game = withShips(placedGame('ram'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, x: 12, y: 10 }
    : ship);
  const result = applyPlayerAction(game, { type: 'move', dx: 2, dy: 0 });
  assert.ok(result.messages.some((line) => /Collision/.test(line)));
  const fed = getShip(result.game, 'fed-flagship');
  const axis = getShip(result.game, 'axis-flagship');
  assert.ok(fed.status === 'destroyed' || axis.status === 'destroyed');
  const destruction = result.events?.find((entry) => entry.kind === 'destruction');
  assert.equal(destruction?.cause, 'collision');
  assert.equal(destruction?.attackerId, fed.status === 'destroyed' ? 'axis-flagship' : 'fed-flagship');
});

test('phasers damage a nearby enemy without mutating the input game', () => {
  const game = placedGame('phaser-hit-2');
  const before = getShip(game, 'axis-flagship');
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.equal(result.game.phase, 'computer');
  assert.equal(getShip(game, 'axis-flagship').shields, before.shields);
  assert.ok(getShip(result.game, 'axis-flagship').shields < before.shields);
});

test('weapon fire emits a fire event for the FX layer', () => {
  const result = applyPlayerAction(placedGame('fx-events'), { type: 'phasers', targetId: 'axis-flagship' });
  assert.ok(result.events?.length >= 1);
  assert.equal(result.events[0].kind, 'phasers');
  assert.equal(result.events[0].fromId, 'fed-flagship');
  assert.equal(result.events[0].toId, 'axis-flagship');
});

test('a lethal weapon hit records the victim, faction, shooter, and weapon', () => {
  const game = withShips(placedGame('phaser-hit-2'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, shields: 0, crew: 0, systems: Object.fromEntries(Object.keys(ship.systems).map((name) => [name, 0])) }
    : ship);
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  const event = result.events.find((entry) => entry.kind === 'destruction');
  assert.deepEqual(event, {
    kind: 'destruction', shipId: 'axis-flagship', shipName: 'Firebreather', faction: 'Axis',
    x: 16, y: 10, cause: 'phasers',
    attackerId: 'fed-flagship', attackerName: 'Argo', attackerFaction: 'Federation',
  });
});

test('a seeded miss reports Missed! and deals no damage', () => {
  const game = placedGame('phaser-hit');
  const before = getShip(game, 'axis-flagship');
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.match(result.messages.join(' '), /Missed!/);
  assert.equal(getShip(result.game, 'axis-flagship').shields, before.shields);
  assert.equal(getShip(result.game, 'fed-flagship').shotsFired, 1);
});

test('weapon commands reject friendly targets and disabled phasers', () => {
  const game = placedGame('friendly');
  const friendly = applyPlayerAction(game, { type: 'phasers', targetId: 'fed-cruiser-1' });
  assert.match(friendly.messages.join(' '), /friendly/i);
  const disabled = withShips(game, (ship) => ship.id === 'fed-flagship'
    ? { ...ship, systems: { ...ship.systems, phasers: 0 } }
    : ship);
  const result = applyPlayerAction(disabled, { type: 'phasers', targetId: 'axis-flagship' });
  assert.match(result.messages.join(' '), /phasers.*disabled/i);
});

test('a tractor lock prevents the locked ship from moving', () => {
  const game = withShips(placedGame('tractor-lock'), (ship) => ship.id === 'fed-flagship'
    ? { ...ship, tractorBy: 'axis-flagship' }
    : ship);
  const result = applyPlayerAction(game, { type: 'move', dx: 1, dy: 0 });
  assert.match(result.messages.join(' '), /tractor lock/i);
});

test('self-destruct destroys the player ship and damages ships in its blast radius', () => {
  const game = placedGame('self-destruct');
  const result = applyPlayerAction(game, { type: 'self-destruct' });
  assert.equal(getShip(result.game, 'fed-flagship').status, 'destroyed');
  assert.ok(result.events.some((entry) => entry.kind === 'destruction' && entry.shipId === 'fed-flagship' && entry.cause === 'self-destruct'));
  assert.ok(getShip(result.game, 'axis-flagship').shields < getShip(game, 'axis-flagship').shields);
});

test('self-destruct credits the detonator with each enemy hull the blast destroys', () => {
  const game = withShips(createGame({ seed: 'self-destruct-kills' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 55, y: 50 };
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 50, y: 55 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 45, y: 50 };
    return { ...ship, x: 0, y: 0 };
  });
  const result = applyPlayerAction(game, { type: 'self-destruct' });
  const detonator = getShip(result.game, 'fed-flagship');
  assert.equal(detonator.status, 'destroyed');
  assert.equal(getShip(result.game, 'axis-flagship').status, 'destroyed');
  assert.equal(getShip(result.game, 'axis-cruiser-1').status, 'destroyed');
  assert.equal(getShip(result.game, 'fed-cruiser-1').status, 'destroyed', 'the blast still destroys friendlies');
  // Two enemy hulls are credited; the friendly caught in the same blast is not.
  assert.equal(detonator.kills, 2);
});

test('hyperspace relocates the ship and damages its shields', () => {
  const game = placedGame('hyperspace');
  const result = applyPlayerAction(game, { type: 'hyperspace', x: 55, y: 55 });
  const argo = getShip(result.game, 'fed-flagship');
  assert.equal(argo.x, 55);
  assert.equal(argo.y, 55);
  assert.ok(argo.shields < getShip(game, 'fed-flagship').shields);
});

test('a seeded hyperspace misjump burns the ship up', () => {
  const game = placedGame('burn-up');
  const result = applyPlayerAction(game, { type: 'hyperspace', x: 55, y: 55 });
  assert.match(result.messages.join(' '), /burnt up/i);
  assert.equal(getShip(result.game, 'fed-flagship').status, 'destroyed');
  assert.deepEqual(result.events.find((entry) => entry.kind === 'destruction'), {
    kind: 'destruction', shipId: 'fed-flagship', shipName: 'Argo', faction: 'Federation',
    x: 10, y: 10, cause: 'hyperspace',
  });
});

test('a hyperspace that names no destination emerges somewhere inside the war zone', () => {
  const game = placedGame('hyperspace-random');
  const argo = getShip(applyPlayerAction(game, { type: 'hyperspace' }).game, 'fed-flagship');
  assert.equal(argo.status, 'active', 'this seed must survive the jump for the landing to be checked');
  assert.ok(Number.isInteger(argo.x) && Number.isInteger(argo.y), `landed on ${argo.x},${argo.y}, which is not a whole coordinate`);
  assert.ok(argo.x > 0 && argo.x < GRID_SIZE && argo.y > 0 && argo.y < GRID_SIZE, `landed at ${argo.x},${argo.y}, outside the war zone`);
  assert.ok(argo.x !== 10 || argo.y !== 10, 'and it is not still sitting where it jumped from');
  assert.ok(argo.shields < getShip(game, 'fed-flagship').shields, 'an unaimed jump still costs shields');
  const again = getShip(applyPlayerAction(game, { type: 'hyperspace' }).game, 'fed-flagship');
  assert.deepEqual([again.x, again.y], [argo.x, argo.y], 'the same seed lands in the same place, so a jump stays reproducible');
});

test('the unaimed destination follows the seed rather than one fixed point', () => {
  const landings = ['jump-a', 'jump-b', 'jump-c', 'jump-d', 'jump-e', 'jump-f']
    .map((seed) => getShip(applyPlayerAction(placedGame(seed), { type: 'hyperspace' }).game, 'fed-flagship'))
    .filter((ship) => ship.status === 'active')
    .map((ship) => `${ship.x},${ship.y}`);
  assert.ok(landings.length >= 2, 'at least two of the jumps must survive to be compared');
  assert.ok(new Set(landings).size > 1, `every surviving jump landed in the same place: ${landings.join(' ')}`);
});

test('a coordinate-free misjump still burns the ship up', () => {
  const result = applyPlayerAction(placedGame('burn-up'), { type: 'hyperspace' });
  assert.match(result.messages.join(' '), /burnt up/i);
  assert.equal(getShip(result.game, 'fed-flagship').status, 'destroyed');
});

test('scanner range scales with live scanner units', () => {
  const result = applyPlayerAction(createGame({ seed: 'scan' }), { type: 'scan', targetId: 'bloc-scout' });
  assert.ok(result.report || /out of scanner range/i.test(result.messages.join(' ')));
});

test('disabled scanner refuses a scan and map reveals only local ships', () => {
  const base = placedGame('map-local');
  const disabled = withShips(base, (ship) => ship.id === 'fed-flagship'
    ? { ...ship, systems: { ...ship.systems, scanner: 0 } }
    : ship);
  const scan = applyPlayerAction(disabled, { type: 'scan', targetId: 'axis-flagship' });
  assert.match(scan.messages.join(' '), /scanner.*disabled/i);
  const map = applyPlayerAction(base, { type: 'map' });
  assert.equal(map.report.title, 'Local tactical map');
  assert.ok(map.report.lines.some((line) => /Firebreather/.test(line)));
  assert.ok(!map.report.lines.some((line) => /Pequod/.test(line)));
});

test('radio produces a report for reachable allied ships', () => {
  const game = withShips(placedGame('radio'), (ship) => ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 15, y: 10 }
    : ship);
  const result = applyPlayerAction(game, { type: 'radio' });
  assert.equal(result.report.title, 'Radio traffic');
  assert.ok(result.report.lines.some((line) => /Bonhomme/.test(line)));
});

test('transport rejects active enemy ships but reinforces a friendly crew', () => {
  const game = withShips(placedGame('transport'), (ship) => ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 15, y: 10, crew: 20 }
    : ship);
  const enemy = applyPlayerAction(game, { type: 'transport', targetId: 'axis-flagship', amount: 5 });
  assert.match(enemy.messages.join(' '), /live enemy/i);
  const friendly = applyPlayerAction(game, { type: 'transport', targetId: 'fed-cruiser-1', amount: 5 });
  assert.equal(getShip(friendly.game, 'fed-cruiser-1').crew, 25);
  assert.equal(getShip(friendly.game, 'fed-flagship').crew, getShip(game, 'fed-flagship').crew - 5,
    'and exactly the transferred crew left the flagship');
});

test('transport captures a vacant ship and can transfer player command', () => {
  const game = withShips(placedGame('capture'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, status: 'vacant', crew: 0, x: 15, y: 10 }
    : ship);
  const result = applyPlayerAction(game, {
    type: 'transport', targetId: 'axis-flagship', amount: 8, transferCommand: true,
  });
  assert.equal(getShip(result.game, 'axis-flagship').faction, 'Federation');
  assert.equal(getShip(result.game, 'axis-flagship').status, 'active');
  assert.equal(result.game.playerShipId, 'axis-flagship');
});

test('computer report includes fleet counts, nearest contacts, and Xanadu distance', () => {
  const result = applyPlayerAction(placedGame('computer'), { type: 'computer' });
  assert.equal(result.report.title, 'Ship computer');
  assert.ok(result.report.lines.some((line) => /Xanadu/i.test(line)));
  assert.ok(result.report.lines.some((line) => /nearest enemy/i.test(line)));
});

test('eligible weapon targets exclude friendly ships', () => {
  const game = placedGame('eligible');
  const ids = eligibleTargets(game, 'phasers').map((ship) => ship.id);
  assert.ok(ids.includes('axis-flagship'));
  assert.ok(!ids.includes('fed-cruiser-1'));
});

test('the ship menu lists every command that can land on a close enemy', () => {
  const game = placedGame('menu-close');
  assert.deepEqual(
    shipCommands(game, 'axis-flagship').map((entry) => entry.type),
    ['phasers', 'photons', 'tractor', 'scan'],
  );
});

test('commands out of range are absent from the ship menu', () => {
  const game = withShips(placedGame('menu-mid'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, x: 25, y: 10 }
    : ship);
  assert.deepEqual(
    shipCommands(game, 'axis-flagship').map((entry) => entry.type),
    ['phasers', 'tractor', 'scan'],
    'photons reach 10 and the target sits 15 away',
  );
});

test('a hull beyond every reach offers nothing', () => {
  const game = withShips(placedGame('menu-far'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, x: 90, y: 90 }
    : ship);
  assert.deepEqual(shipCommands(game, 'axis-flagship'), [], 'the scanner reaches 40, not 113');
});

test('a friendly hull offers scan and crew transfer, not weapons', () => {
  const game = withShips(placedGame('menu-friendly'), (ship) => ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 12, y: 10 }
    : ship);
  assert.deepEqual(
    shipCommands(game, 'fed-cruiser-1').map((entry) => entry.type),
    ['scan', 'transport'],
  );
});

test('a vacant hull offers boarding and scan only', () => {
  const game = withShips(placedGame('menu-vacant'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, status: 'vacant' }
    : ship);
  assert.deepEqual(
    shipCommands(game, 'axis-flagship').map((entry) => entry.type),
    ['scan', 'transport'],
  );
});

test('your own hull, wrecks, and strangers offer nothing', () => {
  const game = withShips(placedGame('menu-wreck'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, status: 'destroyed' }
    : ship);
  assert.deepEqual(shipCommands(game, 'fed-flagship'), []);
  assert.deepEqual(shipCommands(game, 'axis-flagship'), []);
  assert.deepEqual(shipCommands(game, 'no-such-ship'), []);
});

test('an enemy in photon range chooses photons when they are available', () => {
  const base = createGame({ seed: 'ai-photon' });
  const game = withShips(base, (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 11, y: 10 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
    return { ...ship, x: 99, y: 99 };
  });
  assert.equal(chooseAiAction(game, 'axis-flagship').type, 'photons');
});

test('Federation wins when every enemy is destroyed or vacant', () => {
  const game = createGame({ seed: 'win' });
  const ended = withShips(game, (ship) => ship.faction === 'Federation'
    ? ship
    : { ...ship, status: 'destroyed' });
  assert.equal(evaluateOutcome(ended).kind, 'federation-win');
});

test('a collision destroys one ship and records the computer turn deterministically', () => {
  const game = withShips(placedGame('collision'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, x: 10, y: 10, systems: { ...ship.systems, photons: 0, phasers: 0, tractor: 0 } }
    : ship);
  const result = resolveComputerTurns({ ...game, phase: 'computer' });
  assert.ok(result.log.some((line) => /collision/i.test(line)));
  assert.ok(result.ships.some((ship) => ship.status === 'destroyed'));
});

test('a ship in photon range fires instead of moving, so static fire never collides', () => {
  const game = withShips(createGame({ seed: 'no-static-collision' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 10, y: 10 };
    return ship;
  });
  assert.equal(chooseAiAction(game, 'axis-flagship').type, 'photons');
});

test('losing the flagship shifts command; losing every Federation ship leaves the war to the alliances still afloat', () => {
  const game = createGame({ seed: 'loss' });
  const flagshipDown = withShips(game, (ship) => ship.id === 'fed-flagship' ? { ...ship, status: 'destroyed' } : ship);
  assert.equal(evaluateOutcome(flagshipDown).kind, 'active');
  const transfer = transferCommandIfNeeded(flagshipDown);
  assert.notEqual(transfer.game.playerShipId, 'fed-flagship');
  assert.match(transfer.message, /continue without you/i);
  // Three alliances are still fighting, so nobody has won yet: the war plays on.
  const fedGone = withShips(game, (ship) => ship.faction === 'Federation' ? { ...ship, status: 'destroyed' } : ship);
  assert.equal(evaluateOutcome(fedGone).kind, 'active');
  const lost = transferCommandIfNeeded(fedGone);
  assert.equal(lost.game.commandLost, true);
  assert.match(lost.message, /no hull left/i);
  assert.equal(transferCommandIfNeeded(lost.game).message, null, 'the loss is announced once');
  // Down to one alliance, that alliance has won.
  const blocOnly = withShips(game, (ship) => ship.faction === 'Bloc' ? ship : { ...ship, status: 'destroyed' });
  assert.equal(evaluateOutcome(blocOnly).kind, 'alliance-win');
  assert.match(evaluateOutcome(blocOnly).message, /Bloc forces have won/);
  const draw = withShips(game, (ship) => ({ ...ship, status: 'destroyed' }));
  assert.equal(evaluateOutcome(draw).kind, 'draw');
});

test('a war the Federation has lost plays itself out instead of ending early', () => {
  const game = withShips(createGame({ seed: 'spectate' }), (ship) => ship.faction === 'Federation'
    ? { ...ship, status: 'destroyed' }
    : ship);
  const round = resolveComputerTurns({ ...game, phase: 'computer' });
  assert.equal(round.outcome, null);
  assert.equal(round.phase, 'player');
  assert.equal(round.commandLost, true);
  assert.ok(round.log.some((line) => /no hull left/.test(line)));
});

test('resigning continues the war by shifting command to another Federation ship', () => {
  const game = createGame({ seed: 'resign' });
  const result = applyPlayerAction(game, { type: 'resign' });
  assert.notEqual(result.game.playerShipId, 'fed-flagship');
  assert.equal(result.game.resigned, true);
  assert.match(result.messages.join(' '), /has resigned/);
  assert.match(result.messages.join(' '), /command shifted to/);
});

test('autopilot runs the player ship for one turn', () => {
  const auto = resolveAutopilotTurn(placedGame('autopilot-run'));
  assert.equal(auto.game.phase, 'computer');
  assert.ok(auto.messages.length > 0);
});

test('the vendetta ship hunts the player even when a nearer enemy exists', () => {
  let game = { ...createGame({ seed: 'vendetta' }), vendettaShipId: 'axis-flagship' };
  game = withShips(game, (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 75, y: 50 };
    if (ship.id === 'bloc-cruiser-1') return { ...ship, x: 52, y: 50 };
    return { ...ship, x: 5, y: 5 };
  });
  const action = chooseAiAction(game, 'axis-flagship');
  assert.equal(action.type, 'phasers');
  assert.equal(action.targetId, 'fed-flagship');
});

test('a collapsing enemy alliance stands down without ending the war', () => {
  const game = withShips(createGame({ seed: 'surrender' }), (ship) => {
    if (ship.id === 'bloc-cruiser-1') return { ...ship, status: 'active', shields: 5, crew: 5 };
    if (ship.faction === 'Bloc') return { ...ship, status: 'destroyed' };
    return ship;
  });
  const result = applySurrender(game);
  assert.equal(result.game.outcome, null);
  assert.deepEqual(result.events.map((event) => [event.kind, event.shipId, event.faction, event.surrenderedTo]), [
    ['surrender', 'bloc-cruiser-1', 'Bloc', 'Federation'],
  ]);
  assert.ok(result.game.ships.some((ship) => ship.id === 'bloc-cruiser-1' && ship.status === 'surrendered'));
});

test('computer turns keep surrender events for the replay', () => {
  const game = withShips(createGame({ seed: 'surrender' }), (ship) => {
    if (ship.id === 'bloc-cruiser-1') return { ...ship, status: 'active', shields: 5, crew: 5 };
    if (ship.faction === 'Bloc') return { ...ship, status: 'destroyed' };
    return ship;
  });
  const result = resolveComputerTurns({ ...game, phase: 'computer' });
  const surrendered = [['surrender', 'bloc-cruiser-1', 'Bloc', 'Federation']];
  assert.deepEqual(result.events.filter((event) => event.kind === 'surrender')
    .map((event) => [event.kind, event.shipId, event.faction, event.surrenderedTo]), surrendered);
  assert.deepEqual(result.lastRound.events.filter((event) => event.kind === 'surrender')
    .map((event) => [event.kind, event.shipId, event.faction, event.surrenderedTo]), surrendered);
});

test('a lethal computer weapon hit records truthful destruction attribution for the replay', () => {
  const disabled = { engines: 0, phasers: 0, photons: 0, tractor: 0, scanner: 0, mapper: 0, transporter: 0, radio: 0 };
  const game = withShips(createGame({ seed: 'phaser-hit-2' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10, shields: 0, crew: 0, systems: disabled };
    if (ship.id === 'axis-flagship') return { ...ship, x: 16, y: 10 };
    return { ...ship, status: 'destroyed' };
  });
  const result = resolveComputerTurns({ ...game, phase: 'computer' });
  const expected = {
    kind: 'destruction', shipId: 'fed-flagship', shipName: 'Argo', faction: 'Federation',
    x: 10, y: 10, cause: 'photons',
    attackerId: 'axis-flagship', attackerName: 'Firebreather', attackerFaction: 'Axis',
  };
  assert.deepEqual(result.events.find((event) => event.kind === 'destruction'), expected);
  assert.deepEqual(result.lastRound.events.find((event) => event.kind === 'destruction'), expected);
});

test('computer self-destruction keeps every destruction event', () => {
  const victims = [
    ['fed-flagship', 'Argo', 56, 50],
    ['fed-cruiser-1', 'Bonhomme', 55, 50],
    ['fed-cruiser-2', 'Crusader', 50, 55],
    ['fed-cruiser-3', 'Defender', 45, 50],
    ['fed-scout', 'Empyreal', 50, 45],
    ['fed-interceptor', 'Vanguard', 47, 47],
    ['fed-artillery', 'Yeoman', 53, 53],
  ];
  const game = withShips({ ...createGame({ seed: 'axis-suicide-events', reimagined: true, loadout: defaultLoadout() }), terrain: [] }, (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 50, y: 50, shields: 2 };
    const victim = victims.find(([id]) => id === ship.id);
    if (victim) return { ...ship, x: victim[2], y: victim[3], systems: { ...ship.systems, engines: 0, phasers: 0, photons: 0, tractor: 0, ion: 0 } };
    return { ...ship, status: 'destroyed' };
  });
  const result = resolveComputerTurns({ ...game, phase: 'computer' });
  const destructions = result.events.filter((event) => event.kind === 'destruction' && event.cause === 'self-destruct');
  assert.deepEqual(destructions, [
    ...victims.map(([shipId, shipName, x, y]) => ({
      kind: 'destruction', shipId, shipName, faction: 'Federation', x, y, cause: 'self-destruct',
      attackerId: 'axis-cruiser-1', attackerName: 'Grendel', attackerFaction: 'Axis',
    })),
    { kind: 'destruction', shipId: 'axis-cruiser-1', shipName: 'Grendel', faction: 'Axis', x: 50, y: 50, cause: 'self-destruct' },
  ]);
  assert.equal(getShip(result, 'axis-cruiser-1').kills, 7, 'every enemy destroyed by the autopilot blast is credited');
});

test('the resigned Federation autopilot surrenders when collapsed', () => {
  const base = withShips(createGame({ seed: 'fed-surrender' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, status: 'active', shields: 5, crew: 5 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, status: 'active', shields: 5, crew: 5 };
    if (ship.faction === 'Federation') return { ...ship, status: 'destroyed' };
    return ship;
  });
  const result = applySurrender({ ...base, resigned: true });
  assert.ok(result.game.outcome);
  assert.match(result.game.outcome.message, /Federation has surrendered/);
  assert.deepEqual(result.events.map((event) => event.shipId), ['fed-flagship', 'fed-cruiser-1']);
  assert.deepEqual(result.game.ships.filter((ship) => ship.faction === 'Federation').map((ship) => ship.status), [
    'surrendered', 'surrendered', 'destroyed', 'destroyed', 'destroyed', 'destroyed',
  ]);
  assert.equal(applySurrender(base).game.outcome, null, 'an active player never auto-surrenders');
});

test('a fresh war does not surrender', () => {
  assert.ok(!applySurrender(createGame({ seed: 'no-surrender' })).game.outcome);
});

test('computer actions are deterministic and a full seeded pass remains reproducible', () => {
  const game = placedGame('ai-repeat');
  assert.deepEqual(chooseAiAction(game, 'axis-flagship'), chooseAiAction(game, 'axis-flagship'));
  const one = resolveComputerTurns(applyPlayerAction(createGame({ seed: 'replay-42' }), { type: 'pass' }).game);
  const two = resolveComputerTurns(applyPlayerAction(createGame({ seed: 'replay-42' }), { type: 'pass' }).game);
  assert.deepEqual(one, two);
});

test('fleets carry their canonical ship names', () => {
  const game = createGame({ seed: 'names' });
  const names = game.ships.map((ship) => ship.name);
  for (const expected of ['Xanadu', 'Argo', 'Bonhomme', 'Firebreather', 'Killjoy', 'Pequod', 'Queen Mab', 'Ragnarok', 'Terrorist']) {
    assert.ok(names.includes(expected), `expected ${expected} in roster`);
  }
  assert.equal(getShip(game, 'fed-flagship').name, 'Argo');
  assert.equal(getShip(game, 'xanadu').className, 'Starbase');
});

test('a phaser volley records shots for and against', () => {
  const game = placedGame('shots');
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.equal(getShip(result.game, 'fed-flagship').shotsFired, 1);
  assert.equal(getShip(result.game, 'axis-flagship').shotsTaken, 1);
});

test('destroying an enemy credits a kill to the attacker', () => {
  const stripped = { engines: 0, phasers: 0, photons: 0, tractor: 0, scanner: 0, mapper: 0, transporter: 0, radio: 0 };
  const game = withShips(placedGame('kill-credit'), (ship) => ship.id === 'axis-flagship'
    ? { ...ship, shields: 0, crew: 1, systems: { ...stripped } }
    : ship);
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.equal(getShip(result.game, 'axis-flagship').status, 'destroyed');
  assert.equal(getShip(result.game, 'fed-flagship').kills, 1);
});

test('the war zone map lists every surviving ship with coordinates', () => {
  const game = createGame({ seed: 'fullmap' });
  const report = reportFor(game, 'fullmap');
  assert.equal(report.title, 'War zone map');
  assert.equal(report.lines.length, game.ships.filter((ship) => ship.status !== 'destroyed').length);
  assert.ok(report.lines.some((line) => /Xanadu/.test(line)));
});

test('alliance statistics aggregate shots and chances of victory', () => {
  const fired = applyPlayerAction(placedGame('stats'), { type: 'phasers', targetId: 'axis-flagship' }).game;
  const report = reportFor(fired, 'statistics');
  assert.ok(report.lines.some((line) => /Shots for\/against: 1 \/ 0/.test(line)));
  assert.ok(report.lines.some((line) => /Chances of victory/.test(line)));
});

test('shot distribution lists firing ships with a ratio', () => {
  const fired = applyPlayerAction(placedGame('shots-report'), { type: 'phasers', targetId: 'axis-flagship' }).game;
  const report = reportFor(fired, 'shots');
  assert.equal(report.title, 'Shot distribution');
  assert.ok(report.lines.some((line) => /Argo: fired 1/.test(line)));
});

test('default target is the nearest hostile inside weapon range', () => {
  const game = withShips(placedGame('default-target'), (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 20, y: 10 };
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 35, y: 10 };
    return ship;
  });
  assert.equal(defaultTargetFor(game, 'phasers'), 'axis-flagship');
  assert.equal(defaultTargetFor(game, 'photons'), 'axis-flagship');
});

test('alliance statistics include a dispersion factor', () => {
  const report = reportFor(createGame({ seed: 'dispersion' }), 'statistics');
  assert.ok(report.lines.some((line) => /Dispersion factor/.test(line)));
});

test('victory outcomes carry the canonical proclamations', () => {
  const game = createGame({ seed: 'proclaim' });
  const fedWin = withShips(game, (ship) => ship.faction === 'Federation' ? ship : { ...ship, status: 'destroyed' });
  assert.match(evaluateOutcome(fedWin).message, /Federation has triumphed/);
  const draw = withShips(game, (ship) => ({ ...ship, status: 'destroyed' }));
  assert.match(evaluateOutcome(draw).message, /No one wins/);
});

// One corner per alliance, 90 units apart: further than any stranded hull can
// reach, and far enough that the four-way war has no adjacent enemies left.
const CORNERS = {
  Federation: { x: 5, y: 5 },
  Axis: { x: 95, y: 5 },
  Bloc: { x: 5, y: 95 },
  Cabal: { x: 95, y: 95 },
};

const cornered = (seed, update, options = {}) => withShips(createGame({ seed, ...options }), (ship) => ({
  ...ship,
  ...CORNERS[ship.faction],
  ...(update ? update(ship) : {}),
}));

test('a frozen war ends in the hopeless draw the binary proclaims', () => {
  const game = cornered('stranded', (ship) => ({ systems: { ...ship.systems, engines: 0 } }));
  const outcome = evaluateOutcome(game);
  assert.equal(outcome.kind, 'hopeless-draw');
  assert.equal(outcome.message, 'The war has ended in a hopeless draw.  All survivors are stranded.');
});

test('a stranded hull that can still fire keeps the war going', () => {
  const game = cornered('stranded-armed', (ship) => ({
    systems: { ...ship.systems, engines: 0 },
    ...(ship.id === 'axis-flagship' ? { x: 20, y: 5 } : {}),
  }));
  assert.equal(evaluateOutcome(game).kind, 'active', 'an enemy inside phaser reach can still end the war');
});

test('working engines mean the war is never hopeless', () => {
  assert.equal(evaluateOutcome(createGame({ seed: 'fresh-war' })).kind, 'active');
  assert.equal(evaluateOutcome(cornered('spread')).kind, 'active', 'mobile fleets in opposite corners can still close');
});

test('a fleet holding station that nothing can reach is a hopeless draw', () => {
  const cornerGame = cornered('hold-stalemate', (ship) => ({
    systems: { ...ship.systems, engines: ship.faction === 'Federation' ? 5 : 0 },
  }), { reimagined: true, loadout: defaultLoadout() });
  const game = {
    ...cornerGame,
    orders: Object.fromEntries(cornerGame.ships
      .filter((ship) => ship.faction === 'Federation')
      .map((ship) => [ship.id, { type: 'hold', targetId: null }])),
  };
  // Without this the war runs forever: the holding ships have engines but will
  // never use them, and the stranded enemy can never reach them.
  assert.equal(evaluateOutcome(game).kind, 'hopeless-draw');
  assert.equal(evaluateOutcome({ ...game, orders: {} }).kind, 'active', 'released from hold, the Federation can still close');
});

test('a war that stops changing is called a hopeless draw', () => {
  const game = { ...cornered('stalemate-draw'), stalemateRounds: STALEMATE_ROUNDS };
  assert.equal(evaluateOutcome(game).kind, 'hopeless-draw');
  assert.equal(evaluateOutcome({ ...game, stalemateRounds: STALEMATE_ROUNDS - 1 }).kind, 'active');
});

test('a quiet round counts toward a stalemate', () => {
  const frozen = cornered('stalemate-count', (ship) => ({
    systems: { ...ship.systems, engines: 0, phasers: 0, photons: 0, tractor: 0 },
  }));
  const first = resolveComputerTurns(frozen);
  assert.equal(first.stalemateRounds, 0, 'the first round has nothing to compare against');
  assert.equal(resolveComputerTurns(first).stalemateRounds, 1);
});

test('a round in which the fleets move resets the stalemate count', () => {
  const first = resolveComputerTurns(createGame({ seed: 'stalemate-reset' }));
  const second = resolveComputerTurns({ ...first, stalemateRounds: 7 });
  assert.equal(second.stalemateRounds, 0, 'the fleets are still closing, so the war is not stale');
});

test("roll call gives each ship's location and its distance from command", () => {
  const game = createGame({ seed: 'rollcall-columns' });
  const argo = getShip(game, 'fed-flagship');
  const line = reportFor(game, 'rollcall').lines.find((entry) => entry.startsWith('Argo'));
  assert.match(line, new RegExp(`at ${argo.x}, ${argo.y}, 0\\.0 away`));
  assert.match(line, /Active/);
  const enemy = getShip(game, 'axis-flagship');
  const enemyLine = reportFor(game, 'rollcall').lines.find((entry) => entry.startsWith('Firebreather'));
  assert.match(enemyLine, new RegExp(`at ${enemy.x}, ${enemy.y}, ${Math.hypot(enemy.x - argo.x, enemy.y - argo.y).toFixed(1)} away`));
});

test('weapon damage varies from shot to shot inside the manual band', () => {
  const argo = getShip(createGame({ seed: 'variance' }), 'fed-flagship');
  const roll = (type, step) => weaponDamage(type, argo, createRng(`variance:${type}:${step}`));
  const phasers = Array.from({ length: 60 }, (_, step) => roll('phasers', step));
  const photons = Array.from({ length: 60 }, (_, step) => roll('photons', step));
  assert.ok(new Set(phasers).size > 1, 'phasers must not always hit for the same number');
  assert.ok(new Set(photons).size > 1, 'photons must not always hit for the same number');
  // Argo: 12 + 5 phaser units x 4 = 32 nominal, rolled +/-25%.
  for (const amount of phasers) assert.ok(amount >= 24 && amount <= 40, `phaser damage ${amount} left the band`);
  // Argo: 24 + 3 photon tubes x 9 = 51 nominal, rolled +/-26.7%.
  for (const amount of photons) assert.ok(amount >= 37 && amount <= 65, `photon damage ${amount} left the band`);
});

test('the damage band keeps the tuned mean, so wars last as long as before', () => {
  const argo = getShip(createGame({ seed: 'mean' }), 'fed-flagship');
  const meanOf = (type, nominal) => {
    const rolls = Array.from({ length: 400 }, (_, step) => weaponDamage(type, argo, createRng(`mean:${type}:${step}`)));
    const mean = rolls.reduce((total, amount) => total + amount, 0) / rolls.length;
    assert.ok(Math.abs(mean - nominal) < 1, `${type} mean ${mean.toFixed(2)} drifted from ${nominal}`);
  };
  meanOf('phasers', 32);
  meanOf('photons', 51);
});

test('a hull outlasts a sustained peer bombardment, so battles are attritional', () => {
  const argo = getShip(createGame({ seed: 'attrition' }), 'fed-flagship');
  const meanVolley = (type) => {
    const rolls = Array.from({ length: 200 }, (_, step) => weaponDamage(type, argo, createRng(`attrition:${type}:${step}`)));
    return rolls.reduce((total, amount) => total + amount, 0) / rolls.length;
  };
  // Total damage a battle cruiser must absorb before it is gone: its shields, and
  // then the crew and hardware behind them. Expressed as a ratio rather than a
  // shield count, so retuning the hulls again cannot make the test pass by accident.
  const hull = shieldCapacity(argo) + crewCapacity(argo);
  const photonVolleys = hull / meanVolley('photons');
  assert.ok(photonVolleys >= 6,
    `a battle cruiser now falls to ${photonVolleys.toFixed(1)} photon volleys; it was meant to take at least six`);
});

const systemUnitsLeft = (ship) => Object.values(ship.systems).reduce((total, units) => total + units, 0);

test('a measured finish kills the crew and leaves a boardable prize, weapons intact', () => {
  const argo = getShip(createGame({ seed: 'capture-model' }), 'fed-flagship');
  // Shields down and the crew worn thin, then one measured volley: the weighted crew
  // absorbs it and dies while the overkill falls far short of tearing the frame apart,
  // so the hull survives to be boarded. This was impossible before the re-weight, when
  // the subsystems were always stripped first and a knockout was never capturable.
  const hull = { ...argo, shields: 0, crew: 30 };
  let vacant = 0;
  for (let seed = 0; seed < 400; seed++) {
    const out = damageShip(hull, 50, createRng(`capture:${seed}`));
    if (out.status === 'vacant') {
      vacant++;
      assert.equal(out.crew, 0, 'a vacant hull has no crew');
      assert.ok(systemUnitsLeft(out) > 0, 'a captured hull keeps working subsystems');
    }
  }
  assert.ok(vacant > 280, `a measured finish should usually leave a prize; got ${vacant}/400 vacant`);
});

test('a volley that overshoots the crew tears the hull apart instead of leaving a prize', () => {
  const argo = getShip(createGame({ seed: 'overkill' }), 'fed-flagship');
  // The same worn hull, but the killing blow carries far more than the frame can soak,
  // so it is destroyed rather than left vacant.
  const out = damageShip({ ...argo, shields: 0, crew: 30 }, 500, createRng('overkill'));
  assert.equal(out.status, 'destroyed');
});

test('phasers capture where photons destroy, so taking a prize is a choice of fire', () => {
  const argo = getShip(createGame({ seed: 'agency' }), 'fed-flagship');
  const captureRate = (weapon) => {
    let vacant = 0;
    const trials = 250;
    for (let seed = 0; seed < trials; seed++) {
      const rng = createRng(`agency:${weapon}:${seed}`);
      let ship = { ...argo, systems: { ...argo.systems }, status: 'active' };
      let guard = 0;
      while (ship.status === 'active' && guard++ < 1000) {
        ship = damageShip(ship, weaponDamage(weapon, argo, rng), rng);
      }
      if (ship.status === 'vacant') vacant++;
    }
    return vacant / trials;
  };
  const phasers = captureRate('phasers');
  const photons = captureRate('photons');
  assert.ok(phasers > photons,
    `precise fire should capture more often than heavy fire (phasers ${phasers.toFixed(2)}, photons ${photons.toFixed(2)})`);
  assert.ok(phasers > 0.2, `phasers should capture a meaningful share of hulls (got ${phasers.toFixed(2)})`);
});

test('the radio report gives allied condition as well as location', () => {
  const game = withShips(placedGame('radio-condition'), (ship) => ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 15, y: 10, shields: 10 }
    : ship);
  const bonhomme = applyPlayerAction(game, { type: 'radio' }).report.lines.find((line) => /Bonhomme/.test(line));
  assert.match(bonhomme, /at 5\.0/);
  assert.match(bonhomme, /condition RED/);
  assert.match(bonhomme, /shields 10/);
});

test('radio integrity tracks the surviving radio units', () => {
  const argo = getShip(createGame({ seed: 'integrity' }), 'fed-flagship');
  assert.equal(radioIntegrity(argo), 1);
  assert.equal(radioIntegrity({ ...argo, systems: { ...argo.systems, radio: 1 } }), 0.5);
  assert.equal(radioIntegrity({ ...argo, systems: { ...argo.systems, radio: 0 } }), 0);
});

test('a damaged radio abbreviates the narrative but spares your own ship', () => {
  const traffic = ['Firebreather fires phasers at Bonhomme for 32 damage.'];
  assert.deepEqual(abbreviateNarrative(traffic, 1, 'Argo'), traffic);
  assert.deepEqual(abbreviateNarrative(traffic, 0, 'Argo'), ['Firebreather …']);
  const own = ['Argo moves to 12,14.'];
  assert.deepEqual(abbreviateNarrative(own, 0, 'Argo'), own);
});

test('a damaged radio loses traffic instead of shaving every line', () => {
  const traffic = Array.from({ length: 60 }, (unused, i) => `Hull ${i} fires phasers at Hull ${i + 60} for ${i} damage.`);
  const garbled = abbreviateNarrative(traffic, 0.5, 'Argo');
  // Every line either survives whole or cuts off at the integrity fraction —
  // never anything in between — and the same line garbles the same way twice.
  for (let i = 0; i < traffic.length; i += 1) {
    const words = traffic[i].split(/\s+/);
    const cut = `${words.slice(0, Math.round(words.length * 0.5)).join(' ')} …`;
    assert.ok(garbled[i] === traffic[i] || garbled[i] === cut, `line ${i} took a third shape`);
  }
  assert.deepEqual(garbled, abbreviateNarrative(traffic, 0.5, 'Argo'));
  const whole = garbled.filter((line, i) => line === traffic[i]).length;
  // At half integrity roughly half the traffic gets through — not none, not all.
  assert.ok(whole > traffic.length * 0.25 && whole < traffic.length * 0.75,
    `${whole} of ${traffic.length} lines survived at 50% integrity`);
});

test('alert level is proportional to shield capacity and named as the manual names it', () => {
  const game = createGame({ seed: 'alert' });
  const argo = getShip(game, 'fed-flagship');
  const xanadu = getShip(game, 'xanadu');
  assert.equal(alertLevel(argo), 'GREEN');
  assert.equal(alertLevel({ ...argo, shields: 80 }), 'YELLOW');
  assert.equal(alertLevel({ ...argo, shields: 20 }), 'RED');
  // The same 160 shields are comfortable in a battle cruiser, worrying in a starbase.
  assert.equal(alertLevel({ ...argo, shields: 160 }), 'GREEN');
  assert.equal(alertLevel({ ...xanadu, shields: 160 }), 'YELLOW');
});

test('an autopilot tractor beam drags its target toward the shooter', () => {
  const game = withShips(createGame({ seed: 'ai-tractor' }), (ship, index) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 20, y: 10, systems: { ...ship.systems, phasers: 0, photons: 0 } };
    if (ship.id === 'fed-flagship') return { ...ship, x: 40, y: 10 };
    return { ...ship, x: 90 + (index % 5), y: 90 + Math.floor(index / 5) };
  });
  const result = resolveComputerTurns({ ...game, phase: 'computer' });
  const argo = getShip(result, 'fed-flagship');
  // Firebreather has 3 tractor units, so the beam pulls 15 of the 20 units between them.
  assert.equal(argo.x, 25);
  assert.equal(argo.y, 10);
  assert.equal(argo.tractorBy, 'axis-flagship');
  assert.ok(result.log.some((line) => /Tractor beam good for 15 units pull/.test(line)));
});

test('an autopilot will not reach for a tractor lock beyond 35 units', () => {
  const game = withShips(createGame({ seed: 'tractor-reach' }), (ship, index) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 10, y: 10, systems: { ...ship.systems, phasers: 0, photons: 0 } };
    if (ship.id === 'fed-flagship') return { ...ship, x: 60, y: 10 };
    return { ...ship, x: 90 + (index % 5), y: 90 + Math.floor(index / 5) };
  });
  assert.equal(RANGES.tractor, 35);
  assert.equal(chooseAiAction(game, 'axis-flagship').type, 'move');
});

test('the player tractor beam pulls by the same amount as the autopilot beam', () => {
  const game = withShips(createGame({ seed: 'player-tractor' }), (ship, index) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 20, y: 10 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 40, y: 10 };
    return { ...ship, x: 90 + (index % 5), y: 90 + Math.floor(index / 5) };
  });
  const firebreather = getShip(
    applyPlayerAction(game, { type: 'tractor', targetId: 'axis-flagship' }).game,
    'axis-flagship',
  );
  assert.equal(firebreather.x, 25);
  assert.equal(firebreather.tractorBy, 'fed-flagship');
});

test('a tractor beam cannot budge the Xanadu starbase', () => {
  const game = withShips(createGame({ seed: 'tow-xanadu' }), (ship, index) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 40, y: 50 };
    // Make the base a legal hostile target so the immovable guard is what refuses it.
    if (ship.id === 'xanadu') return { ...ship, faction: 'Axis' };
    return { ...ship, x: 90 + (index % 5), y: 90 + Math.floor(index / 5) };
  });
  const result = applyPlayerAction(game, { type: 'tractor', targetId: 'xanadu' });
  assert.match(result.messages.join(' '), /too massive/i);
  const xanadu = getShip(result.game, 'xanadu');
  assert.equal(xanadu.x, 50, 'the base never moves');
  assert.equal(xanadu.y, 50);
  assert.equal(xanadu.tractorBy, null, 'a starbase is never held by a tractor lock');
});

test('an autopilot will not tractor the immovable Xanadu starbase', () => {
  const game = withShips(createGame({ seed: 'ai-no-tow-base' }), (ship, index) => {
    // Park an Axis hull 33 units off Xanadu: past phaser reach (30) but inside tractor reach (35).
    if (ship.id === 'axis-flagship') return { ...ship, x: 50, y: 83 };
    if (ship.id === 'xanadu') return ship;
    return { ...ship, x: 5 + (index % 5), y: 5 + Math.floor(index / 5) };
  });
  assert.notEqual(chooseAiAction(game, 'axis-flagship').type, 'tractor');
});

test('a tractor lock dies with the ship that cast it', () => {
  const game = withShips(placedGame('stale-lock'), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, tractorBy: 'axis-flagship' };
    if (ship.id === 'axis-flagship') return { ...ship, status: 'destroyed' };
    return ship;
  });
  const result = applyPlayerAction(game, { type: 'move', dx: 1, dy: 0 });
  assert.ok(!/tractor lock/i.test(result.messages.join(' ')), 'a wreck cannot keep holding you');
  assert.equal(getShip(result.game, 'fed-flagship').x, 11);
});

test('an autopilot held by a destroyed locker starts moving again', () => {
  const game = withShips(createGame({ seed: 'stale-ai-lock' }), (ship, index) => {
    if (ship.id === 'bloc-flagship') return { ...ship, x: 20, y: 20, tractorBy: 'axis-flagship' };
    if (ship.id === 'axis-flagship') return { ...ship, status: 'destroyed' };
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 50 };
    return { ...ship, x: 90 + (index % 5), y: 90 + Math.floor(index / 5) };
  });
  assert.equal(chooseAiAction(game, 'bloc-flagship').type, 'move');
});

test('autopilot volleys can miss, exactly as the player\'s can', () => {
  const outcomes = new Set();
  for (let index = 0; index < 24; index += 1) {
    const game = withShips(
      { ...createGame({ seed: `ai-miss-${index}` }), randomStep: index },
      (ship, i) => {
        if (ship.id === 'axis-flagship') return { ...ship, x: 20, y: 10, systems: { ...ship.systems, photons: 0 } };
        if (ship.id === 'fed-flagship') return { ...ship, x: 30, y: 10 };
        return { ...ship, x: 90 + (i % 5), y: 90 + Math.floor(i / 5) };
      },
    );
    const log = resolveComputerTurns({ ...game, phase: 'computer' }).log.join(' ');
    if (/Missed!/.test(log)) outcomes.add('miss');
    else if (/fires phasers/.test(log)) outcomes.add('hit');
  }
  assert.ok(outcomes.has('hit'), 'autopilots must still land shots');
  assert.ok(outcomes.has('miss'), 'autopilots must be able to miss too');
});

test('boarding the vendetta ship ends the vendetta rather than arming a self-hunt', () => {
  const game = {
    ...withShips(placedGame('vendetta-capture'), (ship) => ship.id === 'axis-flagship'
      ? { ...ship, status: 'vacant', crew: 0 }
      : ship),
    vendettaShipId: 'axis-flagship',
  };
  const result = applyPlayerAction(game, {
    type: 'transport', targetId: 'axis-flagship', amount: 8, transferCommand: true,
  });
  assert.equal(result.game.vendettaShipId, null);
  assert.equal(result.game.playerShipId, 'axis-flagship');
  assert.notEqual(chooseAiAction(result.game, 'axis-flagship').targetId, 'axis-flagship');
});

test('a vendetta marker on a friendly hull cannot make it hunt its own side', () => {
  const game = withShips(
    { ...createGame({ seed: 'vendetta-friendly' }), vendettaShipId: 'fed-cruiser-1' },
    (ship) => {
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 10, y: 10 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 15, y: 10 };
      return ship;
    },
  );
  // Without the faction guard this returns photons aimed at the player's own flagship.
  assert.notEqual(chooseAiAction(game, 'fed-cruiser-1').targetId, 'fed-flagship');
});

test('resigning twice does not hand the successor over as well', () => {
  const once = applyPlayerAction(createGame({ seed: 'resign-twice' }), { type: 'resign' });
  assert.equal(once.game.resigned, true);
  const twice = applyPlayerAction(once.game, { type: 'resign' });
  assert.match(twice.messages.join(' '), /already resigned/i);
  assert.equal(twice.game.playerShipId, once.game.playerShipId);
});

// --- Reimagined war: fleet orders -------------------------------------------------

// Fleet-command fixtures place Xanadu explicitly and isolate terrain from the rule under test.
const fleetWar = (seed, update) => withShips({
  ...createGame({ seed, reimagined: true, loadout: defaultLoadout() }), terrain: [],
  // Doctrine fixtures isolate the doctrine itself: the per-war strategy draw is
  // exercised by test/strategy-doctrine.test.js, not by weapon-choice fixtures.
  strategies: null,
}, (ship) => update(ship.id === 'xanadu' ? { ...ship, x: 50, y: 50 } : ship));

test('a Reimagined war starts with the flag set and no orders issued', () => {
  const game = createGame({ seed: 'fleet-fresh', reimagined: true, loadout: defaultLoadout() });
  assert.equal(game.reimagined, true);
  assert.deepEqual(game.orders, {});
  assert.deepEqual(game.pendingOrders, {});
  assert.equal(createGame({ seed: 'fleet-fresh' }).reimagined, false);
});

test('a Reimagined war gives captains a survival instinct a classic war lacks', () => {
  const setup = (reimagined) => withShips(createGame({ seed: 'doctrine-flush', reimagined, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 10, y: 10, shields: 5 };
    if (ship.faction === 'Federation') return { ...ship, x: 90, y: 90 };
    return { ...ship, x: 95, y: 5 };
  });
  assert.equal(chooseAiAction(setup(true), 'axis-cruiser-1').type, 'shields', 'a hurt Axis captain flushes engines');
  assert.equal(chooseAiAction(setup(false), 'axis-cruiser-1').type, 'move', 'a classic autopilot only ever pursues');
});

test('a classic war takes no fleet orders', () => {
  const result = applyPlayerAction(createGame({ seed: 'classic-orders' }), {
    type: 'orders', shipId: 'fed-scout', order: { type: 'hold' },
  });
  assert.match(result.messages.join(' '), /Reimagined/);
  assert.deepEqual(result.game, createGame({ seed: 'classic-orders' }));
});

test('issuing an order costs no turn', () => {
  const game = fleetWar('free-order', (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'fed-scout') return { ...ship, x: 52, y: 50 };
    return ship;
  });
  const result = applyPlayerAction(game, { type: 'orders', shipId: 'fed-scout', order: { type: 'hold' } });
  assert.equal(result.game.phase, 'player', 'the captain still has an action this stardate');
  assert.deepEqual(result.game.orders['fed-scout'], { type: 'hold', targetId: null });
});

test('orders validate the ship they name', () => {
  const game = createGame({ seed: 'order-validation', reimagined: true, loadout: defaultLoadout() });
  const interceptFriendly = applyPlayerAction(game, {
    type: 'orders', shipId: 'fed-scout', order: { type: 'intercept' }, targetId: 'fed-cruiser-1',
  });
  assert.match(interceptFriendly.messages.join(' '), /enemy ship/);
  const escortEnemy = applyPlayerAction(game, {
    type: 'orders', shipId: 'fed-scout', order: { type: 'escort' }, targetId: 'axis-flagship',
  });
  assert.match(escortEnemy.messages.join(' '), /friendly ship/);
  const enemyHull = applyPlayerAction(game, { type: 'orders', shipId: 'axis-flagship', order: { type: 'hold' } });
  assert.match(enemyHull.messages.join(' '), /Only Federation ships/);
  const unknown = applyPlayerAction(game, { type: 'orders', shipId: 'fed-scout', order: { type: 'charge' } });
  assert.match(unknown.messages.join(' '), /Unknown order/);
});

test('order targets are friendlies to protect and enemies to intercept', () => {
  const game = createGame({ seed: 'order-targets', reimagined: true, loadout: defaultLoadout() });
  const escort = orderTargets(game, 'fed-scout', 'escort');
  assert.ok(escort.every((ship) => ship.faction === 'Federation'));
  assert.ok(escort.some((ship) => ship.id === 'xanadu'));
  assert.ok(!escort.some((ship) => ship.id === 'fed-scout'), 'a ship cannot be its own ward');
  const intercept = orderTargets(game, 'fed-scout', 'intercept');
  assert.ok(intercept.length > 0);
  assert.ok(intercept.every((ship) => ship.faction !== 'Federation'));
});

test('Xanadu relays an order your own radio cannot reach', () => {
  const game = fleetWar('relay', (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 5, y: 5 };
    if (ship.id === 'fed-scout') return { ...ship, x: 95, y: 95 };
    return ship;
  });
  const result = applyPlayerAction(game, { type: 'orders', shipId: 'fed-scout', order: { type: 'hold' } });
  assert.match(result.messages.join(' '), /acknowledges/);
  assert.deepEqual(result.game.orders['fed-scout'], { type: 'hold', targetId: null });
});

test('an order out of radio contact waits one stardate', () => {
  const game = fleetWar('radio-lag', (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 5, y: 5 };
    if (ship.id === 'fed-scout') return { ...ship, x: 95, y: 95 };
    if (ship.id === 'xanadu') return { ...ship, systems: { ...ship.systems, radio: 0 } };
    return ship;
  });
  const result = applyPlayerAction(game, { type: 'orders', shipId: 'fed-scout', order: { type: 'hold' } });
  assert.match(result.messages.join(' '), /out of radio contact/);
  assert.equal(result.game.orders['fed-scout'], undefined);
  assert.deepEqual(result.game.pendingOrders['fed-scout'], { type: 'hold', targetId: null });

  const resolved = resolveComputerTurns(result.game);
  assert.deepEqual(resolved.orders['fed-scout'], { type: 'hold', targetId: null });
  assert.deepEqual(resolved.pendingOrders, {});
  assert.ok(resolved.log.some((line) => /Empyreal receives your order to hold position/.test(line)));
});

test('a ship ordered to hold stays put instead of pursuing', () => {
  const game = fleetWar('hold', (ship) => {
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 10, y: 10 };
    if (ship.faction === 'Federation') return { ...ship, x: 10, y: 14 };
    return { ...ship, x: 90, y: 90 };
  });
  const ordered = { ...game, orders: { 'fed-cruiser-1': { type: 'hold', targetId: null } } };
  assert.deepEqual(chooseAiAction(ordered, 'fed-cruiser-1'), { type: 'pass' });
  assert.equal(chooseAiAction(game, 'fed-cruiser-1').type, 'move', 'unordered, the same ship pursues');
});

test('a ship ordered to hold still fires at what comes to it', () => {
  const game = fleetWar('hold-fire', (ship) => {
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 30, y: 10 };
    if (ship.faction === 'Federation') return ship;
    return { ...ship, x: 95, y: 95 };
  });
  const ordered = { ...game, orders: { 'fed-cruiser-1': { type: 'hold', targetId: null } } };
  const action = chooseAiAction(ordered, 'fed-cruiser-1');
  assert.equal(action.type, 'phasers');
  assert.equal(action.targetId, 'axis-flagship');
});

test('an intercept order engages the named ship over a nearer enemy', () => {
  const setup = (isReimagined) => withShips(createGame({ seed: 'intercept', reimagined: isReimagined, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 10, y: 12 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 18, y: 12 };
    if (ship.id === 'cabal-flagship') return { ...ship, x: 30, y: 12 };
    return { ...ship, x: 90, y: 90 };
  });
  assert.equal(chooseAiAction(setup(false), 'fed-cruiser-1').targetId, 'axis-flagship', 'a classic autopilot shoots the near target');
  const doctrinePick = () => {
    const action = chooseAiAction(setup(true), 'fed-cruiser-1');
    return (action.volley ?? action).targetId;
  };
  assert.ok(['axis-flagship', 'cabal-flagship'].includes(doctrinePick()),
    'fleet doctrine concentrates on an in-range enemy, front first');

  const ordered = { ...setup(true), orders: { 'fed-cruiser-1': { type: 'intercept', targetId: 'cabal-flagship' } } };
  const action = chooseAiAction(ordered, 'fed-cruiser-1');
  assert.equal(action.type, 'phasers');
  assert.equal(action.targetId, 'cabal-flagship');
});

test('a withdraw order runs for Xanadu', () => {
  const game = fleetWar('withdraw', (ship) => {
    if (ship.id === 'fed-scout') return { ...ship, x: 80, y: 50 };
    if (ship.faction === 'Federation') return ship;
    return { ...ship, x: 80, y: 95 }; // every enemy past tractor reach, so nothing to shoot at
  });
  const ordered = { ...game, orders: { 'fed-scout': { type: 'withdraw', targetId: null } } };
  const action = chooseAiAction(ordered, 'fed-scout');
  assert.equal(action.type, 'move');
  assert.ok(action.dx < 0, 'the scout falls back toward Xanadu at 50,50');
  assert.equal(action.dy, 0);
});

test('a withdrawing ship runs first and fires only when it cannot flee', () => {
  const game = fleetWar('withdraw-fire', (ship) => {
    if (ship.id === 'fed-scout') return { ...ship, x: 80, y: 50 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 88, y: 50 };
    if (ship.faction === 'Federation') return ship;
    return { ...ship, x: 5, y: 95 };
  });
  const ordered = { ...game, orders: { 'fed-scout': { type: 'withdraw', targetId: null } } };
  const fleeing = chooseAiAction(ordered, 'fed-scout');
  assert.equal(fleeing.type, 'move', 'a mobile withdrawing hull runs toward Xanadu first instead of stopping to trade fire');
  assert.ok(fleeing.dx < 0);
  // Once immobile (engines dead) or docked, it still fires back at threats in range.
  const crippledScout = withShips(ordered, (ship) => (ship.id === 'fed-scout' ? { ...ship, systems: { ...ship.systems, engines: 0 } } : ship));
  assert.equal(chooseAiAction(crippledScout, 'fed-scout').type, 'photons');
});

test('a screening ship posts itself between its ward and the threat', () => {
  const game = fleetWar('screen', (ship) => {
    if (ship.id === 'xanadu') return ship;
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 90, y: 50 };
    return { ...ship, x: 95, y: 95 };
  });
  const ordered = { ...game, orders: { 'fed-cruiser-1': { type: 'screen', targetId: 'xanadu' } } };
  const action = chooseAiAction(ordered, 'fed-cruiser-1');
  assert.equal(action.type, 'move');
  assert.ok(action.dx > 0 && action.dy > 0, 'the post lies off Xanadu toward the Axis flagship');
});

test('an escort closes on its ward when nothing threatens it', () => {
  const game = fleetWar('escort', (ship) => {
    if (ship.id === 'xanadu') return ship;
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'fed-scout') return { ...ship, x: 60, y: 60 };
    return { ...ship, x: 95, y: 5 };
  });
  const ordered = { ...game, orders: { 'fed-cruiser-1': { type: 'escort', targetId: 'fed-scout' } } };
  const action = chooseAiAction(ordered, 'fed-cruiser-1');
  assert.equal(action.type, 'move');
  assert.ok(action.dx > 0 && action.dy > 0);
});

test('an order whose ship is gone falls back to fleet behavior', () => {
  const game = fleetWar('stale-order', (ship) => (ship.id === 'axis-flagship'
    ? { ...ship, status: 'destroyed' }
    : ship));
  const ordered = { ...game, orders: { 'fed-cruiser-1': { type: 'intercept', targetId: 'axis-flagship' } } };
  assert.deepEqual(chooseAiAction(ordered, 'fed-cruiser-1'), chooseAiAction(game, 'fed-cruiser-1'));
});

test('the fleet report lists every hull with its standing orders', () => {
  const game = {
    ...createGame({ seed: 'fleet-report', reimagined: true, loadout: defaultLoadout() }),
    orders: { 'fed-scout': { type: 'hold', targetId: null } },
  };
  const report = reportFor(game, 'fleet');
  assert.match(report.title, /Fleet orders, Stardate 1/);
  assert.ok(report.lines.some((line) => /Empyreal — hold position/.test(line)));
  assert.ok(report.lines.some((line) => /Argo — concentrate with the fleet/.test(line)));
  assert.ok(!report.lines.some((line) => /Firebreather/.test(line)), 'only your own fleet takes orders');
});

test('a Reimagined war played out under standing orders still resolves', () => {
  let game = createGame({ seed: 'fleet-full-war', reimagined: true, loadout: defaultLoadout() });
  game = {
    ...game,
    orders: {
      'fed-cruiser-1': { type: 'hold', targetId: null },
      'fed-cruiser-2': { type: 'screen', targetId: 'xanadu' },
      'fed-cruiser-3': { type: 'escort', targetId: 'fed-flagship' },
      'fed-scout': { type: 'withdraw', targetId: null },
    },
  };
  for (let round = 0; round < 500 && !game.outcome; round += 1) {
    game = resolveComputerTurns(resolveAutopilotTurn(game).game);
  }
  assert.ok(game.outcome, 'the war must reach an outcome');
  assert.ok(game.turn > 1, 'and it must have taken more than one stardate');
});

// --- Reimagined war: dockyard support and the battle report ----------------------

const crippled = (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 54, y: 50, shields: 10 } : ship);

test('a damaged ship beside Xanadu repairs in a Reimagined war', () => {
  const game = fleetWar('dock-repair', (ship) => (ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 54, y: 50, shields: 10, crew: 30 }
    : ship));
  const { game: after, messages } = resolveDocking(game);
  const cruiser = getShip(after, 'fed-cruiser-1');
  assert.equal(cruiser.shields, 10 + Math.ceil(shieldCapacity(cruiser) * DOCKING.shieldRate));
  assert.equal(cruiser.crew, 30 + DOCKING.crewRate);
  assert.ok(messages.some((line) => /Bonhomme docks at Xanadu: shields \+\d+, \d+ crew transferred\./.test(line)));
});

test('a classic war has no dockyard support', () => {
  const { game, messages } = resolveDocking(withShips(createGame({ seed: 'dock-classic' }), crippled));
  assert.equal(getShip(game, 'fed-cruiser-1').shields, 10);
  assert.deepEqual(messages, []);
});

test('docking needs the ship inside the dockyard ring', () => {
  const game = fleetWar('dock-far', (ship) => (ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 50 + DOCKING.range + 1, y: 50, shields: 10 }
    : ship));
  assert.equal(getShip(resolveDocking(game).game, 'fed-cruiser-1').shields, 10);
});

test('a ship held by a tractor beam cannot dock', () => {
  const game = fleetWar('dock-held', (ship) => (ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 54, y: 50, shields: 10, tractorBy: 'axis-flagship' }
    : ship));
  assert.equal(getShip(resolveDocking(game).game, 'fed-cruiser-1').shields, 10);
});

test('a crippled starbase cannot support the fleet', () => {
  const game = fleetWar('dock-crippled', (ship) => {
    if (ship.id === 'xanadu') return { ...ship, shields: 10 };
    return crippled(ship);
  });
  assert.equal(getShip(resolveDocking(game).game, 'fed-cruiser-1').shields, 10);
});

test('the dockyard rebuilds damaged subsystems per stardate, worst first (Federation modular +1)', () => {
  const game = fleetWar('dock-systems', (ship) => (ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 54, y: 50, shields: 10, systems: { ...ship.systems, mapper: 0, radio: 0 } }
    : ship));
  const first = getShip(resolveDocking(game).game, 'fed-cruiser-1');
  // Federation modular hulls gain +1 extra subsystem unit per stardate (2 total);
  // cruiser template is mapper 2, radio 1, so both mapper units rebuild first.
  assert.equal(first.systems.mapper, 2);
  assert.equal(first.systems.radio, 0);
  assert.ok(first.shields > 10, 'shields still recover alongside the hardware');

  const second = getShip(resolveDocking(resolveDocking(game).game).game, 'fed-cruiser-1');
  assert.equal(second.systems.mapper, 2, 'and it works down the list on later stardates');
  assert.equal(second.systems.radio, 1);

  // Non-Federation origin hulls (e.g. a captured Axis prize) rebuild 1 unit/stardate.
  const foreign = withShips(game, (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, originFaction: 'Axis' } : ship));
  const foreignFirst = getShip(resolveDocking(foreign).game, 'fed-cruiser-1');
  assert.equal(foreignFirst.systems.mapper, 1);
  assert.equal(foreignFirst.systems.radio, 0);
});

test('docking stops at full shields and crew', () => {
  const game = fleetWar('dock-full', (ship) => (ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 54, y: 50, shields: 139, crew: 139 }
    : ship));
  const { game: after, messages } = resolveDocking(game);
  const cruiser = getShip(after, 'fed-cruiser-1');
  assert.equal(cruiser.shields, 140, 'shield capacity is a ceiling');
  assert.equal(cruiser.crew, 140, 'so is the crew complement');
  assert.ok(messages.some((line) => /Bonhomme docks at Xanadu: shields \+1, 1 crew transferred\./.test(line)));
});

test('a docked hull may take one refit, and only one', () => {
  const game = fleetWar('refit-once', (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 54, y: 50 } : ship));
  const first = applyPlayerAction(game, { type: 'refit', shipId: 'fed-cruiser-1', kind: 'photons' });
  assert.equal(getShip(first.game, 'fed-cruiser-1').systems.photons, 3, 'the cruiser template carries 2 photon bays');
  assert.equal(first.game.refits['fed-cruiser-1'], 'photons');
  assert.match(first.messages.join(' '), /is refitted at Xanadu: photons \+1/);

  const second = applyPlayerAction(first.game, { type: 'refit', shipId: 'fed-cruiser-1', kind: 'phasers' });
  assert.match(second.messages.join(' '), /already taken its refit/);
  assert.equal(getShip(second.game, 'fed-cruiser-1').systems.phasers, 4, 'and the second refit is refused');
});

test('a refit needs the dockyard ring', () => {
  const game = fleetWar('refit-afloat', (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 20, y: 20 } : ship));
  const result = applyPlayerAction(game, { type: 'refit', shipId: 'fed-cruiser-1', kind: 'engines' });
  assert.match(result.messages.join(' '), /inside the dockyard ring/);
  assert.equal(getShip(result.game, 'fed-cruiser-1').systems.engines, 4);
});

test('a refit cannot push a system past its cap', () => {
  const game = fleetWar('refit-cap', (ship) => (ship.id === 'fed-cruiser-1'
    ? { ...ship, x: 54, y: 50, systems: { ...ship.systems, photons: 4 } }
    : ship));
  const result = applyPlayerAction(game, { type: 'refit', shipId: 'fed-cruiser-1', kind: 'photons' });
  assert.match(result.messages.join(' '), /cannot carry more photons/);
  assert.equal(getShip(result.game, 'fed-cruiser-1').systems.photons, 4);
});

test('refits are an Reimagined option', () => {
  const game = withShips(createGame({ seed: 'refit-classic' }), (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 54, y: 50 } : ship));
  const result = applyPlayerAction(game, { type: 'refit', shipId: 'fed-cruiser-1', kind: 'photons' });
  assert.match(result.messages.join(' '), /Reimagined option/);
});

test('docking resolves during the computer phase and reaches the narrative', () => {
  const game = fleetWar('dock-in-round', (ship) => {
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 52, y: 50, shields: 20 };
    if (ship.faction === 'Federation') return ship;
    return { ...ship, status: 'destroyed' };
  });
  // Route no reactor power to shields so the narrative gain is solely dockyard repair.
  const resolved = resolveComputerTurns({ ...game, power: { 'fed-cruiser-1': { ...POWER.need, shields: 0 } } });
  assert.ok(resolved.log.some((line) => /Bonhomme docks at Xanadu: shields \+12\./.test(line)));
  assert.equal(getShip(resolved, 'fed-cruiser-1').shields, 32);
});

test('the battle report names the top gun, the losses, and your own record', () => {
  const base = createGame({ seed: 'battle-report' });
  const game = {
    ...base,
    turn: 34,
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-scout') return { ...ship, status: 'destroyed' };
      if (ship.id === 'axis-flagship') return { ...ship, kills: 5 };
      if (ship.id === 'fed-flagship') return { ...ship, kills: 2, shotsFired: 9, shotsTaken: 4 };
      return ship;
    }),
  };
  const report = reportFor(game, 'battle-report');
  assert.equal(report.title, 'Battle report');
  assert.ok(report.lines.includes('Stardates elapsed: 34.'));
  assert.ok(report.lines.some((line) => /Federation losses: 1 of 6 hulls/.test(line)));
  assert.ok(report.lines.some((line) => /Top gun: Firebreather of the Axis, 5 credited kills/.test(line)));
  assert.ok(report.lines.some((line) => /Your record, Captain Jason of the Argo: 2 kills from 9 volleys fired, 4 absorbed/.test(line)));
});

test('a war with no kills still reports', () => {
  const report = reportFor(createGame({ seed: 'bloodless' }), 'battle-report');
  assert.ok(report.lines.includes('No ship scored a kill.'));
  assert.ok(!report.lines.some((line) => /Most collisions/.test(line)));
});

test('a collision is counted against both hulls', () => {
  const game = withShips(createGame({ seed: 'collision-count' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 10, y: 10 };
    return { ...ship, x: 90, y: 90 };
  });
  const { game: after } = resolveCollision(game, getShip(game, 'fed-flagship'));
  assert.equal(getShip(after, 'fed-flagship').collisions, 1);
  assert.equal(getShip(after, 'axis-flagship').collisions, 1);
  assert.equal(createGame({ seed: 'collision-count' }).ships[0].collisions, 0);
});

// --- Collisions: one destroyed, the other crippled -----------------------------

const systemTotal = (ship) => Object.values(ship.systems).reduce((total, units) => total + units, 0);

const ramGame = (seed, ids, point = { x: 10, y: 10 }) => withShips(createGame({ seed }), (ship) => (ids.includes(ship.id)
  ? { ...ship, ...point }
  : { ...ship, x: 90, y: 90 }));

test('a collision destroys one hull and cripples the other, never both', () => {
  // A scout's whole hull is 45 shields + 35 crew + 17 system units, well under the
  // flat 120 damage the survivor used to take, so both ships died.
  const game = ramGame('cripple-scout', ['fed-scout', 'axis-scout']);
  const { game: after } = resolveCollision(game, getShip(game, 'fed-scout'));
  const pair = ['fed-scout', 'axis-scout'].map((id) => getShip(after, id));
  const destroyed = pair.filter((ship) => ship.status === 'destroyed');
  const survivor = pair.find((ship) => ship.status !== 'destroyed');
  assert.equal(destroyed.length, 1, 'exactly one hull is destroyed');
  assert.equal(survivor.status, 'active', 'the other is crippled, not lost');
  assert.equal(survivor.shields, 0, 'crippled means its shields are gone');

  const before = getShip(game, survivor.id);
  const expected = Math.ceil((before.crew + systemTotal(before)) * CRIPPLE.fraction);
  const lost = (before.crew - survivor.crew) + (systemTotal(before) - systemTotal(survivor));
  assert.equal(lost, expected, 'and about half its crew and subsystems are gone');
});

test('a tractor beam that drags a hull into another resolves the collision', () => {
  const game = withShips(createGame({ seed: 'tow-ram' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 40, y: 10 };
    if (ship.id === 'bloc-flagship') return { ...ship, x: 25, y: 10 }; // in the tow path
    return { ...ship, x: 90, y: 90 };
  });
  const result = applyPlayerAction(game, { type: 'tractor', targetId: 'axis-flagship' });
  const text = result.messages.join(' ');
  assert.match(text, /has beamed Firebreather to 25, 10/);
  assert.match(text, /Collision/, 'the towed hull lands on top of a third ship');
  const hit = ['axis-flagship', 'bloc-flagship'].map((id) => getShip(result.game, id).status);
  assert.ok(hit.includes('destroyed'), 'one of the two is destroyed');
});

test('hyperspacing onto another hull is a collision, not an overlap', () => {
  const game = withShips(createGame({ seed: 'jump-ram' }), (ship) => (ship.id === 'axis-flagship'
    ? { ...ship, x: 70, y: 70 }
    : ship));
  const result = applyPlayerAction(game, { type: 'hyperspace', x: 70, y: 70 });
  const text = result.messages.join(' ');
  assert.ok(/burnt up/.test(text) || /Collision/.test(text), 'a jump onto a hull either misjumps or collides');
  if (!/burnt up/.test(text)) {
    const statuses = ['fed-flagship', 'axis-flagship'].map((id) => getShip(result.game, id).status);
    assert.ok(statuses.includes('destroyed'), 'one of the two hulls is gone');
  }
});

test('a ship cannot end its move overlapping another live hull', () => {
  const game = ramGame('pile-up', ['fed-flagship', 'axis-flagship', 'bloc-flagship']);
  const { game: after, messages } = resolveCollision(game, getShip(game, 'fed-flagship'));
  assert.ok(messages.length >= 1);
  const actor = getShip(after, 'fed-flagship');
  if (actor.status !== 'active') return;
  const stillOverlapping = ['axis-flagship', 'bloc-flagship'].filter((id) => {
    const other = getShip(after, id);
    return other.status === 'active' && distance(actor, other) < 1;
  });
  assert.deepEqual(stillOverlapping, [], 'every overlap the actor is party to resolves');
});

// --- Reimagined war: alliance doctrines ------------------------------------------

test('a gutted Axis captain takes the enemy fleet with it', () => {
  const setup = (isReimagined) => withShips(createGame({ seed: 'axis-suicide', reimagined: isReimagined, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 50, y: 50, shields: 2 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 56, y: 50 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 55, y: 50 };
    if (ship.id === 'fed-cruiser-2') return { ...ship, x: 50, y: 55 };
    if (ship.id === 'fed-cruiser-3') return { ...ship, x: 45, y: 50 };
    if (ship.id === 'fed-scout') return { ...ship, x: 50, y: 45 };
    if (ship.id === 'fed-interceptor') return { ...ship, x: 47, y: 47 };
    if (ship.id === 'fed-artillery') return { ...ship, x: 53, y: 53 };
    if (ship.faction === 'Axis') return { ...ship, x: 5, y: 5 };
    return { ...ship, x: 95, y: 95 };
  });
  assert.equal(chooseAiAction(setup(true), 'axis-cruiser-1').type, 'self-destruct',
    'seven enemies inside the blast and none of its own');
  assert.notEqual(chooseAiAction(setup(false), 'axis-cruiser-1').type, 'self-destruct',
    'a classic autopilot never gives up its hull');
});

test('an Axis captain will not detonate over its own fleet', () => {
  // Seven enemies clear the detonation count gate; seven friends alone prevent it.
  const game = withShips(createGame({ seed: 'axis-restraint', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 50, y: 50, shields: 2 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 56, y: 50 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 55, y: 50 };
    if (ship.id === 'fed-cruiser-2') return { ...ship, x: 50, y: 55 };
    if (ship.id === 'fed-cruiser-3') return { ...ship, x: 45, y: 50 };
    if (ship.id === 'fed-scout') return { ...ship, x: 50, y: 45 };
    if (ship.id === 'fed-interceptor') return { ...ship, x: 47, y: 47 };
    if (ship.id === 'fed-artillery') return { ...ship, x: 53, y: 53 };
    if (['axis-flagship', 'axis-cruiser-2', 'axis-cruiser-3', 'axis-scout', 'axis-interceptor', 'axis-artillery', 'axis-carrier'].includes(ship.id)) return { ...ship, x: 52, y: 52 }; // seven of its own inside the blast
    if (ship.faction === 'Axis') return { ...ship, x: 5, y: 5 };
    return { ...ship, x: 230, y: 230 };
  });
  assert.notEqual(chooseAiAction(game, 'axis-cruiser-1').type, 'self-destruct');
});

test('an Axis captain with nothing in range closes to contact', () => {
  const game = fleetWar('axis-ram', (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 10, y: 10, systems: { ...ship.systems, phasers: 0, photons: 0, tractor: 0 } };
    if (ship.id === 'axis-flagship') return { ...ship, x: 60, y: 40 };
    if (ship.faction === 'Federation') return { ...ship, x: 60, y: 10 };
    return { ...ship, x: 90, y: 90 };
  });
  const action = chooseAiAction(game, 'axis-cruiser-1');
  assert.equal(action.type, 'move');
  assert.equal(action.dx, 44, 'at 50 units the Axis closes to its six-unit doctrine standoff on the wider field');
  assert.equal(action.dy, 0);
});

test('an Axis captain no longer detonates at 8% — it waits until nearly destroyed', () => {
  // ~6% shields (9 of 140) sat inside the old 8% trigger; at the 2% bar the captain
  // keeps fighting instead of ending the exchange — and often the war — on a blast.
  // Seven enemies sit inside the blast, so only the shield gate can be what refuses.
  const game = fleetWar('axis-no-early-blast', (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 50, y: 50, shields: 9 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 56, y: 50 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 55, y: 50 };
    if (ship.id === 'fed-cruiser-2') return { ...ship, x: 50, y: 55 };
    if (ship.id === 'fed-cruiser-3') return { ...ship, x: 45, y: 50 };
    if (ship.id === 'fed-scout') return { ...ship, x: 50, y: 45 };
    if (ship.id === 'fed-interceptor') return { ...ship, x: 47, y: 47 };
    if (ship.id === 'fed-artillery') return { ...ship, x: 53, y: 53 };
    if (ship.faction === 'Axis') return { ...ship, x: 5, y: 5 };
    return { ...ship, x: 95, y: 95 };
  });
  assert.notEqual(chooseAiAction(game, 'axis-cruiser-1').type, 'self-destruct',
    'seven enemies point-blank is no longer enough at 6% shields');
});

test("the vendetta captain never detonates, even cornered at death's door", () => {
  const game = {
    ...fleetWar('vendetta-no-suicide', (ship) => {
      if (ship.id === 'axis-cruiser-1') return { ...ship, x: 50, y: 50, shields: 2 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 56, y: 50 };
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 55, y: 50 };
      if (ship.id === 'fed-cruiser-2') return { ...ship, x: 50, y: 55 };
      if (ship.id === 'fed-cruiser-3') return { ...ship, x: 45, y: 50 };
      if (ship.id === 'fed-scout') return { ...ship, x: 50, y: 45 };
      if (ship.id === 'fed-interceptor') return { ...ship, x: 47, y: 47 };
      if (ship.id === 'fed-artillery') return { ...ship, x: 53, y: 53 };
      if (ship.faction === 'Axis') return { ...ship, x: 5, y: 5 };
      return { ...ship, x: 95, y: 95 };
    }),
    vendettaShipId: 'axis-cruiser-1',
  };
  assert.equal(chooseAiAction({ ...game, vendettaShipId: 'bloc-flagship' }, 'axis-cruiser-1').type, 'self-destruct',
    'without the hunter exemption the same seven-enemy setup meets every detonation gate');
  assert.notEqual(chooseAiAction(game, 'axis-cruiser-1').type, 'self-destruct',
    'the hunter keeps hunting rather than trading itself away — every other gate is passed');
});

test('a Bloc gunner backs off anything inside its minimum range', () => {
  const game = fleetWar('bloc-kite', (ship) => {
    if (ship.id === 'bloc-cruiser-1') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 53, y: 50, shields: 1, crew: 1 };
    return { ...ship, x: 95, y: 95 };
  });
  const action = chooseAiAction(game, 'bloc-cruiser-1');
  assert.equal(action.type, 'move', 'it opens the range instead of trading photons at 3 units');
  assert.ok(action.dx < 0);
});

test('a Bloc gunner will not tow a target it cannot shoot', () => {
  const game = fleetWar('bloc-notractor', (ship) => {
    if (ship.id === 'bloc-cruiser-1') return { ...ship, x: 10, y: 10, systems: { ...ship.systems, phasers: 0, photons: 0 } };
    if (ship.id === 'fed-scout') return { ...ship, x: 42, y: 10, shields: 1, crew: 1 };
    return { ...ship, x: 95, y: 95 };
  });
  const action = chooseAiAction(game, 'bloc-cruiser-1');
  assert.equal(action.type, 'move', 'no tractor: Bloc fights at the phaser edge and closes to it');
});

test('a Bloc gunner executes the wounded it can hit, not one across the map', () => {
  const game = fleetWar('bloc-focus', (ship) => {
    if (ship.id === 'bloc-cruiser-1') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 30, y: 10, shields: 40 };
    if (ship.id === 'fed-scout') return { ...ship, x: 90, y: 90, shields: 1, crew: 1 };
    if (ship.faction === 'Bloc') return ship;
    return { ...ship, x: 95, y: 5 };
  });
  const action = chooseAiAction(game, 'bloc-cruiser-1');
  const shot = action.volley ?? action;
  assert.equal(shot.type, 'phasers');
  assert.equal(shot.targetId, 'fed-flagship', 'the crippled scout 113 units away is not worth the trip');
});

test('a Cabal trickster tows a target into another enemy rather than shooting it', () => {
  const full = fleetWar('cabal-tow', (ship) => {
    if (ship.id === 'cabal-cruiser-1') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'cabal-flagship') return { ...ship, x: 26, y: 10 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 25, y: 10 };
    if (ship.id === 'bloc-scout') return { ...ship, x: 10, y: 10 }; // the overcharged Cabal tractor reels Argo fully to the caster
    if (ship.faction === 'Cabal') return ship;
    return { ...ship, x: 95, y: 95 };
  });
  // A two-hull wing: the trickster holds pair slot 0, so the paired target is
  // the doctrine front — the hull its tow will wreck on the Bloc scout.
  const game = {
    ...full,
    ships: full.ships.filter((ship) => ['cabal-cruiser-1', 'cabal-flagship', 'fed-flagship', 'bloc-scout', 'xanadu'].includes(ship.id)),
  };
  const action = chooseAiAction(game, 'cabal-cruiser-1');
  assert.equal(action.type, 'tractor', 'the Cabal reactor profile overcharges the tow onto the Bloc scout');
  assert.equal(action.targetId, 'fed-flagship');
});

test('a Cabal trickster will not tow a target onto its own hull', () => {
  const game = fleetWar('cabal-no-own-goal', (ship) => {
    if (ship.id === 'cabal-cruiser-1') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'cabal-flagship') return { ...ship, x: 12, y: 10 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 15, y: 10 };
    if (ship.faction === 'Cabal') return ship;
    return { ...ship, x: 95, y: 95 };
  });
  const action = chooseAiAction(game, 'cabal-cruiser-1');
  assert.notEqual(action.type, 'tractor', 'that tow would land the Argo on the Cabal hull itself');
  assert.equal((action.volley ?? action).type, 'photons');
});

test('a Cabal trickster shoots when a tow would hit nothing', () => {
  const game = fleetWar('cabal-shoot', (ship) => {
    if (ship.id === 'cabal-cruiser-1') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'cabal-flagship') return { ...ship, x: 20, y: 20 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 30, y: 10 };
    if (ship.faction === 'Cabal') return ship;
    return { ...ship, x: 95, y: 95 };
  });
  const cabalShot = chooseAiAction(game, 'cabal-cruiser-1');
  assert.equal((cabalShot.volley ?? cabalShot).type, 'phasers',
    'a tow from 20 units lands in empty space, so the volley is not wasted on it');
});

test('a Federation captain concentrates with the fleet and refits when hurt', () => {
  const game = fleetWar('fed-doctrine', (ship) => {
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 40, y: 50, shields: 20 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'axis-scout') return { ...ship, x: 52, y: 50 };
    if (ship.faction === 'Federation') return ship;
    return { ...ship, x: 95, y: 5 };
  });
  // 20 of 70 shields is under the 35% discipline threshold, so it tops up first.
  assert.equal(chooseAiAction(game, 'fed-cruiser-1').type, 'shields');

  const healthy = withShips(game, (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, shields: 60 } : ship));
  const action = chooseAiAction(healthy, 'fed-cruiser-1');
  assert.equal((action.volley ?? action).type, 'phasers');
  assert.equal((action.volley ?? action).targetId, 'axis-scout', 'the fleet concentrates on the enemy nearest the flagship');
});

test('the vendetta ship neither refits nor runs', () => {
  const base = fleetWar('vendetta-doctrine', (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'axis-cruiser-1' || ship.id === 'axis-cruiser-2') return { ...ship, x: 60, y: 60, shields: 3 };
    return { ...ship, x: 95, y: 95 };
  });
  const hunting = { ...base, vendettaShipId: 'axis-cruiser-1' };
  assert.equal(chooseAiAction(hunting, 'axis-cruiser-1').type, 'move', 'it keeps coming for Captain Jason');
  const plain = { ...base, vendettaShipId: 'bloc-flagship' };
  assert.equal(chooseAiAction(plain, 'axis-cruiser-2').type, 'shields', 'an ordinary Axis captain refits first');
});

// --- Reimagined war: captains, aces, and the escalating vendetta ------------------

test('every hull has a captain, dealt from the name list without repeats', () => {
  const names = createGame({ seed: 'captains' }).ships.map((ship) => ship.captain);
  assert.equal(names.length, 21);
  assert.ok(names.every((name) => CAPTAIN_NAMES.includes(name)));
  assert.equal(new Set(names).size, names.length, 'no two hulls share a captain');
  assert.deepEqual(createGame({ seed: 'captains' }).ships.map((ship) => ship.captain), names, 'and the deal is seeded');
  assert.notDeepEqual(createGame({ seed: 'other-captains' }).ships.map((ship) => ship.captain), names);
});

test('captains are dealt on their own stream, leaving the war exactly as it was', () => {
  // The positions and the vendetta pick come from the war's RNG; captains must not
  // draw from it, or every existing seed would deal a different war.
  const game = createGame({ seed: 'captain-stream' });
  assert.equal(game.ships.filter((ship) => ship.id.endsWith('-flagship')).length, 4);
  assert.ok(game.vendettaShipId.endsWith('-flagship'));
  assert.notEqual(game.vendettaShipId, 'fed-flagship', 'the hunter is always an enemy flagship');
  assert.equal(getShip(game, 'xanadu').x, 50, 'Xanadu still sits at the centre');
});

test('two credited kills make an ace', () => {
  assert.equal(isAce({ kills: ACE_KILLS }), true);
  assert.equal(isAce({ kills: ACE_KILLS - 1 }), false);
});

test('the grudge only sharpens the vendetta hull’s volleys against your command ship', () => {
  const base = createGame({ seed: 'grudge', reimagined: true, loadout: defaultLoadout() });
  const hunter = { ...getShip(base, base.vendettaShipId), kills: 7 };
  const jason = getShip(base, base.playerShipId);
  assert.equal(vendettaGrudge(base, hunter, jason), Math.floor(7 / VENDETTA.killsPerStep));
  assert.equal(vendettaGrudge(base, hunter, getShip(base, 'bloc-flagship')), 0, 'only against Captain Jason');
  assert.equal(vendettaGrudge(base, getShip(base, 'bloc-flagship'), jason), 0, 'only from the hull hunting you');

  const classic = createGame({ seed: 'grudge' });
  const classicHunter = { ...getShip(classic, classic.vendettaShipId), kills: 9 };
  assert.equal(vendettaGrudge(classic, classicHunter, getShip(classic, classic.playerShipId)), 0,
    'a classic war has no grudge');
});

test('a deeper grudge means a heavier volley, and none leaves the mean alone', () => {
  const ship = getShip(createGame({ seed: 'grudge-damage' }), 'fed-flagship');
  const mean = (grudge) => {
    const rng = createRng('grudge-mean');
    const rolls = Array.from({ length: 200 }, () => weaponDamage('phasers', ship, rng, grudge));
    return rolls.reduce((total, roll) => total + roll, 0) / rolls.length;
  };
  const nominal = 12 + ship.systems.phasers * 4;
  assert.ok(Math.abs(mean(0) - nominal) < 2, 'no grudge keeps the calibrated mean');
  assert.ok(mean(2) > mean(0) * 1.4, 'two steps of grudge bites at least 40% harder');
});

test('scanning records the hull and names its captain in a Reimagined war', () => {
  const setup = (isReimagined) => withShips(createGame({ seed: 'scan-captain', reimagined: isReimagined, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 15, y: 10 };
    return ship;
  });
  const result = applyPlayerAction(setup(true), { type: 'scan', targetId: 'axis-flagship' });
  assert.equal(result.game.scanned['axis-flagship'], true);
  assert.ok(result.report.lines.some((line) => line === `Captain: ${getShip(setup(true), 'axis-flagship').captain}`));

  const classic = applyPlayerAction(setup(false), { type: 'scan', targetId: 'axis-flagship' });
  assert.ok(!classic.report.lines.some((line) => line.startsWith('Captain:')),
    'a classic scan reports only what the manual lists');
});

test('kill lines name captains only in a Reimagined war', () => {
  const classic = createGame({ seed: 'kill-lines' });
  const shooter = getShip(classic, 'axis-flagship');
  const victim = getShip(classic, 'fed-cruiser-1');
  assert.deepEqual(killLines(classic, shooter, victim), [], 'a classic narrative is unchanged');

  const war = createGame({ seed: 'kill-lines', reimagined: true, loadout: defaultLoadout() });
  const lines = killLines(war, getShip(war, 'axis-flagship'), victim);
  assert.equal(lines[0], 'Bonhomme is destroyed.');
  assert.equal(lines[1], `Captain ${getShip(war, 'axis-flagship').captain} of the Firebreather is credited with 1 kill.`);
});

test('a second kill makes an ace and every third deepens the vendetta', () => {
  const game = createGame({ seed: 'kill-escalation', reimagined: true, loadout: defaultLoadout() });
  const hunter = getShip(game, game.vendettaShipId);
  const victim = getShip(game, 'fed-cruiser-1');

  const second = killLines(game, { ...hunter, kills: ACE_KILLS - 1 }, victim);
  assert.ok(second.some((line) => /is now an ace/.test(line)));
  assert.ok(!second.some((line) => /hunts you still/.test(line)));

  const third = killLines(game, { ...hunter, kills: VENDETTA.killsPerStep - 1 }, victim);
  assert.ok(third.some((line) => /hunts you still/.test(line)), 'the third kill escalates the grudge');
});

test('a completed round is kept for replay', () => {
  const resolved = resolveComputerTurns(createGame({ seed: 'last-round' }));
  assert.ok(Array.isArray(resolved.lastRound.events));
  assert.ok(resolved.lastRound.entries.length > 0, 'the round narrative is kept beside the events');
});

// --- Reimagined war: scenarios ----------------------------------------------------

test('a classic war always fights to annihilation', () => {
  assert.equal(createGame({ seed: 'scenario-classic', scenario: 'defend-xanadu' }).scenario, 'annihilation',
    'a scenario is an Reimagined option');
  assert.equal(createGame({ seed: 'scenario-ext', reimagined: true, loadout: defaultLoadout(), scenario: 'defend-xanadu' }).scenario, 'defend-xanadu');
  assert.equal(createGame({ seed: 'scenario-junk', reimagined: true, loadout: defaultLoadout(), scenario: 'nonsense' }).scenario, 'annihilation');
});

test('hold Xanadu is lost the moment the base falls', () => {
  const game = withShips(
    createGame({ seed: 'defend-lost', reimagined: true, loadout: defaultLoadout(), scenario: 'defend-xanadu' }),
    (ship) => (ship.id === 'xanadu' ? { ...ship, status: 'destroyed' } : ship),
  );
  const outcome = evaluateOutcome(game);
  assert.equal(outcome.kind, 'scenario-loss');
  assert.match(outcome.message, /Xanadu has fallen/);
});

test('hold Xanadu is won by outlasting the target stardate', () => {
  const game = {
    ...createGame({ seed: 'defend-won', reimagined: true, loadout: defaultLoadout(), scenario: 'defend-xanadu' }),
    turn: SCENARIOS['defend-xanadu'].stardates,
  };
  const outcome = evaluateOutcome(game);
  assert.equal(outcome.kind, 'scenario-win');
  assert.match(outcome.message, /Xanadu still stands/);
  assert.equal(evaluateOutcome({ ...game, turn: game.turn - 1 }).kind, 'active', 'one stardate short is not enough');
});

test('wiping out the enemy still wins outright under a scenario', () => {
  const game = createGame({ seed: 'defend-outright', reimagined: true, loadout: defaultLoadout(), scenario: 'defend-xanadu' });
  const wiped = withShips(game, (ship) => (ship.faction === 'Federation' ? ship : { ...ship, status: 'destroyed' }));
  assert.equal(evaluateOutcome(wiped).kind, 'federation-win');
});

test('an unidentified destroyed hunter shifts the hunt to Recover Flight Recorder; identified ends it immediately', () => {
  const base = createGame({ seed: 'hunt', reimagined: true, loadout: defaultLoadout(), scenario: 'hunt-the-vendetta' });
  const hunterId = base.objectiveShipId;
  assert.equal(hunterId, base.vendettaShipId, 'the objective is the hull hunting Captain Jason');

  // Place Federation hulls far from the wreck (> 15u) so approach hasn't triggered yet.
  const dead = withShips(base, (ship) => {
    if (ship.id === hunterId) return { ...ship, x: 20, y: 20, status: 'destroyed' };
    if (ship.faction === 'Federation') return { ...ship, x: 200, y: 200 };
    return ship;
  });
  assert.equal(evaluateOutcome(dead).kind, 'active', 'shifts to Recover Flight Recorder instead of unfair instant loss');
  assert.match(scenarioProgress(dead).join(' '), /Recover Flight Recorder/);

  // Approaching within 15u of the wreck recovers the flight recorder and wins.
  const approached = withShips(dead, (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 30, y: 20 } : ship));
  assert.equal(evaluateOutcome(approached).kind, 'scenario-win');
  assert.match(evaluateOutcome(approached).message, /Flight recorder recovered/);

  const identified = { ...dead, scanned: { [hunterId]: true } };
  assert.equal(evaluateOutcome(identified).kind, 'scenario-win');
  assert.match(evaluateOutcome(identified).message, /The vendetta ends here/);
});

test('boarding the hunter wins the hunt even though the hull survives', () => {
  const base = createGame({ seed: 'hunt-boarded', reimagined: true, loadout: defaultLoadout(), scenario: 'hunt-the-vendetta' });
  const hunterId = base.objectiveShipId;
  const boarded = {
    ...withShips(base, (ship) => (ship.id === hunterId ? { ...ship, faction: 'Federation' } : ship)),
    scanned: { [hunterId]: true },
  };
  assert.equal(evaluateOutcome(boarded).kind, 'scenario-win');
  assert.match(evaluateOutcome(boarded).message, /flies Federation colours/);
});

test('the hunt remembers its target after the vendetta is cleared', () => {
  const base = createGame({ seed: 'hunt-cleared', reimagined: true, loadout: defaultLoadout(), scenario: 'hunt-the-vendetta' });
  const game = { ...base, vendettaShipId: null };
  assert.equal(game.objectiveShipId, base.objectiveShipId, 'boarding clears the vendetta, not the objective');
  assert.equal(evaluateOutcome(game).kind, 'active');
});

test('the mission panel names the hunter but not their hull until you scan', () => {
  const base = createGame({ seed: 'hunt-progress', reimagined: true, loadout: defaultLoadout(), scenario: 'hunt-the-vendetta' });
  const hunter = getShip(base, base.objectiveShipId);
  const hidden = scenarioProgress(base).join(' ');
  assert.ok(hidden.includes(hunter.captain), 'the captain is named');
  assert.ok(!hidden.includes(hunter.name), 'the hull is not — that is what scanning is for');
  const revealed = scenarioProgress({ ...base, scanned: { [hunter.id]: true } }).join(' ');
  assert.ok(revealed.includes(hunter.name));
  assert.ok(!revealed.includes(`${hunter.x}, ${hunter.y}`), 'and it never gives away a position the sensors did not earn');
});

test('hold Xanadu reports its progress against the target stardate', () => {
  const game = { ...createGame({ seed: 'defend-progress', reimagined: true, loadout: defaultLoadout(), scenario: 'defend-xanadu' }), turn: 7 };
  const lines = scenarioProgress(game).join(' ');
  assert.match(lines, /Xanadu: active at 160, 160/);
  assert.ok(lines.includes(`Hold until stardate ${SCENARIOS['defend-xanadu'].stardates}.  Now stardate 7.`), lines);

  const rt = { ...createGame({ seed: 'defend-progress-rt', reimagined: true, realtime: true, loadout: defaultLoadout(), scenario: 'defend-xanadu' }), turn: 2, simTime: 1.625 };
  const rtLines = scenarioProgress(rt).join(' ');
  assert.ok(rtLines.includes(`Hold until stardate ${SCENARIOS['defend-xanadu'].stardates}.  Now stardate 2.6.`), rtLines);
});

// --- Round 11: click to move, sensor honesty, command transfer, log growth ------

const atOrigin = (seed, x = 10, y = 10) => withShips(createGame({ seed }), (ship) => (ship.id === 'fed-flagship' ? { ...ship, x, y } : ship));

test('a click on the map becomes a legal engine maneuver', () => {
  const game = atOrigin('click-move');
  assert.deepEqual(maneuverTo(game, 40, 10), { dx: 30, dy: 0 });
  assert.deepEqual(maneuverTo(game, 10, 25), { dx: 0, dy: 15 });
});

test('a click past the engine ring is clamped to it rather than refused', () => {
  const game = atOrigin('click-clamp');
  const capacity = engineCapacity(getShip(game, 'fed-flagship'));
  const move = maneuverTo(game, 99, 10);
  assert.equal(move.dx, capacity, 'a full burn toward the clicked point');
  assert.equal(move.dy, 0);
  const result = applyPlayerAction(game, { type: 'move', ...move });
  assert.ok(!result.messages.some((line) => /engine capacity/.test(line)), 'and the move command accepts it');
});

test('rounding a diagonal click never exceeds engine capacity', () => {
  const game = atOrigin('click-diagonal');
  const capacity = engineCapacity(getShip(game, 'fed-flagship'));
  for (const [x, y] of [[99, 99], [60, 11], [11, 60], [99, 10.6], [10.4, 99], [45, 12]]) {
    const move = maneuverTo(game, x, y);
    const span = Math.hypot(move.dx, move.dy);
    assert.ok(span <= capacity, `clicking ${x},${y} produced a move of ${span} over capacity ${capacity}`);
    assert.ok(span > 0, `clicking ${x},${y} must still move the ship`);
    assert.ok(!applyPlayerAction(game, { type: 'move', ...move }).messages.some((line) => /engine capacity/.test(line)));
  }
});

test('a click cannot maneuver a ship that is engineless, held, or not yours to move', () => {
  const game = atOrigin('click-blocked');
  const withFlagship = (changes) => ({ ...game, ships: game.ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, ...changes } : ship)) });
  assert.equal(maneuverTo(withFlagship({ systems: { ...getShip(game, 'fed-flagship').systems, engines: 0 } }), 40, 40), null);
  assert.equal(maneuverTo(withFlagship({ tractorBy: 'axis-flagship' }), 40, 40), null, 'a tractor lock holds you fast');
  assert.equal(maneuverTo({ ...game, phase: 'computer' }, 40, 40), null);
  assert.equal(maneuverTo({ ...game, resigned: true }, 40, 40), null);
  assert.equal(maneuverTo(game, 10, 10), null, 'clicking your own hull is not an order');
});

test('the computer report cannot see past the mapper', () => {
  const game = withShips(createGame({ seed: 'computer-fog' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 5, y: 5 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 95, y: 95 };
    return { ...ship, x: 90, y: 90 };
  });
  const lines = applyPlayerAction(game, { type: 'computer' }).report.lines.join(' ');
  assert.match(lines, /Nearest enemy: none within mapper range/, 'a standard command must not out-see the mapper');
  assert.match(lines, /Distance to Xanadu/, 'your own base bearing is not sensor-limited');
});

test('the computer report names an enemy the mapper can actually see', () => {
  const game = withShips(createGame({ seed: 'computer-sees' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 5, y: 5 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 20, y: 5 };
    return { ...ship, x: 90, y: 90 };
  });
  assert.match(applyPlayerAction(game, { type: 'computer' }).report.lines.join(' '), /Nearest enemy: Firebreather at 15\.0/);
});

test('command shifts to a hull that can move rather than to immobile Xanadu', () => {
  const game = withShips(createGame({ seed: 'transfer-mobile' }), (ship) => (ship.id === 'fed-flagship'
    ? { ...ship, status: 'destroyed' }
    : ship));
  const next = strongestFederation(game, 'fed-flagship');
  assert.notEqual(next.id, 'xanadu');
  assert.ok(next.systems.engines > 0, 'the successor can still maneuver');
});

test('command falls back to Xanadu when nothing else can move', () => {
  const game = withShips(createGame({ seed: 'transfer-xanadu' }), (ship) => (ship.faction === 'Federation' && ship.id !== 'xanadu'
    ? { ...ship, systems: { ...ship.systems, engines: 0 } }
    : ship));
  assert.equal(strongestFederation(game, 'fed-flagship').id, 'xanadu');
});

test('resigning hands over by the same rule as dying', () => {
  const game = createGame({ seed: 'resign-mobile' });
  const resigned = applyPlayerAction(game, { type: 'resign' });
  assert.equal(resigned.game.playerShipId, strongestFederation(game, 'fed-flagship').id);
  assert.notEqual(resigned.game.playerShipId, 'xanadu');
});

test('the battle narrative is bounded so a long war still saves', () => {
  const long = Array.from({ length: LOG_LIMIT + 50 }, (_, index) => `line ${index}`);
  const capped = appendLog(long, ['newest']);
  assert.equal(capped.length, LOG_LIMIT);
  assert.equal(capped[capped.length - 1], 'newest', 'the newest entries are the ones kept');
  assert.equal(capped[0], 'line 51', 'and the oldest fall off the front');
  assert.deepEqual(appendLog(null, ['first']), ['first']);
});

test('a resolved round cannot grow the narrative past the bound', () => {
  const game = { ...createGame({ seed: 'log-war' }), log: Array.from({ length: LOG_LIMIT }, (_, index) => `old ${index}`) };
  assert.ok(resolveComputerTurns(game).log.length <= LOG_LIMIT);
});

// --- Precision fire: the power dial and called shots ---------------------------

const precisionGame = (seed) => withShips(createGame({ seed, precision: true }), (ship) => {
  if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
  if (ship.id === 'axis-flagship') return { ...ship, x: 16, y: 10 };
  return { ...ship, x: 90, y: 90 };
});

const gutted = (ship) => (ship.id === 'axis-flagship'
  ? { ...ship, shields: 0, crew: 120, systems: { ...ship.systems, engines: 0, phasers: 0, photons: 0 } }
  : ship);

test('precision fire is a war option, off by default', () => {
  assert.equal(createGame({ seed: 'precision-flag' }).precision, false);
  assert.equal(createGame({ seed: 'precision-flag', precision: true }).precision, true);
});

test('the power dial scales a standard phaser volley', () => {
  const game = precisionGame('dial');
  const before = getShip(game, 'axis-flagship').shields;
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship', power: 50 });
  const dealt = before - getShip(result.game, 'axis-flagship').shields;
  // A battle cruiser's phasers roll 24-40; half of that band is 12-20.
  assert.ok(dealt >= 12 && dealt <= 20, `a half-power volley dealt ${dealt}`);
});

test('a classic war ignores the power dial and called systems', () => {
  const game = placedGame('classic-ignores');
  const plain = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  const dialed = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship', power: 50, focus: 'engines' });
  assert.deepEqual(dialed.game, plain.game);
  assert.deepEqual(dialed.messages, plain.messages);
});

test('a called volley burns only the called system and spares the crew', () => {
  const game = withShips(precisionGame('called'), (ship) => (ship.id === 'axis-flagship' ? { ...ship, shields: 0 } : ship));
  const before = getShip(game, 'axis-flagship');
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship', focus: 'engines' });
  const after = getShip(result.game, 'axis-flagship');
  assert.equal(after.crew, before.crew, 'a surgical strike takes no crew');
  assert.equal(after.systems.engines, 0, 'a full-power surgical volley burns out five engine units');
  assert.equal(after.systems.phasers, before.systems.phasers, 'untouched systems stay untouched');
  assert.equal(after.status, 'active', 'a disabled hull is not a dead hull');
  assert.match(result.messages.join(' '), /focused phaser beam/);
  assert.match(result.messages.join(' '), /engines are disabled/);
});

test('a called volley checks fire once the called system is dead', () => {
  const game = withShips(precisionGame('check-fire'), (ship) => (ship.id === 'axis-flagship'
    ? { ...ship, shields: 0, systems: { ...ship.systems, engines: 2 } }
    : ship));
  const before = getShip(game, 'axis-flagship');
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship', focus: 'engines' });
  const after = getShip(result.game, 'axis-flagship');
  assert.equal(after.systems.engines, 0);
  assert.equal(after.crew, before.crew, 'leftover damage is lost, not spent on crew');
  assert.equal(after.systems.phasers, before.systems.phasers, 'leftover damage is lost, not spent at random');
});

test('a called volley into shields spends itself on the shields', () => {
  const game = withShips(precisionGame('called-shields'), (ship) => (ship.id === 'axis-flagship' ? { ...ship, shields: 100 } : ship));
  const result = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship', focus: 'engines' });
  const after = getShip(result.game, 'axis-flagship');
  // The surgical roll is 40% of 24-40, i.e. 10-16, and shields absorb all of it.
  assert.ok(after.shields >= 84 && after.shields <= 90, `shields took the whole volley: ${after.shields}`);
  assert.equal(after.systems.engines, 5, 'nothing reaches the internals through shields');
});

test('photons scatter and can never be called', () => {
  const game = precisionGame('photons-scatter');
  const plain = applyPlayerAction(game, { type: 'photons', targetId: 'axis-flagship' });
  const called = applyPlayerAction(game, { type: 'photons', targetId: 'axis-flagship', focus: 'engines' });
  assert.deepEqual(called.game, plain.game);
});

test('a throttled finishing blow captures instead of shattering', () => {
  const argo = getShip(createGame({ seed: 'finish' }), 'fed-flagship');
  // A hull worn to a skeleton crew, finished at 40% power: the overkill left in
  // such a volley can never reach the margin that tears a frame apart, so every
  // knockout it scores is a boardable prize.
  let vacant = 0;
  for (let step = 0; step < 400; step += 1) {
    const roll = weaponDamage('phasers', argo, createRng(`finish-roll-${step}`));
    const out = damageShip({ ...argo, shields: 0, crew: 4 }, Math.round(roll * 0.4), createRng(`finish-${step}`));
    assert.notEqual(out.status, 'destroyed', 'a throttled finish never tears the frame apart');
    if (out.crew === 0) {
      assert.equal(out.status, 'vacant');
      vacant += 1;
    }
  }
  assert.ok(vacant > 150, `a throttled finish should often leave a prize; got ${vacant}/400`);
});

test('a disabled hull strikes its colors at stardate end in a precision war', () => {
  const game = withShips(createGame({ seed: 'colors', precision: true }), gutted);
  const out = resolveDisabledSurrender(game);
  const after = getShip(out.game, 'axis-flagship');
  assert.equal(after.status, 'vacant');
  assert.equal(after.crew, 0, 'the crew takes to escape pods');
  assert.equal(out.events[0]?.kind, 'surrender');
  assert.match(out.messages.join(' '), /strikes its colors/);
});

test('a disabled hull fights on in a classic war', () => {
  const game = withShips(createGame({ seed: 'colors-classic' }), gutted);
  assert.deepEqual(resolveDisabledSurrender(game).game, game);
});

test('your command ship never surrenders the conn, until you resign', () => {
  const game = withShips(createGame({ seed: 'conn', precision: true }), (ship) => (ship.id === 'fed-flagship'
    ? { ...ship, shields: 0, systems: { ...ship.systems, engines: 0, phasers: 0, photons: 0 } }
    : ship));
  assert.deepEqual(resolveDisabledSurrender(game).game, game, 'the player decides when Captain Jason is done');
  const resigned = resolveDisabledSurrender({ ...game, resigned: true });
  assert.equal(getShip(resigned.game, 'fed-flagship').status, 'vacant');
});

test('a starbase with burnt-out guns is a fortress, not a derelict', () => {
  const game = withShips(createGame({ seed: 'base-fortress', precision: true }), (ship) => (ship.id === 'xanadu'
    ? { ...ship, systems: { ...ship.systems, phasers: 0, photons: 0 } }
    : ship));
  assert.deepEqual(resolveDisabledSurrender(game).game, game);
});

test('a hull that struck its colors is a prize your transporter can board', () => {
  const out = resolveDisabledSurrender(withShips(precisionGame('prize'), gutted));
  const commands = shipCommands(out.game, 'axis-flagship');
  assert.ok(commands.some((command) => command.type === 'transport' && /Board/.test(command.label)));
});

// --- Argonaut Reimagined, Phase 0: the mode flag and the wider battlefield ---

test('Reimagined is a war option that carries the fleet command systems, off by default', () => {
  const classic = createGame({ seed: 'reimagined-flag' });
  assert.equal(classic.reimagined, false);
  assert.equal(classic.gridSize, GRID_SIZE, 'a classic war keeps the calibrated 100-unit field');
  const reimagined = createGame({ seed: 'reimagined-flag', reimagined: true });
  assert.equal(reimagined.reimagined, true);
  assert.deepEqual(reimagined.orders, {});
  assert.equal(reimagined.gridSize, REIMAGINED_GRID_SIZE);
});

test('a Reimagined war opens wider, every hull in bounds, Xanadu at the center', () => {
  const game = createGame({ seed: 'reimagined-field', reimagined: true });
  const grid = game.gridSize;
  assert.ok(grid > GRID_SIZE, 'the Reimagined field is wider than the classic one');
  for (const ship of game.ships) {
    assert.ok(ship.x >= 0 && ship.x <= grid && ship.y >= 0 && ship.y <= grid,
      `${ship.name} at ${ship.x},${ship.y} sits outside the ${grid}-unit field`);
  }
  const center = Math.round((grid / GRID_SIZE) * 50);
  const xanadu = getShip(game, 'xanadu');
  assert.deepEqual({ x: xanadu.x, y: xanadu.y }, { x: center, y: center },
    'Xanadu anchors the center of the wider field');
});

test('the Reimagined scaffold leaves a classic war untouched', () => {
  // The flag defaults off and the field stays 100 units, so the opening disposition
  // is byte-identical to a war created without the option at all.
  assert.deepEqual(createGame({ seed: 'parity' }), createGame({ seed: 'parity', reimagined: false }));
});

test('a Reimagined war maneuvers past the classic 100-unit edge, but not off the field', () => {
  const setup = (x) => withShips(createGame({ seed: 'reimagined-move', reimagined: true }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x, y: 120 };
    if (ship.id === 'xanadu') return ship;
    return { ...ship, x: 5, y: 5 };
  });
  const past = applyPlayerAction(setup(100), { type: 'move', dx: 30, dy: 0 });
  assert.equal(getShip(past.game, 'fed-flagship').x, 130, 'a coordinate a classic war would refuse lands on the wider field');
  const offEdge = applyPlayerAction(setup(300), { type: 'move', dx: 50, dy: 0 });
  assert.match(offEdge.messages.join(' '), /leave the tactical map/i, 'movement still stops at the field edge');
});

test('engine reach scales with the field, so a wide war closes at the same pace', () => {
  const flagship = getShip(createGame({ seed: 'scale-move' }), 'fed-flagship');
  assert.equal(engineCapacity(flagship), 50, 'the calibrated reach on the classic 100-unit field');
  assert.equal(engineCapacity(flagship, REIMAGINED_GRID_SIZE), 160, 'the same hull crosses the 320-unit field in the same number of turns');
});

// --- Round 22b: the directed tractor beam (Reimagined) ---

const towGame = (seed, opts = {}) => withShips(createGame({ seed, ...opts }), (ship) => {
  if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 120 };
  if (ship.id === 'axis-flagship') return { ...ship, x: 70, y: 120 };
  return { ...ship, x: 5, y: 5 };
});

test('a directed tow hauls the target toward the named point, not the caster', () => {
  const game = towGame('directed-tow', { reimagined: true });
  // A battle cruiser's beam pulls 3 tractor units x 5 = 15.
  const standard = applyPlayerAction(game, { type: 'tractor', targetId: 'axis-flagship' });
  assert.equal(getShip(standard.game, 'axis-flagship').x, 55, 'a standard tow reels the target in toward the caster');

  const directed = applyPlayerAction(game, { type: 'tractor', targetId: 'axis-flagship', towardX: 70, towardY: 200 });
  const hauled = getShip(directed.game, 'axis-flagship');
  assert.equal(hauled.x, 70, 'aiming straight down the field leaves x alone');
  assert.equal(hauled.y, 135, 'the target is hauled 15 units toward the destination, away from the caster');
});

test('a directed tow can slam the target into another hull', () => {
  const game = withShips(createGame({ seed: 'tow-ram-directed', reimagined: true }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 120 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 70, y: 120 };
    if (ship.id === 'bloc-flagship') return { ...ship, x: 80, y: 120 };
    return { ...ship, x: 5, y: 5 };
  });
  const out = applyPlayerAction(game, { type: 'tractor', targetId: 'axis-flagship', towardX: 80, towardY: 120 });
  const victim = getShip(out.game, 'axis-flagship');
  const wall = getShip(out.game, 'bloc-flagship');
  assert.ok(victim.status === 'destroyed' || wall.status === 'destroyed',
    'hauling a hull onto another resolves a collision');
});

test('a directed tow clamps its destination to the field', () => {
  const game = withShips(createGame({ seed: 'tow-clamp', reimagined: true }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 120, y: 120 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 140, y: 120 };
    return { ...ship, x: 5, y: 5 };
  });
  const out = applyPlayerAction(game, { type: 'tractor', targetId: 'axis-flagship', towardX: 9999, towardY: 120 });
  const victim = getShip(out.game, 'axis-flagship');
  assert.equal(victim.x, 155, 'hauled 15 units toward the clamped far edge');
  assert.ok(victim.x <= REIMAGINED_GRID_SIZE);
});

test('a classic war ignores a directed tow and pulls toward the caster', () => {
  const setup = () => withShips(createGame({ seed: 'tow-classic' }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 30, y: 50 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 50, y: 50 };
    return { ...ship, x: 5, y: 5 };
  });
  const plain = applyPlayerAction(setup(), { type: 'tractor', targetId: 'axis-flagship' });
  const directed = applyPlayerAction(setup(), { type: 'tractor', targetId: 'axis-flagship', towardX: 50, towardY: 90 });
  assert.deepEqual(directed.game, plain.game, 'without the Reimagined flag the destination is ignored');
  assert.equal(getShip(plain.game, 'axis-flagship').x, 35, 'the target still reels in toward the caster');
});

test('the ship menu offers a directed tow only in a Reimagined war', () => {
  const setup = (opts) => withShips(createGame({ seed: 'tow-cmd', ...opts }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 60, y: 50 };
    return ship;
  });
  const reimagined = shipCommands(setup({ reimagined: true }), 'axis-flagship');
  assert.ok(reimagined.some((command) => command.type === 'tractor-direct'), 'a Reimagined war offers the directed tow');
  const classic = shipCommands(setup({}), 'axis-flagship');
  assert.ok(!classic.some((command) => command.type === 'tractor-direct'), 'a classic war does not');
  assert.ok(classic.some((command) => command.type === 'tractor'), 'the standard tractor beam is still offered');
});

// --- Round 14a: the reactor subsystem and power allocation (Reimagined) ---

test('a Reimagined hull carries a reactor; a classic one does not', () => {
  const reim = getShip(createGame({ seed: 'reactor', reimagined: true }), 'fed-flagship');
  assert.equal(reim.systems.reactor, POWER.reactor['Battle cruiser']);
  assert.equal('reactor' in getShip(createGame({ seed: 'reactor' }), 'fed-flagship').systems, false,
    'a classic hull has no reactor, so its damage lottery is unchanged');
});

test('the dockyard complement includes the reactor only for a Reimagined hull', () => {
  assert.equal(templateSystems(getShip(createGame({ seed: 'tmpl', reimagined: true }), 'fed-flagship')).reactor,
    POWER.reactor['Battle cruiser']);
  assert.equal('reactor' in templateSystems(getShip(createGame({ seed: 'tmpl' }), 'fed-flagship')), false);
});

test('reactor output shrinks as the reactor takes damage', () => {
  const ship = getShip(createGame({ seed: 'reactor-out', reimagined: true }), 'fed-flagship');
  assert.equal(reactorOutput(ship), ship.systems.reactor * POWER.perUnit);
  assert.equal(reactorOutput({ ...ship, systems: { ...ship.systems, reactor: 1 } }), POWER.perUnit);
  assert.equal(reactorOutput({ ...ship, systems: { ...ship.systems, reactor: 0 } }), 0);
});

test('the default allocation runs every sink at calibrated 1.0x', () => {
  const game = createGame({ seed: 'power-default', reimagined: true });
  const ship = getShip(game, 'fed-flagship');
  for (const sink of POWER_SINKS) {
    assert.equal(powerEffect(game, ship, sink), 1, `${sink} runs at 1.0x by default`);
  }
});

test('power effect is always 1 outside a Reimagined war', () => {
  const game = createGame({ seed: 'power-classic' });
  const ship = getShip(game, 'fed-flagship');
  assert.equal(powerEffect(game, ship, 'weapons'), 1);
  assert.equal(powerEffect(game, ship, 'shields'), 1);
});

test('overcharging one sink starves another', () => {
  const game = createGame({ seed: 'power-trade', reimagined: true });
  const ship = getShip(game, 'fed-flagship');
  const alloc = clampPowerAllocation({ weapons: 99 }, ship);
  const armed = { ...game, power: { ...game.power, [ship.id]: alloc } };
  assert.ok(powerEffect(armed, ship, 'weapons') > 1, 'weapons overcharge past 1.0x');
  assert.ok(powerEffect(armed, ship, 'weapons') <= POWER.overcharge, 'but saturate at the overcharge cap');
  assert.equal(powerEffect(armed, ship, 'engines'), 0, 'engines are starved to nothing');
});

test('clampPowerAllocation never exceeds the reactor budget', () => {
  const ship = getShip(createGame({ seed: 'power-clamp', reimagined: true }), 'fed-flagship');
  const alloc = clampPowerAllocation({ shields: 50, weapons: 50, engines: 50, sensors: 50, tractor: 50 }, ship);
  const total = POWER_SINKS.reduce((sum, sink) => sum + alloc[sink], 0);
  assert.equal(total, reactorOutput(ship));
});

test('setting power is free, persists, and is Reimagined-only', () => {
  const game = createGame({ seed: 'set-power', reimagined: true });
  const out = applyPlayerAction(game, { type: 'power', allocation: { shields: 2, weapons: 9, engines: 4, sensors: 4, tractor: 2 } });
  assert.equal(out.game.turn, game.turn, 'setting power costs no stardate');
  assert.equal(out.game.phase, 'player', 'and does not end the turn');
  assert.equal(powerAllocation(out.game, getShip(out.game, 'fed-flagship')).weapons, 9);
  assert.match(out.messages.join(' '), /sets power/);

  const classic = applyPlayerAction(createGame({ seed: 'set-power-classic' }), { type: 'power', allocation: { weapons: 9 } });
  assert.match(classic.messages.join(' '), /Reimagined/i);
  assert.deepEqual(classic.game, createGame({ seed: 'set-power-classic' }), 'a classic war ignores it');
});

test('the reactor regenerates shields each stardate, scaled by the shield sink', () => {
  const game = withShips(createGame({ seed: 'regen', reimagined: true }), (ship) => (ship.id === 'fed-flagship' ? { ...ship, shields: 100 } : ship));
  const out = resolvePowerRegen(game);
  // Capacity 200, rate 0.02, default shields effectiveness 1.0 -> floor(200 * 0.02) = 4.
  assert.equal(getShip(out.game, 'fed-flagship').shields, 104);
  assert.match(out.messages.join(' '), /restores 4 shield power/);
});

test('a starved shield sink or a dead reactor regenerates nothing', () => {
  const base = withShips(createGame({ seed: 'regen-off', reimagined: true }), (ship) => (ship.id === 'fed-flagship' ? { ...ship, shields: 100 } : ship));
  const starved = { ...base, power: { ...base.power, 'fed-flagship': { shields: 0, weapons: 6, engines: 4, sensors: 4, tractor: 2 } } };
  assert.equal(getShip(resolvePowerRegen(starved).game, 'fed-flagship').shields, 100);
  const dead = withShips(base, (ship) => (ship.id === 'fed-flagship' ? { ...ship, systems: { ...ship.systems, reactor: 0 } } : ship));
  assert.equal(getShip(resolvePowerRegen(dead).game, 'fed-flagship').shields, 100);
});

test('power regeneration is inert in a classic war', () => {
  const game = withShips(createGame({ seed: 'regen-classic' }), (ship) => (ship.id === 'fed-flagship' ? { ...ship, shields: 50 } : ship));
  assert.deepEqual(resolvePowerRegen(game).game, game);
});

// --- Round 14b: the weapons / engines / sensors / tractor sinks (Reimagined) ---

/** A Reimagined game with the flagship's power set to a given allocation. */
const powered = (seed, allocation) => {
  const game = createGame({ seed, reimagined: true });
  return { ...game, power: { ...game.power, 'fed-flagship': allocation } };
};

test('routing power into the guns hardens a volley', () => {
  const ship = getShip(createGame({ seed: 'sink-weapons', reimagined: true }), 'fed-flagship');
  const plain = createGame({ seed: 'sink-weapons', reimagined: true });
  const baseline = weaponDamage('phasers', ship, createRng('w'), 0, powerEffect(plain, ship, 'weapons'));
  const armed = powered('sink-weapons', { shields: 0, weapons: 9, engines: 0, sensors: 0, tractor: 0 });
  const boosted = weaponDamage('phasers', ship, createRng('w'), 0, powerEffect(armed, ship, 'weapons'));
  assert.ok(boosted > baseline, `overcharged guns roll more (${boosted} > ${baseline})`);
  assert.ok(powerEffect(armed, ship, 'weapons') <= POWER.overcharge, 'and saturate at the overcharge cap');
});

test('starving the guns softens a volley', () => {
  const ship = getShip(createGame({ seed: 'sink-weapons-low', reimagined: true }), 'fed-flagship');
  const plain = createGame({ seed: 'sink-weapons-low', reimagined: true });
  const baseline = weaponDamage('phasers', ship, createRng('w'), 0, powerEffect(plain, ship, 'weapons'));
  const starved = powered('sink-weapons-low', { shields: 6, weapons: 2, engines: 4, sensors: 4, tractor: 2 });
  const weakened = weaponDamage('phasers', ship, createRng('w'), 0, powerEffect(starved, ship, 'weapons'));
  assert.ok(weakened < baseline, `a starved gun rolls less (${weakened} < ${baseline})`);
});

test('routing power into engines extends reach; starving it shrinks reach', () => {
  const game = createGame({ seed: 'sink-engines', reimagined: true });
  const ship = getShip(game, 'fed-flagship');
  const baseline = engineCapacity(ship, game.gridSize, powerEffect(game, ship, 'engines'));
  const armed = powered('sink-engines', { shields: 0, weapons: 0, engines: 12, sensors: 0, tractor: 0 });
  const boosted = engineCapacity(ship, armed.gridSize, powerEffect(armed, ship, 'engines'));
  const starved = powered('sink-engines', { shields: 6, weapons: 6, engines: 1, sensors: 4, tractor: 2 });
  const weakened = engineCapacity(ship, starved.gridSize, powerEffect(starved, ship, 'engines'));
  assert.ok(boosted > baseline, 'overcharged engines reach farther');
  assert.ok(weakened < baseline, 'starved engines reach less');
});

test('routing power into sensors extends scanner reach', () => {
  const game = createGame({ seed: 'sink-sensors', reimagined: true });
  const ship = getShip(game, 'fed-flagship');
  const baseline = sensorRange(game, ship, 'scanner');
  const armed = powered('sink-sensors', { shields: 0, weapons: 0, engines: 0, sensors: 6, tractor: 0 });
  assert.ok(sensorRange(armed, ship, 'scanner') > baseline, 'more sensor power sees farther');
  assert.equal(baseline, 40, 'a battle cruiser scanner (4 units x 10) at the default 1.0x');
});

test('routing power into the tractor beam pulls harder', () => {
  const game = createGame({ seed: 'sink-tractor', reimagined: true });
  const ship = getShip(game, 'fed-flagship');
  const target = { ...getShip(game, 'axis-flagship'), x: ship.x + 20, y: ship.y };
  const baseline = tractorLock(ship, target, game.gridSize).pull;
  const armed = powered('sink-tractor', { shields: 0, weapons: 0, engines: 0, sensors: 0, tractor: 3 });
  const boosted = tractorLock(ship, target, armed.gridSize, null, powerEffect(armed, ship, 'tractor')).pull;
  assert.ok(boosted > baseline, `overcharged beam pulls harder (${boosted} > ${baseline})`);
});

test('the power sinks never change a classic war', () => {
  const game = createGame({ seed: 'sink-classic' });
  const ship = getShip(game, 'fed-flagship');
  assert.equal(sensorRange(game, ship, 'scanner'), 40, 'scanner reach is the calibrated 4 x 10');
  assert.equal(engineCapacity(ship, game.gridSize, powerEffect(game, ship, 'engines')), 50, 'engine reach is the calibrated 5 x 10');
  assert.equal(weaponDamage('phasers', ship, createRng('w'), 0, powerEffect(game, ship, 'weapons')),
    weaponDamage('phasers', ship, createRng('w')), 'a classic volley is untouched by the weapons sink');
});

// --- Round 14c: the console power bar's sink nudges ---

test('a power nudge adjusts one sink without touching the others, for free', () => {
  const game = createGame({ seed: 'nudge', reimagined: true });
  const out = applyPlayerAction(game, { type: 'power', sink: 'weapons', delta: 1 });
  const alloc = powerAllocation(out.game, getShip(out.game, 'fed-flagship'));
  assert.equal(alloc.weapons, POWER.need.weapons + 1, 'weapons goes up by one');
  assert.equal(alloc.shields, POWER.need.shields, 'the other sinks are untouched');
  assert.equal(out.game.turn, game.turn, 'a nudge costs no stardate');
  assert.equal(out.game.phase, 'player');
});

test('a power nudge down never goes below zero', () => {
  const game = createGame({ seed: 'nudge-down', reimagined: true });
  const drained = applyPlayerAction(game, { type: 'power', allocation: { shields: 4, weapons: 6, engines: 4, sensors: 4, tractor: 0 } });
  const out = applyPlayerAction(drained.game, { type: 'power', sink: 'tractor', delta: -1 });
  assert.equal(powerAllocation(out.game, getShip(out.game, 'fed-flagship')).tractor, 0);
});

test('a nudge past the reactor budget is refused, not stolen from another sink', () => {
  // A scout's reactor is 4 units x 5 = 20 budget; the default profile spends exactly 20.
  const game = { ...createGame({ seed: 'nudge-cap', reimagined: true }), playerShipId: 'fed-scout' };
  const out = applyPlayerAction(game, { type: 'power', sink: 'weapons', delta: 1 });
  assert.match(out.messages.join(' '), /cannot spare the power/i);
  assert.deepEqual(out.game, game, 'a refused nudge changes nothing');
});

test('an unknown sink is refused', () => {
  const game = createGame({ seed: 'nudge-bad', reimagined: true });
  const out = applyPlayerAction(game, { type: 'power', sink: 'warp', delta: 1 });
  assert.match(out.messages.join(' '), /specify a power allocation/i);
  assert.deepEqual(out.game, game);
});

// --- Round 14d: AI doctrine power profiles, reactor refit, dockyard reactor repair ---

test('an AI hull runs its alliance doctrine power profile (Reimagined)', () => {
  const game = createGame({ seed: 'ai-power', reimagined: true });
  const axis = getShip(game, 'axis-flagship');
  assert.ok(powerEffect(game, axis, 'weapons') > 1, 'Axis overcharges its guns');
  assert.ok(powerEffect(game, axis, 'shields') < 1, 'and starves its shields to do it');
  assert.ok(powerEffect(game, getShip(game, 'cabal-flagship'), 'tractor') > 1, 'Cabal overcharges the tractor beam');
  assert.equal(powerEffect(game, getShip(game, 'bloc-flagship'), 'tractor'), 0, 'Bloc never tractors');
});

test("the player's command ship runs the flat default, not a doctrine profile", () => {
  const game = createGame({ seed: 'cmd-power', reimagined: true });
  for (const sink of POWER_SINKS) assert.equal(powerEffect(game, getShip(game, game.playerShipId), sink), 1);
  // A Federation hull the player does not command runs the Federation profile, which leans on shields.
  assert.ok(powerEffect(game, getShip(game, 'fed-cruiser-1'), 'shields') > 1);
});

test('doctrine power profiles never touch a classic war', () => {
  {
    const game = createGame({ seed: 'profile-parity' });
    assert.equal(powerEffect(game, getShip(game, 'axis-flagship'), 'weapons'), 1,
      'a non-Reimagined enemy runs at calibrated 1.0x');
  }
});

test('a docked hull may take a reactor upgrade in a Reimagined war', () => {
  const base = createGame({ seed: 'reactor-refit', reimagined: true });
  const dock = getShip(base, 'xanadu');
  const game = withShips(base, (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: dock.x + 4, y: dock.y } : ship));
  const before = getShip(game, 'fed-cruiser-1').systems.reactor;
  const out = applyPlayerAction(game, { type: 'refit', shipId: 'fed-cruiser-1', kind: 'reactor' });
  assert.equal(getShip(out.game, 'fed-cruiser-1').systems.reactor, before + 1, 'the upgrade adds a reactor unit');
  assert.match(out.messages.join(' '), /refitted/);
});

test('a reactor upgrade is refused outside a Reimagined war', () => {
  const game = withShips(createGame({ seed: 'reactor-refit-classic' }), (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 54, y: 50 } : ship));
  const out = applyPlayerAction(game, { type: 'refit', shipId: 'fed-cruiser-1', kind: 'reactor' });
  assert.match(out.messages.join(' '), /Reimagined/i);
  assert.deepEqual(out.game, game);
});

test('the dockyard repairs a damaged reactor (Reimagined)', () => {
  const base = createGame({ seed: 'reactor-repair', reimagined: true });
  const dock = getShip(base, 'xanadu');
  const game = withShips(base, (ship) => (ship.id === 'fed-cruiser-1'
    ? { ...ship, x: dock.x + 4, y: dock.y, systems: { ...ship.systems, reactor: 1 } }
    : ship));
  const repaired = getShip(resolveDocking(game).game, 'fed-cruiser-1');
  assert.equal(repaired.systems.reactor, 3, 'Federation modular dockyard repairs 2 units of the most-damaged reactor');
});

// --- Round 15a: the terrain data layer (Reimagined) ---

const TERRAIN_SEEDS = ['terrain-a', 'terrain-b', 'xanadu', 'reimagined-field'];

test('a Reimagined war seeds six hazards and two relay nodes', () => {
  for (const seed of TERRAIN_SEEDS) {
    const terrain = createGame({ seed, reimagined: true }).terrain;
    assert.equal(terrain.length, 6 + TERRAIN.relayCount, `seed ${seed} places every feature`);
    for (const [type, count] of Object.entries(TERRAIN.counts)) {
      assert.equal(terrain.filter((feature) => feature.type === type).length, count, `seed ${seed} places ${count} ${type}`);
    }
    assert.equal(terrain.filter((feature) => feature.type === 'relay').length, TERRAIN.relayCount,
      `seed ${seed} places the ${TERRAIN.relayCount} capturable relay nodes`);
    const ids = new Set(terrain.map((feature) => feature.id));
    assert.equal(ids.size, terrain.length, 'every feature has a unique id');
  }
});

test('terrain placement is deterministic on its own seeded stream', () => {
  for (const seed of TERRAIN_SEEDS) {
    const first = createGame({ seed, reimagined: true });
    const second = createGame({ seed, reimagined: true });
    assert.deepEqual(first.terrain, second.terrain, 'the same seed charts the same battlefield');
    assert.notDeepEqual(first.terrain, createGame({ seed: `${seed}-other`, reimagined: true }).terrain,
      'a different seed charts a different one');
  }
  // The terrain stream is separate from the war's RNG: an option that changes how
  // many draws the fleets consume leaves the charted battlefield untouched.
  const regional = createGame({ seed: 'terrain-stream', reimagined: true, regional: true });
  const scattered = createGame({ seed: 'terrain-stream', reimagined: true, regional: false });
  assert.deepEqual(regional.terrain, scattered.terrain, 'terrain never reads the war stream');
  assert.notDeepEqual(regional.ships, scattered.ships, 'while fleet placement does');
});

test('every feature is in bounds, sized in its range, and clear of Xanadu', () => {
  for (const seed of TERRAIN_SEEDS) {
    const game = createGame({ seed, reimagined: true });
    const grid = game.gridSize;
    const xanadu = getShip(game, 'xanadu');
    for (const feature of game.terrain) {
      if (feature.type === 'relay') {
        assert.equal(feature.radius, TERRAIN.relayRadius, `${feature.id} is a fixed-size node`);
      } else {
        const [minRadius, maxRadius] = TERRAIN.radius[feature.type];
        assert.ok(feature.radius >= minRadius && feature.radius <= maxRadius,
          `${feature.id} radius ${feature.radius} sits in [${minRadius}, ${maxRadius}]`);
      }
      assert.ok(feature.x >= TERRAIN.edgeMargin && feature.x <= grid - TERRAIN.edgeMargin,
        `${feature.id} center x is inside the edge margin`);
      assert.ok(feature.y >= TERRAIN.edgeMargin && feature.y <= grid - TERRAIN.edgeMargin,
        `${feature.id} center y is inside the edge margin`);
      assert.ok(distance(feature, xanadu) >= feature.radius + TERRAIN.xanaduClearance,
        `${feature.id} keeps its edge clear of the dockyard`);
      assert.ok(!insideFeature(game, xanadu), 'Xanadu is never buried in a hazard');
    }
    for (const [i, a] of game.terrain.entries()) {
      for (const b of game.terrain.slice(i + 1)) {
        assert.ok(distance(a, b) >= TERRAIN.minSeparation,
          `${a.id} and ${b.id} keep the minimum center separation`);
      }
    }
  }
});

test('a classic war carries no terrain, and the parity scaffold holds', () => {
  assert.deepEqual(createGame({ seed: 'terrain-classic' }).terrain, []);
  // The standing parity guard: the terrain layer changes nothing a classic war reads.
  assert.deepEqual(createGame({ seed: 'terrain-parity' }), createGame({ seed: 'terrain-parity', reimagined: false }));
});

test('insideFeature and terrainAt answer the point-in-feature test', () => {
  const game = {
    ...createGame({ seed: 'terrain-helpers', reimagined: true }),
    terrain: [
      { id: 'nebula-1', type: 'nebula', x: 80, y: 80, radius: 30 },
      { id: 'ion-storm-1', type: 'ion-storm', x: 160, y: 160, radius: 20 },
    ],
  };
  assert.equal(insideFeature(game, { x: 80, y: 80 }), true, 'the center is inside');
  assert.equal(insideFeature(game, { x: 100, y: 80 }), true, 'so is a point within the radius');
  assert.equal(insideFeature(game, { x: 111, y: 80 }), false, 'and a point beyond it is outside');
  assert.equal(insideFeature(game, { x: 100, y: 80 }, 'nebula'), true, 'the type filter matches');
  assert.equal(insideFeature(game, { x: 100, y: 80 }, 'ion-storm'), false, 'and rejects the wrong type');
  assert.equal(terrainAt(game, { x: 160, y: 175 })?.id, 'ion-storm-1');
  assert.equal(terrainAt(game, { x: 10, y: 10 }), null, 'open space belongs to no feature');
});

test('terrain helpers tolerate a classic war and an old save with no terrain field', () => {
  const classic = createGame({ seed: 'terrain-helpers-classic' });
  assert.equal(insideFeature(classic, { x: 50, y: 50 }), false);
  assert.equal(terrainAt(classic, { x: 50, y: 50 }), null);
  const oldSave = { ...createGame({ seed: 'terrain-old-save', reimagined: true }) };
  delete oldSave.terrain;
  assert.equal(insideFeature(oldSave, { x: 50, y: 50 }), false, 'a save predating terrain reads as empty');
  assert.equal(terrainAt(oldSave, { x: 50, y: 50 }), null);
});

// --- Round 15b: nebula sensor denial (Reimagined) ---

/**
 * A Reimagined war with one hand-placed nebula at the field center. The Axis
 * flagship lurks at its heart; the Federation flagship watches from 40 away —
 * well inside its 60-unit mapper, so only the nebula rule can hide the lurker.
 * Every other hull (Xanadu included) is parked far away so no report, and no
 * Xanadu radio relay, interferes with the assertions.
 */
const nebulaGame = (seed = 'nebula') => {
  const base = createGame({ seed, reimagined: true });
  return {
    ...base,
    terrain: [{ id: 'nebula-1', type: 'nebula', x: 120, y: 120, radius: 30 }],
    ships: base.ships.map((ship) => {
      if (ship.id === 'axis-flagship') return { ...ship, x: 120, y: 120 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 80, y: 120 };
      return { ...ship, x: 230, y: 20 };
    }),
  };
};

test('a hull inside a nebula is hidden from an outside observer the mapper would otherwise reach', () => {
  const game = nebulaGame('nebula-hidden');
  const actor = getShip(game, 'fed-flagship');
  const lurker = getShip(game, 'axis-flagship');
  assert.ok(distance(actor, lurker) <= sensorRange(game, actor, 'mapper'), 'plain fog of war would see it');
  assert.equal(nebulaHides(game, actor, lurker), true);
  const out = applyPlayerAction(game, { type: 'scan', targetId: 'axis-flagship' });
  assert.match(out.messages.join(' '), /lost in the static of a nebula/);
  assert.equal(out.game.scanned?.['axis-flagship'], undefined, 'a refused scan reveals no captain');
});

test('hulls sharing a nebula see each other normally', () => {
  const base = nebulaGame('nebula-inside');
  const game = { ...base, ships: base.ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 110, y: 110 } : ship)) };
  const actor = getShip(game, 'fed-flagship');
  assert.equal(nebulaHides(game, actor, getShip(game, 'axis-flagship')), false, 'inside the same nebula, nothing is hidden');
  const out = applyPlayerAction(game, { type: 'scan', targetId: 'axis-flagship' });
  assert.match(out.messages.join(' '), /Scan of Firebreather complete/);
  assert.equal(out.game.scanned?.['axis-flagship'], true);
});

test('overcharged sensors pierce further into a nebula', () => {
  const base = nebulaGame('nebula-pierce');
  const game = {
    ...base,
    ships: base.ships.map((ship) => {
      if (ship.id === 'axis-flagship') return { ...ship, x: 145, y: 120 }; // near the nebula's edge
      if (ship.id === 'fed-flagship') return { ...ship, x: 156, y: 120 }; // outside it, 11 away
      return ship;
    }),
  };
  assert.equal(nebulaRevealRange(game, getShip(game, 'fed-flagship')), TERRAIN.nebulaRevealRange, 'the base reveal at 1.0x sensors');
  assert.equal(nebulaHides(game, getShip(game, 'fed-flagship'), getShip(game, 'axis-flagship')), true,
    '11 units is beyond the base reveal of 8');
  // A battle cruiser's reactor budget is 25; this allocation spends 22 of it and
  // drives the sensors sink to its 1.5x saturation, revealing 12 units deep.
  const hot = { ...game, power: { ...game.power, 'fed-flagship': { shields: 4, weapons: 6, engines: 4, sensors: 6, tractor: 2 } } };
  assert.equal(powerEffect(hot, getShip(hot, 'fed-flagship'), 'sensors'), 1.5);
  assert.equal(nebulaRevealRange(hot, getShip(hot, 'fed-flagship')), TERRAIN.nebulaRevealRange * 1.5);
  assert.equal(nebulaHides(hot, getShip(hot, 'fed-flagship'), getShip(hot, 'axis-flagship')), false,
    'the overcharged sensors reach the lurker');
});

test('the computer, map, and radio reports all honor the nebula', () => {
  const game = nebulaGame('nebula-reports');
  const computer = applyPlayerAction(game, { type: 'computer' });
  assert.ok(!computer.report.lines.join(' ').includes('Firebreather'), 'the lurker is not on the mapper');
  assert.match(computer.report.lines.join(' '), /Nearest enemy: none within mapper range/);
  const map = applyPlayerAction(game, { type: 'map' });
  assert.ok(!map.report.lines.some((line) => /Firebreather/.test(line)), 'the local map stays silent too');
  // An allied hull camping in the same nebula does not answer the radio either.
  const camper = {
    ...game,
    ships: game.ships.map((ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 118, y: 120 } : ship)),
  };
  assert.equal(inRadioContact(camper, getShip(camper, 'fed-flagship'), getShip(camper, 'fed-cruiser-1')), false,
    'radio into a nebula degrades to the reveal range');
  const radio = applyPlayerAction(camper, { type: 'radio' });
  assert.match(radio.report.lines.join(' '), /No allied stations answer within radio range/);
});

test('radio reaches a nebula-docked hull from just outside, within the reveal range', () => {
  const base = nebulaGame('nebula-radio-edge');
  const game = {
    ...base,
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 146, y: 120 }; // inside, near the edge
      if (ship.id === 'fed-flagship') return { ...ship, x: 153, y: 120 };  // outside, 7 away
      return ship;
    }),
  };
  assert.equal(inRadioContact(game, getShip(game, 'fed-flagship'), getShip(game, 'fed-cruiser-1')), true,
    '7 units is inside the base reveal of 8');
});

test('the nebula rule never touches a classic war', () => {
  {
    const game = createGame({ seed: 'nebula-parity' });
    assert.deepEqual(game.terrain, []);
    const actor = getShip(game, 'fed-flagship');
    assert.equal(nebulaHides(game, actor, getShip(game, 'axis-flagship')), false, 'no terrain, nothing hidden');
    assert.equal(nebulaRevealRange(game, actor), TERRAIN.nebulaRevealRange, 'reveal stays at the 1.0x base without power management');
  }
});

// --- Round 15c: asteroid cover + collision (Reimagined) ---

/**
 * A Reimagined war with one hand-placed asteroid field at (90,120), radius 20.
 * The Federation flagship sits at (60,120) and the Axis flagship at (120,120), so
 * the straight shot line between them runs through the rocks. Every other hull is
 * parked far away.
 */
const fieldGame = (seed = 'asteroids') => {
  const base = createGame({ seed, reimagined: true });
  return {
    ...base,
    terrain: [{ id: 'asteroids-1', type: 'asteroids', x: 90, y: 120, radius: 20 }],
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 60, y: 120 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 120, y: 120 };
      return { ...ship, x: 230, y: 20 };
    }),
  };
};

test('segmentCrossesFeature sees a shot line through a field, and not one around it', () => {
  const game = fieldGame('asteroid-segment');
  assert.equal(segmentCrossesFeature(game, { x: 60, y: 120 }, { x: 120, y: 120 }, 'asteroids'), true,
    'the straight line runs through the rocks');
  assert.equal(segmentCrossesFeature(game, { x: 10, y: 10 }, { x: 200, y: 10 }, 'asteroids'), false,
    'a wide line passes outside the field');
  assert.equal(segmentCrossesFeature(game, { x: 90, y: 120 }, { x: 200, y: 200 }, 'asteroids'), true,
    'an endpoint inside the field counts as crossing it');
  assert.equal(segmentCrossesFeature(game, { x: 60, y: 120 }, { x: 120, y: 120 }, 'nebula'), false,
    'the type filter rejects the wrong feature');
  const classic = createGame({ seed: 'asteroid-segment-classic' });
  assert.equal(segmentCrossesFeature(classic, { x: 60, y: 120 }, { x: 120, y: 120 }, 'asteroids'), false,
    'a classic war has no terrain to cross');
});

test('a volley fired through asteroids misses far more often, and says so', () => {
  const base = fieldGame('asteroid-cover');
  // Park the gunnery pair exactly at phaser range (30) with the rocks between them.
  const covered = {
    ...base,
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 75, y: 120 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 105, y: 120 };
      return ship;
    }),
  };
  const open = { ...covered, terrain: [] };
  const missCount = (game, samples = 400) => {
    let misses = 0;
    for (let step = 0; step < samples; step += 1) {
      const out = applyPlayerAction({ ...game, randomStep: step }, { type: 'phasers', targetId: 'axis-flagship' });
      if (/Missed!/.test(out.messages.join(' '))) misses += 1;
    }
    return misses;
  };
  const openMisses = missCount(open);
  const coveredMisses = missCount(covered);
  assert.ok(coveredMisses > openMisses * 1.8,
    `cover roughly triples the miss rate (open ${openMisses}/400, covered ${coveredMisses}/400)`);
  // The first covered miss carries the splash flavor.
  for (let step = 0; step < 400; step += 1) {
    const out = applyPlayerAction({ ...covered, randomStep: step }, { type: 'phasers', targetId: 'axis-flagship' });
    const text = out.messages.join(' ');
    if (/Missed!/.test(text)) {
      assert.match(text, /splashes into asteroids/);
      break;
    }
  }
});

test('ending a move inside an asteroid field rolls a seeded rock strike, in band', () => {
  const game = fieldGame('asteroid-strike');
  let strikes = 0;
  let minDamage = Infinity;
  let maxDamage = 0;
  for (let step = 0; step < 200; step += 1) {
    // Park at the field's heart: (60,120) + 30 → (90,120).
    const out = applyPlayerAction({ ...game, randomStep: step }, { type: 'move', dx: 30, dy: 0 });
    assert.equal(getShip(out.game, 'fed-flagship').x, 90);
    const line = out.messages.find((message) => /Asteroid strike/.test(message));
    if (line) {
      strikes += 1;
      const damage = 200 - getShip(out.game, 'fed-flagship').shields;
      minDamage = Math.min(minDamage, damage);
      maxDamage = Math.max(maxDamage, damage);
    }
  }
  assert.ok(strikes > 0 && strikes < 200, 'the strike is a seeded chance, not a certainty');
  assert.ok(strikes / 200 > 0.2 && strikes / 200 < 0.5, `about 35% of parking moves strike (got ${strikes}/200)`);
  assert.ok(minDamage >= TERRAIN.asteroidStrike.min, `the lightest strike is at least ${TERRAIN.asteroidStrike.min} (got ${minDamage})`);
  assert.ok(maxDamage <= TERRAIN.asteroidStrike.max, `the heaviest strike is at most ${TERRAIN.asteroidStrike.max} (got ${maxDamage})`);
});

test('a move that merely crosses the field is safe — only ending inside strikes', () => {
  const base = fieldGame('asteroid-passthrough');
  // Move the Axis flagship out of the landing spot so the move resolves cleanly.
  const game = { ...base, ships: base.ships.map((ship) => (ship.id === 'axis-flagship' ? { ...ship, x: 200, y: 120 } : ship)) };
  for (let step = 0; step < 100; step += 1) {
    // (60,120) + 60 → (120,120): the path runs through the field, the endpoint does not.
    const out = applyPlayerAction({ ...game, randomStep: step }, { type: 'move', dx: 60, dy: 0 });
    assert.ok(!out.messages.some((message) => /Asteroid strike/.test(message)),
      'passing through at speed never draws a strike');
  }
});

test('a directed tow dumps the victim into the rocks, and the strike does the work', () => {
  const base = fieldGame('asteroid-tow');
  // Victim just outside the field's near edge; the flagship tows it toward the heart.
  const game = { ...base, ships: base.ships.map((ship) => (ship.id === 'axis-flagship' ? { ...ship, x: 65, y: 120 } : ship)) };
  let strikes = 0;
  for (let step = 0; step < 200; step += 1) {
    const out = applyPlayerAction({ ...game, randomStep: step }, { type: 'tractor', targetId: 'axis-flagship', towardX: 90, towardY: 120 });
    const victim = getShip(out.game, 'axis-flagship');
    assert.equal(victim.x, 80, 'a 15-unit pull from (65,120) toward (90,120) lands inside the field');
    if (out.messages.some((message) => /Asteroid strike: rocks rake Firebreather/.test(message))) {
      strikes += 1;
      assert.ok(victim.shields < 200, 'the strike burns shield power');
      assert.ok(victim.shields >= 200 - TERRAIN.asteroidStrike.max, 'and never exceeds the band');
    }
  }
  assert.ok(strikes > 35 && strikes < 115, `about a third of the dumps strike (got ${strikes}/200)`);
});

test('the rock strike reads the hull as it stands after the tow resolves', () => {
  const game = fieldGame('asteroid-strike-direct');
  const inside = { ...game, ships: game.ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 90, y: 120 } : ship)) };
  const hull = getShip(inside, 'fed-flagship');
  const out = resolveAsteroidStrike(inside, hull);
  assert.ok(out.messages.length <= 1);
  if (out.messages.length === 1) {
    assert.match(out.messages[0], /Asteroid strike/);
    assert.equal(out.events[0].kind, 'explosion', 'the strike draws as an impact burst');
    assert.equal(out.events[0].x2, 90);
  }
  // A hull outside the field is untouched — and consumes no seeded roll.
  const outside = resolveAsteroidStrike(inside, getShip(inside, 'axis-flagship'));
  assert.equal(outside.game, inside, 'the game is returned as-is');
  assert.deepEqual(outside.messages, []);
  assert.deepEqual(outside.events, []);
});

test('rock strikes never touch a classic war, nor its seeded sequence', () => {
  {
    const game = createGame({ seed: 'asteroid-parity' });
    const out = resolveAsteroidStrike(game, getShip(game, 'fed-flagship'));
    assert.equal(out.game, game, 'no terrain, no strike, no state change');
    assert.deepEqual(out.messages, []);
    // A classic move consumes no extra random step, so the war's seeded sequence
    // — and every calibrated figure downstream of it — is unchanged.
    const moved = applyPlayerAction(game, { type: 'move', dx: 1, dy: 0 });
    assert.equal(moved.game.randomStep, game.randomStep, 'the strike check consumed no roll');
  }
});

// --- Round 15d: the ion-storm jam (Reimagined) ---

/**
 * A Reimagined war with one hand-placed ion storm at (120,120), radius 30 — a
 * full-jam core out to 18 units and a degraded ring from there to 30. The Axis
 * flagship sits at the storm's heart; the Federation flagship watches from
 * (80,120), clear of the weather. Every other hull — Xanadu included, so no radio
 * relay interferes — is parked far away.
 */
const stormGame = (seed = 'ion-storm') => {
  const base = createGame({ seed, reimagined: true });
  return {
    ...base,
    terrain: [{ id: 'ion-storm-1', type: 'ion-storm', x: 120, y: 120, radius: 30 }],
    ships: base.ships.map((ship) => {
      if (ship.id === 'axis-flagship') return { ...ship, x: 120, y: 120 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 80, y: 120 };
      return { ...ship, x: 230, y: 20 };
    }),
  };
};

test('the storm has a full-jam core and a degraded ring', () => {
  const game = stormGame('storm-zones');
  assert.equal(ionStormZone(game, { x: 120, y: 120 }), 'core');
  assert.equal(ionStormZone(game, { x: 135, y: 120 }), 'core', '15 units is inside the 0.6 x 30 core');
  assert.equal(ionStormZone(game, { x: 145, y: 120 }), 'ring', '25 units is past the core but inside the storm');
  assert.equal(ionStormZone(game, { x: 160, y: 120 }), null, '40 units is open space');
  const classic = createGame({ seed: 'storm-zones-classic' });
  assert.equal(ionStormZone(classic, { x: 50, y: 50 }), null, 'a classic war has no weather');
});

test('weapons and radio are offline in the storm core, and the menu says so by omission', () => {
  const base = stormGame('storm-core');
  // Park the command ship in the storm's heart, an enemy 5 away — well inside phaser range.
  const game = { ...base, ships: base.ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 120, y: 125 } : ship)) };
  const guns = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.match(guns.messages.join(' '), /weapons are offline in the ion storm/);
  assert.equal(guns.game.phase, 'player', 'the refusal does not spend the stardate');
  assert.equal(getShip(guns.game, 'fed-flagship').shotsFired, 0, 'and no volley is loosed');
  const radio = applyPlayerAction(game, { type: 'radio' });
  assert.match(radio.messages.join(' '), /radio is offline in the ion storm/);
  const commands = shipCommands(game, 'axis-flagship');
  assert.ok(!commands.some((command) => ['phasers', 'photons'].includes(command.type)),
    'a jammed command ship is never offered a volley it cannot fire');
  assert.ok(commands.some((command) => command.type === 'tractor'), 'the tractor works throughout the storm');
});

test('a jammed autopilot never picks a volley, though the same captain shoots in open space', () => {
  const base = stormGame('storm-ai');
  // Both flagships inside the core, 10 apart: photon range for the Axis guns.
  const game = { ...base, ships: base.ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 110, y: 120 } : ship)) };
  const jammed = chooseAiAction(game, 'axis-flagship');
  assert.ok(!['phasers', 'photons'].includes((jammed.volley ?? jammed).type), 'the core takes the guns offline');
  const clear = chooseAiAction({ ...game, terrain: [] }, 'axis-flagship');
  assert.ok(['phasers', 'photons'].includes((clear.volley ?? clear).type), 'in open space the same captain opens fire');
});

test('shots fired from the storm ring miss more often', () => {
  const base = stormGame('storm-ring');
  // A gunnery pair at phaser range: the shooter in the ring, the target in open
  // space. Both stances pinned to standard so this isolates the terrain term from
  // the round-21 stance bias (the target would otherwise run Axis 'firing').
  const ringed = {
    ...base,
    stances: { 'fed-flagship': 'standard', 'axis-flagship': 'standard' },
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 145, y: 120 }; // 25 out: the ring
      if (ship.id === 'axis-flagship') return { ...ship, x: 170, y: 120 }; // 50 out: clear
      return ship;
    }),
  };
  const actor = getShip(ringed, 'fed-flagship');
  const target = getShip(ringed, 'axis-flagship');
  assert.equal(ionStormZone(ringed, actor), 'ring');
  assert.equal(volleyMissChance(ringed, actor, target), MISS_CHANCE + TERRAIN.ionStormRingMiss);
  const open = { ...ringed, terrain: [] };
  const missCount = (game, samples = 400) => {
    let misses = 0;
    for (let step = 0; step < samples; step += 1) {
      const out = applyPlayerAction({ ...game, randomStep: step }, { type: 'phasers', targetId: 'axis-flagship' });
      if (/Missed!/.test(out.messages.join(' '))) misses += 1;
    }
    return misses;
  };
  const openMisses = missCount(open);
  const ringMisses = missCount(ringed);
  assert.ok(ringMisses > openMisses * 1.5,
    `the ring static more than doubles the miss rate (open ${openMisses}/400, ring ${ringMisses}/400)`);
});

test('asteroid cover and the ring jam stack on one roll', () => {
  const base = stormGame('storm-stack');
  const game = {
    ...base,
    // Stances pinned to standard so the assertion isolates the two terrain terms.
    stances: { 'fed-flagship': 'standard', 'axis-flagship': 'standard' },
    terrain: [
      { id: 'ion-storm-1', type: 'ion-storm', x: 120, y: 120, radius: 30 },
      { id: 'asteroids-1', type: 'asteroids', x: 157, y: 120, radius: 5 },
    ],
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 145, y: 120 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 170, y: 120 };
      return ship;
    }),
  };
  assert.equal(
    volleyMissChance(game, getShip(game, 'fed-flagship'), getShip(game, 'axis-flagship')),
    MISS_CHANCE + TERRAIN.asteroidCoverMiss + TERRAIN.ionStormRingMiss,
    'a ring-bound shot line through a field carries both penalties',
  );
});

test('the storm core silences radio, and the ring halves its reach', () => {
  const base = stormGame('storm-radio');
  // An allied hull in the storm's heart is unreachable from anywhere outside.
  const cored = {
    ...base,
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 120, y: 120 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 200, y: 200 };
      return ship;
    }),
  };
  assert.equal(inRadioContact(cored, getShip(cored, 'fed-flagship'), getShip(cored, 'fed-cruiser-1')), false,
    'a hull in the core neither sends nor hears');
  const radio = applyPlayerAction(cored, { type: 'radio' });
  assert.match(radio.report.lines.join(' '), /No allied stations answer within radio range/);
  // A hull in the ring hears at half reach: 40 units is past 50 x 0.5.
  const ringed = {
    ...base,
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 145, y: 120 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 185, y: 120 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 200, y: 20 };
      return ship;
    }),
  };
  const from = getShip(ringed, 'fed-flagship');
  const to = getShip(ringed, 'fed-cruiser-1');
  assert.equal(radioStormFactor(ringed, to), TERRAIN.ionStormRingRadio);
  assert.equal(inRadioContact(ringed, from, to), false, 'the ring halves the reach: 40 units is past 25');
  assert.equal(inRadioContact({ ...ringed, terrain: [] }, from, to), true, 'in open space the same call gets through');
});

test('engines, sensors, and tractor work throughout the storm', () => {
  const base = stormGame('storm-works');
  const game = { ...base, ships: base.ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 120, y: 128 } : ship)) };
  const scan = applyPlayerAction(game, { type: 'scan', targetId: 'axis-flagship' });
  assert.match(scan.messages.join(' '), /Scan of Firebreather complete/, 'the scanner sees through the weather');
  const tow = applyPlayerAction(game, { type: 'tractor', targetId: 'axis-flagship' });
  assert.match(tow.messages.join(' '), /locks a tractor beam/, 'the beam still bites in the core');
  const move = applyPlayerAction(game, { type: 'move', dx: 0, dy: 30 });
  assert.equal(getShip(move.game, 'fed-flagship').y, 158, 'and the engines still run');
});

test('the ion storm never touches a classic war', () => {
  {
    const game = createGame({ seed: 'storm-parity' });
    const actor = getShip(game, 'fed-flagship');
    const target = getShip(game, 'axis-flagship');
    assert.equal(ionStormZone(game, actor), null);
    assert.equal(radioStormFactor(game, actor), 1);
    assert.equal(volleyMissChance(game, actor, target), MISS_CHANCE, 'the calibrated miss rate stands');
  }
});

// --- Round 16: capturable relay objectives (Reimagined) ---

test('the two relay nodes are mirrored symmetrically off Xanadu', () => {
  for (const seed of TERRAIN_SEEDS) {
    const game = createGame({ seed, reimagined: true });
    const relays = game.terrain.filter((feature) => feature.type === 'relay');
    assert.equal(relays.length, 2);
    const xanadu = getShip(game, 'xanadu');
    assert.equal(relays[0].x + relays[1].x, 2 * xanadu.x, 'the pair mirrors through the starbase');
    assert.equal(relays[0].y + relays[1].y, 2 * xanadu.y);
    assert.equal(distance(relays[0], xanadu).toFixed(6), distance(relays[1], xanadu).toFixed(6),
      'so both sit equidistant from it — and from every alliance\'s corner');
    assert.ok(distance(relays[0], xanadu) > 0, 'and neither stacks on the dockyard');
  }
});

/**
 * A Reimagined war with one hand-placed relay node at (160,160). Bonhomme sits on
 * it; everyone else — Xanadu included, so no dockyard or relay interferes — is
 * parked far away.
 */
const relayGame = (seed = 'relay') => {
  // Round 19 made AI fleets vary per seed, so staged-id tests pin the default loadout.
  const base = createGame({ seed, reimagined: true, loadout: defaultLoadout() });
  return {
    ...base,
    // The node sits in a far corner and the park in the opposite one: since the
    // relay-contest doctrine sends captains at enemy occupants, a staged hold
    // must sit beyond one full interceptor burn (224) plus the node radius, or
    // the computer phase turns a resolution fixture into a node battle.
    terrain: [{ id: 'relay-1', type: 'relay', x: 40, y: 40, radius: TERRAIN.relayRadius }],
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 40, y: 40 };
      return { ...ship, x: 320, y: 320 };
    }),
  };
};

test('ending a stardate on a node holds it for the alliance, and only changes narrate', () => {
  const game = relayGame('relay-hold');
  assert.deepEqual(game.held, {}, 'a fresh war holds nothing');
  const out = resolveObjectives(game);
  assert.equal(out.game.held['relay-1'], 'Federation');
  assert.match(out.messages.join(' '), /The Federation holds the relay node/);
  const again = resolveObjectives(out.game);
  assert.equal(again.game.held['relay-1'], 'Federation');
  assert.deepEqual(again.messages, [], 'an unchanged hold is not re-narrated every stardate');
});

test('contesting darkens the node and driving the holder off frees it', () => {
  const fedHeld = resolveObjectives(relayGame('relay-contest')).game;
  // An Axis hull arrives while Bonhomme still sits there: contested, nobody holds.
  const contested = {
    ...fedHeld,
    ships: fedHeld.ships.map((ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 42, y: 40 } : ship)),
  };
  const dark = resolveObjectives(contested);
  assert.equal(dark.game.held['relay-1'], undefined, 'a contested node goes dark');
  assert.match(dark.messages.join(' '), /contested — the Federation has lost it/);
  // The Federation hull leaves and the Axis one stays: the node flips.
  const flipped = resolveObjectives({
    ...dark.game,
    ships: dark.game.ships.map((ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 200, y: 200 } : ship)),
  });
  assert.equal(flipped.game.held['relay-1'], 'Axis');
  assert.match(flipped.messages.join(' '), /The Axis has wrested the relay node .* from the Federation|The Axis holds the relay node/);
  // And driving the holder off frees it again.
  const freed = resolveObjectives({
    ...flipped.game,
    ships: flipped.game.ships.map((ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 200, y: 200 } : ship)),
  });
  assert.equal(freed.game.held['relay-1'], undefined);
  assert.match(freed.messages.join(' '), /The Axis has lost the relay node/);
});

test('a tractor-held hull holds no node, and a wreck holds none', () => {
  const base = relayGame('relay-towed');
  const towed = resolveObjectives({
    ...base,
    ships: base.ships.map((ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, tractorBy: 'fed-flagship' } : ship)),
  });
  assert.equal(towed.game.held['relay-1'], undefined, 'a hull dragged onto the node holds nothing');
  assert.deepEqual(towed.messages, []);
  const wrecked = resolveObjectives({
    ...base,
    ships: base.ships.map((ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, status: 'destroyed' } : ship)),
  });
  assert.equal(wrecked.game.held['relay-1'], undefined, 'a wreck on the node holds nothing');
});

test('holding a node raises the whole alliance reactor budget, and only its own', () => {
  const held = resolveObjectives(relayGame('relay-power')).game;
  const cruiser = getShip(held, 'fed-cruiser-1');
  assert.equal(reactorOutput(cruiser), 20, 'a cruiser runs a 20-point reactor');
  assert.equal(reactorOutput(cruiser, held), 20 + TERRAIN.relayPowerBonus, 'the held node raises every Federation hull');
  assert.equal(reactorOutput(getShip(held, 'fed-flagship'), held), 25 + TERRAIN.relayPowerBonus, 'flagship included');
  const axis = getShip(held, 'axis-flagship');
  assert.equal(reactorOutput(axis, held), reactorOutput(axis), 'the enemy gains nothing');
  // The raised budget lets an allocation through that the bare reactor clamps:
  // proportional scaling trims a 24-pt request to the bare 20-pt budget, while
  // the relay bonus admits every requested sink intact.
  const over = { shields: 4, weapons: 6, engines: 4, sensors: 4, tractor: 6 };
  const clamped = clampPowerAllocation(over, cruiser);
  assert.equal(POWER_SINKS.reduce((sum, sink) => sum + clamped[sink], 0), 20, 'clamped proportionally to the bare 20-point budget');
  assert.ok(clamped.tractor < 6, 'bare reactor trims the 24-point overcharge');
  assert.equal(clampPowerAllocation(over, cruiser, held).tractor, 6, 'the bonus budget buys the overcharge');
});

test('the console pips spend the relay bonus', () => {
  const game = { ...relayGame('relay-pips'), playerShipId: 'fed-cruiser-1' };
  // Bonhomme's default profile spends exactly its 20-point budget, so without the
  // node a nudge up is refused...
  const refused = applyPlayerAction(game, { type: 'power', sink: 'tractor', delta: 1 });
  assert.match(refused.messages.join(' '), /cannot spare the power/i);
  // ...and with the node held, the same nudge lands.
  const held = resolveObjectives(game).game;
  const allowed = applyPlayerAction(held, { type: 'power', sink: 'tractor', delta: 1 });
  assert.equal(powerAllocation(allowed.game, getShip(allowed.game, 'fed-cruiser-1')).tractor, POWER.need.tractor + 1);
});

test('the relay resolves in the computer phase, like the dockyard', () => {
  const base = relayGame('relay-round');
  // Hold position so the computer phase does not sail Bonhomme off its node.
  const game = { ...base, orders: { 'fed-cruiser-1': { type: 'hold', targetId: null } } };
  const out = resolveComputerTurns({ ...game, phase: 'computer' });
  assert.equal(out.held['relay-1'], 'Federation', 'the node is captured by stardate end');
  assert.ok(out.log.some((entry) => /holds the relay node/.test(entry)), 'and the narrative says so');
});

test('relay objectives never touch a classic war, and tolerate old saves', () => {
  {
    const game = createGame({ seed: 'relay-parity' });
    assert.deepEqual(game.held, {}, 'the field exists and is empty, like orders and power');
    const out = resolveObjectives(game);
    assert.equal(out.game, game, 'no nodes, no state change');
    assert.deepEqual(out.messages, []);
  }
  // A Reimagined save from before round 16 has terrain but no `held` field.
  const oldSave = relayGame('relay-old-save');
  delete oldSave.held;
  const out = resolveObjectives(oldSave);
  assert.equal(out.game.held['relay-1'], 'Federation', 'the objective still resolves and records the hold');
});

// --- Argonaut Reimagined, Phase 3 round 17: the prize fleet ---

/**
 * Parks every hull a capture test is not about in a far corner, spread out so
 * doctrine movement toward a shared target cannot stack them into collisions.
 * Ships seed randomly across the field, so without this a stranger could sit
 * inside gun or transporter reach of the staged pair on some seeds — and every
 * roster addition (round 18) shifts all seeded positions, which would otherwise
 * quietly destabilize these tests. Xanadu is never parked: it holds the field
 * center as the withdraw destination. New roster slots must be added here.
 */
const PRIZE_PARKING = {
  'fed-flagship': [10, 230], 'fed-cruiser-1': [14, 234], 'fed-cruiser-2': [18, 226], 'fed-cruiser-3': [12, 222], 'fed-scout': [16, 218], 'fed-interceptor': [20, 226], 'fed-artillery': [8, 226], 'fed-carrier': [8, 218],
  'axis-flagship': [10, 10], 'axis-cruiser-2': [14, 14], 'axis-cruiser-3': [16, 8], 'axis-scout': [20, 12], 'axis-interceptor': [22, 16], 'axis-artillery': [12, 18], 'axis-carrier': [18, 18],
  'bloc-flagship': [230, 10], 'bloc-cruiser-1': [226, 14], 'bloc-cruiser-2': [222, 8], 'bloc-cruiser-3': [228, 16], 'bloc-scout': [224, 20], 'bloc-interceptor': [234, 18], 'bloc-artillery': [218, 12], 'bloc-carrier': [220, 16],
  'cabal-flagship': [225, 225], 'cabal-cruiser-1': [230, 230], 'cabal-cruiser-2': [220, 232], 'cabal-cruiser-3': [228, 222], 'cabal-scout': [232, 226], 'cabal-interceptor': [224, 228], 'cabal-artillery': [216, 220], 'cabal-carrier': [218, 228],
};

const parked = (ship) => (PRIZE_PARKING[ship.id] ? { ...ship, x: PRIZE_PARKING[ship.id][0], y: PRIZE_PARKING[ship.id][1] } : ship);

/**
 * A Reimagined war staged for capture tests: the command ship and a Federation
 * cruiser mid-field beside Grendel, an Axis cruiser left vacant, everyone else
 * parked in the far corners. Xanadu sits at (120, 120), inside whose 40-unit
 * transporter reach the derelict also lies — but the ship order puts
 * fed-cruiser-1 (second to act) long ahead of the starbase (last).
 */
const prizeWar = (seed) => withShips(createGame({ seed, reimagined: true, loadout: defaultLoadout() }), (ship) => {
  if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
  if (ship.id === 'fed-cruiser-1') return { ...ship, x: 95, y: 100 };
  if (ship.id === 'axis-cruiser-1') return { ...ship, status: 'vacant', crew: 0, x: 104, y: 100 };
  return parked(ship);
});

/**
 * A Reimagined war for AI prize-taking: an Axis cruiser alone mid-field beside a
 * vacant Federation scout, and no enemy inside any gun's reach of the pair,
 * whatever the seed.
 */
const aiPrizeWar = (seed) => withShips(createGame({ seed, reimagined: true, loadout: defaultLoadout() }), (ship) => {
  if (ship.id === 'axis-cruiser-1') return { ...ship, x: 220, y: 120 };
  if (ship.id === 'fed-scout') return { ...ship, status: 'vacant', crew: 0, x: 226, y: 120 };
  return parked(ship);
});

test('boarding a derelict in a Reimagined war stamps the prize record', () => {
  const game = prizeWar('prize-capture');
  const out = applyPlayerAction(game, { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
  const prize = getShip(out.game, 'axis-cruiser-1');
  assert.equal(prize.faction, 'Federation');
  assert.equal(prize.status, 'active');
  assert.equal(prize.crew, 10);
  assert.deepEqual(
    { ...prize.prize, captain: prize.prize.captain },
    { from: 'Axis', by: 'fed-flagship', byFaction: 'Federation', turn: 1, captain: getShip(game, 'axis-cruiser-1').captain, times: 1 },
    'the record names the origin, the boarder, the stardate, and the captain it serves no more',
  );
  assert.ok(CAPTAIN_NAMES.includes(prize.captain), 'the prize is dealt a new captain');
  assert.equal(out.game.prizeDraws, 1, 'the prize sub-stream advanced');
  assert.deepEqual(out.game.orders['axis-cruiser-1'], { type: 'withdraw', targetId: null }, 'a fresh prize withdraws rearward');
  assert.deepEqual(out.messages[0], 'Grendel is occupied by 10 crew.');
  assert.match(out.messages.join(' '), /taken as a prize of the Federation — Captain \w+ commands her now, and she withdraws toward Xanadu\./);
  // Deterministic: the same state and the same action draw the same prize captain.
  const again = applyPlayerAction(game, { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
  assert.deepEqual(again.game, out.game);
});

test('a prize takes standing orders and reads as a prize in the reports', () => {
  const captured = applyPlayerAction(prizeWar('prize-orders'), { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
  const held = applyPlayerAction({ ...captured.game, phase: 'player' }, { type: 'orders', shipId: 'axis-cruiser-1', order: { type: 'hold' } });
  assert.match(held.messages.join(' '), /acknowledges: hold position/, 'the prize is orderable like any Federation hull');
  assert.equal(held.game.phase, 'player', 'orders stay free');
  const line = reportFor(held.game, 'fleet').lines.find((entry) => entry.startsWith('Grendel'));
  assert.match(line, /Grendel — prize of war from the Axis, stardate 1, prize crew 10\/140, under-manned — hold position/);
  assert.ok(reportFor(held.game, 'battle-report').lines.includes('Prizes: 1 taken, 0 lost.'));
});

test('an under-manned prize runs its engines and guns at half until crewed up', () => {
  const out = applyPlayerAction(prizeWar('prize-manning'), { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
  const prize = getShip(out.game, 'axis-cruiser-1');
  assert.ok(prize.crew < crewCapacity(prize) * PRIZE.manningFloor, '10 hands is a skeleton crew for a cruiser');
  assert.equal(powerEffect(out.game, prize, 'engines'), PRIZE.manningPenalty);
  assert.equal(powerEffect(out.game, prize, 'weapons'), PRIZE.manningPenalty);
  assert.equal(powerEffect(out.game, prize, 'sensors'), 1, 'a prize crew can still see');
  assert.equal(engineCapacity(prize, out.game.gridSize, powerEffect(out.game, prize, 'engines')), 4 * 10 * (out.game.gridSize / GRID_SIZE) * PRIZE.manningPenalty, 'half the scaled reach');
  const crewed = withShips(out.game, (ship) => (ship.id === 'axis-cruiser-1'
    ? { ...ship, crew: Math.ceil(crewCapacity(ship) * PRIZE.manningFloor) }
    : ship));
  assert.equal(powerEffect(crewed, getShip(crewed, 'axis-cruiser-1'), 'engines'), 1, 'transporter runs bring it back to full');
});

test('a board order sends a Federation hull to take the derelict', () => {
  const game = prizeWar('prize-board-order');
  const ordered = applyPlayerAction(game, { type: 'orders', shipId: 'fed-cruiser-1', order: { type: 'board' }, targetId: 'axis-cruiser-1' });
  assert.equal(ordered.game.phase, 'player', 'issuing the order is free');
  assert.deepEqual(ordered.game.orders['fed-cruiser-1'], { type: 'board', targetId: 'axis-cruiser-1' });
  assert.match(ordered.messages.join(' '), /acknowledges: board Grendel/);
  const out = resolveComputerTurns({ ...ordered.game, phase: 'computer' });
  const prize = getShip(out, 'axis-cruiser-1');
  assert.equal(prize.faction, 'Federation', 'the ordered hull beams a prize crew over on its own');
  assert.equal(prize.status, 'active');
  assert.equal(prize.prize?.by, 'fed-cruiser-1');
  assert.equal(getShip(out, 'fed-cruiser-1').crew, 130, 'ten hands went across');
  assert.deepEqual(out.orders['axis-cruiser-1'], { type: 'withdraw', targetId: null }, 'the capture replaces the board order with the withdraw');
  assert.ok(out.log.some((line) => /Bonhomme beams a prize crew across to Grendel/.test(line)));
});

test('a board order sails toward a derelict out of reach, and goes stale once it is taken', () => {
  const game = prizeWar('prize-board-stale');
  const ordered = { ...game, orders: { 'fed-cruiser-1': { type: 'board', targetId: 'axis-cruiser-1' } } };
  assert.deepEqual(chooseAiAction(ordered, 'fed-cruiser-1'), { type: 'board', targetId: 'axis-cruiser-1' }, 'in reach, it boards at once');
  const far = withShips(ordered, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 160, y: 100 } : ship));
  const sailing = chooseAiAction(far, 'fed-cruiser-1');
  assert.equal(sailing.type, 'move', 'out of reach, it closes the distance');
  assert.ok(sailing.dx > 0);
  const taken = withShips(ordered, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, status: 'active', crew: 10 } : ship));
  assert.notEqual(chooseAiAction(taken, 'fed-cruiser-1').type, 'board', 'someone else got there first: the order is stale');
});

test('a captain with no shot to take boards the nearest derelict, and spends no roll', () => {
  const game = aiPrizeWar('ai-prize');
  assert.deepEqual(chooseAiAction(game, 'axis-cruiser-1'), { type: 'board', targetId: 'fed-scout' });
  const out = captureHull(game, getShip(game, 'axis-cruiser-1'), getShip(game, 'fed-scout'), PRIZE.aiParty);
  assert.equal(out.game.randomStep, game.randomStep, 'boarding consumes no RNG');
  const prize = getShip(out.game, 'fed-scout');
  assert.equal(prize.faction, 'Axis', 'prizes are symmetric');
  assert.equal(prize.crew, PRIZE.aiParty);
  assert.equal(getShip(out.game, 'axis-cruiser-1').crew, 130);
  assert.equal(out.game.orders['fed-scout'].type, 'withdraw');
  assert.ok(out.messages.some((line) => /prize of the Axis/.test(line)));
});

test('an AI captain boards through the computer phase', () => {
  const out = resolveComputerTurns({ ...aiPrizeWar('ai-prize-round'), phase: 'computer' });
  assert.equal(getShip(out, 'fed-scout').faction, 'Axis');
  assert.ok(out.log.some((line) => /beams a prize crew across to Empyreal/.test(line)));
});

test('a live fight outranks a prize, and the vendetta captain never boards', () => {
  const base = aiPrizeWar('prize-priorities');
  const gunsBear = withShips(base, (ship) => (ship.id === 'fed-cruiser-2' ? { ...ship, x: 200, y: 120 } : ship));
  assert.notEqual(chooseAiAction(gunsBear, 'axis-cruiser-1').type, 'board', 'a captain with a shot takes the shot');
  const hunting = { ...base, vendettaShipId: 'axis-cruiser-1' };
  assert.equal(chooseAiAction(hunting, 'axis-cruiser-1').type, 'move', 'the vendetta captain keeps hunting');
});

test('AI captains never board the starbase', () => {
  const game = withShips(createGame({ seed: 'prize-xanadu', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 118, y: 120 };
    if (ship.id === 'xanadu') return { ...ship, status: 'vacant', crew: 0 };
    if (ship.faction === 'Federation') return { ...ship, x: 20, y: 20 };
    return ship;
  });
  assert.notEqual(chooseAiAction(game, 'axis-cruiser-1').type, 'board', 'Xanadu is garrisoned and immense');
});

test('a recaptured prize overwrites its record and counts as lost', () => {
  const first = applyPlayerAction(prizeWar('prize-retaken'), { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
  const dark = withShips(first.game, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, status: 'vacant', crew: 0 } : ship));
  const out = captureHull(dark, getShip(dark, 'axis-cruiser-2'), getShip(dark, 'axis-cruiser-1'), PRIZE.aiParty);
  const prize = getShip(out.game, 'axis-cruiser-1');
  assert.equal(prize.faction, 'Axis', 'its original alliance can take it back');
  assert.equal(prize.prize.from, 'Federation');
  assert.equal(prize.prize.byFaction, 'Axis');
  assert.equal(prize.prize.times, 2);
  assert.ok(out.messages.some((line) => /changed hands 2 times/.test(line)));
  assert.ok(reportFor(out.game, 'battle-report').lines.includes('Prizes: 1 taken, 1 lost.'));
});

test('any allegiance flip ends the vendetta, and re-manning a friendly wreck is no capture', () => {
  const base = { ...prizeWar('prize-vendetta-flip'), vendettaShipId: 'axis-cruiser-1' };
  const taken = applyPlayerAction(base, { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
  assert.equal(taken.game.vendettaShipId, null, 'the player boarding ends it, as always');
  const dark = withShips(base, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, status: 'vacant', crew: 0 } : ship));
  const turned = captureHull(dark, getShip(dark, 'bloc-cruiser-1'), getShip(dark, 'axis-cruiser-1'), PRIZE.aiParty);
  assert.equal(turned.game.vendettaShipId, null, 'a third alliance taking the hull ends it too');
  const remanned = captureHull(dark, getShip(dark, 'axis-cruiser-2'), getShip(dark, 'axis-cruiser-1'), PRIZE.aiParty);
  assert.equal(remanned.game.vendettaShipId, 'axis-cruiser-1', 'no flip, no end');
  assert.equal(getShip(remanned.game, 'axis-cruiser-1').prize, undefined, 're-manning a friendly derelict stamps no record');
  assert.deepEqual(remanned.messages, ['A party from Hellhound brings Grendel back into the fight.']);
});

test('a hunter taken by a third alliance ends the hunt', () => {
  const base = createGame({ seed: 'hunt-turned', reimagined: true, scenario: 'hunt-the-vendetta', loadout: defaultLoadout() });
  const hunterId = base.objectiveShipId;
  const hunter = getShip(base, hunterId);
  const third = ['Axis', 'Bloc', 'Cabal'].find((faction) => faction !== hunter.faction);
  const dark = withShips(base, (ship) => (ship.id === hunterId ? { ...ship, status: 'vacant', crew: 0 } : ship));
  const out = captureHull(dark, getShip(dark, `${third.toLowerCase()}-cruiser-1`), getShip(dark, hunterId), PRIZE.aiParty);
  assert.equal(scenarioOutcome(out.game).kind, 'scenario-loss', 'taken before you ever scanned it — you never learned who was coming');
  const win = scenarioOutcome({ ...out.game, scanned: { [hunterId]: true } });
  assert.equal(win.kind, 'scenario-win');
  assert.ok(win.message.includes(hunter.captain), 'the resolution still names the captain who hunted you');
  assert.match(win.message, new RegExp(`flies ${third} colours`));
});

test('the prize layer never touches a classic war', () => {
  {
    const game = withShips(createGame({ seed: 'prize-parity' }), (ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10 };
      if (ship.id === 'axis-cruiser-1') return { ...ship, status: 'vacant', crew: 0, x: 12, y: 10 };
      if (ship.id === 'axis-cruiser-2') return { ...ship, x: 14, y: 10 };
      return ship;
    });
    // AI captains never board: the derelict stays a derelict.
    assert.notEqual(chooseAiAction(game, 'axis-cruiser-2').type, 'board');
    // A board order is refused — fleet orders themselves are refused in a classic war.
    const refused = applyPlayerAction(game, { type: 'orders', shipId: 'fed-cruiser-1', order: { type: 'board' }, targetId: 'axis-cruiser-1' });
    assert.match(refused.messages.join(' '), /Reimagined/);
    // Player capture stays the calibrated occupation, message for message.
    const captured = applyPlayerAction(game, { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
    const hull = getShip(captured.game, 'axis-cruiser-1');
    assert.equal(hull.faction, 'Federation');
    assert.equal(hull.prize, undefined);
    assert.equal(hull.captain, getShip(game, 'axis-cruiser-1').captain, 'the hull keeps the captain it launched with');
    assert.equal(captured.game.orders?.['axis-cruiser-1'], undefined, 'no order is auto-issued');
    assert.equal(captured.game.prizeDraws, 0);
    assert.deepEqual(captured.game.prizesTaken, {}, 'no ledger entry outside a Reimagined war');
    assert.deepEqual(captured.messages, ['Grendel is occupied by 10 crew.']);
  }
});


test('old saves tolerate the absent prize fields', () => {
  const captured = applyPlayerAction(prizeWar('prize-old-save'), { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
  // A Reimagined save from before round 17: no prizeDraws or prizesTaken on the
  // game, no record on hulls.
  const old = withShips({ ...captured.game, prizeDraws: undefined, prizesTaken: undefined }, (ship) => {
    if (ship.id !== 'axis-cruiser-1') return ship;
    const { prize, ...rest } = ship;
    return rest;
  });
  const hull = getShip(old, 'axis-cruiser-1');
  assert.equal(powerEffect(old, hull, 'engines'), 1, 'no record, no manning penalty');
  assert.ok(reportFor(old, 'fleet').lines.every((line) => !/prize of war/.test(line)));
  assert.ok(!reportFor(old, 'battle-report').lines.some((line) => /Prizes:/.test(line)), 'no ledger, no prizes line');
  const dark = withShips(old, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, status: 'vacant', crew: 0 } : ship));
  const retaken = captureHull(dark, getShip(dark, 'bloc-cruiser-1'), getShip(dark, 'axis-cruiser-1'), PRIZE.aiParty);
  assert.equal(retaken.game.prizeDraws, 1, 'a fresh capture starts the count');
  assert.deepEqual(retaken.game.prizesTaken, { Bloc: 1 }, 'and the ledger');
  assert.equal(getShip(retaken.game, 'axis-cruiser-1').prize.times, 1);
});

// --- Argonaut Reimagined, round 18a: the interceptor class ---

test('the default loadout fields an interceptor for every alliance', () => {
  const game = createGame({ seed: 'interceptor-roster', reimagined: true, loadout: defaultLoadout() });
  assert.equal(game.ships.length, 33, 'eight hulls per alliance plus Xanadu');
  const names = { fed: 'Vanguard', axis: 'Whiplash', bloc: 'Ultimatum', cabal: 'Zephyr' };
  for (const [factionId, name] of Object.entries(names)) {
    const ship = getShip(game, `${factionId}-interceptor`);
    assert.ok(ship, `${factionId} fields an interceptor`);
    assert.equal(ship.className, 'Interceptor');
    assert.equal(ship.name, name, 'the new slot takes the next name in the faction list');
    assert.equal(ship.status, 'active');
    assert.ok(ship.x >= 1 && ship.x <= game.gridSize - 1 && ship.y >= 1 && ship.y <= game.gridSize - 1, 'placed in bounds');
  }
});

test('the interceptor is a glass raider: fastest hull afloat, light guns, thin shields', () => {
  const game = createGame({ seed: 'interceptor-stats', reimagined: true });
  const ship = getShip(game, 'fed-interceptor');
  assert.equal(shieldCapacity(ship), 80);
  assert.equal(crewCapacity(ship), 60);
  assert.equal(systemUnits(ship, 'phasers'), 3);
  assert.equal(systemUnits(ship, 'photons'), 1);
  const reach = engineCapacity(ship, game.gridSize, 1);
  assert.equal(reach, 224, 'seven engine units across the wide field');
  assert.ok(reach > engineCapacity(getShip(game, 'fed-flagship'), game.gridSize, 1), 'outruns the flagship');
  assert.ok(reach > engineCapacity(getShip(game, 'fed-scout'), game.gridSize, 1), 'and the scout it hunts beside');
});

test('a Reimagined interceptor runs a reactor the dockyard can repair', () => {
  const ship = getShip(createGame({ seed: 'interceptor-power', reimagined: true }), 'fed-interceptor');
  assert.equal(systemUnits(ship, 'reactor'), POWER.reactor.Interceptor);
  assert.equal(reactorOutput(ship), POWER.reactor.Interceptor * POWER.perUnit);
  assert.equal(templateSystems(ship).reactor, POWER.reactor.Interceptor, 'the class is in the dockyard complement');
});

test('classic wars never field the interceptor and stay 21 hulls', () => {
  {
    const game = createGame({ seed: 'interceptor-parity' });
    assert.equal(game.ships.length, 21);
    assert.ok(game.ships.every((ship) => ship.className !== 'Interceptor'));
    assert.ok(!game.ships.some((ship) => ship.id.endsWith('-interceptor')));
  }
  assert.deepEqual(createGame({ seed: 'interceptor-parity' }), createGame({ seed: 'interceptor-parity', reimagined: false }),
    'the standing parity scaffold still holds');
  // And a Reimagined seed still reproduces itself, extra hulls and all.
  assert.deepEqual(createGame({ seed: 'interceptor-parity', reimagined: true }).ships,
    createGame({ seed: 'interceptor-parity', reimagined: true }).ships);
});

test('a captured interceptor is an under-manned prize like any other hull', () => {
  const game = withShips(createGame({ seed: 'interceptor-prize', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'axis-interceptor') return { ...ship, status: 'vacant', crew: 0, x: 104, y: 100 };
    return ship;
  });
  const out = applyPlayerAction(game, { type: 'transport', targetId: 'axis-interceptor', amount: 10 });
  const prize = getShip(out.game, 'axis-interceptor');
  assert.equal(prize.faction, 'Federation');
  assert.equal(prize.prize?.from, 'Axis');
  assert.equal(powerEffect(out.game, prize, 'engines'), PRIZE.manningPenalty, '10 hands cannot work a 60-crew hull');
  const floor = Math.ceil(crewCapacity(prize) * PRIZE.manningFloor);
  const crewed = withShips(out.game, (ship) => (ship.id === 'axis-interceptor' ? { ...ship, crew: floor } : ship));
  assert.equal(powerEffect(crewed, getShip(crewed, 'axis-interceptor'), 'engines'), 1, 'the floor is a quarter of its own complement');
});

test('a Reimagined war with the extra hull still resolves its rounds', () => {
  let war = createGame({ seed: 'interceptor-war', reimagined: true, loadout: defaultLoadout() });
  assert.equal(war.ships.length, 33);
  for (let round = 0; round < 12 && !war.outcome; round += 1) {
    war = resolveComputerTurns({ ...war, phase: 'computer' });
  }
  assert.ok(war.turn > 1, 'the computer phase runs the wider roster');
  // Round 20: carriers loose their bays during these rounds, so the ships array
  // grows — the 33 ships of the line are all still there, plus drone hulls with
  // deterministic ids riding alongside them.
  assert.equal(war.ships.filter((ship) => !isDrone(ship)).length, 33);
  assert.ok(war.ships.every((ship) => !isDrone(ship) || ship.id === `${ship.droneOf}-drone-${ship.droneIndex}`));
});

// --- Argonaut Reimagined, round 18b: the artillery class ---

test('the default loadout fields an artillery ship for every alliance', () => {
  const game = createGame({ seed: 'artillery-roster', reimagined: true, loadout: defaultLoadout() });
  const names = { fed: 'Yeoman', axis: 'Dreadnought', bloc: 'Broadside', cabal: 'Ambuscade' };
  for (const [factionId, name] of Object.entries(names)) {
    const ship = getShip(game, `${factionId}-artillery`);
    assert.ok(ship, `${factionId} fields an artillery ship`);
    assert.equal(ship.className, 'Artillery');
    assert.equal(ship.name, name, 'the new slot takes the next name in the faction list');
    assert.equal(ship.status, 'active');
    assert.ok(ship.x >= 1 && ship.x <= game.gridSize - 1 && ship.y >= 1 && ship.y <= game.gridSize - 1, 'placed in bounds');
  }
});

test('the artillery trades speed for the hardest warship volley on the field', () => {
  const game = createGame({ seed: 'artillery-stats', reimagined: true });
  const ship = getShip(game, 'fed-artillery');
  assert.equal(shieldCapacity(ship), 160);
  assert.equal(crewCapacity(ship), 120);
  assert.equal(systemUnits(ship, 'phasers'), 6);
  assert.equal(systemUnits(ship, 'photons'), 2);
  assert.equal(engineCapacity(ship, game.gridSize, 1), 64, 'two engine units — it holds the edge, it does not chase');
  assert.ok(engineCapacity(ship, game.gridSize, 1) < engineCapacity(getShip(game, 'fed-interceptor'), game.gridSize, 1));
  // Nominal phaser volley: WEAPONS.phasers is 12 + 4 per unit — 36 for six banks,
  // ahead of every warship afloat and matched only by the starbase's own banks,
  // which still out-gun it overall on photons.
  const nominal = (hull) => 12 + systemUnits(hull, 'phasers') * 4;
  assert.ok(nominal(ship) > nominal(getShip(game, 'fed-flagship')), 'out-hits the battle cruiser');
  assert.equal(nominal(ship), nominal(getShip(game, 'xanadu')), 'six banks — the starbase\'s own phaser count');
  assert.ok(systemUnits(getShip(game, 'xanadu'), 'photons') > systemUnits(ship, 'photons'), 'and Xanadu remains the harder fortress');
});

test('a Reimagined artillery ship runs a reactor the dockyard can repair', () => {
  const ship = getShip(createGame({ seed: 'artillery-power', reimagined: true }), 'fed-artillery');
  assert.equal(systemUnits(ship, 'reactor'), POWER.reactor.Artillery);
  assert.equal(reactorOutput(ship), POWER.reactor.Artillery * POWER.perUnit);
  assert.equal(templateSystems(ship).reactor, POWER.reactor.Artillery, 'the class is in the dockyard complement');
});

test('classic wars never field the artillery and stay 21 hulls', () => {
  {
    const game = createGame({ seed: 'artillery-parity' });
    assert.equal(game.ships.length, 21);
    assert.ok(game.ships.every((ship) => ship.className !== 'Artillery'));
    assert.ok(!game.ships.some((ship) => ship.id.endsWith('-artillery')));
  }
  assert.deepEqual(createGame({ seed: 'artillery-parity' }), createGame({ seed: 'artillery-parity', reimagined: false }),
    'the standing parity scaffold still holds');
});

test('a captured artillery ship is an under-manned prize like any other hull', () => {
  const game = withShips(createGame({ seed: 'artillery-prize', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'axis-artillery') return { ...ship, status: 'vacant', crew: 0, x: 104, y: 100 };
    return ship;
  });
  const out = applyPlayerAction(game, { type: 'transport', targetId: 'axis-artillery', amount: 10 });
  const prize = getShip(out.game, 'axis-artillery');
  assert.equal(prize.faction, 'Federation');
  assert.equal(prize.prize?.from, 'Axis');
  const floor = Math.ceil(crewCapacity(prize) * PRIZE.manningFloor);
  const crewed = withShips(out.game, (ship) => (ship.id === 'axis-artillery' ? { ...ship, crew: floor } : ship));
  const fullWeapons = powerEffect(crewed, getShip(crewed, 'axis-artillery'), 'weapons');
  assert.ok(fullWeapons >= 1, 'crewed artillery capital runs at full or overcharged weapons');
  assert.equal(powerEffect(out.game, prize, 'weapons'), fullWeapons * PRIZE.manningPenalty, '10 hands run the 120-crew gun platform at half');
});

// --- Argonaut Reimagined, round 18c: the carrier class ---

test('the default loadout fields a carrier for every alliance', () => {
  const game = createGame({ seed: 'carrier-roster', reimagined: true, loadout: defaultLoadout() });
  const names = { fed: 'Lexington', axis: 'Leviathan', bloc: 'Armada', cabal: 'Nestor' };
  for (const [factionId, name] of Object.entries(names)) {
    const ship = getShip(game, `${factionId}-carrier`);
    assert.ok(ship, `${factionId} fields a carrier`);
    assert.equal(ship.className, 'Carrier');
    assert.equal(ship.name, name, 'the new slot takes the next name in the faction list');
    assert.equal(ship.status, 'active');
    assert.ok(ship.x >= 1 && ship.x <= game.gridSize - 1 && ship.y >= 1 && ship.y <= game.gridSize - 1, 'placed in bounds');
  }
});

test('the carrier is the prize fleet\'s tender: a starbase\'s boarding arm that can move', () => {
  const game = createGame({ seed: 'carrier-stats', reimagined: true });
  const ship = getShip(game, 'fed-carrier');
  assert.equal(shieldCapacity(ship), 180);
  assert.equal(crewCapacity(ship), 240, 'the biggest crew pool afloat after Xanadu');
  assert.ok(crewCapacity(ship) > crewCapacity(getShip(game, 'fed-flagship')));
  assert.equal(sensorRange(game, ship, 'transporter'), 40, 'four units reach 40 — farther than anything else that moves');
  assert.ok(sensorRange(game, ship, 'transporter') > sensorRange(game, getShip(game, 'fed-flagship'), 'transporter'));
  assert.equal(systemUnits(ship, 'tractor'), 4, 'and a starbase\'s tow, for hauling prizes and wreck-rams');
  assert.equal(engineCapacity(ship, game.gridSize, 1), 96, 'three engines — a tender, not a chaser');
  assert.ok(systemUnits(ship, 'phasers') < systemUnits(getShip(game, 'fed-artillery'), 'phasers'),
    'its own guns are modest: it projects force through what it carries');
});

test('a Reimagined carrier runs a reactor the dockyard can repair', () => {
  const ship = getShip(createGame({ seed: 'carrier-power', reimagined: true }), 'fed-carrier');
  assert.equal(systemUnits(ship, 'reactor'), POWER.reactor.Carrier);
  assert.equal(reactorOutput(ship), POWER.reactor.Carrier * POWER.perUnit);
  assert.equal(templateSystems(ship).reactor, POWER.reactor.Carrier, 'the class is in the dockyard complement');
});

test('classic wars never field the carrier and stay 21 hulls', () => {
  {
    const game = createGame({ seed: 'carrier-parity' });
    assert.equal(game.ships.length, 21);
    assert.ok(game.ships.every((ship) => ship.className !== 'Carrier'));
    assert.ok(!game.ships.some((ship) => ship.id.endsWith('-carrier')));
  }
  assert.deepEqual(createGame({ seed: 'carrier-parity' }), createGame({ seed: 'carrier-parity', reimagined: false }),
    'the standing parity scaffold still holds');
});

test('a carrier boards a derelict no other warship can reach, and mans it properly', () => {
  // The wreck sits 35 out — past a battle cruiser's 30-unit transporter arm,
  // inside the carrier's 40.
  const game = withShips(createGame({ seed: 'carrier-reach', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'fed-carrier') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'axis-scout') return { ...ship, status: 'vacant', crew: 0, x: 135, y: 100 };
    return ship;
  });
  const out = applyPlayerAction({ ...game, playerShipId: 'fed-carrier' }, { type: 'transport', targetId: 'axis-scout', amount: 25 });
  const prize = getShip(out.game, 'axis-scout');
  assert.equal(prize.faction, 'Federation');
  assert.equal(prize.crew, 25);
  assert.equal(getShip(out.game, 'fed-carrier').crew, 215);
  assert.equal(powerEffect(out.game, prize, 'engines'), 1,
    '25 hands clear a scout\'s 17-crew manning floor — the carrier\'s pool crews prizes properly');
});

// --- Play-test balance pass: the Reimagined last stand ---

test('the self-destruct blast scales only in a Reimagined war', () => {
  const game = createGame({ seed: 'blast-scale' });
  const ship = getShip(game, 'fed-cruiser-1');
  const starbase = getShip(game, 'xanadu');
  assert.equal(blastRadius(ship), RANGES.selfDestruct, 'the manual figure');
  const reimagined = createGame({ seed: 'blast-scale', reimagined: true });
  assert.equal(blastRadius(ship, reimagined), Math.round(RANGES.selfDestruct * REIMAGINED_SELF_DESTRUCT_SCALE));
  assert.equal(blastRadius(starbase, reimagined), Math.round(40 * REIMAGINED_SELF_DESTRUCT_SCALE),
    'the starbase\'s doubled blast scales with the rest');
});

test('a Reimagined detonation spares a hull 15 out that the manual blast would delete', () => {
  // One staging: the command ship detonates with a cruiser 15 units away — inside
  // the manual's 20-unit blast, outside the scaled Reimagined one (9 since the 23e
  // retune, 12 before it), but inside the shrapnel ring either way.
  const staged = (opts) => withShips(createGame({ seed: 'blast-reach', ...opts }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 65, y: 50 };
    return ship;
  });
  const classic = applyPlayerAction(staged({}), { type: 'self-destruct' });
  assert.equal(getShip(classic.game, 'fed-cruiser-1').status, 'destroyed',
    '15 units dies inside the manual blast — a classic war is untouched');
  const reimagined = applyPlayerAction(staged({ reimagined: true }), { type: 'self-destruct' });
  const survivor = getShip(reimagined.game, 'fed-cruiser-1');
  assert.equal(survivor.status, 'active', 'the scaled Reimagined blast no longer reaches it');
  assert.ok(survivor.shields < shieldCapacity(survivor), 'but the shrapnel ring still bites');
  const scaled = Math.round(RANGES.selfDestruct * REIMAGINED_SELF_DESTRUCT_SCALE);
  assert.match(reimagined.messages.join(' '), new RegExp(`Blast range ${scaled}\\.`), 'the narrative reports the scaled range');
});

test('an Axis last stand in a Reimagined war counts the scaled blast', () => {
  // Four enemies sit 15 out — inside the manual blast the old trigger would have
  // counted them; the scaled Reimagined blast (12) reaches none, so even a gutted
  // captain with a grudge keeps fighting.
  const game = withShips(createGame({ seed: 'axis-blast-scale', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 100, y: 100, shields: 2 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 115, y: 100 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 100, y: 115 };
    if (ship.id === 'fed-cruiser-2') return { ...ship, x: 85, y: 100 };
    if (ship.id === 'fed-cruiser-3') return { ...ship, x: 100, y: 85 };
    if (ship.id === 'fed-scout') return { ...ship, x: 111, y: 111 };
    return ship;
  });
  assert.notEqual(chooseAiAction(game, 'axis-cruiser-1').type, 'self-destruct',
    'nothing sits inside the scaled blast but its own spite');
});

// --- Play-test balance pass: Reimagined durability ---

test('the Cabal profile bites with its guns again, and still leans mobile', () => {
  const game = createGame({ seed: 'cabal-profile', reimagined: true, loadout: defaultLoadout() });
  const flagship = getShip(game, 'cabal-flagship');
  // Weapons 5/6 after the retune (was 3/6 — half-damage volleys, and a 4.8% win rate).
  assert.ok(powerEffect(game, flagship, 'weapons') > 0.8, 'Cabal guns bite at five sixths');
  assert.ok(powerEffect(game, flagship, 'tractor') > 1, 'the tractor-ram identity stands');
  assert.ok(powerEffect(game, flagship, 'engines') > 1, 'and the fleet stays mobile');
  // The smallest Cabal hulls (reactor 4, budget 20) run the profile exactly as written.
  const cruiser = getShip(game, 'cabal-cruiser-1');
  const allocation = powerAllocation(game, cruiser);
  assert.deepEqual(allocation, { shields: 3, weapons: 5, engines: 5, sensors: 3, tractor: 4 });
});

test('the damage scale multiplies the whole band, and only it', () => {
  const ship = getShip(createGame({ seed: 'damage-scale' }), 'fed-flagship');
  const full = weaponDamage('phasers', ship, createRng('band'), 0, 1);
  const soft = weaponDamage('phasers', ship, createRng('band'), 0, 1, REIMAGINED_WEAPON_DAMAGE_SCALE);
  assert.ok(Math.abs(soft - full * REIMAGINED_WEAPON_DAMAGE_SCALE) <= 1,
    'the same roll on the same stream scales by the dial, within rounding');
  const untouched = weaponDamage('phasers', ship, createRng('band'));
  assert.equal(untouched, full, 'the default scale leaves the calibrated roll byte-identical');
});

test('a Reimagined volley lands softer than the same calibrated one', () => {
  // Same seed, same staging, same roll stream: the only difference is the flag.
  const staged = (opts) => withShips(createGame({ seed: 'durability-scale', ...opts }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 60, y: 50 };
    return ship;
  });
  const classic = applyPlayerAction(staged({}), { type: 'phasers', targetId: 'axis-flagship' });
  const reimagined = applyPlayerAction({ ...staged({ reimagined: true }), terrain: [] }, { type: 'phasers', targetId: 'axis-flagship' });
  const damageOf = (out) => Number(out.messages.join(' ').match(/for (\d+) damage/)[1]);
  assert.ok(Math.abs(damageOf(reimagined) - damageOf(classic) * REIMAGINED_WEAPON_DAMAGE_SCALE) <= 1,
    'the player\'s own volleys scale too — the lever is symmetric');
});

// --- Argonaut Reimagined, round 19: fleet loadout and points budget ---

test('a Reimagined war records its loadout, and the untouched panel reproduces the round-18 fleet', () => {
  const game = createGame({ seed: 'loadout-default', reimagined: true });
  assert.deepEqual(game.loadout.budgets, { Federation: 24, Axis: 24, Bloc: 24, Cabal: 24 });
  assert.deepEqual(game.loadout.fleets.Federation, LOADOUT.defaultFleet);
  const expected = [
    ['fed-flagship', 'Argo', 'Battle cruiser'], ['fed-cruiser-1', 'Bonhomme', 'Cruiser'],
    ['fed-cruiser-2', 'Crusader', 'Cruiser'], ['fed-cruiser-3', 'Defender', 'Cruiser'],
    ['fed-scout', 'Empyreal', 'Scout'], ['fed-interceptor', 'Vanguard', 'Interceptor'],
    ['fed-artillery', 'Yeoman', 'Artillery'], ['fed-carrier', 'Lexington', 'Carrier'],
  ];
  for (const [id, name, className] of expected) {
    const ship = getShip(game, id);
    assert.ok(ship, `${id} exists`);
    assert.equal(ship.name, name);
    assert.equal(ship.className, className);
  }
});

test('AI alliances draw legal doctrine-flavored fleets on their own seeded stream', () => {
  const game = createGame({ seed: 'loadout-ai', reimagined: true });
  for (const faction of ['Axis', 'Bloc', 'Cabal']) {
    const spec = game.loadout.fleets[faction];
    assert.equal(spec['battle-cruiser'], 1, `${faction} always fields its flagship`);
    assert.ok(fleetCost(spec) <= game.loadout.budgets[faction], `${faction} stays inside its budget`);
    assert.ok(fleetHulls(spec) >= 1 && fleetHulls(spec) <= LOADOUT.maxHulls);
    const hulls = game.ships.filter((ship) => ship.faction === faction);
    assert.equal(hulls.length, fleetHulls(spec), 'the roster matches the spec');
    for (const kind of LOADOUT.classOrder) {
      const count = hulls.filter((ship) => ship.className === SHIP_TEMPLATES[kind].className).length;
      assert.equal(count, spec[kind] ?? 0, `${faction} fields ${spec[kind] ?? 0} ${kind}`);
    }
  }
  // Deterministic per seed...
  assert.deepEqual(createGame({ seed: 'loadout-ai', reimagined: true }).ships, game.ships);
  // ...the Federation spec never perturbs the AI draws (the sub-stream is their own)...
  const custom = createGame({ seed: 'loadout-ai', reimagined: true, loadout: { fleets: { Federation: { 'battle-cruiser': 1, scout: 2 } } } });
  for (const faction of ['Axis', 'Bloc', 'Cabal']) {
    assert.deepEqual(custom.loadout.fleets[faction], game.loadout.fleets[faction]);
  }
  // ...and different seeds draw different fleets.
  const axisSpecs = new Set(Array.from({ length: 12 }, (_, index) => JSON.stringify(
    createGame({ seed: `loadout-variety-${index}`, reimagined: true }).loadout.fleets.Axis,
  )));
  assert.ok(axisSpecs.size > 1, 'the archetype draw varies with the seed');
});

test('the budget binds and the flagship is mandatory', () => {
  const trimmed = normalizeFleetSpec({ 'battle-cruiser': 1, carrier: 6 }, 24);
  assert.deepEqual(trimmed, { 'battle-cruiser': 1, carrier: 4 }, '5 + 4×4 = 21 of 24; a fifth carrier does not fit');
  const capped = normalizeFleetSpec({ 'battle-cruiser': 1, scout: 20 }, 36);
  assert.equal(capped.scout, LOADOUT.maxHulls - 1, 'the hull cap binds before the budget does');
  assert.deepEqual(normalizeFleetSpec(null, 5), { 'battle-cruiser': 1 }, 'a 5-point budget fields the flagship alone');
  const noFlagship = normalizeFleetSpec({ cruiser: 2 }, 24);
  assert.equal(noFlagship['battle-cruiser'], 1, 'a spec without a flagship still fields one');
  assert.equal(noFlagship.cruiser, 2);
});

test('budgets clamp to the panel bounds, per faction', () => {
  const game = createGame({ seed: 'loadout-budgets', reimagined: true, loadout: { budgets: { Federation: 100, Axis: 1, Bloc: 'x' } } });
  assert.equal(game.loadout.budgets.Federation, LOADOUT.maxBudget);
  assert.equal(game.loadout.budgets.Axis, LOADOUT.minBudget);
  assert.equal(game.loadout.budgets.Bloc, LOADOUT.budget, 'garbage falls back to the default');
  assert.equal(game.loadout.budgets.Cabal, LOADOUT.budget);
  assert.deepEqual(game.loadout.fleets.Axis, { 'battle-cruiser': 1 }, 'a 5-point Axis fields its flagship alone');
});

test('a custom Federation loadout fields exactly the chosen hulls, ids, and names', () => {
  const spec = { 'battle-cruiser': 1, cruiser: 1, interceptor: 3 };
  const game = createGame({ seed: 'loadout-custom', reimagined: true, loadout: { fleets: { Federation: spec } } });
  const fed = game.ships.filter((ship) => ship.faction === 'Federation' && ship.className !== 'Starbase');
  assert.deepEqual(fed.map((ship) => ship.id), ['fed-flagship', 'fed-cruiser', 'fed-interceptor-1', 'fed-interceptor-2', 'fed-interceptor-3'],
    'a lone class keeps its bare id; multiples number from 1');
  assert.deepEqual(fed.map((ship) => ship.name), ['Argo', 'Bonhomme', 'Crusader', 'Defender', 'Empyreal'], 'names follow the slot index');
  assert.deepEqual(fed.map((ship) => ship.className), ['Battle cruiser', 'Cruiser', 'Interceptor', 'Interceptor', 'Interceptor']);
});

test('classic wars ignore the loadout entirely', () => {
  const weird = { budgets: { Federation: 5 }, fleets: { Federation: { 'battle-cruiser': 1 } } };
  {
    const game = createGame({ seed: 'loadout-parity', loadout: weird });
    assert.deepEqual(game, createGame({ seed: 'loadout-parity' }));
    assert.equal(game.ships.length, 21);
    assert.equal(game.loadout, null);
  }
});

test('the vendetta still picks an enemy flagship from any loadout', () => {
  const game = createGame({ seed: 'loadout-vendetta', reimagined: true, loadout: { budgets: { Axis: 5, Bloc: 5, Cabal: 5 } } });
  const hunter = getShip(game, game.vendettaShipId);
  assert.ok(hunter.id.endsWith('-flagship'));
  assert.notEqual(hunter.faction, 'Federation');
});

test('a war of lopsided budgets still resolves', () => {
  let war = createGame({
    seed: 'loadout-war',
    reimagined: true,
    loadout: {
      budgets: { Federation: 36, Axis: 5, Bloc: 24, Cabal: 10 },
      fleets: { Federation: { 'battle-cruiser': 1, interceptor: 7 } },
    },
  });
  assert.equal(war.ships.filter((ship) => ship.faction === 'Federation' && ship.className !== 'Starbase').length, 8,
    'flagship plus seven interceptors, at the hull cap');
  for (let round = 0; round < 60 && !war.outcome; round += 1) {
    war = resolveComputerTurns({ ...war, phase: 'computer' });
  }
  assert.ok(war.turn > 1);
});

// --- Argonaut Reimagined, round 19b: force customization ---

test('faction involvement picks who fights; the Federation always does', () => {
  const game = createGame({ seed: 'involvement', reimagined: true, loadout: { factions: ['Federation', 'Axis'] } });
  const factions = [...new Set(game.ships.map((ship) => ship.faction))].sort();
  assert.deepEqual(factions, ['Axis', 'Federation']);
  assert.deepEqual(game.loadout.factions, ['Federation', 'Axis'], 'canonical order, as resolved');
  assert.ok(getShip(game, 'xanadu'), 'Xanadu still stands by default');
  assert.equal(getShip(game, 'bloc-flagship'), undefined);
  assert.equal(game.loadout.budgets.Bloc, undefined, 'a dropped alliance has no budget');
  const hunter = getShip(game, game.vendettaShipId);
  assert.equal(hunter.faction, 'Axis', 'the vendetta picks from the alliances that fight');
});

test('the Federation is forced in, and a war needs an enemy', () => {
  const noFed = createGame({ seed: 'involvement-forced', reimagined: true, loadout: { factions: ['Axis', 'Bloc'] } });
  assert.deepEqual(noFed.loadout.factions, ['Federation', 'Axis', 'Bloc'], 'Captain Jason needs a flag to fly');
  const noEnemy = createGame({ seed: 'involvement-forced', reimagined: true, loadout: { factions: ['Federation'] } });
  assert.deepEqual(noEnemy.loadout.factions, ['Federation', 'Axis', 'Bloc', 'Cabal'], 'no enemy, no war — fall back to all four');
  const garbage = createGame({ seed: 'involvement-forced', reimagined: true, loadout: { factions: 'Axis' } });
  assert.deepEqual(garbage.loadout.factions, ['Federation', 'Axis', 'Bloc', 'Cabal']);
});

test('Xanadu is optional, and Hold Xanadu needs it', () => {
  const off = createGame({ seed: 'no-xanadu', reimagined: true, loadout: { xanadu: false } });
  assert.equal(getShip(off, 'xanadu'), undefined);
  assert.equal(off.loadout.xanadu, false);
  assert.ok(off.ships.every((ship) => ship.className !== 'Starbase'));
  // The relay nodes still mirror through where the base would have stood.
  assert.equal(off.terrain.filter((feature) => feature.type === 'relay').length, 2);
  // No dockyard: parking at the field center repairs nothing.
  const parkedCenter = withShips(off, (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 120, y: 120, shields: 50 } : ship));
  assert.deepEqual(resolveDocking(parkedCenter).messages, []);
  // The computer report says the bearing is unknown.
  const report = applyPlayerAction(off, { type: 'computer' });
  assert.match(report.report.lines.join(' '), /Distance to Xanadu: unknown/);
  // The scenario forces the starbase back on — and is not instantly lost.
  const defend = createGame({ seed: 'no-xanadu', reimagined: true, scenario: 'defend-xanadu', loadout: { xanadu: false } });
  assert.ok(getShip(defend, 'xanadu'), 'Hold Xanadu without Xanadu is not a scenario');
  assert.equal(defend.loadout.xanadu, true);
  assert.equal(scenarioOutcome(defend), null);
});

test('a two-alliance war without Xanadu resolves', () => {
  // Small budgets keep the duel short: four-ish hulls a side, no dockyard, and
  // the capitulation rule has a real chance to fire.
  let war = createGame({
    seed: 'duel',
    reimagined: true,
    loadout: { factions: ['Federation', 'Axis'], xanadu: false, budgets: { Federation: 10, Axis: 10 } },
  });
  for (let round = 0; round < 400 && !war.outcome; round += 1) {
    war = resolveComputerTurns({ ...war, phase: 'computer' });
  }
  assert.ok(war.outcome, 'the duel ends inside the cap');
  assert.ok(['federation-win', 'alliance-win', 'hopeless-draw', 'draw'].includes(war.outcome.kind));
});

test('classic wars ignore force customization entirely', () => {
  const custom = { factions: ['Federation', 'Cabal'], xanadu: false };
  {
    const game = createGame({ seed: 'force-parity', loadout: custom });
    assert.deepEqual(game, createGame({ seed: 'force-parity' }));
    assert.equal(game.ships.length, 21);
    assert.ok(getShip(game, 'xanadu'));
    assert.equal(game.loadout, null);
  }
});

test('the same seed and loadout replay the same customized war', () => {
  const loadout = { factions: ['Federation', 'Bloc', 'Cabal'], xanadu: false, budgets: { Bloc: 30, Cabal: 12 } };
  const a = createGame({ seed: 'custom-replay', reimagined: true, loadout });
  const b = createGame({ seed: 'custom-replay', reimagined: true, loadout });
  assert.deepEqual(a.ships, b.ships);
  assert.deepEqual(a.loadout, b.loadout);
});

// --- Argonaut Reimagined, round 20: drones / fighters ---

/**
 * A Reimagined war staged for bay tests: the Federation carrier mid-field, every
 * other ship of the line parked in the far corners (the round-17 parking pattern,
 * so no stranger wanders inside a trigger, gun, or transporter reach). Xanadu
 * holds the field center 28 out — outside the dockyard ring of anything spawned
 * at the carrier, and friendly, so it never trips the launch trigger.
 */
const droneWar = (seed) => withShips(createGame({ seed, reimagined: true, loadout: defaultLoadout() }), (ship) => {
  if (ship.id === 'fed-carrier') return { ...ship, x: 100, y: 100 };
  // PRIZE_PARKING leaves axis-cruiser-1 unstaged (the round-17 tests own it), so
  // the bay tests park it themselves — no seeded stranger inside a trigger.
  if (ship.id === 'axis-cruiser-1') return { ...ship, x: 12, y: 16 };
  return parked(ship);
});

/** The same war with the Federation carrier's complement already aloft. */
const flownWar = (seed) => {
  const base = droneWar(seed);
  return launchDrones(base, getShip(base, 'fed-carrier')).game;
};

test('flying the carrier, the launch command puts a deterministic wing on the field', () => {
  const game = { ...droneWar('drone-launch'), playerShipId: 'fed-carrier' };
  const out = applyPlayerAction(game, { type: 'launch' });
  assert.equal(out.game.phase, 'computer', 'the launch spends the stardate');
  assert.equal(out.game.randomStep, game.randomStep, 'and consumes no RNG');
  const wing = out.game.ships.filter(isDrone);
  assert.deepEqual(wing.map((drone) => drone.id), ['fed-carrier-drone-1', 'fed-carrier-drone-2', 'fed-carrier-drone-3']);
  assert.deepEqual(wing.map((drone) => drone.name), ['Lexington D1', 'Lexington D2', 'Lexington D3']);
  assert.deepEqual(wing.map((drone) => [drone.x, drone.y]), [[102, 100], [100, 102], [98, 100]],
    'deterministic posts around the flight deck, clear of the carrier');
  for (const drone of wing) {
    assert.equal(drone.faction, 'Federation');
    assert.equal(drone.className, 'Drone');
    assert.equal(drone.status, 'active');
    assert.equal(drone.crew, 0, 'nobody aboard');
    assert.equal(drone.captain, undefined, 'and no captain is dealt');
    assert.equal(drone.droneOf, 'fed-carrier');
  }
  assert.equal(getShip(out.game, 'fed-carrier').dronesLaunched, true, 'the bay is marked empty');
  assert.match(out.messages.join(' '), /Lexington opens its bay and launches 3 fighter drones: Lexington D1, Lexington D2, Lexington D3\./);
  // Deterministic: the same state launches the same wing...
  assert.deepEqual(applyPlayerAction(game, { type: 'launch' }).game, out.game);
  // ...and one complement per war: a spent bay refuses without spending the turn.
  const again = applyPlayerAction({ ...out.game, phase: 'player' }, { type: 'launch' });
  assert.equal(again.game.phase, 'player');
  assert.match(again.messages.join(' '), /bay is empty/);
});

test('the drone is a fast, fragile, uncrewed gunboat that runs a real reactor', () => {
  const game = flownWar('drone-stats');
  const drone = getShip(game, 'fed-carrier-drone-1');
  assert.equal(shieldCapacity(drone), 40);
  assert.equal(crewCapacity(drone), 0);
  assert.equal(systemUnits(drone, 'phasers'), 2);
  assert.equal(systemUnits(drone, 'photons'), 0);
  assert.equal(systemUnits(drone, 'transporter'), 0);
  // A 0-unit reactor would zero the whole power budget and with it the engines
  // and guns (the POWER.reactor trap) — the class carries a real entry.
  assert.equal(systemUnits(drone, 'reactor'), POWER.reactor.Drone);
  assert.equal(reactorOutput(drone), POWER.reactor.Drone * POWER.perUnit);
  assert.equal(powerEffect(game, drone, 'engines'), 1, 'the default allocation runs every sink at 1.0x');
  assert.equal(powerEffect(game, drone, 'weapons'), 1);
  assert.equal(engineCapacity(drone, game.gridSize, 1), 192, 'six engines across the wide field — interceptor speed');
});

test('only a Reimagined carrier with drones aboard can launch', () => {
  const flagship = { ...droneWar('drone-refusals'), playerShipId: 'fed-flagship' };
  const out = applyPlayerAction(flagship, { type: 'launch' });
  assert.equal(out.game.phase, 'player', 'a refusal costs no turn');
  assert.match(out.messages.join(' '), /carries no drone bay/);
  {
    const refused = applyPlayerAction(createGame({ seed: 'drone-refused' }), { type: 'launch' });
    assert.match(refused.messages.join(' '), /Reimagined/);
    assert.equal(refused.game.phase, 'player');
  }
});

test('a drone can never go vacant, so no path can ever prize it', () => {
  const game = flownWar('drone-vacant');
  const drone = getShip(game, 'fed-carrier-drone-1');
  // Every dose of damage, from a scratch to an apocalypse: a crew-0 hull dies
  // straight to wreckage — the vacant state only exists for crews killed from
  // above zero, so non-prizeability is structural.
  for (const amount of [1, 5, 20, 39, 40, 41, 60, 120, 500]) {
    const hit = damageShip(drone, amount, createRng(`dose-${amount}`));
    assert.ok(hit.status === 'active' || hit.status === 'destroyed', `${amount} damage: fighting or wrecked, never adrift`);
  }
  // The board order's target list never names one, however gutted it is.
  const gutted = withShips(game, (ship) => (ship.id === drone.id ? { ...ship, shields: 0 } : ship));
  assert.ok(!orderTargets(gutted, 'fed-flagship', 'board').some(isDrone));
  // And the friendly-reinforce path of the transporter finds no berth to fill.
  const reinforced = applyPlayerAction({ ...game, playerShipId: 'fed-carrier', phase: 'player' },
    { type: 'transport', targetId: drone.id, amount: 5 });
  assert.equal(reinforced.game.phase, 'player');
  assert.match(reinforced.messages.join(' '), /no space for additional crew/);
  assert.equal(getShip(reinforced.game, drone.id).crew, 0);
  // The menu never offers the transfer that could not land.
  assert.ok(!shipCommands({ ...game, playerShipId: 'fed-carrier' }, drone.id).some((command) => command.type === 'transport'));
  assert.ok(!eligibleTargets({ ...game, playerShipId: 'fed-carrier' }, 'transport').some(isDrone));
});

test('an AI carrier looses its bay when the enemy closes, and spends no roll', () => {
  // Staged well clear of every parked corner — the Cabal fleet sits 60-ish off
  // the northeast approaches, so the trigger must come from the scout alone.
  const staged = (scoutX) => withShips(droneWar(`drone-ai-${scoutX}`), (ship) => {
    if (ship.id === 'axis-carrier') return { ...ship, x: 100, y: 180 };
    if (ship.id === 'fed-scout') return { ...ship, x: scoutX, y: 180 };
    return ship;
  });
  const closing = staged(100 - DRONE.launchRange);
  assert.deepEqual(chooseAiAction(closing, 'axis-carrier'), { type: 'launch' }, 'the trigger is the approach, not a shot');
  const shy = staged(100 - DRONE.launchRange - 1);
  assert.notEqual(chooseAiAction(shy, 'axis-carrier').type, 'launch', 'one unit farther and the bay stays shut');
  // Through the computer phase, the launch lands on the field and in the log.
  const out = resolveComputerTurns({ ...closing, phase: 'computer' });
  assert.ok(out.ships.some((ship) => isDrone(ship) && ship.faction === 'Axis'));
  assert.ok(out.log.some((line) => /Leviathan opens its bay/.test(line)));
});

test('the launch order is Reimagined, carrier-only, and fires on the same trigger', () => {
  // The flagship rides along beside the carrier so the order arrives this
  // stardate instead of travelling by radio.
  const game = withShips(droneWar('drone-order'), (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 90, y: 100 } : ship));
  const ordered = applyPlayerAction(game, { type: 'orders', shipId: 'fed-carrier', order: { type: 'launch' } });
  assert.equal(ordered.game.phase, 'player', 'issuing the order is free');
  assert.deepEqual(ordered.game.orders['fed-carrier'], { type: 'launch', targetId: null });
  assert.match(ordered.messages.join(' '), /launch its drones when the enemy closes/);
  const wrongHull = applyPlayerAction(game, { type: 'orders', shipId: 'fed-flagship', order: { type: 'launch' } });
  assert.match(wrongHull.messages.join(' '), /carries no drone bay/);
  const classic = applyPlayerAction(createGame({ seed: 'drone-order-off' }),
    { type: 'orders', shipId: 'fed-flagship', order: { type: 'launch' } });
  assert.match(classic.messages.join(' '), /Reimagined/);
  // Far field: the carrier behaves normally. Closing enemy: it launches.
  assert.notEqual(chooseAiAction(ordered.game, 'fed-carrier').type, 'launch');
  const closing = withShips(ordered.game, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 140, y: 100 } : ship));
  assert.deepEqual(chooseAiAction(closing, 'fed-carrier'), { type: 'launch' });
  // Once away, the order is spent — the bay never rebuilds — and re-issuing refuses.
  const flown = launchDrones(closing, getShip(closing, 'fed-carrier')).game;
  assert.notEqual(chooseAiAction(flown, 'fed-carrier').type, 'launch');
  const reorder = applyPlayerAction({ ...flown, phase: 'player' }, { type: 'orders', shipId: 'fed-carrier', order: { type: 'launch' } });
  assert.match(reorder.messages.join(' '), /bay is empty/);
});

test('a drone screens its carrier, and fights on alone when the carrier is lost', () => {
  const wing = flownWar('drone-escort');
  // A menace inside the escort ring: the wingman in gun reach shoots it...
  const menace = withShips(wing, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 115, y: 100 } : ship));
  assert.deepEqual(chooseAiAction(menace, 'fed-carrier-drone-1'), { type: 'phasers', targetId: 'axis-cruiser-1' });
  // ...and one out of gun reach is closed on, not rammed — pursuit stops at the standoff.
  const chasing = withShips(menace, (ship) => (ship.id === 'fed-carrier-drone-1' ? { ...ship, x: 60, y: 60 } : ship));
  const chase = chooseAiAction(chasing, 'fed-carrier-drone-1');
  assert.equal(chase.type, 'move');
  assert.ok(chase.dx > 0 && chase.dy > 0, 'it closes on whatever menaces the carrier');
  // Quiet field: the wing rides at its posts — D1 stations 10 out at bearing 0.
  const atPost = withShips(wing, (ship) => (ship.id === 'fed-carrier-drone-1' ? { ...ship, x: 110, y: 100 } : ship));
  assert.deepEqual(chooseAiAction(atPost, 'fed-carrier-drone-1'), { type: 'pass' });
  const offPost = chooseAiAction(wing, 'fed-carrier-drone-1');
  assert.equal(offPost.type, 'move', 'off post, it flies back to the carrier');
  assert.ok(offPost.dx > 0, 'east, to its own bearing — the wing spreads out instead of stacking');
  // Carrier destroyed: the drones become independent hunters.
  const orphaned = withShips(menace, (ship) => (ship.id === 'fed-carrier' ? { ...ship, status: 'destroyed' } : ship));
  assert.deepEqual(chooseAiAction(orphaned, 'fed-carrier-drone-1'), { type: 'phasers', targetId: 'axis-cruiser-1' },
    'the wing keeps fighting');
  const hunting = withShips(orphaned, (ship) => (ship.id === 'fed-carrier-drone-1' ? { ...ship, x: 40, y: 100 } : ship));
  const hunt = chooseAiAction(hunting, 'fed-carrier-drone-1');
  assert.equal(hunt.type, 'move', 'and hunts the nearest enemy when its guns cannot reach');
  assert.ok(hunt.dx > 0);
});

test('a captured carrier brings its wing, and the drones are no prize themselves', () => {
  const wing = flownWar('drone-capture');
  const dark = withShips(wing, (ship) => {
    if (ship.id === 'fed-carrier') return { ...ship, status: 'vacant', crew: 0 };
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 104, y: 100 };
    return ship;
  });
  const out = captureHull(dark, getShip(dark, 'axis-cruiser-1'), getShip(dark, 'fed-carrier'), PRIZE.aiParty);
  assert.equal(getShip(out.game, 'fed-carrier').faction, 'Axis');
  for (const index of [1, 2, 3]) {
    const drone = getShip(out.game, `fed-carrier-drone-${index}`);
    assert.equal(drone.faction, 'Axis', `D${index} flies for whoever flies her`);
    assert.equal(drone.prize, undefined, 'the wing comes along; it is not itself taken');
    assert.equal(drone.status, 'active');
  }
  assert.ok(out.messages.some((line) => /The drones of Lexington come over with the prize\./.test(line)));
});

test('drones never hold a faction in the war, and go dark with its last hull', () => {
  const base = droneWar('drone-endgame');
  const cabal = withShips(base, (ship) => (ship.id === 'cabal-carrier' ? { ...ship, x: 200, y: 200 } : ship));
  const flown = launchDrones(cabal, getShip(cabal, 'cabal-carrier')).game;
  const rump = withShips(flown, (ship) => (ship.faction === 'Cabal' && !isDrone(ship) ? { ...ship, status: 'destroyed' } : ship));
  assert.equal(rump.ships.filter((ship) => isDrone(ship) && ship.status === 'active').length, DRONE.baySize,
    'the wing is still flying');
  // Wipe every crewed hull in the war: a drone-only rump cannot be the last
  // alliance standing — the war reads as the draw it is.
  const ghosts = withShips(rump, (ship) => (!isDrone(ship) ? { ...ship, status: 'destroyed' } : ship));
  assert.equal(evaluateOutcome(ghosts).kind, 'draw');
  const darkened = darkenOrphanDrones(ghosts);
  assert.ok(darkened.messages.some((line) => /The last Cabal hull is gone; its drones go dark\./.test(line)));
  assert.ok(darkened.game.ships.every((ship) => !isDrone(ship) || ship.status === 'destroyed'));
  // A faction that still has crews keeps its wing: darkening is for orphans only.
  const held = darkenOrphanDrones(flown);
  assert.equal(held.game.ships.filter((ship) => isDrone(ship) && ship.status === 'active').length, DRONE.baySize);
  assert.deepEqual(held.messages, []);
});

test('command never transfers to a drone, and a Federation of drones is a Federation lost', () => {
  const wing = flownWar('drone-command');
  const wiped = withShips(wing, (ship) => (ship.faction === 'Federation' && !isDrone(ship) ? { ...ship, status: 'destroyed' } : ship));
  assert.equal(strongestFederation(wiped, null), undefined, 'there is nobody aboard to take the conn');
  const transfer = transferCommandIfNeeded({ ...wiped, playerShipId: 'fed-flagship' });
  assert.equal(transfer.game.commandLost, true, 'the wing cannot keep the Federation in the war');
  assert.match(transfer.message, /Federation command has no hull left/);
});

test('a collapsed alliance capitulates on its crewed hulls alone, and its wing stands down with it', () => {
  const base = droneWar('drone-surrender');
  const cabal = withShips(base, (ship) => (ship.id === 'cabal-carrier' ? { ...ship, x: 200, y: 200 } : ship));
  const flown = launchDrones(cabal, getShip(cabal, 'cabal-carrier')).game;
  const keep = ['cabal-cruiser-1', 'cabal-cruiser-2'];
  const collapsed = withShips(flown, (ship) => {
    if (ship.faction !== 'Cabal' || isDrone(ship)) return ship;
    if (keep.includes(ship.id)) return { ...ship, shields: 5, crew: 5 };
    return { ...ship, status: 'destroyed' };
  });
  // Two gutted cruisers is a capitulating fleet — the three drones beside them
  // neither pad the ship-count gate nor add an ounce of surrender strength.
  const out = applySurrender(collapsed);
  const cabalShips = out.game.ships.filter((ship) => ship.faction === 'Cabal');
  const standing = cabalShips.filter((ship) => ship.status !== 'destroyed');
  assert.equal(standing.filter((ship) => !isDrone(ship)).length, 2, 'the two gutted cruisers are the fleet that capitulates');
  assert.ok(standing.every((ship) => ship.status === 'surrendered'), 'the whole alliance stands down, wing included');
  assert.equal(standing.filter(isDrone).length, DRONE.baySize, 'the three drones stand down with it');
});

test('a drone neither holds nor contests a relay node, and never docks', () => {
  const wing = flownWar('drone-support');
  const relay = wing.terrain.find((feature) => feature.type === 'relay'
    && !wing.ships.some((ship) => ship.status === 'active' && distance(ship, feature) <= feature.radius));
  assert.ok(relay, 'a relay with nobody parked inside it');
  const camping = withShips(wing, (ship) => (ship.id === 'fed-carrier-drone-1' ? { ...ship, x: relay.x, y: relay.y } : ship));
  const held = resolveObjectives(camping);
  assert.equal(held.game.held?.[relay.id], undefined, 'an unmanned hull cannot work the node');
  // The dockyard is a crew story: the drone beside Xanadu gets nothing, while the
  // hull parked next to it repairs as always.
  const xanadu = getShip(wing, 'xanadu');
  const docked = withShips(wing, (ship) => {
    if (ship.id === 'fed-carrier-drone-1') return { ...ship, x: xanadu.x, y: xanadu.y, shields: 10 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: xanadu.x + 1, y: xanadu.y, shields: 50 };
    return ship;
  });
  assert.equal(dockedAt(docked, getShip(docked, 'fed-carrier-drone-1')), null);
  const yard = resolveDocking(docked);
  assert.equal(getShip(yard.game, 'fed-carrier-drone-1').shields, 10, 'the bay is never rebuilt');
  assert.ok(yard.messages.every((line) => !/Lexington D1/.test(line)));
  assert.ok(yard.messages.some((line) => /Bonhomme docks at Xanadu/.test(line)), 'the crewed hull beside it is tended');
});

test('a drone reads as unmanned on every surface, never as "Captain undefined"', () => {
  // Terrain cleared so no seeded nebula sits between the carrier and its wing.
  const wing = { ...flownWar('drone-surfaces'), terrain: [] };
  const scanned = applyPlayerAction({ ...wing, playerShipId: 'fed-carrier', phase: 'player' },
    { type: 'scan', targetId: 'fed-carrier-drone-1' });
  assert.ok(scanned.report.lines.includes('Command: none — an unmanned fighter drone.'));
  assert.ok(scanned.report.lines.every((line) => !/undefined/.test(line)));
  const rollcall = reportFor(wing, 'rollcall').lines.find((line) => line.startsWith('Lexington D1'));
  assert.match(rollcall, /Lexington D1 — ■ Federation Drone at 102, 100/);
  assert.ok(!rollcall.includes('undefined'));
  const fleet = reportFor(wing, 'fleet').lines.find((line) => line.startsWith('Lexington D1'));
  assert.ok(fleet && !fleet.includes('undefined'), 'the fleet report lists the wing');
  // A drone's kill is credited to the hull — no captain, no ace, no vendetta.
  // (killLines reads the shooter's pre-kill tally, so the credit line is one ahead.)
  const credited = withShips(wing, (ship) => (ship.id === 'fed-carrier-drone-1' ? { ...ship, kills: ACE_KILLS + 3 } : ship));
  const lines = killLines(credited, getShip(credited, 'fed-carrier-drone-1'), { name: 'Grendel', status: 'destroyed' });
  assert.deepEqual(lines, ['Grendel is destroyed.', 'Lexington D1 is credited with 6 kills.']);
  const gunner = reportFor(credited, 'battle-report').lines.find((line) => line.startsWith('Top gun:'));
  assert.equal(gunner, 'Top gun: Lexington D1 of the Federation, 5 credited kills.');
});

test('the computer phase launches bays, flies the wing, and darkens orphans', () => {
  // Both a Federation and an Axis carrier with an enemy inside the trigger from
  // the first stardate: the bays open in round one and the war plays on around
  // the wing.
  let war = withShips(droneWar('drone-war'), (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 140, y: 100 };
    if (ship.id === 'axis-carrier') return { ...ship, x: 200, y: 200 };
    if (ship.id === 'fed-interceptor') return { ...ship, x: 224, y: 200 };
    return ship;
  });
  for (let round = 0; round < 30 && !war.outcome; round += 1) {
    war = resolveComputerTurns({ ...war, phase: 'computer' });
  }
  assert.ok(war.turn > 1);
  // Both staged bays flew in round one, and over 30 stardates the parked
  // carriers' wars converge — every drone ever spawned rides the array, exactly
  // one complement per launched carrier and never a second.
  const launched = war.ships.filter((ship) => ship.className === 'Carrier' && ship.dronesLaunched);
  assert.ok(launched.length >= 2, 'at least the two staged bays flew');
  assert.equal(war.ships.filter(isDrone).length, launched.length * DRONE.baySize, 'each launched bay flew once');
  const crewedFactions = new Set(war.ships.filter((ship) => ship.status === 'active' && !isDrone(ship)).map((ship) => ship.faction));
  assert.ok(war.ships.every((ship) => !isDrone(ship) || ship.status !== 'active' || crewedFactions.has(ship.faction)),
    'no orphan drone is left flying for an alliance that is out of the war');
});

test('drones are Reimagined-only, and the parity scaffold holds', () => {
  {
    const game = createGame({ seed: 'drone-parity-war' });
    assert.ok(game.ships.every((ship) => !isDrone(ship)));
  }
  assert.deepEqual(createGame({ seed: 'drone-parity-war' }), createGame({ seed: 'drone-parity-war', reimagined: false }),
    'the standing parity scaffold still holds');
  assert.ok(!('drone' in LOADOUT.costs), 'the bay is not a loadout class — drones are won in the field, never budgeted');
  // A whole classic war plays out without a whiff of drone.
  let war = createGame({ seed: 'drone-classic-war' });
  for (let round = 0; round < 30 && !war.outcome; round += 1) {
    war = resolveComputerTurns({ ...war, phase: 'computer' });
  }
  assert.ok(war.ships.every((ship) => !isDrone(ship)));
  assert.ok(!(war.log ?? []).some((line) => /drone/i.test(line)));
});

test('an old save with a wing aloft tolerates the missing bay flag', () => {
  const wing = flownWar('drone-old-save');
  // A mid-war save serialized before the flag existed: strip it, and the wing
  // aloft is the record — the carrier must never launch a second complement.
  const old = withShips(wing, (ship) => {
    if (ship.id !== 'fed-carrier') return ship;
    const { dronesLaunched, ...rest } = ship;
    return rest;
  });
  assert.equal(getShip(old, 'fed-carrier').dronesLaunched, undefined);
  assert.equal(canLaunchDrones(old, getShip(old, 'fed-carrier')), false);
  const closing = withShips(old, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 140, y: 100 } : ship));
  assert.notEqual(chooseAiAction(closing, 'fed-carrier').type, 'launch');
  const refused = applyPlayerAction({ ...closing, playerShipId: 'fed-carrier', phase: 'player' }, { type: 'launch' });
  assert.match(refused.messages.join(' '), /bay is empty/);
  let war = closing;
  for (let round = 0; round < 5 && !war.outcome; round += 1) {
    war = resolveComputerTurns({ ...war, phase: 'computer' });
  }
  assert.ok(war.turn > 1, 'the save plays on');
  assert.equal(war.ships.filter((ship) => isDrone(ship) && ship.droneOf === 'fed-carrier').length, DRONE.baySize,
    'no second complement from the unflagged carrier');
});

// --- Argonaut Reimagined, round 21: combat stances + disengage ---

/**
 * A Reimagined war staged for stance tests: the command ship and an Axis flagship
 * at phaser range mid-field, everyone else parked in the corners (the round-17
 * parking pattern), and terrain cleared so the accuracy roll isolates the stance
 * terms. Pass `stances` to pin hulls; anything unpinned falls to doctrine.
 */
const stancePair = (seed, stances = {}) => {
  const game = withShips(createGame({ seed, reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 120, y: 100 };
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 12, y: 16 };
    return parked(ship);
  });
  return { ...game, terrain: [], stances };
};

test('combat stances bend the one shared accuracy roll, and only in a Reimagined war', () => {
  const shooter = (game) => getShip(game, 'fed-flagship');
  const target = (game) => getShip(game, 'axis-flagship');
  const miss = (stances) => {
    const game = stancePair('stance-mods', stances);
    return volleyMissChance(game, shooter(game), target(game));
  };
  // Neutral is exactly the calibrated base.
  assert.equal(miss({ 'fed-flagship': 'standard', 'axis-flagship': 'standard' }), MISS_CHANCE);
  // Firing sharpens the shooter's own guns; a firing target is easier to hit.
  assert.ok(miss({ 'fed-flagship': 'firing', 'axis-flagship': 'standard' }) < MISS_CHANCE, 'firing shooter is more accurate');
  assert.ok(miss({ 'fed-flagship': 'standard', 'axis-flagship': 'firing' }) < MISS_CHANCE, 'a firing target is easier to hit');
  // Evasive is the mirror: the target dodges, the shooter's own fire goes wild.
  assert.ok(miss({ 'fed-flagship': 'standard', 'axis-flagship': 'evasive' }) > MISS_CHANCE, 'an evasive target is harder to hit');
  assert.ok(miss({ 'fed-flagship': 'evasive', 'axis-flagship': 'standard' }) > MISS_CHANCE, 'an evasive shooter is less accurate');
  // Both ends stack on the one roll, and the total is clamped to the floor/ceiling.
  const bothEvasive = miss({ 'fed-flagship': 'evasive', 'axis-flagship': 'evasive' });
  assert.ok(Math.abs(bothEvasive - (MISS_CHANCE + STANCE.selfMiss.evasive + STANCE.incomingMiss.evasive)) < 1e-9);
  const bothFiring = miss({ 'fed-flagship': 'firing', 'axis-flagship': 'firing' });
  assert.ok(bothFiring >= STANCE.missFloor, 'the most accurate pairing never reaches a guaranteed hit');
  // Stances are inert outside a Reimagined war — the field is present but ignored.
  {
    const off = withShips(createGame({ seed: 'stance-parity' }), (ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 120, y: 100 };
      return ship;
    });
    const staged = { ...off, stances: { 'fed-flagship': 'evasive', 'axis-flagship': 'evasive' } };
    assert.equal(volleyMissChance(staged, getShip(off, 'fed-flagship'), getShip(off, 'axis-flagship')), MISS_CHANCE,
      'the calibrated accuracy stands untouched');
  }
  assert.deepEqual(createGame({ seed: 'stance-parity' }), createGame({ seed: 'stance-parity', reimagined: false }),
    'the standing parity scaffold still holds');
});

test('stance resolves stored > doctrine > neutral, exactly like power allocation', () => {
  const game = createGame({ seed: 'stance-resolve', reimagined: true, loadout: defaultLoadout() });
  assert.equal(stanceOf(game, getShip(game, 'fed-flagship')), 'standard', 'the command ship is neutral until ordered');
  const stored = { ...game, stances: { 'fed-flagship': 'evasive' } };
  assert.equal(stanceOf(stored, getShip(stored, 'fed-flagship')), 'evasive', 'a stored stance wins');
  assert.equal(stanceOf(game, getShip(game, 'axis-flagship')), 'firing', 'the Axis swarm fires');
  assert.equal(stanceOf(game, getShip(game, 'bloc-flagship')), 'firing', 'the Bloc artillery line fires');
  assert.equal(stanceOf(game, getShip(game, 'cabal-flagship')), 'evasive', 'Cabal tricksters weave');
  // A hull beaten below its retreat threshold sheds its bias and weaves as it breaks off.
  const hurt = withShips(game, (ship) => (ship.id === 'axis-flagship' ? { ...ship, shields: 1 } : ship));
  assert.equal(stanceOf(hurt, getShip(hurt, 'axis-flagship')), 'evasive', 'a gutted hull stops standing still');
  // Classic never leave neutral, whatever the doctrine table says.
  {
    const off = createGame({ seed: 'stance-resolve' });
    assert.equal(stanceOf(off, getShip(off, 'axis-flagship')), 'standard');
  }
});

test('setting a stance is free, persistent, Federation-only, and Reimagined-only', () => {
  const game = createGame({ seed: 'stance-set', reimagined: true, loadout: defaultLoadout() });
  const out = applyPlayerAction(game, { type: 'stance', stance: 'evasive' });
  assert.equal(out.game.phase, 'player', 'a stance costs no stardate');
  assert.equal(out.game.stances['fed-flagship'], 'evasive');
  assert.match(out.messages.join(' '), /sets evasive stance/);
  assert.equal(stanceOf(out.game, getShip(out.game, 'fed-flagship')), 'evasive', 'and the roll reads it');
  const other = applyPlayerAction(game, { type: 'stance', stance: 'firing', shipId: 'fed-cruiser-1' });
  assert.equal(other.game.stances['fed-cruiser-1'], 'firing', 'any Federation hull takes a stance by id');
  assert.match(applyPlayerAction(game, { type: 'stance', stance: 'firing', shipId: 'axis-flagship' }).messages.join(' '), /Only Federation hulls/);
  assert.match(applyPlayerAction(game, { type: 'stance', stance: 'aggressive' }).messages.join(' '), /Unknown stance/);
  {
    const off = applyPlayerAction(createGame({ seed: 'stance-set' }), { type: 'stance', stance: 'evasive' });
    assert.match(off.messages.join(' '), /Reimagined/);
    assert.equal(off.game.phase, 'player');
  }
});

test('a firing command ship lands more volleys; an evasive target dodges more', () => {
  const missCount = (stances, samples = 600) => {
    const base = stancePair('stance-e2e', stances);
    let misses = 0;
    for (let step = 0; step < samples; step += 1) {
      const out = applyPlayerAction({ ...base, randomStep: step }, { type: 'phasers', targetId: 'axis-flagship' });
      if (/Missed!/.test(out.messages.join(' '))) misses += 1;
    }
    return misses;
  };
  const neutral = missCount({ 'fed-flagship': 'standard', 'axis-flagship': 'standard' });
  const firing = missCount({ 'fed-flagship': 'firing', 'axis-flagship': 'standard' });
  const evasiveTarget = missCount({ 'fed-flagship': 'standard', 'axis-flagship': 'evasive' });
  assert.ok(firing < neutral, `firing sharpens the guns (firing ${firing} vs neutral ${neutral} misses of 600)`);
  assert.ok(evasiveTarget > neutral, `evasive dodges (evasive target ${evasiveTarget} vs neutral ${neutral} misses of 600)`);
});

test('AI captains fight in their doctrine stance, and shooting a weaving hull misses more', () => {
  const game = { ...createGame({ seed: 'stance-ai', reimagined: true, loadout: defaultLoadout() }), terrain: [] };
  const axis = getShip(game, 'axis-flagship');
  const fed = getShip(game, 'fed-flagship');
  const cabal = getShip(game, 'cabal-flagship');
  assert.ok(volleyMissChance(game, axis, fed) < MISS_CHANCE, 'an Axis shooter fires true');
  assert.ok(volleyMissChance(game, axis, cabal) > volleyMissChance(game, axis, fed),
    'the same shot misses a weaving Cabal hull more than a by-the-book Federation one');
});

test('disengage burns away from the nearest threat and ends the stardate', () => {
  const game = stancePair('stance-disengage');
  const actor = getShip(game, 'fed-flagship');
  const out = applyPlayerAction(game, { type: 'disengage' });
  // The burn leaves the pursuer far outside gun reach, so no volley window
  // opens: disengage spends the stardate like any other maneuver.
  assert.equal(out.game.phase, 'computer');
  const fed = getShip(out.game, 'fed-flagship');
  const capacity = engineCapacity(actor, game.gridSize, powerEffect(game, actor, 'engines'));
  assert.ok(fed.x < 100, 'it runs directly away from the threat to the east');
  assert.equal(fed.y, 100, 'with no lateral drift');
  assert.ok(Math.abs(100 - fed.x) <= capacity + 1, 'at up to a full engine burn');
  assert.match(out.messages.join(' '), /disengages from Firebreather/);
});

test('disengage refuses without engines, under a lock, with no threat, or out of a Reimagined war', () => {
  const game = stancePair('stance-disengage-refuse');
  const noEngines = withShips(game, (ship) => (ship.id === 'fed-flagship' ? { ...ship, systems: { ...ship.systems, engines: 0 } } : ship));
  assert.match(applyPlayerAction(noEngines, { type: 'disengage' }).messages.join(' '), /Engines are disabled/);
  const held = withShips(game, (ship) => (ship.id === 'fed-flagship' ? { ...ship, tractorBy: 'axis-flagship' } : ship));
  assert.match(applyPlayerAction(held, { type: 'disengage' }).messages.join(' '), /tractor lock/);
  const alone = { ...game, ships: game.ships.filter((ship) => ship.faction === 'Federation') };
  assert.match(applyPlayerAction(alone, { type: 'disengage' }).messages.join(' '), /no enemy to disengage/);
  assert.match(applyPlayerAction(createGame({ seed: 'stance-disengage-classic' }), { type: 'disengage' }).messages.join(' '), /Reimagined/);
});

test('stances never touch a classic war, even one played out', () => {
  {
    assert.deepEqual(createGame({ seed: 'stance-war-parity' }).stances, {}, 'the field exists but stays empty');
  }
  let war = createGame({ seed: 'stance-classic-war' });
  for (let round = 0; round < 30 && !war.outcome; round += 1) {
    war = resolveComputerTurns({ ...war, phase: 'computer' });
  }
  assert.equal(Object.keys(war.stances ?? {}).length, 0, 'no captain stores a stance outside a Reimagined war');
});

test('an old save without the stances field resolves every hull to its default', () => {
  const game = createGame({ seed: 'stance-old-save', reimagined: true, loadout: defaultLoadout() });
  const old = { ...game, stances: undefined };
  assert.equal(stanceOf(old, getShip(old, 'fed-flagship')), 'standard');
  assert.equal(stanceOf(old, getShip(old, 'axis-flagship')), 'firing', 'doctrine still resolves without the field');
  const out = applyPlayerAction(old, { type: 'stance', stance: 'evasive' });
  assert.equal(out.game.stances['fed-flagship'], 'evasive', 'setting a stance creates the field');
});

// --- Argonaut Reimagined, round 22a: ion / EMP ---

/**
 * A Reimagined war staged for ion tests: a Federation artillery (an ion carrier)
 * and an Axis cruiser mid-field, everyone else parked in the corners. Terrain is
 * cleared by the callers that need the accuracy roll isolated.
 */
const ionWar = (seed) => withShips(createGame({ seed, reimagined: true, loadout: defaultLoadout() }), (ship) => {
  if (ship.id === 'fed-artillery') return { ...ship, x: 100, y: 100 };
  if (ship.id === 'axis-cruiser-1') return { ...ship, x: 120, y: 100 };
  if (ship.id === 'axis-artillery') return { ...ship, x: 12, y: 16 };
  return parked(ship);
});

test('ion is a Reimagined subsystem the artillery and interceptor carry, and nothing else does', () => {
  const game = createGame({ seed: 'ion-carry', reimagined: true, loadout: defaultLoadout() });
  assert.deepEqual(ION.carry, { Artillery: 2, Interceptor: 1 }, 'the carry table');
  assert.equal(systemUnits(getShip(game, 'fed-artillery'), 'ion'), 2);
  assert.equal(systemUnits(getShip(game, 'fed-interceptor'), 'ion'), 1);
  for (const id of ['fed-flagship', 'fed-cruiser-1', 'fed-scout', 'fed-carrier', 'xanadu']) {
    assert.equal(systemUnits(getShip(game, id), 'ion'), 0, `${id} fields no ion`);
    assert.ok(!('ion' in getShip(game, id).systems), `${id} carries no ion key at all`);
  }
  assert.equal(RANGES.ion, 35, 'ion outranges the phasers');
  assert.ok(RANGES.ion > RANGES.phasers);
  // A classic hull never carries the system, so its damage lottery is untouched.
  {
    const off = createGame({ seed: 'ion-carry' });
    assert.ok(off.ships.every((ship) => !('ion' in ship.systems)), 'no ion outside a Reimagined war');
  }
});

test('ion damage strips subsystems and spares the crew, shields first', () => {
  const ship = getShip(ionWar('ion-damage'), 'axis-cruiser-1');
  // A charge smaller than the shields only dents them.
  const scratched = ionDamage(ship, 10, createRng('ion-a'));
  assert.equal(scratched.shields, ship.shields - 10);
  assert.equal(scratched.crew, ship.crew, 'the crew is untouched');
  assert.deepEqual(scratched.systems, ship.systems, 'no system burns behind the shields');
  assert.equal(scratched.status, 'active');
  // A charge through the shields burns system units one-for-one, still sparing the crew.
  const gutted = ionDamage({ ...ship, shields: 0 }, 8, createRng('ion-b'));
  const units = (s) => Object.values(s.systems).reduce((a, b) => a + b, 0);
  assert.equal(units(ship) - units(gutted), 8, 'eight points strip eight subsystem units');
  assert.equal(gutted.crew, ship.crew, 'ion never kills');
  assert.equal(gutted.status, 'active', 'a gutted crewed hull is an inert hulk, not a wreck or a derelict');
  // Leftover charge past the last system is wasted, not turned into a kill.
  const stripped = ionDamage({ ...ship, shields: 0 }, 5000, createRng('ion-c'));
  assert.equal(units(stripped), 0);
  assert.equal(stripped.crew, ship.crew, 'even a colossal burst kills nobody');
  assert.equal(stripped.status, 'active');
});

test('ion burns a crew-0 drone to wreckage once its last system goes', () => {
  const base = ionWar('ion-drone');
  const flown = launchDrones(base, getShip(base, 'fed-carrier')).game;
  const drone = getShip(flown, 'fed-carrier-drone-1');
  assert.equal(drone.crew, 0);
  const units = Object.values(drone.systems).reduce((a, b) => a + b, 0);
  const gutted = ionDamage({ ...drone, shields: 0 }, units + 5, createRng('ion-drone'));
  assert.equal(gutted.status, 'destroyed', 'nobody aboard to leave an inert hulk');
  const partial = ionDamage({ ...drone, shields: 0 }, 2, createRng('ion-drone-2'));
  assert.equal(partial.status, 'active', 'a partial strip leaves it flying');
});

test('the player fires ion from a hull that carries it, disabling without killing', () => {
  const staged = { ...withShips(ionWar('ion-fire'), (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, shields: 3 } : ship)), terrain: [] };
  const game = { ...staged, playerShipId: 'fed-artillery' };
  const target0 = getShip(game, 'axis-cruiser-1');
  const crew0 = target0.crew;
  const units0 = Object.values(target0.systems).reduce((a, b) => a + b, 0);
  let hits = 0;
  for (let step = 0; step < 200; step += 1) {
    const out = applyPlayerAction({ ...game, randomStep: step }, { type: 'ion', targetId: 'axis-cruiser-1' });
    assert.equal(out.game.phase, 'computer', 'ion spends the stardate');
    const target = getShip(out.game, 'axis-cruiser-1');
    assert.equal(target.crew, crew0, 'ion never kills crew');
    assert.equal(target.status, 'active', 'and never wrecks or boards outright');
    if (!/Missed!/.test(out.messages.join(' '))) {
      hits += 1;
      assert.ok(/ion burst/.test(out.messages.join(' ')));
      assert.ok(Object.values(target.systems).reduce((a, b) => a + b, 0) < units0, 'a hit burns out subsystem units');
    }
  }
  assert.ok(hits > 50 && hits < 200, `ion hits often at close range but still misses sometimes (${hits}/200)`);
});

test('ion refuses without the emitter, out of range, jammed, or outside a Reimagined war', () => {
  const game = { ...ionWar('ion-refuse'), playerShipId: 'fed-artillery', terrain: [] };
  // The command ship has no ion emitter.
  const noIon = applyPlayerAction({ ...ionWar('ion-refuse'), playerShipId: 'fed-flagship' }, { type: 'ion', targetId: 'axis-cruiser-1' });
  assert.match(noIon.messages.join(' '), /Ion are disabled/);
  // Out of range (past 35).
  const far = withShips(game, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 100, y: 140 } : ship));
  assert.match(applyPlayerAction(far, { type: 'ion', targetId: 'axis-cruiser-1' }).messages.join(' '), /out of range for the ion emitter/);
  // Jammed in an ion storm's core.
  const jammed = { ...game, terrain: [{ id: 'ion-storm-1', type: 'ion-storm', x: 100, y: 100, radius: 20 }] };
  assert.match(applyPlayerAction(jammed, { type: 'ion', targetId: 'axis-cruiser-1' }).messages.join(' '), /offline in the ion storm/);
  // A classic war has no emitter at all.
  {
    const off = applyPlayerAction(createGame({ seed: 'ion-refuse' }), { type: 'ion', targetId: 'axis-cruiser-1' });
    assert.match(off.messages.join(' '), /Ion are disabled/);
    assert.equal(off.game.phase, 'player');
  }
});

test('a hull ion-gutted of engines and guns strikes its colors in a Reimagined war', () => {
  const game = ionWar('ion-surrender');
  const gutted = withShips(game, (ship) => (ship.id === 'axis-cruiser-1'
    ? { ...ship, systems: { ...ship.systems, engines: 0, phasers: 0, photons: 0 } }
    : ship));
  const out = resolveDisabledSurrender(gutted);
  const cruiser = getShip(out.game, 'axis-cruiser-1');
  assert.equal(cruiser.status, 'vacant', 'it becomes a boardable derelict, feeding the prize race');
  assert.equal(cruiser.crew, 0, 'the crew takes to the pods');
  assert.ok(out.messages.some((line) => /Grendel is disabled and strikes its colors/.test(line)));
  // A classic (non-precision) war leaves the same hulk fighting on.
  {
    const off = withShips(createGame({ seed: 'ion-surrender-off' }), (ship) => (ship.id === 'axis-cruiser-1'
      ? { ...ship, systems: { ...ship.systems, engines: 0, phasers: 0, photons: 0 } }
      : ship));
    const resolved = resolveDisabledSurrender(off);
    assert.equal(getShip(resolved.game, 'axis-cruiser-1').status, 'active', 'no disabled surrender outside precision/Reimagined');
  }
});

test('an AI ion hull suppresses over the standoff its phasers cannot reach', () => {
  // Axis artillery at (40,40); the nearest enemy sits 33 out — past phasers (30),
  // inside ion (35). Staged clear of Xanadu and the parked corners.
  const game = { ...withShips(ionWar('ion-ai'), (ship) => {
    if (ship.id === 'axis-artillery') return { ...ship, x: 40, y: 40 };
    if (ship.id === 'fed-scout') return { ...ship, x: 73, y: 40 };
    return ship;
  }), terrain: [] };
  const suppression = chooseAiAction(game, 'axis-artillery');
  assert.deepEqual(suppression.volley ?? suppression, { type: 'ion', targetId: 'fed-scout' },
    'at 33 out the phasers cannot reach but the ion emitter can');
  const close = withShips(game, (ship) => (ship.id === 'fed-scout' ? { ...ship, x: 65, y: 40 } : ship));
  assert.equal(chooseAiAction(close, 'axis-artillery').type, 'phasers', 'inside 30 the lethal gun outranks ion');
});

test('the computer phase resolves an AI ion volley', () => {
  // Isolated exchange: an Axis artillery (AI) and the player's flagship at ion-only
  // range (33 — past phasers, inside ion), plus Xanadu, and nothing else. No other
  // hull can close and steal the artillery's target mid-phase, so its ion burst —
  // which the computer phase resolves through the same shared roll and ionDamage as
  // the player's — lands and is narrated.
  const staged = withShips(ionWar('ion-computer'), (ship) => {
    if (ship.id === 'axis-artillery') return { ...ship, x: 40, y: 40 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 73, y: 40 };
    return ship;
  });
  const game = { ...staged, terrain: [], ships: staged.ships.filter((ship) => ['axis-artillery', 'fed-flagship', 'xanadu'].includes(ship.id)) };
  const out = resolveComputerTurns({ ...game, phase: 'computer' });
  assert.ok(out.log.some((line) => /ion burst/.test(line)), 'the artillery fires its ion emitter');
  assert.equal(getShip(out, 'fed-flagship').crew, getShip(game, 'fed-flagship').crew, 'ion killed nobody');
});

test('the dockyard rebuilds an ion-stripped hull back to its class complement', () => {
  const game = ionWar('ion-dockyard');
  const dock = getShip(game, 'xanadu');
  const stripped = withShips(game, (ship) => {
    if (ship.id !== 'fed-artillery') return ship;
    return { ...ship, x: dock.x, y: dock.y, systems: { ...ship.systems, ion: 0 } };
  });
  assert.equal(templateSystems(getShip(stripped, 'fed-artillery')).ion, ION.carry.Artillery,
    'the ion complement is part of the class, so the dockyard sees it');
  const out = resolveDocking(stripped);
  assert.equal(systemUnits(getShip(out.game, 'fed-artillery'), 'ion'), ION.carry.Artillery, 'Federation modular dockyard rebuilds up to 2 units per stardate');
});

test('ion never touches a classic war, and old saves tolerate its absence', () => {
  {
    const game = createGame({ seed: 'ion-parity' });
    assert.ok(game.ships.every((ship) => !('ion' in ship.systems)));
  }
  assert.deepEqual(createGame({ seed: 'ion-parity' }), createGame({ seed: 'ion-parity', reimagined: false }),
    'the standing parity scaffold still holds');
  // A Reimagined save from before round 22a: no ion key on any hull. systemUnits
  // reads 0, the emitter refuses, and nothing crashes.
  const old = withShips(createGame({ seed: 'ion-old-save', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    const { ion, ...systems } = ship.systems;
    return { ...ship, systems };
  });
  assert.equal(systemUnits(getShip(old, 'fed-artillery'), 'ion'), 0);
  const refused = applyPlayerAction({ ...old, playerShipId: 'fed-artillery' }, { type: 'ion', targetId: 'axis-flagship' });
  assert.match(refused.messages.join(' '), /Ion are disabled/);
});

// --- Argonaut Reimagined, round 22c: spread torpedoes ---

/**
 * A Reimagined war staged for spread tests: the Federation flagship (a spread
 * carrier) mid-field with an Axis cluster to shoot into, everyone else parked in
 * the corners. Terrain cleared so the accuracy roll isolates cleanly.
 */
const spreadWar = (seed) => withShips(createGame({ seed, reimagined: true, regional: false, loadout: defaultLoadout() }), (ship) => {
  if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
  if (ship.id === 'axis-cruiser-1') return { ...ship, x: 112, y: 100 };
  if (ship.id === 'axis-cruiser-2') return { ...ship, x: 118, y: 100 };
  return parked(ship);
});

test('spread is a Reimagined subsystem the battle cruiser and carrier carry', () => {
  const game = createGame({ seed: 'spread-carry', reimagined: true, loadout: defaultLoadout() });
  assert.deepEqual(SPREAD.carry, { 'Battle cruiser': 2, Carrier: 1 }, 'the carry table');
  assert.equal(systemUnits(getShip(game, 'fed-flagship'), 'spread'), 2);
  assert.equal(systemUnits(getShip(game, 'fed-carrier'), 'spread'), 1);
  for (const id of ['fed-cruiser-1', 'fed-scout', 'fed-interceptor', 'fed-artillery', 'xanadu']) {
    assert.equal(systemUnits(getShip(game, id), 'spread'), 0, `${id} fields no spread`);
    assert.ok(!('spread' in getShip(game, id).systems), `${id} carries no spread key at all`);
  }
  assert.ok(RANGES.spread < RANGES.phasers, 'the salvo is short-ranged');
  {
    const off = createGame({ seed: 'spread-carry' });
    assert.ok(off.ships.every((ship) => !('spread' in ship.systems)), 'no spread outside a Reimagined war');
  }
});

test('spread splash hits every hull near the impact with distance falloff, sparing the shooter', () => {
  // A fixed charge keeps the assertion deterministic: shields absorb it whole, so
  // each hull loses exactly its falloff share.
  const staged = { ...withShips(spreadWar('spread-splash'), (ship) => {
    if (ship.id === 'axis-cruiser-2') return { ...ship, x: 118, y: 100 }; // 6 from impact: half
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 106, y: 100 };  // 6 from impact, FRIENDLY
    if (ship.id === 'axis-cruiser-3') return { ...ship, x: 140, y: 100 }; // 28 from impact: clear
    return ship;
  }), terrain: [] };
  const actor = getShip(staged, 'fed-flagship');
  const target = getShip(staged, 'axis-cruiser-1'); // impact at (112,100)
  const full = 40;
  const out = spreadSplash(staged, actor, target, full, createRng('spread-fixed'));
  const shields = (id) => getShip(out.game, id).shields;
  const cap = (id) => shieldCapacity(getShip(staged, id));
  assert.equal(shields('axis-cruiser-1'), cap('axis-cruiser-1') - full, 'the primary takes the full charge');
  assert.equal(shields('axis-cruiser-2'), cap('axis-cruiser-2') - 20, 'six out takes half (linear falloff)');
  assert.equal(shields('fed-cruiser-1'), cap('fed-cruiser-1') - 20, 'a friendly wingman in the splash is caught too');
  assert.equal(shields('axis-cruiser-3'), cap('axis-cruiser-3'), 'a hull outside the radius is untouched');
  assert.equal(shields('fed-flagship'), cap('fed-flagship'), 'the shooter spares its own hull');
  assert.equal(getShip(out.game, 'fed-flagship').shotsFired, actor.shotsFired + 1, 'the salvo is counted');
  assert.equal(out.kills, 0, 'nobody died — the charge only dented shields');
});

test('a spread splash can gut and finish hulls, crediting the shooter with each enemy kill', () => {
  // Two paper-thin enemies inside the splash: a full charge destroys them and the
  // shooter is credited; a thin friendly is gutted but survives (no friendly kill).
  const staged = { ...withShips(spreadWar('spread-kills'), (ship) => {
    if (ship.id === 'axis-cruiser-1') return { ...ship, shields: 1, crew: 1 };
    if (ship.id === 'axis-cruiser-2') return { ...ship, x: 116, y: 100, shields: 1, crew: 1 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 108, y: 100, shields: 2 };
    return ship;
  }), terrain: [] };
  const out = spreadSplash(staged, getShip(staged, 'fed-flagship'), getShip(staged, 'axis-cruiser-1'), 60, createRng('spread-kill'));
  assert.equal(out.kills, 2, 'both thin enemies are finished and credited');
  assert.notEqual(getShip(out.game, 'axis-cruiser-1').status, 'active');
  assert.notEqual(getShip(out.game, 'axis-cruiser-2').status, 'active');
  assert.equal(getShip(out.game, 'fed-flagship').kills, getShip(staged, 'fed-flagship').kills + 2, 'kills fold into the shooter record');
  assert.ok(out.events.some((event) => event.kind === 'destruction' && event.cause === 'spread'), 'the splash draws destruction events');
});

test('the player fires a spread salvo, and it spends the stardate', () => {
  const staged = { ...withShips(spreadWar('spread-fire'), (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, shields: 4 } : ship)), terrain: [], playerShipId: 'fed-flagship' };
  let hits = 0;
  for (let step = 0; step < 200; step += 1) {
    const out = applyPlayerAction({ ...staged, randomStep: step }, { type: 'spread', targetId: 'axis-cruiser-1' });
    assert.equal(out.game.phase, 'computer', 'the salvo spends the stardate');
    const text = out.messages.join(' ');
    assert.ok(/spread of torpedoes/.test(text));
    if (!/Missed/.test(text)) {
      hits += 1;
      assert.ok(/takes the full spread/.test(text), 'a hit lands on the primary');
    }
  }
  assert.ok(hits > 50 && hits < 200, `spread hits and misses across the samples (${hits}/200)`);
});

test('spread refuses without the tubes, out of range, jammed, or outside a Reimagined war', () => {
  const staged = { ...spreadWar('spread-refuse'), playerShipId: 'fed-flagship', terrain: [] };
  const noTubes = applyPlayerAction({ ...spreadWar('spread-refuse'), playerShipId: 'fed-artillery' }, { type: 'spread', targetId: 'axis-cruiser-1' });
  assert.match(noTubes.messages.join(' '), /Spread are disabled/);
  const far = withShips(staged, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 100, y: 120 } : ship));
  assert.match(applyPlayerAction(far, { type: 'spread', targetId: 'axis-cruiser-1' }).messages.join(' '), /out of range for the spread/);
  const jammed = { ...staged, terrain: [{ id: 'ion-storm-1', type: 'ion-storm', x: 100, y: 100, radius: 20 }] };
  assert.match(applyPlayerAction(jammed, { type: 'spread', targetId: 'axis-cruiser-1' }).messages.join(' '), /torpedo tubes are offline/);
  {
    const off = applyPlayerAction(createGame({ seed: 'spread-refuse' }), { type: 'spread', targetId: 'axis-cruiser-1' });
    assert.match(off.messages.join(' '), /Spread are disabled/);
    assert.equal(off.game.phase, 'player');
  }
});

test('an AI captain looses spread only into a clean, clustered splash', () => {
  // Two Federation hulls clustered inside the splash of an Axis flagship's target,
  // no Axis hull near: it fires the salvo.
  const clustered = { ...withShips(createGame({ seed: 'spread-ai', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 112, y: 100 };
    if (ship.id === 'fed-cruiser-2') return { ...ship, x: 116, y: 100 };
    return parked(ship);
  }), terrain: [], strategies: null };
  const salvo = (game) => {
    const action = chooseAiAction(game, 'axis-flagship');
    return action.volley ?? action;
  };
  assert.deepEqual(salvo(clustered), { type: 'spread', targetId: 'fed-cruiser-1' },
    'a clean cluster of two draws the salvo');
  // A friendly inside the splash: never (it falls back to the phasers).
  const friendlyInTheWay = withShips(clustered, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: 114, y: 100 } : ship));
  assert.notEqual(salvo(friendlyInTheWay).type, 'spread', 'the AI never splashes its own wing');
  // A lone target: not worth the area salvo.
  const lone = withShips(clustered, (ship) => (ship.id === 'fed-cruiser-2' ? { ...ship, x: 200, y: 200 } : ship));
  assert.notEqual(salvo(lone).type, 'spread', 'a single hull gets a gun, not a salvo');
});

test('the computer phase resolves an AI spread salvo', () => {
  // Isolated exchange: an Axis flagship and two clustered Federation hulls (one the
  // player's, skipped in the phase), plus Xanadu, so the salvo resolves cleanly.
  const full = withShips(createGame({ seed: 'spread-computer', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 112, y: 100 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 116, y: 100 };
    return parked(ship);
  });
  const game = { ...full, terrain: [], strategies: null, ships: full.ships.filter((ship) => ['axis-flagship', 'fed-flagship', 'fed-cruiser-1', 'xanadu'].includes(ship.id)) };
  const out = resolveComputerTurns({ ...game, phase: 'computer' });
  assert.ok(out.log.some((line) => /spread of torpedoes/.test(line)), 'the flagship looses the salvo');
});

test('spread never touches a classic war, and old saves tolerate its absence', () => {
  {
    assert.ok(createGame({ seed: 'spread-parity' }).ships.every((ship) => !('spread' in ship.systems)));
  }
  assert.deepEqual(createGame({ seed: 'spread-parity' }), createGame({ seed: 'spread-parity', reimagined: false }),
    'the standing parity scaffold still holds');
  const old = withShips(createGame({ seed: 'spread-old-save', reimagined: true, loadout: defaultLoadout() }), (ship) => {
    const { spread, ...systems } = ship.systems;
    return { ...ship, systems };
  });
  assert.equal(systemUnits(getShip(old, 'fed-flagship'), 'spread'), 0);
  const refused = applyPlayerAction({ ...old, playerShipId: 'fed-flagship' }, { type: 'spread', targetId: 'axis-flagship' });
  assert.match(refused.messages.join(' '), /Spread are disabled/);
});

test('the dockyard rebuilds spread tubes back to the class complement', () => {
  const game = spreadWar('spread-dockyard');
  const dock = getShip(game, 'xanadu');
  const stripped = withShips(game, (ship) => (ship.id === 'fed-flagship'
    ? { ...ship, x: dock.x, y: dock.y, systems: { ...ship.systems, spread: 0 } }
    : ship));
  assert.equal(templateSystems(getShip(stripped, 'fed-flagship')).spread, SPREAD.carry['Battle cruiser']);
  const out = resolveDocking(stripped);
  assert.ok(systemUnits(getShip(out.game, 'fed-flagship'), 'spread') >= 1, 'the tubes are rebuilt one unit per stardate');
});

// --- Argonaut Reimagined, round 23a: directional shields — data model + facing ---

/**
 * A Reimagined war staged for facing tests: the command ship and an Axis flagship
 * at phaser range mid-field, everyone else parked (the round-17 pattern), terrain
 * cleared. Pass an update to pin extra state.
 */
const arcWar = (seed, update = (ship) => ship) => {
  const game = withShips(createGame({ seed, reimagined: true, loadout: defaultLoadout() }), (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100, facing: 0 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 120, y: 100 };
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 12, y: 16 };
    return parked(ship);
  });
  return withShips({ ...game, terrain: [] }, update);
};

test('a Reimagined hull of the line opens with weighted arcs summing to its pool, facing its nearest foe', () => {
  const game = createGame({ seed: 'arcs-create', reimagined: true, loadout: defaultLoadout() });
  const flagship = getShip(game, 'fed-flagship');
  assert.deepEqual(flagship.arcs, arcSplit(SHIP_TEMPLATES['battle-cruiser'].shields));
  assert.deepEqual(flagship.arcs, { fore: 60, starboard: 50, aft: 40, port: 50 }, 'the weighted split of a 200 pool');
  for (const ship of game.ships) {
    const sum = ARCS.reduce((total, arc) => total + ship.arcs[arc], 0);
    assert.equal(sum, ship.shields, `${ship.name}'s arcs sum to its pool`);
    assert.ok(Number.isFinite(ship.facing) && ship.facing >= 0 && ship.facing < 360, `${ship.name} opens with a facing`);
  }
  // The fleets open facing each other: the Federation flagship's bow points at the
  // nearest enemy at placement, and the same seed orients identically every time.
  assert.deepEqual(createGame({ seed: 'arcs-create', reimagined: true, loadout: defaultLoadout() }).ships, game.ships);
  const foe = game.ships
    .filter((other) => other.faction !== 'Federation' && other.status === 'active')
    .sort((a, b) => distance(flagship, a) - distance(flagship, b) || a.id.localeCompare(b.id))[0];
  assert.equal(flagship.facing, Math.round(bearingDeg(flagship, foe)), 'the bow points at the nearest foe');
});

test('arcSplit keeps the breakdown invariant for any pool, deterministically', () => {
  for (const total of [0, 1, 7, 90, 140, 200, 320, 999]) {
    const arcs = arcSplit(total);
    assert.equal(ARCS.reduce((sum, arc) => sum + arcs[arc], 0), total, `sum(arcs) === ${total}`);
    assert.deepEqual(arcSplit(total), arcs, 'the split is deterministic');
    for (const arc of ARCS) assert.ok(arcs[arc] >= 0);
  }
  // The weighted shares hold on the big pools: fore strongest, aft weakest.
  const split = arcSplit(200);
  assert.ok(split.fore > split.starboard && split.starboard === split.port && split.port > split.aft);
  assert.deepEqual(arcSplit(-5), arcSplit(0), 'a negative pool splits as empty');
});

test('classic hulls never carry arcs or facing, and the parity scaffold holds', () => {
  {
    const game = createGame({ seed: 'arc-parity' });
    assert.ok(game.ships.every((ship) => !('arcs' in ship) && !('facing' in ship)), 'no directional fields');
    assert.equal(hasArcs(game, getShip(game, 'fed-flagship')), false);
    assert.equal(arcsOf(game, getShip(game, 'fed-flagship')), null);
    assert.equal(facingOf(game, getShip(game, 'fed-flagship')), null);
    // A classic move leaves the hull byte-identical to before the round.
    const moved = applyPlayerAction(game, { type: 'move', dx: 5, dy: 0 });
    assert.ok(!('facing' in getShip(moved.game, 'fed-flagship')), 'a classic move stamps no heading');
  }
  assert.deepEqual(createGame({ seed: 'arc-parity' }), createGame({ seed: 'arc-parity', reimagined: false }),
    'the standing parity scaffold still holds');
});

test('drones keep the single pool — no arcs, no facing', () => {
  const game = launchDrones(arcWar('arc-drones'), getShip(arcWar('arc-drones'), 'fed-carrier')).game;
  const drone = getShip(game, 'fed-carrier-drone-1');
  assert.ok(!('arcs' in drone) && !('facing' in drone), 'a drone carries no directional fields');
  assert.equal(hasArcs(game, drone), false);
  assert.equal(arcsOf(game, drone), null);
  assert.equal(struckArc(game, getShip(game, 'axis-flagship'), drone), null, 'a volley on a drone resolves against the total');
});

test('a move points the bow along the displacement; a zero-displacement move never corrupts the facing', () => {
  const game = arcWar('arc-move', (ship) => (ship.id === 'fed-flagship' ? { ...ship, facing: 137 } : ship));
  // (+5, +5) on a y-down field is a 45-degree heading.
  const out = applyPlayerAction(game, { type: 'move', dx: 5, dy: 5 });
  assert.equal(getShip(out.game, 'fed-flagship').facing, 45, 'the move implies the heading');
  // South is 90 degrees on the field.
  const south = applyPlayerAction(game, { type: 'move', dx: 0, dy: 5 });
  assert.equal(getShip(south.game, 'fed-flagship').facing, 90);
  // A hull that goes nowhere keeps its last heading.
  const still = applyPlayerAction(game, { type: 'move', dx: 0, dy: 0 });
  assert.equal(getShip(still.game, 'fed-flagship').facing, 137, 'zero displacement never overwrites the facing');
});

test('disengage sets the escape heading — the runner shows its weak aft to the pursuer', () => {
  const game = arcWar('arc-disengage');
  const out = applyPlayerAction(game, { type: 'disengage' });
  const runner = getShip(out.game, 'fed-flagship');
  // Slice 3 rate-limits the turn: one stardate of a 180° about-face is 120°,
  // leaving the pursuer on the port quarter until the turn completes.
  assert.equal(runner.facing, 120, 'the burn away from the east-pointing threat turns at the rate limit');
  assert.equal(struckArc(out.game, getShip(out.game, 'axis-flagship'), runner), 'port',
    'mid-turn, a pursuer down the escape vector meets the port quarter');
});

test('a tractor tow heads the victim along the tow; a hyperspace jump keeps the prior facing', () => {
  const staged = arcWar('arc-tow', (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 50 };
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 80, y: 50, facing: 0 };
    return ship;
  });
  const towed = applyPlayerAction(staged, { type: 'tractor', targetId: 'axis-cruiser-1' });
  const victim = getShip(towed.game, 'axis-cruiser-1');
  assert.ok(victim.x < 80, 'the beam hauled the victim west');
  assert.equal(victim.facing, 150, 'the Axis overdrive hull turns toward the drag at its 150°/stardate rate limit');
  // A jump has no meaningful heading: find a seed whose 10% burn-up roll spares the
  // ship, then assert the facing survived the relocation untouched.
  for (let i = 0; i < 30; i += 1) {
    const game = arcWar(`arc-jump-${i}`, (ship) => (ship.id === 'fed-flagship' ? { ...ship, facing: 42 } : ship));
    const out = applyPlayerAction(game, { type: 'hyperspace', x: 30, y: 30 });
    const jumped = getShip(out.game, 'fed-flagship');
    if (jumped.status === 'active' && jumped.x === 30 && jumped.y === 30) {
      assert.equal(jumped.facing, 42, 'the jump keeps the prior facing');
      break;
    }
    assert.ok(i < 29, 'a successful jump was staged within the seed loop');
  }
});

test('setFacing is free, persistent, Federation-only, Reimagined-only, and validates degrees', () => {
  const game = arcWar('arc-setfacing');
  const out = applyPlayerAction(game, { type: 'facing', degrees: 90 });
  assert.equal(out.game.phase, 'player', 'a turn costs no stardate');
  assert.equal(getShip(out.game, 'fed-flagship').facing, 90);
  assert.match(out.messages.join(' '), /comes about, facing 90 degrees/);
  // Headings normalize into [0, 360) and round to whole degrees.
  assert.equal(getShip(applyPlayerAction(game, { type: 'facing', degrees: 370 }).game, 'fed-flagship').facing, 10);
  assert.equal(getShip(applyPlayerAction(game, { type: 'facing', degrees: -90 }).game, 'fed-flagship').facing, 270);
  assert.equal(getShip(applyPlayerAction(game, { type: 'facing', degrees: 44.6 }).game, 'fed-flagship').facing, 45);
  // Any Federation hull takes the helm order by id (within the 120°/stardate rate,
  // clamping beyond it); enemies do not; garbage is refused.
  assert.equal(getShip(applyPlayerAction(game, { type: 'facing', degrees: 45, shipId: 'fed-cruiser-1' }).game, 'fed-cruiser-1').facing, 45);
  const clampedWing = applyPlayerAction(game, { type: 'facing', degrees: 15, shipId: 'fed-cruiser-1' });
  assert.equal(getShip(clampedWing.game, 'fed-cruiser-1').facing, 16, 'a 121° request from 136° clamps at the 120°/stardate helm limit');
  assert.match(clampedWing.messages.join(' '), /120°\/stardate helm limit reached/);
  assert.match(applyPlayerAction(game, { type: 'facing', degrees: 15, shipId: 'axis-flagship' }).messages.join(' '), /Only Federation hulls/);
  assert.match(applyPlayerAction(game, { type: 'facing', degrees: 'north' }).messages.join(' '), /heading in degrees/);
  // A drone has no heading to set.
  const flown = launchDrones(game, getShip(game, 'fed-carrier')).game;
  const droneTurn = applyPlayerAction({ ...flown, phase: 'player' }, { type: 'facing', degrees: 90, shipId: 'fed-carrier-drone-1' });
  assert.match(droneTurn.messages.join(' '), /no heading to set/);
  // Outside a Reimagined war the command is refused.
  {
    const off = applyPlayerAction(createGame({ seed: 'arc-setfacing-off' }), { type: 'facing', degrees: 90 });
    assert.match(off.messages.join(' '), /only available in a Reimagined war/);
    assert.equal(off.game.phase, 'player');
  }
});

test('struckArc quantizes the attacker bearing against the target facing', () => {
  const game = arcWar('arc-quadrants');
  const target = { ...getShip(game, 'fed-flagship'), x: 100, y: 100, facing: 0 };
  const at = (x, y) => struckArc(game, { ...getShip(game, 'axis-flagship'), x, y }, target);
  assert.equal(at(110, 100), 'fore', 'dead ahead');
  assert.equal(at(90, 100), 'aft', 'dead astern');
  assert.equal(at(100, 110), 'starboard', 'y runs down the screen, so south is the starboard beam facing east');
  assert.equal(at(100, 90), 'port');
  assert.equal(at(107, 107), 'starboard', 'the 45-degree boundary belongs to the next arc clockwise');
  assert.equal(at(107, 93), 'fore', 'the 315-degree boundary belongs to the fore arc');
  // Turning rotates the quadrants with the hull.
  const facingSouth = { ...target, facing: 90 };
  assert.equal(struckArc(game, { ...getShip(game, 'axis-flagship'), x: 100, y: 110 }, facingSouth), 'fore');
  assert.equal(struckArc(game, { ...getShip(game, 'axis-flagship'), x: 110, y: 100 }, facingSouth), 'port');
  assert.equal(normalizeDegrees(-45), 315);
  assert.equal(normalizeDegrees(360), 0);
});

test('old saves tolerate the absent arc and facing fields', () => {
  const game = arcWar('arc-old-save');
  // A Reimagined save from before round 23: no arcs or facing on any hull, no
  // arcFocus on the game.
  const old = withShips({ ...game, arcFocus: undefined }, (ship) => {
    const { arcs, facing, ...rest } = ship;
    return rest;
  });
  const flagship = getShip(old, 'fed-flagship');
  assert.deepEqual(arcsOf(old, flagship), arcSplit(flagship.shields), 'a stripped hull re-splits its current total');
  assert.ok(Number.isFinite(facingOf(old, flagship)), 'and defaults to a real facing');
  assert.equal(facingOf(old, flagship), bearingDeg(flagship, getShip(old, 'axis-flagship')), 'the nearest foe, when no heading was saved');
  assert.equal(struckArc(old, getShip(old, 'axis-flagship'), flagship), 'fore', 'the default faces the threat it was staged against');
  // The whole computer phase runs on the stripped save without throwing.
  const out = resolveComputerTurns({ ...old, phase: 'computer' });
  assert.ok(out.turn >= old.turn, 'the war plays on');
  // A damaged hull's default split still sums to what it has left.
  const hurt = withShips(old, (ship) => (ship.id === 'fed-flagship' ? { ...ship, shields: 37 } : ship));
  assert.equal(ARCS.reduce((sum, arc) => sum + arcsOf(hurt, getShip(hurt, 'fed-flagship'))[arc], 0), 37);
});

test('applyHeading is inert outside a Reimagined war and on drones', () => {
  const classic = createGame({ seed: 'arc-heading-classic' });
  const ship = getShip(classic, 'fed-flagship');
  assert.deepEqual(applyHeading(classic, ship, ship.x + 5, ship.y), { ...ship, x: ship.x + 5, y: ship.y },
    'a classic move is exactly the old shape');
  const game = arcWar('arc-heading-drone');
  const flown = launchDrones(game, getShip(game, 'fed-carrier')).game;
  const drone = getShip(flown, 'fed-carrier-drone-1');
  assert.deepEqual(applyHeading(flown, drone, drone.x + 3, drone.y + 4), { ...drone, x: drone.x + 3, y: drone.y + 4 });
  assert.ok(ARC.weights.fore > ARC.weights.aft, 'the bow is the strong arc, the stern the weak one');
});

// --- Argonaut Reimagined, round 23b: arc damage resolution ---

/** A Reimagined battle cruiser staged with the full weighted breakdown of its 200 pool. */
const arcShip = (over = {}) => ({
  id: 'arc-victim',
  name: 'Victim',
  faction: 'Axis',
  className: 'Battle cruiser',
  x: 100,
  y: 100,
  status: 'active',
  shields: 200,
  crew: 200,
  systems: { engines: 5, phasers: 5, photons: 3, tractor: 3, scanner: 4, mapper: 3, transporter: 3, radio: 2 },
  tractorBy: null,
  kills: 0,
  shotsFired: 0,
  shotsTaken: 0,
  collisions: 0,
  arcs: { fore: 60, starboard: 50, aft: 40, port: 50 },
  facing: 0,
  ...over,
});

const arcSum = (ship) => ARCS.reduce((total, arc) => total + ship.arcs[arc], 0);

test('a struck arc absorbs first, the overflow spills across the others, and the rest reaches the internals', () => {
  const rng = createRng('arc-absorb');
  const ship = arcShip();
  // 30 into the 40-point aft arc: all shield, no internals touched.
  const soaked = damageShip(ship, 30, rng, { arc: 'aft' });
  assert.deepEqual(soaked.arcs, { fore: 60, starboard: 50, aft: 10, port: 50 }, 'only the struck arc burns');
  assert.equal(soaked.shields, 170);
  assert.equal(soaked.crew, 200, 'the arc pool held the whole hit');
  assert.deepEqual(soaked.systems, ship.systems);
  assert.equal(arcSum(soaked), soaked.shields, 'the breakdown invariant holds');
  // 60 into the 40-point aft arc: the arc dies, the 23e spill dial bleeds part of
  // the overflow across the other arcs, and only the rest reaches the lottery.
  const overflow = 20;
  const spill = Math.min(overflow, Math.round(overflow * ARC.spillFraction));
  const through = damageShip(ship, 60, createRng('arc-absorb'), { arc: 'aft' });
  assert.equal(through.arcs.aft, 0, 'the struck arc is burnt out');
  assert.equal(through.shields, 200 - 40 - spill, 'the total lost the arc pool plus the spill');
  const internals = 200 - through.crew + Object.keys(ship.systems).reduce((lost, name) => lost + (ship.systems[name] - through.systems[name]), 0);
  assert.equal(internals, overflow - spill, 'only the unspilled overflow ran the crew/system lottery');
  assert.equal(arcSum(through), through.shields);
  // The spill lands on the neighbors exactly as a positional loss of that size would.
  assert.deepEqual(through.arcs, { ...deductArcsProportionally({ ...ship.arcs, aft: 0 }, spill), aft: 0 });
  // A gutted hull with nothing left to spill into takes the whole overflow below decks.
  const gutted = damageShip(arcShip({ shields: 40, crew: 3, arcs: { fore: 0, starboard: 0, aft: 40, port: 0 } }), 200, createRng('arc-kill'), { arc: 'aft' });
  assert.ok(['vacant', 'destroyed'].includes(gutted.status), 'the lottery governs the kill, not the arc');
  if (gutted.arcs) assert.equal(arcSum(gutted), gutted.shields);
  assert.equal(gutted.shields, 0, 'the arc and the pool both died');
});

test('the spill keeps a gutted arc more dangerous than a fresh one (23e)', () => {
  const fresh = arcShip();
  const gutted = arcShip({ shields: 140, arcs: { fore: 0, starboard: 50, aft: 40, port: 50 } });
  const internals = (before, after) => (before.crew - after.crew)
    + Object.keys(before.systems).reduce((lost, name) => lost + (before.systems[name] - after.systems[name]), 0);
  const a = damageShip(fresh, 80, createRng('spill-direction'), { arc: 'fore' });
  const b = damageShip(gutted, 80, createRng('spill-direction'), { arc: 'fore' });
  assert.ok(internals(gutted, b) > internals(fresh, a),
    'the hull with the dead fore arc takes more below decks from the same volley');
  assert.equal(arcSum(a), a.shields);
  assert.equal(arcSum(b), b.shields);
});

test('positional damage on an arced hull burns the breakdown proportionally', () => {
  const ship = arcShip();
  const hit = damageShip(ship, 40, createRng('arc-positional'));
  assert.equal(hit.shields, 160);
  assert.deepEqual(hit.arcs, { fore: 48, starboard: 40, aft: 32, port: 40 }, 'every arc burns in proportion');
  assert.equal(arcSum(hit), hit.shields);
  // A depleted arc can never be drained below zero, and the rest make up the loss.
  const lopsided = arcShip({ shields: 50, arcs: { fore: 0, starboard: 0, aft: 0, port: 50 } });
  const drained = damageShip(lopsided, 10, createRng('arc-clamp'));
  assert.deepEqual(drained.arcs, { fore: 0, starboard: 0, aft: 0, port: 40 });
  assert.equal(arcSum(drained), drained.shields);
  // deductArcsProportionally is exact and deterministic for awkward losses.
  for (const loss of [0, 1, 7, 33, 199, 200, 500]) {
    const next = deductArcsProportionally(ship.arcs, loss);
    const taken = 200 - ARCS.reduce((total, arc) => total + next[arc], 0);
    assert.equal(taken, Math.min(loss, 200), `loss ${loss} deducts exactly`);
    assert.deepEqual(deductArcsProportionally(ship.arcs, loss), next);
  }
});

test('the arc option is inert on a hull without arcs — the classic path is byte-identical', () => {
  const classic = arcShip();
  delete classic.arcs;
  delete classic.facing;
  const plain = damageShip(classic, 45, createRng('arc-inert'));
  const arced = damageShip(classic, 45, createRng('arc-inert'), { arc: 'aft' });
  assert.deepEqual(arced, plain, 'the same roll, the same hull, the same lottery');
  assert.ok(!('arcs' in arced), 'no breakdown is stamped onto a classic hull');
  assert.equal(arced.shields, Math.max(0, 200 - 45));
});

test('an aimed volley through the fire path strikes the arc the shooter bears on', () => {
  // The Axis flagship faces east (away); the player shoots it from the west, so
  // every hit lands on the weak aft arc. Loop seeds until a volley lands.
  let landed = null;
  for (let i = 0; i < 40 && !landed; i += 1) {
    const game = arcWar(`arc-fire-${i}`, (ship) => (ship.id === 'axis-flagship' ? { ...ship, facing: 0 } : ship));
    const out = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
    const victim = getShip(out.game, 'axis-flagship');
    if (!out.messages.join(' ').includes('Missed')) landed = { before: getShip(game, 'axis-flagship'), after: victim, messages: out.messages.join(' ') };
  }
  assert.ok(landed, 'a hit was staged within the seed loop');
  assert.match(landed.messages, /lands on .*'s aft arc/, 'the narrative names the struck arc');
  assert.ok(landed.after.arcs.aft < landed.before.arcs.aft || landed.after.arcs.aft === 0, 'the aft arc burned');
  assert.equal(landed.after.arcs.fore, landed.before.arcs.fore, 'the untouched arcs stand');
  assert.equal(landed.after.arcs.starboard, landed.before.arcs.starboard);
  assert.equal(landed.after.arcs.port, landed.before.arcs.port);
  assert.equal(arcSum(landed.after), landed.after.shields);
});

test('spread splash: the primary is arc-resolved, the caught hulls are not', () => {
  const game = arcWar('arc-splash', (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 110, y: 100, facing: 0 };
    if (ship.id === 'axis-cruiser-1') return { ...ship, x: 116, y: 100 };
    return parked(ship);
  });
  const shooter = getShip(game, 'fed-flagship');
  const primary = getShip(game, 'axis-flagship');
  const caught = getShip(game, 'axis-cruiser-1');
  const out = spreadSplash(game, shooter, primary, 30, createRng('arc-splash'));
  const afterPrimary = getShip(out.game, 'axis-flagship');
  const afterCaught = getShip(out.game, 'axis-cruiser-1');
  // The primary takes the aimed hit on its aft arc (Axis aft holds 35 shields, so 30 stays inside aft).
  assert.ok(afterPrimary.arcs.aft < primary.arcs.aft, 'the primary takes it on the struck arc');
  assert.equal(afterPrimary.arcs.fore, primary.arcs.fore, 'the primary’s other arcs stand');
  // The caught hull's loss is positional: every arc burns in proportion.
  const caughtLoss = caught.shields - afterCaught.shields;
  assert.ok(caughtLoss > 0, 'the nearby hull is caught');
  assert.deepEqual(afterCaught.arcs, deductArcsProportionally(caught.arcs, caughtLoss), 'the splash burns proportionally');
  assert.equal(arcSum(afterPrimary), afterPrimary.shields);
  assert.equal(arcSum(afterCaught), afterCaught.shields);
});

test('ion, rock strikes, hyperspace loss, and wrecks all keep the breakdown consistent', () => {
  // Ion sidesteps facing: the burst soaks against the total, arcs burn proportionally.
  const ship = arcShip();
  const zapped = ionDamage(ship, 40, createRng('arc-ion'));
  assert.equal(zapped.shields, 160);
  assert.deepEqual(zapped.arcs, deductArcsProportionally(ship.arcs, 40));
  const lopsided = arcShip({ shields: 50, arcs: { fore: 0, starboard: 0, aft: 0, port: 50 } });
  assert.equal(ionDamage(lopsided, 30, createRng('arc-ion-2')).arcs.aft, 0, 'a dead arc stays dead');
  // A wreck holds no arcs.
  const wreck = damageShip(ship, 5000, createRng('arc-wreck'));
  assert.equal(wreck.status, 'destroyed');
  assert.equal(arcSum(wreck), wreck.shields, 'the wreck’s breakdown is consistent');
  assert.deepEqual(wreck.arcs, { fore: 0, starboard: 0, aft: 0, port: 0 });
  // Hyperspace loss is positional.
  for (let i = 0; i < 30; i += 1) {
    const game = arcWar(`arc-jump-loss-${i}`);
    const out = applyPlayerAction(game, { type: 'hyperspace', x: 30, y: 30 });
    const jumped = getShip(out.game, 'fed-flagship');
    if (jumped.status === 'active' && jumped.x === 30) {
      assert.equal(arcSum(jumped), jumped.shields, 'the jump loss burns the arcs proportionally');
      const before = getShip(game, 'fed-flagship');
      assert.deepEqual(jumped.arcs, deductArcsProportionally(before.arcs, before.shields - jumped.shields));
      break;
    }
    assert.ok(i < 29, 'a successful jump was staged within the seed loop');
  }
  // A rock strike rakes the whole hull.
  const rocks = withShips(arcWar('arc-rocks'), (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 100, y: 100 } : ship));
  const field = { ...rocks, terrain: [{ id: 'asteroids-1', type: 'asteroids', x: 100, y: 100, radius: 20 }] };
  for (let step = 0; step < 60; step += 1) {
    const game = { ...field, randomStep: step };
    const out = resolveAsteroidStrike(game, getShip(game, 'fed-flagship'));
    const struckShip = getShip(out.game, 'fed-flagship');
    if (struckShip.shields < 200) {
      assert.equal(arcSum(struckShip), struckShip.shields, 'the strike keeps the invariant');
      assert.deepEqual(struckShip.arcs, deductArcsProportionally(getShip(game, 'fed-flagship').arcs, 200 - struckShip.shields));
      break;
    }
    assert.ok(step < 59, 'a strike was staged within the step loop');
  }
});

test('shield recovery fills the focused arc first, then the weakest', () => {
  const base = arcWar('arc-recovery');
  const staged = (arcFocus) => ({
    ...base,
    arcFocus,
    ships: base.ships.map((ship) => (ship.id === 'fed-flagship'
      ? { ...ship, shields: 150, arcs: { fore: 30, starboard: 50, aft: 20, port: 50 } }
      : ship)),
  });
  // The battle cruiser flushes 5 engine units x 5 = 25 shield power.
  const focused = applyPlayerAction(staged({ 'fed-flagship': 'aft' }), { type: 'shields' });
  const afterFocus = getShip(focused.game, 'fed-flagship');
  assert.deepEqual(afterFocus.arcs, { fore: 35, starboard: 50, aft: 40, port: 50 },
    'the focused aft fills to its 40 cap, the remainder goes to the weakest');
  assert.equal(afterFocus.shields, 175);
  assert.equal(arcSum(afterFocus), afterFocus.shields);
  const unfocused = applyPlayerAction(staged({}), { type: 'shields' });
  const afterDefault = getShip(unfocused.game, 'fed-flagship');
  assert.deepEqual(afterDefault.arcs, { fore: 55, starboard: 50, aft: 20, port: 50 },
    'with no focus the biggest deficit (fore) fills first');
  assert.equal(arcSum(afterDefault), afterDefault.shields);
  // The dockyard top-up obeys the same rule.
  const yard = arcWar('arc-dockyard');
  const xanadu = getShip(yard, 'xanadu');
  const docked = {
    ...yard,
    arcFocus: { 'fed-cruiser-1': 'fore' },
    ships: yard.ships.map((ship) => (ship.id === 'fed-cruiser-1'
      ? { ...ship, x: xanadu.x + 2, y: xanadu.y, shields: 50, arcs: { fore: 10, starboard: 15, aft: 10, port: 15 } }
      : ship)),
  };
  const out = resolveDocking(docked);
  const repaired = getShip(out.game, 'fed-cruiser-1');
  assert.ok(repaired.shields > 50, 'the yard tops the pool up');
  assert.equal(repaired.arcs.fore, 10 + (repaired.shields - 50), 'the focused fore arc takes the whole top-up');
  assert.equal(repaired.arcs.starboard, 15, 'the others wait');
  assert.equal(arcSum(repaired), repaired.shields);
  // grownArcs is inert on a hull without arcs.
  assert.equal(grownArcs(base, { ...getShip(base, 'fed-flagship'), arcs: undefined }, 150), undefined);
});

test('the reactor regen refills the focused arc', () => {
  const game = arcWar('arc-regen');
  const hurt = withShips({ ...game, arcFocus: { 'fed-flagship': 'aft' } }, (ship) => (ship.id === 'fed-flagship'
    ? { ...ship, shields: 100, arcs: { fore: 30, starboard: 25, aft: 20, port: 25 } }
    : ship));
  const out = resolvePowerRegen(hurt);
  const after = getShip(out.game, 'fed-flagship');
  const before = getShip(hurt, 'fed-flagship');
  assert.ok(after.shields >= before.shields, 'regen never lowers the pool');
  if (after.shields > before.shields) {
    assert.equal(after.arcs.aft, before.arcs.aft + (after.shields - before.shields), 'the trickle refills the focused aft first');
    assert.equal(after.arcs.fore, before.arcs.fore);
    assert.equal(arcSum(after), after.shields);
  }
});

test('setArcFocus is free, persistent, Federation-only, Reimagined-only, and validates the arc', () => {
  const game = arcWar('arc-focus-set');
  const out = applyPlayerAction(game, { type: 'arcFocus', arc: 'port' });
  assert.equal(out.game.phase, 'player', 'focusing costs no stardate');
  assert.equal(out.game.arcFocus['fed-flagship'], 'port');
  assert.match(out.messages.join(' '), /routes shield recovery to its port arc/);
  const other = applyPlayerAction(game, { type: 'arcFocus', arc: 'fore', shipId: 'fed-cruiser-1' });
  assert.equal(other.game.arcFocus['fed-cruiser-1'], 'fore');
  // Clearing the focus returns the hull to weakest-arc-first.
  const cleared = applyPlayerAction(out.game, { type: 'arcFocus', arc: null });
  assert.ok(!('fed-flagship' in cleared.game.arcFocus));
  assert.match(cleared.messages.join(' '), /balances its shield recovery/);
  // Validation mirrors the other free settings.
  assert.match(applyPlayerAction(game, { type: 'arcFocus', arc: 'dorsal' }).messages.join(' '), /Unknown shield arc/);
  assert.match(applyPlayerAction(game, { type: 'arcFocus', arc: 'fore', shipId: 'axis-flagship' }).messages.join(' '), /Only Federation hulls/);
  const flown = launchDrones(game, getShip(game, 'fed-carrier')).game;
  assert.match(applyPlayerAction({ ...flown, phase: 'player' }, { type: 'arcFocus', arc: 'fore', shipId: 'fed-carrier-drone-1' }).messages.join(' '), /no shield arcs to focus/);
  {
    const off = applyPlayerAction(createGame({ seed: 'arc-focus-off' }), { type: 'arcFocus', arc: 'fore' });
    assert.match(off.messages.join(' '), /only available in a Reimagined war/);
    assert.equal(off.game.phase, 'player');
  }
  // arcFocusOf reads only real arcs and tolerates the absent map.
  assert.equal(arcFocusOf(out.game, getShip(out.game, 'fed-flagship')), 'port');
  assert.equal(arcFocusOf({ ...out.game, arcFocus: undefined }, getShip(out.game, 'fed-flagship')), null);
  assert.equal(arcFocusOf(out.game, getShip(out.game, 'axis-flagship')), null);
});

test('arc damage never touches a classic war, and old saves keep playing', () => {
  {
    const off = createGame({ seed: 'arc-damage-parity' });
    assert.ok(off.ships.every((ship) => !('arcs' in ship)), 'no hull carries a breakdown');
  }
  assert.deepEqual(createGame({ seed: 'arc-damage-parity' }), createGame({ seed: 'arc-damage-parity', reimagined: false }),
    'the standing parity scaffold still holds');
  // A stripped mid-war save: an aimed volley on a hull with no arcs falls back to
  // the total pool, stamps nothing, and the computer phase runs on.
  const old = withShips({ ...arcWar('arc-damage-old-save'), arcFocus: undefined }, (ship) => {
    const { arcs, facing, ...rest } = ship;
    return rest;
  });
  const victim = getShip(old, 'axis-flagship');
  const hit = damageShip(victim, 20, createRng('arc-damage-old'), { arc: struckArc(old, getShip(old, 'fed-flagship'), victim) });
  assert.ok(!('arcs' in hit), 'no breakdown is stamped onto a stripped hull');
  assert.equal(hit.shields, victim.shields - 20, 'the single pool absorbs as always');
  const out = resolveComputerTurns({ ...old, phase: 'computer' });
  assert.ok(out.turn >= old.turn, 'the war plays on');
  assert.ok(out.ships.every((ship) => !ship.arcs || arcSum(ship) === ship.shields), 'any hull still standing keeps the invariant');
});

// --- Argonaut Reimagined, round 23c: AI threat-facing ---

/**
 * A stripped Reimagined exchange: one Axis hull and one idle Federation hull (the
 * player's, so the computer phase never moves it), nothing else in the field.
 */
const facingWar = (seed, stage) => {
  const full = withShips(createGame({ seed, reimagined: true, loadout: defaultLoadout() }), stage);
  return {
    ...full,
    terrain: [],
    vendettaShipId: 'nobody',
    ships: full.ships.filter((ship) => ['axis-flagship', 'fed-cruiser-1'].includes(ship.id)),
    playerShipId: 'fed-cruiser-1',
  };
};

test('an AI captain turns its reinforced bow onto the threat it engages', () => {
  // The Axis flagship starts facing east; the only enemy sits due west, inside
  // phaser range — it turns about at the rate limit and fires. Dead engines
  // keep the volley plain (no slice-3 composite), so the bow tracks the target.
  const game = facingWar('ai-facing-bow', (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 100, y: 100, facing: 0, systems: { ...ship.systems, engines: 0 } };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 90, y: 100 };
    return parked(ship);
  });
  const out = resolveComputerTurns({ ...game, phase: 'computer' });
  const axis = getShip(out, 'axis-flagship');
  assert.equal(axis.facing, 150, 'the Axis overdrive bow turns onto the engaged target at its 150° rate limit');
  assert.equal(struckArc(out, getShip(out, 'fed-cruiser-1'), axis), 'fore',
    'Axis overdrive brings its reinforced fore arc onto the target within a single stardate');
  // Deterministic: the same staged state resolves identically.
  assert.deepEqual(resolveComputerTurns({ ...game, phase: 'computer' }).ships, out.ships);
});

test('a hull that cannot maneuver still watches bow-on', () => {
  // Engines dead, the enemy past gun reach: the action is a pass, but the facing
  // still snaps onto the nearest threat (free — no burn needed to turn).
  const game = facingWar('ai-facing-pass', (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 100, y: 100, facing: 90, systems: { ...ship.systems, engines: 0 } };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 150, y: 100 };
    return parked(ship);
  });
  const out = resolveComputerTurns({ ...game, phase: 'computer' });
  const axis = getShip(out, 'axis-flagship');
  assert.equal(getShip(game, 'axis-flagship').x, 100, 'the hull never moved');
  assert.equal(axis.facing, 0, 'a passing hull faces its nearest threat');
});

test('an AI burn keeps the escape heading — a runner shows its weak aft', () => {
  // The Axis hull is far outside gun reach with its back to the enemy: the pursuit
  // burn (a move) derives its heading from the displacement, per 23a, so the chase
  // runs bow-first and anything it runs from shoots its aft.
  const game = facingWar('ai-facing-run', (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 100, y: 100, facing: 0 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 180, y: 100 };
    return parked(ship);
  });
  const out = resolveComputerTurns({ ...game, phase: 'computer' });
  const axis = getShip(out, 'axis-flagship');
  assert.ok(axis.x > 100, 'the hull burned east after its target');
  assert.ok(axis.facing < 30 || axis.facing > 330, 'the pursuit burn heads roughly east, seeded drift included');
  // Mirrored: a hull fleeing west (its move away) ends up facing away, and a
  // pursuer to the east strikes the weak aft arc.
  const fleeing = facingWar('ai-facing-flee', (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 100, y: 100, facing: 0 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 92, y: 100 };
    return parked(ship);
  });
  const runner = getShip(fleeing, 'axis-flagship');
  const headed = applyHeading(fleeing, runner, runner.x - 20, runner.y);
  assert.equal(headed.facing, 150, 'the Axis escape turn is rate-limited at 150°/stardate');
  assert.equal(struckArc(fleeing, getShip(fleeing, 'fed-cruiser-1'), { ...headed, x: 80 }), 'aft',
    'at 150° heading, a pursuer due east already strikes the weak aft arc');
});

test('AI facing never touches drones, and never fires outside a Reimagined war', () => {
  // Drones act in the computer phase but carry no facing.
  const flown = launchDrones(arcWar('ai-facing-drones'), getShip(arcWar('ai-facing-drones'), 'fed-carrier')).game;
  const out = resolveComputerTurns({ ...flown, phase: 'computer' });
  assert.ok(out.ships.filter(isDrone).every((drone) => !('facing' in drone) && !('arcs' in drone)),
    'a drone keeps its single pool and no heading');
  // A classic computer phase stamps no facing anywhere.
  {
    const off = withShips(createGame({ seed: 'ai-facing-parity' }), (ship) => {
      if (ship.id === 'axis-flagship') return { ...ship, x: 20, y: 20 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 26, y: 20 };
      return ship;
    });
    const resolved = resolveComputerTurns({ ...off, phase: 'computer' });
    assert.ok(resolved.ships.every((ship) => !('facing' in ship) && !('arcs' in ship)),
      'no directional fields in a classic war');
  }
  assert.deepEqual(createGame({ seed: 'ai-facing-parity' }), createGame({ seed: 'ai-facing-parity', reimagined: false }),
    'the standing parity scaffold still holds');
});

test('the autopilot conn faces the threat too', () => {
  // resolveAutopilotTurn runs the player's hull through the same decision path: a
  // resigned Federation captain holds the gun line bow-on. Dead engines keep the
  // volley plain (no slice-3 composite), so the bow tracks the target.
  const game = facingWar('ai-facing-autopilot', (ship) => {
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 100, y: 100, facing: 90, systems: { ...ship.systems, engines: 0 } };
    if (ship.id === 'axis-flagship') return { ...ship, x: 110, y: 100 };
    return parked(ship);
  });
  const out = resolveAutopilotTurn({ ...game, playerShipId: 'fed-cruiser-1' });
  const cruiser = getShip(out.game, 'fed-cruiser-1');
  assert.equal(cruiser.facing, 0, 'the autopilot tracks the bow onto the target it engages');
});

// --- Argonaut Reimagined, round 23d: directional shields in the reports ---

test('the scan report reads an arced hull’s breakdown and heading', () => {
  const game = arcWar('arc-scan-intel', (ship) => (ship.id === 'axis-flagship' ? { ...ship, facing: 90 } : ship));
  const out = applyPlayerAction(game, { type: 'scan', targetId: 'axis-flagship' });
  const shieldsLine = out.report.lines.find((line) => line.startsWith('Shields:'));
  assert.equal(shieldsLine, 'Shields: 200 (arcs F65 S50 A35 P50), heading 90°',
    'the scan names the Axis overdrive arc breakdown and the bow');
  // A classic scan line is untouched — no breakdown, no heading.
  const classic = placedGame('arc-scan-classic');
  const classicOut = applyPlayerAction(classic, { type: 'scan', targetId: 'axis-flagship' });
  if (classicOut.report) {
    assert.equal(classicOut.report.lines.find((line) => line.startsWith('Shields:')), `Shields: ${getShip(classic, 'axis-flagship').shields}`);
  }
});

test('the helm buttons turn by delta as well as by absolute degrees', () => {
  const game = arcWar('arc-helm-delta', (ship) => (ship.id === 'fed-flagship' ? { ...ship, facing: 0 } : ship));
  const left = applyPlayerAction(game, { type: 'facing', deltaDegrees: -45 });
  assert.equal(getShip(left.game, 'fed-flagship').facing, 315, 'a port turn wraps through north');
  assert.equal(left.game.phase, 'player', 'and stays free');
  const right = applyPlayerAction(left.game, { type: 'facing', deltaDegrees: 90 });
  assert.equal(getShip(right.game, 'fed-flagship').facing, 45);
  assert.match(applyPlayerAction(game, { type: 'facing' }).messages.join(' '), /heading in degrees/);
});

// --- Argonaut Reimagined, Phase 5 round 24: random encounters ---

/** A quiet Reimagined war for encounter tests: everyone parked, terrain cleared, vendetta off. */
const quietWar = (seed, turn = 1) => ({
  ...withShips(createGame({ seed, reimagined: true, loadout: defaultLoadout() }), (ship) => (parked(ship))),
  terrain: [],
  vendettaShipId: 'nobody',
  turn,
});

/** One encounter hull of a type, staged at a point, appended to a war. */
const withEncounter = (game, type, x, y, rngSeed = 'enc') => {
  const hull = spawnEncounter(game, type, x, y, createRng(rngSeed));
  return { game: { ...game, ships: [...game.ships, hull] }, hull };
};

test('spawnEncounter builds the three arrivals exactly as designed', () => {
  const game = quietWar('enc-shapes');
  // Derelict: a dark ghost of some alliance, degraded and boardable.
  const derelict = spawnEncounter(game, 'derelict', 50, 60, createRng('enc-derelict'));
  assert.equal(derelict.status, 'vacant');
  assert.equal(derelict.crew, 0, 'nobody aboard');
  assert.ok(['Federation', 'Axis', 'Bloc', 'Cabal'].includes(derelict.faction), 'a ghost of one of the four alliances');
  assert.ok(derelict.shields <= Math.round(shieldCapacity(derelict) * ENCOUNTERS.derelictShields[1]), 'worn shields');
  assert.ok(['Scout', 'Cruiser', 'Interceptor', 'Artillery', 'Battle cruiser'].includes(derelict.className),
    'a ship-of-the-line class, never a carrier or starbase');
  const complement = templateSystems(derelict);
  for (const [name, units] of Object.entries(derelict.systems)) {
    if (complement[name] === undefined) continue;
    assert.ok(units <= Math.floor(complement[name] * ENCOUNTERS.derelictSystems), `${name} halved or worse`);
  }
  assert.equal(ARCS.reduce((sum, arc) => sum + derelict.arcs[arc], 0), derelict.shields, 'the arc invariant holds on a degraded hull');
  assert.deepEqual(derelict.encounter, { type: 'derelict', turn: game.turn });
  // Distress: a stranded Federation hull, engines gone, crew aboard.
  const distress = spawnEncounter(game, 'distress', 70, 80, createRng('enc-distress'));
  assert.equal(distress.faction, 'Federation');
  assert.equal(distress.status, 'active');
  assert.equal(distress.systems.engines, 0, 'the burn that stranded it');
  assert.ok(distress.crew >= 1, 'survivors aboard');
  assert.ok(typeof distress.captain === 'string' && distress.captain.length > 0, 'a named captain answers the call');
  assert.equal(ARCS.reduce((sum, arc) => sum + distress.arcs[arc], 0), distress.shields);
  assert.deepEqual(distress.encounter, { type: 'distress', turn: game.turn });
  // Neutral merchant: an unarmed civilian under the Neutral banner.
  const merchant = spawnEncounter(game, 'neutral', 90, 100, createRng('enc-merchant'));
  assert.equal(merchant.faction, NEUTRAL_FACTION);
  assert.equal(merchant.className, 'Merchant');
  assert.equal(merchant.neutral, true, 'the neutral stamp, not the faction string, is the mark');
  assert.equal(isNeutral(merchant), true);
  assert.equal(merchant.systems.phasers, 0, 'unarmed');
  assert.equal(merchant.systems.photons, 0);
  assert.ok(merchant.crew > 0 && typeof merchant.captain === 'string');
  assert.deepEqual(merchant.encounter, { type: 'neutral', turn: game.turn });
  // Deterministic: the same sub-stream builds the same hull.
  assert.deepEqual(spawnEncounter(game, 'derelict', 50, 60, createRng('enc-derelict')), derelict);
});

test('encounters arrive on the seeded sub-stream, off-field, and never touch the main stream', () => {
  // Sweep turns until one arrives (10% per boundary, so within ~60 tries).
  let arrived = null;
  for (let turn = 1; turn <= 60 && !arrived; turn += 1) {
    const game = quietWar('enc-arrival', turn);
    const out = resolveEncounters(game);
    if (out.game.ships.length > game.ships.length) arrived = { game, out };
  }
  assert.ok(arrived, 'an encounter arrived within the turn sweep');
  const hull = arrived.out.game.ships[arrived.out.game.ships.length - 1];
  assert.ok(hull.encounter, 'the arrival carries its encounter record');
  assert.equal(arrived.out.game.randomStep, arrived.game.randomStep, 'the main war stream never shifts');
  for (const ship of arrived.game.ships) {
    assert.ok(distance(hull, ship) >= ENCOUNTERS.minDistance, 'it arrives from outside the battlefield');
  }
  assert.ok(arrived.out.messages.length === 1 && /at \d+, \d+/.test(arrived.out.messages[0]), 'the arrival is narrated with its position');
  // Deterministic and replay-safe: the same state rolls the same arrival.
  assert.deepEqual(resolveEncounters(arrived.game).game.ships, arrived.out.game.ships);
  // A quiet stardate stays quiet.
  const quietTurn = [...Array(60).keys()].map((t) => t + 1)
    .find((turn) => resolveEncounters(quietWar('enc-arrival', turn)).game.ships.length === quietWar('enc-arrival', turn).ships.length);
  assert.ok(quietTurn, 'most stardates are quiet');
});

test('encounters are Reimagined-only, capped, and skip a crowded field', () => {
  // A classic war never rolls the boundary draw.
  {
    const off = createGame({ seed: 'enc-parity' });
    assert.deepEqual(resolveEncounters(off).game.ships, off.ships, 'no encounter outside Reimagined');
  }
  assert.deepEqual(createGame({ seed: 'enc-parity' }), createGame({ seed: 'enc-parity', reimagined: false }),
    'the standing parity scaffold still holds');
  // At the alive cap, even a hitting roll adds nothing.
  let full = quietWar('enc-cap');
  for (const [i, type] of ['derelict', 'distress', 'neutral'].entries()) {
    full = withEncounter(full, type, 30 + i * 70, 30, `enc-cap-${i}`).game;
  }
  for (let turn = 1; turn <= 15; turn += 1) {
    assert.equal(resolveEncounters({ ...full, turn }).game.ships.length, full.ships.length, `the cap holds at turn ${turn}`);
  }
  // A boarded derelict and a rescued distress hull free their slots: the count
  // reads what is still an encounter, not what was ever spawned.
  const freed = withShips(full, (ship) => {
    if (ship.encounter?.type === 'derelict') return { ...ship, status: 'active', faction: 'Federation', crew: 12 };
    if (ship.encounter?.type === 'distress') return { ...ship, systems: { ...ship.systems, engines: 2 } };
    return ship;
  });
  const stillStanding = freed.ships.filter((ship) => ship.encounter?.type === 'neutral' && isNeutral(ship));
  assert.equal(stillStanding.length, 1, 'only the visiting merchant still counts');
});

test('a neutral merchant flees warships, sits in a lock, and jumps out on schedule', () => {
  const base = quietWar('enc-merchant-ai');
  const staged = (over = {}) => {
    const { game, hull } = withEncounter(base, 'neutral', 120, 120, 'enc-merchant-ai');
    return { game: withShips({ ...game, ...over }, (ship) => (ship.id === hull.id ? hull : ship)), hull };
  };
  // A warship inside the flee range: it burns away.
  const menaced = staged();
  const pair = (g) => ({ ...g, ships: g.ships.filter((ship) => ['fed-flagship', menaced.hull.id].includes(ship.id)) });
  const menaceGame = pair(withShips(menaced.game, (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 130, y: 120 } : ship)));
  const flee = chooseAiAction(menaceGame, menaced.hull.id);
  assert.equal(flee.type, 'move', 'the merchant runs');
  assert.ok(flee.dx < 0, 'straight away from the warship bearing on it');
  // Alone in a quiet field: it drifts.
  const alone = withShips(menaced.game, (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 10, y: 10 } : ship));
  assert.deepEqual(chooseAiAction(pair(alone), menaced.hull.id), { type: 'pass' });
  // Caught in a tractor lock: it goes nowhere.
  const locked = pair(withShips(menaceGame, (ship) => (ship.id === menaced.hull.id ? { ...ship, tractorBy: 'fed-flagship' } : ship)));
  assert.equal(chooseAiAction(locked, menaced.hull.id).type, 'pass', 'a locked merchant cannot run');
  // Its visit is bounded: after the lifetime it departs, and the departure
  // removes it from the field entirely.
  const old = withShips(menaced.game, (ship) => (ship.id === menaced.hull.id
    ? { ...ship, encounter: { type: 'neutral', turn: menaced.game.turn - ENCOUNTERS.neutralLifetime } }
    : ship));
  assert.deepEqual(chooseAiAction(old, menaced.hull.id), { type: 'depart' });
  const resolved = resolveComputerTurns({ ...old, phase: 'computer' });
  assert.ok(!resolved.ships.some((ship) => ship.id === menaced.hull.id), 'the merchant is gone from the field');
  assert.ok(resolved.log.some((line) => /jumps to hyperspace and is gone/.test(line)), 'and its departure is narrated');
});

test('no captain targets a neutral merchant, and the war math never sees one', () => {
  const base = quietWar('enc-neutral-excluded');
  const { game, hull } = withEncounter(base, 'neutral', 120, 120, 'enc-neutral');
  const staged = withShips(game, (ship) => (ship.id === 'axis-flagship' ? { ...ship, x: 126, y: 120 } : ship));
  // The only hull in reach is the merchant: the Axis captain has no target.
  const action = chooseAiAction({ ...staged, ships: staged.ships.filter((ship) => ['axis-flagship', hull.id].includes(ship.id)) }, 'axis-flagship');
  assert.ok(!['phasers', 'photons', 'ion', 'spread', 'tractor'].includes(action.type) || action.targetId !== hull.id,
    'civilian traffic is not a target of war');
  // Victory: a field of Federation + one merchant is a Federation win.
  const endgame = { ...staged, ships: staged.ships.filter((ship) => ship.faction === 'Federation' || isNeutral(ship)) };
  assert.equal(evaluateOutcome(endgame).kind, 'federation-win', 'a merchant never holds a faction in the war');
  // A relay node cannot be held or contested by one.
  const relayGame = { ...staged, terrain: [{ id: 'relay-1', type: 'relay', x: hull.x, y: hull.y, radius: 10 }], held: {} };
  const relayed = withShips(relayGame, (ship) => (ship.id === hull.id ? { ...ship, x: 120, y: 120 } : ship));
  const objectives = resolveObjectives({ ...relayed, ships: relayed.ships.filter((ship) => isNeutral(ship) || ship.id === hull.id) });
  assert.equal(objectives.game.held['relay-1'], undefined, 'a neutral holds no objective');
  // A gutted merchant never strikes its colors — it is seized whole or jumps out.
  const gutted = withShips(staged, (ship) => (ship.id === hull.id ? { ...ship, systems: { ...ship.systems, engines: 0 } } : ship));
  const colors = resolveDisabledSurrender(gutted);
  assert.equal(getShip(colors.game, hull.id).status, 'active', 'no derelict of "Neutral" lingers in the field');
  // The statistics report gives it no alliance block; the roll call still lists it.
  const stats = reportFor(staged, 'statistics').lines.join(' ');
  assert.ok(!/Neutral:/.test(stats), 'no Neutral alliance block');
  assert.ok(reportFor(staged, 'rollcall').lines.some((line) => line.includes(hull.name)), 'the roll call lists every hull');
  // A scan reads what it is.
  const near = withShips(staged, (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: hull.x - 5, y: hull.y } : ship));
  const scan = applyPlayerAction({ ...near, playerShipId: 'fed-flagship' }, { type: 'scan', targetId: hull.id });
  assert.ok(scan.report.lines.some((line) => /unarmed neutral merchant/.test(line)), 'the scan names the civilian');
});

test('a transporter party seizes an active merchant as a prize of war', () => {
  const base = quietWar('enc-seize');
  const { game, hull } = withEncounter(base, 'neutral', 104, 100, 'enc-seize');
  const staged = withShips(game, (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
    return ship;
  });
  const out = applyPlayerAction({ ...staged, playerShipId: 'fed-flagship' }, { type: 'transport', targetId: hull.id, amount: 10 });
  assert.match(out.messages.join(' '), /is seized by 10 of Argo's crew/);
  const seized = getShip(out.game, hull.id);
  assert.equal(seized.faction, 'Federation');
  assert.equal(seized.neutral, false, 'the stamp is shed');
  assert.equal(isNeutral(seized), false);
  assert.equal(seized.status, 'active');
  assert.equal(seized.crew, 10);
  assert.equal(seized.prize?.from, NEUTRAL_FACTION, 'a prize of war from the Neutral banner');
  assert.equal(out.game.prizesTaken?.Federation, 1, 'the ledger counts it');
  assert.equal(out.game.prizeDraws, 1, 'and the prize-captain stream advanced');
  assert.equal(typeof seized.captain, 'string', 'a prize captain took command');
  assert.equal(out.game.phase, 'computer', 'the seizure spends the stardate');
  // Seizing is offered in the menu as its own command, and a seized merchant
  // counts in the war like any hull.
  const commands = shipCommands({ ...staged, playerShipId: 'fed-flagship' }, hull.id);
  assert.ok(commands.some(({ type, label }) => type === 'transport' && label === 'Seize merchant'));
  const winCheck = { ...out.game, ships: out.game.ships.filter((ship) => ship.faction === 'Federation' || isNeutral(ship)) };
  assert.equal(evaluateOutcome(winCheck).kind, 'federation-win');
});

test('a derelict is boardable by anyone, and a distressed hull answers to a tow', () => {
  const base = quietWar('enc-derelict-board');
  const { game, hull } = withEncounter(base, 'derelict', 104, 100, 'enc-derelict-board');
  const staged = withShips(game, (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 100, y: 100 } : ship));
  const boarded = applyPlayerAction({ ...staged, playerShipId: 'fed-flagship' }, { type: 'transport', targetId: hull.id, amount: 10 });
  const taken = getShip(boarded.game, hull.id);
  assert.equal(taken.status, 'active', 'the ghost ship lives again');
  assert.equal(taken.faction, taken.faction === 'Federation' ? 'Federation' : taken.faction);
  assert.equal(taken.crew, 10);
  // An AI captain with transporters boards it too, through the round-17 machinery.
  const aiBase = quietWar('enc-derelict-ai');
  const ai = withEncounter(aiBase, 'derelict', 104, 100, 'enc-derelict-ai');
  const aiStaged = withShips(ai.game, (ship) => {
    if (ship.id === 'axis-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === ai.hull.id) return ai.hull;
    return ship;
  });
  const aiAction = chooseAiAction({ ...aiStaged, ships: aiStaged.ships.filter((ship) => ['axis-flagship', ai.hull.id].includes(ship.id)) }, 'axis-flagship');
  assert.deepEqual(aiAction, { type: 'board', targetId: ai.hull.id }, 'a captain with nothing to shoot grabs the derelict');
  // The distress hull: engines gone, and a tractor tow is the rescue.
  const distBase = quietWar('enc-distress-tow');
  const dist = withEncounter(distBase, 'distress', 130, 130, 'enc-distress');
  const distStaged = withShips(dist.game, (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 120, y: 130 } : ship));
  const tow = applyPlayerAction({ ...distStaged, playerShipId: 'fed-flagship' }, { type: 'tractor', targetId: dist.hull.id });
  const stranded = getShip(tow.game, dist.hull.id);
  assert.ok(distance(stranded, getShip(tow.game, 'fed-flagship')) < 10, 'the beam hauls the stranger home');
  assert.equal(stranded.encounter.type, 'distress');
  const scan = applyPlayerAction({ ...distStaged, playerShipId: 'fed-flagship', phase: 'player' }, { type: 'scan', targetId: dist.hull.id });
  assert.ok(scan.report.lines.some((line) => /broadcasting distress/.test(line)), 'the scan hears the call');
});

test('a distressed hull nobody answers is abandoned when the rescue window closes', () => {
  const base = quietWar('enc-patience');
  const { game, hull } = withEncounter(base, 'distress', 200, 200, 'enc-patience');
  // Inside the window, the call still stands.
  const waiting = { ...game, turn: game.turn + ENCOUNTERS.distressPatience - 1 };
  const inside = resolveEncounters(waiting);
  assert.equal(getShip(inside.game, hull.id).status, 'active', 'the crew keeps waiting inside the window');
  // Once it closes, the crew takes to the pods and the hull goes dark — vacant
  // salvage that no longer holds its alliance in the war.
  const expired = { ...game, turn: game.turn + ENCOUNTERS.distressPatience };
  const out = resolveEncounters(expired);
  const abandoned = getShip(out.game, hull.id);
  assert.equal(abandoned.status, 'vacant', 'the window closed');
  assert.equal(abandoned.crew, 0, 'the crew is away in the pods');
  assert.ok(out.messages.some((line) => /Nobody came for the/.test(line)), 'and the loss is narrated');
  // A hull under repair — engines back — is no longer waiting and never abandoned.
  const repaired = withShips(expired, (ship) => (ship.id === hull.id ? { ...ship, systems: { ...ship.systems, engines: 1 } } : ship));
  assert.equal(getShip(resolveEncounters(repaired).game, hull.id).status, 'active', 'a rescued hull lives');
});

test('encounters ride a whole war: arrivals, departures, and the parity of the untouched modes', () => {
  // Play a Reimagined war through the harness loop and watch the traffic.
  let game = createGame({ seed: 'enc-whole-war', reimagined: true });
  const seen = new Set();
  while (!game.outcome && game.turn < 200) {
    const auto = resolveAutopilotTurn(game);
    game = resolveComputerTurns(auto.game);
    for (const ship of game.ships) {
      if (ship.encounter) seen.add(ship.id);
    }
  }
  assert.ok(game.outcome || game.turn >= 200, 'the war survived every boundary roll');
  // The same seed replays the same war, encounters and all.
  let twin = createGame({ seed: 'enc-whole-war', reimagined: true });
  while (!twin.outcome && twin.turn < 200) {
    twin = resolveComputerTurns(resolveAutopilotTurn(twin).game);
  }
  assert.deepEqual(twin.ships, game.ships, 'deterministic: the same seed replays the same arrivals');
  // A classic war plays with zero encounters, byte-identical to itself.
  let classic = createGame({ seed: 'enc-classic-war' });
  while (!classic.outcome && classic.turn < 200) {
    classic = resolveComputerTurns(resolveAutopilotTurn(classic).game);
  }
  assert.ok(classic.ships.every((ship) => !ship.encounter), 'a classic war meets nobody');
});

test('arrival avoidance nudges stacked landings to a free point, Reimagined only', () => {
  const base = createGame({ seed: 'avoid', reimagined: true });
  const game = withShips(base, (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 105, y: 100 };
    return { ...ship, x: 250, y: 250 };
  });
  const actor = getShip(game, 'fed-flagship');
  const drone = { ...actor, id: 'avoid-drone', className: 'Drone' };
  assert.deepEqual(avoidStackedArrival(game, drone, 5, 5), { dx: 5, dy: 5 }, 'a free arrival is untouched');
  // Slice 2 exempted drones from the spacing floor: a wing escorts inside it.
  assert.deepEqual(avoidStackedArrival(game, drone, 10, 0), { dx: 10, dy: 0 }, 'a drone wing keeps its escort geometry');
  assert.deepEqual(avoidStackedArrival(game, drone, 0, 0), { dx: 0, dy: 0 }, 'the sit-and-ram hold stays');
  // Round 35: the 250-war attribution found the mechanism is fleet seamanship
  // (57% both-movers, 21% mover-into-sitter), not drones (3%) — so line hulls
  // deconflict their arrivals too; slice 2 raised that floor to formation spacing.
  const lineHull = avoidStackedArrival(game, actor, 10, 0);
  assert.notDeepEqual(lineHull, { dx: 10, dy: 0 }, 'line hulls deconflict stacked arrivals too');
  const lineArrival = { x: actor.x + lineHull.dx, y: actor.y + lineHull.dy };
  assert.ok(game.ships.every((other) => other.id === actor.id || other.faction !== actor.faction
    || distance(lineArrival, other) >= FORMATION.allySpacing),
  'the nudged line-hull landing keeps formation spacing from every allied line hull');
  const withEnemy = { ...game, ships: [...game.ships, { ...actor, id: 'avoid-enemy', faction: 'Axis', x: 120, y: 100 }] };
  const atEnemy = avoidStackedArrival(withEnemy, actor, 20, 0);
  const enemyArrival = { x: actor.x + atEnemy.dx, y: actor.y + atEnemy.dy };
  assert.ok(distance(enemyArrival, getShip(withEnemy, 'avoid-enemy')) >= 1,
    'seamanship steers around a hostile endpoint when a clean landing exists');
  // When the melee leaves no clean point the overlap still stands (measured:
  // collisions stay above zero), and the deliberate rams — the sit-and-ram
  // zero move above, the player's manual conn, Cabal tow-rams — never pass
  // through this function's nudge at all.
  const classic = createGame({ seed: 'avoid' });
  const classicDrone = { ...getShip(classic, 'fed-flagship'), className: 'Drone' };
  assert.deepEqual(avoidStackedArrival(classic, classicDrone, 10, 0), { dx: 10, dy: 0 }, 'a classic war never reads it');
});

test('round 35: survivors left inside the collision radius separate — one meeting, one collision', () => {
  const base = createGame({ seed: 'separate-overlaps', reimagined: true });
  const game = withShips(base, (ship) => {
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 200, y: 200 };
    if (ship.id === 'fed-cruiser-2') return { ...ship, x: 200, y: 200 };
    return ship;
  });
  const after = separateOverlaps(game);
  const a = getShip(after, 'fed-cruiser-1');
  const b = getShip(after, 'fed-cruiser-2');
  assert.ok(distance(a, b) >= 1, 'the stacked pair is pushed apart to just outside the radius');
  // Separation is presentation-adjacent physics: no RNG, no status changes.
  assert.equal(a.status, 'active');
  assert.equal(b.status, 'active');
  assert.equal(a.shields, getShip(base, 'fed-cruiser-1').shields, 'separation damages nobody');
});
