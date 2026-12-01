/**
 * Interactive Fleet Command Drawer for Reimagined Federation fleets.
 *
 * Pure projection (`fleetDrawerModel`), pure Squadron Macro planner
 * (`computeSquadronMacro`), pure HTML renderer (`renderFleetDrawer`), and
 * delegated event binder (`bindFleetDrawer`).
 *
 * Guarantees:
 * - Zero runtime deps, zero gameplay RNG, zero state mutation, zero rules changes.
 * - Squadron macros emit standard engine `{ type: 'orders', ... }` descriptors.
 * - Honest radio-contact & ion-storm badges derived strictly from `inRadioContact`,
 *   `radioIntegrity`, and `ionStormZone`.
 * - Inline `intercept` default target selection obeys mapper visibility & `!nebulaHides`.
 */
import { ARCS, FACTIONS, FLEET_SIGNALS, FLEET_SIGNAL_IDS, TARGETED_ORDERS } from '../game/constants.js';
import { actionAvailability, orderTargets } from '../game/actions.js';
import { isOperation, operationVisible } from '../game/operations.js';
import {
  alertLevel,
  arcCapacities,
  arcFocusOf,
  arcsOf,
  crewCapacity,
  describeOrder,
  distance,
  droneModeOf,
  dronesOf,
  getShip,
  hasArcs,
  inRadioContact,
  ionStormZone,
  isAce,
  isActive,
  isDrone,
  isImmovable,
  isSensorPingActive,
  isSpectator,
  nebulaHides,
  orderFor,
  pendingOrderFor,
  radioIntegrity,
  scarsOf,
  sensorRange,
  shieldCapacity,
  stanceOf,
} from '../game/state.js';
import { escapeHtml } from './html.js';
import { radialShieldSvg } from './schematic.js';
import { scarSummary, scarWear } from './scarring.js';

export const DRAWER_ORDERS = Object.freeze([
  Object.freeze({ value: 'free', engineType: 'focus', label: 'Free' }),
  Object.freeze({ value: 'focus', engineType: 'focus', label: 'Focus' }),
  Object.freeze({ value: 'hold', engineType: 'hold', label: 'Hold' }),
  Object.freeze({ value: 'escort', engineType: 'escort', label: 'Escort' }),
  Object.freeze({ value: 'screen', engineType: 'screen', label: 'Screen' }),
  Object.freeze({ value: 'intercept', engineType: 'intercept', label: 'Intercept' }),
  Object.freeze({ value: 'withdraw', engineType: 'withdraw', label: 'Withdraw' }),
  Object.freeze({ value: 'relay', engineType: 'relay', label: 'Hold relay' }),
  Object.freeze({ value: 'rally', engineType: 'rally', label: 'Rally…' }),
  Object.freeze({ value: 'rescue', engineType: 'rescue', label: 'Rescue' }),
  Object.freeze({ value: 'recover', engineType: 'recover', label: 'Recover prize' }),
]);

/**
 * Stance toggles present unified labels (`Firing / Standard / Evasive / Silent`)
 * matching `#console` and `#ship-menu`, emitting authoritative engine tokens.
 */
export const DRAWER_STANCES = Object.freeze([
  Object.freeze({ value: 'firing', label: 'Firing', short: 'FIR', title: 'Firing stance — improved aim, easier to hit' }),
  Object.freeze({ value: 'standard', label: 'Standard', short: 'STD', title: 'Standard stance — neutral balance' }),
  Object.freeze({ value: 'evasive', label: 'Evasive', short: 'EVA', title: 'Evasive stance — harder to hit, less accurate' }),
  Object.freeze({ value: 'silent', label: 'Silent', short: 'SIL', title: 'Silent running — halved signature, weapons offline, halved shield regen' }),
]);

export const FLEET_SIGNAL_LIST = Object.freeze(
  FLEET_SIGNAL_IDS.map((id) => Object.freeze({ ...FLEET_SIGNALS[id] })),
);

export const SQUADRON_MACROS = Object.freeze([
  Object.freeze({
    id: 'focus-idle',
    label: 'Focus idle',
    description: 'Order all idle or free healthy hulls to focus with the fleet.',
  }),
  Object.freeze({
    id: 'withdraw-wounded',
    label: 'Withdraw wounded',
    description: 'Order all non-flagship mobile hulls below 40% shields to withdraw.',
  }),
  Object.freeze({
    id: 'screen-flagship',
    label: 'Screen flagship',
    description: 'Order cruisers and escorts to screen the command ship.',
  }),
  Object.freeze({
    id: 'escort-carriers',
    label: 'Escort carriers',
    description: 'Order fast hulls to escort carriers and artillery (or the flagship).',
  }),
]);

const CAPITAL_CLASSES = new Set(['Battle cruiser', 'Carrier', 'Artillery', 'Starbase']);
const ESCORT_CRUISER_CLASSES = new Set(['Cruiser', 'Interceptor', 'Scout']);
const FAST_HULL_CLASSES = new Set(['Interceptor', 'Scout', 'Drone']);

const CLASS_RANK = Object.freeze({
  'Battle cruiser': 0,
  Carrier: 1,
  Artillery: 2,
  Starbase: 3,
  Cruiser: 4,
  Interceptor: 5,
  Scout: 6,
  Drone: 7,
  Merchant: 8,
});

const tierOf = (ship, flagshipId) => {
  if (ship.id === flagshipId) return { index: 0, name: 'flagship' };
  if (ship.prize) return { index: 3, name: 'prize' };
  if (CAPITAL_CLASSES.has(ship.className)) return { index: 1, name: 'capital' };
  return { index: 2, name: 'escort' };
};

const sortFleetHulls = (ships, flagshipId) => [...ships].sort((a, b) => {
  const ta = tierOf(a, flagshipId);
  const tb = tierOf(b, flagshipId);
  if (ta.index !== tb.index) return ta.index - tb.index;
  const ra = CLASS_RANK[a.className] ?? 99;
  const rb = CLASS_RANK[b.className] ?? 99;
  if (ra !== rb) return ra - rb;
  return (a.name ?? '').localeCompare(b.name ?? '') || (a.id ?? '').localeCompare(b.id ?? '');
});

const shieldFraction = (ship) => {
  const cap = shieldCapacity(ship);
  if (cap <= 0) return 0;
  return Math.max(0, Math.min(1, (Number(ship.shields) || 0) / cap));
};

/**
 * Pure one-click Squadron Macro planner.
 * Returns standard engine `{ type: 'orders', shipId, order, targetId? }` action
 * descriptors ready for `applyPlayerAction` — zero rules changes, zero mutation.
 */
export const computeSquadronMacro = (game, macroId) => {
  if (!game?.reimagined || game.outcome || isSpectator(game)) return [];
  const flagship = getShip(game, game.playerShipId);
  const faction = flagship?.faction ?? FACTIONS.FEDERATION;
  const fleet = sortFleetHulls(
    game.ships.filter((ship) => ship.faction === faction && isActive(ship)),
    game.playerShipId,
  );
  const mobileSubordinates = fleet.filter((ship) => ship.id !== game.playerShipId && !isImmovable(ship));

  if (macroId === 'focus-idle') {
    return mobileSubordinates
      .filter((ship) => {
        const standing = orderFor(game, ship.id);
        const idleOrFree = !standing || standing.type === 'hold';
        const healthy = shieldCapacity(ship) <= 0 || shieldFraction(ship) >= 0.4;
        return idleOrFree && healthy;
      })
      .map((ship) => ({
        type: 'orders',
        shipId: ship.id,
        order: { type: 'focus', targetId: null },
      }));
  }

  if (macroId === 'withdraw-wounded') {
    return mobileSubordinates
      .filter((ship) => {
        if (shieldCapacity(ship) <= 0 || shieldFraction(ship) >= 0.4) return false;
        const standing = orderFor(game, ship.id);
        return standing?.type !== 'withdraw';
      })
      .map((ship) => ({
        type: 'orders',
        shipId: ship.id,
        order: { type: 'withdraw', targetId: null },
      }));
  }

  if (macroId === 'screen-flagship') {
    if (!flagship || !isActive(flagship)) return [];
    return mobileSubordinates
      .filter((ship) => {
        if (!ESCORT_CRUISER_CLASSES.has(ship.className)) return false;
        const standing = orderFor(game, ship.id);
        return !(standing?.type === 'screen' && standing.targetId === flagship.id);
      })
      .map((ship) => ({
        type: 'orders',
        shipId: ship.id,
        order: { type: 'screen', targetId: flagship.id },
        targetId: flagship.id,
      }));
  }

  if (macroId === 'escort-carriers') {
    const carriers = fleet.filter((ship) => ship.className === 'Carrier');
    const artillery = fleet.filter((ship) => ship.className === 'Artillery');
    const supportTargets = carriers.length || artillery.length
      ? [...carriers, ...artillery]
      : (flagship && isActive(flagship) ? [flagship] : []);
    if (!supportTargets.length) return [];

    const fastHulls = mobileSubordinates.filter((ship) => FAST_HULL_CLASSES.has(ship.className));
    const actions = [];
    let cursor = 0;
    for (const ship of fastHulls) {
      const candidates = supportTargets.filter((target) => target.id !== ship.id);
      if (!candidates.length) continue;
      const ward = candidates[cursor % candidates.length];
      cursor += 1;
      const standing = orderFor(game, ship.id);
      if (standing?.type === 'escort' && standing.targetId === ward.id) continue;
      actions.push({
        type: 'orders',
        shipId: ship.id,
        order: { type: 'escort', targetId: ward.id },
        targetId: ward.id,
      });
    }
    return actions;
  }

  return [];
};

const radioStatusFor = (game, command, ship) => {
  const ownIntegrity = command ? radioIntegrity(command) : 0;
  const shipIntegrity = radioIntegrity(ship);
  const observerStorm = command ? ionStormZone(game, command) : null;
  const shipStorm = ionStormZone(game, ship);

  if (ship.id === command?.id) {
    if (observerStorm === 'core') {
      return {
        state: 'jammed',
        label: 'Storm jammed',
        detail: 'Command ship is inside an ion storm core — radio blocked.',
        inContact: false,
        integrity: ownIntegrity,
        stormZone: observerStorm,
      };
    }
    if (ownIntegrity <= 0) {
      return {
        state: 'out',
        label: 'Radio out',
        detail: 'Command ship radio hardware is destroyed.',
        inContact: false,
        integrity: 0,
        stormZone: observerStorm,
      };
    }
    if (observerStorm === 'ring' || ownIntegrity < 1) {
      return {
        state: 'degraded',
        label: observerStorm === 'ring' ? 'Storm static' : `Radio ${Math.round(ownIntegrity * 100)}%`,
        detail: observerStorm === 'ring'
          ? 'Ion storm outer ring halves radio reach.'
          : `Command ship radio operating at ${Math.round(ownIntegrity * 100)}%.`,
        inContact: true,
        integrity: ownIntegrity,
        stormZone: observerStorm,
      };
    }
    return {
      state: 'clear',
      label: 'Command',
      detail: 'Direct bridge control.',
      inContact: true,
      integrity: ownIntegrity,
      stormZone: null,
    };
  }

  const contact = Boolean(command && isActive(command) && inRadioContact(game, command, ship));
  if (shipStorm === 'core' || observerStorm === 'core') {
    return {
      state: 'jammed',
      label: 'Storm jammed',
      detail: 'Ion storm core blocks radio contact — orders arrive one stardate late.',
      inContact: false,
      integrity: shipIntegrity,
      stormZone: shipStorm ?? observerStorm,
    };
  }
  if (!contact) {
    return {
      state: 'delayed',
      label: 'Out of contact',
      detail: 'Out of radio contact — orders arrive one stardate late.',
      inContact: false,
      integrity: shipIntegrity,
      stormZone: shipStorm,
    };
  }
  if (shipStorm === 'ring' || observerStorm === 'ring' || ownIntegrity < 1 || shipIntegrity < 1) {
    return {
      state: 'degraded',
      label: shipStorm === 'ring' || observerStorm === 'ring' ? 'Storm static' : 'Weak signal',
      detail: 'In radio contact through storm static or radio damage.',
      inContact: true,
      integrity: shipIntegrity,
      stormZone: shipStorm ?? observerStorm,
    };
  }
  return {
    state: 'clear',
    label: 'In contact',
    detail: 'Direct radio contact — orders execute immediately.',
    inContact: true,
    integrity: shipIntegrity,
    stormZone: null,
  };
};

/**
 * Epistemically honest default target resolver for inline targeted orders.
 * Never picks an unseen or nebula-hidden enemy for `intercept`.
 */
const defaultInlineTargets = (game, command, ship) => {
  const friendlyTargets = orderTargets(game, ship.id, 'escort');
  const flagshipOk = command && command.id !== ship.id && isActive(command);
  const supportWard = friendlyTargets.find((s) => s.className === 'Carrier' || s.className === 'Artillery') ?? null;

  const escortTarget = flagshipOk ? command.id : (supportWard?.id ?? friendlyTargets[0]?.id ?? null);
  const screenTarget = flagshipOk ? command.id : (friendlyTargets[0]?.id ?? null);

  let interceptTarget = null;
  const hostiles = orderTargets(game, ship.id, 'intercept');
  if (hostiles.length) {
    const observerActive = Boolean(command && isActive(command));
    const mapperRange = observerActive ? sensorRange(game, command, 'mapper') : Infinity;
    const visibleHostiles = hostiles.filter((enemy) => {
      if (!observerActive) return true;
      if (distance(command, enemy) > mapperRange) return false;
      if (nebulaHides(game, command, enemy)) return false;
      if (isOperation(game) && enemy.faction !== command.faction && !operationVisible(game, command, enemy)) return false;
      return true;
    });
    visibleHostiles.sort((a, b) => distance(ship, a) - distance(ship, b) || a.id.localeCompare(b.id));
    interceptTarget = visibleHostiles[0]?.id ?? null;
  }

  return {
    escort: escortTarget,
    screen: screenTarget,
    intercept: interceptTarget,
  };
};

/**
 * Pure fleet command drawer projection for Reimagined Federation fleets.
 * Zero state mutation, zero RNG consumption.
 */
export const fleetDrawerModel = (game, view = {}) => {
  if (!game?.reimagined) {
    return {
      available: false,
      reason: 'Fleet command drawer is available in Reimagined wars.',
      interactive: false,
      ships: [],
      macros: [],
      signals: [],
      summary: { total: 0, active: 0, wounded: 0, inContact: 0, radioIntegrity: 0 },
    };
  }

  const command = getShip(game, game.playerShipId);
  const faction = command?.faction ?? FACTIONS.FEDERATION;
  const surviving = sortFleetHulls(
    game.ships.filter((ship) => ship.faction === faction && ship.status !== 'destroyed'),
    game.playerShipId,
  );
  const interactive = Boolean(
    game.phase === 'player'
    && !game.outcome
    && !isSpectator(game)
    && !view.battlePaused
    && !view.playbackLocked
    && !view.replayMode,
  );

  const ships = surviving.map((ship) => {
    const tier = tierOf(ship, game.playerShipId);
    const shdCap = shieldCapacity(ship);
    const shdPct = shdCap > 0 ? Math.round((Math.max(0, Number(ship.shields) || 0) / shdCap) * 100) : 0;
    const standing = orderFor(game, ship.id);
    const pending = pendingOrderFor(game, ship.id);
    const useArcs = hasArcs(game, ship);
    const liveArcs = useArcs ? (arcsOf(game, ship) ?? {}) : null;
    const capArcs = useArcs ? (arcCapacities(ship) ?? {}) : null;
    const arcs = useArcs
      ? Object.fromEntries(ARCS.map((arc) => {
        const held = Math.max(0, Number(liveArcs[arc]) || 0);
        const total = Math.max(0, Number(capArcs[arc]) || 0);
        return [arc, { held, total, ratio: total > 0 ? held / total : 0 }];
      }))
      : null;
    const stance = isActive(ship) ? stanceOf(game, ship) : 'standard';
    const stanceEntry = DRAWER_STANCES.find((entry) => entry.value === stance) ?? DRAWER_STANCES[1];
    const radio = radioStatusFor(game, command, ship);
    const scars = scarsOf(ship);
    const ace = isAce(ship);
    const kills = ship.kills ?? 0;

    return {
      id: ship.id,
      name: ship.name,
      className: ship.className,
      status: ship.status,
      tier: tier.name,
      isFlagship: ship.id === game.playerShipId,
      isPrize: Boolean(ship.prize),
      isDrone: isDrone(ship),
      isImmovable: isImmovable(ship),
      selected: ship.id === view.contextShipId,
      canOrder: interactive && isActive(ship),
      shields: ship.shields,
      shieldCapacity: shdCap,
      shieldPercent: shdPct,
      alert: alertLevel(ship),
      crew: ship.crew,
      crewCapacity: crewCapacity(ship),
      hasArcs: useArcs,
      arcs,
      arcFocus: useArcs ? arcFocusOf(game, ship) : null,
      order: standing,
      orderValue: standing?.type ?? 'free',
      orderLabel: describeOrder(game, standing),
      pendingOrder: pending,
      pendingOrderLabel: pending ? describeOrder(game, pending) : null,
      defaultTargets: isActive(ship) ? defaultInlineTargets(game, command, ship) : { escort: null, screen: null, intercept: null },
      stance,
      stanceLabel: stanceEntry.label,
      radio,
      scarred: scars.length > 0,
      scarCount: scars.length,
      scarWear: scarWear(ship),
      scarSummary: scarSummary(ship),
      kills,
      isAce: ace,
      veteran: ace || kills > 0 || scars.length > 0,
      pingActive: isSensorPingActive(game, ship),
      droneMode: (ship.className === 'Carrier' && dronesOf(game, ship.id).length > 0) || isDrone(ship)
        ? droneModeOf(game, ship).mode
        : null,
      ship,
    };
  });

  const macros = SQUADRON_MACROS.map((macro) => {
    const actions = computeSquadronMacro(game, macro.id);
    return {
      ...macro,
      actions,
      count: actions.length,
      disabled: !interactive || actions.length === 0,
    };
  });

  const activeShips = ships.filter((s) => s.status === 'active');
  const woundedCount = activeShips.filter((s) => !s.isImmovable && s.shieldPercent < 40).length;
  const inContactCount = activeShips.filter((s) => s.radio.inContact).length;
  const wingmenInContact = activeShips.filter((s) => !s.isFlagship && !s.isImmovable && !s.isDrone && s.radio.inContact).length;
  const relayCount = (game.terrain ?? []).filter((feature) => feature.type === 'relay').length;
  const signals = FLEET_SIGNAL_LIST.map((signal) => {
    const avail = actionAvailability(game, { type: 'fleet-signal', signal: signal.id });
    const missingRelays = signal.id === 'relay-surge' && relayCount === 0;
    const noReceivers = wingmenInContact === 0;
    const reason = !avail.available
      ? avail.reason
      : missingRelays
        ? 'No relay nodes in this sector.'
        : noReceivers
          ? 'No Federation wingmen in radio contact.'
          : '';
    return {
      ...signal,
      inContactCount: wingmenInContact,
      available: avail.available && !missingRelays && !noReceivers,
      disabled: !interactive || !avail.available || missingRelays || noReceivers,
      reason,
    };
  });

  return {
    available: true,
    reason: null,
    interactive,
    ships,
    macros,
    signals,
    summary: {
      total: ships.length,
      active: activeShips.length,
      wounded: woundedCount,
      inContact: inContactCount,
      radioIntegrity: command ? radioIntegrity(command) : 0,
    },
  };
};

const orderOptionsHtml = (entry) => {
  const knownOption = DRAWER_ORDERS.some((opt) => opt.value === entry.orderValue);
  const extraOption = !knownOption && entry.order
    ? `<option value="${escapeHtml(entry.orderValue)}" selected>${escapeHtml(entry.orderLabel)}</option>`
    : '';
  const standard = DRAWER_ORDERS.map((opt) => {
    const targetId = TARGETED_ORDERS.includes(opt.engineType)
      ? (entry.order?.type === opt.engineType ? entry.order.targetId : entry.defaultTargets[opt.engineType])
      : null;
    const selected = entry.orderValue === opt.value ? ' selected' : '';
    const targetAttr = targetId ? ` data-target-id="${escapeHtml(targetId)}"` : '';
    return `<option value="${opt.value}"${targetAttr}${selected}>${escapeHtml(opt.label)}</option>`;
  }).join('');
  return extraOption + standard;
};

/**
 * Pure HTML builder for the Interactive Fleet Command Drawer.
 * Returns empty string outside Reimagined wars.
 */
export const renderFleetDrawer = (game, view = {}) => {
  const model = fleetDrawerModel(game, view);
  if (!model.available) return '';

  const radioPct = Math.round(model.summary.radioIntegrity * 100);
  const signalButtons = model.signals.map((signal) => {
    const tip = signal.reason ? `${signal.summary} (${signal.reason})` : `${signal.summary} (${signal.inContactCount} in contact)`;
    return `<button type="button" class="fleet-signal-btn" data-fleet-signal="${signal.id}" title="${escapeHtml(tip)}"${signal.disabled ? ' disabled' : ''}>${escapeHtml(signal.label)} <span class="fleet-macro-count">(${signal.inContactCount})</span></button>`;
  }).join('');
  const macroButtons = model.macros.map((macro) => (
    `<button type="button" class="fleet-macro-btn" data-fleet-macro="${macro.id}" title="${escapeHtml(macro.description)}"${macro.disabled ? ' disabled' : ''}>${escapeHtml(macro.label)} <span class="fleet-macro-count">(${macro.count})</span></button>`
  )).join('');

  const rows = model.ships.map((entry) => {
    const id = escapeHtml(entry.id);
    const name = escapeHtml(entry.name);
    const className = escapeHtml(entry.className);
    const miniRing = radialShieldSvg(entry.ship, {
      game,
      size: 28,
      compact: true,
      classic: Boolean(view.classic),
      showLabels: false,
      showCenter: false,
    });

    const badges = [
      entry.isFlagship ? '<span class="fleet-badge badge-flagship">Flagship</span>' : '',
      entry.isPrize ? '<span class="fleet-badge badge-prize">Prize</span>' : '',
      entry.isAce ? `<span class="fleet-badge badge-ace" title="Ace captain — ${entry.kills} credited kills">&#9733; Ace</span>` : '',
      entry.scarred ? `<span class="fleet-badge badge-scarred" title="${escapeHtml(entry.scarSummary ?? 'Battle-scarred')}">Scarred</span>` : '',
      entry.pingActive ? '<span class="fleet-badge badge-ping" title="Active sensor ping — bearing exposed">Ping active</span>' : '',
      entry.droneMode ? `<span class="fleet-badge badge-drone-mode" title="Carrier drone wing mode">Wing: ${escapeHtml(entry.droneMode[0].toUpperCase() + entry.droneMode.slice(1))}</span>` : '',
      entry.status !== 'active' ? `<span class="fleet-badge badge-status">${escapeHtml(entry.status)}</span>` : '',
    ].filter(Boolean).join('');

    const radioBadge = `<span class="fleet-radio-badge radio-${entry.radio.state}" data-radio-state="${entry.radio.state}" title="${escapeHtml(entry.radio.detail)}">${escapeHtml(entry.radio.label)}</span>`;

    const orderControl = entry.status === 'active'
      ? `<label class="fleet-order-wrap"><span class="sr-only">Standing order for ${name}</span><select class="fleet-order-select" data-fleet-order="${id}" aria-label="Standing order for ${name}"${entry.canOrder ? '' : ' disabled'}>${orderOptionsHtml(entry)}</select></label>`
      : `<span class="fleet-order-inactive">${escapeHtml(entry.status)}</span>`;

    const pendingNote = entry.pendingOrderLabel
      ? `<span class="fleet-pending-note" title="Order in radio transit">Pending: ${escapeHtml(entry.pendingOrderLabel)}</span>`
      : '';

    const stanceControls = entry.status === 'active'
      ? `<div class="fleet-stance-group" role="group" aria-label="Combat stance for ${name}">${DRAWER_STANCES.map((s) => (
        `<button type="button" class="fleet-stance-btn stance-${s.value}${entry.stance === s.value ? ' active' : ''}" data-fleet-stance="${s.value}" data-stance-ship="${id}" aria-pressed="${entry.stance === s.value ? 'true' : 'false'}" title="${escapeHtml(s.title ?? `${s.label} stance`)}"${entry.canOrder ? '' : ' disabled'}>${escapeHtml(s.label)}</button>`
      )).join('')}</div>`
      : '';

    return `<li class="fleet-row tier-${entry.tier}${entry.selected ? ' selected' : ''}${entry.isFlagship ? ' flagship' : ''}" data-console-key="fleet-row-${id}" data-ship-id="${id}" data-tier="${entry.tier}">
      <div class="fleet-row-head">
        <button type="button" class="fleet-ship-focus" data-fleet-focus="${id}" aria-label="Select and center camera on ${name}, ${className}, shields ${entry.shieldPercent}%">
          <span class="fleet-ship-name">${name}</span>
          <span class="fleet-ship-class">${className}</span>
        </button>
        <div class="fleet-row-telemetry">
          <span class="fleet-mini-arcs">${miniRing}</span>
          <span class="fleet-shield-pct alert-${entry.alert.toLowerCase()}" aria-label="Shields ${entry.shields} of ${entry.shieldCapacity}, ${entry.shieldPercent}%">${entry.shieldPercent}%</span>
          ${radioBadge}
        </div>
      </div>
      ${badges || pendingNote ? `<div class="fleet-row-badges">${badges}${pendingNote}</div>` : ''}
      <div class="fleet-row-controls">
        ${orderControl}
        ${stanceControls}
      </div>
    </li>`;
  }).join('');

  return `<section class="fleet-drawer" data-console-key="fleet-drawer" aria-label="Federation fleet command drawer">
    <div class="fleet-drawer-head">
      <span class="fleet-drawer-title">Fleet Command</span>
      <span class="fleet-drawer-summary">${model.summary.active} active &middot; ${model.summary.wounded} wounded &middot; Radio ${radioPct}%</span>
    </div>
    <div class="fleet-section-label">Fleet signals · radio-gated</div>
    <div class="fleet-signal-bar" role="group" aria-label="Fleet signals">${signalButtons}</div>
    <div class="fleet-section-label">Squadron macros</div>
    <div class="fleet-macro-bar" role="group" aria-label="Squadron macros">${macroButtons}</div>
    <ul class="fleet-drawer-list">${rows}</ul>
  </section>`;
};

const drawerBindings = new WeakMap();

/**
 * Delegated event binder for a mounted Fleet Command Drawer container.
 * Safe to call repeatedly (replaces handler callbacks without duplicating DOM
 * listeners) and returns an `unbind()` cleanup function.
 */
export const bindFleetDrawer = (root, handlers = {}) => {
  if (!root || typeof root.addEventListener !== 'function') return () => {};

  const existing = drawerBindings.get(root);
  if (existing) {
    existing.handlers = handlers;
    return existing.unbind;
  }

  const state = { handlers, unbind: null };

  const onClick = (event) => {
    const target = event?.target;
    if (!target) return;

    const focusBtn = target.closest?.('[data-fleet-focus]') ?? (target.dataset?.fleetFocus ? target : null);
    if (focusBtn && !focusBtn.disabled) {
      state.handlers.onFocusShip?.(focusBtn.dataset.fleetFocus);
      return;
    }

    const stanceBtn = target.closest?.('[data-fleet-stance]') ?? (target.dataset?.fleetStance ? target : null);
    if (stanceBtn && !stanceBtn.disabled) {
      const shipId = stanceBtn.dataset.stanceShip;
      const stance = stanceBtn.dataset.fleetStance;
      if (shipId && stance) state.handlers.onStance?.(shipId, stance);
      return;
    }

    const signalBtn = target.closest?.('[data-fleet-signal]') ?? (target.dataset?.fleetSignal ? target : null);
    if (signalBtn && !signalBtn.disabled) {
      const signalId = signalBtn.dataset.fleetSignal;
      if (signalId) state.handlers.onSignal?.(signalId);
      return;
    }

    const macroBtn = target.closest?.('[data-fleet-macro]') ?? (target.dataset?.fleetMacro ? target : null);
    if (macroBtn && !macroBtn.disabled) {
      const macroId = macroBtn.dataset.fleetMacro;
      if (macroId) state.handlers.onMacro?.(macroId);
    }
  };

  const onChange = (event) => {
    const target = event?.target;
    if (!target) return;
    const select = target.closest?.('select[data-fleet-order]') ?? (target.dataset?.fleetOrder ? target : null);
    if (!select || select.disabled) return;
    const shipId = select.dataset.fleetOrder;
    const requested = select.value;
    if (!shipId || !requested) return;
    const option = select.selectedOptions?.[0]
      ?? (Array.isArray(select.options) ? select.options.find((opt) => opt.value === requested) : null);
    const engineType = requested === 'free' ? 'focus' : requested;
    const targetId = option?.dataset?.targetId || null;
    state.handlers.onOrder?.(shipId, {
      type: engineType,
      targetId,
      requested,
      needsTarget: TARGETED_ORDERS.includes(engineType) && !targetId,
    });
  };

  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);

  state.unbind = () => {
    root.removeEventListener?.('click', onClick);
    root.removeEventListener?.('change', onChange);
    drawerBindings.delete(root);
  };

  drawerBindings.set(root, state);
  return state.unbind;
};
