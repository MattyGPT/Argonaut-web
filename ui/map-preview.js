/**
 * Interactive pre-click map preview layer (move vector + hazard + maintained tow
 * ghosts, weapon/system range rings, epistemically honest aim bearing + struck
 * shield arc + hit% pill, and real-time persistent waypoint with ETA).
 *
 * Pure projections + lightweight SVG overlay controller:
 * - Zero runtime dependencies, zero gameplay RNG, zero state mutation.
 * - Strictly `snapshotKnowledge`-honest via `tacticsPreview` and `maintainedTowMove`.
 * - Screen-pixel-scaled reticles, arc highlights, and pills stay crisp at any zoom.
 */
import { GRID_SIZE, RANGES, SPREAD } from '../game/constants.js';
import { maneuverTo } from '../game/actions.js';
import { maintainedTowMove } from '../game/maintained-tow.js';
import { tacticsPreview } from '../game/tactics-preview.js';
import {
  blastRadius,
  distance,
  getShip,
  ionStormZone,
  isActive,
  isImmovable,
  isSpectator,
  isTractorHeld,
  maintainedTowPair,
  movementCapacity,
  sensorRange,
  systemUnits,
} from '../game/state.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const FULL_FIELD = Object.freeze({ minX: 0, minY: 0, size: GRID_SIZE, width: GRID_SIZE, height: GRID_SIZE });

const ARC_OFFSETS = Object.freeze({ fore: 0, starboard: 90, aft: 180, port: 270 });
const ARC_LABELS = Object.freeze({ fore: 'Fore', starboard: 'Stbd', aft: 'Aft', port: 'Port' });

const RANGE_ALIASES = Object.freeze({
  phasers: 'phasers',
  photons: 'photons',
  spread: 'spread',
  ion: 'ion',
  tractor: 'tractor',
  transporter: 'transporter',
  transport: 'transporter',
  scanner: 'scanner',
  scan: 'scanner',
  mapper: 'mapper',
  map: 'mapper',
  engines: 'engines',
  move: 'engines',
  radio: 'radio',
  'self-destruct': 'self-destruct',
});

const RANGE_LABELS = Object.freeze({
  phasers: 'Phasers',
  photons: 'Photons',
  spread: 'Spread',
  ion: 'Ion',
  tractor: 'Tractor',
  transporter: 'Transporter',
  scanner: 'Scanner',
  mapper: 'Mapper',
  engines: 'Engines',
  radio: 'Radio',
  'self-destruct': 'Blast',
});

const RANGE_COLORS = Object.freeze({
  phasers: '#ff7864',
  photons: '#f5cf78',
  spread: '#ff9d5c',
  ion: '#7ce7ff',
  tractor: '#7ce7ff',
  transporter: '#72e6a8',
  scanner: '#93c8ff',
  mapper: '#7ea8cc',
  engines: '#5fd4ff',
  radio: '#8be0b8',
  'self-destruct': '#ff5d5d',
});

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

const pointHazards = (game, points, towError = null) => {
  const hazards = [];
  if (towError) {
    hazards.push({ type: 'tow-blocked', severity: 'red', label: towError });
  }
  const terrain = game?.terrain ?? [];
  const hitsIonCore = points.some((pt) => ionStormZone(game, pt) === 'core');
  if (hitsIonCore) {
    hazards.push({ type: 'ion-storm-core', severity: 'red', label: 'Ion storm core — radio & guns jammed' });
  }
  const hitsAsteroids = terrain.some((feature) => feature.type === 'asteroids'
    && points.some((pt) => distance(pt, feature) <= feature.radius));
  if (hitsAsteroids) {
    hazards.push({ type: 'asteroids', severity: 'amber', label: 'Asteroid field — collision risk' });
  }
  const hazardSeverity = hazards.some((h) => h.severity === 'red')
    ? 'red'
    : hazards.some((h) => h.severity === 'amber')
      ? 'amber'
      : null;
  const warning = hazards.length ? hazards.map((h) => h.label).join(' · ') : null;
  return { hazards, hazardSeverity, warning };
};

/**
 * Pure pre-click movement projection for the command ship:
 * - Clamps to `movementCapacity` in turn-based mode (matching `maneuverTo`).
 * - Flags `asteroids` (amber) and `ion-storm` core (red) landing hazards.
 * - Includes paired tug + towed-ship ghost positions via `maintainedTowMove` when towing.
 * Returns `null` when the command ship cannot currently maneuver.
 */
export const computeMovePreview = (game, worldPoint) => {
  if (!game || !Number.isFinite(worldPoint?.x) || !Number.isFinite(worldPoint?.y)) return null;
  if (game.phase !== 'player' || game.outcome || isSpectator(game)) return null;
  if (game.reimagined && !game.realtime && (game.playerActed?.move || game.playerActed?.volley)) return null;
  const actor = getShip(game, game.playerShipId);
  if (!isActive(actor) || isImmovable(actor) || isTractorHeld(game, actor) || systemUnits(actor, 'engines') <= 0) return null;

  const vector = maneuverTo(game, worldPoint.x, worldPoint.y);
  if (!vector) return null;

  const grid = game.gridSize ?? GRID_SIZE;
  const to = {
    x: clamp(actor.x + vector.dx, 0, grid),
    y: clamp(actor.y + vector.dy, 0, grid),
  };
  const dx = to.x - actor.x;
  const dy = to.y - actor.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.25) return null;

  const capacity = movementCapacity(game, actor);
  const rawDist = Math.hypot(worldPoint.x - actor.x, worldPoint.y - actor.y);
  const clamped = Boolean(!game.realtime && rawDist > capacity + 0.5);

  const pair = maintainedTowPair(game);
  let tow = null;
  if (pair) {
    const plan = maintainedTowMove(game, dx, dy, { course: Boolean(game.realtime) });
    if (plan?.tugEnd && plan?.targetEnd) {
      tow = {
        tugId: plan.tug.id,
        tugName: plan.tug.name,
        targetId: plan.target.id,
        targetName: plan.target.name,
        tugFrom: { x: plan.tug.x, y: plan.tug.y },
        tugTo: { x: plan.tugEnd.x, y: plan.tugEnd.y },
        targetFrom: { x: plan.target.x, y: plan.target.y },
        targetTo: { x: plan.targetEnd.x, y: plan.targetEnd.y },
        speed: plan.speed,
        rocks: Boolean(plan.rocks),
        blocked: Boolean(plan.error),
        error: plan.error ?? null,
      };
    }
  }

  const landingPoints = tow ? [tow.tugTo, tow.targetTo] : [to];
  const { hazards, hazardSeverity, warning } = pointHazards(game, landingPoints, tow?.error ?? null);
  const eta = game.realtime ? (capacity > 0 ? dist / capacity : null) : 1;
  const coordText = `(${Math.round(to.x)}, ${Math.round(to.y)})`;
  const etaSuffix = game.realtime && eta != null ? ` · ETA ${eta < 0.1 ? '<0.1' : eta.toFixed(1)} sd` : '';
  const readout = `${dist.toFixed(1)}u · ${coordText}${etaSuffix}`;

  return {
    actorId: actor.id,
    from: { x: actor.x, y: actor.y },
    to,
    requested: { x: worldPoint.x, y: worldPoint.y },
    dx,
    dy,
    distance: dist,
    capacity,
    clamped,
    eta,
    readout,
    hazards,
    hazardSeverity,
    warning,
    tow,
  };
};

/**
 * Pure exact range ring projection for a weapon or ship system.
 * Uses `RANGES`, `sensorRange`, `movementCapacity`, and `blastRadius`.
 */
export const computeRangeRing = (game, weapon) => {
  if (!game || typeof weapon !== 'string') return null;
  const key = RANGE_ALIASES[weapon.toLowerCase()];
  if (!key) return null;
  const actor = getShip(game, game.playerShipId);
  if (!isActive(actor)) return null;

  let radius = 0;
  switch (key) {
    case 'phasers':
      radius = systemUnits(actor, 'phasers') > 0 ? RANGES.phasers : 0;
      break;
    case 'photons':
      radius = systemUnits(actor, 'photons') > 0 ? RANGES.photons : 0;
      break;
    case 'spread':
      radius = game.reimagined && systemUnits(actor, 'spread') > 0 ? RANGES.spread : 0;
      break;
    case 'ion':
      radius = game.reimagined && systemUnits(actor, 'ion') > 0 ? RANGES.ion : 0;
      break;
    case 'tractor':
      radius = systemUnits(actor, 'tractor') > 0 ? RANGES.tractor : 0;
      break;
    case 'transporter':
      radius = systemUnits(actor, 'transporter') > 0 ? sensorRange(game, actor, 'transporter') : 0;
      break;
    case 'scanner':
      radius = systemUnits(actor, 'scanner') > 0 ? sensorRange(game, actor, 'scanner') : 0;
      break;
    case 'mapper':
      radius = systemUnits(actor, 'mapper') > 0 ? sensorRange(game, actor, 'mapper') : 0;
      break;
    case 'radio':
      radius = systemUnits(actor, 'radio') > 0 ? sensorRange(game, actor, 'radio') : 0;
      break;
    case 'engines':
      radius = isImmovable(actor) ? 0 : movementCapacity(game, actor);
      break;
    case 'self-destruct':
      radius = blastRadius(actor, game);
      break;
    default:
      return null;
  }

  return {
    weapon: key,
    label: RANGE_LABELS[key] ?? key,
    color: RANGE_COLORS[key] ?? '#7ce7ff',
    cx: actor.x,
    cy: actor.y,
    radius,
    available: radius > 0,
    splashRadius: key === 'spread' ? SPREAD.splashRadius : null,
    readout: radius > 0 ? `${RANGE_LABELS[key]} ${Number(radius.toFixed(1))}u` : `${RANGE_LABELS[key]} offline`,
  };
};

/**
 * Pure epistemically honest aim preview for a targeted weapon volley.
 * Delegates strictly to `tacticsPreview` (`snapshotKnowledge`-gated), returning
 * `null` for unseen or nebula-hidden targets so zero hidden state ever leaks.
 */
export const computeAimPreview = (game, targetId, weapon = 'phasers', opts = {}) => {
  if (!game || !targetId) return null;
  const preview = tacticsPreview(game, {
    weapon,
    targetId,
    power: opts.power,
    focus: opts.focus,
    targetKnown: opts.targetKnown,
  });
  if (!preview.weapon || !preview.targetKnown) return null;

  const actor = getShip(game, game.playerShipId);
  const target = getShip(game, targetId);
  if (!actor || !target) return null;

  const hitPercent = preview.hitChance != null ? Math.round(preview.hitChance * 100) : null;
  const bearingFromTargetDeg = (Math.atan2(actor.y - target.y, actor.x - target.x) * 180) / Math.PI;
  const arcAngleDeg = preview.struckArc && Number.isFinite(target.facing)
    ? target.facing + (ARC_OFFSETS[preview.struckArc] ?? 0)
    : bearingFromTargetDeg;

  const parts = [];
  if (!preview.inRange) parts.push('Out of range');
  if (hitPercent != null) parts.push(`${hitPercent}%`);
  if (preview.struckArc) {
    const arcLabel = ARC_LABELS[preview.struckArc] ?? preview.struckArc;
    if (preview.internalsKnown && preview.struckArcShields != null && preview.struckArcCapacity != null) {
      parts.push(`${arcLabel} ${preview.struckArcShields}/${preview.struckArcCapacity}`);
    } else {
      parts.push(arcLabel);
    }
  }

  return {
    weapon: preview.weapon,
    actorId: actor.id,
    targetId: target.id,
    targetName: target.name,
    from: { x: actor.x, y: actor.y },
    to: { x: target.x, y: target.y },
    distance: preview.distance,
    range: preview.range,
    inRange: preview.inRange,
    available: preview.available,
    reasonCode: preview.reasonCode,
    reason: preview.reason,
    hitChance: preview.hitChance,
    hitPercent,
    struckArc: preview.struckArc,
    struckArcShields: preview.struckArcShields,
    struckArcCapacity: preview.struckArcCapacity,
    internalsKnown: preview.internalsKnown,
    arcAngleDeg,
    damage: preview.damage,
    ballistic: preview.ballistic,
    modifiers: preview.modifiers,
    pillText: parts.join(' · '),
  };
};

/**
 * Pure persistent waypoint projection for real-time mode (`ship.dest`).
 * Returns `null` outside real-time mode or when no active course is plotted.
 */
export const computeWaypointPreview = (game) => {
  if (!game?.realtime || game.outcome) return null;
  const actor = getShip(game, game.playerShipId);
  if (!isActive(actor) || !Number.isFinite(actor.dest?.x) || !Number.isFinite(actor.dest?.y)) return null;

  const from = { x: actor.x, y: actor.y };
  const to = { x: actor.dest.x, y: actor.dest.y };
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (dist < 0.25) return null;

  const speed = movementCapacity(game, actor);
  const eta = speed > 0 ? dist / speed : null;
  const etaText = eta != null ? `ETA ${eta < 0.1 ? '<0.1' : eta.toFixed(1)} sd` : 'No engines';

  const pair = maintainedTowPair(game);
  let tow = null;
  if (pair) {
    const plan = maintainedTowMove(game, to.x - from.x, to.y - from.y, { course: true });
    if (plan?.tugEnd && plan?.targetEnd) {
      tow = {
        tugId: plan.tug.id,
        targetId: plan.target.id,
        targetFrom: { x: plan.target.x, y: plan.target.y },
        targetTo: { x: plan.targetEnd.x, y: plan.targetEnd.y },
        blocked: Boolean(plan.error),
        error: plan.error ?? null,
      };
    }
  }

  const landingPoints = tow ? [to, tow.targetTo] : [to];
  const { hazards, hazardSeverity, warning } = pointHazards(game, landingPoints, tow?.error ?? null);

  return {
    actorId: actor.id,
    from,
    to,
    distance: dist,
    speed,
    eta,
    etaText,
    readout: `(${Math.round(to.x)}, ${Math.round(to.y)}) · ${etaText}`,
    hazards,
    hazardSeverity,
    warning,
    tow,
  };
};

const svgEl = (tag, attrs = {}) => {
  const node = globalThis.document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  return node;
};

const clearGroup = (group) => {
  if (!group) return;
  if ('innerHTML' in group && typeof group.replaceChildren !== 'function') {
    group.innerHTML = '';
  } else if (typeof group.replaceChildren === 'function') {
    group.replaceChildren();
  } else if (Array.isArray(group.children)) {
    group.children.length = 0;
  }
};

const scaleFor = (svg, win) => {
  const w = win?.width ?? win?.size ?? GRID_SIZE;
  const h = win?.height ?? win?.size ?? GRID_SIZE;
  const rect = svg?.getBoundingClientRect?.();
  return {
    sx: w / (rect?.width || 800),
    sy: h / (rect?.height || 800),
  };
};

const drawPill = (parent, x, y, text, scale, { className = '', offsetY = -18, stroke = '#5fd4ff', fill = 'rgba(6, 16, 30, 0.88)', textFill = '#e7f6ff' } = {}) => {
  const g = svgEl('g', {
    class: `preview-pill${className ? ` ${className}` : ''}`,
    transform: `translate(${x} ${y}) scale(${scale.sx} ${scale.sy})`,
  });
  const width = Math.max(46, Math.round(text.length * 6.4 + 14));
  const height = 18;
  const rx = -width / 2;
  const ry = offsetY - height / 2;
  g.appendChild(svgEl('rect', {
    x: rx,
    y: ry,
    width,
    height,
    rx: 4,
    fill,
    stroke,
    'stroke-width': 1,
  }));
  const label = svgEl('text', {
    x: 0,
    y: offsetY + 3.5,
    'text-anchor': 'middle',
    'font-size': 10.5,
    'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fill: textFill,
  });
  label.textContent = text;
  g.appendChild(label);
  parent.appendChild(g);
  return g;
};

const drawReticle = (parent, x, y, scale, { className = '', stroke = '#5fd4ff', radius = 9, diamond = false } = {}) => {
  const g = svgEl('g', {
    class: `preview-ghost${className ? ` ${className}` : ''}`,
    transform: `translate(${x} ${y}) scale(${scale.sx} ${scale.sy})`,
  });
  if (diamond) {
    g.appendChild(svgEl('path', {
      d: `M 0 ${-radius} L ${radius} 0 L 0 ${radius} L ${-radius} 0 Z`,
      fill: 'none',
      stroke,
      'stroke-width': 1.5,
    }));
  } else {
    g.appendChild(svgEl('circle', {
      cx: 0,
      cy: 0,
      r: radius,
      fill: 'none',
      stroke,
      'stroke-width': 1.5,
      'stroke-dasharray': '3 2',
    }));
    const tick = radius + 4;
    g.appendChild(svgEl('path', {
      d: `M ${-tick} 0 H ${-radius + 2} M ${radius - 2} 0 H ${tick} M 0 ${-tick} V ${-radius + 2} M 0 ${radius - 2} V ${tick}`,
      stroke,
      'stroke-width': 1.2,
    }));
  }
  parent.appendChild(g);
  return g;
};

const arcBowPath = (center, angleDeg, radiusPx, scale, halfSpanRad = 0.68) => {
  const rad = (angleDeg * Math.PI) / 180;
  const rx = radiusPx * scale.sx;
  const ry = radiusPx * scale.sy;
  const x1 = center.x + Math.cos(rad - halfSpanRad) * rx;
  const y1 = center.y + Math.sin(rad - halfSpanRad) * ry;
  const x2 = center.x + Math.cos(rad + halfSpanRad) * rx;
  const y2 = center.y + Math.sin(rad + halfSpanRad) * ry;
  return `M ${x1} ${y1} A ${rx} ${ry} 0 0 1 ${x2} ${y2}`;
};

/**
 * Lightweight SVG overlay controller for pre-click tactical previews and
 * real-time persistent waypoints. Mounts cleanly onto `#map` with
 * `pointer-events: none` so clicks always reach ships and the tactical field.
 */
export const createMapPreview = (mapEl) => {
  const noop = {
    showMove: () => null,
    showRange: () => null,
    showAim: () => null,
    showWaypoint: () => null,
    updateCamera: () => {},
    clear: () => {},
    clearHover: () => {},
    destroy: () => {},
    svg: null,
  };
  if (!mapEl || typeof globalThis.document?.createElementNS !== 'function') return noop;

  let svg = mapEl.querySelector?.('svg.map-preview-layer') ?? null;
  if (!svg) {
    svg = svgEl('svg', {
      class: 'map-preview-layer',
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
      viewBox: `0 0 ${GRID_SIZE} ${GRID_SIZE}`,
    });
    if (svg.style) {
      svg.style.position = 'absolute';
      svg.style.inset = '0';
      svg.style.width = '100%';
      svg.style.height = '100%';
      svg.style.pointerEvents = 'none';
      svg.style.overflow = 'visible';
      svg.style.zIndex = '2';
    }
    mapEl.appendChild?.(svg);
  }

  const ensureGroup = (cls) => {
    let g = svg.querySelector?.(`g.${cls}`) ?? null;
    if (!g) {
      g = svgEl('g', { class: cls });
      svg.appendChild(g);
    }
    return g;
  };

  const waypointGroup = ensureGroup('preview-waypoint-group');
  const rangeGroup = ensureGroup('preview-range-group');
  const moveGroup = ensureGroup('preview-move-group');
  const aimGroup = ensureGroup('preview-aim-group');

  let activeWin = FULL_FIELD;

  const setViewBox = (win) => {
    activeWin = win ?? activeWin ?? FULL_FIELD;
    const minX = activeWin.minX ?? 0;
    const minY = activeWin.minY ?? 0;
    const width = activeWin.width ?? activeWin.size ?? GRID_SIZE;
    const height = activeWin.height ?? activeWin.size ?? GRID_SIZE;
    svg.setAttribute('viewBox', `${minX} ${minY} ${width} ${height}`);
  };

  const showMove = (game, worldPoint, win = activeWin) => {
    clearGroup(moveGroup);
    const preview = computeMovePreview(game, worldPoint);
    if (!preview) return null;
    setViewBox(win);
    const scale = scaleFor(svg, activeWin);

    const hazardClass = preview.hazardSeverity ? ` preview-hazard-${preview.hazardSeverity}` : '';
    const stroke = preview.hazardSeverity === 'red'
      ? '#ff5d5d'
      : preview.hazardSeverity === 'amber'
        ? '#f5b841'
        : '#5fd4ff';

    moveGroup.appendChild(svgEl('line', {
      class: `preview-move-line${hazardClass}`,
      x1: preview.from.x,
      y1: preview.from.y,
      x2: preview.to.x,
      y2: preview.to.y,
      stroke,
      'stroke-width': 1.6,
      'stroke-dasharray': '5 4',
      'stroke-opacity': 0.9,
      'vector-effect': 'non-scaling-stroke',
    }));

    drawReticle(moveGroup, preview.to.x, preview.to.y, scale, {
      className: `preview-move-reticle${hazardClass}`,
      stroke,
      radius: 9,
    });

    if (preview.tow) {
      const towStroke = preview.tow.blocked ? '#ff5d5d' : preview.tow.rocks ? '#f5b841' : '#72e6a8';
      moveGroup.appendChild(svgEl('line', {
        class: `preview-tow-line${preview.tow.blocked ? ' preview-hazard-red' : ''}`,
        x1: preview.tow.targetFrom.x,
        y1: preview.tow.targetFrom.y,
        x2: preview.tow.targetTo.x,
        y2: preview.tow.targetTo.y,
        stroke: towStroke,
        'stroke-width': 1.3,
        'stroke-dasharray': '4 4',
        'stroke-opacity': 0.85,
        'vector-effect': 'non-scaling-stroke',
      }));
      moveGroup.appendChild(svgEl('line', {
        class: 'preview-tow-tether',
        x1: preview.tow.tugTo.x,
        y1: preview.tow.tugTo.y,
        x2: preview.tow.targetTo.x,
        y2: preview.tow.targetTo.y,
        stroke: towStroke,
        'stroke-width': 1.2,
        'stroke-dasharray': '2 3',
        'stroke-opacity': 0.75,
        'vector-effect': 'non-scaling-stroke',
      }));
      drawReticle(moveGroup, preview.tow.targetTo.x, preview.tow.targetTo.y, scale, {
        className: 'preview-tow-ghost',
        stroke: towStroke,
        radius: 7,
      });
    }

    drawPill(moveGroup, preview.to.x, preview.to.y, preview.readout, scale, {
      className: `preview-move-pill${hazardClass}`,
      offsetY: -20,
      stroke,
    });

    if (preview.warning) {
      drawPill(moveGroup, preview.to.x, preview.to.y, preview.warning, scale, {
        className: `preview-warning-pill${hazardClass}`,
        offsetY: 22,
        stroke,
        textFill: preview.hazardSeverity === 'red' ? '#ffb8b8' : '#ffe29c',
      });
    }

    return preview;
  };

  const showRange = (game, weapon, win = activeWin) => {
    clearGroup(rangeGroup);
    const ring = computeRangeRing(game, weapon);
    if (!ring || !ring.available) return ring;
    setViewBox(win);
    const scale = scaleFor(svg, activeWin);

    rangeGroup.appendChild(svgEl('circle', {
      class: `preview-range-ring preview-range-${ring.weapon}`,
      'data-preview-weapon': ring.weapon,
      cx: ring.cx,
      cy: ring.cy,
      r: ring.radius,
      fill: 'none',
      stroke: ring.color,
      'stroke-width': 1.5,
      'stroke-dasharray': '6 4',
      'stroke-opacity': 0.85,
      'vector-effect': 'non-scaling-stroke',
    }));

    drawPill(rangeGroup, ring.cx, ring.cy - ring.radius, ring.readout, scale, {
      className: `preview-range-pill preview-range-${ring.weapon}`,
      offsetY: -12,
      stroke: ring.color,
    });

    return ring;
  };

  const showAim = (game, targetId, weapon = 'phasers', win = activeWin, opts = {}) => {
    clearGroup(aimGroup);
    const aim = computeAimPreview(game, targetId, weapon, opts);
    if (!aim) return null;
    setViewBox(win);
    const scale = scaleFor(svg, activeWin);

    const rayColor = !aim.inRange ? '#93a9ba' : RANGE_COLORS[aim.weapon] ?? '#ff7864';
    aimGroup.appendChild(svgEl('line', {
      class: `preview-aim-ray preview-aim-${aim.weapon}${aim.inRange ? '' : ' out-of-range'}`,
      'data-target-id': aim.targetId,
      x1: aim.from.x,
      y1: aim.from.y,
      x2: aim.to.x,
      y2: aim.to.y,
      stroke: rayColor,
      'stroke-width': 1.4,
      'stroke-dasharray': aim.inRange ? '6 4' : '2 4',
      'stroke-opacity': aim.inRange ? 0.65 : 0.4,
      'vector-effect': 'non-scaling-stroke',
    }));

    if (aim.struckArc) {
      aimGroup.appendChild(svgEl('path', {
        class: `preview-aim-arc preview-arc-${aim.struckArc}`,
        'data-struck-arc': aim.struckArc,
        d: arcBowPath(aim.to, aim.arcAngleDeg, 24, scale),
        fill: 'none',
        stroke: aim.inRange ? '#f5cf78' : '#93a9ba',
        'stroke-width': 3,
        'stroke-linecap': 'round',
        'stroke-opacity': 0.9,
        'vector-effect': 'non-scaling-stroke',
      }));
    }

    if (aim.pillText) {
      drawPill(aimGroup, aim.to.x, aim.to.y, aim.pillText, scale, {
        className: `preview-aim-pill${aim.inRange ? '' : ' out-of-range'}`,
        offsetY: -24,
        stroke: rayColor,
      });
    }

    return aim;
  };

  const showWaypoint = (game, win = activeWin) => {
    clearGroup(waypointGroup);
    const wp = computeWaypointPreview(game);
    if (!wp) return null;
    setViewBox(win);
    const scale = scaleFor(svg, activeWin);

    const stroke = wp.hazardSeverity === 'red'
      ? '#ff5d5d'
      : wp.hazardSeverity === 'amber'
        ? '#f5b841'
        : '#7ce7ff';

    waypointGroup.appendChild(svgEl('line', {
      class: 'preview-waypoint-line',
      x1: wp.from.x,
      y1: wp.from.y,
      x2: wp.to.x,
      y2: wp.to.y,
      stroke,
      'stroke-width': 1.25,
      'stroke-dasharray': '3 4',
      'stroke-opacity': 0.65,
      'vector-effect': 'non-scaling-stroke',
    }));

    drawReticle(waypointGroup, wp.to.x, wp.to.y, scale, {
      className: 'preview-waypoint-marker',
      stroke,
      radius: 7,
      diamond: true,
    });

    drawPill(waypointGroup, wp.to.x, wp.to.y, wp.readout, scale, {
      className: 'preview-waypoint-pill',
      offsetY: -18,
      stroke,
    });

    return wp;
  };

  const updateCamera = (win) => {
    if (!win) return;
    setViewBox(win);
  };

  const clearHover = () => {
    clearGroup(moveGroup);
    clearGroup(rangeGroup);
    clearGroup(aimGroup);
  };

  const clear = () => {
    clearGroup(waypointGroup);
    clearHover();
  };

  const destroy = () => {
    clear();
    svg.remove?.();
  };

  return {
    showMove,
    showRange,
    showAim,
    showWaypoint,
    updateCamera,
    clear,
    clearHover,
    destroy,
    svg,
  };
};
