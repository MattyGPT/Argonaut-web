/** Optional presentation regression using installed Edge + playwright-core.
 * Start npm start, set PLAYWRIGHT_MODULE to an existing installation, and run
 * node scripts/check-battle-journal.mjs. JOURNAL_OUTPUT saves review screenshots.
 * Safe event-time fixtures isolate the reader from live simulation changes;
 * check-combat-feedback.mjs covers commands, autosave and actual round playback.
 */
import { launchBrowser } from './lib/browser.mjs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const output = process.env.JOURNAL_OUTPUT;
if (output) await mkdir(output, { recursive: true });
const { browser } = await launchBrowser();
const results = [];
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Drive the app's own game and journal state so its ResizeObserver always
  // redraws this fixture rather than replacing it with an empty default war.
  await page.route('**/app.js', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: `${await response.text()}
        window.__journalHarness = {
          install: (nextGame, nextJournal) => {
            campaign = null;
            game = nextGame;
            view = { ...view, journal: nextJournal, entries: [], commandHistory: [], camera: null };
            refresh({ persist: false });
          },
          render: (nextGame, nextJournal) => {
            game = nextGame;
            view = { ...view, journal: nextJournal };
            redraw();
          },
        };
      `,
    });
  });
  await page.goto(process.env.GAME_URL || 'http://localhost:8080');
  const fixture = async () => page.evaluate(async () => {
    const { createGame } = await import('/game/state.js');
    const { enableBattleRecords } = await import('/game/battle-records.js');
    const { createJournal } = await import('/ui/battle-journal.js');
    const game = enableBattleRecords(createGame({ seed: 'journal-browser', reimagined: true }));
    const journal = createJournal(game.battleRecordState.battleId);
    const add = (event) => {
      const sequence = journal.nextSequence++;
      journal.events.push({ battleId: journal.battleId, eventId: `${journal.battleId}:e${sequence}`, sequence, simTime: sequence / 10, source: 'manual', detail: 'confirmed', result: 'accepted', own: event.group === 'your-ship', ...event });
    };
    for (let i = 0; i < 14; i++) add({ kind: 'action', group: 'your-ship', command: 'phasers', actionId: `own-${i}`, actor: { name: 'Argo' }, target: { name: 'Orion' } });
    add({ kind: 'action', group: 'your-ship', command: 'photons', actionId: 'pending-shot', actor: { name: 'Argo' }, target: { name: 'Orion' } });
    add({ kind: 'ordnance-launch', group: 'your-ship', actionId: 'pending-shot', ordnanceId: 'photon-1', weapon: 'photons', actor: { name: 'Argo' }, target: { name: 'Orion' } });
    journal.pending['photon-1'] = { actionId: 'pending-shot', own: true };
    for (let i = 0; i < 180; i++) add({ kind: 'action', group: 'fleet-traffic', command: 'move', actionId: `fleet-${i}`, actor: { name: `Fleet hull ${i}` } });
    add({ kind: 'surrender', group: 'battle-developments', target: { name: 'Firebreather' }, result: 'surrendered' });
    const snapshot = () => ({ ...journal, events: [...journal.events], pending: { ...journal.pending } });
    window.journalFixture = { game, journal, add, render: () => window.__journalHarness.render(game, snapshot()) };
    window.__journalHarness.install(game, snapshot());
  });
  for (const [width, height] of [[1366, 768], [1600, 1000]]) {
    await page.setViewportSize({ width, height });
    await fixture();
    const geometry = await page.evaluate(() => {
      const rect = (node) => { const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      return {
        own: rect(document.querySelector('#command-log li')),
        controls: [...document.querySelectorAll('.console-primary button')].map(rect),
        map: rect(document.querySelector('#map')),
        pageHeight: document.documentElement.scrollHeight,
        rootHeight: document.querySelector('#game-root').getBoundingClientRect().height,
        rootMin: parseFloat(getComputedStyle(document.querySelector('#game-root')).minHeight) || 0,
        fleetHidden: document.querySelector('[data-journal-pane="fleet"]').hidden,
        activeTab: document.querySelector('#battle-journal').dataset.activeTab,
        commands: document.querySelectorAll('#command-log > li').length,
      };
    });
    assert.equal(geometry.commands, 12);
    assert.equal(geometry.activeTab, 'your-ship', 'Your Ship tab starts active');
    assert.ok(geometry.fleetHidden, 'fleet traffic starts collapsed in its own tab');
    for (const r of [geometry.own, geometry.map, ...geometry.controls]) assert.ok(r.left >= 0 && r.right <= width + 1 && r.top >= 0 && r.bottom <= height + 1, `journal/console outside ${width}x${height}: ${JSON.stringify(r)}`);
    // Match check-combat-console.mjs: Reimagined enforces min-height:760px on
    // #game-root so the isotropic tactical field refuses to squash on 768px screens.
    const scrollBudget = Math.max(height, geometry.rootMin + (geometry.pageHeight - geometry.rootHeight));
    assert.ok(geometry.pageHeight <= scrollBudget + 1, `desktop uses bounded readers without accidental overflow (${geometry.pageHeight} > ${scrollBudget})`);
    if (output) await page.screenshot({ path: resolve(output, `journal-${width}x${height}.png`) });
    results.push({ width, height, ...geometry });
  }
  assert.match(await page.locator('#command-log li').first().innerText(), /awaiting impact/);
  await page.locator('[data-journal-tab="fleet"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#fleet-journal-log .journal-card').length === 180);
  assert.ok(await page.locator('#fleet-journal-log .fleet-stardate-group').count() >= 1, 'fleet traffic is grouped by stardate');
  assert.equal(await page.locator('#fleet-journal-log .journal-card').count(), 180, 'all retained fleet reports available');
  await page.locator('[data-journal-tab="all"]').click();
  await page.locator('[data-journal-filter="your-ship"]').click();
  assert.equal(await page.locator('#journal-log > li').count(), 15, 'expanded own history includes older compact cards');
  await page.locator('[data-journal-filter="all"]').click();
  await page.evaluate(() => {
    const viewport = document.querySelector('#journal-viewport');
    const list = document.querySelector('#journal-log');
    viewport.scrollTop = 280;
    const edge = viewport.getBoundingClientRect().top;
    const anchor = [...list.children].find((node) => node.getBoundingClientRect().bottom > edge);
    window.journalAnchor = { node: anchor, top: anchor.getBoundingClientRect().top };
    window.journalFocus = anchor.querySelector('summary');
    window.journalFocus.focus({ preventScroll: true });
    anchor.querySelector('details').open = true;
  });
  await page.evaluate(() => {
    const fixture = window.journalFixture;
    for (let i = 0; i < 5; i++) fixture.add({ kind: 'action', group: 'fleet-traffic', actionId: `arrival-${i}`, command: 'move', actor: { name: 'New fleet traffic' } });
    fixture.render();
  });
  const retained = await page.evaluate(() => ({ sameFocus: document.activeElement === window.journalFocus, samePosition: Math.abs(window.journalAnchor.top - window.journalAnchor.node.getBoundingClientRect().top), expanded: window.journalAnchor.node.querySelector('details').open, filter: document.querySelector('[data-journal-filter="all"]').getAttribute('aria-pressed'), unread: document.querySelector('#journal-latest').textContent }));
  assert.ok(retained.sameFocus, 'new arrivals retain the actual focused control');
  assert.ok(retained.samePosition < 2, `reader anchor moved ${retained.samePosition}px`);
  assert.ok(retained.expanded, 'card details stay expanded');
  assert.equal(retained.filter, 'true', 'filter stays selected');
  assert.match(retained.unread, /5 new events/);
  await page.locator('[data-journal-tab="fleet"]').click();
  await page.locator('#journal-viewport').evaluate((node) => { node.scrollTop = 40; });
  await page.evaluate(() => {
    window.journalFixture.add({ kind: 'action', group: 'fleet-traffic', actionId: 'new-unread-fleet', command: 'pass', actor: { name: 'Unread fleet hull' } });
    window.journalFixture.render();
  });
  assert.match(await page.locator('#fleet-unread').innerText(), /1 unread/);
  await page.locator('#journal-viewport').evaluate((node) => { node.scrollTop = 0; });
  await page.waitForFunction(() => document.querySelector('#fleet-unread').textContent === '');
  await page.locator('[data-journal-tab="all"]').click();
  await page.locator('#journal-viewport').evaluate((node) => { node.scrollTop = 120; });
  await page.waitForFunction(() => !document.querySelector('#journal-latest').hidden);
  await page.locator('#journal-latest').click();
  assert.equal(await page.locator('#journal-viewport').evaluate((node) => node.scrollTop), 0);
  await page.locator('[data-journal-tab="your-ship"]').click();
  await page.evaluate(() => {
    const fixture = window.journalFixture;
    fixture.game.playerShipId = 'fed-cruiser-1';
    fixture.add({ kind: 'ordnance-impact', group: 'your-ship', actionId: 'pending-shot', ordnanceId: 'photon-1', weapon: 'photons', actor: { name: 'Argo' }, target: { name: 'Orion' }, result: 'hit', delta: { shields: -18 } });
    delete fixture.journal.pending['photon-1'];
    fixture.render();
  });
  const impact = await page.locator('#command-log li').first().innerText();
  assert.match(impact, /Argo/);
  assert.doesNotMatch(impact, /awaiting impact/);
  assert.equal(await page.locator('#command-log > li').count(), 12, 'impact updates launch instead of adding another shot');
  await page.locator('#command-log li').first().locator('summary').click();
  assert.match(await page.locator('#command-log li').first().innerText(), /18 shields lost/);
  await page.setViewportSize({ width: 420, height: 900 });
  await page.locator('[data-journal-tab="all"]').click();
  await page.evaluate(() => {
    const node = document.querySelectorAll('#journal-log > li')[40];
    window.scrollTo(0, scrollY + node.getBoundingClientRect().top - 200);
    window.mobileAnchor = node;
  });
  await page.waitForFunction(() => scrollY > 0);
  const mobileTop = await page.evaluate(() => window.mobileAnchor.getBoundingClientRect().top);
  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) window.journalFixture.add({ kind: 'action', group: 'fleet-traffic', actionId: `mobile-${i}`, command: 'move', actor: { name: 'Mobile arrival' } });
    window.journalFixture.render();
  });
  const mobile = await page.evaluate(() => ({ anchorTop: window.mobileAnchor.getBoundingClientRect().top, unread: document.querySelector('#journal-latest').textContent, hidden: document.querySelector('#journal-latest').hidden }));
  assert.ok(Math.abs(mobile.anchorTop - mobileTop) < 2, `natural page reader keeps the same historical row (${mobileTop} -> ${mobile.anchorTop})`);
  assert.equal(mobile.hidden, false, 'natural page reader offers return to latest');
  assert.match(mobile.unread, /5 new events/);
  await page.locator('#journal-latest').click();
  assert.ok(await page.locator('#journal-log li').first().evaluate((node) => { const r = node.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), 'return to latest brings newest event into narrow viewport');
  for (const [label, width, height] of [['narrow', 420, 900], ['enlarged', 800, 500]]) {
    await page.setViewportSize({ width, height });
    await page.locator('[data-journal-tab="your-ship"]').click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${label} has horizontal clipping`);
    if (output) await page.screenshot({ path: resolve(output, `journal-${label}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.locator('[data-journal-tab="all"]').click();
  const renderCost = await page.evaluate(async () => {
    const { renderGame } = await import('/ui/render.js');
    const fixture = window.journalFixture;
    while (fixture.journal.events.length < 500) fixture.add({ kind: 'action', group: 'fleet-traffic', actionId: `dense-${fixture.journal.nextSequence}`, command: 'move', actor: { name: 'Dense fleet hull' } });
    const journal = { ...fixture.journal, events: [...fixture.journal.events] };
    const measure = (freshSnapshot) => {
      const samples = [];
      for (let i = 0; i < 40; i++) {
        const start = performance.now();
        renderGame(fixture.game, { journal: freshSnapshot ? { ...journal } : journal });
        document.querySelector('#battle-journal').offsetHeight;
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return { p50Ms: samples[20], p95Ms: samples[38], meanMs: samples.reduce((a, b) => a + b, 0) / samples.length };
    };
    // Warm the fully expanded dense DOM once, then compare ordinary redraws
    // with a fresh immutable snapshot, including a synchronous layout read.
    renderGame(fixture.game, { journal });
    return { records: journal.events.length, cards: document.querySelectorAll('#journal-log > li').length, frozenRedraw: measure(false), freshSnapshot: measure(true) };
  });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ geometry: results, retained, impact, mobile, renderCost }, null, 2));
} finally { await browser.close(); }
