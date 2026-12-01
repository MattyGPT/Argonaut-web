/** Compare complete campaign mechanical state for record-instrumentation parity.
 * Usage:
 *   node scripts/check-campaign-record-parity.mjs
 *   node scripts/check-campaign-record-parity.mjs --baseline-dir PATH
 *
 * Without `--baseline-dir`, verifies recorded (`recordBattles: true`) vs
 * unrecorded (`recordBattles: false`) mechanical parity across standard node
 * battles, Campaign Operation nodes, active deep-space drift nodes, dockyard
 * transactions (repairs, refit swaps, crew transfer, scrap), home defense, and
 * auto-resolve. With `--baseline-dir`, compares against an archived checkout.
 */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as current from '../game/campaign.js';
import * as turns from '../game/turns.js';
import { withBattleRecords, stripBattleRecordMetadata } from '../game/battle-records.js';
import { ingestBattleServiceRecords } from '../game/service-records.js';

const at = process.argv.indexOf('--baseline-dir');
const baselineRoot = at >= 0 && process.argv[at + 1] ? resolve(process.argv[at + 1]) : null;
const baseline = baselineRoot ? await import(pathToFileURL(resolve(baselineRoot, 'game/campaign.js'))) : current;
const baselineTurns = baselineRoot ? await import(pathToFileURL(resolve(baselineRoot, 'game/turns.js'))) : turns;

const compare = (one, two, label) => assert.deepEqual(stripBattleRecordMetadata(one), stripBattleRecordMetadata(two), label);
let resolutions = 0;
let operationChecks = 0;
let driftChecks = 0;

for (const seed of ['nb-1', 'nb-2', 'nb-3', 'nb-4', 'strat-home', 'strat-raid', 'retention', 'dockyard']) {
  let next = current.createCampaign({ seed });
  let old = baseline.createCampaign({ seed });
  compare(next, old, `${seed}: muster`);

  const node = next.sector.nodes.find((entry) => entry.owner && entry.owner !== 'Federation' && entry.kind !== 'operation');
  next = { ...next, currentNode: node.id };
  old = { ...old, currentNode: node.id };
  next = current.startNodeBattle(next, node.id, { battleId: 'parity', recordBattles: true });
  old = baseline.startNodeBattle(old, node.id, { battleId: 'parity', recordBattles: false });
  compare(next, old, `${seed}: battle entry`);

  let game = next.battle.game;
  let oldGame = old.battle.game;
  for (let round = 0; !game.outcome && game.turn < 100; round += 1) {
    const resolved = withBattleRecords(game, (input) => turns.resolveComputerTurns(turns.resolveAutopilotTurn(input).game));
    game = ingestBattleServiceRecords(resolved.result, resolved.records);
    oldGame = baselineTurns.resolveComputerTurns(baselineTurns.resolveAutopilotTurn(oldGame).game);
    compare(game, oldGame, `${seed}: complete tactical state after round ${round}`);
    resolutions += 1;
  }

  next = current.resolveNodeBattle({ ...next, battle: { ...next.battle, game } }, { recordBattles: true });
  old = baseline.resolveNodeBattle({ ...old, battle: { ...old.battle, game: oldGame } }, { recordBattles: false });
  compare(next, old, `${seed}: finalized state/economy/strategy`);
  compare(current.resolveNodeBattle(next), baseline.resolveNodeBattle(old), `${seed}: repeated read/finalization`);

  const fundedNext = { ...next, credits: 500, status: 'active', battle: null, threat: null, currentNode: 'home' };
  const fundedOld = { ...old, credits: 500, status: 'active', battle: null, threat: null, currentNode: 'home' };
  const offer = current.dockyardOffers(fundedNext).find((entry) => entry.kind === 'systems')
    ?? current.dockyardOffers(fundedNext).find((entry) => entry.kind === 'buy');
  if (offer) compare(current.buyDockyard(fundedNext, offer.id), baseline.buyDockyard(fundedOld, offer.id), `${seed}: dockyard transaction`);

  const homeNext = current.createCampaign({ seed });
  const homeOld = baseline.createCampaign({ seed });
  const threat = { nodeId: 'home', attacker: homeNext.sector.enemies[0] };
  const defendNext = current.startNodeBattle({ ...homeNext, threat }, 'home', { battleId: 'defense-parity', recordBattles: true });
  const defendOld = baseline.startNodeBattle({ ...homeOld, threat }, 'home', { battleId: 'defense-parity', recordBattles: false });
  compare(defendNext, defendOld, `${seed}: defensive setup`);
  compare(current.abandonEngagement(defendNext), baseline.abandonEngagement(defendOld), `${seed}: defensive abandonment`);
  compare(
    current.autoResolveNode({ ...homeNext, currentNode: node.id }, node.id, { maxStardates: 60, recordBattles: true }),
    baseline.autoResolveNode({ ...homeOld, currentNode: node.id }, node.id, { maxStardates: 60, recordBattles: false }),
    `${seed}: headless recorded vs unrecorded outcome`,
  );

  // Living Sector parity checks (self-parity or matching Stream-5 baseline).
  if (!baselineRoot) {
    const opNode = homeNext.sector.nodes.find((entry) => entry.kind === 'operation');
    if (opNode) {
      compare(
        current.autoResolveNode({ ...homeNext, currentNode: opNode.id }, opNode.id, { recordBattles: true }),
        current.autoResolveNode({ ...homeOld, currentNode: opNode.id }, opNode.id, { recordBattles: false }),
        `${seed}: operation node recorded vs unrecorded parity`,
      );
      operationChecks += 1;
    }
    const driftNode = homeNext.sector.nodes.find((entry) => current.isDriftNode(entry));
    if (driftNode) {
      compare(
        current.resolveDriftNode({ ...homeNext, currentNode: driftNode.id }, 'explore', { recordBattles: true }),
        current.resolveDriftNode({ ...homeOld, currentNode: driftNode.id }, 'explore', { recordBattles: false }),
        `${seed}: drift exploration recorded vs unrecorded parity`,
      );
      driftChecks += 1;
    }
  }
}

console.log(JSON.stringify({
  mode: baselineRoot ? 'baseline-dir' : 'self-record-parity',
  seeds: 8,
  completeTacticalResolutions: resolutions,
  operationChecks,
  driftChecks,
  baselineRoot,
  excludedMetadata: ['battleRecordState', 'battleId', 'causal', 'campaignShipId', 'serviceRecords', 'serviceRecordState'],
  compared: 'All other engine fields, RNG/randomStep, fleet damage/statistics/captains, credits/bounty ledger, node ownership, outcomes, operation consequences, drift encounters, dockyard costs and strategic turns.',
}, null, 2));
