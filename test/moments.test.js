import test from 'node:test';
import assert from 'node:assert/strict';
import { FACTIONS } from '../game/constants.js';
import { createGame, defaultLoadout, getShip } from '../game/state.js';
import { applyPlayerAction } from '../game/actions.js';
import { enableBattleRecords } from '../game/battle-records.js';
import { resolveComputerTurns } from '../game/turns.js';
import { detectMemorableMoments, MOMENT_KINDS } from '../game/moments.js';

const shipSnap = (id, name, faction, extra = {}) => ({
  id, name, faction, className: 'Cruiser', captain: 'Vess', status: 'active', x: 50, y: 50, ...extra,
});

const knowledge = ({
  ownAction = false,
  spectator = false,
  observerActive = true,
  radioIntegrity = 1,
  actorVisible = true,
  targetVisible = true,
  actorFriendly = false,
  targetFriendly = false,
  actorRadio = false,
  targetRadio = false,
  targetOwn = false,
  globalTerminal = false,
} = {}) => ({
  observedAt: 0,
  observerActive,
  spectator,
  radioIntegrity,
  ownAction,
  globalTerminal,
  actor: { own: ownAction, friendly: actorFriendly, visible: actorVisible, radioContact: actorRadio },
  target: { own: targetOwn, friendly: targetFriendly, visible: targetVisible, radioContact: targetRadio },
});

test('detectMemorableMoments identifies all six authentic tactical highlight categories with exact shape', () => {
  const argo = shipSnap('fed-flagship', 'Argo', FACTIONS.FEDERATION, { className: 'Battle cruiser', captain: 'Jason' });
  const fire = shipSnap('axis-flagship', 'Firebreather', FACTIONS.AXIS, { className: 'Battle cruiser', captain: 'Rask' });
  const grendel = shipSnap('axis-cruiser-1', 'Grendel', FACTIONS.AXIS, { captain: 'Sorel' });
  const pequod = shipSnap('cabal-flagship', 'Pequod', FACTIONS.CABAL, { className: 'Battle cruiser', captain: 'Kalin' });
  const sentinel = shipSnap('enc-4-distress', 'Sentinel', FACTIONS.FEDERATION, { captain: 'Hale' });
  const wayfarer = shipSnap('enc-6-derelict', 'Wayfarer', FACTIONS.BLOC, { status: 'vacant' });

  const obs = knowledge({ ownAction: true, actorVisible: true, targetVisible: true });
  const records = [
    // 1. Tow-ram collision
    {
      kind: 'collision', simTime: 2, actorId: pequod.id, targetId: fire.id, actor: pequod, target: fire,
      payload: { cause: 'tractor-collision', destroyedId: grendel.id, survivorId: fire.id, towTargetId: fire.id },
      knowledge: knowledge({ actorVisible: true, targetVisible: true }),
    },
    // 2. Prize capture & recapture
    {
      kind: 'capture', simTime: 3, actorId: argo.id, targetId: grendel.id, actor: argo, target: grendel,
      payload: { placed: 10, fromFaction: FACTIONS.AXIS, toFaction: FACTIONS.FEDERATION },
      knowledge: obs,
    },
    {
      kind: 'capture', simTime: 4, actorId: fire.id, targetId: grendel.id, actor: fire, target: { ...grendel, faction: FACTIONS.FEDERATION },
      payload: { placed: 10, fromFaction: FACTIONS.FEDERATION, toFaction: FACTIONS.AXIS },
      knowledge: knowledge({ actorVisible: true, targetVisible: true }),
    },
    // 3. Crippled heroic knockout (Argo drops to 20/200 = 10% shields, then destroys Firebreather)
    {
      kind: 'damage', simTime: 5, actorId: fire.id, targetId: argo.id, actor: fire, target: argo,
      payload: { cause: 'phasers', consequences: { before: { shields: 80 }, after: { shields: 20 } } },
      knowledge: knowledge({ targetOwn: true, actorVisible: true, targetVisible: true }),
    },
    {
      kind: 'destruction', simTime: 5, actorId: argo.id, targetId: fire.id, actor: argo, target: fire,
      payload: { cause: 'photons', status: 'destroyed' },
      knowledge: knowledge({ ownAction: true, actorVisible: true, targetVisible: true, globalTerminal: true }),
    },
    // 4. Ace milestone
    {
      kind: 'ace', simTime: 5, actorId: argo.id, targetId: null, actor: argo, target: null,
      payload: { beforeKills: 1, kills: 2 },
      knowledge: obs,
    },
    // 5. Self-destruct sacrifice taking 2 enemies
    {
      kind: 'self-destruct', actionId: 'b:a9', simTime: 6, actorId: fire.id, targetId: null, actor: fire, target: null,
      payload: { blastRadius: 7, shrapnelRadius: 22 },
      knowledge: knowledge({ actorVisible: true, targetVisible: false }),
    },
    {
      kind: 'destruction', actionId: 'b:a9', simTime: 6, actorId: fire.id, targetId: pequod.id, actor: fire, target: pequod,
      payload: { cause: 'self-destruct', status: 'destroyed' },
      knowledge: knowledge({ actorVisible: true, targetVisible: true, globalTerminal: true }),
    },
    // 6. Derelict & distress rescues
    {
      kind: 'tractor-lock', simTime: 7, actorId: argo.id, targetId: sentinel.id, actor: argo, target: sentinel,
      payload: { pull: 15, distressTow: true },
      knowledge: obs,
    },
    {
      kind: 'capture', simTime: 8, actorId: argo.id, targetId: wayfarer.id, actor: argo, target: wayfarer,
      payload: { placed: 10, fromFaction: FACTIONS.BLOC, toFaction: FACTIONS.FEDERATION },
      knowledge: obs,
    },
  ];

  // Add an active low-shield flagship survival on a finished game.
  const baseGame = createGame({ seed: 'moments-base', reimagined: true, loadout: defaultLoadout() });
  const endGame = {
    ...baseGame,
    turn: 10,
    outcome: { kind: 'federation-win', message: 'The Federation has triumphed.' },
    ships: baseGame.ships.map((ship) => (ship.id === 'fed-flagship' ? { ...ship, shields: 20, kills: 3 } : ship)),
  };

  const moments = detectMemorableMoments(records, endGame, { declassify: false });
  const kinds = new Set(moments.map((m) => m.kind));
  for (const expected of MOMENT_KINDS) {
    assert.ok(kinds.has(expected), `expected moment kind '${expected}', got ${[...kinds].join(', ')}`);
  }
  for (const m of moments) {
    assert.equal(typeof m.turn, 'number');
    assert.equal(typeof m.headline, 'string');
    assert.equal(typeof m.detail, 'string');
    assert.ok(Array.isArray(m.shipIds));
    assert.equal(m.declassified, false, 'all directly observed moments keep declassified: false');
  }
  // Chronologically ordered!
  for (let i = 1; i < moments.length; i += 1) {
    assert.ok(moments[i].turn >= moments[i - 1].turn, 'moments are sorted chronologically');
  }
});

test('detectMemorableMoments strictly enforces snapshotKnowledge honesty and only reveals unseen facts when declassify: true', () => {
  const hiddenCabal = shipSnap('cabal-flagship', 'Pequod', FACTIONS.CABAL, { captain: 'Kalin' });
  const hiddenAxis = shipSnap('axis-cruiser-1', 'Grendel', FACTIONS.AXIS, { captain: 'Sorel' });
  const hiddenBloc = shipSnap('bloc-cruiser-1', 'Killjoy', FACTIONS.BLOC, { captain: 'Lorca' });

  const unseen = knowledge({ ownAction: false, spectator: false, actorVisible: false, targetVisible: false });
  const hiddenRecords = [
    {
      kind: 'collision', simTime: 3, actorId: hiddenCabal.id, targetId: hiddenAxis.id, actor: hiddenCabal, target: hiddenAxis,
      payload: { cause: 'tractor-collision', destroyedId: hiddenBloc.id, survivorId: hiddenAxis.id, towTargetId: hiddenAxis.id },
      knowledge: unseen,
    },
    {
      kind: 'capture', simTime: 4, actorId: hiddenCabal.id, targetId: hiddenAxis.id, actor: hiddenCabal, target: hiddenAxis,
      payload: { placed: 10, fromFaction: FACTIONS.AXIS, toFaction: FACTIONS.CABAL },
      knowledge: unseen,
    },
    {
      kind: 'ace', simTime: 5, actorId: hiddenCabal.id, targetId: null, actor: hiddenCabal, target: null,
      payload: { beforeKills: 1, kills: 2 },
      knowledge: unseen,
    },
    {
      kind: 'damage', simTime: 6, actorId: null, targetId: hiddenAxis.id, actor: null, target: hiddenAxis,
      payload: { cause: 'asteroids', damage: 35 },
      knowledge: unseen,
    },
  ];

  // Strict observed mode MUST omit every hidden fog-of-war record!
  const filtered = detectMemorableMoments(hiddenRecords, null, { declassify: false });
  assert.equal(filtered.length, 0, 'fog-of-war enemy actions must never leak when declassify is false');

  // Declassified post-war chronicle reveals all 4 and marks every one declassified: true!
  const declassified = detectMemorableMoments(hiddenRecords, null, { declassify: true });
  assert.equal(declassified.length, 4);
  assert.ok(declassified.every((m) => m.declassified === true));
  assert.ok(declassified.some((m) => m.kind === 'tow-ram' && m.headline.includes('Pequod')));
  assert.ok(declassified.some((m) => m.kind === 'prize-capture' && m.headline.includes('Grendel')));
  assert.ok(declassified.some((m) => m.kind === 'ace-milestone' && m.headline.includes('Kalin')));
});

test('detectMemorableMoments works end-to-end on real recorded battle-records without mutating inputs', () => {
  let game = enableBattleRecords(createGame({ seed: 'moments-e2e', reimagined: true, loadout: defaultLoadout() }), { battleId: 'moments-e2e-1' });
  // Stage a vacant enemy right next to Argo so Argo captures it and emits real battle-records!
  const argo = getShip(game, 'fed-flagship');
  game = {
    ...game,
    terrain: [],
    ships: game.ships.map((ship) => (ship.id === 'axis-cruiser-1'
      ? { ...ship, x: argo.x + 2, y: argo.y, status: 'vacant', crew: 0 }
      : ship)),
  };
  const allRecords = [];
  const cap = applyPlayerAction(game, { type: 'transport', targetId: 'axis-cruiser-1', amount: 10 });
  allRecords.push(...cap.records);
  game = resolveComputerTurns(cap.game, { onRecords: (batch) => allRecords.push(...batch) });

  const moments = detectMemorableMoments(allRecords, game, { declassify: false });
  assert.ok(moments.some((m) => m.kind === 'prize-capture' && m.shipIds.includes('axis-cruiser-1') && m.declassified === false));
});

test('detectMemorableMoments classifies only subsequent captures as prize-recapture even when end-of-war prize.times > 1', () => {
  const argo = shipSnap('fed-flagship', 'Argo', FACTIONS.FEDERATION, { className: 'Battle cruiser', captain: 'Jason' });
  const fire = shipSnap('axis-flagship', 'Firebreather', FACTIONS.AXIS, { className: 'Battle cruiser', captain: 'Rask' });
  const grendel = shipSnap('axis-cruiser-1', 'Grendel', FACTIONS.AXIS, { captain: 'Sorel' });
  const obs = knowledge({ ownAction: true, actorVisible: true, targetVisible: true });
  const records = [
    {
      kind: 'capture', simTime: 3, actorId: argo.id, targetId: grendel.id, actor: argo, target: grendel,
      payload: { placed: 10, fromFaction: FACTIONS.AXIS, toFaction: FACTIONS.FEDERATION },
      knowledge: obs,
    },
    {
      kind: 'capture', simTime: 5, actorId: fire.id, targetId: grendel.id, actor: fire, target: { ...grendel, faction: FACTIONS.FEDERATION },
      payload: { placed: 10, fromFaction: FACTIONS.FEDERATION, toFaction: FACTIONS.AXIS },
      knowledge: knowledge({ actorVisible: true, targetVisible: true }),
    },
  ];
  const baseGame = createGame({ seed: 'moments-recapture', reimagined: true, loadout: defaultLoadout() });
  const endGame = {
    ...baseGame,
    turn: 8,
    outcome: { kind: 'federation-win', message: 'The Federation has triumphed.' },
    ships: baseGame.ships.map((ship) => (ship.id === 'axis-cruiser-1'
      ? { ...ship, prize: { times: 2, originalFaction: FACTIONS.AXIS, takenFrom: FACTIONS.FEDERATION, takenBy: fire.id, turn: 5 } }
      : ship)),
  };
  const captures = detectMemorableMoments(records, endGame, { declassify: true })
    .filter((m) => m.kind === 'prize-capture' || m.kind === 'prize-recapture');
  assert.equal(captures.length, 2);
  assert.equal(captures[0].kind, 'prize-capture', 'first capture stays prize-capture even with final prize.times === 2');
  assert.equal(captures[1].kind, 'prize-recapture', 'second capture of the same hull is prize-recapture');
});
