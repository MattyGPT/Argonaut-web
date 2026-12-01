import { GRID_SIZE, REALTIME, SPREAD } from '../game/constants.js';
import { getShip, nebulaHides } from '../game/state.js';
import { snapshotKnowledge } from '../game/battle-records.js';
import { isOperation, operationVisible } from '../game/operations.js';
import { isTerminalEvent } from './battle-events.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TERMINAL_EFFECT_MS = 2500;
const BEAM_DURATION_MS = 420;
const IMPACT_DURATION_MS = 340;
const FLARE_DURATION_MS = 420;
const TORPEDO_DURATION_MS = 320;
const SPREAD_DURATION_MS = 300;
const BOOM_DURATION_MS = 560;
const SPLASH_DURATION_MS = 500;
const MOVE_DURATION_MS = 900;
const CALLOUT_DURATION_MS = 920;

/** Upper bound on concurrent transient FX nodes so dense salvos stay smooth. */
export const MAX_CONCURRENT_FX = 48;

/** Half the sprite box, less the silhouette's taper: where the plating sits. */
const HULL_EDGE_PX = 17;
/** Shield-arc flare radius around hull centre (hugs a 48px sprite's 24px radius). */
const FLARE_RADIUS_PX = 26;
/** Angular half-width of the shield-arc bow in radians (~71 deg total span). */
const FLARE_SPREAD = 0.62;
/** Constant screen-space projectile radii so ordnance reads cleanly at any zoom. */
const PHOTON_RADIUS_PX = 4;
const SPREAD_RADIUS_PX = 4.5;

/** The whole field, as a camera window — what a classic war always draws into. */
const FULL_FIELD = { minX: 0, minY: 0, size: GRID_SIZE };

/** Per-map FX state: one shared rAF loop, one transient element FIFO, zero leaks. */
const mapStates = new WeakMap();

const stateFor = (map) => {
  let state = mapStates.get(map);
  if (!state) {
    state = {
      svg: null,
      jobs: new Set(),
      transients: [],
      scheduled: false,
      scheduledRaf: null,
      tick: null,
    };
    mapStates.set(map, state);
  }
  return state;
};

const parseViewBox = (svg) => {
  const parts = (svg?.getAttribute?.('viewBox') ?? `0 0 ${GRID_SIZE} ${GRID_SIZE}`).split(/\s+/).map(Number);
  return {
    vx: Number.isFinite(parts[0]) ? parts[0] : 0,
    vy: Number.isFinite(parts[1]) ? parts[1] : 0,
    vw: Number.isFinite(parts[2]) && parts[2] > 0 ? parts[2] : GRID_SIZE,
    vh: Number.isFinite(parts[3]) && parts[3] > 0 ? parts[3] : GRID_SIZE,
  };
};

/**
 * Single batched read pass per frame: reads the SVG viewBox and box once, scans
 * ship/wreck nodes at most once, and measures only the hulls active FX reference.
 * Running all DOM reads before any attribute writes avoids forced reflows.
 */
const readFrameContext = (map, svg, jobs) => {
  const { vx, vy, vw, vh } = parseViewBox(svg);
  const box = svg?.getBoundingClientRect?.();
  const sx = vw / (box?.width || 800);
  const sy = vh / (box?.height || 800);
  const hullPoints = new Map();

  let neededIds = null;
  for (const job of jobs) {
    if (!job.ids) continue;
    for (const id of job.ids) {
      if (!id) continue;
      if (!neededIds) neededIds = new Set();
      neededIds.add(id);
    }
  }

  if (neededIds?.size && box?.width && box?.height && map?.querySelectorAll) {
    const nodes = map.querySelectorAll('.ship[data-ship-id], .wreck[data-ship-id]');
    for (const el of nodes) {
      const id = el.dataset?.shipId;
      if (!id || !neededIds.has(id) || hullPoints.has(id)) continue;
      const rect = el.getBoundingClientRect?.();
      if (!rect?.width || !rect.height) continue;
      hullPoints.set(id, {
        x: vx + ((rect.left + rect.width / 2 - box.left) / box.width) * vw,
        y: vy + ((rect.top + rect.height / 2 - box.top) / box.height) * vh,
      });
      if (hullPoints.size === neededIds.size) break;
    }
  }

  return { vx, vy, vw, vh, sx, sy, hullPoints };
};

const flushJobs = (map, now = performance.now()) => {
  const state = mapStates.get(map);
  if (!state || !state.jobs.size) return;
  const svg = state.svg && state.svg.isConnected !== false ? state.svg : map?.querySelector?.('svg.fx-layer');
  if (!svg) {
    state.jobs.clear();
    return;
  }
  state.svg = svg;
  const frame = readFrameContext(map, svg, state.jobs);
  for (const job of [...state.jobs]) {
    if (job.update(frame, now) === false) state.jobs.delete(job);
  }
};

const scheduleJobs = (map) => {
  const state = stateFor(map);
  if (!state.jobs.size || typeof requestAnimationFrame !== 'function') return;
  if (state.scheduled && state.scheduledRaf === requestAnimationFrame) return;
  state.scheduled = true;
  state.scheduledRaf = requestAnimationFrame;
  state.tick = (now) => {
    state.scheduled = false;
    state.scheduledRaf = null;
    flushJobs(map, typeof now === 'number' ? now : performance.now());
    if (state.jobs.size) scheduleJobs(map);
  };
  requestAnimationFrame(state.tick);
};

const addJob = (map, svg, job, now = performance.now()) => {
  const state = stateFor(map);
  state.svg = svg;
  state.jobs.add(job);
  // Synchronously place the element on the frame it is created so callers and
  // headless tests see valid geometry immediately without waiting for a tick.
  const frame = readFrameContext(map, svg, [job]);
  if (job.update(frame, now) === false) {
    state.jobs.delete(job);
    return;
  }
  scheduleJobs(map);
};

/** Track a transient SVG node against MAX_CONCURRENT_FX; evict oldest on overflow. */
const trackTransient = (map, node, durationMs, onRemove = null) => {
  const state = stateFor(map);
  let removed = false;
  const entry = {
    remove: () => {
      if (removed) return;
      removed = true;
      node.remove?.();
      onRemove?.();
      const index = state.transients.indexOf(entry);
      if (index >= 0) state.transients.splice(index, 1);
    },
  };
  while (state.transients.length >= MAX_CONCURRENT_FX) {
    state.transients[0].remove();
  }
  state.transients.push(entry);
  if (Number.isFinite(durationMs)) {
    setTimeout(() => entry.remove(), durationMs);
  }
  return entry;
};

export const updateEffectsCamera = (map, win) => {
  const svg = map?.querySelector?.('svg.fx-layer');
  if (!svg || !win) return;
  svg.setAttribute('viewBox', `${win.minX} ${win.minY} ${win.width ?? win.size} ${win.height ?? win.size}`);
  const state = mapStates.get(map);
  if (state) {
    state.svg = svg;
    if (state.jobs.size) flushJobs(map, performance.now());
  }
};

const layer = (map, win = FULL_FIELD) => {
  let el = map.querySelector('svg.fx-layer');
  if (!el) {
    el = document.createElementNS(SVG_NS, 'svg');
    el.setAttribute('class', 'fx-layer');
    el.setAttribute('preserveAspectRatio', 'none');
    map.appendChild(el);
  }
  // FX are drawn in world units, so the layer's viewBox is the camera window: beams,
  // trails, and bursts land on their hulls whether the view shows the whole field or
  // is zoomed into one corner of a wide Reimagined war.
  el.setAttribute('viewBox', `${win.minX} ${win.minY} ${win.width ?? win.size} ${win.height ?? win.size}`);
  stateFor(map).svg = el;
  return el;
};

const endpoint = (e) => {
  if (e.hit) return { x: e.x2, y: e.y2 };
  const dx = e.x2 - e.x1;
  const dy = e.y2 - e.y1;
  const len = Math.hypot(dx, dy) || 1;
  const off = 4;
  return { x: e.x2 + (-dy / len) * off, y: e.y2 + (dx / len) * off };
};

const hullOrFallback = (frame, id, fallback) => (id ? frame.hullPoints.get(id) ?? fallback : fallback);

/**
 * The point on a hull's edge facing the shooter, in world units. The bearing from
 * target back to shooter is the physical fact of which side was struck — the same
 * fact `struckArc` buckets into a name — so the impact and its flare land on the
 * quarter that actually took the volley instead of dead centre. Computed in screen
 * space and converted back, because the map's projection is not square.
 */
const struckPoint = (frame, from, to) => {
  const { sx, sy } = frame;
  const dx = (from.x - to.x) / sx;
  const dy = (from.y - to.y) / sy;
  const len = Math.hypot(dx, dy) || 1;
  return {
    x: to.x + (dx / len) * HULL_EDGE_PX * sx,
    y: to.y + (dy / len) * HULL_EDGE_PX * sy,
    angle: Math.atan2(dy, dx),
  };
};

const arcFlarePathD = (center, angle, sx, sy) => {
  const rx = FLARE_RADIUS_PX * sx;
  const ry = FLARE_RADIUS_PX * sy;
  const start = {
    x: center.x + Math.cos(angle - FLARE_SPREAD) * rx,
    y: center.y + Math.sin(angle - FLARE_SPREAD) * ry,
  };
  const end = {
    x: center.x + Math.cos(angle + FLARE_SPREAD) * rx,
    y: center.y + Math.sin(angle + FLARE_SPREAD) * ry,
  };
  return `M ${start.x} ${start.y} A ${rx} ${ry} 0 0 1 ${end.x} ${end.y}`;
};

const ambientSuffix = (ambient) => (ambient ? ' fx-ambient' : '');

const isReducedMotion = (options = {}) => (
  typeof options.reducedMotion === 'boolean'
    ? options.reducedMotion
    : Boolean(typeof globalThis.window?.matchMedia === 'function'
      && globalThis.window.matchMedia('(prefers-reduced-motion: reduce)').matches)
);

const isClassicPresentation = (options = {}) => (
  typeof options.classic === 'boolean'
    ? options.classic
    : Boolean(globalThis.document?.body?.classList?.contains?.('classic')
      || (options.game && !options.game.reimagined))
);

/**
 * Pure epistemic visibility check for one hull endpoint against `snapshotKnowledge`
 * and `nebulaHides` (plus `operationVisible` during operations).
 */
const shipVisibleToObserver = (game, observer, ship, knowledge, shipKnowledge) => {
  if (!ship) return false;
  if (knowledge.spectator) return true;
  if (!shipKnowledge?.visible) return false;
  if (observer && nebulaHides(game, observer, ship)) return false;
  if (isOperation(game) && observer && ship.faction !== observer.faction && !operationVisible(game, observer, ship)) {
    return false;
  }
  return true;
};

/**
 * Pure visibility & ambient-classification filter for combat FX events.
 *
 * - Terminal broadcasts and events touching `playerId` always render foregrounded (`ambient: false`).
 * - When `options.game` is supplied, mapper-visible non-nebula-hidden ally and enemy volleys
 *   also render live tagged as `ambient: true` — requiring BOTH endpoints of a directional volley
 *   to be visible so a hidden nebula shooter never leaks its position.
 * - When `options.visibleIds` (Set or iterable) is supplied without `options.game`, non-player
 *   volleys whose endpoints are inside `visibleIds` render as `ambient: true`.
 * - When neither `options.game` nor `options.visibleIds` is supplied, legacy player-only filtering
 *   applies for 100% backwards compatibility.
 */
export const filterVisibleEffects = (events, playerId, options = {}) => {
  if (!events?.length) return [];
  const game = options.game ?? null;
  const visibleIds = options.visibleIds
    ? (options.visibleIds instanceof Set ? options.visibleIds : new Set(options.visibleIds))
    : null;
  const observer = game ? getShip(game, playerId ?? game.playerShipId) : null;
  const records = Array.isArray(options.records) ? options.records : null;
  const usedRecords = records ? new Set() : null;

  const matchRecord = (e) => {
    if (!records || !e.hit || isTerminalEvent(e) || e.kind === 'explosion') return null;
    for (let i = 0; i < records.length; i += 1) {
      if (usedRecords.has(i)) continue;
      const rec = records[i];
      if (rec?.kind !== 'weapon-resolution') continue;
      if (rec.actorId === e.fromId && rec.targetId === e.toId && rec.payload?.weapon === e.kind && rec.payload?.result === 'hit') {
        usedRecords.add(i);
        return rec;
      }
    }
    return null;
  };

  const out = [];
  for (const e of events) {
    if (!e) continue;
    if (isTerminalEvent(e)) {
      out.push({ event: e, ambient: false, record: null });
      continue;
    }
    if (e.fromId === playerId || e.toId === playerId) {
      out.push({ event: e, ambient: false, record: matchRecord(e) });
      continue;
    }
    if (game) {
      const fromShip = e.fromId ? getShip(game, e.fromId) : null;
      const toShip = e.toId ? getShip(game, e.toId) : null;
      const knowledge = snapshotKnowledge(game, { actor: fromShip, target: toShip, kind: e.kind });
      const targetOk = shipVisibleToObserver(game, observer, toShip, knowledge, knowledge.target);
      if (e.kind === 'explosion') {
        if (targetOk) out.push({ event: e, ambient: true, record: null });
      } else {
        const actorOk = shipVisibleToObserver(game, observer, fromShip, knowledge, knowledge.actor);
        if (actorOk && targetOk) out.push({ event: e, ambient: true, record: matchRecord(e) });
      }
      continue;
    }
    if (visibleIds) {
      if (e.kind === 'explosion') {
        if (e.toId && visibleIds.has(e.toId)) out.push({ event: e, ambient: true, record: null });
      } else if (e.fromId && e.toId && visibleIds.has(e.fromId) && visibleIds.has(e.toId)) {
        out.push({ event: e, ambient: true, record: matchRecord(e) });
      }
    }
  }
  return out;
};

/**
 * Pure `snapshotKnowledge`-honest impact callout builder.
 * Emits a concise callout (`DISABLED`, `ARC BREACH`, `-24 SHD`, `-12 ION`, `-14 HULL`)
 * ONLY when target internals are authorized (own ship, friendly, spectator, or
 * scanned-visible) and callouts are not suppressed by `prefers-reduced-motion` or
 * Classic mode. Never leaks hidden enemy numbers.
 */
export const buildImpactCallout = (event, options = {}) => {
  if (!event || !event.hit || event.historical || isTerminalEvent(event) || event.kind === 'explosion') return null;
  if (options.callouts === false) return null;
  if (isReducedMotion(options)) return null;
  if (isClassicPresentation(options) && options.callouts !== true) return null;

  const game = options.game ?? null;
  const record = options.record ?? null;
  let internalsKnown = false;

  if (game) {
    const observer = getShip(game, options.playerId ?? game.playerShipId);
    const fromShip = event.fromId ? getShip(game, event.fromId) : null;
    const toShip = event.toId ? getShip(game, event.toId) : null;
    const k = snapshotKnowledge(game, { actor: fromShip, target: toShip, kind: event.kind });
    const visible = shipVisibleToObserver(game, observer, toShip, k, k.target);
    internalsKnown = Boolean(visible && (k.spectator || k.target?.own || k.target?.friendly || k.target?.scanned));
  } else if (record?.knowledge) {
    const k = record.knowledge;
    const seen = k.target;
    internalsKnown = Boolean(seen && (k.spectator || seen.own || seen.friendly || (seen.visible && seen.scanned)));
  } else if (options.playerId && event.toId === options.playerId) {
    internalsKnown = true;
  }

  if (!internalsKnown) return null;

  const conseq = record?.payload?.consequences ?? null;
  const before = conseq?.before ?? null;
  const after = conseq?.after ?? null;
  const delta = conseq?.delta ?? null;

  const disabledSystems = Array.isArray(event.disabledSystems)
    ? event.disabledSystems
    : (before?.systems && after?.systems
      ? Object.keys(before.systems).filter((name) => before.systems[name] > 0 && after.systems[name] === 0)
      : []);
  const disabled = Boolean(event.disabled) || disabledSystems.length > 0;

  const arc = event.arc ?? record?.payload?.arc ?? null;
  const penetratedInternals = Boolean(
    delta && ((delta.crew ?? 0) < 0 || Object.values(delta.systems ?? {}).some((d) => d < 0)),
  );
  const arcBreach = Boolean(event.arcBreach) || Boolean(
    arc && before?.arcs && after?.arcs && (
      (before.arcs[arc] > 0 && after.arcs[arc] === 0)
      || (before.arcs[arc] === 0 && penetratedInternals)
    ),
  );

  const shieldLoss = Number.isFinite(event.shieldLoss) && event.shieldLoss > 0
    ? Math.round(event.shieldLoss)
    : (Number.isFinite(delta?.shields) && delta.shields < 0 ? Math.round(Math.abs(delta.shields)) : 0);

  const rawDamage = Number.isFinite(event.damage) && event.damage > 0
    ? Math.round(event.damage)
    : (Number.isFinite(record?.payload?.damage) && record.payload.damage > 0 ? Math.round(record.payload.damage) : 0);

  if (disabled) {
    return { text: 'DISABLED', kind: 'disabled', targetId: event.toId ?? null };
  }
  if (arcBreach) {
    return { text: 'ARC BREACH', kind: 'breach', targetId: event.toId ?? null };
  }
  if (event.kind === 'ion' && (shieldLoss > 0 || rawDamage > 0)) {
    return { text: `-${shieldLoss || rawDamage} ION`, kind: 'ion', targetId: event.toId ?? null };
  }
  if (shieldLoss > 0) {
    return { text: `-${shieldLoss} SHD`, kind: 'shield', targetId: event.toId ?? null };
  }
  if (rawDamage > 0) {
    const bareHull = before?.shields === 0 || event.shieldLoss === 0;
    return bareHull
      ? { text: `-${rawDamage} HULL`, kind: 'hull', targetId: event.toId ?? null }
      : { text: `-${rawDamage} SHD`, kind: 'shield', targetId: event.toId ?? null };
  }
  return null;
};

/** Brief floating damage/breach/disabled callout anchored above the struck hull. */
const drawCallout = (svg, map, at, callout, frame, ambient = false) => {
  if (!callout?.text) return null;
  const label = document.createElementNS(SVG_NS, 'text');
  label.setAttribute('class', `fx-callout fx-callout-${callout.kind}${ambientSuffix(ambient)}`);
  label.setAttribute('data-callout-kind', callout.kind);
  label.setAttribute('aria-hidden', 'true');
  label.setAttribute('x', 0);
  label.setAttribute('y', -22);
  label.setAttribute('text-anchor', 'middle');
  label.setAttribute('font-size', 11);
  label.setAttribute('transform', `translate(${at.x} ${at.y}) scale(${frame.sx} ${frame.sy})`);
  label.textContent = callout.text;
  svg.appendChild(label);
  trackTransient(map, label, CALLOUT_DURATION_MS);
  return label;
};

/**
 * A shield-arc flare: a bow of light hugging the hull plating on the struck
 * quarter, centered on the target hull at FLARE_RADIUS_PX screen pixels so it
 * wraps outside the plating instead of floating off in vacuum. Drawn only for
 * aimed hits that name an arc (phasers, photons, spread primary).
 */
const drawArcFlare = (svg, map, e, center, angle, frame, ambient = false) => {
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', arcFlarePathD(center, angle, frame.sx, frame.sy));
  path.setAttribute('class', `fx-arcflare fx-arcflare-${e.kind}${ambientSuffix(ambient)}`);
  path.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.appendChild(path);
  const started = performance.now();
  let job = null;
  const entry = trackTransient(map, path, FLARE_DURATION_MS, () => {
    if (job) stateFor(map).jobs.delete(job);
  });
  if (!e.historical && e.toId) {
    job = {
      ids: [e.fromId, e.toId],
      update: (nextFrame, now) => {
        if (path.isConnected === false || now - started >= FLARE_DURATION_MS) {
          entry.remove();
          return false;
        }
        const liveCenter = hullOrFallback(nextFrame, e.toId, center);
        const liveFrom = hullOrFallback(nextFrame, e.fromId, { x: e.x1, y: e.y1 });
        const dx = (liveFrom.x - liveCenter.x) / nextFrame.sx;
        const dy = (liveFrom.y - liveCenter.y) / nextFrame.sy;
        const liveAngle = dx || dy ? Math.atan2(dy, dx) : angle;
        path.setAttribute('d', arcFlarePathD(liveCenter, liveAngle, nextFrame.sx, nextFrame.sy));
        return true;
      },
    };
    const state = stateFor(map);
    state.svg = svg;
    state.jobs.add(job);
    scheduleJobs(map);
  }
  return path;
};

/** A short ring where a beam landed, so hits read as impacts and not just lines. */
const drawImpact = (svg, map, at, ambient = false) => {
  const flash = document.createElementNS(SVG_NS, 'circle');
  flash.setAttribute('cx', at.x);
  flash.setAttribute('cy', at.y);
  flash.setAttribute('class', `fx-impact${ambientSuffix(ambient)}`);
  svg.appendChild(flash);
  trackTransient(map, flash, IMPACT_DURATION_MS);
  return flash;
};

const drawBeam = (svg, e, map, meta = {}) => {
  const ambient = Boolean(meta.ambient);
  const callout = meta.callout ?? null;
  if (e.historical) {
    const { sx, sy } = readFrameContext(map, svg, []);
    for (const [x, y, name, role] of [[e.x1, e.y1, e.actorName ?? 'Shooter', 'origin'], [e.x2, e.y2, e.targetName ?? 'Target', e.hit ? 'target' : 'aim']]) {
      const marker = document.createElementNS(SVG_NS, 'ellipse');
      marker.setAttribute('class', 'fx-historical-position');
      marker.setAttribute('cx', x);
      marker.setAttribute('cy', y);
      marker.setAttribute('rx', 4 * sx);
      marker.setAttribute('ry', 4 * sy);
      const label = document.createElementNS(SVG_NS, 'text');
      label.setAttribute('class', 'fx-historical-label');
      label.setAttribute('x', 6);
      label.setAttribute('y', -5);
      label.setAttribute('transform', `translate(${x} ${y}) scale(${sx} ${sy})`);
      label.setAttribute('font-size', 12);
      label.textContent = `${name} · recorded ${role}`;
      svg.appendChild(marker);
      svg.appendChild(label);
      trackTransient(map, marker, BEAM_DURATION_MS);
      trackTransient(map, label, BEAM_DURATION_MS);
    }
  }
  const line = document.createElementNS(SVG_NS, 'line');
  // Ion/EMP (round 22a) draws as its own arc-colored beam; phasers keep theirs.
  const beam = e.kind === 'ion' ? 'fx-ion' : 'fx-phaser';
  line.setAttribute('class', `${beam}${e.focus ? ' focused' : ''}${e.hit ? '' : ' miss'}${ambientSuffix(ambient)}`);
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.appendChild(line);
  const flash = e.hit ? drawImpact(svg, map, { x: e.x2, y: e.y2 }, ambient) : null;
  const started = performance.now();
  let flared = false;
  let calledOut = false;
  let job = null;
  trackTransient(map, line, BEAM_DURATION_MS, () => {
    if (job) stateFor(map).jobs.delete(job);
  });

  job = {
    ids: e.historical ? null : [e.fromId, e.toId],
    update: (frame, now) => {
      if (line.isConnected === false) return false;
      const from = e.historical ? { x: e.x1, y: e.y1 } : hullOrFallback(frame, e.fromId, { x: e.x1, y: e.y1 });
      const target = e.historical ? { x: e.x2, y: e.y2 } : hullOrFallback(frame, e.toId, { x: e.x2, y: e.y2 });
      const to = endpoint({ ...e, x1: from.x, y1: from.y, x2: target.x, y2: target.y });
      line.setAttribute('x1', from.x);
      line.setAttribute('y1', from.y);
      line.setAttribute('x2', to.x);
      line.setAttribute('y2', to.y);
      if (flash) {
        // An aimed hit that names an arc lands on the quarter that took it, and the
        // arc throws a flare hugging the plating; anything unaimed keeps the centre ring.
        const at = e.arc && !e.historical ? struckPoint(frame, from, to) : { ...to, angle: null };
        flash.setAttribute('cx', at.x);
        flash.setAttribute('cy', at.y);
        if (e.arc && !e.historical && !flared) {
          flared = true;
          drawArcFlare(svg, map, e, to, at.angle, frame, ambient);
        }
        if (callout && !e.historical && !calledOut) {
          calledOut = true;
          drawCallout(svg, map, to, callout, frame, ambient);
        }
      }
      if (e.historical) return false;
      return now - started < BEAM_DURATION_MS;
    },
  };
  addJob(map, svg, job, started);
};

const drawExplosion = (svg, map, e, small = false, ambient = false) => {
  const boom = document.createElementNS(SVG_NS, 'circle');
  boom.setAttribute('cx', e.x2);
  boom.setAttribute('cy', e.y2);
  boom.setAttribute('class', `fx-boom${small ? ' small' : ''}${ambientSuffix(ambient)}`);
  svg.appendChild(boom);
  trackTransient(map, boom, BOOM_DURATION_MS);
};

/** The splash ring a spread salvo draws at its impact, sized to the real radius. */
const drawSplash = (svg, map, at, ambient = false) => {
  const ring = document.createElementNS(SVG_NS, 'circle');
  ring.setAttribute('cx', at.x);
  ring.setAttribute('cy', at.y);
  ring.setAttribute('r', SPREAD.splashRadius);
  ring.setAttribute('class', `fx-splash${ambientSuffix(ambient)}`);
  ring.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.appendChild(ring);
  trackTransient(map, ring, SPLASH_DURATION_MS);
};

/**
 * Shared projectile runner for photon torpedoes and spread salvos.
 * Uses an ellipse scaled in screen pixels so warheads stay crisp and round at
 * every zoom and aspect ratio, anchors launch and impact to displayed hulls,
 * and fires the P3b shield-arc flare when an aimed warhead names its struck arc.
 */
const drawProjectile = (svg, e, map, { className, radiusPx, duration, splash = false, ambient = false, callout = null }) => {
  const dot = document.createElementNS(SVG_NS, 'ellipse');
  dot.setAttribute('class', `${className}${ambientSuffix(ambient)}`);
  svg.appendChild(dot);
  const start = performance.now();
  let launchFrom = null;
  let job = null;
  const entry = trackTransient(map, dot, duration + 200, () => {
    if (job) stateFor(map).jobs.delete(job);
  });

  job = {
    ids: e.historical ? null : [e.fromId, e.toId],
    update: (frame, now) => {
      if (dot.isConnected === false) return false;
      if (!launchFrom) {
        launchFrom = e.historical ? { x: e.x1, y: e.y1 } : hullOrFallback(frame, e.fromId, { x: e.x1, y: e.y1 });
      }
      const target = e.historical ? { x: e.x2, y: e.y2 } : hullOrFallback(frame, e.toId, { x: e.x2, y: e.y2 });
      const to = endpoint({ ...e, x1: launchFrom.x, y1: launchFrom.y, x2: target.x, y2: target.y });
      const t = Math.min(1, Math.max(0, (now - start) / duration));
      dot.setAttribute('cx', launchFrom.x + (to.x - launchFrom.x) * t);
      dot.setAttribute('cy', launchFrom.y + (to.y - launchFrom.y) * t);
      dot.setAttribute('rx', radiusPx * frame.sx);
      dot.setAttribute('ry', radiusPx * frame.sy);
      if (t < 1) return true;
      entry.remove();
      if (e.hit) {
        const at = e.arc && !e.historical ? struckPoint(frame, launchFrom, to) : { ...to, angle: null };
        if (splash) drawSplash(svg, map, to, ambient);
        drawExplosion(svg, map, { ...e, x2: at.x, y2: at.y }, true, ambient);
        if (e.arc && !e.historical) drawArcFlare(svg, map, e, to, at.angle, frame, ambient);
        if (callout && !e.historical) drawCallout(svg, map, to, callout, frame, ambient);
      }
      return false;
    },
  };
  addJob(map, svg, job, start);
};

const drawTorpedo = (svg, e, map, meta = {}) => drawProjectile(svg, e, map, {
  className: 'fx-photon',
  radiusPx: PHOTON_RADIUS_PX,
  duration: TORPEDO_DURATION_MS,
  splash: false,
  ambient: Boolean(meta.ambient),
  callout: meta.callout ?? null,
});

/**
 * Spread torpedoes (round 22c): a torpedo run to the impact, then — on a hit — an
 * expanding splash ring showing the area the salvo caught (the primary plus every
 * hull inside `SPREAD.splashRadius`), plus the struck-arc flare on the primary.
 */
const drawSpread = (svg, e, map, meta = {}) => drawProjectile(svg, e, map, {
  className: 'fx-spread',
  radiusPx: SPREAD_RADIUS_PX,
  duration: SPREAD_DURATION_MS,
  splash: true,
  ambient: Boolean(meta.ambient),
  callout: meta.callout ?? null,
});

const drawTerminal = (svg, event) => {
  const marker = document.createElementNS(SVG_NS, event.kind === 'destruction' ? 'circle' : 'g');
  marker.setAttribute('class', `fx-terminal-${event.kind}${event.faction ? ` ${event.faction}` : ''}`);
  marker.style?.setProperty('--terminal-duration', `${event.presentationDuration ?? TERMINAL_EFFECT_MS}ms`);
  if (event.kind === 'destruction') {
    marker.setAttribute('cx', event.x);
    marker.setAttribute('cy', event.y);
    marker.setAttribute('r', 1);
    marker.setAttribute('vector-effect', 'non-scaling-stroke');
  } else {
    const halo = document.createElementNS(SVG_NS, 'circle');
    halo.setAttribute('cx', event.x);
    halo.setAttribute('cy', event.y);
    halo.setAttribute('r', 3);
    halo.setAttribute('vector-effect', 'non-scaling-stroke');
    const flag = document.createElementNS(SVG_NS, 'path');
    flag.setAttribute('d', `M ${event.x} ${event.y + 3} V ${event.y - 3} L ${event.x + 3} ${event.y - 2} L ${event.x} ${event.y - 1}`);
    flag.setAttribute('vector-effect', 'non-scaling-stroke');
    marker.appendChild(halo);
    marker.appendChild(flag);
  }
  svg.appendChild(marker);
  setTimeout(() => marker.remove(), event.presentationDuration ?? TERMINAL_EFFECT_MS);
};

const draw = (svg, e, map, meta = {}) => {
  if (e.kind === 'phasers' || e.kind === 'ion') drawBeam(svg, e, map, meta);
  else if (e.kind === 'photons') drawTorpedo(svg, e, map, meta);
  else if (e.kind === 'spread') drawSpread(svg, e, map, meta);
  else if (e.kind === 'explosion') drawExplosion(svg, map, e, false, Boolean(meta.ambient));
  else if (isTerminalEvent(e)) drawTerminal(svg, e);
};

/**
 * Draws beams/torpedoes/explosions for shots involving the command ship, plus
 * (when `options.game` or `options.visibleIds` is provided) mapper-visible,
 * non-nebula-hidden ally and enemy fleet volleys tagged with `.fx-ambient`, and
 * `snapshotKnowledge`-honest `.fx-callout` damage tags.
 */
export const playEffects = (events, map, playerId, win = FULL_FIELD, options = {}) => {
  if (!map || !events?.length) return;
  const entries = filterVisibleEffects(events, playerId, options);
  if (!entries.length) return;
  const svg = layer(map, win);
  let foregroundIdx = 0;
  let ambientIdx = 0;
  for (const entry of entries) {
    const { event, ambient, record } = entry;
    if (isTerminalEvent(event)) {
      draw(svg, event, map);
      continue;
    }
    const callout = buildImpactCallout(event, { ...options, playerId, record });
    const delay = ambient
      ? Math.min(600, ambientIdx * 90)
      : foregroundIdx * 160;
    if (ambient) ambientIdx += 1;
    else foregroundIdx += 1;
    setTimeout(() => draw(svg, event, map, { ambient, callout }), delay);
  }
};

/**
 * A fading dashed line from where a hull was to where it is now, so a repositioning
 * stays legible after the ship has finished gliding.
 */
export const drawMove = (map, from, to, win = FULL_FIELD) => {
  if (!map) return;
  const svg = layer(map, win);
  const line = document.createElementNS(SVG_NS, 'line');
  line.setAttribute('x1', from.x);
  line.setAttribute('y1', from.y);
  line.setAttribute('x2', to.x);
  line.setAttribute('y2', to.y);
  line.setAttribute('class', 'fx-move');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.appendChild(line);
  trackTransient(map, line, MOVE_DURATION_MS);
};

/**
 * Replays a whole round: every ship's volleys, not only the ones that touched you,
 * paced slowly enough to follow. Returns how long the replay runs, in milliseconds.
 * Round 32: a real-time round's events carry `simTime` stamps, and a stamped
 * timeline replays on the war clock — the gaps between volleys are the real
 * gaps (clamped to stay watchable). Unstamped events keep the fixed step.
 */
export const replayEffects = (events, map, stepMs = 420, win = FULL_FIELD) => {
  if (!map || !events?.length) return 0;
  const svg = layer(map, win);
  const state = stateFor(map);
  state.jobs.clear();
  state.transients.length = 0;
  svg.innerHTML = '';
  if (!events.every((e) => e.simTime != null)) {
    events.forEach((e, i) => setTimeout(() => draw(svg, e, map), i * stepMs));
    return events.length * stepMs;
  }
  let at = 0;
  events.forEach((e, i) => {
    if (i > 0) {
      at += Math.max(60, Math.min(2400, (e.simTime - events[i - 1].simTime) * REALTIME.msPerStardate));
    }
    const fire = at;
    setTimeout(() => draw(svg, e, map), fire);
  });
  return at + stepMs;
};
