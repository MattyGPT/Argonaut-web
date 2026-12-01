import { AI_PURSUIT, DOCKING, DRONE, ENCOUNTERS, FLEET_ORDER_TUNING, FORMATION, GRID_SIZE, MANEUVER, PERSONALITIES, PRIZE, RANGES, REIMAGINED_SUICIDE_MIN_ENEMIES, SPREAD, STRATEGY, TERRAIN } from './constants.js';
import { canLaunchDrones, flushShields, tractorLock } from './actions.js';
import { maintainedTowStartReason } from './maintained-tow.js';
import { createRng } from './rng.js';
import { isOperation, operationVisible } from './operations.js';
import { recoverDecision, recoveredPrizeDecision, rescueDecision } from './operation-orders.js';
import { noteFieldDecision } from './field-diagnostics.js';
import {
  blastRadius,
  distance,
  dockedAt,
  droneModeOf,
  movementCapacity,
  getShip,
  insideFeature,
  ionStormZone,
  isDrone,
  isImmovable,
  isNeutral,
  isTractorHeld,
  maintainedTowPair,
  nebulaHides,
  orderFor,
  powerEffect,
  sensorRange,
  shieldCapacity,
  stanceOf,
  strategyFor,
  systemUnits,
  weaponRange,
} from './state.js';

const isActive = (ship) => ship?.status === 'active';

const isVendetta = (game, actor) => Boolean(game.vendettaShipId) && actor.id === game.vendettaShipId;

// Round 24: a neutral merchant is not a target of war — no captain shoots at,
// tows, or chases civilian traffic in this round (Cabal predation on merchants
// is a round-25 reputation candidate). The player may still interdict one.
const enemiesOf = (game, actor) => game.ships.filter((ship) => isActive(ship) && ship.faction !== actor.faction && !isNeutral(ship));

/** The closest of `ships` to `from`, with its range, or null when there are none. */
const nearestTo = (from, ships) => ships
  .map((ship) => ({ ship, range: distance(from, ship) }))
  .sort((a, b) => a.range - b.range || a.ship.id.localeCompare(b.ship.id))[0] ?? null;

/**
 * Whether a spread-torpedo salvo is worth loosing (round 22c): the AI fires it only
 * into a CLEAN, CLUSTERED splash — no friendly hull inside the radius (it never
 * friendly-fires, unlike a player who can choose to), and at least two enemies
 * caught (the target plus one more), so the area salvo beats a single gun. This is
 * the tactical counter to tight formations; against a lone hull the AI keeps its
 * phasers/photons. Deterministic, no RNG.
 */
const spreadWorthIt = (game, actor, target) => {
  let enemies = 0;
  for (const ship of game.ships) {
    if (!isActive(ship) || ship.id === actor.id) continue;
    if (distance(target, ship) > SPREAD.splashRadius) continue;
    if (ship.faction === actor.faction) return false; // a friendly in the splash: never
    enemies += 1;
  }
  return enemies >= 2;
};

/**
 * The best shot available on a target, in the original's order of preference:
 * photons inside 10, phasers inside 30, otherwise a tractor lock inside 35. Null
 * when the target is past every reach or the hardware is gone. An ion storm's core
 * takes the guns offline for the stardate (15d), so a jammed hull's engage offers
 * only the tractor — engines, sensors, and tractor work throughout the storm — and
 * every doctrine falls through to its movement branches, so a caught captain tries
 * to fight its way out rather than sulk.
 *
 * Ion/EMP (round 22a) sits between the lethal guns and the tractor: a hull that
 * carries the emitter fires it when the phasers cannot reach (ion outranges them at
 * 35) or are burnt out, so it suppresses over a standoff rather than trading kills.
 * Spread torpedoes (round 22c) sit just under the photons: a short-range area salvo
 * the AI looses only into a clean cluster (see `spreadWorthIt`), so it never
 * splashes its own wing the way a player can choose to.
 */
const HIGH_VALUE_CLASSES = new Set(['Battle cruiser', 'Carrier', 'Artillery']);

const engage = (game, actor, target, range, noTractor = false) => {
  if (game.reimagined && stanceOf(game, actor) === 'silent') return null;
  const jammed = ionStormZone(game, actor) === 'core';
  const nebulaHidden = game.reimagined && nebulaHides(game, actor, target);
  const weaponsUnpowered = game.reimagined && powerEffect(game, actor, 'weapons') <= 0;
  const weaponsBlocked = jammed || nebulaHidden || weaponsUnpowered;
  const phaserRange = weaponRange(game, actor, 'phasers');
  const tractorRange = weaponRange(game, actor, 'tractor');
  // Tactical Ion/EMP (Stream 4): Artillery and Interceptors deliberately suppress
  // low-shield (<25%) high-value targets that still have live drive/weapons to
  // strip hardware and force boarding/disabled-surrender opportunities.
  if (game.reimagined && !weaponsBlocked && systemUnits(actor, 'ion') > 0 && range <= RANGES.ion
    && HIGH_VALUE_CLASSES.has(target.className)
    && shieldCapacity(target) > 0 && target.shields < shieldCapacity(target) * 0.25
    && (systemUnits(target, 'engines') > 0 || systemUnits(target, 'phasers') > 0 || systemUnits(target, 'photons') > 0)) {
    return { type: 'ion', targetId: target.id };
  }
  if (!weaponsBlocked && systemUnits(actor, 'photons') > 0 && range <= RANGES.photons) return { type: 'photons', targetId: target.id };
  // Spread torpedoes (round 22c): a short-range area salvo, loosed only into a
  // clean cluster (see spreadWorthIt) so the AI never splashes its own wing.
  if (!weaponsBlocked && systemUnits(actor, 'spread') > 0 && range <= RANGES.spread && spreadWorthIt(game, actor, target)) {
    return { type: 'spread', targetId: target.id };
  }
  if (!weaponsBlocked && systemUnits(actor, 'phasers') > 0 && range <= phaserRange) return { type: 'phasers', targetId: target.id };
  if (!weaponsBlocked && systemUnits(actor, 'ion') > 0 && range <= RANGES.ion) return { type: 'ion', targetId: target.id };
  // When a target is concealed in a nebula, mobile armed ships flush into the
  // nebula rather than firing blind; immobile or disarmed hulls may still try
  // their tractor beam if in range.
  const canFlush = canNavigate(game, actor) && (systemUnits(actor, 'phasers') > 0 || systemUnits(actor, 'photons') > 0 || systemUnits(actor, 'ion') > 0);
  if (!noTractor && (!nebulaHidden || !canFlush) && systemUnits(actor, 'tractor') > 0 && powerEffect(game, actor, 'tractor') > 0 && range <= tractorRange && !isImmovable(target)) {
    return { type: 'tractor', targetId: target.id };
  }
  return null;
};

const canNavigate = (game, actor) => movementCapacity(game, actor) > 0 && !isTractorHeld(game, actor);

/**
 * A clean run at a point, stopping `stopAt` units short. Ordered ships navigate
 * precisely; the clumsy seeded drift is left to unordered fleet behavior, so
 * issuing orders is worth something.
 */
const stepToward = (actor, point, stopAt, game) => {
  const dx = point.x - actor.x;
  const dy = point.y - actor.y;
  const span = Math.hypot(dx, dy);
  const capacity = movementCapacity(game, actor);
  const magnitude = Math.min(capacity, Math.max(0, span - stopAt));
  if (span <= 0 || magnitude < 1) return { type: 'move', dx: 0, dy: 0 };
  return { type: 'move', dx: Math.round((dx / span) * magnitude), dy: Math.round((dy / span) * magnitude) };
};

/**
 * Closes on a target, dropping standoff down to flush into a nebula whenever
 * local nebula concealment hides `target` from `actor` (Stream 4). Prevents
 * standoff doctrines from freezing outside a nebula in stalemate draws.
 */
const closeOnTarget = (game, actor, target, stopAt) => {
  const effectiveStop = game.reimagined && nebulaHides(game, actor, target)
    ? Math.min(stopAt, 2)
    : stopAt;
  return stepToward(actor, target, effectiveStop, game);
};

/**
 * Vendetta ships break formation and hunt the player's command ship. Everyone
 * else concentrates with their fleet on the enemy nearest their flagship, so an
 * alliance focuses fire instead of scattering.
 */
const pickTarget = (game, actor) => {
  const enemies = enemiesOf(game, actor);
  if (enemies.length === 0) return null;
  if (isVendetta(game, actor)) {
    const player = getShip(game, game.playerShipId);
    // A vendetta only makes sense against an enemy: if the vendetta ship has been
    // captured or command transferred onto it, hunting "Jason" means shooting
    // your own side, or yourself.
    if (player && isActive(player) && player.faction !== actor.faction && player.id !== actor.id) {
      return { ship: player, range: distance(actor, player) };
    }
  }
  const flagship = game.ships.find((ship) => isActive(ship) && ship.faction === actor.faction && ship.id.endsWith('-flagship')) ?? actor;
  return enemies
    .map((ship) => ({ ship, range: distance(actor, ship), focus: distance(flagship, ship) }))
    .sort((a, b) => a.focus - b.focus || a.range - b.range || a.ship.id.localeCompare(b.ship.id))[0];
};

/** Where a withdrawing ship runs to: Xanadu if it still stands, else the fleet. */
const withdrawTo = (game, actor) => {
  if (isOperation(game) && actor.faction === 'Federation') return game.operation.exit;
  const xanadu = getShip(game, 'xanadu');
  // Reimagined-only generalization (round 17): a prize withdraws toward a base its
  // OWN alliance holds — only the Federation ever has one — else toward its fleet,
  // so an Axis prize no longer limps at the enemy starbase. A classic
  // war keeps the original resolution byte-identical.
  if (xanadu && isActive(xanadu) && (!game.reimagined || xanadu.faction === actor.faction)) return xanadu;
  const friends = game.ships.filter((ship) => isActive(ship) && ship.faction === actor.faction && ship.id !== actor.id);
  if (friends.length === 0) return null;
  return {
    x: friends.reduce((total, ship) => total + ship.x, 0) / friends.length,
    y: friends.reduce((total, ship) => total + ship.y, 0) / friends.length,
  };
};

/** A screening post sits between the ward and whatever is closest to it. */
const screenPost = (ward, threat) => {
  const dx = threat.x - ward.x;
  const dy = threat.y - ward.y;
  const span = Math.hypot(dx, dy) || 1;
  const step = Math.min(FLEET_ORDER_TUNING.screenDistance, span);
  return { x: ward.x + (dx / span) * step, y: ward.y + (dy / span) * step };
};

const shootOrChase = (game, actor, target, stopAt) => {
  const shot = engage(game, actor, target, distance(actor, target));
  if (shot) return shot;
  if (!canNavigate(game, actor)) return { type: 'pass' };
  return closeOnTarget(game, actor, target, stopAt);
};

/**
 * What an ordered ship does this turn. Returns null when the order has gone stale
 * — the ship it named is gone — so the caller falls back to default fleet behavior.
 */
const orderedAction = (game, actor, order) => {
  const enemies = enemiesOf(game, actor);

  if (order.type === 'intercept') {
    const target = getShip(game, order.targetId);
    if (!target || !isActive(target)) return null;
    return shootOrChase(game, actor, target, FLEET_ORDER_TUNING.interceptStandoff);
  }

  if (order.type === 'hold') {
    const threat = nearestTo(actor, enemies);
    return (threat && engage(game, actor, threat.ship, threat.range)) || { type: 'pass' };
  }

  if (order.type === 'withdraw') {
    if (isOperation(game)) return canNavigate(game, actor) ? stepToward(actor, game.operation.exit, 5, game) : { type: 'pass' };
    // Stream 4: withdraw actually withdraws! Move FIRST toward Xanadu/fleet
    // (auto-evasive via stanceOf), firing only when already docked, at home,
    // tractor-held, or engines-dead so crippled allies & fresh prizes survive.
    const home = withdrawTo(game, actor);
    const atDock = Boolean(dockedAt(game, actor));
    const atHome = !home || distance(actor, home) <= 4;
    if (!atDock && !atHome && canNavigate(game, actor)) {
      const move = stepToward(actor, home, 0, game);
      if (move.dx !== 0 || move.dy !== 0) return move;
    }
    const threat = nearestTo(actor, enemies);
    const parting = threat ? engage(game, actor, threat.ship, threat.range) : null;
    return parting || { type: 'pass' };
  }

  if (order.type === 'relay') {
    const relayId = order.relayId ?? order.targetId;
    const relay = (game.terrain ?? []).find((feature) => feature.type === 'relay' && feature.id === relayId);
    if (!relay) return null;
    const inside = distance(actor, relay) <= relay.radius;
    const contester = nearestTo(actor, enemies.filter((enemy) => distance(enemy, relay) <= relay.radius + RANGES.phasers));
    if (inside) {
      const target = contester ?? nearestTo(actor, enemies);
      return (target && engage(game, actor, target.ship, target.range)) || { type: 'pass' };
    }
    const occupant = nearestTo(actor, enemies.filter((enemy) => distance(enemy, relay) <= relay.radius));
    if (occupant) {
      const shot = engage(game, actor, occupant.ship, occupant.range);
      if (shot) return shot;
    }
    if (canNavigate(game, actor)) {
      return stepToward(actor, relay, Math.min(2, relay.radius * 0.4), game);
    }
    const threat = nearestTo(actor, enemies);
    return (threat && engage(game, actor, threat.ship, threat.range)) || { type: 'pass' };
  }

  if (order.type === 'rally') {
    if (!Number.isFinite(order.x) || !Number.isFinite(order.y)) return null;
    const waypoint = { x: order.x, y: order.y };
    if (distance(actor, waypoint) > FLEET_ORDER_TUNING.screenTolerance && canNavigate(game, actor)) {
      const move = stepToward(actor, waypoint, 0, game);
      if (move.dx !== 0 || move.dy !== 0) return move;
    }
    const threat = nearestTo(actor, enemies);
    return (threat && engage(game, actor, threat.ship, threat.range)) || { type: 'pass' };
  }

  if (order.type === 'rescue') {
    const ward = getShip(game, order.targetId);
    if (!ward || !isActive(ward) || ward.faction !== actor.faction) return null;
    const home = withdrawTo(game, actor);
    const pair = maintainedTowPair(game, actor.id);
    if (pair?.target.id === ward.id) {
      if (home && distance(ward, home) <= DOCKING.range) return { type: 'tow-release' };
      if (!home || !canNavigate(game, actor)) return { type: 'pass' };
      const goal = { x: home.x - pair.link.offsetX, y: home.y - pair.link.offsetY };
      return stepToward(actor, goal, 0, game);
    }
    if (dockedAt(game, ward) || (home && distance(ward, home) <= DOCKING.range && systemUnits(ward, 'engines') > 0)) {
      return null;
    }
    const tRange = weaponRange(game, actor, 'tractor');
    if (!game.realtime && distance(actor, ward) >= 5 && distance(actor, ward) <= tRange
      && !maintainedTowStartReason(game, actor, ward)) {
      return { type: 'tow-start', targetId: ward.id };
    }
    if (game.realtime && home && distance(actor, ward) <= tRange
      && systemUnits(actor, 'tractor') > 0 && powerEffect(game, actor, 'tractor') > 0) {
      return { type: 'tractor', targetId: ward.id, towardX: home.x, towardY: home.y };
    }
    if (!canNavigate(game, actor)) return { type: 'pass' };
    return stepToward(actor, ward, 10, game);
  }

  if (order.type === 'recover') {
    const target = getShip(game, order.targetId);
    if (!target || target.status === 'destroyed') return null;
    if (target.status === 'vacant') {
      if (systemUnits(actor, 'transporter') <= 0 || actor.crew <= 1) return null;
      if (distance(actor, target) <= sensorRange(game, actor, 'transporter')) return { type: 'board', targetId: target.id };
      if (!canNavigate(game, actor)) return null;
      return stepToward(actor, target, 0, game);
    }
    if (target.status === 'active' && target.faction === actor.faction) {
      if (dockedAt(game, target)) return null;
      const stationLimit = FLEET_ORDER_TUNING.screenDistance + 10;
      if (distance(actor, target) > stationLimit && canNavigate(game, actor)) {
        return stepToward(actor, target, FLEET_ORDER_TUNING.escortDistance, game);
      }
      const menace = nearestTo(target, enemies);
      if (menace && menace.range <= weaponRange(game, actor, 'tractor')) {
        return shootOrChase(game, actor, menace.ship, FLEET_ORDER_TUNING.escortDistance);
      }
      if (distance(actor, target) > FLEET_ORDER_TUNING.escortDistance && canNavigate(game, actor)) {
        return stepToward(actor, target, FLEET_ORDER_TUNING.escortDistance, game);
      }
      const nearby = nearestTo(actor, enemies);
      return (nearby && engage(game, actor, nearby.ship, nearby.range)) || { type: 'pass' };
    }
    return null;
  }

  if (order.type === 'board') {
    // The one targeted order whose subject is a derelict: stale the moment the hull
    // is destroyed or taken by anyone else, and the ship falls back to fleet
    // behavior rather than idling over an empty berth (round 17).
    const target = getShip(game, order.targetId);
    if (!target || target.status !== 'vacant') return null;
    if (systemUnits(actor, 'transporter') <= 0 || actor.crew <= 1) return null;
    if (distance(actor, target) <= sensorRange(game, actor, 'transporter')) return { type: 'board', targetId: target.id };
    if (!canNavigate(game, actor)) return null;
    return stepToward(actor, target, 0, game);
  }

  if (order.type === 'launch') {
    // The bay order (round 20): launch the moment the trigger trips; until then
    // the carrier fights and flies normally (null falls through to its own
    // opportunistic branch below, which reads the same trigger). Once away, the
    // order is spent — the bay never rebuilds — and falls through for good.
    return launchOpportunity(game, actor);
  }

  const ward = getShip(game, order.targetId);
  if (!ward || !isActive(ward)) return null;
  const threat = nearestTo(ward, enemies);
  const stationLimit = FLEET_ORDER_TUNING.screenDistance + 10;

  if (order.type === 'screen') {
    if (!threat) {
      if (distance(actor, ward) > stationLimit && canNavigate(game, actor)) {
        return stepToward(actor, ward, FLEET_ORDER_TUNING.screenDistance, game);
      }
      return { type: 'pass' };
    }
    const post = screenPost(ward, threat.ship);
    // Stream 4 station discipline: move onto station FIRST when beyond
    // `screenDistance + 10` of the ward instead of stopping far off to trade fire.
    if (distance(actor, ward) > stationLimit && canNavigate(game, actor)) {
      return stepToward(actor, post, 0, game);
    }
    const shot = engage(game, actor, threat.ship, distance(actor, threat.ship));
    if (shot) return shot;
    if (!canNavigate(game, actor) || distance(actor, post) <= FLEET_ORDER_TUNING.screenTolerance) return { type: 'pass' };
    return stepToward(actor, post, 0, game);
  }

  // Escort: move onto station first when far from the ward, then fight threats
  // menacing the ward or ride along beside it.
  if (distance(actor, ward) > stationLimit && canNavigate(game, actor)) {
    return stepToward(actor, ward, FLEET_ORDER_TUNING.escortDistance, game);
  }
  if (threat && distance(ward, threat.ship) <= weaponRange(game, actor, 'tractor')) {
    return shootOrChase(game, actor, threat.ship, FLEET_ORDER_TUNING.escortDistance);
  }
  const nearby = nearestTo(actor, enemies);
  const firing = nearby ? engage(game, actor, nearby.ship, nearby.range) : null;
  if (firing) return firing;
  if (distance(actor, ward) <= FLEET_ORDER_TUNING.escortDistance || !canNavigate(game, actor)) return { type: 'pass' };
  return stepToward(actor, ward, FLEET_ORDER_TUNING.escortDistance, game);
};

/** Backs away from a threat on a full engine burn; the caller clamps to the map. */
const stepAway = (actor, threat, game) => {
  const capacity = movementCapacity(game, actor);
  const span = distance(actor, threat) || 1;
  return {
    type: 'move',
    dx: Math.round(((actor.x - threat.x) / span) * capacity),
    dy: Math.round(((actor.y - threat.y) / span) * capacity),
  };
};

/** Falls back on the base or the fleet when that lies away from the threat; else runs. */
const fallBack = (game, actor, threat) => {
  if (!canNavigate(game, actor)) return { type: 'pass' };
  const home = withdrawTo(game, actor);
  if (home && distance(actor, home) > 4 && distance(home, threat) > distance(actor, threat)) {
    return stepToward(actor, home, 0, game);
  }
  return stepAway(actor, threat, game);
};

/**
 * An Axis captain's last resort: go out rather than be destroyed, but only when the
 * blast takes strictly more of the enemy than of its own fleet, and enough of them.
 */
const suicideRun = (game, actor, doctrine, enemies) => {
  if (!(doctrine.suicideBelow > 0)) return null;
  // The vendetta captain is single-minded: it neither refits, runs, nor gives up the
  // hunt to detonate. It "numbly navigates through devastating enemy fire" until it
  // is destroyed or its target is, so it never trades itself for the fleet.
  if (isVendetta(game, actor)) return null;
  if (actor.shields > shieldCapacity(actor) * doctrine.suicideBelow) return null;
  const blast = blastRadius(actor, game);
  const inside = (list) => list.filter((ship) => distance(actor, ship) <= blast).length;
  const friendlies = game.ships.filter((ship) => isActive(ship) && ship.faction === actor.faction && ship.id !== actor.id);
  // A Reimagined war's clusters stand denser since drone wing-stacking rams
  // ended (27c retune), so its last stand demands one more enemy in the blast.
  const minEnemies = game.reimagined ? REIMAGINED_SUICIDE_MIN_ENEMIES : doctrine.suicideMinEnemies;
  if (inside(enemies) < Math.max(minEnemies, inside(friendlies) + 1)) return null;
  return { type: 'self-destruct' };
};

const STRATEGY_STATION_CACHE = new WeakMap();

const strategyCacheFor = (game) => {
  const ships = game?.ships;
  if (!Array.isArray(ships)) return null;
  let entry = STRATEGY_STATION_CACHE.get(ships);
  if (!entry || entry.terrain !== game.terrain || entry.strategies !== game.strategies || entry.reimagined !== game.reimagined) {
    entry = {
      terrain: game.terrain,
      strategies: game.strategies,
      reimagined: game.reimagined,
      relays: null,
      byFaction: new Map(),
    };
    STRATEGY_STATION_CACHE.set(ships, entry);
  }
  return entry;
};

/** Relay nodes on the field, in a stable order (engagement-shape slice 1). */
const relaysOf = (game) => {
  const entry = strategyCacheFor(game);
  if (entry?.relays) return entry.relays;
  const relays = (game.terrain ?? [])
    .filter((feature) => feature.type === 'relay')
    .sort((a, b) => a.id.localeCompare(b.id));
  if (entry) entry.relays = relays;
  return relays;
};

/**
 * Where a hull stations when its alliance drew `relays` (engagement-shape
 * slice 1): the wing — the alliance's active ships of the line in id order —
 * is dealt round-robin into garrisons of at most `STRATEGY.maxGarrison` per
 * node, and everyone else stays a reserve for the fleet's concentration. A
 * garrison hull's post is its own bearing around the node center at
 * `postFraction` of the node radius, so a garrison spreads across the ring
 * instead of stacking on the relay. Deterministic — id order and slot
 * counts, no RNG draw — and it re-deals as the wing takes losses, so a
 * garrison thins rather than leaving a node unwatched. Null when the alliance
 * drew another strategy, the field carries no relay, or the hull is reserve.
 */
export const strategyStation = (game, actor) => {
  if (strategyFor(game, actor.faction) !== 'relays') return null;
  const relays = relaysOf(game);
  if (relays.length === 0) return null;
  const entry = strategyCacheFor(game);
  let posts = entry?.byFaction.get(actor.faction);
  if (!posts) {
    posts = new Map();
    const wing = game.ships
      .filter((ship) => isActive(ship) && ship.faction === actor.faction && !isDrone(ship) && !isImmovable(ship))
      .sort((a, b) => a.id.localeCompare(b.id));
    const per = Math.min(STRATEGY.maxGarrison, Math.max(1, Math.floor(wing.length / (relays.length + 1))));
    const counts = relays.map(() => 0);
    for (let index = 0; index < wing.length; index += 1) {
      const slot = index % (relays.length + 1);
      if (slot === 0) continue;
      const relayIndex = slot - 1;
      if (counts[relayIndex] >= per) continue;
      const relay = relays[relayIndex];
      const angle = (counts[relayIndex] * 2 * Math.PI) / per;
      posts.set(wing[index].id, {
        x: relay.x + Math.cos(angle) * relay.radius * STRATEGY.postFraction,
        y: relay.y + Math.sin(angle) * relay.radius * STRATEGY.postFraction,
      });
      counts[relayIndex] += 1;
    }
    entry?.byFaction.set(actor.faction, posts);
  }
  const post = posts.get(actor.id);
  return post ? { x: post.x, y: post.y } : null;
};

/**
 * The occupant this hull is committed to contesting (engagement-shape slice
 * 1): for each node with enemy hulls inside, the alliance commits its
 * `STRATEGY.contestPer` nearest line hulls that hold no garrison post — a
 * capped fraction, so the node fight stands beside the fleet's concentration
 * instead of replacing it. Deterministic: distance to the node, ties by id.
 * Null when no node has enemies inside, or the hull is not among the
 * committed for any of them.
 */
const contestCommitment = (game, actor, enemies) => {
  const nodes = relaysOf(game);
  if (nodes.length === 0) return null;
  for (const node of nodes) {
    const occupants = enemies
      .filter((ship) => distance(ship, node) <= node.radius)
      .sort((a, b) => distance(actor, a) - distance(actor, b) || a.id.localeCompare(b.id));
    if (occupants.length === 0) continue;
    const pool = game.ships
      .filter((ship) => isActive(ship) && ship.faction === actor.faction && !isDrone(ship) && !isImmovable(ship) && !strategyStation(game, ship))
      .sort((a, b) => distance(a, node) - distance(b, node) || a.id.localeCompare(b.id));
    if (pool.slice(0, STRATEGY.contestPer).some((ship) => ship.id === actor.id)) return occupants[0];
  }
  return null;
};

/** Which hull an alliance's captains go for once the player has not ordered them. */
const doctrineTarget = (game, actor, doctrine, enemies) => {
  if (isVendetta(game, actor)) {
    const player = getShip(game, game.playerShipId);
    if (player && isActive(player) && player.faction !== actor.faction && player.id !== actor.id) return player;
  }
  // Engagement-shape slice 1: a raiding alliance besieges the enemy's immovable
  // base instead of chasing whatever stands nearest the flagship — a war with a
  // named place in it. Without a base to raid (the enemy fielded none, or it has
  // fallen) the raid falls through to the ordinary concentration.
  if (strategyFor(game, actor.faction) === 'raid') {
    const base = enemies.filter((ship) => isImmovable(ship))
      .sort((a, b) => distance(actor, a) - distance(actor, b) || a.id.localeCompare(b.id))[0];
    if (base) return base;
  }
  // Engagement-shape slice 1: the relay nodes are worth fighting for, but a
  // node battle needs a committed fraction rather than a redirected main
  // body — measuring an uncapped redirect made every node a king-of-the-hill
  // meatgrinder without splitting the field. An alliance with enemy hulls
  // inside a node commits its `contestPer` nearest free line hulls at the
  // occupants while the rest of the wing keeps the fleet's concentration.
  const contest = contestCommitment(game, actor, enemies);
  if (contest) return contest;
  // Engagement-shape slice 2 measured and rejected paired target assignment
  // (pairCap 2 and 3, and pairing limited to the concentration doctrines):
  // every variant snowballed the Bloc (43-48% winners against 39.2% without)
  // because a stacking execution doctrine locally out-numbers paired
  // opponents, and the shape audit gained nothing spacing does not already
  // deliver (largest engagement 0.51 paired vs 0.52 unpaired). Concentration
  // therefore keeps one focus target — the doctrine front — and the wing's
  // shape comes from formation spacing and the support-class edge instead.
  const priority = concentrationPriority(game, actor, doctrine, enemies);
  if (priority.length === 0) return null;
  // The execution doctrine finishes the dying — but only among visible hulls this
  // gunner can actually hit, or a battery spends the war chasing one crippled
  // scout across the map.
  const phaserRange = weaponRange(game, actor, 'phasers');
  if (doctrine.focusWeakest) {
    const within = enemies.filter((ship) => distance(actor, ship) <= phaserRange && !nebulaHides(game, actor, ship));
    const pool = within.length > 0 ? within : enemies;
    return [...pool].sort((a, b) => (a.shields + a.crew) - (b.shields + b.crew)
      || distance(actor, a) - distance(actor, b) || a.id.localeCompare(b.id))[0];
  }
  // Fight what you can hit and see from the priority list; close on the front
  // when nothing visible is in reach.
  return priority.find((ship) => distance(actor, ship) <= phaserRange && !nebulaHides(game, actor, ship)) ?? priority[0];
};

/**
 * The doctrine's target priority for the wing's concentration (slice 2): the
 * by-the-book and swarm doctrines order enemies by distance to the flagship —
 * the fleet front — while stationed hulls (garrisons on their posts) sit at
 * the end of the list: node holders are the contest commitment's job, and
 * dealing concentration onto them measured as garrisons dying in transit
 * before they posted (3/6 wars instead of 6/6).
 */
const concentrationPriority = (game, actor, doctrine, enemies) => {
  const rank = (ship) => (strategyStation(game, ship) ? 1 : 0);
  if (doctrine.focusWeakest) {
    return [...enemies].sort((a, b) => rank(a) - rank(b) || (a.shields + a.crew) - (b.shields + b.crew) || a.id.localeCompare(b.id));
  }
  const flagship = game.ships.find((ship) => isActive(ship) && ship.faction === actor.faction && ship.id.endsWith('-flagship')) ?? actor;
  return enemies
    .map((ship) => ({ ship, rank: rank(ship), focus: distance(flagship, ship) }))
    .sort((a, b) => a.rank - b.rank || a.focus - b.focus || a.ship.id.localeCompare(b.ship.id))
    .map((entry) => entry.ship);
};

/**
 * Cabal Direct Tow Mastery (Stream 4): evaluates real directed-tow opportunities
 * on the doctrine target (and nearby non-drone enemies for terrain hazards):
 *   1. Ship-to-ship collision slam on the doctrine `target` — either a classic
 *      straight-line reel onto an intervening enemy, or a directed slam when
 *      `target` is battered (`shields <= 25%` or dead engines) and another
 *      enemy warship sits close enough (`<= 8u`) to finish both. Never uses
 *      drones as slam projectiles and never slams onto a friendly Cabal ship.
 *   2. Asteroid dump — dragging a shielded enemy warship into an asteroid belt
 *      (onto open space) to trigger a rock strike.
 *   3. Ion-storm jam — dragging an armed enemy warship into an ion-storm core
 *      (onto open space) to take its weapons offline.
 */
const cabalDirectTow = (game, actor, target, enemies) => {
  if (systemUnits(actor, 'tractor') <= 0) return null;
  const tractorEff = powerEffect(game, actor, 'tractor');
  if (tractorEff <= 0) return null;
  const tRange = weaponRange(game, actor, 'tractor');
  const grid = game.gridSize ?? GRID_SIZE;
  const hitsFriendly = (point) => game.ships.some((ship) => ship.faction === actor.faction && isActive(ship) && distance(point, ship) < 1);
  const hitsOtherFriendly = (point) => game.ships.some((ship) => ship.id !== actor.id && ship.faction === actor.faction && isActive(ship) && distance(point, ship) < 1);
  const hitsAnyShip = (point, ignoreId) => game.ships.some((ship) => ship.id !== ignoreId && isActive(ship) && distance(point, ship) < 1);

  const canTowTarget = target && !isImmovable(target) && !isTractorHeld(game, target) && !isDrone(target)
    && distance(actor, target) <= tRange && !nebulaHides(game, actor, target);

  if (canTowTarget) {
    // 1a. Classic straight-line reel on the doctrine target if another enemy sits on the line.
    const straight = tractorLock(actor, target, grid, null, tractorEff).position;
    if (!hitsOtherFriendly(straight) && enemies.some((other) => other.id !== target.id && !isDrone(other) && distance(straight, other) < 1)) {
      const action = { type: 'tractor', targetId: target.id };
      noteFieldDecision(game, actor.id, action, { reason: 'doctrine-tow-ram' });
      return action;
    }
    // 1b. Directed ship-to-ship slam when the doctrine target's shields/drive
    // are failing (<= 15% shields or engines dead) and another hostile warship
    // stacks inside formation spacing (<= 5u).
    const cap = shieldCapacity(target);
    const battered = (cap > 0 && target.shields <= cap * 0.15) || systemUnits(target, 'engines') === 0;
    if (battered) {
      const victims = enemies
        .filter((other) => other.id !== target.id && !isDrone(other) && distance(target, other) <= 5)
        .sort((a, b) => distance(target, a) - distance(target, b) || a.id.localeCompare(b.id));
      for (const other of victims) {
        const { position } = tractorLock(actor, target, grid, other, tractorEff);
        if (distance(position, other) < 1 && !hitsFriendly(position)) {
          const action = { type: 'tractor', targetId: target.id, towardX: other.x, towardY: other.y };
          noteFieldDecision(game, actor.id, action, { reason: 'doctrine-tow-ram' });
          return action;
        }
      }
    }
  }

  const terrain = game.terrain ?? [];
  const hazardTargets = enemies
    .filter((enemy) => !isImmovable(enemy) && !isTractorHeld(game, enemy) && !isDrone(enemy)
      && distance(actor, enemy) <= tRange && !nebulaHides(game, actor, enemy))
    .sort((a, b) => (a.id === target?.id ? -1 : b.id === target?.id ? 1 : distance(actor, a) - distance(actor, b) || a.id.localeCompare(b.id)));

  // 2. Dump a shielded enemy warship into an asteroid field (rock strike).
  const belts = terrain.filter((feature) => feature.type === 'asteroids');
  if (belts.length > 0) {
    for (const victim of hazardTargets) {
      if (victim.shields <= 0 || insideFeature(game, victim, 'asteroids')) continue;
      for (const belt of belts) {
        const { position } = tractorLock(actor, victim, grid, belt, tractorEff);
        if (distance(position, belt) <= belt.radius && !hitsAnyShip(position, victim.id)) {
          const action = { type: 'tractor', targetId: victim.id, towardX: belt.x, towardY: belt.y };
          noteFieldDecision(game, actor.id, action, { reason: 'doctrine-tow-asteroids' });
          return action;
        }
      }
    }
  }
  // 3. Drag an armed enemy warship into an ion-storm core (weapon jam).
  const storms = terrain.filter((feature) => feature.type === 'ion-storm');
  if (storms.length > 0) {
    for (const victim of hazardTargets) {
      if (ionStormZone(game, victim) === 'core') continue;
      if (systemUnits(victim, 'phasers') <= 0 && systemUnits(victim, 'photons') <= 0) continue;
      for (const storm of storms) {
        const { position } = tractorLock(actor, victim, grid, storm, tractorEff);
        if (distance(position, storm) <= storm.radius * TERRAIN.ionStormCore && !hitsAnyShip(position, victim.id)) {
          const action = { type: 'tractor', targetId: victim.id, towardX: storm.x, towardY: storm.y };
          noteFieldDecision(game, actor.id, action, { reason: 'doctrine-tow-storm' });
          return action;
        }
      }
    }
  }
  return null;
};

/**
 * How an alliance fights when the player has given that hull no orders: each
 * doctrine keeps its own fighting range, minds its own skin, and picks its own
 * targets. A classic war never reaches this, and a ship under orders obeys you
 * instead of its captains.
 */
const doctrineAction = (game, actor) => {
  const doctrine = PERSONALITIES[actor.faction];
  if (!doctrine) return null;
  const enemies = enemiesOf(game, actor);
  if (enemies.length === 0) return { type: 'pass' };

  const suicide = suicideRun(game, actor, doctrine, enemies);
  if (suicide) return suicide;

  // The vendetta is single-minded: that captain neither refits nor runs, per the
  // manual's ship that "numbly navigates through devastating enemy fire".
  const hunting = isVendetta(game, actor);
  const capacity = shieldCapacity(actor);
  const ratio = capacity ? actor.shields / capacity : 1;
  if (!hunting && ratio <= doctrine.flushBelow && flushShields(actor)) return { type: 'shields' };

  // Engagement-shape slice 1: an alliance that drew `relays` posts its dealt
  // garrisons inside the nodes before the concentration claims the rest of the
  // wing. A hull on its post fights whatever enters its guns and otherwise
  // holds station; a hurt garrison hull still falls back like any other.
  const station = strategyStation(game, actor);
  if (station) {
    const menace = nearestTo(actor, enemies);
    if (!hunting && doctrine.retreatBelow > 0 && ratio <= doctrine.retreatBelow) return fallBack(game, actor, menace.ship);
    const shot = engage(game, actor, menace.ship, menace.range, doctrine.noTractor);
    if (shot) return shot;
    if (!canNavigate(game, actor) || distance(actor, station) <= STRATEGY.postTolerance) return { type: 'pass' };
    return stepToward(actor, station, 0, game);
  }

  const target = doctrineTarget(game, actor, doctrine, enemies);
  if (!target) return { type: 'pass' };
  const range = distance(actor, target);

  if (!hunting && doctrine.retreatBelow > 0 && ratio <= doctrine.retreatBelow) return fallBack(game, actor, target);
  const hiddenByNebula = game.reimagined && nebulaHides(game, actor, target);
  if (doctrine.minRange > 0 && range < doctrine.minRange && !hiddenByNebula && canNavigate(game, actor)) {
    return stepAway(actor, target, game);
  }
  // Engagement-shape slice 2: support hulls keep their edge — they close only
  // to their class stop range, holding the phaser edge instead of drifting
  // into the swarm's point-blank. (A measured danger-floor step-away made
  // support hulls uncatchable: Bloc snowballed to 45.6% winners.)
  const edge = FORMATION.classEdge[actor.className];
  // Cabal Direct Tow Mastery (Stream 4): tow victims into other hostile hulls,
  // asteroid belts, or ion-storm cores when a clean play is in tractor reach.
  if (doctrine.tractorFirst) {
    const towPlay = cabalDirectTow(game, actor, target, enemies);
    if (towPlay) return towPlay;
  }

  const shot = engage(game, actor, target, range, doctrine.noTractor);
  // Slice 2: a support hull closes only to its class stop range, holding the
  // phaser edge instead of drifting into the swarm's point-blank.
  const stop = Math.max(doctrine.standoff, edge ?? 0);
  if (shot) return shot;
  if (!canNavigate(game, actor)) return { type: 'pass' };
  // Stream 4: if the target is concealed inside a nebula, flush directly into
  // the nebula (ignoring standoff/classEdge) so battles never stall in fog.
  if (hiddenByNebula) return closeOnTarget(game, actor, target, 2);
  if (range > stop) return stepToward(actor, target, stop, game);
  return { type: 'pass' };
};

/**
 * Opportunistic prize-taking (round 17 + Stream 4, Reimagined): with no shot
 * available this stardate — OR for a Carrier with crew to spare (which carries
 * 4 transporters and 240 crew specifically to seize prizes rather than poke with
 * 2 phaser banks) — boards the nearest vacant hull inside transporter reach.
 * Deterministic (nearest, ties by id) and consumes no RNG.
 */
const prizeOpportunity = (game, actor) => {
  if (!game.reimagined || isVendetta(game, actor)) return null;
  if (systemUnits(actor, 'transporter') <= 0 || actor.crew <= 1) return null;
  const reach = sensorRange(game, actor, 'transporter');
  if (reach <= 0) return null;
  const hull = game.ships
    .filter((ship) => ship.status === 'vacant' && ship.className !== 'Starbase' && distance(actor, ship) <= reach)
    .sort((a, b) => distance(actor, a) - distance(actor, b) || a.id.localeCompare(b.id))[0];
  if (!hull) return null;
  // Tactical Carrier AI (Stream 4): Carriers prioritize seizing a vacant hull in
  // transporter reach over firing weak 2-bank phaser pokes.
  if (actor.className === 'Carrier' && actor.crew > PRIZE.aiParty) {
    return { type: 'board', targetId: hull.id };
  }
  const jammed = ionStormZone(game, actor) === 'core';
  const phaserRange = weaponRange(game, actor, 'phasers');
  const shotAvailable = !jammed && stanceOf(game, actor) !== 'silent' && enemiesOf(game, actor).some((enemy) => !nebulaHides(game, actor, enemy)
    && ((systemUnits(actor, 'phasers') > 0 && distance(actor, enemy) <= phaserRange)
      || (systemUnits(actor, 'photons') > 0 && distance(actor, enemy) <= RANGES.photons)));
  if (shotAvailable) return null;
  return { type: 'board', targetId: hull.id };
};

/**
 * The carrier's bay (round 20, Reimagined): a carrier with its complement still
 * aboard launches it the moment an enemy closes inside `DRONE.launchRange` — one
 * deterministic trigger shared by the opportunistic branch and the `launch`
 * standing order, consuming no RNG and firing at most once per war, since the
 * launch itself marks the bay empty.
 */
const launchOpportunity = (game, actor) => {
  if (!canLaunchDrones(game, actor)) return null;
  const closing = enemiesOf(game, actor).some((enemy) => distance(actor, enemy) <= DRONE.launchRange);
  return closing ? { type: 'launch' } : null;
};

/**
 * A drone's escort station: its own bearing around the carrier at
 * `DRONE.escortDistance`, so the wing spreads out instead of stacking on one
 * point (and colliding with itself). Deterministic off the drone's launch index.
 */
const escortPost = (game, carrier, actor) => {
  const grid = game.gridSize ?? GRID_SIZE;
  const angle = ((actor.droneIndex ?? 1) - 1) * (2 * Math.PI / Math.max(1, DRONE.baySize));
  return {
    x: Math.max(0, Math.min(grid, Math.round(carrier.x + Math.cos(angle) * DRONE.escortDistance))),
    y: Math.max(0, Math.min(grid, Math.round(carrier.y + Math.sin(angle) * DRONE.escortDistance))),
  };
};

/**
 * How a drone fights (round 20 — Matt's pick: escort, then fight on alone).
 * While its carrier lives under the same colors the complement screens it:
 * anything closing inside `DRONE.escortRange` of the carrier is intercepted,
 * anything already inside the drone's own guns is shot at, and otherwise the
 * wing rides at its posts. A carrier destroyed or lost leaves the drones
 * independent hunters on the nearest enemy until they are shot down — they
 * never idle, never strike colors (no crew to take to the pods), and never
 * hold their faction in the war (`evaluateOutcome` does not count them, and
 * `darkenOrphanDrones` ends them with it). Drones skip the doctrine stack
 * entirely: no flush, no retreat, no last stand — nobody aboard to mind its
 * own skin. Deterministic: nearest targets, ties by id, no RNG draws.
 */
const droneAction = (game, actor) => {
  const enemies = enemiesOf(game, actor);
  if (enemies.length === 0) return { type: 'pass' };
  const carrier = getShip(game, actor.droneOf);
  const wingOrder = droneModeOf(game, actor);

  // Stream 4: Drone Wing Commands (`'harass'` / `'scout'` / `'screen'`).
  if (wingOrder.mode === 'harass') {
    const named = wingOrder.targetId ? getShip(game, wingOrder.targetId) : null;
    const quarry = named && isActive(named) && named.faction !== actor.faction && !isNeutral(named)
      ? named
      : nearestTo(carrier && isActive(carrier) ? carrier : actor, enemies)?.ship;
    if (quarry) return shootOrChase(game, actor, quarry, DRONE.standoff);
  }

  if (wingOrder.mode === 'scout') {
    const nebulae = (game.terrain ?? []).filter((feature) => feature.type === 'nebula')
      .sort((a, b) => distance(actor, a) - distance(actor, b) || a.id.localeCompare(b.id));
    const idx = Math.max(0, (actor.droneIndex ?? 1) - 1);
    const scoutPoint = nebulae.length > 0
      ? nebulae[idx % nebulae.length]
      : {
        x: enemies.reduce((sum, e) => sum + e.x, 0) / enemies.length,
        y: enemies.reduce((sum, e) => sum + e.y, 0) / enemies.length,
      };
    const nearby = nearestTo(actor, enemies);
    if (canNavigate(game, actor)) {
      if (nearby && nearby.range < DRONE.scoutStandoff && !insideFeature(game, actor, 'nebula')) {
        return stepAway(actor, nearby.ship, game);
      }
      if (distance(actor, scoutPoint) > FLEET_ORDER_TUNING.screenTolerance) {
        return stepToward(actor, scoutPoint, Math.min(2, (scoutPoint.radius ?? 6) * 0.3), game);
      }
    }
    const firing = nearby ? engage(game, actor, nearby.ship, nearby.range) : null;
    return firing || { type: 'pass' };
  }

  if (carrier && isActive(carrier) && carrier.faction === actor.faction) {
    const menace = nearestTo(carrier, enemies);
    if (menace && menace.range <= DRONE.escortRange) {
      return shootOrChase(game, actor, menace.ship, DRONE.standoff);
    }
    // Nothing menacing the carrier: shoot at whatever is already in the guns,
    // else hold the post.
    const nearby = nearestTo(actor, enemies);
    const firing = nearby ? engage(game, actor, nearby.ship, nearby.range) : null;
    if (firing) return firing;
    const post = escortPost(game, carrier, actor);
    if (distance(actor, post) <= FLEET_ORDER_TUNING.screenTolerance || !canNavigate(game, actor)) return { type: 'pass' };
    return stepToward(actor, post, 0, game);
  }
  const target = nearestTo(actor, enemies);
  return shootOrChase(game, actor, target.ship, DRONE.standoff);
};

/**
 * How a neutral merchant behaves (round 24): it is a civilian passing through a
 * war zone, not a combatant — no orders, no doctrine, no last stand. It runs
 * from the nearest warship inside `ENCOUNTERS.fleeRange`, drifts when the field
 * is quiet, sits still in a tractor lock (caught), and jumps out of the war
 * entirely once its visit passes `ENCOUNTERS.neutralLifetime` stardates — the
 * bounded visit is what keeps a fleeing merchant from resetting the stalemate
 * net forever. Deterministic: nearest warship, ties by id, no RNG draws.
 */
const merchantAction = (game, actor) => {
  const born = actor.encounter?.turn ?? game.turn;
  if (game.turn - born >= ENCOUNTERS.neutralLifetime) return { type: 'depart' };
  if (isTractorHeld(game, actor)) return { type: 'pass' };
  if (!canNavigate(game, actor)) return { type: 'pass' };
  const menace = nearestTo(actor, game.ships.filter((ship) => isActive(ship) && ship.id !== actor.id && !isNeutral(ship)));
  if (menace && menace.range <= ENCOUNTERS.fleeRange) return stepAway(actor, menace.ship, game);
  return { type: 'pass' };
};

const operationAction = (game, actor) => {
  // Only direct sightings enter combat helpers. Radio memories can direct a
  // search, but never give a shot at an unseen hull's updated coordinates.
  const local = { ...game, ships: game.ships.filter((ship) => ship.faction === actor.faction || operationVisible(game, actor, ship)) };
  const recovery = actor.faction === 'Federation' ? recoverDecision(game, actor.id) ?? recoveredPrizeDecision(game, actor.id) : null;
  if (recovery) {
    if (recovery.phase === 'blocked' && recovery.action.type === 'pass') {
      const threat = nearestTo(actor, enemiesOf(local, actor));
      return (threat && engage(local, actor, threat.ship, threat.range, true)) || recovery.action;
    }
    return recovery.action;
  }
  const rescue = actor.faction === 'Federation' ? rescueDecision(game, actor.id) : null;
  if (rescue) {
    if (rescue.phase === 'blocked') {
      const threat = nearestTo(actor, enemiesOf(local, actor));
      return (threat && engage(local, actor, threat.ship, threat.range, true)) || rescue.action;
    }
    return rescue.action;
  }
  const order = orderFor(game, actor.id);
  if (order && order.type !== 'focus' && !['rescue', 'recover'].includes(order.type)) {
    const ordered = orderedAction(local, actor, order);
    if (ordered) return ordered;
  }
  const target = nearestTo(actor, enemiesOf(local, actor));
  if (target) {
    const shot = engage(local, actor, target.ship, target.range, true);
    if (shot) return shot;
  }
  // Friendly captains defend their station until given an existing fleet order.
  if (actor.faction === 'Federation' || !canNavigate(game, actor)) return { type: 'pass' };
  const assignment = game.operation.assignments[actor.id];
  if (!assignment) return { type: 'pass' };
  if (target && distance(target.ship, assignment.home) <= assignment.radius) return stepToward(actor, target.ship, 24, game);
  const memories = Object.values(game.operation.contacts[actor.id] ?? {})
    .filter((sight) => game.operation.elapsed - sight.seenAt <= 2 && distance(sight, assignment.home) <= assignment.radius)
    .sort((a, b) => b.seenAt - a.seenAt || distance(actor, a) - distance(actor, b));
  if (memories.length && distance(actor, memories[0]) > 5) return stepToward(actor, memories[0], 5, game);
  return stepToward(actor, assignment.points[Math.floor(game.operation.elapsed / 2) % assignment.points.length], 2, game);
};

const chooseAiActionInner = (game, shipId) => {
  const actor = getShip(game, shipId);
  if (!isActive(actor)) return { type: 'pass' };
  if (isOperation(game)) return operationAction(game, actor);

  // A neutral merchant answers to nobody (round 24): it flees, drifts, or jumps
  // out, and takes neither orders nor doctrine.
  if (isNeutral(actor)) return merchantAction(game, actor);

  // Standing orders only exist in a Reimagined war; a classic war never sees one,
  // so the pursuit below stays exactly the original autopilot.
  const order = orderFor(game, shipId);
  if (order && order.type !== 'focus') {
    const ordered = orderedAction(game, actor, order);
    if (ordered) return ordered;
  }

  // Drones are semi-independent (round 20, Reimagined only): unordered, they fly
  // their own escort-then-hunt branch and skip doctrine entirely — there is no
  // crew aboard to flush shields, retreat, or make a last stand.
  if (isDrone(actor)) return droneAction(game, actor);

  // A carrier looses its bay when the enemy closes (round 20) — the same
  // trigger the `launch` order reads, and like boarding it consumes no rolls.
  const launch = launchOpportunity(game, actor);
  if (launch) return launch;

  // Prize-taking outranks doctrine but not orders: a captain with nothing to
  // shoot at grabs a derelict in reach (round 17, Reimagined only).
  const board = prizeOpportunity(game, actor);
  if (board) return board;

  if (game.reimagined) {
    const doctrine = doctrineAction(game, actor);
    if (doctrine) return doctrine;
  }

  const target = pickTarget(game, actor);
  if (!target) return { type: 'pass' };
  const shot = engage(game, actor, target.ship, target.range);
  if (shot) return shot;
  if (canNavigate(game, actor)) {
    // Sitting on the target: hold position so the collision resolves.
    if (target.range < 1) return { type: 'move', dx: 0, dy: 0 };
    // Ruthless pursuit, clumsy navigation: seeded overshoot and drift so fleets
    // converge imperfectly and sometimes collide.
    const rng = createRng(`${game.seed}:${shipId}:${game.randomStep ?? 0}`);
    const deltaX = target.ship.x - actor.x;
    const deltaY = target.ship.y - actor.y;
    const capacity = movementCapacity(game, actor);
    const magnitude = Math.min(capacity, Math.max(1, target.range - AI_PURSUIT.standoff) * (AI_PURSUIT.speedBase + rng.next() * AI_PURSUIT.speedJitter));
    const angle = Math.atan2(deltaY, deltaX) + (rng.next() - 0.5) * AI_PURSUIT.headingDrift;
    return {
      type: 'move',
      dx: Math.round(Math.cos(angle) * magnitude),
      dy: Math.round(Math.sin(angle) * magnitude),
    };
  }
  return { type: 'pass' };
};

/**
 * Reimagined arrival avoidance (play-test retune, 2026-09-25; generalized
 * round 35, 2026-09-29): autopilot moves converge on integer points — a drone
 * wing intercepting one threat, escorts re-posting around a moving carrier, a
 * fleet concentrating on a shared target, a clumsy pursuit holding position on
 * top of its quarry — and two hulls that end a stardate within a unit of each
 * other collide and die regardless of alliance. Originally drone-only (44% of
 * collisions at the 240 field were drones); round 35's attribution over 250
 * wars at the 320 field found drones down to 3% and the mechanism now fleet
 * seamanship — 57% both-movers plotting overlapping endpoints, 21% a mover
 * dying on a sitting hull — so every autopilot mover deconflicts its arrival,
 * nudging to the nearest free integer point inside its engine capacity. The
 * designed rams are untouched — tractor slams, hyperspace landings, the
 * sit-and-ram zero move, and the player's own maneuvers still collide, and a
 * classic war never reads this.
 */
export const avoidStackedArrival = (game, actor, dx, dy) => {
  if (!game.reimagined || !actor) return { dx, dy };
  // Mode-symmetric on purpose: the boundary-equivalence scaffold pins the
  // real-time and turn-based rules layers to identical ships at every
  // boundary, so a captain's rule cannot exist in one presentation only.
  // The continuum therefore re-baselines with the turn-based war (recorded
  // in CALIBRATION, round 35); its sweep separation already mirrors the
  // turn-based post-collision separation.
  // A zero move on top of a quarry is the autopilot's deliberate sit-and-ram —
  // clumsy attrition that thins firing clusters; avoiding it lets clusters
  // stay dense enough for last-stand massacres (measured 19.2% 4+-hull blasts).
  if (dx === 0 && dy === 0) return { dx, dy };
  // Engagement-shape slice 2: the deconfliction floor is formation spacing,
  // not the collision unit — a wing arrives as a formation, not a packing
  // ring. Drones and garrison hulls keep the round-35 one-unit floor instead:
  // a wing escorts at DRONE.escortDistance, inside spacing, and the node ring
  // IS a garrison's formation — spacing would shove it out of its own node.
  // (Drones keep arrival avoidance entirely; dropping it in an early slice-2
  // cut measured as the round-27c drone collision share returning.) Tractor-
  // linked hulls are exempt outright: a tow is one maneuvering pair.
  if (maintainedTowPair(game, actor.id)) return { dx, dy };
  const tight = isDrone(actor) || Boolean(strategyStation(game, actor));
  const floor = tight ? 1 : FORMATION.allySpacing;
  const grid = game.gridSize ?? GRID_SIZE;
  const arrival = { x: actor.x + dx, y: actor.y + dy };
  // Round 35: deconflict against ALLIES only. 27c measured and rejected full
  // arrival avoidance (collisions 1.3/war but the Federation snowballed to
  // 44.8% — the accidental rams had been thinning firing clusters, and round
  // 35's own full-avoidance run reproduced both numbers exactly). Ramming an
  // ENEMY is combat, not ineptitude: it is the cluster-thinning that keeps the
  // aggressive doctrines in check. What reads as inept captains is a wing
  // ramming its own wingmate on the way to a shared target — so allies
  // deconflict their arrivals, and cross-alliance rams stay in the game.
  const stacked = (point) => game.ships
    .some((other) => {
      if (other.id === actor.id || other.faction !== actor.faction || !isActive(other)) return false;
      // At the formation floor, drones, starbases, and towed wingmates are not
      // formation references; at the one-unit floor every ally counts.
      if (floor === FORMATION.allySpacing && (isDrone(other) || isImmovable(other) || isTractorHeld(game, other))) return false;
      return distance(point, other) < floor;
    });
  // Slice 2 changed that calculus: paired wings interleave with the enemy, and
  // the measured endpoint overlaps quadrupled (2.43 -> 10.8 hulls/war) back to
  // the volume Matt called inept in round 34. The cluster-thinning valve 27c
  // protected is gone by other means now — formations, pairs, and objectives
  // keep clusters loose — so a mover also avoids ending a stardate on top of a
  // hostile hull when a clean landing exists inside its burn. When the melee
  // leaves no clean point, the overlap still stands: combat, not seamanship.
  const onEnemy = (point) => game.ships
    .some((other) => other.id !== actor.id && other.faction !== actor.faction && isActive(other) && distance(point, other) < 1);
  // Stream 4: soft preference against ending a burn inside `asteroids` or
  // `ion-storm` cores when a clean adjacent landing exists. Operations keep
  // their deterministic terrain routing untouched.
  const avoidHazard = !isOperation(game);
  const inHazard = (point) => avoidHazard && (insideFeature(game, point, 'asteroids') || ionStormZone(game, point) === 'core');
  if (!stacked(arrival) && !onEnemy(arrival) && !inHazard(arrival)) return { dx, dy };
  const capacity = movementCapacity(game, actor);
  const touches = (point) => game.ships
    .some((other) => other.id !== actor.id && isActive(other) && distance(point, other) < 1);
  const scan = (allowEnemyTouch, allowHazard = true) => {
    const hazardOnly = !allowHazard && !stacked(arrival) && !onEnemy(arrival);
    for (let radius = 1; radius <= Math.max(3, Math.ceil(floor)); radius += 1) {
      for (let angle = 0; angle < 8; angle += 1) {
        const candidate = {
          x: arrival.x + Math.round(Math.cos((angle * Math.PI) / 4) * radius),
          y: arrival.y + Math.round(Math.sin((angle * Math.PI) / 4) * radius),
        };
        const step = { dx: candidate.x - actor.x, dy: candidate.y - actor.y };
        if (candidate.x < 0 || candidate.y < 0 || candidate.x > grid || candidate.y > grid) continue;
        if (Math.hypot(step.dx, step.dy) > capacity) continue;
        if (hazardOnly && ((step.dx === 0 && step.dy === 0) || step.dx * dx + step.dy * dy <= 0)) continue;
        if (stacked(candidate)) continue;
        if (!allowEnemyTouch && touches(candidate)) continue;
        if (!allowHazard && inHazard(candidate)) continue;
        return step;
      }
    }
    return null;
  };
  // Prefer a clean non-hazard landing that stacks on nobody; fall back to
  // hazard-tolerant clean landing when deconflicting ships, else keep original.
  return scan(false, false) ?? (stacked(arrival) || onEnemy(arrival) ? (scan(false, true) ?? scan(true, true) ?? { dx, dy }) : { dx, dy });
};

export const chooseAiAction = (game, shipId) => {
  const action = chooseAiActionInner(game, shipId);
  if (action?.type !== 'move' && action?.type !== 'maneuver-volley') {
    noteFieldDecision(game, shipId, action, { source: shipId === game.playerShipId ? 'auto-conn' : 'fleet-ai' });
    return action;
  }
  const adjusted = avoidStackedArrival(game, getShip(game, shipId), action.dx, action.dy);
  const changed = adjusted.dx !== action.dx || adjusted.dy !== action.dy;
  const chosen = changed ? { ...action, ...adjusted } : action;
  noteFieldDecision(game, shipId, chosen, { source: shipId === game.playerShipId ? 'auto-conn' : 'fleet-ai', requested: action, avoidance: changed ? 'arrival-adjusted' : 'arrival-unchanged' });
  return chosen;
};
