/**
 * The hull interior schematic: a picture of the numbers the player is already
 * managing blind.
 *
 * Everything here is a projection of authoritative state that already exists —
 * shield arcs against their undamaged split, surviving system units against the
 * class template, crew against complement, reactor output against the five sinks
 * it is distributed across. Nothing is inferred, nothing is rolled, and no
 * gameplay RNG is consumed. The module is pure: it takes the game and a hull and
 * returns markup, so it is testable without a browser.
 *
 * Honesty rule. An enemy hull's interior is not public information. What may be
 * drawn is decided by `snapshotKnowledge`, the same authority the battle journal
 * and the causal record layer use: own hull, friendly hull, a hull you have
 * scanned, or one in radio contact while visible. Anything else gets an explicit
 * "not observed" panel rather than a guess — a schematic that quietly showed an
 * unscanned enemy's crew count would be the same fabrication the service records
 * are forbidden from.
 *
 * Degradation is deliberate and visible. Drones have no directional arcs and
 * Classic hulls have neither arcs nor a reactor key, so those sections are
 * omitted with a line saying why, never drawn as zeroes — an absent system and a
 * destroyed one are different facts.
 */
import { ARCS, POWER, POWER_SINKS } from '../game/constants.js';
import {
  arcCapacities, arcFocusOf, arcsOf, crewCapacity, hasArcs, isDrone,
  powerAllocation, powerEffect, reactorOutput, scarsOf, shieldCapacity,
  stanceOf, systemUnits, templateSystems,
} from '../game/state.js';
import { scarArcTally, scarCauseWord, scarSummary } from './scarring.js';
import { factionIdentity } from './faction-identity.js';
import { snapshotKnowledge } from '../game/battle-records.js';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const titleCase = (value) => String(value ?? '').replace(/(^|[-\s])(\w)/g, (_, before, letter) => before + letter.toUpperCase());

const SPRITE_SLUGS = Object.freeze({
  'Battle cruiser': 'battle-cruiser',
  Cruiser: 'cruiser',
  Scout: 'scout',
  Interceptor: 'interceptor',
  Artillery: 'artillery',
  Carrier: 'carrier',
  Starbase: 'starbase',
  Drone: 'drone',
  Merchant: 'merchant',
});

const FACTION_SPRITE_DIRS = new Set(['federation', 'axis', 'bloc', 'cabal']);

/** Resolve the shipped sprite path for a hull, or null when letters/Classic applies. */
const hullSpritePath = (ship, { shipArt, classic = false, reimagined = true } = {}) => {
  if (!ship || classic || !reimagined || shipArt === 'letters') return null;
  const slug = SPRITE_SLUGS[ship.className];
  if (!slug) return null;
  if (slug === 'merchant') return 'assets/sprites/neutral/merchant.png';
  if (slug === 'starbase') return 'assets/sprites/federation/starbase.png';
  const dir = String(ship.faction ?? '').toLowerCase();
  if (!FACTION_SPRITE_DIRS.has(dir)) return null;
  return `assets/sprites/${dir}/${slug}.png`;
};

/**
 * SVG quadrant spans with Fore at 12 o'clock (-90 deg), Starboard at 3 o'clock (0 deg),
 * Aft at 6 o'clock (90 deg), and Port at 9 o'clock (180 deg) — matching naval/starship
 * bridge schematics where the center hull sprite is rotated -90 deg (bow up).
 */
const QUADRANT_ANGLES = Object.freeze({
  fore: Object.freeze({ start: -130, end: -50, mid: -90, code: 'F' }),
  starboard: Object.freeze({ start: -40, end: 40, mid: 0, code: 'S' }),
  aft: Object.freeze({ start: 50, end: 130, mid: 90, code: 'A' }),
  port: Object.freeze({ start: 140, end: 220, mid: 180, code: 'P' }),
});

const polar = (cx, cy, r, deg) => {
  const rad = (deg * Math.PI) / 180;
  return {
    x: Number((cx + Math.cos(rad) * r).toFixed(2)),
    y: Number((cy + Math.sin(rad) * r).toFixed(2)),
  };
};

const arcPath = (cx, cy, r, startDeg, endDeg) => {
  const start = polar(cx, cy, r, startDeg);
  const end = polar(cx, cy, r, endDeg);
  const large = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
  return `M ${start.x} ${start.y} A ${r} ${r} 0 ${large} 1 ${end.x} ${end.y}`;
};

const shieldColor = (ratio, focused = false) => {
  if (ratio <= 0) return '#ff5d5d';
  if (focused) return '#7ce7ff';
  if (ratio >= 0.55) return '#5fd4ff';
  if (ratio >= 0.25) return '#f5b841';
  return '#ff6b5d';
};

/**
 * Whether the interior of this hull may be shown at all. Mirrors the journal's
 * `internalsKnown` gate: your own hull, a friendly hull, one you have scanned, or
 * one you can see while it is in radio contact. A resigned or command-lost
 * player is a spectator and sees the board as the rules already allow.
 */
export const schematicKnown = (game, ship) => {
  if (!game || !ship) return false;
  const knowledge = snapshotKnowledge(game, { target: ship });
  if (knowledge.spectator) return true;
  const seen = knowledge.target;
  if (!seen) return false;
  return Boolean(seen.own || seen.friendly || seen.scanned || (seen.visible && knowledge.radioIntegrity > 0 && seen.radioContact));
};

/**
 * Pure radial SVG shield diagram builder used by both the full hull schematic
 * and the compact flagship mini-schematic / fleet drawer badges.
 */
export const radialShieldSvg = (ship, {
  game = null,
  size = 120,
  compact = false,
  shipArt = 'sprites',
  classic = false,
  arcFocus = undefined,
  showLabels = !compact,
  showCenter = true,
} = {}) => {
  if (!ship) return '';
  const cx = size / 2;
  const cy = size / 2;
  const r = compact ? size * 0.37 : size * 0.36;
  const strokeWidth = compact ? Math.max(3, size * 0.085) : 7.5;
  const reimagined = game ? Boolean(game.reimagined) : (!classic && Boolean(ship.arcs));
  const useArcs = game ? hasArcs(game, ship) : (!classic && !isDrone(ship) && Boolean(ship.arcs && typeof ship.arcs === 'object'));

  const scarMap = new Map(scarArcTally(ship).map((entry) => [entry.arc, entry.weight]));
  const name = ship.name ?? ship.id ?? 'Hull';
  const faction = factionIdentity(ship.faction);
  const spriteSrc = !compact && showCenter ? hullSpritePath(ship, { shipArt, classic, reimagined }) : null;

  let ringMarkup = '';
  let ariaParts = [];

  if (useArcs) {
    const live = (game ? arcsOf(game, ship) : ship.arcs) ?? {};
    const capacity = arcCapacities(ship) ?? {};
    const focus = arcFocus !== undefined ? arcFocus : (game ? arcFocusOf(game, ship) : null);

    const segments = ARCS.map((arc) => {
      const span = QUADRANT_ANGLES[arc];
      const held = Math.max(0, Number(live[arc]) || 0);
      const total = Math.max(0, Number(capacity[arc]) || 0);
      const ratio = total > 0 ? Math.max(0, Math.min(1, held / total)) : 0;
      const focused = focus === arc;
      const breached = held <= 0;
      const d = arcPath(cx, cy, r, span.start, span.end);
      const color = shieldColor(ratio, focused);
      const opacity = breached ? 0.88 : Number((0.28 + 0.72 * ratio).toFixed(2));
      const track = `<path class="schematic-arc-track" d="${d}" fill="none" stroke="rgba(140, 178, 201, 0.16)" stroke-width="${strokeWidth}" stroke-linecap="round" />`;
      const active = `<path class="schematic-arc-path arc-${arc}${focused ? ' focused' : ''}${breached ? ' breached' : ''}" data-diagram-arc="${arc}" data-arc-ratio="${ratio.toFixed(2)}"${focused ? ' data-diagram-focused="true"' : ''}${breached ? ' data-diagram-breached="true"' : ''} d="${d}" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="${focused ? strokeWidth + 1.2 : strokeWidth}" stroke-linecap="${breached ? 'butt' : 'round'}"${breached ? ` stroke-dasharray="${compact ? '2.5 2.5' : '4 4'}"` : ''} />`;
      const focusRing = focused
        ? `<path class="schematic-arc-focus-ring" data-diagram-focus="${arc}" d="${arcPath(cx, cy, r + (compact ? 4 : 6.5), span.start + 4, span.end - 4)}" fill="none" stroke="#7ce7ff" stroke-width="${compact ? 1.4 : 2}" stroke-linecap="round" opacity="0.92" />`
        : '';

      const weight = scarMap.get(arc) ?? 0;
      let scarsSvg = '';
      if (weight > 0) {
        const tickCount = Math.min(3, Math.ceil(weight / 3));
        const innerR = r - strokeWidth * 0.9;
        const outerR = r - strokeWidth * 0.25;
        const step = tickCount === 1 ? 0 : 18;
        const baseOffset = -((tickCount - 1) * step) / 2;
        scarsSvg = Array.from({ length: tickCount }, (_, idx) => {
          const deg = span.mid + baseOffset + idx * step;
          const p1 = polar(cx, cy, innerR, deg);
          const p2 = polar(cx, cy, outerR, deg);
          return `<line class="schematic-scar-tick" data-scar-arc="${arc}" x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}" stroke="#ff9d5c" stroke-width="${compact ? 1.2 : 1.8}" stroke-linecap="round" opacity="0.88" />`;
        }).join('');
      }

      let labelSvg = '';
      if (showLabels) {
        const lp = polar(cx, cy, r + 13, span.mid);
        labelSvg = `<text class="schematic-arc-code${focused ? ' focused' : ''}${breached ? ' breached' : ''}" x="${lp.x}" y="${lp.y + 3}" text-anchor="middle" font-size="9" aria-hidden="true">${span.code}</text>`;
      }

      ariaParts.push(`${titleCase(arc)} ${held} of ${total}${focused ? ' reinforced' : ''}${breached ? ' breached' : ''}`);
      return `${track}${active}${focusRing}${scarsSvg}${labelSvg}`;
    });
    ringMarkup = segments.join('');
  } else {
    const total = Math.max(0, Number(shieldCapacity(ship)) || 0);
    const held = Math.max(0, Number(ship.shields) || 0);
    const ratio = total > 0 ? Math.max(0, Math.min(1, held / total)) : 0;
    const breached = held <= 0;
    const color = shieldColor(ratio, false);
    const opacity = breached ? 0.85 : Number((0.28 + 0.72 * ratio).toFixed(2));
    ringMarkup = `<circle class="schematic-arc-track" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(140, 178, 201, 0.16)" stroke-width="${strokeWidth}" />`
      + `<circle class="schematic-arc-path single-pool${breached ? ' breached' : ''}" data-diagram-pool="single" data-arc-ratio="${ratio.toFixed(2)}" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="${strokeWidth}"${breached ? ` stroke-dasharray="${compact ? '3 3' : '5 4'}"` : ''} />`;
    ariaParts.push(`Shield pool ${held} of ${total}${breached ? ' depleted' : ''}`);
  }

  let centerMarkup = '';
  if (showCenter) {
    if (spriteSrc) {
      const box = Math.round(size * 0.42);
      const offset = Number(((size - box) / 2).toFixed(2));
      const rotate = ship.className === 'Starbase' ? '' : ` transform="rotate(-90 ${cx} ${cy})"`;
      centerMarkup = `<image class="schematic-hull-sprite" href="${escapeHtml(spriteSrc)}" x="${offset}" y="${offset}" width="${box}" height="${box}"${rotate} preserveAspectRatio="xMidYMid meet" />`;
    } else if (compact) {
      const total = Math.max(0, Number(shieldCapacity(ship)) || 0);
      const pct = total > 0 ? Math.round((Math.max(0, Number(ship.shields) || 0) / total) * 100) : 0;
      centerMarkup = `<text class="schematic-center-pct" x="${cx}" y="${cy + 3.5}" text-anchor="middle" font-size="${size <= 32 ? 8 : 11}" fill="currentColor" aria-hidden="true">${pct}%</text>`;
    } else {
      const symbolScale = Number((size / 54).toFixed(2));
      const tx = Number((cx - 6 * symbolScale).toFixed(2));
      const ty = Number((cy - 6 * symbolScale).toFixed(2));
      const hollow = faction.shape.startsWith('hollow');
      centerMarkup = `<g class="schematic-hull-symbol" data-faction="${escapeHtml(faction.label)}" transform="translate(${tx} ${ty}) scale(${symbolScale})" aria-hidden="true"><path d="${faction.path}" fill="${hollow ? 'none' : faction.color}" stroke="${faction.color}" stroke-width="${hollow ? '1.6' : '0.7'}" /></g>`;
    }
  }

  const ariaLabel = `Shield diagram for ${name}: ${ariaParts.join(', ')}`;
  return `<svg class="schematic-radial-svg${compact ? ' compact' : ''}" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="${escapeHtml(ariaLabel)}">${ringMarkup}${centerMarkup}</svg>`;
};

const bar = (label, value, capacity, key) => {
  const safeCapacity = Math.max(0, Number(capacity) || 0);
  const safeValue = Math.max(0, Math.min(Number(value) || 0, safeCapacity));
  const percent = safeCapacity > 0 ? (safeValue / safeCapacity) * 100 : 0;
  return `<div class="schematic-row" data-console-key="${key}">
      <span class="schematic-label">${escapeHtml(label)}</span>
      <span class="schematic-bar" role="img" aria-label="${escapeHtml(label)} ${safeValue} of ${safeCapacity}"><i style="width:${percent.toFixed(1)}%"></i></span>
      <span class="schematic-value">${safeValue}/${safeCapacity}</span>
    </div>`;
};

/**
 * One block per installed unit, filled while it survives. Blocks are decorative —
 * the same fact is stated in words on the container, so nothing is graphics-only.
 */
const unitBlocks = (surviving, installed, label) => {
  const blocks = Array.from({ length: Math.max(0, installed) }, (_, index) => `<i class="${index < surviving ? 'on' : ''}"></i>`).join('');
  return `<span class="schematic-units" role="img" aria-label="${escapeHtml(label)} ${surviving} of ${installed} units intact">${blocks}</span>`;
};

const diagramSection = (game, ship, view = {}) => {
  const classic = Boolean(view.classic || !game?.reimagined);
  const shipArt = view.shipArt ?? (classic ? 'letters' : 'sprites');
  return `<div class="schematic-diagram" data-console-key="diagram">
    ${radialShieldSvg(ship, { game, size: 120, compact: false, shipArt, classic })}
  </div>`;
};

const arcSection = (game, ship) => {
  if (!hasArcs(game, ship)) {
    const why = isDrone(ship) ? 'A drone carries no directional shield arcs.'
      : game?.reimagined ? 'This hull has no directional shield arcs.'
        : 'Classic hulls have a single shield pool, not directional arcs.';
    return `<div class="schematic-group" data-console-key="arcs">
      <span class="schematic-legend">Shield arcs</span>
      <p class="schematic-note">${escapeHtml(why)}</p>
    </div>`;
  }
  const live = arcsOf(game, ship) ?? {};
  const capacity = arcCapacities(ship) ?? {};
  const focus = arcFocusOf(game, ship);
  const rows = ARCS.map((arc) => {
    const held = Math.max(0, Number(live[arc]) || 0);
    const total = Math.max(0, Number(capacity[arc]) || 0);
    const focused = focus === arc;
    return `<div class="schematic-row${focused ? ' focused' : ''}" data-console-key="arc-${arc}" data-arc-name="${arc}"${focused ? ' data-arc-focused="true"' : ''}>
      <span class="schematic-label">${escapeHtml(titleCase(arc))}${focused ? ' <span class="schematic-focus-mark" aria-hidden="true">&#9670;</span>' : ''}</span>
      <span class="schematic-bar" role="img" aria-label="${escapeHtml(titleCase(arc))} shield arc ${held} of ${total}${focused ? ', reinforced' : ''}"><i style="width:${total > 0 ? ((held / total) * 100).toFixed(1) : 0}%"></i></span>
      <span class="schematic-value">${held}/${total}</span>
    </div>`;
  }).join('');
  return `<div class="schematic-group" data-console-key="arcs">
    <span class="schematic-legend">Shield arcs${focus ? ` <span class="schematic-legend-note">reinforced: ${escapeHtml(titleCase(focus))}</span>` : ''}</span>
    ${rows}
  </div>`;
};

const systemSection = (game, ship) => {
  // templateSystems is the game's own notion of a hull's complement: the class
  // template plus the Reimagined-only reactor, ion and spread tubes. Deriving the
  // nominal counts from it rather than from the raw template means the schematic
  // cannot drift when a new carried system is added, and a Classic hull still
  // gets exactly the template's list.
  const nominal = templateSystems(ship) ?? ship?.systems ?? {};
  // Reactor units are deliberately not listed here: they get their own section
  // below, shown as the power budget they produce. Listing them twice would
  // invite the reading that a reactor unit is a subsystem you can lose
  // independently of that budget, which is not how reactorOutput works.
  const names = Object.keys(nominal).filter((system) => system !== 'reactor');
  if (!names.length) return '';
  const rows = names.map((system) => {
    const installed = Math.max(0, Number(nominal[system]) || 0);
    const surviving = systemUnits(ship, system);
    const down = surviving <= 0;
    return `<div class="schematic-row${down ? ' down' : ''}" data-console-key="system-${system}" data-system-name="${escapeHtml(system)}"${down ? ' data-system-down="true"' : ''}>
      <span class="schematic-label">${escapeHtml(titleCase(system))}${down ? ' <span class="schematic-down-mark">out</span>' : ''}</span>
      ${unitBlocks(surviving, installed, titleCase(system))}
      <span class="schematic-value">${surviving}/${installed}</span>
    </div>`;
  }).join('');
  return `<div class="schematic-group" data-console-key="systems">
    <span class="schematic-legend">Systems</span>
    ${rows}
  </div>`;
};

const crewSection = (game, ship) => {
  const complement = Math.max(0, Number(crewCapacity(ship)) || 0);
  const aboard = Math.max(0, Number(ship?.crew) || 0);
  return `<div class="schematic-group" data-console-key="crew">
    <span class="schematic-legend">Complement</span>
    ${bar('Crew', aboard, complement, 'crew')}
  </div>`;
};

/**
 * The frame's battle scarring (P3) — the word equivalent of the decals the map
 * paints on the hull, and the only place a player can read their OWN scarring in
 * detail, since the sensor card covers every hull but the command ship.
 */
const frameSection = (game, ship) => {
  if (!Array.isArray(ship?.scars)) return '';
  const tally = scarArcTally(ship);
  if (!tally.length) {
    return `<div class="schematic-group" data-console-key="frame">
      <span class="schematic-legend">Frame</span>
      <p class="schematic-note" data-console-key="frame-clean">No battle scarring on the frame.</p>
    </div>`;
  }
  const rows = tally.map((entry) => `<div class="schematic-row" data-console-key="frame-${entry.arc ?? 'unaimed'}">
      <span class="schematic-label">${escapeHtml(entry.arc ? titleCase(entry.arc) : 'Unaimed')}</span>
      <span class="schematic-frame">${escapeHtml(entry.kinds.map((kind) => `${scarCauseWord(kind.cause)} ×${kind.weight}`).join(', '))}</span>
      <span class="schematic-value">${entry.weight}</span>
    </div>`).join('');
  return `<div class="schematic-group" data-console-key="frame" data-scar-marks="${scarsOf(ship).length}">
    <span class="schematic-legend">Frame <span class="schematic-legend-note">${escapeHtml(scarSummary(ship) ?? '')}</span></span>
    ${rows}
  </div>`;
};

const reactorSection = (game, ship) => {
  if (!game?.reimagined) {
    return `<div class="schematic-group" data-console-key="reactor">
      <span class="schematic-legend">Reactor</span>
      <p class="schematic-note">Classic hulls run every system at full effect; there is no power to distribute.</p>
    </div>`;
  }
  const output = Math.max(0, Number(reactorOutput(ship, game)) || 0);
  const allocation = powerAllocation(game, ship) ?? {};
  const reactorUnits = systemUnits(ship, 'reactor');
  const rows = POWER_SINKS.map((sink) => {
    const given = Math.max(0, Number(allocation[sink]) || 0);
    const need = Math.max(0, Number(POWER.need?.[sink]) || 0);
    const effect = Number(powerEffect(game, ship, sink)) || 0;
    const starved = need > 0 && given < need;
    const over = need > 0 && given > need;
    return `<div class="schematic-row${starved ? ' starved' : ''}${over ? ' over' : ''}" data-console-key="sink-${sink}" data-sink-name="${escapeHtml(sink)}">
      <span class="schematic-label">${escapeHtml(titleCase(sink))}</span>
      <span class="schematic-bar" role="img" aria-label="${escapeHtml(titleCase(sink))} power ${given} allocated against ${need} needed, ${effect.toFixed(2)} times effect"><i style="width:${need > 0 ? Math.min(100, (given / need) * 100).toFixed(1) : 0}%"></i></span>
      <span class="schematic-value">${given}/${need} &middot; ${effect.toFixed(2)}&times;</span>
    </div>`;
  }).join('');
  return `<div class="schematic-group" data-console-key="reactor">
    <span class="schematic-legend">Reactor <span class="schematic-legend-note">${output} points from ${reactorUnits} unit${reactorUnits === 1 ? '' : 's'}</span></span>
    ${rows}
  </div>`;
};

/**
 * The full interior panel for one hull, with the 4-quadrant SVG radial shield
 * diagram rendered above the accessible bar/unit rows. Returns an empty string
 * when there is nothing to draw, so callers can concatenate it unconditionally.
 */
export const schematicHtml = (game, ship, view = {}) => {
  if (!game || !ship) return '';
  const name = escapeHtml(ship.name ?? ship.id ?? 'Hull');
  const status = escapeHtml(titleCase(ship.status ?? 'active'));
  const stance = escapeHtml(titleCase(stanceOf(game, ship) ?? ''));

  if (!schematicKnown(game, ship)) {
    return `<section class="schematic" data-console-key="schematic" data-known="false" aria-label="Interior readout for ${name}">
      <h4 class="schematic-title">Interior &mdash; ${name}</h4>
      <p class="schematic-note" data-console-key="schematic-unknown">Interior not observed. Scan the hull, or bring it into radio contact while it is on the mapper, to read its arcs, systems, and complement.</p>
    </section>`;
  }

  return `<section class="schematic" data-console-key="schematic" data-known="true" aria-label="Interior readout for ${name}">
    <h4 class="schematic-title">Interior &mdash; ${name} <span class="schematic-title-note">${escapeHtml(ship.className ?? '')}${stance ? ` &middot; ${stance}` : ''} &middot; ${status}</span></h4>
    ${diagramSection(game, ship, view)}
    ${arcSection(game, ship)}
    ${systemSection(game, ship)}
    ${crewSection(game, ship)}
    ${frameSection(game, ship)}
    ${reactorSection(game, ship)}
  </section>`;
};

/** Backwards-compatible alias for callers importing `renderHullSchematic`. */
export const renderHullSchematic = schematicHtml;

const subsystemPipStatus = (surviving, installed, { shieldMode = false } = {}) => {
  if (installed <= 0) return 'na';
  if (surviving <= 0) return 'down';
  if (shieldMode) {
    const ratio = surviving / installed;
    if (ratio < 0.25) return 'down';
    if (ratio < 0.55) return 'warn';
    return 'ok';
  }
  return surviving < installed ? 'warn' : 'ok';
};

/**
 * Compact, self-contained HTML/SVG flagship widget showing the 4-arc radial
 * shield ring plus tiny subsystem health pips (`SHD/WPN/ENG/SEN/RCT/TRK/RAD`)
 * designed to mount permanently inside `#console`.
 */
export const renderFlagshipMiniSchematic = (ship, view = {}) => {
  if (!ship) return '';
  const game = view?.game ?? null;
  const classic = Boolean(view?.classic || (game && !game.reimagined));
  const nominal = templateSystems(ship) ?? ship.systems ?? {};

  const sumGroup = (names) => {
    let surviving = 0;
    let installed = 0;
    for (const key of names) {
      if (!(key in nominal) && !(key in (ship.systems ?? {}))) continue;
      installed += Math.max(0, Number(nominal[key]) || 0);
      surviving += systemUnits(ship, key);
    }
    return { surviving, installed };
  };

  const shdCap = Math.max(0, Number(shieldCapacity(ship)) || 0);
  const shdVal = Math.max(0, Number(ship.shields) || 0);
  const wpn = sumGroup(['phasers', 'photons', 'spread', 'ion']);
  const eng = sumGroup(['engines']);
  const sen = sumGroup(['scanner', 'mapper']);
  const rct = !classic && ('reactor' in nominal || 'reactor' in (ship.systems ?? {}))
    ? sumGroup(['reactor'])
    : { surviving: 0, installed: 0 };
  const trk = sumGroup(['tractor']);
  const rad = sumGroup(['radio']);

  const pips = [
    { code: 'SHD', label: 'Shields', surviving: shdVal, installed: shdCap, shieldMode: true },
    { code: 'WPN', label: 'Weapons', ...wpn },
    { code: 'ENG', label: 'Engines', ...eng },
    { code: 'SEN', label: 'Sensors', ...sen },
    { code: 'RCT', label: 'Reactor', ...rct },
    { code: 'TRK', label: 'Tractor', ...trk },
    { code: 'RAD', label: 'Radio', ...rad },
  ].map((pip) => {
    const status = subsystemPipStatus(pip.surviving, pip.installed, { shieldMode: pip.shieldMode });
    const detail = status === 'na'
      ? `${pip.label}: not fitted`
      : pip.shieldMode
        ? `${pip.label}: ${pip.surviving} of ${pip.installed}`
        : `${pip.label}: ${pip.surviving} of ${pip.installed} units intact${status === 'down' ? ', offline' : status === 'warn' ? ', damaged' : ''}`;
    return `<span class="mini-pip status-${status}" data-pip="${pip.code}" data-pip-status="${status}" title="${escapeHtml(detail)}" role="img" aria-label="${escapeHtml(detail)}"><span class="mini-pip-code">${pip.code}</span><span class="mini-pip-dot" aria-hidden="true"></span></span>`;
  }).join('');

  const ring = radialShieldSvg(ship, {
    game,
    size: 64,
    compact: true,
    classic,
    shipArt: view?.shipArt ?? 'sprites',
    arcFocus: view?.arcFocus,
    showLabels: false,
    showCenter: true,
  });

  const name = escapeHtml(ship.name ?? ship.id ?? 'Flagship');
  return `<div class="flagship-mini-schematic" data-console-key="flagship-mini-schematic" data-ship-id="${escapeHtml(ship.id ?? '')}" role="group" aria-label="Flagship status schematic for ${name}">
    <div class="flagship-mini-ring">${ring}</div>
    <div class="flagship-mini-pips" aria-label="Subsystem health pips">${pips}</div>
  </div>`;
};
