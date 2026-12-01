import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPlayerAction, launchDrones, weaponDamage } from '../game/actions.js';
import {
  MANEUVER,
  MISS_CHANCE,
  RANGES,
  REIMAGINED_WEAPON_DAMAGE_SCALE,
  SPREAD,
  STANCE,
  SURGICAL_DAMAGE_FACTOR,
  TERRAIN,
} from '../game/constants.js';
import { createOperationGame, OPERATION_SEEDS } from '../game/operations.js';
import { createRng } from '../game/rng.js';
import {
  arcsOf,
  createGame,
  defaultLoadout,
  getShip,
  powerEffect,
  struckArc,
  volleyMissChance,
} from '../game/state.js';
import { calledSystemTargets, PREVIEW_WEAPONS, tacticsPreview } from '../game/tactics-preview.js';

const stage = (options = {}, patchShip = (ship) => ship) => {
  const base = createGame({
    seed: 'tactics-preview',
    ...(options.reimagined ? { loadout: defaultLoadout() } : {}),
    ...options,
  });
  return {
    ...base,
    terrain: [],
    ships: base.ships.map((ship) => {
      if (ship.id === base.playerShipId) {
        return patchShip({ ...ship, x: 50, y: 50, ...(base.reimagined ? { facing: 0 } : {}) });
      }
      if (ship.id === 'axis-flagship') {
        return patchShip({ ...ship, x: 70, y: 50, ...(base.reimagined ? { facing: 180 } : {}) });
      }
      return patchShip({ ...ship, x: base.reimagined ? 280 : 95, y: base.reimagined ? 280 : 95 });
    }),
  };
};

test('Classic projection returns calibrated hit chance, exact damage band, no arcs, and no called systems when precision is off', () => {
  const game = stage({ reimagined: false, precision: false });
  const before = JSON.stringify(game);
  const preview = tacticsPreview(game, { weapon: 'phasers', targetId: 'axis-flagship' });

  assert.equal(preview.weapon, 'phasers');
  assert.equal(preview.targetKnown, true);
  assert.equal(preview.internalsKnown, false);
  assert.equal(preview.available, true);
  assert.equal(preview.inRange, true);
  assert.equal(preview.range, RANGES.phasers);
  assert.equal(preview.distance, 20);
  assert.equal(preview.ballistic, false);
  assert.equal(preview.missChance, MISS_CHANCE);
  assert.equal(preview.hitChance, 1 - MISS_CHANCE);
  assert.deepEqual(preview.modifiers, {
    base: MISS_CHANCE,
    stance: 0,
    shooterStance: { stance: 'standard', delta: 0, suppressedByMove: false },
    targetStance: { stance: 'standard', delta: 0 },
    asteroidCover: 0,
    ionRing: 0,
    compositeMove: 0,
    rawMiss: MISS_CHANCE,
    clamped: false,
  });
  assert.equal(preview.struckArc, null);
  assert.equal(preview.struckArcShields, null);
  assert.equal(preview.struckArcCapacity, null);
  assert.deepEqual(preview.calledSystems, []);
  assert.equal(preview.damage.weaponsPower, 1);
  assert.equal(preview.damage.surgical, false);
  assert.equal(preview.damage.powerPercent, 100);
  assert.equal(JSON.stringify(game), before, 'projection never mutates game state or randomStep');
});

test('Classic+Precision scales phaser damage by power and surgical factor, and lists valid called systems honestly', () => {
  const game = stage({ reimagined: false, precision: true }, (ship) => (
    ship.id === 'axis-flagship'
      ? { ...ship, systems: { ...ship.systems, engines: 0, phasers: 2 } }
      : ship
  ));

  // Before scanning: target is visible, so nominal class systems are listed, but live damage is NEVER leaked.
  const unscanned = tacticsPreview(game, { weapon: 'phasers', targetId: 'axis-flagship', power: 50, focus: 'engines' });
  assert.equal(unscanned.targetKnown, true);
  assert.equal(unscanned.internalsKnown, false);
  assert.ok(unscanned.calledSystems.length > 0);
  const unscannedEngines = unscanned.calledSystems.find((entry) => entry.name === 'engines');
  assert.ok(unscannedEngines);
  assert.equal(unscannedEngines.installed, 5);
  assert.equal(unscannedEngines.units, null, 'unscanned enemy live system units are never leaked');
  assert.equal(unscannedEngines.disabled, null, 'unscanned enemy disabled status is never leaked');

  // Verify surgical + 50% power scaling matches full-power baseline.
  const full = tacticsPreview(game, { weapon: 'phasers', targetId: 'axis-flagship', power: 100 });
  assert.equal(unscanned.damage.surgical, true);
  assert.equal(unscanned.damage.focus, 'engines');
  assert.equal(unscanned.damage.powerPercent, 50);
  assert.equal(unscanned.damage.min, Math.round(full.damage.min * 0.5 * SURGICAL_DAMAGE_FACTOR));
  assert.equal(unscanned.damage.max, Math.round(full.damage.max * 0.5 * SURGICAL_DAMAGE_FACTOR));

  // Invalid called system name is ignored (not surgical).
  const bogus = tacticsPreview(game, { weapon: 'phasers', targetId: 'axis-flagship', focus: 'warp-core' });
  assert.equal(bogus.damage.surgical, false);
  assert.equal(bogus.damage.focus, null);

  // Photons ignore precision power/focus dials.
  const photons = tacticsPreview(game, { weapon: 'photons', targetId: 'axis-flagship', power: 25, focus: 'engines' });
  assert.equal(photons.damage.powerPercent, 100);
  assert.equal(photons.damage.surgical, false);
  assert.deepEqual(photons.calledSystems, []);

  // After scanning: live units and disabled flags populate accurately.
  const scanned = { ...game, scanned: { 'axis-flagship': true } };
  const afterScan = tacticsPreview(scanned, { weapon: 'phasers', targetId: 'axis-flagship', focus: 'engines' });
  assert.equal(afterScan.internalsKnown, true);
  const scannedEngines = afterScan.calledSystems.find((entry) => entry.name === 'engines');
  assert.equal(scannedEngines.units, 0);
  assert.equal(scannedEngines.disabled, true);
  const scannedPhasers = afterScan.calledSystems.find((entry) => entry.name === 'phasers');
  assert.equal(scannedPhasers.units, 2);
  assert.equal(scannedPhasers.disabled, false);
});

test('Reimagined modifier breakdown matches volleyMissChance across stances, asteroids, ion ring, composite move, and clamps', () => {
  const scenarios = [
    { label: 'standard vs firing (Axis default)', patchGame: (g) => g, patchActor: (s) => s },
    { label: 'firing vs firing (hits missFloor clamp)', patchGame: (g) => ({ ...g, stances: { [g.playerShipId]: 'firing', 'axis-flagship': 'firing' } }), patchActor: (s) => s },
    { label: 'evasive vs evasive', patchGame: (g) => ({ ...g, stances: { [g.playerShipId]: 'evasive', 'axis-flagship': 'evasive' } }), patchActor: (s) => s },
    { label: 'asteroid cover + ion ring', patchGame: (g) => ({ ...g, terrain: [{ id: 'a1', type: 'asteroids', x: 60, y: 50, radius: 4 }, { id: 'i1', type: 'ion-storm', x: 35, y: 50, radius: 20 }] }), patchActor: (s) => s },
    { label: 'composite move in standard stance', patchGame: (g) => g, patchActor: (s) => ({ ...s, maneuvered: true }) },
    { label: 'composite move in firing stance loses firing aim bonus', patchGame: (g) => ({ ...g, stances: { [g.playerShipId]: 'firing' } }), patchActor: (s) => ({ ...s, maneuvered: true }) },
    { label: 'composite move in evasive stance pays no composite penalty', patchGame: (g) => ({ ...g, stances: { [g.playerShipId]: 'evasive' } }), patchActor: (s) => ({ ...s, maneuvered: true }) },
    {
      label: 'stacked penalties hit missCeil clamp',
      patchGame: (g) => ({
        ...g,
        stances: { [g.playerShipId]: 'evasive', 'axis-flagship': 'evasive' },
        terrain: [
          { id: 'a1', type: 'asteroids', x: 60, y: 50, radius: 5 },
          { id: 'i1', type: 'ion-storm', x: 35, y: 50, radius: 20 },
        ],
      }),
      patchActor: (s) => s,
    },
  ];

  for (const { label, patchGame, patchActor } of scenarios) {
    const base = stage({ reimagined: true }, (ship) => (ship.id === 'fed-flagship' ? patchActor(ship) : ship));
    const game = patchGame(base);
    const actor = getShip(game, game.playerShipId);
    const target = getShip(game, 'axis-flagship');
    const preview = tacticsPreview(game, { weapon: 'phasers', targetId: 'axis-flagship' });
    const expectedMiss = volleyMissChance(game, actor, target);

    assert.equal(preview.missChance, expectedMiss, `${label}: missChance matches volleyMissChance`);
    assert.equal(preview.hitChance, 1 - expectedMiss, `${label}: hitChance is 1 - missChance`);
    const summed = preview.modifiers.base
      + preview.modifiers.stance
      + preview.modifiers.asteroidCover
      + preview.modifiers.ionRing
      + preview.modifiers.compositeMove;
    assert.ok(Math.abs(summed - preview.modifiers.rawMiss) < 1e-12, `${label}: breakdown terms sum to rawMiss`);
  }

  // Spot-check specific breakdown fields.
  const coverAndRing = {
    ...stage({ reimagined: true }, (ship) => (ship.id === 'fed-flagship' ? { ...ship, maneuvered: true } : ship)),
    stances: { 'fed-flagship': 'firing', 'axis-flagship': 'evasive' },
    terrain: [
      { id: 'a1', type: 'asteroids', x: 60, y: 50, radius: 4 },
      { id: 'i1', type: 'ion-storm', x: 35, y: 50, radius: 20 },
    ],
  };
  const spot = tacticsPreview(coverAndRing, { weapon: 'phasers', targetId: 'axis-flagship' });
  assert.equal(spot.modifiers.base, MISS_CHANCE);
  assert.equal(spot.modifiers.asteroidCover, TERRAIN.asteroidCoverMiss);
  assert.equal(spot.modifiers.ionRing, TERRAIN.ionStormRingMiss);
  assert.equal(spot.modifiers.compositeMove, MANEUVER.compositeMiss);
  assert.equal(spot.modifiers.shooterStance.suppressedByMove, true);
  assert.equal(spot.modifiers.shooterStance.delta, 0);
  assert.equal(spot.modifiers.targetStance.stance, 'evasive');
  assert.equal(spot.modifiers.targetStance.delta, STANCE.incomingMiss.evasive);
  assert.equal(spot.modifiers.stance, STANCE.incomingMiss.evasive);
});

test('damage bands match weapons reactor power, durability scale, special weapons, and bound 500 real weaponDamage rolls', () => {
  const game = stage({ reimagined: true }, (ship) => (
    ship.id === 'fed-flagship'
      ? { ...ship, systems: { ...ship.systems, ion: 2, spread: 2 } }
      : ship
  ));
  const actor = getShip(game, game.playerShipId);

  for (const weaponsAlloc of [0, 3, 6, 9]) {
    const powered = {
      ...game,
      power: { [actor.id]: { shields: 4, weapons: weaponsAlloc, engines: 4, sensors: 4, tractor: 2 } },
    };
    const eff = powerEffect(powered, actor, 'weapons');
    for (const weapon of PREVIEW_WEAPONS) {
      const preview = tacticsPreview(powered, { weapon, targetId: 'axis-flagship' });
      assert.ok(preview.damage, `${weapon} at weapons=${weaponsAlloc} produces a damage band`);
      assert.equal(preview.damage.weaponsPower, eff);
      assert.equal(preview.damage.nonLethal, weapon === 'ion');
      assert.equal(preview.damage.splashRadius, weapon === 'spread' ? SPREAD.splashRadius : null);
      const rng = createRng(`band-${weapon}-${weaponsAlloc}`);
      for (let i = 0; i < 500; i += 1) {
        const rolled = weaponDamage(weapon, actor, rng, 0, eff, REIMAGINED_WEAPON_DAMAGE_SCALE);
        assert.ok(rolled >= preview.damage.min && rolled <= preview.damage.max,
          `${weapon} roll ${rolled} at weapons=${weaponsAlloc} must fall inside [${preview.damage.min}, ${preview.damage.max}]`);
      }
    }
  }

  // Disabled weapon returns null damage and hardware-unavailable availability.
  const stripped = stage({ reimagined: true }, (ship) => (
    ship.id === 'fed-flagship' ? { ...ship, systems: { ...ship.systems, phasers: 0 } } : ship
  ));
  const disabled = tacticsPreview(stripped, { weapon: 'phasers', targetId: 'axis-flagship' });
  assert.equal(disabled.damage, null);
  assert.equal(disabled.available, false);
  assert.equal(disabled.reasonCode, 'hardware-unavailable');
});

test('projected struck shield arc matches geometry, stays null for ion and drones, and hides shield numbers until scanned', () => {
  for (const [facing, expectedArc] of [[180, 'fore'], [90, 'starboard'], [0, 'aft'], [270, 'port']]) {
    const game = stage({ reimagined: true }, (ship) => (
      ship.id === 'axis-flagship'
        ? { ...ship, facing, shields: 110, arcs: { fore: 10, starboard: 40, aft: 30, port: 30 } }
        : ship
    ));
    const unscanned = tacticsPreview(game, { weapon: 'phasers', targetId: 'axis-flagship' });
    assert.equal(unscanned.struckArc, expectedArc, `facing ${facing} exposes ${expectedArc}`);
    assert.equal(unscanned.struckArc, struckArc(game, getShip(game, 'fed-flagship'), getShip(game, 'axis-flagship')));
    assert.equal(unscanned.struckArcShields, null, 'unscanned enemy arc shields are never leaked');
    assert.equal(unscanned.struckArcCapacity, null);

    // Spread also projects primary struck arc; ion hits proportionally so arc is null.
    const spreadPreview = tacticsPreview(game, { weapon: 'spread', targetId: 'axis-flagship' });
    assert.equal(spreadPreview.struckArc, expectedArc);
    const ionPreview = tacticsPreview(game, { weapon: 'ion', targetId: 'axis-flagship' });
    assert.equal(ionPreview.struckArc, null);

    // Scanning reveals the struck arc's live shield points and capacity.
    const scanned = tacticsPreview({ ...game, scanned: { 'axis-flagship': true } }, { weapon: 'phasers', targetId: 'axis-flagship' });
    assert.equal(scanned.struckArcShields, arcsOf(game, getShip(game, 'axis-flagship'))[expectedArc]);
    assert.ok(scanned.struckArcCapacity > 0);
  }

  // Drones carry no directional shield arcs.
  const carrierGame = stage({ reimagined: true }, (ship) => (
    ship.id === 'axis-carrier' ? { ...ship, x: 72, y: 50 } : ship
  ));
  const withDrones = launchDrones(carrierGame, getShip(carrierGame, 'axis-carrier')).game;
  const drone = withDrones.ships.find((ship) => ship.droneOf === 'axis-carrier');
  assert.ok(drone);
  const vsDrone = tacticsPreview({ ...withDrones, phase: 'player' }, { weapon: 'phasers', targetId: drone.id });
  assert.equal(vsDrone.targetKnown, true);
  assert.equal(vsDrone.struckArc, null);
});

test('strict epistemic honesty: unseen, nebula-hidden, out-of-mapper, and operation-hidden targets leak zero facts', () => {
  // 1. Out of mapper range (mapper=3 -> range 60; place enemy at distance 80 with asteroids + evasive stance).
  const far = {
    ...stage({ reimagined: true, precision: true }, (ship) => (
      ship.id === 'axis-flagship' ? { ...ship, x: 130, y: 50, facing: 90 } : ship
    )),
    stances: { 'axis-flagship': 'evasive' },
    terrain: [{ id: 'a1', type: 'asteroids', x: 90, y: 50, radius: 10 }],
  };
  const farPreview = tacticsPreview(far, { weapon: 'phasers', targetId: 'axis-flagship', focus: 'engines' });
  assert.equal(farPreview.targetKnown, false);
  assert.equal(farPreview.internalsKnown, false);
  assert.equal(farPreview.distance, null);
  assert.equal(farPreview.inRange, false);
  assert.equal(farPreview.hitChance, null);
  assert.equal(farPreview.missChance, null);
  assert.equal(farPreview.modifiers, null);
  assert.equal(farPreview.struckArc, null);
  assert.equal(farPreview.struckArcShields, null);
  assert.deepEqual(farPreview.calledSystems, []);
  assert.equal(farPreview.available, false);
  assert.equal(farPreview.reasonCode, 'target-unknown');

  // 2. Hidden inside a nebula (within phaser range, beyond nebula reveal range of 8).
  const inNebula = {
    ...stage({ reimagined: true, precision: true }),
    terrain: [{ id: 'n1', type: 'nebula', x: 70, y: 50, radius: 10 }],
  };
  const nebulaPreview = tacticsPreview(inNebula, { weapon: 'phasers', targetId: 'axis-flagship' });
  assert.equal(nebulaPreview.targetKnown, false);
  assert.equal(nebulaPreview.hitChance, null);
  assert.equal(nebulaPreview.modifiers, null);
  assert.equal(nebulaPreview.struckArc, null);
  assert.deepEqual(nebulaPreview.calledSystems, []);

  // 3. Explicit targetKnown: false overrides visibility even when close.
  const close = stage({ reimagined: true, precision: true });
  const forcedUnknown = tacticsPreview(close, { weapon: 'phasers', targetId: 'axis-flagship', targetKnown: false });
  assert.equal(forcedUnknown.targetKnown, false);
  assert.equal(forcedUnknown.hitChance, null);
  assert.equal(forcedUnknown.struckArc, null);
  assert.deepEqual(forcedUnknown.calledSystems, []);
  assert.deepEqual(calledSystemTargets(close, 'axis-flagship', { targetKnown: false }), []);

  // 4. Operation contact outside operationVisible (e.g. mapper disabled in operation).
  const op = createOperationGame({ seed: OPERATION_SEEDS[0] });
  const enemy = op.ships.find((ship) => ship.status === 'active' && ship.faction !== 'Federation');
  const actor = getShip(op, op.playerShipId);
  const blindOp = {
    ...op,
    precision: true,
    ships: op.ships.map((ship) => {
      if (ship.id === actor.id) return { ...ship, systems: { ...ship.systems, mapper: 0, scanner: 0 } };
      if (ship.id === enemy.id) return { ...ship, x: actor.x + 15, y: actor.y };
      return ship;
    }),
  };
  const opPreview = tacticsPreview(blindOp, { weapon: 'phasers', targetId: enemy.id });
  assert.equal(opPreview.targetKnown, false);
  assert.equal(opPreview.hitChance, null);
  assert.deepEqual(opPreview.calledSystems, []);
});

test('real-time ballistic flags, cooldown availability, and zero-RNG purity hold', () => {
  const game = stage({ reimagined: true, realtime: true });
  const stepBefore = game.randomStep;
  const photons = tacticsPreview(game, { weapon: 'photons', targetId: 'axis-flagship' });
  const spread = tacticsPreview(game, { weapon: 'spread', targetId: 'axis-flagship' });
  const phasers = tacticsPreview(game, { weapon: 'phasers', targetId: 'axis-flagship' });
  const ion = tacticsPreview(game, { weapon: 'ion', targetId: 'axis-flagship' });

  assert.equal(photons.ballistic, true);
  assert.equal(spread.ballistic, true);
  assert.equal(phasers.ballistic, false);
  assert.equal(ion.ballistic, false);

  // Cooldown reflects in availability without hiding own-hardware damage band.
  const cooling = { ...game, readyAt: { [game.playerShipId]: 5 } };
  const cooled = tacticsPreview(cooling, { weapon: 'phasers', targetId: 'axis-flagship' });
  assert.equal(cooled.available, false);
  assert.equal(cooled.reasonCode, 'cooldown');
  assert.ok(cooled.damage && cooled.damage.min > 0);
  assert.equal(game.randomStep, stepBefore, 'no RNG consumed');

  // After a player move, compositeMove appears immediately in the pre-fire preview.
  const moved = applyPlayerAction(stage({ reimagined: true }), { type: 'move', dx: 5, dy: 0 });
  const postMove = tacticsPreview(moved.game, { weapon: 'phasers', targetId: 'axis-flagship' });
  assert.equal(postMove.modifiers.compositeMove, MANEUVER.compositeMiss);
  assert.equal(postMove.available, true);
});
