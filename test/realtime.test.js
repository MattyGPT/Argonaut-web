import test from 'node:test';
import assert from 'node:assert/strict';
import { REALTIME, REIMAGINED_GRID_SIZE } from '../game/constants.js';
import { createGame, engineCapacity, powerEffect } from '../game/state.js';
import { actionAvailability, applyPlayerAction, REALTIME_COOLDOWN, REALTIME_UTILITY_COOLDOWN } from '../game/actions.js';
import { resolveAutopilotTurn, resolveComputerTurns, stepContinuum } from '../game/turns.js';
import { advanceSubtick, arrivalTick, integrateStardate, leadTargetPoint, positionAt, positionsOf, simTimeOf } from '../game/realtime.js';

const TICKS = REALTIME.ticksPerStardate;

/** One full stardate: the autopilot flies the conn, then the field resolves. */
const playTurn = (game) => resolveComputerTurns(resolveAutopilotTurn(game).game);

/** Drives a live real-time war sub-tick by sub-tick on the round-32 continuum. */
const drive = (game, subticks) => {
  let current = game;
  for (let step = 0; step < subticks; step += 1) current = stepContinuum(current).game;
  return current;
};

test('the realtime option implies Reimagined and widens the field', () => {
  const game = createGame({ seed: 'rt-flag', realtime: true });
  assert.equal(game.realtime, true);
  assert.equal(game.reimagined, true);
  assert.deepEqual(game.orders, {});
  assert.equal(game.gridSize, REIMAGINED_GRID_SIZE);
  // The flag is the ONLY difference: same seed, same fleets, same streams.
  assert.deepEqual(game.ships, createGame({ seed: 'rt-flag', reimagined: true }).ships);
});

test('a war created without the realtime option is untouched by it', () => {
  // The standing parity scaffold pattern: an option defaulted off changes nothing.
  assert.deepEqual(createGame({ seed: 'rt-parity' }), createGame({ seed: 'rt-parity', realtime: false }));
  assert.equal(createGame({ seed: 'rt-parity' }).realtime, false);
  assert.equal(createGame({ seed: 'rt-parity', reimagined: true }).realtime, false);
});

test('boundary equivalence: a real-time war resolves identically to the turn-based Reimagined war', () => {
  let rt = createGame({ seed: 'rt-equiv', realtime: true });
  let tb = createGame({ seed: 'rt-equiv', reimagined: true });
  for (let stardate = 0; stardate < 12 && !rt.outcome; stardate += 1) {
    const before = positionsOf(rt);
    rt = playTurn(rt);
    tb = playTurn(tb);
    // The rules layer sees the same war: same hulls, same RNG consumption,
    // same log, same events, at every boundary.
    assert.deepEqual(rt.ships, tb.ships, `ships diverged on stardate ${stardate}`);
    assert.equal(rt.randomStep, tb.randomStep, `randomStep diverged on stardate ${stardate}`);
    assert.equal(rt.turn, tb.turn);
    assert.deepEqual(rt.log, tb.log, `log diverged on stardate ${stardate}`);
    assert.deepEqual(rt.events, tb.events, `events diverged on stardate ${stardate}`);
    // The trajectory starts where each hull stood at the previous boundary and
    // ends exactly where the rules put it.
    for (const ship of rt.ships) {
      const points = rt.trajectory[ship.id];
      assert.equal(points.length, TICKS + 1);
      assert.deepEqual(points[TICKS], { x: ship.x, y: ship.y }, `${ship.id} trajectory does not land on the boundary position`);
      if (before[ship.id]) assert.deepEqual(points[0], before[ship.id], `${ship.id} trajectory does not start at its previous position`);
      for (const point of points) {
        assert.ok(point.x >= 0 && point.x <= rt.gridSize && point.y >= 0 && point.y <= rt.gridSize,
          `${ship.id} flew off the field`);
      }
      // A burn never reverses or overshoots: the distance to the endpoint is monotonically falling.
      const end = points[TICKS];
      for (let i = 1; i <= TICKS; i += 1) {
        const prior = Math.hypot(points[i - 1].x - end.x, points[i - 1].y - end.y);
        const now = Math.hypot(points[i].x - end.x, points[i].y - end.y);
        assert.ok(now <= prior + 1e-9, `${ship.id} trajectory moves away from its endpoint`);
      }
    }
    assert.equal(rt.preTurn, null, 'the snapshot is consumed at the boundary');
  }
  assert.deepEqual(rt.outcome, tb.outcome);
});

test('the same seed + commands replay the same trajectories', () => {
  const run = () => {
    let game = createGame({ seed: 'rt-det', realtime: true });
    const trajectories = [];
    for (let stardate = 0; stardate < 6 && !game.outcome; stardate += 1) {
      game = playTurn(game);
      trajectories.push(game.trajectory);
    }
    return trajectories;
  };
  assert.deepEqual(run(), run());
});

test('integration is pure: it consumes no RNG and mutates nothing', () => {
  const game = createGame({ seed: 'rt-pure', realtime: true });
  const shipsBefore = structuredClone(game.ships);
  const stepBefore = game.randomStep;
  const trajectory = integrateStardate(game, positionsOf(game));
  assert.equal(game.randomStep, stepBefore);
  assert.deepEqual(game.ships, shipsBefore);
  // A snapshot equal to the current positions integrates to a hold for every hull.
  for (const ship of game.ships) {
    const points = trajectory[ship.id];
    assert.ok(points.every((point) => point.x === ship.x && point.y === ship.y));
  }
});

test('engine power buys an earlier arrival: a faster hull lands on an earlier sub-tick', () => {
  const base = createGame({ seed: 'rt-speed', realtime: true });
  const shipId = base.playerShipId;
  const ship = base.ships.find((entry) => entry.id === shipId);
  const span = 40;
  const start = { ...positionsOf(base), [shipId]: { x: Math.max(0, ship.x - span), y: ship.y } };
  const healthy = integrateStardate(base, start)[shipId];
  const gutted = integrateStardate(
    { ...base, ships: base.ships.map((entry) => (entry.id === shipId ? { ...entry, systems: { ...entry.systems, engines: 1 } } : entry)) },
    start,
  )[shipId];
  // Both land on the boundary the rules decided; the full drive gets there sooner.
  assert.deepEqual(healthy[TICKS], { x: ship.x, y: ship.y });
  assert.deepEqual(gutted[TICKS], { x: ship.x, y: ship.y });
  assert.ok(arrivalTick(healthy) < arrivalTick(gutted),
    `overcharged arrival ${arrivalTick(healthy)} should beat gutted arrival ${arrivalTick(gutted)}`);
  // The speed the core reads is exactly the reach the turn-based war reads —
  // engineCapacity with the reactor's engine effect multiplicative.
  const speed = engineCapacity(ship, base.gridSize, powerEffect(base, ship, 'engines'));
  assert.ok(speed > 0);
  const perTick = speed / TICKS;
  const expected = Math.min(TICKS, Math.max(1, Math.ceil(Math.min(span, ship.x) / perTick)));
  assert.equal(arrivalTick(healthy), expected);
});

test('a hull the snapshot does not know — spawned mid-stardate — holds at its final position', () => {
  const game = createGame({ seed: 'rt-spawn', realtime: true });
  const trajectory = integrateStardate(game, {});
  for (const ship of game.ships) {
    const points = trajectory[ship.id];
    assert.equal(points.length, TICKS + 1);
    assert.ok(points.every((point) => point.x === ship.x && point.y === ship.y));
  }
});

test('a stardate resolved with no snapshot holds every hull at its endpoint (old-save tolerance)', () => {
  let game = createGame({ seed: 'rt-nosnap', realtime: true });
  game = resolveComputerTurns({ ...game, phase: 'computer' });
  assert.ok(game.trajectory);
  for (const ship of game.ships) {
    const points = game.trajectory[ship.id];
    assert.ok(points.every((point) => point.x === ship.x && point.y === ship.y),
      `${ship.id} should hold at its endpoint without a snapshot`);
  }
});

test('positionAt interpolates the timeline: ends exact, middle between sub-ticks', () => {
  const points = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }];
  assert.deepEqual(positionAt(points, 0), { x: 0, y: 0 });
  assert.deepEqual(positionAt(points, 1), { x: 20, y: 0 });
  assert.deepEqual(positionAt(points, 0.5), { x: 10, y: 0 });
  assert.deepEqual(positionAt(points, 0.25), { x: 5, y: 0 });
  assert.deepEqual(positionAt(points, 2), { x: 20, y: 0 }, 'clamped past the boundary');
  assert.deepEqual(positionAt(points, -1), { x: 0, y: 0 }, 'clamped before the start');
  assert.equal(positionAt(null, 0.5), null);
  assert.equal(positionAt([], 0.5), null);
});

test('a turn-based war never grows the trajectory fields', () => {
  let game = createGame({ seed: 'rt-turnbased', reimagined: true });
  game = playTurn(game);
  assert.equal(game.trajectory, undefined);
  assert.equal(game.preTurn, undefined);
  assert.equal(game.realtime, false);
});

test('the sim clock crosses a stardate on schedule and the chain fires', () => {
  let game = createGame({ seed: 'rt-clock', realtime: true });
  assert.equal(simTimeOf(game), 0);
  assert.equal(game.turn, 1);
  game = drive(game, TICKS);
  assert.equal(game.turn, 2);
  assert.ok(Math.abs(simTimeOf(game) - 1) < 1e-9);
  // The shared boundary chain ran: the stalemate signature is stamped and the
  // captains plotted their next burns.
  assert.ok(game.warSignature);
  assert.ok(game.ships.some((ship) => ship.dest), 'captains plot destinations at the boundary');
  assert.ok(game.log.length > 0);
});

test('batching equals stepping: pause and speed are presentation only', () => {
  const straight = drive(createGame({ seed: 'rt-batch', realtime: true }), 40);
  let paused = createGame({ seed: 'rt-batch', realtime: true });
  // A pause is simply not stepping; a speed step is stepping in bigger real-time
  // chunks. The core only ever moves in whole sub-ticks, so both match exactly.
  paused = drive(paused, 10);
  paused = drive(paused, 7);
  paused = drive(paused, 23);
  assert.deepEqual(paused, straight);
});

test('a plotted burn arrives early and holds at its destination', () => {
  let game = createGame({ seed: 'rt-arrive', realtime: true });
  game = {
    ...game,
    ships: game.ships.map((ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 10, y: 10, dest: { x: 15, y: 10 } };
      if (ship.id === 'xanadu') return ship;
      return { ...ship, x: 300, y: 300, dest: null };
    }),
  };
  game = drive(game, TICKS);
  const arrived = game.ships.find((ship) => ship.id === 'fed-flagship');
  assert.equal(arrived.dest ?? null, null, 'the burn ends at the destination');
  assert.equal(arrived.x, 15);
  assert.equal(arrived.y, 10);
});

/**
 * The convergence fixture: fed (the player's manual conn — never avoids) rams
 * toward (160,160); axis converges on the same point; the rest of the field
 * parks spread out and far away (a stacked fleet would tractor-slam itself at
 * the boundary and pollute the log).
 */
const convergingWar = (axisChanges = {}) => {
  const game = createGame({ seed: 'rt-collide', realtime: true });
  return {
    ...game,
    // Slice 3 keeps the pair outside phaser reach: this fixture isolates
    // collision avoidance, and a composite maneuver-and-volley would put the
    // axis captain on a different burn than the dodge under test.
    ships: game.ships.map((ship, index) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 140, y: 140, dest: { x: 160, y: 160 } };
      if (ship.id === 'axis-flagship') return { ...ship, x: 180, y: 180, dest: { x: 160, y: 160 }, ...axisChanges };
      return { ...ship, x: 4 + ((index * 37) % 312), y: 300, dest: null };
    }),
  };
};

const collisionsOf = (game, id) => game.ships.find((ship) => ship.id === id)?.collisions ?? 0;

test('a deliberate ram connects: the mid-tick sweep resolves what the flight meets', () => {
  // noAvoid = a captain bent on the point whatever is coming — the ram opt-out.
  const game = drive(convergingWar({ noAvoid: true }), TICKS);
  assert.ok(collisionsOf(game, 'axis-flagship') >= 1 && collisionsOf(game, 'fed-flagship') >= 1,
    'the converging pair met and the sweep counted it on both hulls');
});

test("captains avoid collisions as they pilot: the same convergence is dodged, not met (Matt's round-32 rule)", () => {
  const game = drive(convergingWar(), TICKS);
  assert.equal(collisionsOf(game, 'axis-flagship'), 0, 'the axis captain never met the rammer');
  assert.equal(collisionsOf(game, 'fed-flagship'), 0);
  const axis = game.ships.find((ship) => ship.id === 'axis-flagship');
  // The threatened arrival held short of the occupied point instead of snapping
  // onto it, plot still standing — loitering, not ramming the anchorage.
  assert.equal(axis.x, 180);
  assert.equal(axis.y, 180);
  assert.deepEqual(axis.dest, { x: 160, y: 160 });
  // Determinism: the dodge replays identically.
  const twin = drive(convergingWar(), TICKS);
  assert.deepEqual(twin.ships.find((ship) => ship.id === 'axis-flagship'), axis);
});

test('volleys cycle on the sim-time cooldown, one per stardate', () => {
  let game = createGame({ seed: 'rt-cooldown', realtime: true });
  game = {
    ...game,
    ships: game.ships.map((ship) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 70, y: 60 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 60, y: 60 };
      return ship;
    }),
  };
  const first = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.notEqual(first.game, game);
  assert.equal(first.game.readyAt?.['fed-flagship'], simTimeOf(game) + REALTIME.volleyInterval);
  const second = applyPlayerAction(first.game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.equal(second.game, first.game, 'the guns are still cycling');
  assert.match(second.messages.join(' '), /still cycling/i);
  const cycled = drive(first.game, TICKS);
  const third = applyPlayerAction(cycled, { type: 'phasers', targetId: 'axis-flagship' });
  assert.notEqual(third.game, cycled, 'a stardate later the guns are ready');
});

test('re-destination is free and instant; pass holds position', () => {
  const game = createGame({ seed: 'rt-free', realtime: true });
  const start = game.ships.find((ship) => ship.id === game.playerShipId);
  const dx = start.x > 160 ? -60 : 60;
  const one = applyPlayerAction(game, { type: 'move', dx, dy: 0 });
  assert.notEqual(one.game, game);
  const plottedShip = one.game.ships.find((ship) => ship.id === game.playerShipId);
  assert.deepEqual(plottedShip.dest, { x: start.x + dx, y: start.y });
  // THE round-31 play-test bug: plotting a course must never teleport the hull.
  assert.equal(plottedShip.x, start.x, 'plotting a course teleported the hull');
  assert.equal(plottedShip.y, start.y);
  // Two sub-ticks into a 60-unit burn: partway, provably not at the destination.
  const partial = drive(one.game, 2);
  const mid = partial.ships.find((ship) => ship.id === game.playerShipId);
  assert.ok(Math.abs(mid.x - start.x) > 0, 'the burn is not flying');
  assert.ok(Math.abs(mid.x - (start.x + dx)) > 1, 'the hull arrived instantly — teleport, not flight');
  const two = applyPlayerAction(one.game, { type: 'move', dx: -dx / 2, dy: 5 });
  assert.notEqual(two.game, one.game, 'a second burn plots without waiting on any cooldown');
  const held = applyPlayerAction(two.game, { type: 'pass' });
  assert.equal(held.game.ships.find((ship) => ship.id === game.playerShipId).dest ?? null, null);
});

test('an AI captain plots without teleporting: a burn never exceeds its sub-tick step', () => {
  let game = createGame({ seed: 'rt-noteleport', realtime: true });
  game = drive(game, TICKS); // boundary 1: the captains plot their burns
  const plotters = game.ships.filter((ship) => ship.dest && ship.status === 'active');
  assert.ok(plotters.length > 0, 'no captain plotted a burn');
  const before = new Map(plotters.map((ship) => [ship.id, { x: ship.x, y: ship.y }]));
  const flown = drive(game, 1); // one sub-tick into the flight
  for (const ship of flown.ships) {
    const was = before.get(ship.id);
    if (!was) continue;
    const moved = Math.hypot(ship.x - was.x, ship.y - was.y);
    const speed = engineCapacity(ship, game.gridSize, powerEffect(game, ship, 'engines'));
    assert.ok(moved <= speed / TICKS + 1e-9,
      `${ship.id} moved ${moved} in one sub-tick (speed cap ${speed / TICKS}) — the plot teleported it`);
  }
});

test('the autopilot conn flies the command ship until a manual command takes it back', () => {
  const game = createGame({ seed: 'rt-conn', realtime: true });
  const toggled = applyPlayerAction(game, { type: 'autopilot' });
  assert.equal(toggled.game.autoConn, true);
  const flown = drive(toggled.game, TICKS * 2);
  const before = game.ships.find((ship) => ship.id === game.playerShipId);
  const after = flown.ships.find((ship) => ship.id === flown.playerShipId);
  assert.ok(after.x !== before.x || after.y !== before.y || after.dest,
    'the autopilot flew or plotted the command ship across two boundaries');
  const dx = after.x > 160 ? -5 : 5;
  const manual = applyPlayerAction(flown, { type: 'move', dx, dy: 0 });
  assert.equal(manual.game.autoConn, false, 'a manual burn takes the conn back');
});

test('a mid-flight save resumes into exactly the same war', () => {
  const live = drive(createGame({ seed: 'rt-save', realtime: true }), 20);
  const resumed = drive(JSON.parse(JSON.stringify(live)), 20);
  const straight = drive(live, 20);
  assert.deepEqual(resumed, straight);
});

test('a round-30 real-time save without a sim clock resumes at the stardate start', () => {
  const legacy = { ...createGame({ seed: 'rt-legacy', realtime: true }), simTime: undefined, turn: 5 };
  assert.equal(simTimeOf(legacy), 4);
  const stepped = advanceSubtick(legacy);
  assert.ok(Math.abs(simTimeOf(stepped.game) - 4.125) < 1e-9);
});

/** The gunnery fixture: command ship and a target 8 units off (inside the 10-unit photon reach), the rest parked far away and spread out. */
const gunneryWar = (seed = 'rt-torp') => {
  const game = createGame({ seed, realtime: true });
  return {
    ...game,
    ships: game.ships.map((ship, index) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 50, y: 60 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 58, y: 60 };
      return { ...ship, x: 4 + ((index * 37) % 312), y: 300, dest: null };
    }),
  };
};

test('a photon enters flight and detonates on the run — rolls at impact, none at launch', () => {
  const game = gunneryWar();
  const fired = applyPlayerAction(game, { type: 'photons', targetId: 'axis-flagship' });
  assert.equal((fired.game.ordnance ?? []).length, 1, 'the warhead is in flight');
  assert.equal(fired.game.randomStep, game.randomStep, 'the launch consumes no roll');
  // A 20-unit run at 280/stardate lands inside the first sub-tick.
  const flown = drive(fired.game, 2);
  assert.equal((flown.ordnance ?? []).length, 0, 'the warhead detonated');
  assert.ok(flown.randomStep > fired.game.randomStep, 'the detonation rolled on the main stream');
  assert.match((flown.log ?? []).join(' '), /photons hit|splash wide|detonates harmlessly/);
});

test('a target that burns perpendicular lives — dodging is real', () => {
  let game = gunneryWar('rt-dodge');
  game = {
    ...game,
    ships: game.ships.map((ship) => (ship.id === 'axis-flagship' ? { ...ship, dest: { x: 58, y: 90 } } : ship)),
  };
  const shieldsBefore = game.ships.find((ship) => ship.id === 'axis-flagship').shields;
  const fired = applyPlayerAction(game, { type: 'photons', targetId: 'axis-flagship' });
  const flown = drive(fired.game, 2);
  assert.equal((flown.ordnance ?? []).length, 0);
  assert.match((flown.log ?? []).join(' '), /detonates harmlessly/, 'the warhead splashed the point the target had left');
  const axis = flown.ships.find((ship) => ship.id === 'axis-flagship');
  assert.equal(axis.shotsTaken, 0);
  assert.equal(axis.shields, shieldsBefore, 'the dodge saved every point of shield');
});

test('a tractor lock hauls smoothly across the sub-ticks — same pull, no teleport', () => {
  let game = createGame({ seed: 'rt-tow', realtime: true });
  game = {
    ...game,
    ships: game.ships.map((ship, index) => {
      if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100 };
      if (ship.id === 'axis-flagship') return { ...ship, x: 115, y: 100 };
      return { ...ship, x: 4 + ((index * 37) % 312), y: 300, dest: null };
    }),
  };
  const locked = applyPlayerAction(game, { type: 'tractor', targetId: 'axis-flagship' });
  const victim = locked.game.ships.find((ship) => ship.id === 'axis-flagship');
  assert.equal(victim.tractorBy, 'fed-flagship');
  assert.ok(victim.tow, 'the lock schedules a tow');
  assert.equal(victim.x, 115, 'the lock does not teleport the victim');
  const pull = victim.tow.remaining;
  // Seven sub-ticks: seven eighths of the pull, hauled smoothly, rope not yet out.
  const hauled = drive(locked.game, TICKS - 1);
  const after = hauled.ships.find((ship) => ship.id === 'axis-flagship');
  assert.ok(Math.abs((115 - after.x) - (pull * 7) / 8) < 1e-9, `hauled ${(115 - after.x).toFixed(3)} of ${pull}`);
  assert.ok(after.tow && Math.abs(after.tow.remaining - pull / 8) < 1e-9);
});

test('a long real-time war replays identically — the whole continuum is deterministic', () => {
  const run = () => {
    let current = { ...createGame({ seed: 'rt-long', realtime: true }), autoConn: true };
    for (let tick = 0; tick < 80; tick += 1) current = stepContinuum(current).game;
    return current;
  };
  assert.deepEqual(run(), run());
});

// --- Stream 5: ballistic torpedoes, lead prediction, dual-side avoidance,
//     uncoupled utility cooldown, and 1-slot paused follow-up order queue ---

test('torpedoes fly visibly at 56 u/stardate (7 u/sub-tick) across multiple sub-ticks', () => {
  assert.equal(REALTIME.torpedoSpeed, 56);
  let game = gunneryWar('rt-ballistic-flight');
  // Put target 10u away (max photon reach): at 7 u/subtick, subtick 1 stops at 7u
  // (3u short > impactRadius 2), so warhead remains visibly in flight after 1 subtick!
  game = {
    ...game,
    ships: game.ships.map((ship) => (ship.id === 'axis-flagship' ? { ...ship, x: 60, y: 60 } : ship)),
  };
  const fired = applyPlayerAction(game, { type: 'photons', targetId: 'axis-flagship' });
  assert.equal(fired.game.ordnance.length, 1);
  const after1 = stepContinuum(fired.game).game;
  assert.equal(after1.ordnance.length, 1, 'still visibly in flight after 1 sub-tick');
  assert.ok(Math.abs(after1.ordnance[0].x - 57) < 1e-6);
  const after2 = stepContinuum(after1).game;
  assert.equal(after2.ordnance.length, 0, 'detonates on sub-tick 2');
});

test('leadTargetPoint solves exact intercepts for moving targets and stays deterministic', () => {
  const base = gunneryWar('rt-lead');
  const actor = base.ships.find((ship) => ship.id === 'fed-flagship');
  // Stationary target returns current position verbatim.
  const stationary = base.ships.find((ship) => ship.id === 'axis-flagship');
  assert.deepEqual(leadTargetPoint(base, actor, stationary), { x: stationary.x, y: stationary.y });

  // Target with a short burn that lands before torpedo arrives -> predicts landing point!
  const shortBurn = { ...stationary, x: 58, y: 60, dest: { x: 58, y: 68 } };
  const aimShort = leadTargetPoint(base, actor, shortBurn, REALTIME.torpedoSpeed, 20);
  assert.deepEqual(aimShort, { x: 58, y: 68 });

  // Slow target moving perpendicular (towed at 24 u/stardate < 56 u/stardate):
  // exact intercept satisfies |aim - actor| / S === |aim - target| / V!
  const towed = { ...stationary, x: 60, y: 60, dest: null, tow: { x: 60, y: 100, rate: 3, remaining: 40 } };
  const aimExact = leadTargetPoint(base, actor, towed, REALTIME.torpedoSpeed, 30);
  assert.ok(aimExact.y > 60, 'leads ahead along target velocity');
  const tTorp = Math.hypot(aimExact.x - actor.x, aimExact.y - actor.y) / REALTIME.torpedoSpeed;
  const tTarget = Math.hypot(aimExact.x - towed.x, aimExact.y - towed.y) / (3 * TICKS);
  assert.ok(Math.abs(tTorp - tTarget) < 1e-4, `intercept times match: ${tTorp} vs ${tTarget}`);
});

test('escort body-blocking intercepts a ballistic photon salvo aimed at its flagship', () => {
  let game = { ...gunneryWar('rt-bodyblock'), terrain: [] };
  const escort = game.ships.find((ship) => ship.faction === 'Axis' && ship.id !== 'axis-flagship');
  assert.ok(escort, 'Axis fields an escort alongside its flagship');
  // Fed at (50,60) fires photons at Axis flagship at (60,60); Axis escort sits in between at (55,60)!
  game = {
    ...game,
    ships: game.ships.map((ship) => {
      if (ship.id === 'axis-flagship') return { ...ship, x: 60, y: 60 };
      if (ship.id === escort.id) return { ...ship, x: 55, y: 60 };
      return ship;
    }),
  };
  const flagBefore = game.ships.find((ship) => ship.id === 'axis-flagship').shields;
  const fired = applyPlayerAction(game, { type: 'photons', targetId: 'axis-flagship' });
  assert.equal((fired.game.ordnance ?? []).length, 1);
  const after = drive(fired.game, 2);
  assert.equal(after.ordnance.length, 0);
  assert.equal(after.ships.find((ship) => ship.id === 'axis-flagship').shields, flagBefore, 'flagship spared by body-block');
  assert.match(after.log.join(' '), /intercepts.*photon salvo/i);
});

test('dual-side smooth avoidance deflects port around a starboard obstacle and starboard around a port obstacle', () => {
  const makeFixture = (blockerY) => {
    const base = createGame({ seed: 'rt-dual-side', realtime: true });
    return {
      ...base,
      autoConn: true,
      ships: base.ships.map((ship, index) => {
        if (ship.id === 'fed-flagship') return { ...ship, x: 100, y: 100, dest: { x: 200, y: 100 } };
        if (ship.id === 'axis-flagship') return { ...ship, x: 112, y: blockerY, dest: null };
        return { ...ship, x: 10 + ((index * 23) % 280), y: 280, dest: null };
      }),
    };
  };
  // Heading East (+x): obstacle at y=101 (starboard/+y in y-down coords) -> deflect PORT (-y)!
  const portDodge = advanceSubtick(makeFixture(101)).game.ships.find((ship) => ship.id === 'fed-flagship');
  assert.ok(portDodge.y < 100, `expected port (-y) deflection around starboard obstacle, got y=${portDodge.y}`);
  // Obstacle at y=99 (port/-y in y-down coords) -> deflect STARBOARD (+y)!
  const stbdDodge = advanceSubtick(makeFixture(99)).game.ships.find((ship) => ship.id === 'fed-flagship');
  assert.ok(stbdDodge.y > 100, `expected starboard (+y) deflection around port obstacle, got y=${stbdDodge.y}`);
});

test('uncoupled utility cooldown (0.5 stardates) runs independently of full weapon cooldown (1.0 stardate)', () => {
  assert.equal(REALTIME.utilityInterval, 0.5);
  assert.ok(REALTIME_UTILITY_COOLDOWN.has('shields'));
  assert.ok(REALTIME_UTILITY_COOLDOWN.has('transport'));
  assert.ok(REALTIME_UTILITY_COOLDOWN.has('tow-start'));
  assert.ok(REALTIME_UTILITY_COOLDOWN.has('tow-release'));
  assert.ok(REALTIME_UTILITY_COOLDOWN.has('launch'));
  assert.ok(!REALTIME_COOLDOWN.has('shields'));

  let game = gunneryWar('rt-uncoupled');
  game = {
    ...game,
    ships: game.ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, shields: 120 } : ship)),
  };
  // Fire phasers -> puts weapon lane on 1.0 stardate cooldown, leaving utility lane READY!
  const fired = applyPlayerAction(game, { type: 'phasers', targetId: 'axis-flagship' });
  assert.equal(actionAvailability(fired.game, { type: 'phasers', targetId: 'axis-flagship' }).reasonCode, 'cooldown');
  assert.equal(actionAvailability(fired.game, { type: 'shields' }).available, true, 'utility lane stays open after weapon fire');

  // Immediately flush shields -> succeeds and puts utility lane on 0.5 stardate cooldown!
  const flushed = applyPlayerAction(fired.game, { type: 'shields' });
  assert.notEqual(flushed.game, fired.game);
  assert.equal(flushed.game.utilityReadyAt['fed-flagship'], simTimeOf(fired.game) + 0.5);
  assert.equal(actionAvailability(flushed.game, { type: 'shields' }).reasonCode, 'cooldown');

  // After 4 sub-ticks (0.5 stardates), utility is ready again while weapons are STILL cooling!
  const halfStardate = drive(flushed.game, TICKS / 2);
  assert.equal(actionAvailability(halfStardate, { type: 'shields' }).available, true, 'utility lane cycles in 0.5 stardates');
  assert.equal(actionAvailability(halfStardate, { type: 'phasers', targetId: 'axis-flagship' }).reasonCode, 'cooldown', 'weapons still need full 1.0 stardate');
});

test('real-time 1-slot follow-up queue fires on destination arrival or cooldown expiry and cancels if target is lost', () => {
  // 1) Fires on arrival: start 35u away (out of phaser range 30u), plot move to 15u away, queue phasers!
  let game = gunneryWar('rt-queue-arrive');
  game = {
    ...game,
    ships: game.ships.map((ship) => (ship.id === 'axis-flagship' ? { ...ship, x: 85, y: 60 } : ship)),
  };
  const plotted = applyPlayerAction(game, { type: 'move', dx: 20, dy: 0 });
  const queued = applyPlayerAction(plotted.game, { type: 'queue-action', queued: { type: 'phasers', targetId: 'axis-flagship' } });
  assert.equal(queued.game.queuedAction?.type, 'phasers');
  const shotsBefore = queued.game.ships.find((ship) => ship.id === 'fed-flagship').shotsFired;
  const arrived = drive(queued.game, 2);
  assert.equal(arrived.queuedAction, undefined, 'queue cleared after firing on arrival');
  assert.equal(arrived.ships.find((ship) => ship.id === 'fed-flagship').shotsFired, shotsBefore + 1, 'queued phasers fired automatically on arrival');

  // 2) Fires on cooldown expiry: fire phasers, immediately queue another phaser volley!
  const q2Base = applyPlayerAction(gunneryWar('rt-queue-cd'), { type: 'phasers', targetId: 'axis-flagship' }).game;
  const q2 = applyPlayerAction(q2Base, { type: 'queue-action', queued: { type: 'phasers', targetId: 'axis-flagship' } }).game;
  const mid = drive(q2, 4);
  assert.ok(mid.queuedAction, 'still waiting while weapons cycle');
  assert.equal(mid.ships.find((ship) => ship.id === 'fed-flagship').shotsFired, 1);
  const ready = drive(mid, 4);
  assert.equal(ready.queuedAction, undefined);
  assert.equal(ready.ships.find((ship) => ship.id === 'fed-flagship').shotsFired, 2, 'queued volley fired when cooldown expired');

  // 3) Clear-queue and lost-target cancellation:
  const q3 = applyPlayerAction(q2Base, { type: 'queue-action', queued: { type: 'phasers', targetId: 'axis-flagship' } }).game;
  const cleared = applyPlayerAction(q3, { type: 'clear-queue' });
  assert.equal(cleared.game.queuedAction, undefined);

  const lostTarget = {
    ...q3,
    ships: q3.ships.map((ship) => (ship.id === 'axis-flagship' ? { ...ship, status: 'destroyed' } : ship)),
  };
  const afterLost = stepContinuum(lostTarget).game;
  assert.equal(afterLost.queuedAction, undefined, 'cancelled when target destroyed');
  assert.match(afterLost.log.join(' '), /Queued phasers cancelled: target lost/);
});
