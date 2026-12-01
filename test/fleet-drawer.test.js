import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, getShip, orderFor, shieldCapacity } from '../game/state.js';
import { applyPlayerAction } from '../game/actions.js';
import {
  DRAWER_ORDERS,
  DRAWER_STANCES,
  FLEET_SIGNAL_LIST,
  SQUADRON_MACROS,
  bindFleetDrawer,
  computeSquadronMacro,
  fleetDrawerModel,
  renderFleetDrawer,
} from '../ui/fleet-drawer.js';

test('fleetDrawerModel returns unavailable outside Reimagined and sorts Reimagined hulls flagship -> capitals -> escorts -> prizes', () => {
  const classic = createGame({ seed: 'drawer-classic' });
  assert.equal(fleetDrawerModel(classic).available, false);
  assert.equal(renderFleetDrawer(classic), '');

  const base = createGame({ seed: 'drawer-sort', reimagined: true });
  const flagship = getShip(base, base.playerShipId);
  const foe = base.ships.find((s) => s.faction !== flagship.faction && s.className === 'Cruiser');
  const deadFed = base.ships.find((s) => s.faction === flagship.faction && s.id !== flagship.id && s.className === 'Scout');
  const game = {
    ...base,
    ships: base.ships.map((s) => {
      if (s.id === foe.id) return { ...s, faction: flagship.faction, prize: { from: 'Axis', turn: 3 } };
      if (s.id === deadFed.id) return { ...s, status: 'destroyed' };
      return s;
    }),
  };

  const before = JSON.stringify(game);
  const rngBefore = game.randomStep;
  const model = fleetDrawerModel(game, { contextShipId: flagship.id });

  assert.equal(model.available, true);
  assert.equal(model.ships.some((s) => s.id === deadFed.id), false, 'destroyed hulls are excluded');
  assert.equal(model.ships[0].id, flagship.id, 'flagship sorts first');
  assert.equal(model.ships[0].tier, 'flagship');

  const tiers = model.ships.map((s) => s.tier);
  const order = { flagship: 0, capital: 1, escort: 2, prize: 3 };
  for (let i = 1; i < tiers.length; i += 1) {
    assert.ok(order[tiers[i]] >= order[tiers[i - 1]], `tier order monotonic: ${tiers.join(' -> ')}`);
  }
  assert.equal(model.ships[model.ships.length - 1].id, foe.id, 'captured prize sorts into prize tier');

  assert.equal(JSON.stringify(game), before, 'pure projection mutates nothing');
  assert.equal(game.randomStep, rngBefore, 'consumes zero gameplay RNG');
});

test('fleetDrawerModel reports honest radio-contact, ion storm, scarring, and never leaks unseen enemies to intercept', () => {
  const base = createGame({ seed: 'drawer-honesty', reimagined: true });
  const flagship = getShip(base, base.playerShipId);
  const allyStorm = base.ships.find((s) => s.faction === flagship.faction && s.id !== flagship.id && s.className === 'Cruiser');
  const allyFar = base.ships.find((s) => s.faction === flagship.faction && s.id !== flagship.id && s.id !== allyStorm.id && s.className !== 'Starbase');
  const foe = base.ships.find((s) => s.faction !== flagship.faction && s.status === 'active');

  const game = {
    ...base,
    terrain: [
      { id: 'storm-1', type: 'ion-storm', x: 115, y: 100, radius: 20 },
      { id: 'neb-1', type: 'nebula', x: 130, y: 100, radius: 15 },
    ],
    ships: base.ships.map((s) => {
      if (s.id === flagship.id) return { ...s, x: 80, y: 100, kills: 3, scars: [{ arc: 'fore', cause: 'phasers', weight: 4 }] };
      if (s.id === allyStorm.id) return { ...s, x: 115, y: 100 }; // inside ion storm core
      if (s.id === allyFar.id) return { ...s, x: 310, y: 310 }; // far out of radio contact
      if (s.id === foe.id) return { ...s, x: 130, y: 100 }; // hidden inside nebula
      if (s.faction !== flagship.faction) return { ...s, x: 300, y: 300 }; // beyond mapper range
      return s;
    }),
  };

  const model = fleetDrawerModel(game);
  const flagRow = model.ships.find((s) => s.id === flagship.id);
  const stormRow = model.ships.find((s) => s.id === allyStorm.id);
  const farRow = model.ships.find((s) => s.id === allyFar.id);

  assert.equal(flagRow.isAce, true);
  assert.equal(flagRow.scarred, true);
  assert.equal(flagRow.radio.state, 'clear');
  assert.equal(stormRow.radio.state, 'jammed', 'ally in ion storm core reports Storm jammed');
  assert.equal(farRow.radio.state, 'delayed', 'out-of-range ally reports Out of contact');
  assert.equal(flagRow.defaultTargets.intercept, null, 'nebula-hidden / beyond-mapper enemies are never leaked into intercept default');
});

test('computeSquadronMacro produces standard applyPlayerAction-valid order descriptors for all 4 macros', () => {
  const base = createGame({ seed: 'drawer-macros', reimagined: true });
  const flagship = getShip(base, base.playerShipId);
  const woundedCruiser = base.ships.find((s) => s.faction === flagship.faction && s.className === 'Cruiser');
  const game = {
    ...base,
    ships: base.ships.map((s) => {
      if (s.id === woundedCruiser.id) {
        const low = Math.floor(shieldCapacity(s) * 0.25);
        return { ...s, shields: low };
      }
      return s;
    }),
  };

  assert.equal(SQUADRON_MACROS.length, 4);

  // 1. focus-idle: healthy idle/free non-base non-flagship hulls -> focus
  const focusActions = computeSquadronMacro(game, 'focus-idle');
  assert.ok(focusActions.length > 0);
  assert.equal(focusActions.some((a) => a.shipId === woundedCruiser.id), false, 'wounded ship excluded from focus-idle');
  assert.equal(focusActions.some((a) => a.shipId === flagship.id), false, 'flagship excluded');
  assert.equal(focusActions.some((a) => a.shipId === 'xanadu'), false, 'starbase excluded');

  // 2. withdraw-wounded: < 40% shields non-base non-flagship -> withdraw
  const withdrawActions = computeSquadronMacro(game, 'withdraw-wounded');
  assert.equal(withdrawActions.length, 1);
  assert.equal(withdrawActions[0].shipId, woundedCruiser.id);
  assert.equal(withdrawActions[0].order.type, 'withdraw');

  // 3. screen-flagship: escort/cruiser hulls -> screen flagship
  const screenActions = computeSquadronMacro(game, 'screen-flagship');
  assert.ok(screenActions.length > 0);
  for (const act of screenActions) {
    assert.equal(act.order.type, 'screen');
    assert.equal(act.targetId, flagship.id);
  }

  // 4. escort-carriers: fast hulls -> escort Carrier/Artillery
  const escortActions = computeSquadronMacro(game, 'escort-carriers');
  assert.ok(escortActions.length > 0);
  const supportIds = new Set(game.ships
    .filter((s) => s.faction === flagship.faction && ['Carrier', 'Artillery'].includes(s.className))
    .map((s) => s.id));
  for (const act of escortActions) {
    assert.equal(act.order.type, 'escort');
    assert.ok(supportIds.has(act.targetId), `fast hull escorts Carrier/Artillery (${act.targetId})`);
  }

  // Verify every emitted macro descriptor executes cleanly via standard applyPlayerAction!
  for (const actions of [focusActions, withdrawActions, screenActions, escortActions]) {
    let next = game;
    const beforeStep = next.randomStep;
    for (const action of actions) {
      const outcome = applyPlayerAction(next, action);
      assert.notEqual(outcome.game, next, `macro action accepted cleanly: ${JSON.stringify(action)}`);
      next = outcome.game;
      const delivered = orderFor(next, action.shipId) ?? next.pendingOrders?.[action.shipId];
      assert.equal(delivered?.type, action.order.type);
    }
    assert.equal(next.randomStep, beforeStep, 'standing orders consume zero gameplay RNG');
  }

  // Fallback to flagship when no Carrier/Artillery survives.
  const noSupport = {
    ...game,
    ships: game.ships.map((s) => (['Carrier', 'Artillery'].includes(s.className) && s.faction === flagship.faction ? { ...s, status: 'destroyed' } : s)),
  };
  const fallbackEscort = computeSquadronMacro(noSupport, 'escort-carriers');
  assert.ok(fallbackEscort.length > 0);
  for (const act of fallbackEscort) {
    assert.equal(act.targetId, flagship.id, 'falls back to flagship when no Carrier/Artillery survives');
  }
});

test('renderFleetDrawer outputs accessible markup and bindFleetDrawer dispatches focus, order, stance, and macro handlers', () => {
  const game = createGame({ seed: 'drawer-html', reimagined: true });
  const flagship = getShip(game, game.playerShipId);
  const cruiser = game.ships.find((s) => s.faction === flagship.faction && s.className === 'Cruiser');
  const html = renderFleetDrawer(game, { contextShipId: flagship.id });

  assert.match(html, /data-console-key="fleet-drawer"/);
  assert.match(html, /data-fleet-focus="fed-flagship"/);
  assert.match(html, /schematic-radial-svg compact/, 'includes compact 4-arc shield diagram per hull');
  for (const opt of DRAWER_ORDERS) {
    assert.match(html, new RegExp(`value="${opt.value}"`), `includes ${opt.value} standing order option`);
  }
  for (const st of DRAWER_STANCES) {
    assert.match(html, new RegExp(`data-fleet-stance="${st.value}"`), `includes ${st.label} stance button`);
    assert.ok(html.includes(`>${st.label}</button>`), `renders user-facing label ${st.label}`);
  }
  assert.equal(DRAWER_STANCES.find((s) => s.value === 'standard')?.label, 'Standard', 'unified Standard label matches console & ship menu');
  assert.equal(DRAWER_STANCES.find((s) => s.value === 'silent')?.label, 'Silent', 'includes Silent running 4th stance');
  for (const sig of FLEET_SIGNAL_LIST) {
    assert.match(html, new RegExp(`data-fleet-signal="${sig.id}"`), `renders ${sig.id} fleet signal button`);
  }
  for (const macro of SQUADRON_MACROS) {
    assert.match(html, new RegExp(`data-fleet-macro="${macro.id}"`), `renders ${macro.id} macro button`);
  }

  // Exercise bindFleetDrawer with a lightweight mock root.
  const listeners = new Map();
  const root = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const calls = [];
  const unbind = bindFleetDrawer(root, {
    onFocusShip: (id) => calls.push(['focus', id]),
    onOrder: (id, order) => calls.push(['order', id, order]),
    onStance: (id, stance) => calls.push(['stance', id, stance]),
    onSignal: (signalId) => calls.push(['signal', signalId]),
    onMacro: (macroId) => calls.push(['macro', macroId]),
  });

  // Ship focus click
  listeners.get('click')({ target: { dataset: { fleetFocus: cruiser.id }, closest: () => null } });
  // Stance click (Standard -> engine 'standard', Silent -> engine 'silent')
  listeners.get('click')({ target: { dataset: { fleetStance: 'standard', stanceShip: cruiser.id }, closest: () => null } });
  listeners.get('click')({ target: { dataset: { fleetStance: 'silent', stanceShip: cruiser.id }, closest: () => null } });
  // Fleet signal click
  listeners.get('click')({ target: { dataset: { fleetSignal: 'line-abreast' }, closest: () => null } });
  // Macro click
  listeners.get('click')({ target: { dataset: { fleetMacro: 'screen-flagship' }, closest: () => null } });
  // Standing order select change ('free' -> engine 'focus', 'screen' -> with targetId, 'relay' -> relay)
  listeners.get('change')({
    target: {
      dataset: { fleetOrder: cruiser.id },
      value: 'free',
      selectedOptions: [{ value: 'free', dataset: {} }],
      closest: () => null,
    },
  });
  listeners.get('change')({
    target: {
      dataset: { fleetOrder: cruiser.id },
      value: 'screen',
      selectedOptions: [{ value: 'screen', dataset: { targetId: flagship.id } }],
      closest: () => null,
    },
  });
  listeners.get('change')({
    target: {
      dataset: { fleetOrder: cruiser.id },
      value: 'relay',
      selectedOptions: [{ value: 'relay', dataset: {} }],
      closest: () => null,
    },
  });

  assert.deepEqual(calls, [
    ['focus', cruiser.id],
    ['stance', cruiser.id, 'standard'],
    ['stance', cruiser.id, 'silent'],
    ['signal', 'line-abreast'],
    ['macro', 'screen-flagship'],
    ['order', cruiser.id, { type: 'focus', targetId: null, requested: 'free', needsTarget: false }],
    ['order', cruiser.id, { type: 'screen', targetId: flagship.id, requested: 'screen', needsTarget: false }],
    ['order', cruiser.id, { type: 'relay', targetId: null, requested: 'relay', needsTarget: false }],
  ]);

  unbind();
  assert.equal(listeners.size, 0, 'unbind removes all listeners cleanly');

  // Escapes ship names cleanly to prevent markup injection.
  const xssGame = {
    ...game,
    ships: game.ships.map((s) => (s.id === flagship.id ? { ...s, name: '<script>alert(1)</script>' } : s)),
  };
  const xssHtml = renderFleetDrawer(xssGame);
  assert.doesNotMatch(xssHtml, /<script>alert/);
  assert.match(xssHtml, /&lt;script&gt;alert/);
});
