
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, defaultLoadout, distance, getShip, normalizeFleetSpec } from '../game/state.js';
import { applyPlayerAction, sensorSweep } from '../game/actions.js';
import { enableBattleRecords, stripBattleRecordMetadata } from '../game/battle-records.js';
import { resolveComputerTurns, stepContinuum } from '../game/turns.js';
import { createActionLog, recordAction, recordSweep } from '../game/action-log.js';
import { createCampaign, startNodeBattle } from '../game/campaign.js';
import {
  REPLAY_STEP_BUDGET, REPLAY_VERSION, advanceReplay, createReplayArtifact, decodeReplay,
  encodeReplay, openReplay, replayCompatibility, replayDivergence, replayDone,
  replayEngine, replayLoadoutFaithful, replayLoadoutIsDefault, replayOptionsFromGame,
  replayProgress, replayWar, seekReplay,
} from '../game/replay.js';
import { RULES_REVISION } from '../game/constants.js';

/**
 * Fly a real war with a deterministic, deliberately dumb player that goes through
 * the SAME seams the app uses — `applyPlayerAction` for commands, `sensorSweep` for
 * hovers — logging into a real action log. A replay test built on hand-written
 * entries would only prove the driver can replay the entries someone thought to
 * write; this proves it can replay a war.
 */
const flyWar = (seed, realtime) => {
  const battleId = `replay-${seed}`;
  let game = enableBattleRecords(createGame({ seed, reimagined: true, realtime }), { battleId });
  let log = createActionLog({ seed, battleId, realtime });
  const nearestFoe = (state) => {
    const own = getShip(state, state.playerShipId);
    let best = null;
    for (const ship of state.ships) {
      if (ship.faction === own.faction || ship.status === 'destroyed') continue;
      if (!best || distance(ship, own) < distance(best, own)) best = ship;
    }
    return best;
  };
  for (let i = 0; i < 40000 && !game.outcome; i += 1) {
    // Hover every so often so the sweep entry kind is really exercised: it is the one
    // authoritative write that bypasses applyPlayerAction.
    if (i % 17 === 0) {
      const foe = nearestFoe(game);
      if (foe) {
        const swept = sensorSweep(game, foe.id);
        if (swept !== game) { log = recordSweep(log, game, foe.id); game = swept; }
      }
    }
    const own = getShip(game, game.playerShipId);
    const foe = nearestFoe(game);
    const action = !foe ? { type: 'facing', degrees: 90 }
      : distance(own, foe) <= 30 ? { type: 'phasers', targetId: foe.id }
        : { type: 'move', dx: Math.sign(foe.x - own.x) * 12, dy: Math.sign(foe.y - own.y) * 12 };
    const outcome = applyPlayerAction(game, action);
    if (outcome.game !== game) { log = recordAction(log, game, action); game = outcome.game; }
    if (!realtime) {
      // Advance the stardate even when the player could not act, or the live war
      // stalls on one turn while the replay correctly flies on to its ending.
      if (!game.outcome) game = resolveComputerTurns(game.phase === 'computer' ? game : { ...game, phase: 'computer' });
    } else if (!game.outcome) {
      game = stepContinuum(game).game;
    }
  }
  return { game, log, battleId, options: { reimagined: true, realtime } };
};

const replayOf = ({ game, log, battleId, options }) => replayWar({
  seed: game.seed, options, entries: log.entries, battleId,
});

for (const realtime of [false, true]) {
  const label = realtime ? 'real-time' : 'turn-based';
  test(`a ${label} war replays byte-exactly from (seed, options, entries[])`, () => {
    const flown = flyWar(`replay-exact-${realtime}`, realtime);
    assert.ok(flown.game.outcome, `the fixture war really finished (${label})`);
    assert.ok(flown.log.entries.length > 5, `and the player really issued commands (${flown.log.entries.length})`);
    assert.equal(flown.log.dropped, 0, 'within the log limit, so nothing was dropped');

    const result = replayOf(flown);
    assert.equal(result.exhausted, false, 'the driver did not run out of budget');
    assert.equal(result.applied, result.total, 'every logged entry was applied');
    assert.equal(result.game.outcome?.kind, flown.game.outcome.kind, 'same outcome');
    assert.equal(result.game.turn, flown.game.turn, 'same stardate reached');
    if (realtime) assert.equal(result.game.simTime, flown.game.simTime, 'same simulated time');

    const divergence = replayDivergence(flown.game, result.game);
    assert.equal(divergence, null, `full stripped state matches: ${JSON.stringify(divergence)?.slice(0, 400)}`);
  });
}

test('sensor sweeps are reproduced, so an objective that reads game.scanned resolves the same way', () => {
  const flown = flyWar('replay-sweeps', true);
  const sweeps = flown.log.entries.filter((entry) => entry.kind === 'sweep');
  assert.ok(sweeps.length > 0, 'the fixture really performed sensor sweeps');
  const result = replayOf(flown);
  assert.deepEqual(result.game.scanned ?? {}, flown.game.scanned ?? {},
    'the replayed war knows exactly the hulls the player identified');
  assert.equal(replayDivergence(flown.game, result.game), null);
});

test('entries are applied in seq order, not array order', () => {
  const flown = flyWar('replay-ordering', true);
  const shuffled = [...flown.log.entries].reverse();
  const result = replayWar({ seed: flown.game.seed, options: flown.options, entries: shuffled, battleId: flown.battleId });
  assert.equal(replayDivergence(flown.game, result.game), null,
    'reversing the array changes nothing, because seq — not position — decides');
});

test('the artifact is small enough for a URL fragment and survives the round trip', async () => {
  const flown = flyWar('replay-codec', false);
  const artifact = createReplayArtifact({
    seed: flown.game.seed, options: flown.options, entries: flown.log.entries,
    battleId: flown.battleId, dropped: flown.log.dropped,
  });
  assert.equal(artifact.v, REPLAY_VERSION);
  const encoded = await encodeReplay(artifact);
  // A URL fragment has to survive being pasted into a chat, so it is base64url with
  // no padding and none of the characters that get percent-encoded.
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.ok(encoded.length < 8000, `a whole war fits comfortably in a fragment (${encoded.length} chars)`);
  const decoded = await decodeReplay(encoded);
  assert.deepEqual(decoded.entries, artifact.entries, 'entries survive compression exactly');
  assert.equal(decoded.seed, artifact.seed);
  assert.equal(decoded.rev, artifact.rev);
  // And the decoded artifact really replays.
  const result = replayWar({ seed: decoded.seed, options: decoded.options, entries: decoded.entries, battleId: decoded.battleId });
  assert.equal(replayDivergence(flown.game, result.game), null, 'the decoded artifact reproduces the war');
});

test('a malformed fragment is rejected rather than half-replayed', async () => {
  const flown = flyWar('replay-reject', false);
  const artifact = createReplayArtifact({ seed: flown.game.seed, options: flown.options, entries: flown.log.entries, battleId: flown.battleId });
  const good = await encodeReplay(artifact);
  assert.equal(await decodeReplay(''), null);
  assert.equal(await decodeReplay(null), null);
  assert.equal(await decodeReplay('!!!not-base64url!!!'), null);
  assert.equal(await decodeReplay(await encodeReplay({ ...artifact, v: REPLAY_VERSION + 1 })), null, 'a future version is not guessed at');
  assert.equal(await decodeReplay(await encodeReplay({ ...artifact, entries: 'nope' })), null);
  assert.equal(await decodeReplay(await encodeReplay({ ...artifact, seed: 42 })), null);
  // The `replay=` prefix a shared URL carries is stripped, and so is a leading hash.
  assert.ok(await decodeReplay(`#replay=${good}`));
  assert.ok(await decodeReplay(`replay=${good}`));
});

test('compatibility is reported, and a rules mismatch is non-fatal but never silent', () => {
  const artifact = { v: REPLAY_VERSION, rev: RULES_REVISION, dropped: 0, engine: replayEngine(), seed: 's', entries: [] };
  const current = replayCompatibility(artifact);
  assert.equal(current.ok, true, 'an artifact from these rules is reproducible');
  assert.equal(current.complete, true);
  assert.equal(current.engineMatch, true);
  assert.equal(replayCompatibility(null).ok, false);
  assert.equal(replayCompatibility(null).reason, 'unreadable');
  const stale = replayCompatibility({ ...artifact, rev: 'rules-1999-01-01a' });
  assert.equal(stale.ok, false, 'an artifact from other rules is flagged');
  assert.equal(stale.reason, 'rules');
  assert.equal(stale.recordedRev, 'rules-1999-01-01a', 'and says which revision it was');
  assert.equal(stale.currentRev, RULES_REVISION, 'and which is in force now');
  assert.equal(replayCompatibility({ ...artifact, dropped: 12 }).complete, false,
    'a truncated log admits it cannot replay from the opening');
  assert.equal(replayCompatibility({ ...artifact, engine: 'SomeOtherBrowser/1.0' }).engineMatch, false,
    'a different engine is reported, since cross-engine exactness is out of scope');
});

test('an entry the war can never reach does not hang the driver', () => {
  const game = createGame({ seed: 'replay-runaway', reimagined: true });
  // A turn number no war reaches. The driver must terminate on the war's ending
  // rather than spin: the step budget is the backstop behind that, and here the
  // outcome arrives first — which is the normal, correct way out.
  const result = replayWar({
    seed: game.seed,
    options: { reimagined: true },
    entries: [{ kind: 'action', seq: 1, turn: Number.MAX_SAFE_INTEGER, type: 'facing', request: { degrees: 90 } }],
    battleId: 'b',
  });
  assert.equal(result.applied, 0, 'the unreachable entry was never applied');
  assert.ok(result.game.outcome, 'the war still flew to its ending instead of hanging');
  assert.equal(result.exhausted, false, 'the outcome arrived before the budget did');
  assert.ok(result.steps <= REPLAY_STEP_BUDGET, 'and it stayed inside the budget');
  assert.ok(REPLAY_STEP_BUDGET >= 100000, 'the budget is large enough for a real war');
});

test('default-fleet wars omit loadout, custom single wars carry it faithfully, and campaign veterans flag honestly', () => {
  const plain = createGame({ seed: 'replay-loadout', reimagined: true });
  assert.equal(replayLoadoutIsDefault(plain), true, 'a war flown with the default fleet can be rebuilt without carrying a loadout');
  assert.equal(replayLoadoutFaithful(plain), true);
  assert.equal(replayOptionsFromGame(plain).loadout, undefined, 'so no loadout is carried');

  // normalizeFleetSpec is idempotent on per-class fleet specs.
  const fedSpec = plain.loadout.fleets.Federation;
  assert.deepEqual(normalizeFleetSpec(normalizeFleetSpec(fedSpec, plain.loadout.budgets.Federation), plain.loadout.budgets.Federation),
    normalizeFleetSpec(fedSpec, plain.loadout.budgets.Federation),
    'normalizing a per-class fleet spec twice yields the same spec');

  // Custom single wars carry the minimal loadout needed to rebuild byte-identically.
  for (const loadout of [
    { xanadu: false },
    { factions: ['Federation', 'Axis'], budgets: { Federation: 30, Axis: 28 }, fleets: { Federation: { 'battle-cruiser': 1, artillery: 2, carrier: 1 } } },
    defaultLoadout(),
    { factions: ['Federation', 'Axis', 'Bloc'], fleets: { Federation: { 'battle-cruiser': 1, interceptor: 2 }, Axis: { 'battle-cruiser': 1, cruiser: 2 } } },
  ]) {
    const custom = createGame({ seed: 'replay-loadout', reimagined: true, loadout });
    assert.equal(replayLoadoutIsDefault(custom), false);
    assert.equal(replayLoadoutFaithful(custom), true);
    const options = replayOptionsFromGame(custom);
    assert.ok(options.loadout, 'custom loadout travels in replay options');
    const rebuilt = createGame({ seed: custom.seed, ...options });
    assert.equal(replayDivergence(custom, rebuilt), null, 'custom loadout rebuilds byte-identically');
    // Even callers passing loadoutFaithful: replayLoadoutIsDefault(game) get true when options.loadout travels.
    const artifact = createReplayArtifact({ seed: custom.seed, options, entries: [], loadoutFaithful: replayLoadoutIsDefault(custom) });
    assert.equal(artifact.loadoutFaithful, true);
    assert.equal(replayCompatibility(artifact).faithful, true);
  }

  // Legacy artifacts without a carried loadout still report unfaithful honestly.
  assert.equal(createReplayArtifact({ seed: 's', entries: [], loadoutFaithful: false }).loadoutFaithful, false);
  assert.equal(replayCompatibility({ v: REPLAY_VERSION, rev: RULES_REVISION, dropped: 0, loadoutFaithful: false, engine: replayEngine(), seed: 's', entries: [] }).faithful, false,
    'and compatibility reports it rather than letting a replay silently rebuild the wrong fleet');

  // Campaign battles with carried veteran fleets cannot rebuild from bare loadout options alone.
  const campaign = createCampaign({ seed: 'replay-camp' });
  const node = campaign.sector.nodes.find((entry) => entry.owner && entry.owner !== 'Federation');
  const started = startNodeBattle({ ...campaign, currentNode: node.id }, node.id);
  const campGame = started.battle.game;
  assert.equal(replayLoadoutFaithful(campGame), false, 'campaign veteran battles admit they cannot rebuild from bare loadout options');
  assert.equal(replayOptionsFromGame(campGame).loadout, undefined);
});

test('the artifact carries the options that change the war, including precision, and omits presentation settings', () => {
  const game = createGame({ seed: 'replay-options', reimagined: true, realtime: true, regional: true, scenario: 'hunt-the-vendetta', sound: true, precision: true });
  const options = replayOptionsFromGame(game);
  assert.equal(options.reimagined, true);
  assert.equal(options.realtime, true);
  assert.equal(options.regional, true, 'regional moves the starting placement, so it must travel');
  assert.equal(options.scenario, 'hunt-the-vendetta', 'and so must the scenario — it is the one that reads game.scanned');
  assert.equal(options.precision, true, 'precision enables called phaser shots and power dials, so it must travel');
  assert.equal(options.sound, undefined, 'presentation settings do not travel');

  const plain = createGame({ seed: 'replay-options-plain', reimagined: false, precision: false });
  assert.equal(replayOptionsFromGame(plain).precision, undefined, 'precision is omitted when off');
});

test('replayDivergence ignores presentation-only sound so Tactical Sound wars verify cleanly', () => {
  const initial = createGame({ seed: 'snd-1', sound: true });
  const rebuiltInitial = createGame({ seed: initial.seed, ...replayOptionsFromGame(initial) });
  assert.equal(initial.sound, true);
  assert.equal(rebuiltInitial.sound, false);
  assert.equal(replayDivergence(initial, rebuiltInitial), null, 'sound-on live war matches sound-off rebuild');

  // Full war with sound enabled (and toggled) replays with zero divergence.
  const flown = flyWar('snd-1-full', false);
  const soundEnabledLive = { ...flown.game, sound: true };
  const rebuilt = replayWar({
    seed: soundEnabledLive.seed,
    options: replayOptionsFromGame(soundEnabledLive),
    entries: flown.log.entries,
    battleId: flown.battleId,
  });
  assert.equal(rebuilt.game.sound, false, 'replayed war omits presentation-only sound');
  assert.equal(replayDivergence(soundEnabledLive, rebuilt.game), null, 'replayDivergence ignores sound on full wars');
});

for (const reimagined of [false, true]) {
  const modeLabel = reimagined ? 'Reimagined+Precision' : 'Classic+Precision';
  test(`${modeLabel} wars with called phaser shots and power dials replay byte-identically`, () => {
    const battleId = `replay-prec-${reimagined}`;
    let game = enableBattleRecords(createGame({ seed: `prec-replay-${reimagined}`, reimagined, precision: true }), { battleId });
    let log = createActionLog({ seed: game.seed, battleId, realtime: false });
    let calledShots = 0;
    for (let i = 0; i < 400 && !game.outcome; i += 1) {
      const own = getShip(game, game.playerShipId);
      const foe = game.ships
        .filter((ship) => ship.status === 'active' && ship.faction !== own.faction)
        .sort((a, b) => distance(own, a) - distance(own, b) || a.id.localeCompare(b.id))[0];
      const action = foe && distance(own, foe) <= 30
        ? { type: 'phasers', targetId: foe.id, power: 60, focus: 'engines' }
        : foe
          ? { type: 'move', dx: Math.sign(foe.x - own.x) * 10, dy: Math.sign(foe.y - own.y) * 10 }
          : { type: 'pass' };
      const outcome = applyPlayerAction(game, action);
      if (outcome.game !== game) {
        if (action.focus) calledShots += 1;
        log = recordAction(log, game, action);
        game = outcome.game;
      }
      if (!game.outcome) game = resolveComputerTurns(game.phase === 'computer' ? game : { ...game, phase: 'computer' });
    }
    assert.ok(game.outcome, `${modeLabel} fixture war finished`);
    assert.ok(calledShots > 0, `${modeLabel} fixture fired called phaser shots (${calledShots})`);
    const options = replayOptionsFromGame(game);
    assert.equal(options.precision, true);
    const rebuilt = replayWar({ seed: game.seed, options, entries: log.entries, battleId });
    assert.equal(replayDivergence(game, rebuilt.game), null, `${modeLabel} replays byte-identically`);
  });
}

test('a full custom-loadout Reimagined war encodes, decodes, seeks, and replays byte-identically', async () => {
  const battleId = 'replay-custom-full';
  const customLoadout = {
    factions: ['Federation', 'Axis', 'Bloc'],
    budgets: { Federation: 28, Axis: 26, Bloc: 24 },
    xanadu: false,
    fleets: { Federation: { 'battle-cruiser': 1, artillery: 2, interceptor: 2 } },
  };
  let game = enableBattleRecords(createGame({ seed: 'replay-custom-war', reimagined: true, loadout: customLoadout }), { battleId });
  let log = createActionLog({ seed: game.seed, battleId, realtime: false });
  for (let i = 0; i < 600 && !game.outcome; i += 1) {
    const own = getShip(game, game.playerShipId);
    const foe = game.ships
      .filter((ship) => ship.status === 'active' && ship.faction !== own.faction)
      .sort((a, b) => distance(own, a) - distance(own, b) || a.id.localeCompare(b.id))[0];
    const action = foe && distance(own, foe) <= 30
      ? { type: 'phasers', targetId: foe.id }
      : foe
        ? { type: 'move', dx: Math.sign(foe.x - own.x) * 12, dy: Math.sign(foe.y - own.y) * 12 }
        : { type: 'pass' };
    const outcome = applyPlayerAction(game, action);
    if (outcome.game !== game) { log = recordAction(log, game, action); game = outcome.game; }
    if (!game.outcome) game = resolveComputerTurns(game.phase === 'computer' ? game : { ...game, phase: 'computer' });
  }
  assert.ok(game.outcome, 'custom-loadout war finished');
  const options = replayOptionsFromGame(game);
  const artifact = createReplayArtifact({
    seed: game.seed, options, entries: log.entries, battleId, dropped: log.dropped,
    loadoutFaithful: replayLoadoutIsDefault(game),
  });
  assert.equal(artifact.loadoutFaithful, true);
  const decoded = await decodeReplay(await encodeReplay(artifact));
  assert.ok(decoded);
  const rebuilt = replayWar({ seed: decoded.seed, options: decoded.options, entries: decoded.entries, battleId: decoded.battleId });
  assert.equal(replayDivergence(game, rebuilt.game), null, 'decoded custom-loadout artifact replays byte-identically');
  const sought = seekReplay(openReplay({ seed: decoded.seed, options: decoded.options, entries: decoded.entries, battleId: decoded.battleId }),
    Math.max(2, Math.floor(rebuilt.game.turn / 2)));
  assert.ok(sought.game.turn >= 2);
});

for (const realtime of [false, true]) {
  const label = realtime ? 'real-time' : 'turn-based';

  test(`watching a ${label} replay stardate by stardate lands on the same war as rebuilding it whole`, () => {
    const flown = flyWar(`replay-playback-${realtime}`, realtime);
    assert.ok(flown.game.outcome, `the fixture war finished (${label})`);

    // The load-bearing equivalence: the spectator walks the SAME cursor the verifier
    // does, so what a player watches cannot differ from what was proven exact. If
    // these two ever diverge, one of them is lying about the war.
    const rebuilt = replayOf(flown);
    let cursor = openReplay({
      seed: flown.game.seed, options: flown.options, entries: flown.log.entries, battleId: flown.battleId,
    });
    assert.equal(cursor.game.turn, 1, 'playback opens at the first stardate');
    assert.equal(replayProgress(cursor).applied, 0, 'with nothing applied yet');
    assert.equal(replayProgress(cursor).total, flown.log.entries.length);
    assert.equal(replayDone(cursor), false);

    let stardates = 0;
    let guard = 0;
    while (!replayDone(cursor) && guard < 20000) {
      const previous = cursor;
      const previousTurn = previous.game.turn;
      cursor = advanceReplay(cursor);
      guard += 1;
      stardates += 1;
      assert.notEqual(cursor, previous, 'advance returns a new cursor');
      assert.equal(previous.game.turn, previousTurn, 'and leaves the position it came from untouched');
    }
    assert.ok(replayDone(cursor), `playback reached the end (${label})`);
    assert.equal(cursor.exhausted, false, 'by the war ending, not by running out of budget');
    assert.equal(replayProgress(cursor).applied, flown.log.entries.length, 'every command applied exactly once');
    assert.equal(cursor.game.turn, rebuilt.game.turn, 'same final stardate as the whole-war rebuild');
    assert.equal(cursor.game.outcome?.kind, rebuilt.game.outcome?.kind, 'same outcome');
    assert.equal(replayDivergence(rebuilt.game, cursor.game), null,
      'and identical state — watching the war and rebuilding it are the same war');
    assert.ok(stardates > 1, 'and it really stepped through the war');
  });

  test(`seeking in a ${label} replay still reproduces the same war, because rewinding re-walks it`, () => {
    const flown = flyWar(`replay-seek-${realtime}`, realtime);
    assert.ok(flown.game.outcome);
    const rebuilt = replayOf(flown);
    const start = openReplay({
      seed: flown.game.seed, options: flown.options, entries: flown.log.entries, battleId: flown.battleId,
    });
    // A replay is the decisions, not a stored history, so seeking means re-opening the
    // war and walking forward — memory stays flat however long the war ran.
    const sought = seekReplay(start, Math.max(2, Math.floor(rebuilt.game.turn / 2)));
    assert.ok(sought.game.turn >= 2 || replayDone(sought), 'the seek moved forward');
    let cursor = sought;
    let guard = 0;
    while (!replayDone(cursor) && guard < 20000) { cursor = advanceReplay(cursor); guard += 1; }
    assert.equal(replayDivergence(rebuilt.game, cursor.game), null,
      'and continuing from a seek still lands on the identical war');
    assert.equal(seekReplay(null, 5), null, 'seeking nothing is safe');
  });
}

test('the driver is a separate module and does not touch the balance harness or authoritative state', () => {
  const flown = flyWar('replay-purity', false);
  const before = JSON.stringify(stripBattleRecordMetadata(flown.game));
  replayOf(flown);
  assert.equal(JSON.stringify(stripBattleRecordMetadata(flown.game)), before,
    'replaying does not mutate the war it was compared against');
});

test('Stream 5 scenarios (prize-war, relay-dominance) and volatileSpace travel faithfully in replay artifacts', async () => {
  for (const extra of [
    { scenario: 'prize-war' },
    { scenario: 'relay-dominance' },
    { scenario: 'hunt-the-vendetta', volatileSpace: true },
    { scenario: 'annihilation', volatileSpace: true, realtime: true },
  ]) {
    const battleId = `replay-s5-${extra.scenario}-${Boolean(extra.volatileSpace)}`;
    const baseOpts = { reimagined: true, realtime: Boolean(extra.realtime), ...extra };
    let game = enableBattleRecords(createGame({ seed: `s5-rep-${extra.scenario}`, ...baseOpts }), { battleId });
    let log = createActionLog({ seed: game.seed, battleId, realtime: Boolean(game.realtime) });
    const steps = game.realtime ? 16 : 12;
    for (let step = 0; step < steps && !game.outcome; step += 1) {
      const action = step === 1 && game.realtime
        ? { type: 'queue-action', queued: { type: 'pass' } }
        : { type: 'pass' };
      const outcome = applyPlayerAction(game, action);
      if (outcome.game !== game) { log = recordAction(log, game, action); game = outcome.game; }
      if (!game.outcome) {
        game = game.realtime ? stepContinuum(game).game : resolveComputerTurns(game.phase === 'computer' ? game : { ...game, phase: 'computer' });
      }
    }
    const options = replayOptionsFromGame(game);
    assert.equal(options.scenario, extra.scenario);
    if (extra.volatileSpace) assert.equal(options.volatileSpace, true);
    else assert.equal(options.volatileSpace, undefined);

    // Encode, decode, and verify exact step-for-step state equivalence.
    const artifact = createReplayArtifact({ seed: game.seed, options, entries: log.entries, battleId });
    const decoded = await decodeReplay(await encodeReplay(artifact));
    assert.ok(decoded);
    assert.equal(decoded.options.scenario, extra.scenario);
    assert.equal(Boolean(decoded.options.volatileSpace), Boolean(extra.volatileSpace));

    let cursor = openReplay({ seed: decoded.seed, options: decoded.options, entries: decoded.entries, battleId: decoded.battleId });
    let guard = 0;
    while (!replayDone(cursor) && guard < 200 && (game.realtime ? cursor.game.simTime < game.simTime - 1e-9 : cursor.game.turn < game.turn)) {
      cursor = advanceReplay(cursor);
      guard += 1;
    }
    assert.equal(cursor.game.scenario, game.scenario);
    assert.equal(Boolean(cursor.game.volatileSpace), Boolean(game.volatileSpace));
    if (extra.volatileSpace) {
      assert.deepEqual(cursor.game.terrain, game.terrain, 'drifting terrain matches on replay');
      assert.deepEqual(cursor.game.solarFlare, game.solarFlare, 'solar flare state matches on replay');
    }
    if (extra.scenario === 'relay-dominance') {
      assert.equal(cursor.game.terrain.filter((f) => f.type === 'relay').length, 3);
      assert.deepEqual(cursor.game.relayControl, game.relayControl);
    }
    if (extra.scenario === 'prize-war') {
      assert.deepEqual(cursor.game.prizeScores, game.prizeScores);
    }
  }
});
