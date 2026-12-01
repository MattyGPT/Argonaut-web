/** Browser regression check for compact chrome, collapsible panels, legend
 * popover, and Focus Mode.
 * Runs the whole suite with npm run check:browser, which boots server.js itself;
 * or npm start and then node this file. Browser resolution, the pinned build and
 * the BROWSER_* overrides: scripts/lib/browser.mjs.
 */
import assert from 'node:assert/strict';
import { launchBrowser } from './lib/browser.mjs';

const url = process.env.GAME_URL || 'http://localhost:8080';
const { browser } = await launchBrowser();

const loadFixture = async (page, mode = 'reimagined') => {
  await page.evaluate(async (mode) => {
    const { createGame } = await import('/game/state.js');
    const game = createGame({
      seed: `compact-chrome-${mode}`,
      reimagined: mode !== 'classic',
      realtime: mode === 'realtime',
    });
    localStorage.clear();
    localStorage.setItem('argonaut-web-save-v1', JSON.stringify({ version: 1, game }));
    localStorage.setItem('argonaut-web-theme', 'modern');
  }, mode);
  await page.reload();
  if (mode === 'realtime') {
    await page.click('#pause-button');
    await page.waitForFunction(() => document.querySelector('#time-pause-status')?.textContent === 'Paused');
  }
  await page.waitForSelector('#map');
};

const measureLayout = (page) => page.evaluate(() => {
  const box = (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      hidden: node.hidden,
      display: style.display,
      position: style.position,
      visible: style.display !== 'none' && !node.hidden && rect.width > 0 && rect.height > 0,
    };
  };
  const button = (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    return {
      hidden: node.hidden,
      ariaPressed: node.getAttribute('aria-pressed'),
      ariaExpanded: node.getAttribute('aria-expanded'),
    };
  };
  const root = document.querySelector('#game-root');
  return {
    vw: innerWidth,
    vh: innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
    rootHeight: root.getBoundingClientRect().height,
    rootMinHeight: parseFloat(getComputedStyle(root).minHeight) || 0,
    bodyClasses: {
      hideJournal: document.body.classList.contains('hide-journal'),
      hideConsole: document.body.classList.contains('hide-console'),
      hideReport: document.body.classList.contains('hide-report'),
      hideObjective: document.body.classList.contains('hide-objective'),
      focusMode: document.body.classList.contains('focus-mode'),
    },
    topbar: box('.topbar'),
    objective: box('#command-priorities'),
    mapPanel: box('.map-panel'),
    terrain: box('#terrain-controls'),
    map: box('#map'),
    legend: box('#map-legend'),
    journal: box('#battle-journal'),
    console: box('#console'),
    report: box('#report'),
    buttons: {
      journal: button('#toggle-journal'),
      objective: button('#toggle-objective'),
      report: button('#toggle-report'),
      console: button('#toggle-console'),
      legend: button('#legend-toggle'),
      focus: button('#focus-toggle'),
    },
    turn: document.querySelector('#turn-readout')?.textContent?.trim() ?? '',
  };
});

const assertMapInViewport = (state, label) => {
  assert.ok(state.scrollWidth <= state.vw, `${label}: horizontal overflow (${state.scrollWidth} > ${state.vw})`);
  assert.ok(state.map.visible, `${label}: #map must be visible`);
  assert.ok(
    state.map.left >= 0 && state.map.right <= state.vw + 1
      && state.map.top >= 0 && state.map.bottom <= state.vh + 1,
    `${label}: #map outside viewport ${JSON.stringify(state.map)} in ${state.vw}x${state.vh}`,
  );
  assert.ok(state.map.width >= 420 && state.map.height >= 300, `${label}: #map too small (${Math.round(state.map.width)}x${Math.round(state.map.height)})`);
};

try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(url);

  const summary = { viewports: [], panels: {}, legend: {}, focus: {} };

  // 1. 1366x768 and 1440x900 viewport bounds with the compact terrain bar in flow.
  for (const [width, height] of [[1366, 768], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    for (const mode of ['reimagined', 'realtime', 'classic']) {
      await loadFixture(page, mode);
      const state = await measureLayout(page);
      const label = `${mode} ${width}x${height}`;
      assertMapInViewport(state, label);

      const scrollBudget = Math.max(height, state.rootMinHeight + (state.scrollHeight - state.rootHeight));
      assert.ok(state.scrollHeight <= scrollBudget + 1, `${label}: scrollHeight ${state.scrollHeight} exceeds budget ${scrollBudget}`);

      if (mode === 'classic') {
        assert.equal(state.terrain.display, 'none', `${label}: terrain bar hides in Classic`);
        assert.equal(state.buttons.objective.hidden, true, `${label}: Objective toggle hides in Classic`);
        assert.equal(state.objective.visible, false, `${label}: Objective strip hides in Classic`);
      } else {
        assert.equal(state.terrain.visible, true, `${label}: terrain bar visible in ${mode}`);
        assert.equal(state.terrain.position, 'static', `${label}: compact terrain bar stays in normal flow`);
        assert.ok(state.terrain.top >= 0 && state.terrain.bottom <= state.map.top + 1, `${label}: terrain bar sits above #map without overlapping`);
        assert.equal(state.buttons.objective.hidden, false, `${label}: Objective toggle visible in ${mode}`);
        assert.equal(state.objective.visible, true, `${label}: Objective strip visible in ${mode}`);
      }

      assert.equal(state.legend.visible, false, `${label}: legend starts closed`);
      assert.equal(state.buttons.legend.ariaPressed, 'false');
      assert.equal(state.buttons.legend.ariaExpanded, 'false');

      summary.viewports.push({
        mode,
        viewport: `${width}x${height}`,
        map: `${Math.round(state.map.width)}x${Math.round(state.map.height)}`,
        mapBottom: Math.round(state.map.bottom),
        terrainPosition: state.terrain.position,
        scrollHeight: state.scrollHeight,
      });
    }
  }

  // 2. Collapsing/expanding Battle Journal and Command Console via buttons and
  //    keyboard shortcuts ('[', ']'), verifying map expansion without overflow.
  for (const [width, height] of [[1366, 768], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await loadFixture(page, 'reimagined');
    const base = await measureLayout(page);
    const tag = `${width}x${height}`;

    assert.equal(base.journal.visible, true, `${tag}: Battle journal starts visible`);
    assert.equal(base.console.visible, true, `${tag}: Command console starts visible`);
    assert.equal(base.buttons.journal.ariaPressed, 'true');
    assert.equal(base.buttons.console.ariaPressed, 'true');

    // Header toggle buttons
    await page.click('#toggle-journal');
    const noJournal = await measureLayout(page);
    assert.equal(noJournal.journal.visible, false, `${tag}: #toggle-journal hides Battle journal`);
    assert.equal(noJournal.bodyClasses.hideJournal, true);
    assert.equal(noJournal.buttons.journal.ariaPressed, 'false');
    assert.ok(noJournal.map.width > base.map.width + 50, `${tag}: hiding journal expands #map width`);
    assertMapInViewport(noJournal, `${tag} hide-journal button`);

    await page.click('#toggle-console');
    const neitherPanel = await measureLayout(page);
    assert.equal(neitherPanel.console.visible, false, `${tag}: #toggle-console hides Command console`);
    assert.equal(neitherPanel.bodyClasses.hideConsole, true);
    assert.equal(neitherPanel.buttons.console.ariaPressed, 'false');
    assert.ok(neitherPanel.map.width > noJournal.map.width + 50, `${tag}: hiding console expands #map width further`);
    assertMapInViewport(neitherPanel, `${tag} hide-journal+console buttons`);

    await page.click('#toggle-journal');
    await page.click('#toggle-console');
    const restoredButtons = await measureLayout(page);
    assert.equal(restoredButtons.journal.visible, true, `${tag}: #toggle-journal restores Battle journal`);
    assert.equal(restoredButtons.console.visible, true, `${tag}: #toggle-console restores Command console`);
    assert.equal(restoredButtons.buttons.journal.ariaPressed, 'true');
    assert.equal(restoredButtons.buttons.console.ariaPressed, 'true');
    assert.ok(Math.abs(restoredButtons.map.width - base.map.width) <= 2, `${tag}: map width restores cleanly after button toggles`);

    // In-panel Hide buttons
    await page.click('#battle-journal [data-panel-toggle="journal"]');
    await page.click('#console [data-panel-toggle="console"]');
    const hiddenInline = await measureLayout(page);
    assert.equal(hiddenInline.journal.visible, false, `${tag}: inline Hide collapses Battle journal`);
    assert.equal(hiddenInline.console.visible, false, `${tag}: inline Hide collapses Command console`);
    assert.ok(hiddenInline.map.width > base.map.width + 100, `${tag}: inline Hide expands #map width`);
    assertMapInViewport(hiddenInline, `${tag} inline hide`);
    await page.click('#toggle-journal');
    await page.click('#toggle-console');

    // Keyboard shortcuts ('[' and ']')
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('[');
    const keyNoJournal = await measureLayout(page);
    assert.equal(keyNoJournal.journal.visible, false, `${tag}: '[' hides Battle journal`);
    assert.equal(keyNoJournal.buttons.journal.ariaPressed, 'false');
    assert.ok(keyNoJournal.map.width > base.map.width + 50, `${tag}: '[' expands #map width`);
    assertMapInViewport(keyNoJournal, `${tag} key [`);

    await page.keyboard.press(']');
    const keyNeither = await measureLayout(page);
    assert.equal(keyNeither.console.visible, false, `${tag}: ']' hides Command console`);
    assert.equal(keyNeither.buttons.console.ariaPressed, 'false');
    assert.ok(keyNeither.map.width > keyNoJournal.map.width + 50, `${tag}: ']' expands #map width further`);
    assertMapInViewport(keyNeither, `${tag} key ]`);

    await page.keyboard.press('[');
    const keyOnlyConsoleHidden = await measureLayout(page);
    assert.equal(keyOnlyConsoleHidden.journal.visible, true, `${tag}: '[' restores Battle journal`);
    assert.equal(keyOnlyConsoleHidden.console.visible, false, `${tag}: Command console stays hidden`);
    assert.ok(keyOnlyConsoleHidden.map.width > base.map.width + 50, `${tag}: map stays expanded with console hidden`);
    assertMapInViewport(keyOnlyConsoleHidden, `${tag} console-only hidden`);

    await page.keyboard.press(']');
    const keyRestored = await measureLayout(page);
    assert.equal(keyRestored.journal.visible, true, `${tag}: both panels restored via shortcuts`);
    assert.equal(keyRestored.console.visible, true);
    assert.ok(Math.abs(keyRestored.map.width - base.map.width) <= 2, `${tag}: map width restores cleanly after shortcuts`);

    summary.panels[tag] = {
      baseWidth: Math.round(base.map.width),
      noJournalWidth: Math.round(keyNoJournal.map.width),
      noConsoleWidth: Math.round(keyOnlyConsoleHidden.map.width),
      bothHiddenWidth: Math.round(keyNeither.map.width),
    };
  }

  // 3. Opening and closing the #map-legend popover (buttons + shortcuts).
  await page.setViewportSize({ width: 1366, height: 768 });
  await loadFixture(page, 'reimagined');
  const beforeLegend = await measureLayout(page);
  assert.equal(beforeLegend.legend.visible, false, 'legend starts hidden');

  await page.click('#legend-toggle');
  const legendOpen = await measureLayout(page);
  assert.equal(legendOpen.legend.visible, true, '#legend-toggle opens #map-legend');
  assert.equal(legendOpen.buttons.legend.ariaPressed, 'true');
  assert.equal(legendOpen.buttons.legend.ariaExpanded, 'true');
  assert.equal(legendOpen.legend.position, 'absolute', '#map-legend renders as an overlay popover');
  assert.ok(
    legendOpen.legend.left >= legendOpen.mapPanel.left - 1
      && legendOpen.legend.right <= legendOpen.mapPanel.right + 1
      && legendOpen.legend.bottom <= legendOpen.mapPanel.bottom + 1,
    'legend popover stays contained inside .map-panel',
  );
  assert.ok(Math.abs(legendOpen.map.height - beforeLegend.map.height) <= 1, 'legend popover does not squash #map height');

  const legendCloseHit = await page.evaluate(() => {
    const closeBtn = document.querySelector('#map-legend [data-legend-close]');
    const rect = closeBtn.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit === closeBtn || closeBtn.contains(hit);
  });
  assert.equal(legendCloseHit, true, 'legend close button wins pointer hit testing');

  // Clicking inside the legend popover must not click through to trigger a map move.
  await page.click('#legend-note');
  const afterLegendBodyClick = await measureLayout(page);
  assert.equal(afterLegendBodyClick.turn, beforeLegend.turn, 'clicking inside #map-legend does not spend a turn');
  assert.equal(afterLegendBodyClick.legend.visible, true, 'clicking legend note keeps popover open');

  await page.click('#map-legend [data-legend-close]');
  const legendClosedBtn = await measureLayout(page);
  assert.equal(legendClosedBtn.legend.visible, false, 'Close button dismisses #map-legend');
  assert.equal(legendClosedBtn.buttons.legend.ariaPressed, 'false');
  assert.equal(legendClosedBtn.buttons.legend.ariaExpanded, 'false');

  // Keyboard toggle ('?' to open, 'k' to close)
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('?');
  assert.equal((await measureLayout(page)).legend.visible, true, "'?' opens #map-legend");
  await page.keyboard.press('k');
  assert.equal((await measureLayout(page)).legend.visible, false, "'k' closes #map-legend");

  // Re-open via #legend-toggle and close via #legend-toggle again
  await page.click('#legend-toggle');
  assert.equal((await measureLayout(page)).legend.visible, true, '#legend-toggle re-opens popover');
  await page.click('#legend-toggle');
  assert.equal((await measureLayout(page)).legend.visible, false, '#legend-toggle closes popover');

  summary.legend = {
    overlayHeight: Math.round(legendOpen.legend.height),
    closeHit: legendCloseHit,
    noTurnSpend: afterLegendBodyClick.turn === beforeLegend.turn,
  };

  // 4. Entering and exiting Focus Mode ('z' and #focus-toggle), verifying
  //    topbar/panels collapse and restore cleanly (including custom pre-focus state).
  const beforeFocus = await measureLayout(page);
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('z');
  const inFocus = await measureLayout(page);
  assert.equal(inFocus.bodyClasses.focusMode, true, "'z' enables body.focus-mode");
  assert.equal(inFocus.buttons.focus.ariaPressed, 'true', '#focus-toggle reflects active focus mode');
  assert.equal(inFocus.topbar.visible, false, 'Focus Mode hides .topbar');
  assert.equal(inFocus.journal.visible, false, 'Focus Mode hides Battle journal');
  assert.equal(inFocus.objective.visible, false, 'Focus Mode hides Objective strip');
  assert.equal(inFocus.report.visible, false, 'Focus Mode hides Mission status report');
  assert.ok(inFocus.map.width > beforeFocus.map.width + 50, 'Focus Mode expands #map width');
  assert.ok(inFocus.map.height > beforeFocus.map.height + 50, 'Focus Mode expands #map height');
  assertMapInViewport(inFocus, 'focus-mode 1366x768');
  assert.ok(inFocus.scrollHeight <= inFocus.vh + 1, `Focus Mode fits cleanly in viewport (${inFocus.scrollHeight} > ${inFocus.vh})`);

  await page.keyboard.press('z');
  const afterFocus = await measureLayout(page);
  assert.equal(afterFocus.bodyClasses.focusMode, false, "'z' exits body.focus-mode");
  assert.equal(afterFocus.buttons.focus.ariaPressed, 'false');
  assert.equal(afterFocus.topbar.visible, true, 'exiting Focus Mode restores .topbar');
  assert.equal(afterFocus.journal.visible, true, 'exiting Focus Mode restores Battle journal');
  assert.equal(afterFocus.objective.visible, true, 'exiting Focus Mode restores Objective strip');
  assert.equal(afterFocus.report.visible, true, 'exiting Focus Mode restores Mission status report');
  assert.equal(afterFocus.console.visible, true, 'exiting Focus Mode preserves Command console');
  assert.ok(Math.abs(afterFocus.map.width - beforeFocus.map.width) <= 2, 'exiting Focus Mode restores #map width');
  assert.ok(Math.abs(afterFocus.map.height - beforeFocus.map.height) <= 2, 'exiting Focus Mode restores #map height');

  // Custom pre-focus layout: hide Report beforehand, toggle Console inside Focus
  // Mode, and verify exiting via #focus-toggle restores the exact pre-focus state.
  await page.click('#toggle-report');
  assert.equal((await measureLayout(page)).report.visible, false, 'pre-focus report hidden');
  await page.click('#focus-toggle');
  assert.equal((await measureLayout(page)).bodyClasses.focusMode, true, '#focus-toggle enters Focus Mode');
  await page.keyboard.press(']');
  await page.click('#focus-toggle');
  const afterCustomFocus = await measureLayout(page);
  assert.equal(afterCustomFocus.bodyClasses.focusMode, false, '#focus-toggle exits Focus Mode');
  assert.equal(afterCustomFocus.topbar.visible, true, 'topbar restored after button Focus Mode exit');
  assert.equal(afterCustomFocus.journal.visible, true, 'pre-focus visible journal restored');
  assert.equal(afterCustomFocus.objective.visible, true, 'pre-focus visible objective restored');
  assert.equal(afterCustomFocus.console.visible, true, 'pre-focus visible console restored');
  assert.equal(afterCustomFocus.report.visible, false, 'pre-focus hidden report remains hidden after Focus Mode exit');

  // Requesting a report command auto-reopens a collapsed Report panel.
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('r');
  assert.equal((await measureLayout(page)).report.visible, true, 'rollcall report auto-reopens collapsed Report panel');

  // Chrome shortcuts stay inert while a modal dialog owns the keyboard.
  await page.click('#new-game');
  await page.waitForSelector('#new-game-dialog[open]');
  await page.keyboard.press('[');
  await page.keyboard.press(']');
  await page.keyboard.press('z');
  await page.click('#new-game-form button[value="cancel"]');
  const afterDialog = await measureLayout(page);
  assert.equal(afterDialog.journal.visible, true, 'shortcuts ignored while dialog is open (journal)');
  assert.equal(afterDialog.console.visible, true, 'shortcuts ignored while dialog is open (console)');
  assert.equal(afterDialog.bodyClasses.focusMode, false, 'shortcuts ignored while dialog is open (focus)');

  summary.focus = {
    baseMap: `${Math.round(beforeFocus.map.width)}x${Math.round(beforeFocus.map.height)}`,
    focusMap: `${Math.round(inFocus.map.width)}x${Math.round(inFocus.map.height)}`,
    restoredMap: `${Math.round(afterFocus.map.width)}x${Math.round(afterFocus.map.height)}`,
    customPreFocusPreserved: afterCustomFocus.report.visible === false && afterCustomFocus.console.visible === true,
  };

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser.close();
}
