import test from 'node:test';
import assert from 'node:assert/strict';
import { FACTIONS, RULES_REVISION, SCENARIO_IDS } from '../game/constants.js';
import { createGame, defaultLoadout } from '../game/state.js';
import { enableBattleRecords } from '../game/battle-records.js';
import {
  CHALLENGE_VERSION,
  decodeChallenge,
  encodeChallenge,
  fnv1aHex,
  formatScoreJson,
  formatScoreText,
  scoreWar,
  verifyScoreChecksum,
} from '../game/challenges.js';

test('encodeChallenge and decodeChallenge round-trip URL-safely across all modes, scenarios, and mutators', () => {
  const cases = [
    { seed: 'classic-seed', reimagined: false, realtime: false, scenario: 'annihilation', volatileSpace: false, precision: false },
    { seed: 'reim-prize', reimagined: true, realtime: false, scenario: 'prize-war', volatileSpace: true, precision: true },
    { seed: 'rt-relays-2026', reimagined: true, realtime: true, scenario: 'relay-dominance', volatileSpace: true, precision: false },
    { seed: 'hunt-v', reimagined: true, realtime: false, scenario: 'hunt-the-vendetta', volatileSpace: false, precision: true },
    { seed: 'hold-x', reimagined: true, realtime: true, scenario: 'defend-xanadu', volatileSpace: false, precision: false },
  ];

  for (const opts of cases) {
    const code = encodeChallenge(opts);
    assert.match(code, /^ARG1-[A-Za-z0-9_-]+-[0-9a-f]{8}$/, `compact URL-safe format: ${code}`);
    assert.equal(code, encodeChallenge(opts), 'deterministic');

    const decoded = decodeChallenge(code);
    assert.deepEqual(decoded, {
      ...opts,
      rulesRevision: RULES_REVISION,
      compatible: true,
    });

    // Also decodes from hash fragments and query URLs!
    assert.deepEqual(decodeChallenge(`#challenge=${code}`), decoded);
    assert.deepEqual(decodeChallenge(`https://example.test/argonaut/?challenge=${code}`), decoded);
  }

  // Accepts a live game state directly too.
  const live = createGame({ seed: 'direct-game', realtime: true, scenario: 'prize-war', volatileSpace: true, precision: true });
  const fromGame = decodeChallenge(encodeChallenge(live));
  assert.equal(fromGame.seed, 'direct-game');
  assert.equal(fromGame.realtime, true);
  assert.equal(fromGame.reimagined, true);
  assert.equal(fromGame.scenario, 'prize-war');
  assert.equal(fromGame.volatileSpace, true);
  assert.equal(fromGame.precision, true);

  // Older rulesRevision decodes cleanly with compatible: false.
  const older = decodeChallenge(encodeChallenge({ seed: 'old', rulesRevision: 'rules-2026-01-01a' }));
  assert.equal(older.rulesRevision, 'rules-2026-01-01a');
  assert.equal(older.compatible, false);
  assert.equal(SCENARIO_IDS.includes(older.scenario), true);
});

test('decodeChallenge rejects tampered, truncated, or malformed codes safely without throwing', () => {
  const valid = encodeChallenge({ seed: 'integrity-check', reimagined: true, volatileSpace: true });
  assert.equal(decodeChallenge(''), null);
  assert.equal(decodeChallenge(null), null);
  assert.equal(decodeChallenge(undefined), null);
  assert.equal(decodeChallenge('NOT-A-CODE'), null);
  assert.equal(decodeChallenge(valid.slice(0, -1)), null, 'truncated checksum rejected');
  // Flip one character in the checksum
  const badHash = valid.slice(0, -1) + (valid.endsWith('0') ? '1' : '0');
  assert.equal(decodeChallenge(badHash), null, 'corrupted checksum rejected');
  // Flip one character in the payload body
  const flippedBody = `${valid.slice(0, 6)}${valid[6] === 'A' ? 'B' : 'A'}${valid.slice(7)}`;
  assert.equal(decodeChallenge(flippedBody), null, 'tampered body fails FNV-1a verification');
});

test('scoreWar produces deterministic grades, casualties, prizes, scars, verified checksum, and clean text/JSON exports', () => {
  const base = enableBattleRecords(
    createGame({ seed: 'score-s-rank', reimagined: true, scenario: 'prize-war', volatileSpace: true, loadout: defaultLoadout() }),
    { battleId: 'battle-score-001' },
  );
  // Construct a decisive Federation victory with 0 losses, 2 captured & held prizes, and battle scars.
  const finished = {
    ...base,
    turn: 22,
    prizesTaken: { Federation: 2 },
    outcome: { kind: 'federation-win', message: 'The Federation has triumphed.  The galaxy will live in peace.' },
    ships: base.ships.map((ship) => {
      if (ship.id === 'fed-flagship') {
        return { ...ship, kills: 4, scars: [{ cause: 'phasers', arc: 'fore', weight: 3 }, { cause: 'photons', arc: 'port', weight: 2 }] };
      }
      if (ship.faction === FACTIONS.FEDERATION) return ship;
      if (ship.id === 'axis-cruiser-1' || ship.id === 'bloc-cruiser-1') {
        return {
          ...ship,
          faction: FACTIONS.FEDERATION,
          status: 'active',
          prize: { from: ship.faction, by: 'fed-flagship', byFaction: FACTIONS.FEDERATION, turn: 15, captain: ship.captain, times: 1 },
        };
      }
      return { ...ship, status: 'destroyed', shields: 0, crew: 0 };
    }),
  };

  const before = JSON.stringify(finished);
  const summary = scoreWar(finished);
  assert.equal(JSON.stringify(finished), before, 'scoreWar never mutates game');

  assert.equal(summary.version, CHALLENGE_VERSION);
  assert.equal(summary.battleId, 'battle-score-001');
  assert.equal(summary.rulesRevision, RULES_REVISION);
  assert.equal(summary.victory, true);
  assert.equal(summary.grade, 'S');
  assert.equal(summary.stardates, 22);
  assert.equal(summary.casualties.federationLost, 0);
  assert.equal(summary.prizes.captured, 2);
  assert.equal(summary.prizes.held, 2);
  assert.equal(summary.prizes.lost, 0);
  assert.equal(summary.scars.marks, 2);
  assert.equal(summary.scars.weight, 5);
  assert.equal(summary.scars.scarredHulls, 1);
  assert.match(summary.checksum, /^[0-9a-f]{8}$/);
  assert.equal(verifyScoreChecksum(summary), true);

  // Determinism & tamper detection on parsed JSON export!
  assert.deepEqual(scoreWar(finished), summary);
  const parsed = JSON.parse(summary.json);
  assert.equal(parsed.text, undefined);
  assert.equal(parsed.json, undefined);
  assert.equal(verifyScoreChecksum(parsed), true);
  assert.equal(verifyScoreChecksum({ ...parsed, score: parsed.score + 1 }), false, 'tampered score fails checksum');
  assert.equal(formatScoreJson(summary), summary.json);
  assert.equal(formatScoreText(summary), summary.text);

  // Plain-text export includes all headline facts.
  assert.match(summary.text, /ARGONAUT — BATTLE SCORE CARD/);
  assert.match(summary.text, /Grade: S/);
  assert.match(summary.text, /volatile-space/);
  assert.match(summary.text, new RegExp(summary.checksum));
  assert.match(summary.text, new RegExp(summary.challengeCode));

  // Defeat gets lower grade (D).
  const defeat = {
    ...base,
    turn: 50,
    outcome: { kind: 'alliance-win', message: 'Axis forces have won.' },
    ships: base.ships.map((ship) => (ship.faction === FACTIONS.FEDERATION ? { ...ship, status: 'destroyed', shields: 0, crew: 0 } : ship)),
  };
  const lossScore = scoreWar(defeat);
  assert.equal(lossScore.victory, false);
  assert.equal(lossScore.grade, 'D');
  assert.equal(verifyScoreChecksum(lossScore), true);
  assert.equal(fnv1aHex('argonaut'), fnv1aHex('argonaut'));
});
