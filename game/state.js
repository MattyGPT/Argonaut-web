import {
  ACE_KILLS,
  ALERT_THRESHOLDS,
  ARC,
  ARCS,
  CAPTAIN_NAMES,
  DOCKING,
  DRONE_MODES,
  ENCOUNTERS,
  ENGINE_MOVE_PER_UNIT,
  FACTIONS,
  FACTION_IDS,
  FACTION_TRAITS,
  GRID_SIZE,
  ION,
  LOADOUT,
  LOG_LIMIT,
  MANEUVER,
  MISS_CHANCE,
  MOVE,
  NEUTRAL_FACTION,
  PERSONALITIES,
  POWER,
  POWER_SINKS,
  PRIZE,
  RANGES,
  REIMAGINED_GRID_SIZE,
  REIMAGINED_SELF_DESTRUCT_SCALE,
  SCAR,
  SCENARIOS,
  SCENARIO_IDS,
  SENSORS,
  SHIP_NAMES,
  SHIP_TEMPLATES,
  SPREAD,
  STANCE,
  STANCES,
  STARBASE_BLAST_RADIUS,
  STARTING_FORMATIONS,
  STRATEGY,
  SYSTEM_RANGE_PER_UNIT,
  TERRAIN,
  TRACTOR_PULL_PER_UNIT,
  VENDETTA,
  VOLATILE,
  XANADU_POSITION,
} from './constants.js';
import { createRng } from './rng.js';

const SHIP_ROSTER = Object.freeze([
  ['flagship', 'battle-cruiser'],
  ['cruiser-1', 'cruiser'],
  ['cruiser-2', 'cruiser'],
  ['cruiser-3', 'cruiser'],
  ['scout', 'scout'],
]);

/**
 * Fleet loadout (round 19, Reimagined). A fleet spec is a class → count map
 * that always includes the mandatory single flagship. `normalizeFleetSpec` is
 * the permissive gate every spec passes through — the panel, a save prefill,
 * and the AI draws all produce legal specs, but `createGame` never trusts its
 * input: counts floor to whole numbers, the budget binds in class order (the
 * later a class sits in `LOADOUT.classOrder`, the sooner it is trimmed), and
 * the hull cap is absolute. A classic war reads none of this and
 * keeps the fixed 21-hull roster byte-identical; a composed Reimagined fleet's
 * placement draws ride the main stream, which parity never bound.
 */
export const fleetCost = (spec) => LOADOUT.classOrder.reduce((total, kind) => total + (spec?.[kind] ?? 0) * LOADOUT.costs[kind], 0);

export const fleetHulls = (spec) => LOADOUT.classOrder.reduce((total, kind) => total + (spec?.[kind] ?? 0), 0);

export const normalizeFleetSpec = (spec, budget = LOADOUT.budget) => {
  const out = { 'battle-cruiser': 1 };
  let spent = LOADOUT.costs['battle-cruiser'];
  let hulls = 1;
  for (const kind of LOADOUT.classOrder) {
    if (kind === 'battle-cruiser') continue;
    const cost = LOADOUT.costs[kind];
    // Clamp the request to what actually fits: the remaining budget buys this
    // many, and the hull cap binds — whichever is tighter. (Checking one hull at
    // a time would wave a whole over-budget class through.)
    const affordable = Math.max(0, Math.floor((budget - spent) / cost));
    const count = Math.min(Math.max(0, Math.trunc(Number(spec?.[kind]) || 0)), affordable, LOADOUT.maxHulls - hulls);
    if (count > 0) {
      out[kind] = count;
      spent += count * cost;
      hulls += count;
    }
  }
  return out;
};

/**
 * One AI alliance's seeded fleet draw: picks classes by its doctrine archetype's
 * weights until the budget or the hull cap binds, so every legal budget yields a
 * fleet that fights like its alliance — Axis swarms cheap gunboats, Bloc stands
 * on an artillery line, Cabal leans on carriers. Consumes only the
 * `${seed}:loadouts` sub-stream (the captains pattern), so ship positions and
 * the vendetta pick stay on their own draws.
 */
const drawAiFleet = (rng, faction, budget) => {
  const weights = LOADOUT.archetypes[faction] ?? {};
  const spec = { 'battle-cruiser': 1 };
  let spent = LOADOUT.costs['battle-cruiser'];
  let hulls = 1;
  for (;;) {
    const options = LOADOUT.classOrder.filter((kind) => kind !== 'battle-cruiser'
      && (weights[kind] ?? 0) > 0
      && spent + LOADOUT.costs[kind] <= budget
      && hulls < LOADOUT.maxHulls);
    if (options.length === 0) break;
    const totalWeight = options.reduce((total, kind) => total + weights[kind], 0);
    let roll = rng.next() * totalWeight;
    let picked = options[options.length - 1];
    for (const kind of options) {
      roll -= weights[kind];
      if (roll < 0) { picked = kind; break; }
    }
    spec[picked] = (spec[picked] ?? 0) + 1;
    spent += LOADOUT.costs[picked];
    hulls += 1;
  }
  return spec;
};

/**
 * The roster slots a spec fields, in `LOADOUT.classOrder`: the flagship keeps
 * its id, a lone class keeps its bare id (`fed-scout`, exactly as the round-18
 * roster had it), and multiples number from 1 (`fed-cruiser-2`). Names follow
 * the slot index into `SHIP_NAMES`, so the default spec reproduces the round-18
 * fleet exactly — ids, names, and placement draw order.
 */
const rosterFromSpec = (spec) => {
  const slots = [];
  for (const kind of LOADOUT.classOrder) {
    const count = kind === 'battle-cruiser' ? 1 : (spec?.[kind] ?? 0);
    for (let index = 0; index < count; index += 1) {
      const suffix = kind === 'battle-cruiser' ? 'flagship' : (count === 1 ? kind : `${kind}-${index + 1}`);
      slots.push([suffix, kind]);
    }
  }
  return slots;
};

/**
 * The full default war: every alliance live on the default budget fielding the
 * default fleet, Xanadu spawned — the panel's reset, and tests that need
 * stable ids.
 */
export const defaultLoadout = () => ({
  budgets: Object.fromEntries(Object.values(FACTIONS).map((faction) => [faction, LOADOUT.budget])),
  fleets: Object.fromEntries(Object.values(FACTIONS).map((faction) => [faction, { ...LOADOUT.defaultFleet }])),
  factions: [...Object.values(FACTIONS)],
  xanadu: true,
});

/**
 * The alliances a war is fought between (round 19b): the player's Federation
 * always fights — Captain Jason needs a flag to fly — plus at least one enemy.
 * A list naming no enemy (or no list at all) falls back to the four-alliance
 * war. The order is always the canonical FACTIONS order, so the seeded AI draws
 * and the placement stream stay deterministic per seed + loadout.
 */
const resolveFactions = (requested) => {
  const all = Object.values(FACTIONS);
  if (!Array.isArray(requested)) return all;
  const picked = all.filter((faction) => faction === FACTIONS.FEDERATION || requested.includes(faction));
  return picked.some((faction) => faction !== FACTIONS.FEDERATION) ? picked : all;
};

/**
 * Resolves the war's loadout: budgets clamped to the panel bounds, the
 * Federation — and any alliance given an explicit spec — normalized, and every
 * other live AI alliance drawn on the seeded sub-stream. Deterministic per
 * seed + loadout, and the sub-stream never touches the war's own RNG.
 */
const resolveLoadout = (seed, loadout, factions) => {
  const rng = createRng(`${seed}:loadouts`);
  const budgets = {};
  const fleets = {};
  for (const faction of factions) {
    const requested = Number(loadout?.budgets?.[faction]);
    budgets[faction] = Number.isFinite(requested)
      ? Math.min(LOADOUT.maxBudget, Math.max(LOADOUT.minBudget, Math.trunc(requested)))
      : LOADOUT.budget;
    const given = loadout?.fleets?.[faction];
    if (given) fleets[faction] = normalizeFleetSpec(given, budgets[faction]);
    else if (faction === FACTIONS.FEDERATION) fleets[faction] = normalizeFleetSpec(LOADOUT.defaultFleet, budgets[faction]);
    else fleets[faction] = drawAiFleet(rng, faction, budgets[faction]);
  }
  return { budgets, fleets };
};

export const createShip = ({ id, name, faction, kind, x, y, reimagined }) => {
  const template = SHIP_TEMPLATES[kind];
  // A Reimagined hull carries a reactor subsystem; a classic one does
  // not, so their damage lottery — and every calibrated figure — is untouched. The
  // ion/EMP emitter (round 22a) and the spread torpedo tubes (round 22c) are
  // Reimagined-only too, and only the classes in `ION.carry` / `SPREAD.carry` field
  // them — a hull that carries none never gets the key at all, so its console
  // readout and damage lottery stay clean.
  const ionUnits = reimagined ? (ION.carry[template.className] ?? 0) : 0;
  const spreadUnits = reimagined ? (SPREAD.carry[template.className] ?? 0) : 0;
  const systems = reimagined
    ? {
      ...template.systems,
      reactor: POWER.reactor[template.className] ?? 0,
      ...(ionUnits > 0 ? { ion: ionUnits } : {}),
      ...(spreadUnits > 0 ? { spread: spreadUnits } : {}),
    }
    : { ...template.systems };
  // Directional shields (round 23) & Asymmetric faction hardware (Stream 4):
  // a Reimagined ship of the line carries the weighted arc breakdown of its pool
  // (using its builder's arc weights, e.g. Axis 1.3x fore / 0.7x aft) and tracks
  // `originFaction` so captured prizes inherit their builder's signature trait.
  // A classic hull never gains either field, so its serialized shape and every
  // reader of `shields` stay byte-identical.
  const arcWeights = reimagined ? (FACTION_TRAITS[faction]?.arcWeights ?? ARC.weights) : ARC.weights;
  const arcs = reimagined && kind !== 'drone' ? arcSplit(template.shields, arcWeights) : null;

  return {
    id,
    name,
    faction,
    ...(reimagined ? { originFaction: faction } : {}),
    className: template.className,
    x,
    y,
    status: 'active',
    shields: template.shields,
    crew: template.crew,
    systems,
    tractorBy: null,
    kills: 0,
    shotsFired: 0,
    shotsTaken: 0,
    collisions: 0,
    ...(arcs ? { arcs, facing: 0 } : {}),
    // Battle scarring (P3): the frame's own memory of what reached it. Reimagined
    // only, for the same reason `arcs` is — a classic hull never gains the key, so
    // its serialized shape and every reader of it stay byte-identical. A drone
    // carries scarring too: it has no arcs, so its marks are unaimed, but it is a
    // frame that gets shot at all the same.
    ...(reimagined ? { scars: [] } : {}),
  };
};

/**
 * A carrier's fighter drone (round 20, Reimagined): spawned at runtime when the
 * bay launches, never part of a roster. Rides the ships array like every hull —
 * so targeting, combat, terrain, fog, reports, and the minimap all see it — with
 * a deterministic id and name off its carrier, a `droneOf` link the escort AI
 * and the capture rules read, and no captain (assignCaptains runs at createGame
 * only, and there is nobody aboard). Crew 0 means the damage lottery can never
 * leave it `vacant`: a drone dies straight to wreckage and is structurally
 * unprizeable.
 */
export const spawnDrone = (carrier, index, x, y) => ({
  ...createShip({
    id: `${carrier.id}-drone-${index}`,
    name: `${carrier.name} D${index}`,
    faction: carrier.faction,
    kind: 'drone',
    x,
    y,
    reimagined: true,
  }),
  originFaction: carrier.originFaction ?? carrier.faction,
  droneOf: carrier.id,
  droneIndex: index,
});

/** Whether a hull is an uncrewed fighter drone rather than a ship of the line. */
export const isDrone = (ship) => ship?.className === 'Drone';

/** The carrier's complement still flying, in launch order. */
export const dronesOf = (game, carrierId) => game.ships
  .filter((ship) => ship.droneOf === carrierId && isActive(ship))
  .sort((a, b) => (a.droneIndex ?? 0) - (b.droneIndex ?? 0));

/**
 * Whether a carrier's bay is already empty: it launched its one complement this
 * war (the flag), or drones of its id exist at all (the fallback an old save
 * needs — a mid-war game serialized before the flag existed still has its
 * drones on the field, and they are never rebuilt).
 */
export const hasLaunchedDrones = (game, carrier) => Boolean(carrier?.dronesLaunched)
  || game.ships.some((ship) => ship.droneOf && ship.droneOf === carrier?.id);

/**
 * Whether a hull is a neutral merchant rather than a warship (round 24). The
 * `neutral` stamp — not the faction string — is the mark, because a SEIZED
 * merchant keeps its Merchant class but joins the captor's alliance and must
 * count as an ordinary hull from that moment. Neutrals never hold a faction in
 * the war: the outcome, surrender, relay, targeting, and threat reads all skip
 * them, exactly like drones.
 */
export const isNeutral = (ship) => Boolean(ship?.neutral);

const rngFraction = (rng, [min, max]) => min + rng.next() * (max - min);

/**
 * Builds one random-encounter hull (round 24, Reimagined): a derelict ghost
 * ship, a stranded Federation hull broadcasting distress, or a neutral merchant
 * passing through. Every draw — class, name, condition, the derelict's ghost
 * alliance, the heading it drifts on — comes from the caller's
 * `${seed}:encounters:<turn>` sub-stream, so arrivals are deterministic per
 * seed and no existing stream shifts. The `encounter` record stamps what it is
 * and when it arrived (the merchant's departure clock reads it); old saves
 * simply carry no hulls with one.
 */
export const spawnEncounter = (game, type, x, y, rng) => {
  const turn = game.turn;
  const facing = rng.integer(0, 359);
  if (type === 'neutral') {
    return {
      ...createShip({
        id: `enc-${turn}-merchant`,
        name: rng.pick(ENCOUNTERS.names.neutral),
        faction: NEUTRAL_FACTION,
        kind: 'merchant',
        x,
        y,
        reimagined: true,
      }),
      neutral: true,
      captain: rng.pick(CAPTAIN_NAMES),
      facing,
      encounter: { type, turn },
    };
  }
  if (type === 'distress') {
    const kind = rng.pick(ENCOUNTERS.distressClasses);
    const template = SHIP_TEMPLATES[kind];
    const shields = Math.max(1, Math.round(template.shields * rngFraction(rng, ENCOUNTERS.distressShields)));
    const crew = Math.max(1, Math.round(template.crew * rngFraction(rng, ENCOUNTERS.distressCrew)));
    const hull = createShip({
      id: `enc-${turn}-distress`,
      name: rng.pick(ENCOUNTERS.names.distress),
      faction: FACTIONS.FEDERATION,
      kind,
      x,
      y,
      reimagined: true,
    });
    return {
      ...hull,
      shields,
      crew,
      arcs: arcSplit(shields, FACTION_TRAITS[hull.faction]?.arcWeights ?? ARC.weights),
      systems: { ...hull.systems, engines: 0 },
      captain: rng.pick(CAPTAIN_NAMES),
      facing,
      encounter: { type, turn },
    };
  }
  const kind = rng.pick(ENCOUNTERS.derelictClasses);
  const template = SHIP_TEMPLATES[kind];
  const shields = Math.max(0, Math.round(template.shields * rngFraction(rng, ENCOUNTERS.derelictShields)));
  const hull = createShip({
    id: `enc-${turn}-derelict`,
    name: rng.pick(ENCOUNTERS.names.derelict),
    faction: rng.pick(Object.values(FACTIONS)),
    kind,
    x,
    y,
    reimagined: true,
  });
  const systems = {};
  for (const [name, units] of Object.entries(hull.systems)) {
    systems[name] = rng.integer(0, Math.floor(units * ENCOUNTERS.derelictSystems));
  }
  return {
    ...hull,
    shields,
    crew: 0,
    status: 'vacant',
    systems,
    arcs: arcSplit(shields, FACTION_TRAITS[hull.faction]?.arcWeights ?? ARC.weights),
    tractorBy: null,
    facing,
    encounter: { type, turn },
  };
};

const randomPosition = (rng, faction, regional, occupied, gridSize, deployment = 0) => {
  // Regional formations are pinned in 100-unit space; scale them onto the actual
  // field so a Reimagined war spreads them across the wider map. At gridSize 100
  // the scale is 1, so a classic war places every hull exactly as before.
  // Reserve slice: a Reimagined war rotates the four corner sectors on its own
  // `${seed}:deployment` stream, so the convergence axis and the terrain each
  // wing spawns into vary per seed — the same war story never opens on the same
  // diagonal twice. Classic keeps deployment 0 and the original corners.
  const scale = gridSize / GRID_SIZE;
  const order = Object.values(FACTIONS);
  const regionFaction = regional && deployment > 0
    ? order[(order.indexOf(faction) + deployment) % order.length]
    : faction;
  const bounds = regional
    ? {
      x: STARTING_FORMATIONS[regionFaction].x.map((value) => Math.round(value * scale)),
      y: STARTING_FORMATIONS[regionFaction].y.map((value) => Math.round(value * scale)),
    }
    : { x: [1, gridSize - 1], y: [1, gridSize - 1] };

  let position;
  do {
    position = {
      x: rng.integer(bounds.x[0], bounds.x[1]),
      y: rng.integer(bounds.y[0], bounds.y[1]),
    };
  } while (occupied.has(`${position.x},${position.y}`));

  occupied.add(`${position.x},${position.y}`);
  return position;
};

const createFleet = (faction, rng, regional, occupied, gridSize, reimagined, spec, deployment = 0) => (reimagined && spec ? rosterFromSpec(spec) : SHIP_ROSTER).map(([suffix, kind], index) => {
  const position = randomPosition(rng, faction, regional, occupied, gridSize, deployment);
  const factionId = FACTION_IDS[faction];
  return createShip({
    id: `${factionId}-${suffix}`,
    name: SHIP_NAMES[faction][index],
    faction,
    kind,
    reimagined,
    ...position,
  });
});

/**
 * The recording-only fleet spec a carried fleet fields (sector campaign, round
 * 26b): class → count straight off the records. It never feeds the roster or
 * `normalizeFleetSpec` — a carried fleet is WON, not budgeted (round 17's rule),
 * so prizes may exceed any budget and a captured second battle cruiser is legal.
 */
const specFromRecords = (records) => records.reduce((spec, record) => ({ ...spec, [record.kind]: (spec[record.kind] ?? 0) + 1 }), {});

/**
 * The player's carried fleet (sector campaign, round 26b). A node battle fields
 * the Federation from fleet records instead of a spec: each record builds a hull
 * through the ordinary `createShip` — so the class template, reactor, ion/spread
 * carries, and default arcs are all constructed fresh — and then the carried
 * wounds and history override it (shields, crew, every subsystem unit, arcs,
 * captain, kills, shots fired, the prize record, a carrier's spent complement).
 * Placement draws on the same seeded stream, in record order. Shields clamp to
 * the template pool, a crewed hull keeps at least 1 crew, and carried arcs must
 * sum to the carried shields or they are re-split (the round-23 invariant).
 * Absent records, no war reads any of this — see `createGame`'s veterans path.
 */
const createVeteranFleet = (records, rng, regional, occupied, gridSize, deployment = 0) => records.map((record) => {
  const position = randomPosition(rng, FACTIONS.FEDERATION, regional, occupied, gridSize, deployment);
  const hull = createShip({
    id: record.id,
    name: record.name,
    faction: FACTIONS.FEDERATION,
    kind: record.kind,
    reimagined: true,
    ...position,
  });
  const shields = Math.max(0, Math.min(Math.round(record.shields ?? hull.shields), hull.shields));
  const crew = Math.max(1, Math.min(Math.round(record.crew ?? hull.crew), hull.crew));
  const originFaction = record.originFaction ?? record.prize?.from ?? FACTIONS.FEDERATION;
  const arcWeights = FACTION_TRAITS[originFaction]?.arcWeights ?? ARC.weights;
  const carriedArcs = record.arcs
    && Object.values(record.arcs).reduce((sum, value) => sum + value, 0) === shields
    ? { ...record.arcs }
    : null;
  return {
    ...hull,
    originFaction,
    shields,
    crew,
    systems: { ...hull.systems, ...record.systems },
    kills: record.kills ?? 0,
    shotsFired: record.shotsFired ?? 0,
    ...(hull.arcs ? { arcs: carriedArcs ?? arcSplit(shields, arcWeights) } : {}),
    // Carried scarring (P3) goes back through the same clamp every other reader
    // uses, so a record from an older save — or a hand-edited one — cannot smuggle
    // an unbounded or malformed list onto a fresh hull. Absent marks mean a clean
    // frame, which is what `createShip` already gave it.
    ...(hull.scars ? { scars: scarsOf({ scars: record.scars }) } : {}),
    ...(record.captain ? { captain: record.captain } : {}),
    ...(record.prize ? { prize: { ...record.prize } } : {}),
    ...(record.dronesLaunched ? { dronesLaunched: true } : {}),
  };
});

/**
 * Captain names shuffled on their own seeded stream. Keeping it separate from the
 * war's RNG means ship positions and the vendetta pick come out exactly as they did
 * before captains existed.
 */
const assignCaptains = (seed, count) => {
  const rng = createRng(`${seed}:captains`);
  const deck = [...CAPTAIN_NAMES];
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const swap = rng.integer(0, index);
    [deck[index], deck[swap]] = [deck[swap], deck[index]];
  }
  return Array.from({ length: count }, (_, index) => deck[index % deck.length]);
};

/**
 * War strategies (engagement-shape slice 1): each alliance in the war draws
 * battle / relays / raid on its own seeded stream, independently per alliance,
 * so the same seed replays the same strategic picture and no other stream
 * shifts. Only the factions actually fighting draw — a two-alliance war never
 * reads the absent ones' strategies.
 */
const drawStrategies = (seed, factions) => {
  const rng = createRng(`${seed}:strategy`);
  const entries = Object.entries(STRATEGY.weights);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  return Object.fromEntries(factions.map((faction) => {
    let roll = rng.integer(1, total);
    for (const [id, weight] of entries) {
      roll -= weight;
      if (roll <= 0) return [faction, id];
    }
    return [faction, entries[0][0]];
  }));
};

/**
 * The strategy an alliance drew this war (engagement-shape slice 1). A classic
 * war, an old save without the field, and an alliance absent from the draw all
 * read `battle` — the original concentration behavior — so every reader of the
 * doctrine stays total.
 */
export const strategyFor = (game, faction) => (game?.reimagined ? (game.strategies?.[faction] ?? 'battle') : 'battle');

/**
 * Terrain placement (Argonaut Reimagined, Phase 2). Features are drawn on their own
 * seeded stream — `${seed}:terrain`, the same pattern as captains — so ship positions
 * and the vendetta pick stay byte-identical. Centers sit inside `edgeMargin` of the
 * field edge, keep `xanaduClearance` between the feature's *edge* and the starbase
 * (so the dockyard is never buried in a hazard), and stay `minSeparation` apart from
 * every other center so features never concentrically stack. Mild edge overlap is
 * allowed and interesting. Rejection sampling is bounded so a pathological seed skips
 * a feature rather than hanging; on the 240-unit field placement always succeeds.
 * Each feature may carry a drift velocity `v` — reserved and unused in Phase 2 (Q7:
 * storms are fixed for now, drifting switchable on later without reworking the model).
 */
const TERRAIN_MAX_ATTEMPTS = 400;

/**
 * The capturable relay nodes (round 16): `relayCount` mirrored pairs — one point
 * drawn off-center, its mirror through the starbase is the partner — so the two
 * nodes are always equidistant from Xanadu and from each alliance's corner of the
 * field, and never stack on the dockyard. Same constraints as the hazards (in
 * bounds, edge clear of Xanadu, minimum center separation); the pair is re-drawn
 * until both endpoints satisfy them.
 */
const placeRelays = (rng, gridSize, xanadu, features, count = TERRAIN.relayCount, extraSeed = null) => {
  const edge = TERRAIN.edgeMargin;
  const radius = TERRAIN.relayRadius;
  const clear = (point, existing = features, minSep = TERRAIN.minSeparation) => point.x >= edge && point.x <= gridSize - edge
    && point.y >= edge && point.y <= gridSize - edge
    && distance(point, xanadu) >= radius + TERRAIN.xanaduClearance
    && existing.every((other) => distance(point, other) >= minSep);
  let relays = [];
  for (let attempt = 0; attempt < TERRAIN_MAX_ATTEMPTS; attempt += 1) {
    const first = { x: rng.integer(edge, gridSize - edge), y: rng.integer(edge, gridSize - edge) };
    const second = { x: 2 * xanadu.x - first.x, y: 2 * xanadu.y - first.y };
    if (!clear(first) || !clear(second)) continue;
    relays = [first, second].map((point, index) => ({
      id: `relay-${index + 1}`,
      type: 'relay',
      x: point.x,
      y: point.y,
      radius,
    }));
    break;
  }
  if (count > relays.length) {
    // Extra relays (e.g. `relay-dominance` 3rd node) draw on their own seeded
    // sub-stream so default 2-relay terrain stays byte-identical.
    const extraRng = createRng(`${extraSeed ?? 'sector'}:relays-extra`);
    const combined = [...features, ...relays];
    while (relays.length < count) {
      let placed = null;
      for (const sep of [TERRAIN.minSeparation, radius * 2, 0]) {
        for (let attempt = 0; attempt < TERRAIN_MAX_ATTEMPTS; attempt += 1) {
          const candidate = { x: extraRng.integer(edge, gridSize - edge), y: extraRng.integer(edge, gridSize - edge) };
          if (!clear(candidate, combined, sep)) continue;
          placed = {
            id: `relay-${relays.length + 1}`,
            type: 'relay',
            x: candidate.x,
            y: candidate.y,
            radius,
          };
          break;
        }
        if (placed) break;
      }
      if (!placed) break;
      relays.push(placed);
      combined.push(placed);
    }
  }
  return relays;
};

/**
 * Deterministic Solar Flare schedule for opt-in Volatile Space (Stream 5).
 * Fires every 7-9 stardates and is telegraphed 2 stardates ahead so captains
 * can anticipate shield-regen pauses and +4u ion storm ring surges.
 */
export const solarFlareForTurn = (seed, turn = 1, prior = null) => {
  const [minStep, maxStep] = VOLATILE.flareInterval;
  let cycle = prior?.cycle ?? 0;
  let nextTurn = prior?.nextTurn ?? null;
  if (nextTurn === null) {
    nextTurn = createRng(`${seed}:volatile:flare:${cycle}`).integer(minStep, maxStep);
  }
  while (turn > nextTurn) {
    cycle += 1;
    nextTurn += createRng(`${seed}:volatile:flare:${cycle}`).integer(minStep, maxStep);
  }
  const warningTurn = Math.max(1, nextTurn - VOLATILE.flareWarningLead);
  const phase = turn === nextTurn ? 'active' : turn >= warningTurn ? 'warning' : 'calm';
  const active = phase === 'active';
  return {
    cycle,
    nextTurn,
    warningTurn,
    phase,
    turnsUntil: Math.max(0, nextTurn - turn),
    active,
    stormExpand: active ? VOLATILE.flareStormExpand : 0,
  };
};

const generateTerrain = (seed, gridSize, xanadu, { relayCount = TERRAIN.relayCount, volatileSpace = false } = {}) => {
  const rng = createRng(`${seed}:terrain`);
  const features = [];
  const edge = TERRAIN.edgeMargin;
  for (const [type, count] of Object.entries(TERRAIN.counts)) {
    const [minRadius, maxRadius] = TERRAIN.radius[type];
    for (let index = 1; index <= count; index += 1) {
      for (let attempt = 0; attempt < TERRAIN_MAX_ATTEMPTS; attempt += 1) {
        const candidate = {
          id: `${type}-${index}`,
          type,
          x: rng.integer(edge, gridSize - edge),
          y: rng.integer(edge, gridSize - edge),
          radius: rng.integer(minRadius, maxRadius),
        };
        if (distance(candidate, xanadu) < candidate.radius + TERRAIN.xanaduClearance) continue;
        if (features.some((other) => distance(candidate, other) < TERRAIN.minSeparation)) continue;
        features.push(candidate);
        break;
      }
    }
  }
  // Opt-in Volatile Space (Stream 5): activate the reserved `feature.v` drift
  // velocity hook on nebulae and ion storms (1-2 u/stardate) on its own stream.
  const hazards = volatileSpace
    ? (() => {
      const vRng = createRng(`${seed}:volatile`);
      return features.map((feature) => {
        if (!VOLATILE.driftingTypes.includes(feature.type)) return feature;
        const speed = VOLATILE.driftMin + vRng.next() * (VOLATILE.driftMax - VOLATILE.driftMin);
        const angle = vRng.next() * Math.PI * 2;
        const vx = Math.round(Math.cos(angle) * speed * 100) / 100;
        const vy = Math.round(Math.sin(angle) * speed * 100) / 100;
        return { ...feature, v: { x: vx, y: vy } };
      });
    })()
    : features;
  // The relays draw AFTER the hazards, on the same stream, so a seed charts the
  // same hazard geography it did before the objectives existed.
  return [...hazards, ...placeRelays(rng, gridSize, xanadu, hazards, relayCount, seed)];
};

export const createGame = ({ seed = 'xanadu', regional = false, sound = false, scenario = 'annihilation', precision = false, reimagined = false, realtime = false, volatileSpace = false, loadout = null } = {}) => {
  const normalizedSeed = String(seed);
  // Reimagined owns fleet command, doctrine, dockyards, and expansion scenarios.
  // Real-time movement uses the same ruleset and implies Reimagined.
  const isRealtime = Boolean(realtime);
  const isReimagined = Boolean(reimagined) || isRealtime;
  // Volatile Space is strictly opt-in and Reimagined-only so calibrated
  // Classic and default Reimagined baselines stay untouched when off.
  const isVolatile = isReimagined && Boolean(volatileSpace);
  // Reserve slice measured and rejected a regional default (four variants:
  // corner boxes converge as one mass per alliance — largest engagement 0.59-
  // 0.60, concurrent fights 1.8-1.9, nearest-ally gap 20-21, Bloc 40-50% —
  // against the scattered default's 0.52 / 2.9 / 32 / 32.4%: the interleaved
  // opening is what seeds the multi-front mid-war). Scatter stays the default
  // and every calibration row keeps its basis; regional remains the player's
  // opt-in, and there its sectors rotate per seed.
  const regionalOn = Boolean(regional);
  const gridSize = isReimagined ? REIMAGINED_GRID_SIZE : GRID_SIZE;
  const rng = createRng(normalizedSeed);
  const xanaduPosition = {
    x: Math.round(XANADU_POSITION.x * (gridSize / GRID_SIZE)),
    y: Math.round(XANADU_POSITION.y * (gridSize / GRID_SIZE)),
  };
  const occupied = new Set([`${xanaduPosition.x},${xanaduPosition.y}`]);
  // A scenario is a Reimagined option; a classic war always fights to annihilation.
  const scenarioId = isReimagined && SCENARIO_IDS.includes(scenario) ? scenario : 'annihilation';
  // Force customization (round 19b): a Reimagined war picks which alliances fight
  // — the Federation always, plus at least one enemy — and whether Xanadu spawns.
  // Hold Xanadu needs its base, so that scenario forces the starbase on. A classic
  // war reads neither option and keeps its fixed four-alliance,
  // 21-hull, starbase-defended shape byte-identical.
  const factions = isReimagined ? resolveFactions(loadout?.factions) : Object.values(FACTIONS);
  const spawnXanadu = !isReimagined || loadout?.xanadu !== false || scenarioId === 'defend-xanadu';
  // The sector campaign's carried fleet (round 26b): `loadout.veterans` is a list
  // of fleet records a previous battle carried out, and it REPLACES the Federation
  // spec path — the roster is the records themselves, never budget-limited (prizes
  // are won, not budgeted). Absent records, everything below behaves exactly as it
  // did before the campaign existed: this is the one createGame touch the campaign
  // layer makes, and it is inert in every single war.
  const veterans = isReimagined && Array.isArray(loadout?.veterans) && loadout.veterans.length
    ? loadout.veterans
    : null;
  // The fleet loadout (round 19): a Reimagined war's alliances are composed from
  // their budgets — the Federation from the panel's spec (or the round-18
  // default), the AI alliances drawn on their own seeded sub-stream. A classic
  // war resolves none of it and fields the fixed roster.
  const drawnLoadout = isReimagined ? resolveLoadout(normalizedSeed, loadout, factions) : null;
  const resolvedLoadout = drawnLoadout
    ? {
      ...drawnLoadout,
      fleets: veterans
        ? { ...drawnLoadout.fleets, [FACTIONS.FEDERATION]: specFromRecords(veterans) }
        : drawnLoadout.fleets,
      factions,
      xanadu: spawnXanadu,
    }
    : null;
  // Reserve slice: the deployment rotation — which corner sector each alliance
  // opens in — on its own seeded stream, Reimagined only, so a seed replays the
  // same opening and no other stream shifts.
  const deployment = isReimagined ? createRng(`${normalizedSeed}:deployment`).integer(0, Object.values(FACTIONS).length - 1) : 0;
  const fleets = factions.flatMap((faction) => (veterans && faction === FACTIONS.FEDERATION
    ? createVeteranFleet(veterans, rng, regionalOn, occupied, gridSize, deployment)
    : createFleet(faction, rng, regionalOn, occupied, gridSize, isReimagined, resolvedLoadout?.fleets?.[faction] ?? null, deployment)));
  // Xanadu is optional in a Reimagined war (round 19b): without it there is no
  // dockyard, no radio relay, and withdraw runs to the fleet centroid. The center
  // point stays reserved for placement, and the relay nodes still mirror through
  // where the base would have stood.
  const xanadu = spawnXanadu
    ? createShip({
      id: 'xanadu',
      name: 'Xanadu',
      faction: FACTIONS.FEDERATION,
      kind: 'starbase',
      reimagined: isReimagined,
      ...xanaduPosition,
    })
    : null;
  // Stream 5: in Reimagined, the vendetta hunter is drawn from ANY non-drone
  // enemy warship (not only enemy flagships) so scanning enemy fleets actually
  // matters; Classic keeps enemyFlagships byte-identically.
  const enemyFlagships = fleets.filter((ship) => ship.id.endsWith('-flagship') && ship.faction !== FACTIONS.FEDERATION);
  const enemyWarships = fleets.filter((ship) => ship.faction !== FACTIONS.FEDERATION && !isDrone(ship) && !isNeutral(ship) && !isImmovable(ship));
  const vendettaPool = isReimagined && enemyWarships.length > 0 ? enemyWarships : enemyFlagships;
  const roster = xanadu ? [...fleets, xanadu] : fleets;
  // Directional shields (round 23): every Reimagined hull opens facing its nearest
  // foe at placement — deterministic off the seeded positions, no RNG draw. A
  // classic roster is left exactly as created.
  const oriented = isReimagined
    ? roster.map((ship) => {
      const foe = roster
        .filter((other) => other.faction !== ship.faction && isActive(other))
        .sort((a, b) => distance(ship, a) - distance(ship, b) || a.id.localeCompare(b.id))[0];
      return foe ? { ...ship, facing: Math.round(bearingDeg(ship, foe)) } : ship;
    })
    : roster;
  const captains = assignCaptains(normalizedSeed, roster.length);
  const vendettaShipId = rng.pick(vendettaPool).id;
  // Scenario-aware strategies (Stream 5): `defend-xanadu` guarantees at least
  // one enemy alliance opens on `raid`; `relay-dominance` ensures AI fleets
  // contest the 3 relay nodes. Standard annihilation keeps `drawStrategies` verbatim.
  let strategies = isReimagined ? drawStrategies(normalizedSeed, factions) : null;
  if (strategies && scenarioId === 'defend-xanadu') {
    const enemyFactions = factions.filter((faction) => faction !== FACTIONS.FEDERATION);
    if (enemyFactions.length > 0 && !enemyFactions.some((faction) => strategies[faction] === 'raid')) {
      const raider = createRng(`${normalizedSeed}:defend-raid`).pick(enemyFactions);
      strategies = { ...strategies, [raider]: 'raid' };
    }
  } else if (strategies && scenarioId === 'relay-dominance') {
    const enemyFactions = factions.filter((faction) => faction !== FACTIONS.FEDERATION);
    const desired = Math.min(2, enemyFactions.length);
    let relaying = enemyFactions.filter((faction) => strategies[faction] === 'relays');
    if (relaying.length < desired) {
      const rRng = createRng(`${normalizedSeed}:relay-dom-strategy`);
      const nextStrategies = { ...strategies };
      const pool = enemyFactions.filter((faction) => nextStrategies[faction] !== 'relays');
      while (relaying.length < desired && pool.length > 0) {
        const idx = rRng.integer(0, pool.length - 1);
        const picked = pool.splice(idx, 1)[0];
        nextStrategies[picked] = 'relays';
        relaying.push(picked);
      }
      strategies = nextStrategies;
    }
  }
  const relayCount = scenarioId === 'relay-dominance'
    ? (SCENARIOS['relay-dominance'].relayCount ?? 3)
    : TERRAIN.relayCount;
  // Campaign command continuity (round 26b): when the flagship fell in an earlier
  // battle, the conn carries to the strongest surviving hull (shields + crew, ties
  // in record order) — the between-battles version of the in-battle command
  // transfer. A single war never reads this and keeps `fed-flagship`.
  const veteranCommandId = veterans
    ? [...veterans].sort((a, b) => ((b.shields ?? 0) + (b.crew ?? 0)) - ((a.shields ?? 0) + (a.crew ?? 0)))[0]?.id ?? null
    : null;

  // Battle record identity is attached at app/campaign entry, outside this pure
  // seeded factory. Reconstructing a fixture here must remain deterministic.
  return {
    seed: normalizedSeed,
    regional: regionalOn,
    sound: Boolean(sound),
    // Reimagined owns expansion systems and the wider tactical field.
    reimagined: isReimagined,
    // Real-time movement (Phase 8, round 30): hulls integrate through space on a
    // fixed sub-timestep between stardate boundaries instead of appearing at their
    // endpoint. Implies `reimagined`. Off by default and absent in old saves, so
    // every reader treats a falsy flag as the turn-based war it has always been.
    realtime: isRealtime,
    // Round 31 + Stream 5: the real-time sim clock — fractional elapsed
    // stardates, one stardate per integer crossing — plus separate weapon
    // (`readyAt`) and utility (`utilityReadyAt`) command cooldown maps. Absent
    // outside a real-time war and in older saves, so readers default cleanly.
    ...(isRealtime ? { simTime: 0, readyAt: {}, utilityReadyAt: {} } : {}),
    // Opt-in Volatile Space mutator (Stream 5): omitted when off so calibrated
    // Classic and default Reimagined states keep zero extra keys.
    ...(isVolatile ? { volatileSpace: true, solarFlare: solarFlareForTurn(normalizedSeed, 1) } : {}),
    // The tactical field, in map units. 100 for a classic war; wider for
    // a Reimagined one. Absent in old saves, so every reader defaults to GRID_SIZE.
    gridSize,
    // Precision fire: called phaser shots and the power dial, for the player's
    // volleys only. Off by default, so a classic war plays exactly as calibrated.
    precision: Boolean(precision),
    phase: 'player',
    turn: 1,
    playerShipId: veteranCommandId ?? 'fed-flagship',
    vendettaShipId,
    scenario: scenarioId,
    // The hunt objective keeps its own reference, since boarding the hunter clears
    // vendettaShipId and the war would otherwise forget what it was about.
    objectiveShipId: scenarioId === 'hunt-the-vendetta' ? vendettaShipId : null,
    ...(scenarioId === 'prize-war' ? {
      prizeScores: Object.fromEntries(factions.map((faction) => [faction, 0])),
      prizeDocked: Object.fromEntries(factions.map((faction) => [faction, []])),
    } : {}),
    ...(scenarioId === 'relay-dominance' ? {
      relayControl: Object.fromEntries(factions.map((faction) => [faction, 0])),
    } : {}),
    randomStep: 0,
    // A carried veteran keeps the captain it fought under (round 26b); every other
    // hull — in any single war, byte-identically — is dealt one off the captains
    // stream, whose consumption this never shifts.
    ships: oriented.map((ship, index) => ({ ...ship, captain: ship.captain ?? captains[index] })),
    // Standing fleet orders, and orders still travelling because the radio could
    // not reach the ship that received them. Both are empty in a classic war.
    orders: {},
    pendingOrders: {},
    // Maneuver-and-volley volleys queued at the stardate boundary (slice 3):
    // shipId -> the volley action a composite maneuver carries. Resolved in
    // the shared boundary chain so both presentations fire the identical
    // volley from the identical post-maneuver point; empty otherwise and
    // absent in old saves, so every reader defaults to {}.
    pendingVolleys: {},
    // Hulls the player has scanned, which is what reveals who captains them.
    scanned: {},
    // The one-time dockyard refit each hull has taken, if any.
    refits: {},
    // Per-hull reactor power allocation (shipId -> sink -> points), Reimagined only.
    // Empty by default; a hull with no stored allocation runs its class default.
    power: {},
    // Per-hull combat stance (shipId -> stance), Reimagined only (round 21). Empty
    // by default; a hull with no stored stance runs its doctrine default (AI) or
    // neutral (the player's command ship), and old saves tolerate its absence.
    stances: {},
    // Per-hull shield-arc focus (shipId -> arc name), Reimagined only (round 23).
    // Empty by default; a hull with no stored focus recovers its weakest arc first,
    // and old saves tolerate the field's absence.
    arcFocus: {},
    // The living battlefield: seeded terrain features ({ id, type, x, y, radius, v? }),
    // Reimagined only. A classic war carries an empty list, and old saves
    // may lack the field entirely, so every reader defaults to [].
    terrain: isReimagined ? generateTerrain(normalizedSeed, gridSize, xanaduPosition, { relayCount, volatileSpace: isVolatile }) : [],
    // Which alliance holds each relay node (relayId -> faction), Reimagined only.
    // Resolved in the computer phase like the dockyard; empty until someone ends a
    // stardate on a node, and absent in old saves, so every reader defaults to {}.
    held: {},
    // Per-alliance war strategy (engagement-shape slice 1): battle / relays /
    // raid drawn on `${seed}:strategy`, Reimagined only — null in a classic war
    // and absent in old saves, so `strategyFor` defaults every reader to
    // 'battle' and the doctrine stays byte-identical there.
    strategies,
    // Reserve slice: the corner-sector rotation this war deployed under (0 in
    // classic and old saves, which read the original corners).
    deployment,
    // How many prize captains have been dealt (round 17), advancing the
    // `${seed}:prizes` sub-stream. Never incremented outside a Reimagined war, and
    // absent in old saves, so every reader defaults to 0.
    prizeDraws: 0,
    // Cumulative captures per alliance (round 17), for the battle report's
    // "prizes taken" line — the per-ship record only remembers the LAST capture,
    // so a recapture would otherwise erase the history. Reimagined only; absent in
    // old saves, so every reader defaults to {}.
    prizesTaken: {},
    // The composed forces this war fights with (round 19): per-faction budgets
    // and fleet specs, Reimagined only — null in a classic war, and
    // absent in old saves, so the New game panel pre-fill defaults safely.
    loadout: resolvedLoadout,
    outcome: null,
  };
};

export const getShip = (game, id) => game.ships.find((ship) => ship.id === id);

/** Whether a hull is still in the fight. */
export const isActive = (ship) => ship?.status === 'active';

/**
 * Whether the player no longer has the conn: resigned to the autopilot, or the
 * Federation is out of a war the remaining alliances are still fighting. Either
 * way the rounds play themselves out and the player watches.
 */
export const isSpectator = (game) => Boolean(game.resigned || game.commandLost);

/**
 * Whether a hull is far too massive for a tractor beam to budge. A starbase is
 * anchored and out-masses anything afloat, so no beam — friendly or enemy — can
 * tow it, and it never ends up held by a tractor lock.
 */
export const isImmovable = (ship) => ship?.className === 'Starbase';

export const getLivingShips = (game) => game.ships.filter((ship) => ship.status !== 'destroyed');

export const distance = (first, second) => Math.hypot(first.x - second.x, first.y - second.y);

/**
 * Effective radius of a terrain feature (Stream 5): during an active Solar
 * Flare in Volatile Space, ion storm outer rings expand by `+4` units while
 * base geometry stays intact so they normalize cleanly when the flare passes.
 */
export const effectiveFeatureRadius = (game, feature) => {
  if (!feature) return 0;
  if (feature.type === 'ion-storm' && game?.volatileSpace && game?.solarFlare?.active) {
    return feature.radius + (game.solarFlare.stormExpand ?? VOLATILE.flareStormExpand);
  }
  return feature.radius;
};

/**
 * The terrain feature containing a point, or null. Terrain helpers are pure data
 * reads: a classic war carries `terrain: []` (and an old save may lack
 * the field), so they answer null/false there without ever checking the mode flag.
 * Overlapping features resolve to the first match in generation order.
 */
export const terrainAt = (game, point) => (game?.terrain ?? []).find((feature) => distance(point, feature) <= effectiveFeatureRadius(game, feature)) ?? null;

/** Whether a point sits inside a terrain feature, optionally of a given type. */
export const insideFeature = (game, point, type) => (game?.terrain ?? [])
  .some((feature) => (type ? feature.type === type : true) && distance(point, feature) <= effectiveFeatureRadius(game, feature));

/** Shortest distance from a point to the segment a→b. */
const pointSegmentDistance = (point, a, b) => {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const span = dx * dx + dy * dy;
  const t = span === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / span));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
};

/**
 * Whether the straight shot line a→b crosses a terrain feature, optionally of a
 * given type — the cover test (15c) a volley through an asteroid field fails.
 * An endpoint inside the feature counts as crossing it. Like the other terrain
 * helpers this is a pure data read, so it is always false outside a Reimagined
 * war and the calibrated miss rate is untouched.
 */
export const segmentCrossesFeature = (game, a, b, type) => (game?.terrain ?? [])
  .some((feature) => (type ? feature.type === type : true) && pointSegmentDistance(feature, a, b) <= feature.radius);

/**
 * The Federation hull command should shift to. Xanadu out-masses every ship afloat,
 * so ranking on raw strength alone handed command to an immobile starbase — no move,
 * no hyperspace — and froze the mid-game. Prefer a hull that can still maneuver, and
 * fall back to the strongest of whatever is left only when nothing can move. Drones
 * are never candidates (round 20): there is nobody aboard to take the conn, so a
 * fleet reduced to drones is a fleet that has lost its command ship for good.
 */
export const strongestFederation = (game, excludeId) => {
  const candidates = game.ships
    .filter((ship) => ship.status === 'active' && ship.faction === FACTIONS.FEDERATION && ship.id !== excludeId && !isDrone(ship));
  const mobile = candidates.filter((ship) => systemUnits(ship, 'engines') > 0);
  const pool = mobile.length > 0 ? mobile : candidates;
  return [...pool].sort((a, b) => (b.shields + b.crew) - (a.shields + a.crew) || a.id.localeCompare(b.id))[0];
};

const TEMPLATE_BY_CLASS = Object.freeze(Object.fromEntries(
  Object.values(SHIP_TEMPLATES).map((template) => [template.className, template]),
));

const templateFor = (ship) => (ship?.className ? TEMPLATE_BY_CLASS[ship.className] : undefined);

export const shieldCapacity = (ship) => templateFor(ship)?.shields ?? ship?.shields ?? 0;
export const crewCapacity = (ship) => templateFor(ship)?.crew ?? ship?.crew ?? 0;
export const systemUnits = (ship, system) => Math.max(0, ship?.systems?.[system] ?? 0);
export const systemRange = (ship, system) => systemUnits(ship, system) * (SYSTEM_RANGE_PER_UNIT[system] ?? 0);
/**
 * How far a hull may move per stardate. Scales with the size of the field so a
 * Reimagined war crosses its wider map in about the same number of turns as a
 * classic war crosses the 100-unit one; at the default `GRID_SIZE` the factor is 1
 * and the figure is exactly the calibrated one. `enginesEff` is the power-management
 * multiplier for the engines sink (1 outside a Reimagined war, so parity holds).
 */
export const engineCapacity = (ship, gridSize = GRID_SIZE, enginesEff = 1, scaleCap = null) => systemUnits(ship, 'engines') * ENGINE_MOVE_PER_UNIT
  * (scaleCap ? Math.min(gridSize / GRID_SIZE, scaleCap) : gridSize / GRID_SIZE) * enginesEff;

/**
 * Signature faction hardware trait (Stream 4, Reimagined only). Derived from
 * `ship.originFaction` so captured prizes inherit their builder's hardware.
 * Always null for Classic hulls (which carry no `originFaction`) or when `game`
 * is explicitly non-Reimagined. Old Reimagined saves without `originFaction`
 * fall back to `ship.prize?.from ?? ship.faction`.
 */
export const factionTrait = (ship, game = null) => {
  if (!ship || (game && !game.reimagined)) return null;
  if (ship.originFaction) return FACTION_TRAITS[ship.originFaction] ?? null;
  if (game?.reimagined) return FACTION_TRAITS[ship.prize?.from ?? ship.faction] ?? null;
  return null;
};

/** Helm turn rate (degrees/stardate) for a Reimagined hull, honoring faction traits. */
export const turnRateOf = (game, ship) => {
  if (!game?.reimagined) return MANEUVER.turnRate;
  return factionTrait(ship, game)?.turnRate ?? MANEUVER.turnRate;
};

/** Effective weapon or tractor range for a hull, honoring Reimagined faction traits. */
export const weaponRange = (game, ship, type) => {
  const base = type === 'tow-start' ? RANGES.tractor : (RANGES[type] ?? null);
  if (base === null || !game?.reimagined) return base;
  const trait = factionTrait(ship, game);
  if (!trait) return base;
  if (type === 'phasers') return base + (trait.phaserRangeBonus ?? 0);
  if (type === 'tractor' || type === 'tow-start') return base + (trait.tractorRangeBonus ?? 0);
  return base;
};

/** Effective tractor pull distance per stardate, including reactor power and faction trait. */
export const tractorPullOf = (game, ship) => {
  const pullMult = game?.reimagined ? (factionTrait(ship, game)?.tractorPullMultiplier ?? 1) : 1;
  return Math.round(systemUnits(ship, 'tractor') * TRACTOR_PULL_PER_UNIT * powerEffect(game, ship, 'tractor') * pullMult * 100) / 100;
};

/** Operations decouple engine travel from world bounds; ordinary rules stay exact. */
export const movementCapacity = (game, ship) => {
  const effectiveness = powerEffect(game, ship, 'engines');
  const capacity = game.reimagined && game.operation?.version === 1
    ? systemUnits(ship, 'engines') * ENGINE_MOVE_PER_UNIT * game.operation.movementScale * effectiveness
    : engineCapacity(ship, game.gridSize ?? GRID_SIZE, effectiveness, game.reimagined ? MOVE.scaleCap : null);
  const pair = maintainedTowPair(game, ship.id);
  if (pair?.tug.id !== ship.id) return capacity;
  const pull = tractorPullOf(game, ship);
  // Tractor Slingshot (Stream 4): when towing an operational friendly hull with
  // `slingshot: true`, its working engines combine with the tug's tractor pull
  // (capped by the tug's own drive speed) so fast cruisers/scouts can sling
  // slower artillery hulls across the field. Standard rescue/maintained tows keep
  // the exact tractor-pull speed limit.
  if (pair.link.slingshot && systemUnits(pair.target, 'engines') > 0 && powerEffect(game, pair.target, 'engines') > 0) {
    const fieldScale = game.operation?.version === 1 ? game.operation.movementScale : (game.gridSize ?? GRID_SIZE) / GRID_SIZE;
    const passengerSpeed = game.operation?.version === 1
      ? systemUnits(pair.target, 'engines') * ENGINE_MOVE_PER_UNIT * game.operation.movementScale * powerEffect(game, pair.target, 'engines')
      : engineCapacity(pair.target, game.gridSize ?? GRID_SIZE, powerEffect(game, pair.target, 'engines'), game.reimagined ? MOVE.scaleCap : null);
    return Math.min(capacity, Math.round(passengerSpeed + pull * fieldScale));
  }
  return Math.min(capacity, pull);
};

/** Ordinary manual ownership remains separate from prototype/fleet rescue ownership. */
export const maintainedTowLinks = (game) => !game?.reimagined ? [] : [
  ...(game.maintainedTow ? [game.maintainedTow] : []),
  ...(game.operation?.version === 1 && !game.realtime ? Object.values(game.operation.tows ?? {}) : []),
  ...(!game.realtime && game.fleetTows ? Object.values(game.fleetTows) : []),
];

export const maintainedTowPairs = (game) => maintainedTowLinks(game).map((link) => maintainedTowPair(game, link.tugId)).filter(Boolean);

export const maintainedTowPair = (game, tugId = game?.playerShipId) => {
  const opDelegated = game?.reimagined && game.operation?.version === 1 && !game.realtime && game.operation.tows?.[tugId];
  const fleetDelegated = game?.reimagined && !game.realtime && !opDelegated && game.fleetTows?.[tugId];
  const delegated = opDelegated || fleetDelegated || null;
  const link = game?.reimagined && (delegated || (game.maintainedTow?.tugId === tugId ? game.maintainedTow : null));
  if (!link || !Number.isFinite(link.offsetX) || !Number.isFinite(link.offsetY)) return null;
  const tug = getShip(game, link.tugId), target = getShip(game, link.targetId);
  if (!isActive(tug) || !isActive(target) || tug.id === target.id
    || (opDelegated ? game.operation.result || tug.faction !== 'Federation' || tug.id === game.playerShipId || game.orders?.[tug.id]?.type !== 'rescue' || game.orders[tug.id].targetId !== target.id
      : fleetDelegated ? tug.id === game.playerShipId || game.orders?.[tug.id]?.type !== 'rescue' || game.orders[tug.id].targetId !== target.id
        : tug.id !== game.playerShipId)
    || tug.faction !== target.faction || tug.crew <= 0 || target.crew <= 0 || isImmovable(tug) || isImmovable(target) || isDrone(tug) || isDrone(target)
    || target.tractorBy !== tug.id || isTractorHeld(game, tug) || systemUnits(tug, 'tractor') <= 0
    || powerEffect(game, tug, 'tractor') <= 0 || distance(tug, target) > weaponRange(game, tug, 'tractor') + 1e-7
    || Math.hypot(link.offsetX, link.offsetY) < 5
    || Math.abs(target.x - tug.x - link.offsetX) > 1e-6 || Math.abs(target.y - tug.y - link.offsetY) > 1e-6) return null;
  return { tug, target, link };
};

/**
 * Self-destruct blast radius; the Xanadu starbase's is doubled. A Reimagined
 * war scales every blast by `REIMAGINED_SELF_DESTRUCT_SCALE` (balance pass):
 * the manual's radius was tuned for 21 hulls on a 100-unit field, and on the
 * wide field one last stand was deleting whole fleet clusters. A classic
 * war keeps the manual figure exactly, so the calibrated blast — and
 * every hopeless-draw reach that reads it — stands untouched there.
 */
export const blastRadius = (ship, game = null) => {
  const base = ship?.className === 'Starbase' ? STARBASE_BLAST_RADIUS : RANGES.selfDestruct;
  return game?.reimagined ? Math.round(base * REIMAGINED_SELF_DESTRUCT_SCALE) : base;
};

/**
 * Whether a ship can still change the war. Working engines mean it can close any
 * distance, so its reach is unbounded; a stranded hull reaches only as far as its
 * weapons, its tractor beam, and its own blast — and can still board a vacant hull
 * inside transporter range.
 */
const canStillAct = (game, ship) => {
  // A ship ordered to hold will not use its engines, so it counts as immobile: a
  // fleet holding station against an enemy that cannot reach it is as hopeless as
  // one that ran out of engines, and without this the war would never end.
  // Stream 4: check actual `movementCapacity(game, ship) > 0` so a reactor-dead
  // hull with zero engine power is never counted as mobile (Classic parity:
  // `movementCapacity > 0` iff `systemUnits(ship, 'engines') > 0` outside Reimagined).
  if (orderFor(game, ship.id)?.type !== 'hold' && movementCapacity(game, ship) > 0) return true;
  const tractorActive = systemUnits(ship, 'tractor') > 0 && powerEffect(game, ship, 'tractor') > 0;
  const reach = Math.max(
    systemUnits(ship, 'phasers') > 0 ? weaponRange(game, ship, 'phasers') : 0,
    systemUnits(ship, 'photons') > 0 ? RANGES.photons : 0,
    systemUnits(ship, 'ion') > 0 ? RANGES.ion : 0,
    systemUnits(ship, 'spread') > 0 ? RANGES.spread : 0,
    tractorActive ? weaponRange(game, ship, 'tractor') : 0,
    blastRadius(ship, game),
  );
  const hostileInRange = game.ships
    .some((other) => other.status === 'active'
      && other.faction !== ship.faction
      && !isNeutral(other)
      && distance(ship, other) <= reach
      && (!game.reimagined || !nebulaHides(game, ship, other) || distance(ship, other) <= blastRadius(ship, game)));
  if (hostileInRange) return true;
  return systemUnits(ship, 'transporter') > 0
    && game.ships.some((other) => other.status === 'vacant' && distance(ship, other) <= sensorRange(game, ship, 'transporter'));
};

/**
 * True when no survivor can reach anything: every active ship is out of engines and
 * has no enemy inside its weapons', tractor's, or blast reach. Nothing can ever
 * happen again, which is the original's hopeless draw — distinct from the draw where
 * all four alliances were destroyed. A neutral merchant is not a survivor of the
 * war (round 24): a civilian passing through can neither change the outcome nor
 * keep the hope alive, exactly as in the victory math.
 */
export const isStranded = (game) => {
  const active = game.ships.filter((ship) => ship.status === 'active' && !isNeutral(ship));
  return active.length > 0 && active.every((ship) => !canStillAct(game, ship));
};

/**
 * The manual's alert level. Thresholds are a fraction of the ship's own shield
 * capacity, so a starbase and a scout read alike at equal damage.
 */
export const alertLevel = (ship) => {
  const capacity = shieldCapacity(ship);
  if (!capacity) return 'RED';
  const ratio = (ship?.shields ?? 0) / capacity;
  if (ratio < ALERT_THRESHOLDS.red) return 'RED';
  if (ratio < ALERT_THRESHOLDS.yellow) return 'YELLOW';
  return 'GREEN';
};

/**
 * A tractor lock only binds while the ship that cast it is still in action.
 * Without this check a lock outlives its caster and freezes the victim for the
 * rest of the war, since nothing clears the field when the locker is destroyed.
 */
export const isTractorHeld = (game, ship) => {
  if (!ship?.tractorBy) return false;
  return getShip(game, ship.tractorBy)?.status === 'active';
};

/** Fraction of the ship's radio hardware still working; 1 means undamaged. */
export const radioIntegrity = (ship) => {
  const installed = templateFor(ship)?.systems?.radio ?? 0;
  if (installed <= 0) return 0;
  return systemUnits(ship, 'radio') / installed;
};

/**
 * Whether one hull's radio directly reaches another (15b + 15d): inside its
 * hardware range scaled by the sensors sink, times the storm factor at each end —
 * a hull in an ion storm's core neither sends nor hears (factor 0), and one in the
 * ring works at half reach — and not swallowed by a nebula, where an outside caller
 * only reaches the reveal range. Shared by `inRadioContact` and the radio report so
 * the `9` traffic list and order delivery never disagree.
 */
export const radioReaches = (game, relay, ship) => {
  const reach = sensorRange(game, relay, 'radio') * radioStormFactor(game, relay);
  return reach > 0
    && distance(relay, ship) <= reach * radioStormFactor(game, ship)
    && !nebulaHides(game, relay, ship);
};

/**
 * Whether a held relay node's subspace transceiver reaches `ship` (Stream 4).
 * A hull inside an ion-storm core neither sends nor hears; in the ring coverage
 * halves; inside a nebula outside the relay's base reveal range the signal fades.
 */
export const relayRadioCovers = (game, relay, ship) => {
  if (!game?.reimagined || !relay || !ship) return false;
  const storm = radioStormFactor(game, ship);
  if (storm <= 0) return false;
  if (distance(relay, ship) > TERRAIN.relayRadioRange * storm) return false;
  if (isSensorPingActive(game, ship)) return true;
  const cover = (game.terrain ?? []).find((feature) => feature.type === 'nebula' && distance(ship, feature) <= feature.radius);
  if (cover && distance(relay, cover) > cover.radius && distance(relay, ship) > TERRAIN.nebulaRevealRange) return false;
  return true;
};

/** Held relay nodes belonging to `faction` (Reimagined only). */
export const heldRelaysOf = (game, faction) => {
  if (!game?.reimagined || !faction || !game.held) return [];
  return (game.terrain ?? []).filter((feature) => feature.type === 'relay' && game.held[feature.id] === faction);
};

/**
 * Whether an order can reach a ship this stardate. Contact comes from the sending
 * ship's own radio hardware, with Xanadu relaying when it can hear both ends — so
 * a damaged radio makes you a slower admiral, the same way it makes the battle
 * narrative harder to read. Radio into a nebula degrades the same way sensors do
 * (15b), and a hull inside an ion storm's core is unreachable outright while one
 * in the ring hears at half reach (15d), so camping in a hazard costs you orders
 * as well as visibility.
 *
 * Stream 4 (Relay Radio Extension): holding a Relay Node extends instant radio
 * reach across `TERRAIN.relayRadioRange` around each held node, so orders and
 * distress/capture traffic around held relays land immediately even far from
 * Xanadu whenever the sender's own radio is operational and not core-jammed.
 */
export const inRadioContact = (game, from, to) => {
  if (!from || !to) return false;
  if (from.id === to.id) return true;
  if (radioReaches(game, from, to)) return true;
  const xanadu = getShip(game, 'xanadu');
  if (Boolean(xanadu) && xanadu.status === 'active' && radioReaches(game, xanadu, from) && radioReaches(game, xanadu, to)) {
    return true;
  }
  if (game?.reimagined && from.faction === to.faction) {
    const senderLive = sensorRange(game, from, 'radio') * radioStormFactor(game, from) > 0;
    if (senderLive) {
      const relays = heldRelaysOf(game, from.faction);
      if (relays.some((relay) => relayRadioCovers(game, relay, to))) return true;
    }
  }
  return false;
};

/** The standing order a ship is acting on, or null when it follows fleet default. */
export const orderFor = (game, shipId) => (game.reimagined ? game.orders?.[shipId] ?? null : null);

/** The order still travelling to a ship out of radio contact, if any. */
export const pendingOrderFor = (game, shipId) => (game.reimagined ? game.pendingOrders?.[shipId] ?? null : null);

/** Whether a captain has enough credited kills to be called an ace. */
export const isAce = (ship) => (ship?.kills ?? 0) >= ACE_KILLS;

/**
 * How much harder the vendetta captain's volleys bite your command ship right now.
 * Zero for everyone else, and always zero in a classic war.
 */
export const vendettaGrudge = (game, shooter, target) => {
  if (!game.reimagined || !game.vendettaShipId) return 0;
  if (shooter?.id !== game.vendettaShipId || target?.id !== game.playerShipId) return 0;
  return Math.floor((shooter.kills ?? 0) / VENDETTA.killsPerStep);
};

/** The template's system complement, for measuring what a hull has lost. */
export const templateSystems = (ship) => {
  const base = { ...(templateFor(ship)?.systems ?? {}) };
  // A Reimagined hull's reactor is part of its complement, so the dockyard repairs it
  // and a refit cap would see it; a classic hull has none, so its
  // complement is exactly the template's and its calibration is untouched.
  if (ship?.systems && 'reactor' in ship.systems) base.reactor = POWER.reactor[ship.className] ?? 0;
  // Ion/EMP is Reimagined-only the same way (round 22a): the dockyard rebuilds an
  // ion-stripped hull back to its class complement.
  if (ship?.systems && 'ion' in ship.systems) base.ion = ION.carry[ship.className] ?? 0;
  // Spread torpedo tubes too (round 22c).
  if (ship?.systems && 'spread' in ship.systems) base.spread = SPREAD.carry[ship.className] ?? 0;
  return base;
};

/**
 * The relay-objective bonus (round 16): every hull of the alliance holding relay
 * nodes gains `relayPowerBonus` reactor budget per node held, so the whole fleet
 * can overcharge a sink without starving another. Zero without `game` (the budget
 * readers that predate the objectives), and always zero outside a Reimagined war,
 * where no node is ever held.
 */
const relayPowerBonus = (game, ship) => {
  const held = game?.held;
  const terrain = game?.terrain;
  if (!held || !ship || !terrain || terrain.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < terrain.length; i += 1) {
    const feature = terrain[i];
    if (feature.type === 'relay' && held[feature.id] === ship.faction) count += 1;
  }
  return count * TERRAIN.relayPowerBonus;
};

/**
 * The power budget a hull can allocate: `POWER.perUnit` per live reactor unit,
 * plus the relay bonus its alliance holds. A reactor knocked out by damage shrinks
 * the budget and every sink that draws on it.
 */
export const reactorOutput = (ship, game = null) => systemUnits(ship, 'reactor') * POWER.perUnit + relayPowerBonus(game, ship);

/**
 * Proportional largest-remainder reactor allocation clamp (Stream 4).
 * Replaces array-order greedy clamping so damaged reactors scale every sink
 * proportionally instead of zeroing engines/sensors/tractor into bricks.
 * Whenever `budget >= 2` and the requested allocation includes `engines > 0`,
 * preserves at least 1 engine point so half-reactor ships remain mobile.
 */
const clampAllocation = (allocation, budget) => {
  const cap = Math.max(0, Math.floor(Number(budget) || 0));
  const wants = {};
  let totalWant = 0;
  for (let i = 0; i < POWER_SINKS.length; i += 1) {
    const sink = POWER_SINKS[i];
    const want = Math.max(0, Math.floor(Number(allocation?.[sink]) || 0));
    wants[sink] = want;
    totalWant += want;
  }
  if (cap <= 0 || totalWant <= 0) {
    return Object.fromEntries(POWER_SINKS.map((sink) => [sink, 0]));
  }
  if (totalWant <= cap) return wants;

  const exact = {};
  const out = {};
  let spent = 0;
  for (let i = 0; i < POWER_SINKS.length; i += 1) {
    const sink = POWER_SINKS[i];
    const val = (wants[sink] * cap) / totalWant;
    exact[sink] = val;
    out[sink] = Math.floor(val);
    spent += out[sink];
  }
  const byRemainder = POWER_SINKS
    .map((sink, index) => ({ sink, index, frac: exact[sink] - out[sink] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  let rem = cap - spent;
  for (let i = 0; rem > 0 && i < byRemainder.length; i += 1) {
    const { sink } = byRemainder[i];
    if (out[sink] < wants[sink]) {
      out[sink] += 1;
      rem -= 1;
    }
  }
  if (cap >= 2 && wants.engines > 0 && out.engines === 0) {
    const donor = POWER_SINKS
      .filter((sink) => sink !== 'engines' && out[sink] > 0)
      .sort((a, b) => out[b] - out[a] || (exact[a] - out[a]) - (exact[b] - out[b]) || POWER_SINKS.indexOf(b) - POWER_SINKS.indexOf(a))[0];
    if (donor) {
      out[donor] -= 1;
      out.engines = 1;
    }
  }
  return out;
};

/**
 * Active Relay Overcharge (Stream 4): scales a base profile UP toward
 * `POWER.overcharge` (1.5x per sink) using any spare budget in `priority` order.
 * Sinks whose base profile is explicitly 0 stay 0 when `respectZero` is true
 * (e.g. Bloc never invests surplus in tractor). When budget < sum(base),
 * delegates cleanly to proportional `clampAllocation`.
 */
const overchargeAllocation = (base, budget, priority = POWER_SINKS, { respectZero = true } = {}) => {
  const clamped = clampAllocation(base, budget);
  const cap = Math.max(0, Math.floor(Number(budget) || 0));
  let spent = 0;
  for (let i = 0; i < POWER_SINKS.length; i += 1) spent += clamped[POWER_SINKS[i]];
  let surplus = cap - spent;
  if (surplus <= 0) return clamped;
  const out = { ...clamped };
  for (let i = 0; i < priority.length && surplus > 0; i += 1) {
    const sink = priority[i];
    if (!POWER_SINKS.includes(sink)) continue;
    if (respectZero && (Number(base?.[sink]) || 0) <= 0) continue;
    const maxSink = Math.floor((POWER.need[sink] ?? 0) * POWER.overcharge);
    const room = Math.max(0, maxSink - (out[sink] ?? 0));
    if (room <= 0) continue;
    const give = Math.min(room, surplus);
    out[sink] += give;
    surplus -= give;
  }
  return out;
};

/** Clamp a requested allocation to a hull's reactor budget, relay bonus included. */
export const clampPowerAllocation = (allocation, ship, game = null) => clampAllocation(allocation, reactorOutput(ship, game));

/**
 * Computes an allocation that distributes any unspent reactor/relay surplus on
 * `ship` up toward `POWER.overcharge` in `priority` order — exported for player
 * one-click surplus distribution and Stream 5 UI wiring.
 */
export const distributePowerSurplus = (game, ship, priority = null) => {
  if (!ship) return Object.fromEntries(POWER_SINKS.map((sink) => [sink, 0]));
  const current = powerAllocation(game, ship);
  const baseOrder = Array.isArray(priority) && priority.length
    ? priority
    : (POWER.overchargePriority?.[ship.faction] ?? POWER.overchargePriority.Federation);
  const order = [...baseOrder, ...POWER_SINKS.filter((sink) => !baseOrder.includes(sink))];
  return overchargeAllocation(current, reactorOutput(ship, game), order, { respectZero: false });
};

/**
 * Auto-distributes unspent reactor/relay surplus onto the player's flagship
 * (and any manually-configured friendly hulls in `faction`) in one pure call.
 */
export const autoDistributeFleetSurplus = (game, faction = FACTIONS.FEDERATION) => {
  if (!game?.reimagined) return game;
  const power = { ...(game.power ?? {}) };
  let changed = false;
  for (const ship of game.ships) {
    if (!isActive(ship) || ship.faction !== faction) continue;
    if (ship.id !== game.playerShipId && !power[ship.id]) continue;
    const current = powerAllocation(game, ship);
    const boosted = distributePowerSurplus(game, ship);
    if (POWER_SINKS.some((sink) => boosted[sink] !== current[sink])) {
      power[ship.id] = boosted;
      changed = true;
    }
  }
  return changed ? { ...game, power } : game;
};

/**
 * The allocation a hull is running: its stored one if the player set it, otherwise an
 * AI hull in a Reimagined war runs its alliance's doctrine profile (with Active Relay
 * Overcharge spending spare reactor/relay budget up toward 1.5x in doctrine priority
 * order), and anything else (the player's command ship, or a classic war) runs the
 * flat per-class default — each sink at its need, so an untouched hull runs every sink
 * at 1.0x. The result is always proportionally clamped to the hull's live reactor
 * budget, so damage scales sinks evenly instead of zeroing engines.
 */
export const powerAllocation = (game, ship) => {
  const budget = reactorOutput(ship, game);
  const stored = game?.power?.[ship?.id];
  if (stored) return clampAllocation(stored, budget);
  if (game?.reimagined && ship && ship.id !== game.playerShipId) {
    const profile = POWER.profiles?.[ship.faction];
    if (profile) {
      const priority = POWER.overchargePriority?.[ship.faction] ?? POWER_SINKS;
      return overchargeAllocation(profile, budget, priority, { respectZero: true });
    }
  }
  return clampAllocation(POWER.need, budget);
};

/**
 * A sink's effectiveness multiplier: `allocated / need`, clamped to `[0, overcharge]`.
 * Always 1 outside a Reimagined war, so a classic hull performs exactly as
 * calibrated; at the default allocation a Reimagined hull is also 1.0x.
 */
export const powerEffect = (game, ship, sink) => {
  if (!game?.reimagined) return 1;
  const need = POWER.need[sink] ?? 0;
  if (need <= 0) return 1;
  const allocated = powerAllocation(game, ship)[sink] ?? 0;
  return Math.min(POWER.overcharge, allocated / need) * manningEffect(game, ship, sink);
};

/**
 * The manning multiplier (round 17): a prize whose crew is below `PRIZE.manningFloor`
 * of its complement is skeleton-crewed and runs its engines and weapons at
 * `PRIZE.manningPenalty` until transporter transfers or the dockyard bring it up —
 * a captured hull cannot be thrown straight into the line at full strength. Sensors,
 * shields, and tractor are unaffected: a prize crew can still see, hold, and tow.
 * Folded in through `powerEffect`, the single choke point every engine and weapon
 * consumer already reads, so it is exactly 1 for anything that is not an
 * under-manned prize in a Reimagined war.
 */
export const manningEffect = (game, ship, sink) => {
  if (!game?.reimagined || !ship?.prize) return 1;
  if (sink !== 'engines' && sink !== 'weapons') return 1;
  const complement = crewCapacity(ship);
  if (complement <= 0 || (ship.crew ?? 0) >= complement * PRIZE.manningFloor) return 1;
  return PRIZE.manningPenalty;
};

/** Whether an active sensor ping is live on `ship` this stardate (Stream 4, Reimagined only). */
export const isSensorPingActive = (game, ship) => Boolean(
  game?.reimagined && ship && Number.isFinite(ship.pingedTurn)
  && game.turn >= ship.pingedTurn && game.turn - ship.pingedTurn < SENSORS.pingDuration,
);

/** The drone wing command active for a carrier or one of its drones (Stream 4, Reimagined only). */
export const droneModeOf = (game, ship) => {
  const carrierId = ship?.droneOf ?? ship?.id;
  const entry = game?.reimagined && carrierId ? game.droneModes?.[carrierId] : null;
  if (!entry || !DRONE_MODES.includes(entry.mode)) return { mode: 'screen', targetId: null };
  return { mode: entry.mode, targetId: entry.targetId ?? null };
};

/**
 * Sensor reach under power management: the hardware range scaled by the sensors sink,
 * and boosted by `SENSORS.pingRangeMultiplier` (1.5x) on scanner/mapper during an
 * Active Sensor Ping. Identical to `systemRange` outside a Reimagined war (where
 * `powerEffect` is 1 and pings never exist), so fog of war, scans, radio, and
 * transporter reach are unchanged for a classic war.
 */
export const sensorRange = (game, ship, system) => {
  const base = systemRange(ship, system) * powerEffect(game, ship, 'sensors');
  if ((system === 'scanner' || system === 'mapper') && isSensorPingActive(game, ship)) {
    return base * SENSORS.pingRangeMultiplier;
  }
  return base;
};

/**
 * Effective sensor detection range against a specific target (Stream 4):
 * halves scanner/mapper detection range when `target` is running `'silent'`
 * (and not actively pinging), while an active ping on `target` keeps full reach.
 */
export const effectiveDetectionRange = (game, observer, system, target = null) => {
  const base = sensorRange(game, observer, system);
  if (!game?.reimagined || !target || (system !== 'scanner' && system !== 'mapper')) return base;
  if (isSensorPingActive(game, target)) return base;
  if (stanceOf(game, target) === 'silent') return base * SENSORS.silentSignatureFactor;
  return base;
};

/** Reads an allocation as the console would: "shields 4, weapons 6, engines 4, ...". */
export const describePower = (allocation) => POWER_SINKS.map((sink) => `${sink} ${allocation?.[sink] ?? 0}`).join(', ');

/**
 * How deep an outside sensor sees into a nebula (15b + Stream 4): a short base
 * reveal that scales with the observer's sensors effectiveness, doubles during
 * an Active Sensor Ping, shifts by Cabal's `-2` gravitic signature when `target`
 * is provided, and halves against a hull running `'silent'`. Backwards-compatible
 * when called with 2 arguments.
 */
export const nebulaRevealRange = (game, observer, target = null) => {
  let range = TERRAIN.nebulaRevealRange * powerEffect(game, observer, 'sensors');
  if (isSensorPingActive(game, observer)) range *= SENSORS.pingNebulaMultiplier;
  if (game?.reimagined && target) {
    const delta = factionTrait(target, game)?.nebulaSignatureDelta ?? 0;
    if (delta !== 0) range = Math.max(2, range + delta);
    if (stanceOf(game, target) === 'silent' && !isSensorPingActive(game, target)) {
      range *= SENSORS.silentSignatureFactor;
    }
  }
  return range;
};

const directLinkForScout = (game, observer, scout) => {
  const reach = sensorRange(game, observer, 'radio') * radioStormFactor(game, observer);
  const scoutStorm = radioStormFactor(game, scout);
  if (reach > 0 && scoutStorm > 0 && distance(observer, scout) <= reach * scoutStorm) return true;
  const xanadu = getShip(game, 'xanadu');
  if (xanadu && isActive(xanadu)) {
    const xReach = sensorRange(game, xanadu, 'radio') * radioStormFactor(game, xanadu);
    if (xReach > 0 && distance(xanadu, observer) <= xReach * radioStormFactor(game, observer)
      && distance(xanadu, scout) <= xReach * scoutStorm) return true;
  }
  return reach > 0 && heldRelaysOf(game, observer.faction).some((relay) => relayRadioCovers(game, relay, scout));
};

/**
 * Whether a nebula hides `target` from `observer`: the target sits inside a nebula
 * the observer is not inside, beyond the observer's reveal range. Hulls sharing the
 * nebula see each other normally. An active sensor ping on `target` exposes its
 * bearing even through nebula cover, and friendly carrier drones tasked to `'scout'`
 * relay contacts they spot inside or close to the nebula. Terrain is `[]` outside a
 * Reimagined war, so this always answers false there and Classic parity holds.
 */
export const nebulaHides = (game, observer, target) => {
  if (!observer || !target || observer.id === target.id) return false;
  if (isSensorPingActive(game, target)) return false;
  const cover = (game?.terrain ?? []).find((feature) => feature.type === 'nebula' && distance(target, feature) <= feature.radius);
  if (!cover) return false;
  if (distance(observer, cover) <= cover.radius) return false;
  if (distance(observer, target) <= nebulaRevealRange(game, observer, target)) return false;
  if (game?.reimagined && game.droneModes) {
    const spotted = (game.ships ?? []).some((ally) => isActive(ally)
      && isDrone(ally)
      && ally.faction === observer.faction
      && droneModeOf(game, ally).mode === 'scout'
      && (distance(ally, cover) <= cover.radius || distance(ally, target) <= nebulaRevealRange(game, ally, target))
      && distance(ally, target) <= effectiveDetectionRange(game, ally, 'mapper', target)
      && directLinkForScout(game, observer, ally));
    if (spotted) return false;
  }
  return true;
};

/**
 * The ion-storm zone a point sits in (15d): `'core'` inside `ionStormCore` × the
 * storm's radius — where weapons and radio are fully offline for the stardate —
 * `'ring'` from the core edge out to the full radius, where the jam is only
 * partial, or null in open space. The jam is constant, not a flicker: predictable
 * to plan around, with the ring letting you fight at a penalty or skim a message
 * through. Terrain is [] outside a Reimagined war, so this is always null there.
 */
export const ionStormZone = (game, point) => {
  const storm = (game?.terrain ?? []).find((feature) => feature.type === 'ion-storm' && distance(point, feature) <= effectiveFeatureRadius(game, feature));
  if (!storm) return null;
  return distance(point, storm) <= storm.radius * TERRAIN.ionStormCore ? 'core' : 'ring';
};

/**
 * A hull's radio-reach multiplier under the storm jam: 0 in the core (its radio
 * neither sends nor hears), `ionStormRingRadio` in the outer ring, else 1.
 */
export const radioStormFactor = (game, ship) => {
  const zone = ionStormZone(game, ship);
  if (zone === 'core') return 0;
  if (zone === 'ring') return TERRAIN.ionStormRingRadio;
  return 1;
};

/**
 * The stance an AI captain holds (round 21): its doctrine's standing bias, except
 * that a hull beaten below its `retreatBelow` shield fraction is breaking off and
 * weaves evasively as it goes. Deterministic, no RNG. Only read inside a
 * Reimagined war (see `stanceOf`).
 */
const doctrineStance = (game, ship) => {
  if (orderFor(game, ship.id)?.type === 'withdraw') return 'evasive';
  const doctrine = PERSONALITIES[ship.faction];
  if (!doctrine) return 'standard';
  const capacity = shieldCapacity(ship);
  if (capacity > 0 && doctrine.retreatBelow > 0 && ship.shields <= capacity * doctrine.retreatBelow) {
    return 'evasive';
  }
  const base = doctrine.stance ?? 'standard';
  if (base === 'firing' && Number.isFinite(ship.harassedTurn) && game.turn - ship.harassedTurn <= 1) {
    return 'standard';
  }
  return base;
};

/**
 * The combat stance a hull is holding (round 21 + Stream 4), mirroring
 * `powerAllocation`: the player's stored choice if one is set, otherwise an AI
 * hull in a Reimagined war runs its doctrine stance (auto-shifting to `evasive`
 * under `withdraw`), and anything else — the player's own command ship before
 * the dial is moved, or any classic war — holds neutral `standard`. Drone
 * harassment (`harassedTurn`) disrupts `'firing'` back down to `'standard'`.
 */
export const stanceOf = (game, ship) => {
  if (!game?.reimagined || !ship) return 'standard';
  const stored = game.stances?.[ship.id];
  if (stored && STANCES.includes(stored)) {
    if (stored === 'firing' && Number.isFinite(ship.harassedTurn) && game.turn - ship.harassedTurn <= 1) {
      return 'standard';
    }
    return stored;
  }
  if (ship.id !== game.playerShipId) return doctrineStance(game, ship);
  if (orderFor(game, ship.id)?.type === 'withdraw' && (game.resigned || game.autoConn)) return 'evasive';
  return 'standard';
};

/**
 * Asteroid-cover miss penalty for `shooter` firing at `target` (15c + Stream 4):
 * Bloc's `capacitors` trait halves the cover penalty (0.125 instead of 0.25).
 * Always 0 outside Reimagined (terrain is []).
 */
export const asteroidCoverMissFor = (game, shooter, target) => {
  if (!segmentCrossesFeature(game, shooter, target, 'asteroids')) return 0;
  const factor = game?.reimagined ? (factionTrait(shooter, game)?.asteroidCoverFactor ?? 1) : 1;
  return TERRAIN.asteroidCoverMiss * factor;
};

/**
 * The miss chance for one volley (15c + 15d + round 21 + Stream 4): the calibrated
 * base, plus the asteroid-cover penalty (halved for Bloc capacitors) when the
 * straight shot line crosses a field, plus the storm-ring penalty when the shooter
 * fights from inside one, plus the combat-stance terms. Every added term is 0 outside
 * a Reimagined war, so a classic volley keeps its exact calibrated miss chance.
 */
export const volleyMissChance = (game, shooter, target) => {
  const stance = stanceOf(game, shooter);
  // Slice 3: a maneuvering shooter pays the composite term unless it holds
  // evasive (weaving is that stance's story), and loses the firing stance's
  // aim bonus — aiming on the move is hard.
  const maneuvering = Boolean(shooter.maneuvered);
  const selfMiss = maneuvering && stance === 'firing' ? 0 : (STANCE.selfMiss[stance] ?? 0);
  const composite = maneuvering && stance !== 'evasive' ? MANEUVER.compositeMiss : 0;
  const total = MISS_CHANCE
    + asteroidCoverMissFor(game, shooter, target)
    + (ionStormZone(game, shooter) === 'ring' ? TERRAIN.ionStormRingMiss : 0)
    + selfMiss
    + composite
    + (STANCE.incomingMiss[stanceOf(game, target)] ?? 0);
  return Math.max(STANCE.missFloor, Math.min(STANCE.missCeil, total));
};

// --- Directional shields (round 23) -------------------------------------------------

/** An angle normalized to [0, 360) degrees. */
export const normalizeDegrees = (degrees) => ((degrees % 360) + 360) % 360;

/**
 * The field bearing from one point to another, in degrees: 0 toward +x and
 * clockwise, because the tactical field's y axis runs downward. Pure trig on
 * stored state — deterministic, no RNG.
 */
export const bearingDeg = (from, to) => normalizeDegrees((Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI);

/**
 * Splits a shield total into the four weighted integer arcs, largest-remainder
 * rounded so the breakdown invariant `sum(arcs) === total` holds exactly for any
 * pool. Ties break by `ARCS` order, so the split is deterministic — no RNG.
 */
export const arcSplit = (total, weights = ARC.weights) => {
  const pool = Math.max(0, Math.floor(Number(total) || 0));
  const w = weights ?? ARC.weights;
  const weightSum = ARCS.reduce((sum, arc) => sum + (w[arc] ?? ARC.weights[arc]), 0);
  const exact = ARCS.map((arc) => (pool * (w[arc] ?? ARC.weights[arc])) / weightSum);
  const arcs = {};
  let spent = 0;
  exact.forEach((value, index) => {
    arcs[ARCS[index]] = Math.floor(value);
    spent += Math.floor(value);
  });
  const byRemainder = ARCS
    .map((arc, index) => ({ arc, frac: exact[index] - Math.floor(exact[index]) }))
    .sort((a, b) => b.frac - a.frac || ARCS.indexOf(a.arc) - ARCS.indexOf(b.arc));
  for (let i = 0; i < pool - spent; i += 1) arcs[byRemainder[i].arc] += 1;
  return arcs;
};

/**
 * Deducts a shield loss from a breakdown proportionally to what each arc still
 * holds — the round-23 rule for every positional hit (splash, blast, collision,
 * rock strike, ion, hyperspace loss), which burns the total pool and never
 * respects facing. Largest-remainder rounded, clamped to each arc's own pool and
 * exactly summing to `loss`, so the breakdown invariant survives any hit. Pure
 * integer math, no RNG.
 */
export const deductArcsProportionally = (arcs, loss) => {
  const next = { ...arcs };
  const total = ARCS.reduce((sum, arc) => sum + Math.max(0, next[arc]), 0);
  const left = Math.min(Math.max(0, Math.floor(loss)), total);
  if (left <= 0) return next;
  const exact = ARCS.map((arc) => (Math.max(0, next[arc]) * left) / total);
  const take = exact.map(Math.floor);
  let rem = left - take.reduce((sum, value) => sum + value, 0);
  const order = ARCS
    .map((arc, index) => ({ arc, index, frac: exact[index] - take[index] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  for (let i = 0; rem > 0; i = (i + 1) % order.length) {
    const idx = order[i].index;
    if (take[idx] < Math.max(0, next[ARCS[idx]])) {
      take[idx] += 1;
      rem -= 1;
    }
  }
  ARCS.forEach((arc, index) => { next[arc] = Math.max(0, next[arc] - take[index]); });
  return next;
};

/** The per-arc capacity ceiling of a hull: the weighted split of its class pool, honoring faction traits. */
export const arcCapacities = (ship) => arcSplit(shieldCapacity(ship), factionTrait(ship)?.arcWeights ?? ARC.weights);

/**
 * The arc a hull's shield recovery is focused on (round 23): the player's stored
 * choice when it names a real arc, else null (recovery runs weakest-arc-first).
 * The AI never stores a focus; old saves tolerate the map's absence.
 */
export const arcFocusOf = (game, ship) => {
  const focus = game?.arcFocus?.[ship?.id];
  return ARCS.includes(focus) ? focus : null;
};

/**
 * The breakdown after a hull's pool GROWS to `newShields` (reactor regen, the
 * dockyard top-up, an engine flush): the focused arc fills first up to its
 * weighted capacity, then the weakest arcs — the biggest deficit against capacity,
 * ties in `ARCS` order — until the gain is spent. Callers cap `newShields` at the
 * class pool, whose split sums to exactly that, so the gain always fits and the
 * invariant holds. Pure integer math, no RNG. Undefined for a hull without arcs.
 */
export const grownArcs = (game, ship, newShields) => {
  if (!ship?.arcs) return undefined;
  const next = { ...ship.arcs };
  const caps = arcCapacities(ship);
  let left = Math.max(0, Math.floor(newShields) - ARCS.reduce((sum, arc) => sum + next[arc], 0));
  const focus = arcFocusOf(game, ship);
  if (focus && left > 0) {
    const give = Math.min(Math.max(0, caps[focus] - next[focus]), left);
    next[focus] += give;
    left -= give;
  }
  while (left > 0) {
    const weakest = ARCS
      .map((arc) => ({ arc, deficit: caps[arc] - next[arc] }))
      .sort((a, b) => b.deficit - a.deficit || ARCS.indexOf(a.arc) - ARCS.indexOf(b.arc))[0];
    if (weakest.deficit <= 0) break;
    const give = Math.min(weakest.deficit, left);
    next[weakest.arc] += give;
    left -= give;
  }
  return next;
};

/**
 * Whether a hull fights with arcs at all: Reimagined ships of the line only.
 * Drones are too small for directional shielding (they keep the single pool), and
 * a classic hull never carries the breakdown, so every damage path
 * there keeps its single-pool behavior byte-identically.
 */
export const hasArcs = (game, ship) => Boolean(game?.reimagined) && Boolean(ship) && !isDrone(ship);

/**
 * A hull's arc breakdown, old saves tolerated: one serialized before round 23 has
 * no `arcs`, so its current total is re-split on the weighted shares. Null for a
 * hull that does not fight with arcs.
 */
export const arcsOf = (game, ship) => (hasArcs(game, ship) ? (ship.arcs ?? arcSplit(ship.shields ?? 0, factionTrait(ship, game)?.arcWeights ?? ARC.weights)) : null);

/**
 * A hull's facing in degrees, old saves tolerated: one serialized before round 23
 * has no `facing`, so it faces the nearest active enemy (ties by id), else 0.
 * Null for a hull that does not fight with arcs.
 */
export const facingOf = (game, ship) => {
  if (!hasArcs(game, ship)) return null;
  if (Number.isFinite(ship.facing)) return normalizeDegrees(ship.facing);
  const foe = game.ships
    .filter((other) => isActive(other) && other.faction !== ship.faction)
    .sort((a, b) => distance(ship, a) - distance(ship, b) || a.id.localeCompare(b.id))[0];
  return foe ? bearingDeg(ship, foe) : 0;
};

/**
 * Which arc of `target` a volley from `shooter` strikes: the shooter's bearing
 * relative to the target's facing, quantized into the four quadrants. Null when
 * the target does not fight with arcs, so the damage paths fall back to the total.
 */
export const struckArc = (game, shooter, target) => {
  const facing = facingOf(game, target);
  if (facing === null || !shooter) return null;
  const relative = normalizeDegrees(bearingDeg(target, shooter) - facing);
  const half = ARC.halfWidth;
  if (relative < half || relative >= 360 - half) return 'fore';
  if (relative < 90 + half) return 'starboard';
  if (relative < 180 + half) return 'aft';
  return 'port';
};

/** Everything aboard that a volley can kill or break: the complement plus every live subsystem unit. */
export const internalsOf = (ship) => (ship?.crew ?? 0)
  + Object.values(ship?.systems ?? {}).reduce((total, units) => total + Math.max(0, units), 0);

/**
 * Marks a hull's frame where a volley reached it (P3, Reimagined).
 *
 * The gate is that the strike got past the shields: `internalsOf` dropped. A
 * volley the pool soaks whole leaves the frame untouched, so a fresh hull under a
 * probing fire stays clean and the scarring begins at the moment the fight starts
 * going badly. That also makes the record honest — every mark is a wound the hull
 * actually took, never a projection of how low its shields happen to be, which is
 * what lets it survive the reactor topping them back up.
 *
 * Marks coalesce by (cause, arc) rather than accumulating one node per volley: a
 * flank raked by twenty phaser salvos carries one deep phaser mark, not twenty
 * spots. Once every slot is taken a genuinely new kind is dropped rather than
 * evicting an older one, so the list is a picture of the worst of a hull's
 * history rather than a ledger of all of it — and nothing downstream claims
 * otherwise, which is why `scarSummary` counts marks and never strikes.
 *
 * Pure integer bookkeeping over the two ship snapshots the caller already holds.
 * It consumes no RNG and reads no rule, which is how the sim baselines hold.
 * Returns the ship argument unchanged when it carries no `scars` list — a classic
 * hull, and a hull from a save written before this field existed — so both stay
 * byte-identical rather than gaining a key on the way through.
 */
export const scarShip = (ship, before, { cause = 'unknown', arc = null } = {}) => {
  if (!ship || !Array.isArray(ship?.scars) || !before) return ship;
  if (internalsOf(before) - internalsOf(ship) <= 0) return ship;
  const marks = ship.scars;
  const struck = arc && ARCS.includes(arc) ? arc : null;
  const at = marks.findIndex((mark) => mark.cause === cause && (mark.arc ?? null) === struck);
  if (at >= 0) {
    const mark = marks[at];
    if (mark.weight >= SCAR.maxWeight) return ship;
    return { ...ship, scars: [...marks.slice(0, at), { ...mark, weight: mark.weight + 1 }, ...marks.slice(at + 1)] };
  }
  if (marks.length >= SCAR.maxMarks) return ship;
  return { ...ship, scars: [...marks, { cause, ...(struck ? { arc: struck } : {}), weight: 1 }] };
};

/**
 * The marks a hull still carries, clamped to the recorded shape. A save written
 * before scarring existed has no list, and a hand-edited or corrupt one may carry
 * anything, so every reader goes through here rather than trusting `ship.scars`.
 * Never mutates: an old save gains nothing until the hull is next struck.
 */
export const scarsOf = (ship) => (Array.isArray(ship?.scars)
  ? ship.scars
    .filter((mark) => mark && typeof mark === 'object' && typeof mark.cause === 'string')
    .slice(0, SCAR.maxMarks)
    .map((mark) => ({
      cause: mark.cause,
      ...(ARCS.includes(mark.arc) ? { arc: mark.arc } : {}),
      weight: Math.max(1, Math.min(SCAR.maxWeight, Math.round(Number(mark.weight) || 1))),
    }))
  : []);

/**
 * Works scarring off a hull, oldest mark first, at the dockyard's cadence. The
 * yard removes marks in the order the frame acquired them, so a hull comes out
 * looking recently repainted rather than randomly blotched. Returns the ship
 * unchanged when there is nothing to do.
 */
export const cleanScars = (ship, count = SCAR.yardRate) => {
  const marks = scarsOf(ship);
  const take = Math.max(0, Math.min(Math.floor(count) || 0, marks.length));
  if (!Array.isArray(ship?.scars) || take <= 0) return ship;
  return { ...ship, scars: marks.slice(take) };
};

/** Whether a hull carries any battle scarring at all. */
export const isScarred = (ship) => scarsOf(ship).length > 0;

/**
 * Gives a restored Reimagined war the scarring field it was saved without (P3).
 *
 * The save envelope is a wholesale JSON of the game with no per-field schema, so a
 * war saved before this field existed resumes with hulls that have no `scars` key
 * at all — and `scarShip` deliberately leaves such a hull byte-identical rather
 * than inventing history for it, which is what keeps classic parity and old saves
 * safe. Without this, a player who was mid-war when the feature landed would never
 * see a single mark for the rest of that war.
 *
 * Adopting an EMPTY list is the honest migration: it claims nothing about what the
 * hull has already been through, and starts the record from the next volley. The
 * rules themselves did not change, so `RULES_REVISION` stays where it is — raising
 * it would tell the player their save was revised by a rules change that did not
 * happen. Idempotent, and a no-op that returns the same object when there is
 * nothing to adopt.
 */
export const ensureScars = (game) => {
  if (!game?.reimagined || !Array.isArray(game.ships)) return game;
  let adopted = false;
  const ships = game.ships.map((ship) => {
    if (!ship || Array.isArray(ship.scars)) return ship;
    adopted = true;
    return { ...ship, scars: [] };
  });
  return adopted ? { ...game, ships } : game;
};

/**
 * Implicit facing from displacement: any move — maneuver, disengage, a tractor
 * tow — points the bow along the direction of travel and returns the moved hull.
 * A zero-displacement move never overwrites the facing (a hull that goes nowhere
 * keeps its last heading), drones are exempt, and outside a Reimagined war the
 * hull is moved exactly as before, so a classic move stays
 * byte-identical.
 */
export const applyHeading = (game, ship, x, y, maxTurn = turnRateOf(game, ship)) => {
  const moved = { ...ship, x, y };
  if (!hasArcs(game, ship) || (ship.x === x && ship.y === y)) return moved;
  return { ...moved, facing: turnToward(ship.facing, bearingDeg(ship, moved), maxTurn) };
};

/**
 * Round 32: point the bow at a coordinate WITHOUT moving — the heading-only
 * half of `applyHeading`, for the continuous-time paths (tows, plots) where
 * repositioning belongs to the integrator alone. Drones have no facing; a
 * zero-displacement turn keeps the last heading. Slice 3: the turn is rate
 * limited like every other facing change.
 */
export const facePoint = (game, ship, x, y, maxTurn = turnRateOf(game, ship)) => {
  if (!hasArcs(game, ship) || (ship.x === x && ship.y === y)) return ship;
  return { ...ship, facing: turnToward(ship.facing, bearingDeg(ship, { x, y }), maxTurn) };
};

/**
 * Signed shortest angular difference from `from` to `to` in (-180, 180].
 * Positive turns clockwise (increasing degrees); negative turns counter-clockwise.
 */
export const shortestAngleDelta = (from, to) => {
  let delta = normalizeDegrees(to - from);
  if (delta > 180) delta -= 360;
  return delta;
};

/**
 * Remaining helm turn allowance (in degrees) for `ship` in the current stardate.
 * Reimagined hulls of the line turn at most `turnRateOf(game, ship)` (120° base;
 * 150° Axis overdrive; 90° Bloc capacitors) per stardate across both helm orders
 * and maneuvers. Returns null outside Reimagined or for drones (which carry no
 * facing); classic ships never gain any turn-budget state.
 */
export const turnBudgetRemaining = (game, ship) => {
  if (!hasArcs(game, ship)) return null;
  const rate = turnRateOf(game, ship);
  const entry = game?.turnBudget?.[ship.id];
  if (!entry) return rate;
  const budget = Number.isFinite(entry.budget) ? Math.max(0, Math.min(rate, entry.budget)) : rate;
  const origin = Number.isFinite(entry.origin) ? normalizeDegrees(entry.origin) : facingOf(game, ship);
  const used = Math.abs(shortestAngleDelta(origin, facingOf(game, ship)));
  return Math.max(0, Math.round(budget - used));
};

/**
 * Rotate a facing toward a bearing by at most `degrees`, the short way around
 * (engagement-shape slice 3). Round 23c's free bow-snap made directional
 * shields cost nothing and pay nothing; a limited turn is what makes arcs,
 * flanks, and disengages positional again. Pure integer degrees, no RNG.
 */
export const turnToward = (facing, bearing, degrees) => {
  const delta = shortestAngleDelta(facing, bearing);
  const limit = Math.max(0, degrees);
  return Math.round(normalizeDegrees(facing + Math.max(-limit, Math.min(limit, delta))));
};

/**
 * Round 31: plot a real-time burn — point the bow at the destination and set
 * `dest`, but DO NOT move the hull. The fixed-timestep integrator flies the
 * burn across its sub-ticks and arrival is what repositions the hull; using
 * `applyHeading` here (the turn-based mover) teleported plotted hulls to their
 * destination, which is the pop the round-31 play-test caught. Drones have no
 * facing; a zero-displacement plot keeps the last heading.
 */
export const plotCourse = (game, ship, x, y, maxTurn = turnRateOf(game, ship)) => ({ ...facePoint(game, ship, x, y, maxTurn), dest: { x, y } });

/**
 * The friendly starbase this hull is docked at, if any — close enough, and healthy
 * enough to spare the resources. Starbases and tractor-held hulls never dock, and
 * neither does a drone (round 20): the dockyard's story is crew transfers and
 * refits, and there is nobody aboard — a carrier's bay is spent for the war.
 */
export const dockedAt = (game, ship) => {
  if (!isActive(ship) || ship?.className === 'Starbase' || isDrone(ship) || isTractorHeld(game, ship)) return null;
  return game.ships.find((other) => isActive(other)
    && other.className === 'Starbase'
    && other.faction === ship.faction
    && other.shields >= shieldCapacity(other) * DOCKING.minBaseCondition
    && distance(other, ship) <= DOCKING.range) ?? null;
};

/** Reads a captain the way the narrative would: "Captain Vess of the Grendel". */
export const captainOf = (ship) => `Captain ${ship?.captain ?? 'an unknown captain'} of the ${ship?.name ?? 'unknown'}`;

/** Appends to the battle narrative, keeping it bounded so a long war still saves. */
export const appendLog = (entries, additions) => [...(entries ?? []), ...additions].slice(-LOG_LIMIT);

/** Reads an order as the battle narrative would: "escort Bonhomme", "hold position". */
export const describeOrder = (game, order) => {
  if (!order) return 'concentrate with the fleet';
  const name = order.targetId ? getShip(game, order.targetId)?.name ?? 'that ship' : null;
  const inOperation = game?.operation?.version === 1;
  switch (order.type) {
    case 'hold': return 'hold position';
    case 'recover': return inOperation
      ? `recover ${name ?? 'Wayfarer'}, commit up to 10 crew, and withdraw through the extraction beacon`
      : `recover ${name ?? 'derelict'} and escort it toward dockyard`;
    case 'rescue': return inOperation
      ? `rescue ${name ?? 'Sentinel'} through the extraction beacon`
      : `rescue ${name ?? 'friendly hull'} toward dockyard`;
    case 'withdraw': return 'withdraw toward Xanadu';
    case 'escort': return `escort ${name}`;
    case 'intercept': return `intercept ${name}`;
    case 'screen': return `screen ${name}`;
    case 'board': return `board ${name}`;
    case 'launch': return 'launch its drones when the enemy closes';
    case 'relay': {
      const relayId = order.relayId ?? order.targetId;
      const relay = (game?.terrain ?? []).find((f) => f.type === 'relay' && f.id === relayId);
      return relay ? `hold relay node ${relay.id} (${relay.x},${relay.y})` : `hold relay node ${relayId ?? ''}`.trim();
    }
    case 'rally': return Number.isFinite(order.x) && Number.isFinite(order.y)
      ? `rally to ${order.x},${order.y}`
      : 'rally to waypoint';
    default: return 'concentrate with the fleet';
  }
};

/**
 * A damaged radio abbreviates the battle narrative, per the manual. Your own
 * ship's lines stay whole — those reach you over the intercom, not the radio.
 * The damage LOSES traffic rather than shaving every line to the same stub:
 * each line's stable noise draw under the integrity survives whole, and the
 * rest cut off mid-sentence at the integrity fraction — degraded, but still a
 * narrative you can follow. The draw hashes the line text, so a given line
 * garbles the same way on every render and in every replay.
 */
const lineNoise = (text) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash / 0x100000000;
};

export const abbreviateNarrative = (entries, integrity, ownName) => {
  if (integrity >= 1) return entries;
  return entries.map((entry) => {
    const text = String(entry);
    if (ownName && text.startsWith(ownName)) return text;
    if (lineNoise(text) < integrity) return text;
    const words = text.split(/\s+/).filter(Boolean);
    const keep = Math.max(1, Math.round(words.length * integrity));
    return keep >= words.length ? text : `${words.slice(0, keep).join(' ')} …`;
  });
};
