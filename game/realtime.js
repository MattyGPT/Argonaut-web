/**
 * Real-time movement (Phase 8, round 30): the fixed-timestep integration core.
 *
 * The war keeps its stardate resolution tick — the rules layer resolves on
 * integer endpoints exactly as it always has, consuming the same RNG in the
 * same order. This module is the layer BENEATH that: after a stardate resolves,
 * it walks `REALTIME.ticksPerStardate` sub-ticks from where every hull stood at
 * the start of the stardate to the endpoint the rules already decided, at that
 * hull's own burn speed — `engineCapacity` re-read as units-per-stardate of
 * velocity, with every existing modifier (reactor power on the engine sink,
 * engine damage, prize-manning degradation) multiplicative, exactly as reach
 * scales today.
 *
 * The math is pure and RNG-free: it consumes no randomness, mutates nothing,
 * and no rule ever reads its output — the trajectory is presentation data, so
 * a real-time war is byte-identical at every stardate boundary to the
 * same-seed turn-based Reimagined war given the same commands (the round-30
 * boundary-equivalence contract, decision 12 of the Phase 8 spec).
 */

import { GRID_SIZE, REALTIME } from './constants.js';
import { noteFieldMovement } from './field-diagnostics.js';
import { movementCapacity, isActive, isSpectator, isTractorHeld, maintainedTowPair } from './state.js';
import { maintainedTowMove } from './maintained-tow.js';

/** Where every hull stands right now — the pre-resolution snapshot a stardate's trajectory starts from. */
export const positionsOf = (game) => Object.fromEntries(game.ships.map((ship) => [ship.id, { x: ship.x, y: ship.y }]));

/**
 * Builds the per-hull sub-tick trajectory for one resolved stardate. `start`
 * is the pre-resolution position snapshot (stamped by the turn pipeline); a
 * hull missing from it — a drone wing or encounter hull spawned mid-stardate —
 * holds at its final position for the whole window. Index 0 is the start,
 * index `ticksPerStardate` is the rules' endpoint exactly (float-safe: the
 * last leg is clamped to the endpoint, never interpolated into drift).
 */
export const integrateStardate = (game, start) => {
  const ticks = REALTIME.ticksPerStardate;
  const trajectory = {};
  for (const ship of game.ships) {
    const end = { x: ship.x, y: ship.y };
    const from = start?.[ship.id] ?? end;
    const span = Math.hypot(end.x - from.x, end.y - from.y);
    const points = [{ x: from.x, y: from.y }];
    if (span === 0) {
      for (let tick = 1; tick <= ticks; tick += 1) points.push({ x: from.x, y: from.y });
    } else {
      // The sub-tick the burn lands on: a faster hull — more engine units, more
      // reactor power on the engine sink — arrives EARLIER IN the stardate. A
      // displacement no engine could make (a tractor slam, a hyperspace jump)
      // simply lands on the boundary tick. A hull that cannot burn at all
      // (engines gone) is towed or jumped: same boundary arrival.
      const speed = movementCapacity(game, ship);
      const arriveAt = speed > 0
        ? Math.min(ticks, Math.max(1, Math.ceil(span / (speed / ticks))))
        : ticks;
      for (let tick = 1; tick <= ticks; tick += 1) {
        const f = Math.min(1, tick / arriveAt);
        points.push(f >= 1
          ? { x: end.x, y: end.y }
          : { x: from.x + (end.x - from.x) * f, y: from.y + (end.y - from.y) * f });
      }
    }
    trajectory[ship.id] = points;
  }
  return trajectory;
};

/**
 * The interpolated position along a trajectory at time fraction `t` (0 = start
 * of the stardate, 1 = boundary). Linear between sub-ticks, so the browser can
 * render at any frame rate while the core stays fixed-timestep. Null when the
 * hull has no trajectory.
 */
export const positionAt = (points, t) => {
  if (!Array.isArray(points) || points.length === 0) return null;
  const span = points.length - 1;
  const scaled = Math.min(span, Math.max(0, t * span));
  const index = Math.floor(scaled);
  if (index >= span) return points[span];
  const f = scaled - index;
  const a = points[index];
  if (f === 0) return a;
  const b = points[index + 1];
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
};

/** The first sub-tick at which a trajectory has reached its endpoint — the arrival the engine power buys. */
export const arrivalTick = (points) => {
  if (!Array.isArray(points) || points.length === 0) return null;
  const end = points[points.length - 1];
  return points.findIndex((point) => point.x === end.x && point.y === end.y);
};

/** One fixed sub-tick, as a fraction of a stardate. */
export const SUBTICK = 1 / REALTIME.ticksPerStardate;

/** The sim clock a war is on: fractional elapsed stardates, tolerant of round-30 saves that predate it. */
export const simTimeOf = (game) => game.simTime ?? (game.turn ?? 1) - 1;

/**
 * Stream 5: deterministic ballistic lead-prediction for real-time AI torpedo
 * launches. Computes the intercept point where a warhead flying at `speed`
 * units/stardate meets `target` along its current burn or tow trajectory.
 *
 * Pure and RNG-free: stationary targets return their current position; closing
 * or moderate-speed targets return the exact intercept point; short burns that
 * finish before the warhead arrives return the target's destination point; fast
 * perpendicular/escaping targets return a bounded lead point so agile players
 * and escorts can visibly dodge or body-block salvos.
 */
export const leadTargetPoint = (game, actor, target, speed = REALTIME.torpedoSpeed, maxRange = null) => {
  if (!target) return null;
  if (!actor || !(speed > 0)) return { x: target.x, y: target.y };
  const grid = game?.gridSize ?? GRID_SIZE;
  const clamp = (pt) => ({
    x: Math.max(0, Math.min(grid, pt.x)),
    y: Math.max(0, Math.min(grid, pt.y)),
  });

  let vx = 0;
  let vy = 0;
  let tStop = 0;
  let stopPoint = { x: target.x, y: target.y };
  if (target.tow && target.tow.remaining > 0 && isActive(target)) {
    const tdx = target.tow.x - target.x;
    const tdy = target.tow.y - target.y;
    const tdist = Math.hypot(tdx, tdy);
    const towSpeed = (target.tow.rate ?? 0) * REALTIME.ticksPerStardate;
    if (towSpeed > 1e-6 && tdist > 1e-6) {
      const travel = Math.min(tdist, target.tow.remaining);
      vx = (tdx / tdist) * towSpeed;
      vy = (tdy / tdist) * towSpeed;
      tStop = travel / towSpeed;
      stopPoint = { x: target.x + (tdx / tdist) * travel, y: target.y + (tdy / tdist) * travel };
    }
  } else if (target.dest && isActive(target) && !isTractorHeld(game, target)) {
    const shipSpeed = movementCapacity(game, target);
    const dx = target.dest.x - target.x;
    const dy = target.dest.y - target.y;
    const span = Math.hypot(dx, dy);
    if (shipSpeed > 1e-6 && span > 1e-6) {
      vx = (dx / span) * shipSpeed;
      vy = (dy / span) * shipSpeed;
      tStop = span / shipSpeed;
      stopPoint = { x: target.dest.x, y: target.dest.y };
    }
  }

  if (vx === 0 && vy === 0) return { x: target.x, y: target.y };

  const px = target.x - actor.x;
  const py = target.y - actor.y;
  const distNow = Math.hypot(px, py);
  const limit = maxRange != null ? maxRange : Math.max(distNow * 1.5, 18);

  const a = vx * vx + vy * vy - speed * speed;
  const b = 2 * (px * vx + py * vy);
  const c = px * px + py * py;
  let tHit = null;
  if (Math.abs(a) < 1e-9) {
    if (b < -1e-9) tHit = -c / b;
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const root = Math.sqrt(disc);
      const r1 = (-b - root) / (2 * a);
      const r2 = (-b + root) / (2 * a);
      const candidates = [r1, r2].filter((value) => value > 1e-9);
      if (candidates.length) tHit = Math.min(...candidates);
    }
  }

  if (tHit !== null && tHit <= tStop + 1e-9) {
    const aim = clamp({ x: target.x + vx * tHit, y: target.y + vy * tHit });
    if (Math.hypot(aim.x - actor.x, aim.y - actor.y) <= limit) return aim;
  }

  // Target arrives at its destination before (or right as) the torpedo gets there:
  // fire at the landing point when it lies within ballistic reach.
  const clampedStop = clamp(stopPoint);
  const stopDist = Math.hypot(clampedStop.x - actor.x, clampedStop.y - actor.y);
  if (tStop > 0 && stopDist / speed >= tStop - 1e-6 && stopDist <= limit) {
    return clampedStop;
  }

  // Fast escaping/perpendicular burn: project a bounded lead along target velocity
  // so salvos visibly lead moving hulls while remaining dodgeable.
  const vMag = Math.hypot(vx, vy);
  const tLead = Math.min(tStop, distNow / speed);
  const leadStep = Math.min(vMag * tLead, limit * 0.5);
  const aim = clamp({
    x: target.x + (vx / vMag) * leadStep,
    y: target.y + (vy / vMag) * leadStep,
  });
  if (Math.hypot(aim.x - actor.x, aim.y - actor.y) <= limit) return aim;
  return { x: target.x, y: target.y };
};

const subtickCpa = (ax, ay, avx, avy, bx, by, bvx, bvy, maxT = 1) => {
  const px = ax - bx;
  const py = ay - by;
  const rvx = avx - bvx;
  const rvy = avy - bvy;
  const along = px * rvx + py * rvy;
  const rvv = rvx * rvx + rvy * rvy;
  const t = rvv < 1e-9 ? 0 : Math.max(0, Math.min(maxT, -along / rvv));
  const rx = px + rvx * t;
  const ry = py + rvy * t;
  return { dist: Math.hypot(rx, ry), t, rx, ry, closing: along < 0 };
};

const rotateUnit = (ux, uy, deg) => {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return { ux: ux * cos - uy * sin, uy: ux * sin + uy * cos };
};

/**
 * Round 31 — the live core. Advances a real-time war by ONE fixed sub-tick:
 * every hull with a destination burns toward it at its own speed —
 * `engineCapacity` re-read as units-per-stardate of velocity, every existing
 * modifier multiplicative — arriving early when the burn is short, exactly at
 * the boundary when it is full. Tractor-held hulls do not burn (round 32's
 * continuum pulls them); engines burnt out mid-burn simply stop it.
 *
 * Round 32 + Stream 5 — dual-side smooth collision avoidance: before moving,
 * every AI-conned burner projects its closest approach to each other active hull
 * over `avoidLookahead` sub-ticks. When a closing course enters
 * `collisionRadius × avoidMargin`, it selects the better port-vs-starboard
 * deflection side via cross-product relative bearing (defaulting to starboard on
 * dead-ahead encounters so head-on pairs pass port-to-port) and scales the
 * deflection smoothly from `avoidAngle` up to `avoidMaxAngle` based on proximity
 * and imminence, checking clearance against surrounding traffic. The player's
 * manual conn and `noAvoid` stamps opt out: a ram you order is a ram you get.
 *
 * The integrator resolves nothing: arrivals are returned for the continuum to
 * meet with rock strikes and the collision sweep, and `crossed` says the sim
 * clock passed an integer — the stardate boundary. Pure and RNG-free: the
 * same sub-tick sequence from the same state always produces the same state,
 * which is what makes pause and speed presentation-only.
 */
export const advanceSubtick = (game) => {
  const before = simTimeOf(game);
  const simTime = before + SUBTICK;
  const grid = game.gridSize ?? GRID_SIZE;
  // First pass: every burning hull's raw step — unit vector and length.
  const burns = new Map();
  const activeShips = [];
  for (const ship of game.ships) {
    if (!isActive(ship)) continue;
    activeShips.push(ship);
    const dest = ship.dest;
    if (!dest || isTractorHeld(game, ship)) continue;
    const speed = movementCapacity(game, ship);
    if (speed <= 0) continue;
    const dx = dest.x - ship.x;
    const dy = dest.y - ship.y;
    const span = Math.hypot(dx, dy);
    const stepLen = speed * SUBTICK;
    burns.set(ship.id, {
      ship,
      dest,
      ux: span > 0 ? dx / span : 0,
      uy: span > 0 ? dy / span : 0,
      stepLen,
      arrival: span <= stepLen,
    });
  }
  // Sub-tick motion vector of every active hull (including arrivals and tows)
  // so avoidance anticipates crossing hulls accurately over [0, 1] and beyond.
  const motions = new Map();
  for (const ship of activeShips) {
    const b = burns.get(ship.id);
    if (b) {
      motions.set(ship.id, b.arrival
        ? { vx: b.dest.x - ship.x, vy: b.dest.y - ship.y, stopsAt1: true, stopX: b.dest.x, stopY: b.dest.y }
        : { vx: b.ux * b.stepLen, vy: b.uy * b.stepLen, stopsAt1: false });
    } else if (ship.tow && ship.tow.remaining > 0) {
      const tdx = ship.tow.x - ship.x;
      const tdy = ship.tow.y - ship.y;
      const tdist = Math.hypot(tdx, tdy);
      const travel = Math.min(ship.tow.rate, tdist, ship.tow.remaining);
      motions.set(ship.id, tdist > 1e-9
        ? { vx: (tdx / tdist) * travel, vy: (tdy / tdist) * travel, stopsAt1: false }
        : { vx: 0, vy: 0, stopsAt1: false });
    } else {
      motions.set(ship.id, { vx: 0, vy: 0, stopsAt1: false });
    }
  }

  // Dual-side smooth avoidance pass: resolve in deterministic ID order —
  // arrivals first, then mid-flight burners — updating each ship's committed
  // velocity in `motions` immediately so later burners see actual holds and
  // deflections instead of stale raw vectors (eliminating mutual-deflection and
  // hold-short surprises).
  const manualConn = !isSpectator(game) && !game.autoConn;
  const threshold = REALTIME.collisionRadius * REALTIME.avoidMargin;
  const clearFloor = REALTIME.collisionRadius * 1.35;
  const maxAngle = REALTIME.avoidMaxAngle ?? 75;
  const lookahead = REALTIME.avoidLookahead;
  const deflects = new Map();

  const stepClearance = (ship, vx, vy) => {
    let minDist = Infinity;
    for (const other of activeShips) {
      if (other.id === ship.id) continue;
      const m = motions.get(other.id);
      const cpa = subtickCpa(ship.x, ship.y, vx, vy, other.x, other.y, m.vx, m.vy, 1);
      if (cpa.dist < minDist) minDist = cpa.dist;
    }
    return minDist;
  };

  const findThreat = (id, burn) => {
    const vx = burn.arrival ? burn.dest.x - burn.ship.x : burn.ux * burn.stepLen;
    const vy = burn.arrival ? burn.dest.y - burn.ship.y : burn.uy * burn.stepLen;
    const limit = burn.arrival ? REALTIME.collisionRadius * 1.5 : threshold;
    let bestThreat = null;
    for (const other of activeShips) {
      if (other.id === id) continue;
      const m = motions.get(other.id);
      const near = subtickCpa(burn.ship.x, burn.ship.y, vx, vy, other.x, other.y, m.vx, m.vy, 1);
      let threat = null;
      if ((near.closing || near.dist < REALTIME.collisionRadius * 1.25) && near.dist < limit) {
        threat = { other, dist: near.dist, t: near.t, rx: near.rx, ry: near.ry };
      } else if (lookahead > 1) {
        const ax1 = burn.arrival ? burn.dest.x : burn.ship.x + vx;
        const ay1 = burn.arrival ? burn.dest.y : burn.ship.y + vy;
        const avx1 = burn.arrival ? 0 : vx;
        const avy1 = burn.arrival ? 0 : vy;
        const bx1 = m.stopsAt1 ? m.stopX : other.x + m.vx;
        const by1 = m.stopsAt1 ? m.stopY : other.y + m.vy;
        const bvx1 = m.stopsAt1 ? 0 : m.vx;
        const bvy1 = m.stopsAt1 ? 0 : m.vy;
        const future = subtickCpa(ax1, ay1, avx1, avy1, bx1, by1, bvx1, bvy1, lookahead - 1);
        if ((future.closing || future.dist < REALTIME.collisionRadius * 1.25) && future.dist < limit) {
          threat = { other, dist: future.dist, t: 1 + future.t, rx: future.rx, ry: future.ry };
        }
      }
      if (threat && (!bestThreat || threat.t < bestThreat.t - 1e-6 || (Math.abs(threat.t - bestThreat.t) <= 1e-6 && threat.dist < bestThreat.dist))) {
        bestThreat = threat;
      }
    }
    return bestThreat;
  };

  const orderedBurnIds = [...burns.keys()].sort((a, b) => a.localeCompare(b));
  const arrivalIds = orderedBurnIds.filter((id) => burns.get(id).arrival);
  const flightIds = orderedBurnIds.filter((id) => !burns.get(id).arrival);

  // Pass 1: arriving burners decide hold-short first and immediately commit
  // their zero velocity so mid-flight burners bend cleanly around them.
  for (const id of arrivalIds) {
    const burn = burns.get(id);
    if (burn.ship.noAvoid || (manualConn && id === game.playerShipId)) continue;
    if (findThreat(id, burn)) {
      deflects.set(id, { hold: true });
      motions.set(id, { vx: 0, vy: 0, stopsAt1: false });
    }
  }

  // Pass 2: mid-flight burners choose port-vs-starboard smooth deflection
  // against committed velocities and update `motions` as each commits.
  for (const id of flightIds) {
    const burn = burns.get(id);
    if (burn.ship.noAvoid || (manualConn && id === game.playerShipId)) continue;
    const bestThreat = findThreat(id, burn);
    if (!bestThreat) continue;
    // Cross-product relative bearing in y-down field coordinates:
    // vector from ship -> threat is (-rx, -ry) at CPA (fallback to current delta).
    const cpaOx = -bestThreat.rx;
    const cpaOy = -bestThreat.ry;
    const useCurrent = Math.hypot(cpaOx, cpaOy) < 1e-4;
    const refX = useCurrent ? bestThreat.other.x - burn.ship.x : cpaOx;
    const refY = useCurrent ? bestThreat.other.y - burn.ship.y : cpaOy;
    const cross = burn.ux * refY - burn.uy * refX;
    // cross > 0 => threat sits to starboard => deflect port (-1);
    // cross < 0 => threat sits to port => deflect starboard (+1);
    // dead-ahead (|cross| <= eps) => starboard (+1) so head-on pairs pass port-to-port.
    const preferredSide = cross > 1e-4 ? -1 : 1;

    const prox = 1 - Math.min(1, bestThreat.dist / threshold);
    const imm = 1 - Math.min(1, bestThreat.t / Math.max(1, lookahead));
    const urgency = Math.min(1, 0.55 * prox + 0.45 * imm);
    const baseDeg = REALTIME.avoidAngle + (maxAngle - REALTIME.avoidAngle) * urgency;
    const midDeg = Math.min(maxAngle, baseDeg + 20);
    const angleSteps = [baseDeg];
    if (midDeg > baseDeg + 2) angleSteps.push(midDeg);
    if (maxAngle > midDeg + 2) angleSteps.push(maxAngle);
    angleSteps.push(95, 135);

    let chosen = null;
    let bestFallback = null;
    for (const deg of angleSteps) {
      for (const side of [preferredSide, -preferredSide]) {
        const rot = rotateUnit(burn.ux, burn.uy, side * deg);
        const clearance = stepClearance(burn.ship, rot.ux * burn.stepLen, rot.uy * burn.stepLen);
        const candidate = { hold: false, ux: rot.ux, uy: rot.uy, clearance };
        if (clearance >= clearFloor) {
          chosen = candidate;
          break;
        }
        if (!bestFallback || clearance > bestFallback.clearance) bestFallback = candidate;
      }
      if (chosen) break;
    }
    if (!chosen) {
      const holdClearance = stepClearance(burn.ship, 0, 0);
      if (bestFallback.clearance < REALTIME.collisionRadius * 1.15 && holdClearance > bestFallback.clearance) {
        chosen = { hold: true, clearance: holdClearance };
      } else {
        chosen = bestFallback;
      }
    }
    deflects.set(id, chosen);
    motions.set(id, chosen.hold
      ? { vx: 0, vy: 0, stopsAt1: false }
      : { vx: chosen.ux * burn.stepLen, vy: chosen.uy * burn.stepLen, stopsAt1: false });
  }

  // Pass 3: re-check any arriving burner that was initially clear, in case a
  // mid-flight burner's committed deflection now crosses its arrival segment.
  for (const id of arrivalIds) {
    if (deflects.has(id)) continue;
    const burn = burns.get(id);
    if (burn.ship.noAvoid || (manualConn && id === game.playerShipId)) continue;
    const m = motions.get(id);
    if (stepClearance(burn.ship, m.vx, m.vy) < REALTIME.collisionRadius * 1.25) {
      if (stepClearance(burn.ship, 0, 0) > stepClearance(burn.ship, m.vx, m.vy)) {
        deflects.set(id, { hold: true });
        motions.set(id, { vx: 0, vy: 0, stopsAt1: false });
      }
    }
  }
  // Movement pass.
  const arrived = [];
  const towsDone = [];
  let ships = game.ships.map((ship) => {
    // Round 32: a tractor lock hauls its victim smoothly toward the point the
    // beam was laid on — the same per-stardate pull total, spread across the
    // ticks. Running out of rope finishes the tow; the continuum rolls the
    // rock strike there, exactly like a turn-based tow's end.
    if (ship.tow && ship.tow.remaining > 0 && isActive(ship)) {
      const dx = ship.tow.x - ship.x;
      const dy = ship.tow.y - ship.y;
      const dist = Math.hypot(dx, dy);
      const travel = Math.min(ship.tow.rate, dist, ship.tow.remaining);
      const remaining = ship.tow.remaining - travel;
      if (dist <= travel || remaining <= 1e-9) {
        towsDone.push(ship.id);
        return { ...ship, x: ship.tow.x, y: ship.tow.y, tow: null };
      }
      return {
        ...ship,
        x: ship.x + (dx / dist) * travel,
        y: ship.y + (dy / dist) * travel,
        tow: { ...ship.tow, remaining },
      };
    }
    const burn = burns.get(ship.id);
    if (!burn) return ship;
    const deflect = deflects.get(ship.id);
    if (burn.arrival) {
      if (deflect) {
        // A threatened arrival holds short of the occupied point and retries
        // next sub-tick: a captain loiters instead of ramming the anchorage.
        return ship;
      }
      arrived.push(ship.id);
      return { ...ship, x: burn.dest.x, y: burn.dest.y, dest: null };
    }
    if (deflect?.hold) return ship;
    const ux = deflect ? deflect.ux : burn.ux;
    const uy = deflect ? deflect.uy : burn.uy;
    return {
      ...ship,
      x: Math.max(0, Math.min(grid, ship.x + ux * burn.stepLen)),
      y: Math.max(0, Math.min(grid, ship.y + uy * burn.stepLen)),
    };
  });
  let towBlocked;
  const pair = maintainedTowPair(game);
  if (pair) {
    const moved = ships.find((ship) => ship.id === pair.tug.id);
    const dx = moved.x - pair.tug.x, dy = moved.y - pair.tug.y;
    if (dx || dy) {
      const plan = maintainedTowMove(game, dx, dy);
      if (plan.error) {
        towBlocked = plan.error;
        ships = ships.map((ship) => ship.id === pair.tug.id ? { ...pair.tug, dest: null } : ship.id === pair.target.id ? pair.target : ship);
        const index = arrived.indexOf(pair.tug.id);
        if (index >= 0) arrived.splice(index, 1);
      } else {
        ships = ships.map((ship) => ship.id === pair.target.id ? { ...ship, ...plan.targetEnd } : ship);
        if (arrived.includes(pair.tug.id)) arrived.push(pair.target.id);
      }
    }
  }
  noteFieldMovement(game, ships, burns, deflects, manualConn);
  return {
    game: { ...game, simTime, ships },
    arrived,
    towsDone,
    ...(towBlocked ? { towBlocked } : {}),
    crossed: Math.floor(simTime) > Math.floor(before),
  };
};
