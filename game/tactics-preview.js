/**
 * Pure, read-only pre-fire tactical odds projection.
 *
 * Projects hit probability with its exact modifier breakdown, weapon damage band
 * after reactor weapons power and Precision Fire settings, projected struck shield
 * arc, and valid Precision Fire called-system targets.
 *
 * Guarantees:
 * - Zero RNG consumption and zero state mutation.
 * - Zero imports from `ui/`.
 * - Strict epistemic honesty via `snapshotKnowledge` (and `operationVisible` in
 *   operations): unseen targets reveal no distance, odds, cover, stance, arc, or
 *   subsystems; visible unscanned enemies reveal only publicly observable map facts
 *   (distance, stance, facing/struck arc, and nominal class systems) and never leak
 *   live shield arc pools or damaged subsystem counts.
 */
import {
  MANEUVER,
  MISS_CHANCE,
  RANGES,
  REIMAGINED_WEAPON_DAMAGE_SCALE,
  SPREAD,
  STANCE,
  SURGICAL_DAMAGE_FACTOR,
  TERRAIN,
  VENDETTA,
  WEAPONS,
} from './constants.js';
import {
  arcCapacities,
  arcsOf,
  distance,
  getShip,
  ionStormZone,
  isActive,
  powerEffect,
  segmentCrossesFeature,
  stanceOf,
  struckArc,
  systemUnits,
  templateSystems,
  vendettaGrudge,
  volleyMissChance,
} from './state.js';
import { actionAvailability } from './actions.js';
import { snapshotKnowledge } from './battle-records.js';
import { isOperation, operationVisible } from './operations.js';

export const PREVIEW_WEAPONS = Object.freeze(['phasers', 'photons', 'spread', 'ion']);
const PREVIEW_WEAPON_SET = new Set(PREVIEW_WEAPONS);

const targetObservation = (game, actor, target, weapon, targetKnown) => {
  if (!game || !target || target.status === 'destroyed' || targetKnown === false) {
    return { visible: false, internalsKnown: false };
  }
  const knowledge = snapshotKnowledge(game, { actor, target, kind: weapon });
  const seen = knowledge.target;
  if (!seen) return { visible: false, internalsKnown: false };
  const visible = Boolean(
    (knowledge.spectator || seen.visible)
    && (!isOperation(game) || knowledge.spectator || !actor || target.faction === actor.faction || operationVisible(game, actor, target)),
  );
  if (!visible) return { visible: false, internalsKnown: false };
  const internalsKnown = Boolean(
    knowledge.spectator
    || seen.own
    || seen.friendly
    || seen.scanned,
  );
  return { visible, internalsKnown };
};

/**
 * Valid subsystem names a Precision Fire phaser volley may call on `targetId`.
 * Returns an empty list outside Precision Fire, for non-hostile/inactive targets,
 * or whenever the target is not currently observable. Live unit counts and disabled
 * flags are populated only when target internals are known (scanned, friendly,
 * radio-linked, or spectator); otherwise they remain null to avoid leaking hidden
 * battle damage.
 */
export const calledSystemTargets = (game, targetId, { targetKnown = true } = {}) => {
  if (!game?.precision || !targetId) return [];
  const actor = getShip(game, game.playerShipId);
  const target = getShip(game, targetId);
  if (!actor || !target || !isActive(target) || target.faction === actor.faction) return [];
  const { visible, internalsKnown } = targetObservation(game, actor, target, 'phasers', targetKnown);
  if (!visible) return [];
  const nominal = templateSystems(target);
  const out = [];
  for (const [name, installed] of Object.entries(nominal)) {
    if (!(installed > 0)) continue;
    if (internalsKnown) {
      const units = systemUnits(target, name);
      out.push({ name, installed, units, disabled: units <= 0 });
    } else {
      out.push({ name, installed, units: null, disabled: null });
    }
  }
  return out;
};

/**
 * Exact hit-probability and miss-chance modifier breakdown matching `volleyMissChance`.
 */
const missBreakdown = (game, actor, target) => {
  const shooterStance = stanceOf(game, actor);
  const targetStance = stanceOf(game, target);
  const maneuvering = Boolean(actor.maneuvered);
  const shooterStanceDelta = maneuvering && shooterStance === 'firing' ? 0 : (STANCE.selfMiss[shooterStance] ?? 0);
  const targetStanceDelta = STANCE.incomingMiss[targetStance] ?? 0;
  const stance = shooterStanceDelta + targetStanceDelta;
  const asteroidCover = segmentCrossesFeature(game, actor, target, 'asteroids') ? TERRAIN.asteroidCoverMiss : 0;
  const ionRing = ionStormZone(game, actor) === 'ring' ? TERRAIN.ionStormRingMiss : 0;
  const compositeMove = maneuvering && shooterStance !== 'evasive' ? MANEUVER.compositeMiss : 0;
  const rawMiss = MISS_CHANCE + stance + asteroidCover + ionRing + compositeMove;
  const missChance = volleyMissChance(game, actor, target);
  const hitChance = 1 - missChance;
  return {
    hitChance,
    missChance,
    modifiers: {
      base: MISS_CHANCE,
      stance,
      shooterStance: {
        stance: shooterStance,
        delta: shooterStanceDelta,
        suppressedByMove: maneuvering && shooterStance === 'firing',
      },
      targetStance: {
        stance: targetStance,
        delta: targetStanceDelta,
      },
      asteroidCover,
      ionRing,
      compositeMove,
      rawMiss,
      clamped: rawMiss !== missChance,
    },
  };
};

/**
 * Exact weapon damage band matching `weaponDamage` and Precision Fire scaling.
 * Derived strictly from the shooter's own hardware and settings (never reads
 * hidden target state). Returns null when the weapon is disabled or invalid.
 */
const weaponDamageBand = (game, actor, target, weapon, { powerPercent, validFocus, targetVisible }) => {
  const spec = WEAPONS[weapon];
  if (!spec || !actor || systemUnits(actor, weapon) <= 0) return null;
  const weaponsPower = powerEffect(game, actor, 'weapons');
  const durabilityScale = game.reimagined ? REIMAGINED_WEAPON_DAMAGE_SCALE : 1;
  const grudge = targetVisible && target ? vendettaGrudge(game, actor, target) : 0;
  const nominal = (spec.base + systemUnits(actor, weapon) * spec.perUnit)
    * (1 + grudge * VENDETTA.damagePerStep)
    * weaponsPower
    * durabilityScale;
  const rawMin = Math.max(1, Math.round(nominal * (1 - spec.spread)));
  const rawMax = Math.max(1, Math.round(nominal * (1 + spec.spread)));
  const surgical = Boolean(validFocus);
  const precisionScale = weapon === 'phasers' && game.precision
    ? (powerPercent / 100) * (surgical ? SURGICAL_DAMAGE_FACTOR : 1)
    : 1;
  const min = Math.round(rawMin * precisionScale);
  const max = Math.round(rawMax * precisionScale);
  return {
    min,
    max,
    nominal: Math.round(nominal * precisionScale * 10) / 10,
    weaponsPower,
    powerPercent: weapon === 'phasers' && game.precision ? powerPercent : 100,
    surgical,
    focus: validFocus,
    nonLethal: weapon === 'ion',
    splashRadius: weapon === 'spread' ? SPREAD.splashRadius : null,
  };
};

/**
 * Pure pre-fire tactical odds projection for a player weapon command.
 *
 * @param {object} game - Authoritative game state (never mutated).
 * @param {object} [options]
 * @param {'phasers'|'photons'|'spread'|'ion'} options.weapon - Weapon command to project.
 * @param {string|null} [options.targetId] - Target ship id, if selected.
 * @param {number} [options.power=100] - Precision Fire phaser power dial (0..100).
 * @param {string|null} [options.focus=null] - Precision Fire called subsystem name.
 * @param {boolean} [options.targetKnown=true] - Set false when the caller knows the
 *   target's live position is unknown (suppresses all target-derived fields).
 */
export const tacticsPreview = (game, { weapon, targetId = null, power = 100, focus = null, targetKnown = true } = {}) => {
  const validWeapon = PREVIEW_WEAPON_SET.has(weapon) ? weapon : null;
  const actor = game ? getShip(game, game.playerShipId) : null;
  const target = game && targetId ? getShip(game, targetId) : null;
  const { visible, internalsKnown } = validWeapon
    ? targetObservation(game, actor, target, validWeapon, targetKnown)
    : { visible: false, internalsKnown: false };

  const availability = validWeapon && game
    ? actionAvailability(game, { type: validWeapon, ...(targetId ? { targetId } : {}) }, { targetKnown: visible })
    : { available: false, reasonCode: 'command-required', reason: 'Choose a valid weapon command.', requiresTarget: false };

  const range = validWeapon ? (RANGES[validWeapon] ?? null) : null;
  const reach = visible && actor && target ? distance(actor, target) : null;
  const inRange = Boolean(visible && reach !== null && range !== null && reach <= range);

  const powerPercent = game?.precision && validWeapon === 'phasers' && Number.isFinite(Number(power))
    ? Math.max(0, Math.min(100, Number(power)))
    : 100;

  const calledSystems = validWeapon === 'phasers' && visible && target
    ? calledSystemTargets(game, target.id, { targetKnown: visible })
    : [];

  let validFocus = null;
  if (game?.precision && validWeapon === 'phasers' && typeof focus === 'string' && focus.length > 0) {
    if (visible && target) {
      validFocus = calledSystems.some((entry) => entry.name === focus) ? focus : null;
    } else if (!targetId) {
      // No target selected yet: honor the player's surgical dial for own-hardware damage preview.
      validFocus = focus;
    }
  }

  const damage = validWeapon && game && actor
    ? weaponDamageBand(game, actor, target, validWeapon, { powerPercent, validFocus, targetVisible: visible })
    : null;

  const odds = visible && actor && target && validWeapon ? missBreakdown(game, actor, target) : null;
  const aimedArc = visible && actor && target && validWeapon && validWeapon !== 'ion'
    ? struckArc(game, actor, target)
    : null;

  return {
    weapon: validWeapon,
    actorId: actor?.id ?? null,
    targetId: targetId ?? null,
    targetKnown: visible,
    internalsKnown,
    available: availability.available,
    reasonCode: availability.reasonCode,
    reason: availability.reason,
    range,
    distance: reach,
    inRange,
    ballistic: Boolean(game?.realtime && (validWeapon === 'photons' || validWeapon === 'spread')),
    hitChance: odds ? odds.hitChance : null,
    missChance: odds ? odds.missChance : null,
    modifiers: odds ? odds.modifiers : null,
    damage,
    struckArc: aimedArc,
    struckArcShields: aimedArc && internalsKnown ? (arcsOf(game, target)?.[aimedArc] ?? null) : null,
    struckArcCapacity: aimedArc && internalsKnown ? (arcCapacities(target)?.[aimedArc] ?? null) : null,
    calledSystems,
  };
};
