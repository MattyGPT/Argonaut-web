import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, getShip, movementCapacity, sensorRange } from '../game/state.js';
import { RANGES, TERRAIN } from '../game/constants.js';
import { establishMaintainedTow } from '../game/maintained-tow.js';
import {
  computeAimPreview,
  computeMovePreview,
  computeRangeRing,
  computeWaypointPreview,
  createMapPreview,
} from '../ui/map-preview.js';

const makeSvgNode = (tag) => {
  const attrs = new Map();
  const node = {
    tagName: tag,
    children: [],
    style: {},
    textContent: '',
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k); },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...items) { this.children = [...items]; },
    querySelector(sel) {
      const m = sel.match(/^([a-z]+)?\.([\w-]+)$/);
      if (!m) return null;
      const [, wantTag, wantCls] = m;
      const walk = (list) => {
        for (const el of list) {
          const cls = (el.getAttribute('class') ?? '').split(/\s+/);
          if ((!wantTag || el.tagName === wantTag) && cls.includes(wantCls)) return el;
          const nested = walk(el.children ?? []);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this.children);
    },
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
    remove() { this.removed = true; },
  };
  return node;
};

test('computeMovePreview clamps to movementCapacity, flags asteroids/ion-storm core hazards, and mutates nothing', () => {
  const base = createGame({ seed: 'preview-move', reimagined: true });
  const actor = getShip(base, base.playerShipId);
  const cap = movementCapacity(base, actor);
  const game = {
    ...base,
    terrain: [
      { id: 'ast-1', type: 'asteroids', x: actor.x + 20, y: actor.y, radius: 10 },
      { id: 'ion-1', type: 'ion-storm', x: actor.x, y: actor.y + 30, radius: 20 },
    ],
  };
  const snapshot = JSON.stringify(game);
  const rngBefore = game.randomStep;

  // Point far past capacity clamps cleanly within movementCapacity.
  const far = computeMovePreview(game, { x: actor.x + cap + 80, y: actor.y });
  assert.ok(far);
  assert.equal(far.clamped, true);
  assert.ok(far.distance <= cap + 1e-6, `distance ${far.distance} <= capacity ${cap}`);
  assert.match(far.readout, /u · \(\d+, \d+\)/);

  // Landing inside asteroids yields amber hazard.
  const ast = computeMovePreview(game, { x: actor.x + 20, y: actor.y });
  assert.equal(ast.hazardSeverity, 'amber');
  assert.ok(ast.hazards.some((h) => h.type === 'asteroids'));

  // Landing inside ion storm core (within radius * TERRAIN.ionStormCore) yields red hazard.
  const core = computeMovePreview(game, { x: actor.x, y: actor.y + 30 });
  assert.equal(core.hazardSeverity, 'red');
  assert.ok(core.hazards.some((h) => h.type === 'ion-storm-core'));

  // Outer ring of ion storm is NOT core.
  const ringOffset = 20 * (TERRAIN.ionStormCore + 0.25);
  const ring = computeMovePreview(game, { x: actor.x, y: actor.y + 30 - ringOffset });
  assert.equal(ring.hazardSeverity, null);

  // Purity & zero RNG.
  assert.equal(JSON.stringify(game), snapshot);
  assert.equal(game.randomStep, rngBefore);
});

test('computeMovePreview includes paired tug and towed-ship ghost positions via maintainedTowMove', () => {
  const base = createGame({ seed: 'preview-tow', reimagined: true });
  const actor = getShip(base, base.playerShipId);
  const ally = base.ships.find((s) => s.faction === actor.faction && s.id !== actor.id && s.className !== 'Starbase');
  const staged = {
    ...base,
    terrain: [{ id: 'ast-tow', type: 'asteroids', x: actor.x + 25, y: actor.y + 10, radius: 8 }],
    ships: base.ships.map((s) => {
      if (s.id === actor.id) return { ...s, x: 100, y: 100 };
      if (s.id === ally.id) return { ...s, x: 100, y: 110 };
      return s;
    }),
  };
  const { game: towed, error } = establishMaintainedTow(staged, getShip(staged, actor.id), getShip(staged, ally.id));
  assert.equal(error, undefined);

  const preview = computeMovePreview(towed, { x: 112, y: 100 });
  assert.ok(preview?.tow, 'maintained tow ghost pair is populated');
  assert.equal(preview.tow.tugId, actor.id);
  assert.equal(preview.tow.targetId, ally.id);
  assert.equal(preview.tow.tugTo.x, 112);
  assert.equal(preview.tow.tugTo.y, 100);
  assert.equal(preview.tow.targetTo.x, 112);
  assert.equal(preview.tow.targetTo.y, 110);
});

test('computeRangeRing computes exact weapon, sensor, transporter, tractor, and engine radii', () => {
  const game = createGame({ seed: 'preview-ranges', reimagined: true });
  const actor = getShip(game, game.playerShipId);

  assert.equal(computeRangeRing(game, 'phasers').radius, RANGES.phasers);
  assert.equal(computeRangeRing(game, 'photons').radius, RANGES.photons);
  assert.equal(computeRangeRing(game, 'spread').radius, RANGES.spread);
  assert.equal(computeRangeRing(game, 'tractor').radius, RANGES.tractor);
  assert.equal(computeRangeRing(game, 'transporter').radius, sensorRange(game, actor, 'transporter'));
  assert.equal(computeRangeRing(game, 'transport').weapon, 'transporter');
  assert.equal(computeRangeRing(game, 'scanner').radius, sensorRange(game, actor, 'scanner'));
  assert.equal(computeRangeRing(game, 'mapper').radius, sensorRange(game, actor, 'mapper'));
  assert.equal(computeRangeRing(game, 'engines').radius, movementCapacity(game, actor));
  const artillery = game.ships.find((s) => s.faction === actor.faction && s.className === 'Artillery');
  if (artillery) {
    assert.equal(computeRangeRing({ ...game, playerShipId: artillery.id }, 'ion').radius, RANGES.ion);
  }
  assert.equal(computeRangeRing(game, 'unknown-gun'), null);
});

test('computeAimPreview enforces strict snapshotKnowledge epistemic honesty and surfaces struck arc + hit%', () => {
  const base = createGame({ seed: 'preview-aim', reimagined: true });
  const actor = getShip(base, base.playerShipId);
  const foe = base.ships.find((s) => s.faction !== actor.faction && s.status === 'active');

  // Unseen distant or nebula-hidden enemy returns null (zero leakage).
  const hiddenGame = {
    ...base,
    terrain: [{ id: 'neb-1', type: 'nebula', x: actor.x + 20, y: actor.y, radius: 12 }],
    ships: base.ships.map((s) => (s.id === foe.id ? { ...s, x: actor.x + 20, y: actor.y, facing: 180 } : s)),
  };
  assert.equal(computeAimPreview(hiddenGame, foe.id, 'phasers'), null, 'nebula-hidden enemy leaks nothing');

  // Visible unscanned enemy shows hit% and struck arc, but hides live shield pool.
  const visibleGame = {
    ...base,
    terrain: [],
    ships: base.ships.map((s) => (s.id === foe.id ? { ...s, x: actor.x + 15, y: actor.y, facing: 180 } : s)),
  };
  const unscanned = computeAimPreview(visibleGame, foe.id, 'phasers');
  assert.ok(unscanned);
  assert.equal(unscanned.struckArc, 'fore');
  assert.equal(unscanned.internalsKnown, false);
  assert.equal(unscanned.struckArcShields, null, 'unscanned enemy shield numbers are withheld');
  assert.ok(unscanned.hitPercent > 0 && unscanned.hitPercent < 100);
  assert.match(unscanned.pillText, /\d+% · Fore$/);

  // Scanned visible enemy reveals struck arc shields cleanly.
  const scannedGame = { ...visibleGame, scanned: { ...visibleGame.scanned, [foe.id]: true } };
  const scanned = computeAimPreview(scannedGame, foe.id, 'phasers');
  assert.equal(scanned.internalsKnown, true);
  assert.ok(Number.isFinite(scanned.struckArcShields));
  assert.match(scanned.pillText, /\d+% · Fore \d+\/\d+/);
});

test('computeWaypointPreview computes real-time course and ETA only when dest is set', () => {
  const turnBased = createGame({ seed: 'preview-wp-tb', reimagined: true });
  assert.equal(computeWaypointPreview(turnBased), null);

  const rt = createGame({ seed: 'preview-wp-rt', reimagined: true, realtime: true });
  const actor = getShip(rt, rt.playerShipId);
  assert.equal(computeWaypointPreview(rt), null, 'no waypoint when dest is unset');

  const plotted = {
    ...rt,
    ships: rt.ships.map((s) => (s.id === actor.id ? { ...s, dest: { x: actor.x + 40, y: actor.y + 30 } } : s)),
  };
  const wp = computeWaypointPreview(plotted);
  assert.ok(wp);
  assert.equal(Math.round(wp.distance), 50);
  assert.ok(wp.eta > 0);
  assert.match(wp.etaText, /^ETA /);
});

test('createMapPreview SVG overlay renders move/range/aim/waypoint and clearHover preserves persistent waypoint', () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElementNS: (_ns, tag) => makeSvgNode(tag) };
  const mapEl = {
    children: [],
    querySelector(sel) {
      if (sel === 'svg.map-preview-layer') return this.children.find((c) => c.getAttribute('class') === 'map-preview-layer') ?? null;
      return null;
    },
    appendChild(child) { this.children.push(child); },
  };

  try {
    const rt = createGame({ seed: 'preview-dom', reimagined: true, realtime: true });
    const actor = getShip(rt, rt.playerShipId);
    const foe = rt.ships.find((s) => s.faction !== actor.faction && s.status === 'active');
    const staged = {
      ...rt,
      terrain: [],
      ships: rt.ships.map((s) => {
        if (s.id === actor.id) return { ...s, x: 100, y: 100, dest: { x: 150, y: 100 } };
        if (s.id === foe.id) return { ...s, x: 120, y: 100, facing: 180 };
        return s;
      }),
    };
    const win = { minX: 50, minY: 50, width: 160, height: 120 };
    const controller = createMapPreview(mapEl);

    assert.ok(controller.showWaypoint(staged, win));
    assert.ok(controller.showRange(staged, 'phasers', win));
    assert.ok(controller.showMove(staged, { x: 125, y: 115 }, win));
    assert.ok(controller.showAim(staged, foe.id, 'phasers', win));

    const wpGroup = controller.svg.querySelector('g.preview-waypoint-group');
    const rangeGroup = controller.svg.querySelector('g.preview-range-group');
    const moveGroup = controller.svg.querySelector('g.preview-move-group');
    const aimGroup = controller.svg.querySelector('g.preview-aim-group');

    assert.ok(wpGroup.children.length > 0);
    assert.ok(rangeGroup.children.length > 0);
    assert.ok(moveGroup.children.length > 0);
    assert.ok(aimGroup.children.length > 0);
    assert.equal(controller.svg.getAttribute('viewBox'), '50 50 160 120');

    controller.clearHover();
    assert.equal(rangeGroup.children.length, 0, 'clearHover clears range');
    assert.equal(moveGroup.children.length, 0, 'clearHover clears move');
    assert.equal(aimGroup.children.length, 0, 'clearHover clears aim');
    assert.ok(wpGroup.children.length > 0, 'clearHover preserves persistent waypoint');

    controller.clear();
    assert.equal(wpGroup.children.length, 0, 'clear removes waypoint too');

    controller.destroy();
    assert.equal(controller.svg.removed, true);
  } finally {
    globalThis.document = prevDoc;
  }
});
