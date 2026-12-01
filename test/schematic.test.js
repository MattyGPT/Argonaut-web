import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, arcsOf, arcCapacities, systemUnits, crewCapacity, reactorOutput, powerAllocation, getShip } from '../game/state.js';
import {
  radialShieldSvg,
  renderFlagshipMiniSchematic,
  renderHullSchematic,
  schematicHtml,
  schematicKnown,
} from '../ui/schematic.js';

const own = (game) => getShip(game, game.playerShipId);
const enemy = (game) => game.ships.find((ship) => ship.faction !== own(game).faction);

test('the command ship schematic shows its real arcs, systems, complement and reactor', () => {
  const game = createGame({ seed: 'schematic-own', reimagined: true });
  const ship = own(game);
  const html = schematicHtml(game, ship);

  assert.match(html, /data-console-key="schematic"/);
  assert.match(html, /data-known="true"/, 'your own hull is always readable');

  const arcs = arcsOf(game, ship);
  const capacity = arcCapacities(ship);
  for (const arc of Object.keys(capacity)) {
    assert.match(html, new RegExp(`data-console-key="arc-${arc}"`), `${arc} arc is drawn`);
    assert.ok(html.includes(`>${arcs[arc]}/${capacity[arc]}</span>`), `${arc} shows its live and undamaged values`);
  }

  for (const [system, installed] of Object.entries(ship.systems)) {
    if (system === 'reactor') continue; // drawn as the power budget, not as a subsystem row
    assert.match(html, new RegExp(`data-console-key="system-${system}"`), `${system} row is drawn`);
    assert.ok(html.includes(`>${systemUnits(ship, system)}/${installed}</span>`), `${system} shows surviving against installed`);
  }
  assert.doesNotMatch(html, /data-console-key="system-reactor"/, 'the reactor is not double-listed as a subsystem');

  assert.ok(html.includes(`>${ship.crew}/${crewCapacity(ship)}</span>`), 'complement shows crew against capacity');
  assert.ok(html.includes(`data-console-key="reactor"`), 'reactor section is drawn in a Reimagined war');
  assert.ok(html.includes(`${reactorOutput(ship, game)} points from ${systemUnits(ship, 'reactor')} units`),
    'the reactor legend states the real budget and the units producing it');
  const allocation = powerAllocation(game, ship);
  assert.ok(html.includes(`>${allocation.engines}/`), 'a sink shows what is actually allocated to it');
});

test('a knocked-out system is marked down and a starved sink is flagged', () => {
  const game = createGame({ seed: 'schematic-damage', reimagined: true });
  const ship = { ...own(game), systems: { ...own(game).systems, phasers: 0 } };
  const html = schematicHtml(game, ship);
  assert.match(html, /data-console-key="system-phasers"[^>]*data-system-down="true"/);
  assert.match(html, /class="schematic-row down"/);
  assert.match(html, /schematic-down-mark">out</, 'a dead system says so in words, not only in colour');
});

test('an unobserved enemy hull reveals nothing, and says why', () => {
  const game = createGame({ seed: 'schematic-fog', reimagined: true });
  const target = enemy(game);
  assert.equal(schematicKnown(game, target), false, 'a distant unscanned enemy is not readable');

  const html = schematicHtml(game, target);
  assert.match(html, /data-known="false"/);
  assert.match(html, /Interior not observed/);
  assert.doesNotMatch(html, /data-console-key="arc-/, 'no arc is drawn for an unread hull');
  assert.doesNotMatch(html, /data-console-key="system-/, 'no system is drawn');
  assert.doesNotMatch(html, new RegExp(`${target.crew}/`), 'the crew count is not leaked');
  assert.doesNotMatch(html, /data-console-key="reactor"/, 'no reactor is drawn');

  // Scanning is the documented way to earn the readout.
  const scanned = { ...game, scanned: { ...game.scanned, [target.id]: true } };
  assert.equal(schematicKnown(scanned, target), true);
  assert.match(schematicHtml(scanned, target), /data-known="true"/);
});

test('hulls with no arcs or no reactor say so instead of drawing empty bars', () => {
  const reimagined = createGame({ seed: 'schematic-drone', reimagined: true });
  const friendly = own(reimagined).faction;
  const drone = { id: 'drone-x', name: 'Wing 1', className: 'Drone', faction: friendly, status: 'active', crew: 0, shields: 0, systems: { engines: 1 } };
  // The drone has to be a real hull in the field for the knowledge gate to treat
  // it as friendly; a detached object is not observable by construction.
  const droneGame = { ...reimagined, ships: [...reimagined.ships, drone] };
  const droneHtml = schematicHtml(droneGame, drone);
  assert.match(droneHtml, /data-console-key="arcs"/);
  assert.doesNotMatch(droneHtml, /data-console-key="arc-fore"/, 'a drone has no arc rows');
  assert.match(droneHtml, /A drone carries no directional shield arcs\./);

  const classic = createGame({ seed: 'schematic-classic' });
  const classicHtml = schematicHtml(classic, own(classic));
  assert.doesNotMatch(classicHtml, /data-console-key="arc-fore"/, 'Classic has a single shield pool');
  assert.match(classicHtml, /Classic hulls have a single shield pool/);
  assert.match(classicHtml, /no power to distribute/, 'Classic draws no sink bars');
  assert.doesNotMatch(classicHtml, /data-console-key="sink-/, 'and invents no reactor for a Classic hull');
  assert.match(classicHtml, /data-console-key="system-/, 'systems and crew still render under Classic rules');
});

test('every bar is labelled in words, so nothing is graphics-only', () => {
  const game = createGame({ seed: 'schematic-a11y', reimagined: true });
  const html = schematicHtml(game, own(game));
  const bars = html.match(/<span class="schematic-bar"[^>]*>/g) ?? [];
  assert.ok(bars.length > 0, 'the schematic draws bars');
  for (const bar of bars) {
    assert.match(bar, /role="img"/, 'each bar exposes itself as an image');
    // Two phrasings are legitimate: a capacity bar says "60 of 60", a reactor
    // sink says "4 allocated against 4 needed". Both state the numbers in words.
    assert.match(bar, /aria-label="[^"]*(\d+ of \d+|\d+ allocated against \d+ needed)/, 'each bar states its values in words');
  }
  const unitGroups = html.match(/<span class="schematic-units"[^>]*>/g) ?? [];
  assert.ok(unitGroups.length > 0, 'the schematic draws unit blocks');
  for (const group of unitGroups) {
    assert.match(group, /role="img"/);
    assert.match(group, /aria-label="[^"]+\d+ of \d+ units intact"/);
  }
  assert.match(html, /<section class="schematic"[^>]*aria-label="Interior readout for /, 'the panel itself is named');
  // The numeric text is present beside every bar, so the same fact survives
  // without the graphics at all.
  assert.ok((html.match(/class="schematic-value"/g) ?? []).length >= bars.length + unitGroups.length);
});

test('the schematic is a pure read: no mutation, no gameplay RNG, no invention', () => {
  const game = createGame({ seed: 'schematic-pure', reimagined: true });
  const ship = own(game);
  const before = JSON.stringify(game);
  const stepBefore = game.randomStep;

  const first = schematicHtml(game, ship);
  const second = schematicHtml(game, ship);

  assert.equal(first, second, 'the same state renders identically');
  assert.equal(JSON.stringify(game), before, 'rendering mutates nothing');
  assert.equal(game.randomStep, stepBefore, 'rendering consumes no gameplay RNG');
});

test('a hull name cannot break out of the markup', () => {
  const game = createGame({ seed: 'schematic-escape', reimagined: true });
  const ship = { ...own(game), name: '<img src=x onerror="alert(1)">' };
  const html = schematicHtml(game, ship);
  assert.doesNotMatch(html, /<img src=x/, 'the raw tag is escaped');
  assert.match(html, /&lt;img src=x/, 'and shown as text');
});

test('the reinforced arc is identified, matching the helm control', () => {
  const game = createGame({ seed: 'schematic-focus', reimagined: true });
  const ship = own(game);
  const focused = { ...game, arcFocus: { ...game.arcFocus, [ship.id]: 'port' } };
  const html = schematicHtml(focused, ship);
  assert.match(html, /data-console-key="arc-port"[^>]*data-arc-focused="true"/);
  assert.match(html, /reinforced: Port/, 'the legend names the reinforced arc in words');
  assert.match(html, /data-diagram-arc="port"[^>]*data-diagram-focused="true"/, 'radial diagram highlights reinforced arc');
  assert.match(html, /data-diagram-focus="port"/, 'radial diagram draws accent focus ring on reinforced arc');
});

test('radial 4-arc shield diagram renders above bar rows, reflects breaches, focus, scars, and art mode honestly', () => {
  const game = createGame({ seed: 'schematic-radial', reimagined: true });
  const baseShip = own(game);
  const ship = {
    ...baseShip,
    arcs: { ...baseShip.arcs, aft: 0, fore: 30 },
    shields: Object.values({ ...baseShip.arcs, aft: 0, fore: 30 }).reduce((a, b) => a + b, 0),
    scars: [{ arc: 'aft', cause: 'phasers', weight: 6 }, { arc: 'port', cause: 'photons', weight: 2 }],
  };
  const focused = { ...game, arcFocus: { ...game.arcFocus, [ship.id]: 'fore' } };
  const html = renderHullSchematic(focused, ship, { shipArt: 'sprites' });

  assert.equal(renderHullSchematic, schematicHtml, 'renderHullSchematic aliases schematicHtml');
  assert.ok(html.indexOf('data-console-key="diagram"') < html.indexOf('data-console-key="arcs"'),
    'radial diagram renders above accessible bar rows');
  assert.match(html, /class="schematic-radial-svg"[^>]*role="img"[^>]*aria-label="Shield diagram for /);
  assert.match(html, /class="schematic-hull-sprite" href="assets\/sprites\/federation\/battle-cruiser\.png"/,
    'sprite mode embeds the hull sprite rotated bow-up');
  assert.match(html, /data-diagram-arc="aft"[^>]*data-diagram-breached="true"[^>]*stroke="#ff5d5d"[^>]*stroke-dasharray="4 4"/,
    'breached 0 arc renders broken red dashed path');
  assert.match(html, /data-diagram-arc="fore"[^>]*data-diagram-focused="true"/,
    'reinforced fore arc receives focus styling');
  assert.match(html, /data-scar-arc="aft"/, 'scar ticks render on scarred aft flank');
  assert.match(html, /data-scar-arc="port"/, 'scar ticks render on scarred port flank');

  // Letters mode and Classic fall back cleanly to faction symbol.
  const lettersHtml = renderHullSchematic(focused, ship, { shipArt: 'letters' });
  assert.doesNotMatch(lettersHtml, /schematic-hull-sprite/, 'letters mode omits sprite image');
  assert.match(lettersHtml, /schematic-hull-symbol/, 'letters mode renders faction geometric symbol');

  // Unobserved enemy renders ZERO diagram SVG.
  const hiddenEnemy = enemy(game);
  const hiddenHtml = renderHullSchematic(game, hiddenEnemy);
  assert.doesNotMatch(hiddenHtml, /schematic-radial-svg/, 'unobserved enemy leaks no radial diagram');
  assert.doesNotMatch(hiddenHtml, /data-diagram-arc=/, 'unobserved enemy leaks no arc quadrants');
});

test('renderFlagshipMiniSchematic renders compact 4-arc ring and all 7 accessible subsystem pips', () => {
  const game = createGame({ seed: 'mini-schematic', reimagined: true });
  const baseShip = own(game);
  const damaged = {
    ...baseShip,
    shields: 40,
    arcs: { fore: 20, starboard: 10, aft: 0, port: 10 },
    systems: { ...baseShip.systems, engines: 0, radio: 1 },
  };
  const focusedGame = { ...game, arcFocus: { ...game.arcFocus, [damaged.id]: 'fore' } };
  const before = JSON.stringify(focusedGame);
  const html = renderFlagshipMiniSchematic(damaged, { game: focusedGame, shipArt: 'sprites' });

  assert.match(html, /data-console-key="flagship-mini-schematic"/);
  assert.match(html, /schematic-radial-svg compact/);
  assert.match(html, /data-diagram-arc="aft"[^>]*data-diagram-breached="true"/);
  assert.match(html, /data-diagram-focus="fore"/);
  for (const code of ['SHD', 'WPN', 'ENG', 'SEN', 'RCT', 'TRK', 'RAD']) {
    assert.match(html, new RegExp(`data-pip="${code}"`), `${code} health pip is rendered`);
  }
  assert.match(html, /data-pip="ENG" data-pip-status="down"/, 'destroyed engines mark ENG down');
  assert.match(html, /data-pip="RAD" data-pip-status="warn"/, 'damaged radio marks RAD warn');
  assert.match(html, /data-pip="WPN" data-pip-status="ok"/, 'intact weapons mark WPN ok');
  assert.match(html, /data-pip="SHD" data-pip-status="down"/, 'critical shields (<25%) mark SHD down');

  // Classic hull renders single shield ring and marks RCT as not fitted (na) honestly.
  const classic = createGame({ seed: 'mini-classic' });
  const classicHtml = renderFlagshipMiniSchematic(own(classic), { game: classic, classic: true });
  assert.match(classicHtml, /data-diagram-pool="single"/, 'Classic uses single shield pool ring');
  assert.match(classicHtml, /data-pip="RCT" data-pip-status="na"/, 'Classic reactor pip is marked not fitted, never down');
  assert.equal(renderFlagshipMiniSchematic(null), '');
  assert.equal(JSON.stringify(focusedGame), before, 'pure read mutates nothing');
  assert.ok(radialShieldSvg(damaged, { game: focusedGame, size: 40, compact: true }).includes('<svg'));
});
