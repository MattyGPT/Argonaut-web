import test from 'node:test';
import assert from 'node:assert/strict';
import { FACTIONS, SCENARIOS, SCENARIO_IDS, TERRAIN, VOLATILE } from '../game/constants.js';
import { createGame, defaultLoadout, effectiveFeatureRadius, getShip, ionStormZone, isDrone, solarFlareForTurn } from '../game/state.js';
import { applyPlayerAction, captureHull, sensorSweep } from '../game/actions.js';
import { evaluateOutcome, resolveComputerTurns, resolveDocking, resolveObjectives, resolvePowerRegen, resolveVolatileSpace } from '../game/turns.js';
import { computePrizeScores, flightRecorderReady, huntClueForTurn, huntInterceptClues, quadrantOf, scenarioOutcome, scenarioProgress } from '../game/scenarios.js';

const withShips = (game, fn) => ({ ...game, ships: game.ships.map(fn) });

// --- Hunt the Hunter (hunt-the-vendetta) ---

test('Reimagined vendetta picks from any non-drone enemy warship, while Classic still picks enemy flagships', () => {
  const reimaginedIds = new Set();
  for (let i = 0; i < 40; i += 1) {
    const seed = `hunt-pool-${i}`;
    const classic = createGame({ seed });
    assert.ok(classic.vendettaShipId.endsWith('-flagship'), 'Classic vendetta is always an enemy flagship');
    assert.notEqual(classic.vendettaShipId, 'fed-flagship');

    const reimagined = createGame({ seed, reimagined: true, scenario: 'hunt-the-vendetta' });
    const hunter = getShip(reimagined, reimagined.vendettaShipId);
    assert.ok(hunter);
    assert.notEqual(hunter.faction, FACTIONS.FEDERATION);
    assert.equal(isDrone(hunter), false);
    assert.notEqual(hunter.className, 'Starbase');
    reimaginedIds.add(hunter.id);
  }
  assert.ok([...reimaginedIds].some((id) => !id.endsWith('-flagship')),
    `Reimagined should draw non-flagship warships as hunters, saw: ${[...reimaginedIds].join(', ')}`);
});

test('Hunt the hunter emits deterministic Radio Intercept Clues every 5 stardates without leaking hull name or exact coordinates', () => {
  const base = createGame({ seed: 'hunt-clues', reimagined: true, loadout: defaultLoadout(), scenario: 'hunt-the-vendetta' });
  const hunter = getShip(base, base.objectiveShipId);
  assert.equal(huntClueForTurn(base, 4), null);

  const clue5 = huntClueForTurn(base, 5);
  assert.equal(clue5.kind, 'faction');
  assert.ok(clue5.text.includes(hunter.faction));
  assert.ok(!clue5.text.includes(hunter.name), 'clue must never name the hull');
  assert.ok(!clue5.text.includes(`${hunter.x}, ${hunter.y}`), 'clue must never leak coordinates');

  const clue10 = huntClueForTurn(base, 10);
  assert.equal(clue10.kind, 'class');
  assert.ok(clue10.text.toLowerCase().includes(hunter.className.toLowerCase()));
  assert.ok(!clue10.text.includes(hunter.name));

  const clue15 = huntClueForTurn(base, 15);
  assert.equal(clue15.kind, 'quadrant');
  assert.ok(clue15.text.includes(quadrantOf(base, hunter)));
  assert.ok(!clue15.text.includes(`${hunter.x}, ${hunter.y}`));

  const progress15 = scenarioProgress({ ...base, turn: 15 }).join('\n');
  assert.equal(huntInterceptClues({ ...base, turn: 15 }).length, 3);
  assert.ok(progress15.includes(hunter.faction));
  assert.ok(!progress15.includes(hunter.name));
  assert.ok(!progress15.includes(`${hunter.x}, ${hunter.y}`));

  // Running through stardate 5 boundary appends clue into game.huntClues & narrative log.
  const quiet = withShips(base, (ship) => ({ ...ship, x: ship.faction === FACTIONS.FEDERATION ? 10 : 300, y: 10 }));
  const turn5 = resolveComputerTurns({ ...quiet, turn: 4, phase: 'computer' });
  assert.equal(turn5.turn, 5);
  assert.equal(turn5.huntClues?.length, 1);
  assert.equal(turn5.huntClues[0].turn, 5);
  assert.ok(turn5.log.some((line) => /Radio intercept \(stardate 5\)/.test(line)));
});

test('Hunt the hunter shifts to Recover Flight Recorder when hunter dies unidentified, solvable by approach or scan within 15u', () => {
  const base = createGame({ seed: 'hunt-recorder', reimagined: true, loadout: defaultLoadout(), scenario: 'hunt-the-vendetta' });
  const hunterId = base.objectiveShipId;
  const deadFar = withShips({ ...base, terrain: [] }, (ship) => {
    if (ship.id === hunterId) return { ...ship, x: 40, y: 40, status: 'destroyed' };
    if (ship.faction === FACTIONS.FEDERATION) return { ...ship, x: 200, y: 200 };
    return { ...ship, x: 280, y: 280 };
  });
  assert.equal(flightRecorderReady(deadFar), true);
  assert.equal(scenarioOutcome(deadFar), null, 'no unfair instant loss');
  assert.match(scenarioProgress(deadFar).join(' '), /Recover Flight Recorder.*15 units/);

  // Scan from 20u away (> 15u recorderRange) is refused!
  const at20 = withShips(deadFar, (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 60, y: 40 } : ship));
  assert.equal(applyPlayerAction(at20, { type: 'scan', targetId: hunterId }).game, at20);

  // Scan within 15u recovers the flight recorder and wins!
  const at12 = withShips(deadFar, (ship) => (ship.id === 'fed-flagship' ? { ...ship, x: 52, y: 40 } : ship));
  const scanned = applyPlayerAction(at12, { type: 'scan', targetId: hunterId });
  assert.equal(scanned.game.flightRecorderRecovered, true);
  assert.equal(scanned.game.scanned[hunterId], true);
  assert.equal(evaluateOutcome(scanned.game).kind, 'scenario-win');

  // Hover sensorSweep within 15u also recovers it cleanly!
  const swept = sensorSweep(at12, hunterId);
  assert.equal(swept.flightRecorderRecovered, true);
  assert.equal(swept.scanned[hunterId], true);

  // Direct approach within 15u without scanning wins immediately as well!
  assert.equal(evaluateOutcome(at12).kind, 'scenario-win');
  assert.match(evaluateOutcome(at12).message, /Flight recorder recovered/);
});

// --- Hold Xanadu (defend-xanadu) ---

test('Hold Xanadu guarantees at least one enemy alliance opens on raid and escalates at stardates 10 and 20', () => {
  for (let i = 0; i < 30; i += 1) {
    const game = createGame({ seed: `defend-raid-${i}`, reimagined: true, scenario: 'defend-xanadu' });
    const raiders = Object.entries(game.strategies)
      .filter(([faction, strat]) => faction !== FACTIONS.FEDERATION && strat === 'raid');
    assert.ok(raiders.length >= 1, `seed ${i} must have at least one enemy raider on startup`);
  }

  // Test escalation at stardate 10 (2nd alliance joins) and stardate 20 (all remaining join).
  const base = createGame({ seed: 'defend-escalate', reimagined: true, loadout: defaultLoadout(), scenario: 'defend-xanadu' });
  const forced = {
    ...withShips(base, (ship) => ({ ...ship, x: ship.faction === FACTIONS.FEDERATION ? 160 : 10, y: ship.faction === FACTIONS.FEDERATION ? 160 : 10 })),
    strategies: { Federation: 'battle', Axis: 'raid', Bloc: 'battle', Cabal: 'relays' },
    turn: 9,
    phase: 'computer',
  };
  const at10 = resolveComputerTurns(forced);
  assert.equal(at10.turn, 10);
  const raiders10 = [FACTIONS.AXIS, FACTIONS.BLOC, FACTIONS.CABAL].filter((f) => at10.strategies[f] === 'raid');
  assert.equal(raiders10.length, 2, 'second enemy alliance commits to raid at stardate 10');
  assert.ok(at10.log.some((line) => /commit to the siege on Xanadu/i.test(line)));

  const at20 = resolveComputerTurns({ ...at10, turn: 19, phase: 'computer' });
  assert.equal(at20.turn, 20);
  const raiders20 = [FACTIONS.AXIS, FACTIONS.BLOC, FACTIONS.CABAL].filter((f) => at20.strategies[f] === 'raid');
  assert.equal(raiders20.length, 3, 'all active enemy alliances commit to all-out siege at stardate 20');
  assert.ok(at20.log.some((line) => /All-out siege/i.test(line)));
});

// --- Prize War (prize-war) ---

test('Prize War tracks captured/held & docked prizes on game.prizeScores and wins at 3 prizes', () => {
  assert.ok(SCENARIO_IDS.includes('prize-war'));
  const base = createGame({ seed: 'prize-war-1', reimagined: true, loadout: defaultLoadout(), scenario: 'prize-war' });
  assert.deepEqual(base.prizeScores, { Federation: 0, Axis: 0, Bloc: 0, Cabal: 0 });
  assert.equal(createGame({ seed: 'prize-war-1' }).prizeScores, undefined, 'Classic carries no prizeScores');
  assert.equal(createGame({ seed: 'prize-war-1', reimagined: true }).prizeScores, undefined, 'annihilation carries no prizeScores');

  // Capture 3 enemy derelicts sequentially: 1st & 2nd keep war active, 3rd wins!
  let state = withShips(base, (ship) => {
    if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100, crew: 200 };
    if (['axis-cruiser-1', 'bloc-cruiser-1', 'cabal-cruiser-1'].includes(ship.id)) {
      return { ...ship, x: 102, y: 100, status: 'vacant', crew: 0 };
    }
    return ship;
  });
  state = captureHull(state, getShip(state, 'fed-flagship'), getShip(state, 'axis-cruiser-1'), 10).game;
  assert.equal(state.prizeScores.Federation, 1);
  assert.equal(evaluateOutcome(state).kind, 'active');

  // Dock the 1st prize at Xanadu to permanently secure its prize point!
  const xanadu = getShip(state, 'xanadu');
  state = withShips(state, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, x: xanadu.x + 2, y: xanadu.y } : ship));
  state = resolveDocking(state).game;
  assert.ok(state.prizeDocked.Federation.includes('axis-cruiser-1'));
  // Even if axis-cruiser-1 is later destroyed, its docked prize point stays locked in!
  state = withShips(state, (ship) => (ship.id === 'axis-cruiser-1' ? { ...ship, status: 'destroyed' } : ship));
  assert.equal(computePrizeScores(state).Federation, 1);

  state = captureHull(state, getShip(state, 'fed-flagship'), getShip(state, 'bloc-cruiser-1'), 10).game;
  assert.equal(state.prizeScores.Federation, 2);
  assert.equal(evaluateOutcome(state).kind, 'active');

  state = captureHull(state, getShip(state, 'fed-flagship'), getShip(state, 'cabal-cruiser-1'), 10).game;
  assert.equal(state.prizeScores.Federation, 3);
  const win = evaluateOutcome(state);
  assert.equal(win.kind, 'scenario-win');
  assert.match(win.message, /Corsair Rules/);
  assert.match(scenarioProgress(state).join(' '), /Federation: 3\/3/);

  // Enemy reaching 3 prizes produces scenario-loss.
  const enemyWin = evaluateOutcome({ ...base, prizeScores: { Federation: 1, Axis: 3, Bloc: 0, Cabal: 0 } });
  assert.equal(enemyWin.kind, 'scenario-loss');
  assert.match(enemyWin.message, /Axis forces have claimed 3 prizes/);
});

// --- Relay Dominance (relay-dominance) ---

test('Relay Dominance spawns 3 relay nodes, awards +1 CP/stardate for majority (2/3), avoids stalemate, and wins at 25 CP', () => {
  assert.ok(SCENARIO_IDS.includes('relay-dominance'));
  for (let i = 0; i < 15; i += 1) {
    const g = createGame({ seed: `relay-dom-${i}`, reimagined: true, scenario: 'relay-dominance' });
    const relays = g.terrain.filter((f) => f.type === 'relay');
    assert.equal(relays.length, 3, `seed ${i} spawns 3 relays`);
    assert.deepEqual(g.relayControl, { Federation: 0, Axis: 0, Bloc: 0, Cabal: 0 });
  }

  const base = createGame({ seed: 'relay-dom-score', reimagined: true, loadout: defaultLoadout(), scenario: 'relay-dominance' });
  const relays = base.terrain.filter((f) => f.type === 'relay');

  // Holding only 1 of 3 relays awards 0 CP.
  const oneHeld = withShips(base, (ship) => {
    if (ship.id === 'fed-cruiser-1') return { ...ship, x: relays[0].x, y: relays[0].y };
    return { ...ship, x: 5, y: 5 };
  });
  const afterOne = resolveObjectives(oneHeld).game;
  assert.equal(afterOne.relayControl.Federation, 0, '1/3 relays is not a majority');

  // Holding 2 of 3 relays awards +1 CP!
  const twoHeld = withShips(oneHeld, (ship) => (ship.id === 'fed-cruiser-2' ? { ...ship, x: relays[1].x, y: relays[1].y } : ship));
  const afterTwo = resolveObjectives(twoHeld);
  assert.equal(afterTwo.game.relayControl.Federation, 1, '2/3 relays earns +1 CP');
  assert.ok(afterTwo.messages.some((line) => /\+1 CP/.test(line)));
  assert.match(scenarioProgress(afterTwo.game).join(' '), /Federation: 1\/25 CP \(2 relays\)/);

  // Reaching 25 CP wins the war!
  const nearWin = { ...twoHeld, relayControl: { Federation: 24, Axis: 5, Bloc: 0, Cabal: 0 } };
  const winning = resolveObjectives(nearWin).game;
  assert.equal(winning.relayControl.Federation, 25);
  assert.equal(evaluateOutcome(winning).kind, 'scenario-win');
  assert.match(evaluateOutcome(winning).message, /25 Control Points/);

  // Enemy hitting 25 CP produces scenario-loss.
  const enemyWin = evaluateOutcome({ ...base, relayControl: { Federation: 10, Axis: 0, Bloc: 25, Cabal: 0 } });
  assert.equal(enemyWin.kind, 'scenario-loss');
  assert.match(enemyWin.message, /Bloc forces have reached 25 Control Points/);

  // Holding majority relays for 14 quiet stardates does NOT trip stalemate draw because CP is advancing!
  let quiet = {
    ...twoHeld,
    orders: { 'fed-cruiser-1': { type: 'hold', targetId: null }, 'fed-cruiser-2': { type: 'hold', targetId: null } },
    ships: twoHeld.ships.map((ship) => {
      if (['fed-cruiser-1', 'fed-cruiser-2'].includes(ship.id)) return ship;
      if (ship.id === 'axis-flagship') return { ...ship, x: 315, y: 315, systems: { ...ship.systems, engines: 0, phasers: 1, photons: 0 } };
      if (ship.id === 'fed-flagship') return { ...ship, x: 5, y: 315 };
      return { ...ship, status: 'destroyed' };
    }),
  };
  for (let t = 0; t < 14 && !quiet.outcome; t += 1) {
    quiet = resolveComputerTurns({ ...quiet, phase: 'computer' });
  }
  assert.equal(quiet.outcome, null, 'accruing relay CP prevents false stalemate draw');
  assert.equal(quiet.stalemateRounds, 0);
  assert.ok(quiet.relayControl.Federation >= 14);
});

// --- Opt-In Volatile Space ---

test('Volatile Space is strictly opt-in and never touches Classic or default Reimagined', () => {
  assert.deepEqual(createGame({ seed: 'vol-off' }), createGame({ seed: 'vol-off', volatileSpace: false }));
  assert.deepEqual(createGame({ seed: 'vol-off' }), createGame({ seed: 'vol-off', volatileSpace: true }), 'Classic ignores volatileSpace');
  assert.deepEqual(createGame({ seed: 'vol-off', reimagined: true }), createGame({ seed: 'vol-off', reimagined: true, volatileSpace: false }));
  const plain = createGame({ seed: 'vol-off', reimagined: true });
  assert.equal(plain.volatileSpace, undefined);
  assert.equal(plain.solarFlare, undefined);
  assert.ok(plain.terrain.every((feature) => feature.v === undefined));
});

test('Volatile Space drifts nebulae & ion storms (1-2 u/stardate) with bound reflection and never drifts asteroids/relays', () => {
  const game = createGame({ seed: 'vol-drift', reimagined: true, volatileSpace: true });
  assert.equal(game.volatileSpace, true);
  assert.ok(game.solarFlare);

  for (const feature of game.terrain) {
    if (VOLATILE.driftingTypes.includes(feature.type)) {
      assert.ok(feature.v, `${feature.id} carries drift velocity`);
      const speed = Math.hypot(feature.v.x, feature.v.y);
      assert.ok(speed >= 0.99 && speed <= 2.01, `${feature.id} drift speed ${speed} in [1, 2]`);
    } else {
      assert.equal(feature.v, undefined, `${feature.id} (${feature.type}) must not drift`);
    }
  }

  const drifted = resolveVolatileSpace(game).game;
  for (let i = 0; i < game.terrain.length; i += 1) {
    const before = game.terrain[i];
    const after = drifted.terrain[i];
    if (VOLATILE.driftingTypes.includes(before.type)) {
      assert.ok(after.x !== before.x || after.y !== before.y, `${before.id} drifted`);
    } else {
      assert.equal(after.x, before.x);
      assert.equal(after.y, before.y);
    }
  }

  // Test clean boundary reflection at maxBound!
  const edge = game.gridSize - TERRAIN.edgeMargin;
  const nearEdge = {
    ...game,
    terrain: [{ id: 'nebula-edge', type: 'nebula', x: edge - 0.5, y: TERRAIN.edgeMargin + 0.5, radius: 30, v: { x: 1.5, y: -1.5 } }],
  };
  const bounced = resolveVolatileSpace(nearEdge).game.terrain[0];
  assert.ok(bounced.x <= edge && bounced.v.x < 0, 'reflected cleanly off right bound');
  assert.ok(bounced.y >= TERRAIN.edgeMargin && bounced.v.y > 0, 'reflected cleanly off top bound');
});

test('Volatile Space Solar Flares telegraph 2 stardates ahead, pause shield regen, and expand ion storm rings by +4u', () => {
  const base = createGame({ seed: 'vol-flare', reimagined: true, volatileSpace: true });
  const firstFlare = base.solarFlare.nextTurn;
  assert.ok(firstFlare >= VOLATILE.flareInterval[0] && firstFlare <= VOLATILE.flareInterval[1]);
  assert.equal(base.solarFlare.warningTurn, firstFlare - 2);
  assert.equal(base.solarFlare.phase, 'calm');
  assert.equal(base.solarFlare.active, false);

  // Warning 2 stardates ahead, then active on flare stardate, then calm + next cycle scheduled 7-9 turns later!
  const warn2 = solarFlareForTurn(base.seed, firstFlare - 2, base.solarFlare);
  assert.equal(warn2.phase, 'warning');
  assert.equal(warn2.turnsUntil, 2);
  assert.equal(warn2.active, false);

  const active = solarFlareForTurn(base.seed, firstFlare, warn2);
  assert.equal(active.phase, 'active');
  assert.equal(active.active, true);
  assert.equal(active.stormExpand, 4);

  const after = solarFlareForTurn(base.seed, firstFlare + 1, active);
  assert.equal(after.active, false);
  assert.ok(after.nextTurn - firstFlare >= 7 && after.nextTurn - firstFlare <= 9);

  // On flare stardate: shield regeneration pauses!
  const wounded = withShips({ ...base, solarFlare: active }, (ship) => (
    ship.id === 'fed-flagship' ? { ...ship, shields: 100 } : ship
  ));
  const regen = resolvePowerRegen(wounded);
  assert.equal(getShip(regen.game, 'fed-flagship').shields, 100, 'shield regen paused during Solar Flare');
  assert.match(regen.messages.join(' '), /Solar Flare interference pauses reactor shield regeneration/);

  // On calm stardate: shield regen works normally!
  const calmRegen = resolvePowerRegen({ ...wounded, solarFlare: base.solarFlare });
  assert.ok(getShip(calmRegen.game, 'fed-flagship').shields > 100, 'shield regen runs normally when calm');

  // On flare stardate: ion storm ring expands by +4 units and normalizes when calm!
  const storm = base.terrain.find((f) => f.type === 'ion-storm');
  const ringPoint = { x: storm.x + storm.radius + 3, y: storm.y }; // 3u past base radius (< +4u)
  assert.equal(effectiveFeatureRadius(base, storm), storm.radius);
  assert.equal(ionStormZone(base, ringPoint), null, 'outside ring when calm');
  const flareState = { ...base, solarFlare: active };
  assert.equal(effectiveFeatureRadius(flareState, storm), storm.radius + 4);
  assert.equal(ionStormZone(flareState, ringPoint), 'ring', 'caught in expanded +4u ion storm ring during Solar Flare');
});
