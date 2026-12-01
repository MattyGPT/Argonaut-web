import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPlayerAction } from '../game/actions.js';
import { MANEUVER } from '../game/constants.js';
import { createOperationGame } from '../game/operations.js';
import { createGame, getShip, turnBudgetRemaining, volleyMissChance } from '../game/state.js';
import { resolveComputerTurns } from '../game/turns.js';

const stage = () => {
  const game = createGame({ seed: 'player-composite', reimagined: true });
  return {
    ...game,
    terrain: [],
    ships: game.ships.map((ship) => {
      if (ship.id === game.playerShipId) return { ...ship, x: 100, y: 100 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 120, y: 100 };
      return { ...ship, x: 300, y: 300 };
    }),
  };
};

test('a maneuver opens a volley window; the volley spends the stardate', () => {
  const moved = applyPlayerAction(stage(), { type: 'move', dx: 5, dy: 0 });
  assert.equal(moved.game.phase, 'player', 'the volley window stays open after the burn');
  assert.deepEqual(moved.game.playerActed, { move: true, volley: false });
  const both = applyPlayerAction(moved.game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.equal(both.game.phase, 'computer', 'the volley spends what is left of the stardate');

  // Firing first keeps the old one-command rhythm exactly.
  const volley = applyPlayerAction(stage(), { type: 'phasers', targetId: 'axis-flagship' });
  assert.equal(volley.game.phase, 'computer');
  const moveAfter = applyPlayerAction(volley.game, { type: 'move', dx: 5, dy: 0 });
  assert.equal(moveAfter.game, volley.game, 'no maneuver follows a volley');
  assert.match(moveAfter.messages.join(' '), /Wait for the player turn/);
});

test('a maneuver with nothing in gun reach ends the stardate as it always has', () => {
  const far = {
    ...stage(),
    ships: stage().ships.map((ship) => (ship.id === 'axis-flagship' ? { ...ship, x: 250, y: 250 } : ship)),
  };
  const moved = applyPlayerAction(far, { type: 'move', dx: 5, dy: 0 });
  assert.equal(moved.game.phase, 'computer', 'no volley available, no window opened');
  assert.equal(moved.game.playerActed, undefined);
});

test('a spent maneuver slot refuses a second burn, and pass ends the window', () => {
  const moved = applyPlayerAction(stage(), { type: 'move', dx: 5, dy: 0 });
  const again = applyPlayerAction(moved.game, { type: 'move', dx: 5, dy: 0 });
  assert.equal(again.game, moved.game, 'the second maneuver is refused');
  assert.match(again.messages.join(' '), /already maneuvered/);
  const passed = applyPlayerAction(moved.game, { type: 'pass' });
  assert.equal(passed.game.phase, 'computer', 'pass closes the window without a volley');
});

test('other commands still spend the stardate outright', () => {
  const passed = applyPlayerAction(stage(), { type: 'pass' });
  assert.equal(passed.game.phase, 'computer');
  assert.deepEqual(passed.game.playerActed ?? { move: false, volley: false }, { move: false, volley: false });
});

test('the boundary resets the slots', () => {
  const moved = applyPlayerAction(stage(), { type: 'move', dx: 5, dy: 0 });
  const both = applyPlayerAction(moved.game, { type: 'phasers', targetId: 'axis-flagship' });
  const next = resolveComputerTurns(both.game);
  assert.deepEqual(next.playerActed, { move: false, volley: false });
  assert.equal(next.phase, 'player');
});

test('a volley after a maneuver pays the composite miss, evasive excepted', () => {
  const game = stage();
  const shooter = getShip(game, game.playerShipId);
  const target = getShip(game, 'axis-flagship');
  const still = volleyMissChance(game, shooter, target);
  const maneuvering = volleyMissChance(game, { ...shooter, maneuvered: true }, target);
  assert.ok(Math.abs(maneuvering - still - MANEUVER.compositeMiss) < 1e-9, 'the composite term prices the moving shot');
  const evasive = { ...game, stances: { [shooter.id]: 'evasive' } };
  assert.equal(volleyMissChance(evasive, { ...shooter, maneuvered: true }, target),
    volleyMissChance(evasive, shooter, target), 'an evasive hull pays no composite miss');
  const firing = { ...game, stances: { [shooter.id]: 'firing' } };
  assert.equal(volleyMissChance(firing, { ...shooter, maneuvered: true }, target),
    volleyMissChance(game, { ...shooter, maneuvered: true }, target),
    'a firing hull loses its aim bonus on the move');
});

test('disengage stamps maneuvered so a post-disengage volley obeys composite aim pricing', () => {
  // Give the command ship a single damaged engine unit on a short burn so the
  // pursuer stays inside phaser range after disengaging, opening the volley window.
  const base = stage();
  const staged = {
    ...base,
    stances: { [base.playerShipId]: 'firing' },
    ships: base.ships.map((ship) => {
      if (ship.id === base.playerShipId) {
        return { ...ship, x: 100, y: 100, facing: 0, systems: { ...ship.systems, engines: 1 } };
      }
      if (ship.id === 'axis-flagship') return { ...ship, x: 105, y: 100 };
      return ship;
    }),
    power: { [base.playerShipId]: { shields: 4, weapons: 6, engines: 1, sensors: 4, tractor: 2 } },
  };
  const beforeShooter = getShip(staged, staged.playerShipId);
  const target = getShip(staged, 'axis-flagship');
  const stillMiss = volleyMissChance(staged, beforeShooter, target);

  const disengaged = applyPlayerAction(staged, { type: 'disengage' });
  const runner = getShip(disengaged.game, staged.playerShipId);
  assert.equal(disengaged.game.phase, 'player', 'in-range pursuer opens the composite volley window');
  assert.deepEqual(disengaged.game.playerActed, { move: true, volley: false });
  assert.equal(runner.maneuvered, true, 'disengage stamps maneuvered just like move');
  // In firing stance, maneuvering both drops the firing aim bonus (+0.05) and pays compositeMiss (+0.10).
  const movingMiss = volleyMissChance(disengaged.game, runner, target);
  assert.ok(movingMiss > stillMiss + MANEUVER.compositeMiss, 'post-disengage volley pays composite aim pricing and loses firing bonus');
  // Boundary clears maneuvered.
  const next = resolveComputerTurns(applyPlayerAction(disengaged.game, { type: 'pass' }).game);
  assert.equal(getShip(next, staged.playerShipId).maneuvered, false);
});

test('volleyInRange does not open a dead volley window in ion-storm cores, against nebula-hidden foes, or unseen operation contacts', () => {
  // 1. Ion-storm core jams all guns at the burn landing.
  const inCore = {
    ...stage(),
    terrain: [{ id: 'storm-1', type: 'ion-storm', x: 105, y: 100, radius: 20 }],
  };
  const stormMove = applyPlayerAction(inCore, { type: 'move', dx: 5, dy: 0 });
  assert.equal(stormMove.game.phase, 'computer', 'ion-storm core suppresses the volley window');
  assert.equal(stormMove.game.playerActed, undefined);

  // 2. Only in-range enemy is concealed inside a nebula (> reveal range 8).
  const inNebula = {
    ...stage(),
    terrain: [{ id: 'neb-1', type: 'nebula', x: 120, y: 100, radius: 10 }],
  };
  const nebulaMove = applyPlayerAction(inNebula, { type: 'move', dx: 5, dy: 0 });
  assert.equal(nebulaMove.game.phase, 'computer', 'nebula-hidden enemy suppresses the volley window');
  assert.equal(nebulaMove.game.playerActed, undefined);

  // 3. In an operation, an enemy outside local sensor visibility suppresses the volley window.
  const op = createOperationGame();
  const actor = getShip(op, op.playerShipId);
  const foe = op.ships.find((ship) => ship.status === 'active' && ship.faction !== 'Federation');
  const blindOp = {
    ...op,
    terrain: [],
    ships: op.ships.map((ship) => {
      if (ship.id === actor.id) return { ...ship, x: 100, y: 100, systems: { ...ship.systems, mapper: 0, scanner: 0 } };
      if (ship.id === foe.id) return { ...ship, x: 120, y: 100 };
      return { ...ship, x: 20, y: 20 };
    }),
  };
  const opMove = applyPlayerAction(blindOp, { type: 'move', dx: 5, dy: 0 });
  assert.equal(opMove.game.phase, 'computer', 'unseen operation enemy suppresses the volley window');
  assert.equal(opMove.game.playerActed, undefined);
});

test('setFacing enforces the 120°/stardate turn budget, blocks disengage bow-snaps, resets at stardate end, and leaves Classic untouched', () => {
  const base = {
    ...stage(),
    ships: stage().ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, facing: 0 } : ship)),
  };
  const flagship = getShip(base, 'fed-flagship');
  assert.equal(turnBudgetRemaining(base, flagship), MANEUVER.turnRate);

  // 1. Single absolute turn beyond 120° clamps to 120° and warns clearly.
  const over = applyPlayerAction(base, { type: 'facing', degrees: 180 });
  assert.equal(getShip(over.game, 'fed-flagship').facing, 120);
  assert.equal(turnBudgetRemaining(over.game, getShip(over.game, 'fed-flagship')), 0);
  assert.match(over.messages.join(' '), /120°\/stardate helm limit reached/);

  // 2. Further turning past the 120° limit in the same stardate is refused.
  const refused = applyPlayerAction(over.game, { type: 'facing', degrees: 180 });
  assert.equal(refused.game, over.game);
  assert.match(refused.messages.join(' '), /120°\/stardate helm turn limit/);
  const refusedDelta = applyPlayerAction(over.game, { type: 'facing', deltaDegrees: 45 });
  assert.equal(refusedDelta.game, over.game);
  assert.match(refusedDelta.messages.join(' '), /120°\/stardate helm turn limit/);

  // 3. Relative delta turn beyond 120° port clamps to 240°.
  const portOver = applyPlayerAction(base, { type: 'facing', deltaDegrees: -180 });
  assert.equal(getShip(portOver.game, 'fed-flagship').facing, 240);
  assert.equal(turnBudgetRemaining(portOver.game, getShip(portOver.game, 'fed-flagship')), 0);

  // 4. Disengage (180° away, burning all 120°) leaves 0° helm budget in the volley window — no bow-snap!
  const shortEngine = {
    ...base,
    ships: base.ships.map((ship) => (ship.id === 'fed-flagship'
      ? { ...ship, x: 100, y: 100, facing: 0, systems: { ...ship.systems, engines: 1 } }
      : ship.id === 'axis-flagship' ? { ...ship, x: 105, y: 100 } : ship)),
    power: { 'fed-flagship': { shields: 4, weapons: 6, engines: 1, sensors: 4, tractor: 2 } },
  };
  const disengaged = applyPlayerAction(shortEngine, { type: 'disengage' });
  assert.equal(disengaged.game.phase, 'player');
  assert.equal(getShip(disengaged.game, 'fed-flagship').facing, 120);
  assert.equal(turnBudgetRemaining(disengaged.game, getShip(disengaged.game, 'fed-flagship')), 0);
  const snapBack = applyPlayerAction(disengaged.game, { type: 'facing', degrees: 0 });
  assert.equal(snapBack.game, disengaged.game, 'post-disengage bow-snap is refused');
  assert.match(snapBack.messages.join(' '), /120°\/stardate helm turn limit/);

  // 5. Pre-turning 120° then moving cannot stack another 120° turn in the same stardate.
  const preTurned = applyPlayerAction(base, { type: 'facing', degrees: 120 });
  const movedAfterTurn = applyPlayerAction(preTurned.game, { type: 'move', dx: -5, dy: 0 });
  assert.equal(getShip(movedAfterTurn.game, 'fed-flagship').facing, 120, 'move respects remaining 0° turn budget');

  // 6. Partial move (45° turn) leaves 75° remaining for post-move helm adjustment.
  const angled = applyPlayerAction(base, { type: 'move', dx: 5, dy: 5 });
  assert.equal(getShip(angled.game, 'fed-flagship').facing, 45);
  assert.equal(turnBudgetRemaining(angled.game, getShip(angled.game, 'fed-flagship')), 75);
  const trim = applyPlayerAction(angled.game, { type: 'facing', deltaDegrees: 90 });
  assert.equal(getShip(trim.game, 'fed-flagship').facing, 120, 'post-move turn clamps at remaining 75° budget');
  assert.equal(turnBudgetRemaining(trim.game, getShip(trim.game, 'fed-flagship')), 0);

  // 7. Stardate boundary resets the turn budget cleanly.
  const nextTurn = resolveComputerTurns(applyPlayerAction(trim.game, { type: 'pass' }).game);
  assert.equal(nextTurn.turnBudget, undefined, 'cleared turnBudget is omitted from game state');
  assert.equal(turnBudgetRemaining(nextTurn, getShip(nextTurn, 'fed-flagship')), MANEUVER.turnRate);

  // 8. Classic ships never gain any turnBudget state.
  const classic = createGame({ seed: 'classic-turn-budget' });
  assert.equal(classic.turnBudget, undefined);
  assert.ok(classic.ships.every((ship) => !('turnBudget' in ship)));
  assert.equal(turnBudgetRemaining(classic, getShip(classic, classic.playerShipId)), null);
  const classicMove = applyPlayerAction(classic, { type: 'move', dx: 2, dy: 0 });
  assert.equal(classicMove.game.turnBudget, undefined);
  assert.ok(classicMove.game.ships.every((ship) => !('turnBudget' in ship)));
});
