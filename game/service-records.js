/** Campaign history is observational metadata. It consumes no gameplay RNG. */
import { ACE_KILLS, FACTIONS } from './constants.js';

export const SERVICE_RETENTION = Object.freeze({ engagements: 50, milestones: 24 });

/**
 * Deterministic Captain Specializations (W1 + L3): earned by veteran hulls
 * with >= 2 weapon kills OR >= 2 engagements. Pure, zero-RNG, derived from
 * persistent identity + combat profile so any reload or save computes the
 * identical specialization.
 */
export const CAPTAIN_SPECIALIZATIONS = Object.freeze({
  gunnery: Object.freeze({
    id: 'gunnery',
    label: 'Gunnery',
    bonus: '+5% weapon output & fire-control priority',
    summary: 'Seasoned weapons crew — deploys with fire-control reactor tuning (+5% weapon output edge).',
  }),
  helm: Object.freeze({
    id: 'helm',
    label: 'Helm',
    bonus: '+10% maneuver agility & turn resilience',
    summary: 'Veteran helm officer — deploys with overdrive propulsion tuning (+10% maneuver speed edge).',
  }),
  'damage-control': Object.freeze({
    id: 'damage-control',
    label: 'Damage Control',
    bonus: 'Free partial shield & system patch between battles',
    summary: 'Hardened engineering teams — automatically patches shields (+15%) and 1 damaged subsystem unit between battles.',
  }),
  boarding: Object.freeze({
    id: 'boarding',
    label: 'Boarding',
    bonus: '+20% boarding & prize bounty bonus',
    summary: 'Elite marine detachment — boosts campaign prize bounties by +20% and deploys with tractor/boarding tuning.',
  }),
});

export const CAPTAIN_SPECIALIZATION_IDS = Object.freeze(Object.keys(CAPTAIN_SPECIALIZATIONS));

const fnv1a = (text) => {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  return hash >>> 0;
};

const lookupRosterRecord = (ship, serviceRecords) => {
  if (!ship || !serviceRecords) return null;
  if (serviceRecords.serviceRecords?.roster) return serviceRecords.serviceRecords.roster[ship.campaignShipId] ?? null;
  if (serviceRecords.roster) return serviceRecords.roster[ship.campaignShipId] ?? null;
  if (serviceRecords.campaignShipId && serviceRecords.campaignShipId === ship.campaignShipId) return serviceRecords;
  return null;
};

/**
 * Deterministic Captain Specialization for a veteran hull: requires >= 2 kills
 * OR >= 2 engagements. Accepts either `campaign`, `campaign.serviceRecords`, a
 * single roster entry, or null (falls back to `ship.kills` / `ship.engagements`).
 */
export const captainSpecialization = (ship, serviceRecords = null) => {
  if (!ship) return null;
  const record = lookupRosterRecord(ship, serviceRecords);
  const existingId = ship.specialization ?? record?.specialization ?? null;
  if (existingId && CAPTAIN_SPECIALIZATIONS[existingId]) return CAPTAIN_SPECIALIZATIONS[existingId];
  const kills = Math.max(ship.kills ?? 0, record?.current?.kills ?? 0);
  const engagements = Math.max(ship.engagements ?? 0, record?.engagements ?? 0, record?.survived ?? 0);
  if (kills < 2 && engagements < 2) return null;
  const className = ship.className ?? record?.className ?? '';
  if ((record?.counts?.captured ?? 0) > 0 || ship.prize || className === 'Carrier') {
    return CAPTAIN_SPECIALIZATIONS.boarding;
  }
  if (className === 'Scout' || className === 'Interceptor') {
    return CAPTAIN_SPECIALIZATIONS.helm;
  }
  if (kills >= 3 || className === 'Artillery') {
    return CAPTAIN_SPECIALIZATIONS.gunnery;
  }
  const key = `${ship.campaignShipId ?? ship.id ?? ''}:${ship.captain ?? record?.captain ?? ship.name ?? ''}`;
  const pick = CAPTAIN_SPECIALIZATION_IDS[fnv1a(key) % CAPTAIN_SPECIALIZATION_IDS.length];
  return CAPTAIN_SPECIALIZATIONS[pick];
};

const copy = (value) => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = copy(value[i]);
    return out;
  }
  const out = {};
  for (const key in value) {
    if (Object.hasOwn(value, key)) out[key] = copy(value[key]);
  }
  return out;
};
export const fleetSnapshot = (ships) => ships.map((ship) => Object.fromEntries(
  ['campaignShipId', 'id', 'name', 'faction', 'className', 'captain', 'status', 'shields', 'crew', 'systems', 'kills', 'shotsFired', 'prize', 'dronesLaunched', 'specialization']
    .filter((key) => ship[key] !== undefined).map((key) => [key, copy(ship[key])]),
));
const historicalLabel = (ship) => ({ name: ship.name, captain: ship.captain ?? null, faction: ship.faction ?? FACTIONS.FEDERATION });
const emptyHistory = () => ({ version: 1, nextShipId: 1, roster: {}, engagements: [], olderEngagements: 0, aggregates: { engagements: 0 } });

/** Legacy saves get identities and an honest gap, never reconstructed exploits. */
export const ensureCampaignServiceRecords = (campaign, { fresh = false } = {}) => {
  const history = copy(campaign.serviceRecords ?? emptyHistory());
  const fleet = campaign.fleet.map((ship) => {
    const campaignShipId = ship.campaignShipId ?? `hull-${history.nextShipId++}`;
    if (!history.roster[campaignShipId]) history.roster[campaignShipId] = {
      campaignShipId, ...historicalLabel(ship), className: ship.className, status: 'serving',
      historyAvailable: fresh, engagements: 0, survived: 0, olderMilestones: 0, counts: {}, milestones: [],
    };
    return { ...ship, campaignShipId };
  });
  return { ...campaign, fleet, serviceRecords: history };
};

const appendMilestone = (record, milestone) => {
  record.counts[milestone.kind] = (record.counts[milestone.kind] ?? 0) + 1;
  record.milestones.push(copy(milestone));
  if (milestone.kind === 'loss') record.finalLoss = copy(milestone);
  const overflow = record.milestones.length - SERVICE_RETENTION.milestones;
  if (overflow > 0) { record.milestones.splice(0, overflow); record.olderMilestones += overflow; }
};
const milestone = (kind, ship, context, facts = {}) => ({ kind, ...historicalLabel(ship), ...context, ...facts });

export const recordFleetJoining = (campaign, ids, reason = 'muster') => {
  const next = ensureCampaignServiceRecords(campaign, { fresh: true });
  for (const ship of next.fleet.filter((entry) => ids.includes(entry.id))) {
    const record = next.serviceRecords.roster[ship.campaignShipId];
    record.historyAvailable = true;
    appendMilestone(record, milestone('joined', ship, { turn: next.turn, nodeId: next.currentNode }, { reason }));
  }
  return next;
};

/** Give fresh tactical garrisons identities without mistaking recurring slots for veterans. */
export const prepareCampaignBattle = (campaign, game, battleId) => {
  const next = ensureCampaignServiceRecords(campaign);
  const history = next.serviceRecords;
  const veterans = new Map(next.fleet.map((ship) => [ship.id, ship.campaignShipId]));
  const ships = game.ships.map((ship) => ({ ...ship, campaignShipId: veterans.get(ship.id) ?? ship.campaignShipId ?? `hull-${history.nextShipId++}` }));
  const entryFleet = fleetSnapshot(ships.filter((ship) => veterans.has(ship.id)));
  return { campaign: next, game: { ...game, ships, serviceRecordState: {
    battleId, nodeId: campaign.currentNode, turn: campaign.turn + 1, entryFleet,
    identities: Object.fromEntries(ships.map((ship) => [ship.id, ship.campaignShipId])),
    facts: {}, lastEvent: 0, nextShipId: history.nextShipId, detailAvailable: Boolean(game.battleRecordState),
  } } };
};

/** Feed complete C2 batches before any journal truncation; repeated batches are harmless. */
export const ingestBattleServiceRecords = (game, records = []) => {
  const prev = game?.serviceRecordState;
  if (!prev) return game;
  let needShipUpdate = false;
  let needNewIdentity = false;
  for (let i = 0; i < game.ships.length; i += 1) {
    const ship = game.ships[i];
    const knownId = prev.identities[ship.id];
    if (!knownId) {
      needNewIdentity = true;
      needShipUpdate = true;
      break;
    }
    if (ship.campaignShipId !== knownId) needShipUpdate = true;
  }
  let hasFreshRecord = false;
  for (let i = 0; i < records.length; i += 1) {
    const event = records[i];
    if (event.battleId !== prev.battleId) continue;
    const serial = Number(event.eventId?.split(':e').at(-1));
    if (Number.isInteger(serial) && serial > prev.lastEvent) {
      hasFreshRecord = true;
      break;
    }
  }
  if (!needShipUpdate && !hasFreshRecord) return game;

  const identities = needNewIdentity ? { ...prev.identities } : prev.identities;
  let nextShipId = prev.nextShipId;
  let ships = game.ships;
  if (needShipUpdate) {
    ships = game.ships.map((ship) => {
      if (!identities[ship.id]) identities[ship.id] = ship.campaignShipId ?? `hull-${nextShipId++}`;
      return ship.campaignShipId === identities[ship.id] ? ship : { ...ship, campaignShipId: identities[ship.id] };
    });
  }

  let lastEvent = prev.lastEvent;
  let facts = prev.facts;
  const clonedFacts = new Set();
  const editableFact = (id) => {
    if (facts === prev.facts) facts = { ...prev.facts };
    if (!clonedFacts.has(id)) {
      facts[id] = facts[id] ? copy(facts[id]) : { counts: {}, milestones: [], olderMilestones: 0 };
      clonedFacts.add(id);
    }
    return facts[id];
  };
  let entryIds = null;
  const inEntryFleet = (id) => {
    if (!entryIds) entryIds = new Set(prev.entryFleet.map((ship) => ship.campaignShipId));
    return entryIds.has(id);
  };

  for (let i = 0; i < records.length; i += 1) {
    const event = records[i];
    if (event.battleId !== prev.battleId) continue;
    const serial = Number(event.eventId?.split(':e').at(-1));
    if (!Number.isInteger(serial) || serial <= lastEvent) continue;
    lastEvent = serial;
    const towActorId = identities[event.actorId];
    if (event.kind === 'destruction' && event.payload?.cause === 'tractor-collision' && event.payload?.creditedKill === true
      && towActorId && event.actor?.faction === FACTIONS.FEDERATION) {
      const pending = editableFact(towActorId);
      pending.directTowKills = (pending.directTowKills ?? 0) + 1;
    }
    const actorCounters = event.payload?.actorConsequences ?? (event.kind === 'action-resolution' ? event.payload?.consequences : null);
    const beforeKills = event.kind === 'ace' ? event.payload?.beforeKills : actorCounters?.before?.kills;
    const kills = event.kind === 'ace' ? event.payload?.kills : actorCounters?.after?.kills;
    const actorId = identities[event.actorId];
    if (actorId && event.actor?.faction === FACTIONS.FEDERATION && Number.isFinite(beforeKills) && beforeKills < ACE_KILLS && kills >= ACE_KILLS) {
      const existing = facts[actorId];
      if (!existing?.counts?.ace) {
        const pending = editableFact(actorId);
        appendMilestone(pending, milestone('ace', event.actor,
          { battleId: prev.battleId, eventId: event.eventId, nodeId: prev.nodeId, turn: prev.turn, simTime: event.simTime }, { kills }));
      }
    }
    if (event.kind === 'destruction' || event.kind === 'vacancy') {
      const id = identities[event.targetId];
      if (id && (inEntryFleet(id) || facts[id]?.origin)) {
        const pending = editableFact(id);
        pending.terminal = { eventId: event.eventId, cause: event.payload?.cause ?? 'unknown', actor: event.actor ? historicalLabel(event.actor) : null, hullStatus: event.kind === 'destruction' ? 'destroyed' : 'vacant' };
      }
      continue;
    }
    let id;
    let fact;
    if (event.kind === 'capture' && event.payload?.toFaction === FACTIONS.FEDERATION) {
      if (['Merchant', 'Drone', 'Starbase'].includes(event.target?.className)) continue;
      id = identities[event.targetId];
      const known = inEntryFleet(id) || Boolean(facts[id]?.origin);
      fact = milestone(known ? 'recaptured' : 'captured', event.payload.after ?? event.target,
        { battleId: prev.battleId, eventId: event.eventId, nodeId: prev.nodeId, turn: prev.turn, simTime: event.simTime },
        { fromFaction: event.payload.fromFaction });
    } else if (event.kind === 'rescue' && event.payload?.qualifying === true && event.actor?.faction === FACTIONS.FEDERATION) {
      id = identities[event.actorId];
      fact = milestone('rescue', event.actor, { battleId: prev.battleId, eventId: event.eventId, nodeId: prev.nodeId, turn: prev.turn, simTime: event.simTime }, { rescued: historicalLabel(event.target ?? {}), qualifying: true });
    }
    if (!id || !fact) continue;
    const pending = editableFact(id);
    appendMilestone(pending, fact);
    if (fact.kind === 'captured' && !pending.origin) pending.origin = copy(fact);
  }
  const state = (identities === prev.identities && facts === prev.facts && lastEvent === prev.lastEvent && nextShipId === prev.nextShipId)
    ? prev
    : { ...prev, identities, facts, lastEvent, nextShipId };
  return { ...game, ships, serviceRecordState: state };
};

const differences = (before, after) => ({
  shields: (after.shields ?? 0) - (before.shields ?? 0), crew: (after.crew ?? 0) - (before.crew ?? 0),
  systems: Object.fromEntries([...new Set([...Object.keys(before.systems ?? {}), ...Object.keys(after.systems ?? {})])].map((key) => [key, (after.systems?.[key] ?? 0) - (before.systems?.[key] ?? 0)])),
  kills: (after.kills ?? 0) - (before.kills ?? 0), shotsFired: (after.shotsFired ?? 0) - (before.shotsFired ?? 0),
  droneBaySpent: !before.dronesLaunched && Boolean(after.dronesLaunched),
});

/** Finalize once after the existing economy/disposition logic has run. */
export const finalizeCampaignServiceRecords = (before, after, result, game, { scope = 'fleet' } = {}) => {
  const state = game.serviceRecordState;
  const battleId = result.battleId ?? state?.battleId;
  const normalized = ensureCampaignServiceRecords(after);
  const history = normalized.serviceRecords;
  history.nextShipId = Math.max(history.nextShipId, state?.nextShipId ?? 1);
  if (history.engagements.some((entry) => entry.battleId === battleId)) return normalized;
  const context = { battleId, nodeId: result.nodeId, turn: result.turn };
  const entryFleet = state?.entryFleet ?? [];
  const current = new Map(normalized.fleet.map((ship) => [ship.campaignShipId, ship]));
  const finalShips = new Map([...(game.ships ?? []), ...(game.operation?.extracted ?? [])].map((ship) => [ship.campaignShipId, ship]));
  const milestones = [];
  const affected = new Set([...entryFleet.map((ship) => ship.campaignShipId), ...Object.keys(state?.facts ?? {}), ...(scope === 'fleet' ? current.keys() : [])]);
  for (const id of affected) {
    const ship = current.get(id) ?? finalShips.get(id) ?? entryFleet.find((entry) => entry.campaignShipId === id);
    if (!ship) continue;
    const pending = state?.facts?.[id];
    let record = history.roster[id];
    if (!record && !pending?.origin && !current.has(id)) continue;
    record ??= { campaignShipId: id, ...historicalLabel(ship), className: ship.className, historyAvailable: true, engagements: 0, survived: 0, olderMilestones: 0, counts: {}, milestones: [] };
    history.roster[id] = record;
    if (pending) {
      record.directTowKills = (record.directTowKills ?? 0) + (pending.directTowKills ?? 0);
      for (const [kind, count] of Object.entries(pending.counts)) record.counts[kind] = (record.counts[kind] ?? 0) + count;
      record.milestones.push(...copy(pending.milestones)); record.olderMilestones += pending.olderMilestones;
      if (!record.origin && pending.origin) record.origin = copy(pending.origin);
      milestones.push(...pending.milestones.map((fact) => ({ campaignShipId: id, ...copy(fact) })));
    }
    const entered = entryFleet.find((entry) => entry.campaignShipId === id);
    const add = (kind, facts) => { const fact = milestone(kind, ship, context, facts); appendMilestone(record, fact); milestones.push({ campaignShipId: id, ...fact }); };
    if (!before.serviceRecords?.roster?.[id] && state && current.has(id)) {
      record.historyAvailable = true;
      add('joined', { reason: ship.prize ? 'prize' : 'rescue' });
    }
    // Prize metadata is independently authoritative when an older/disabled stream has no capture batch.
    if (current.has(id) && ship.prize && !pending?.counts.captured && !pending?.counts.recaptured
      && (!entered?.prize || (ship.prize.times ?? 1) > (entered.prize.times ?? 1))) {
      add(entered ? 'recaptured' : 'captured', { fromFaction: ship.prize.from });
      if (!record.origin) record.origin = copy(record.milestones.at(-1));
    }
    if (entered && (entered.kills ?? 0) < ACE_KILLS && (ship.kills ?? 0) >= ACE_KILLS && !pending?.counts.ace) record.aceDetailUnavailable = true;
    if ((entered || pending?.origin) && !current.has(id)) add('loss', { hullStatus: ship.status ?? 'unavailable', reason: ship.status === 'destroyed' ? 'destroyed' : ship.status === 'vacant' ? 'vacant' : ship.faction !== FACTIONS.FEDERATION ? 'captured' : 'not-carried', captainFate: 'unknown', ...(pending?.terminal?.hullStatus === ship.status ? { evidence: copy(pending.terminal) } : {}) });
    record.engagements += 1;
    if (current.has(id)) record.survived += 1;
    const spec = captainSpecialization(ship, record);
    if (spec) record.specialization = spec.id;
    const updatedShip = spec && current.has(id) ? { ...ship, specialization: spec.id } : ship;
    if (spec && current.has(id)) current.set(id, updatedShip);
    Object.assign(record, historicalLabel(updatedShip), { status: current.has(id) ? 'serving' : 'lost', current: fleetSnapshot([updatedShip])[0] });
    const overflow = record.milestones.length - SERVICE_RETENTION.milestones;
    if (overflow > 0) { record.milestones.splice(0, overflow); record.olderMilestones += overflow; }
  }
  const fleetWithSpecs = scope === 'fleet'
    ? normalized.fleet.map((ship) => current.get(ship.campaignShipId) ?? ship)
    : normalized.fleet;
  const afterFleet = scope === 'fleet' ? fleetSnapshot(fleetWithSpecs) : [];
  const summary = {
    ...copy(result), battleId, scope, detailAvailable: Boolean(state?.detailAvailable), entryAvailable: Boolean(state),
    beforeFleet: entryFleet, afterFleet,
    survivors: afterFleet.filter((ship) => entryFleet.some((entry) => entry.campaignShipId === ship.campaignShipId)).map((ship) => ship.campaignShipId),
    losses: entryFleet.filter((ship) => !current.has(ship.campaignShipId)).map((ship) => ship.campaignShipId),
    prizes: afterFleet.filter((ship) => !entryFleet.some((entry) => entry.campaignShipId === ship.campaignShipId)).map((ship) => ship.campaignShipId),
    deltas: entryFleet.filter((ship) => finalShips.has(ship.campaignShipId)).map((ship) => ({ campaignShipId: ship.campaignShipId, ...differences(ship, finalShips.get(ship.campaignShipId)) })),
    milestones, disposition: { beforeOwner: before.sector.nodes.find((node) => node.id === result.nodeId)?.owner ?? null, afterOwner: after.sector.nodes.find((node) => node.id === result.nodeId)?.owner ?? null },
    credits: { before: before.credits, after: after.credits, delta: after.credits - before.credits, bounty: result.bounty ?? 0, reward: after.credits - before.credits - (result.bounty ?? 0), earned: (after.earned ?? 0) - (before.earned ?? 0), spent: (after.spent ?? 0) - (before.spent ?? 0) },
  };
  history.engagements.push(summary); history.aggregates.engagements += 1;
  const overflow = history.engagements.length - SERVICE_RETENTION.engagements;
  if (overflow > 0) { history.engagements.splice(0, overflow); history.olderEngagements += overflow; }
  return fleetWithSpecs === normalized.fleet ? normalized : { ...normalized, fleet: fleetWithSpecs };
};

export const recordDockyardService = (before, after, offer) => {
  let next = ensureCampaignServiceRecords(after);
  if (offer.kind === 'buy') return recordFleetJoining(next, [next.fleet.at(-1).id], 'commission');
  const ship = next.fleet.find((entry) => entry.id === offer.recordId);
  const old = before.fleet.find((entry) => entry.id === offer.recordId);
  if (!ship || !old) return next;
  next.serviceRecords.roster[ship.campaignShipId].current = fleetSnapshot([ship])[0];
  appendMilestone(next.serviceRecords.roster[ship.campaignShipId], milestone('repair', ship, { turn: next.turn, nodeId: next.currentNode }, { service: offer.kind, cost: before.credits - after.credits, before: fleetSnapshot([old])[0], after: fleetSnapshot([ship])[0], delta: differences(old, ship) }));
  return next;
};

/** Record scrapping/decommissioning a docked ship without marking it as a combat loss. */
export const recordDockyardDecommission = (before, after, scrapped, salvage) => {
  const next = ensureCampaignServiceRecords(after);
  const id = scrapped?.campaignShipId;
  if (id && next.serviceRecords.roster[id]) {
    const record = next.serviceRecords.roster[id];
    record.status = 'decommissioned';
    record.current = fleetSnapshot([scrapped])[0];
    appendMilestone(record, milestone('decommissioned', scrapped, { turn: next.turn, nodeId: next.currentNode }, { credits: salvage.credits, voucher: Boolean(salvage.voucher) }));
  }
  return next;
};

/** Sync fleet service record snapshots after a docked crew transfer or refit module swap. */
export const recordDockyardTransfer = (before, after, kind, { fromShipId, toShipId, detail = {} } = {}) => {
  const next = ensureCampaignServiceRecords(after);
  for (const shipId of [fromShipId, toShipId]) {
    const ship = next.fleet.find((entry) => entry.id === shipId || entry.campaignShipId === shipId);
    const old = before.fleet.find((entry) => entry.id === shipId || entry.campaignShipId === shipId);
    if (!ship || !old) continue;
    const record = next.serviceRecords.roster[ship.campaignShipId];
    if (!record) continue;
    record.current = fleetSnapshot([ship])[0];
    appendMilestone(record, milestone(kind, ship, { turn: next.turn, nodeId: next.currentNode }, { ...detail, delta: differences(old, ship) }));
  }
  return next;
};

export const serviceRecordFor = (campaign, id) => campaign?.serviceRecords?.roster?.[id] ?? null;
export const campaignMemorial = (campaign) => Object.values(campaign?.serviceRecords?.roster ?? {}).filter((record) => record.status === 'lost');
export const latestEngagement = (campaign, { scope } = {}) => campaign?.serviceRecords?.engagements?.findLast((entry) => !scope || entry.scope === scope) ?? null;
