import { paintContactDensity } from './ui/contacts.js';
import { actionAvailability, applyPlayerAction, defaultTargetFor, eligibleTargets, maneuverTo, orderTargets, REALTIME_COOLDOWN, REALTIME_UTILITY_COOLDOWN, realtimeCooldownFor, sensorSweep } from './game/actions.js';
import { calledSystemTargets, PREVIEW_WEAPONS, tacticsPreview } from './game/tactics-preview.js';
import { FACTION_TRAITS, SPECTATOR_TICK_MS, GRID_SIZE, LOADOUT, RANGES, REALTIME, RULES_REVISION, SHIP_TEMPLATES, TARGETED_ORDERS, TERRAIN, WEAPONS } from './game/constants.js';
import { createActionLog, recordAction, recordSweep, restoreActionLog } from './game/action-log.js';
import { advanceReplay, createReplayArtifact, decodeReplay, encodeReplay, openReplay, replayCompatibility, replayDivergence, replayDone, replayLoadoutFaithful, replayOptionsFromGame, replayProgress, replayWar, seekReplay } from './game/replay.js';
import { decodeChallenge, encodeChallenge, formatScoreText, scoreWar } from './game/challenges.js';
import { chronicleText, composeChronicle, createChronicle, recordChronicle, restoreChronicle } from './ui/chronicle.js';
import { alertLevel, appendLog, createGame, defaultLoadout, distance, effectiveFeatureRadius, ensureScars, facingOf, fleetCost, fleetHulls, getShip, isActive, isImmovable, isNeutral, isSpectator, isTractorHeld, maintainedTowPair, nebulaHides, normalizeFleetSpec, sensorRange, systemUnits, templateSystems, weaponRange } from './game/state.js';
import { abandonEngagement, autoResolveNode, buyDockyard, createCampaign, nodeById, resolveDriftNode, resolveNodeBattle, scrapShip, startNodeBattle, swapRefit, transferCrew, transferableCrew, travelTo, useOverhaulVoucher } from './game/campaign.js';
import { scenarioFor } from './game/scenarios.js';
import { positionAt, positionsOf, simTimeOf } from './game/realtime.js';
import { resolveAutopilotTurn, resolveComputerTurns, stepContinuum } from './game/turns.js';
import { bindInput, normalizeNewGameOptions, promptForConfirmation, promptForCoordinates, promptForTarget, promptForTowDestination, refreshTargetPrompt } from './ui/input.js';
import { cameraWindow, centerOn, clampCamera, distanceScale, fieldTransform, makeCamera, minimapWindow, panBy, worldFromViewport, zoomAt } from './ui/camera.js';
import { updateEffectsCamera } from './ui/fx.js';
import { mountBackdropCanvas } from './ui/backdrop-canvas.js';
import { computeAimPreview, createMapPreview } from './ui/map-preview.js';
import { bindFleetDrawer, computeSquadronMacro, renderFleetDrawer } from './ui/fleet-drawer.js';
import { updateConsole } from './ui/console-state.js';
import { renderSectorScreen } from './ui/sector.js';
import { factionText } from './ui/faction-identity.js';
import { escapeHtml } from './ui/html.js';
import {
  ordinaryBattleEvents,
  createPlaybackSession,
  groupBattleEvents,
  freezeResolutionEvents,
  projectPlaybackRecords,
  playReplayEvents,
  playTerminalEvents,
  whenPlaybackUnlocked,
  withPlaybackLock,
} from './ui/battle-events.js';
import { commandReadiness, fanOutOffsets, markerFanOptions, primeMoveMemory, queuedActionBarHtml, readinessHtml, renderGame, reportFor, repositionMapOverlays, targetExplanation, targetGeometryKnown, updateSensorCard, updateTargetReadiness } from './ui/render.js';
import { terrainMaterial } from './ui/terrain-art.js';
import { schematicKnown } from './ui/schematic.js';
import { playComms, playEffect, playEvent, playImpact, playRegen, setAudioSettings, stopAmbience, updateAmbience } from './ui/sound.js';
import { AUDIO_BUSES, audioStateText, commsModel, dockyardCueModel, engineHumModel, impactVoiceModel, parseAudioSettings, regenCueModel, stormStaticModel } from './ui/audio-model.js';
import { playEffects, replayEffects } from './ui/fx.js';
import { restoreCommandHistory } from './ui/command-history.js';
import { appendRecords, createJournal, restoreJournal } from './ui/battle-journal.js';
import { enableBattleRecords } from './game/battle-records.js';
import { createHelpState } from './ui/help-state.js';
import { PRACTICE_EXERCISES, createPracticeGame, updatePractice, restartPractice, dismissPracticeHints, practiceProgress } from './game/practice.js';
import { practicePanelMarkup, practiceChooserMarkup } from './ui/practice.js';
import { createOperationGame, finishOperation, isOperation, operationTemplateOf, upgradeOperationGame, validOperationSave } from './game/operations.js';
import { operationPanelMarkup } from './ui/operations.js';
import { isRescueTowTarget, maintainedMovePreview, rescueTowPreview } from './ui/tow-preview.js';
import { ingestBattleServiceRecords } from './game/service-records.js';
import { createWalkthrough, advanceWalkthrough, walkthroughMarkup } from './ui/walkthrough.js';

const SAVE_KEY = 'argonaut-web-save-v1';
// The sector campaign (round 26c) saves under its own key beside the untouched
// war save: `loadSave`'s `version === 1` path is literally unchanged, so old
// saves load into single-war mode untouched. A campaign save owns the session
// when present; starting a new game of either kind retires the other.
const CAMPAIGN_SAVE_KEY = 'argonaut-web-save-campaign-v1';
const PRACTICE_SAVE_KEY = 'argonaut-web-save-practice-v1';
const OPERATION_SAVE_KEY = 'argonaut-web-save-operation-v1';
const ONBOARDING_KEY = 'argonaut-web-onboarding-dismissed';
let hadPriorSession = false;
let onboardingDismissed = false;
try {
  hadPriorSession = Boolean(
    localStorage.getItem(SAVE_KEY)
    || localStorage.getItem(CAMPAIGN_SAVE_KEY)
    || localStorage.getItem(OPERATION_SAVE_KEY)
    || localStorage.getItem(PRACTICE_SAVE_KEY),
  );
  onboardingDismissed = localStorage.getItem(ONBOARDING_KEY) === '1';
} catch { /* unavailable storage */ }
let operationSession = null;
let operationLoadNotice = null;
try {
  const raw = localStorage.getItem(OPERATION_SAVE_KEY);
  if (raw) {
    const saved = JSON.parse(raw);
    if (validOperationSave(saved)) operationSession = { ...saved, game: upgradeOperationGame(saved.game) };
    else operationLoadNotice = 'The rescue prototype save is incompatible. Your previous game has been loaded; start a new prototype when ready.';
  }
} catch { operationLoadNotice = 'The rescue prototype save could not be read. Your previous game has been loaded.'; }
let practiceSession = null;
try {
  const saved = JSON.parse(localStorage.getItem(PRACTICE_SAVE_KEY));
  if (!operationSession && saved?.version === 1 && saved.game?.practice && Array.isArray(saved.game.ships) && saved.resume) practiceSession = saved;
} catch { /* No resumable practice. */ }
const newGameDialog = document.querySelector('#new-game-dialog');
const mapEl = document.querySelector('#map');
const isClassicTheme = () => document.body.classList.contains('classic');
const prefersReducedMotion = () => Boolean(
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
);
const backdrop = mountBackdropCanvas(mapEl);
const mapPreview = createMapPreview(mapEl);
let hoverPreviewMode = null;
const clearHoverPreview = () => {
  hoverPreviewMode = null;
  mapPreview.clearHover();
};
const fleetDrawerPanel = document.querySelector('#fleet-drawer-panel');
const fleetDrawerBody = document.querySelector('#fleet-drawer-body');
let fleetDrawerOpen = false;
let cachedMapRect = null;
const getMapRect = () => cachedMapRect ?? mapEl.getBoundingClientRect();
let campaignSoundPref = false;
const PLAYBACK_KEY = 'argonaut-web-playback';
let playbackMode = 'compact';
try { if (localStorage.getItem(PLAYBACK_KEY) === 'full') playbackMode = 'full'; } catch { /* unavailable storage */ }

const loadSave = () => {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (data?.version !== 1 || !Array.isArray(data.game?.ships)) return null;
    // Round-31 real-time saves carry the sim clock; a round-30 real-time save
    // predates it and resumes at the start of its current stardate, hulls
    // holding until commanded.
    const saved = data.game;
    if (saved.realtime && saved.simTime == null) saved.simTime = (saved.turn ?? 1) - 1;
    return saved;
  } catch {
    return null;
  }
};

const loadCampaignSave = () => {
  try {
    const raw = localStorage.getItem(CAMPAIGN_SAVE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (data?.version !== 1 || !Array.isArray(data.campaign?.sector?.nodes) || !Array.isArray(data.campaign?.fleet)) return null;
    return data.campaign;
  } catch {
    return null;
  }
};

const clearCampaignSave = () => {
  try { localStorage.removeItem(CAMPAIGN_SAVE_KEY); } catch { /* ignore */ }
};

const save = () => {
  try {
    const commandHistory = { seed: game?.seed, entries: view.commandHistory ?? [] };
    const roundPlayback = view.roundPlayback;
    // Every envelope carries the rules revision it was written under. The validators
    // are conjunctions of positive field checks, so an added key is tolerated; it is
    // read back on load to warn — never to refuse — when the rules have moved on.
    if (operationSession) {
      operationSession = { ...operationSession, game, journal: view.journal, commandHistory, roundPlayback, rulesRevision: RULES_REVISION };
      localStorage.setItem(OPERATION_SAVE_KEY, JSON.stringify(operationSession));
    } else if (practiceSession) {
      practiceSession = { ...practiceSession, game, journal: view.journal, roundPlayback, rulesRevision: RULES_REVISION };
      localStorage.setItem(PRACTICE_SAVE_KEY, JSON.stringify(practiceSession));
    } else if (campaign) localStorage.setItem(CAMPAIGN_SAVE_KEY, JSON.stringify({ version: 1, rulesRevision: RULES_REVISION, campaign, commandHistory, roundPlayback }));
    else localStorage.setItem(SAVE_KEY, JSON.stringify({ version: 1, rulesRevision: RULES_REVISION, game, commandHistory, journal: view.journal, roundPlayback }));
    persistActionLog();
    persistChronicle();
  } catch {
    /* storage unavailable */
  }
};

const randomSeed = () => `war-${Math.random().toString(36).slice(2, 8)}`;

/** The campaign in progress, if any. When set, it owns the session; `game` is its open battle. */
let campaign = practiceSession || operationSession ? null : loadCampaignSave();
/** The star-chart node the side panel reads; defaults to the fleet's node. */
let sectorSelection = null;

let game = operationSession?.game ?? practiceSession?.game ?? (campaign ? campaign.battle?.game ?? null : loadSave() ?? createGame({ seed: randomSeed() }));
// Only resumable counters and in-flight causal identities belong in this state.
// Raw resolution records are projected before entering the saved journal.
// A war saved before battle scarring existed (P3) resumes with hulls that carry
// no mark list at all, so adopt an empty one here — the single point every resume
// path converges on. It claims nothing about what the hull already survived; it
// only lets the rest of the war be recorded on the frame.
if (game) game = enableBattleRecords(ensureScars(game));
let view = { entries: [], camera: null, paused: Boolean(practiceSession || operationSession), speed: 1 };
if (game) view.journal = createJournal(game.battleRecordState.battleId);
// Slice S0: a save stamped under different rules still loads — the warning is
// deliberately non-fatal, because an old war is worth finishing — but the player is
// told that resuming it, or a replay shared from it, may no longer reproduce.
//
// An UNSTAMPED save stays silent on purpose. Every save in existence predates the
// stamp, and the rules that wrote them are the rules in force now, so warning there
// would be a false claim rather than an honest one. From this release on every save
// is stamped — and because refresh() persists by default, an unstamped envelope is
// re-stamped on the same load it is read — so the silent window closes at once and
// any later rules change is caught.
let rulesNotice = null;
try {
  const saved = operationSession ?? practiceSession ?? JSON.parse(localStorage.getItem(campaign ? CAMPAIGN_SAVE_KEY : SAVE_KEY));
  view.commandHistory = restoreCommandHistory(saved?.commandHistory, game?.seed);
  if (game) view.journal = restoreJournal(campaign?.battle?.journal ?? saved?.journal, game.battleRecordState.battleId, view.commandHistory);
  if (game && saved?.roundPlayback?.battleId === game.battleRecordState.battleId && Array.isArray(saved.roundPlayback.events)) view.roundPlayback = saved.roundPlayback;
  if (typeof saved?.rulesRevision === 'string' && saved.rulesRevision !== RULES_REVISION) {
    rulesNotice = `This game was saved under an earlier ruleset (${saved.rulesRevision}). It still plays, but its recorded outcomes may not match the rules now in force (${RULES_REVISION}), and a replay shared from it may not reproduce exactly. Saving again clears this notice.`;
  }
} catch { /* Old saves or unavailable storage start with an empty command record. */ }

// Slice S1: the retained action log. Its own localStorage key, deliberately NOT
// folded into any of the four save envelopes — those have shape validators, and an
// action log belongs to one specific battle rather than to a session. It is keyed by
// seed, battle identity and timing model, so a log is only ever restored into the
// exact war it was recorded against; anything else starts empty rather than half
// matching. See game/action-log.js for why the keying has to be this careful.
const ACTION_LOG_KEY = 'argonaut-web-action-log-v1';
const actionLogIdentity = () => ({
  seed: game?.seed ?? null,
  battleId: game?.battleRecordState?.battleId ?? null,
  realtime: Boolean(game?.realtime),
});
let actionLog = createActionLog(actionLogIdentity());
try {
  actionLog = restoreActionLog(JSON.parse(localStorage.getItem(ACTION_LOG_KEY)), actionLogIdentity());
} catch { /* An unreadable log starts empty; it is never worth failing a load over. */ }

/**
 * Re-key the log to the battle now in play. Starting a new war, opening a campaign
 * engagement, or entering a drill all change the identity, and the previous war's
 * commands must not follow into the next one.
 */
const syncActionLog = () => {
  const identity = actionLogIdentity();
  if (identity.seed === actionLog.seed && identity.battleId === actionLog.battleId && identity.realtime === actionLog.realtime) return;
  actionLog = createActionLog(identity);
};

const persistActionLog = () => {
  try { localStorage.setItem(ACTION_LOG_KEY, JSON.stringify(actionLog)); } catch { /* storage unavailable */ }
};

// Slice L1: the war chronicle. Like the action log it lives in `app.js` module scope
// on its own localStorage key, with NOTHING on `game` or `campaign` — that is what
// keeps `stripBattleRecordMetadata`, the record-parity assertions and the 1,000-war
// baseline digest provably untouched by a presentation feature.
const CHRONICLE_KEY = 'argonaut-web-chronicle-v1';
const chronicleIdentity = () => ({
  seed: game?.seed ?? null,
  battleId: game?.battleRecordState?.battleId ?? null,
  rulesRevision: RULES_REVISION,
});
let chronicle = createChronicle(chronicleIdentity());
try {
  chronicle = restoreChronicle(JSON.parse(localStorage.getItem(CHRONICLE_KEY)), chronicleIdentity());
} catch { /* An unreadable chronicle starts empty; never worth failing a load over. */ }

/** Re-key to the battle now in play, so one war's account never absorbs another's. */
const syncChronicle = () => {
  const identity = chronicleIdentity();
  if (identity.seed === chronicle.seed && identity.battleId === chronicle.battleId) return;
  chronicle = createChronicle(identity);
};

const persistChronicle = () => {
  try { localStorage.setItem(CHRONICLE_KEY, JSON.stringify(chronicle)); } catch { /* storage unavailable */ }
};

// Slice S2b: replay spectator state. A session holds an IMMUTABLE cursor from
// game/replay.js plus the playback timer, and while one is open it owns the map —
// the live war is left exactly as it was and restored on exit. Nothing here is
// authoritative and nothing is persisted: a replay is derived from the artifact in
// the URL, so there is no state worth saving.
let replaySession = null;

/**
 * Feed the chronicle from the RAW batch. `voiceRecords` enforces a strict
 * `battleId` + `!sectorMode()` guard so offscreen campaign garrison fights can
 * never play impact audio in the player's bridge even if records share hull ids.
 */
const chronicleRecords = (records) => {
  if (!records?.length) return;
  syncChronicle();
  chronicle = recordChronicle(chronicle, records);
};

const WALKTHROUGH_KEY = 'argonaut-web-first-orders';
let walkthrough = operationSession?.resume?.walkthrough ?? practiceSession?.resume?.walkthrough ?? createWalkthrough(practiceSession?.resume?.game ?? game);
try {
  const saved = JSON.parse(localStorage.getItem(WALKTHROUGH_KEY));
  const learningGame = operationSession?.resume?.game ?? practiceSession?.resume?.game ?? game;
  if (!operationSession?.resume?.walkthrough && !practiceSession?.resume?.walkthrough && saved?.version === 1) walkthrough = saved.battleId === learningGame?.battleRecordState?.battleId ? saved : createWalkthrough(learningGame, { dismissed: saved.dismissed });
} catch { /* Optional hints default to idle. */ }

/** Consume once at authoritative seams, never from drawing, replay or loading. */
let presentationRecords = [];
let fxRecords = [];
let serviceRecords = [];
const collectRecords = (records) => {
  if (records?.length) fxRecords.push(...records);
  // Voiced from the raw batch, before the journal gate below: a truncated or
  // journal-less context still heard the blow, and the record is the only place
  // that knows which arc took it.
  voiceRecords(records);
  // The chronicle reads the same raw batch, before the journal gate below: the
  // journal truncates at 500 events and retains only about a quarter of broadcast
  // destructions, so it cannot be the substrate for an account of the whole war.
  chronicleRecords(records);
  if (campaign?.battle && records?.length) serviceRecords.push(...records);
  if (!operationSession && !practiceSession && records?.length) walkthrough = advanceWalkthrough(walkthrough, { type: 'records', records, paused: view.paused }, game);
  if (!records?.length || !view.journal) return false;
  const projected = projectPlaybackRecords(records, view.journal);
  const journal = appendRecords(view.journal, records);
  if (journal === view.journal) return false;
  presentationRecords.push(...projected);
  view = { ...view, journal };
  return true;
};

/** The war's field, defaulting safely for an old save that predates `gridSize`. */
const field = () => game?.gridSize ?? GRID_SIZE;
const activeMapGame = () => (replaySession ? replaySession.cursor.game : game);
const activeGrid = () => activeMapGame()?.gridSize ?? GRID_SIZE;
const activeCamera = () => {
  if (replaySession) {
    const rg = replaySession.cursor.game;
    if (!rg?.reimagined) return null;
    const grid = rg.gridSize ?? GRID_SIZE;
    const rect = getMapRect();
    const aspect = rect.width && rect.height ? rect.width / rect.height : undefined;
    if (!replaySession.camera) {
      replaySession.camera = clampCamera({ ...makeCamera(grid), zoom: 1, follow: false, aspect }, grid);
    } else if (replaySession.camera.aspect !== aspect) {
      replaySession.camera = clampCamera({ ...replaySession.camera, aspect }, grid);
    }
    return replaySession.camera;
  }
  return view.camera;
};

/**
 * Keep the camera alive and, while it is following, framed on the command ship. The
 * camera is ephemeral view state — never saved — so a fresh or resumed war frames
 * the flagship and a manual pan/zoom takes over until you re-center.
 */
const syncCamera = () => {
  const ship = getShip(game, game.playerShipId);
  if (!view.camera) {
    const camera = makeCamera(field(), ship);
    if (operationSession) { view = { ...view, camera: { ...camera, cx: field() / 2, cy: field() / 2, zoom: 1, follow: false } }; }
    else {
      const objective = game.practice?.zone;
      view = { ...view, camera: objective ? { ...camera, cx: (ship.x + 2 * objective.x) / 3, cy: (ship.y + 2 * objective.y) / 3, follow: false } : camera };
    }
  }
  const rect = getMapRect();
  view = { ...view, camera: clampCamera({ ...view.camera, aspect: game.reimagined && rect.width && rect.height ? rect.width / rect.height : undefined }, field()) };
  if (view.camera.follow && ship) {
    view = { ...view, camera: clampCamera({ ...view.camera, cx: ship.x, cy: ship.y }, field()) };
  }
};

/** The camera's visible window, for the FX layer and the click-to-maneuver map. */
const currentWindow = () => {
  const active = activeMapGame();
  return active ? cameraWindow(activeGrid(), activeCamera()) : null;
};

/**
 * The precision-fire dials as last set in this war's phaser prompts, so a player
 * who works a target at 60% does not re-dial it for every volley. Fresh war,
 * fresh dials.
 */
let precisionSettings = { power: 100, focus: null };

const targetActions = new Set(['phasers', 'photons', 'spread', 'ion', 'tractor', 'scan', 'transport']);

/**
 * Commands that ask first, because none of them can be taken back. Each yields the
 * dialog's title and body for the ship holding the conn.
 */
const CONFIRMATIONS = new Map([
  ['self-destruct', (actor) => ['Self-destruct?', `${actor?.name ?? 'Your ship'} will be destroyed, along with every ship inside blast range — Federation hulls included.`]],
  ['resign', () => ['Resign command?', 'The autopilot takes the Federation for the rest of this war, and you cannot take command back.']],
  ['hyperspace', (actor) => ['Hyperspace?', `${actor?.name ?? 'Your ship'} will emerge at a random point in the war zone with its shields weakened by the jump — and the jump itself can burn the ship up.`]],
]);

// Round 33 ship-art preference: sprites ON by default in the modern view, a
// localStorage setting like the theme — never game state, never a save field.
// The classic view never reads it (redraw forces 'letters' under body.classic).
const ART_KEY = 'argonaut-web-ship-art';
let shipArtPref = 'sprites';
try { shipArtPref = localStorage.getItem(ART_KEY) || 'sprites'; } catch { /* ignore */ }
const TERRAIN_KEY = 'argonaut-web-terrain-art';
const BOUNDARIES_KEY = 'argonaut-web-terrain-boundaries';
const CONTACTS_KEY = 'argonaut-web-contact-density';
let contactMode = 'adaptive';
let terrainArt = 'textured';
let terrainBoundaries = true;
try {
  contactMode = ['adaptive', 'full', 'compact'].find((mode) => mode === localStorage.getItem(CONTACTS_KEY)) ?? 'adaptive';
  terrainArt = localStorage.getItem(TERRAIN_KEY) === 'simple' ? 'simple' : 'textured';
  terrainBoundaries = localStorage.getItem(BOUNDARIES_KEY) !== 'quiet';
} catch { /* preferences are optional */ }

// Slice P2: audio volumes are a device preference like the theme and the ship art
// — never game state, never a save field, and changing them consumes no gameplay
// randomness. The per-war "Tactical sound" tick stays the master enable; these
// only set how loud each bus is once it is on.
const AUDIO_KEY = 'argonaut-web-audio-v1';
let audioSettings = parseAudioSettings(null);
try { audioSettings = parseAudioSettings(JSON.parse(localStorage.getItem(AUDIO_KEY) ?? 'null')); } catch { /* preferences are optional */ }
setAudioSettings(audioSettings);

/** Minimum gap between fleet-traffic chirps, so a busy battle is not a metronome. */
const COMMS_GAP_MS = 900;
let lastCommsAt = 0;

const audioDialog = () => document.querySelector('#audio-dialog');

/** The panel's prose: the same facts the sound is playing, in words. */
const renderAudioPanel = () => {
  const dialog = audioDialog();
  if (!dialog?.open) return;
  const warSound = document.querySelector('#audio-war-sound');
  if (warSound) {
    warSound.checked = Boolean(game?.sound ?? campaignSoundPref);
    warSound.disabled = !game && !campaign;
  }
  for (const bus of AUDIO_BUSES) {
    const slider = document.querySelector(`#audio-${bus}`);
    const output = document.querySelector(`#audio-${bus}-value`);
    const percent = Math.round(audioSettings[bus] * 100);
    if (slider && Number(slider.value) !== percent) slider.value = String(percent);
    if (output) output.textContent = `${percent}%`;
  }
  const muted = document.querySelector('#audio-muted');
  if (muted) muted.checked = audioSettings.muted;
  const list = document.querySelector('#audio-state-list');
  if (list) {
    const items = audioStateText({ ...audioModel, settings: audioSettings }).map((line) => {
      const li = document.createElement('li');
      li.textContent = line;
      return li;
    });
    list.replaceChildren(...items);
  }
};

/** Apply volumes without writing them, so dragging a slider is heard live. */
const applyAudioSettings = (next) => {
  audioSettings = setAudioSettings(next);
  renderAudioPanel();
  if (audioModel) updateAmbience(Boolean(game?.sound), { engine: audioModel.engine, storm: audioModel.storm });
};

const persistAudioSettings = (next) => {
  applyAudioSettings(next);
  try { localStorage.setItem(AUDIO_KEY, JSON.stringify(audioSettings)); } catch { /* preferences are optional */ }
};

/**
 * The command ship's audio model: the band its surviving radio hardware allows,
 * the hum its reactor allocation implies, and the ion-storm jam the rules are
 * already applying. Recomputed on the render cadence — per stardate, event,
 * command and camera change — never per animation frame.
 */
let audioModel = null;
const audioModelOf = () => {
  const ship = game ? getShip(game, game.playerShipId) : null;
  if (!game || !ship) return null;
  return {
    comms: commsModel(game, ship),
    engine: engineHumModel(game, ship),
    storm: stormStaticModel(game, ship, currentWindow()),
    settings: audioSettings,
  };
};

const updateShipAudio = () => {
  audioModel = audioModelOf();
  if (!audioModel) { stopAmbience(); return; }
  updateAmbience(Boolean(game.sound), { engine: audioModel.engine, storm: audioModel.storm });
  renderAudioPanel();
};

/**
 * Give a record batch its sound, ahead of any journal truncation.
 *
 * Read from the records rather than the battle events because only the record
 * carries what the hit actually did: which arc was struck, whether that arc's own
 * pool absorbed it or was already gutted, and whether the volley reached the
 * internals. Those are the deltas `damageShip` produced and the record layer
 * froze, so the sound describes the blow that was recorded rather than a guess
 * recomputed from state that has since moved on.
 */
const voiceRecords = (records) => {
  if (!game?.sound || !records?.length || sectorMode()) return;
  // Critical safety guard: only voice records belonging to the player's active
  // battle. Offscreen Campaign garrison resolutions carry their own battleId
  // and must never play impact or radio audio in the player's bridge.
  const activeBattleId = game.battleRecordState?.battleId ?? null;
  const scoped = records.filter((record) => !record?.battleId || (activeBattleId !== null && record.battleId === activeBattleId));
  if (!scoped.length) return;
  const ownShipId = game.playerShipId;
  const win = currentWindow();
  let traffic = false;
  for (const record of scoped) {
    const point = Number.isFinite(record.target?.x) ? record.target : getShip(game, record.targetId);
    const impact = impactVoiceModel(record, ownShipId, { point, win });
    if (impact) { playImpact(true, impact, { point, win }); continue; }
    const regen = regenCueModel(record, ownShipId);
    if (regen) { playRegen(true, regen); continue; }
    const dockyard = dockyardCueModel(record, ownShipId);
    if (dockyard) {
      const dockPoint = Number.isFinite(record.actor?.x) ? record.actor : getShip(game, ownShipId);
      playEvent('dockyard', true, { point: dockPoint, win });
      continue;
    }
    // Anything the player neither did nor received is fleet traffic, and arrives
    // over a radio whose condition is the same number that shortened its prose.
    if (record.kind === 'damage' && record.actorId !== ownShipId && record.targetId !== ownShipId) traffic = true;
  }
  if (!traffic) return;
  const now = Date.now();
  if (now - lastCommsAt < COMMS_GAP_MS) return;
  lastCommsAt = now;
  // Computed from the game as it stands at this seam rather than from the cached
  // model, which is a whole refresh old. It is still the PRE-state for this batch
  // — `collectRecords` runs before `game` is reassigned — so a radio knocked out
  // by this very resolution is heard clearly and the next traffic is not. The
  // journal has no such lag, because each record carries its own stamped
  // integrity; the audio is a beat behind on exactly one transition.
  playComms(true, commsModel(game, getShip(game, ownShipId)));
};

const drawPracticeZone = () => {
  const map = mapEl;
  const opActive = isOperation(game);
  const zone = game?.operation?.exit ?? game?.practice?.zone;
  let marker = map.querySelector('.practice-zone');
  if (!zone) { marker?.remove(); return; }
  if (!marker) {
    marker = document.createElement('div');
    marker.className = 'practice-zone';
    map.appendChild(marker);
  }
  const label = opActive ? `Extraction beacon, ${zone.x}, ${zone.y}, radius ${zone.radius}` : 'Practice destination';
  if (marker.getAttribute('aria-label') !== label) marker.setAttribute('aria-label', label);
  const text = opActive ? 'Extract' : 'Destination';
  if (marker.textContent !== text) marker.textContent = text;
  const win = currentWindow();
  marker.classList.toggle('beacon-art', opActive && terrainArt !== 'simple');
  const nextCss = `left:${100 * (zone.x - zone.radius - win.minX) / win.width}%;top:${100 * (zone.y - zone.radius - win.minY) / win.height}%;width:${200 * zone.radius / win.width}%;height:${200 * zone.radius / win.height}%`;
  if (marker.dataset.zoneCss !== nextCss) {
    marker.style.cssText = nextCss;
    marker.dataset.zoneCss = nextCss;
  }
};
const drawOperationBriefing = () => {
  const map = mapEl;
  const existing = [...map.querySelectorAll('.operation-waypoint')];
  const points = isOperation(game) && !game.operation.result ? (game.operation.briefingPoints ?? []) : [];
  if (!points.length) { existing.forEach((marker) => marker.remove()); return; }
  const win = currentWindow();
  while (existing.length > points.length) existing.pop().remove();
  points.forEach((point, index) => {
    let marker = existing[index];
    if (!marker) {
      marker = document.createElement('span');
      marker.className = 'operation-waypoint';
      map.appendChild(marker);
    }
    const label = `◇ ${point.label}`;
    if (marker.textContent !== label) marker.textContent = label;
    const title = `Initial briefing location: ${point.x}, ${point.y}. This marker does not track the ship.`;
    if (marker.title !== title) marker.title = title;
    const nextCss = `left:${100 * (point.x - win.minX) / win.width}%;top:${100 * (point.y - win.minY) / win.height}%`;
    if (marker.dataset.waypointCss !== nextCss) {
      marker.style.cssText = nextCss;
      marker.dataset.waypointCss = nextCss;
    }
  });
};
const updateBackdrop = (win = currentWindow()) => {
  const active = activeMapGame();
  backdrop.update(win, {
    seed: active?.seed ?? 'argonaut',
    classic: isClassicTheme(),
    reducedMotion: prefersReducedMotion(),
  });
};

const syncWaypointPreview = (win = currentWindow()) => {
  if (replaySession || !game?.realtime || game.outcome) {
    mapPreview.showWaypoint(null, win);
    return;
  }
  mapPreview.showWaypoint(game, win);
};

const defaultAimWeapon = (activeGame, targetId) => {
  if (!activeGame || !targetId) return null;
  const actor = getShip(activeGame, activeGame.playerShipId);
  if (!isActive(actor)) return null;
  const candidates = activeGame.reimagined
    ? ['phasers', 'photons', 'spread', 'ion']
    : ['phasers', 'photons'];
  let fallback = null;
  for (const weapon of candidates) {
    if (systemUnits(actor, weapon) <= 0) continue;
    const opts = activeGame.precision && weapon === 'phasers' ? precisionSettings : {};
    const preview = computeAimPreview(activeGame, targetId, weapon, opts);
    if (!preview) continue;
    if (preview.inRange && preview.available) return weapon;
    if (!fallback) fallback = weapon;
  }
  return fallback;
};

const renderFleetDrawerPanel = () => {
  if (!fleetDrawerPanel || !fleetDrawerBody) return;
  const allowed = Boolean(fleetDrawerOpen && game?.reimagined && !sectorMode() && !replaySession);
  if (!allowed) {
    if (fleetDrawerOpen) fleetDrawerOpen = false;
    document.body.classList.remove('fleet-drawer-open');
    fleetDrawerPanel.hidden = true;
    document.querySelectorAll('[data-fleet-drawer-toggle]').forEach((btn) => {
      btn.setAttribute('aria-expanded', 'false');
    });
    return;
  }
  document.body.classList.add('fleet-drawer-open');
  fleetDrawerPanel.hidden = false;
  document.querySelectorAll('[data-fleet-drawer-toggle]').forEach((btn) => {
    btn.setAttribute('aria-expanded', 'true');
  });
  const markup = renderFleetDrawer(game, {
    ...view,
    classic: isClassicTheme(),
    playbackLocked: playbackLocked(),
    replayMode: Boolean(replaySession),
  });
  updateConsole(fleetDrawerBody, markup);
  fleetDrawerBody.querySelectorAll('select.fleet-order-select').forEach((sel) => {
    const wanted = sel.querySelector('option[selected]')?.value;
    if (wanted && sel.value !== wanted) sel.value = wanted;
  });
};

const setFleetDrawerOpen = (open, { focus = false } = {}) => {
  fleetDrawerOpen = Boolean(open && game?.reimagined && !sectorMode() && !replaySession);
  renderFleetDrawerPanel();
  if (fleetDrawerOpen && focus) {
    (fleetDrawerPanel?.querySelector('#fleet-drawer-close') ?? fleetDrawerPanel)?.focus?.({ preventScroll: true });
  }
};

const executeFleetMacro = (macroId) => {
  if (!game?.reimagined || game.phase !== 'player' || game.outcome || isSpectator(game) || playbackLocked() || help.active || view.battlePaused) return;
  const actions = computeSquadronMacro(game, macroId);
  if (!actions.length) return;
  let applied = 0;
  for (const action of actions) {
    const outcome = applyPlayerAction(game, action);
    collectRecords(outcome.records);
    if (outcome.game !== game) {
      actionLog = recordAction(actionLog, game, action);
      game = { ...outcome.game, log: appendLog(outcome.game.log ?? game.log, outcome.messages) };
      applied += 1;
    }
  }
  fxRecords = [];
  if (applied > 0 && game.sound) playEffect('command', true);
  refresh();
};

let lastFrameReadyKey = null;
const redraw = () => {
  lastFrameReadyKey = null;
  // A replay owns the map while it is open. The live war's camera, journal and
  // command history are deliberately not carried across: showing this war's journal
  // over another war's map would be exactly the kind of unattributed claim the
  // chronicle's tier labels exist to prevent.
  if (replaySession) { drawReplay(); return; }
  syncCamera();
  const progress = practiceProgress(game);
  const opTpl = isOperation(game) ? operationTemplateOf(game) : null;
  const opReport = opTpl
    ? (opTpl.key === 'rescue'
      ? { title: 'Rescue at the Belt', lines: ['Recover Sentinel and withdraw through 38, 160. See the operation briefing above the map.', 'The beacon is an extraction area, with no repairs or protection. Wayfarer is optional.'] }
      : { title: opTpl.title, lines: [opTpl.briefing, `Extraction beacon at ${game.operation.exit.x}, ${game.operation.exit.y} (radius ${game.operation.exit.radius}).`] })
    : null;
  const report = view.report ?? (opReport ? opReport : progress ? { title: 'Practice objective', lines: [progress.objective, progress.message ?? 'Use the normal commands. Retry or return whenever you wish.'] } : null);
  renderGame(game, { ...view, fleetDrawerOpen, terrainArt, terrainBoundaries, contactMode, report, playbackMode, playbackActive: Boolean(playbackSession) && !playbackSession.finished, playbackLocked: playbackLocked(), shipArt: isClassicTheme() ? 'letters' : shipArtPref, precision: game?.precision ? precisionSettings : null });
  applyScanlines(scanlinesPref);
  const win = currentWindow();
  updateEffectsCamera(mapEl, win);
  updateBackdrop(win);
  syncWaypointPreview(win);
  renderFleetDrawerPanel();
  if (progress && progress.status !== 'active') document.querySelectorAll('[data-command]').forEach((button) => {
    if (!['rollcall', 'statistics', 'shots', 'fullmap', 'fleet', 'replay'].includes(button.dataset.command)) button.disabled = true;
  });
  drawPracticeZone();
  drawOperationBriefing();
};

/** Whether the star chart is up: a campaign is active and no battle is open. */
const sectorMode = () => campaign !== null && !campaign.battle;

/** Keep the campaign container pointing at the live battle game it wraps. */
const syncCampaign = () => {
  if (campaign?.battle && game && serviceRecords.length) game = ingestBattleServiceRecords(game, serviceRecords);
  serviceRecords = [];
  if (campaign?.battle && game && (campaign.battle.game !== game || campaign.battle.journal !== view.journal)) {
    campaign = { ...campaign, battle: { ...campaign.battle, game, journal: view.journal } };
  }
};

/**
 * Show the right screen: the star chart between battles, the tactical war while
 * one is open. The campaign bar carries the two campaign-only battle commands —
 * Abandon engagement until the fight concludes, Return to sector map after — and
 * reads the campaign state; a single war never shows it.
 */
let practiceMarkup = null;
let operationMarkup = null;
let previousWalkthroughMarkup = null;
const renderWalkthrough = () => {
  const panel = document.querySelector('#walkthrough-panel');
  if (!operationSession && !practiceSession) walkthrough = advanceWalkthrough(walkthrough, { type: 'sync', paused: view.paused }, game);
  panel.hidden = Boolean(operationSession || practiceSession || !game || ['idle', 'dismissed'].includes(walkthrough.stage));
  document.body.classList.toggle('learning', !panel.hidden);
  if (!panel.hidden) {
    const markup = walkthroughMarkup(walkthrough, game, { paused: view.paused });
    if (previousWalkthroughMarkup !== markup) {
      const focus = panel.contains(document.activeElement) ? document.activeElement.dataset.walkthroughAction : null;
      panel.innerHTML = markup;
      previousWalkthroughMarkup = markup;
      if (focus) (panel.querySelector(`[data-walkthrough-action="${focus}"]`) ?? panel.querySelector('button'))?.focus({ preventScroll: true });
    }
    panel.querySelectorAll('button').forEach((button) => { button.disabled = playbackLocked(); });
  }
  if (!operationSession && !practiceSession) try { localStorage.setItem(WALKTHROUGH_KEY, JSON.stringify(walkthrough)); } catch { /* Optional UI preference. */ }
};
const syncOnboardingBanner = () => {
  const banner = document.querySelector('#onboarding-banner');
  if (!banner) return;
  const show = Boolean(
    !hadPriorSession
    && !onboardingDismissed
    && game
    && !game.reimagined
    && (game.turn ?? 1) === 1
    && !sectorMode()
    && !operationSession
    && !practiceSession
    && !replaySession
    && !walkthrough?.active
    && !document.body.classList.contains('focus-mode')
    && !game.outcome,
  );
  banner.hidden = !show;
};

const showScreens = () => {
  cachedMapRect = null;
  const sector = sectorMode();
  if (sector && panelState.focus) toggleFocusMode();
  if (sector || !game?.reimagined || replaySession) setFleetDrawerOpen(false);
  if (sector) mapPreview.clear();
  document.querySelector('#game-root').hidden = sector;
  document.querySelector('#command-priorities').hidden = sector || !game?.reimagined || Boolean(operationSession || practiceSession || (game && isOperation(game)));
  document.querySelector('#sector-root').hidden = !sector;
  // Round 31: the stylesheet kills the stardate glide while a real-time war's
  // sim clock is the motion.
  document.body.classList.toggle('realtime', Boolean(game?.realtime));
  document.body.classList.toggle('practicing', Boolean(practiceSession));
  const practicePanel = document.querySelector('#practice-panel');
  practicePanel.hidden = !practiceSession;
  const activeOp = Boolean(operationSession || (game && isOperation(game) && !sector));
  const operationPanel = document.querySelector('#operation-panel');
  operationPanel.hidden = !activeOp;
  document.querySelectorAll('[data-operation-template], #operation-start').forEach((btn) => {
    btn.disabled = Boolean(practiceSession || operationSession || playbackLocked());
  });
  if (activeOp) {
    const markup = operationPanelMarkup(game, { campaignMode: Boolean(campaign?.battle?.operation && !operationSession) });
    if (markup !== operationMarkup) {
      const focused = operationPanel.contains(document.activeElement) ? document.activeElement.dataset.operationAction : null;
      const expanded = operationPanel.querySelector('details')?.open;
      // The debrief is a second <details>, so the positional restore above cannot
      // carry it; keep it open by id.
      const debriefExpanded = operationPanel.querySelector('#operation-debrief-detail')?.open;
      const seed = operationPanel.querySelector('#operation-seed')?.value;
      operationPanel.innerHTML = markup;
      operationMarkup = markup;
      const firstDetails = operationPanel.querySelector('details');
      if (expanded && firstDetails) firstDetails.open = true;
      const debriefDetail = operationPanel.querySelector('#operation-debrief-detail');
      if (debriefExpanded && debriefDetail) debriefDetail.open = true;
      const seedInput = operationPanel.querySelector('#operation-seed');
      if (seed && seedInput) seedInput.value = seed;
      if (focused) operationPanel.querySelector(`[data-operation-action="${focused}"]`)?.focus({ preventScroll: true });
    }
    operationPanel.querySelectorAll('button, select').forEach((control) => { control.disabled = playbackLocked(); });
    document.querySelector('#mode-readout').textContent = 'REIMAGINED OPERATION';
  }
  if (operationLoadNotice) {
    document.querySelector('#sr-status').textContent = operationLoadNotice;
    operationPanel.hidden = false;
    operationPanel.textContent = operationLoadNotice;
  }
  // A persistent visible note rather than an #sr-status announcement: renderGame
  // rewrites #sr-status on every render, so a notice placed there would be clobbered
  // before it could be read. role="note" keeps it out of the live-region channel,
  // so the single #sr-status announcer is preserved.
  const rulesNoticeEl = document.querySelector('#rules-notice');
  if (rulesNoticeEl) {
    rulesNoticeEl.hidden = !rulesNotice;
    if (rulesNotice && rulesNoticeEl.textContent !== rulesNotice) rulesNoticeEl.textContent = rulesNotice;
  }
  document.querySelector('#new-game').disabled = Boolean(practiceSession || operationSession);
  document.querySelectorAll('[data-practice-start]').forEach((button) => { button.disabled = Boolean(practiceSession || operationSession); });
  document.querySelectorAll('[data-walkthrough-action="start"]').forEach((button) => { button.disabled = Boolean(!game || practiceSession || operationSession); });
  renderWalkthrough();
  syncOnboardingBanner();
  if (practiceSession) {
    const markup = practicePanelMarkup(game);
    if (practiceMarkup !== markup) {
      const focused = practicePanel.contains(document.activeElement) ? document.activeElement.dataset.practiceAction : null;
      const expanded = practicePanel.querySelector('details')?.open;
      practicePanel.innerHTML = markup;
      practiceMarkup = markup;
      if (expanded) practicePanel.querySelector('details').open = true;
      if (focused) practicePanel.querySelector(`[data-practice-action="${focused}"]`)?.focus({ preventScroll: true });
    }
    document.querySelector('#mode-readout').textContent = 'REIMAGINED PRACTICE';
    practicePanel.querySelectorAll('button').forEach((button) => { button.disabled = playbackLocked(); });
  }
  syncTimeControls();
  const bar = document.querySelector('#campaign-bar');
  bar.hidden = campaign === null;
  if (campaign) {
    const battle = campaign.battle;
    document.querySelector('#abandon-engagement').hidden = !(battle && !battle.game.outcome);
    document.querySelector('#return-to-sector').hidden = !(battle && Boolean(battle.game.outcome));
    const node = nodeById(campaign.sector, campaign.currentNode);
    document.querySelector('#campaign-readout').textContent = `SECTOR CAMPAIGN · TURN ${campaign.turn} · ${campaign.credits} CREDITS · ${node?.name ?? '—'}`;
  }
  if (sector) {
    document.querySelector('#mode-readout').textContent = 'SECTOR CAMPAIGN';
    document.querySelector('#seed-readout').textContent = `SEED ${campaign.seed}`;
    renderSectorScreen(campaign, { selectedId: sectorSelection ?? campaign.currentNode });
  }
};

const refresh = ({ persist = true } = {}) => {
  if (practiceSession) game = updatePractice(game);
  syncCampaign();
  if (game) {
    syncActionLog();
    syncChronicle();
    syncCamera();
    redraw();
    refreshTargetPrompt();
    warnOnRedAlert();
    updateShipAudio();
  } else {
    // The sector map has no battle and no hull to hum: do not leave a bed running.
    audioModel = null;
    stopAmbience();
  }
  showScreens();
  if (persist) save();
};

/** Sounds the klaxon on the transition into RED, not on every frame spent there. */
let lastCondition = null;
const warnOnRedAlert = () => {
  const actor = getShip(game, game.playerShipId);
  const condition = actor ? alertLevel(actor) : null;
  if (condition === 'RED' && lastCondition && lastCondition !== 'RED') playEvent('klaxon', game.sound);
  lastCondition = condition;
};

/** Nudges the map when a volley lands on you. CSS honors prefers-reduced-motion. */
const shake = () => {
  const map = document.querySelector('#map');
  if (!map?.classList) return;
  map.classList.remove('shake');
  void map.offsetWidth; // restart the animation if one is already running
  map.classList.add('shake');
  setTimeout(() => map.classList.remove('shake'), 460);
};

const showEvents = (events) => {
  const rawRecords = fxRecords;
  fxRecords = [];
  const ordinary = ordinaryBattleEvents(events);
  if (!ordinary.length) return;
  const win = currentWindow();
  const records = rawRecords.map((rec) => (rec?.kind === 'ordnance-impact' ? { ...rec, kind: 'weapon-resolution' } : rec));
  const visibleIds = new Set(
    game.ships
      .filter((ship) => targetGeometryKnown(game, ship))
      .map((ship) => ship.id),
  );
  const classic = !game.reimagined || isClassicTheme();
  playEffects(ordinary, mapEl, game.playerShipId, win, {
    game,
    visibleIds,
    records,
    classic,
    reducedMotion: prefersReducedMotion(),
    callouts: !classic,
  });
  if (ordinary.some((e) => e.toId === game.playerShipId && e.hit)) shake();
  if (game.sound) {
    ordinary
      // A blow that landed on your own hull is voiced from its damage record
      // instead, because only the record knows whether an arc held, was already
      // gutted, or let the volley through to the internals — see voiceRecords.
      // Sounding both would double every hit you take.
      .filter((e) => e.fromId === game.playerShipId || (e.toId === game.playerShipId && !e.hit))
      .forEach((e, i) => {
        const point = Number.isFinite(e.x2) ? { x: e.x2, y: e.y2 }
          : Number.isFinite(e.x1) ? { x: e.x1, y: e.y1 }
            : getShip(game, e.toId ?? e.fromId);
        setTimeout(() => playEvent(e.hit ? e.kind : 'miss', true, { point, win }), i * 160);
      });
  }
};

let presentingTerminalEvents = false;
let replayingRound = false;
let playingTrajectory = false;
const playbackLocked = () => presentingTerminalEvents || replayingRound || playingTrajectory || Boolean(replaySession);
let playbackSession = null;
const clearTerminalPresentation = () => {
  view = { ...view, terminalEvent: null, terminalGroup: null, battlePaused: replayingRound };
};

/** Freeze only already-public terminal facts and filtered milestones at resolution. */
const freezePresentation = (events) => {
  const records = presentationRecords.filter((event) => event.battleId === view.journal?.battleId);
  presentationRecords = [];
  return freezeResolutionEvents(events, records, { playerShipId: game.playerShipId, objectiveShipId: game.scanned?.[game.objectiveShipId] ? game.objectiveShipId : undefined });
};

const showTerminalGroup = (group) => {
  view = { ...view, terminalGroup: group, terminalEvent: group?.members[0] ?? null, battlePaused: Boolean(group) || replayingRound };
  refresh();
  if (group) {
    const win = currentWindow();
    playEffects(group.members.filter((event) => ['destruction', 'surrender'].includes(event.kind) && Number.isFinite(event.x)).map((event) => ({ ...event, presentationDuration: group.duration })), document.querySelector('#map'), game.playerShipId, win);
    if (game?.sound) {
      const cue = group.members.find((event) => event.kind === 'destruction') ?? group.members.find((event) => event.kind === 'surrender');
      if (cue) {
        const point = Number.isFinite(cue.x) ? { x: cue.x, y: cue.y } : getShip(game, cue.shipId);
        playEvent(cue.kind, true, { point, win });
      }
    }
  }
};

const presentTerminalEvents = async (events, { round = false } = {}) => {
  const frozen = freezePresentation(events);
  if (game.realtime) view = { ...view, roundPending: [...(view.roundPending ?? []), ...frozen] };
  if (round) view = { ...view, roundPlayback: { battleId: view.journal.battleId, events: game.realtime ? view.roundPending : frozen }, roundPending: [] };
  const groups = groupBattleEvents(frozen, { mode: playbackMode }).filter((group) => group.kind !== 'effect');
  if (!groups.length) return;
  view = { ...view, terminalDetails: groups.flatMap((group) => group.members) };
  const session = createPlaybackSession();
  playbackSession = session;
  try {
    await withPlaybackLock((locked) => { presentingTerminalEvents = locked; },
      () => playTerminalEvents(frozen, showTerminalGroup, (duration) => session.wait(duration), { mode: playbackMode, session }), clearTerminalPresentation);
  } catch (error) { console.error('Terminal playback failed', error); }
  finally {
    session.finish();
    if (playbackSession === session) playbackSession = null;
    clearTerminalPresentation();
    refresh();
  }
};

document.querySelector('#finish-playback').addEventListener('click', () => {
  playbackSession?.finish();
  document.querySelector('#map svg.fx-layer')?.remove();
});
const syncPlaybackModeControls = () => {
  const main = document.querySelector('#playback-mode');
  if (main && main.value !== playbackMode) main.value = playbackMode;
  const display = document.querySelector('#display-playback-mode');
  if (display && display.value !== playbackMode) display.value = playbackMode;
};
syncPlaybackModeControls();
for (const selector of ['#playback-mode', '#display-playback-mode']) {
  document.querySelector(selector)?.addEventListener('change', (event) => {
    playbackMode = event.target.value === 'full' ? 'full' : 'compact';
    try { localStorage.setItem(PLAYBACK_KEY, playbackMode); } catch { /* unavailable storage */ }
    syncPlaybackModeControls();
  });
}

// Minimap decluttering follows the same visible, interpolated positions as the
// tactical map. A departing ship must not keep its old cluster offset.
const paintMinimapPositions = (entries, grid) => {
  const positions = new Map(entries.map((entry) => [entry.id, entry]));
  const offsets = fanOutOffsets(entries, { spacing: 12, maxRadius: 24 });
  document.querySelector('#minimap')?.querySelectorAll('.mini-dot[data-ship-id]').forEach((dot) => {
    const at = positions.get(dot.dataset.shipId);
    if (!at) return;
    const offset = offsets.get(at.id);
    dot.style.setProperty('--mx', (at.x / grid) * 100);
    dot.style.setProperty('--my', (at.y / grid) * 100);
    dot.style.setProperty('--mdx', `${offset?.dx ?? 0}px`);
    dot.style.setProperty('--mdy', `${offset?.dy ?? 0}px`);
  });
};

/**
 * Real-time movement (Phase 8, round 30): plays the resolved stardate's sub-tick
 * trajectory — the hull buttons fly the course the fixed-timestep core computed,
 * over `REALTIME.msPerStardate` of real time at 1×, before the boundary unlocks.
 * The clock is presentation only: headless runs and playback never disagree, and
 * the boundary positions are exactly the ones the rules decided. Reduced motion
 * snaps to the boundary, the same respect the CSS glide pays.
 */
const playTrajectory = () => new Promise((resolve) => {
  const trajectory = game?.trajectory;
  const map = document.querySelector('#map');
  const reduced = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (!game?.realtime || !trajectory || !map?.querySelectorAll || reduced) {
    if (game?.realtime) primeMoveMemory(game);
    resolve();
    return;
  }
  const grid = field();
  const place = (el, point) => {
    el.style.left = `${(point.x / grid) * 100}%`;
    el.style.top = `${(point.y / grid) * 100}%`;
  };
  const flying = [...map.querySelectorAll('.ship[data-ship-id]')]
    .map((el) => ({ el, id: el.dataset.shipId, points: trajectory[el.dataset.shipId] }))
    .filter((entry) => Array.isArray(entry.points) && entry.points.length > 1);
  const flyingIds = new Set(flying.map(({ id }) => id));
  const stationary = [...map.querySelectorAll('.ship[data-ship-id], .wreck[data-ship-id]')]
    .filter((el) => !flyingIds.has(el.dataset.shipId))
    .map((el) => ({ el, id: el.dataset.shipId, at: getShip(game, el.dataset.shipId) }))
    .filter(({ at }) => at);
  if (flying.length === 0) {
    primeMoveMemory(game);
    resolve();
    return;
  }
  playingTrajectory = true;
  // Park every hull at the start of its course with the CSS glide suppressed —
  // the frames below are the glide, at the core's sub-tick resolution.
  flying.forEach(({ el, points }) => {
    el.style.transition = 'none';
    el.style.removeProperty('--fx');
    el.style.removeProperty('--fy');
    place(el, points[0]);
  });
  const started = performance.now();
  const frame = (now) => {
    const t = Math.min(1, (now - started) / REALTIME.msPerStardate);
    const positions = [...flying.map(({ el, id, points }) => ({ el, id, at: positionAt(points, t) })), ...stationary];
    // The stack declutter runs in flight too: hulls crossing within 2 units fan
    // onto the same screen-space ring the boundary render uses, so a converging
    // melee reads as separate glyphs instead of one blob mid-burn.
    const offsets = fanOutOffsets(positions.map(({ id, at }) => ({ id, x: at.x, y: at.y })), markerFanOptions(document.body.classList.contains('classic') ? 'letters' : shipArtPref));
    paintContactDensity(positions.map(({ el, id, at }) => ({ el, id, ...at })), currentWindow(), getMapRect(), { mode: game.reimagined ? contactMode : 'full', offsets, preserveIds: game.playerShipId ? new Set([game.playerShipId]) : null });
    positions.forEach(({ el, id, at }) => {
      place(el, at);
      const offset = offsets.get(id);
      if (offset) {
        el.style.setProperty('--dx', `${offset.dx}px`);
        el.style.setProperty('--dy', `${offset.dy}px`);
      } else {
        el.style.removeProperty('--dx');
        el.style.removeProperty('--dy');
      }
    });
    paintMinimapPositions(positions.map(({ id, at }) => ({ id, x: at.x, y: at.y })), grid);
    if (t < 1) {
      requestAnimationFrame(frame);
      return;
    }
    flying.forEach(({ el }) => { el.style.transition = ''; });
    playingTrajectory = false;
    // The hulls are already standing on their boundary positions; prime the
    // render's glide memory so the next redraw does not replay the move.
    primeMoveMemory(game);
    resolve();
  };
  requestAnimationFrame(frame);
});

const runComputer = async () => {
  if (game.phase === 'computer' && !game.outcome) {
    game = resolveComputerTurns(game, { onRecords: collectRecords });
    if (practiceSession) game = updatePractice(game, { boundary: true });
    view = { ...view, entries: [] };
    // A real-time war flies the stardate first, so the boundary's events are
    // presented on hulls standing where the resolution actually put them.
    await playTrajectory();
    showEvents(game.events);
    await presentTerminalEvents(game.events, { round: true });
  }
};

/**
 * Real-time movement (round 31): the browser's sim clock. One requestAnimation
 * frame accrues real milliseconds (scaled by the speed step), and every whole
 * sub-tick's worth advances the fixed-timestep core — so pause and speed are
 * pure presentation: the core only ever moves in `SUBTICK` steps, and a paused
 * or sped-up war is state-identical to an uninterrupted one. Crossing a
 * stardate boundary resolves it through the shared chain and presents its
 * terminal events with the sim halted (the playback lock), exactly like the
 * turn-based war presents them.
 */
let simAccumulator = 0;
let lastFrameAt = null;

/**
 * Per-frame repaint of a live real-time war, by BACKWARD snapshot
 * interpolation: hulls, warheads, and minimap dots are drawn partway between
 * where the last consumed sub-tick started and where it ended, on the
 * accumulator's fraction. The round-32 play-test bounce (hulls lunging
 * forward, snapping back, four-five times a stardate) was forward prediction:
 * drawing "state + velocity × frac" overshoots whenever the core deflects a
 * burn around traffic or holds short of an occupied point — and every
 * event/boundary re-render snapped the glyph back to the truth. Interpolating
 * between two positions the core actually occupied can never disagree with
 * it: deflections draw as the curve they are, holds draw as stillness, and
 * the display trails the sim by at most one sub-tick (500 ms at 1×), which is
 * what snapshot interpolation costs and why it is worth it.
 */
let prevPositions = null;
let prevOrdnance = null;

const renderFrame = () => {
  const map = mapEl;
  const mapField = document.querySelector('#map-field');
  if (!map?.querySelectorAll || !game) return;
  const grid = field();
  const rect = getMapRect();
  const fieldW = mapField?.clientWidth ?? 0;
  const fieldH = mapField?.clientHeight ?? 0;
  const useTransform = fieldW > 0 && fieldH > 0;
  const frac = Math.min(1, simAccumulator / (REALTIME.msPerStardate / REALTIME.ticksPerStardate));
  const lerp = (from, to) => (from && frac > 0
    ? { x: from.x + (to.x - from.x) * frac, y: from.y + (to.y - from.y) * frac }
    : to);
  const drawn = (ship) => {
    const from = prevPositions?.[ship.id];
    if (!from) return ship;
    return { ...ship, ...lerp(from, ship) };
  };
  const setProp = (style, name, value) => {
    if (style.getPropertyValue(name) !== value) style.setProperty(name, value);
  };
  const shipById = new Map(game.ships.map((ship) => [ship.id, ship]));
  const ordnanceById = new Map((game.ordnance ?? []).map((entry) => [entry.id, entry]));
  const entries = [];
  map.querySelectorAll('.ship[data-ship-id], .wreck[data-ship-id]').forEach((el) => {
    const ship = shipById.get(el.dataset.shipId);
    if (!ship) return;
    const at = drawn(ship);
    entries.push({ el, id: ship.id, ship, x: at.x, y: at.y });
  });
  const offsets = fanOutOffsets(entries, markerFanOptions(document.body.classList.contains('classic') ? 'letters' : shipArtPref));
  paintContactDensity(entries, currentWindow(), rect, { mode: game.reimagined ? contactMode : 'full', offsets, preserveIds: game.playerShipId ? new Set([game.playerShipId]) : null });
  for (const { el, id, ship, x, y } of entries) {
    const baseX = Number(el.dataset.baseX);
    const baseY = Number(el.dataset.baseY);
    if (useTransform && Number.isFinite(baseX) && Number.isFinite(baseY)) {
      const fx = `${(((x - baseX) / grid) * fieldW).toFixed(2)}px`;
      const fy = `${(((y - baseY) / grid) * fieldH).toFixed(2)}px`;
      setProp(el.style, '--fx', fx);
      setProp(el.style, '--fy', fy);
    } else {
      el.style.left = `${(x / grid) * 100}%`;
      el.style.top = `${(y / grid) * 100}%`;
    }
    const offset = offsets.get(id);
    if (offset) {
      setProp(el.style, '--dx', `${offset.dx}px`);
      setProp(el.style, '--dy', `${offset.dy}px`);
    } else {
      if (el.style.getPropertyValue('--dx')) el.style.removeProperty('--dx');
      if (el.style.getPropertyValue('--dy')) el.style.removeProperty('--dy');
    }
    // Round 34: a sprite rides its heading between renders — the sim steps
    // facing per sub-tick, so the hull swings with its course every frame.
    if (el.classList.contains('has-sprite')) {
      const rot = ship ? facingOf(game, ship) : null;
      if (rot === null) {
        if (el.style.getPropertyValue('--rot')) el.style.removeProperty('--rot');
      } else {
        const deg = `${Math.round(rot)}deg`;
        if (el.style.getPropertyValue('--rot') !== deg) {
          el.style.setProperty('--rot', deg);
          el.querySelector('.heading-glyph')?.style.setProperty('--heading', deg);
        }
      }
    }
  }
  paintMinimapPositions(entries, grid);
  // Warheads ride the same backward interpolation — a salvo crosses the field
  // at ~3× hull speed, so per-frame drawing is what makes it dodgeable to the
  // eye — and a detonated warhead's marker leaves the field immediately
  // instead of hanging until the next full render.
  map.querySelectorAll('.warhead[data-ordnance-id]').forEach((el) => {
    const warhead = ordnanceById.get(el.dataset.ordnanceId);
    if (!warhead) {
      el.remove();
      return;
    }
    const at = lerp(prevOrdnance?.[warhead.id] ?? warhead, warhead);
    const baseX = Number(el.dataset.baseX);
    const baseY = Number(el.dataset.baseY);
    if (useTransform && Number.isFinite(baseX) && Number.isFinite(baseY)) {
      setProp(el.style, '--fx', `${(((at.x - baseX) / grid) * fieldW).toFixed(2)}px`);
      setProp(el.style, '--fy', `${(((at.y - baseY) / grid) * fieldH).toFixed(2)}px`);
    } else {
      el.style.left = `${(at.x / grid) * 100}%`;
      el.style.top = `${(at.y / grid) * 100}%`;
    }
  });
  if (view.camera?.follow) {
    // Center on the DRAWN position of the command ship, never on the stepped
    // state, or the whole layer lurches once per sub-tick.
    const focus = shipById.get(game.playerShipId);
    const at = focus ? drawn(focus) : null;
    if (at) view = { ...view, camera: clampCamera({ ...view.camera, cx: at.x, cy: at.y }, field()) };
    const win = currentWindow();
    if (mapField) mapField.style.transform = fieldTransform(win);
    updateEffectsCamera(map, win);
    updateBackdrop(win);
    mapPreview.updateCamera(win);
    const viewport = document.querySelector('#minimap .mini-view');
    if (viewport) {
      const frac2 = (value) => (value / grid) * 100;
      const frame = minimapWindow(win);
      viewport.style.setProperty('--vx', frac2(frame.x));
      viewport.style.setProperty('--vy', frac2(frame.y));
      viewport.style.setProperty('--vw', frac2(frame.width));
      viewport.style.setProperty('--vh', frac2(frame.height));
    }
    drawPracticeZone();
  }
  // Subtick-invariant readiness, sensor card, prompt refresh and stardate text
  // only change when sim state or focus changes, not on intermediate interpolation frames.
  const readyKey = `${game.turn}:${simTimeOf(game)}:${game.phase}:${Boolean(game.outcome)}:${Boolean(view.battlePaused)}:${view.contextShipId ?? ''}:${view.hoverShipId ?? ''}:${Boolean(game.autoConn)}:${game.readyAt?.[game.playerShipId] ?? ''}:${game.utilityReadyAt?.[game.playerShipId] ?? ''}:${game.queuedAction ? `${game.queuedAction.type}:${game.queuedAction.targetId ?? ''}` : ''}`;
  if (readyKey !== lastFrameReadyKey) {
    lastFrameReadyKey = readyKey;
    const baseline = game.phase !== 'player' || game.outcome || isSpectator(game) || view.battlePaused || playbackLocked();
    const nowSim = simTimeOf(game);
    const readiness = document.querySelector('#command-readiness');
    if (readiness) readiness.innerHTML = readinessHtml(game, view);
    const queuedHtml = queuedActionBarHtml(game, view);
    const existingQueued = document.querySelector('#queued-action-bar');
    if (queuedHtml) {
      if (existingQueued) {
        const tpl = document.createElement('template');
        tpl.innerHTML = queuedHtml;
        existingQueued.replaceWith(tpl.content.firstElementChild);
      } else if (readiness) {
        readiness.insertAdjacentHTML('afterend', queuedHtml);
      }
    } else if (existingQueued) {
      existingQueued.remove();
    }
    document.querySelectorAll('[data-command]').forEach((button) => {
      const cd = realtimeCooldownFor(game, button.dataset.command);
      if (cd.cycles) button.disabled = baseline || cd.readyAt > nowSim;
    });
    document.querySelectorAll('#console [data-queue-command]').forEach((btn) => {
      const cd = realtimeCooldownFor(game, btn.dataset.queueCommand);
      if (!cd.cycles || cd.readyAt <= nowSim || baseline) btn.remove();
    });
    updateTargetReadiness(game, view);
    // The card's numbers ride the sim clock too: a hull burning away from you drops
    // out of scanner reach between renders, and the reading must say so. Placement
    // is left alone, so the per-frame refresh never re-flows the card mid-burn.
    updateSensorCard(game, view, { place: false });
    syncWaypointPreview(currentWindow());
    refreshTargetPrompt();
    // The readout rides the sim clock between boundaries, so pause and speed are
    // visible on the header without a full re-render; keep Hold Xanadu objective
    // and mission report stardates aligned in place on the same 1-decimal clock.
    const stardateText = (simTimeOf(game) + 1).toFixed(1);
    const readout = document.querySelector('#turn-readout');
    if (readout) readout.textContent = `Stardate ${stardateText}`;
    if (game.reimagined && !game.outcome && !operationSession && !practiceSession && scenarioFor(game).id === 'defend-xanadu') {
      const scenario = scenarioFor(game);
      const objectiveEl = document.querySelector('#command-priorities .priority-objective');
      if (objectiveEl) {
        const suffix = ` Keep Xanadu standing through stardate ${scenario.stardates}. Current stardate ${stardateText}.`;
        const textNode = objectiveEl.lastChild;
        if (textNode?.nodeType === 3) {
          if (textNode.nodeValue !== suffix) textNode.nodeValue = suffix;
        } else {
          const full = `Objective${suffix}`;
          if (objectiveEl.textContent !== full) objectiveEl.innerHTML = `<strong>Objective</strong>${suffix}`;
        }
      }
      if (!view.report) {
        const reportItems = [...document.querySelectorAll('#report li')];
        const progressLine = reportItems.find((item) => item.textContent.startsWith(`Hold until stardate ${scenario.stardates}.`));
        const nextLine = `Hold until stardate ${scenario.stardates}.  Now stardate ${stardateText}.`;
        if (progressLine && progressLine.textContent !== nextLine) {
          progressLine.textContent = nextLine;
        }
      }
    }
  }
};

// Client-side Real-Time Auto-Pause preferences (pure presentation — never saved
// in game state, never mutates authoritative state, never consumes RNG).
const AUTO_PAUSE_KEY = 'argonaut-web-autopause-v1';
const AUTO_PAUSE_TRIGGERS = ['hullHit', 'enemyInReach', 'redAlert', 'arrival'];
const loadAutoPausePrefs = () => {
  const defaults = { hullHit: false, enemyInReach: false, redAlert: false, arrival: false };
  try {
    const raw = JSON.parse(localStorage.getItem(AUTO_PAUSE_KEY) ?? 'null');
    if (raw && typeof raw === 'object') {
      for (const key of AUTO_PAUSE_TRIGGERS) defaults[key] = Boolean(raw[key]);
    }
  } catch { /* preferences are optional */ }
  return defaults;
};
let autoPausePrefs = loadAutoPausePrefs();
const syncAutoPauseUi = () => {
  let activeCount = 0;
  for (const key of AUTO_PAUSE_TRIGGERS) {
    if (autoPausePrefs[key]) activeCount += 1;
    const input = document.querySelector(`[data-autopause="${key}"]`);
    if (input) input.checked = Boolean(autoPausePrefs[key]);
  }
  const badge = document.querySelector('#autopause-count');
  if (badge) badge.textContent = activeCount > 0 ? ` (${activeCount})` : '';
};
const persistAutoPausePrefs = () => {
  try { localStorage.setItem(AUTO_PAUSE_KEY, JSON.stringify(autoPausePrefs)); } catch { /* ignore */ }
  syncAutoPauseUi();
};
const hasVisibleEnemyInReach = (state) => {
  const actor = state ? getShip(state, state.playerShipId) : null;
  if (!actor || !isActive(actor)) return false;
  const mapperRange = sensorRange(state, actor, 'mapper');
  const ownReach = Math.max(
    systemUnits(actor, 'phasers') > 0 ? weaponRange(state, actor, 'phasers') : 0,
    systemUnits(actor, 'photons') > 0 ? RANGES.photons : 0,
  );
  return state.ships.some((ship) => {
    if (!isActive(ship) || ship.faction === actor.faction || isNeutral(ship)) return false;
    const dist = distance(actor, ship);
    if (dist > mapperRange || nebulaHides(state, actor, ship)) return false;
    const enemyReach = Math.max(
      systemUnits(ship, 'phasers') > 0 ? weaponRange(state, ship, 'phasers') : 0,
      systemUnits(ship, 'photons') > 0 ? RANGES.photons : 0,
    );
    return (ownReach > 0 && dist <= ownReach) || (enemyReach > 0 && dist <= enemyReach);
  });
};
const checkAutoPauseTrigger = (beforeGame, afterGame, stepRecords, prefs) => {
  if (!beforeGame || !afterGame || !prefs) return null;
  const beforeActor = getShip(beforeGame, beforeGame.playerShipId);
  const afterActor = getShip(afterGame, afterGame.playerShipId);
  if (prefs.hullHit) {
    const tookDamageRecord = Array.isArray(stepRecords) && stepRecords.some(
      (record) => record?.kind === 'damage' && record.targetId === beforeGame.playerShipId,
    );
    const lostHull = Boolean(beforeActor && afterActor && (afterActor.shields < beforeActor.shields || afterActor.crew < beforeActor.crew));
    if (tookDamageRecord || lostHull) return 'Hull hit';
  }
  if (prefs.redAlert && beforeActor && afterActor && alertLevel(beforeActor) !== 'RED' && alertLevel(afterActor) === 'RED') {
    return 'Red Alert';
  }
  if (prefs.enemyInReach && !hasVisibleEnemyInReach(beforeGame) && hasVisibleEnemyInReach(afterGame)) {
    return 'Enemy in reach';
  }
  if (prefs.arrival && Boolean(beforeActor?.dest) && Boolean(afterActor) && !afterActor.dest && isActive(afterActor)) {
    return 'Arrival';
  }
  return null;
};

let simRafId = null;
let inSimLoop = false;
const shouldRunSim = () => Boolean(
  game?.realtime
  && !game.outcome
  && !(practiceSession && game.practice?.status !== 'active')
  && !sectorMode()
  && !playbackLocked()
  && !help.active
  && !newGameDialog.open
  && !view.paused,
);
const syncSimLoop = () => {
  if (inSimLoop) return;
  if (shouldRunSim()) {
    if (simRafId === null) {
      lastFrameAt = null;
      simRafId = requestAnimationFrame(simLoop);
    }
  } else if (simRafId !== null) {
    cancelAnimationFrame(simRafId);
    simRafId = null;
    lastFrameAt = null;
  }
};

const simLoop = (now) => {
  simRafId = null;
  if (!shouldRunSim()) { lastFrameAt = null; return; }
  inSimLoop = true;
  try {
    const dt = lastFrameAt === null ? 0 : Math.min(250, now - lastFrameAt);
    lastFrameAt = now;
    const subtickMs = REALTIME.msPerStardate / REALTIME.ticksPerStardate;
    simAccumulator += dt * (view.speed ?? 1);
    let budget = Math.floor(simAccumulator / subtickMs);
    // Frames between sub-ticks still draw: this is where the interpolation lives.
    // Returning here (the round-31 bug) left hulls popping once per sub-tick.
    if (budget <= 0) {
      renderFrame();
      return;
    }
    let consumed = 0;
    let crossed = false;
    let journalChanged = false;
    let queueChanged = false;
    let autoPauseReason = null;
    const frameEvents = [];
    while (consumed < budget && !crossed && !game.outcome) {
      // Round 32: the continuum driver moves the field (with avoidance), meets
      // arrivals with rock strikes, sweeps mid-tick collisions, and runs the
      // boundary on a crossing — one sub-tick per call, whatever the frame rate.
      // The snapshots feed the backward interpolation renderFrame draws with.
      const prevGame = game;
      const snapshot = positionsOf(game);
      const ordnanceSnapshot = Object.fromEntries((game.ordnance ?? []).map((warhead) => [warhead.id, { x: warhead.x, y: warhead.y }]));
      const step = stepContinuum(game);
      journalChanged = collectRecords(step.records) || journalChanged;
      game = step.game;
      if (prevGame.queuedAction !== game.queuedAction) queueChanged = true;
      if (practiceSession) game = updatePractice(game, { boundary: step.crossed });
      prevPositions = snapshot;
      prevOrdnance = ordnanceSnapshot;
      frameEvents.push(...step.events.map((event) => ({ ...event, resolutionId: simTimeOf(step.game) })));
      crossed = step.crossed;
      consumed += 1;
      if (!game.outcome && (!practiceSession || game.practice.status === 'active')) {
        autoPauseReason = checkAutoPauseTrigger(prevGame, game, step.records, autoPausePrefs);
        if (autoPauseReason) break;
      }
      if (practiceSession && game.practice.status !== 'active') break;
    }
    // Unspent sub-ticks stay in the accumulator: the core never loses or gains
    // time to a frame rate.
    simAccumulator = autoPauseReason ? 0 : Math.max(0, simAccumulator - consumed * subtickMs);
    if (autoPauseReason) {
      view = { ...view, paused: true, autoPauseReason };
    }
    if (autoPauseReason || game.outcome || crossed || frameEvents.length || journalChanged || queueChanged) {
      // A full render draws the true state; snap the interpolation baseline to
      // it so the next frame never drags a glyph back toward a stale snapshot.
      prevPositions = positionsOf(game);
      prevOrdnance = Object.fromEntries((game.ordnance ?? []).map((warhead) => [warhead.id, { x: warhead.x, y: warhead.y }]));
      view = { ...view, entries: [] };
      showEvents(frameEvents);
      presentTerminalEvents(frameEvents, { round: crossed });
      if (!presentingTerminalEvents) refresh();
      return;
    }
    renderFrame();
  } finally {
    inSimLoop = false;
    if (shouldRunSim() && simRafId === null) simRafId = requestAnimationFrame(simLoop);
    else if (!shouldRunSim()) lastFrameAt = null;
  }
};

/** Pause halts integration but never command; the speed steps scale pacing only. */
const syncTimeControls = () => {
  const controls = document.querySelector('#time-controls');
  if (controls) controls.hidden = !game?.realtime || sectorMode();
  const pause = document.querySelector('#pause-button');
  if (pause) {
    pause.textContent = help.pausesBattle || view.paused ? 'Resume' : 'Pause';
    pause.disabled = help.active || Boolean(game?.outcome) || Boolean(practiceSession && game.practice.status !== 'active');
  }
  const autoReason = !help.pausesBattle && view.paused ? (view.autoPauseReason ?? null) : null;
  for (const selector of ['#time-pause-status', '#help-pause-status']) {
    const status = document.querySelector(selector);
    if (!status) continue;
    const readingHelp = help.pausesBattle;
    status.textContent = readingHelp
      ? 'Paused for help'
      : view.paused
        ? (autoReason ? `Auto-paused: ${autoReason}` : 'Paused')
        : '';
    status.hidden = selector === '#help-pause-status' ? !readingHelp : !status.textContent;
  }
  for (const step of REALTIME.speedSteps) {
    const button = document.querySelector(`#speed-${step}`);
    if (button) button.setAttribute('aria-pressed', String((view.speed ?? 1) === step));
  }
  syncAutoPauseUi();
  const rtPaused = Boolean(game?.realtime && !sectorMode() && !game.outcome && (help.pausesBattle || view.paused));
  document.body.classList.toggle('rt-paused', rtPaused);
  const pausedBadge = document.querySelector('#rt-paused-badge');
  if (pausedBadge) {
    pausedBadge.hidden = !rtPaused;
    pausedBadge.textContent = help.pausesBattle
      ? 'PAUSED FOR HELP'
      : autoReason
        ? `AUTO-PAUSED · ${autoReason.toUpperCase()}`
        : 'PAUSED';
  }
  const autoBanner = document.querySelector('#rt-autopause-banner');
  if (autoBanner) {
    const showBanner = Boolean(rtPaused && autoReason);
    autoBanner.hidden = !showBanner;
    autoBanner.textContent = showBanner ? `Auto-paused: ${autoReason} — press Space or Resume to continue.` : '';
  }
  const focusPause = document.querySelector('[data-focus-pill="pause"]');
  if (focusPause) {
    focusPause.hidden = !game?.realtime || sectorMode();
    focusPause.textContent = help.pausesBattle || view.paused ? 'Resume' : 'Pause';
    focusPause.disabled = help.active || Boolean(game?.outcome) || Boolean(practiceSession && game.practice.status !== 'active');
  }
  const focusSpeed = document.querySelector('[data-focus-pill="speed"]');
  if (focusSpeed) {
    focusSpeed.hidden = !game?.realtime || sectorMode();
    focusSpeed.textContent = `${view.speed ?? 1}×`;
  }
  syncSimLoop();
};
const resetSimClock = () => {
  simAccumulator = 0;
  lastFrameAt = null;
  prevPositions = null;
  prevOrdnance = null;
};
const setPaused = (paused) => {
  if (help.active || (practiceSession && game.practice.status !== 'active')) return;
  view = { ...view, paused, autoPauseReason: null };
  lastFrameReadyKey = null;
  resetSimClock();
  syncTimeControls();
  if (!sectorMode() && game?.realtime && view.contextShipId && !playbackLocked()) redraw();
};
const setSpeed = (speed) => { view = { ...view, speed }; syncTimeControls(); };

document.querySelector('#autopause-menu')?.addEventListener('change', (event) => {
  const key = event.target?.dataset?.autopause;
  if (!key || !AUTO_PAUSE_TRIGGERS.includes(key)) return;
  autoPausePrefs = { ...autoPausePrefs, [key]: Boolean(event.target.checked) };
  persistAutoPausePrefs();
});
document.addEventListener('click', (event) => {
  const autoMenu = document.querySelector('#autopause-menu');
  if (autoMenu?.open && !autoMenu.contains(event.target)) autoMenu.open = false;
});
document.addEventListener('keydown', (event) => {
  const autoMenu = document.querySelector('#autopause-menu');
  if (event.key === 'Escape' && autoMenu?.open) {
    autoMenu.open = false;
    autoMenu.querySelector('summary')?.focus?.({ preventScroll: true });
  }
});

const help = createHelpState({
  dialog: document.querySelector('#guide-dialog'),
  getBattle: () => sectorMode() ? null : game,
  isBlocked: playbackLocked,
  pauseBattle: () => { view = { ...view, paused: true }; },
  resetClock: resetSimClock,
  sync: syncTimeControls,
  fallbackInvoker: document.querySelector('#user-guide'),
});

document.querySelector('#pause-button').addEventListener('click', () => setPaused(!view.paused));
for (const step of REALTIME.speedSteps) {
  document.querySelector(`#speed-${step}`).addEventListener('click', () => setSpeed(step));
}

// Space pauses (on release when not used for Space-drag panning); , and . step the speed.
// Only in a real-time war, never while a dialog owns the keyboard or focus sits on a control Space should activate.
let spacePanHeld = false;
let spacePanUsed = false;
document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (sectorMode() || document.querySelector('dialog[open]')) return;
  if (event.target.matches?.('input,select,textarea,button,summary,a[href]')) return;
  if (event.key === ' ' && (game?.realtime || game?.reimagined)) {
    event.preventDefault();
    if (!event.repeat) {
      spacePanHeld = true;
      spacePanUsed = false;
    }
    return;
  }
  if (!game?.realtime) return;
  if (event.key === ',' || event.key === '.') {
    const steps = REALTIME.speedSteps;
    const index = Math.max(0, steps.indexOf(view.speed ?? 1));
    setSpeed(steps[event.key === ',' ? Math.max(0, index - 1) : Math.min(steps.length - 1, index + 1)]);
  }
});
document.addEventListener('keyup', (event) => {
  if (event.key !== ' ' || !spacePanHeld) return;
  const dragged = spacePanUsed;
  spacePanHeld = false;
  spacePanUsed = false;
  if (dragged) return;
  if (!game?.realtime || sectorMode() || document.querySelector('dialog[open]')) return;
  if (event.target.matches?.('input,select,textarea,button,summary,a[href]')) return;
  setPaused(!view.paused);
});
window.addEventListener('blur', () => {
  spacePanHeld = false;
  spacePanUsed = false;
});

// Pointer-clicking toolbar/time/view toggles should not trap Space in a
// real-time war, while keyboard activation (event.detail === 0) keeps focus.
document.addEventListener('click', (event) => {
  if (event.detail === 0) return;
  const button = event.target.closest?.('#time-controls button, #autopause-menu summary, #autopause-menu input, .view-toggles button, .panel-hide-btn, #terrain-controls button, #camera-controls button, #theme-toggle, #art-toggle');
  if (button && !button.closest('dialog')) button.blur();
});

let spectating = false;
let sessionGeneration = 0;
const spectate = () => {
  if (practiceSession || operationSession) return;
  // A real-time war spectates on the sim clock below — the autopilot conn
  // decides at each boundary there, exactly as it does for the AI alliances.
  if (game?.realtime) return;
  if (spectating) return;
  spectating = true;
  const generation = sessionGeneration;
  const step = async () => {
    if (generation !== sessionGeneration) return;
    if (help.active || newGameDialog.open) {
      setTimeout(step, SPECTATOR_TICK_MS);
      return;
    }
    if (!game || !isSpectator(game) || game.outcome || game.phase !== 'player') {
      spectating = false;
      return;
    }
    const auto = resolveAutopilotTurn(game);
    collectRecords(auto.records);
    game = { ...auto.game, log: appendLog(game.log, auto.messages) };
    showEvents(auto.events);
    await presentTerminalEvents(auto.events);
    await runComputer();
    refresh();
    if (game && isSpectator(game) && !game.outcome && game.phase === 'player') setTimeout(step, SPECTATOR_TICK_MS);
    else spectating = false;
  };
  step();
};

/**
 * Resting the pointer on a hull: the sensor card reads it, and the free sweep
 * identifies it. The dwell is what separates reading one contact from machine-
 * gunning the fleet — a mouse dragged across a melee crosses a dozen hulls, and
 * without it every crossing would repaint the card and scan whatever it passed
 * over. Leaving a hull is immediate instead: a card that lingers behind the
 * pointer reads as a stale reading.
 */
const HOVER_DWELL_MS = 150;
let hoverDwell = null;

const readHull = (shipId) => {
  if (!game || spectating || playbackLocked() || help.active) return;
  view = { ...view, hoverShipId: shipId };
  const swept = sensorSweep(game, shipId);
  if (swept !== game) {
    // Slice S1: this is the one authoritative write that bypasses applyPlayerAction,
    // so it is logged as its own entry kind rather than folded in with actions. It
    // sets game.scanned, which the hunt-the-vendetta objective reads to decide
    // whether the hunter is identified — a replay built from actions alone would miss
    // it and could finish the objective differently. Recorded only on a real change:
    // sensorSweep returns the same object once a hull is already scanned.
    actionLog = recordSweep(actionLog, game, shipId);
    // A sweep can name a captain, crown an ace, and identify the vendetta hunter,
    // so the field is redrawn rather than patched.
    game = swept;
    if (game.sound) playEvent('sensor', true, { point: getShip(game, shipId), win: currentWindow() });
    refresh();
    return;
  }
  updateSensorCard(game, view, { win: currentWindow() });
};

const restPointer = (shipId) => {
  if (hoverDwell !== null) {
    clearTimeout(hoverDwell);
    hoverDwell = null;
  }
  if (!shipId) {
    if (!view.hoverShipId) return;
    view = { ...view, hoverShipId: null };
    updateSensorCard(game, view, { win: currentWindow() });
    return;
  }
  if (shipId === view.hoverShipId) return;
  // A war that ended or restarted while the pointer was resting is not the war to read.
  const seed = game?.seed;
  hoverDwell = setTimeout(() => {
    hoverDwell = null;
    if (game?.seed === seed) readHull(shipId);
  }, HOVER_DWELL_MS);
};

const skipSpectatorToEnd = () => {
  if (!game || !isSpectator(game) || game.outcome || playbackLocked() || practiceSession || operationSession) return;
  sessionGeneration += 1;
  spectating = false;
  let guard = 0;
  if (game.realtime) {
    while (!game.outcome && guard < 2000) {
      const step = stepContinuum(game);
      collectRecords(step.records);
      game = step.game;
      guard += 1;
    }
    resetSimClock();
  } else {
    while (!game.outcome && guard < 300) {
      if (game.phase === 'player') {
        const auto = resolveAutopilotTurn(game);
        collectRecords(auto.records);
        game = { ...auto.game, log: appendLog(game.log, auto.messages) };
      }
      if (game.phase === 'computer' && !game.outcome) {
        game = resolveComputerTurns(game, { onRecords: collectRecords });
      }
      guard += 1;
    }
  }
  view = { ...view, entries: [] };
  fxRecords = [];
  primeMoveMemory(game);
  refresh();
  if (!game.outcome && isSpectator(game)) spectate();
};

const dispatch = async (action) => {
  // Chrome overlays dismiss cleanly even while paused, spectating, or in replay.
  if (action.type === 'fleet-drawer-close') { setFleetDrawerOpen(false); return; }
  if (action.type === 'legend-close') { toggleLegend(false); return; }
  if (action.type === 'focus-exit') { if (panelState.focus) toggleFocusMode(); return; }
  // Automated turns and replay mutate the current presentation asynchronously,
  // and the star chart has no war to command. A real-time spectator war takes
  // no commands at all — the autopilot conn flies it on the sim clock.
  if (!game || spectating || playbackLocked() || help.active || (game.realtime && isSpectator(game))) return;
  if (practiceSession && game.practice.status !== 'active' && !['map-select', 'menu-close', 'rollcall', 'statistics', 'shots', 'fullmap', 'fleet', 'replay'].includes(action.type)) return;
  if (action.type === 'map-select') {
    const ship = game.ships.find((entry) => entry.id === action.targetId);
    if (!ship || ship.status === 'destroyed' || (action.fromContactPicker && !targetGeometryKnown(game, ship))) return;
    // Clicking a hull opens the context menu that grows out of it; clicking the
    // same hull again puts the menu away.
    const nextContextId = !action.fromContactPicker && view.contextShipId === ship.id ? null : ship.id;
    view = {
      ...view,
      contextShipId: nextContextId,
      contextFromPicker: Boolean(action.fromContactPicker),
      hoverShipId: null,
      ...(nextContextId !== view.contextShipId ? { shipMenuTab: null } : {}),
    };
    if (action.fromContactPicker && game.reimagined) {
      view.camera = clampCamera({ ...view.camera, cx: ship.x, cy: ship.y, follow: false }, field());
    }
    if (!operationSession && !practiceSession && view.contextShipId) walkthrough = advanceWalkthrough(walkthrough, { type: ship.id === game.playerShipId && walkthrough.stage === 'locate' ? 'locate' : 'inspect', shipId: ship.id, paused: view.paused }, game);
    refresh();
    return;
  }

  if (action.type === 'menu-tab') {
    if (!view.contextShipId || !['actions', 'interior'].includes(action.tab)) return;
    view = { ...view, shipMenuTab: action.tab };
    refresh();
    return;
  }

  if (action.type === 'menu-close') {
    if (!view.contextShipId) return;
    const returnToPicker = view.contextFromPicker;
    view = { ...view, contextShipId: null, contextFromPicker: false, shipMenuTab: null, hoverShipId: null };
    refresh();
    if (returnToPicker) document.querySelector('#contact-picker').focus({ preventScroll: true });
    return;
  }

  // Resting the pointer on a hull asks the sensors what they can resolve. The card
  // is presentation, but the sweep it earns is real state: a hull inside working
  // scanner reach is identified exactly as the free `6` scan would have identified
  // it — silently, once, and only where that command would itself have landed.
  if (action.type === 'sensor-hover') {
    restPointer(action.targetId ?? null);
    return;
  }

  // Clicking empty space on the map is a maneuver order for the command ship.
  if (action.type === 'map-click') {
    if (game.phase !== 'player' || game.outcome || isSpectator(game)) return;
    const move = maneuverTo(game, action.x, action.y);
    if (!move) {
      // Name the cause (play-test fix, 2026-09-25): a refusal that says
      // "engines or tractor" while the console shows healthy engines reads as
      // a bug. A held hull always knows it is held; the holder's name is
      // sensor intel, so a nebula-camp lock reads as "an unseen hull" — and
      // the message carries the way out.
      const actor0 = getShip(game, game.playerShipId);
      if (actor0 && isTractorHeld(game, actor0)) {
        const holder = getShip(game, actor0.tractorBy);
        const seen = holder
          && distance(actor0, holder) <= sensorRange(game, actor0, 'mapper')
          && !nebulaHides(game, actor0, holder);
        view = { ...view, entries: [`${actor0.name} is held by a tractor beam${seen ? ` from ${holder.name}` : ' from an unseen hull'} — hyperspace shakes the lock off.`] };
      } else if (actor0 && isImmovable(actor0)) {
        view = { ...view, entries: [`${actor0.name} is an immobile starbase and cannot maneuver.`] };
      } else {
        view = { ...view, entries: [`${actor0?.name ?? 'Your ship'} cannot maneuver — no working engines.`] };
      }
      playEvent('denied', game.sound);
      refresh();
      return;
    }
    dispatch({ type: 'move', dx: move.dx, dy: move.dy });
    return;
  }

  if (action.type === 'fleet' && game.reimagined) {
    view = { ...view, contextShipId: null, report: reportFor(game, 'fleet') };
    setFleetDrawerOpen(!fleetDrawerOpen, { focus: true });
    refresh();
    return;
  }

  if (['rollcall', 'statistics', 'shots', 'fullmap', 'fleet'].includes(action.type)) {
    view = { ...view, contextShipId: null, report: reportFor(game, action.type) };
    showPanel('report');
    refresh();
    return;
  }

  if (action.type === 'replay') {
    const round = game.lastRound;
    if (!round?.events?.length) {
      view = { ...view, entries: ['No round to replay yet.'] };
      refresh();
      return;
    }
    const frozen = view.roundPlayback?.battleId === view.journal?.battleId ? view.roundPlayback.events
      : round.events.filter((event) => ['destruction', 'surrender'].includes(event.kind)).map(({ x, y, attackerName, attackerFaction, attackerId, ...event }) => ({ ...event, critical: true, importance: 'Historical loss' }));
    const session = createPlaybackSession();
    playbackSession = session;
    try {
      await withPlaybackLock((locked) => { replayingRound = locked; }, async () => {
        view = {
          ...view,
          entries: round.entries ?? [],
          report: null,
          contextShipId: null,
          battlePaused: true,
          journalHistorical: true,
          terminalDetails: frozen.filter((event) => ['destruction', 'surrender', 'command-loss', 'battle-outcome'].includes(event.kind)),
        };
        refresh();
        await playReplayEvents(
          frozen,
          (event) => event.kind === 'unavailable-effect' ? 0 : replayEffects([event], document.querySelector('#map'), undefined, currentWindow()),
          async (group) => { showTerminalGroup(group); await session.wait(group.duration); showTerminalGroup(null); },
          (duration) => session.wait(duration),
          { mode: playbackMode, session },
        );
      }, clearTerminalPresentation);
    } catch (error) { console.error('Replay failed', error); }
    finally {
      session.finish();
      if (playbackSession === session) playbackSession = null;
      view = { ...view, terminalEvent: null, terminalGroup: null, battlePaused: false, journalHistorical: false };
      refresh();
    }
    return;
  }

  // A directed tractor tow (Reimagined): the ship menu names the victim, this picks
  // where to haul it — a hull to slam into, or a coordinate — then fires the ordinary
  // tractor action with that destination so the rules stay in one place.
  if (action.type === 'tractor-direct' || (action.type === 'tractor' && isRescueTowTarget(game, action.targetId)
    && action.towardX === undefined && action.towardY === undefined && !action.towardId)) {
    if (!game.reimagined || game.phase !== 'player' || game.outcome || isSpectator(game)) return;
    const victim = getShip(game, action.targetId);
    if (!victim || victim.status === 'destroyed') return;
    const candidates = game.ships.filter((ship) => ship.status !== 'destroyed' && ship.id !== victim.id && (!operationSession || targetGeometryKnown(game, ship)));
    const rescue = isRescueTowTarget(game, victim.id);
    const dest = await promptForTowDestination(candidates, victim.name, rescue ? {
      destination: game.operation.exit,
      preview: (point) => rescueTowPreview(game, victim.id, point, candidates),
    } : {});
    if (!dest) return;
    dispatch({ type: 'tractor', targetId: action.targetId, towardX: dest.x, towardY: dest.y });
    return;
  }

  // The bay command (round 20), disengage (round 21), and the ion emitter (22a) and
  // spread tubes (22c) are Reimagined-only, and all are bound to a key. Their keys do
  // nothing in a Classic war, so a stray keystroke never draws a refusal.
  if ((action.type === 'launch' || action.type === 'disengage' || action.type === 'ion' || action.type === 'spread') && !game.reimagined) return;

  const capWord = (value) => (value ? `${value[0].toUpperCase()}${value.slice(1)}` : '');
  const shotFactorsHtml = (weapon, details) => {
    const target = getShip(game, details.targetId);
    const known = targetGeometryKnown(game, target);
    const preview = tacticsPreview(game, {
      weapon,
      targetId: details.targetId,
      power: details.power,
      focus: details.focus,
      targetKnown: known,
    });
    if (!preview.targetKnown || preview.hitChance === null) return '';
    const m = preview.modifiers;
    const hitPct = Math.round(preview.hitChance * 100);
    const mods = [`<span class="shot-mod">Base ${Math.round((1 - m.base) * 100)}%</span>`];
    if (m.shooterStance.suppressedByMove) {
      mods.push('<span class="shot-mod penalty">Firing bonus lost (moved)</span>');
    } else if (m.shooterStance.delta !== 0) {
      const bonus = m.shooterStance.delta < 0;
      mods.push(`<span class="shot-mod ${bonus ? 'bonus' : 'penalty'}">${capWord(m.shooterStance.stance)} ${bonus ? '+' : '-'}${Math.round(Math.abs(m.shooterStance.delta) * 100)}%</span>`);
    }
    if (m.targetStance.delta !== 0) {
      const bonus = m.targetStance.delta < 0;
      mods.push(`<span class="shot-mod ${bonus ? 'bonus' : 'penalty'}">Target ${escapeHtml(m.targetStance.stance)} ${bonus ? '+' : '-'}${Math.round(Math.abs(m.targetStance.delta) * 100)}%</span>`);
    }
    if (m.asteroidCover > 0) mods.push(`<span class="shot-mod penalty">Asteroids -${Math.round(m.asteroidCover * 100)}%</span>`);
    if (m.ionRing > 0) mods.push(`<span class="shot-mod penalty">Ion storm -${Math.round(m.ionRing * 100)}%</span>`);
    if (m.compositeMove > 0) mods.push(`<span class="shot-mod penalty">Moved -${Math.round(m.compositeMove * 100)}%</span>`);
    const dmg = preview.damage;
    const dmgText = dmg
      ? `${dmg.min}–${dmg.max} dmg${dmg.nonLethal ? ' (ion)' : dmg.surgical ? ' (surgical)' : ''}${dmg.splashRadius ? ` · splash ${dmg.splashRadius}u` : ''}`
      : '';
    const arcText = preview.struckArc
      ? `Struck arc: ${capWord(preview.struckArc)}${preview.struckArcShields != null ? ` · ${preview.struckArcShields}/${preview.struckArcCapacity} shields` : ' · scan to inspect arc shields'}`
      : '';
    const ballisticNote = preview.ballistic ? 'Ballistic flight — target motion can evade.' : '';
    return `<div class="shot-factors-head"><span class="shot-factors-hit">Hit chance: ${hitPct}%</span>${dmgText ? `<span class="shot-factors-dmg">${escapeHtml(dmgText)}</span>` : ''}</div>`
      + `<div class="shot-factors-mods">${mods.join('')}</div>`
      + (arcText || ballisticNote ? `<p class="shot-factors-arc">${escapeHtml([arcText, ballisticNote].filter(Boolean).join(' · '))}</p>` : '');
  };

  // Transport needs a crew count even when the ship menu has already named the
  // hull, so the prompt opens with the clicked ship preselected. In a precision
  // war phaser fire goes through the prompt even with a named target, because
  // the power dial and the called system ride along with the shot.
  const precisionPrompt = action.type === 'phasers' && game.precision && action.power === undefined;
  if (targetActions.has(action.type)
    && (!action.targetId || precisionPrompt || (action.type === 'transport' && action.amount === undefined))) {
    const actor = getShip(game, game.playerShipId);
    const pool = eligibleTargets(game, action.type);
    if (action.type === 'tractor') pool.push(...game.ships.filter((ship) => ship.id !== actor?.id && ship.status === 'active' && ship.faction === actor?.faction && ship.encounter?.type === 'distress'));
    const candidates = pool.filter((ship) => targetGeometryKnown(game, ship));
    const preferredId = defaultTargetFor(game, action.type);
    const formatTargetOption = (ship) => {
      const parts = [factionText(ship.faction)];
      if (actor && targetGeometryKnown(game, ship)) parts.push(`${distance(actor, ship).toFixed(1)}u`);
      parts.push(`Shd ${ship.shields}`);
      return `${ship.name} — ${parts.join(' · ')}`;
    };
    const details = await promptForTarget(
      action.type === 'transport' ? 'Transporter target' : `${capWord(action.type)} target`,
      candidates,
      {
        amount: action.type === 'transport',
        transfer: action.type === 'transport',
        defaultId: action.targetId ?? (candidates.some((ship) => ship.id === preferredId) ? preferredId : candidates[0]?.id),
        formatOption: formatTargetOption,
        availability: (details) => {
          const win = currentWindow();
          if (win && !replaySession) {
            mapPreview.clearHover();
            mapPreview.showRange(game, action.type, win);
            if (PREVIEW_WEAPONS.includes(action.type) && details.targetId) {
              mapPreview.showAim(game, details.targetId, action.type, win, { power: details.power, focus: details.focus });
            }
            hoverPreviewMode = 'aim';
          }
          return targetExplanation(game, { ...action, ...details }, view);
        },
        canQueue: (details, result) => Boolean(
          game.realtime
          && action.type !== 'scan'
          && !view.battlePaused
          && !playbackLocked()
          && !isSpectator(game)
          && (result.reasonCode === 'cooldown' || view.paused)
          && actionAvailability(game, { type: 'queue-action', queued: { ...action, ...details } }).available,
        ),
        ...(PREVIEW_WEAPONS.includes(action.type) ? { shotPreview: (details) => shotFactorsHtml(action.type, details) } : {}),
        ...(precisionPrompt ? {
          precision: {
            systemsForTarget: (targetId) => {
              const target = getShip(game, targetId);
              const called = target ? calledSystemTargets(game, targetId, { targetKnown: targetGeometryKnown(game, target) }) : [];
              if (called.length) {
                return called.map((entry) => ({
                  value: entry.name,
                  label: entry.units != null ? `${entry.name} (${entry.disabled ? 'out' : `${entry.units}/${entry.installed}`})` : entry.name,
                }));
              }
              const union = [...new Set(candidates.flatMap((ship) => Object.keys(ship.systems ?? {})))];
              return union.length ? union : Object.keys(actor?.systems ?? {});
            },
            systems: [...new Set(candidates.flatMap((ship) => Object.keys(ship.systems ?? {})))],
            power: precisionSettings.power,
            focus: precisionSettings.focus,
            nominal: WEAPONS.phasers.base + WEAPONS.phasers.perUnit * systemUnits(actor, 'phasers'),
          },
        } : {}),
      },
    );
    clearHoverPreview();
    if (details) {
      const { queueFollowUp, ...rest } = details;
      if (precisionPrompt) precisionSettings = { power: rest.power, focus: rest.focus ?? null };
      if (queueFollowUp) dispatch({ type: 'queue-action', queued: { ...action, ...rest } });
      else dispatch({ ...action, ...rest });
    }
    return;
  }

  if (action.type === 'move' && action.dx === undefined) {
    const pending = promptForCoordinates('Engine maneuver', ['Δ X', 'Δ Y'], {
      clear: true,
      ...(maintainedTowPair(game) ? { preview: (dx, dy) => maintainedMovePreview(game, dx, dy) } : {}),
    });
    if (!operationSession && !practiceSession) {
      walkthrough = advanceWalkthrough(walkthrough, { type: 'inspect', shipId: game.playerShipId, paused: view.paused }, game);
      renderWalkthrough();
  syncOnboardingBanner();
    }
    const values = await pending;
    if (values) dispatch({ type: 'move', dx: values[0], dy: values[1] });
    return;
  }

  // Hold Relay picks a relay node when multiple nodes exist in the sector.
  if (action.type === 'orders' && action.order?.type === 'relay' && !action.order?.relayId && !action.relayId) {
    const relays = (game.terrain ?? []).filter((feature) => feature.type === 'relay');
    if (relays.length > 1) {
      const ship = getShip(game, action.shipId);
      const sorted = [...relays].sort((a, b) => (
        ((game.held?.[a.id] === ship?.faction ? 1 : 0) - (game.held?.[b.id] === ship?.faction ? 1 : 0))
        || (ship ? distance(ship, a) - distance(ship, b) : 0)
        || a.id.localeCompare(b.id)
      ));
      const details = await promptForTarget(
        'Hold relay node',
        sorted,
        {
          defaultId: sorted[0].id,
          formatOption: (relay) => {
            const holder = game.held?.[relay.id];
            const distNote = ship ? ` · ${distance(ship, relay).toFixed(0)}u` : '';
            return `${relay.id} (${relay.x}, ${relay.y})${distNote} — ${holder ? `held by ${holder}` : 'uncontested'}`;
          },
        },
      );
      if (details) dispatch({ ...action, order: { type: 'relay', relayId: details.targetId } });
      return;
    }
    if (relays.length === 1) {
      dispatch({ ...action, order: { type: 'relay', relayId: relays[0].id } });
      return;
    }
  }

  // Rally prompts for sector coordinates within 0..gridSize.
  if (action.type === 'orders' && action.order?.type === 'rally' && !Number.isFinite(Number(action.order?.x))) {
    const grid = field();
    const ship = getShip(game, action.shipId);
    const values = await promptForCoordinates('Rally waypoint', ['X', 'Y'], {
      clear: true,
      preview: (x, y) => {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return `Enter sector coordinates between 0 and ${grid}.`;
        if (x < 0 || x > grid || y < 0 || y > grid) return `Coordinates must be within 0–${grid}.`;
        const dist = ship ? ` (${distance(ship, { x, y }).toFixed(1)}u from ${ship.name})` : '';
        return `Rally ${ship?.name ?? 'ship'} to (${Math.round(x)}, ${Math.round(y)})${dist}.`;
      },
    });
    if (values) dispatch({ ...action, order: { type: 'rally', x: values[0], y: values[1] } });
    return;
  }

  // Escort, screen, and intercept need a second ship named alongside them.
  if (action.type === 'orders' && TARGETED_ORDERS.includes(action.order?.type) && !action.targetId) {
    const kind = action.order.type;
    const candidates = orderTargets(game, action.shipId, kind);
    if (candidates.length === 0) {
      view = { ...view, entries: ['No active ship can be named for that order.'] };
      refresh();
      return;
    }
    const details = await promptForTarget(
      `${kind[0].toUpperCase()}${kind.slice(1)} target`,
      candidates,
      { defaultId: candidates[0].id },
    );
    if (details) dispatch({ ...action, targetId: details.targetId });
    return;
  }

  if (CONFIRMATIONS.has(action.type) && !action.confirmed) {
    if (game.phase !== 'player' || game.outcome || isSpectator(game)) return;
    const [title, message] = CONFIRMATIONS.get(action.type)(getShip(game, game.playerShipId));
    if (await promptForConfirmation(title, message)) dispatch({ ...action, confirmed: true });
    return;
  }

  if (action.type === 'autopilot' && !game.realtime && !maintainedTowPair(game)) {
    const auto = resolveAutopilotTurn(game);
    collectRecords(auto.records);
    game = { ...auto.game, log: appendLog(game.log, auto.messages) };
    view = { ...view, contextShipId: null, entries: [] };
    showEvents(auto.events);
    await presentTerminalEvents(auto.events);
    await runComputer();
    refresh();
    return;
  }

  // Real-time movement (Phase 8, round 30): snapshot where every hull stands
  // BEFORE this stardate's turn-spending burn resolves — the sub-tick trajectory
  // `resolveComputerTurns` builds at the boundary starts here. Stamped at the
  // dispatch entry (not inside `applyPlayerAction`) so a refused command keeps
  // returning the identical game object and reads as the no-op it is. Free
  // commands re-find the snapshot already present; nothing moves between
  // boundaries except a resolution, which clears it.
  if (game.realtime && !game.preTurn) game = { ...game, preTurn: positionsOf(game) };
  const outcome = applyPlayerAction(game, action);
  collectRecords(outcome.records);
  const acted = outcome.game !== game;
  // Slice S1: recorded against the PRE-action game, which is the state the command
  // was issued against and therefore the turn or tick it belongs to. Only accepted
  // commands are logged — `acted` is exactly the rules' own signal that state moved,
  // and a refusal re-applied during a replay would simply be refused again.
  if (acted) actionLog = recordAction(actionLog, game, action);
  game = acted
    ? { ...outcome.game, log: appendLog(outcome.game.log ?? game.log, outcome.messages) }
    : game;
  view = {
    ...view,
    entries: acted || outcome.report ? [] : outcome.messages,
    ...(outcome.report ? { report: outcome.report } : {}),
    // Free bridge actions issued from the ship menu or console leave an open
    // ship menu in place so another order can follow; turn-spending actions close it.
    ...(['orders', 'refit', 'stance', 'facing', 'arcFocus', 'drone-mode', 'fleet-signal', 'sensor-ping', 'power'].includes(action.type) ? {} : { contextShipId: null }),
  };
  if (outcome.report || game.outcome) showPanel('report');
  if (game.sound) {
    const win = currentWindow();
    if (!acted && !outcome.report) {
      playEvent('denied', true);
    } else if (acted && !['phasers', 'photons', 'ion', 'spread'].includes(action.type)) {
      const cueByAction = {
        tractor: 'tractor',
        'tow-start': 'tractor',
        launch: 'drone',
        'drone-mode': 'drone',
        facing: 'helm',
        stance: 'stance',
        power: 'reactor',
        scan: 'sensor',
        'sensor-ping': 'sensor',
      };
      const cue = cueByAction[action.type];
      if (cue) {
        const subject = getShip(game, action.targetId ?? action.shipId ?? game.playerShipId);
        playEvent(cue, true, { point: subject, win });
      } else {
        playEffect('command', true);
      }
    } else if (!acted && outcome.report) {
      playEvent(action.type === 'scan' ? 'sensor' : 'command', true);
    }
  }
  // A command can reposition a hull outright (hyperspace) and the refresh that
  // follows draws true state — drop the interpolation baseline so the frame
  // loop never drags glyphs back toward a pre-command snapshot.
  if (game.realtime) {
    prevPositions = null;
    prevOrdnance = null;
  }
  showEvents(outcome.events);
  await presentTerminalEvents(outcome.events);
  await runComputer();
  refresh();
  if (isSpectator(game)) spectate();
};

document.title = 'Argonaut Web';
document.querySelector('#app-title').textContent = 'Argonaut Web';
bindInput(document.querySelector('#game-root'), dispatch, currentWindow);

/**
 * Camera controls for a Reimagined war, whose field is wider than the screen. The
 * wheel zooms toward the cursor, the arrow keys pan, dragging the minimap re-centers,
 * and the buttons zoom or snap back onto the command ship. None of these are game
 * commands, so they live here rather than in the command input layer; each is inert
 * unless the war is Reimagined, and clicking the chrome never becomes a maneuver.
 */
const applyCameraTransform = () => {
  if (!game || replaySession) { redraw(); return; }
  const mapField = document.querySelector('#map-field');
  if (!mapField?.childElementCount) { redraw(); return; }
  syncCamera();
  const win = currentWindow();
  const grid = field();
  if (mapField.style) {
    mapField.style.transform = fieldTransform(win);
    mapField.style.setProperty('--invzoom', String(1 / (win.zoom || 1)));
  }
  updateEffectsCamera(mapEl, win);
  updateBackdrop(win);
  mapPreview.updateCamera(win);
  syncWaypointPreview(win);
  const viewport = document.querySelector('#minimap .mini-view');
  if (viewport) {
    const frac = (value) => (value / grid) * 100;
    const frame = minimapWindow(win);
    viewport.style.setProperty('--vx', frac(frame.x));
    viewport.style.setProperty('--vy', frac(frame.y));
    viewport.style.setProperty('--vw', frac(frame.width));
    viewport.style.setProperty('--vh', frac(frame.height));
  }
  const scale = document.querySelector('#distance-scale');
  if (scale && !scale.hidden) {
    const bar = distanceScale(win);
    scale.textContent = `${bar.units} units`;
    scale.style?.setProperty('width', `${bar.percent}%`);
  }
  // Lazily mount culled terrain art as features pan into the camera window.
  if (game.reimagined && terrainArt !== 'simple' && game.terrain?.length) {
    const byId = new Map(game.terrain.map((feature, index) => [String(feature.id ?? index), feature]));
    mapField.querySelectorAll('.terrain[data-terrain-id]').forEach((node) => {
      if (node.querySelector('.terrain-material')) return;
      const feature = byId.get(node.dataset.terrainId);
      if (!feature) return;
      const material = terrainMaterial(feature, win, true);
      if (material) node.insertAdjacentHTML('afterbegin', material);
    });
  }
  const rect = getMapRect();
  const shipById = new Map(game.ships.map((ship) => [ship.id, ship]));
  const entries = [];
  mapField.querySelectorAll('.ship[data-ship-id], .wreck[data-ship-id]').forEach((el) => {
    const ship = shipById.get(el.dataset.shipId);
    if (ship) entries.push({ el, id: ship.id, x: ship.x, y: ship.y });
  });
  if (entries.length) {
    const offsets = fanOutOffsets(entries, markerFanOptions(document.body.classList.contains('classic') ? 'letters' : shipArtPref));
    paintContactDensity(entries, win, rect, { mode: game.reimagined ? contactMode : 'full', offsets, preserveIds: game.playerShipId ? new Set([game.playerShipId]) : null });
  }
  drawPracticeZone();
  drawOperationBriefing();
  repositionMapOverlays(game, view, win);
  updateShipAudio();
};

const setCamera = (camera) => {
  if (replaySession) {
    const rg = replaySession.cursor.game;
    if (!rg?.reimagined) return;
    const grid = rg.gridSize ?? GRID_SIZE;
    const rect = getMapRect();
    replaySession = {
      ...replaySession,
      camera: clampCamera({ ...camera, aspect: rect.width && rect.height ? rect.width / rect.height : undefined }, grid),
    };
    drawReplay();
    return;
  }
  view = { ...view, camera };
  applyCameraTransform();
};
const zoomBy = (factor) => {
  const active = activeMapGame();
  if (active?.reimagined) setCamera(zoomAt(activeCamera(), activeGrid(), 0.5, 0.5, factor));
};
const recenter = () => {
  const active = activeMapGame();
  if (active?.reimagined) setCamera(centerOn(activeCamera(), activeGrid(), getShip(active, active.playerShipId)));
};

const terrainTooltipText = (activeGame, point) => {
  if (!activeGame?.reimagined || !activeGame.terrain?.length) return null;
  let match = null;
  for (const feature of activeGame.terrain) {
    const radius = effectiveFeatureRadius(activeGame, feature);
    const dist = Math.hypot(point.x - feature.x, point.y - feature.y);
    if (dist <= radius && (!match || radius < match.radius)) {
      match = { feature, dist, radius };
    }
  }
  if (!match) return null;
  const { feature, dist } = match;
  if (feature.type === 'ion-storm') {
    const inCore = dist <= feature.radius * TERRAIN.ionStormCore;
    const surge = activeGame.volatileSpace && activeGame.solarFlare?.active ? ` · Solar Flare +${activeGame.solarFlare.stormExpand ?? 4}u` : '';
    return inCore
      ? `Ion Storm Core — jams weapons & radio, degrades shields${surge}`
      : `Ion Storm — jams radio & degrades shields (+15% miss)${surge}`;
  }
  if (feature.type === 'asteroids') return `Asteroids — +${Math.round(TERRAIN.asteroidCoverMiss * 100)}% miss across cover, collision hazard`;
  if (feature.type === 'nebula') return `Nebula — conceals hulls beyond ${TERRAIN.nebulaRevealRange}u`;
  if (feature.type === 'relay') {
    const holder = activeGame.held?.[feature.id] ?? null;
    return `Relay Node — +${TERRAIN.relayPowerBonus} reactor power when held${holder ? ` (held by ${holder})` : ' (unclaimed)'}`;
  }
  return null;
};

const hideTerrainTooltip = () => {
  const tip = document.querySelector('#terrain-tooltip');
  if (tip && !tip.hidden) tip.hidden = true;
};

let mapPan = null;
const startMapPan = (event) => {
  const activeGame = replaySession ? replaySession.cursor.game : game;
  if (!activeGame?.reimagined) return;
  if (event.target.closest?.('#minimap, #camera-controls, #ship-menu, #map-legend, #focus-pill')) return;
  const wantsPan = event.button === 2 || event.button === 1 || (event.button === 0 && spacePanHeld);
  if (!wantsPan) return;
  const activeCam = replaySession ? (replaySession.camera ?? makeCamera(activeGame.gridSize ?? GRID_SIZE)) : view.camera;
  if (!activeCam) return;
  event.preventDefault();
  mapPan = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    startCam: { ...activeCam },
    moved: false,
  };
  mapEl.setPointerCapture?.(event.pointerId);
};

mapEl.addEventListener('pointerdown', startMapPan);
mapEl.addEventListener('contextmenu', (event) => {
  const activeGame = replaySession ? replaySession.cursor.game : game;
  if (activeGame?.reimagined) event.preventDefault();
});

mapEl.addEventListener('pointermove', (event) => {
  const activeGame = replaySession ? replaySession.cursor.game : game;
  const rect = getMapRect();
  const win = currentWindow();
  if (mapPan && event.pointerId === mapPan.pointerId && activeGame?.reimagined && win && rect.width && rect.height) {
    const dx = event.clientX - mapPan.startX;
    const dy = event.clientY - mapPan.startY;
    if (!mapPan.moved && Math.hypot(dx, dy) >= 4) {
      mapPan.moved = true;
      if (spacePanHeld) spacePanUsed = true;
      mapEl.classList.add('panning');
      hideTerrainTooltip();
      clearHoverPreview();
    }
    if (mapPan.moved) {
      const grid = activeGame.gridSize ?? GRID_SIZE;
      const worldDx = (dx / rect.width) * win.width;
      const worldDy = (dy / rect.height) * win.height;
      setCamera(clampCamera({
        ...mapPan.startCam,
        cx: mapPan.startCam.cx - worldDx,
        cy: mapPan.startCam.cy - worldDy,
        follow: false,
      }, grid));
      return;
    }
  }
  if (activeGame && win && rect.width && rect.height) {
    const pt = worldFromViewport((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height, win);
    if (!replaySession && maintainedTowPair(activeGame)) {
      const preview = document.querySelector('#tow-move-preview');
      if (preview) {
        const move = maneuverTo(activeGame, pt.x, pt.y);
        if (move) preview.textContent = maintainedMovePreview(activeGame, move.dx, move.dy);
      }
    }
    const overChrome = Boolean(event.target.closest?.('#ship-menu, #minimap, #camera-controls, #map-legend, #focus-pill, #sensor-card'));
    const menuOpen = Boolean(document.querySelector('#ship-menu[open]'));
    const dialogOpen = Boolean(document.querySelector('dialog[open]'));
    if (!replaySession && !activeGame.outcome && !isSpectator(activeGame) && !playbackLocked() && !view.battlePaused && !help.active && !menuOpen && !dialogOpen && !overChrome) {
      const shipBtn = event.target.closest?.('.ship[data-ship-id]');
      if (shipBtn) {
        const hoveredShip = getShip(activeGame, shipBtn.dataset.shipId);
        const actor = getShip(activeGame, activeGame.playerShipId);
        if (hoveredShip && actor && hoveredShip.id !== actor.id && hoveredShip.faction !== actor.faction && hoveredShip.status !== 'destroyed') {
          const weapon = defaultAimWeapon(activeGame, hoveredShip.id);
          if (weapon) {
            if (hoverPreviewMode !== 'aim') mapPreview.clearHover();
            hoverPreviewMode = 'aim';
            mapPreview.showAim(activeGame, hoveredShip.id, weapon, win, activeGame.precision && weapon === 'phasers' ? precisionSettings : {});
          } else {
            clearHoverPreview();
          }
        } else {
          clearHoverPreview();
        }
      } else if (event.target.closest?.('.wreck[data-ship-id]')) {
        clearHoverPreview();
      } else {
        const grid = activeGame.gridSize ?? GRID_SIZE;
        if (pt.x >= 0 && pt.y >= 0 && pt.x <= grid && pt.y <= grid) {
          if (hoverPreviewMode !== 'move') mapPreview.clearHover();
          hoverPreviewMode = 'move';
          mapPreview.showMove(activeGame, pt, win);
        } else {
          clearHoverPreview();
        }
      }
    } else if (!menuOpen && !dialogOpen) {
      clearHoverPreview();
    }
    const tip = document.querySelector('#terrain-tooltip');
    if (tip) {
      const blocked = Boolean(
        !activeGame.reimagined
        || mapEl.classList.contains('panning')
        || menuOpen
        || overChrome
        || event.target.closest?.('.ship, .wreck'),
      );
      if (blocked) {
        hideTerrainTooltip();
      } else {
        const text = terrainTooltipText(activeGame, pt);
        if (text) {
          if (tip.textContent !== text) tip.textContent = text;
          tip.hidden = false;
          const x = event.clientX - rect.left + 12;
          const y = event.clientY - rect.top + 14;
          const maxLeft = Math.max(4, rect.width - tip.offsetWidth - 6);
          const maxTop = Math.max(4, rect.height - tip.offsetHeight - 6);
          tip.style.left = `${Math.max(4, Math.min(x, maxLeft))}px`;
          tip.style.top = `${Math.max(4, Math.min(y, maxTop))}px`;
        } else {
          hideTerrainTooltip();
        }
      }
    }
  }
});
const endMapPan = (event) => {
  if (!mapPan || event.pointerId !== mapPan.pointerId) return;
  const wasMoved = mapPan.moved;
  mapPan = null;
  mapEl.classList.remove('panning');
  if (wasMoved) {
    mapEl.dataset.suppressClick = '1';
    setTimeout(() => { delete mapEl.dataset.suppressClick; }, 60);
  }
};
mapEl.addEventListener('pointerup', endMapPan);
mapEl.addEventListener('pointercancel', endMapPan);
mapEl.addEventListener('pointerleave', () => {
  hideTerrainTooltip();
  if (!document.querySelector('dialog[open]')) clearHoverPreview();
});

const previewCommandControl = (node) => {
  if (!game || replaySession || game.outcome || isSpectator(game) || playbackLocked() || view.battlePaused || help.active || document.querySelector('dialog[open]')) {
    clearHoverPreview();
    return;
  }
  const win = currentWindow();
  if (!win) return;
  const shipCmdBtn = node?.closest?.('[data-ship-command]');
  if (shipCmdBtn) {
    const cmd = shipCmdBtn.dataset.shipCommand === 'tractor-direct' ? 'tractor' : shipCmdBtn.dataset.shipCommand;
    const targetId = shipCmdBtn.dataset.shipTarget;
    mapPreview.clearHover();
    const ring = mapPreview.showRange(game, cmd, win);
    const aim = PREVIEW_WEAPONS.includes(cmd) && targetId
      ? mapPreview.showAim(game, targetId, cmd, win, game.precision && cmd === 'phasers' ? precisionSettings : {})
      : null;
    hoverPreviewMode = aim ? 'aim' : ring ? 'range' : null;
    return;
  }
  const cmdBtn = node?.closest?.('[data-command], [data-cmd], [data-weapon]');
  if (cmdBtn) {
    const cmd = cmdBtn.dataset.command || cmdBtn.dataset.cmd || cmdBtn.dataset.weapon;
    mapPreview.clearHover();
    const ring = mapPreview.showRange(game, cmd, win);
    hoverPreviewMode = ring ? 'range' : null;
    return;
  }
  clearHoverPreview();
};

for (const selector of ['#console', '#ship-menu']) {
  const container = document.querySelector(selector);
  if (!container) continue;
  container.addEventListener('pointerover', (event) => previewCommandControl(event.target));
  container.addEventListener('focusin', (event) => previewCommandControl(event.target));
  container.addEventListener('pointerleave', () => {
    if (!document.querySelector('dialog[open]')) clearHoverPreview();
  });
  container.addEventListener('focusout', (event) => {
    if (!document.querySelector('dialog[open]') && !container.contains(event.relatedTarget)) clearHoverPreview();
  });
}

if (fleetDrawerBody) {
  bindFleetDrawer(fleetDrawerBody, {
    onFocusShip: (shipId) => {
      const ship = game ? getShip(game, shipId) : null;
      if (!ship || ship.status === 'destroyed') return;
      focusContactOnMap(ship, { openMenu: true });
    },
    onOrder: (shipId, order) => {
      dispatch({
        type: 'orders',
        shipId,
        order: { type: order.type },
        ...(order.targetId ? { targetId: order.targetId } : {}),
      });
    },
    onStance: (shipId, stance) => {
      dispatch({ type: 'stance', shipId, stance });
    },
    onSignal: (signal) => {
      dispatch({ type: 'fleet-signal', signal });
    },
    onMacro: (macroId) => {
      executeFleetMacro(macroId);
    },
  });
}
mapEl.addEventListener('wheel', (event) => {
  const active = activeMapGame();
  if (!active?.reimagined) return;
  event.preventDefault();
  const rect = mapEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const vx = (event.clientX - rect.left) / rect.width;
  const vy = (event.clientY - rect.top) / rect.height;
  setCamera(zoomAt(activeCamera(), activeGrid(), vx, vy, event.deltaY < 0 ? 1.2 : 1 / 1.2));
}, { passive: false });

let lastCycledContactId = null;
const focusContactOnMap = (ship, { openMenu = false } = {}) => {
  if (!ship) return;
  lastCycledContactId = ship.id;
  if (game?.reimagined) {
    setCamera(clampCamera({ ...view.camera, cx: ship.x, cy: ship.y, follow: ship.id === game.playerShipId }, field()));
  }
  if (openMenu) {
    view = { ...view, contextShipId: ship.id, contextFromPicker: false, shipMenuTab: null, hoverShipId: null };
    refresh();
    return;
  }
  const btn = document.querySelector(`.ship[data-ship-id="${CSS.escape(ship.id)}"]`);
  btn?.focus?.({ preventScroll: true });
};

document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (sectorMode() || document.querySelector('dialog[open]')) return;
  if (event.target.matches?.('input,select,textarea')) return;
  const activeGame = replaySession ? replaySession.cursor.game : game;
  if (activeGame?.reimagined) {
    const steps = { ArrowLeft: [-0.25, 0], ArrowRight: [0.25, 0], ArrowUp: [0, -0.25], ArrowDown: [0, 0.25] };
    const step = steps[event.key];
    if (step) {
      event.preventDefault();
      const activeCam = replaySession ? (replaySession.camera ?? makeCamera(activeGame.gridSize ?? GRID_SIZE)) : view.camera;
      setCamera(panBy(activeCam, activeGame.gridSize ?? GRID_SIZE, step[0], step[1]));
      return;
    }
  }
  if (!game || replaySession) return;
  const actor = getShip(game, game.playerShipId);
  if (!actor) return;
  if (event.key === 'h' || event.key === 'H') {
    event.preventDefault();
    if (view.contextShipId) {
      view = { ...view, contextShipId: null, shipMenuTab: null };
      refresh();
    }
    focusContactOnMap(actor);
    return;
  }
  if (event.key === 'e' || event.key === 'E') {
    event.preventDefault();
    const threats = game.ships
      .filter((ship) => ship.status === 'active' && ship.faction !== actor.faction && ship.faction !== 'Neutral' && targetGeometryKnown(game, ship))
      .sort((a, b) => distance(actor, a) - distance(actor, b) || a.id.localeCompare(b.id));
    if (threats.length) focusContactOnMap(threats[0], { openMenu: Boolean(view.contextShipId) });
    return;
  }
  if (event.key === 'n' || event.key === 'N') {
    event.preventDefault();
    const visible = game.ships
      .filter((ship) => ship.status !== 'destroyed' && ship.id !== actor.id && targetGeometryKnown(game, ship))
      .sort((a, b) => distance(actor, a) - distance(actor, b) || a.id.localeCompare(b.id));
    if (!visible.length) return;
    const currentId = view.contextShipId ?? document.activeElement?.closest?.('.ship[data-ship-id]')?.dataset.shipId ?? lastCycledContactId;
    const idx = visible.findIndex((ship) => ship.id === currentId);
    const delta = event.shiftKey ? -1 : 1;
    const next = idx < 0
      ? visible[delta > 0 ? 0 : visible.length - 1]
      : visible[(idx + delta + visible.length) % visible.length];
    focusContactOnMap(next, { openMenu: Boolean(view.contextShipId) });
  }
});

const minimap = document.querySelector('#minimap');
let minimapDragging = false;
const minimapCenter = (event) => {
  const rect = minimap.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const grid = activeGrid();
  const cam = activeCamera();
  if (!cam) return;
  setCamera(clampCamera({
    ...cam,
    cx: ((event.clientX - rect.left) / rect.width) * grid,
    cy: ((event.clientY - rect.top) / rect.height) * grid,
    follow: false,
  }, grid));
};
minimap.addEventListener('pointerdown', (event) => {
  if (!activeMapGame()?.reimagined) return;
  minimapDragging = true;
  minimap.setPointerCapture?.(event.pointerId);
  minimapCenter(event);
});
minimap.addEventListener('pointermove', (event) => { if (minimapDragging) minimapCenter(event); });
minimap.addEventListener('pointerup', () => { minimapDragging = false; });
minimap.addEventListener('pointercancel', () => { minimapDragging = false; });

document.querySelector('#zoom-in').addEventListener('click', () => zoomBy(1.25));
document.querySelector('#zoom-out').addEventListener('click', () => zoomBy(1 / 1.25));
document.querySelector('#camera-center').addEventListener('click', () => recenter());

/** The ruleset owns every expansion option, including hidden form values. */
const isReimaginedSelected = () => document.querySelector('#ruleset').value === 'reimagined';
const syncModeCards = () => {
  const reimagined = isReimaginedSelected();
  const activeMode = !reimagined
    ? 'classic'
    : document.querySelector('#campaign').checked
      ? 'sector-campaign'
      : document.querySelector('#realtime').checked
        ? 'reimagined-realtime'
        : 'reimagined-skirmish';
  document.querySelectorAll('[data-mode-card]').forEach((card) => {
    card.setAttribute('aria-pressed', String(card.dataset.modeCard === activeMode));
  });
};
const syncRulesetAvailability = () => {
  const reimagined = isReimaginedSelected();
  const options = document.querySelector('#reimagined-options');
  options.hidden = !reimagined;
  options.disabled = !reimagined;
  const volatileInput = document.querySelector('#volatile-space');
  const campaignRealtimeInput = document.querySelector('#campaign-realtime');
  if (!reimagined) {
    document.querySelector('#campaign').checked = false;
    document.querySelector('#realtime').checked = false;
    document.querySelector('#scenario').value = 'annihilation';
    if (volatileInput) volatileInput.checked = false;
    if (campaignRealtimeInput) campaignRealtimeInput.checked = false;
  }
  const campaignChecked = reimagined && document.querySelector('#campaign').checked;
  const regionalInput = document.querySelector('#regional');
  const precisionInput = document.querySelector('#precision');
  if (regionalInput) regionalInput.disabled = campaignChecked;
  if (precisionInput) precisionInput.disabled = campaignChecked;
  const volatileRow = document.querySelector('#volatile-space-row');
  if (volatileRow) volatileRow.hidden = !reimagined || campaignChecked;
  if (volatileInput) {
    volatileInput.disabled = !reimagined || campaignChecked;
    if (!reimagined || campaignChecked) volatileInput.checked = false;
  }
  const campaignRealtimeRow = document.querySelector('#campaign-realtime-row');
  if (campaignRealtimeRow) campaignRealtimeRow.hidden = !campaignChecked;
  if (campaignRealtimeInput) {
    campaignRealtimeInput.disabled = !campaignChecked;
    if (!campaignChecked) campaignRealtimeInput.checked = false;
  }
  const campaignNote = document.querySelector('#campaign-options-note');
  if (campaignNote) campaignNote.hidden = !campaignChecked;
  syncLoadoutAvailability();
  syncModeCards();
};

/**
 * The fleet loadout draft (rounds 19 + 19b, Reimagined): which alliances fight,
 * whether Xanadu spawns, the per-alliance budgets, and the Federation
 * composition the panel edits. Enemy alliances draw their seeded fleets within
 * their budgets at war creation — only what is yours is shapeable here. Every
 * nudge runs through `normalizeFleetSpec`, the same gate `createGame` uses, so
 * the panel cannot produce a spec the rules would not.
 */
const freshLoadoutDraft = () => {
  const base = defaultLoadout();
  return { budgets: base.budgets, fleet: base.fleets.Federation, factions: base.factions, xanadu: base.xanadu };
};

let loadoutDraft = freshLoadoutDraft();

const LOADOUT_FACTIONS = ['Federation', 'Axis', 'Bloc', 'Cabal'];
const LOADOUT_CLASS_LABELS = { cruiser: 'Cruiser', scout: 'Scout', interceptor: 'Interceptor', artillery: 'Artillery', carrier: 'Carrier' };
const LOADOUT_CLASS_ROLES = {
  'battle-cruiser': 'Flagship',
  cruiser: 'Line warship',
  scout: 'Fast recon',
  interceptor: 'Glass raider',
  artillery: 'Long-range fire',
  carrier: 'Drones & boarding',
};

const loadoutClassBadgeHtml = (kind) => {
  const tpl = SHIP_TEMPLATES[kind];
  if (!tpl) return '';
  const role = LOADOUT_CLASS_ROLES[kind] ?? tpl.className;
  const chips = kind === 'carrier'
    ? [`Shd ${tpl.shields}`, `Crew ${tpl.crew}`, `Trp ${tpl.systems.transporter}`]
    : [`Shd ${tpl.shields}`, `Eng ${tpl.systems.engines}`, `Phs ${tpl.systems.phasers}`];
  return `<span class="stat-chip">${escapeHtml(role)}</span>${chips.map((chip) => ` <span class="stat-sep" aria-hidden="true">·</span> <span class="stat-chip">${escapeHtml(chip)}</span>`).join('')}`;
};

const setStepperDisabled = (button, disabled, fallbackButton) => {
  if (!button) return;
  const hadFocus = document.activeElement === button;
  button.disabled = disabled;
  if (hadFocus && disabled && fallbackButton && !fallbackButton.disabled) {
    fallbackButton.focus({ preventScroll: true });
  }
};

const renderLoadoutPanel = () => {
  const budgetsRoot = document.querySelector('#loadout-budgets');
  const fleetRoot = document.querySelector('#loadout-fleet');
  const summary = document.querySelector('#loadout-summary');
  if (!budgetsRoot || !fleetRoot || !summary) return;
  // Reconcile budget rows in-place so keyboard focus never drops off -/+ steppers.
  const activeFactions = LOADOUT_FACTIONS.filter((faction) => loadoutDraft.factions.includes(faction));
  const existingBudgetRows = new Map([...budgetsRoot.querySelectorAll('[data-budget-row]')].map((row) => [row.dataset.budgetRow, row]));
  const keptFactions = new Set(activeFactions);
  for (const [faction, row] of existingBudgetRows) {
    if (!keptFactions.has(faction)) row.remove();
  }
  activeFactions.forEach((faction, index) => {
    const budget = loadoutDraft.budgets[faction] ?? LOADOUT.budget;
    let row = existingBudgetRows.get(faction);
    if (!row) {
      const trait = FACTION_TRAITS[faction];
      const traitHtml = trait
        ? `<span class="loadout-trait" title="${escapeHtml(trait.summary)}"><span class="trait-pill ${escapeHtml(faction)}">${escapeHtml(trait.name)}</span></span>`
        : '';
      const tpl = document.createElement('template');
      tpl.innerHTML = `<div class="loadout-row" data-budget-row="${faction}"><span class="loadout-label ${faction}">${faction} budget${traitHtml}</span>`
        + `<button type="button" class="secondary tiny" data-budget-faction="${faction}" data-budget-delta="-1" aria-label="Lower ${faction} budget">&minus;</button>`
        + `<b>${budget}</b>`
        + `<button type="button" class="secondary tiny" data-budget-faction="${faction}" data-budget-delta="1" aria-label="Raise ${faction} budget">+</button></div>`;
      row = tpl.content.firstElementChild;
    }
    const downBtn = row.querySelector('[data-budget-delta="-1"]');
    const upBtn = row.querySelector('[data-budget-delta="1"]');
    const countEl = row.querySelector('b');
    if (countEl && countEl.textContent !== String(budget)) countEl.textContent = String(budget);
    setStepperDisabled(downBtn, budget <= LOADOUT.minBudget, upBtn);
    setStepperDisabled(upBtn, budget >= LOADOUT.maxBudget, downBtn);
    const targetPos = budgetsRoot.children[index];
    if (targetPos !== row) budgetsRoot.insertBefore(row, targetPos ?? null);
  });

  const budget = loadoutDraft.budgets.Federation ?? LOADOUT.budget;
  const spent = fleetCost(loadoutDraft.fleet);
  const hulls = fleetHulls(loadoutDraft.fleet);
  if (!fleetRoot.querySelector('[data-class-row="battle-cruiser"]')) {
    const flagshipRow = `<div class="loadout-row" data-class-row="battle-cruiser"><span class="loadout-label">Battle cruiser <i>flagship · ${LOADOUT.costs['battle-cruiser']} pts</i><span class="loadout-role">${loadoutClassBadgeHtml('battle-cruiser')}</span></span><b>1</b><span class="loadout-fixed">required</span></div>`;
    const rows = LOADOUT.classOrder.filter((kind) => kind !== 'battle-cruiser').map((kind) => {
      const label = LOADOUT_CLASS_LABELS[kind];
      const count = loadoutDraft.fleet[kind] ?? 0;
      const cost = LOADOUT.costs[kind];
      return `<div class="loadout-row" data-class-row="${kind}"><span class="loadout-label">${label} <i>${cost} pt${cost === 1 ? '' : 's'}</i><span class="loadout-role">${loadoutClassBadgeHtml(kind)}</span></span>`
        + `<button type="button" class="secondary tiny" data-loadout-class="${kind}" data-class-delta="-1" aria-label="Fewer ${label}s">&minus;</button>`
        + `<b>${count}</b>`
        + `<button type="button" class="secondary tiny" data-loadout-class="${kind}" data-class-delta="1" aria-label="More ${label}s">+</button></div>`;
    }).join('');
    fleetRoot.innerHTML = `<p class="menu-sub">Your Federation fleet</p>${flagshipRow}${rows}`;
  }
  for (const kind of LOADOUT.classOrder.filter((entry) => entry !== 'battle-cruiser')) {
    const row = fleetRoot.querySelector(`[data-class-row="${kind}"]`);
    if (!row) continue;
    const count = loadoutDraft.fleet[kind] ?? 0;
    const cost = LOADOUT.costs[kind];
    const full = spent + cost > budget || hulls >= LOADOUT.maxHulls;
    const downBtn = row.querySelector('[data-class-delta="-1"]');
    const upBtn = row.querySelector('[data-class-delta="1"]');
    const countEl = row.querySelector('b');
    if (countEl && countEl.textContent !== String(count)) countEl.textContent = String(count);
    setStepperDisabled(downBtn, count <= 0, upBtn);
    setStepperDisabled(upBtn, full, downBtn);
  }
  summary.textContent = `Federation spends ${spent} of ${budget} points · ${hulls} of ${LOADOUT.maxHulls} hulls`;
};

const nudgeBudget = (faction, delta) => {
  const next = Math.min(LOADOUT.maxBudget, Math.max(LOADOUT.minBudget, (loadoutDraft.budgets[faction] ?? LOADOUT.budget) + delta));
  loadoutDraft = { ...loadoutDraft, budgets: { ...loadoutDraft.budgets, [faction]: next } };
  // Lowering your own budget may trim the fleet you composed; the shared gate decides.
  if (faction === 'Federation') loadoutDraft = { ...loadoutDraft, fleet: normalizeFleetSpec(loadoutDraft.fleet, next) };
  renderLoadoutPanel();
};

const nudgeClass = (kind, delta) => {
  const count = Math.max(0, (loadoutDraft.fleet[kind] ?? 0) + delta);
  loadoutDraft = { ...loadoutDraft, fleet: normalizeFleetSpec({ ...loadoutDraft.fleet, [kind]: count }, loadoutDraft.budgets.Federation) };
  renderLoadoutPanel();
};

/**
 * Hold Xanadu needs its base: with Xanadu off in a Reimagined war the scenario
 * option is disabled and the picker falls back to annihilation. The rules force
 * the starbase back on for that scenario regardless — the panel simply does not
 * offer a dead choice.
 */
const syncXanaduScenarioGate = () => {
  const off = isReimaginedSelected() && !loadoutDraft.xanadu;
  const option = document.querySelector('#scenario option[value="defend-xanadu"]');
  if (option) option.disabled = off;
  const select = document.querySelector('#scenario');
  if (off && select.value === 'defend-xanadu') select.value = 'annihilation';
};

/** The loadout is a Reimagined option; the section shows only in that mode. */
const syncLoadoutAvailability = () => {
  document.querySelector('#loadout-section').hidden = !isReimaginedSelected();
  syncXanaduScenarioGate();
};

/** The alliances the panel has ticked, in canonical order. */
const readFactionPicks = () => LOADOUT_FACTIONS.filter((faction) => document.querySelector(`#faction-${faction}`).checked);

// Force customization (round 19b): dropping alliances re-renders the budget rows,
// and the last enemy cannot be dropped — a war needs someone to fight.
for (const faction of ['Axis', 'Bloc', 'Cabal']) {
  document.querySelector(`#faction-${faction}`).addEventListener('change', (event) => {
    const picked = readFactionPicks();
    if (!picked.some((name) => name !== 'Federation')) {
      event.target.checked = true;
      return;
    }
    // An alliance rejoining the war may not carry a budget in this draft yet.
    const budgets = { ...loadoutDraft.budgets };
    for (const name of picked) if (budgets[name] == null) budgets[name] = LOADOUT.budget;
    loadoutDraft = { ...loadoutDraft, factions: picked, budgets };
    renderLoadoutPanel();
  });
}

document.querySelector('#loadout-xanadu').addEventListener('change', (event) => {
  loadoutDraft = { ...loadoutDraft, xanadu: event.target.checked };
  syncXanaduScenarioGate();
});

// The stepper buttons and mode cards live in the setup dialog; they are
// type="button", so none of them submits the form.
document.querySelector('#new-game-dialog').addEventListener('click', (event) => {
  const modeCard = event.target.closest('[data-mode-card]');
  if (modeCard) {
    const mode = modeCard.dataset.modeCard;
    if (mode === 'operations-practice') {
      const practice = document.querySelector('#new-game-dialog .practice-entry');
      if (practice) {
        practice.open = true;
        practice.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        practice.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
      }
      return;
    }
    const ruleset = document.querySelector('#ruleset');
    const campaignEl = document.querySelector('#campaign');
    const realtimeEl = document.querySelector('#realtime');
    if (mode === 'classic') {
      ruleset.value = 'classic';
    } else if (mode === 'reimagined-skirmish') {
      ruleset.value = 'reimagined';
      campaignEl.checked = false;
      realtimeEl.checked = false;
    } else if (mode === 'reimagined-realtime') {
      ruleset.value = 'reimagined';
      campaignEl.checked = false;
      realtimeEl.checked = true;
    } else if (mode === 'sector-campaign') {
      ruleset.value = 'reimagined';
      campaignEl.checked = true;
      realtimeEl.checked = false;
    }
    syncRulesetAvailability();
    return;
  }
  const budgetButton = event.target.closest('[data-budget-delta]');
  if (budgetButton) {
    nudgeBudget(budgetButton.dataset.budgetFaction, Number(budgetButton.dataset.budgetDelta));
    return;
  }
  const classButton = event.target.closest('[data-class-delta]');
  if (classButton) nudgeClass(classButton.dataset.loadoutClass, Number(classButton.dataset.classDelta));
});

document.querySelector('#loadout-reset').addEventListener('click', () => {
  loadoutDraft = freshLoadoutDraft();
  for (const faction of ['Axis', 'Bloc', 'Cabal']) document.querySelector(`#faction-${faction}`).checked = true;
  document.querySelector('#loadout-xanadu').checked = true;
  renderLoadoutPanel();
  syncXanaduScenarioGate();
});

document.addEventListener('click', (event) => {
  const control = event.target.closest('#user-guide, [data-guide-section], a[href^="#guide-"]');
  if (!control || control.closest('#guide-dialog')) return;
  event.preventDefault();
  event.stopPropagation();
  const anchor = control.dataset.guideSection || control.getAttribute('href');
  if (anchor) {
    const search = document.querySelector('#guide-search');
    if (search && search.value) search.value = '';
    if (guideScopeFilter !== 'all') guideScopeFilter = 'all';
    filterGuide();
  }
  help.open({ control, anchor });
}, true);

document.querySelector('#new-game').addEventListener('click', whenPlaybackUnlocked(playbackLocked, () => {
  if (operationSession) { document.querySelector('#operation-panel').focus(); return; }
  if (practiceSession) { document.querySelector('#practice-panel [data-practice-action="return"]')?.focus(); return; }
  document.querySelector('#new-seed').value = randomSeed();
  document.querySelector('#regional').checked = game?.regional ?? false;
  document.querySelector('#sound').checked = game?.sound ?? campaignSoundPref ?? false;
  document.querySelector('#precision').checked = game?.precision ?? false;
  document.querySelector('#ruleset').value = campaign !== null || game?.reimagined ? 'reimagined' : 'classic';
  document.querySelector('#campaign').checked = campaign !== null;
  document.querySelector('#realtime').checked = campaign === null && (game?.realtime ?? false);
  document.querySelector('#scenario').value = game?.scenario ?? 'annihilation';
  const volatileInput = document.querySelector('#volatile-space');
  if (volatileInput) volatileInput.checked = campaign === null && Boolean(game?.volatileSpace);
  const campaignRealtimeInput = document.querySelector('#campaign-realtime');
  if (campaignRealtimeInput) campaignRealtimeInput.checked = Boolean(campaign?.realtime);
  const challengeInput = document.querySelector('#challenge-code-input');
  if (challengeInput) challengeInput.value = '';
  const challengeStatus = document.querySelector('#challenge-code-status');
  if (challengeStatus) { challengeStatus.hidden = true; challengeStatus.textContent = ''; }
  // The panel pre-fills from the war being left, so "same as last time" is one
  // click away; an old save without a loadout gets the defaults.
  loadoutDraft = game?.loadout
    ? {
      budgets: { ...game.loadout.budgets },
      fleet: { ...(game.loadout.fleets?.Federation ?? LOADOUT.defaultFleet) },
      factions: [...(game.loadout.factions ?? LOADOUT_FACTIONS)],
      xanadu: game.loadout.xanadu !== false,
    }
    : freshLoadoutDraft();
  for (const faction of ['Axis', 'Bloc', 'Cabal']) {
    document.querySelector(`#faction-${faction}`).checked = loadoutDraft.factions.includes(faction);
  }
  document.querySelector('#loadout-xanadu').checked = loadoutDraft.xanadu;
  renderLoadoutPanel();
  syncRulesetAvailability();
  // Setup owns a presentation pause, so a loss/replay cannot begin behind it
  // and invalidate Begin. Cancel retains the user's previous pause choice.
  resetSimClock();
  newGameDialog.showModal();
  syncSimLoop();
}));

newGameDialog.addEventListener('close', () => { resetSimClock(); syncSimLoop(); });

/** Practice owns its own save; session switches never invoke New game's deletion path. */
const resetPresentationSession = () => {
  sessionGeneration += 1;
  spectating = false;
  presentationRecords = [];
  fxRecords = [];
  serviceRecords = [];
  playbackSession = null;
  presentingTerminalEvents = replayingRound = playingTrajectory = false;
  lastCondition = null;
  setFleetDrawerOpen(false);
  mapPreview.clear();
  document.querySelector('#map svg.fx-layer')?.remove();
  resetSimClock();
};
const showPracticeGame = (next) => {
  resetPresentationSession();
  campaign = null;
  sectorSelection = null;
  game = next;
  precisionSettings = { power: 100, focus: null };
  view = { entries: [], camera: null, paused: true, speed: 1, journal: createJournal(game.battleRecordState.battleId) };
  primeMoveMemory(game);
  refresh();
  document.querySelector('#practice-panel').focus();
};
document.querySelector('#practice-chooser').innerHTML = practiceChooserMarkup();
const showOperationGame = (next) => {
  operationMarkup = null;
  operationLoadNotice = null;
  showPracticeGame(next);
  document.querySelector('#operation-panel').focus();
};
const applyChallengeCodeToSetup = () => {
  const input = document.querySelector('#challenge-code-input');
  const status = document.querySelector('#challenge-code-status');
  if (!input || !status) return;
  const decoded = decodeChallenge(input.value);
  status.hidden = false;
  if (!decoded) {
    status.textContent = 'Invalid challenge code or checksum. Paste a complete ARG1-… code or #challenge= link.';
    return;
  }
  document.querySelector('#new-seed').value = decoded.seed;
  document.querySelector('#ruleset').value = decoded.reimagined ? 'reimagined' : 'classic';
  document.querySelector('#campaign').checked = false;
  document.querySelector('#realtime').checked = decoded.realtime;
  document.querySelector('#scenario').value = decoded.scenario;
  const volatileInput = document.querySelector('#volatile-space');
  if (volatileInput) volatileInput.checked = decoded.volatileSpace;
  document.querySelector('#precision').checked = decoded.precision;
  document.querySelector('#regional').checked = false;
  loadoutDraft = freshLoadoutDraft();
  for (const faction of ['Axis', 'Bloc', 'Cabal']) document.querySelector(`#faction-${faction}`).checked = true;
  document.querySelector('#loadout-xanadu').checked = true;
  renderLoadoutPanel();
  syncRulesetAvailability();
  const mode = decoded.realtime ? 'Reimagined Real-Time' : decoded.reimagined ? 'Reimagined' : 'Classic';
  const extras = [
    decoded.scenario !== 'annihilation' ? decoded.scenario : null,
    decoded.volatileSpace ? 'Volatile Space' : null,
    decoded.precision ? 'Precision' : null,
  ].filter(Boolean);
  const compatNote = decoded.compatible ? '' : ` Note: encoded under rules ${decoded.rulesRevision} (current: ${RULES_REVISION}).`;
  status.textContent = `Challenge ready: seed ${decoded.seed} · ${mode}${extras.length ? ` (${extras.join(', ')})` : ''}. Press Begin to launch.${compatNote}`;
};

document.querySelector('#challenge-code-apply')?.addEventListener('click', applyChallengeCodeToSetup);
document.querySelector('#challenge-code-input')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    applyChallengeCodeToSetup();
  }
});

const launchStandaloneOperation = (template = 'rescue') => {
  if (practiceSession || operationSession || playbackLocked() || help.active) return;
  if (newGameDialog.open) newGameDialog.close();
  // The existing save stays untouched throughout the isolated operation.
  operationSession = { version: 1, resume: { game, campaign, view, precisionSettings, sectorSelection, walkthrough } };
  showOperationGame(createOperationGame({ template }));
};
document.querySelectorAll('[data-operation-template]').forEach((button) => {
  button.addEventListener('click', () => launchStandaloneOperation(button.dataset.operationTemplate || 'rescue'));
});
if (!document.querySelector('#operation-start')?.dataset?.operationTemplate) {
  document.querySelector('#operation-start')?.addEventListener('click', () => launchStandaloneOperation('rescue'));
}
document.querySelector('#operation-panel').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-operation-action]');
  const inCampaignOp = Boolean(campaign?.battle?.operation && isOperation(game));
  if (!button || (!operationSession && !inCampaignOp) || playbackLocked() || help.active) return;
  const action = button.dataset.operationAction;
  const seed = document.querySelector('#operation-seed')?.value;
  const template = operationTemplateOf(game)?.key ?? 'rescue';
  if (action === 'overview') {
    view = { ...view, tacticalZoom: view.camera.zoom > 1 ? view.camera.zoom : view.tacticalZoom, camera: { ...view.camera, cx: field() / 2, cy: field() / 2, zoom: 1, follow: false } };
    refresh();
  } else if (action === 'follow') {
    const camera = makeCamera(field(), getShip(game, game.playerShipId));
    view = { ...view, camera: { ...camera, zoom: view.camera.zoom > 1 ? view.camera.zoom : view.tacticalZoom ?? camera.zoom } };
    refresh();
  }
  else if (action === 'end') {
    if (!await promptForConfirmation('End operation?', 'Only ships already extracted will return. Every friendly hull still on the map will be listed as left behind.')) return;
    game = finishOperation(game, 'withdrawal', { onRecords: collectRecords });
    view = { ...view, report: null };
    refresh();
  } else if (action === 'retry' && operationSession) {
    if (!game.operation.result && !await promptForConfirmation('Restart operation?', 'Discard this attempt and start the selected variation. Your previous game remains saved.')) return;
    showOperationGame(createOperationGame({ seed, template }));
  } else if (action === 'return' && operationSession) {
    if (!game.operation.result && !await promptForConfirmation('Leave the operation?', 'Discard this attempt and return to your previous game exactly where you left it.')) return;
    const resume = operationSession.resume;
    resetPresentationSession();
    operationSession = null;
    operationMarkup = null;
    try { localStorage.removeItem(OPERATION_SAVE_KEY); } catch { /* unavailable storage */ }
    ({ game, campaign, view, precisionSettings, sectorSelection, walkthrough } = resume);
    if (game) primeMoveMemory(game);
    refresh({ persist: false });
    document.querySelector('#new-game').focus();
    if (game && isSpectator(game)) spectate();
  }
});
document.querySelector('#guide-practice-chooser').innerHTML = practiceChooserMarkup();
document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-walkthrough-action]');
  if (!button || !game || practiceSession || operationSession || playbackLocked()) return;
  const action = button.dataset.walkthroughAction;
  if (action === 'start') {
    const guide = document.querySelector('#guide-dialog');
    if (guide.open) await new Promise((resolve) => { guide.addEventListener('close', resolve, { once: true }); guide.close(); });
  }
  if (help.active) return;
  if (action === 'pause') setPaused(true);
  if (action === 'locate') {
    recenter();
    view = { ...view, contextShipId: game.playerShipId };
  }
  if (action === 'inspect') { dispatch({ type: 'move' }); return; }
  if (action === 'inspect-result') {
    const card = [...document.querySelectorAll('#command-log [data-journal-id]')].find((node) => node.dataset.journalId === `your-ship:${walkthrough.actionId}`);
    if (!card) return;
    const details = card.querySelector('details');
    if (details) details.open = true;
    card.scrollIntoView({ block: 'center' });
    card.querySelector('summary')?.focus({ preventScroll: true });
  }
  walkthrough = advanceWalkthrough(walkthrough, { type: action, paused: view.paused, shipId: game.playerShipId, actionId: walkthrough.actionId }, game);
  renderWalkthrough();
  syncOnboardingBanner();
  if (action === 'locate') refresh();
  if (action === 'start') document.querySelector('#walkthrough-panel').focus();
});
document.addEventListener('click', async (event) => {
  const start = event.target.closest('[data-practice-start]');
  if (start) {
    if (playbackLocked() || practiceSession || operationSession) return;
    const realtime = start.closest('#new-game-dialog') ? isReimaginedSelected() && document.querySelector('#realtime').checked : Boolean(game?.realtime);
    const guide = document.querySelector('#guide-dialog');
    if (guide.open) await new Promise((resolve) => { guide.addEventListener('close', resolve, { once: true }); guide.close(); });
    if (newGameDialog.open) newGameDialog.close();
    practiceSession = { version: 1, resume: { game, campaign, view, precisionSettings, sectorSelection, walkthrough } };
    showPracticeGame(createPracticeGame(start.dataset.practiceStart, { realtime }));
    return;
  }
  const button = event.target.closest('[data-practice-action]');
  if (!button || !practiceSession || playbackLocked() || help.active) return;
  const action = button.dataset.practiceAction;
  if (action === 'return') {
    const resume = practiceSession.resume;
    resetPresentationSession();
    practiceSession = null;
    try { localStorage.removeItem(PRACTICE_SAVE_KEY); } catch { /* unavailable storage */ }
    ({ game, campaign, view, precisionSettings, sectorSelection } = resume);
    walkthrough = resume.walkthrough ?? createWalkthrough(game);
    if (game) primeMoveMemory(game);
    refresh({ persist: false });
    document.querySelector('#new-game').focus();
    if (game && isSpectator(game) && !game.outcome) spectate();
  } else if (action === 'retry') showPracticeGame(restartPractice(game));
  else if (action === 'next') {
    const index = PRACTICE_EXERCISES.findIndex((exercise) => exercise.id === game.practice.id);
    showPracticeGame(createPracticeGame(PRACTICE_EXERCISES[(index + 1) % PRACTICE_EXERCISES.length].id, { realtime: game.realtime }));
  } else if (action === 'hints') {
    game = dismissPracticeHints(game, !game.practice.hintsDismissed);
    refresh();
  }
});

document.querySelector('#ruleset').addEventListener('change', syncRulesetAvailability);

// Campaign and real-time are mutually exclusive Reimagined options.
for (const [id, other] of [['campaign', 'realtime'], ['realtime', 'campaign']]) {
  document.querySelector(`#${id}`).addEventListener('change', (event) => {
    if (event.target.checked) {
      document.querySelector('#ruleset').value = 'reimagined';
      document.querySelector(`#${other}`).checked = false;
    }
    syncRulesetAvailability();
  });
}

/**
 * The opening narrative. A Reimagined war names the captain who has sworn to hunt
 * you — but not the hull they command, which is what makes scanning worth doing.
 */
const openingLines = (war) => {
  const scenario = scenarioFor(war);
  const lines = [`New war initialized with seed ${war.seed}.`];
  if (war.reimagined && scenario.id !== 'annihilation') lines.push(`${scenario.title}: ${scenario.brief}`);
  if (war.reimagined && war.volatileSpace) {
    lines.push('Volatile Space active: nebulae and ion storms drift each stardate, and periodic Solar Flares pause shield regeneration and expand ion storms.');
  }
  if (war.reimagined && !isOperation(war)) {
    const hunter = getShip(war, war.vendettaShipId);
    lines.push(`Intelligence: a captain called ${hunter?.captain ?? 'an unnamed officer'} has sworn to hunt you down. Scan the enemy fleet to learn which hull they command.`);
  }
  return lines;
};

document.querySelector('#new-game-form').addEventListener('submit', (event) => {
  // Own dialog closing: an ignored submit must never look like a successful
  // new game. Native method=dialog would close even when playback rejects it.
  event.preventDefault();
  if (event.submitter?.value === 'cancel') { newGameDialog.close(); return; }
  if (event.submitter?.value !== 'confirm' || playbackLocked()) return;
  if (practiceSession || operationSession) return;
  const seedValue = document.querySelector('#new-seed').value || 'xanadu';
  const options = normalizeNewGameOptions({
    ruleset: document.querySelector('#ruleset').value,
    campaign: document.querySelector('#campaign').checked,
    realtime: document.querySelector('#realtime').checked,
    scenario: document.querySelector('#scenario').value,
    volatileSpace: document.querySelector('#volatile-space')?.checked ?? false,
    campaignRealtime: document.querySelector('#campaign-realtime')?.checked ?? false,
    loadout: {
      budgets: loadoutDraft.budgets,
      fleets: { Federation: loadoutDraft.fleet },
      factions: loadoutDraft.factions,
      xanadu: loadoutDraft.xanadu,
    },
  });
  const { campaign: wantsCampaign, realtime: wantsRealtime, reimagined, scenario, loadout, volatileSpace = false, campaignRealtime = false } = options;
  precisionSettings = { power: 100, focus: null };
  fxRecords = [];
  mapPreview.clear();
  setFleetDrawerOpen(false);
  if (wantsCampaign) {
    // One active game at a time: starting a campaign retires the single-war
    // save, and starting a single war retires the campaign (below).
    try { localStorage.removeItem(SAVE_KEY); } catch { /* ignore */ }
    campaignSoundPref = document.querySelector('#sound').checked;
    campaign = createCampaign({ seed: seedValue, loadout, realtime: campaignRealtime });
    sectorSelection = 'home';
    game = null;
    view = { entries: [], camera: null };
    refresh();
    newGameDialog.close();
    return;
  }
  campaign = null;
  clearCampaignSave();
  game = enableBattleRecords(createGame({
    seed: seedValue,
    regional: document.querySelector('#regional').checked,
    sound: document.querySelector('#sound').checked,
    precision: document.querySelector('#precision').checked,
    reimagined,
    realtime: wantsRealtime,
    scenario,
    volatileSpace,
    loadout,
  }));
  sectorSelection = null;
  view = { entries: openingLines(game), camera: null, journal: createJournal(game.battleRecordState.battleId) };
  refresh();
  newGameDialog.close();
});

/**
 * Campaign chrome (round 26c). Abandoning a battle cedes the node through the
 * confirmation dialog; returning to the star chart maps a concluded battle's
 * outcome onto the campaign. Both are campaign-only — a single war never shows
 * the bar — and `resign` keeps its spectator meaning inside a battle: the war
 * resolves headless from there and Return maps it like any other outcome.
 */
const leaveBattle = (resolved) => {
  campaign = resolved;
  game = null;
  fxRecords = [];
  mapPreview.clear();
  setFleetDrawerOpen(false);
  sectorSelection = campaign.currentNode;
  view = { entries: [], camera: null, report: null, contextShipId: null, terminalEvent: null };
};

document.querySelector('#abandon-engagement').addEventListener('click', whenPlaybackUnlocked(playbackLocked, async () => {
  if (!campaign?.battle || campaign.battle.game.outcome) return;
  const confirmed = await promptForConfirmation('Abandon engagement?', 'The fleet disengages and cedes this system — your ships carry out exactly as they stand, and the node stays in enemy hands.');
  if (!confirmed) return;
  leaveBattle(abandonEngagement({ ...campaign, battle: { ...campaign.battle, game } }));
  refresh();
}));

document.querySelector('#return-to-sector').addEventListener('click', whenPlaybackUnlocked(playbackLocked, () => {
  if (!campaign?.battle || !game?.outcome) return;
  leaveBattle(resolveNodeBattle({ ...campaign, battle: { ...campaign.battle, game } }));
  refresh();
}));

/** Opens a player-fought node battle: the tactical screen takes over the war. */
const enterBattle = (next) => {
  if (!next.battle) return;
  campaign = next;
  fxRecords = [];
  mapPreview.clear();
  setFleetDrawerOpen(false);
  operationMarkup = null;
  game = campaignSoundPref ? { ...campaign.battle.game, sound: true } : campaign.battle.game;
  if (campaignSoundPref) campaign = { ...campaign, battle: { ...campaign.battle, game } };
  precisionSettings = { power: 100, focus: null };
  view = {
    entries: openingLines(game),
    camera: null,
    paused: Boolean(game.realtime),
    speed: 1,
    journal: createJournal(game.battleRecordState.battleId),
  };
};

/**
 * Star-chart interaction (round 26c + Stream 5): clicking a node selects it
 * for the side panel; travel, engagement, drift exploration, vouchers, scrap,
 * crew transfer, and modular refit swaps are explicit actions in that panel.
 */
document.querySelector('#sector-root').addEventListener('click', async (event) => {
  const actionButton = event.target.closest('[data-sector-action]');
  if (actionButton) {
    const nodeId = actionButton.dataset.node;
    const action = actionButton.dataset.sectorAction;
    if (action === 'travel') {
      campaign = travelTo(campaign, nodeId);
      sectorSelection = campaign.currentNode;
    } else if (action === 'engage') {
      enterBattle(startNodeBattle(campaign, nodeId));
    } else if (action === 'auto') {
      campaign = autoResolveNode(campaign, nodeId);
      sectorSelection = campaign.currentNode;
    } else if (action === 'buy') {
      // The dockyard re-prices from the campaign itself, so an unaffordable or
      // obsolete offer id is a no-op rather than a bad spend.
      campaign = buyDockyard(campaign, actionButton.dataset.offer);
    } else if (action === 'voucher') {
      campaign = useOverhaulVoucher(campaign, actionButton.dataset.ship);
    } else if (action === 'drift-explore') {
      campaign = resolveDriftNode(campaign, 'explore');
      sectorSelection = campaign.currentNode;
    } else if (action === 'drift-bypass') {
      campaign = resolveDriftNode(campaign, 'bypass');
      sectorSelection = campaign.currentNode;
    } else if (action === 'scrap') {
      const shipId = actionButton.dataset.ship;
      const target = campaign?.fleet?.find((ship) => ship.id === shipId);
      if (!target) return;
      const confirmed = await promptForConfirmation(
        `${target.prize ? 'Scrap prize' : 'Decommission'} ${target.name}?`,
        `${target.name} (${target.className}) will be permanently removed from your campaign fleet in exchange for salvage credits.`,
      );
      if (!confirmed) return;
      campaign = scrapShip(campaign, shipId);
    } else if (action === 'transfer-crew') {
      const fromId = document.querySelector('#dockyard-crew-from')?.value;
      const toId = document.querySelector('#dockyard-crew-to')?.value;
      const amount = Number(document.querySelector('#dockyard-crew-amount')?.value);
      if (fromId && toId && Number.isFinite(amount) && amount > 0) {
        campaign = transferCrew(campaign, fromId, toId, amount);
      }
    } else if (action === 'swap-refit') {
      campaign = swapRefit(campaign, actionButton.dataset.from, actionButton.dataset.to, actionButton.dataset.refit);
    }
    refresh();
    return;
  }
  const nodeEl = event.target.closest('[data-node]');
  if (nodeEl) {
    sectorSelection = nodeEl.dataset.node;
    refresh();
  }
});

document.querySelector('#sector-root').addEventListener('change', (event) => {
  if (!['dockyard-crew-from', 'dockyard-crew-to'].includes(event.target?.id) || !campaign) return;
  const fromId = document.querySelector('#dockyard-crew-from')?.value;
  const toId = document.querySelector('#dockyard-crew-to')?.value;
  const amountInput = document.querySelector('#dockyard-crew-amount');
  if (!fromId || !toId || !amountInput) return;
  const donor = campaign.fleet.find((ship) => ship.id === fromId);
  const recipient = campaign.fleet.find((ship) => ship.id === toId);
  const max = transferableCrew(donor, recipient);
  amountInput.max = String(Math.max(1, max));
  if (Number(amountInput.value) > max && max > 0) amountInput.value = String(max);
});

// An SVG node group does not fire click on keyboard activation; this keeps the
// chart reachable by keyboard. The panel's own buttons carry data-sector-action
// and are left to their native click.
document.querySelector('#sector-root').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const nodeEl = event.target.closest?.('[data-node]');
  if (!nodeEl || nodeEl.closest('[data-sector-action]')) return;
  event.preventDefault();
  sectorSelection = nodeEl.dataset.node;
  refresh();
});

const THEME_KEY = 'argonaut-web-theme';
let theme = 'modern';
try { theme = localStorage.getItem(THEME_KEY) || 'modern'; } catch { /* ignore */ }
const applyTheme = (value) => {
  const isClassic = value === 'classic';
  document.body.classList.toggle('classic', isClassic);
  document.querySelector('#theme-toggle').textContent = isClassic ? 'Modern view' : 'Classic view';
  const artButton = document.querySelector('#art-toggle');
  if (artButton) {
    artButton.disabled = isClassic;
    artButton.title = isClassic ? 'Ship sprites are only available in Modern view' : '';
  }
};
document.querySelector('#theme-toggle').addEventListener('click', () => {
  theme = theme === 'classic' ? 'modern' : 'classic';
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* ignore */ }
  applyTheme(theme);
  updateBackdrop();
  redraw();
});
applyTheme(theme);

const SCANLINES_KEY = 'argonaut-web-scanlines';
let scanlinesPref = true;
try { scanlinesPref = localStorage.getItem(SCANLINES_KEY) !== 'off'; } catch { /* ignore */ }
const applyScanlines = (enabled) => {
  document.body.classList.toggle('no-scanlines', !enabled);
  for (const selector of ['#scanlines-toggle', '#display-scanlines']) {
    const toggle = document.querySelector(selector);
    if (toggle) toggle.checked = enabled;
  }
};
document.addEventListener('change', (event) => {
  if (!['scanlines-toggle', 'display-scanlines'].includes(event.target?.id)) return;
  scanlinesPref = event.target.checked;
  try { localStorage.setItem(SCANLINES_KEY, scanlinesPref ? 'on' : 'off'); } catch { /* ignore */ }
  applyScanlines(scanlinesPref);
});
applyScanlines(scanlinesPref);

// Close the topbar Display popover when clicking outside or pressing Escape.
document.addEventListener('click', (event) => {
  const menu = document.querySelector('#display-menu');
  if (menu?.open && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener('keydown', (event) => {
  const menu = document.querySelector('#display-menu');
  if (event.key === 'Escape' && menu?.open) {
    menu.open = false;
    menu.querySelector('summary')?.focus?.({ preventScroll: true });
  }
});

const applyArt = (value) => {
  document.querySelector('#art-toggle').textContent = `Ship art: ${value}`;
};
document.querySelector('#art-toggle').addEventListener('click', () => {
  shipArtPref = shipArtPref === 'sprites' ? 'letters' : 'sprites';
  try { localStorage.setItem(ART_KEY, shipArtPref); } catch { /* ignore */ }
  applyArt(shipArtPref);
  redraw();
});
applyArt(shipArtPref);

// Slice P2: the audio panel. The button reports only the one state that changes
// what you hear without opening it — muted or not — rather than three numbers.
// No aria-pressed: this opens a dialog, it does not toggle, so the state belongs
// in the accessible name rather than in a pressed state that would imply one.
const applyAudioToggle = () => {
  document.querySelector('#audio-toggle').textContent = audioSettings.muted ? 'Audio: muted' : 'Audio';
};
document.querySelector('#audio-toggle').addEventListener('click', () => {
  // Open first: the panel only renders while the dialog is up, so an idle war
  // never pays for rewriting it.
  audioDialog().showModal();
  renderAudioPanel();
});
for (const bus of AUDIO_BUSES) {
  const slider = document.querySelector(`#audio-${bus}`);
  slider.addEventListener('input', (event) => applyAudioSettings({ [bus]: Number(event.target.value) / 100 }));
  // Persisted on release rather than on every drag frame.
  slider.addEventListener('change', () => {
    try { localStorage.setItem(AUDIO_KEY, JSON.stringify(audioSettings)); } catch { /* preferences are optional */ }
  });
}
document.querySelector('#audio-war-sound')?.addEventListener('change', (event) => {
  const enabled = event.target.checked;
  campaignSoundPref = enabled;
  if (game) {
    game = { ...game, sound: enabled };
    syncCampaign();
    updateShipAudio();
    save();
  } else {
    renderAudioPanel();
  }
});
document.querySelector('#audio-muted').addEventListener('change', (event) => {
  persistAudioSettings({ muted: event.target.checked });
  applyAudioToggle();
});
applyAudioToggle();

// Slice L1: the war chronicle panel. Built with textContent and createElement
// rather than innerHTML — every line is prose composed from ship and captain names,
// and constructing nodes directly removes the escaping hazard outright instead of
// depending on remembering to escape each interpolation. That is not hypothetical:
// the hull aria-label shipped unescaped for exactly that reason.
const chronicleDialog = () => document.querySelector('#chronicle-dialog');
const composedChronicle = () => composeChronicle(chronicle, {
  game,
  coda: game ? reportFor(game, 'battle-report') : null,
});

const MOMENT_KIND_LABELS = Object.freeze({
  'tow-ram': 'Tow-Ram',
  'prize-capture': 'Prize Capture',
  'prize-recapture': 'Prize Recapture',
  'heroic-survival': 'Heroic Survival',
  'ace-milestone': 'Ace Milestone',
  'self-destruct': 'Self-Destruct',
  'derelict-rescue': 'Rescue',
});

const challengeShareUrlFor = (code) => {
  try {
    return `${window.location.origin}${window.location.pathname}#challenge=${code}`;
  } catch {
    return `#challenge=${code}`;
  }
};

const renderChronicleScoreCard = (score, challengeCode = score?.challengeCode ?? null) => {
  const card = document.querySelector('#chronicle-score-card');
  if (!card) return;
  card.replaceChildren();
  if (!score && !challengeCode) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const code = score?.challengeCode ?? challengeCode;

  const codeRow = document.createElement('div');
  codeRow.className = 'score-card-actions';
  const codeTag = document.createElement('code');
  codeTag.className = 'score-challenge-code';
  codeTag.textContent = code;
  const copyChallengeBtn = document.createElement('button');
  copyChallengeBtn.type = 'button';
  copyChallengeBtn.id = 'chronicle-copy-challenge';
  copyChallengeBtn.className = 'secondary tiny';
  copyChallengeBtn.textContent = 'Copy challenge link';
  copyChallengeBtn.addEventListener('click', async () => {
    const ok = await copyTextSafe(challengeShareUrlFor(code));
    flashCopyButton(copyChallengeBtn, ok, 'Copy challenge link');
  });
  const copyCodeBtn = document.createElement('button');
  copyCodeBtn.type = 'button';
  copyCodeBtn.id = 'chronicle-copy-code';
  copyCodeBtn.className = 'secondary tiny';
  copyCodeBtn.textContent = 'Copy code';
  copyCodeBtn.addEventListener('click', async () => {
    const ok = await copyTextSafe(code);
    flashCopyButton(copyCodeBtn, ok, 'Copy code');
  });

  if (!score) {
    const head = document.createElement('div');
    head.className = 'score-card-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'score-card-title';
    const title = document.createElement('strong');
    title.textContent = 'Seed Challenge';
    const sub = document.createElement('span');
    sub.className = 'score-card-sub';
    sub.textContent = 'Final grade and casualty score are recorded once the war concludes.';
    titleWrap.append(title, sub);
    head.append(titleWrap);
    codeRow.append(codeTag, copyChallengeBtn, copyCodeBtn);
    card.append(head, codeRow);
    return;
  }

  const head = document.createElement('div');
  head.className = 'score-card-head';
  const grade = document.createElement('span');
  grade.className = `score-grade grade-${score.grade.toLowerCase()}`;
  grade.textContent = score.grade;
  const titleWrap = document.createElement('div');
  titleWrap.className = 'score-card-title';
  const pts = document.createElement('strong');
  pts.textContent = `War Score Card · ${score.score} pts`;
  const sub = document.createElement('span');
  sub.className = 'score-card-sub';
  const mods = [
    score.scenario !== 'annihilation' ? score.scenario : null,
    score.volatileSpace ? 'Volatile Space' : null,
    score.precision ? 'Precision' : null,
  ].filter(Boolean);
  sub.textContent = `${score.ruleset}${mods.length ? ` (${mods.join(', ')})` : ''} · Stardate ${score.stardates} · ${score.outcomeMessage ?? score.outcome}`;
  titleWrap.append(pts, sub);
  head.append(grade, titleWrap);

  const metrics = document.createElement('p');
  metrics.className = 'score-card-metrics';
  metrics.textContent = `Federation ${score.casualties.federationSurvived} survived / ${score.casualties.federationLost} lost · Enemies ${score.casualties.enemyDestroyed} destroyed, ${score.casualties.enemyDisabled} disabled · Prizes ${score.prizes.captured} (${score.prizes.held} held) · Scars ${score.scars.marks} · Checksum ${score.checksum}`;

  const copyScoreBtn = document.createElement('button');
  copyScoreBtn.type = 'button';
  copyScoreBtn.id = 'chronicle-copy-score';
  copyScoreBtn.className = 'secondary tiny';
  copyScoreBtn.textContent = 'Copy score';
  copyScoreBtn.addEventListener('click', async () => {
    const ok = await copyTextSafe(formatScoreText(score));
    flashCopyButton(copyScoreBtn, ok, 'Copy score');
  });
  codeRow.append(codeTag, copyScoreBtn, copyChallengeBtn, copyCodeBtn);
  card.append(head, metrics, codeRow);
};

const renderChroniclePanel = () => {
  const dialog = chronicleDialog();
  if (!dialog?.open) return;
  const composed = composedChronicle();
  const war = document.querySelector('#chronicle-war');
  if (war) {
    war.textContent = [
      composed.war.seed ? `War ${composed.war.seed}` : 'This war',
      composed.war.ruleset,
      composed.war.stardate ? `stardate ${composed.war.stardate}` : null,
      `${composed.observed} records observed`,
      composed.complete ? null : 'INCOMPLETE — earlier events exceeded the chronicle limit',
    ].filter(Boolean).join(' · ');
  }
  renderChronicleScoreCard(composed.score, composed.challengeCode);
  const body = document.querySelector('#chronicle-body');
  if (body) {
    body.replaceChildren();
    for (const section of composed.sections) {
      const wrap = document.createElement('section');
      wrap.className = 'chronicle-section';
      const heading = document.createElement('h3');
      heading.textContent = section.heading;
      wrap.append(heading);
      if (section.frame) {
        const frame = document.createElement('p');
        frame.className = 'chronicle-frame';
        frame.textContent = section.frame;
        wrap.append(frame);
      }
      const list = document.createElement('ul');
      if (section.id === 'moments' && Array.isArray(section.moments) && section.moments.length) {
        list.className = 'chronicle-moments-list';
        for (const moment of section.moments) {
          const item = document.createElement('li');
          item.className = 'chronicle-moment-item';
          const badge = document.createElement('span');
          badge.className = `moment-kind moment-${moment.kind}`;
          badge.textContent = MOMENT_KIND_LABELS[moment.kind] ?? moment.kind;
          const text = document.createElement('span');
          text.textContent = ` Stardate ${moment.turn} — ${moment.headline}. ${moment.detail}`;
          item.append(badge, text);
          if (moment.declassified) {
            const tag = document.createElement('span');
            tag.className = 'moment-declassified';
            tag.textContent = 'Declassified';
            item.append(document.createTextNode(' '), tag);
          }
          list.append(item);
        }
      } else {
        for (const line of section.lines) {
          const item = document.createElement('li');
          item.textContent = line;
          list.append(item);
        }
      }
      wrap.append(list);
      for (const note of section.notes ?? []) {
        const noteEl = document.createElement('p');
        noteEl.className = 'chronicle-note';
        noteEl.textContent = note;
        wrap.append(noteEl);
      }
      body.append(wrap);
    }
  }
  const exportText = document.querySelector('#chronicle-text');
  if (exportText) exportText.value = chronicleText(composed);
};

document.querySelector('#chronicle-toggle').addEventListener('click', () => {
  // Open first: the panel only renders while the dialog is up, so an idle war never
  // pays to compose an account nobody is reading.
  chronicleDialog().showModal();
  renderChroniclePanel();
});

const copyTextSafe = async (text, sourceEl = null) => {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback for plain HTTP LAN */ }
  }
  try {
    if (sourceEl && !sourceEl.hidden && typeof sourceEl.select === 'function') {
      sourceEl.focus();
      sourceEl.select();
      if (document.execCommand?.('copy')) return true;
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.append(area);
    area.select();
    const ok = Boolean(document.execCommand?.('copy'));
    area.remove();
    return ok;
  } catch {
    return false;
  }
};

const flashCopyButton = (button, ok, idleLabel) => {
  if (!button) return;
  button.textContent = ok ? 'Copied' : 'Select & copy';
  clearTimeout(button._copyTimer);
  button._copyTimer = setTimeout(() => { button.textContent = idleLabel; }, 1800);
};

document.querySelector('#chronicle-copy')?.addEventListener('click', async (event) => {
  const text = chronicleText(composedChronicle());
  const exportEl = document.querySelector('#chronicle-text');
  if (exportEl && exportEl.value !== text) exportEl.value = text;
  const ok = await copyTextSafe(text, exportEl);
  flashCopyButton(event.currentTarget, ok, 'Copy text');
});

document.querySelector('#chronicle-download').addEventListener('click', () => {
  const composed = composedChronicle();
  const blob = new Blob([chronicleText(composed)], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `argonaut-chronicle-${composed.war.seed ?? 'war'}.txt`;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked after the click has been picked up, not synchronously.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// Slice S2: replay verification. The engine, the artifact codec and the URL-fragment
// round trip are all in game/replay.js and proven by test/replay.test.js; what this
// adds is the one part a player can see — that the war they just flew really does
// rebuild itself from (seed, options, commands) alone.
//
// Sharing the link and watching it back are deliberately NOT here yet. A link whose
// recipient cannot watch the war is a dead feature, and playback needs a spectator
// surface of its own; both land together in the next increment.
const replayStatusEl = () => document.querySelector('#replay-status');

document.querySelector('#replay-verify').addEventListener('click', async () => {
  const status = replayStatusEl();
  if (!game) return;
  if (!actionLog.entries.length) {
    status.textContent = 'No commands have been issued in this war yet, so there is nothing to rebuild it from.';
    return;
  }
  if (!game.outcome) {
    // The driver flies the war out to its ending, so comparing against a war still in
    // progress would report a divergence that is really just "you are not finished".
    // Saying so is honest; pretending to verify would not be.
    status.textContent = 'A war can only be compared once it has ended — the replay runs to its conclusion, so verifying mid-fight would compare two different points in the war. Finish this war, or the check will always report a difference.';
    return;
  }
  status.textContent = 'Rebuilding the war from its seed and your commands…';
  // Yield once so that message actually paints before a synchronous full-war replay
  // occupies the main thread.
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  const artifact = createReplayArtifact({
    seed: game.seed,
    options: replayOptionsFromGame(game),
    entries: actionLog.entries,
    battleId: game.battleRecordState?.battleId ?? null,
    dropped: actionLog.dropped,
    loadoutFaithful: replayLoadoutFaithful(game),
  });
  const result = replayWar({ seed: artifact.seed, options: artifact.options, entries: artifact.entries, battleId: artifact.battleId });
  const divergence = replayDivergence(game, result.game);
  const encoded = await encodeReplay(artifact);
  // A custom fleet cannot be carried in the artifact, so say so up front rather than
  // letting the player read a divergence as a mystery.
  const caveat = artifact.loadoutFaithful ? '' : ' This war used a custom fleet composition, which the record cannot carry, so an exact match is not expected.';
  status.textContent = divergence
    ? `Did not reproduce: the rebuilt war first differs at "${divergence.field}".${caveat || ' That means something the record does not carry influenced the outcome.'}`
    : `Reproduced exactly. ${result.applied} of ${result.total} recorded commands were re-applied in ${result.steps} steps, and the rebuilt war ends at stardate ${result.game.turn} with the same outcome and identical state. The record for this war encodes to ${encoded.length} characters, small enough for a URL fragment.${caveat}`;
});

// --- Slice S2b: sharing a war, and watching someone else's -----------------------

const replayPanelEl = () => document.querySelector('#replay-panel');

const analyzeReplayTimeline = (artifact) => {
  let cursor = openReplay({ seed: artifact.seed, options: artifact.options, entries: artifact.entries, battleId: artifact.battleId });
  let prevAlive = new Map(cursor.game.ships.map((ship) => [ship.id, ship]));
  const lossTicks = [];
  let maxTurn = cursor.game.turn;
  while (!replayDone(cursor)) {
    cursor = advanceReplay(cursor);
    maxTurn = Math.max(maxTurn, cursor.game.turn);
    for (const ship of cursor.game.ships) {
      const before = prevAlive.get(ship.id);
      if (before && before.status !== 'destroyed' && before.status !== 'surrendered'
        && (ship.status === 'destroyed' || ship.status === 'surrendered')) {
        lossTicks.push({
          stardate: cursor.game.turn,
          faction: ship.faction,
          label: `Stardate ${cursor.game.turn}: ${ship.name} (${ship.faction}) ${ship.status}`,
        });
      }
    }
    prevAlive = new Map(cursor.game.ships.map((ship) => [ship.id, ship]));
  }
  return { totalStardates: Math.max(1, maxTurn), lossTicks };
};

const drawReplay = () => {
  const rg = replaySession.cursor.game;
  const cam = rg?.reimagined ? activeCamera() : null;
  renderGame(rg, {
    // The live war's journal, command history and round playback are NOT carried into
    // a replay: showing this war's journal over another war's map would attribute one
    // war's events to another, which is the exact fabrication the chronicle's tier
    // labels exist to prevent. Reimagined replays keep their own pan/zoom camera.
    ...view, entries: [], camera: cam, journal: null, commandHistory: [], roundPlayback: null,
    terminalEvent: null, terminalGroup: null,
    terrainArt, terrainBoundaries, contactMode,
    report: { title: 'Replay', lines: [replaySession.note] },
    playbackMode: false, playbackActive: false, playbackLocked: true, replayMode: true,
    shipArt: isClassicTheme() ? 'letters' : shipArtPref,
    precision: null,
  });
  updateBackdrop(currentWindow());
  mapPreview.clear();
  renderFleetDrawerPanel();
};

const renderReplayPanel = () => {
  const panel = replayPanelEl();
  if (!panel) return;
  if (!replaySession) { panel.hidden = true; return; }
  panel.hidden = false;
  const progress = replayProgress(replaySession.cursor);
  document.querySelector('#replay-panel-note').textContent = replaySession.note;
  document.querySelector('#replay-progress').textContent = `Stardate ${progress.stardate} · ${progress.applied} of ${progress.total} commands re-applied`
    + (replaySession.totalStardates > 1 ? ` · timeline ${progress.stardate}/${replaySession.totalStardates}` : '')
    + (progress.done ? (progress.exhausted ? ' · stopped at the step budget, so this replay is incomplete' : ` · war ended: ${progress.outcome}`) : '');
  const scrubber = document.querySelector('#replay-scrubber');
  if (scrubber) {
    scrubber.min = '1';
    scrubber.max = String(Math.max(1, replaySession.totalStardates));
    scrubber.value = String(Math.min(replaySession.totalStardates, Math.max(1, progress.stardate)));
    scrubber.disabled = replaySession.totalStardates <= 1;
  }
  const ticksEl = document.querySelector('#replay-ticks');
  if (ticksEl && ticksEl.dataset.replayKey !== replaySession.timelineKey) {
    ticksEl.dataset.replayKey = replaySession.timelineKey;
    const span = Math.max(1, replaySession.totalStardates - 1);
    ticksEl.innerHTML = (replaySession.lossTicks ?? []).map((tick) => {
      const pct = Math.max(0, Math.min(100, ((tick.stardate - 1) / span) * 100));
      return `<span class="replay-tick ${escapeHtml(tick.faction)}" style="left:${pct.toFixed(2)}%" title="${escapeHtml(tick.label)}"></span>`;
    }).join('');
  }
  const back = document.querySelector('#replay-back');
  if (back) back.disabled = progress.stardate <= 1;
  const play = document.querySelector('#replay-play');
  play.textContent = replaySession.playing ? 'Pause' : 'Play';
  play.setAttribute('aria-pressed', String(replaySession.playing));
  play.disabled = progress.done;
  document.querySelector('#replay-step').disabled = progress.done;
};

const stopReplayTimer = () => {
  if (replaySession?.timer) { clearInterval(replaySession.timer); replaySession.timer = null; }
};

const setReplayPlaying = (playing) => {
  if (!replaySession) return;
  stopReplayTimer();
  replaySession = { ...replaySession, playing };
  if (playing) {
    const interval = Number(document.querySelector('#replay-speed').value) || 600;
    replaySession.timer = setInterval(() => {
      if (!replaySession) return;
      const next = advanceReplay(replaySession.cursor);
      replaySession = { ...replaySession, cursor: next };
      drawReplay();
      renderReplayPanel();
      if (replayDone(next)) setReplayPlaying(false);
    }, interval);
  }
  renderReplayPanel();
};

const startReplay = (artifact, note) => {
  stopReplayTimer();
  const cursor = openReplay({ seed: artifact.seed, options: artifact.options, entries: artifact.entries, battleId: artifact.battleId });
  const timeline = analyzeReplayTimeline(artifact);
  replaySession = {
    artifact,
    cursor,
    playing: false,
    timer: null,
    note,
    camera: null,
    totalStardates: timeline.totalStardates,
    lossTicks: timeline.lossTicks,
    timelineKey: `${artifact.seed}:${artifact.entries.length}:${timeline.totalStardates}:${timeline.lossTicks.length}`,
  };
  // Paused at the opening, never auto-playing: a shared link should not start moving
  // the map before the player has read what it is.
  syncSimLoop();
  syncOnboardingBanner();
  renderReplayPanel();
  redraw();
};

const exitReplay = () => {
  stopReplayTimer();
  replaySession = null;
  replayPanelEl().hidden = true;
  // Drop the fragment so a reload returns to the player's own war instead of the
  // replay they just left. replaceState, not an assignment: a fragment change should
  // not leave a history entry the player has to click back through.
  if (window.location.hash.startsWith('#replay=')) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  refresh({ persist: true });
};

document.querySelector('#replay-back')?.addEventListener('click', () => {
  if (!replaySession) return;
  setReplayPlaying(false);
  const target = Math.max(1, replaySession.cursor.game.turn - 1);
  replaySession = { ...replaySession, cursor: seekReplay(replaySession.cursor, target) };
  drawReplay();
  renderReplayPanel();
});
document.querySelector('#replay-scrubber')?.addEventListener('input', (event) => {
  if (!replaySession) return;
  setReplayPlaying(false);
  const target = Math.max(1, Math.min(replaySession.totalStardates, Number(event.target.value) || 1));
  replaySession = { ...replaySession, cursor: seekReplay(replaySession.cursor, target) };
  drawReplay();
  renderReplayPanel();
});
document.querySelector('#replay-step').addEventListener('click', () => {
  if (!replaySession) return;
  setReplayPlaying(false);
  replaySession = { ...replaySession, cursor: advanceReplay(replaySession.cursor) };
  drawReplay();
  renderReplayPanel();
});
document.querySelector('#replay-play').addEventListener('click', () => setReplayPlaying(!replaySession?.playing));
document.querySelector('#replay-restart').addEventListener('click', () => {
  if (!replaySession) return;
  startReplay(replaySession.artifact, replaySession.note);
});
document.querySelector('#replay-exit').addEventListener('click', exitReplay);
document.querySelector('#replay-speed').addEventListener('change', () => {
  if (replaySession?.playing) setReplayPlaying(true);
});

/** The honest caveats a share link has to carry with it. */
const replayShareWarnings = (artifact) => {
  const warnings = [];
  if (artifact.dropped) warnings.push(`The action log overflowed by ${artifact.dropped} entries, so this replay begins partway through the war rather than at its opening.`);
  if (!artifact.loadoutFaithful) warnings.push('This war used a custom fleet composition, which the link cannot carry, so it will not reproduce exactly.');
  if (!game?.outcome) warnings.push('This war has not ended yet, so the link replays only what has been fought so far.');
  return warnings;
};

document.querySelector('#replay-share-make').addEventListener('click', async () => {
  const field = document.querySelector('#replay-link');
  const note = document.querySelector('#replay-share-note');
  if (!game) return;
  const copyBtn = document.querySelector('#replay-share-copy');
  if (!actionLog.entries.length) {
    field.hidden = true;
    if (copyBtn) copyBtn.hidden = true;
    note.hidden = false;
    note.textContent = 'No commands have been issued in this war yet, so there is nothing to share.';
    return;
  }
  const artifact = createReplayArtifact({
    seed: game.seed,
    options: replayOptionsFromGame(game),
    entries: actionLog.entries,
    battleId: game.battleRecordState?.battleId ?? null,
    dropped: actionLog.dropped,
    loadoutFaithful: replayLoadoutFaithful(game),
  });
  const encoded = await encodeReplay(artifact);
  window.history.replaceState(null, '', `#replay=${encoded}`);
  field.hidden = false;
  field.value = window.location.href;
  field.select();
  if (copyBtn) copyBtn.hidden = false;
  const warnings = replayShareWarnings(artifact);
  note.hidden = false;
  note.textContent = `${warnings.length ? `${warnings.join(' ')} ` : ''}The link is ${encoded.length} characters, is now in the address bar, and is selected above so you can copy it. It carries the seed and every command — not the outcome — so anyone holding it can read what you ordered, and can watch the war play out.`;
});

document.querySelector('#replay-share-copy')?.addEventListener('click', async (event) => {
  const field = document.querySelector('#replay-link');
  if (!field?.value) return;
  const ok = await copyTextSafe(field.value, field);
  flashCopyButton(event.currentTarget, ok, 'Copy link');
});

/**
 * Pick up a shared seed challenge from the URL fragment (`#challenge=ARG1-...`).
 * Runs alongside `loadSharedReplay()`; replaces the current battle cleanly with
 * the exact challenge configuration and strips the fragment so reloads resume.
 */
const loadSharedChallenge = () => {
  const hash = window.location.hash;
  if (!hash.startsWith('#challenge=')) return;
  const decoded = decodeChallenge(hash);
  if (!decoded) {
    rulesNotice = 'That challenge link could not be read — its code or checksum is invalid.';
    showScreens();
    return;
  }
  resetPresentationSession();
  operationSession = null;
  practiceSession = null;
  try {
    localStorage.removeItem(OPERATION_SAVE_KEY);
    localStorage.removeItem(PRACTICE_SAVE_KEY);
  } catch { /* ignore */ }
  campaign = null;
  clearCampaignSave();
  game = enableBattleRecords(createGame({
    seed: decoded.seed,
    reimagined: decoded.reimagined,
    realtime: decoded.realtime,
    scenario: decoded.scenario,
    volatileSpace: decoded.volatileSpace,
    precision: decoded.precision,
    loadout: decoded.reimagined ? defaultLoadout() : null,
  }));
  sectorSelection = null;
  precisionSettings = { power: 100, focus: null };
  view = {
    entries: [`Loaded shared challenge (${decoded.seed}).`, ...openingLines(game)],
    camera: null,
    paused: Boolean(decoded.realtime),
    speed: 1,
    journal: createJournal(game.battleRecordState.battleId),
  };
  if (!decoded.compatible) {
    rulesNotice = `This challenge was encoded under rules ${decoded.rulesRevision} (current: ${RULES_REVISION}); outcomes may differ from the original run.`;
  } else {
    rulesNotice = null;
  }
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch { /* ignore */ }
  refresh();
};

/**
 * Pick up a shared replay from the URL fragment. Runs after the first refresh so the
 * replay takes the map from the player's own war, and is async because the fragment
 * has to be inflated before it can be read.
 */
const loadSharedReplay = async () => {
  const hash = window.location.hash;
  if (!hash.startsWith('#replay=')) return;
  const artifact = await decodeReplay(hash);
  if (!artifact) {
    const msg = 'That replay link could not be read — it may be truncated, or from a newer version of the game.';
    const note = document.querySelector('#replay-share-note');
    if (note) {
      note.hidden = false;
      note.textContent = msg;
    }
    rulesNotice = msg;
    showScreens();
    return;
  }
  const compat = replayCompatibility(artifact);
  const parts = [`A shared war: seed ${artifact.seed}, ${artifact.entries.length} recorded commands, ${artifact.options.realtime ? 'fought in real time' : 'fought turn by turn'}.`];
  if (!compat.ok) {
    parts.push(`It was recorded under rules ${compat.recordedRev} and the rules in force are ${compat.currentRev}, so it will still play but the outcomes may differ from what whoever shared it saw.`);
  } else {
    parts.push('Nothing is stored but the decisions, so this rebuilds the war by re-applying them to the same rules.');
    if (!compat.complete) parts.push(`Its action log was truncated (${artifact.dropped} entries dropped), so it begins partway through the war rather than at the opening.`);
    if (!compat.faithful) parts.push('It used a custom fleet composition the link cannot carry, so it will not reproduce exactly.');
    if (!compat.engineMatch) parts.push('It was recorded in a different browser engine, and exact reproduction across engines is not guaranteed.');
  }
  parts.push('Your own war is untouched and returns when you exit.');
  startReplay(artifact, parts.join(' '));
};

document.querySelector('#contact-mode').addEventListener('change', (event) => {
  contactMode = event.target.value;
  try { localStorage.setItem(CONTACTS_KEY, contactMode); } catch { /* optional */ }
  redraw();
});
const applyTerrainPreferences = () => {
  const art = document.querySelector('#terrain-toggle');
  art.textContent = terrainArt === 'simple' ? 'Terrain art: off' : 'Terrain art: on';
  art.setAttribute('aria-pressed', String(terrainArt !== 'simple'));
  const edges = document.querySelector('#boundaries-toggle');
  edges.textContent = terrainBoundaries ? 'Hazard edges: strong' : 'Hazard edges: quiet';
  edges.setAttribute('aria-pressed', String(terrainBoundaries));
};
document.querySelector('#terrain-toggle').addEventListener('click', () => {
  terrainArt = terrainArt === 'simple' ? 'textured' : 'simple';
  try { localStorage.setItem(TERRAIN_KEY, terrainArt); } catch { /* optional */ }
  applyTerrainPreferences(); redraw();
});
document.querySelector('#boundaries-toggle').addEventListener('click', () => {
  terrainBoundaries = !terrainBoundaries;
  try { localStorage.setItem(BOUNDARIES_KEY, terrainBoundaries ? 'strong' : 'quiet'); } catch { /* optional */ }
  applyTerrainPreferences(); redraw();
});
const PANEL_STATE_KEY = 'argonaut-web-panels-v1';
const panelState = {
  journal: true,
  objective: true,
  report: true,
  console: true,
  legend: false,
  focus: false,
};
let preFocusPanels = null;
try {
  const savedPanels = JSON.parse(localStorage.getItem(PANEL_STATE_KEY));
  if (savedPanels && typeof savedPanels === 'object') {
    for (const key of ['journal', 'objective', 'report', 'console', 'focus']) {
      if (typeof savedPanels[key] === 'boolean') panelState[key] = savedPanels[key];
    }
    if (savedPanels.preFocusPanels && typeof savedPanels.preFocusPanels === 'object') {
      preFocusPanels = {
        journal: savedPanels.preFocusPanels.journal !== false,
        objective: savedPanels.preFocusPanels.objective !== false,
        report: savedPanels.preFocusPanels.report !== false,
        console: savedPanels.preFocusPanels.console !== false,
      };
    }
  }
} catch { /* optional UI preference */ }

const persistPanelState = () => {
  try {
    localStorage.setItem(PANEL_STATE_KEY, JSON.stringify({
      journal: panelState.journal,
      objective: panelState.objective,
      report: panelState.report,
      console: panelState.console,
      focus: panelState.focus,
      preFocusPanels,
    }));
  } catch { /* optional UI preference */ }
};

const syncPanelChrome = ({ persist = false } = {}) => {
  cachedMapRect = null;
  document.body.classList.toggle('hide-journal', !panelState.journal);
  document.body.classList.toggle('hide-objective', !panelState.objective);
  document.body.classList.toggle('hide-report', !panelState.report);
  document.body.classList.toggle('hide-console', !panelState.console);
  document.body.classList.toggle('focus-mode', panelState.focus);
  document.body.classList.toggle('legend-open', panelState.legend);
  for (const key of ['journal', 'objective', 'report', 'console']) {
    const button = document.querySelector(`#toggle-${key}`);
    if (button) button.setAttribute('aria-pressed', String(panelState[key]));
  }
  const legend = document.querySelector('#map-legend');
  if (legend) legend.hidden = !panelState.legend;
  if (panelState.legend) applyScanlines(scanlinesPref);
  const legendButton = document.querySelector('#legend-toggle');
  if (legendButton) {
    legendButton.setAttribute('aria-pressed', String(panelState.legend));
    legendButton.setAttribute('aria-expanded', String(panelState.legend));
  }
  const focusButton = document.querySelector('#focus-toggle');
  if (focusButton) {
    focusButton.setAttribute('aria-pressed', String(panelState.focus));
    focusButton.textContent = panelState.focus ? 'Exit focus' : 'Focus';
  }
  const focusPill = document.querySelector('#focus-pill');
  if (focusPill) focusPill.hidden = !panelState.focus || sectorMode();
  syncOnboardingBanner();
  if (persist) persistPanelState();
};

const showPanel = (key) => {
  if (!panelState[key]) {
    panelState[key] = true;
    syncPanelChrome({ persist: true });
  }
};

const togglePanel = (key) => {
  if (!(key in panelState)) return;
  panelState[key] = !panelState[key];
  syncPanelChrome({ persist: true });
};

const toggleLegend = (force) => {
  panelState.legend = typeof force === 'boolean' ? force : !panelState.legend;
  syncPanelChrome();
};

const toggleFocusMode = () => {
  if (!panelState.focus) {
    preFocusPanels = {
      journal: panelState.journal,
      objective: panelState.objective,
      report: panelState.report,
      console: panelState.console,
    };
    panelState.focus = true;
    panelState.journal = false;
    panelState.objective = false;
    panelState.report = false;
  } else {
    if (preFocusPanels) Object.assign(panelState, preFocusPanels);
    else {
      panelState.journal = true;
      panelState.objective = true;
      panelState.report = true;
      panelState.console = true;
    }
    panelState.focus = false;
    preFocusPanels = null;
  }
  syncPanelChrome({ persist: true });
};

document.addEventListener('click', (event) => {
  const focusPillBtn = event.target.closest('[data-focus-pill]');
  if (focusPillBtn) {
    const action = focusPillBtn.dataset.focusPill;
    if (action === 'exit') toggleFocusMode();
    else if (action === 'pause') setPaused(!view.paused);
    else if (action === 'speed') {
      const steps = REALTIME.speedSteps;
      const idx = Math.max(0, steps.indexOf(view.speed ?? 1));
      setSpeed(steps[(idx + 1) % steps.length]);
    } else if (action === 'legend') toggleLegend();
    return;
  }
  const panelToggle = event.target.closest('[data-panel-toggle]');
  if (panelToggle) {
    togglePanel(panelToggle.dataset.panelToggle);
    return;
  }
  if (event.target.closest('#legend-toggle')) {
    toggleLegend();
    return;
  }
  if (event.target.closest('[data-fleet-drawer-toggle]')) {
    setFleetDrawerOpen(!fleetDrawerOpen, { focus: true });
    return;
  }
  if (event.target.closest('[data-fleet-drawer-close]')) {
    setFleetDrawerOpen(false);
    return;
  }
  if (event.target.closest('[data-legend-close]')) {
    toggleLegend(false);
    return;
  }
  if (event.target.closest('#focus-toggle')) {
    toggleFocusMode();
    return;
  }
  if (event.target.closest('[data-spectator-action="skip-end"]')) {
    skipSpectatorToEnd();
    return;
  }
  const onboardingBtn = event.target.closest('[data-onboarding]');
  if (onboardingBtn) {
    const choice = onboardingBtn.dataset.onboarding;
    onboardingDismissed = true;
    try { localStorage.setItem(ONBOARDING_KEY, '1'); } catch { /* optional */ }
    syncOnboardingBanner();
    if (choice === 'hints' && game && !practiceSession && !operationSession && !playbackLocked()) {
      walkthrough = advanceWalkthrough(walkthrough, { type: 'start' }, game);
      renderWalkthrough();
    } else if (choice === 'practice' && !practiceSession && !operationSession && !playbackLocked()) {
      document.querySelector('#new-game')?.click();
      const practice = document.querySelector('#new-game-dialog .practice-entry');
      if (practice) {
        practice.open = true;
        practice.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        practice.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
      }
    }
  }
});

let guideScopeFilter = 'all';
const filterGuide = () => {
  const dialog = document.querySelector('#guide-dialog');
  if (!dialog) return;
  const query = (document.querySelector('#guide-search')?.value ?? '').trim().toLowerCase();
  dialog.querySelectorAll('[data-guide-scope-filter]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.guideScopeFilter === guideScopeFilter));
  });
  const sections = [...dialog.querySelectorAll('.guide-body > section')];
  let shown = 0;
  const hiddenIds = new Set();
  for (const section of sections) {
    const scope = section.dataset.guideSectionScope || 'both';
    const scopeMatch = guideScopeFilter === 'all' || (guideScopeFilter === 'classic' ? scope !== 'reimagined' : true);
    let hasVisibleTableRow = false;
    section.querySelectorAll('table[data-guide-scope]').forEach((table) => {
      const scopes = (table.dataset.guideScope || '').split(/\s+/);
      const tableScopeOk = guideScopeFilter === 'all' || scopes.includes(guideScopeFilter);
      const wrap = table.closest('.guide-table-wrap') ?? table;
      if (!tableScopeOk) {
        wrap.hidden = true;
        return;
      }
      wrap.hidden = false;
      const rows = [...table.querySelectorAll('tbody tr')];
      let rowHits = 0;
      for (const row of rows) {
        const hit = !query || row.textContent.toLowerCase().includes(query);
        row.hidden = !hit;
        if (hit) rowHits += 1;
      }
      if (query && rows.length && rowHits === 0) wrap.hidden = true;
      else if (rowHits > 0) hasVisibleTableRow = true;
    });
    const textMatch = !query || hasVisibleTableRow || section.textContent.toLowerCase().includes(query);
    const visible = scopeMatch && textMatch;
    section.hidden = !visible;
    if (visible) shown += 1;
    else {
      if (section.id) hiddenIds.add(section.id);
      section.querySelectorAll('[id]').forEach((el) => hiddenIds.add(el.id));
    }
  }
  dialog.querySelectorAll('.guide-nav a[href^="#"]').forEach((link) => {
    const id = link.getAttribute('href').slice(1);
    link.classList.toggle('guide-nav-dim', hiddenIds.has(id));
  });
  const status = document.querySelector('#guide-search-status');
  if (status) {
    if (!query && guideScopeFilter === 'all') status.textContent = '';
    else if (shown === 0) status.textContent = query ? `No sections match "${query}"` : 'No matching sections';
    else status.textContent = `Showing ${shown} of ${sections.length} sections`;
  }
};
document.querySelector('#guide-search')?.addEventListener('input', filterGuide);
document.querySelector('#guide-dialog')?.addEventListener('click', (event) => {
  const scopeBtn = event.target.closest('[data-guide-scope-filter]');
  if (scopeBtn) {
    guideScopeFilter = scopeBtn.dataset.guideScopeFilter;
    filterGuide();
    return;
  }
  const navLink = event.target.closest('.guide-nav a[href^="#"]');
  if (navLink?.classList.contains('guide-nav-dim')) {
    const search = document.querySelector('#guide-search');
    if (search) search.value = '';
    guideScopeFilter = 'all';
    filterGuide();
  }
});

document.addEventListener('keydown', (event) => {
  if (sectorMode() || document.querySelector('dialog[open]')) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.matches?.('input,select,textarea')) return;
  if (event.key === '[') { event.preventDefault(); togglePanel('journal'); return; }
  if (event.key === ']') { event.preventDefault(); togglePanel('console'); return; }
  if (event.key === 'm' || event.key === 'M') { event.preventDefault(); togglePanel('report'); return; }
  if ((event.key === 'o' || event.key === 'O') && game?.reimagined) { event.preventDefault(); togglePanel('objective'); return; }
  if (event.key === '?' || event.key === 'k' || event.key === 'K') { event.preventDefault(); toggleLegend(); return; }
  if (event.key === 'z' || event.key === 'Z' || event.key === '\\') { event.preventDefault(); toggleFocusMode(); }
});

syncPanelChrome();
applyTerrainPreferences();
let mapSize = '';
new ResizeObserver(([entry]) => {
  const next = `${entry.contentRect.width}:${entry.contentRect.height}`;
  if (next === mapSize) return;
  mapSize = next;
  cachedMapRect = mapEl.getBoundingClientRect();
  backdrop.resize();
  if (game && !sectorMode() && entry.contentRect.width && entry.contentRect.height) redraw();
}).observe(mapEl);

refresh();
if (game?.phase === 'computer') runComputer().then(() => refresh());
if (game && isSpectator(game) && !game.outcome && game.phase === 'player') spectate();
// Last, so a shared challenge or replay takes the map cleanly after initial refresh.
loadSharedChallenge();
loadSharedReplay();
