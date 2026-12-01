/**
 * DPR-scaled atmospheric parallax starfield & Classic CRT grid backdrop.
 *
 * Pure presentation layer: consumes zero gameplay RNG (all coordinates, tints,
 * and dust washes are derived from FNV-1a hashes of the war seed), mutates zero
 * game state, and runs ZERO continuous animation loops — it redraws strictly on
 * demand when `update(win, opts)` or `resize()` is called.
 */
import { GRID_SIZE } from '../game/constants.js';

export const PARALLAX_LAYERS = Object.freeze([0.12, 0.28, 0.52]);

const DEFAULT_STAR_COUNT = 180;

const STAR_PALETTE = Object.freeze([
  '#d4ecff', // ice blue
  '#eaf4ff', // blue-white
  '#ffffff', // crisp white
  '#fff5e4', // warm ivory
  '#ffe2b8', // soft amber
  '#d8d4ff', // cool lavender
]);

const WASH_PALETTE = Object.freeze([
  { r: 24, g: 72, b: 122 },  // deep cerulean dust
  { r: 58, g: 44, b: 112 },  // faint indigo-violet wash
  { r: 18, g: 82, b: 96 },   // deep pelagic teal
  { r: 74, g: 52, b: 92 },   // muted plum nebula
]);

/** FNV-1a 32-bit hash. Pure, deterministic across runs and platforms, zero RNG. */
const fnv1a = (text) => {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

/** Extract a deterministic unit float in [0, 1) from a hash bit-slice. */
const unit = (seed, shift = 0) => ((seed >>> shift) & 0x3ff) / 1024;

/** Wrap any finite number into [0, 1). */
const wrap01 = (value) => ((value % 1) + 1) % 1;

/**
 * Pure deterministic starfield & deep-space dust wash generator.
 * Produces 3 depth layers with parallax factors `0.12`, `0.28`, and `0.52`,
 * cool/warm stellar tints and sizes, plus 2–3 subtle deep-space nebula dust washes.
 */
export const generateStarfield = (seed = 'argonaut', count = DEFAULT_STAR_COUNT) => {
  const safeSeed = String(seed ?? 'argonaut');
  const total = Math.max(0, Math.floor(Number.isFinite(Number(count)) ? Number(count) : DEFAULT_STAR_COUNT));

  // Distribute stars across deep (50%), mid (33%), and near (17%) layers.
  const deepCount = Math.round(total * 0.5);
  const midCount = Math.round(total * 0.33);
  const nearCount = Math.max(0, total - deepCount - midCount);
  const counts = [deepCount, midCount, nearCount];

  const layerConfigs = [
    { depth: 0, parallax: PARALLAX_LAYERS[0], minSize: 0.55, maxSize: 1.0, minAlpha: 0.24, maxAlpha: 0.52 },
    { depth: 1, parallax: PARALLAX_LAYERS[1], minSize: 0.85, maxSize: 1.45, minAlpha: 0.38, maxAlpha: 0.72 },
    { depth: 2, parallax: PARALLAX_LAYERS[2], minSize: 1.15, maxSize: 1.95, minAlpha: 0.58, maxAlpha: 0.94 },
  ];

  const stars = [];
  const layers = layerConfigs.map((cfg, layerIndex) => {
    const layerStars = [];
    const n = counts[layerIndex];
    for (let i = 0; i < n; i += 1) {
      const h1 = fnv1a(`${safeSeed}#star#${layerIndex}#${i}#a`);
      const h2 = fnv1a(`${safeSeed}#star#${layerIndex}#${i}#b`);
      const x = unit(h1, 0);
      const y = unit(h1, 10);
      const size = Number((cfg.minSize + unit(h1, 20) * (cfg.maxSize - cfg.minSize)).toFixed(3));
      const alpha = Number((cfg.minAlpha + unit(h2, 0) * (cfg.maxAlpha - cfg.minAlpha)).toFixed(3));
      const color = STAR_PALETTE[h2 % STAR_PALETTE.length];
      const glint = layerIndex === 2 && unit(h2, 12) > 0.78;
      const star = Object.freeze({
        x,
        y,
        size,
        alpha,
        color,
        layer: cfg.depth,
        parallax: cfg.parallax,
        glint,
      });
      layerStars.push(star);
      stars.push(star);
    }
    return Object.freeze({
      depth: cfg.depth,
      parallax: cfg.parallax,
      stars: Object.freeze(layerStars),
    });
  });

  // 2–3 subtle deep-space nebula dust washes.
  const rootHash = fnv1a(`${safeSeed}#washes`);
  const washCount = 2 + (rootHash % 2);
  const washes = [];
  for (let i = 0; i < washCount; i += 1) {
    const hw = fnv1a(`${safeSeed}#wash#${i}`);
    const palette = WASH_PALETTE[(hw >>> 3) % WASH_PALETTE.length];
    washes.push(Object.freeze({
      x: unit(hw, 0),
      y: unit(hw, 10),
      radius: Number((0.28 + unit(hw, 20) * 0.2).toFixed(3)),
      r: palette.r,
      g: palette.g,
      b: palette.b,
      innerAlpha: Number((0.045 + unit(fnv1a(`${safeSeed}#washa#${i}`), 0) * 0.04).toFixed(3)),
      parallax: Number((0.15 + i * 0.03).toFixed(2)),
    }));
  }

  return Object.freeze({
    seed: safeSeed,
    count: total,
    layers: Object.freeze(layers),
    stars: Object.freeze(stars),
    washes: Object.freeze(washes),
  });
};

/**
 * Pure camera-to-screen parallax projection for a normalized backdrop point.
 * Shifts smoothly with camera `(cx, cy, zoom)` proportional to `point.parallax`,
 * tiling seamlessly across any sector size. Under `reducedMotion`, parallax
 * displacement is suppressed so the backdrop remains completely still.
 */
export const projectBackdropPoint = (point, win, width, height, { reducedMotion = false } = {}) => {
  const safeWidth = Math.max(0, Number(width) || 0);
  const safeHeight = Math.max(0, Number(height) || 0);
  if (reducedMotion || !win) {
    return {
      x: wrap01(point.x) * safeWidth,
      y: wrap01(point.y) * safeHeight,
      scale: 1,
    };
  }
  const grid = Number.isFinite(win.gridSize) && win.gridSize > 0 ? win.gridSize : GRID_SIZE;
  const cx = Number.isFinite(win.cx) ? win.cx : grid / 2;
  const cy = Number.isFinite(win.cy) ? win.cy : grid / 2;
  const zoom = Number.isFinite(win.zoom) && win.zoom > 0 ? win.zoom : 1;
  const p = Number.isFinite(point.parallax) ? point.parallax : PARALLAX_LAYERS[0];

  const zoomFactor = 1 + Math.max(0, zoom - 1) * p * 0.25;
  const dxNorm = (cx - grid / 2) / grid;
  const dyNorm = (cy - grid / 2) / grid;

  const u = wrap01((point.x - 0.5) * zoomFactor - dxNorm * p * zoomFactor + 0.5);
  const v = wrap01((point.y - 0.5) * zoomFactor - dyNorm * p * zoomFactor + 0.5);
  return {
    x: u * safeWidth,
    y: v * safeHeight,
    scale: zoomFactor,
  };
};

const prefersReducedMotion = () => Boolean(
  typeof globalThis.window?.matchMedia === 'function'
  && globalThis.window.matchMedia('(prefers-reduced-motion: reduce)').matches,
);

const devicePixelRatioOf = () => {
  const raw = Number(globalThis.window?.devicePixelRatio);
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(3, Math.max(1, raw));
};

const renderModernBackdrop = (ctx, width, height, field, win, reducedMotion) => {
  // Deep-space vignette base cleanly replaces static CSS dot backgrounds.
  const cx = width * 0.5;
  const cy = height * 0.5;
  const outer = Math.max(1, Math.hypot(width, height) * 0.65);
  const bg = ctx.createRadialGradient?.(cx, cy, 0, cx, cy, outer);
  if (bg) {
    bg.addColorStop(0, '#09182b');
    bg.addColorStop(0.6, '#05101e');
    bg.addColorStop(1, '#030812');
    ctx.fillStyle = bg;
  } else {
    ctx.fillStyle = '#05101e';
  }
  ctx.fillRect(0, 0, width, height);

  // Subtle deep-space nebula dust washes.
  const minDim = Math.min(width, height);
  for (const wash of field.washes) {
    const pos = projectBackdropPoint(wash, win, width, height, { reducedMotion });
    const radius = Math.max(16, wash.radius * minDim * (0.95 + (pos.scale - 1) * 0.4));
    const grad = ctx.createRadialGradient?.(pos.x, pos.y, 0, pos.x, pos.y, radius);
    if (!grad) continue;
    grad.addColorStop(0, `rgba(${wash.r}, ${wash.g}, ${wash.b}, ${wash.innerAlpha})`);
    grad.addColorStop(0.55, `rgba(${wash.r}, ${wash.g}, ${wash.b}, ${(wash.innerAlpha * 0.42).toFixed(4)})`);
    grad.addColorStop(1, `rgba(${wash.r}, ${wash.g}, ${wash.b}, 0)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }

  // Three parallax star layers (deep -> mid -> near).
  for (const layer of field.layers) {
    for (const star of layer.stars) {
      const pos = projectBackdropPoint(star, win, width, height, { reducedMotion });
      ctx.save?.();
      ctx.globalAlpha = star.alpha;
      ctx.fillStyle = star.color;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, star.size, 0, Math.PI * 2);
      ctx.fill();
      if (star.glint) {
        const arm = star.size * 2.6;
        ctx.globalAlpha = star.alpha * 0.45;
        ctx.strokeStyle = star.color;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(pos.x - arm, pos.y);
        ctx.lineTo(pos.x + arm, pos.y);
        ctx.moveTo(pos.x, pos.y - arm);
        ctx.lineTo(pos.x, pos.y + arm);
        ctx.stroke();
      }
      ctx.restore?.();
    }
  }
};

const renderClassicBackdrop = (ctx, width, height, field) => {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);

  // Crisp 10x10 phosphor tactical grid aligned to Classic 0..100 coordinates.
  const divisions = 10;
  ctx.save?.();
  ctx.lineWidth = 1;
  for (let i = 1; i < divisions; i += 1) {
    const x = Math.round((width * i) / divisions) + 0.5;
    const y = Math.round((height * i) / divisions) + 0.5;
    const center = i === 5;
    ctx.strokeStyle = center ? 'rgba(56, 255, 56, 0.26)' : 'rgba(28, 128, 28, 0.24)';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Subtle sparse phosphor star specks (every 4th deep/mid star, static).
  let drawn = 0;
  for (let i = 0; i < field.stars.length; i += 4) {
    const star = field.stars[i];
    if (drawn >= 42) break;
    drawn += 1;
    ctx.globalAlpha = Math.min(0.42, star.alpha * 0.55);
    ctx.fillStyle = star.layer === 2 ? '#8aff8a' : '#38ff38';
    const px = Math.round(star.x * width);
    const py = Math.round(star.y * height);
    const sz = star.layer === 2 ? 1.5 : 1;
    ctx.fillRect(px, py, sz, sz);
  }
  ctx.restore?.();
};

/**
 * Mounts a DPR-scaled, pointer-events-none `<canvas class="map-backdrop-canvas">`
 * behind `#map-field` inside `mapEl`. Redraws strictly on `update(win, opts)` or
 * `resize()` with zero continuous `requestAnimationFrame` loop.
 */
export const mountBackdropCanvas = (mapEl, mountOpts = {}) => {
  const noop = { update: () => {}, resize: () => {}, destroy: () => {}, canvas: null };
  if (!mapEl || typeof globalThis.document?.createElement !== 'function') return noop;

  const existing = mapEl.querySelector?.('canvas.map-backdrop-canvas');
  const canvas = existing ?? globalThis.document.createElement('canvas');
  canvas.className = 'map-backdrop-canvas';
  canvas.setAttribute?.('aria-hidden', 'true');
  if (canvas.style) {
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    canvas.style.zIndex = '0';
    canvas.style.display = 'block';
  }

  if (!existing) {
    const fieldEl = mapEl.querySelector?.('#map-field');
    if (fieldEl && typeof mapEl.insertBefore === 'function') {
      mapEl.insertBefore(canvas, fieldEl);
    } else if (typeof mapEl.prepend === 'function') {
      mapEl.prepend(canvas);
    } else {
      mapEl.appendChild?.(canvas);
    }
  }

  const ctx = canvas.getContext?.('2d') ?? null;
  let cssWidth = 0;
  let cssHeight = 0;
  let dpr = 1;
  let destroyed = false;
  let lastWin = null;
  let lastOpts = {
    seed: mountOpts.seed ?? 'argonaut',
    count: mountOpts.count ?? DEFAULT_STAR_COUNT,
    classic: Boolean(mountOpts.classic),
    reducedMotion: mountOpts.reducedMotion,
  };
  let lastSignature = null;
  let cachedField = generateStarfield(lastOpts.seed, lastOpts.count);

  const measure = () => {
    const rect = mapEl.getBoundingClientRect?.();
    const w = Math.max(0, Math.round(mapEl.clientWidth || rect?.width || 0));
    const h = Math.max(0, Math.round(mapEl.clientHeight || rect?.height || 0));
    const nextDpr = devicePixelRatioOf();
    const changed = w !== cssWidth || h !== cssHeight || nextDpr !== dpr;
    if (changed && w > 0 && h > 0) {
      cssWidth = w;
      cssHeight = h;
      dpr = nextDpr;
      canvas.width = Math.max(1, Math.round(cssWidth * dpr));
      canvas.height = Math.max(1, Math.round(cssHeight * dpr));
    }
    return changed;
  };

  const paint = (force = false) => {
    if (destroyed || !ctx) return;
    const resized = measure();
    if (cssWidth <= 0 || cssHeight <= 0) return;

    const seed = String(lastOpts.seed ?? 'argonaut');
    const count = lastOpts.count ?? DEFAULT_STAR_COUNT;
    if (cachedField.seed !== seed || cachedField.count !== count) {
      cachedField = generateStarfield(seed, count);
    }

    const classic = Boolean(lastOpts.classic);
    const reducedMotion = typeof lastOpts.reducedMotion === 'boolean'
      ? lastOpts.reducedMotion
      : prefersReducedMotion();

    const sig = [
      cssWidth,
      cssHeight,
      dpr,
      seed,
      count,
      classic ? 1 : 0,
      reducedMotion ? 1 : 0,
      classic || reducedMotion ? 'static' : `${lastWin?.cx ?? ''}:${lastWin?.cy ?? ''}:${lastWin?.zoom ?? ''}:${lastWin?.gridSize ?? ''}`,
    ].join('|');

    if (!force && !resized && sig === lastSignature) return;
    lastSignature = sig;

    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else if (typeof ctx.resetTransform === 'function') {
      ctx.resetTransform();
      ctx.scale?.(dpr, dpr);
    }

    ctx.clearRect?.(0, 0, cssWidth, cssHeight);
    if (classic) {
      renderClassicBackdrop(ctx, cssWidth, cssHeight, cachedField);
    } else {
      renderModernBackdrop(ctx, cssWidth, cssHeight, cachedField, lastWin, reducedMotion);
    }
  };

  let observer = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    observer = new globalThis.ResizeObserver(() => {
      paint(false);
    });
    observer.observe(mapEl);
  }

  const update = (win, opts = {}) => {
    if (destroyed) return;
    lastWin = win ?? lastWin;
    lastOpts = {
      ...lastOpts,
      ...opts,
    };
    paint(false);
  };

  const resize = () => {
    if (destroyed) return;
    paint(true);
  };

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    observer?.disconnect?.();
    observer = null;
    canvas.remove?.();
  };

  return { update, resize, destroy, canvas };
};
