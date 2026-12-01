/**
 * L2 — Memorable Moments Detector (Stream 5).
 *
 * Pure, `snapshotKnowledge`-honest detector scanning recorded `battle-records`
 * for authentic tactical highlights without ever fabricating facts or leaking
 * fog-of-war intel:
 *  - Tow-ram / Hazard slam (tractor collisions, tractor-dragged asteroid/storm slams, heavy rock strikes)
 *  - Prize capture & recapture
 *  - Heroic survival / Last stand (crippled kills below 15% shields, or battered survivor finishing the war)
 *  - Ace milestone (ace threshold crossings and multi-kill engagement streaks)
 *  - Self-destruct sacrifice
 *  - Derelict & distress rescue
 *
 * Every returned moment carries `{ turn, kind, headline, detail, shipIds, declassified }`
 * ready for `ui/chronicle.js`. Never imports `ui/` and consumes zero randomness.
 */
import { ACE_KILLS, FACTIONS, SHIP_TEMPLATES, TERRAIN } from './constants.js';
import { distance, getShip, isActive, isDrone, isNeutral, shieldCapacity } from './state.js';

export const MOMENT_KINDS = Object.freeze([
  'tow-ram',
  'prize-capture',
  'prize-recapture',
  'heroic-survival',
  'ace-milestone',
  'self-destruct',
  'derelict-rescue',
]);

const CRIPPLED_SHIELD_RATIO = 0.15;
const HEAVY_ASTEROID_DAMAGE = 25;

const TEMPLATE_BY_CLASS = Object.freeze(Object.fromEntries(
  Object.values(SHIP_TEMPLATES).map((template) => [template.className, template]),
));

const capacityOf = (ship, game = null) => {
  if (!ship) return 0;
  if (ship.className && TEMPLATE_BY_CLASS[ship.className]) return TEMPLATE_BY_CLASS[ship.className].shields;
  const live = game && ship.id ? getShip(game, ship.id) : null;
  return live ? shieldCapacity(live) : 0;
};

const turnOf = (record) => Math.max(1, Math.floor(Number(record?.simTime) || 0) + 1);

const nameOf = (snapshot, fallback = 'an unidentified vessel') => (
  typeof snapshot?.name === 'string' && snapshot.name ? snapshot.name : fallback
);

/**
 * Evaluates event-time epistemic visibility strictly off `record.knowledge`,
 * matching the battle journal's honesty contract without importing `ui/`.
 */
const knowledgeAccess = (record) => {
  const k = record?.knowledge;
  if (!k) {
    return {
      observable: false,
      actorKnown: false,
      targetKnown: false,
      terminal: false,
      own: false,
    };
  }
  const all = k.spectator === true;
  const own = k.ownAction === true;
  const received = k.target?.own === true;
  const radio = Number(k.radioIntegrity) || 0;
  const radioKnown = (part) => Boolean(part?.friendly && part?.radioContact && radio > 0);
  const visible = (part) => all || Boolean(part?.own || (k.observerActive !== false && part?.visible));
  const known = (part) => visible(part) || radioKnown(part);
  const terminal = k.globalTerminal === true;
  const actorKnown = own || known(k.actor);
  const targetKnown = terminal || known(k.target);
  const observable = own || received || all || known(k.actor) || known(k.target);
  return { observable, actorKnown, targetKnown, terminal, own };
};

const uniqueIds = (ids) => [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];

const insideStormCore = (game, point) => {
  if (!game?.terrain || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  return game.terrain.some((feature) => feature.type === 'ion-storm'
    && distance(point, feature) <= feature.radius * TERRAIN.ionStormCore);
};

/**
 * Detects authentic tactical highlights from recorded `battle-records`.
 *
 * When `declassify` is `false` (default): strictly respects `snapshotKnowledge`
 * on every record — hidden fog-of-war actions are omitted and unattributed
 * actors are never leaked.
 * When `declassify` is `true`: includes post-war declassified highlights from
 * raw returns, stamping `declassified: true` on any moment whose facts were not
 * directly observed by the flagship during the war.
 */
export const detectMemorableMoments = (records, game = null, { declassify = false } = {}) => {
  const list = Array.isArray(records) ? records.filter((rec) => rec && typeof rec.kind === 'string') : [];
  const moments = [];

  // Fact trackers derived strictly from the supplied records.
  const latestShields = new Map();
  const recentTows = new Map(); // targetId -> { simTime, actor, observed, record }
  const capturedBefore = new Set();
  const killCounts = new Map(); // actorId -> count (for single-engagement multi-kill streaks)
  const aceRecorded = new Set(); // `${actorId}:${milestone}`
  const crippledKillRecorded = new Set(); // `${actorId}:${turn}`
  const rescueRecorded = new Set(); // shipId
  const selfDestructCasualties = new Map(); // actionId -> { total, observed, enemies, observedEnemies, victimIds, observedVictimIds }

  // Pre-pass: gather self-destruct casualties per actionId so the sacrifice
  // moment reports the exact factual blast toll without duplicating cards.
  for (const rec of list) {
    if (rec.kind !== 'destruction' || rec.payload?.cause !== 'self-destruct' || !rec.actionId) continue;
    const entry = selfDestructCasualties.get(rec.actionId) ?? {
      total: 0, observed: 0, enemies: 0, observedEnemies: 0, victimIds: [], observedVictimIds: [],
    };
    const isSelf = rec.actorId && rec.targetId && rec.actorId === rec.targetId;
    if (!isSelf) {
      const access = knowledgeAccess(rec);
      const hostile = rec.actor?.faction && rec.target?.faction && rec.actor.faction !== rec.target.faction;
      entry.total += 1;
      if (hostile) entry.enemies += 1;
      if (rec.targetId) entry.victimIds.push(rec.targetId);
      if (access.observable || access.terminal) {
        entry.observed += 1;
        if (hostile) entry.observedEnemies += 1;
        if (rec.targetId) entry.observedVictimIds.push(rec.targetId);
      }
    }
    selfDestructCasualties.set(rec.actionId, entry);
  }

  const pushMoment = (moment) => {
    moments.push({
      turn: moment.turn,
      kind: moment.kind,
      headline: moment.headline,
      detail: moment.detail,
      shipIds: uniqueIds(moment.shipIds ?? []),
      declassified: Boolean(moment.declassified),
    });
  };

  for (const rec of list) {
    const turn = turnOf(rec);
    const access = knowledgeAccess(rec);
    const payload = rec.payload ?? {};

    // Track observed / raw post-event shield states for crippled-heroism detection.
    const afterShields = payload.consequences?.after?.shields;
    if (rec.targetId && Number.isFinite(afterShields)) {
      latestShields.set(rec.targetId, {
        shields: afterShields,
        capacity: capacityOf(rec.target, game),
        observed: access.observable && access.targetKnown,
      });
    }

    // 1. Tractor locks (remember for hazard slams; also detect distress rescues & ion-storm core dumps).
    if (rec.kind === 'tractor-lock') {
      if (rec.targetId) {
        recentTows.set(rec.targetId, {
          simTime: Number(rec.simTime) || 0,
          actor: rec.actor,
          actorId: rec.actorId,
          actorKnown: access.actorKnown,
          observable: access.observable,
        });
      }
      // Distress tow rescue!
      if (payload.distressTow && rec.targetId && !rescueRecorded.has(`tow:${rec.targetId}`)) {
        if (access.observable || declassify) {
          const needsDeclass = !access.observable || !access.actorKnown || !access.targetKnown;
          if (!needsDeclass || declassify) {
            rescueRecorded.add(`tow:${rec.targetId}`);
            const tugName = nameOf(rec.actor);
            const wardName = nameOf(rec.target);
            pushMoment({
              turn,
              kind: 'derelict-rescue',
              headline: `${tugName} takes distressed ${wardName} under tow`,
              detail: `${tugName} locked a rescue tractor beam onto the stranded ${wardName} (pull ${payload.pull ?? 0}u).`,
              shipIds: [rec.actorId, rec.targetId],
              declassified: needsDeclass,
            });
          }
        }
      }
      // Tractor dump into an ion-storm core!
      if (payload.destination && insideStormCore(game, payload.destination) && rec.actor?.faction !== rec.target?.faction) {
        const needsDeclass = !access.observable || !access.actorKnown || !access.targetKnown;
        if (!needsDeclass || declassify) {
          const caster = nameOf(rec.actor);
          const victim = nameOf(rec.target);
          pushMoment({
            turn,
            kind: 'tow-ram',
            headline: `${caster} drags ${victim} into an ion storm core`,
            detail: `${caster}'s tractor beam hauled ${victim} into jamming core coordinates (${Math.round(payload.destination.x)}, ${Math.round(payload.destination.y)}).`,
            shipIds: [rec.actorId, rec.targetId],
            declassified: needsDeclass,
          });
        }
      }
      continue;
    }

    // 2. Tow-ram collision (`collision` with `cause: 'tractor-collision'`).
    if (rec.kind === 'collision' && payload.cause === 'tractor-collision') {
      const needsDeclass = !access.observable || !access.actorKnown || !access.targetKnown;
      if (!needsDeclass || declassify) {
        const caster = nameOf(rec.actor);
        const destroyedShip = (game && payload.destroyedId ? getShip(game, payload.destroyedId) : null)
          ?? (rec.target?.id === payload.destroyedId ? rec.target : null);
        const survivorShip = (game && payload.survivorId ? getShip(game, payload.survivorId) : null)
          ?? (rec.target?.id === payload.survivorId ? rec.target : null);
        const destroyedName = nameOf(destroyedShip, payload.destroyedId ?? 'a hull');
        const survivorName = nameOf(survivorShip, payload.survivorId ?? 'another hull');
        pushMoment({
          turn,
          kind: 'tow-ram',
          headline: `${caster} scores a tractor tow-ram, destroying ${destroyedName}`,
          detail: `${caster}'s tractor beam slammed ${destroyedName} and ${survivorName} together — ${destroyedName} was destroyed and ${survivorName} crippled.`,
          shipIds: [rec.actorId, payload.destroyedId, payload.survivorId],
          declassified: needsDeclass,
        });
      }
      continue;
    }

    // 3. Asteroid hazard slam (tractor-dumped into rocks OR heavy rock strike).
    if (rec.kind === 'damage' && payload.cause === 'asteroids') {
      const tow = rec.targetId ? recentTows.get(rec.targetId) : null;
      const recentlyTowed = Boolean(tow && Math.abs((Number(rec.simTime) || 0) - tow.simTime) <= 1.01
        && tow.actor?.faction !== rec.target?.faction);
      const dmg = Number(payload.damage) || Math.abs(payload.consequences?.delta?.shields ?? 0);
      if (recentlyTowed || dmg >= HEAVY_ASTEROID_DAMAGE) {
        const actorVisible = recentlyTowed ? (tow.actorKnown && tow.observable) : true;
        const needsDeclass = !access.observable || !access.targetKnown || !actorVisible;
        if (!needsDeclass || declassify) {
          const victim = nameOf(rec.target);
          if (recentlyTowed) {
            const caster = nameOf(tow.actor);
            pushMoment({
              turn,
              kind: 'tow-ram',
              headline: `${caster} dumps ${victim} into an asteroid field`,
              detail: `${victim} took ${dmg} shield damage from rock impacts after ${caster}'s tractor haul.`,
              shipIds: [tow.actorId, rec.targetId],
              declassified: needsDeclass,
            });
          } else {
            pushMoment({
              turn,
              kind: 'tow-ram',
              headline: `Heavy asteroid strike rakes ${victim}`,
              detail: `${victim} suffered ${dmg} shield damage in an asteroid belt.`,
              shipIds: [rec.targetId],
              declassified: needsDeclass,
            });
          }
        }
      }
      continue;
    }

    // 4. Prize capture, recapture, and derelict encounter salvage.
    if (rec.kind === 'capture') {
      const needsDeclass = !access.observable || !access.actorKnown || !access.targetKnown;
      if (!needsDeclass || declassify) {
        const boarder = nameOf(rec.actor);
        const prize = nameOf(rec.target);
        const fromFaction = payload.fromFaction ?? rec.target?.faction ?? 'unknown';
        const toFaction = payload.toFaction ?? rec.actor?.faction ?? 'unknown';
        const isDerelict = Boolean(
          (rec.targetId && rec.targetId.includes('-derelict'))
          || (game && rec.targetId && getShip(game, rec.targetId)?.encounter?.type === 'derelict'),
        );
        const isRecapture = Boolean(
          (rec.targetId && capturedBefore.has(rec.targetId))
          || (game && rec.targetId && (getShip(game, rec.targetId)?.prize?.times ?? 0) > 1),
        );
        if (rec.targetId) capturedBefore.add(rec.targetId);
        if (isDerelict && !isRecapture) {
          pushMoment({
            turn,
            kind: 'derelict-rescue',
            headline: `${boarder} salvages derelict ${prize}`,
            detail: `${boarder} beamed ${payload.placed ?? 'a boarding'} crew onto the drifting ${prize} (${fromFaction} → ${toFaction}).`,
            shipIds: [rec.actorId, rec.targetId],
            declassified: needsDeclass,
          });
        } else {
          pushMoment({
            turn,
            kind: isRecapture ? 'prize-recapture' : 'prize-capture',
            headline: isRecapture
              ? `${boarder} recaptures ${prize} for the ${toFaction}`
              : `${boarder} captures ${prize} as a ${toFaction} prize`,
            detail: `${boarder} boarded ${prize} with ${payload.placed ?? 'a prize'} crew (${fromFaction} → ${toFaction}).`,
            shipIds: [rec.actorId, rec.targetId],
            declassified: needsDeclass,
          });
        }
      }
      continue;
    }

    // 5. Derelict / distress rescue via dockyard repair, operation rescue, or friendly re-manning.
    if (rec.kind === 'rescue-completed') {
      const needsDeclass = !access.observable && !access.terminal;
      if (!needsDeclass || declassify) {
        const ward = nameOf(rec.target);
        pushMoment({
          turn,
          kind: 'derelict-rescue',
          headline: `${ward} rescued and extracted`,
          detail: `${ward} reached safety${payload.timing ? ` (${payload.timing})` : ''}.`,
          shipIds: [rec.actorId, rec.targetId],
          declassified: needsDeclass,
        });
      }
      continue;
    }
    if (rec.kind === 'docking' && rec.actorId && !rescueRecorded.has(`dock:${rec.actorId}`)) {
      const liveShip = game ? getShip(game, rec.actorId) : null;
      const isDistress = Boolean(rec.actorId.includes('-distress') || liveShip?.encounter?.type === 'distress');
      if (isDistress) {
        const needsDeclass = !access.observable || !access.actorKnown;
        if (!needsDeclass || declassify) {
          rescueRecorded.add(`dock:${rec.actorId}`);
          const ward = nameOf(rec.actor);
          const base = nameOf(rec.target, 'dockyard');
          pushMoment({
            turn,
            kind: 'derelict-rescue',
            headline: `Distressed ${ward} reaches ${base} for rescue`,
            detail: `${ward} docked safely at ${base} to restore drive and crew.`,
            shipIds: [rec.actorId, rec.targetId],
            declassified: needsDeclass,
          });
        }
      }
      continue;
    }
    if (rec.kind === 'crew-transfer' && payload.consequences?.before?.status === 'vacant' && payload.consequences?.after?.status === 'active') {
      const needsDeclass = !access.observable || !access.actorKnown || !access.targetKnown;
      if (!needsDeclass || declassify) {
        const rescuer = nameOf(rec.actor);
        const hull = nameOf(rec.target);
        pushMoment({
          turn,
          kind: 'derelict-rescue',
          headline: `${rescuer} restores adrift ${hull} to service`,
          detail: `${rescuer} transferred ${payload.placed ?? 'a relief'} crew to bring vacant ${hull} back into the fight.`,
          shipIds: [rec.actorId, rec.targetId],
          declassified: needsDeclass,
        });
      }
      continue;
    }

    // 6. Ace milestones (`ace` threshold crossings & multi-kill engagement streaks).
    if (rec.kind === 'ace' && rec.actorId) {
      const kills = Number(payload.kills) || ACE_KILLS;
      const key = `${rec.actorId}:ace`;
      if (!aceRecorded.has(key)) {
        const needsDeclass = !access.observable || !access.actorKnown;
        if (!needsDeclass || declassify) {
          aceRecorded.add(key);
          const shipName = nameOf(rec.actor);
          const captain = rec.actor?.captain ? `Captain ${rec.actor.captain} of ${shipName}` : shipName;
          pushMoment({
            turn,
            kind: 'ace-milestone',
            headline: `${captain} achieves ace status (${kills} kills)`,
            detail: `${captain} crossed the ${ACE_KILLS}-kill ace threshold in combat.`,
            shipIds: [rec.actorId],
            declassified: needsDeclass,
          });
        }
      }
      continue;
    }

    // 7. Self-destruct sacrifice.
    if (rec.kind === 'self-destruct') {
      const toll = rec.actionId ? selfDestructCasualties.get(rec.actionId) : null;
      const needsDeclass = !access.observable || !access.actorKnown;
      if (!needsDeclass || declassify) {
        const hull = nameOf(rec.actor);
        const enemies = declassify ? (toll?.enemies ?? 0) : (toll?.observedEnemies ?? 0);
        const total = declassify ? (toll?.total ?? 0) : (toll?.observed ?? 0);
        const victims = declassify ? (toll?.victimIds ?? []) : (toll?.observedVictimIds ?? []);
        const tollNote = enemies > 0
          ? `, destroying ${enemies} hostile hull${enemies === 1 ? '' : 's'}`
          : total > 0
            ? `, catching ${total} nearby hull${total === 1 ? '' : 's'} in the blast`
            : '';
        pushMoment({
          turn,
          kind: 'self-destruct',
          headline: `${hull} self-destructs${tollNote}`,
          detail: `${hull} detonated its core (blast radius ${payload.blastRadius ?? 0}u)${tollNote || ' in a final sacrifice'}.`,
          shipIds: [rec.actorId, ...victims],
          declassified: needsDeclass,
        });
      }
      continue;
    }

    // 8. Combat knockouts (`destruction` / `vacancy`): track multi-kill ace streaks
    //    AND crippled heroic kills (disabling/destroying an enemy while <= 15% shields).
    if ((rec.kind === 'destruction' || rec.kind === 'vacancy') && rec.actorId && rec.targetId && rec.actorId !== rec.targetId) {
      const hostile = !rec.actor?.faction || !rec.target?.faction || rec.actor.faction !== rec.target.faction;
      if (hostile) {
        const nextKills = (killCounts.get(rec.actorId) ?? 0) + 1;
        killCounts.set(rec.actorId, nextKills);
        if (nextKills >= 3 && !aceRecorded.has(`${rec.actorId}:streak-${nextKills}`)) {
          const needsDeclass = !access.observable || !access.actorKnown;
          if (!needsDeclass || declassify) {
            aceRecorded.add(`${rec.actorId}:streak-${nextKills}`);
            const shipName = nameOf(rec.actor);
            const captain = rec.actor?.captain ? `Captain ${rec.actor.captain} of ${shipName}` : shipName;
            pushMoment({
              turn,
              kind: 'ace-milestone',
              headline: `${captain} scores ${nextKills} kills in one engagement`,
              detail: `${shipName} claimed ${nameOf(rec.target)} as its ${nextKills}th confirmed knockout of the battle.`,
              shipIds: [rec.actorId, rec.targetId],
              declassified: needsDeclass,
            });
          }
        }

        // Heroic last-stand kill while crippled (< 15% shields).
        const state = latestShields.get(rec.actorId);
        const crippled = Boolean(state && state.capacity > 0 && state.shields <= state.capacity * CRIPPLED_SHIELD_RATIO);
        const heroKey = `${rec.actorId}:${turn}`;
        if (crippled && !crippledKillRecorded.has(heroKey)) {
          const needsDeclass = !access.observable || !access.actorKnown || !access.targetKnown || !state.observed;
          if (!needsDeclass || declassify) {
            crippledKillRecorded.add(heroKey);
            const pct = Math.round((state.shields / state.capacity) * 100);
            const actorName = nameOf(rec.actor);
            const targetName = nameOf(rec.target);
            pushMoment({
              turn,
              kind: 'heroic-survival',
              headline: `Crippled ${actorName} (${pct}% shields) knocks out ${targetName}`,
              detail: `Despite holding only ${state.shields}/${state.capacity} shields, ${actorName} left ${targetName} ${rec.kind === 'vacancy' ? 'adrift' : 'destroyed'}.`,
              shipIds: [rec.actorId, rec.targetId],
              declassified: needsDeclass,
            });
          }
        }
      }
    }
  }

  // Post-war heroic survival check: flagship or veteran surviving the war below 15% shields.
  if (game?.outcome && Array.isArray(game.ships)) {
    const endTurn = Math.max(1, Math.round(Number(game.turn) || 1));
    const candidates = game.ships
      .filter((ship) => isActive(ship) && !isDrone(ship) && !isNeutral(ship))
      .filter((ship) => {
        const cap = shieldCapacity(ship);
        if (cap <= 0 || ship.shields > cap * CRIPPLED_SHIELD_RATIO) return false;
        const isHero = ship.id === game.playerShipId || ship.id === 'fed-flagship' || (ship.kills ?? 0) >= 1;
        return isHero;
      })
      .sort((a, b) => (a.id === game.playerShipId ? -1 : b.id === game.playerShipId ? 1 : (b.kills ?? 0) - (a.kills ?? 0) || a.id.localeCompare(b.id)));

    for (const ship of candidates) {
      const ownSide = ship.faction === FACTIONS.FEDERATION;
      const needsDeclass = !ownSide && !game.resigned && !game.commandLost;
      if (needsDeclass && !declassify) continue;
      const cap = shieldCapacity(ship);
      const pct = Math.round((ship.shields / cap) * 100);
      const role = ship.id === game.playerShipId || ship.id === 'fed-flagship'
        ? 'Flagship'
        : `Veteran (${ship.kills} kill${ship.kills === 1 ? '' : 's'})`;
      pushMoment({
        turn: endTurn,
        kind: 'heroic-survival',
        headline: `${role} ${ship.name} survives the war at ${pct}% shields`,
        detail: `${ship.name} held together to stardate ${endTurn} with ${ship.shields}/${cap} shields and ${ship.crew} crew remaining.`,
        shipIds: [ship.id],
        declassified: needsDeclass,
      });
    }
  }

  return moments
    .map((moment, index) => ({ moment, index }))
    .sort((a, b) => a.moment.turn - b.moment.turn || a.index - b.index)
    .map(({ moment }) => moment);
};
