import { GRID_SIZE } from './constants.js';
import { emitBattleRecord } from './battle-records.js';
import { distance, getShip, isActive, isDrone, isImmovable, isTractorHeld, maintainedTowLinks, maintainedTowPair, movementCapacity, nebulaHides, powerEffect, sensorRange, systemUnits, weaponRange } from './state.js';

export const maintainedTowStartReason = (game, actor, target, { slingshot = false } = {}) => {
  if (!game.reimagined) return 'Maintained towing is only available in Reimagined.';
  if (maintainedTowLinks(game).some((link) => link.tugId === actor?.id)) return 'Release the current maintained tow first.';
  if (maintainedTowLinks(game).some((link) => [link.tugId, link.targetId].some((id) => id === actor?.id || id === target?.id))) return 'A linked ship is already committed to another maintained tow.';
  if (!isActive(actor) || actor.crew <= 0 || isImmovable(actor) || isDrone(actor)) return 'An active crewed mobile tug is required.';
  if (!isActive(target) || target.id === actor.id || target.faction !== actor.faction || target.crew <= 0 || isImmovable(target) || isDrone(target)) return 'Maintain tow requires an active, crewed friendly ship that the beam can move.';
  if (isTractorHeld(game, actor) || (isTractorHeld(game, target) && target.tractorBy !== actor.id)) return 'Another tractor lock prevents establishing this tow.';
  if (systemUnits(actor, 'tractor') <= 0 || powerEffect(game, actor, 'tractor') <= 0) return 'Working, powered tractor hardware is required.';
  if (systemUnits(actor, 'engines') <= 0 || powerEffect(game, actor, 'engines') <= 0) return 'Working, powered engines are required to establish a tow.';
  if (slingshot && (systemUnits(target, 'engines') <= 0 || powerEffect(game, target, 'engines') <= 0)) return 'Tractor slingshot requires working, powered engines on the towed friendly ship.';
  if (distance(actor, target) > weaponRange(game, actor, 'tractor')) return 'The friendly ship is outside tractor range.';
  if (distance(actor, target) < 5) return 'Move at least 5 units clear of the friendly hull before establishing a tow.';
  return null;
};

export const establishMaintainedTow = (game, actor, target, { delegated = false, slingshot = false } = {}) => {
  const error = maintainedTowStartReason(game, actor, target, { slingshot });
  if (error) return { game, error };
  const inOp = game.operation?.id === 'rescue-at-the-belt';
  if (delegated) {
    if (game.realtime || actor.id === game.playerShipId
      || game.orders?.[actor.id]?.type !== 'rescue' || game.orders[actor.id].targetId !== target.id) {
      return { game, error: inOp ? 'A delivered prototype Rescue order must own this tow.' : 'A delivered Rescue order must own this tow.' };
    }
  }
  const link = {
    tugId: actor.id,
    targetId: target.id,
    offsetX: target.x - actor.x,
    offsetY: target.y - actor.y,
    ...(slingshot ? { slingshot: true } : {}),
  };
  const next = { ...game,
    ...(delegated
      ? (inOp
        ? { operation: { ...game.operation, tows: { ...game.operation.tows, [actor.id]: link } } }
        : { fleetTows: { ...(game.fleetTows ?? {}), [actor.id]: link } })
      : { maintainedTow: link, towNotice: null, ...(game.realtime ? { autoConn: false } : {}) }),
    ships: game.ships.map((s) => s.id === target.id ? { ...s, tractorBy: actor.id, tow: null, dest: null }
      : s.id === actor.id && game.realtime ? { ...s, dest: null } : s) };
  return { game: emitBattleRecord(next, { kind: 'maintained-tow-started', actor, target,
    payload: { cause: slingshot
      ? 'Tractor slingshot tow established. Move normally to sling both ships together; Release tow detaches it.'
      : 'Maintained tow established. Move normally to carry the passenger; Release tow detaches it.' } }) };
};

const segmentDistance = (point, from, to) => {
  const dx = to.x - from.x, dy = to.y - from.y, length = dx * dx + dy * dy;
  const along = length ? Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / length)) : 0;
  return Math.hypot(point.x - from.x - along * dx, point.y - from.y - along * dy);
};

/** Identical formation translation for both hulls. Only visible obstacles can
 * refuse a course; unknown contacts remain subject to normal collision rules. */
export const maintainedTowMove = (game, dx, dy, { course = false, tugId = game.playerShipId } = {}) => {
  const pair = maintainedTowPair(game, tugId);
  if (!pair) return null;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return { error: 'Enter numeric displacement coordinates.' };
  const { tug, target } = pair;
  const speed = movementCapacity(game, tug);
  const tugEnd = { x: tug.x + dx, y: tug.y + dy }, targetEnd = { x: target.x + dx, y: target.y + dy };
  const grid = game.gridSize ?? GRID_SIZE;
  let error;
  if (speed <= 0) error = 'The tug has no engine movement available. Restore engine power or release the tow.';
  else if (!course && Math.hypot(dx, dy) > speed + 1e-7) error = `Maintained tow exceeds its ${Number(speed.toFixed(1))}-unit movement limit.`;
  else if ([tugEnd, targetEnd].some((point) => point.x < 0 || point.y < 0 || point.x > grid || point.y > grid)) error = 'That maneuver would take one of the linked ships outside the map.';
  else {
    const obstacle = game.ships.find((ship) => ship.id !== tug.id && ship.id !== target.id && isActive(ship)
      && distance(tug, ship) <= sensorRange(game, tug, 'mapper') && !nebulaHides(game, tug, ship)
      && (segmentDistance(ship, tug, tugEnd) < 1 || segmentDistance(ship, target, targetEnd) < 1));
    if (obstacle) error = `Tow maneuver blocked by ${obstacle.name}. Choose a clear waypoint or release the tow.`;
  }
  const rocks = (game.terrain ?? []).some((feature) => feature.type === 'asteroids' && [tugEnd, targetEnd].some((point) => distance(point, feature) <= feature.radius));
  return { ...pair, tugEnd, targetEnd, speed, error, rocks };
};

export const endMaintainedTow = (game, message, tugId = game.maintainedTow?.tugId) => {
  const opDelegated = game.operation?.tows?.[tugId];
  const fleetDelegated = !opDelegated && game.fleetTows?.[tugId];
  const delegated = opDelegated || fleetDelegated || null;
  const link = delegated || (game.maintainedTow?.tugId === tugId ? game.maintainedTow : null);
  if (!game.reimagined || !link) return game;
  const tug = getShip(game, link.tugId) ?? game.operation?.extracted?.find((ship) => ship.id === link.tugId);
  const { maintainedTow, ...rest } = game;
  let base;
  if (opDelegated) {
    const tows = { ...game.operation?.tows };
    delete tows[tugId];
    base = { ...game, operation: { ...game.operation, tows } };
  } else if (fleetDelegated) {
    const fleetTows = { ...game.fleetTows };
    delete fleetTows[tugId];
    const { fleetTows: _drop, ...withoutFleetTows } = game;
    base = Object.keys(fleetTows).length ? { ...withoutFleetTows, fleetTows } : withoutFleetTows;
  } else {
    base = rest;
  }
  const next = { ...base, ...(delegated ? {} : { towNotice: message }), ships: game.ships.map((ship) => ship.id === link.targetId && ship.tractorBy === link.tugId
    ? { ...ship, tractorBy: null, tow: null, dest: null,
      ...(ship.encounter?.type === 'distress' ? { encounter: { ...ship.encounter, turn: game.turn } } : {}) }
    : ship.id === link.tugId && game.realtime ? { ...ship, dest: null } : ship) };
  return emitBattleRecord(next, { kind: 'maintained-tow-ended', actor: tug, target: tug, payload: { cause: message } });
};

export const reconcileMaintainedTow = (game) => {
  for (const link of maintainedTowLinks(game)) {
    if (maintainedTowPair(game, link.tugId)) continue;
    const tug = getShip(game, link.tugId), target = getShip(game, link.targetId);
    const delegated = game.operation?.tows?.[link.tugId] || game.fleetTows?.[link.tugId];
    const delivered = game.operation?.extracted?.some((ship) => ship.id === link.targetId);
    const tugEvacuated = game.operation?.extracted?.find((ship) => ship.id === link.tugId);
    const reason = delivered ? tugEvacuated ? 'Maintained tow complete: both ships evacuated together.' : 'Maintained tow complete: the passenger has evacuated.'
      : game.operation?.tows?.[link.tugId] && game.operation.result ? 'Rescue tow released: the operation has ended.'
      : tugEvacuated ? `Maintained tow released: ${tugEvacuated.name} evacuated through the beacon.`
      : !isActive(tug) || !isActive(target) ? 'Maintained tow ended: a linked ship is no longer active.'
        : delegated && (tug.id === game.playerShipId || game.orders?.[tug.id]?.type !== 'rescue') ? 'Rescue tow released after cancellation or command transfer.'
        : !delegated && tug.id !== game.playerShipId ? 'Maintained tow released after command transfer.'
          : tug.faction !== target.faction ? 'Maintained tow ended: a linked ship changed allegiance.'
            : systemUnits(tug, 'tractor') <= 0 || powerEffect(game, tug, 'tractor') <= 0 ? 'Maintained tow broken: tractor hardware or power is unavailable.'
              : 'Maintained tow broken: the tractor link or formation was disrupted.';
    game = endMaintainedTow(game, reason, link.tugId);
  }
  return game;
};
