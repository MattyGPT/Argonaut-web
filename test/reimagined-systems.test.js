import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FACTION_TRAITS,
  FLEET_SIGNALS,
  FLEET_ORDER_TUNING,
  POWER,
  POWER_SINKS,
  RANGES,
  SENSORS,
  TERRAIN,
} from '../game/constants.js';
import {
  actionAvailability,
  applyPlayerAction,
  captureHull,
  launchDrones,
  tractorLock,
} from '../game/actions.js';
import { avoidStackedArrival, chooseAiAction } from '../game/ai.js';
import {
  arcSplit,
  asteroidCoverMissFor,
  autoDistributeFleetSurplus,
  clampPowerAllocation,
  createGame,
  defaultLoadout,
  distance,
  distributePowerSurplus,
  droneModeOf,
  effectiveDetectionRange,
  factionTrait,
  getShip,
  inRadioContact,
  isSensorPingActive,
  isStranded,
  maintainedTowPair,
  movementCapacity,
  nebulaHides,
  nebulaRevealRange,
  powerAllocation,
  powerEffect,
  reactorOutput,
  sensorRange,
  shieldCapacity,
  stanceOf,
  struckArc,
  systemUnits,
  turnRateOf,
  weaponRange,
} from '../game/state.js';
import { tacticsPreview } from '../game/tactics-preview.js';
import {
  resolveComputerTurns,
  resolveDisabledSurrender,
  resolveDocking,
  resolvePowerRegen,
} from '../game/turns.js';

const withShips = (game, fn) => ({ ...game, ships: game.ships.map(fn) });

const cleanWar = (seed, update = (ship) => ship) => {
  const base = createGame({ seed, reimagined: true, loadout: defaultLoadout() });
  return withShips({ ...base, terrain: [], vendettaShipId: 'nobody', strategies: null }, update);
};

// --- 1. Proportional Reactor Scaling, Active Relay Overcharge & Stalemate Fix ---

test('proportional clampPowerAllocation scales damaged reactors evenly and preserves engine floor', () => {
  const game = cleanWar('prop-clamp');
  const halfCruiser = { ...getShip(game, 'fed-cruiser-1'), systems: { ...getShip(game, 'fed-cruiser-1').systems, reactor: 2 } };
  assert.equal(reactorOutput(halfCruiser), 10);
  const clamped = clampPowerAllocation(POWER.need, halfCruiser);
  assert.equal(POWER_SINKS.reduce((sum, s) => sum + clamped[s], 0), 10);
  assert.ok(clamped.engines >= 1, 'half-reactor cruiser stays mobile instead of bricking');
  assert.ok(clamped.weapons >= 2 && clamped.shields >= 2 && clamped.sensors >= 2, 'every requested sink scales proportionally');

  // Extreme lopsided request at budget 2 still preserves >= 1 engine point when engines > 0.
  const tinyShip = { ...halfCruiser, systems: { ...halfCruiser.systems, reactor: 0 } };
  const heldOne = { ...game, terrain: [{ id: 'relay-1', type: 'relay', x: 50, y: 50, radius: 10 }], held: { 'relay-1': 'Federation' } };
  // Budget 5 from relay bonus, extreme 100:1 weapons:engines ratio:
  const floorTest = clampPowerAllocation({ shields: 0, weapons: 100, engines: 1, sensors: 0, tractor: 0 }, tinyShip, heldOne);
  assert.equal(floorTest.engines, 1, 'engine floor holds even under 100:1 starvation');
  assert.equal(floorTest.weapons, 4);

  // When engines are explicitly 0, the engine floor does not force power into them.
  const zeroEng = clampPowerAllocation({ shields: 4, weapons: 9, engines: 0, sensors: 4, tractor: 0 }, halfCruiser);
  assert.equal(zeroEng.engines, 0);
});

test('Active Relay Overcharge boosts AI capitals & held relays in faction priority order, plus player auto-surplus', () => {
  const base = cleanWar('relay-overcharge');
  const relay = { id: 'relay-1', type: 'relay', x: 100, y: 100, radius: 12 };
  const withRelay = (faction) => ({ ...base, terrain: [relay], held: { 'relay-1': faction } });

  // Federation 25-pt capital uses +5 surplus on shields (5->6), weapons (6->9), engines (4->5).
  const fedArt = getShip(base, 'fed-artillery');
  const fedAlloc = powerAllocation(base, fedArt);
  assert.equal(fedAlloc.shields, 6);
  assert.equal(fedAlloc.weapons, 9);
  assert.equal(fedAlloc.engines, 5);

  // Bloc never invests relay surplus in tractor (base 0 respected).
  const blocCruiser = getShip(base, 'bloc-cruiser-1');
  const blocRelayAlloc = powerAllocation(withRelay('Bloc'), blocCruiser);
  assert.equal(blocRelayAlloc.tractor, 0);
  assert.equal(blocRelayAlloc.shields, 6, 'Bloc pushes relay surplus into shields');
  assert.equal(blocRelayAlloc.sensors, 6, 'and then sensors');

  // Cabal pushes relay surplus into engines, tractor (already at 4), then weapons.
  const cabalCruiser = getShip(base, 'cabal-cruiser-1');
  const cabalRelayAlloc = powerAllocation(withRelay('Cabal'), cabalCruiser);
  assert.equal(cabalRelayAlloc.engines, 6);
  assert.equal(cabalRelayAlloc.tractor, 4);
  assert.equal(cabalRelayAlloc.weapons, 9);

  // Player auto-surplus helper and power action immediately spend relay bonus.
  const fedHeld = withRelay('Federation');
  const flagship = getShip(fedHeld, 'fed-flagship');
  const boosted = distributePowerSurplus(fedHeld, flagship);
  assert.equal(POWER_SINKS.reduce((sum, s) => sum + boosted[s], 0), reactorOutput(flagship, fedHeld));
  const fleetApplied = autoDistributeFleetSurplus(fedHeld);
  assert.deepEqual(powerAllocation(fleetApplied, getShip(fleetApplied, 'fed-flagship')), boosted);
  const actionOut = applyPlayerAction(fedHeld, { type: 'power', autoSurplus: true, fleet: true });
  assert.equal(actionOut.game.phase, 'player', 'auto-surplus power adjustment stays free');
  assert.deepEqual(powerAllocation(actionOut.game, getShip(actionOut.game, 'fed-flagship')), boosted);
});

test('stalemate fixes: reactor-dead ships register stranded, AI skips unpowered tractor, and reactor-dead hulls strike colors', () => {
  const game = cleanWar('stalemate-fix', (ship) => {
    if (ship.id === 'axis-cruiser-1') {
      return { ...ship, x: 100, y: 100, systems: { ...ship.systems, reactor: 0 } };
    }
    if (ship.id === 'fed-flagship') return { ...ship, x: 120, y: 100 };
    return { ...ship, x: 250, y: 250 };
  });
  const deadReactor = getShip(game, 'axis-cruiser-1');
  assert.equal(reactorOutput(deadReactor, game), 0);
  assert.equal(movementCapacity(game, deadReactor), 0);
  assert.equal(chooseAiAction(game, 'axis-cruiser-1').type, 'pass', 'AI does not attempt unpowered tractor or move');

  // When both surviving hulls are reactor-dead (even with intact engines/weapons), isStranded triggers.
  const bothDead = {
    ...game,
    ships: [
      { ...deadReactor, x: 100, y: 100 },
      { ...getShip(game, 'fed-flagship'), x: 250, y: 250, systems: { ...getShip(game, 'fed-flagship').systems, reactor: 0 } },
    ],
  };
  assert.equal(isStranded(bothDead), true, 'reactor-dead hulls with intact engines register as stranded');

  // Disabled surrender claims reactor-dead non-base hulls even when weapons/engines hardware is intact.
  const isolated = { ...game, ships: game.ships.filter((s) => ['axis-cruiser-1', 'fed-flagship', 'xanadu'].includes(s.id)) };
  const surrendered = resolveDisabledSurrender(isolated);
  assert.equal(getShip(surrendered.game, 'axis-cruiser-1').status, 'vacant');
  assert.match(surrendered.messages.join(' '), /strikes its colors/);
});

// --- 2. Standing Orders, Fleet Signals, Tractor Slingshot & Drone Commands ---

test('withdraw auto-switches to evasive, screen/escort obey station discipline, and relay/rally/rescue/recover orders work', () => {
  const game = cleanWar('orders-s4', (ship) => {
    if (ship.id === 'xanadu') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'fed-flagship') return { ...ship, x: 150, y: 120 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 160, y: 100 };
    if (ship.id === 'fed-cruiser-2') return { ...ship, x: 160, y: 140 };
    if (ship.id === 'fed-cruiser-3') return { ...ship, x: 100, y: 160 };
    if (ship.id === 'fed-scout') return { ...ship, x: 140, y: 100 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 168, y: 100 };
    return { ...ship, x: 290, y: 290 };
  });

  // Withdraw sets auto-evasive stance and flees even inside photon reach.
  const wdOut = applyPlayerAction(game, { type: 'orders', shipId: 'fed-cruiser-1', order: { type: 'withdraw' } });
  assert.equal(stanceOf(wdOut.game, getShip(wdOut.game, 'fed-cruiser-1')), 'evasive');
  const wdAction = chooseAiAction(wdOut.game, 'fed-cruiser-1');
  assert.equal(wdAction.type, 'move');
  assert.ok(wdAction.dx < 0, 'withdrawing ship runs toward Xanadu');

  // Screen & Escort move onto station first when beyond screenDistance + 10 of ward.
  const farWard = { ...game, orders: { 'fed-cruiser-1': { type: 'screen', targetId: 'xanadu' } } };
  assert.ok(distance(getShip(farWard, 'fed-cruiser-1'), getShip(farWard, 'xanadu')) > FLEET_ORDER_TUNING.screenDistance + 10);
  assert.equal(chooseAiAction(farWard, 'fed-cruiser-1').type, 'move', 'screen moves onto station first when far from ward');
  const escortFar = { ...game, orders: { 'fed-cruiser-1': { type: 'escort', targetId: 'xanadu' } } };
  assert.equal(chooseAiAction(escortFar, 'fed-cruiser-1').type, 'move', 'escort moves onto station first when far from ward');

  // Relay order moves toward named relay node.
  const relayNode = { id: 'relay-1', type: 'relay', x: 160, y: 200, radius: 12 };
  const relayState = applyPlayerAction({ ...game, terrain: [relayNode] }, {
    type: 'orders', shipId: 'fed-cruiser-2', order: { type: 'relay', relayId: 'relay-1' },
  });
  assert.equal(relayState.game.orders['fed-cruiser-2'].type, 'relay');
  const relayMove = chooseAiAction(relayState.game, 'fed-cruiser-2');
  assert.equal(relayMove.type, 'move');
  assert.ok(relayMove.dy > 0);

  // Rally order moves to waypoint.
  const rallyState = applyPlayerAction(game, {
    type: 'orders', shipId: 'fed-cruiser-3', order: { type: 'rally', x: 180, y: 160 },
  });
  assert.deepEqual(rallyState.game.orders['fed-cruiser-3'], { type: 'rally', x: 180, y: 160, targetId: null });
  const rallyMove = chooseAiAction(rallyState.game, 'fed-cruiser-3');
  assert.equal(rallyMove.type, 'move');
  assert.ok(rallyMove.dx > 0);

  // Ordinary-war rescue order starts maintained tow when in range of crippled ally.
  const crippledAlly = withShips(game, (ship) => (ship.id === 'fed-scout'
    ? { ...ship, x: 150, y: 100, systems: { ...ship.systems, engines: 0 } }
    : ship));
  const rescueState = applyPlayerAction(crippledAlly, {
    type: 'orders', shipId: 'fed-cruiser-1', order: { type: 'rescue' }, targetId: 'fed-scout',
  });
  assert.equal(rescueState.game.orders['fed-cruiser-1'].type, 'rescue');
  assert.deepEqual(chooseAiAction(rescueState.game, 'fed-cruiser-1'), { type: 'tow-start', targetId: 'fed-scout' });

  // Ordinary-war recover order boards a vacant hull and escorts once captured.
  const derelictGame = withShips(game, (ship) => (ship.id === 'axis-cruiser-1'
    ? { ...ship, x: 165, y: 140, status: 'vacant', crew: 0 }
    : ship));
  const recoverState = applyPlayerAction(derelictGame, {
    type: 'orders', shipId: 'fed-cruiser-2', order: { type: 'recover' }, targetId: 'axis-cruiser-1',
  });
  assert.equal(recoverState.game.orders['fed-cruiser-2'].type, 'recover');
  assert.deepEqual(chooseAiAction(recoverState.game, 'fed-cruiser-2'), { type: 'board', targetId: 'axis-cruiser-1' });
});

test('fleet-signal assigns radio-gated standing orders and stances to wingmen in contact', () => {
  const relayNode = { id: 'relay-1', type: 'relay', x: 160, y: 100, radius: 12 };
  const game = {
    ...cleanWar('fleet-signals', (ship) => {
      if (ship.id === 'xanadu') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 105, y: 100 };
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 115, y: 100 }; // in radio contact
      if (ship.id === 'fed-cruiser-2') return { ...ship, x: 115, y: 108, shields: 40 }; // wounded & in contact
      if (ship.id === 'fed-scout') return { ...ship, x: 310, y: 310 }; // far out of radio contact
      return { ...ship, x: 250, y: 250 };
    }),
    terrain: [relayNode],
  };

  for (const signal of Object.keys(FLEET_SIGNALS)) {
    const out = applyPlayerAction(game, { type: 'fleet-signal', signal });
    assert.equal(out.game.phase, 'player', `signal ${signal} stays free`);
    assert.ok(out.game.orders['fed-cruiser-1'] || out.game.stances['fed-cruiser-1'], `in-contact wingman receives ${signal}`);
    assert.equal(out.game.orders['fed-scout'], undefined, `out-of-contact wingman misses ${signal}`);
    assert.equal(out.game.stances['fed-scout'], undefined, `out-of-contact wingman keeps no stance change from ${signal}`);
  }

  // Damage control withdraws wounded ships (<50% shields) and shifts all in-contact wingmen to evasive.
  const dc = applyPlayerAction(game, { type: 'fleet-signal', signal: 'damage-control' });
  assert.equal(dc.game.orders['fed-cruiser-2'].type, 'withdraw');
  assert.equal(dc.game.stances['fed-cruiser-2'], 'evasive');
  assert.equal(dc.game.stances['fed-cruiser-1'], 'evasive');

  // Relay surge sends wingmen to unheld relay node.
  const surge = applyPlayerAction(game, { type: 'fleet-signal', signal: 'relay-surge' });
  assert.equal(surge.game.orders['fed-cruiser-1'].type, 'relay');
  assert.equal(surge.game.orders['fed-cruiser-1'].relayId, 'relay-1');

  // Refused in Classic mode.
  const classic = createGame({ seed: 'signal-classic' });
  const refused = applyPlayerAction(classic, { type: 'fleet-signal', signal: 'general-pursuit' });
  assert.match(refused.messages.join(' '), /Reimagined/);
});

test('Tractor Slingshot allows maintained tow of operational friendly hulls with boosted speed and clean release', () => {
  const game = cleanWar('tractor-slingshot', (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'fed-artillery') return { ...ship, x: 112, y: 100 }; // slow 2-engine artillery (64u)
    return { ...ship, x: 280, y: 280 };
  });
  const artilleryBaseSpeed = movementCapacity(game, getShip(game, 'fed-artillery'));
  const flagshipSpeed = movementCapacity(game, getShip(game, 'fed-flagship'));
  assert.ok(flagshipSpeed > artilleryBaseSpeed);

  const started = applyPlayerAction(game, { type: 'tow-start', targetId: 'fed-artillery', slingshot: true });
  assert.equal(started.game.phase, 'computer', 'establishing a slingshot tow takes the turn');
  assert.equal(maintainedTowPair(started.game, 'fed-flagship')?.link.slingshot, true);

  const slingshotSpeed = movementCapacity(started.game, getShip(started.game, 'fed-flagship'));
  assert.ok(slingshotSpeed > artilleryBaseSpeed, 'slingshot boosts combined speed above bare artillery engines');
  assert.ok(slingshotSpeed <= flagshipSpeed, 'never exceeds the tug speed');

  // Move both ships together cleanly along the slingshot vector.
  const moved = applyPlayerAction({ ...started.game, phase: 'player' }, { type: 'move', dx: 80, dy: 0 });
  assert.equal(getShip(moved.game, 'fed-flagship').x, 180);
  assert.equal(getShip(moved.game, 'fed-artillery').x, 192, 'towed artillery rides cleanly beside tug');

  // Release leaves both operational and independent.
  const released = applyPlayerAction({ ...moved.game, phase: 'player' }, { type: 'tow-release' });
  assert.equal(maintainedTowPair(released.game, 'fed-flagship'), null);
});

test('Drone Wing Commands retask live drones between screen, harass (stance disruption), and scout (nebula spotting)', () => {
  const nebula = { id: 'nebula-1', type: 'nebula', x: 150, y: 100, radius: 18 };
  const base = {
    ...cleanWar('drone-cmds', (ship) => {
      if (ship.id === 'fed-carrier') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 108, y: 100 };
      if (ship.id === 'axis-cruiser-1') return { ...ship, x: 150, y: 100 }; // inside nebula
      return { ...ship, x: 280, y: 280 };
    }),
    terrain: [nebula],
    playerShipId: 'fed-carrier',
  };
  const launched = launchDrones(base, getShip(base, 'fed-carrier')).game;
  assert.equal(droneModeOf(launched, getShip(launched, 'fed-carrier-drone-1')).mode, 'screen');

  // Switch to scout: drone heads toward nebula and spots concealed contact once inside!
  const scoutCmd = applyPlayerAction({ ...launched, phase: 'player' }, { type: 'drone-mode', mode: 'scout' });
  assert.equal(scoutCmd.game.phase, 'player', 'retasking drones is free');
  assert.equal(droneModeOf(scoutCmd.game, getShip(scoutCmd.game, 'fed-carrier-drone-1')).mode, 'scout');
  const scoutMove = chooseAiAction(scoutCmd.game, 'fed-carrier-drone-1');
  assert.equal(scoutMove.type, 'move');
  assert.ok(scoutMove.dx > 0, 'scout drone pushes ahead toward nebula');

  // With a scout drone inside the nebula near the hidden Axis ship, Federation sees through the nebula!
  const spottedGame = withShips(scoutCmd.game, (ship) => (ship.id === 'fed-carrier-drone-1' ? { ...ship, x: 146, y: 100 } : ship));
  assert.equal(nebulaHides(launched, getShip(launched, 'fed-flagship'), getShip(launched, 'axis-cruiser-1')), true, 'hidden without scout');
  assert.equal(nebulaHides(spottedGame, getShip(spottedGame, 'fed-flagship'), getShip(spottedGame, 'axis-cruiser-1')), false, 'scout drone spots enemy inside nebula');

  // Harass mode targets enemy and disrupts its firing stance when hit.
  const harassCmd = applyPlayerAction({ ...launched, phase: 'player' }, { type: 'drone-mode', mode: 'harass', targetId: 'axis-cruiser-1' });
  const harassed = withShips({
    ...harassCmd.game,
    stances: { 'axis-cruiser-1': 'firing' },
  }, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, harassedTurn: harassCmd.game.turn } : ship));
  assert.equal(stanceOf(harassed, getShip(harassed, 'axis-cruiser-1')), 'standard', 'drone harassment disrupts firing stance');
});

// --- 3. Terrain-Aware AI, Cabal Direct Tow, Tactical Ion/Carrier, Shield Angling & Nebula Flush ---

test('avoidStackedArrival softly sidesteps asteroids and ion-storm cores when a clean adjacent landing exists', () => {
  const asteroid = { id: 'asteroids-1', type: 'asteroids', x: 120, y: 100, radius: 4 };
  const game = {
    ...cleanWar('hazard-avoid', (ship) => (ship.id === 'fed-cruiser-1' ? { ...ship, x: 100, y: 100 } : { ...ship, x: 280, y: 280 })),
    terrain: [asteroid],
  };
  const adjusted = avoidStackedArrival(game, getShip(game, 'fed-cruiser-1'), 17, 0);
  const landing = { x: 100 + adjusted.dx, y: 100 + adjusted.dy };
  assert.ok(distance(landing, asteroid) > asteroid.radius, 'burn sidesteps just outside the asteroid rim');
  assert.ok(adjusted.dx > 0, 'still makes forward progress');
});

test('Cabal Direct Tow dumps enemies into asteroid fields, ion-storm cores, and slams battered foes into stacked enemies', () => {
  // Asteroid dump play:
  const belt = { id: 'asteroids-1', type: 'asteroids', x: 135, y: 100, radius: 10 };
  const astGame = {
    ...cleanWar('cabal-ast', (ship) => {
      if (ship.id === 'cabal-flagship') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 120, y: 100 };
      return { ...ship, x: 290, y: 290 };
    }),
    terrain: [belt],
  };
  const astAct = chooseAiAction(astGame, 'cabal-flagship');
  assert.equal(astAct.type, 'tractor');
  assert.equal(astAct.towardX, belt.x);
  assert.equal(astAct.towardY, belt.y);

  // Ion-storm core jam play:
  const storm = { id: 'ion-storm-1', type: 'ion-storm', x: 135, y: 100, radius: 20 };
  const stormGame = {
    ...cleanWar('cabal-storm', (ship) => {
      if (ship.id === 'cabal-flagship') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 120, y: 100 };
      return { ...ship, x: 290, y: 290 };
    }),
    terrain: [storm],
  };
  const stormAct = chooseAiAction(stormGame, 'cabal-flagship');
  assert.equal(stormAct.type, 'tractor');
  assert.equal(stormAct.towardX, storm.x);
  assert.equal(stormAct.towardY, storm.y);

  // Battered target slammed into tightly stacked adjacent enemy:
  const slamGame = cleanWar('cabal-slam', (ship) => {
    if (ship.id === 'cabal-flagship') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 125, y: 100, shields: 10 }; // <15% shields
    if (ship.id === 'fed-cruiser-2') return { ...ship, x: 129, y: 100 }; // 4u away
    return { ...ship, x: 290, y: 290 };
  });
  const slamAct = chooseAiAction(slamGame, 'cabal-flagship');
  assert.equal(slamAct.type, 'tractor');
  assert.equal(slamAct.targetId, 'fed-cruiser-1');
  assert.equal(slamAct.towardX, 129);
  assert.equal(slamAct.towardY, 100);
});

test('Tactical Ion suppresses low-shield capitals, Carriers prioritize boarding, Shield Angling rotates healthy flank, and AI flushes nebulae', () => {
  // Tactical Ion on low-shield Battle Cruiser (even inside phaser range):
  const ionGame = cleanWar('tactical-ion', (ship) => {
    if (ship.id === 'bloc-artillery') return { ...ship, x: 100, y: 100 };
    if (ship.id === 'axis-flagship') return { ...ship, x: 120, y: 100, shields: 20 }; // 10% shields < 25%
    return { ...ship, x: 290, y: 290 };
  });
  assert.equal(chooseAiAction(ionGame, 'bloc-artillery').type, 'ion');

  // Carrier prioritizes boarding vacant hull over weak phaser poke:
  const carrierGame = cleanWar('carrier-board', (ship) => {
    if (ship.id === 'axis-carrier') return { ...ship, x: 100, y: 100, dronesLaunched: true };
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 120, y: 100 }; // in phaser range
    if (ship.id === 'bloc-cruiser-1') return { ...ship, x: 125, y: 100, status: 'vacant', crew: 0 }; // in transporter range
    return { ...ship, x: 290, y: 290 };
  });
  assert.deepEqual(chooseAiAction(carrierGame, 'axis-carrier'), { type: 'board', targetId: 'bloc-cruiser-1' });

  // Shield Angling: stationary AI with fore < 15% and starboard > 40% rotates healthy flank toward threat.
  const angleBase = cleanWar('shield-angle', (ship) => {
    if (ship.id === 'bloc-flagship') {
      return {
        ...ship, x: 100, y: 100, facing: 0,
        shields: 90, arcs: { fore: 5, starboard: 50, aft: 10, port: 25 },
        systems: { ...ship.systems, engines: 0 },
      };
    }
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: 120, y: 100 };
    return { ...ship, x: 290, y: 290 };
  });
  const angleWar = {
    ...angleBase,
    ships: angleBase.ships.filter((s) => ['bloc-flagship', 'fed-cruiser-1'].includes(s.id)),
    playerShipId: 'fed-cruiser-1',
  };
  const afterAngle = resolveComputerTurns({ ...angleWar, phase: 'computer' });
  const bloc = getShip(afterAngle, 'bloc-flagship');
  assert.equal(struckArc(afterAngle, getShip(afterAngle, 'fed-cruiser-1'), bloc), 'starboard', 'healthy starboard flank angled toward incoming fire');

  // Nebula concealment + flush: AI refuses blind phaser shot into nebula and closes to flush.
  const neb = { id: 'nebula-1', type: 'nebula', x: 122, y: 100, radius: 12 };
  const nebGame = {
    ...cleanWar('nebula-flush', (ship) => {
      if (ship.id === 'bloc-cruiser-1') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 122, y: 100 };
      return { ...ship, x: 290, y: 290 };
    }),
    terrain: [neb],
  };
  const flushAct = chooseAiAction(nebGame, 'bloc-cruiser-1');
  assert.equal(flushAct.type, 'move', 'AI closes into nebula rather than firing blind');
  assert.ok(flushAct.dx > 0);
});

// --- 4. Relay Radio Extension, Active Sensor Ping & Silent Running ---

test('Relay Radio Extension, Active Sensor Ping, and Silent Running work as designed', () => {
  const relay = { id: 'relay-1', type: 'relay', x: 270, y: 270, radius: 12 };
  const neb = { id: 'nebula-1', type: 'nebula', x: 120, y: 100, radius: 16 };
  const game = {
    ...cleanWar('sensors-s4', (ship) => {
      if (ship.id === 'xanadu') return { ...ship, x: 10, y: 10 };
      if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'fed-cruiser-1') return { ...ship, x: 290, y: 290 }; // far from both flagship and Xanadu
      if (ship.id === 'axis-cruiser-1') return { ...ship, x: 114, y: 100 }; // 14u away inside nebula
      return { ...ship, x: 300, y: 10 };
    }),
    terrain: [relay, neb],
  };

  // Without holding relay, far wingman is out of radio contact; holding relay brings it into contact!
  assert.equal(inRadioContact(game, getShip(game, 'fed-flagship'), getShip(game, 'fed-cruiser-1')), false);
  const heldRelay = { ...game, held: { 'relay-1': 'Federation' } };
  assert.equal(inRadioContact(heldRelay, getShip(heldRelay, 'fed-flagship'), getShip(heldRelay, 'fed-cruiser-1')), true);

  // Active Sensor Ping doubles nebula reveal, boosts scanner/mapper 1.5x, exposes pinger, and expires after 1 stardate.
  const baseReveal = nebulaRevealRange(game, getShip(game, 'fed-flagship'), getShip(game, 'axis-cruiser-1'));
  const baseScan = sensorRange(game, getShip(game, 'fed-flagship'), 'scanner');
  assert.equal(nebulaHides(game, getShip(game, 'fed-flagship'), getShip(game, 'axis-cruiser-1')), true);

  const pinged = applyPlayerAction(game, { type: 'sensor-ping' });
  assert.equal(pinged.game.phase, 'player', 'sensor ping is free');
  const pinger = getShip(pinged.game, 'fed-flagship');
  assert.equal(isSensorPingActive(pinged.game, pinger), true);
  assert.equal(nebulaRevealRange(pinged.game, pinger, getShip(pinged.game, 'axis-cruiser-1')), baseReveal * SENSORS.pingNebulaMultiplier);
  assert.equal(sensorRange(pinged.game, pinger, 'scanner'), baseScan * SENSORS.pingRangeMultiplier);
  assert.equal(nebulaHides(pinged.game, pinger, getShip(pinged.game, 'axis-cruiser-1')), false, 'ping pierces nebula to reveal Axis hull at 14u');

  // Ping exposes the pinger even if the pinger itself sits inside a nebula!
  const pingerInNeb = withShips(pinged.game, (s) => (s.id === 'fed-flagship' ? { ...s, x: 120, y: 100 } : s.id === 'axis-cruiser-1' ? { ...s, x: 150, y: 100 } : s));
  assert.equal(nebulaHides(pingerInNeb, getShip(pingerInNeb, 'axis-cruiser-1'), getShip(pingerInNeb, 'fed-flagship')), false, 'enemies can lock onto an active pinger through cover');
  assert.equal(isSensorPingActive({ ...pinged.game, turn: pinged.game.turn + SENSORS.pingDuration }, pinger), false, 'ping expires after duration');

  // Silent Running halves detection signature, blocks weapon fire, and halves shield regen.
  const silent = applyPlayerAction(game, { type: 'stance', stance: 'silent' });
  assert.equal(stanceOf(silent.game, getShip(silent.game, 'fed-flagship')), 'silent');
  const loudDetect = effectiveDetectionRange(game, getShip(game, 'axis-cruiser-1'), getShip(game, 'fed-flagship'), 'scanner');
  const silentDetect = effectiveDetectionRange(silent.game, getShip(silent.game, 'axis-cruiser-1'), getShip(silent.game, 'fed-flagship'), 'scanner');
  assert.equal(silentDetect, loudDetect * SENSORS.silentSignatureFactor);

  const fireBlocked = actionAvailability(silent.game, { type: 'phasers', targetId: 'axis-cruiser-1' });
  assert.equal(fireBlocked.available, false);
  assert.equal(fireBlocked.reasonCode, 'silent-running');
  const shotRefused = applyPlayerAction(silent.game, { type: 'phasers', targetId: 'axis-cruiser-1' });
  assert.equal(shotRefused.game.phase, 'player');

  const hurtLoud = withShips(game, (s) => (s.id === 'fed-flagship' ? { ...s, shields: 100, arcs: arcSplit(100) } : s));
  const hurtSilent = withShips(silent.game, (s) => (s.id === 'fed-flagship' ? { ...s, shields: 100, arcs: arcSplit(100) } : s));
  const loudGain = getShip(resolvePowerRegen(hurtLoud).game, 'fed-flagship').shields - 100;
  const silentGain = getShip(resolvePowerRegen(hurtSilent).game, 'fed-flagship').shields - 100;
  assert.equal(silentGain, Math.round(loudGain * 0.5), 'silent running halves passive shield regeneration');
});

// --- 5. Asymmetric Faction Signature Hardware, Prize Inheritance & Classic Parity ---

test('asymmetric faction traits, prize inheritance, tactics-preview accuracy, and zero Classic keys', () => {
  const classic = createGame({ seed: 'traits-classic' });
  for (const ship of classic.ships) {
    assert.equal('originFaction' in ship, false, 'Classic ships never carry originFaction');
    assert.equal('pingedTurn' in ship, false, 'Classic ships never carry pingedTurn');
    assert.equal('harassedTurn' in ship, false, 'Classic ships never carry harassedTurn');
    assert.equal(factionTrait(ship), null, 'Classic ships resolve no faction trait');
  }

  const belt = { id: 'asteroids-1', type: 'asteroids', x: 115, y: 100, radius: 6 };
  const game = {
    ...cleanWar('traits-reimagined', (ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 130, y: 100, facing: 180 };
      if (ship.id === 'bloc-cruiser-1') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'cabal-cruiser-1') return { ...ship, x: 100, y: 100 };
      return { ...ship, x: 290, y: 290 };
    }),
    terrain: [belt],
  };

  // Every faction starts with its own originFaction and signature trait.
  assert.equal(factionTrait(getShip(game, 'fed-flagship')).id, FACTION_TRAITS.Federation.id);
  assert.equal(factionTrait(getShip(game, 'axis-flagship')).id, FACTION_TRAITS.Axis.id);
  assert.equal(factionTrait(getShip(game, 'bloc-cruiser-1')).id, FACTION_TRAITS.Bloc.id);
  assert.equal(factionTrait(getShip(game, 'cabal-cruiser-1')).id, FACTION_TRAITS.Cabal.id);

  // Axis overdrive: 150° turn rate, 1.3x fore / 0.7x aft arcs.
  const axisBC = getShip(game, 'axis-flagship');
  assert.equal(turnRateOf(game, axisBC), 150);
  assert.deepEqual(axisBC.arcs, { fore: 65, starboard: 50, aft: 35, port: 50 });

  // Bloc capacitors: 90° turn rate, +2 phaser range (32), halved asteroid cover miss.
  const blocCruiser = getShip(game, 'bloc-cruiser-1');
  assert.equal(turnRateOf(game, blocCruiser), 90);
  assert.equal(weaponRange(game, blocCruiser, 'phasers'), RANGES.phasers + 2);
  assert.equal(asteroidCoverMissFor(game, blocCruiser, axisBC), TERRAIN.asteroidCoverMiss * 0.5);

  // Cabal gravitic: +5 tractor range (40), +20% tractor pull, -2 nebula reveal signature.
  const cabalCruiser = getShip(game, 'cabal-cruiser-1');
  assert.equal(weaponRange(game, cabalCruiser, 'tractor'), RANGES.tractor + 5);
  const fedPull = tractorLock(getShip(game, 'fed-cruiser-1'), axisBC, game.gridSize, null, 1).pull;
  const cabalPull = tractorLock(cabalCruiser, axisBC, game.gridSize, null, 1).pull;
  assert.equal(cabalPull, Math.round(fedPull * 1.2 * 100) / 100);
  assert.equal(
    nebulaRevealRange(game, getShip(game, 'fed-flagship'), cabalCruiser),
    nebulaRevealRange(game, getShip(game, 'fed-flagship'), getShip(game, 'axis-flagship')) - 2,
  );

  // Prize inheritance: capturing a vacant Bloc cruiser into Federation preserves Bloc capacitors!
  const vacantBloc = withShips(game, (s) => (s.id === 'bloc-cruiser-1' ? { ...s, status: 'vacant', crew: 0, x: 104, y: 100 } : s));
  const captured = captureHull(vacantBloc, getShip(vacantBloc, 'fed-flagship'), getShip(vacantBloc, 'bloc-cruiser-1'), 40).game;
  const prize = getShip(captured, 'bloc-cruiser-1');
  assert.equal(prize.faction, 'Federation');
  assert.equal(prize.originFaction, 'Bloc', 'captured prize inherits builder originFaction');
  assert.equal(weaponRange(captured, prize, 'phasers'), 32, 'Federation-crewed Bloc prize keeps +2 phaser range');
  assert.equal(turnRateOf(captured, prize), 90, 'and keeps Bloc turn rate');

  // Tactics preview & actionAvailability reflect Bloc +2 phaser range and halved asteroid miss accurately.
  const blocPlayer = {
    ...withShips(game, (s) => (s.id === 'axis-flagship' ? { ...s, x: 132, y: 100 } : s)),
    playerShipId: 'bloc-cruiser-1',
    scanned: { 'axis-flagship': true },
  };
  assert.equal(actionAvailability(blocPlayer, { type: 'phasers', targetId: 'axis-flagship' }).available, true, '32u shot is legal for Bloc');
  const preview = tacticsPreview(blocPlayer, { weapon: 'phasers', targetId: 'axis-flagship' });
  assert.equal(preview.range, 32);
  assert.equal(preview.inRange, true);
  assert.equal(preview.struckArc, 'fore');
  assert.equal(preview.struckArcShields, 65, 'tactics preview reads Axis overdrive 65-pt fore arc');
  assert.equal(preview.modifiers.asteroidCover, TERRAIN.asteroidCoverMiss * 0.5, 'Bloc halves asteroid cover penalty in preview');
});
