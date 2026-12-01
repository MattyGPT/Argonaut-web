import { FACTIONS, GRID_SIZE, SCENARIOS } from './constants.js';
import { simTimeOf } from './realtime.js';
import { distance, getShip, isActive, isDrone, isNeutral } from './state.js';

/** The scenario a war is being fought under; unknown or absent means annihilation. */
export const scenarioFor = (game) => SCENARIOS[game?.scenario] ?? SCENARIOS.annihilation;

/** Map quadrant label (NW / NE / SW / SE) relative to sector center — never leaks exact coordinates. */
export const quadrantOf = (game, point) => {
  const half = (game?.gridSize ?? GRID_SIZE) / 2;
  const ns = (point?.y ?? 0) < half ? 'NW' : 'SW';
  const ew = (point?.x ?? 0) < half ? 'W' : 'E';
  return `${ns[0]}${ew}`;
};

/**
 * Generates one deterministic Radio Intercept Clue for `hunt-the-vendetta` at
 * milestone stardates (every `clueInterval` = 5 stardates):
 *  - Stardate 5: narrows enemy faction
 *  - Stardate 10: narrows hull class
 *  - Stardate 15, 20, 25...: narrows map quadrant without leaking exact coordinates
 * Never names the hull itself and never exposes `(x, y)` coordinates.
 */
export const huntClueForTurn = (game, turn = game?.turn ?? 1) => {
  if (scenarioFor(game).id !== 'hunt-the-vendetta') return null;
  const interval = SCENARIOS['hunt-the-vendetta'].clueInterval ?? 5;
  if (!Number.isInteger(turn) || turn < interval || turn % interval !== 0) return null;
  const hunter = getShip(game, game.objectiveShipId);
  if (!hunter || !isActive(hunter) || game.scanned?.[hunter.id]) return null;
  const step = turn / interval;
  if (step === 1) {
    return {
      turn,
      kind: 'faction',
      text: `Radio intercept (stardate ${turn}): encrypted comms trace Captain ${hunter.captain}'s signal to ${hunter.faction} fleet frequencies.`,
    };
  }
  if (step === 2) {
    return {
      turn,
      kind: 'class',
      text: `Radio intercept (stardate ${turn}): drive harmonics place Captain ${hunter.captain} aboard an enemy ${hunter.className.toLowerCase()}.`,
    };
  }
  const quadrant = quadrantOf(game, hunter);
  return {
    turn,
    kind: 'quadrant',
    text: `Radio intercept (stardate ${turn}): triangulation places Captain ${hunter.captain}'s latest transmission in the ${quadrant} quadrant.`,
  };
};

/**
 * All radio intercept clues earned so far in `hunt-the-vendetta`, combining
 * stored boundary intercepts (`game.huntClues`) with deterministic fallback
 * milestones if called on a synthetic state without boundary history.
 */
export const huntInterceptClues = (game) => {
  if (scenarioFor(game).id !== 'hunt-the-vendetta') return [];
  if (Array.isArray(game?.huntClues) && game.huntClues.length > 0) return game.huntClues;
  const interval = SCENARIOS['hunt-the-vendetta'].clueInterval ?? 5;
  const turn = game?.turn ?? 1;
  const clues = [];
  for (let t = interval; t <= turn; t += interval) {
    const clue = huntClueForTurn(game, t);
    if (clue) clues.push(clue);
  }
  return clues;
};

/**
 * True when `hunt-the-vendetta` has shifted to **Recover Flight Recorder**:
 * the hunting hull was destroyed before the player scanned it and its black
 * box has not yet been recovered.
 */
export const flightRecorderReady = (game) => {
  if (scenarioFor(game).id !== 'hunt-the-vendetta') return false;
  if (game?.flightRecorderRecovered) return false;
  const hunter = getShip(game, game?.objectiveShipId);
  return Boolean(hunter && hunter.status === 'destroyed' && !game.scanned?.[hunter.id]);
};

/**
 * Whether `ship` (an active non-drone Federation warship) is within flight
 * recorder recovery range (`15u`) of the destroyed hunter's wreck.
 */
export const canRecoverFlightRecorder = (game, ship) => {
  if (!flightRecorderReady(game) || !ship || !isActive(ship) || isDrone(ship)) return false;
  if (ship.faction !== FACTIONS.FEDERATION) return false;
  const hunter = getShip(game, game.objectiveShipId);
  const range = SCENARIOS['hunt-the-vendetta'].recorderRange ?? 15;
  return Boolean(hunter && distance(ship, hunter) <= range);
};

/**
 * Pure deterministic prize score tally per alliance for `prize-war`:
 * counts each alliance's unique captured prizes — combining currently active
 * held prizes (`ship.prize.byFaction === faction`) and prizes permanently
 * secured at a friendly dockyard (`game.prizeDocked[faction]`).
 */
export const computePrizeScores = (game) => {
  const factions = game?.loadout?.factions ?? Object.values(FACTIONS);
  const scores = Object.fromEntries(factions.map((faction) => [faction, 0]));
  for (const faction of factions) {
    const ids = new Set(Array.isArray(game?.prizeDocked?.[faction]) ? game.prizeDocked[faction] : []);
    for (const ship of game?.ships ?? []) {
      if (isActive(ship) && !isDrone(ship) && !isNeutral(ship)
        && ship.faction === faction && ship.prize?.byFaction === faction) {
        ids.add(ship.id);
      }
    }
    scores[faction] = ids.size;
  }
  return scores;
};

const effectivePrizeScores = (game) => {
  const computed = computePrizeScores(game);
  const stored = game?.prizeScores ?? {};
  const factions = [...new Set([...Object.keys(computed), ...Object.keys(stored)])];
  return Object.fromEntries(factions.map((faction) => [
    faction,
    Math.max(computed[faction] ?? 0, Number(stored[faction]) || 0),
  ]));
};

/**
 * Whether the objective has been met or failed, or null while it is still being
 * fought. The standard annihilation outcomes are checked first by `evaluateOutcome`,
 * so wiping out an alliance still wins a war whose objective has gone stale.
 */
export const scenarioOutcome = (game) => {
  const scenario = scenarioFor(game);

  if (scenario.id === 'defend-xanadu') {
    const base = getShip(game, 'xanadu');
    if (!base || base.status === 'destroyed') {
      return { kind: 'scenario-loss', message: 'Xanadu has fallen.  The Federation lost the war it was trying to prevent.' };
    }
    if (game.turn >= scenario.stardates) {
      return { kind: 'scenario-win', message: `Xanadu still stands at stardate ${game.turn}.  The Federation has held.` };
    }
    return null;
  }

  if (scenario.id === 'hunt-the-vendetta') {
    const hunter = getShip(game, game.objectiveShipId);
    if (!hunter) return null;
    // Boarding the hull counts as ending the vendetta, exactly as it ends the hunt
    // for Captain Jason in the original.
    const boarded = hunter.faction === FACTIONS.FEDERATION;
    // A third alliance can take the hunter too (round 17's AI boarding): any flip
    // of its allegiance ends the hunt exactly like a colors-strike — the vendetta
    // is over either way. The prize record keeps the name of the captain who
    // hunted you, so the resolution can still say who it was.
    const turned = !boarded && Boolean(hunter.prize);
    const scanned = Boolean(game.scanned?.[hunter.id]);

    // Stream 5: if another fleet destroys your hunter before you scanned it,
    // shift to Recover Flight Recorder (approach or scan within 15u of the
    // wreck) instead of an unfair instant loss!
    if (hunter.status === 'destroyed' && !scanned) {
      const recovered = Boolean(game.flightRecorderRecovered)
        || (game.ships ?? []).some((ship) => canRecoverFlightRecorder(game, ship));
      if (recovered) {
        return {
          kind: 'scenario-win',
          message: `Flight recorder recovered from the wreck of ${hunter.name}.  Captain ${hunter.captain}, who hunted you, is confirmed dead.  The vendetta ends here.`,
        };
      }
      return null;
    }

    // A vacant hull is still intact on the field: the player can scan or board it.
    if (hunter.status === 'vacant' && !scanned) return null;

    const ended = boarded || turned || hunter.status !== 'active';
    if (!ended) return null;
    if (!scanned && !boarded) {
      return {
        kind: 'scenario-loss',
        message: `${hunter.name} is out of the war and you never learned who commanded it.  You will never know who was coming for you.`,
      };
    }
    if (boarded) {
      return { kind: 'scenario-win', message: `${hunter.name} flies Federation colours.  Captain ${hunter.prize?.captain ?? hunter.captain}, who hunted you, is yours.` };
    }
    if (turned) {
      return { kind: 'scenario-win', message: `${hunter.name} flies ${hunter.faction} colours — Captain ${hunter.prize.captain ?? hunter.captain}, who hunted you, is gone.  The vendetta ends here.` };
    }
    if (hunter.status === 'destroyed') {
      return { kind: 'scenario-win', message: `${hunter.name} is destroyed, with Captain ${hunter.captain} aboard.  The vendetta ends here.` };
    }
    return { kind: 'scenario-win', message: `${hunter.name} is out of the war.  Captain ${hunter.captain} will hunt you no longer.` };
  }

  if (scenario.id === 'prize-war') {
    const target = scenario.targetPrizes ?? 3;
    const scores = effectivePrizeScores(game);
    const canonical = Object.values(FACTIONS);
    const winners = Object.entries(scores)
      .filter(([, score]) => score >= target)
      .sort(([fA, sA], [fB, sB]) => sB - sA
        || (game.prizesTaken?.[fB] ?? 0) - (game.prizesTaken?.[fA] ?? 0)
        || canonical.indexOf(fA) - canonical.indexOf(fB));
    if (winners.length === 0) return null;
    const [winner, score] = winners[0];
    if (winner === FACTIONS.FEDERATION) {
      return {
        kind: 'scenario-win',
        winner,
        message: `The Federation has claimed ${score} prizes under Corsair Rules.  Victory by prize warfare.`,
      };
    }
    return {
      kind: 'scenario-loss',
      winner,
      message: `${winner} forces have claimed ${score} prizes under Corsair Rules.  The Federation loses the prize war.`,
    };
  }

  if (scenario.id === 'relay-dominance') {
    const target = scenario.targetControl ?? 25;
    const control = game?.relayControl ?? {};
    const canonical = Object.values(FACTIONS);
    const winners = Object.entries(control)
      .filter(([, cp]) => cp >= target)
      .sort(([fA, cpA], [fB, cpB]) => cpB - cpA || canonical.indexOf(fA) - canonical.indexOf(fB));
    if (winners.length === 0) return null;
    const [winner, cp] = winners[0];
    if (winner === FACTIONS.FEDERATION) {
      return {
        kind: 'scenario-win',
        winner,
        message: `The Federation has secured ${cp} Control Points across the sector relay network.  The sector is ours.`,
      };
    }
    return {
      kind: 'scenario-loss',
      winner,
      message: `${winner} forces have reached ${cp} Control Points and locked down the sector relay network.`,
    };
  }

  return null;
};

/**
 * Live progress for the mission panel. Deliberately never gives away position the
 * player's sensors could not reach: the hunt scenario names your hunter's hull once
 * you have scanned it, and not one moment sooner.
 */
export const scenarioProgress = (game) => {
  const scenario = scenarioFor(game);

  if (scenario.id === 'defend-xanadu') {
    const base = getShip(game, 'xanadu');
    const now = game.realtime ? (simTimeOf(game) + 1).toFixed(1) : game.turn;
    const raiders = Object.entries(game.strategies ?? {})
      .filter(([faction, strat]) => faction !== FACTIONS.FEDERATION && strat === 'raid')
      .map(([faction]) => faction);
    return [
      base ? `Xanadu: ${base.status} at ${base.x}, ${base.y}; shields ${base.shields}.` : 'Xanadu: lost.',
      `Hold until stardate ${scenario.stardates}.  Now stardate ${now}.`,
      ...(raiders.length ? [`Active siege fleets targeting Xanadu: ${raiders.join(', ')}.`] : []),
    ];
  }

  if (scenario.id === 'hunt-the-vendetta') {
    const hunter = getShip(game, game.objectiveShipId);
    if (!hunter) return ['Your hunter is no longer in the war.'];
    if (flightRecorderReady(game)) {
      const quadrant = quadrantOf(game, hunter);
      const range = scenario.recorderRange ?? 15;
      return [
        `Objective shifted — Recover Flight Recorder: Captain ${hunter.captain}'s hull was destroyed before identification.`,
        `Approach or scan within ${range} units of the black-box beacon in the ${quadrant} quadrant to confirm the kill.`,
      ];
    }
    if (game.scanned?.[hunter.id]) {
      return [`Your hunter: Captain ${hunter.captain} of the ${hunter.name}.  End that hull and the war is won.`];
    }
    const clues = huntInterceptClues(game);
    return [
      `Your hunter is a captain called ${hunter.captain}.  Their hull is not yet identified.`,
      'Scan enemy ships to learn which one they command.',
      ...clues.map((clue) => clue.text),
    ];
  }

  if (scenario.id === 'prize-war') {
    const target = scenario.targetPrizes ?? 3;
    const scores = effectivePrizeScores(game);
    const tally = Object.entries(scores)
      .map(([faction, score]) => `${faction}: ${score}/${target}`)
      .join(' · ');
    return [
      `Corsair Rules: capture and hold (or dock) ${target} prizes to win, or be the last fleet standing.`,
      `Prize tally — ${tally}.`,
    ];
  }

  if (scenario.id === 'relay-dominance') {
    const target = scenario.targetControl ?? 25;
    const relays = (game.terrain ?? []).filter((feature) => feature.type === 'relay');
    const majority = Math.floor(relays.length / 2) + 1;
    const control = game.relayControl ?? {};
    const factions = game.loadout?.factions ?? Object.values(FACTIONS);
    const heldCounts = Object.fromEntries(factions.map((faction) => [faction, 0]));
    for (const relay of relays) {
      const owner = game.held?.[relay.id];
      if (owner && owner in heldCounts) heldCounts[owner] += 1;
    }
    const tally = factions
      .map((faction) => `${faction}: ${control[faction] ?? 0}/${target} CP (${heldCounts[faction]} relays)`)
      .join(' · ');
    return [
      `Hold at least ${majority} of ${relays.length} relay nodes for +1 CP per stardate (win at ${target} CP).`,
      `Control — ${tally}.`,
    ];
  }

  return [];
};
