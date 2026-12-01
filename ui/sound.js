/**
 * The sound layer: Web Audio rendering of the model `ui/audio-model.js` projects.
 *
 * This module owns no game knowledge. Every number it plays — the comms cutoff,
 * the comms resonance, the hum pitch, the static pan, which impact voice to use
 * — is handed to it by the pure audio model, which reads authoritative state.
 * That split is what makes the mappings testable: `npm test` pins the numbers,
 * and this file only turns them into nodes.
 *
 * Three buses, per the V6 presentation contract: ambience, effects and alerts,
 * each with its own gain routed through a shared master limiter so stacked
 * salvos never clip, and all silenced by one effective mute. Volumes are a
 * device preference held in localStorage by `app.js`, never a save field, and a
 * change to them consumes no gameplay randomness.
 *
 * Browser activation rules are respected by building nothing until a cue is
 * actually asked for, and by resuming a suspended context on each use — the
 * context is first created in response to a click, never at load.
 */
import { AUDIO_BUSES, busGain, spatialPan } from './audio-model.js';

const COMMS_CLEAR_HZ = 3400;
/** Minimum gap between shield-surplus cues; the trickle lands most stardates. */
const REGEN_GAP_MS = 4000;
/** Click-free attack ramp (seconds) on short synthesized voices. */
const ATTACK_S = 0.004;
/** Warm lowpass filter for the bridge reactor hum. */
const HUM_FILTER_HZ = 210;
const HUM_FILTER_Q = 1.1;
const NOISE_BUFFER_SECONDS = 2;

let context = null;
let graph = null;
let settings = { ambience: 0.6, effects: 1, alerts: 1, muted: false };
let hum = null;
let staticBed = null;
let lastRegenAt = 0;

const ctx = () => {
  if (!context && globalThis.AudioContext) context = new AudioContext();
  if (context?.state === 'suspended') context.resume().catch(() => { /* needs a gesture */ });
  return context;
};

/** Build the bus graph once, and re-apply the stored volumes to it. */
const ensureGraph = (c) => {
  if (graph) return graph;
  let master = c.destination;
  let compressor = null;
  if (c.createDynamicsCompressor) {
    compressor = c.createDynamicsCompressor();
    compressor.threshold.value = -12;
    compressor.knee.value = 18;
    compressor.ratio.value = 6;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.15;
    compressor.connect(c.destination);
    master = compressor;
  }
  const buses = {};
  for (const bus of AUDIO_BUSES) {
    const gain = c.createGain();
    gain.gain.value = busGain(settings, bus);
    gain.connect(master);
    buses[bus] = gain;
  }
  // One shared lowpass for everything the radio carries, so a damaged receiver
  // narrows and resonates every incoming line together rather than allocating
  // throwaway filter nodes per message.
  const comms = c.createBiquadFilter();
  comms.type = 'lowpass';
  comms.frequency.value = COMMS_CLEAR_HZ;
  comms.Q.value = 0.7;
  comms.connect(buses.effects);
  graph = { buses, comms, compressor, sharedNoise: null };
  return graph;
};

/**
 * Shared 2-second white-noise buffer cached on the graph, reused across all
 * explosions, impacts, comms static, and ion-storm beds instead of allocating
 * fresh Float32Arrays per cue. Presentation randomness only — never gameplay RNG.
 */
const getNoiseBuffer = (c) => {
  const g = ensureGraph(c);
  if (g.sharedNoise) return g.sharedNoise;
  const frames = Math.max(1, Math.floor(c.sampleRate * NOISE_BUFFER_SECONDS));
  const buffer = c.createBuffer(1, frames, c.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < frames; i += 1) data[i] = Math.random() * 2 - 1;
  g.sharedNoise = buffer;
  return buffer;
};

const tearDownHum = () => {
  if (!hum) return;
  try { hum.osc.stop(); } catch { /* already stopped */ }
  try { hum.sub.stop(); } catch { /* already stopped */ }
  hum.osc.disconnect();
  hum.sub.disconnect();
  hum.filter.disconnect();
  hum.subGain.disconnect();
  hum.gain.disconnect();
  hum = null;
};

const tearDownStatic = () => {
  if (!staticBed) return;
  try { staticBed.src.stop(); } catch { /* already stopped */ }
  staticBed.src.disconnect();
  staticBed.filter.disconnect();
  staticBed.gain.disconnect();
  staticBed.panner?.disconnect();
  staticBed = null;
};

/** Tear the continuous beds down so a muted or silent war costs no nodes. */
const tearDownAmbience = () => {
  tearDownHum();
  tearDownStatic();
};

const applySettings = () => {
  if (!graph) return;
  const now = context?.currentTime ?? 0;
  for (const bus of AUDIO_BUSES) {
    const target = busGain(settings, bus);
    const param = graph.buses[bus].gain;
    if (param.setTargetAtTime) param.setTargetAtTime(target, now, 0.015);
    else param.value = target;
  }
  if (!busGain(settings, 'ambience')) tearDownAmbience();
};

/** Store validated device volumes and re-apply them. Accepts a partial update. */
export const setAudioSettings = (next) => {
  settings = { ...settings, ...(next ?? {}) };
  applySettings();
  return { ...settings };
};

export const getAudioSettings = () => ({ ...settings });

const resolvePan = ({ pan = null, point = null, win = null } = {}) => {
  if (Number.isFinite(pan)) return Math.max(-1, Math.min(1, pan));
  if (point && win) return spatialPan(point, win);
  return null;
};

const connectWithPan = (c, node, sink, pan) => {
  const clamped = Number.isFinite(pan) ? Math.max(-1, Math.min(1, pan)) : null;
  if (clamped !== null && Math.abs(clamped) > 0.001 && c.createStereoPanner) {
    const panner = c.createStereoPanner();
    panner.pan.value = clamped;
    node.connect(panner);
    panner.connect(sink);
  } else {
    node.connect(sink);
  }
};

/**
 * One short synthesized voice with a click-free attack ramp. `out` selects the
 * destination bus or shared filter (default effects); `cutoff` + optional
 * `resonance` inserts a lowpass filter in the voice chain.
 */
const tone = (c, {
  type = 'sine',
  from = 440,
  to = from,
  duration = 0.1,
  gain = 0.04,
  delay = 0,
  out = null,
  cutoff = null,
  resonance = null,
  pan = null,
}) => {
  const g = ensureGraph(c);
  const t0 = c.currentTime + delay;
  const attack = Math.min(ATTACK_S, duration * 0.25);
  const osc = c.createOscillator();
  const amp = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, t0);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), t0 + duration);
  amp.gain.setValueAtTime(0.0001, t0);
  amp.gain.linearRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  let node = osc;
  if (cutoff !== null) {
    const filter = c.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = cutoff;
    if (Number.isFinite(resonance)) filter.Q.value = resonance;
    node.connect(filter);
    node = filter;
  }
  node.connect(amp);
  connectWithPan(c, amp, out ?? g.buses.effects, pan);
  osc.start(t0);
  osc.stop(t0 + duration + 0.02);
};

/**
 * One short filtered noise burst drawing from the shared cached noise buffer,
 * shaped with a click-free attack and optional stereo pan.
 */
const noise = (c, {
  duration = 0.3,
  gain = 0.08,
  delay = 0,
  out = null,
  cutoff = null,
  resonance = null,
  pan = null,
  decay = true,
}) => {
  const g = ensureGraph(c);
  const t0 = c.currentTime + delay;
  const attack = Math.min(ATTACK_S, duration * 0.25);
  const src = c.createBufferSource();
  src.buffer = getNoiseBuffer(c);
  src.loop = true;
  const amp = c.createGain();
  amp.gain.setValueAtTime(0.0001, t0);
  amp.gain.linearRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
  if (decay) amp.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  else amp.gain.setValueAtTime(Math.max(0.0002, gain), t0 + Math.max(attack, duration - attack));
  let node = src;
  if (cutoff !== null) {
    const filter = c.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = cutoff;
    if (Number.isFinite(resonance)) filter.Q.value = resonance;
    node.connect(filter);
    node = filter;
  }
  node.connect(amp);
  connectWithPan(c, amp, out ?? g.buses.effects, pan);
  const offset = Math.random() * Math.max(0, NOISE_BUFFER_SECONDS - 0.25);
  src.start(t0, offset);
  src.stop(t0 + duration + 0.02);
};

export const stopAmbience = tearDownAmbience;

/**
 * Browser activation rules: a context created before the player has interacted is
 * born suspended and Chrome logs a refusal, so the continuous beds never create
 * one on their own — they wait for a gesture, or reuse a context a one-shot cue
 * already opened. The last requested state is kept so the hum comes up on that
 * first gesture rather than on the next render.
 */
let gestureSeen = false;
let gestureArmed = false;
let pendingAmbience = null;

const armGesture = () => {
  if (gestureArmed || typeof document === 'undefined') return;
  gestureArmed = true;
  const start = () => {
    gestureSeen = true;
    document.removeEventListener('pointerdown', start);
    document.removeEventListener('keydown', start);
    if (pendingAmbience) updateAmbience(pendingAmbience.enabled, pendingAmbience.params);
  };
  document.addEventListener('pointerdown', start);
  document.addEventListener('keydown', start);
};

/**
 * Keep the continuous beds matching the model. Called on the render cadence —
 * per stardate, event, command and camera change — never per animation frame, so
 * a parameter change costs at most a couple of `setTargetAtTime` calls.
 */
export const updateAmbience = (enabled, params = {}) => {
  const { engine = null, storm = null } = params;
  pendingAmbience = { enabled, params };
  if (!enabled || !busGain(settings, 'ambience')) { tearDownAmbience(); return; }
  const c = context ?? (gestureSeen ? ctx() : (armGesture(), null));
  if (!c) return;
  try {
    const g = ensureGraph(c);
    if (engine?.audible && engine.frequency > 0) {
      if (!hum) {
        // Warm bridge thrum: lowpass-filtered sawtooth body (~210 Hz, Q 1.1)
        // layered with a subtle sub-octave sine so the reactor reads as weight
        // rather than harsh upper-harmonic buzz.
        const osc = c.createOscillator();
        const sub = c.createOscillator();
        const filter = c.createBiquadFilter();
        const subGain = c.createGain();
        const gain = c.createGain();
        osc.type = 'sawtooth';
        osc.frequency.value = engine.frequency;
        sub.type = 'sine';
        sub.frequency.value = engine.frequency * 0.5;
        filter.type = 'lowpass';
        filter.frequency.value = HUM_FILTER_HZ;
        filter.Q.value = HUM_FILTER_Q;
        subGain.gain.value = 0.55;
        gain.gain.value = 0;
        osc.connect(filter);
        filter.connect(gain);
        sub.connect(subGain);
        subGain.connect(gain);
        gain.connect(g.buses.ambience);
        osc.start();
        sub.start();
        gain.gain.setTargetAtTime(0.026, c.currentTime, 0.4);
        hum = { osc, sub, filter, subGain, gain };
      } else {
        // Pitch is the allocation: overcharging the engines raises it, starving
        // them drops it. Glided rather than stepped so a dial change is smooth.
        hum.osc.frequency.setTargetAtTime(engine.frequency, c.currentTime, 0.25);
        hum.sub.frequency.setTargetAtTime(engine.frequency * 0.5, c.currentTime, 0.25);
      }
    } else tearDownHum();

    if (storm?.present && storm.gain > 0) {
      if (!staticBed) {
        const src = c.createBufferSource();
        src.buffer = getNoiseBuffer(c);
        src.loop = true;
        const filter = c.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.value = 900;
        filter.Q.value = 0.6;
        const gain = c.createGain();
        gain.gain.value = 0;
        src.connect(filter);
        filter.connect(gain);
        let panner = null;
        if (c.createStereoPanner) {
          panner = c.createStereoPanner();
          panner.pan.value = storm.pan;
          gain.connect(panner);
          panner.connect(g.buses.ambience);
        } else {
          gain.connect(g.buses.ambience);
        }
        src.start();
        gain.gain.setTargetAtTime(0.05 * storm.gain, c.currentTime, 0.5);
        staticBed = { src, filter, gain, panner };
      } else {
        staticBed.gain.gain.setTargetAtTime(0.05 * storm.gain, c.currentTime, 0.5);
        staticBed.panner?.pan.setTargetAtTime(storm.pan, c.currentTime, 0.3);
      }
    } else tearDownStatic();
  } catch {
    /* optional sound */
  }
};

/** Whether a comms model blocks reception outright. */
const commsBlocked = (comms) => Boolean(comms && (comms.voice === 'blocked' || comms.gain <= 0));

/** Update the shared radio lowpass filter's cutoff and resonance from the model. */
const applyCommsFilter = (g, comms) => {
  if (!comms) return null;
  g.comms.frequency.value = comms.cutoff;
  g.comms.Q.value = Number.isFinite(comms.resonance) ? comms.resonance : 0.7;
  return g.comms;
};

/**
 * Play a one-shot combat, alert, or bridge tactile cue.
 * Optional `{ comms, out, pan, point, win }`:
 *  - `comms`: routes through the shared radio filter (or silences if blocked);
 *  - `out`: explicit bus name (`'ambience' | 'effects' | 'alerts'`);
 *  - `pan` or `{ point, win }`: optional stereo positioning matching the camera.
 */
export const playEvent = (kind, enabled, { comms = null, out = null, pan = null, point = null, win = null } = {}) => {
  if (!enabled || commsBlocked(comms)) return;
  const c = ctx();
  if (!c) return;
  try {
    const g = ensureGraph(c);
    const useSharedComms = Boolean(comms && !out);
    const sink = out ? g.buses[out] : useSharedComms ? applyCommsFilter(g, comms) : null;
    const cutoff = comms && out ? comms.cutoff : null;
    const resonance = comms && out ? comms.resonance : null;
    const stereoPan = resolvePan({ pan, point, win });
    const shared = { out: sink, cutoff, resonance, pan: stereoPan };

    if (kind === 'phasers') {
      tone(c, { type: 'sawtooth', from: 900, to: 140, duration: 0.18, gain: 0.05, ...shared });
    } else if (kind === 'photons') {
      tone(c, { type: 'square', from: 130, to: 55, duration: 0.22, gain: 0.06, ...shared });
    } else if (kind === 'spread') {
      tone(c, { type: 'square', from: 150, to: 60, duration: 0.2, gain: 0.05, ...shared });
      tone(c, { type: 'sine', from: 80, to: 40, duration: 0.28, gain: 0.05, delay: 0.16, ...shared });
    } else if (kind === 'ion') {
      tone(c, { type: 'square', from: 1400, to: 300, duration: 0.16, gain: 0.04, ...shared });
    } else if (kind === 'explosion') {
      noise(c, { duration: 0.4, gain: 0.1, ...shared });
      tone(c, { type: 'sine', from: 90, to: 40, duration: 0.3, gain: 0.06, ...shared });
    } else if (kind === 'miss') {
      tone(c, { type: 'sine', from: 320, to: 220, duration: 0.08, gain: 0.02, ...shared });
    } else if (kind === 'klaxon') {
      // Two alternating wails, the way a red alert sounds rather than a beep.
      const alertBus = sink ?? g.buses.alerts;
      tone(c, { type: 'triangle', from: 440, to: 330, duration: 0.3, gain: 0.05, out: alertBus });
      tone(c, { type: 'triangle', from: 440, to: 330, duration: 0.3, gain: 0.05, delay: 0.36, out: alertBus });
    } else if (kind === 'denied') {
      // Soft low rejected-order thud: unmistakably refused without harshness.
      tone(c, { type: 'triangle', from: 165, to: 112, duration: 0.075, gain: 0.032, out: sink, cutoff: cutoff ?? 520, resonance, pan: stereoPan });
      tone(c, { type: 'triangle', from: 112, to: 82, duration: 0.085, gain: 0.022, delay: 0.045, out: sink, cutoff: cutoff ?? 440, resonance, pan: stereoPan });
    } else if (kind === 'destruction') {
      // Weighty hull-loss detonation: deep shockwave + filtered blast + metallic crunch.
      noise(c, { duration: 0.65, gain: 0.11, out: sink, cutoff: cutoff ?? 950, resonance, pan: stereoPan });
      tone(c, { type: 'sine', from: 96, to: 28, duration: 0.55, gain: 0.085, out: sink, cutoff, resonance, pan: stereoPan });
      tone(c, { type: 'sawtooth', from: 210, to: 52, duration: 0.22, gain: 0.034, delay: 0.04, out: sink, cutoff: cutoff ?? 620, resonance, pan: stereoPan });
    } else if (kind === 'surrender') {
      // Solemn two-note descending chime on the alerts bus.
      const alertBus = sink ?? g.buses.alerts;
      tone(c, { type: 'triangle', from: 520, to: 490, duration: 0.18, gain: 0.035, out: alertBus, pan: stereoPan });
      tone(c, { type: 'triangle', from: 390, to: 336, duration: 0.3, gain: 0.035, delay: 0.16, out: alertBus, pan: stereoPan });
    } else if (kind === 'tractor') {
      // Gravitic lock engagement: rising harmonic hum pulse.
      tone(c, { type: 'triangle', from: 180, to: 310, duration: 0.22, gain: 0.032, out: sink, cutoff: cutoff ?? 1200, resonance, pan: stereoPan });
      tone(c, { type: 'sine', from: 360, to: 620, duration: 0.18, gain: 0.018, delay: 0.02, out: sink, cutoff: cutoff ?? 1500, resonance, pan: stereoPan });
    } else if (kind === 'drone') {
      // Fighter bay catapult launch: brief air-whoosh + rapid ascending chirp.
      noise(c, { duration: 0.12, gain: 0.035, out: sink, cutoff: cutoff ?? 1800, resonance, pan: stereoPan });
      tone(c, { type: 'sawtooth', from: 380, to: 920, duration: 0.14, gain: 0.028, delay: 0.03, out: sink, cutoff: cutoff ?? 2200, resonance, pan: stereoPan });
    } else if (kind === 'helm') {
      // Crisp helm-turn ratchet detent.
      tone(c, { type: 'triangle', from: 340, to: 420, duration: 0.045, gain: 0.022, out: sink, cutoff: cutoff ?? 1400, resonance, pan: stereoPan });
    } else if (kind === 'stance') {
      // Two-step tactical mode-switch blip.
      tone(c, { type: 'sine', from: 460, to: 580, duration: 0.055, gain: 0.022, ...shared });
    } else if (kind === 'reactor') {
      // Subtle power-sink pip relay tick.
      tone(c, { type: 'sine', from: 620, to: 680, duration: 0.038, gain: 0.018, ...shared });
    } else if (kind === 'dockyard') {
      // Warm harmonic repair chord shimmer.
      tone(c, { type: 'sine', from: 440, to: 554, duration: 0.24, gain: 0.024, ...shared });
      tone(c, { type: 'sine', from: 659, to: 880, duration: 0.26, gain: 0.02, delay: 0.07, ...shared });
    } else if (kind === 'sensor') {
      // Soft high-register sweep identification ping.
      tone(c, { type: 'sine', from: 880, to: 1046, duration: 0.07, gain: 0.018, ...shared });
    } else {
      tone(c, { type: 'sine', from: 520, duration: 0.06, gain: 0.03, ...shared });
    }
  } catch {
    /* optional sound */
  }
};

export const playEffect = (kind, enabled, options) => playEvent(kind === 'hit' ? 'explosion' : kind, enabled, options);

/**
 * A radio chirp for incoming fleet traffic, routed through the shared `graph.comms`
 * filter with both cutoff and resonance (`Q`) driven by the model so the
 * receiver's condition is audible. Deliberately unlike the weapons cues: this is
 * a voice band, not an effect. The player's own ship's lines are not voiced here
 * — the rules already exempt them from radio damage, and they carry their own
 * weapon and impact cues.
 */
export const playComms = (enabled, comms) => {
  if (!enabled || commsBlocked(comms)) return;
  const c = ctx();
  if (!c) return;
  try {
    const g = ensureGraph(c);
    const commsOut = applyCommsFilter(g, comms) ?? g.comms;
    tone(c, { type: 'square', from: 1200, to: 900, duration: 0.05, gain: 0.02, out: commsOut });
    tone(c, { type: 'sine', from: 700, to: 520, duration: 0.09, gain: 0.022, delay: 0.06, out: commsOut });
    // Static in the gap, louder the worse the receiver — the same integrity
    // number that shortened the sentence makes the hiss between the words.
    if (comms && comms.voice === 'degraded') {
      noise(c, { duration: 0.14, gain: 0.03 * (1 - comms.reach), delay: 0.02, out: commsOut });
    }
  } catch {
    /* optional sound */
  }
};

/**
 * The voice for a blow landed on the player's own hull. Arc-struck shields, a
 * volley walking through an already-gutted arc, and internal damage are three
 * different facts and sound like three different things; internal damage is
 * duller and always centred (`pan: 0`), because it is happening inside the hull
 * you are in. Optional `{ pan, point, win }` pans exterior shield hits to match
 * the tactical view.
 */
export const playImpact = (enabled, impact, { pan = null, point = null, win = null } = {}) => {
  if (!enabled || !impact) return;
  const c = ctx();
  if (!c) return;
  try {
    const isInternal = impact.voice === 'internal' || Boolean(impact.internal);
    const stereoPan = isInternal
      ? 0
      : resolvePan({ pan: Number.isFinite(pan) ? pan : impact.pan, point, win });
    if (impact.voice === 'arc') {
      // A live arc throwing the volley: bright, with a short shimmer.
      tone(c, { type: 'triangle', from: 1800, to: 900, duration: 0.14, gain: 0.05, cutoff: impact.cutoff, pan: stereoPan });
      noise(c, { duration: 0.16, gain: 0.05, cutoff: impact.cutoff, pan: stereoPan });
    } else if (impact.voice === 'breached') {
      // The arc was already gone, so the volley walked through: hollower, and the
      // shield pool taking it sounds thinner than an arc doing its job.
      tone(c, { type: 'sine', from: 420, to: 180, duration: 0.26, gain: 0.055, cutoff: impact.cutoff, pan: stereoPan });
      noise(c, { duration: 0.3, gain: 0.045, cutoff: impact.cutoff, pan: stereoPan });
    } else if (isInternal) {
      // Dull and close: a low thud with almost no top end, and no stereo spread.
      tone(c, { type: 'sine', from: 120, to: 48, duration: 0.34, gain: 0.075, cutoff: impact.cutoff, pan: 0 });
      noise(c, { duration: 0.22, gain: 0.05, cutoff: impact.cutoff, pan: 0 });
      if (impact.crewLost > 0) {
        tone(c, { type: 'triangle', from: 300, to: 200, duration: 0.4, gain: 0.03, delay: 0.1, cutoff: 900, pan: 0 });
      }
    } else {
      // Positional damage on the total pool — a classic war, a drone, or splash.
      tone(c, { type: 'sine', from: 600, to: 260, duration: 0.18, gain: 0.05, cutoff: impact.cutoff, pan: stereoPan });
      noise(c, { duration: 0.2, gain: 0.045, cutoff: impact.cutoff, pan: stereoPan });
    }
  } catch {
    /* optional sound */
  }
};

/**
 * The shield-surplus trickle, rate-limited: the rules restore a little shield
 * power on most stardates, and cueing every one would be a metronome rather than
 * information. Ambience bus, so the ambience volume governs it.
 */
export const playRegen = (enabled, cue, now = Date.now()) => {
  if (!enabled || !cue || !busGain(settings, 'ambience')) return;
  if (now - lastRegenAt < REGEN_GAP_MS) return;
  lastRegenAt = now;
  const c = ctx();
  if (!c) return;
  try {
    const g = ensureGraph(c);
    tone(c, { type: 'sine', from: 520, to: 780, duration: 0.22, gain: 0.02, out: g.buses.ambience });
  } catch {
    /* optional sound */
  }
};
