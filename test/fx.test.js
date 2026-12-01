import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, getShip } from '../game/state.js';
import {
  MAX_CONCURRENT_FX,
  buildImpactCallout,
  filterVisibleEffects,
  playEffects,
  replayEffects,
  updateEffectsCamera,
} from '../ui/fx.js';

const svgNode = (name) => {
  const attributes = new Map();
  return {
    name,
    children: [],
    setAttribute: (attribute, value) => attributes.set(attribute, String(value)),
    getAttribute: (attribute) => attributes.get(attribute),
    appendChild(child) {
      this.children.push(child);
    },
    remove() {},
  };
};

test('beams track displayed hulls through movement, stack offsets and camera changes without mutating events', () => {
  const previous = { document: globalThis.document, setTimeout: globalThis.setTimeout, requestAnimationFrame: globalThis.requestAnimationFrame };
  const timers = [];
  const frames = [];
  let targetRect = { left: 590, top: 240, width: 20, height: 20 };
  const map = {
    children: [],
    querySelector: () => null,
    querySelectorAll: () => [
      { dataset: { shipId: 'player' }, getBoundingClientRect: () => ({ left: 190, top: 140, width: 20, height: 20 }) },
      { dataset: { shipId: 'enemy' }, getBoundingClientRect: () => targetRect },
    ],
    appendChild(child) { this.children.push(child); },
  };
  globalThis.document = { createElementNS: (_namespace, name) => ({
    ...svgNode(name), getBoundingClientRect: () => ({ left: 100, top: 50, width: 1000, height: 500 }),
  }) };
  globalThis.setTimeout = (callback) => { timers.push(callback); };
  globalThis.requestAnimationFrame = (callback) => { frames.push(callback); };
  const event = Object.freeze({ kind: 'phasers', fromId: 'player', toId: 'enemy', x1: 0, y1: 0, x2: 1, y2: 1, hit: true });
  try {
    playEffects([event], map, 'player', { minX: 40, minY: 60, size: 200 });
    timers.shift()();
    const svg = map.children[0];
    const [line, flash] = svg.children;
    assert.equal(line.getAttribute('x1'), '60');
    assert.equal(line.getAttribute('y1'), '100');
    assert.equal(line.getAttribute('x2'), '140');
    assert.equal(line.getAttribute('y2'), '140');
    targetRect = { left: 690, top: 290, width: 20, height: 20 };
    svg.setAttribute('viewBox', '0 0 100 100');
    frames.shift()();
    assert.equal(line.getAttribute('x2'), '60');
    assert.equal(line.getAttribute('y2'), '50');
    assert.equal(flash.getAttribute('cx'), '60');
    assert.equal(flash.getAttribute('cy'), '50');
    assert.equal(event.x2, 1);
  } finally { Object.assign(globalThis, previous); }
});

test('replayed beams retain recorded coordinates when hulls are absent and misses stay misses', () => {
  const previous = { document: globalThis.document, setTimeout: globalThis.setTimeout };
  const timers = [];
  const map = { children: [], querySelector: () => null, appendChild(child) { this.children.push(child); } };
  globalThis.document = { createElementNS: (_namespace, name) => svgNode(name) };
  globalThis.setTimeout = (callback) => { timers.push(callback); };
  try {
    replayEffects([{ kind: 'phasers', x1: 10, y1: 20, x2: 30, y2: 20, hit: false }], map);
    timers.shift()();
    const line = map.children[0].children[0];
    assert.equal(line.getAttribute('x1'), '10');
    assert.equal(line.getAttribute('x2'), '30');
    assert.equal(line.getAttribute('y2'), '24');
    assert.equal(line.getAttribute('class'), 'fx-phaser miss');
    assert.equal(map.children[0].children.length, 1, 'a miss has no impact flash');
  } finally { Object.assign(globalThis, previous); }
});

test('rectangular historical FX and camera updates share world width and height', () => {
  const previous = { document: globalThis.document, setTimeout: globalThis.setTimeout };
  const timers = [];
  const map = { children: [], querySelector() { return this.children[0]; }, appendChild(child) { this.children.push(child); } };
  globalThis.document = { createElementNS: (_namespace, name) => ({ ...svgNode(name), getBoundingClientRect: () => ({ width: 800, height: 400 }) }) };
  globalThis.setTimeout = (callback) => timers.push(callback);
  try {
    playEffects([{ kind: 'phasers', fromId: 'player', historical: true, x1: 10, y1: 20, x2: 30, y2: 40, hit: true }], map, 'player', { minX: -160, minY: 0, size: 320, width: 640, height: 320 });
    timers.shift()();
    const svg = map.children[0];
    assert.equal(svg.getAttribute('viewBox'), '-160 0 640 320');
    const marker = svg.children.find((node) => node.getAttribute('class') === 'fx-historical-position');
    assert.equal(marker.getAttribute('rx'), marker.getAttribute('ry'));
    const line = svg.children.find((node) => node.name === 'line');
    assert.equal(line.getAttribute('x2'), '30');
    assert.equal(line.getAttribute('y2'), '40');
    updateEffectsCamera(map, { minX: 5, minY: 10, width: 160, height: 80 });
    assert.equal(svg.getAttribute('viewBox'), '5 10 160 80');
  } finally { Object.assign(globalThis, previous); }
});

test('shows terminal markers for unrelated destroyed and surrendered ships', () => {
  const previousDocument = globalThis.document;
  const previousSetTimeout = globalThis.setTimeout;
  const map = {
    children: [],
    querySelector: () => null,
    appendChild(child) {
      this.children.push(child);
    },
  };
  const timeouts = [];
  globalThis.document = { createElementNS: (_namespace, name) => svgNode(name) };
  globalThis.setTimeout = (_callback, delay) => {
    timeouts.push(delay);
    return timeouts.length;
  };

  try {
    playEffects([
      { kind: 'destruction', shipName: 'Firebreather', faction: 'Axis', x: 16, y: 10 },
      { kind: 'surrender', shipName: 'Pequod', faction: 'Cabal', x: 75, y: 75, surrenderedTo: 'Federation' },
    ], map, 'fed-flagship');
  } finally {
    globalThis.document = previousDocument;
    globalThis.setTimeout = previousSetTimeout;
  }

  const svg = map.children[0];
  assert.deepEqual(svg.children.map((child) => child.getAttribute('class')), [
    'fx-terminal-destruction Axis',
    'fx-terminal-surrender Cabal',
  ]);
  assert.deepEqual(timeouts, [2500, 2500]);
});

test('replays terminal markers through the shared effects dispatcher', () => {
  const previousDocument = globalThis.document;
  const previousSetTimeout = globalThis.setTimeout;
  const map = {
    children: [],
    querySelector: () => null,
    appendChild(child) {
      this.children.push(child);
    },
  };
  const timers = [];
  globalThis.document = { createElementNS: (_namespace, name) => svgNode(name) };
  globalThis.setTimeout = (callback, delay) => {
    timers.push({ callback, delay });
    return timers.length;
  };

  try {
    assert.equal(replayEffects([
      { kind: 'destruction', faction: 'Axis', x: 16, y: 10 },
      { kind: 'surrender', faction: 'Cabal', x: 75, y: 75 },
    ], map, 500), 1000);
    timers.slice().forEach(({ callback }) => callback());
  } finally {
    globalThis.document = previousDocument;
    globalThis.setTimeout = previousSetTimeout;
  }

  const svg = map.children[0];
  assert.deepEqual(svg.children.map((child) => child.getAttribute('class')), [
    'fx-terminal-destruction Axis',
    'fx-terminal-surrender Cabal',
  ]);
});

test('aimed photons and spread primaries scale in screen pixels, anchor to displayed hulls, and fire arc flares', () => {
  const previous = {
    document: globalThis.document,
    setTimeout: globalThis.setTimeout,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const timers = [];
  const frames = [];
  const map = {
    children: [],
    querySelector() { return this.children[0] ?? null; },
    querySelectorAll: () => [
      { dataset: { shipId: 'player' }, getBoundingClientRect: () => ({ left: 190, top: 240, width: 20, height: 20 }) },
      { dataset: { shipId: 'enemy' }, getBoundingClientRect: () => ({ left: 590, top: 240, width: 20, height: 20 }) },
    ],
    appendChild(child) { this.children.push(child); },
  };
  globalThis.document = {
    createElementNS: (_namespace, name) => ({
      ...svgNode(name),
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 400 }),
      remove() {
        const svg = map.children[0];
        if (!svg) return;
        const i = svg.children.indexOf(this);
        if (i >= 0) svg.children.splice(i, 1);
      },
    }),
  };
  globalThis.setTimeout = (callback) => { timers.push(callback); };
  globalThis.requestAnimationFrame = (callback) => { frames.push(callback); };

  try {
    const win = { minX: 0, minY: 0, width: 160, height: 160 };
    playEffects([
      { kind: 'photons', fromId: 'player', toId: 'enemy', x1: 0, y1: 0, x2: 1, y2: 1, hit: true, arc: 'port' },
      { kind: 'spread', fromId: 'player', toId: 'enemy', x1: 0, y1: 0, x2: 1, y2: 1, hit: true, arc: 'fore' },
    ], map, 'player', win);
    timers.shift()();
    timers.shift()();
    const svg = map.children[0];
    const photonDot = svg.children.find((node) => node.getAttribute('class') === 'fx-photon');
    const spreadDot = svg.children.find((node) => node.getAttribute('class') === 'fx-spread');
    assert.ok(photonDot && spreadDot, 'both projectiles spawn on the FX layer');
    assert.equal(photonDot.name, 'ellipse', 'photons use screen-scaled ellipses');
    assert.equal(spreadDot.name, 'ellipse', 'spread salvos use screen-scaled ellipses');
    // Rectangular box (800x400) with square viewBox (160x160): sx = 0.2, sy = 0.4 -> ry = 2 * rx.
    assert.equal(Number(photonDot.getAttribute('rx')) * 2, Number(photonDot.getAttribute('ry')),
      'screen-pixel radius compensates for non-square viewport aspect');
    // Launch origin tracks displayed player hull center: (200 - 100)/800 * 160 = 20.
    assert.equal(Number(photonDot.getAttribute('cx')), 20, 'torpedo launches from displayed hull, not raw event coord');

    // Advance past both projectile durations in one shared rAF callback.
    assert.equal(frames.length, 1, 'multiple active projectiles share one rAF callback');
    frames.shift()(performance.now() + 500);

    const classes = svg.children.map((node) => node.getAttribute('class'));
    assert.ok(classes.includes('fx-arcflare fx-arcflare-photons'), 'aimed photon hit triggers .fx-arcflare-photons');
    assert.ok(classes.includes('fx-arcflare fx-arcflare-spread'), 'aimed spread primary hit triggers .fx-arcflare-spread');
    assert.ok(classes.includes('fx-splash'), 'spread hit still draws its world-radius splash ring');
    assert.ok(!classes.includes('fx-photon') && !classes.includes('fx-spread'), 'landed projectiles remove themselves');

    // Verify arc flare path is centered on target hull (cx = (600-100)/800*160 = 100) at FLARE_RADIUS_PX = 26 -> rx = 5.2, ry = 10.4.
    const flare = svg.children.find((node) => node.getAttribute('class') === 'fx-arcflare fx-arcflare-photons');
    const d = flare.getAttribute('d');
    const match = d.match(/^M ([\d.-]+) ([\d.-]+) A ([\d.-]+) ([\d.-]+) 0 0 1 ([\d.-]+) ([\d.-]+)$/);
    assert.ok(match, `expected arc path, got ${d}`);
    const [, x1, , rx, ry, x2] = match.map(Number);
    assert.ok(Math.abs(rx - 26 * 0.2) < 0.01 && Math.abs(ry - 26 * 0.4) < 0.01, 'flare arc uses 26px screen radius');
    // Shooter is to the left (x=20) of target (x=100), so bow sits on target's left side (x < 100) hugging hull center.
    assert.ok(x1 < 100 && x2 < 100 && x1 > 100 - rx - 1, 'flare hugs hull plating on the struck side without floating out in space');
  } finally {
    Object.assign(globalThis, previous);
  }
});

test('shared FX rAF loop batches hull queries once per frame and enforces MAX_CONCURRENT_FX cap', () => {
  const previous = {
    document: globalThis.document,
    setTimeout: globalThis.setTimeout,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const timers = [];
  const frames = [];
  let queryCalls = 0;
  let rectCalls = 0;
  const map = {
    children: [],
    querySelector() { return this.children[0] ?? null; },
    querySelectorAll: () => {
      queryCalls += 1;
      return [
        { dataset: { shipId: 'player' }, getBoundingClientRect: () => { rectCalls += 1; return { left: 190, top: 140, width: 20, height: 20 }; } },
        { dataset: { shipId: 'enemy' }, getBoundingClientRect: () => { rectCalls += 1; return { left: 590, top: 140, width: 20, height: 20 }; } },
      ];
    },
    appendChild(child) { this.children.push(child); },
  };
  globalThis.document = {
    createElementNS: (_namespace, name) => ({
      ...svgNode(name),
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 400 }),
      remove() {
        const svg = map.children[0];
        if (!svg) return;
        const i = svg.children.indexOf(this);
        if (i >= 0) svg.children.splice(i, 1);
      },
    }),
  };
  globalThis.setTimeout = (callback) => { timers.push(callback); };
  globalThis.requestAnimationFrame = (callback) => { frames.push(callback); };

  try {
    const events = Array.from({ length: 4 }, () => ({
      kind: 'phasers', fromId: 'player', toId: 'enemy', x1: 10, y1: 10, x2: 50, y2: 10, hit: true,
    }));
    playEffects(events, map, 'player', { minX: 0, minY: 0, width: 100, height: 100 });
    // Fire only the 4 launch stagger timers, leaving element-removal timers pending.
    for (let i = 0; i < events.length; i += 1) timers.shift()();
    assert.equal(frames.length, 1, 'four simultaneous beams schedule only one shared rAF callback');
    queryCalls = 0;
    rectCalls = 0;
    frames.shift()();
    assert.equal(queryCalls, 1, 'shared FX tick queries ship DOM nodes once per frame across all active beams');
    assert.equal(rectCalls, 2, 'each referenced hull is measured once per frame regardless of beam count');

    // Camera transform update immediately re-anchors live beams without waiting for a DOM teardown.
    updateEffectsCamera(map, { minX: 10, minY: 20, width: 200, height: 200 });
    const svg = map.children[0];
    assert.equal(svg.getAttribute('viewBox'), '10 20 200 200');
    const firstLine = svg.children.find((node) => node.name === 'line');
    // Player center at left=200 => (200-100)/800 * 200 + 10 = 35
    assert.equal(firstLine.getAttribute('x1'), '35');

    // Concurrent FX cap evicts oldest transient nodes so a burst stays bounded.
    timers.length = 0;
    const burst = Array.from({ length: MAX_CONCURRENT_FX + 15 }, () => ({
      kind: 'phasers', fromId: 'player', toId: 'enemy', x1: 10, y1: 10, x2: 50, y2: 10, hit: false,
    }));
    playEffects(burst, map, 'player', { minX: 0, minY: 0, width: 100, height: 100 });
    for (let i = 0; i < burst.length; i += 1) timers.shift()();
    assert.ok(svg.children.length <= MAX_CONCURRENT_FX,
      `transient FX count (${svg.children.length}) never exceeds MAX_CONCURRENT_FX (${MAX_CONCURRENT_FX})`);
  } finally {
    Object.assign(globalThis, previous);
  }
});

test('playEffects renders mapper-visible ally/enemy volleys with .fx-ambient and blocks nebula-hidden or distant fire', () => {
  const previous = {
    document: globalThis.document,
    setTimeout: globalThis.setTimeout,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const timers = [];
  const map = {
    children: [],
    querySelector() { return this.children[0] ?? null; },
    querySelectorAll: () => [],
    appendChild(child) { this.children.push(child); },
  };
  globalThis.document = {
    createElementNS: (_ns, name) => ({
      ...svgNode(name),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    }),
  };
  globalThis.setTimeout = (cb) => { timers.push(cb); };
  globalThis.requestAnimationFrame = () => 1;

  try {
    const base = createGame({ seed: 'fx-ambient', reimagined: true });
    const player = getShip(base, base.playerShipId);
    const ally = base.ships.find((s) => s.faction === player.faction && s.id !== player.id && s.status === 'active');
    const foes = base.ships.filter((s) => s.faction !== player.faction && s.status === 'active');
    const visibleFoe = foes[0];
    const nebulaFoe = foes[1];
    const distantFoe = foes[2];

    const game = {
      ...base,
      terrain: [{ id: 'neb-fx', type: 'nebula', x: 130, y: 100, radius: 14 }],
      ships: base.ships.map((s) => {
        if (s.id === player.id) return { ...s, x: 100, y: 100 };
        if (s.id === ally.id) return { ...s, x: 112, y: 100 };
        if (s.id === visibleFoe.id) return { ...s, x: 118, y: 108 };
        if (s.id === nebulaFoe.id) return { ...s, x: 130, y: 100 }; // inside nebula > revealRange from player
        if (s.id === distantFoe.id) return { ...s, x: 300, y: 300 }; // far beyond mapper range
        return s;
      }),
    };

    const playerShot = Object.freeze({ kind: 'phasers', fromId: player.id, toId: visibleFoe.id, x1: 100, y1: 100, x2: 118, y2: 108, hit: true });
    const visibleFleetShot = Object.freeze({ kind: 'phasers', fromId: ally.id, toId: visibleFoe.id, x1: 112, y1: 100, x2: 118, y2: 108, hit: true });
    const nebulaShot = Object.freeze({ kind: 'phasers', fromId: nebulaFoe.id, toId: ally.id, x1: 130, y1: 100, x2: 112, y2: 100, hit: true });
    const distantShot = Object.freeze({ kind: 'phasers', fromId: distantFoe.id, toId: nebulaFoe.id, x1: 300, y1: 300, x2: 130, y2: 100, hit: true });

    const filtered = filterVisibleEffects([playerShot, visibleFleetShot, nebulaShot, distantShot], player.id, { game });
    assert.equal(filtered.length, 2, 'only player shot and mapper-visible non-nebula fleet shot pass');
    assert.equal(filtered[0].ambient, false, 'player shot is foregrounded');
    assert.equal(filtered[1].ambient, true, 'ally/enemy visible volley is ambient');

    playEffects([playerShot, visibleFleetShot, nebulaShot, distantShot], map, player.id, { minX: 0, minY: 0, width: 320, height: 320 }, { game });
    while (timers.length) timers.shift()();
    const lines = map.children[0].children.filter((node) => node.name === 'line');
    assert.equal(lines.length, 2);
    assert.equal(lines[0].getAttribute('class'), 'fx-phaser', 'player beam has no fx-ambient');
    assert.equal(lines[1].getAttribute('class'), 'fx-phaser fx-ambient', 'ambient fleet beam is tagged fx-ambient');

    // visibleIds path works cleanly when game is omitted.
    const byIds = filterVisibleEffects([visibleFleetShot, distantShot], player.id, { visibleIds: new Set([ally.id, visibleFoe.id]) });
    assert.equal(byIds.length, 1);
    assert.equal(byIds[0].ambient, true);
  } finally {
    Object.assign(globalThis, previous);
  }
});

test('impact callouts honor snapshotKnowledge internalsKnown, reduced-motion, and Classic suppression', () => {
  const previous = {
    document: globalThis.document,
    setTimeout: globalThis.setTimeout,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const timers = [];
  const map = {
    children: [],
    querySelector() { return this.children[0] ?? null; },
    querySelectorAll: () => [],
    appendChild(child) { this.children.push(child); },
  };
  globalThis.document = {
    createElementNS: (_ns, name) => ({
      ...svgNode(name),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    }),
  };
  globalThis.setTimeout = (cb) => { timers.push(cb); };
  globalThis.requestAnimationFrame = () => 1;

  try {
    const base = createGame({ seed: 'fx-callouts', reimagined: true });
    const player = getShip(base, base.playerShipId);
    const ally = base.ships.find((s) => s.faction === player.faction && s.id !== player.id && s.status === 'active');
    const foe = base.ships.find((s) => s.faction !== player.faction && s.status === 'active');
    const game = {
      ...base,
      terrain: [],
      ships: base.ships.map((s) => {
        if (s.id === player.id) return { ...s, x: 100, y: 100 };
        if (s.id === ally.id) return { ...s, x: 110, y: 100 };
        if (s.id === foe.id) return { ...s, x: 115, y: 100 };
        return s;
      }),
    };

    const hitOnUnscanned = { kind: 'phasers', fromId: player.id, toId: foe.id, x1: 100, y1: 100, x2: 115, y2: 100, hit: true, damage: 24, shieldLoss: 24, arc: 'fore' };
    assert.equal(buildImpactCallout(hitOnUnscanned, { game, playerId: player.id }), null,
      'unscanned enemy never leaks damage numbers in callouts');

    const scannedGame = { ...game, scanned: { ...game.scanned, [foe.id]: true } };
    assert.deepEqual(buildImpactCallout(hitOnUnscanned, { game: scannedGame, playerId: player.id }), {
      text: '-24 SHD', kind: 'shield', targetId: foe.id,
    });

    // Authoritative record drives ARC BREACH and DISABLED cleanly.
    const breachRecord = {
      kind: 'weapon-resolution',
      actorId: player.id,
      targetId: foe.id,
      payload: {
        weapon: 'phasers',
        result: 'hit',
        arc: 'fore',
        damage: 30,
        consequences: {
          before: { shields: 50, arcs: { fore: 10 }, systems: { engines: 3 } },
          after: { shields: 20, arcs: { fore: 0 }, systems: { engines: 3 } },
          delta: { shields: -30, crew: 0, systems: { engines: 0 } },
        },
      },
    };
    assert.equal(buildImpactCallout({ kind: 'phasers', fromId: player.id, toId: foe.id, hit: true, arc: 'fore' }, {
      game: scannedGame, playerId: player.id, record: breachRecord,
    })?.text, 'ARC BREACH');

    const disabledRecord = {
      ...breachRecord,
      payload: {
        ...breachRecord.payload,
        consequences: {
          before: { shields: 0, arcs: { fore: 0 }, systems: { engines: 1 } },
          after: { shields: 0, arcs: { fore: 0 }, systems: { engines: 0 } },
          delta: { shields: 0, crew: -4, systems: { engines: -1 } },
        },
      },
    };
    assert.equal(buildImpactCallout({ kind: 'phasers', fromId: player.id, toId: foe.id, hit: true, arc: 'fore' }, {
      game: scannedGame, playerId: player.id, record: disabledRecord,
    })?.text, 'DISABLED');

    // Friendly and own ship hits allow callouts; reducedMotion and Classic suppress them.
    const hitOnAlly = { kind: 'phasers', fromId: foe.id, toId: ally.id, x1: 115, y1: 100, x2: 110, y2: 100, hit: true, shieldLoss: 18 };
    assert.equal(buildImpactCallout(hitOnAlly, { game, playerId: player.id })?.text, '-18 SHD');
    assert.equal(buildImpactCallout(hitOnAlly, { game, playerId: player.id, reducedMotion: true }), null, 'suppressed under reduced-motion');
    assert.equal(buildImpactCallout(hitOnAlly, { game, playerId: player.id, classic: true }), null, 'suppressed in Classic mode');

    // Renders .fx-callout text node onto SVG layer when authorized.
    playEffects([hitOnUnscanned], map, player.id, { minX: 0, minY: 0, width: 320, height: 320 }, { game: scannedGame, reducedMotion: false, classic: false });
    timers.shift()();
    const calloutNode = map.children[0].children.find((node) => (node.getAttribute('class') ?? '').includes('fx-callout'));
    assert.ok(calloutNode, '.fx-callout renders for scanned-visible enemy');
    assert.equal(calloutNode.textContent, '-24 SHD');
    assert.equal(calloutNode.getAttribute('aria-hidden'), 'true');
  } finally {
    Object.assign(globalThis, previous);
  }
});
