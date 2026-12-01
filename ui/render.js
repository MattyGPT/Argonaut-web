import { commandPriorities, commandPrioritiesMarkup, commandOrderLines } from './command-priorities.js';
import { compactContactIds, previousCompactContacts } from './contacts.js';
import { ARCS, DOCKING, DRONE_MODES, FACTIONS, GRID_SIZE, MANEUVER, POWER_SINKS, PRIZE, RANGES, REALTIME, REFITS, STANCES, TERRAIN } from '../game/constants.js';
import { actionAvailability, canLaunchDrones, REALTIME_COOLDOWN, REALTIME_UTILITY_COOLDOWN, realtimeCooldownFor, sensorContact } from '../game/actions.js';
import { scenarioFor, scenarioProgress } from '../game/scenarios.js';
import { isOperation } from '../game/operations.js';
import { cameraWindow, distanceScale, fieldTransform, minimapWindow, viewportFromWorld } from './camera.js';
import { renderFlagshipMiniSchematic, schematicHtml } from './schematic.js';
import { debrisBackground, scarBackground, scarNote, scarSummary, scarWearClass } from './scarring.js';
import { stormCore, terrainMaterial } from './terrain-art.js';
import { drawMove } from './fx.js';
import {
  abbreviateNarrative,
  alertLevel,
  arcFocusOf,
  arcsOf,
  autoDistributeFleetSurplus,
  crewCapacity,
  describeOrder,
  distance,
  dockedAt,
  droneModeOf,
  dronesOf,
  effectiveFeatureRadius,
  factionTrait,
  heldRelaysOf,
  movementCapacity,
  maintainedTowPair,
  facingOf,
  getShip,
  hasArcs,
  inRadioContact,
  isAce,
  isActive,
  isDrone,
  isImmovable,
  isNeutral,
  isSensorPingActive,
  isSpectator,
  isTractorHeld,
  nebulaHides,
  orderFor,
  pendingOrderFor,
  powerAllocation,
  powerEffect,
  radioIntegrity,
  reactorOutput,
  sensorRange,
  shieldCapacity,
  stanceOf,
  struckArc,
  systemUnits,
  templateSystems,
  turnBudgetRemaining,
  turnRateOf,
  weaponRange,
} from '../game/state.js';

import { commandHistoryHtml } from './command-history.js';
import { isRescueTowTarget } from './tow-preview.js';
import { journalView } from './battle-journal.js';
import { updateConsole, updateScrolledContent } from './console-state.js';
import { simTimeOf } from '../game/realtime.js';
import { factionBadgeHtml, factionBadgeSvg, factionText } from './faction-identity.js';
import { escapeHtml as escapeJournal } from './html.js';

const journalReaders = new WeakMap();
const journalReaderSig = new WeakMap();
const journalNodeSig = new WeakMap();
const legendCache = new WeakMap();
const journalReaderIds = ['command-log', 'your-ship-effects', 'battle-developments-log', 'fleet-journal-log', 'journal-log'];

const journalCardParts = (card, region = 'history') => {
  const id = `${region}-${encodeURIComponent(card.id)}`;
  const automatic = card.source === 'automatic' || card.source === 'auto-conn';
  const summary = (card.source === 'legacy' ? card.lines?.[0] : card.actionSummary ?? card.summary) ?? card.summary ?? '';
  const defeatList = card.defeats ?? [];
  const defeatCovered = defeatList.length > 0 && defeatList.some((outcome) => outcome.text === summary || outcome.text === `Friendly loss: ${summary}`);
  const defeats = defeatList.map((outcome) => `<span class="journal-defeat${outcome.friendlyLoss ? ' friendly-loss' : ''}" data-defeat-kind="${escapeJournal(outcome.kind)}">${escapeJournal(outcome.text)}</span>`).join('');
  // Some causal summaries already carry their current state. Avoid repeating
  // that label; state still comes exclusively from the projected card contract.
  const status = card.status === 'pending' && !summary.toLowerCase().includes('awaiting impact') ? 'Launched; awaiting impact'
    : card.status === 'unknown' && !summary.toLowerCase().includes('outcome unknown') ? 'Outcome unknown' : '';
  // Snapshot identities, including changes within a capture group, come only
  // from the already filtered records. No lookup against the live game.
  const identities = new Map();
  for (const snapshot of [card.actor, card.target, ...(card.events ?? []).flatMap((event) => [event.actor, event.target, event.launch?.actor])]) {
    if (snapshot?.name && snapshot?.faction) identities.set(`${snapshot.name}:${snapshot.faction}`, snapshot);
  }
  const identityLine = [...identities.values()].map((snapshot) => `<span>${escapeJournal(snapshot.name)} · ${factionBadgeHtml(snapshot.faction)}</span>`).join(' · ');
  const stampIdentity = [...identities.values()][0];
  const inner = `<summary><span class="command-stamp">Stardate ${escapeJournal(card.source === 'legacy' ? card.simTime : Math.round((card.simTime + 1) * 10) / 10)}${automatic ? ' · Automatic conn' : card.source === 'legacy' ? ` · ${escapeJournal(card.actor?.name)} · Legacy` : ''}${stampIdentity ? ` · ${factionBadgeHtml(stampIdentity.faction)}` : ''}</span>${defeats}${summary && !defeatCovered ? `<span class="journal-summary">${escapeJournal(summary)}</span>` : ''}${status ? `<span class="journal-state">${status}</span>` : ''}</summary>`
    + `${identityLine ? `<p class="journal-identities">At event time: ${identityLine}</p>` : ''}`
    + `${(card.lines ?? []).map((line) => `<p>${escapeJournal(line)}</p>`).join('')}`
    + `${card.earlierDetailDiscarded ? '<p class="journal-note">Earlier detail discarded; this is a partial record.</p>' : ''}`;
  const sig = `${card.sequence}|${card.status ?? ''}|${summary}|${card.lines?.length ?? 0}|${defeatList.length}|${card.earlierDetailDiscarded ? 1 : 0}`;
  return { id, inner, sig };
};

const journalCardHtml = (card, region = 'history') => {
  const { id, inner } = journalCardParts(card, region);
  return `<li id="${escapeJournal(id)}" class="journal-card" data-journal-id="${escapeJournal(card.id)}" data-journal-sequence="${card.sequence}"><details>${inner}</details></li>`;
};

// These cards receive only the event-time projection. Historical names, results
// and observation times never come from the current ships or radio condition.
export const journalCardsHtml = (cards = [], region = 'history') => cards.map((card) => journalCardHtml(card, region)).join('');

const groupFleetByStardate = (cards = []) => {
  const groups = [];
  const byStardate = new Map();
  for (const card of cards) {
    const stardate = Math.floor(Number(card.simTime) || 0) + 1;
    let group = byStardate.get(stardate);
    if (!group) {
      group = { stardate, cards: [] };
      byStardate.set(stardate, group);
      groups.push(group);
    }
    group.cards.push(card);
  }
  return groups;
};

const fleetGroupsHtml = (cards = []) => groupFleetByStardate(cards).map((group, index) => {
  const preview = group.cards[0]?.actionSummary ?? group.cards[0]?.summary ?? '';
  return `<li id="fleet-sd-${group.stardate}" class="fleet-stardate-group" data-stardate="${group.stardate}"><details${index === 0 ? ' open' : ''}><summary><span class="command-stamp">Stardate ${group.stardate}</span><span class="fleet-group-meta">${group.cards.length} report${group.cards.length === 1 ? '' : 's'}</span><span class="fleet-group-preview">${escapeJournal(preview)}</span></summary><ol class="fleet-group-list">${journalCardsHtml(group.cards, 'fleet')}</ol></details></li>`;
}).join('');

const isRealDomList = (root) => Boolean(root?.children && typeof document?.createElement === 'function');

// Keyed incremental reconciler: existing unchanged <li> nodes are NEVER touched,
// slashing 4x real-time combat DOM mutations from thousands/sec to single digits
// while retaining expanded <details>, active focus, and scroll anchor pixel-for-pixel.
const reconcileJournalCards = (root, cards, region, scrollHost = null) => {
  if (!root) return;
  const listSig = cards.length
    ? `${region}:${cards.length}:${cards[0].id}:${cards[0].sequence}:${cards[0].status ?? ''}:${cards[cards.length - 1].id}:${cards[cards.length - 1].sequence}`
    : `${region}:empty`;
  if (!isRealDomList(root)) {
    const html = journalCardsHtml(cards, region);
    if (journalReaderSig.get(root) !== html) {
      journalReaderSig.set(root, html);
      root.innerHTML = html;
    }
    return;
  }
  const scroller = scrollHost ?? root;
  const reading = (scroller.scrollTop ?? 0) > 2;
  const edge = scroller.getBoundingClientRect?.().top;
  const anchor = reading && edge != null
    ? [...root.querySelectorAll(':scope > li')].find((node) => node.getBoundingClientRect().bottom > edge)
    : null;
  const offset = anchor ? anchor.getBoundingClientRect().top - edge : 0;
  const active = document.activeElement;
  const focusInCard = root.contains?.(active) && active !== root;

  const existing = new Map();
  for (const child of [...root.children]) {
    if (child.id) existing.set(child.id, child);
    else child.remove();
  }
  const kept = new Set();
  const tpl = document.createElement('template');
  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i];
    const id = `${region}-${encodeURIComponent(card.id)}`;
    const quickSig = `${card.sequence}|${card.status ?? ''}|${card.actionSummary ?? card.summary ?? ''}|${card.lines?.length ?? 0}|${card.defeats?.length ?? 0}|${card.earlierDetailDiscarded ? 1 : 0}`;
    kept.add(id);
    let li = existing.get(id);
    if (li) {
      if (journalNodeSig.get(li) !== quickSig) {
        const parts = journalCardParts(card, region);
        li.dataset.journalSequence = String(card.sequence);
        const details = li.firstElementChild;
        if (details?.tagName === 'DETAILS') {
          const wasOpen = details.open;
          updateConsole(details, parts.inner);
          details.open = wasOpen;
        } else {
          tpl.innerHTML = `<details>${parts.inner}</details>`;
          li.replaceChildren(tpl.content.firstElementChild);
        }
        journalNodeSig.set(li, quickSig);
      }
      const at = root.children[i];
      if (at !== li) root.insertBefore(li, at ?? null);
    } else {
      tpl.innerHTML = journalCardHtml(card, region);
      li = tpl.content.firstElementChild;
      journalNodeSig.set(li, quickSig);
      root.insertBefore(li, root.children[i] ?? null);
    }
  }
  for (const [id, child] of existing) {
    if (!kept.has(id)) child.remove();
  }
  journalReaderSig.set(root, listSig);
  if (anchor?.isConnected && scroller.getBoundingClientRect) {
    scroller.scrollTop += anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
  }
  if (focusInCard && active?.isConnected && document.activeElement !== active) active.focus?.({ preventScroll: true });
};

const reconcileFleetGroups = (root, cards, scrollHost = null) => {
  if (!root) return;
  if (!isRealDomList(root)) {
    const html = fleetGroupsHtml(cards);
    if (journalReaderSig.get(root) !== html) {
      journalReaderSig.set(root, html);
      root.innerHTML = html;
    }
    return;
  }
  const groups = groupFleetByStardate(cards);
  const existing = new Map();
  for (const child of [...root.children]) {
    if (child.id) existing.set(child.id, child);
    else child.remove();
  }
  const kept = new Set();
  const tpl = document.createElement('template');
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i];
    const id = `fleet-sd-${group.stardate}`;
    const preview = group.cards[0]?.actionSummary ?? group.cards[0]?.summary ?? '';
    const headSig = `${group.cards.length}|${group.cards[0]?.sequence ?? 0}|${preview}`;
    kept.add(id);
    let li = existing.get(id);
    if (!li) {
      tpl.innerHTML = `<li id="${id}" class="fleet-stardate-group" data-stardate="${group.stardate}"><details${i === 0 ? ' open' : ''}><summary><span class="command-stamp">Stardate ${group.stardate}</span><span class="fleet-group-meta">${group.cards.length} report${group.cards.length === 1 ? '' : 's'}</span><span class="fleet-group-preview">${escapeJournal(preview)}</span></summary><ol class="fleet-group-list"></ol></details></li>`;
      li = tpl.content.firstElementChild;
      journalNodeSig.set(li, headSig);
      root.insertBefore(li, root.children[i] ?? null);
    } else {
      if (journalNodeSig.get(li) !== headSig) {
        const meta = li.querySelector('.fleet-group-meta');
        if (meta) meta.textContent = `${group.cards.length} report${group.cards.length === 1 ? '' : 's'}`;
        const prevEl = li.querySelector('.fleet-group-preview');
        if (prevEl) prevEl.textContent = preview;
        journalNodeSig.set(li, headSig);
      }
      if (root.children[i] !== li) root.insertBefore(li, root.children[i] ?? null);
    }
    const list = li.querySelector('.fleet-group-list');
    if (list) reconcileJournalCards(list, group.cards, 'fleet', scrollHost);
  }
  for (const [id, child] of existing) {
    if (!kept.has(id)) child.remove();
  }
};

const clearBattleJournal = (root, { keepCommandLog = false } = {}) => {
  if (!root) return;
  journalReaders.delete(root);
  const get = (id) => document.querySelector(`#${id}`);
  for (const id of journalReaderIds) {
    if (keepCommandLog && id === 'command-log') continue;
    const node = get(id);
    if (!node) continue;
    journalReaderSig.delete(node);
    if ('innerHTML' in node) node.innerHTML = '';
    if ('scrollTop' in node) node.scrollTop = 0;
  }
  const viewport = get('journal-viewport');
  if (viewport && 'scrollTop' in viewport) viewport.scrollTop = 0;
  for (const id of ['command-history', 'your-ship-effects', 'battle-developments', 'fleet-journal-log', 'journal-latest']) {
    if (keepCommandLog && id === 'command-history') continue;
    const node = get(id);
    if (node) node.hidden = true;
  }
  for (const id of ['fleet-unread', 'journal-dev-count', 'journal-retention']) {
    const node = get(id);
    if (node) node.textContent = '';
  }
};

export const renderBattleJournal = (journal, options = {}) => {
  const root = document.querySelector('#battle-journal');
  if (!root) return null;
  if (!journal) { clearBattleJournal(root, options); return null; }
  let reader = journalReaders.get(root);
  if (!reader || reader.battleId !== journal.battleId) {
    reader = { battleId: journal.battleId, tab: 'your-ship', filter: 'all', seen: 0, fleetSeen: 0, announced: 0, model: null, derivedModel: null, derived: null };
    journalReaders.set(root, reader);
  }
  const model = reader.journal === journal ? reader.model : journalView(journal);
  reader.journal = journal;
  reader.model = model;
  if (reader.derivedModel !== model) {
    const all = [...model.yourShip, ...model.battleDevelopments, ...model.fleetTraffic]
      .sort((a, b) => a.sequence < 0 && b.sequence < 0 ? a.sequence - b.sequence : b.sequence - a.sequence);
    reader.derivedModel = model;
    reader.derived = {
      all,
      allEvents: all.flatMap((card) => card.events ?? []),
      fleetEvents: model.fleetTraffic.flatMap((card) => card.events ?? []),
    };
  }
  const get = (id) => document.querySelector(`#${id}`);
  const viewport = get('journal-viewport');
  const hasTabs = Boolean(root.querySelectorAll?.('[data-journal-tab]')?.length);
  const pageReading = () => (root.getBoundingClientRect?.().top ?? 0) < -2;
  const away = () => ((viewport?.scrollTop ?? 0) > 2)
    || journalReaderIds.some((id) => (get(id)?.scrollTop ?? 0) > 2)
    || (root.scrollTop ?? 0) > 2
    || pageReading();
  const fleet = get('fleet-traffic');
  const expanded = get('journal-expanded');
  const fleetVisible = (current = journalReaders.get(root)) => (!hasTabs ? Boolean(fleet?.open || !fleet?.tagName) : current?.tab === 'fleet' && fleet?.open !== false);
  const allVisible = (current = journalReaders.get(root)) => (!hasTabs ? Boolean(expanded?.open || !expanded?.tagName) : current?.tab === 'all' && expanded?.open !== false);
  const markFleetRead = () => {
    const current = journalReaders.get(root);
    const fleetActivelyRead = hasTabs ? (current?.tab === 'fleet' && fleet?.open !== false) : Boolean(fleet?.open);
    if (!current?.model || !fleetActivelyRead) return;
    const scroller = viewport ?? get('fleet-journal-log');
    if ((scroller?.scrollTop ?? 0) > 2) return;
    current.fleetSeen = current.model.latestSequence;
  };
  const syncReadState = (current) => {
    if (!current?.derived) return;
    const unread = current.derived.allEvents.filter((event) => event.sequence > current.seen).length;
    const fleetUnread = current.derived.fleetEvents.filter((event) => event.sequence > current.fleetSeen).length;
    const fleetBadge = get('fleet-unread');
    if (fleetBadge) fleetBadge.textContent = fleetUnread ? `· ${fleetUnread} unread` : '';
    const devBadge = get('journal-dev-count');
    if (devBadge) devBadge.textContent = current.model?.battleDevelopments?.length ? `(${current.model.battleDevelopments.length})` : '';
    const latest = get('journal-latest');
    if (latest) {
      latest.hidden = !away();
      latest.textContent = unread ? `${unread} new event${unread === 1 ? '' : 's'} · Return to latest` : 'Return to latest';
    }
  };
  const syncTabs = (current) => {
    if (!hasTabs) return;
    root.dataset.activeTab = current.tab;
    for (const tabBtn of root.querySelectorAll('[data-journal-tab]')) {
      tabBtn.setAttribute('aria-selected', String(tabBtn.dataset.journalTab === current.tab));
    }
    for (const pane of root.querySelectorAll('[data-journal-pane]')) {
      pane.hidden = pane.dataset.journalPane !== current.tab;
    }
  };
  const draw = () => {
    const current = journalReaders.get(root);
    if (!current?.model) return;
    syncTabs(current);
    const vpReading = Boolean(viewport && (viewport.scrollTop ?? 0) > 2 && viewport.getBoundingClientRect);
    const vpEdge = vpReading ? viewport.getBoundingClientRect().top : null;
    const vpAnchor = vpReading
      ? [...viewport.querySelectorAll('[data-journal-id]')].find((node) => !node.closest('[hidden]') && node.getBoundingClientRect().bottom > vpEdge)
      : null;
    const vpAnchorTop = vpAnchor?.getBoundingClientRect().top;
    const pageAnchor = pageReading() ? [...root.querySelectorAll('[data-journal-id]')].find((node) => !node.closest('[hidden]')
      && node.getBoundingClientRect().height > 0 && node.getBoundingClientRect().bottom > 0 && node.getBoundingClientRect().top < globalThis.window.innerHeight) : null;
    const pageAnchorTop = pageAnchor?.getBoundingClientRect().top;
    const activeModel = current.model;
    const commands = activeModel.recentCommands;
    const commandIds = new Set(commands.map((card) => card.id));
    const effects = activeModel.yourShip.filter((card) => !commandIds.has(card.id) && (!card.isOwnCommand || card.events.some((event) => event.kind === 'ordnance-impact'))).slice(0, 12);
    const cmdHistory = get('command-history');
    if (cmdHistory) cmdHistory.hidden = !commands.length && !effects.length;
    const shipEffects = get('your-ship-effects');
    if (shipEffects) shipEffects.hidden = !effects.length;
    const devs = get('battle-developments');
    if (devs) devs.hidden = !activeModel.battleDevelopments.length;
    const devEmpty = get('journal-dev-empty');
    if (devEmpty) devEmpty.hidden = activeModel.battleDevelopments.length > 0;
    const fleetLog = get('fleet-journal-log');
    if (fleetLog) fleetLog.hidden = !activeModel.fleetTraffic.length;
    const stubMode = !isRealDomList(get('command-log'));
    if (stubMode || !hasTabs || current.tab === 'your-ship') {
      reconcileJournalCards(get('command-log'), commands, 'own', viewport);
      reconcileJournalCards(get('your-ship-effects'), effects, 'effect', viewport);
    }
    if (stubMode || !hasTabs || current.tab === 'developments') {
      reconcileJournalCards(get('battle-developments-log'), activeModel.battleDevelopments.slice(0, 24), 'development', viewport);
    }
    if (stubMode || fleetVisible()) {
      reconcileFleetGroups(get('fleet-journal-log'), activeModel.fleetTraffic, viewport);
    }
    if (stubMode || allVisible()) {
      reconcileJournalCards(get('journal-log'), current.derived.all.filter((card) => current.filter === 'all' || card.group === current.filter), 'full', viewport);
    }
    const retention = get('journal-retention');
    if (retention) retention.textContent = activeModel.truncated ? 'Earlier battle detail has been discarded. This journal contains the available retained records.' : 'Available retained records · newest first';
    for (const button of root.querySelectorAll?.('[data-journal-filter]') ?? []) button.setAttribute('aria-pressed', String(button.dataset.journalFilter === current.filter));
    syncReadState(current);
    if (vpAnchor?.isConnected && vpAnchorTop != null) {
      viewport.scrollTop += vpAnchor.getBoundingClientRect().top - vpAnchorTop;
    }
    if (pageAnchor?.isConnected) globalThis.window?.scrollBy(0, pageAnchor.getBoundingClientRect().top - pageAnchorTop);
  };
  // Wire only the stable shell. Event handlers always obtain the current battle
  // reader so a new game cannot inherit the old battle's unread counter.
  if (!root.dataset?.journalWired && root.addEventListener) {
    root.dataset.journalWired = 'true';
    root.addEventListener('click', (event) => {
      const current = journalReaders.get(root);
      if (!current?.model) return;
      const tabBtn = event.target.closest?.('[data-journal-tab]');
      if (tabBtn) {
        current.tab = tabBtn.dataset.journalTab;
        if (current.tab === 'fleet') {
          if (fleet) fleet.open = true;
          current.fleetSeen = current.model.latestSequence;
        }
        if (current.tab === 'all' && expanded) expanded.open = true;
        if (viewport) viewport.scrollTop = 0;
        draw();
        return;
      }
      const filter = event.target.closest?.('[data-journal-filter]');
      if (filter) {
        current.filter = filter.dataset.journalFilter;
        if (viewport) viewport.scrollTop = 0;
        const jlog = get('journal-log');
        if (jlog) jlog.scrollTop = 0;
        draw();
      }
      if (event.target.closest?.('#journal-latest')) {
        if (viewport) viewport.scrollTop = 0;
        for (const id of journalReaderIds) { const n = get(id); if (n) n.scrollTop = 0; }
        root.scrollTop = 0;
        if (pageReading()) root.scrollIntoView({ block: 'start' });
        current.seen = current.model.latestSequence;
        if (fleetVisible()) current.fleetSeen = current.model.latestSequence;
        draw();
      }
    });
    root.addEventListener('toggle', (event) => {
      const current = journalReaders.get(root);
      if (!current?.model) return;
      if (event.target === fleet && fleet.open) current.fleetSeen = current.model.latestSequence;
      if (event.target === fleet || event.target === expanded) draw();
    }, true);
    let scrollRaf = null;
    const flushScroll = () => {
      scrollRaf = null;
      const current = journalReaders.get(root);
      if (!current?.model) return;
      if (!away()) current.seen = current.model.latestSequence;
      markFleetRead();
      syncReadState(current);
    };
    const readPosition = () => {
      if (typeof globalThis.requestAnimationFrame !== 'function') { flushScroll(); return; }
      if (scrollRaf !== null) return;
      scrollRaf = globalThis.requestAnimationFrame(flushScroll);
    };
    root.addEventListener('scroll', readPosition, true);
    globalThis.window?.addEventListener('scroll', readPosition, { passive: true });
  }
  if (!away()) reader.seen = model.latestSequence;
  markFleetRead();
  draw();
  const own = model.yourShip.find((card) => card.sequence > reader.announced);
  const critical = model.battleDevelopments.find((card) => card.sequence > reader.announced);
  reader.announced = model.latestSequence;
  return critical?.summary ?? own?.summary ?? null;
};

const commands = [
  ['computer', 'Computer', '0'],
  ['shields', 'Shields', '1'],
  ['move', 'Engines', '2'],
  ['phasers', 'Phasers', '3'],
  ['photons', 'Photons', '4'],
  ['tractor', 'Tractor', '5'],
  ['scan', 'Scanner', '6'],
  ['map', 'Mapper', '7'],
  ['transport', 'Transport', '8'],
  ['radio', 'Radio', '9'],
  ['hyperspace', 'Hyperspace', '−'],
  ['self-destruct', 'Self-destruct', '='],
  ['pass', 'Pass turn', 'P'],
  ['autopilot', 'Autopilot', '`'],
  ['resign', 'Resign', 'Esc'],
  ['rollcall', 'Roll call', 'R'],
  ['shots', 'Shots', 'S'],
  ['statistics', 'Statistics', 'L'],
  ['fullmap', 'War zone', 'Bksp'],
];

/**
 * Fleet orders only exist in a Reimagined war, so the button appears only there.
 * The bay command (round 20) appears only while the conn is on a Reimagined
 * carrier whose drones are still aboard; the spread tubes (round 22c) and ion
 * emitter (round 22a) only on a hull that carries them; and Disengage (round 21)
 * in any Reimagined war — a command that could not land never gets a button.
 */
const commandList = (game, actor) => {
  let list = game.reimagined ? [...commands, ['fleet', 'Fleet orders', 'F']] : commands;
  if (canLaunchDrones(game, actor)) list = [...list, ['launch', 'Launch drones', 'D']];
  if (game.reimagined) {
    if ((actor?.systems?.spread ?? 0) > 0) list = [...list, ['spread', 'Spread', 'T']];
    if ((actor?.systems?.ion ?? 0) > 0) list = [...list, ['ion', 'Ion', 'I']];
    list = [...list, ['disengage', 'Disengage', 'X']];
  }
  // Keep buttons fixed in their grid slots during Reimagined's volley window
  // (disabled-in-place with clear spent labels) so controls never shift under the cursor.
  return list;
};

export const cooldownProgress = (game) => {
  if (!game?.realtime) return null;
  const cd = realtimeCooldownFor(game, 'phasers');
  const remaining = Math.max(0, cd.readyAt - simTimeOf(game));
  const interval = cd.interval || REALTIME.volleyInterval || 1;
  return { remaining, percent: Math.round(Math.max(0, Math.min(1, 1 - remaining / interval)) * 100) };
};

export const utilityCooldownProgress = (game) => {
  if (!game?.realtime) return null;
  const cd = realtimeCooldownFor(game, 'shields');
  const remaining = Math.max(0, cd.readyAt - simTimeOf(game));
  const interval = cd.interval || REALTIME.utilityInterval || 0.5;
  return { remaining, percent: Math.round(Math.max(0, Math.min(1, 1 - remaining / interval)) * 100) };
};

const QUEUED_LABELS = Object.freeze({
  phasers: 'Phasers',
  photons: 'Photons',
  spread: 'Spread',
  ion: 'Ion',
  tractor: 'Tractor',
  transport: 'Transport',
  shields: 'Shields',
  launch: 'Launch drones',
  'tow-start': 'Maintain tow',
  'tow-release': 'Release tow',
  move: 'Move',
  disengage: 'Disengage',
  hyperspace: 'Hyperspace',
  'self-destruct': 'Self-destruct',
  pass: 'Hold position',
});

export const describeQueuedAction = (game, queued) => {
  if (!queued?.type) return '';
  const base = queued.type === 'tow-start' && queued.slingshot
    ? 'Tractor slingshot'
    : (QUEUED_LABELS[queued.type] ?? cap(queued.type));
  if (queued.targetId) {
    const target = getShip(game, queued.targetId);
    const label = target && targetGeometryKnown(game, target) ? target.name : 'contact';
    const amt = queued.type === 'transport' && Number.isFinite(Number(queued.amount)) ? ` (${queued.amount})` : '';
    return `${base}${amt} → ${label}`;
  }
  if (queued.type === 'move' && Number.isFinite(Number(queued.dx)) && Number.isFinite(Number(queued.dy))) {
    const dx = Math.round(Number(queued.dx));
    const dy = Math.round(Number(queued.dy));
    return `${base} (${dx >= 0 ? '+' : ''}${dx}, ${dy >= 0 ? '+' : ''}${dy})`;
  }
  return base;
};

export const queuedActionBarHtml = (game, view = {}) => {
  if (!game?.realtime || !game.queuedAction || game.outcome || isSpectator(game) || view.replayMode) return '';
  const summary = describeQueuedAction(game, game.queuedAction);
  if (!summary) return '';
  const locked = Boolean(view.battlePaused || view.playbackLocked);
  return `<div id="queued-action-bar" class="queued-action-bar" data-console-key="queued-action" role="status">`
    + `<span class="queued-action-text">Queued: <b>${escapeJournal(summary)}</b></span>`
    + `<button type="button" class="secondary tiny queued-cancel-btn" data-command="clear-queue"${locked ? ' disabled' : ''}>Cancel</button>`
    + `</div>`;
};

export const readinessHtml = (game, view = {}) => {
  const text = commandReadiness(game, view);
  const acted = game?.playerActed ?? {};
  const volleyWindow = Boolean(
    game?.reimagined && !game.realtime && !game.outcome && !isSpectator(game)
    && !view.battlePaused && !view.playbackLocked && game.phase === 'player'
    && acted.move && !acted.volley,
  );
  const pill = volleyWindow ? '<span class="volley-window-pill">VOLLEY WINDOW</span> ' : '';
  const cooldown = cooldownProgress(game);
  const utilCooldown = utilityCooldownProgress(game);
  const bar = cooldown
    ? `<span class="cooldown-track${cooldown.remaining > 0 ? ' cycling' : ' ready'}" aria-hidden="true" title="Weapon cycle (1.0 sd)"><i class="cooldown-fill" style="width:${cooldown.percent}%"></i></span>`
    : '';
  const utilBar = utilCooldown && utilCooldown.remaining > 0
    ? `<span class="cooldown-track utility-track cycling" aria-hidden="true" title="Utility cycle (0.5 sd)"><i class="cooldown-fill" style="width:${utilCooldown.percent}%"></i></span>`
    : '';
  return `${pill}<span class="readiness-text">${escapeJournal(text)}</span>${bar}${utilBar}`;
};

const cap = (value) => value[0].toUpperCase() + value.slice(1);

export const commandReadiness = (game, view = {}) => {
  if (view.replayMode) return 'Watching replay — commands disabled.';
  if (game.outcome) return game.operation ? 'Operation concluded.' : 'War concluded.';
  if (isSpectator(game)) return 'Observing — command unavailable.';
  if (view.battlePaused || view.playbackLocked || game.phase !== 'player') return 'Resolving orders — command unavailable.';
  if (!game.realtime) {
    const acted = game.playerActed ?? {};
    if (acted.move && !acted.volley) return 'Maneuver spent — a volley remains this stardate, or pass to end it.';
    return 'Ready — choose a command for this stardate.';
  }
  const now = simTimeOf(game);
  const remaining = Math.max(0, realtimeCooldownFor(game, 'phasers').readyAt - now);
  const utilRemaining = Math.max(0, realtimeCooldownFor(game, 'shields').readyAt - now);
  const weaponPart = remaining > 0 ? `Command cycle: ${remaining.toFixed(1)} stardates remaining.` : 'Command cycle ready.';
  const utilPart = utilRemaining > 0 ? ` Utility cycle: ${utilRemaining.toFixed(1)} stardates remaining.` : '';
  return `${weaponPart}${utilPart} Automatic conn: ${game.autoConn ? 'on' : 'off'}.`;
};

const consoleSection = (key, label, content) => content
  ? `<details class="console-section" data-console-key="${key}"><summary>${label}</summary>${content}</details>` : '';

const terminalHeading = (event) => event.kind === 'destruction' ? 'SHIP DESTROYED' : event.kind === 'surrender' ? 'SHIP SURRENDERED' : event.kind === 'battle-outcome' ? 'BATTLE COMPLETED' : 'COMMAND LOST';

const terminalDescription = (event) => {
  if (event.message) return event.message;
  const victim = `${event.shipName} · ${event.faction}`;
  if (event.kind === 'surrender') {
    return event.surrenderedTo ? `${victim} — surrendered to ${event.surrenderedTo}.` : `${victim} — surrendered.`;
  }
  if (event.attackerName) {
    const attacker = `${event.attackerName}${event.attackerFaction ? ` · ${event.attackerFaction}` : ''}`;
    return `${victim} — destroyed by ${attacker} using ${event.cause}.`;
  }
  return `${victim} — destroyed by ${event.cause}.`;
};

/**
 * Positions are fractional in a real-time war (round 31); every narrative and
 * report readout rounds them, the way the turn-based war's integer field always
 * read. The map and the sim clock keep the fractions.
 */
const coordOf = (ship) => `${Math.round(ship.x)}, ${Math.round(ship.y)}`;

// Round 33: the six hull classes the concept sheets carry a sprite for
// (assets/sprites/<alliance>/<class>.png, sliced by scripts/slice-sprites.mjs),
// keyed off the template className a live ship carries. Drones, merchants, and
// the starbase have no sheet art and keep their glyphs.
const SPRITE_SLUGS = new Map([
  ['Battle cruiser', 'battle-cruiser'],
  ['Cruiser', 'cruiser'],
  ['Scout', 'scout'],
  ['Interceptor', 'interceptor'],
  ['Artillery', 'artillery'],
  ['Carrier', 'carrier'],
  // Round 34, Gemini batch 2: Xanadu wears its commissioned starbase art.
  ['Starbase', 'starbase'],
  // Batch 2: drones swap the D disc for their faction's drone sprite, and
  // neutral merchants swap the civilian disc (wreck treatment waits on art).
  ['Drone', 'drone'],
  ['Merchant', 'merchant'],
]);

// Batch-2 drone art lands one faction at a time; a wing whose alliance has no
// drone sprite yet keeps its D disc rather than referencing a missing file.
// All four faction drones landed 2026-09-29; the gate stays as the pattern
// for any future faction-specific sprite gap.
const DRONE_SPRITE_FACTIONS = new Set(['Federation', 'Axis', 'Bloc', 'Cabal']);

export const terminalNarrative = (event) => {
  if (!event) return '';
  return `<li class="terminal-event ${event.faction ?? ''}"><strong>${terminalHeading(event)}${event.importance ? ` · ${escapeJournal(event.importance)}` : ''}</strong><span>${event.faction ? `${factionBadgeHtml(event.faction)} · ` : ''}${escapeJournal(terminalDescription(event))}</span></li>`;
};

export const terminalGroupNarrative = (group) => {
  if (!group) return '';
  if (group.members.length === 1) return `<ol>${terminalNarrative(group.members[0])}</ol>`;
  return `<p class="terminal-summary"><strong>${group.members.length} routine losses</strong> · Details below retain every event in order.</p>`;
};

const ORDER_BUTTONS = Object.freeze([
  ['focus', 'Focus with fleet'],
  ['hold', 'Hold position'],
  ['relay', 'Hold relay…'],
  ['rally', 'Rally…'],
  ['rescue', 'Rescue'],
  ['recover', 'Recover prize'],
  ['withdraw', 'Withdraw'],
  ['escort', 'Escort…'],
  ['screen', 'Screen…'],
  ['intercept', 'Intercept…'],
  // Round 17: mustering a boarding party is a Reimagined-war order, so the button
  // only appears there (setOrder refuses it elsewhere regardless).
  ['board', 'Board…'],
  // Round 20: the bay order, Reimagined-only and carrier-only — the button grows
  // out of a carrier's menu alone, and setOrder refuses it anywhere else.
  ['launch', 'Launch drones'],
]);

/** The order buttons a war mode offers: `board`, `launch`, `relay`, `rally`, `rescue`, `recover` are Reimagined-only. */
const orderButtonsFor = (game, ship) => ORDER_BUTTONS
  .filter(([type]) => {
    if (type === 'relay') return game.reimagined && !isImmovable(ship) && (game.terrain ?? []).some((f) => f.type === 'relay');
    if (type === 'rally') return game.reimagined && !isImmovable(ship);
    if (type === 'recover') {
      if (!game.reimagined || isImmovable(ship) || isDrone(ship)) return false;
      if (game.operation) return !game.realtime && !game.operation.result && ![game.playerShipId, game.operation.targetId, game.operation.prizeId].includes(ship.id);
      return systemUnits(ship, 'engines') > 0 && systemUnits(ship, 'transporter') > 0 && ship.crew > 1;
    }
    if (type === 'rescue') {
      if (!game.reimagined || isImmovable(ship) || isDrone(ship) || ship.id === game.playerShipId) return false;
      if (game.operation) return !game.realtime && game.operation.primary === 'pending' && ship.id !== game.operation.targetId;
      return systemUnits(ship, 'tractor') > 0 && systemUnits(ship, 'engines') > 0;
    }
    if (type === 'board') return game.reimagined;
    // The bay order only appears where the rules would accept it: a Reimagined
    // carrier whose complement is still aboard.
    if (type === 'launch') return canLaunchDrones(game, ship);
    return true;
  })
  .map(([type, label]) => [type, type === 'rescue' && game.operation ? 'Rescue Sentinel' : label]);

const STANCE_TIPS = Object.freeze({
  standard: 'Standard stance — neutral balance',
  firing: 'Firing stance — sharper aim, easier to hit',
  evasive: 'Evasive stance — harder to hit, less accurate',
  silent: 'Silent running — halved detection signature, weapons offline, halved shield regen',
});

const DRONE_MODE_TIPS = Object.freeze({
  screen: 'Screen — escort the carrier and engage close threats',
  harass: 'Harass — disrupt enemy flanks and firing stances',
  scout: 'Scout — push ahead into fog and nebulae to spot contacts',
});

/** One-line Faction Signature Hardware trait pill (Reimagined only, builder-keyed). */
const traitBadgeHtml = (game, ship) => {
  if (!game?.reimagined || !ship) return '';
  const trait = factionTrait(ship, game);
  if (!trait) return '';
  const captured = Boolean(ship.prize || (ship.originFaction && ship.originFaction !== ship.faction));
  return `<span class="trait-line"><span class="trait-pill ${escapeJournal(trait.faction)}" title="${escapeJournal(trait.summary)}">${escapeJournal(trait.name)}</span>${captured ? ` <span class="trait-captured">Captured ${escapeJournal(trait.faction)} hull</span>` : ''}</span>`;
};

/** Free carrier drone wing mode selector (Screen | Harass | Scout), Reimagined only. */
const droneWingBar = (game, ship, view = {}, { inMenu = false } = {}) => {
  if (!game?.reimagined || !ship || game.outcome || isSpectator(game) || view.playbackLocked) return '';
  const actor = getShip(game, game.playerShipId);
  const carrier = ship.droneOf ? getShip(game, ship.droneOf) : ship;
  if (!carrier || !isActive(carrier) || carrier.className !== 'Carrier' || carrier.faction !== actor?.faction) return '';
  const liveDrones = dronesOf(game, carrier.id);
  if (!liveDrones.length) return '';
  const current = droneModeOf(game, carrier);
  const locked = game.phase !== 'player' || view.battlePaused ? ' disabled' : '';
  const buttons = DRONE_MODES.map((mode) => (
    `<button type="button" class="${inMenu ? 'drone-mode-btn' : 'stance-btn drone-mode-btn'}${current.mode === mode ? ' current' : ''}" data-drone-mode="${mode}" data-drone-ship="${escapeJournal(carrier.id)}" aria-pressed="${current.mode === mode ? 'true' : 'false'}" title="${escapeJournal(DRONE_MODE_TIPS[mode] ?? mode)}"${locked}>${cap(mode)}</button>`
  )).join('');
  if (inMenu) {
    return `<p class="menu-sub">Drone wing (${liveDrones.length} live) — current mode ${escapeJournal(cap(current.mode))}:</p><div class="order-grid drone-mode-grid">${buttons}</div>`;
  }
  return `<div class="stance-bar drone-wing-bar" data-console-key="drone-wing">`
    + `<div class="power-head"><span>Drone wing (${liveDrones.length})</span><span class="heading-now">${escapeJournal(cap(current.mode))}</span></div>`
    + `<div class="stance-grid drone-mode-grid">${buttons}</div>`
    + `</div>`;
};

/** How the fleet report and the ship menu read a prize of war (round 17). */
const prizeNote = (ship) => {
  if (!ship?.prize) return '';
  const manning = ship.crew < crewCapacity(ship) * PRIZE.manningFloor ? ', under-manned' : '';
  return ` — prize of war from the ${ship.prize.from}, stardate ${ship.prize.turn}, prize crew ${ship.crew}/${crewCapacity(ship)}${manning}`;
};

/** Short labels for the four shield arcs (round 23), used across console/menu/reports. */
const ARC_LABELS = { fore: 'Fore', starboard: 'Stbd', aft: 'Aft', port: 'Port' };

const targetedCommands = new Set(['phasers', 'photons', 'spread', 'ion', 'tractor', 'scan', 'transport']);

/** Current mapper geometry only: a past scan never reveals a hidden live hull. */
export const targetGeometryKnown = (game, target) => {
  if (!target) return false;
  const actor = getShip(game, game.playerShipId);
  return isSpectator(game) || (isActive(actor) && (target.id === actor.id
    || (distance(actor, target) <= sensorRange(game, actor, 'mapper') && !nebulaHides(game, actor, target))));
};

/** Read-only public explanation; no accuracy rolls or target system inspection. */
export const targetExplanation = (game, action, view = {}) => {
  const target = getShip(game, action.targetId);
  const known = targetGeometryKnown(game, target);
  const result = actionAvailability(game, action, { targetKnown: known });
  const unavailable = view.battlePaused ? 'Resolving orders — command unavailable.' : isSpectator(game) ? 'Observing — command unavailable.' : result.reason;
  const facts = result.facts;
  const cd = realtimeCooldownFor(game, action.type);
  const cycleLabel = cd.kind === 'utility' ? 'Utility cycle' : 'Shared command cycle';
  const lines = view.compact ? [
    ...(facts.range != null ? [`Range ${Number(facts.range.toFixed(1))}`] : []),
    unavailable || `Ready${game.realtime && !cd.cycles ? ' (free command)' : ''}.`,
  ] : [
    ...(facts.distance != null ? [`Distance ${facts.distance.toFixed(1)}.`] : []),
    ...(facts.range != null ? [`Range ${Number(facts.range.toFixed(1))}.`] : []),
    ...(game.realtime && cd.cycles ? [facts.readiness.ready ? `${cycleLabel} ready.` : `${cycleLabel}: ${facts.readiness.remaining.toFixed(1)} stardates remaining.`] : []),
    ...(game.realtime && !cd.cycles ? ['Free command; does not use the shared cycle.'] : []),
    ...(unavailable ? [unavailable] : ['Ready for this target.']),
  ];
  const actor = getShip(game, game.playerShipId);
  // Old saves can infer a facing using unseen hulls. Require an observed numeric
  // heading before previewing enemy geometry rather than consulting that fallback.
  if (view.arcPreview !== false && known && isActive(target) && game.reimagined && ['phasers', 'photons', 'spread'].includes(action.type)
    && hasArcs(game, target) && Number.isFinite(target.facing)) {
    const arc = struckArc(game, actor, target);
    const arcs = arcsOf(game, target);
    lines.push(`Current arc preview: ${cap(arc)}; reported shields ${arcs[arc]} at stardate ${(simTimeOf(game) + 1).toFixed(1)}. Motion can change the struck arc.`);
  }
  return { ...result, available: result.available && !view.battlePaused && !isSpectator(game), text: lines.join(view.compact ? ' · ' : ' ') };
};

const menuCommands = (game, actor, ship) => {
  if (ship.id === actor?.id) return [];
  const pair = maintainedTowPair(game);
  // Context-aware friendly ship menu: strip disabled hostile weapons from active
  // friendly ships so standing orders, tow, transport, and scan stay upfront.
  if (isActive(ship) && ship.faction === actor?.faction) {
    const friendly = [];
    if (pair?.target.id === ship.id) friendly.push(['tow-release', 'Release tow']);
    else if (game.reimagined && !isDrone(ship)) {
      friendly.push(['tow-start', 'Maintain tow']);
      if (!isImmovable(ship) && systemUnits(ship, 'engines') > 0) friendly.push(['tow-slingshot', 'Tractor slingshot']);
    }
    if (game.reimagined && isRescueTowTarget(game, ship.id)) friendly.push(['tractor-direct', 'Single pull toward extraction…']);
    else if (game.reimagined && ship.encounter?.type === 'distress') friendly.push(['tractor-direct', 'Direct tow…']);
    if (!isDrone(ship)) friendly.push(['transport', 'Transport crew']);
    friendly.push(['scan', 'Scan']);
    return friendly;
  }
  const commands = [['phasers', 'Fire phasers'], ['photons', 'Fire photons'], ['tractor', 'Tractor beam'], ['scan', 'Scan']];
  if (game.reimagined && systemUnits(actor, 'spread') > 0) commands.splice(2, 0, ['spread', 'Fire spread']);
  if (game.reimagined && systemUnits(actor, 'ion') > 0) commands.splice(2, 0, ['ion', 'Fire ion']);
  if (!isDrone(ship)) commands.push(['transport', ship.status === 'vacant' ? 'Board ship' : isNeutral(ship) ? 'Seize merchant' : 'Transport crew']);
  if (game.reimagined && isActive(ship) && ship.faction !== actor?.faction) commands.push(['tractor-direct', 'Direct tow…']);
  if (pair?.target.id === ship.id) return [['tow-release', 'Release tow'], ...commands];
  return commands;
};

/** Refresh stable reasons as real-time motion and the shared cycle advance. */
export const updateTargetReadiness = (game, view = {}) => {
  const actor = getShip(game, game.playerShipId);
  if (view.contextShipId) {
    const target = getShip(game, view.contextShipId);
    if (!target || target.status === 'destroyed' || !targetGeometryKnown(game, target)) {
      document.querySelector('#ship-menu')?.removeAttribute?.('open');
    } else {
      const range = document.querySelector('#menu-target-distance');
      if (range) range.textContent = target.id === actor?.id ? 'your command ship' : `${distance(actor, target).toFixed(1)} away`;
    }
  }
  const cycle = document.querySelector('#menu-command-cycle');
  if (cycle && game.realtime) {
    const now = simTimeOf(game);
    const remaining = Math.max(0, realtimeCooldownFor(game, 'phasers', actor?.id).readyAt - now);
    const utilRemaining = Math.max(0, realtimeCooldownFor(game, 'shields', actor?.id).readyAt - now);
    const utilNote = utilRemaining > 0 ? ` Utility cycle: ${utilRemaining.toFixed(1)} stardates remaining.` : '';
    cycle.textContent = (remaining > 0 ? `Shared command cycle: ${remaining.toFixed(1)} stardates remaining. Scans are free.` : 'Shared command cycle ready. Scans are free.') + utilNote;
  }
  for (const button of document.querySelectorAll?.('[data-ship-command]') ?? []) {
    const type = button.dataset.shipCommand === 'tractor-direct' ? 'tractor' : button.dataset.shipCommand;
    const slingshot = button.dataset.shipSlingshot === 'true';
    const result = targetExplanation(game, {
      type,
      targetId: button.dataset.shipTarget,
      ...(slingshot ? { slingshot: true } : {}),
      ...(type === 'transport' ? { amount: 1 } : {}),
    }, { ...view, arcPreview: false, compact: true });
    button.disabled = !result.available || Boolean(view.playbackLocked);
    const reason = document.getElementById?.(button.getAttribute('aria-describedby'));
    if (reason) reason.textContent = result.text;
    const qBtn = button.parentElement?.querySelector?.('[data-queue-command]');
    if (qBtn) {
      const canQueue = Boolean(
        game.realtime
        && !view.battlePaused
        && !view.playbackLocked
        && !isSpectator(game)
        && (result.reasonCode === 'cooldown' || (view.paused && result.available)),
      );
      qBtn.hidden = !canQueue;
      qBtn.disabled = !canQueue;
    }
  }
  for (const button of document.querySelectorAll?.('[data-command]') ?? []) {
    const cmd = button.dataset.command;
    const cd = realtimeCooldownFor(game, cmd);
    const isTracked = targetedCommands.has(cmd) || cmd === 'sensor-ping' || (game.realtime && cd.cycles);
    if (!isTracked) continue;
    if (!targetedCommands.has(cmd) && cmd !== 'sensor-ping') {
      const cycling = cd.cycles && cd.readyAt > simTimeOf(game);
      button.disabled = cycling || Boolean(view.battlePaused) || Boolean(view.playbackLocked) || isSpectator(game) || Boolean(game.outcome) || game.phase !== 'player';
      const reason = document.getElementById?.(`command-${cmd}-reason`);
      if (reason) {
        reason.textContent = view.battlePaused
          ? 'Resolving orders — command unavailable.'
          : cycling
            ? `${actor?.name ?? 'Your ship'} is still cycling — ready again at stardate ${Math.floor(cd.readyAt) + 1}.`
            : '';
        reason.hidden = !reason.textContent;
      }
      const qBtn = button.parentElement?.querySelector?.('[data-queue-command]');
      if (qBtn) {
        const canQueue = Boolean(game.realtime && !view.battlePaused && !view.playbackLocked && !isSpectator(game) && !game.outcome && (cycling || view.paused));
        qBtn.hidden = !canQueue;
        qBtn.disabled = !canQueue;
      }
      continue;
    }
    const result = actionAvailability(game, { type: cmd });
    const unavailable = !result.available && !result.requiresTarget;
    button.disabled = unavailable || Boolean(view.battlePaused) || Boolean(view.playbackLocked) || isSpectator(game);
    const reason = document.getElementById?.(`command-${cmd}-reason`);
    if (reason) {
      const pingAlreadyShown = cmd === 'sensor-ping' && isSensorPingActive(game, actor);
      reason.textContent = view.battlePaused
        ? 'Resolving orders — command unavailable.'
        : (isSpectator(game) || view.playbackLocked || pingAlreadyShown)
          ? ''
          : unavailable ? result.reason : '';
      reason.hidden = !reason.textContent;
    }
  }
};

/**
 * The one-line arc breakdown the console, menus, and reports read (round 23):
 * "F 60 · S 50 · A 40 · P 50". Null for a hull that does not fight with arcs, so
 * a Classic display never grows the line.
 */
const arcReadout = (game, ship) => {
  const arcs = arcsOf(game, ship);
  if (!arcs) return null;
  return ARCS.map((arc) => `${arc[0].toUpperCase()} ${arcs[arc]}`).join(' · ');
};

/**
 * The context menu that grows out of a clicked hull: what your command ship can
 * actually do to it, plus — in a Reimagined war — the standing orders and dockyard
 * refits a Federation hull can be given. Disabled commands explain their current
 * hardware, target, range or readiness restriction beside the control.
 */
const shipMenu = (game, actor, ship, view = {}) => {
  const disabled = game.phase !== 'player' ? ' disabled' : '';
  const own = ship.id === actor?.id;
  const friendlyActive = isActive(ship) && ship.faction === actor?.faction;
  const captain = game.reimagined && game.scanned?.[ship.id] && !isDrone(ship) ? ship.captain : null;
  const now = simTimeOf(game);
  const remaining = Math.max(0, realtimeCooldownFor(game, 'phasers', actor?.id).readyAt - now);
  const utilRemaining = Math.max(0, realtimeCooldownFor(game, 'shields', actor?.id).readyAt - now);
  const utilCycleNote = utilRemaining > 0 ? ` Utility cycle: ${utilRemaining.toFixed(1)} stardates remaining.` : '';
  const traitLine = traitBadgeHtml(game, ship);
  const lines = [
    `${factionBadgeHtml(ship.faction)} ${escapeJournal(ship.className.toLowerCase())} · ${escapeJournal(ship.status)}`,
    ...(traitLine ? [traitLine] : []),
    `<span id="menu-target-distance">${own ? 'your command ship' : `${distance(actor, ship).toFixed(1)} away`}</span> · shields ${ship.shields} · crew ${ship.crew} · reported stardate ${(simTimeOf(game) + 1).toFixed(1)}`,
    ...(game.realtime ? [`<span id="menu-command-cycle">${remaining > 0 ? `Shared command cycle: ${remaining.toFixed(1)} stardates remaining. Scans are free.` : 'Shared command cycle ready. Scans are free.'}${utilCycleNote}</span>`] : []),
    ...(captain ? [`Captain ${escapeJournal(captain)}${isAce(ship) ? ` · an ace, ${ship.kills} kills` : ''}`] : []),
    ...(game.reimagined && isDrone(ship) ? [`Unmanned fighter drone of the ${escapeJournal(getShip(game, ship.droneOf)?.name ?? 'fleet')} · no crew, never boarded`] : []),
    ...(game.reimagined && isActive(ship) && ship.faction !== actor?.faction && !isNeutral(ship)
      ? [`Combat stance: ${escapeJournal(stanceOf(game, ship))}.`]
      : []),
    ...(game.reimagined && isSensorPingActive(game, ship)
      ? ['<span class="ping-inline-badge">Active sensor ping</span> — bearing broadcast through cover.']
      : []),
    ...(game.reimagined && isNeutral(ship)
      ? ['An unarmed neutral merchant — it will run from warships, and a transporter party can seize it whole.']
      : []),
    ...(game.reimagined && ship.encounter?.type === 'distress' && isActive(ship) && systemUnits(ship, 'engines') === 0
      ? [game.operation ? 'Broadcasting distress: engines gone — maintain tow and reach the beacon at 38, 160. Aim for elapsed 16; final evacuation is 22.' : 'Broadcasting distress: engines gone — tow it home to Xanadu and the dockyard will return it to the fight.']
      : []),
    ...(game.reimagined && isActive(ship) && arcReadout(game, ship)
      ? [`Shield arcs: ${arcReadout(game, ship)} · heading ${Math.round(facingOf(game, ship))}°.`]
      : []),
    ...(game.reimagined && isActive(ship) && hasArcs(game, ship) && Number.isFinite(ship.facing) && !own && !friendlyActive
      ? [`Current arc preview: ${cap(struckArc(game, actor, ship))}; shields reported at stardate ${(simTimeOf(game) + 1).toFixed(1)}. Motion can change the struck arc.`] : []),
    ...(game.reimagined && ship.prize && ship.faction === actor?.faction
      ? [`Prize of war — taken from the ${escapeJournal(ship.prize.from)} at stardate ${ship.prize.turn}; prize crew ${ship.crew}/${crewCapacity(ship)}${ship.crew < crewCapacity(ship) * PRIZE.manningFloor ? ' — under-manned, engines and guns degraded' : ''}`]
      : []),
  ];
  const inlineQueueable = new Set(['phasers', 'photons', 'spread', 'ion', 'tractor', 'tow-start', 'tow-release']);
  const commands = menuCommands(game, actor, ship)
    .map(([type, label]) => {
      const slingshot = type === 'tow-slingshot';
      const engineType = type === 'tractor-direct' ? 'tractor' : slingshot ? 'tow-start' : type;
      const result = targetExplanation(game, {
        type: engineType,
        targetId: ship.id,
        ...(slingshot ? { slingshot: true } : {}),
        ...(engineType === 'transport' ? { amount: 1 } : {}),
      }, { arcPreview: false, compact: true });
      const id = `menu-${type}-reason`;
      const showQueueBtn = Boolean(
        game.realtime
        && type !== 'tractor-direct'
        && inlineQueueable.has(engineType)
        && !view.battlePaused
        && !view.playbackLocked
        && !isSpectator(game)
        && (result.reasonCode === 'cooldown' || (view.paused && result.available)),
      );
      const queueBtn = game.realtime && type !== 'tractor-direct' && inlineQueueable.has(engineType)
        ? `<button type="button" class="secondary tiny queue-inline-btn" data-queue-command="${engineType}" data-queue-target="${escapeJournal(ship.id)}"${slingshot ? ' data-queue-slingshot="true"' : ''} title="Queue as follow-up order once cycle finishes"${showQueueBtn ? '' : ' hidden disabled'}>Queue</button>`
        : '';
      return `<div class="command-control" data-console-key="menu-${type}"><div class="command-control-row"><button data-ship-command="${slingshot ? 'tow-start' : type}"${slingshot ? ' data-ship-slingshot="true"' : ''} data-ship-target="${escapeJournal(ship.id)}" aria-describedby="${id}"${!result.available ? ' disabled' : ''}>${escapeJournal(label)}</button>${queueBtn}</div><span id="${id}" class="action-explanation">${escapeJournal(result.text)}</span></div>`;
    })
    .join('');
  let orders = '';
  const canOrder = game.reimagined && game.phase === 'player' && isActive(ship) && ship.faction === actor?.faction;
  if (canOrder) {
    const standing = orderFor(game, ship.id);
    const pending = pendingOrderFor(game, ship.id);
    const contact = own || inRadioContact(game, actor, ship);
    const orderLines = [
      ...commandOrderLines(game, ship),
      !pending && !contact ? 'Out of radio contact — orders arrive one stardate late.' : null,
      ...(game.operation && !own && ship.id !== game.operation.targetId ? ['Recover prize commits up to 10 crew (leaving at least one aboard), then both ships withdraw independently. Capture alone is not recovery.', 'Rescue Sentinel uses balanced reactor power if this hull has no manual allocation; existing power settings are preserved.'] : []),
    ].filter(Boolean);
    const buttons = orderButtonsFor(game, ship)
      .map(([type, label]) => `<button data-order="${type}" data-order-ship="${escapeJournal(ship.id)}"${standing?.type === type ? ' class="current"' : ''}${disabled}>${escapeJournal(label)}</button>`)
      .join('');
    const docked = dockedAt(game, ship);
    const refitTaken = game.refits?.[ship.id];
    const refitGrid = docked && !refitTaken
      ? `<p class="menu-sub">One refit at ${escapeJournal(docked.name)}, once per war:</p><div class="order-grid">${Object.entries(REFITS).filter(([id]) => id !== 'reactor' || game.reimagined).map(([id, refit]) => `<button data-refit="${escapeJournal(id)}" data-refit-ship="${escapeJournal(ship.id)}"${disabled}>${escapeJournal(refit.label)}</button>`).join('')}</div>`
      : '';
    orders = `<p class="menu-sub">${orderLines.map(escapeJournal).join(' ')}</p><div class="order-grid">${buttons}</div>${refitGrid}`;
  }
  const droneBlock = droneWingBar(game, ship, view, { inMenu: true });
  let stanceBlock = '';
  const canStance = game.reimagined && game.phase === 'player' && isActive(ship) && ship.faction === actor?.faction;
  if (canStance) {
    const current = stanceOf(game, ship);
    const stanceButtons = STANCES
      .map((stance) => `<button data-ship-stance="${stance}" data-stance-ship="${escapeJournal(ship.id)}" title="${escapeJournal(STANCE_TIPS[stance] ?? stance)}"${current === stance ? ' class="current"' : ''}${disabled}>${cap(stance)}</button>`)
      .join('');
    stanceBlock = `<p class="menu-sub">Combat stance — firing sharpens aim; evasive dodges; silent halves signature (weapons offline):</p><div class="order-grid stance-grid">${stanceButtons}</div>`;
  }
  let helmBlock = '';
  if (canStance && hasArcs(game, ship)) {
    const heading = Math.round(facingOf(game, ship));
    const focus = arcFocusOf(game, ship);
    const turnLeft = turnBudgetRemaining(game, ship);
    const rate = turnRateOf(game, ship);
    const turnLocked = disabled || turnLeft === 0 ? ' disabled' : '';
    const turnButtons = [['-45', '↺ 45°'], ['45', '↻ 45°']]
      .map(([delta, label]) => `<button data-ship-facing="${delta}" data-facing-ship="${escapeJournal(ship.id)}"${turnLocked}>${label}</button>`)
      .join('');
    const focusButtons = [[null, 'Auto'], ...ARCS.map((arc) => [arc, ARC_LABELS[arc]])]
      .map(([arc, label]) => `<button data-ship-arc-focus="${arc ?? ''}" data-arc-focus-ship="${escapeJournal(ship.id)}"${focus === arc ? ' class="current"' : ''}${disabled}>${label}</button>`)
      .join('');
    helmBlock = `<p class="menu-sub">Helm — heading ${heading}° · Turn arc left: ${turnLeft}° (${rate}°/stardate budget):</p><div class="order-grid helm-grid">${turnButtons}</div>`
      + `<p class="menu-sub">Shield focus — recovery refills this arc first:</p><div class="order-grid arc-grid">${focusButtons}</div>`;
  }
  const note = commands || orders || droneBlock
    ? ''
    : `<p class="menu-sub">${own ? 'Your command ship — open another hull to act on it.' : 'Nothing can reach this hull.'}</p>`;
  const actionsContent = friendlyActive && canOrder
    ? `${orders}${droneBlock}${commands ? `<div class="menu-grid friendly-menu-grid">${commands}</div>` : ''}${stanceBlock}${helmBlock}${note}`
    : `${commands ? `<div class="menu-grid">${commands}</div>` : ''}${orders}${droneBlock}${stanceBlock}${helmBlock}${note}`;
  const defaultTab = own && !game.reimagined ? 'interior' : 'actions';
  const activeTab = view.shipMenuTab === 'interior' || view.shipMenuTab === 'actions' ? view.shipMenuTab : defaultTab;
  const tabs = `<div class="menu-tabs" role="tablist" aria-label="Ship inspector" data-console-key="menu-tabs">`
    + `<button type="button" role="tab" class="secondary tiny" data-menu-tab="actions" aria-selected="${activeTab === 'actions'}">Actions</button>`
    + `<button type="button" role="tab" class="secondary tiny" data-menu-tab="interior" aria-selected="${activeTab === 'interior'}">Interior</button>`
    + `</div>`;
  return `<h3>${escapeJournal(ship.name)}</h3><ul class="menu-info">${lines.map((line) => `<li>${line}</li>`).join('')}</ul>${tabs}`
    + `<div class="menu-tab-panel" data-menu-panel="actions" data-console-key="menu-panel-actions"${activeTab !== 'actions' ? ' hidden' : ''}>${actionsContent}</div>`
    + `<div class="menu-tab-panel" data-menu-panel="interior" data-console-key="menu-panel-interior"${activeTab !== 'interior' ? ' hidden' : ''}>${schematicHtml(game, ship, view)}</div>`;
};

/**
 * Parks a popover beside the hull it grew from, flipping to the other side near a
 * map edge and clamping so it never leaves the map or covers its own ship. The
 * tail keeps pointing at the hull's row once the box has been clamped.
 */
const placeBesideHull = (node, map, ship, win, width = '18.5rem') => {
  const rect = map?.getBoundingClientRect?.();
  if (!rect?.width || !rect?.height) return;
  node.style.maxHeight = `${Math.max(100, rect.height - 8)}px`;
  const visibleWidth = Math.min(rect.width, (globalThis.window?.innerWidth ?? rect.right) - rect.left);
  // Absolute shrink-to-fit width changes when left changes near a clipped
  // narrow map. Fix the preferred width before measuring/clamping its position.
  node.style.width = width;
  node.style.maxWidth = `${Math.max(100, visibleWidth - 8)}px`;
  const at = viewportFromWorld(ship.x, ship.y, win);
  const px = at.vx * rect.width;
  const py = at.vy * rect.height;
  const gap = 16;
  let side = 'right';
  let left = px + gap;
  if (left + node.offsetWidth > visibleWidth - 4) {
    side = 'left';
    left = px - gap - node.offsetWidth;
  }
  left = Math.max(4, Math.min(left, visibleWidth - node.offsetWidth - 4));
  const top = Math.max(4, Math.min(py - node.offsetHeight / 2, rect.height - node.offsetHeight - 4));
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
  node.dataset.side = side;
  node.style.setProperty('--tail-y', `${Math.max(10, Math.min(py - top, node.offsetHeight - 10))}px`);
};

/** Reposition open map popovers during transform-only camera pans/zooms. */
export const repositionMapOverlays = (game, view = {}, win = null) => {
  const map = document.querySelector('#map');
  if (!map) return;
  const windowRect = win ?? mapWindowOf(game, view);
  const menu = document.querySelector('#ship-menu');
  if (menu?.hasAttribute?.('open') && view.contextShipId) {
    const ship = getShip(game, view.contextShipId);
    if (ship) placeBesideHull(menu, map, ship, windowRect);
  }
  const card = document.querySelector('#sensor-card');
  if (card?.hasAttribute?.('open') && view.hoverShipId) {
    const ship = getShip(game, view.hoverShipId);
    if (ship) placeBesideHull(card, map, ship, windowRect, CARD_WIDTH);
  }
};

/** Whether the sensor card may own the field at all: the click menu, a resolution pause, and a war you merely watch all outrank it. */
const cardAllowed = (game, view = {}) => !game.outcome && !isSpectator(game) && !view.battlePaused && !view.playbackLocked && !view.contextShipId;

const CARD_WIDTH = '15rem';

/** The camera window the map is drawing through, recomputed for a card refresh between full renders. */
const mapWindowOf = (game, view = {}) => {
  const rect = document.querySelector('#map')?.getBoundingClientRect?.();
  const grid = game.gridSize ?? GRID_SIZE;
  const isotropic = game.reimagined && rect?.width > 0 && rect?.height > 0;
  return cameraWindow(grid, { ...view.camera, aspect: isotropic ? rect.width / rect.height : undefined });
};

/**
 * The sensor card: what a working scanner resolves about the hull under the
 * pointer, with no `6` and no click. It reads as the scan report always did —
 * internals, arcs, heading, stance, and the captain once the sweep has recorded
 * the hull — and it exists only inside scanner reach, so a gutted scanner, a
 * starved sensors sink, or nebula static still decide how much of the field you
 * can read. A wreck gets the hulk reading and nothing more: it cannot be scanned.
 */
const sensorCardHtml = (game, actor, ship, contact) => {
  const wreck = ship.status === 'destroyed';
  const captain = game.reimagined && game.scanned?.[ship.id] && !isDrone(ship) ? ship.captain : null;
  const arcs = wreck ? null : arcReadout(game, ship);
  const heading = wreck || !game.reimagined || !isActive(ship) || !hasArcs(game, ship) || !Number.isFinite(ship.facing)
    ? null : Math.round(facingOf(game, ship));
  const hostile = ship.faction !== actor.faction;
  // The map already rings a hull that can shoot you; the card says so in words.
  const threatens = !wreck && isActive(ship) && hostile && !isNeutral(ship)
    && ((contact.distance <= weaponRange(game, ship, 'phasers') && systemUnits(ship, 'phasers') > 0)
      || (contact.distance <= RANGES.photons && systemUnits(ship, 'photons') > 0));
  const traitLine = !wreck ? traitBadgeHtml(game, ship) : '';
  const lines = [
    `${factionBadgeHtml(ship.faction)} ${ship.className.toLowerCase()} · ${wreck ? 'destroyed hulk' : ship.status}`,
    ...(traitLine ? [traitLine] : []),
    `Range ${contact.distance.toFixed(1)} of ${Number(contact.range.toFixed(1))} scanner reach`,
    ...(wreck ? [] : [
      `Shields ${ship.shields}${arcs ? ` · arcs ${arcs}` : ''}${heading === null ? '' : ` · heading ${heading}°`}`,
      `Crew ${ship.crew}`,
    ]),
    // Battle scarring (P3). Not gated on the sweep, unlike the captain's name:
    // the decals are painted on every hull the map draws, so the card that
    // explains that hull has to say what they mean. Gating the words behind a
    // scan the picture never waited for would leave the graphic carrying
    // information the text withholds. Escaped because a cause name reaching the
    // projection came off a save, and a save is a boundary.
    ...(!wreck && scarSummary(ship) ? [escapeJournal(scarSummary(ship))] : []),
    ...(captain ? [`Captain ${escapeJournal(captain)}${isAce(ship) ? ` · an ace, ${ship.kills} kills` : ''}`] : []),
    ...(isDrone(ship) ? [`Unmanned fighter drone of the ${escapeJournal(getShip(game, ship.droneOf)?.name ?? 'fleet')}`] : []),
    ...(game.reimagined && !wreck && isActive(ship) && hostile && !isNeutral(ship) ? [`Combat stance: ${stanceOf(game, ship)}`] : []),
    ...(game.reimagined && !wreck && isSensorPingActive(game, ship) ? ['<span class="ping-inline-badge">Active sensor ping</span> — bearing exposed'] : []),
    ...(threatens ? ['<b class="card-threat">This hull can reach you now.</b>'] : []),
    ...(isNeutral(ship) ? ['An unarmed neutral merchant — it will run from warships.'] : []),
    ...(ship.encounter?.type === 'distress' && isActive(ship) && systemUnits(ship, 'engines') === 0
      ? ['Broadcasting distress — engines gone, pleading for a tow.'] : []),
    ...(ship.prize ? [`Prize of war — taken from the ${escapeJournal(ship.prize.from)} at stardate ${ship.prize.turn}.`] : []),
  ];
  const systems = wreck ? '' : `<div class="card-systems">${Object.entries(ship.systems)
    .map(([name, units]) => `<span${units > 0 ? '' : ' class="down"'}>${cap(name)} <b>${units}</b></span>`).join('')}</div>`;
  const foot = wreck
    ? 'A wreck cannot be scanned — the sensors read the hulk only.'
    : `Automatic sensor sweep${game.scanned?.[ship.id] ? ' — this hull is identified.' : ' — rest the pointer to identify it.'}`;
  return `<h3>${escapeJournal(ship.name)}<span class="card-sweep" aria-hidden="true"></span></h3>`
    + `<ul class="card-info">${lines.map((line) => `<li>${line}</li>`).join('')}</ul>${systems}`
    + `<p class="card-foot">${foot}</p>`;
};

const sensorCardCache = new WeakMap();

/**
 * Draws, refreshes, or hides the sensor card for the hull the pointer is resting
 * on. Cheap enough for the real-time frame loop: the markup is cached so an
 * unchanged reading costs one comparison, and `place:false` skips the layout
 * reads so a per-frame refresh never re-flows the card mid-burn.
 */
export const updateSensorCard = (game, view = {}, { place = true, win = null } = {}) => {
  const card = document.querySelector('#sensor-card');
  if (!card) return null;
  const actor = getShip(game, game.playerShipId);
  const ship = view.hoverShipId ? getShip(game, view.hoverShipId) : null;
  const contact = actor && ship && ship.id !== actor.id && cardAllowed(game, view) && targetGeometryKnown(game, ship)
    ? sensorContact(game, ship.id) : null;
  if (!contact) {
    if (sensorCardCache.get(card)) {
      sensorCardCache.delete(card);
      updateConsole(card, '');
    }
    card.removeAttribute?.('open');
    return null;
  }
  const html = sensorCardHtml(game, actor, ship, contact);
  if (sensorCardCache.get(card) !== html) {
    sensorCardCache.set(card, html);
    updateConsole(card, html);
  }
  card.setAttribute?.('open', '');
  if (place) placeBesideHull(card, document.querySelector('#map'), ship, win ?? mapWindowOf(game, view), CARD_WIDTH);
  return ship.id;
};

/**
 * Ships glide from where they were last drawn to where they are now, and leave a
 * fading trail, so the computer phase reads as movement rather than teleporting.
 * The map is rebuilt from an HTML string every render, so the animation is started
 * by hand: park each hull at its remembered position, then step it to the new one.
 */
let moveMemory = { seed: null, positions: new Map(), deltas: new Map() };

const animateMoves = (map, game, win) => {
  if (!map?.querySelectorAll) return;
  const grid = win?.gridSize ?? game.gridSize ?? GRID_SIZE;
  if (moveMemory.seed !== game.seed) moveMemory = { seed: game.seed, positions: new Map(), deltas: new Map() };
  // Round 31: in a real-time war the flight IS the motion — the frame loop
  // positions hulls at live fractional coordinates every rAF. The park-and-
  // glide here would fight it (and a boundary-to-boundary trail line would
  // scribble over the flight), so just keep the memory current and let the
  // sim clock draw.
  if (game.realtime) {
    map.querySelectorAll('.ship[data-ship-id]').forEach((button) => {
      const ship = getShip(game, button.dataset.shipId);
      if (!ship) return;
      const previous = moveMemory.positions.get(ship.id);
      if (previous && (previous.x !== ship.x || previous.y !== ship.y)) {
        moveMemory.deltas.set(ship.id, { turn: game.turn, dx: ship.x - previous.x, dy: ship.y - previous.y });
      }
      moveMemory.positions.set(ship.id, { x: ship.x, y: ship.y });
    });
    return;
  }
  map.querySelectorAll('.ship[data-ship-id]').forEach((button) => {
    const ship = getShip(game, button.dataset.shipId);
    if (!ship) return;
    const previous = moveMemory.positions.get(ship.id);
    moveMemory.positions.set(ship.id, { x: ship.x, y: ship.y });
    if (!previous || (previous.x === ship.x && previous.y === ship.y)) return;
    moveMemory.deltas.set(ship.id, { turn: game.turn, dx: ship.x - previous.x, dy: ship.y - previous.y });
    // Camera-space FX belong to the viewport, not the already transformed
    // world layer (which would apply the projection a second time).
    drawMove(game.reimagined ? map.parentElement ?? map : map, previous, ship, win);
    button.style.left = `${(previous.x / grid) * 100}%`;
    button.style.top = `${(previous.y / grid) * 100}%`;
    // Two frames: the old position has to be committed before the transition target.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      button.style.left = `${(ship.x / grid) * 100}%`;
      button.style.top = `${(ship.y / grid) * 100}%`;
    }));
  });
};

/**
 * Real-time movement (Phase 8, round 30): after a trajectory playback the hull
 * buttons already stand on their boundary positions, flown there frame by frame
 * off the core's sub-ticks. Prime the glide memory with those positions so the
 * next render reads "no move" instead of replaying the stardate as a CSS glide.
 */
export const primeMoveMemory = (game) => {
  if (!game?.ships) return;
  if (moveMemory.seed !== game.seed) moveMemory = { seed: game.seed, positions: new Map(), deltas: new Map() };
  for (const ship of game.ships) moveMemory.positions.set(ship.id, { x: ship.x, y: ship.y });
};

/**
 * Stack declutter (play-test retune 27c, widened in the readability pass):
 * hulls standing within 2 units of each other — a wing riding over its
 * carrier, a prize mid-withdraw, a converged melee — draw as one
 * indistinguishable blob and only the topmost can be clicked. Entries cluster
 * (union-find, deterministic) and fan onto a screen-space ring so each glyph
 * is seen and clicked; presentation only — positions, beams, ranges, and
 * every rule read the true coordinates. The real-time flight playback (Phase
 * 8, round 30) runs the same ring per frame, so hulls crossing in flight stay
 * legible instead of stacking into a blob mid-burn.
 */
export const fanOutOffsets = (entries, { spacing = 36, maxRadius = 160 } = {}) => {
  const parent = new Map(entries.map((entry) => [entry.id, entry.id]));
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    for (let cursor = id; parent.get(cursor) !== root; cursor = parent.get(cursor)) parent.set(cursor, root);
    return root;
  };
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      if (distance(entries[i], entries[j]) < 2) parent.set(find(entries[i].id), find(entries[j].id));
    }
  }
  const groups = new Map();
  for (const entry of entries) {
    const root = find(entry.id);
    const group = groups.get(root);
    if (group) group.push(entry.id);
    else groups.set(root, [entry.id]);
  }
  const offsets = new Map();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Adjacent markers need room for their hull and left-edge identity badge.
    // The chord sets actual screen-space separation, independent of zoom.
    const radius = Math.min(maxRadius, spacing / (2 * Math.sin(Math.PI / group.length)) + 2);
    [...group].sort().forEach((id, index) => {
      const angle = (index * 2 * Math.PI) / group.length;
      offsets.set(id, {
        dx: Math.round(Math.cos(angle) * radius),
        dy: Math.round(Math.sin(angle) * radius),
      });
    });
  }
  return offsets;
};

/** Shared by paint and live/replay flight. Leave a hull-width margin around a
 * centered cluster; very large fleets may still overlap inside this bound. */
export const markerFanOptions = (shipArt, map = document.querySelector('#map')) => ({
  spacing: shipArt === 'sprites' ? 80 : 36,
  maxRadius: Math.max(20, Math.min(160, (map?.clientWidth ?? 416) / 2 - 48, (map?.clientHeight ?? 416) / 2 - 48)),
});

/**
 * The minimap: the whole war zone in miniature, with the hulls the mapper can see and
 * a rectangle for the camera's current window. Dragging it (wired in app.js) re-centers
 * the view; once the field is wider than the screen it is the only whole-war picture,
 * so it stands in for the Backspace report's sense of the battlefield. Hidden in a
 * Classic war, where the whole field already fits on screen.
 */
const renderMinimap = (game, win, isVisible, view = {}) => {
  const minimap = document.querySelector('#minimap');
  const controls = document.querySelector('#camera-controls');
  const show = Boolean(game.reimagined);
  if (controls) controls.hidden = !show;
  if (!minimap) return;
  minimap.hidden = !show;
  if (!show) { minimap.innerHTML = ''; return; }
  const grid = win.gridSize;
  const frac = (value) => (value / grid) * 100;
  // Terrain is known geography, so the minimap draws every feature regardless of
  // mapper reach — the wide field stays navigable by terrain at a glance. The
  // faint-beyond/crisp-within mapper fade applies to the tactical map only.
  const terrain = (game.terrain ?? [])
    .map((feature) => {
      // A held relay wears its holder's faction colors on the minimap too (round 16).
      const holder = feature.type === 'relay' ? game.held?.[feature.id] ?? null : null;
      const radius = effectiveFeatureRadius(game, feature);
      const surged = feature.type === 'ion-storm' && Boolean(game.volatileSpace && game.solarFlare?.active);
      return `<span class="mini-terrain ${feature.type}${holder ? ` ${holder}` : ''}${surged ? ' flare-surged' : ''}" style="--mx:${frac(feature.x)};--my:${frac(feature.y)};--mr:${frac(radius)}" aria-hidden="true"></span>`;
    })
    .join('');
  const miniOffsets = fanOutOffsets(game.ships.filter(isVisible), { spacing: 12, maxRadius: 24 });
  const dots = game.ships
    .filter(isVisible)
    .map((ship) => `<span class="mini-dot ${ship.faction}${ship.id === game.playerShipId ? ' you' : ''} ${ship.status}${ship.id === view.contextShipId ? ' selected' : ''}" data-ship-id="${ship.id}" style="--mx:${frac(ship.x)};--my:${frac(ship.y)};--mdx:${miniOffsets.get(ship.id)?.dx ?? 0}px;--mdy:${miniOffsets.get(ship.id)?.dy ?? 0}px" role="img" aria-label="${escapeJournal(ship.name)}, ${escapeJournal(ship.faction)}, ${ship.status}${isDrone(ship) ? ', unmanned drone' : ''}${ship.id === view.contextShipId ? ', selected' : ''}${ship.id === game.playerShipId ? ', command ship' : ''}">${ship.status === 'destroyed' ? '<span class="mini-wreck" aria-hidden="true">×</span>' : factionBadgeSvg(ship.faction)}</span>`)
    .join('');
  const frame = minimapWindow(win);
  const viewport = `<span class="mini-view" style="--vx:${frac(frame.x)};--vy:${frac(frame.y)};--vw:${frac(frame.width)};--vh:${frac(frame.height)}"></span>`;
  minimap.innerHTML = terrain + dots + viewport;
};

/**
 * The reactor power bar, Reimagined only: one row per sink showing its allocation, a
 * live effectiveness multiplier, and −/+ pips that nudge it. Setting power is a free
 * action, so the bar stays interactive during the player's turn and greys out while
 * a round resolves or the war is spectated. The + pip disables once the reactor budget
 * is fully spent; a nudge past it is refused by the rules rather than stealing from
 * another sink.
 */
const powerBar = (game, actor, view) => {
  if (!game.reimagined || !actor || game.outcome || isSpectator(game) || view.playbackLocked) return '';
  // The budget shown includes any relay-node bonus the Federation holds (round 16).
  const budget = reactorOutput(actor, game);
  const allocation = powerAllocation(game, actor);
  const spent = POWER_SINKS.reduce((sum, sink) => sum + (allocation[sink] ?? 0), 0);
  const surplus = Math.max(0, budget - spent);
  const heldRelays = heldRelaysOf(game, actor.faction).length;
  const canAutoSurplus = autoDistributeFleetSurplus(game, actor.faction) !== game;
  const locked = game.phase !== 'player' || view.battlePaused ? ' disabled' : '';
  const rows = POWER_SINKS.map((sink) => {
    const value = allocation[sink] ?? 0;
    const eff = powerEffect(game, actor, sink);
    return `<div class="power-row">`
      + `<span class="power-label">${cap(sink)}</span>`
      + `<button class="power-step" data-power-sink="${sink}" data-power-delta="-1"${value <= 0 || locked ? ' disabled' : ''} aria-label="Less ${sink} power">&minus;</button>`
      + `<span class="power-value">${value}</span>`
      + `<button class="power-step" data-power-sink="${sink}" data-power-delta="1"${spent >= budget || locked ? ' disabled' : ''} aria-label="More ${sink} power">+</button>`
      + `<span class="power-eff">${eff.toFixed(2)}&times;</span>`
      + `</div>`;
  }).join('');
  const relayTag = heldRelays > 0 ? ` (+${heldRelays * TERRAIN.relayPowerBonus} relay)` : '';
  return `<div class="power-bar">`
    + `<div class="power-head"><span>Reactor power</span><span>${spent} / ${budget}${relayTag}</span></div>`
    + rows
    + `<button type="button" class="secondary tiny power-surplus-btn" data-power-surplus="fleet" title="Auto-distribute unspent reactor and relay surplus across priority sinks for the flagship and configured hulls"${!canAutoSurplus || locked ? ' disabled' : ''}>Auto-distribute relay surplus${surplus > 0 ? ` (+${surplus})` : ''}</button>`
    + `</div>`;
};

/**
 * The combat-stance selector, Reimagined only (round 21 + Stream 4 silent running):
 * four buttons — standard, firing, evasive, silent — with the current one lit.
 * Setting a stance is a free action, so like the power bar it stays live during
 * the player's turn and greys out while a round resolves or the war is spectated.
 */
const stanceBar = (game, actor, view) => {
  if (!game.reimagined || !actor || game.outcome || isSpectator(game) || view.playbackLocked) return '';
  const current = stanceOf(game, actor);
  const locked = game.phase !== 'player' || view.battlePaused ? ' disabled' : '';
  const buttons = STANCES
    .map((stance) => `<button class="stance-btn ${stance}" data-stance="${stance}"${current === stance ? ' aria-pressed="true"' : ''} title="${escapeJournal(STANCE_TIPS[stance] ?? stance)}"${locked}>${cap(stance)}</button>`)
    .join('');
  return `<div class="stance-bar">`
    + `<div class="power-head"><span>Combat stance</span><span class="stance-now ${current}">${current}</span></div>`
    + `<div class="stance-grid">${buttons}</div>`
    + `<p class="menu-sub stance-hint">Silent halves signature; weapons offline &amp; ½ shield regen.</p>`
    + `</div>`;
};

/**
 * The helm control, Reimagined only (round 23): turn the command ship 45° to
 * port or starboard without spending the stardate — how a hull holding a gun
 * line keeps its reinforced fore arc on the fight. The heading readout doubles
 * as the arc key: F/S/A/P around the bow. Inert on a drone's conn (no heading)
 * and outside a Reimagined war.
 */
const helmBar = (game, actor, view) => {
  if (!game.reimagined || !actor || game.outcome || isSpectator(game) || view.playbackLocked || !hasArcs(game, actor)) return '';
  const locked = game.phase !== 'player' || view.battlePaused ? ' disabled' : '';
  const heading = Math.round(facingOf(game, actor));
  const focus = arcFocusOf(game, actor);
  const turnLeft = turnBudgetRemaining(game, actor);
  const rate = turnRateOf(game, actor);
  const turnLocked = locked || turnLeft === 0 ? ' disabled' : '';
  const turnButtons = [['-45', '↺ 45°'], ['45', '↻ 45°']]
    .map(([delta, label]) => `<button class="stance-btn" data-facing-turn="${delta}"${turnLocked}>${label}</button>`)
    .join('');
  const focusButtons = [[null, 'Auto'], ...ARCS.map((arc) => [arc, ARC_LABELS[arc]])]
    .map(([arc, label]) => `<button class="stance-btn arc-btn" data-arc-focus="${arc ?? ''}"${focus === arc ? ' aria-pressed="true"' : ''}${locked}>${label}</button>`)
    .join('');
  return `<div class="stance-bar helm-bar">`
    + `<div class="power-head"><span>Helm</span><span class="heading-now">heading ${heading}°</span></div>`
    + `<p class="menu-sub">Turn arc left: ${turnLeft}° (${rate}°/stardate budget)</p>`
    + `<div class="stance-grid helm-grid">${turnButtons}</div>`
    + `<div class="power-head"><span>Shield focus</span><span class="heading-now">${focus ? ARC_LABELS[focus] : 'auto (weakest)'}</span></div>`
    + `<div class="stance-grid arc-grid">${focusButtons}</div>`
    + `</div>`;
};

/** One legend entry: a color chip (optionally carrying a glyph) and its label. */
const legendEntry = (swatch, label, content = '') => `<span class="legend-entry"><span class="legend-swatch ${swatch}" aria-hidden="true">${content}</span>${label}</span>`;

/**
 * The map legend (play-test balance pass): a full color key for everything the
 * tactical display draws, filtered by war mode — alliance colors, range rings,
 * threats, and wrecks always; orders, aces, dockyards, terrain, and prizes in
 * Reimagined. The
 * living battlefield used to be unreadable without memorizing the guide; now
 * every color on the map appears here, and the chips mirror the real thing
 * (rings dashed, pips glowing, terrain translucent).
 */
const renderMapLegend = (game, shipArt) => {
  const legend = document.querySelector('#map-legend');
  if (!legend) return;
  const cacheKey = `${Boolean(game.reimagined)}:${shipArt ?? ''}`;
  if (legendCache.get(legend) === cacheKey && legend.innerHTML) return;
  legendCache.set(legend, cacheKey);
  // Under sprite art the legend chips mirror what the field actually draws:
  // the wreck, drone, and merchant icons become their sprites, and the bow
  // cue reads as the hull's facing rather than the needle spoke.
  const spritesOn = shipArt === 'sprites';
  const legendImg = (src) => `<img src="${src}" alt="">`;
  const factions = ['Federation', 'Axis', 'Bloc', 'Cabal', ...(game.reimagined ? ['Neutral'] : [])].map((name) => factionBadgeHtml(name)).join('');
  const entries = [
    legendEntry('ring-phasers', 'phaser ring'),
    legendEntry('ring-photons', 'photon ring'),
    legendEntry('ring-engines', 'engine ring'),
    legendEntry('threat', 'can reach you'),
    legendEntry('pip-tractor', 'tractor-held'),
    legendEntry('lock-tractor', 'tractor beam'),
    legendEntry('wreck', 'wreck', spritesOn ? legendImg('assets/sprites/neutral/wreck.png') : '+'),
    legendEntry('state-vacant', 'vacant', 'V'),
    legendEntry('state-surrendered', 'surrendered', 'S'),
    legendEntry('state-selected', 'selected'),
    ...(game.reimagined ? [
      legendEntry('pip-order', 'under orders'),
      legendEntry('star-ace', 'scanned ace', '★'),
      legendEntry('ring-dock', 'dockyard'),
      legendEntry('terrain-nebula', 'nebula'),
      legendEntry('terrain-asteroids', 'asteroids'),
      legendEntry('terrain-ion', 'ion storm'),
      legendEntry('terrain-relay', 'relay node'),
      legendEntry('pip-prize', 'prize of war'),
      legendEntry('drone-glyph', 'fighter drone', spritesOn ? legendImg('assets/sprites/federation/drone.png') : 'D'),
      legendEntry('stance-firing', 'firing stance'),
      legendEntry('stance-evasive', 'evasive stance'),
      legendEntry('stance-silent', 'silent running'),
      legendEntry('heading-glyph', spritesOn ? 'heading (hull faces its bow)' : 'heading (bow)', spritesOn ? '➤' : '▲'),
      legendEntry('neutral-glyph', 'neutral merchant', spritesOn ? legendImg('assets/sprites/neutral/merchant.png') : 'M'),
      legendEntry('pip-distress', 'distress call'),
    ] : []),
  ].join('');
  legend.innerHTML = factions + entries + '<span class="legend-note" id="legend-note"></span><label class="legend-scanlines"><input type="checkbox" id="scanlines-toggle" checked> Scanlines</label><button type="button" class="secondary tiny legend-close-btn" data-legend-close title="Close legend">Close</button>';
  // Set through the element rather than into the markup so the note stays a live
  // node (and the screen-reader/legend tests read it the same way as before).
  document.querySelector('#legend-note').textContent = game.reimagined
    ? 'click a ship for its commands · click empty space to maneuver · right/middle/Space-drag to pan · terrain fades beyond mapper reach · hotkeys: [ ] panels, Z focus, ?/K legend, N/Shift+N contacts, E threat, H flagship'
    : 'click a ship for its commands · click empty space to maneuver · hotkeys: [ ] panels, M report, Z focus, ?/K legend, N contacts, E threat, H flagship';
};

const hullClassSlug = (className) => String(className ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'hull';

const terrainTransformVars = (feature) => {
  let hash = 2166136261;
  const key = String(feature.id ?? `${feature.type}:${feature.x}:${feature.y}`);
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const rot = hash % 360;
  const flip = ((hash >>> 9) & 1) ? -1 : 1;
  return `;--terrain-rot:${rot}deg;--terrain-flip:${flip}`;
};

const worldGridHtml = (grid) => {
  const step = grid >= 200 ? 40 : 25;
  const lines = [];
  for (let coord = step; coord < grid; coord += step) {
    const p = ((coord / grid) * 100).toFixed(4);
    lines.push(`<line x1="${p}" y1="0" x2="${p}" y2="100"></line>`);
    lines.push(`<line x1="0" y1="${p}" x2="100" y2="${p}"></line>`);
  }
  // Subtle cross-ticks at major sector intersections.
  for (let x = step; x < grid; x += step) {
    for (let y = step; y < grid; y += step) {
      const px = (x / grid) * 100;
      const py = (y / grid) * 100;
      lines.push(`<line class="world-grid-tick" x1="${(px - 0.6).toFixed(3)}" y1="${py.toFixed(3)}" x2="${(px + 0.6).toFixed(3)}" y2="${py.toFixed(3)}"></line>`);
      lines.push(`<line class="world-grid-tick" x1="${px.toFixed(3)}" y1="${(py - 0.6).toFixed(3)}" x2="${px.toFixed(3)}" y2="${(py + 0.6).toFixed(3)}"></line>`);
    }
  }
  return `<svg class="world-grid" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${lines.join('')}</svg>`;
};

const stardateLabel = (game) => (game?.realtime ? (simTimeOf(game) + 1).toFixed(1) : String(game?.turn ?? 1));

export const renderGame = (game, view = {}) => {
  const suppressPriorities = Boolean(game.operation || game.practice);
  const priorities = document.querySelector('#command-priorities');
  if (priorities) {
    priorities.hidden = !game.reimagined || suppressPriorities;
    updateConsole(priorities, suppressPriorities ? '' : commandPrioritiesMarkup(commandPriorities(game)));
  }
  const toggleObjective = document.querySelector('#toggle-objective');
  if (toggleObjective) toggleObjective.hidden = !game.reimagined || suppressPriorities;
  const extracted = game.operation?.extracted.find((ship) => ship.id === game.playerShipId);
  const actor = getShip(game, game.playerShipId) ?? (extracted ? { ...extracted, status: 'extracted' } : undefined);
  const map = document.querySelector('#map-field');
  const consoleRoot = document.querySelector('#console');
  const report = document.querySelector('#report');
  const log = document.querySelector('#log');

  document.querySelector('#seed-readout').textContent = `SEED ${game.seed}`;
  document.querySelector('#turn-readout').textContent = `Stardate ${stardateLabel(game)}`;
  // Hull coordinates and ranges are absolute map units; the field is drawn as a
  // percentage of `game.gridSize`, which is wider in a Reimagined war.
  const grid = game.gridSize ?? GRID_SIZE;
  const pct = (value) => (value / grid) * 100;
  // A Reimagined field is wider than the screen, so the map is a camera window into
  // it. A classic war's window is the whole field at zoom 1, which projects exactly
  // as it did before the camera existed.
  const mapOuter = document.querySelector('#map');
  mapOuter?.classList?.toggle?.('reimagined-map', Boolean(game.reimagined));
  const rect = mapOuter?.getBoundingClientRect?.();
  const isotropic = game.reimagined && rect?.width > 0 && rect?.height > 0;
  const win = cameraWindow(grid, { ...view.camera, aspect: isotropic ? rect.width / rect.height : undefined });
  const terrainToggle = document.querySelector('#terrain-toggle');
  if (terrainToggle) terrainToggle.hidden = !game.reimagined;
  const boundaryToggle = document.querySelector('#boundaries-toggle');
  if (boundaryToggle) boundaryToggle.hidden = !game.reimagined;
  const scale = document.querySelector('#distance-scale');
  if (scale) {
    scale.hidden = !game.reimagined;
    const bar = distanceScale(win);
    scale.textContent = `${bar.units} units`;
    scale.style?.setProperty('width', `${bar.percent}%`);
  }
  const modeBase = game.operation ? 'REIMAGINED OPERATION' : game.reimagined
    ? (scenarioFor(game).id === 'annihilation' ? 'REIMAGINED WAR' : `REIMAGINED · ${scenarioFor(game).title.toUpperCase()}`)
    : '';
  document.querySelector('#mode-readout').textContent = modeBase && game.volatileSpace ? `${modeBase} · VOLATILE` : modeBase;
  const flareBanner = document.querySelector('#solar-flare-banner');
  if (flareBanner) {
    const flare = game.volatileSpace && !game.outcome ? game.solarFlare : null;
    const showFlare = Boolean(flare && flare.phase !== 'calm');
    flareBanner.hidden = !showFlare;
    flareBanner.classList?.toggle?.('flare-active', Boolean(flare?.active));
    flareBanner.classList?.toggle?.('flare-warning', Boolean(flare && flare.phase === 'warning'));
    flareBanner.textContent = !showFlare
      ? ''
      : flare.active
        ? `SOLAR FLARE ACTIVE · Shield regen paused · Ion storms +${flare.stormExpand ?? 4}u`
        : `SOLAR FLARE IN ${flare.turnsUntil} SD (SD ${flare.nextTurn}) · Shield regen will pause · Ion storms +4u`;
  }
  renderMapLegend(game, view.shipArt);
  const coords = document.querySelector('#map-coords');
  if (coords) {
    coords.hidden = Boolean(game.reimagined);
    if (!game.reimagined && !coords.innerHTML) {
      const ticks = [0, 25, 50, 75, 100];
      coords.innerHTML = ticks.map((v) => `<span class="coord-tick x" style="--p:${v}%">${v}</span>`).join('')
        + ticks.slice(1).map((v) => `<span class="coord-tick y" style="--p:${v}%">${v}</span>`).join('');
    }
  }

  const actorActive = Boolean(actor) && actor.status === 'active';
  const mapperRange = actorActive ? sensorRange(game, actor, 'mapper') : Infinity;
  // Fog of war, plus the nebula rule (15b): a hull inside a nebula is unseen from
  // outside beyond the short reveal range, however wide the mapper reaches.
  const isVisible = (ship) => !actorActive || ship.id === actor.id
    || (distance(ship, actor) <= mapperRange && !nebulaHides(game, actor, ship));
  // Tractor-lock readout (play-test fix, 2026-09-25): a held hull always knows
  // it — the beam is physical — but WHO holds it is sensor intel: named when the
  // holder is inside mapper reach and not nebula-hidden, else "an unseen hull".
  // This is what makes an invisible lock from a nebula camp read as a situation
  // instead of a maneuver refusal with no cause.
  const heldBy = actorActive && isTractorHeld(game, actor) ? getShip(game, actor.tractorBy) : null;
  const heldByName = heldBy ? (isVisible(heldBy) ? heldBy.name : 'an unseen hull') : null;
  document.querySelector('#mapper-readout').textContent = actorActive
    ? (Number.isFinite(mapperRange) && mapperRange > 0 ? `Mapper ${mapperRange}` : 'Mapper blacked out')
    : '';

  const threats = new Set();
  if (actorActive) {
    for (const ship of game.ships) {
      if (ship.status !== 'active' || ship.faction === actor.faction) continue;
      const range = distance(ship, actor);
      if ((range <= weaponRange(game, ship, 'phasers') && ship.systems.phasers > 0) || (range <= RANGES.photons && ship.systems.photons > 0)) threats.add(ship.id);
    }
  }

  const rings = [];
  if (actorActive) {
    if (actor.systems.phasers > 0) rings.push({ r: weaponRange(game, actor, 'phasers'), kind: 'phasers', x: actor.x, y: actor.y });
    if (actor.systems.photons > 0) rings.push({ r: RANGES.photons, kind: 'photons', x: actor.x, y: actor.y });
    const engineReach = movementCapacity(game, actor);
    if (engineReach > 0) rings.push({ r: engineReach, kind: 'engines', x: actor.x, y: actor.y });
  }
  // In a Reimagined war the dockyard at Xanadu repairs anything inside its ring.
  const xanadu = getShip(game, 'xanadu');
  if (game.reimagined && xanadu?.status === 'active' && xanadu.faction === actor?.faction) {
    rings.push({ r: DOCKING.range, kind: 'dock', x: xanadu.x, y: xanadu.y });
  }
  const ringHtml = rings.map(({ r, kind, x, y }) => `<div class="range-ring ${kind}" style="--x:${pct(x)};--y:${pct(y)};--d:${pct(2 * r)}%" aria-hidden="true"></div>`).join('');

  // Terrain (Reimagined only) draws on the world layer beneath ships and range
  // rings, as translucent faction-neutral blobs that pan and zoom with the camera.
  // It is known geography: a feature the mapper can reach at all renders crisp;
  // beyond mapper range it fades to TERRAIN.faintOpacity — you can always route by
  // the field's shape, but the mapper and the sensors sink sharpen the picture.
  const terrainHtml = (game.terrain ?? []).map((feature, index) => {
    const radius = effectiveFeatureRadius(game, feature);
    const surged = feature.type === 'ion-storm' && Boolean(game.volatileSpace && game.solarFlare?.active);
    const crisp = !actorActive || distance(actor, feature) <= mapperRange + radius;
    const label = feature.type.replace('-', ' ');
    // A held relay node wears its holder's colors as a ring (round 16); ownership
    // is public knowledge — every alliance can see who holds the objectives.
    const holder = feature.type === 'relay' ? game.held?.[feature.id] ?? null : null;
    const title = holder ? `${label} — held by the ${holder}` : surged ? `${label} — Solar Flare surge (+${game.solarFlare.stormExpand ?? 4}u)` : label;
    const variety = feature.type === 'relay' ? '' : terrainTransformVars(feature);
    return `<div class="terrain ${feature.type}${holder ? ` ${holder}` : ''}${surged ? ' flare-surged' : ''}" style="--x:${pct(feature.x)};--y:${pct(feature.y)};--d:${pct(2 * radius)}%;--o:${crisp ? 1 : TERRAIN.faintOpacity};--edge:${view.terrainBoundaries !== false ? 0.8 : 0.3}${variety}" title="${escapeJournal(title)}" aria-hidden="true" data-terrain-id="${escapeJournal(feature.id ?? index)}">${terrainMaterial(feature, win, game.reimagined && view.terrainArt !== 'simple')}${stormCore(feature)}</div>`;
  }).join('');

  // Stack declutter (play-test retune 27c, widened in the readability pass):
  // hulls ending a stardate on top of each other — a wing riding over its
  // carrier, a prize mid-withdraw, a converged melee standing 1 unit apart —
  // drew as one indistinguishable blob and only the topmost could be clicked.
  // `fanOutOffsets` clusters hulls within 2 units (union-find, deterministic)
  // and fans them onto a screen-space ring so each glyph is seen and clicked;
  // presentation only — positions, beams, ranges, and every rule read the true
  // coordinates. The real-time flight playback reuses it per frame.
  const visibleContacts = game.ships.filter(isVisible);
  const stackOffsets = fanOutOffsets(visibleContacts, markerFanOptions(view.shipArt));
  const compact = compactContactIds(visibleContacts, win, rect, {
    mode: game.reimagined ? view.contactMode ?? 'adaptive' : 'full',
    offsets: stackOffsets, previous: previousCompactContacts(map),
    preserveIds: game.playerShipId ? new Set([game.playerShipId]) : null,
  });
  const contactControls = document.querySelector('#contact-controls');
  if (contactControls) contactControls.hidden = !game.reimagined;
  const contactMode = document.querySelector('#contact-mode');
  if (contactMode) contactMode.value = view.contactMode ?? 'adaptive';
  const picker = document.querySelector('#contact-picker');
  if (picker) {
    const options = '<option value="">Select visible ship…</option>' + visibleContacts
      .filter((ship) => ship.status !== 'destroyed')
      .sort((a, b) => a.faction.localeCompare(b.faction) || a.name.localeCompare(b.name))
      .map((ship) => `<option value="${escapeJournal(ship.id)}">${escapeJournal(ship.name)} · ${escapeJournal(factionText(ship.faction))} · ${escapeJournal(ship.status)}${ship.id === game.playerShipId ? ' · command' : ''}</option>`).join('');
    // Do not replace an unchanged native select during live redraws.
    if (picker.innerHTML !== options) picker.innerHTML = options;
    picker.value = visibleContacts.some((ship) => ship.id === view.contextShipId && ship.status !== 'destroyed') ? view.contextShipId : '';
    picker.disabled = Boolean(view.battlePaused || view.playbackLocked || game.outcome || isSpectator(game));
  }
  const focusedShipId = document.activeElement?.matches?.('.ship[data-ship-id]') ? document.activeElement.dataset.shipId : null;
  const stackStyle = (ship) => {
    const offset = stackOffsets.get(ship.id);
    return offset ? `;--dx:${offset.dx}px;--dy:${offset.dy}px` : '';
  };

  // A hull your scanner resolves trades its native tooltip for the sensor card:
  // the browser's own bubble lands a second later on top of a readout that says
  // strictly more, so only contacts the card cannot cover keep their title.
  const cardReplacesTip = (ship) => cardAllowed(game, view) && ship.id !== game.playerShipId
    && Boolean(sensorContact(game, ship.id));

  const shipHtml = game.ships.filter(isVisible).map((ship) => {
    if (ship.status === 'destroyed') {
      // Round 34: under sprite art the wreck is the commissioned hulk, snapped
      // spine and all, desaturated by CSS; letters and classic keep the '+'.
      const wreckMark = view.shipArt === 'sprites'
        ? '<img class="wreck-sprite" src="assets/sprites/neutral/wreck.png" alt="" aria-hidden="true">'
        : '+';
      // P3b: the debris field the hulk lies in, for the rest of the engagement.
      // Drawn as part of the wreck element so it has no lifetime of its own.
      const debris = view.shipArt === 'sprites' ? debrisBackground(ship) : '';
      const debrisHtml = debris ? `<span class="debris" aria-hidden="true" style="background-image:${debris}"></span>` : '';
      return `<span class="wreck ${ship.faction}${compact.has(ship.id) ? ' compact-contact' : ''}" data-ship-id="${ship.id}" style="--x:${pct(ship.x)};--y:${pct(ship.y)}${stackStyle(ship)}"${cardReplacesTip(ship) ? '' : ` title="${escapeJournal(ship.name)}: destroyed · ${factionText(ship.faction)}"`} role="img" aria-label="${escapeJournal(ship.name)}, ${escapeJournal(ship.faction)}, destroyed wreck" data-base-x="${ship.x}" data-base-y="${ship.y}">${wreckMark}${debrisHtml}${game.reimagined && view.shipArt === 'sprites' ? '<span class="contact-glyph" aria-hidden="true">+</span>' : ''}<span class="stack-tether" aria-hidden="true"></span>${factionBadgeHtml(ship.faction, { label: false })}</span>`;
    }
    const threat = threats.has(ship.id) ? ' threat' : '';
    const standing = orderFor(game, ship.id) ?? pendingOrderFor(game, ship.id);
    const duty = standing && standing.type !== 'focus' ? describeOrder(game, standing) : null;
    // A captain's name is intelligence: scanning reveals it, which is how you work
    // out which hull has sworn to hunt you. Unmanned drones never carry a captain.
    const captain = game.reimagined && game.scanned?.[ship.id] && !isDrone(ship) ? ship.captain : null;
    const ace = captain && isAce(ship) ? ' ace' : '';
    // A hull taken as a prize wears a gold pip (round 17), opposite the white
    // under-orders pip; the capture was narrated, so this is public knowledge.
    const prize = ship.prize ? ' prize' : '';
    // A drone wears 'D' rather than its name's initial (round 20): the wing is
    // named after its carrier ("Lexington D1"), and the carrier's own glyph must
    // stay unique to itself.
    const glyph = isDrone(ship) ? 'D' : ship.name[0];
    const drone = isDrone(ship) ? ' drone' : '';
    const droneNote = isDrone(ship) ? ' — unmanned drone' : '';
    // Round 33: ships of the line wear Matt's pixel-art sprites in the modern
    // view when the art setting says so; drones, merchants, and the starbase
    // keep their letters until round 34 decides their treatments. The sprite
    // replaces the disc+letter only — every marker below still stacks on the
    // button. Classic never asks for sprites (app.js passes 'letters').
    const spriteSlug = SPRITE_SLUGS.get(ship.className);
    const spriteFaction = ship.className === 'Merchant' ? 'Neutral' : ship.faction;
    const droneWaitsForArt = ship.className === 'Drone' && !DRONE_SPRITE_FACTIONS.has(spriteFaction);
    const useSprite = view.shipArt === 'sprites' && Boolean(spriteSlug) && !droneWaitsForArt;
    // A non-standard combat stance wears a marker (round 21): a firing hull glows
    // hot, an evasive hull runs cold. It changes how your volleys land, so like the
    // threat ring it is public combat intel, not hidden state.
    const stance = game.reimagined && isActive(ship) ? stanceOf(game, ship) : 'standard';
    const stanceClass = stance === 'standard' ? '' : ` stance-${stance}`;
    const stanceNote = stance === 'standard' ? '' : ` — ${stance} stance`;
    // Directional shields (round 23): a hull that fights with arcs wears a heading
    // needle pointing where its bow faces, so which arc an exchange would strike
    // is readable off the map. Public combat intel, like the threat outline.
    const heading = game.reimagined && isActive(ship) && hasArcs(game, ship) ? Math.round(facingOf(game, ship)) : null;
    // Artwork carries heading through --rot; keep a CSS-hidden needle in the
    // same node so live density changes can reveal it without replacing focus.
    const headingHtml = heading === null ? '' : `<span class="heading-glyph" style="--heading:${heading}deg" aria-hidden="true"></span>`;
    const rotStyle = heading === null || !useSprite ? '' : `;--rot:${heading}deg`;
    const headingNote = heading === null ? '' : ` — heading ${heading}°`;
    // Battle scarring (P3): the frame's own record of every volley that reached
    // it, painted as decals over the art. ONE overlay span per hull carrying all
    // of its marks as stacked background layers, not one node per mark — a hull
    // raked across four arcs by three weapons still costs the field a single
    // element, and the layer is masked to the sprite's own alpha so a burn never
    // floats off the silhouette into space. Only under sprite art: letters and
    // classic have no hull to paint on, and the words below carry it either way.
    const spriteSrc = useSprite ? `assets/sprites/${spriteFaction.toLowerCase()}/${spriteSlug}.png` : null;
    const scarring = spriteSrc ? scarBackground(ship) : '';
    const scarHtml = scarring ? `<span class="scarring" aria-hidden="true" style="--hull-art:url(${spriteSrc});background-image:${scarring}"></span>` : '';
    // At gameplay scale a 48px sprite cannot show individual burns, so a hull
    // whose frame has taken enough to matter also wears a whole-hull dulling —
    // the thing a player can actually see across a fleet at a glance. Keyed off
    // the marks' total weight, never off current condition.
    const wearClass = scarWearClass(ship);
    // Public, like the stance and the heading: the decals are drawn on every hull
    // you can see, so the accessible name has to say it too or the picture would
    // be carrying information the words never mention.
    const scarText = scarNote(ship);
    // A hull broadcasting distress (round 24) wears a marker: the call is public,
    // and the rescue is the point.
    const distress = ship.encounter?.type === 'distress' && isActive(ship) && systemUnits(ship, 'engines') === 0;
    const distressClass = distress ? ' distress' : '';
    const distressNote = distress ? ' — broadcasting distress' : '';
    // A held hull wears a cyan pip (play-test fix, 2026-09-25): the lock is the
    // victim's own sensation, so the pip never leaks where the holder is.
    const held = isTractorHeld(game, ship);
    const heldClass = held ? ' held' : '';
    const heldNote = held ? ' — held by a tractor beam' : '';
    const pinging = game.reimagined && isSensorPingActive(game, ship);
    const pingClass = pinging ? ' ping-active' : '';
    const pingNote = pinging ? ' — active sensor ping' : '';
    const selected = ship.id === view.contextShipId;
    const command = ship.id === game.playerShipId;
    const hullSlug = hullClassSlug(ship.className);
    const statusMark = ['vacant', 'surrendered'].includes(ship.status) ? `<span class="ship-state" aria-hidden="true">${ship.status === 'vacant' ? 'V' : 'S'}</span>` : '';
    return `<button class="ship ${ship.faction} ${ship.status}${threat}${duty ? ' has-order' : ''}${ace}${prize}${drone}${stanceClass}${distressClass}${heldClass}${pingClass}${wearClass}${useSprite ? ' has-sprite' : ''}${selected ? ' selected' : ''}${command ? ' command-ship' : ''}${compact.has(ship.id) ? ' compact-contact' : ''}" style="--x:${pct(ship.x)};--y:${pct(ship.y)}${stackStyle(ship)}${rotStyle}" data-ship-id="${ship.id}"${cardReplacesTip(ship) ? '' : ` title="${escapeJournal(ship.name)}: ${ship.status} · ${factionText(ship.faction)}${droneNote}${captain ? ` — Captain ${escapeJournal(captain)}` : ''}${duty ? ` — ${escapeJournal(duty)}` : ''}${ship.prize ? ' — prize of war' : ''}${stanceNote}${headingNote}${scarText}${distressNote}${heldNote}${pingNote}"`} aria-label="${escapeJournal(ship.name)}, ${escapeJournal(ship.faction)}, ${ship.status}${isDrone(ship) ? ', unmanned drone' : ''}${selected ? ', selected' : ''}${command ? ', command ship' : ''}${captain ? `, Captain ${escapeJournal(captain)}` : ''}${duty ? `, orders ${escapeJournal(duty)}` : ''}${ship.prize ? ', prize of war' : ''}${stanceNote}${headingNote}${scarText}${distressNote}${heldNote}${pingNote}" data-base-x="${ship.x}" data-base-y="${ship.y}" data-hull-class="${hullSlug}"${view.battlePaused || view.playbackLocked ? ' disabled' : ''}>${headingHtml}${spriteSrc ? `<img class="sprite" src="${spriteSrc}" alt="" aria-hidden="true" draggable="false">` : `<span class="glyph">${escapeJournal(glyph)}</span>`}${scarHtml}${game.reimagined && useSprite ? `<span class="contact-glyph" aria-hidden="true">${escapeJournal(glyph)}</span>` : ''}<span class="stack-tether" aria-hidden="true"></span>${factionBadgeHtml(ship.faction, { label: false })}${statusMark}${game.reimagined && threat ? '<span class="contact-threat" aria-hidden="true"></span>' : ''}${ship.prize ? '<span class="prize-pip" aria-hidden="true"></span>' : ''}${distress ? '<span class="distress-pip" aria-hidden="true"></span>' : ''}${held ? '<span class="tractor-pip" aria-hidden="true"></span>' : ''}</button>`;
  }).join('');
  // Tractor lock lines (Matt's call, 2026-09-25): the beam is physical. A held
  // hull you can see draws its lock back to the source even when a nebula hides
  // the hull casting it — position, not identity: the console still says "an
  // unseen hull" until sensors name the caster, and the hidden hull's glyph
  // stays undrawn. Under the ship layer so glyphs sit on the beam's ends.
  const lockLines = [];
  for (const ship of game.ships) {
    if (!ship.tractorBy || !isVisible(ship)) continue;
    const holder = getShip(game, ship.tractorBy);
    if (!holder || holder.status !== 'active') continue;
    lockLines.push(`<line class="tractor-lock" vector-effect="non-scaling-stroke" x1="${pct(holder.x)}" y1="${pct(holder.y)}" x2="${pct(ship.x)}" y2="${pct(ship.y)}"></line>`);
  }
  const lockHtml = lockLines.length
    ? `<svg class="lock-layer" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${lockLines.join('')}</svg>`
    : '';
  // Warheads in flight (round 32): ballistic photon and spread runs draw as hot
  // dots on the field — the state is the timeline, and the frame loop rides them
  // between renders, so a salvo is something you can see coming and burn out of.
  const warheadHtml = (game.ordnance ?? []).map((warhead) => `<span class="warhead ${warhead.kind}" data-ordnance-id="${warhead.id}" data-base-x="${warhead.x}" data-base-y="${warhead.y}" style="--x:${pct(warhead.x)};--y:${pct(warhead.y)}" aria-hidden="true"></span>`).join('');
  const gridHtml = game.reimagined ? worldGridHtml(grid) : '';
  map.innerHTML = gridHtml + terrainHtml + ringHtml + lockHtml + shipHtml + warheadHtml;
  // Slide and scale the world layer so the camera window fills the viewport. The
  // test stub has no `style`, so guard it; the projection is identity at zoom 1.
  if (map.style) {
    // A square base layer gives every world unit the same pixel size. Classic
    // keeps its established rectangular percentage layer and glyph projection.
    map.style.width = isotropic ? `${Math.min(rect.width, rect.height)}px` : '100%';
    map.style.height = isotropic ? `${Math.min(rect.width, rect.height)}px` : '100%';
    map.style.transform = fieldTransform(win);
    // Counter-scale for hull glyphs (Matt's play-test idea, 2026-09-25): the
    // world layer scales by the zoom, so without this a ship's disc and letter
    // grow with it and a zoomed-in melee still reads as blobs. Exposing 1/zoom
    // lets the glyphs hold a steady SCREEN size while their positions spread —
    // zooming in separates hulls instead of enlarging them. Identity at zoom 1,
    // so a classic war draws exactly as before.
    map.style.setProperty('--invzoom', String(1 / (win.zoom || 1)));
  }
  animateMoves(map, game, win);
  renderMinimap(game, win, isVisible, view);

  // The context menu lives over the map field, beside the hull it grew from. It is
  // gone whenever that hull is gone, hidden by fog, or the war is not taking orders.
  const contextShip = view.contextShipId ? getShip(game, view.contextShipId) : null;
  const menuShip = contextShip && contextShip.status !== 'destroyed' && isVisible(contextShip)
    && !game.outcome && !isSpectator(game) && !view.battlePaused && !view.playbackLocked
    ? contextShip
    : null;
  const menu = document.querySelector('#ship-menu');
  if (menu) {
    const wasOpen = menu.hasAttribute?.('open');
    updateConsole(menu, menuShip ? shipMenu(game, actor, menuShip, view) : '');
    if (menuShip) {
      menu.setAttribute?.('open', '');
      placeBesideHull(menu, document.querySelector('#map'), menuShip, win);
      if (!wasOpen) {
        (menu.querySelector?.('.menu-tab-panel:not([hidden]) button:not(:disabled)') ?? menu.querySelector?.('button:not(:disabled)'))?.focus?.({ preventScroll: true });
        menu.scrollTop = 0;
      }
    } else {
      menu.removeAttribute?.('open');
    }
  }

  // The sensor card rides the same field and yields to the menu that outranks it.
  updateSensorCard(game, view, { win });

  if (focusedShipId && !menuShip) {
    [...(map.querySelectorAll?.('.ship[data-ship-id]') ?? [])].find((el) => el.dataset.shipId === focusedShipId)?.focus?.({ preventScroll: true });
  }
  const condition = alertLevel(actor);
  const towPair = maintainedTowPair(game);
  const availableCommands = commandList(game, actor);
  const acted = !game.realtime ? (game.playerActed ?? {}) : {};
  const primary = new Set(['move', 'shields', 'phasers', 'photons', 'spread', 'ion', 'disengage', 'pass', 'autopilot']);
  const consoleQueueable = new Set(['shields', 'launch']);
  const button = ([type, label, key]) => {
    const moveSpent = Boolean(acted.move && ['move', 'disengage'].includes(type));
    const volleySpent = Boolean(acted.volley && ['phasers', 'photons', 'spread', 'ion'].includes(type));
    const slotSpent = moveSpent || volleySpent;
    const immobileRefusal = ['move', 'disengage', 'hyperspace'].includes(type) && isImmovable(actor);
    const cd = game.realtime ? realtimeCooldownFor(game, type) : null;
    const rtCycling = Boolean(cd?.cycles && cd.readyAt > simTimeOf(game));
    const result = targetedCommands.has(type) || (towPair && ['autopilot', 'hyperspace', 'disengage'].includes(type)) ? actionAvailability(game, { type }) : null;
    const reason = view.battlePaused
      ? 'Resolving orders — command unavailable.'
      : (isSpectator(game) || view.playbackLocked)
        ? ''
        : moveSpent
          ? 'Maneuver spent — fire a volley or pass to end this stardate.'
          : volleySpent
            ? 'Volley spent this stardate.'
            : immobileRefusal
              ? `${actor.name} is an immobile starbase.`
              : result && !result.available && !result.requiresTarget
                ? (result.reasonCode === 'tow-attached' ? 'Release tow first.' : result.reason)
                : !result && rtCycling
                  ? `${actor?.name ?? 'Your ship'} is still cycling — ready again at stardate ${Math.floor(cd.readyAt) + 1}.`
                  : '';
    const disabled = game.phase !== 'player' || game.outcome || isSpectator(game) || view.battlePaused || view.playbackLocked || slotSpent || Boolean(reason);
    const id = `command-${type}-reason`;
    const described = Boolean(result || immobileRefusal || slotSpent || (game.realtime && cd?.cycles));
    const displayLabel = game.realtime && type === 'pass'
      ? 'Hold position'
      : game.realtime && type === 'autopilot'
        ? 'Automatic conn'
        : slotSpent
          ? `${label} — spent`
          : label;
    const canQueueHere = Boolean(
      game.realtime
      && consoleQueueable.has(type)
      && !game.outcome
      && !isSpectator(game)
      && !view.battlePaused
      && !view.playbackLocked
      && !view.replayMode
      && rtCycling,
    );
    const queueBtn = canQueueHere
      ? `<button type="button" class="secondary tiny queue-inline-btn" data-queue-command="${type}" title="Queue ${escapeJournal(label)} as follow-up order">Queue</button>`
      : '';
    const inner = queueBtn
      ? `<div class="command-control-row"><button data-command="${type}" ${disabled ? 'disabled' : ''}${described ? ` aria-describedby="${id}"` : ''}>${displayLabel}<kbd>${key}</kbd></button>${queueBtn}</div>`
      : `<button data-command="${type}" ${disabled ? 'disabled' : ''}${described ? ` aria-describedby="${id}"` : ''}>${displayLabel}<kbd>${key}</kbd></button>`;
    return `<div class="command-control${slotSpent ? ' slot-spent' : ''}" data-console-key="command-${type}">${inner}${described ? `<span id="${id}" class="action-explanation"${reason ? '' : ' hidden'}>${escapeJournal(reason)}</span>` : ''}</div>`;
  };
  const gridOf = (list) => `<div class="command-grid">${list.map(button).join('')}</div>`;
  const releaseReady = actionAvailability(game, { type: 'tow-release' }).available && !view.battlePaused && !view.playbackLocked;
  const towStatus = towPair ? `<div class="maintained-tow-status" data-console-key="tow-status"><div class="tow-status-heading"><b>${towPair.link?.slingshot ? 'Slingshot towing' : 'Towing'} ${escapeJournal(towPair.target.name)}</b><button data-command="tow-release"${releaseReady ? '' : ' disabled'}>Release tow</button></div>
    <p>Speed ${Number(movementCapacity(game, actor).toFixed(1))} units/stardate · separation ${Number(distance(towPair.tug, towPair.target).toFixed(1))}. ${towPair.link?.slingshot ? 'Operational engines combine with tractor pull to sling both hulls together.' : 'Move normally to carry both ships.'} ${isOperation(game) ? 'Enter the beacon with either ship to evacuate together. Keep the tow attached.' : 'Release for dockyard repairs.'}</p>
    <p id="tow-move-preview" class="dialog-note">Hover over the map or use Engines to preview both destinations.</p>
    ${game.towNotice ? `<p>${escapeJournal(game.towNotice)}</p>` : ''}</div>`
    : game.reimagined && game.towNotice ? `<p class="maintained-tow-status" data-console-key="tow-status">${escapeJournal(game.towNotice)}</p>` : '';
  const pingAvail = game.reimagined ? actionAvailability(game, { type: 'sensor-ping' }) : null;
  const pingActive = game.reimagined && isSensorPingActive(game, actor);
  const pingDisabled = !pingAvail?.available || game.phase !== 'player' || Boolean(game.outcome) || isSpectator(game) || Boolean(view.battlePaused) || Boolean(view.playbackLocked);
  const pingReason = !pingActive && pingAvail && !pingAvail.available && !view.battlePaused && !isSpectator(game) && !view.playbackLocked && !game.outcome ? pingAvail.reason : '';
  const reimaginedQuickBar = game.reimagined && !view.replayMode
    ? `<div class="fleet-drawer-launch" data-console-key="fleet-drawer-launch">
        <div class="reimagined-quick-grid">
          <button type="button" class="secondary fleet-drawer-trigger" data-fleet-drawer-toggle aria-expanded="${Boolean(view.fleetDrawerOpen)}" aria-controls="fleet-drawer-panel">Fleet Command <kbd>F</kbd></button>
          <button type="button" class="secondary sensor-ping-trigger${pingActive ? ' active' : ''}" data-command="sensor-ping" aria-describedby="command-sensor-ping-reason" title="Active sensor ping (V): 1.5× scanner/mapper reach and 2× nebula reveal for 1 stardate; broadcasts your bearing"${pingDisabled ? ' disabled' : ''}>${pingActive ? 'Ping active' : 'Sensor ping'} <kbd>V</kbd></button>
        </div>
        ${pingActive ? '<div class="sensor-ping-banner" role="status" data-console-key="sensor-ping-active"><span class="ping-pulse-dot" aria-hidden="true"></span><span><strong>Ping active</strong> · 1.5× sensors · 2× nebula reveal · bearing broadcast</span></div>' : ''}
        <span id="command-sensor-ping-reason" class="action-explanation"${pingReason ? '' : ' hidden'}>${escapeJournal(pingReason)}</span>
      </div>`
    : '';
  const consoleDroneWing = droneWingBar(game, actor, view);
  const maxShields = Math.max(1, shieldCapacity(actor) || actor.shields || 1);
  const maxCrew = Math.max(0, crewCapacity(actor));
  const shieldPct = Math.max(0, Math.min(100, Math.round((actor.shields / maxShields) * 100)));
  const crewPct = maxCrew > 0 ? Math.max(0, Math.min(100, Math.round((actor.crew / maxCrew) * 100))) : 0;
  const meterTier = (pctValue) => (pctValue <= 25 ? 'crit' : pctValue <= 55 ? 'warn' : 'ok');
  const nominalSys = templateSystems(actor);
  const damagedPills = Object.entries(nominalSys)
    .filter(([name, installed]) => name !== 'reactor' && installed > 0 && (actor.systems?.[name] ?? 0) < installed)
    .map(([name, installed]) => {
      const units = actor.systems?.[name] ?? 0;
      return `<span class="dmg-pill ${units <= 0 ? 'out' : 'hurt'}">${cap(name)} ${units <= 0 ? '0' : `${units}/${installed}`}</span>`;
    })
    .join('');
  updateConsole(consoleRoot, `
    <div class="panel-title" data-console-key="title"><span>Command console</span><span class="panel-meta"><span class="alert-${condition.toLowerCase()}">Condition: ${condition}</span><button class="secondary tiny panel-hide-btn" type="button" data-panel-toggle="console" title="Hide Command console (])">Hide</button></span></div>
    <div class="status" data-console-key="status">
      <div class="status-row command-identity"><span>Command</span><b>${escapeJournal(actor.name)} ${factionBadgeHtml(actor.faction)}</b></div>
      <div class="status-row"><span>Location</span><b>${coordOf(actor)}</b></div>
      <div class="status-row"><span>Status</span><b>${escapeJournal(actor.status)}</b></div>
      <div class="status-row status-metered">
        <div class="status-meter-head"><span>Shields</span><b>${actor.shields} / ${maxShields}</b></div>
        <div class="status-meter" aria-hidden="true"><i class="status-meter-fill ${meterTier(shieldPct)}" style="width:${shieldPct}%"></i></div>
      </div>
      <div class="status-row status-metered">
        <div class="status-meter-head"><span>Crew</span><b>${maxCrew > 0 ? `${actor.crew} / ${maxCrew}` : actor.crew}</b></div>
        ${maxCrew > 0 ? `<div class="status-meter" aria-hidden="true"><i class="status-meter-fill ${meterTier(crewPct)}" style="width:${crewPct}%"></i></div>` : ''}
      </div>
      ${game.reimagined && actor ? renderFlagshipMiniSchematic(actor, { game, classic: false, shipArt: view.shipArt }) : ''}
      ${heldByName ? `<div class="status-row command-identity"><span>Tractor lock</span><b class="held-now">held by ${escapeJournal(heldByName)}</b></div>` : ''}
      ${damagedPills ? `<div class="damaged-systems" role="group" aria-label="Damaged systems">${damagedPills}</div>` : ''}
    </div>
    <p id="command-readiness" class="console-readiness">${readinessHtml(game, view)}</p>
    ${queuedActionBarHtml(game, view)}
    ${isSpectator(game) && !game.outcome && !view.playbackLocked
      ? '<div class="spectator-actions" data-console-key="spectator-actions"><button type="button" id="skip-war-end" data-spectator-action="skip-end" class="secondary tiny">Skip to war end</button></div>'
      : ''}
    <div class="console-primary" data-console-key="primary" role="group" aria-label="Movement and weapons">${gridOf(availableCommands.filter(([type]) => primary.has(type)))}</div>
    <div class="console-secondary" data-console-key="secondary" role="region" aria-label="Additional command controls" tabindex="0">
      ${reimaginedQuickBar}
      ${consoleDroneWing}
      ${towStatus}
      ${consoleSection('systems', 'Systems and commands', `<div class="system-grid">${Object.entries(actor.systems).map(([name, amount]) => `<span>${cap(name)} <b>${amount}</b></span>`).join('')}</div>${gridOf(availableCommands.filter(([type]) => !primary.has(type)))}`)}
      ${consoleSection('power', 'Reactor power', powerBar(game, actor, view))}
      ${consoleSection('helm', 'Helm and shield focus', `${helmBar(game, actor, view)}${arcReadout(game, actor) ? `<div class="status-row arc-status"><span>Shield arcs</span><b class="arc-readout">${arcReadout(game, actor)}</b></div>` : ''}`)}
      ${consoleSection('stance', 'Combat stance', stanceBar(game, actor, view))}
    </div>
    ${game.commandLost
      ? '<p class="console-note">Federation command is lost. The remaining alliances fight on, and you watch the war from here.</p>'
      : ''}
    ${view.precision && (view.precision.power !== 100 || view.precision.focus)
      ? `<p class="console-note">Phasers set to ${view.precision.power}% power${view.precision.focus ? `, called to ${escapeJournal(view.precision.focus)}` : ''}.</p>`
      : ''}`);

  const activeReport = view.report ?? {
    title: scenarioFor(game).title,
    lines: [scenarioFor(game).brief, ...scenarioProgress(game)],
  };
  updateScrolledContent(report, `<div class="report-head"><h2>${escapeJournal(activeReport.title)}</h2><button class="secondary tiny panel-hide-btn" type="button" data-panel-toggle="report" title="Hide Mission status report (M)">Hide</button></div><ul>${activeReport.lines.map((line) => `<li>${escapeJournal(line)}</li>`).join('')}</ul>`);

  const entries = view.entries?.length
    ? view.entries
    : game.log?.length ? game.log : ['Tactical systems online. Choose a command.'];
  const integrity = radioIntegrity(actor);
  const narrated = abbreviateNarrative(entries, integrity, actor.name);
  const commandHistory = document.querySelector('#command-history');
  const commandLog = document.querySelector('#command-log');
  const journalAnnouncement = renderBattleJournal(
    view.journal,
    { keepCommandLog: Boolean(!view.replayMode && view.commandHistory?.length) },
  );
  const historical = document.querySelector('#journal-history-status');
  if (historical) historical.hidden = !view.journalHistorical;
  const playbackControls = document.querySelector('#playback-controls') ?? document.querySelector('.playback-controls');
  if (playbackControls) playbackControls.hidden = !(view.playbackActive || view.terminalGroup || (view.playbackLocked && !view.replayMode));
  const playback = document.querySelector('#terminal-playback');
  if (playback) playback.hidden = !view.terminalDetails?.length && !view.terminalGroup;
  const currentTerminal = document.querySelector('#terminal-current');
  if (currentTerminal) currentTerminal.innerHTML = terminalGroupNarrative(view.terminalGroup);
  const members = document.querySelector('#terminal-members-list');
  if (members) updateScrolledContent(members, (view.terminalDetails ?? []).map(terminalNarrative).join(''));
  const finish = document.querySelector('#finish-playback');
  if (finish) finish.disabled = !view.playbackActive;
  const preference = document.querySelector('#playback-mode');
  if (preference) preference.disabled = Boolean(view.playbackLocked);
  if (!view.journal && commandHistory && commandLog) {
    commandHistory.hidden = !view.commandHistory?.length;
    updateScrolledContent(commandLog, commandHistoryHtml(view.commandHistory));
  }
  updateScrolledContent(log, (view.terminalGroup ? '' : terminalNarrative(view.terminalEvent)) + narrated.slice().reverse().map((entry) => `<li>${escapeJournal(entry)}</li>`).join(''));
  document.querySelector('#log-meta').textContent = integrity >= 1
    ? 'Newest first'
    : `Newest first · radio at ${Math.round(integrity * 100)}%, traffic abbreviated`;
  const replay = document.querySelector('#replay-round');
  if (replay) replay.hidden = !(game.lastRound?.events?.length > 0);

  // One concise status region instead of a live region around the whole page. The
  // map, console, report, and narrative all re-render every turn, so announcing all
  // of it flooded a screen reader with the entire board on every keystroke.
  const status = document.querySelector('#sr-status');
  if (status) {
    const announcement = view.journal ? [
      view.terminalGroup?.kind === 'critical' ? terminalDescription(view.terminalGroup.members[0]) : null,
      game.outcome?.message ?? null,
      view.report?.title ?? null,
      journalAnnouncement,
    ].filter(Boolean).join(' ') : [
      game.outcome?.message ?? null,
      view.report?.title ?? null,
      view.terminalEvent ? `${terminalHeading(view.terminalEvent)}. ${terminalDescription(view.terminalEvent)}` : null,
      `Condition ${condition}.`,
      `${actor.name} at ${coordOf(actor)}; shields ${actor.shields}, crew ${actor.crew}.`,
      narrated[narrated.length - 1] ?? null,
    ].filter(Boolean).join(' ');
    // Do not repeatedly announce unchanged history or routine fleet arrivals.
    if (announcement && status.textContent !== announcement) status.textContent = announcement;
  }

  if (game.outcome) {
    const section = (part) => `<h2>${escapeJournal(part.title)}</h2><ul>${part.lines.map((line) => `<li>${escapeJournal(line)}</li>`).join('')}</ul>`;
    report.innerHTML = `<div class="report-head"><h2>${game.operation ? 'Operation concluded' : 'War concluded'}</h2><button class="secondary tiny panel-hide-btn" type="button" data-panel-toggle="report" title="Hide Mission status report (M)">Hide</button></div><ul><li>${escapeJournal(game.outcome.message ?? game.outcome.kind.replace('-', ' '))}</li></ul>`
      + section(reportFor(game, 'battle-report'))
      + section(reportFor(game, 'rollcall'))
      + `<ul><li>Begin a new war to continue.</li></ul>`;
  }
};

const statusLabel = (ship) => {
  if (ship.status === 'active') return 'Active';
  if (ship.status === 'vacant') return 'Vacant';
  if (ship.status === 'surrendered') return 'Surrendered';
  return 'Dead';
};

const ratio = (forCount, against) => {
  if (!against) return forCount ? 'inf' : '1.00';
  return (forCount / against).toFixed(2);
};

const strength = (ships) => ships
  .filter((ship) => ship.status === 'active')
  .reduce((total, ship) => total + ship.shields + ship.crew, 0);

const dispersion = (ships) => {
  const active = ships.filter((ship) => ship.status === 'active');
  if (active.length < 2) return 0;
  const cx = active.reduce((total, ship) => total + ship.x, 0) / active.length;
  const cy = active.reduce((total, ship) => total + ship.y, 0) / active.length;
  return active.reduce((total, ship) => total + Math.hypot(ship.x - cx, ship.y - cy), 0) / active.length;
};

const courseOf = (game, ship) => {
  if (ship.status === 'destroyed') return 'lost';
  if (ship.status === 'vacant') return 'adrift';
  if (ship.status === 'surrendered') return 'hove to';
  if (isImmovable(ship)) return 'stationary';
  if (isTractorHeld(game, ship)) return 'tractor-held';
  if (systemUnits(ship, 'engines') === 0) return 'engines out';
  if (ship.dest && Number.isFinite(ship.dest.x) && Number.isFinite(ship.dest.y)) {
    return `to ${Math.round(ship.dest.x)}, ${Math.round(ship.dest.y)} (hdg ${Math.round(facingOf(game, ship))}°)`;
  }
  const delta = moveMemory.seed === game.seed ? moveMemory.deltas?.get(ship.id) : null;
  if (delta && delta.turn === game.turn && (delta.dx !== 0 || delta.dy !== 0)) {
    const bearing = Math.round(((Math.atan2(delta.dy, delta.dx) * 180) / Math.PI + 360) % 360);
    const speed = Math.hypot(delta.dx, delta.dy).toFixed(1);
    return `hdg ${bearing}° (${speed}u)`;
  }
  if (Number.isFinite(ship.facing)) return `holding (hdg ${Math.round(ship.facing)}°)`;
  return 'holding';
};

export const reportFor = (game, type) => {
  if (type === 'rollcall') {
    const command = getShip(game, game.playerShipId);
    return {
      title: `Roll call, Stardate ${stardateLabel(game)}`,
      lines: game.ships.map((ship) => {
        const range = command ? distance(command, ship).toFixed(1) : '?';
        return `${ship.name} — ${factionText(ship.faction)} ${ship.className} at ${coordOf(ship)}, ${range} away; ${statusLabel(ship)}; course ${courseOf(game, ship)}; shields ${ship.shields}; crew ${ship.crew}.`;
      }),
    };
  }
  if (type === 'statistics') {
    // A neutral merchant is not a belligerent (round 24): it gets no alliance
    // block and no "chances of victory" — seized hulls count for their captor.
    const rows = Object.groupBy(game.ships.filter((ship) => !isNeutral(ship)), (ship) => ship.faction);
    const totalStrength = Object.values(rows).reduce((total, ships) => total + strength(ships), 0) || 1;
    return {
      title: 'Alliance statistics',
      lines: Object.entries(rows).map(([faction, ships]) => {
        const active = ships.filter((ship) => ship.status === 'active');
        const forCount = ships.reduce((total, ship) => total + ship.shotsFired, 0);
        const against = ships.reduce((total, ship) => total + ship.shotsTaken, 0);
        const kills = ships.reduce((total, ship) => total + ship.kills, 0);
        const survivors = ships.reduce((total, ship) => total + ship.crew, 0);
        const chances = Math.round((strength(ships) / totalStrength) * 100);
        return [
          `${factionText(faction)}:`,
          `  Ships/rating/survivors: ${active.length} ships, rating ${strength(ships)}, ${survivors} crew.`,
          `  Dispersion factor: ${dispersion(ships).toFixed(1)}.`,
          `  Shots for/against: ${forCount} / ${against}.  Ratio = ${ratio(forCount, against)}.`,
          `  Credited kills: ${kills}.  Chances of victory: ${chances}%.`,
        ];
      }).flat(),
    };
  }
  if (type === 'shots') {
    const lines = game.ships
      .filter((ship) => ship.shotsFired || ship.shotsTaken)
      .map((ship) => `${ship.name}: fired ${ship.shotsFired}, absorbed ${ship.shotsTaken}.  Ratio = ${ratio(ship.shotsFired, ship.shotsTaken)}.`);
    return {
      title: 'Shot distribution',
      lines: lines.length ? lines : ['No shots recorded.'],
    };
  }
  if (type === 'fleet') {
    const command = getShip(game, game.playerShipId);
    const lines = game.ships
      .filter((ship) => ship.faction === command?.faction && ship.status !== 'destroyed')
      .map((ship) => {
        const travelling = pendingOrderFor(game, ship.id);
        const standing = orderFor(game, ship.id);
        const reached = ship.id === command?.id || inRadioContact(game, command, ship);
        const mark = travelling ? ` (order in transit: ${describeOrder(game, travelling)}; standing order continues until delivery)` : reached ? '' : ' (out of contact)';
        // The fleet report reads each hull's combat stance in a Reimagined war
        // (round 21), so you can see your dispositions at a glance.
        const stanceNote = game.reimagined && isActive(ship) ? `, ${stanceOf(game, ship)} stance` : '';
        // Round 23: the report also reads each hull's heading and arc breakdown,
        // so a worn flank is visible fleet-wide without opening every menu.
        const arcNote = game.reimagined && isActive(ship) && hasArcs(game, ship)
          ? `, bow ${Math.round(facingOf(game, ship))}°, arcs ${arcReadout(game, ship)}`
          : '';
        return `${ship.name}${prizeNote(ship)} — ${describeOrder(game, standing)}${stanceNote}${arcNote}${mark}; condition ${alertLevel(ship)} at ${coordOf(ship)}.`;
      });
    return {
      title: `Fleet orders, Stardate ${stardateLabel(game)}`,
      lines: [...lines, 'Select a Federation ship on the tactical map to change its orders.'],
    };
  }
  if (type === 'battle-report') {
    // Evacuated operation hulls remain survivors and keep their earned records.
    const roster = [...game.ships, ...(game.reimagined ? game.operation?.extracted ?? [] : [])];
    const survivors = roster.filter((ship) => ship.status !== 'destroyed');
    const command = roster.find((ship) => ship.id === game.playerShipId);
    const commandCaptain = game.reimagined ? command?.captain : 'Jason';
    const federation = roster.filter((ship) => ship.faction === FACTIONS.FEDERATION);
    const losses = federation.filter((ship) => ship.status === 'destroyed').length;
    const best = (list, pick) => list.reduce((top, ship) => (!top || pick(ship) > pick(top) ? ship : top), null);
    const towCredits = game.reimagined ? game.battleRecordState?.towCollisionCredits ?? [] : [];
    const towKills = (ship) => towCredits.filter((credit) => credit.actor.id === ship.id).length;
    const creditedKills = (ship) => (ship.kills ?? 0) + towKills(ship);
    const topGun = best(roster, creditedKills);
    const topGunIdentity = topGun?.kills ? topGun : towCredits.find((credit) => credit.actor.id === topGun?.id)?.actor ?? topGun;
    const punished = best(survivors, (ship) => ship.shotsTaken);
    const clumsy = best(roster, (ship) => ship.collisions ?? 0);
    // A drone has no captain to credit (round 20): the hull form reads for it,
    // so the report never names "Captain undefined".
    const gunner = topGun && creditedKills(topGun)
      ? `Top gun: ${game.reimagined && topGunIdentity.captain ? `Captain ${topGunIdentity.captain} of the ${topGunIdentity.name}` : `${topGunIdentity.name} of the ${topGunIdentity.faction}`}, ${creditedKills(topGun)} credited kills${towKills(topGun) ? ` (${towKills(topGun)} from direct tow collisions)` : ''}.`
      : 'No ship scored a kill.';
    const towActors = [...new Map(towCredits.map((credit) => [credit.actor.id, credit.actor])).values()];
    const ownTowKills = towCredits.filter((credit) => ['manual', 'auto-conn'].includes(credit.source) && credit.actor.id === credit.issuingShipId).length;
    // Prizes (round 17): taken counts every capture your side ever made (the
    // cumulative ledger — the per-ship record only remembers the last one), and
    // lost counts those hulls no longer flying your colors: retaken or destroyed.
    // A dark prize still in your allegiance is not lost — it can be re-manned.
    // Absent without the ledger, so a Classic report is unchanged.
    const prizesTaken = game.prizesTaken?.[FACTIONS.FEDERATION] ?? 0;
    const prizesHeld = roster.filter((ship) => ship.prize?.byFaction === FACTIONS.FEDERATION
      && ship.faction === FACTIONS.FEDERATION && ship.status !== 'destroyed').length;
    return {
      title: 'Battle report',
      lines: [
        `Stardates elapsed: ${game.turn}.`,
        `Federation losses: ${losses} of ${federation.length} hulls.`,
        prizesTaken ? `Prizes: ${prizesTaken} taken, ${prizesTaken - prizesHeld} lost.` : null,
        gunner,
        ...towActors.map((actor) => `Direct tow collision credit: ${actor.captain ? `Captain ${actor.captain} of the ${actor.name}` : actor.name}, ${towKills(actor)} enemy hull${towKills(actor) === 1 ? '' : 's'} destroyed.`),
        ownTowKills ? `Your direct tow collision kills across command ships: ${ownTowKills}.` : null,
        towCredits.length ? 'Tow collision credit is included in this report; ace and vendetta tallies count weapon kills.' : null,
        punished?.shotsTaken ? `Heaviest punishment taken: ${punished.name} absorbed ${punished.shotsTaken} volley${punished.shotsTaken === 1 ? '' : 's'}.` : null,
        clumsy?.collisions ? `Most collisions: ${clumsy.name} with ${clumsy.collisions}.` : null,
        command
          ? `Your record, ${commandCaptain ? `Captain ${commandCaptain} of the ${command.name}` : command.name}: ${creditedKills(command)} kill${creditedKills(command) === 1 ? '' : 's'}${towKills(command) ? ` (${towKills(command)} from direct tow collisions)` : ''} from ${command.shotsFired} volley${command.shotsFired === 1 ? '' : 's'} fired, ${command.shotsTaken} absorbed.`
          : null,
      ].filter(Boolean),
    };
  }
  const survivors = game.ships.filter((ship) => ship.status !== 'destroyed');
  return {
    title: 'War zone map',
    lines: survivors.map((ship) => `${ship.name} (${factionText(ship.faction)}) — ${statusLabel(ship)} at ${coordOf(ship)}.`),
  };
};
