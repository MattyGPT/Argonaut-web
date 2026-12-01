import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PARALLAX_LAYERS,
  generateStarfield,
  mountBackdropCanvas,
  projectBackdropPoint,
} from '../ui/backdrop-canvas.js';

const makeCanvasContext = () => {
  const ops = [];
  return {
    ops,
    fillStyle: null,
    strokeStyle: null,
    globalAlpha: 1,
    lineWidth: 1,
    setTransform(...args) { ops.push(['setTransform', ...args]); },
    clearRect(...args) { ops.push(['clearRect', ...args]); },
    fillRect(...args) { ops.push(['fillRect', ...args]); },
    beginPath() { ops.push(['beginPath']); },
    arc(...args) { ops.push(['arc', ...args]); },
    fill() { ops.push(['fill']); },
    moveTo(...args) { ops.push(['moveTo', ...args]); },
    lineTo(...args) { ops.push(['lineTo', ...args]); },
    stroke() { ops.push(['stroke']); },
    save() { ops.push(['save']); },
    restore() { ops.push(['restore']); },
    createRadialGradient(...args) {
      ops.push(['createRadialGradient', ...args]);
      return { addColorStop() {} };
    },
  };
};

const makeMockDom = ({ width = 800, height = 600, dpr = 2 } = {}) => {
  const ctx = makeCanvasContext();
  const fieldEl = { id: 'map-field' };
  const children = [fieldEl];
  let observerCallback = null;
  let disconnected = false;
  let mapWidth = width;
  let mapHeight = height;

  const createCanvas = () => ({
    tagName: 'CANVAS',
    className: '',
    width: 0,
    height: 0,
    style: {},
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k); },
    getContext(kind) { return kind === '2d' ? ctx : null; },
    remove() {
      const idx = children.indexOf(this);
      if (idx >= 0) children.splice(idx, 1);
    },
  });

  const mapEl = {
    children,
    get clientWidth() { return mapWidth; },
    get clientHeight() { return mapHeight; },
    getBoundingClientRect: () => ({ width: mapWidth, height: mapHeight }),
    querySelector(sel) {
      if (sel === '#map-field') return fieldEl;
      if (sel === 'canvas.map-backdrop-canvas') return children.find((c) => c.className === 'map-backdrop-canvas') ?? null;
      return null;
    },
    insertBefore(node, ref) {
      const idx = children.indexOf(ref);
      if (idx >= 0) children.splice(idx, 0, node);
      else children.unshift(node);
    },
    appendChild(node) { children.push(node); },
  };

  class MockResizeObserver {
    constructor(cb) { observerCallback = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  }

  return {
    ctx,
    mapEl,
    fieldEl,
    MockResizeObserver,
    dpr,
    createCanvas,
    setSize(w, h) { mapWidth = w; mapHeight = h; },
    triggerResize() { observerCallback?.(); },
    isDisconnected: () => disconnected,
  };
};

test('generateStarfield is pure, deterministic, and creates 3 parallax depth layers + nebula dust washes', () => {
  const a = generateStarfield('war-alpha', 150);
  const b = generateStarfield('war-alpha', 150);
  const c = generateStarfield('war-beta', 150);

  assert.deepEqual(a, b, 'same seed yields identical starfield');
  assert.notDeepEqual(a.stars, c.stars, 'different seed yields distinct starfield');
  assert.deepEqual(PARALLAX_LAYERS, [0.12, 0.28, 0.52]);
  assert.equal(a.layers.length, 3);
  assert.deepEqual(a.layers.map((layer) => layer.parallax), [0.12, 0.28, 0.52]);
  assert.equal(a.stars.length, 150);
  assert.ok(a.washes.length >= 2 && a.washes.length <= 3, `expected 2-3 dust washes, got ${a.washes.length}`);

  for (const star of a.stars) {
    assert.ok(star.x >= 0 && star.x < 1, 'x normalized to [0, 1)');
    assert.ok(star.y >= 0 && star.y < 1, 'y normalized to [0, 1)');
    assert.ok(star.size > 0 && star.alpha > 0 && star.alpha <= 1);
    assert.ok(PARALLAX_LAYERS.includes(star.parallax));
  }
});

test('projectBackdropPoint shifts deeper layers more slowly than foreground layers and pins under reducedMotion', () => {
  const deep = { x: 0.5, y: 0.5, parallax: 0.12 };
  const near = { x: 0.5, y: 0.5, parallax: 0.52 };
  const originWin = { cx: 160, cy: 160, zoom: 2, gridSize: 320 };
  const pannedWin = { cx: 200, cy: 160, zoom: 2, gridSize: 320 };

  const deep0 = projectBackdropPoint(deep, originWin, 1000, 1000);
  const deep1 = projectBackdropPoint(deep, pannedWin, 1000, 1000);
  const near0 = projectBackdropPoint(near, originWin, 1000, 1000);
  const near1 = projectBackdropPoint(near, pannedWin, 1000, 1000);

  const deepShift = Math.abs(deep1.x - deep0.x);
  const nearShift = Math.abs(near1.x - near0.x);
  assert.ok(deepShift > 0, 'deep layer shifts when panning');
  assert.ok(nearShift > deepShift * 3.5, `foreground parallax (${nearShift.toFixed(1)}) outpaces deep layer (${deepShift.toFixed(1)})`);

  const reduced0 = projectBackdropPoint(near, originWin, 1000, 1000, { reducedMotion: true });
  const reduced1 = projectBackdropPoint(near, pannedWin, 1000, 1000, { reducedMotion: true });
  assert.deepEqual(reduced0, reduced1, 'reduced motion suppresses parallax shift');
});

test('mountBackdropCanvas mounts behind #map-field, scales by DPR, uses zero rAF loop, and supports Modern & Classic modes', () => {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  let rafCalls = 0;
  const dom = makeMockDom({ width: 640, height: 480, dpr: 2 });
  globalThis.document = { createElement: (tag) => (tag === 'canvas' ? dom.createCanvas() : {}) };
  globalThis.window = { devicePixelRatio: 2, matchMedia: () => ({ matches: false }) };
  globalThis.ResizeObserver = dom.MockResizeObserver;
  globalThis.requestAnimationFrame = () => { rafCalls += 1; return 1; };

  try {
    const controller = mountBackdropCanvas(dom.mapEl, { seed: 'canvas-test', count: 60 });
    assert.equal(dom.mapEl.children[0], controller.canvas, 'canvas inserts strictly before #map-field');
    assert.equal(dom.mapEl.children[1], dom.fieldEl);
    assert.equal(controller.canvas.className, 'map-backdrop-canvas');
    assert.equal(controller.canvas.style.pointerEvents, 'none');
    assert.equal(controller.canvas.getAttribute('aria-hidden'), 'true');

    const win = { cx: 160, cy: 160, zoom: 2, gridSize: 320 };
    controller.update(win, { seed: 'canvas-test', classic: false });
    assert.equal(controller.canvas.width, 1280, 'backing store scaled by DPR (640 * 2)');
    assert.equal(controller.canvas.height, 960, 'backing store scaled by DPR (480 * 2)');
    assert.equal(rafCalls, 0, 'zero continuous rAF loops started');
    const opsAfterFirst = dom.ctx.ops.length;
    assert.ok(dom.ctx.ops.some((op) => op[0] === 'arc'), 'modern mode draws stars');
    assert.ok(dom.ctx.ops.some((op) => op[0] === 'createRadialGradient'), 'modern mode draws vignette & nebula dust washes');

    // Identical update skips redundant redraw.
    controller.update(win, { seed: 'canvas-test', classic: false });
    assert.equal(dom.ctx.ops.length, opsAfterFirst, 'unchanged camera/options skips redraw');

    // Camera pan triggers redraw.
    controller.update({ cx: 185, cy: 170, zoom: 2, gridSize: 320 }, { seed: 'canvas-test', classic: false });
    assert.ok(dom.ctx.ops.length > opsAfterFirst, 'camera pan triggers fresh parallax draw');

    // Classic mode renders tactical grid + phosphor specks without nebula radial washes.
    dom.ctx.ops.length = 0;
    controller.update(win, { seed: 'canvas-test', classic: true });
    assert.ok(dom.ctx.ops.some((op) => op[0] === 'stroke'), 'classic mode draws tactical grid lines');
    assert.ok(!dom.ctx.ops.some((op) => op[0] === 'createRadialGradient'), 'classic mode omits modern nebula washes');

    // ResizeObserver updates backing store cleanly.
    dom.setSize(900, 600);
    dom.triggerResize();
    assert.equal(controller.canvas.width, 1800);
    assert.equal(controller.canvas.height, 1200);

    // Destroy disconnects observer and removes canvas.
    controller.destroy();
    assert.equal(dom.isDisconnected(), true, 'destroy disconnects ResizeObserver');
    assert.equal(dom.mapEl.children.includes(controller.canvas), false, 'destroy removes canvas from DOM');
    assert.equal(rafCalls, 0, 'still zero rAF loops across entire lifecycle');
  } finally {
    Object.assign(globalThis, prev);
  }
});
