import { GRID_SIZE, SCENARIO_IDS, SURGICAL_DAMAGE_FACTOR, WEAPONS } from '../game/constants.js';
import { factionText } from './faction-identity.js';
import { worldFromViewport } from './camera.js';
import { escapeHtml } from './html.js';

/** Normalize new-game choices at submission, even if hidden controls are stale. */
export const normalizeNewGameOptions = ({ ruleset, campaign = false, realtime = false, scenario = 'annihilation', loadout = null, volatileSpace, campaignRealtime } = {}) => {
  const reimagined = ruleset === 'reimagined';
  const wantsCampaign = reimagined && Boolean(campaign);
  const validScenario = SCENARIO_IDS.includes(scenario)
    && !(scenario === 'defend-xanadu' && loadout?.xanadu === false);
  return {
    reimagined,
    campaign: wantsCampaign,
    realtime: reimagined && !wantsCampaign && Boolean(realtime),
    scenario: reimagined && validScenario ? scenario : 'annihilation',
    loadout: reimagined ? loadout : null,
    ...(volatileSpace !== undefined ? { volatileSpace: reimagined && !wantsCampaign && Boolean(volatileSpace) } : {}),
    ...(campaignRealtime !== undefined ? { campaignRealtime: wantsCampaign && Boolean(campaignRealtime) } : {}),
  };
};

const keys = Object.freeze({
  '0': 'computer',
  '1': 'shields',
  '2': 'move',
  '3': 'phasers',
  '4': 'photons',
  '5': 'tractor',
  '6': 'scan',
  '7': 'map',
  '8': 'transport',
  '9': 'radio',
  '-': 'hyperspace',
  '=': 'self-destruct',
  Tab: 'pass',
  '`': 'autopilot',
  Escape: 'resign',
  d: 'launch',
  D: 'launch',
  i: 'ion',
  I: 'ion',
  t: 'spread',
  T: 'spread',
  x: 'disengage',
  X: 'disengage',
  v: 'sensor-ping',
  V: 'sensor-ping',
  p: 'pass',
  P: 'pass',
  f: 'fleet',
  F: 'fleet',
  r: 'rollcall',
  R: 'rollcall',
  s: 'shots',
  S: 'shots',
  l: 'statistics',
  L: 'statistics',
  Backspace: 'fullmap',
});

/** Whether focus currently sits on something Tab is supposed to reach. */
const isFocusable = (element) => Boolean(element?.matches?.('button, input, select, textarea, summary, a[href], [tabindex]'));

/**
 * The hull a pointer or focus is resting on. The minimap's dots carry ship ids too,
 * but they are a camera rather than a contact: reading one from there would draw
 * the card beside a hull the player is not pointing at.
 */
const restingShipId = (target) => {
  const node = target?.closest?.('[data-ship-id]');
  if (!node || node.closest?.('#minimap') || node.closest?.('#ship-menu') || node.closest?.('#console') || node.closest?.('#fleet-drawer-panel')) return null;
  return node.dataset.shipId ?? null;
};

export const bindInput = (root, dispatch, getCamera = () => ({ minX: 0, minY: 0, size: GRID_SIZE })) => {
  root.addEventListener('change', (event) => {
    if (event.target.id === 'contact-picker' && event.target.value) {
      dispatch({ type: 'map-select', targetId: event.target.value, fromContactPicker: true });
    }
  });
  // Resting on a hull reads it: the app answers with the sensor card and the free
  // sweep that identifies the contact. Only a CHANGE of hull is dispatched, so
  // crossing the console, the terrain, or empty field costs nothing at all.
  let resting = null;
  const restOn = (target) => {
    const id = restingShipId(target);
    if (id === resting) return;
    resting = id;
    dispatch({ type: 'sensor-hover', targetId: id });
  };
  root.addEventListener('pointerover', (event) => {
    if (document.querySelector('dialog[open]')) return;
    restOn(event.target);
  });
  root.addEventListener('pointerleave', () => restOn(null));
  // Keyboard parity: tabbing onto a hull reads the same card the pointer does.
  root.addEventListener('focusin', (event) => {
    if (document.querySelector('dialog[open]')) return;
    restOn(event.target);
  });
  root.addEventListener('focusout', () => restOn(null));
  root.addEventListener('click', (event) => {
    // Ship menu tabs (Actions | Interior) switch inspector panes without spending a turn.
    const menuTab = event.target.closest('[data-menu-tab]');
    if (menuTab) {
      dispatch({ type: 'menu-tab', tab: menuTab.dataset.menuTab });
      return;
    }
    // Refit choices live beside the order picker and carry the hull they are for.
    const refitButton = event.target.closest('[data-refit]');
    if (refitButton) {
      dispatch({ type: 'refit', shipId: refitButton.dataset.refitShip, kind: refitButton.dataset.refit });
      return;
    }
    // Order buttons live in the ship menu and carry the ship they are for.
    const orderButton = event.target.closest('[data-order]');
    if (orderButton) {
      dispatch({ type: 'orders', shipId: orderButton.dataset.orderShip, order: { type: orderButton.dataset.order } });
      return;
    }
    // Combat-stance buttons live in the ship menu (round 21) and carry the hull
    // they are for. Setting a stance is a free action, so this never spends the turn.
    const shipStanceButton = event.target.closest('[data-ship-stance]');
    if (shipStanceButton) {
      dispatch({ type: 'stance', stance: shipStanceButton.dataset.shipStance, shipId: shipStanceButton.dataset.stanceShip });
      return;
    }
    // Helm turns live in the ship menu (round 23) and carry the hull they are for.
    // Turning is a free action, like stance and power, so this never spends the turn.
    const shipFacingButton = event.target.closest('[data-ship-facing]');
    if (shipFacingButton) {
      dispatch({ type: 'facing', deltaDegrees: Number(shipFacingButton.dataset.shipFacing), shipId: shipFacingButton.dataset.facingShip });
      return;
    }
    // Shield-focus buttons live in the ship menu (round 23); the empty value is
    // the "Auto" (weakest-arc-first) choice, dispatched as null to clear the focus.
    const shipArcButton = event.target.closest('[data-ship-arc-focus]');
    if (shipArcButton) {
      dispatch({ type: 'arcFocus', arc: shipArcButton.dataset.shipArcFocus || null, shipId: shipArcButton.dataset.arcFocusShip });
      return;
    }
    // Carrier drone wing mode buttons live in the console and ship menu (Stream 4).
    const droneModeButton = event.target.closest('[data-drone-mode]');
    if (droneModeButton) {
      if (droneModeButton.disabled) return;
      dispatch({
        type: 'drone-mode',
        mode: droneModeButton.dataset.droneMode,
        ...(droneModeButton.dataset.droneShip ? { shipId: droneModeButton.dataset.droneShip } : {}),
      });
      return;
    }
    // Real-time follow-up action queue button (Stream 5).
    const queueBtn = event.target.closest('[data-queue-command]');
    if (queueBtn) {
      if (queueBtn.disabled || queueBtn.getAttribute?.('aria-disabled') === 'true') return;
      const queued = {
        type: queueBtn.dataset.queueCommand,
        ...(queueBtn.dataset.queueTarget ? { targetId: queueBtn.dataset.queueTarget } : {}),
        ...(queueBtn.dataset.queueSlingshot === 'true' ? { slingshot: true } : {}),
      };
      dispatch({ type: 'queue-action', queued });
      return;
    }
    // Ship-menu commands carry the hull they were opened for, so they skip the
    // target prompt the console buttons need.
    const menuCommand = event.target.closest('[data-ship-command]');
    if (menuCommand) {
      if (menuCommand.disabled || menuCommand.getAttribute?.('aria-disabled') === 'true') return;
      dispatch({
        type: menuCommand.dataset.shipCommand,
        targetId: menuCommand.dataset.shipTarget,
        ...(menuCommand.dataset.shipSlingshot === 'true' ? { slingshot: true } : {}),
      });
      return;
    }
    // One-click reactor/relay surplus auto-distribution (Stream 4).
    const surplusButton = event.target.closest('[data-power-surplus]');
    if (surplusButton) {
      if (surplusButton.disabled) return;
      dispatch({
        type: 'power',
        autoSurplus: true,
        fleet: surplusButton.dataset.powerSurplus !== 'ship',
        ...(surplusButton.dataset.powerShip ? { shipId: surplusButton.dataset.powerShip } : {}),
      });
      return;
    }
    // Reactor power pips live in the console and nudge one sink by a delta. Setting
    // power is a free action, so this never spends the stardate.
    const powerButton = event.target.closest('[data-power-sink]');
    if (powerButton) {
      dispatch({ type: 'power', sink: powerButton.dataset.powerSink, delta: Number(powerButton.dataset.powerDelta) });
      return;
    }
    // Combat-stance buttons live in the console (round 21) and set the command
    // ship's stance — also a free action.
    const stanceButton = event.target.closest('[data-stance]');
    if (stanceButton) {
      dispatch({ type: 'stance', stance: stanceButton.dataset.stance });
      return;
    }
    // The helm and shield-focus controls live in the console (round 23) and steer
    // the command ship — free actions, like the stance buttons above.
    const facingButton = event.target.closest('[data-facing-turn]');
    if (facingButton) {
      dispatch({ type: 'facing', deltaDegrees: Number(facingButton.dataset.facingTurn) });
      return;
    }
    const arcFocusButton = event.target.closest('[data-arc-focus]');
    if (arcFocusButton) {
      dispatch({ type: 'arcFocus', arc: arcFocusButton.dataset.arcFocus || null });
      return;
    }
    // The menu body is not empty space: clicking it may never become a maneuver.
    if (event.target.closest('#ship-menu')) return;
    // Neither is the camera or HUD chrome (minimap, zoom buttons, terrain controls, legend, focus pill, fleet drawer, mini schematic) that overlays the map or console.
    if (event.target.closest('#minimap') || event.target.closest('#camera-controls') || event.target.closest('#terrain-controls') || event.target.closest('#map-legend') || event.target.closest('#focus-pill') || event.target.closest('#fleet-drawer-panel') || event.target.closest('.flagship-mini-schematic')) return;
    const command = event.target.closest('[data-command]')?.dataset.command;
    if (command) dispatch({ type: command });
    const ship = event.target.closest('[data-ship-id]')?.dataset.shipId;
    if (ship) dispatch({ type: 'map-select', targetId: ship });
    if (command || ship) return;

    // Clicking empty space on the tactical map is a maneuver order. The map is drawn
    // in grid percentages, so the click offset converts straight to coordinates.
    const map = event.target.closest('#map');
    if (!map?.getBoundingClientRect) return;
    if (map.dataset?.suppressClick === '1') {
      delete map.dataset.suppressClick;
      return;
    }
    // An open ship menu takes the next map click the way any popover does: it closes
    // instead of firing a maneuver at the point the player clicked to dismiss it.
    if (document.querySelector('#ship-menu[open]')) {
      dispatch({ type: 'menu-close' });
      return;
    }
    // Magnetic ship-click forgiveness (~4px): a near-miss on a ship edge selects
    // the hull rather than accidentally burning a turn on a move order.
    if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && map.querySelectorAll) {
      const PAD = 4;
      let nearest = null;
      let nearestDist = Infinity;
      for (const candidate of map.querySelectorAll('.ship[data-ship-id]')) {
        const box = candidate.getBoundingClientRect?.();
        if (!box || !box.width || !box.height) continue;
        if (event.clientX >= box.left - PAD && event.clientX <= box.right + PAD
          && event.clientY >= box.top - PAD && event.clientY <= box.bottom + PAD) {
          const cx = box.left + box.width / 2;
          const cy = box.top + box.height / 2;
          const d = Math.hypot(event.clientX - cx, event.clientY - cy);
          if (d < nearestDist) {
            nearestDist = d;
            nearest = candidate.dataset.shipId;
          }
        }
      }
      if (nearest) {
        dispatch({ type: 'map-select', targetId: nearest });
        return;
      }
    }
    const rect = map.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const win = getCamera();
    const point = worldFromViewport((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height, win);
    // Overview letterboxing is outside the playable field, never a move target.
    if (win.gridSize && (point.x < 0 || point.y < 0 || point.x > win.gridSize || point.y > win.gridSize)) return;
    dispatch({
      type: 'map-click',
      ...point,
    });
  });

  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (root?.hidden) return;
    if (event.target.matches('input,select,textarea')) return;
    // A modal prompt owns the keyboard. Without this guard Escape resigns command
    // instead of dismissing the dialog, and command keys fire behind the modal.
    if (document.querySelector('dialog[open]')) return;
    // Layered Escape chain: dismiss transient overlays before offering Resign.
    if (event.key === 'Escape') {
      if (document.querySelector('#ship-menu[open]')) {
        event.preventDefault();
        dispatch({ type: 'menu-close' });
        return;
      }
      if (document.body?.classList?.contains('fleet-drawer-open')) {
        event.preventDefault();
        dispatch({ type: 'fleet-drawer-close' });
        return;
      }
      if (document.body?.classList?.contains('legend-open')) {
        event.preventDefault();
        dispatch({ type: 'legend-close' });
        return;
      }
      if (document.body?.classList?.contains('focus-mode')) {
        event.preventDefault();
        dispatch({ type: 'focus-exit' });
        return;
      }
    }
    // Tab is the original's "pass turn", but swallowing it traps keyboard users on
    // whichever control they reached first — the command panel is twenty buttons that
    // could not be tabbed through at all. Let Tab traverse whenever focus is already
    // on a control or the user is going backwards; `P` passes from anywhere.
    if (event.key === 'Tab' && (event.shiftKey || isFocusable(document.activeElement))) return;
    const command = keys[event.key];
    if (!command) return;
    event.preventDefault();
    dispatch({ type: command });
  });
};

/**
 * Whether the button that submitted a `method="dialog"` form was its Confirm.
 * Every button in these dialogs is a submit button — Cancel just carries
 * `value="cancel"` — so the form submits whichever is pressed, and the submitter
 * is what tells them apart. With no submitter at all the answer is no, which
 * fails closed: a prompt that cannot be read is a prompt that does nothing.
 */
const submittedConfirm = (event) => event?.submitter?.value === 'confirm';

let activeTargetPrompt = null;
/** Called by the app's live redraw/frame boundary; preserves the selected ID. */
export const refreshTargetPrompt = () => activeTargetPrompt?.();

export const promptForTarget = (title, ships, options = {}) => new Promise((resolve) => {
  const dialog = document.querySelector('#target-dialog');
  const form = document.querySelector('#target-form');
  const select = document.querySelector('#target-select');
  document.querySelector('#target-title').textContent = title;
  select.innerHTML = ships
    .map((ship) => {
      const label = options.formatOption
        ? options.formatOption(ship)
        : `${ship.name} — ${factionText(ship.faction)} (${ship.status})`;
      return `<option value="${escapeHtml(ship.id)}">${escapeHtml(label)}</option>`;
    })
    .join('');
  if (options.defaultId) {
    // A named hull that went away must keep its identity. Never let the browser
    // select the first remaining contact in its place.
    if (!ships.some((ship) => ship.id === options.defaultId)) {
      select.innerHTML += `<option value="${escapeHtml(options.defaultId)}">Selected target unavailable</option>`;
    }
    select.value = options.defaultId;
  }
  document.querySelector('#amount-label').hidden = !options.amount;
  document.querySelector('#command-transfer-label').hidden = !options.transfer;

  // Precision fire adds two dials to a phaser prompt: the system the beam is
  // called to, and the power it is fired at. Both stay hidden unless the war
  // option is on and the prompt was opened for phasers.
  const precision = options.precision ?? null;
  const focusLabel = document.querySelector('#focus-label');
  const powerLabel = document.querySelector('#power-label');
  const readout = document.querySelector('#power-readout');
  const focusSelect = document.querySelector('#focus-select');
  const powerSlider = document.querySelector('#phaser-power');
  focusLabel.hidden = !precision;
  powerLabel.hidden = !precision;
  readout.hidden = !precision;
  let syncFocusSystems = null;
  if (precision) {
    const describe = () => {
      const power = Number(powerSlider.value);
      const scaled = precision.nominal * (power / 100);
      const { spread } = WEAPONS.phasers;
      readout.textContent = focusSelect.value === 'standard'
        ? `≈ ${Math.max(0, Math.round(scaled * (1 - spread)))}–${Math.round(scaled * (1 + spread))} damage, standard spread.`
        : `≈ up to ${Math.round(scaled * SURGICAL_DAMAGE_FACTOR)} damage to ${focusSelect.value}, no crew losses.`;
    };
    const populateSystems = (preferredFocus) => {
      const rawList = precision.systemsForTarget?.(select.value) ?? precision.systems ?? [];
      const entries = rawList.map((item) => (typeof item === 'string'
        ? { value: item, label: item[0].toUpperCase() + item.slice(1) }
        : item));
      focusSelect.innerHTML = [{ value: 'standard', label: 'Standard targeting' }, ...entries]
        .map((entry) => `<option value="${escapeHtml(entry.value)}">${escapeHtml(entry.label)}</option>`)
        .join('');
      const hasOption = [...(focusSelect.options ?? [])].some((option) => option.value === preferredFocus);
      focusSelect.value = hasOption ? preferredFocus : 'standard';
      describe();
    };
    powerSlider.value = String(Number.isFinite(precision.power) ? precision.power : 100);
    syncFocusSystems = () => populateSystems(focusSelect.value || precision.focus);
    populateSystems(precision.focus);
    powerSlider.oninput = describe;
    focusSelect.onchange = describe;
  }

  let resolved = false;
  const details = () => ({
    targetId: select.value,
    amount: Number(document.querySelector('#crew-amount').value),
    transferCommand: document.querySelector('#transfer-command').checked,
    ...(precision ? {
      focus: focusSelect.value === 'standard' ? null : focusSelect.value,
      power: Number(powerSlider.value),
    } : {}),
  });
  const explanation = document.querySelector('#target-explanation');
  const shotFactors = document.querySelector('#target-shot-factors');
  const confirm = form.querySelector?.('button[value="confirm"]') ?? document.querySelector('#target-form button[value="confirm"]');
  const queueBtn = form.querySelector?.('#target-queue-btn') ?? document.querySelector('#target-queue-btn');
  const inspect = () => {
    const current = details();
    const result = options.availability?.(current) ?? { available: Boolean(select.value), text: select.value ? '' : 'No known target is available.' };
    if (explanation) { explanation.hidden = !result.text; explanation.textContent = result.text ?? ''; }
    if (shotFactors) {
      const html = options.shotPreview?.(current) ?? '';
      shotFactors.hidden = !html;
      if (shotFactors.innerHTML !== html) shotFactors.innerHTML = html;
    }
    if (confirm) confirm.disabled = !result.available;
    if (queueBtn) {
      const allowQueue = Boolean(options.canQueue?.(current, result));
      queueBtn.hidden = !allowQueue;
      queueBtn.disabled = !allowQueue;
    }
    return result;
  };
  activeTargetPrompt = inspect;
  select.onchange = () => { syncFocusSystems?.(); inspect(); };
  document.querySelector('#crew-amount').oninput = inspect;
  document.querySelector('#transfer-command').onchange = inspect;
  if (precision) {
    const describePower = powerSlider.oninput;
    const describeFocus = focusSelect.onchange;
    powerSlider.oninput = () => { describePower(); inspect(); };
    focusSelect.onchange = () => { describeFocus(); inspect(); };
  }
  const finish = (value) => {
    resolved = true;
    activeTargetPrompt = null;
    select.onchange = null;
    document.querySelector('#crew-amount').oninput = null;
    document.querySelector('#transfer-command').onchange = null;
    if (queueBtn) queueBtn.hidden = true;
    resolve(value);
  };
  const close = () => {
    // A queued close from a previous use can arrive after the same native
    // dialog was reopened. It must not cancel the new selection.
    if (!resolved && !dialog.open) finish(null);
  };
  form.onsubmit = (event) => {
    if (event?.submitter?.value === 'queue') {
      const current = details();
      const result = inspect();
      if (!options.canQueue?.(current, result)) { event.preventDefault?.(); return; }
      finish({ ...current, queueFollowUp: true });
      return;
    }
    // The select always carries a value, so dismissing this prompt used to fire
    // the command at whichever target had been preselected for it.
    if (!submittedConfirm(event)) return finish(null);
    if (!inspect().available) { event.preventDefault?.(); return; }
    finish(details());
  };
  dialog.onclose = close;
  inspect();
  dialog.showModal();
});

/** A yes/no prompt for the irreversible commands. Resolves false on any dismissal. */
export const promptForConfirmation = (title, message) => new Promise((resolve) => {
  const dialog = document.querySelector('#confirm-dialog');
  const form = document.querySelector('#confirm-form');
  document.querySelector('#confirm-title').textContent = title;
  document.querySelector('#confirm-message').textContent = message;

  let resolved = false;
  form.onsubmit = (event) => {
    resolved = true;
    resolve(submittedConfirm(event));
  };
  dialog.onclose = () => {
    if (!resolved) {
      resolved = true;
      resolve(false);
    }
  };
  dialog.showModal();
});

export const promptForCoordinates = (title, labels, options = {}) => new Promise((resolve) => {
  const dialog = document.querySelector('#coordinate-dialog');
  const form = document.querySelector('#coordinate-form');
  const firstInput = document.querySelector('#first-coordinate');
  const secondInput = document.querySelector('#second-coordinate');
  if (options.clear) {
    firstInput.value = '';
    secondInput.value = '';
  }
  document.querySelector('#coordinate-title').textContent = title;
  document.querySelector('#first-coordinate-label').childNodes[0].textContent = labels[0];
  document.querySelector('#second-coordinate-label').childNodes[0].textContent = labels[1];
  const preview = document.querySelector('#coordinate-preview');
  const refresh = () => {
    if (!preview) return;
    preview.hidden = !options.preview;
    preview.textContent = options.preview?.(Number(firstInput.value), Number(secondInput.value)) ?? '';
  };
  firstInput.oninput = refresh;
  secondInput.oninput = refresh;
  refresh();

  let resolved = false;
  const finish = (value) => {
    resolved = true;
    firstInput.oninput = null;
    secondInput.oninput = null;
    firstInput.value = '';
    secondInput.value = '';
    resolve(value);
  };
  form.onsubmit = (event) => {
    // An empty number field reads as Number('') === 0, so dismissing this prompt
    // used to resolve [0, 0] — a legal zero-length move that passed the turn.
    if (!submittedConfirm(event)) return finish(null);
    finish([Number(firstInput.value), Number(secondInput.value)]);
  };
  dialog.onclose = () => {
    if (!resolved) finish(null);
  };
  dialog.showModal();
});

/**
 * A directed tractor tow's destination: a hull to slam the target into, or a
 * coordinate. Resolves null on any dismissal or an empty destination, so a tow is
 * never aimed somewhere by accident.
 */
export const promptForTowDestination = (ships, victimName, options = {}) => new Promise((resolve) => {
  const dialog = document.querySelector('#tow-dialog');
  const form = document.querySelector('#tow-form');
  const hull = document.querySelector('#tow-hull');
  const xInput = document.querySelector('#tow-x');
  const yInput = document.querySelector('#tow-y');
  const preview = document.querySelector('#tow-preview');
  const acknowledge = document.querySelector('#tow-risk-ack');
  const warning = document.querySelector('#tow-risk');
  const confirm = form.querySelector('button[value="confirm"]');
  document.querySelector('#tow-title').textContent = options.destination ? `Tow toward extraction — ${victimName}` : `Direct the tow — ${victimName}`;
  document.querySelector('#tow-note').textContent = options.destination
    ? 'The extraction destination is filled in below. This command makes one directed pull, not a continuing tow. Keep your ship alongside, within tractor range, and reposition between pulls. An ordinary tractor pull aims toward your own ship and can cause a collision.'
    : 'Aim the beam: pick a hull to slam the target into, or enter a destination. The tow spends your normal tractor pull — you choose the direction, not the distance.';
  document.querySelector('#tow-hull-label').textContent = options.destination ? "Aim at a ship’s position (optional)" : 'Ram a hull';
  hull.innerHTML = '<option value="">— use coordinates —</option>'
    + ships.map((ship) => `<option value="${escapeHtml(ship.id)}">${escapeHtml(ship.name)} (${ship.x}, ${ship.y})</option>`).join('');
  xInput.value = options.destination?.x ?? '';
  yInput.value = options.destination?.y ?? '';
  const destination = () => hull.value ? ships.find((ship) => ship.id === hull.value)
    : xInput.value !== '' && yInput.value !== '' ? { x: Number(xInput.value), y: Number(yInput.value) } : null;
  let collision = false;
  const refresh = () => {
    xInput.disabled = yInput.disabled = Boolean(hull.value);
    const result = options.preview?.(destination());
    preview.hidden = !result;
    preview.textContent = result?.text ?? '';
    collision = Boolean(result?.collision);
    warning.hidden = !collision;
    acknowledge.checked = false;
    confirm.disabled = collision;
  };
  hull.onchange = refresh;
  xInput.oninput = refresh;
  yInput.oninput = refresh;
  acknowledge.onchange = () => { confirm.disabled = collision && !acknowledge.checked; };
  refresh();

  let resolved = false;
  form.onsubmit = (event) => {
    if (submittedConfirm(event) && collision && !acknowledge.checked) { event.preventDefault(); return; }
    resolved = true;
    if (!submittedConfirm(event)) return resolve(null);
    if (hull.value) {
      const target = ships.find((ship) => ship.id === hull.value);
      return resolve(target ? { x: target.x, y: target.y } : null);
    }
    // An empty coordinate field reads as 0, so require both before aiming at a point.
    if (xInput.value === '' || yInput.value === '') return resolve(null);
    resolve({ x: Number(xInput.value), y: Number(yInput.value) });
  };
  dialog.onclose = () => {
    if (!resolved) {
      resolved = true;
      resolve(null);
    }
  };
  dialog.showModal();
});
