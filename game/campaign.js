/**
 * The living sector campaign (Argonaut Reimagined, Phase 6 + Stream 5).
 * A campaign is a container ABOVE the war game: a seeded branching corridor of
 * star systems (battles, supply objectives, tactical operations, active
 * deep-space drift nodes, and an enemy starbase fortress), the player's carried
 * fleet records, a rebalanced dockyard economy (repairs, scrap/decommission,
 * crew transfers, modular refit swaps, overhaul vouchers), topology-aware enemy
 * strategy, recurring scarred nemeses, and deterministic captain
 * specializations.
 *
 * Determinism: the sector graph draws on `${seed}:sector` (plus living overlays
 * on `${seed}:sector-living`), each node battle runs on
 * `${seed}:battle:<nodeId>`, drift encounters on `${seed}:drift:<nodeId>:<turn>`,
 * and strategic moves on `${seed}:sector-strategy:<turn>` — zero `Math.random()`.
 */
import {
  ACE_KILLS,
  ARC,
  CAPTAIN_NAMES,
  FACTIONS,
  FACTION_IDS,
  FACTION_TRAITS,
  ION,
  LOADOUT,
  POWER,
  PRIZE,
  REFITS,
  REFIT_OVER_TEMPLATE,
  SECTOR,
  SHIP_TEMPLATES,
  SPREAD,
} from './constants.js';
import { createRng } from './rng.js';
import {
  arcSplit,
  bearingDeg,
  clampPowerAllocation,
  createGame,
  createShip,
  defaultLoadout,
  distance,
  fleetCost,
  getShip,
  isActive,
  isDrone,
  isImmovable,
  isNeutral,
  maintainedTowPair,
  movementCapacity,
  normalizeFleetSpec,
  powerAllocation,
  scarsOf,
  sensorRange,
  systemUnits,
  weaponRange,
} from './state.js';
import { applyPlayerAction } from './actions.js';
import { resolveAutopilotTurn, resolveComputerTurns } from './turns.js';
import { allocateBattleId, enableBattleRecords, withBattleRecords } from './battle-records.js';
import {
  CAPTAIN_SPECIALIZATIONS,
  CAPTAIN_SPECIALIZATION_IDS,
  captainSpecialization,
  ensureCampaignServiceRecords,
  finalizeCampaignServiceRecords,
  fleetSnapshot,
  ingestBattleServiceRecords,
  prepareCampaignBattle,
  recordDockyardDecommission,
  recordDockyardService,
  recordDockyardTransfer,
  recordFleetJoining,
} from './service-records.js';
import { createOperationGame, finishOperation, isOperation, OPERATION_TEMPLATE_IDS, operationTemplateOf } from './operations.js';

export { CAPTAIN_SPECIALIZATIONS, CAPTAIN_SPECIALIZATION_IDS, captainSpecialization };

/**
 * Rebalanced campaign dockyard pricing (Stream 5): repairing a battered veteran
 * hull is ALWAYS strictly cheaper than commissioning a fresh hull of the same
 * class (e.g. a gutted Cruiser costs at most 11 cr total vs 16 cr to commission
 * a new one; drone bay rebuild drops from 25 cr to 12 cr). Kept local to
 * `game/campaign.js` so Classic/constants stay untouched.
 */
export const CAMPAIGN_DOCKYARD = Object.freeze({
  shieldRate: 0.08,
  crewRate: 0.10,
  systemRate: 2.2,
  refit: 15,
  bay: 12,
  hullCreditPerPoint: SECTOR.dockyard.hullCreditPerPoint,
  // Per-service caps as a fraction of fresh hullPrice (0.20 + 0.20 + 0.35 = 0.75 < 1.0).
  maxShieldShare: 0.20,
  maxCrewShare: 0.20,
  maxSystemShare: 0.35,
  scrapCreditFraction: 0.5,
  scrapVoucherMinCost: 3,
});

/** Enemy fortress citadel names for the final column objective battle. */
export const FORTRESS_NAMES = Object.freeze({
  [FACTIONS.AXIS]: 'Iron Bastion',
  [FACTIONS.BLOC]: 'Obsidian Citadel',
  [FACTIONS.CABAL]: 'Nexus Spire',
});

/** Typed strategic consequences granted by completing Campaign Operation nodes. */
export const OPERATION_CONSEQUENCES = Object.freeze({
  'survey-intel': Object.freeze({
    id: 'survey-intel',
    label: 'Survey Intel',
    summary: 'Reveals connected enemy nodes’ exact fleet composition and terrain preview.',
  }),
  'supply-cache': Object.freeze({
    id: 'supply-cache',
    label: 'Supply Cache',
    summary: 'Grants a free Dockyard Overhaul Voucher usable on any veteran hull.',
  }),
  'staging-disruption': Object.freeze({
    id: 'staging-disruption',
    label: 'Staging Disruption',
    summary: 'Reduces connected enemy nodes’ fleet budget by 4 points.',
  }),
});

export const OPERATION_CONSEQUENCE_IDS = Object.freeze(Object.keys(OPERATION_CONSEQUENCES));
export const STAGING_DISRUPTION_REDUCTION = 4;

/** The per-battle seed derivation (round 26 decision 5): one deliberate rule. */
export const battleSeed = (seed, nodeId) => `${String(seed)}:battle:${nodeId}`;

/** A middle-column node type drawn on the sector stream by relative weight. */
const drawNodeType = (rng) => {
  const entries = Object.entries(SECTOR.typeWeights);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = rng.next() * total;
  for (const [type, weight] of entries) {
    roll -= weight;
    if (roll < 0) return type;
  }
  return entries[entries.length - 1][0];
};

/** The garrison budget a node fields: nothing when empty, deeper columns harder. */
const garrisonBudget = (node) => {
  if (node.type === 'empty') return 0;
  if (node.column === SECTOR.columns - 1) return SECTOR.garrisonBudgets.enemyHome;
  const table = node.type === 'objective' ? SECTOR.garrisonBudgets.objectiveByColumn : SECTOR.garrisonBudgets.battleByColumn;
  return table[node.column - 1];
};

const shuffle = (rng, list) => {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = rng.integer(0, i);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

/**
 * Generates the campaign's sector: a branching corridor of `SECTOR.columns`
 * columns — the Federation home on column 0, the enemy home fortress on the
 * last, 3–4 nodes per middle column — linked strictly forward, every node
 * reachable from home. Unowned middle nodes become active deep-space `drift`
 * nodes (keeping `type: 'empty'` for UI backwards-compatibility), and columns
 * 1–3 host 2–3 distinct Campaign Operation nodes (`kind: 'operation'`,
 * `operationId`, `consequence`). Deterministic per seed on `${seed}:sector` +
 * `${seed}:sector-living`.
 */
export const generateSector = (seed) => {
  const rng = createRng(`${String(seed)}:sector`);
  const names = [...SECTOR.names];
  const drawName = () => names.splice(rng.integer(0, names.length - 1), 1)[0];

  const enemyPool = Object.values(FACTIONS).filter((faction) => faction !== FACTIONS.FEDERATION);
  const primary = rng.pick(enemyPool);
  const second = rng.pick(SECTOR.enemyCounts) > 1 ? rng.pick(enemyPool.filter((faction) => faction !== primary)) : null;
  const enemies = second ? [primary, second] : [primary];

  const home = { id: 'home', column: 0, type: 'home', kind: 'home', owner: FACTIONS.FEDERATION, name: 'Xanadu', budget: 0, next: [] };
  const columns = [[home]];
  for (let column = 1; column <= SECTOR.columns - 2; column += 1) {
    const count = rng.integer(SECTOR.nodesPerColumn[0], SECTOR.nodesPerColumn[1]);
    const row = [];
    for (let index = 0; index < count; index += 1) {
      const type = drawNodeType(rng);
      const node = {
        id: `n-${column}-${index + 1}`,
        column,
        type,
        kind: type === 'empty' ? 'drift' : type,
        owner: type === 'empty' ? null : rng.pick(enemies),
        name: drawName(),
        budget: 0,
        next: [],
        ...(type === 'empty' ? { drift: { resolved: false, choice: null, outcome: null } } : {}),
      };
      node.budget = garrisonBudget(node);
      row.push(node);
    }
    columns.push(row);
  }
  const objective = {
    id: 'objective',
    column: SECTOR.columns - 1,
    type: 'home',
    kind: 'fortress',
    fortress: true,
    owner: primary,
    name: drawName(),
    budget: SECTOR.garrisonBudgets.enemyHome,
    next: [],
  };
  columns.push([objective]);

  // Forward links only: each node opens 1–2 routes into the next column, then
  // any column the draws left unentered is wired from a random predecessor, so
  // every node is reachable from home and can reach the objective.
  for (let column = 0; column < columns.length - 1; column += 1) {
    const from = columns[column];
    const to = columns[column + 1];
    const entered = new Set();
    for (const node of from) {
      const routes = Math.min(rng.integer(1, 2), to.length);
      const picks = new Set();
      while (picks.size < routes) picks.add(rng.pick(to).id);
      for (const targetId of picks) {
        node.next.push(targetId);
        entered.add(targetId);
      }
    }
    for (const target of to) {
      if (entered.has(target.id)) continue;
      const source = rng.pick(from);
      if (!source.next.includes(target.id)) source.next.push(target.id);
    }
  }

  // Living-sector overlay on its own sub-stream so base topology never shifts:
  // place 2–3 distinct Operation nodes across middle columns (preferring cols
  // 2 and 3, plus a non-first enemy node in col 1 if available so the opening
  // column-1 frontline battle always stays a clean standard engagement).
  const livingRng = createRng(`${String(seed)}:sector-living`);
  const opDeck = shuffle(livingRng, OPERATION_TEMPLATE_IDS);
  const consequenceDeck = shuffle(livingRng, OPERATION_CONSEQUENCE_IDS);
  const opTargets = [];
  const firstEnemyId = columns.flat().find((node) => node.owner && node.owner !== FACTIONS.FEDERATION)?.id ?? null;
  const firstLinkedEnemyId = home.next.find((id) => {
    const target = columns[1]?.find((node) => node.id === id);
    return target?.owner && target.owner !== FACTIONS.FEDERATION;
  }) ?? null;
  const protectedIds = new Set([firstEnemyId, firstLinkedEnemyId].filter(Boolean));

  for (const colIndex of [2, 3, 1]) {
    const col = columns[colIndex] ?? [];
    const candidates = col.filter((node) => node.owner && node.owner !== FACTIONS.FEDERATION && !protectedIds.has(node.id));
    if (!candidates.length) continue;
    const preferred = candidates.filter((node) => node.type === 'objective');
    const pool = preferred.length ? preferred : candidates;
    opTargets.push(livingRng.pick(pool));
  }
  opTargets.forEach((node, index) => {
    const operationId = opDeck[index % opDeck.length];
    const consequence = consequenceDeck[index % consequenceDeck.length];
    node.type = 'objective';
    node.kind = 'operation';
    node.operationId = operationId;
    node.consequence = consequence;
    node.budget = Math.max(node.budget, SECTOR.garrisonBudgets.objectiveByColumn[node.column - 1] ?? node.budget);
  });

  return { enemies, nodes: columns.flat() };
};

/** A sector node by id, or null. */
export const nodeById = (sector, id) => sector?.nodes.find((node) => node.id === id) ?? null;

/** The Federation home node (column 0). */
export const homeNodeOf = (sector) => sector?.nodes.find((node) => node.column === 0) ?? null;

/** The enemy home objective node (last column). */
export const objectiveNodeOf = (sector) => sector?.nodes.find((node) => node.column === SECTOR.columns - 1) ?? null;

/** The node ids travelable from a node (strictly one column forward). */
export const linksFrom = (sector, id) => nodeById(sector, id)?.next ?? [];

/** Undirected star-map neighbors (both forward links and incoming routes). */
export const neighborsOf = (sector, id) => {
  const node = nodeById(sector, id);
  if (!node || !sector?.nodes) return [];
  const set = new Set(node.next ?? []);
  for (const other of sector.nodes) {
    if (other.next?.includes(id)) set.add(other.id);
  }
  return [...set];
};

/** Whether a node is an unclaimed deep-space drift/salvage node. */
export const isDriftNode = (node) => Boolean(node && !node.owner && (node.kind === 'drift' || node.type === 'drift' || node.type === 'empty'));

/** Whether the fleet is standing on an unresolved deep-space drift node. */
export const driftAvailableHere = (campaign) => {
  if (campaign?.battle || campaign?.threat || campaign?.status !== 'active' || !(campaign?.fleet?.length > 0)) return false;
  const node = nodeById(campaign.sector, campaign.currentNode);
  return isDriftNode(node) && !node?.drift?.resolved;
};

/** Stored survey-intel preview for a sector node, or null. */
export const nodeIntelFor = (campaign, nodeId) => campaign?.intel?.[nodeId] ?? null;

/** The reverse template key for a hull's className ('Cruiser' → 'cruiser'). */
const KIND_BY_CLASS = Object.fromEntries(
  Object.entries(SHIP_TEMPLATES).map(([kind, template]) => [template.className, kind]),
);

/**
 * Extracts the campaign fleet records from a battle's end state (round 26
 * decision 6): one record per surviving Federation ship of the line.
 */
export const fleetRecordsFrom = (game) => (game?.ships ?? [])
  .filter((ship) => ship.faction === FACTIONS.FEDERATION
    && isActive(ship)
    && !isDrone(ship)
    && !isNeutral(ship)
    && !isImmovable(ship)
    && ship.className !== 'Merchant')
  .map((ship) => ({
    id: ship.id,
    ...(ship.campaignShipId ? { campaignShipId: ship.campaignShipId } : {}),
    name: ship.name,
    kind: KIND_BY_CLASS[ship.className] ?? 'cruiser',
    className: ship.className,
    ...(ship.originFaction && ship.originFaction !== FACTIONS.FEDERATION ? { originFaction: ship.originFaction } : {}),
    captain: ship.captain ?? null,
    kills: ship.kills ?? 0,
    shotsFired: ship.shotsFired ?? 0,
    shields: Math.max(0, Math.round(ship.shields ?? 0)),
    crew: Math.max(0, Math.round(ship.crew ?? 0)),
    systems: { ...(ship.systems ?? {}) },
    ...(ship.arcs ? { arcs: { ...ship.arcs } } : {}),
    ...(ship.scars?.length ? { scars: ship.scars.map((mark) => ({ ...mark })) } : {}),
    ...(ship.prize ? { prize: { ...ship.prize } } : {}),
    ...(ship.dronesLaunched ? { dronesLaunched: true } : {}),
    ...(ship.specialization ? { specialization: ship.specialization } : {}),
  }));

/** The id namespace carried hulls live in, so they never collide with fresh garrison ids. */
const VETERAN_PREFIX = 'vet-';
const veteranId = (id) => (String(id).startsWith(VETERAN_PREFIX) ? String(id) : `${VETERAN_PREFIX}${id}`);

/**
 * The campaign carry-out extraction: `fleetRecordsFrom` plus stable id
 * namespacing.
 */
export const carriedFleetFrom = (game) => {
  const seen = new Set();
  return fleetRecordsFrom(game).map((record) => {
    const base = veteranId(record.id);
    let id = base;
    for (let suffix = 2; seen.has(id); suffix += 1) id = `${base}-${suffix}`;
    seen.add(id);
    return { ...record, id };
  });
};

/**
 * Carry-out extraction for Campaign Operations: every extracted Federation hull
 * (veterans, rescued Sentinel, recovered derelict prize, escorted convoy) joins
 * or returns to the fleet; active veterans still in the field also limp home
 * with their wounds, while unextracted operation-spawned hulls are left behind.
 */
const carriedOperationFleetFrom = (game, { entryIds, abandoned = false } = {}) => {
  const extracted = (game.operation?.extracted ?? []).filter((ship) => ship.faction === FACTIONS.FEDERATION
    && isActive(ship) && !isDrone(ship) && !isNeutral(ship) && !isImmovable(ship) && ship.className !== 'Merchant');
  const fieldVeterans = (game.ships ?? []).filter((ship) => ship.faction === FACTIONS.FEDERATION
    && isActive(ship) && !isDrone(ship) && !isNeutral(ship) && !isImmovable(ship) && ship.className !== 'Merchant'
    && !ship.operationRole
    && (entryIds.has(ship.campaignShipId) || entryIds.has(ship.id)));
  const combined = [];
  const seenKey = new Set();
  for (const ship of [...(abandoned ? [] : extracted), ...fieldVeterans, ...(abandoned ? extracted.filter((s) => !s.operationRole) : [])]) {
    const key = ship.campaignShipId ?? ship.id;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    combined.push(ship);
  }
  return carriedFleetFrom({ ships: combined });
};

/**
 * Starts a campaign: generates the sector and musters the starting fleet.
 * Supports `realtime: true` for Real-Time Sector Campaigns.
 */
export const createCampaign = ({ seed = 'sector-1', loadout = null, realtime = false } = {}) => {
  const campaignSeed = String(seed);
  const sector = generateSector(campaignSeed);
  const muster = createGame({
    seed: battleSeed(campaignSeed, 'muster'),
    reimagined: true,
    loadout: loadout ?? defaultLoadout(),
  });
  const campaign = {
    seed: campaignSeed,
    sector,
    fleet: carriedFleetFrom(muster),
    turn: 0,
    credits: 0,
    currentNode: homeNodeOf(sector).id,
    results: [],
    battle: null,
    status: 'active',
    realtime: Boolean(realtime),
    paidPrizes: [],
    purchased: {},
    purchases: 0,
    overhaulVouchers: 0,
    consequences: [],
    intel: {},
    nemesis: null,
    threat: null,
    news: [],
    earned: 0,
    spent: 0,
  };
  return recordFleetJoining(campaign, campaign.fleet.map((ship) => ship.id));
};

/**
 * Whether the fleet may fight where it stands: an enemy-held node it can
 * attack, or the node a pending enemy raid targets — including the home system
 * it was recalled to.
 */
export const engageableHere = (campaign) => {
  if (campaign?.battle || campaign?.status !== 'active' || !(campaign?.fleet.length > 0)) return false;
  const node = nodeById(campaign?.sector, campaign?.currentNode);
  if (!node) return false;
  if (campaign.threat) return campaign.threat.nodeId === node.id;
  return Boolean(node.owner && node.owner !== FACTIONS.FEDERATION);
};

/**
 * Travels to an adjacent node (strictly one column forward — the corridor
 * never doubles back). Travel is free and spends no campaign turn.
 */
export const travelTo = (campaign, nodeId) => {
  if (campaign.battle || campaign.threat || campaign.status !== 'active') return campaign;
  const current = nodeById(campaign.sector, campaign.currentNode);
  if (!nodeById(campaign.sector, nodeId) || !current?.next.includes(nodeId)) return campaign;
  return { ...campaign, currentNode: nodeId };
};

/** Build the Enemy Starbase Fortress for the final column objective battle. */
const injectEnemyFortress = (game, node) => {
  const owner = node?.owner;
  if (!owner || owner === FACTIONS.FEDERATION) return game;
  const center = Math.round((game.gridSize ?? 320) / 2);
  const factionId = FACTION_IDS[owner] ?? 'enemy';
  const rng = createRng(`${game.seed}:fortress`);
  const captain = rng.pick(CAPTAIN_NAMES);
  const raw = createShip({
    id: `${factionId}-fortress`,
    name: FORTRESS_NAMES[owner] ?? `${node.name} Citadel`,
    faction: owner,
    kind: 'starbase',
    x: center,
    y: center,
    reimagined: true,
  });
  const fed = game.ships
    .filter((ship) => ship.faction === FACTIONS.FEDERATION && isActive(ship))
    .sort((a, b) => distance(raw, a) - distance(raw, b) || a.id.localeCompare(b.id))[0];
  const fortress = {
    ...raw,
    captain,
    fortress: true,
    ...(fed ? { facing: Math.round(bearingDeg(raw, fed)) } : {}),
  };
  return { ...game, ships: [...game.ships, fortress] };
};

const shouldDeployNemesis = (campaign, node, opponentFaction) => {
  const nemesis = campaign?.nemesis;
  if (!nemesis || nemesis.status !== 'active' || nemesis.faction !== opponentFaction) return false;
  const isFortress = node?.column === SECTOR.columns - 1 || Boolean(node?.fortress);
  return isFortress || nemesis.lastNodeId !== node?.id;
};

/** Injects the recurring scarred Nemesis into the enemy fleet and sets vendetta grudge. */
const injectNemesis = (game, nemesis) => {
  if (!nemesis || nemesis.status !== 'active') return game;
  const enemies = game.ships.filter((ship) => ship.faction === nemesis.faction && isActive(ship) && !isDrone(ship) && !isImmovable(ship));
  const replaceTarget = enemies.find((ship) => ship.id.endsWith('-flagship'))
    ?? enemies.find((ship) => KIND_BY_CLASS[ship.className] === nemesis.kind)
    ?? enemies[0]
    ?? null;
  if (!replaceTarget) return game;
  const rebuilt = createShip({
    id: replaceTarget.id,
    name: nemesis.name,
    faction: nemesis.faction,
    kind: nemesis.kind in SHIP_TEMPLATES ? nemesis.kind : (KIND_BY_CLASS[replaceTarget.className] ?? 'battle-cruiser'),
    x: replaceTarget.x,
    y: replaceTarget.y,
    reimagined: true,
  });
  const nemesisShip = {
    ...rebuilt,
    facing: replaceTarget.facing ?? rebuilt.facing,
    captain: nemesis.captain,
    kills: nemesis.kills ?? 0,
    scars: scarsOf({ scars: nemesis.scars ?? [] }),
    nemesis: true,
    ...(nemesis.campaignShipId ? { campaignShipId: nemesis.campaignShipId } : {}),
  };
  const ships = game.ships.map((ship) => (ship.id === replaceTarget.id ? nemesisShip : ship));
  return { ...game, ships, vendettaShipId: nemesisShip.id };
};

/**
 * Applies deterministic Captain Specializations on tactical deployment: stamps
 * `ship.specialization` onto qualifying veterans and tunes initial reactor
 * allocation for Gunnery (+weapons), Helm (+engines), and Boarding (+tractor).
 */
const applySpecializationDeployment = (game, campaign) => {
  let power = game.power ?? {};
  let powerChanged = false;
  let shipsChanged = false;
  const ships = game.ships.map((ship) => {
    if (ship.faction !== FACTIONS.FEDERATION || isImmovable(ship) || isDrone(ship)) return ship;
    const spec = captainSpecialization(ship, campaign.serviceRecords);
    if (!spec) return ship;
    shipsChanged = true;
    const updated = { ...ship, specialization: spec.id };
    if (!power[ship.id] && ['gunnery', 'helm', 'boarding'].includes(spec.id)) {
      const base = { ...powerAllocation(game, updated) };
      if (spec.id === 'gunnery' && base.sensors > 1) {
        base.weapons += 1;
        base.sensors -= 1;
      } else if (spec.id === 'helm' && base.sensors > 1) {
        base.engines += 1;
        base.sensors -= 1;
      } else if (spec.id === 'boarding' && base.sensors > 1) {
        base.tractor += 1;
        base.sensors -= 1;
      }
      power = { ...power, [ship.id]: clampPowerAllocation(base, updated, game) };
      powerChanged = true;
    }
    return updated;
  });
  if (!shipsChanged && !powerChanged) return game;
  return { ...game, ships, ...(powerChanged ? { power } : {}) };
};

/**
 * Pure preview of an enemy node's exact fleet composition & terrain for
 * Survey Intel consequences (never mutates state or shifts any other RNG).
 */
export const previewNodeBattle = (campaign, nodeId) => {
  const node = nodeById(campaign?.sector, nodeId);
  if (!node || !node.owner || node.owner === FACTIONS.FEDERATION) return null;
  let sample;
  if (node.kind === 'operation') {
    sample = createOperationGame({
      seed: battleSeed(campaign.seed, nodeId),
      template: node.operationId ?? 'rescue',
      enemyFaction: node.owner,
      veterans: campaign.fleet,
      budget: node.budget,
      battleId: `preview:${nodeId}`,
    });
  } else {
    sample = createGame({
      seed: battleSeed(campaign.seed, nodeId),
      reimagined: true,
      loadout: {
        factions: [FACTIONS.FEDERATION, node.owner],
        budgets: { [node.owner]: node.budget },
        veterans: campaign.fleet,
        xanadu: false,
      },
    });
    if (node.column === SECTOR.columns - 1 || node.fortress) sample = injectEnemyFortress(sample, node);
    if (shouldDeployNemesis(campaign, node, node.owner)) sample = injectNemesis(sample, campaign.nemesis);
  }
  const enemyShips = sample.ships
    .filter((ship) => ship.faction !== FACTIONS.FEDERATION && !isDrone(ship) && !isNeutral(ship))
    .map((ship) => ({
      name: ship.name,
      className: ship.className,
      kind: KIND_BY_CLASS[ship.className] ?? 'cruiser',
      faction: ship.faction,
      ...(ship.fortress ? { fortress: true } : {}),
      ...(ship.nemesis ? { nemesis: true, captain: ship.captain } : {}),
    }));
  const terrain = (sample.terrain ?? []).map((feature) => ({
    type: feature.type,
    x: feature.x,
    y: feature.y,
    radius: feature.radius,
  }));
  return {
    nodeId: node.id,
    name: node.name,
    owner: node.owner,
    kind: node.kind ?? node.type,
    ...(node.operationId ? { operationId: node.operationId } : {}),
    budget: node.budget,
    ships: enemyShips,
    terrain,
  };
};

/**
 * Opens the node battle (or Campaign Operation) at the fleet's current node.
 * Preserves `campaign.realtime` for playable tactical battles while keeping
 * operations and headless auto-resolves cleanly turn-based.
 */
export const startNodeBattle = (campaign, nodeId, { player = true, recordBattles = true, battleId, realtime } = {}) => {
  if (!engageableHere(campaign) || nodeId !== campaign.currentNode) return campaign;
  campaign = ensureCampaignServiceRecords(campaign);
  const node = nodeById(campaign.sector, nodeId);
  const threat = campaign.threat && campaign.threat.nodeId === nodeId ? campaign.threat : null;
  const isHome = node.id === homeNodeOf(campaign.sector)?.id;
  const isOp = !threat && node.kind === 'operation';
  const engagementId = battleId ?? allocateBattleId(battleSeed(campaign.seed, nodeId), campaign.turn);

  let created;
  if (isOp) {
    created = createOperationGame({
      seed: battleSeed(campaign.seed, nodeId),
      template: node.operationId ?? 'rescue',
      enemyFaction: node.owner,
      veterans: campaign.fleet,
      budget: node.budget,
      battleId: engagementId,
      campaignContext: {
        nodeId: node.id,
        nodeName: node.name,
        operationId: node.operationId ?? 'rescue',
        consequence: node.consequence ?? 'supply-cache',
      },
    });
    if (!recordBattles) {
      const { battleRecordState: _drop, ...plain } = created;
      created = plain;
    }
  } else {
    const useRealtime = Boolean(player && (realtime ?? campaign.realtime));
    const opponent = threat ? threat.attacker : node.owner;
    created = createGame({
      seed: battleSeed(campaign.seed, nodeId),
      reimagined: true,
      realtime: useRealtime,
      loadout: threat
        ? {
          factions: [FACTIONS.FEDERATION, threat.attacker],
          budgets: { [threat.attacker]: isHome ? SECTOR.strategy.homeRaidBudget : SECTOR.strategy.raidBudget },
          veterans: campaign.fleet,
          xanadu: isHome,
        }
        : {
          factions: [FACTIONS.FEDERATION, node.owner],
          budgets: { [node.owner]: node.budget },
          veterans: campaign.fleet,
          xanadu: false,
        },
    });
    if (!threat && (node.column === SECTOR.columns - 1 || node.fortress)) {
      created = injectEnemyFortress(created, node);
    }
    if (shouldDeployNemesis(campaign, node, opponent)) {
      created = injectNemesis(created, campaign.nemesis);
    }
    if (recordBattles) created = enableBattleRecords(created, { battleId: engagementId });
  }

  const prepared = prepareCampaignBattle(campaign, created, engagementId);
  const game = applySpecializationDeployment(prepared.game, prepared.campaign);
  return {
    ...prepared.campaign,
    battle: {
      nodeId,
      player,
      game,
      battleId: engagementId,
      ...(threat ? { defense: true, attacker: threat.attacker } : {}),
      ...(isOp ? { operation: true, operationId: node.operationId ?? 'rescue' } : {}),
    },
  };
};

/** Alias for `startNodeBattle` used by Stream 5 engagement callers. */
export const startEngagement = startNodeBattle;

const mergeScars = (prior = [], incoming = []) => {
  const merged = scarsOf({ scars: [...(prior ?? [])] });
  for (const mark of scarsOf({ scars: incoming ?? [] })) {
    const match = merged.find((entry) => entry.cause === mark.cause && (entry.arc ?? null) === (mark.arc ?? null));
    if (match) match.weight = Math.min(9, Math.max(match.weight, mark.weight));
    else if (merged.length < 24) merged.push({ ...mark });
  }
  return merged;
};

/** Updates or crowns the campaign's persistent scarred Nemesis after a battle. */
const updateCampaignNemesis = (campaign, game, node, { won, outcome }) => {
  const current = campaign.nemesis ?? null;
  const ships = [...(game.ships ?? []), ...(game.operation?.extracted ?? [])];
  const newsLines = [];
  if (current && current.status === 'active') {
    const deployed = ships.find((ship) => ship.nemesis || (current.campaignShipId && ship.campaignShipId === current.campaignShipId));
    if (deployed) {
      const defeated = !isActive(deployed) || deployed.faction === FACTIONS.FEDERATION;
      const scars = mergeScars(current.scars, deployed.scars);
      const kills = Math.max(current.kills ?? 0, deployed.kills ?? 0);
      if (defeated) {
        const next = { ...current, kills, scars, status: 'defeated', defeatedAtNodeId: node?.id ?? current.lastNodeId };
        newsLines.push(`Nemesis Captain ${next.captain} aboard ${next.name} was finally defeated at ${node?.name ?? 'battle'}.`);
        return { nemesis: next, newsLines };
      }
      const next = {
        ...current,
        kills,
        scars,
        encounters: (current.encounters ?? 1) + 1,
        lastNodeId: node?.id ?? current.lastNodeId,
      };
      newsLines.push(`Scarred nemesis Captain ${next.captain} (${next.name}) escaped ${node?.name ?? 'battle'} to strike again.`);
      return { nemesis: next, newsLines };
    }
    return { nemesis: current, newsLines };
  }

  // Crown a new Nemesis when an enemy flagship or ace survives a battle (or scores kills).
  const survivingEnemies = (game.ships ?? []).filter((ship) => ship.faction !== FACTIONS.FEDERATION
    && isActive(ship) && !isDrone(ship) && !isNeutral(ship) && !isImmovable(ship));
  if (!survivingEnemies.length) return { nemesis: current, newsLines };
  const qualifiers = survivingEnemies.filter((ship) => (ship.kills ?? 0) >= 1
    || ((outcome === 'retreated' || outcome === 'abandoned' || outcome === 'lost' || !won || isOperation(game))
      && (ship.id.endsWith('-flagship') || ship.className === 'Battle cruiser' || (ship.kills ?? 0) >= ACE_KILLS)));
  if (!qualifiers.length) return { nemesis: current, newsLines };
  qualifiers.sort((a, b) => (b.kills ?? 0) - (a.kills ?? 0)
    || Number(b.id.endsWith('-flagship')) - Number(a.id.endsWith('-flagship'))
    || ((b.shields ?? 0) + (b.crew ?? 0)) - ((a.shields ?? 0) + (a.crew ?? 0))
    || a.id.localeCompare(b.id));
  const pick = qualifiers[0];
  const next = {
    id: `nemesis-${pick.campaignShipId ?? pick.id}`,
    campaignShipId: pick.campaignShipId ?? null,
    name: pick.name,
    captain: pick.captain ?? pick.name,
    faction: pick.faction,
    kind: KIND_BY_CLASS[pick.className] ?? 'battle-cruiser',
    className: pick.className,
    kills: pick.kills ?? 0,
    scars: scarsOf({ scars: pick.scars ?? [] }),
    encounters: 1,
    status: 'active',
    lastNodeId: node?.id ?? null,
  };
  newsLines.push(`Captain ${next.captain} of the ${next.faction} ${next.className} ${next.name} survived ${node?.name ?? 'the clash'} as a sworn Nemesis.`);
  return { nemesis: next, newsLines };
};

/** Applies the typed strategic consequence of a completed Campaign Operation. */
const applyOperationConsequence = (campaign, node, turn) => {
  const type = node?.consequence;
  if (!type || !OPERATION_CONSEQUENCES[type]) return campaign;
  const consequenceId = `conseq:${node.id}:${turn}`;
  const forwardEnemies = (node.next ?? [])
    .map((id) => nodeById(campaign.sector, id))
    .filter((entry) => entry && entry.owner && entry.owner !== FACTIONS.FEDERATION);
  const fallbackTarget = objectiveNodeOf(campaign.sector);
  const targets = forwardEnemies.length ? forwardEnemies : (fallbackTarget && fallbackTarget.owner !== FACTIONS.FEDERATION ? [fallbackTarget] : []);

  if (type === 'supply-cache') {
    const entry = {
      id: consequenceId,
      type,
      sourceNodeId: node.id,
      turn,
      vouchers: 1,
      summary: `Secured supply cache at ${node.name} — +1 free Dockyard Overhaul Voucher.`,
    };
    return withNews({
      ...campaign,
      overhaulVouchers: (campaign.overhaulVouchers ?? 0) + 1,
      consequences: [...(campaign.consequences ?? []), entry],
    }, turn, entry.summary);
  }

  if (type === 'staging-disruption') {
    const targetIds = targets.map((t) => t.id);
    const sector = targetIds.length
      ? {
        ...campaign.sector,
        nodes: campaign.sector.nodes.map((entry) => {
          if (!targetIds.includes(entry.id)) return entry;
          const reduced = Math.max(LOADOUT.minBudget, (entry.budget ?? LOADOUT.minBudget) - STAGING_DISRUPTION_REDUCTION);
          const actual = (entry.budget ?? reduced) - reduced;
          return { ...entry, budget: reduced, disruptedBy: (entry.disruptedBy ?? 0) + actual };
        }),
      }
      : campaign.sector;
    const names = targets.map((t) => t.name).join(', ') || 'adjacent staging';
    const entry = {
      id: consequenceId,
      type,
      sourceNodeId: node.id,
      turn,
      targetNodeIds: targetIds,
      reduction: STAGING_DISRUPTION_REDUCTION,
      summary: `Staging disruption at ${node.name} cut enemy fleet budget at ${names} by ${STAGING_DISRUPTION_REDUCTION} pts.`,
    };
    return withNews({
      ...campaign,
      sector,
      consequences: [...(campaign.consequences ?? []), entry],
    }, turn, entry.summary);
  }

  if (type === 'survey-intel') {
    const intel = { ...(campaign.intel ?? {}) };
    const previews = {};
    for (const target of targets) {
      const preview = previewNodeBattle(campaign, target.id);
      if (preview) {
        intel[target.id] = preview;
        previews[target.id] = preview;
      }
    }
    const names = Object.values(previews).map((p) => p.name).join(', ') || 'adjacent systems';
    const entry = {
      id: consequenceId,
      type,
      sourceNodeId: node.id,
      turn,
      targetNodeIds: Object.keys(previews),
      previews,
      summary: `Survey intel from ${node.name} revealed enemy fleet & terrain at ${names}.`,
    };
    return withNews({
      ...campaign,
      intel,
      consequences: [...(campaign.consequences ?? []), entry],
    }, turn, entry.summary);
  }

  return campaign;
};

/**
 * Between-battles Damage Control specialization patch: restores +15% max
 * shields and 1 burnt subsystem unit on veterans who entered the battle with
 * `damage-control` specialization.
 */
const applyDamageControlPatches = (campaign, eligibleIds) => {
  if (!eligibleIds.size) return campaign;
  let patched = false;
  const fleet = campaign.fleet.map((record) => {
    if (!eligibleIds.has(record.campaignShipId)) return record;
    const template = SHIP_TEMPLATES[record.kind];
    if (!template) return record;
    const shieldGain = record.shields < template.shields ? Math.min(template.shields - record.shields, Math.ceil(template.shields * 0.15)) : 0;
    const systems = { ...(record.systems ?? {}) };
    const damagedSys = Object.keys(systems)
      .filter((sys) => systems[sys] < baseUnits(record.kind, sys))
      .sort((a, b) => (baseUnits(record.kind, b) - systems[b]) - (baseUnits(record.kind, a) - systems[a]) || a.localeCompare(b))[0] ?? null;
    if (shieldGain === 0 && !damagedSys) return record;
    patched = true;
    const shields = record.shields + shieldGain;
    if (damagedSys) systems[damagedSys] += 1;
    const originFaction = record.originFaction ?? record.prize?.from ?? FACTIONS.FEDERATION;
    const arcs = record.arcs ? arcSplit(shields, FACTION_TRAITS[originFaction]?.arcWeights ?? ARC.weights) : record.arcs;
    return { ...record, shields, systems, ...(arcs ? { arcs } : {}) };
  });
  if (!patched) return campaign;
  const roster = campaign.serviceRecords?.roster ? { ...campaign.serviceRecords.roster } : null;
  if (roster) {
    for (const ship of fleet) {
      if (eligibleIds.has(ship.campaignShipId) && roster[ship.campaignShipId]) {
        roster[ship.campaignShipId] = { ...roster[ship.campaignShipId], current: fleetSnapshot([ship])[0] };
      }
    }
  }
  return {
    ...campaign,
    fleet,
    ...(roster ? { serviceRecords: { ...campaign.serviceRecords, roster } } : {}),
  };
};

/**
 * Maps a finished (or abandoned) battle or operation onto the campaign.
 */
export const resolveNodeBattle = (campaign, { abandoned = false, strategy = true, onRecords, recordBattles = true } = {}) => {
  if (!campaign.battle) return campaign;
  const { nodeId, defense = false, attacker = null } = campaign.battle;
  let rawGame = campaign.battle.game;
  const isOp = Boolean(campaign.battle.operation || isOperation(rawGame));
  if (isOp && !abandoned && !rawGame.operation?.result) {
    rawGame = finishOperation(rawGame, 'withdrawal');
  }
  const game = ingestBattleServiceRecords(rawGame);
  const engagementId = campaign.battle.battleId ?? game.battleRecordState?.battleId ?? game.serviceRecordState?.battleId;
  if (engagementId && campaign.results.some((entry) => entry.battleId === engagementId)) return { ...campaign, battle: null };
  const node = nodeById(campaign.sector, nodeId);
  const enteringById = new Map((campaign.fleet ?? []).map((ship) => [ship.id, ship]));
  const enteringByPersistent = new Map((campaign.fleet ?? []).filter((ship) => ship.campaignShipId).map((ship) => [ship.campaignShipId, ship]));
  const entryIds = new Set([...enteringById.keys(), ...enteringByPersistent.keys()]);
  const damageControlIds = new Set(
    (campaign.fleet ?? [])
      .filter((ship) => ship.campaignShipId && captainSpecialization(ship, campaign.serviceRecords)?.id === 'damage-control')
      .map((ship) => ship.campaignShipId),
  );
  const hadBoardingSpec = (campaign.fleet ?? [])
    .some((ship) => captainSpecialization(ship, campaign.serviceRecords)?.id === 'boarding');

  const rawFleet = isOp
    ? carriedOperationFleetFrom(game, { entryIds, abandoned })
    : carriedFleetFrom(game);
  // Preserve tracked `refits` lists from entering veterans where hardware remains intact.
  const fleet = rawFleet.map((record) => {
    const prior = (record.campaignShipId && enteringByPersistent.get(record.campaignShipId)) ?? enteringById.get(record.id);
    if (!prior?.refits?.length) return record;
    const intact = installedRefitsOf(record);
    return intact.length ? { ...record, refits: intact } : record;
  });

  const kind = abandoned ? 'abandoned' : (game.outcome?.kind ?? (isOp ? 'scenario-loss' : 'timeout'));
  const won = isOp ? (!abandoned && (game.operation?.result?.primary === 'success' || kind === 'scenario-win')) : kind === 'federation-win';
  const wasFriendly = node?.owner === FACTIONS.FEDERATION;
  const captured = won && !wasFriendly;
  const held = won && wasFriendly;
  const nodeLost = Boolean(defense && wasFriendly && !won && (kind === 'alliance-win' || kind === 'abandoned'));
  const homeLost = nodeLost && nodeId === homeNodeOf(campaign.sector)?.id;

  // D1 Fix: track prize bounties by persistent `campaignShipId` (not transient
  // tactical id) while remaining backwards-compatible with legacy `vet-...` saves.
  const paid = new Set(campaign.paidPrizes ?? []);
  const newlyPaid = [];
  let baseBounty = 0;
  for (const record of fleet) {
    if (!record.prize) continue;
    const persistentKey = record.campaignShipId ?? record.id;
    const legacyAlreadyPaid = Boolean(
      paid.has(record.id)
      && enteringById.get(record.id)
      && (!record.campaignShipId || enteringById.get(record.id).campaignShipId === record.campaignShipId),
    );
    if (paid.has(persistentKey) || legacyAlreadyPaid) continue;
    paid.add(persistentKey);
    newlyPaid.push(persistentKey);
    baseBounty += SECTOR.prizeValues[record.kind] ?? 0;
  }
  const survivingBoardingSpec = hadBoardingSpec || fleet.some((ship) => captainSpecialization(ship, campaign.serviceRecords)?.id === 'boarding');
  const bounty = baseBounty > 0 && survivingBoardingSpec ? Math.ceil(baseBounty * 1.2) : baseBounty;

  const outcome = captured ? 'captured'
    : held ? 'held'
    : nodeLost ? 'lost'
    : defense ? 'held'
    : kind === 'alliance-win' || kind === 'draw' || kind === 'scenario-loss' ? 'lost'
    : abandoned ? 'abandoned'
    : 'retreated';
  const nextTurn = campaign.turn + 1;
  const result = {
    nodeId,
    battleId: engagementId ?? allocateBattleId(game.seed, campaign.turn),
    name: node?.name ?? nodeId,
    turn: nextTurn,
    outcome,
    kind,
    stardates: game.turn,
    hulls: fleet.length,
    prizes: Math.max(game.prizesTaken?.[FACTIONS.FEDERATION] ?? 0, isOp && game.operation?.result?.prizeRecovered ? 1 : 0),
    bounty,
    ...(defense ? { defense: true } : {}),
    ...(isOp ? { operation: true, operationId: campaign.battle.operationId ?? node?.operationId ?? 'rescue' } : {}),
  };
  const sector = captured || nodeLost
    ? {
      ...campaign.sector,
      nodes: campaign.sector.nodes.map((entry) => {
        if (entry.id !== nodeId) return entry;
        return { ...entry, owner: captured ? FACTIONS.FEDERATION : (attacker ?? entry.owner) };
      }),
    }
    : campaign.sector;
  const victory = captured && node?.column === SECTOR.columns - 1;
  const gain = (captured ? (SECTOR.captureCredits[node?.type] ?? 0) : 0) + bounty;

  const nemesisUpdate = updateCampaignNemesis(campaign, game, node, { won, outcome });
  let resolved = finalizeCampaignServiceRecords(campaign, {
    ...campaign,
    sector,
    fleet,
    credits: campaign.credits + gain,
    earned: (campaign.earned ?? 0) + gain,
    paidPrizes: [...(campaign.paidPrizes ?? []), ...newlyPaid],
    nemesis: nemesisUpdate.nemesis,
    turn: nextTurn,
    currentNode: nodeId,
    results: [...campaign.results, result],
    battle: null,
    threat: null,
    status: fleet.length === 0 || homeLost ? 'defeat' : victory ? 'victory' : 'active',
  }, result, game);

  for (const line of nemesisUpdate.newsLines) {
    resolved = withNews(resolved, nextTurn, line);
  }
  if (isOp && captured && resolved.status === 'active') {
    resolved = applyOperationConsequence(resolved, node, nextTurn);
  }
  if (resolved.status === 'active') {
    resolved = applyDamageControlPatches(resolved, damageControlIds);
  }
  return strategy && resolved.status === 'active' ? resolveStrategy(resolved, { onRecords, recordBattles }) : resolved;
};

/**
 * The player abandons the open battle: the node is ceded and the fleet carries
 * out as it stands.
 */
export const abandonEngagement = (campaign, options) => (campaign.battle ? resolveNodeBattle(campaign, { abandoned: true, ...options }) : campaign);

/** Step helper for headless objective-aware operation auto-resolution. */
const computeOperationSteps = (game, actor, goal) => {
  const cap = movementCapacity(game, actor);
  if (cap <= 0) return [];
  const dist = distance(actor, goal);
  if (dist < 0.5) return [];
  const fullLen = Math.min(cap, dist);
  const heading = Math.atan2(goal.y - actor.y, goal.x - actor.x);
  const grid = game.gridSize ?? 320;
  const steps = [];
  const seen = new Set();
  for (const scale of [1, 0.5]) {
    const len = fullLen * scale;
    for (const deg of [0, 30, -30, 60, -60, 90, -90]) {
      const rad = heading + (deg * Math.PI) / 180;
      let dx = Math.round(Math.cos(rad) * len);
      let dy = Math.round(Math.sin(rad) * len);
      while (Math.hypot(dx, dy) > cap) {
        if (Math.abs(dx) >= Math.abs(dy)) dx -= Math.sign(dx);
        else dy -= Math.sign(dy);
      }
      if (!dx && !dy) continue;
      const nx = actor.x + dx;
      const ny = actor.y + dy;
      if (nx < 1 || ny < 1 || nx > grid - 1 || ny > grid - 1) continue;
      const key = `${dx},${dy}`;
      if (seen.has(key)) continue;
      seen.add(key);
      steps.push({ type: 'move', dx, dy });
    }
  }
  return steps;
};

const runAutoPlayerAction = (game, action, onRecords, engagement) => {
  const applied = applyPlayerAction(game, action);
  if (applied.game === game) return { game, acted: false };
  if (applied.records?.length) {
    onRecords?.(applied.records, { ...engagement, battleId: applied.game.battleRecordState?.battleId });
  }
  return { game: ingestBattleServiceRecords(applied.game, applied.records ?? []), acted: true };
};

/** Objective-aware headless round for Campaign Operation nodes (`rescue`, `recovery`, `blockade`). */
const resolveOperationAutoRound = (startGame, onRecords, engagement) => {
  let game = startGame;
  const op = game.operation;
  const template = operationTemplateOf(game);
  const player = getShip(game, game.playerShipId);
  if (!player || !isActive(player)) {
    const resolved = withBattleRecords(game, (input) => resolveComputerTurns(input));
    if (resolved.records.length) onRecords?.(resolved.records, { ...engagement, battleId: resolved.result.battleRecordState?.battleId });
    return ingestBattleServiceRecords(resolved.result, resolved.records);
  }

  // 1. Issue standing orders (free actions) for wingmen & escorted/recovered hulls.
  for (const ship of game.ships) {
    if (ship.faction !== FACTIONS.FEDERATION || !isActive(ship) || ship.id === game.playerShipId || isDrone(ship)) continue;
    const currentOrder = game.orders?.[ship.id]?.type;
    if (op.primary !== 'pending') {
      if (currentOrder !== 'withdraw') {
        game = runAutoPlayerAction(game, { type: 'orders', shipId: ship.id, order: { type: 'withdraw' } }, onRecords, engagement).game;
      }
      continue;
    }
    if (template?.key === 'blockade') {
      if (ship.id === op.targetId && currentOrder !== 'withdraw') {
        game = runAutoPlayerAction(game, { type: 'orders', shipId: ship.id, order: { type: 'withdraw' } }, onRecords, engagement).game;
      } else if (ship.id !== op.targetId && currentOrder !== 'escort') {
        game = runAutoPlayerAction(game, { type: 'orders', shipId: ship.id, order: { type: 'escort', targetId: op.targetId } }, onRecords, engagement).game;
      }
    } else if (template?.key === 'recovery') {
      if (ship.id === op.targetId && currentOrder !== 'withdraw') {
        game = runAutoPlayerAction(game, { type: 'orders', shipId: ship.id, order: { type: 'withdraw' } }, onRecords, engagement).game;
      } else if (ship.id !== op.targetId && currentOrder !== 'escort') {
        game = runAutoPlayerAction(game, { type: 'orders', shipId: ship.id, order: { type: 'escort', targetId: game.playerShipId } }, onRecords, engagement).game;
      }
    } else if (template?.key === 'rescue' && ship.id !== op.targetId && currentOrder !== 'escort') {
      game = runAutoPlayerAction(game, { type: 'orders', shipId: ship.id, order: { type: 'escort', targetId: game.playerShipId } }, onRecords, engagement).game;
    }
  }

  // 2. Choose the player ship's objective-driven action.
  const actor = getShip(game, game.playerShipId);
  const target = getShip(game, op.targetId);
  const candidates = [];
  if (op.primary !== 'pending') {
    if (distance(actor, op.exit) > op.exit.radius) {
      candidates.push(...computeOperationSteps(game, actor, op.exit));
    }
    candidates.push({ type: 'pass' });
  } else if (template?.key === 'rescue') {
    const pair = maintainedTowPair(game, actor.id);
    if (pair?.target.id === op.targetId) {
      candidates.push(...computeOperationSteps(game, actor, op.exit));
    } else if (target && isActive(target) && target.faction === FACTIONS.FEDERATION) {
      const dist = distance(actor, target);
      if (dist >= 5 && dist <= weaponRange(game, actor, 'tractor') && systemUnits(actor, 'tractor') > 0 && systemUnits(actor, 'engines') > 0) {
        candidates.push({ type: 'tow-start', targetId: target.id });
      }
      if (dist <= weaponRange(game, actor, 'tractor') && systemUnits(actor, 'tractor') > 0) {
        candidates.push({ type: 'tractor', targetId: target.id, towardX: op.exit.x, towardY: op.exit.y });
      }
      const approach = { x: Math.max(op.exit.x + 18, target.x - 16), y: target.y };
      candidates.push(...computeOperationSteps(game, actor, approach));
    }
  } else if (template?.key === 'recovery') {
    if (target?.status === 'vacant') {
      const dist = distance(actor, target);
      if (dist <= sensorRange(game, actor, 'transporter') && actor.crew > 1 && systemUnits(actor, 'transporter') > 0) {
        candidates.push({ type: 'transport', targetId: target.id, amount: Math.min(20, actor.crew - 1) });
      }
      const stand = Math.max(6, Math.min(12, Math.floor(sensorRange(game, actor, 'transporter') * 0.6)));
      candidates.push(...computeOperationSteps(game, actor, { x: Math.max(op.exit.x + 18, target.x - stand), y: target.y }));
    } else if (target && target.faction === FACTIONS.FEDERATION && isActive(target)) {
      const pair = maintainedTowPair(game, actor.id);
      if (pair?.target.id === op.targetId) {
        candidates.push(...computeOperationSteps(game, actor, op.exit));
      } else {
        const dist = distance(actor, target);
        if (dist >= 5 && dist <= weaponRange(game, actor, 'tractor') && systemUnits(actor, 'tractor') > 0 && systemUnits(actor, 'engines') > 0) {
          candidates.push({ type: 'tow-start', targetId: target.id });
        }
        candidates.push(...computeOperationSteps(game, actor, op.exit));
      }
    } else if (target && isActive(target) && target.faction !== FACTIONS.FEDERATION) {
      if (distance(actor, target) <= weaponRange(game, actor, 'phasers') && systemUnits(actor, 'phasers') > 0) {
        candidates.push({ type: 'phasers', targetId: target.id });
      }
      candidates.push(...computeOperationSteps(game, actor, target));
    }
  } else if (template?.key === 'blockade') {
    const goal = actor.id === op.targetId ? op.exit : { x: op.exit.x, y: actor.y > op.exit.y ? Math.min(op.exit.y + 10, actor.y) : Math.max(op.exit.y - 10, actor.y) };
    if (distance(actor, op.exit) > op.exit.radius) {
      candidates.push(...computeOperationSteps(game, actor, goal));
    }
  }
  candidates.push({ type: 'pass' });

  let acted = false;
  for (const action of candidates) {
    const attempt = runAutoPlayerAction(game, action, onRecords, engagement);
    if (attempt.acted) {
      game = attempt.game;
      acted = true;
      break;
    }
  }
  if (!acted) {
    game = runAutoPlayerAction(game, { type: 'pass' }, onRecords, engagement).game;
  }
  if (!game.outcome && !game.operation?.result && (game.phase === 'computer' || game.playerActed?.move)) {
    const resolved = withBattleRecords(game, (input) => resolveComputerTurns(input));
    if (resolved.records.length) onRecords?.(resolved.records, { ...engagement, battleId: resolved.result.battleRecordState?.battleId });
    game = ingestBattleServiceRecords(resolved.result, resolved.records);
  }
  return game;
};

/**
 * Fights the current node (standard battle, defense, fortress, OR Campaign
 * Operation) to its outcome without the player. Deterministic per campaign seed.
 */
export const autoResolveNode = (campaign, nodeId, { maxStardates = 600, recordBattles = true, battleId, onRecords } = {}) => {
  const started = startNodeBattle(campaign, nodeId, { player: false, recordBattles, battleId });
  if (!started.battle) return started;
  let game = started.battle.game;
  const isOp = Boolean(started.battle.operation || isOperation(game));
  const cap = isOp ? Math.min(maxStardates, (game.operation?.withdrawalDeadline ?? 24) + 4) : maxStardates;
  while (!game.outcome && (!isOp || !game.operation?.result) && game.turn < cap) {
    game = isOp
      ? resolveOperationAutoRound(game, onRecords, { nodeId, kind: 'operation' })
      : resolveCampaignRound(game, onRecords, { nodeId, kind: 'node' });
  }
  return resolveNodeBattle({ ...started, battle: { ...started.battle, game } }, { onRecords, recordBattles });
};

/** The full headless stream is delivered before any UI/log retention limits. */
const resolveCampaignRound = (game, onRecords, engagement) => {
  const resolved = withBattleRecords(game, (input) => {
    const auto = resolveAutopilotTurn(input);
    return resolveComputerTurns(auto.game);
  });
  if (resolved.records.length) onRecords?.(resolved.records, { ...engagement, battleId: resolved.result.battleRecordState.battleId });
  return ingestBattleServiceRecords(resolved.result, resolved.records);
};

// --- Active Deep-Space Drift / Salvage Nodes ---

const DRIFT_ENCOUNTER_WEIGHTS = Object.freeze([
  ['salvage-credits', 3],
  ['derelict-hull', 2],
  ['merchant-convoy', 3],
  ['intel-cache', 2],
]);

const DRIFT_DERELICT_NAMES = Object.freeze([
  'Wayfarer', 'Kestrel', 'Caldera', 'Mistral', 'Sable', 'Peregrine', 'Halcyon', 'Verdant',
]);

/**
 * Resolves an active deep-space drift/salvage node:
 * - `'bypass'`: press straight through at 0 strategic turn cost.
 * - `'explore'`: spends 1 strategic turn (enemies take a strategic move) to
 *   inspect a deterministic seeded encounter (salvage credits, drifting
 *   derelict hull, stranded merchant convoy, or intel cache).
 */
export const resolveDriftNode = (campaign, choice, { strategy = true, onRecords, recordBattles = true } = {}) => {
  if (!driftAvailableHere(campaign) || !['explore', 'bypass'].includes(choice)) return campaign;
  let next = ensureCampaignServiceRecords(campaign);
  const node = nodeById(next.sector, next.currentNode);

  if (choice === 'bypass') {
    const outcome = { kind: 'bypass', summary: `Bypassed ${node.name} without stopping.` };
    const sector = {
      ...next.sector,
      nodes: next.sector.nodes.map((entry) => (entry.id === node.id ? { ...entry, drift: { resolved: true, choice: 'bypass', outcome } } : entry)),
    };
    return { ...next, sector };
  }

  const nextTurn = next.turn + 1;
  const rng = createRng(`${next.seed}:drift:${node.id}:${next.turn}`);
  const totalWeight = DRIFT_ENCOUNTER_WEIGHTS.reduce((sum, [, w]) => sum + w, 0);
  let roll = rng.next() * totalWeight;
  let encounterKind = DRIFT_ENCOUNTER_WEIGHTS[0][0];
  for (const [kind, weight] of DRIFT_ENCOUNTER_WEIGHTS) {
    roll -= weight;
    if (roll < 0) { encounterKind = kind; break; }
  }

  let outcome;
  if (encounterKind === 'salvage-credits') {
    const credits = rng.integer(8, 16);
    outcome = { kind: 'salvage-credits', credits, summary: `Salvaged ${credits} credits from wreckage adrift at ${node.name}.` };
    next = { ...next, credits: next.credits + credits, earned: (next.earned ?? 0) + credits };
  } else if (encounterKind === 'derelict-hull') {
    const hullKind = rng.pick(['scout', 'cruiser', 'interceptor']);
    const template = SHIP_TEMPLATES[hullKind];
    const originFaction = rng.pick(next.sector.enemies ?? [FACTIONS.AXIS]);
    const name = rng.pick(DRIFT_DERELICT_NAMES);
    const id = `vet-drift-${node.id}-${nextTurn}`;
    const shields = Math.max(10, Math.round(template.shields * 0.5));
    const crew = Math.max(minSafeCrew({ kind: hullKind }), Math.round(template.crew * 0.35));
    const systems = fullSystems(hullKind);
    const derelict = {
      id,
      name,
      kind: hullKind,
      className: template.className,
      originFaction,
      captain: rng.pick(CAPTAIN_NAMES),
      kills: 0,
      shotsFired: 0,
      shields,
      crew,
      systems,
      arcs: arcSplit(shields, FACTION_TRAITS[originFaction]?.arcWeights ?? ARC.weights),
      prize: { from: originFaction, by: 'salvage', byFaction: FACTIONS.FEDERATION, turn: nextTurn, times: 1 },
    };
    next = recordFleetJoining({ ...next, fleet: [...next.fleet, derelict] }, [id], 'salvage');
    const added = next.fleet.find((ship) => ship.id === id);
    const paidKey = added?.campaignShipId ?? id;
    next = { ...next, paidPrizes: [...(next.paidPrizes ?? []), paidKey] };
    outcome = {
      kind: 'derelict-hull',
      shipId: id,
      campaignShipId: added?.campaignShipId ?? null,
      hullKind,
      name,
      originFaction,
      summary: `Recovered drifting ${originFaction} ${template.className} ${name} at ${node.name} and crewed it into the fleet.`,
    };
  } else if (encounterKind === 'merchant-convoy') {
    const credits = rng.integer(6, 12);
    let patchedCount = 0;
    const fleet = next.fleet.map((record) => {
      const template = SHIP_TEMPLATES[record.kind];
      if (!template || record.shields >= template.shields) return record;
      patchedCount += 1;
      const shields = Math.min(template.shields, record.shields + 30);
      const originFaction = record.originFaction ?? record.prize?.from ?? FACTIONS.FEDERATION;
      return { ...record, shields, arcs: arcSplit(shields, FACTION_TRAITS[originFaction]?.arcWeights ?? ARC.weights) };
    });
    const grantedVoucher = patchedCount === 0;
    next = {
      ...next,
      fleet,
      credits: next.credits + credits,
      earned: (next.earned ?? 0) + credits,
      overhaulVouchers: (next.overhaulVouchers ?? 0) + (grantedVoucher ? 1 : 0),
    };
    outcome = {
      kind: 'merchant-convoy',
      credits,
      patchedCount,
      voucher: grantedVoucher,
      summary: grantedVoucher
        ? `Aided stranded merchant convoy at ${node.name} — earned ${credits} cr and +1 Dockyard Overhaul Voucher.`
        : `Aided stranded merchant convoy at ${node.name} — earned ${credits} cr and field shield tenders patched ${patchedCount} hull${patchedCount === 1 ? '' : 's'}.`,
    };
  } else {
    const forwardEnemies = (node.next ?? [])
      .map((id) => nodeById(next.sector, id))
      .filter((entry) => entry && entry.owner && entry.owner !== FACTIONS.FEDERATION);
    const targets = forwardEnemies.length ? forwardEnemies : [objectiveNodeOf(next.sector)].filter(Boolean);
    const intel = { ...(next.intel ?? {}) };
    const previews = {};
    for (const target of targets) {
      const preview = previewNodeBattle(next, target.id);
      if (preview) {
        intel[target.id] = preview;
        previews[target.id] = preview;
      }
    }
    const names = Object.values(previews).map((p) => p.name).join(', ') || 'forward systems';
    const conseq = {
      id: `drift-intel:${node.id}:${nextTurn}`,
      type: 'survey-intel',
      sourceNodeId: node.id,
      turn: nextTurn,
      targetNodeIds: Object.keys(previews),
      previews,
      summary: `Recovered telemetry cache at ${node.name} — revealed fleet & terrain at ${names}.`,
    };
    next = { ...next, intel, consequences: [...(next.consequences ?? []), conseq] };
    outcome = { kind: 'intel-cache', targetNodeIds: Object.keys(previews), summary: conseq.summary };
  }

  const sector = {
    ...next.sector,
    nodes: next.sector.nodes.map((entry) => (entry.id === node.id ? { ...entry, drift: { resolved: true, choice: 'explore', outcome } } : entry)),
  };
  next = withNews({ ...next, sector, turn: nextTurn }, nextTurn, outcome.summary);
  return strategy && next.status === 'active' ? resolveStrategy(next, { onRecords, recordBattles }) : next;
};

// --- Between-Battles Dockyard Economy, Scrap, Crew Transfer & Modular Refits ---

/** The undamaged complement of one subsystem on a hull kind. */
const baseUnits = (kind, system) => {
  const template = SHIP_TEMPLATES[kind];
  if (!template) return 0;
  if (system === 'reactor') return POWER.reactor[template.className] ?? 0;
  if (system === 'ion') return ION.carry[template.className] ?? 0;
  if (system === 'spread') return SPREAD.carry[template.className] ?? 0;
  return template.systems[system] ?? 0;
};

/** A full complement of subsystems for a kind, exactly as `createShip` builds it. */
const fullSystems = (kind) => {
  const template = SHIP_TEMPLATES[kind];
  const systems = { ...template.systems, reactor: POWER.reactor[template.className] ?? 0 };
  const ion = ION.carry[template.className] ?? 0;
  if (ion > 0) systems.ion = ion;
  const spread = SPREAD.carry[template.className] ?? 0;
  if (spread > 0) systems.spread = spread;
  return systems;
};

/** A commissioned hull's price: its round-19 point cost, in credits. */
export const hullPrice = (kind) => (LOADOUT.costs[kind] ?? 0) * CAMPAIGN_DOCKYARD.hullCreditPerPoint;

/**
 * Rebalanced repair price for one service (`'shields' | 'crew' | 'systems' | 'bay'`),
 * capped per class against `hullPrice(record.kind)` so repairing a battered
 * veteran is ALWAYS strictly cheaper than commissioning a fresh hull.
 */
export const repairCost = (record, service) => {
  const template = SHIP_TEMPLATES[record?.kind];
  if (!template) return 0;
  const price = hullPrice(record.kind);
  if (service === 'shields') {
    const missing = Math.max(0, template.shields - (record.shields ?? 0));
    if (missing <= 0) return 0;
    const cap = Math.max(1, Math.floor(price * CAMPAIGN_DOCKYARD.maxShieldShare));
    return Math.min(cap, Math.max(1, Math.ceil(missing * CAMPAIGN_DOCKYARD.shieldRate)));
  }
  if (service === 'crew') {
    const missing = Math.max(0, template.crew - (record.crew ?? 0));
    if (missing <= 0) return 0;
    const cap = Math.max(1, Math.floor(price * CAMPAIGN_DOCKYARD.maxCrewShare));
    return Math.min(cap, Math.max(1, Math.ceil(missing * CAMPAIGN_DOCKYARD.crewRate)));
  }
  if (service === 'systems') {
    const missing = Object.keys(record.systems ?? {})
      .reduce((total, system) => total + Math.max(0, baseUnits(record.kind, system) - (record.systems[system] ?? 0)), 0);
    if (missing <= 0) return 0;
    const cap = Math.max(1, Math.floor(price * CAMPAIGN_DOCKYARD.maxSystemShare));
    return Math.min(cap, Math.max(1, Math.ceil(missing * CAMPAIGN_DOCKYARD.systemRate)));
  }
  if (service === 'bay') return record.dronesLaunched ? CAMPAIGN_DOCKYARD.bay : 0;
  return 0;
};

/** Whether the fleet can work dockyard: Federation-held node, live campaign, no open battle. */
export const atDockyard = (campaign) => {
  const node = nodeById(campaign?.sector, campaign?.currentNode);
  return Boolean(node && node.owner === FACTIONS.FEDERATION && !campaign.battle && campaign.status === 'active');
};

/** Installed intact refit module IDs on a hull (derived authoritatively from above-base systems). */
export const installedRefitsOf = (record) => {
  if (!record?.systems) return [];
  const installed = [];
  for (const [refitId, refit] of Object.entries(REFITS)) {
    const count = Math.min(...Object.entries(refit.systems)
      .map(([system, units]) => Math.floor(Math.max(0, (record.systems[system] ?? 0) - baseUnits(record.kind, system)) / units)));
    for (let i = 0; i < count; i += 1) installed.push(refitId);
  }
  return installed;
};

const findFleetShip = (fleet, shipId) => fleet.find((entry) => entry.id === shipId || entry.campaignShipId === shipId) ?? null;

const isFederationFlagship = (record) => record?.id === 'vet-fed-flagship' || record?.id === 'fed-flagship';

/** Minimum safe operational crew retained by a donor hull (aligned with PRIZE.manningFloor). */
export const minSafeCrew = (record) => {
  const template = SHIP_TEMPLATES[record?.kind];
  return Math.max(1, Math.ceil((template?.crew ?? 40) * PRIZE.manningFloor));
};

/** Maximum crew transferable from `donor` to `recipient`. */
export const transferableCrew = (donor, recipient) => {
  if (!donor || !recipient || donor.id === recipient.id) return 0;
  const maxGive = Math.max(0, (donor.crew ?? 0) - minSafeCrew(donor));
  const cap = SHIP_TEMPLATES[recipient.kind]?.crew ?? recipient.crew ?? 0;
  const maxTake = Math.max(0, cap - (recipient.crew ?? 0));
  return Math.min(maxGive, maxTake);
};

/** Salvage payout `{ credits, voucher }` for scrapping/decommissioning a hull. */
export const scrapValue = (record) => {
  if (!record || !SHIP_TEMPLATES[record.kind]) return { credits: 0, voucher: false };
  const credits = Math.max(1, Math.round(hullPrice(record.kind) * CAMPAIGN_DOCKYARD.scrapCreditFraction));
  const pointCost = LOADOUT.costs[record.kind] ?? 0;
  const voucher = pointCost >= CAMPAIGN_DOCKYARD.scrapVoucherMinCost || installedRefitsOf(record).length > 0;
  return { credits, voucher };
};

/** Whether `shipId` may be scrapped/decommissioned at the current dockyard. */
export const canScrapShip = (campaign, shipId) => {
  if (!atDockyard(campaign) || (campaign.fleet?.length ?? 0) <= 1) return false;
  const target = findFleetShip(campaign.fleet, shipId);
  if (!target || isFederationFlagship(target)) return false;
  return true;
};

/**
 * Scrap / Decommission a surplus or captured non-flagship hull at dockyard for
 * ~50% hull budget salvage credits + optional free Overhaul Voucher on heavy
 * or refitted hulls.
 */
export const scrapShip = (campaign, shipId) => {
  if (!canScrapShip(campaign, shipId)) return campaign;
  const target = findFleetShip(campaign.fleet, shipId);
  const salvage = scrapValue(target);
  const fleet = campaign.fleet.filter((entry) => entry.id !== target.id);
  const updated = {
    ...campaign,
    fleet,
    credits: campaign.credits + salvage.credits,
    earned: (campaign.earned ?? 0) + salvage.credits,
    overhaulVouchers: (campaign.overhaulVouchers ?? 0) + (salvage.voucher ? 1 : 0),
  };
  return recordDockyardDecommission(campaign, updated, target, salvage);
};

/**
 * Safely shifts crew between docked Federation ships, keeping at least
 * `minSafeCrew(donor)` aboard the donor and not exceeding recipient capacity.
 */
export const transferCrew = (campaign, fromShipId, toShipId, amount) => {
  if (!atDockyard(campaign)) return campaign;
  const donor = findFleetShip(campaign.fleet, fromShipId);
  const recipient = findFleetShip(campaign.fleet, toShipId);
  const requested = Math.trunc(Number(amount) || 0);
  const moved = Math.min(requested, transferableCrew(donor, recipient));
  if (moved <= 0) return campaign;
  const fleet = campaign.fleet.map((entry) => {
    if (entry.id === donor.id) return { ...entry, crew: entry.crew - moved };
    if (entry.id === recipient.id) return { ...entry, crew: entry.crew + moved };
    return entry;
  });
  return recordDockyardTransfer(campaign, { ...campaign, fleet }, 'crew-transfer', {
    fromShipId: donor.id,
    toShipId: recipient.id,
    detail: { amount: moved, from: donor.name, to: recipient.name },
  });
};

/**
 * Lists every legal modular refit swap between docked Federation hulls (W2).
 */
export const availableRefitSwaps = (campaign) => {
  if (!atDockyard(campaign)) return [];
  const swaps = [];
  for (const donor of campaign.fleet) {
    for (const [refitId, refit] of Object.entries(REFITS)) {
      const hasModule = Object.entries(refit.systems)
        .every(([system, units]) => (donor.systems?.[system] ?? 0) - units >= baseUnits(donor.kind, system));
      if (!hasModule) continue;
      for (const recipient of campaign.fleet) {
        if (recipient.id === donor.id) continue;
        const fits = Object.entries(refit.systems)
          .every(([system, units]) => (recipient.systems?.[system] ?? 0) + units <= baseUnits(recipient.kind, system) + REFIT_OVER_TEMPLATE);
        if (!fits) continue;
        swaps.push({
          id: `swap:${donor.id}:${recipient.id}:${refitId}`,
          fromShipId: donor.id,
          toShipId: recipient.id,
          refitId,
          label: `Move ${refit.label}: ${donor.name} → ${recipient.name}`,
          cost: 0,
        });
      }
    }
  }
  return swaps;
};

/**
 * Moves an installed refit module from one docked Federation hull to another (W2).
 */
export const swapRefit = (campaign, fromShipId, toShipId, refitId) => {
  if (!atDockyard(campaign)) return campaign;
  const refit = REFITS[refitId];
  if (!refit) return campaign;
  const donor = findFleetShip(campaign.fleet, fromShipId);
  const recipient = findFleetShip(campaign.fleet, toShipId);
  if (!donor || !recipient || donor.id === recipient.id) return campaign;
  const hasModule = Object.entries(refit.systems)
    .every(([system, units]) => (donor.systems?.[system] ?? 0) - units >= baseUnits(donor.kind, system));
  const fits = Object.entries(refit.systems)
    .every(([system, units]) => (recipient.systems?.[system] ?? 0) + units <= baseUnits(recipient.kind, system) + REFIT_OVER_TEMPLATE);
  if (!hasModule || !fits) return campaign;
  const fleet = campaign.fleet.map((entry) => {
    if (entry.id === donor.id) {
      const systems = { ...entry.systems };
      for (const [system, units] of Object.entries(refit.systems)) systems[system] -= units;
      const refits = installedRefitsOf({ ...entry, systems });
      const { refits: _old, ...rest } = entry;
      return { ...rest, systems, ...(refits.length ? { refits } : {}) };
    }
    if (entry.id === recipient.id) {
      const systems = { ...entry.systems };
      for (const [system, units] of Object.entries(refit.systems)) systems[system] = (systems[system] ?? 0) + units;
      const refits = installedRefitsOf({ ...entry, systems });
      return { ...entry, systems, ...(refits.length ? { refits } : {}) };
    }
    return entry;
  });
  return recordDockyardTransfer(campaign, { ...campaign, fleet }, 'refit-swap', {
    fromShipId: donor.id,
    toShipId: recipient.id,
    detail: { refitId, label: refit.label, from: donor.name, to: recipient.name },
  });
};

/** Redeems 1 free Dockyard Overhaul Voucher on a docked damaged hull. */
export const useOverhaulVoucher = (campaign, shipId) => {
  const ship = findFleetShip(campaign?.fleet ?? [], shipId);
  if (!ship) return campaign;
  return buyDockyard(campaign, `voucher:${ship.id}`);
};

/**
 * The dockyard's standing offers, recomputed from the fleet on every read.
 */
export const dockyardOffers = (campaign) => {
  if (!atDockyard(campaign)) return [];
  const offers = [];
  const vouchers = campaign.overhaulVouchers ?? 0;
  for (const record of campaign.fleet) {
    const template = SHIP_TEMPLATES[record.kind];
    if (!template) continue;
    const missingShields = Math.max(0, template.shields - (record.shields ?? 0));
    if (missingShields > 0) {
      offers.push({
        id: `shields:${record.id}`,
        kind: 'shields',
        recordId: record.id,
        label: `Repair ${record.name}'s shields (+${missingShields})`,
        cost: repairCost(record, 'shields'),
      });
    }
    const missingCrew = Math.max(0, template.crew - (record.crew ?? 0));
    if (missingCrew > 0) {
      offers.push({
        id: `crew:${record.id}`,
        kind: 'crew',
        recordId: record.id,
        label: `Recrew ${record.name} (+${missingCrew})`,
        cost: repairCost(record, 'crew'),
      });
    }
    const missingUnits = Object.keys(record.systems ?? {})
      .reduce((total, system) => total + Math.max(0, baseUnits(record.kind, system) - (record.systems[system] ?? 0)), 0);
    if (missingUnits > 0) {
      offers.push({
        id: `systems:${record.id}`,
        kind: 'systems',
        recordId: record.id,
        label: `Overhaul ${record.name}'s systems (+${missingUnits} units)`,
        cost: repairCost(record, 'systems'),
      });
    }
    if (vouchers > 0 && (missingShields > 0 || missingCrew > 0 || missingUnits > 0 || record.dronesLaunched || record.scars?.length)) {
      offers.push({
        id: `voucher:${record.id}`,
        kind: 'voucher',
        recordId: record.id,
        label: `Free full overhaul (voucher) — ${record.name}`,
        cost: 0,
      });
    }
    for (const [refitId, refit] of Object.entries(REFITS)) {
      const fits = Object.entries(refit.systems)
        .every(([system, units]) => (record.systems?.[system] ?? 0) + units <= baseUnits(record.kind, system) + REFIT_OVER_TEMPLATE);
      if (fits) {
        offers.push({
          id: `refit:${record.id}:${refitId}`,
          kind: 'refit',
          recordId: record.id,
          refitId,
          label: `${refit.label} — ${record.name}`,
          cost: CAMPAIGN_DOCKYARD.refit,
        });
      }
    }
    if (record.dronesLaunched) {
      offers.push({
        id: `bay:${record.id}`,
        kind: 'bay',
        recordId: record.id,
        label: `Rebuild ${record.name}'s drone bay`,
        cost: repairCost(record, 'bay'),
      });
    }
  }
  const purchased = campaign.purchased ?? {};
  for (const kind of LOADOUT.classOrder) {
    const next = { ...purchased, [kind]: (purchased[kind] ?? 0) + 1 };
    if (fleetCost(next) <= LOADOUT.budget) {
      offers.push({
        id: `buy:${kind}`,
        kind: 'buy',
        classKind: kind,
        label: `Commission ${SHIP_TEMPLATES[kind].className} (${LOADOUT.costs[kind]} pt${LOADOUT.costs[kind] === 1 ? '' : 's'})`,
        cost: hullPrice(kind),
      });
    }
  }
  return offers;
};

/**
 * Spends credits (or an Overhaul Voucher) on one dockyard offer.
 */
export const buyDockyard = (campaign, offerId) => {
  const offer = dockyardOffers(campaign).find((entry) => entry.id === offerId);
  if (!offer || campaign.credits < offer.cost) return campaign;
  let purchased = campaign.purchased ?? {};
  let purchases = campaign.purchases ?? 0;
  let overhaulVouchers = campaign.overhaulVouchers ?? 0;
  let fleet = campaign.fleet;
  if (offer.kind === 'buy') {
    const kind = offer.classKind;
    const template = SHIP_TEMPLATES[kind];
    purchased = { ...purchased, [kind]: (purchased[kind] ?? 0) + 1 };
    const record = {
      id: `vet-bought-${kind}-${purchases + 1}`,
      name: SECTOR.reserveNames[purchases % SECTOR.reserveNames.length],
      kind,
      className: template.className,
      captain: null,
      kills: 0,
      shotsFired: 0,
      shields: template.shields,
      crew: template.crew,
      systems: fullSystems(kind),
      arcs: arcSplit(template.shields),
    };
    fleet = [...fleet, record];
    purchases += 1;
  } else {
    if (offer.kind === 'voucher') {
      if (overhaulVouchers <= 0) return campaign;
      overhaulVouchers -= 1;
    }
    fleet = campaign.fleet.map((record) => {
      if (record.id !== offer.recordId) return record;
      const template = SHIP_TEMPLATES[record.kind];
      const originFaction = record.originFaction ?? record.prize?.from ?? FACTIONS.FEDERATION;
      const arcWeights = FACTION_TRAITS[originFaction]?.arcWeights ?? ARC.weights;
      if (offer.kind === 'shields') return { ...record, shields: template.shields, arcs: arcSplit(template.shields, arcWeights) };
      if (offer.kind === 'crew') return { ...record, crew: template.crew };
      if (offer.kind === 'systems') {
        const systems = { ...record.systems };
        for (const system of Object.keys(systems)) systems[system] = Math.max(systems[system], baseUnits(record.kind, system));
        const { scars, ...refurbished } = { ...record, systems };
        return refurbished;
      }
      if (offer.kind === 'voucher') {
        const systems = { ...record.systems };
        for (const system of Object.keys(systems)) systems[system] = Math.max(systems[system], baseUnits(record.kind, system));
        const { scars, dronesLaunched, ...refurbished } = {
          ...record,
          shields: template.shields,
          arcs: arcSplit(template.shields, arcWeights),
          crew: template.crew,
          systems,
        };
        return refurbished;
      }
      if (offer.kind === 'refit') {
        const systems = { ...record.systems };
        for (const [system, units] of Object.entries(REFITS[offer.refitId].systems)) systems[system] = (systems[system] ?? 0) + units;
        const refits = installedRefitsOf({ ...record, systems });
        return { ...record, systems, ...(refits.length ? { refits } : {}) };
      }
      if (offer.kind === 'bay') {
        const { dronesLaunched, ...rest } = record;
        return rest;
      }
      return record;
    });
  }
  return recordDockyardService(
    campaign,
    { ...campaign, fleet, credits: campaign.credits - offer.cost, spent: (campaign.spent ?? 0) + offer.cost, purchased, purchases, overhaulVouchers },
    offer,
  );
};

// --- Topology-Aware Enemy Strategic Layer, Home Defense & Report ---

const withOwner = (campaign, nodeId, owner) => ({
  ...campaign.sector,
  nodes: campaign.sector.nodes.map((entry) => (entry.id === nodeId ? { ...entry, owner } : entry)),
});

const withNews = (campaign, turn, text) => ({ ...campaign, news: [...(campaign.news ?? []), { turn, text }] });

/** Enemy factions holding at least one star-map neighbor of `nodeId`. */
const adjacentEnemyFactions = (sector, nodeId, excludeOwner = null) => {
  const factions = new Set();
  for (const neighborId of neighborsOf(sector, nodeId)) {
    const neighbor = nodeById(sector, neighborId);
    if (neighbor?.owner && neighbor.owner !== FACTIONS.FEDERATION && neighbor.owner !== excludeOwner) {
      factions.add(neighbor.owner);
    }
  }
  return [...factions];
};

/**
 * A raided captured node the fleet is NOT standing on is defended headless by
 * its garrison.
 */
const garrisonHolds = (campaign, node, attacker, { onRecords, recordBattles = true } = {}) => {
  let game = createGame({
    seed: battleSeed(campaign.seed, `${node.id}:raid:${campaign.turn}`),
    reimagined: true,
    loadout: {
      factions: [FACTIONS.FEDERATION, attacker],
      budgets: { [FACTIONS.FEDERATION]: SECTOR.strategy.garrisonBudget, [attacker]: SECTOR.strategy.raidBudget },
      fleets: { [FACTIONS.FEDERATION]: normalizeFleetSpec(LOADOUT.defaultFleet, SECTOR.strategy.garrisonBudget) },
      xanadu: false,
    },
  });
  const battleId = allocateBattleId(game.seed);
  if (recordBattles) game = enableBattleRecords(game, { battleId });
  while (!game.outcome && game.turn < 600) {
    game = resolveCampaignRound(game, onRecords, { nodeId: node.id, kind: 'garrison' });
  }
  return { holds: (game.outcome?.kind ?? 'timeout') === 'federation-win', game, battleId };
};

/**
 * Topology-aware enemy strategic layer (Stream 5): enemies MUST follow
 * star-map adjacency (`neighborsOf`) for contests, seizing unclaimed nodes,
 * frontier raids, and strikes on Xanadu — eliminating teleporting col-3 raids
 * onto Xanadu and making front-line garrisons genuinely strategic.
 */
export const resolveStrategy = (campaign, { onRecords, recordBattles = true } = {}) => {
  if (campaign.status !== 'active' || campaign.threat || campaign.battle) return campaign;
  const rng = createRng(`${campaign.seed}:sector-strategy:${campaign.turn}`);
  if (rng.next() >= SECTOR.strategy.chance) return campaign;
  const enemies = campaign.sector.enemies ?? [];
  const home = homeNodeOf(campaign.sector);
  const nodes = campaign.sector.nodes;
  const categories = [];

  const contestable = nodes
    .filter((entry) => enemies.length > 1 && entry.owner && entry.owner !== FACTIONS.FEDERATION && entry.id !== home?.id)
    .map((entry) => ({ node: entry, attackers: adjacentEnemyFactions(campaign.sector, entry.id, entry.owner) }))
    .filter((item) => item.attackers.length > 0);
  if (contestable.length) categories.push(['contest', contestable]);

  const empties = nodes
    .filter((entry) => !entry.owner)
    .map((entry) => ({ node: entry, attackers: adjacentEnemyFactions(campaign.sector, entry.id) }))
    .filter((item) => item.attackers.length > 0);
  if (empties.length) categories.push(['empty', empties]);

  const raidable = nodes
    .filter((entry) => entry.owner === FACTIONS.FEDERATION && entry.id !== home?.id)
    .map((entry) => ({ node: entry, attackers: adjacentEnemyFactions(campaign.sector, entry.id) }))
    .filter((item) => item.attackers.length > 0);
  if (raidable.length) categories.push(['raid', raidable]);

  if (home) {
    const homeAttackers = adjacentEnemyFactions(campaign.sector, home.id);
    if (homeAttackers.length > 0) categories.push(['home', [{ node: home, attackers: homeAttackers }]]);
  }

  if (!categories.length) return campaign;
  const total = categories.reduce((sum, [name]) => sum + (SECTOR.strategy.weights[name] ?? 0), 0);
  let roll = rng.next() * total;
  let [category, candidates] = categories[categories.length - 1];
  for (const [name, list] of categories) {
    roll -= SECTOR.strategy.weights[name] ?? 0;
    if (roll < 0) {
      [category, candidates] = [name, list];
      break;
    }
  }
  const { node, attackers } = rng.pick(candidates);
  const attacker = rng.pick(attackers);
  const turn = campaign.turn;
  if (category === 'contest') {
    return withNews({ ...campaign, sector: withOwner(campaign, node.id, attacker) }, turn, `${attacker} seize ${node.name} from ${node.owner}.`);
  }
  if (category === 'empty') {
    return withNews({ ...campaign, sector: withOwner(campaign, node.id, attacker) }, turn, `${attacker} occupy ${node.name}.`);
  }
  if (category === 'home' || campaign.currentNode === node.id) {
    const recalled = category === 'home' ? { ...campaign, currentNode: home.id } : campaign;
    return withNews(
      { ...recalled, threat: { nodeId: node.id, attacker } },
      turn,
      category === 'home'
        ? `${attacker} strike at Xanadu — the fleet is recalled home to defend it.`
        : `${attacker} raid ${node.name} — the fleet stands to defend it.`,
    );
  }
  const { holds, game, battleId } = garrisonHolds(campaign, node, attacker, { onRecords, recordBattles });
  const resolved = withNews(
    holds ? campaign : { ...campaign, sector: withOwner(campaign, node.id, attacker) },
    turn,
    holds
      ? `The garrison of ${node.name} beats off the ${attacker} raid.`
      : `${attacker} take ${node.name} from its garrison.`,
  );
  return finalizeCampaignServiceRecords(campaign, resolved, {
    nodeId: node.id, name: node.name, turn, battleId, defense: true,
    kind: game.outcome?.kind ?? 'timeout', outcome: holds ? 'held' : 'lost', bounty: 0, stardates: game.turn,
  }, game, { scope: 'garrison' });
};

/**
 * The campaign report: graded off the summaries the save already keeps, plus
 * Stream 5 living-sector summary metrics (vouchers, consequences, nemesis, specialists).
 */
export const campaignReport = (campaign) => {
  const results = campaign.results ?? [];
  const count = (outcome) => results.filter((result) => result.outcome === outcome).length;
  return {
    status: campaign.status ?? 'active',
    turns: campaign.turn ?? 0,
    battles: results.length,
    captured: count('captured'),
    held: count('held'),
    lost: count('lost'),
    retreated: count('retreated'),
    abandoned: count('abandoned'),
    defenses: results.filter((result) => result.defense).length,
    operations: results.filter((result) => result.operation).length,
    nodesHeld: (campaign.sector?.nodes ?? []).filter((node) => node.owner === FACTIONS.FEDERATION).length,
    nodesTotal: (campaign.sector?.nodes ?? []).length,
    credits: campaign.credits ?? 0,
    earned: campaign.earned ?? 0,
    spent: campaign.spent ?? 0,
    prizes: results.reduce((total, result) => total + (result.prizes ?? 0), 0),
    bounties: results.reduce((total, result) => total + (result.bounty ?? 0), 0),
    hulls: (campaign.fleet ?? []).length,
    vouchers: campaign.overhaulVouchers ?? 0,
    consequences: (campaign.consequences ?? []).length,
    nemesis: campaign.nemesis
      ? {
        name: campaign.nemesis.name,
        captain: campaign.nemesis.captain,
        faction: campaign.nemesis.faction,
        className: campaign.nemesis.className,
        status: campaign.nemesis.status,
        kills: campaign.nemesis.kills ?? 0,
        scars: campaign.nemesis.scars?.length ?? 0,
      }
      : null,
    aces: (campaign.fleet ?? [])
      .filter((record) => (record.kills ?? 0) >= ACE_KILLS)
      .map((record) => `${record.captain ?? record.name} (${record.kills} kills)`),
    specialists: (campaign.fleet ?? [])
      .map((record) => {
        const spec = captainSpecialization(record, campaign.serviceRecords);
        return spec ? `${record.captain ?? record.name} (${spec.label})` : null;
      })
      .filter(Boolean),
  };
};
