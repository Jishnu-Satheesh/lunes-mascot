/**
 * Live motion coordinator for the LUNES mascot runtime.
 *
 * This module is independent of Three.js and the DOM (unit-testable in Node). It owns:
 *   - the six-layer live composition (ambient breath, pointer attention, expression,
 *     blink envelopes, physical hop ownership, secondary follow-through),
 *   - time-based playback of the Animation 05 clip library with bounded crossfades,
 *   - physical carry-over: an airborne arc keeps running when facial clips interrupt it,
 *   - deterministic event emission (clipstart, takeoff, apex, landing, settled, ...).
 *
 * All timing is derived from accumulated milliseconds (dt), never from frame counts or any
 * ambient/page speed factor.
 */

import {
  composeLayers, createLayerInputs, resetLayerInputs,
  type LayerInputs,
} from './compose.ts';
import { clamp, emptyPose, copyPose } from './pose.ts';
import { ClipLibrary } from './tracks.ts';
import type {
  BlinkRequest, ChannelName, ClipTrack, ComposedPose, ExpressionName, MascotEvent,
} from './types.ts';

export interface MotionOptions {
  random?: () => number;
  onEvent?: (event: MascotEvent) => void;
}

interface ActiveClip {
  clip: ClipTrack;
  /** Clip-local time in ms (unclamped; one-shots complete when >= durationMs). */
  timeMs: number;
  fadeInMs: number;
  exitFadeMs: number;
  /** Playback source tag, e.g. 'api' | 'hop' | 'reaction' | 'proximity'. */
  reason: string;
}

/** Root-height ownership carried over from an interrupted root-bearing clip. */
interface PhysicalCarry {
  clip: ClipTrack;
  timeMs: number;
  endMs: number;
  source: string;
  landingEmitted: boolean;
  settledEmitted: boolean;
}

interface Transition {
  from: ComposedPose;
  elapsedMs: number;
  durationMs: number;
}

interface BlinkPulse {
  start: number;
  rise: number;
  hold: number;
  fall: number;
  peak: number;
  left: boolean;
  right: boolean;
}

interface BlinkState {
  kind: BlinkRequest | null;
  ageMs: number;
  totalMs: number;
  pulses: BlinkPulse[];
}

export interface MotionState {
  timeMs: number;
  paused: boolean;
  expression: ExpressionName;
  activeClipId: string | null;
  activeClipTimeMs: number;
  transitionMs: number;
  carryClipId: string | null;
  carryTimeMs: number;
  rootZ: number;
  airborne: boolean;
  blinkKind: BlinkRequest | null;
  attentionActive: boolean;
  proximity: number;
  hopCount: number;
  landingCount: number;
}

const LIVE_BREATH_PERIOD_MS = 4600;
const LIVE_BREATH_AMP = 0.55;
const EXPR_TAU_MS = 170;
const GAZE_TAU_MS = 105;
const HEAD_TAU_MS = 290;
const PROX_TAU_MS = 260;
const ATTENTION_GAZE_X = 0.86;
const ATTENTION_GAZE_Y = 0.68;
const ATTENTION_TILT = 0.14;
const ATTENTION_TURN = 0.27;
const PROXIMITY_ALERT = 0.4;
const PROXIMITY_TILT = 0.26;
const PROXIMITY_LOOK_Y = 0.1;
const PROXIMITY_SQUASH = -0.1;
const PROXIMITY_NOTICE_THRESHOLD = 0.62;

function smoothstep(u: number): number {
  const x = clamp(u, 0, 1);
  return x * x * (3 - 2 * x);
}

/** Asymmetric lid envelope from Animation 05 (smooth rise, hold, smooth fall). */
export function blinkPulse(t: number, p: BlinkPulse): number {
  const end = p.start + p.rise + p.hold + p.fall;
  if (t <= p.start || t >= end) return 0;
  if (t < p.start + p.rise) return p.peak * smoothstep((t - p.start) / p.rise);
  if (t <= p.start + p.rise + p.hold) return p.peak;
  return p.peak * (1 - smoothstep((t - p.start - p.rise - p.hold) / p.fall));
}

function blinkPulses(kind: BlinkRequest, delayMs = 0): { pulses: BlinkPulse[]; totalMs: number } {
  const base = { left: true, right: true };
  if (kind === 'left') {
    const pulses = [{ ...base, right: false, start: delayMs, rise: 62, hold: 18, fall: 98, peak: 0.9 }];
    return { pulses, totalMs: delayMs + 178 };
  }
  if (kind === 'right') {
    const pulses = [{ ...base, left: false, start: delayMs, rise: 62, hold: 18, fall: 98, peak: 0.9 }];
    return { pulses, totalMs: delayMs + 178 };
  }
  if (kind === 'double') {
    const pulses = [
      { ...base, start: delayMs, rise: 64, hold: 16, fall: 92, peak: 1.0 },
      { ...base, start: delayMs + 142, rise: 64, hold: 14, fall: 96, peak: 0.92 },
    ];
    return { pulses, totalMs: delayMs + 316 };
  }
  const pulses = [{ ...base, start: delayMs, rise: 74, hold: 26, fall: 116, peak: 1.0 }];
  return { pulses, totalMs: delayMs + 216 };
}

interface SmoothedExpression {
  alertness: number;
  baseBlinkL: number;
  baseBlinkR: number;
  squashStretch: number;
  breathBias: number;
  tiltBias: number;
  turnBias: number;
  lookX: number;
  lookY: number;
  eyeOffsetLX: number;
  eyeOffsetLY: number;
  eyeOffsetRX: number;
  eyeOffsetRY: number;
}

function createSmoothedExpression(): SmoothedExpression {
  return {
    alertness: 0, baseBlinkL: 0, baseBlinkR: 0, squashStretch: 0, breathBias: 0, tiltBias: 0,
    turnBias: 0, lookX: 0, lookY: 0, eyeOffsetLX: 0, eyeOffsetLY: 0, eyeOffsetRX: 0, eyeOffsetRY: 0,
  };
}

const EXPRESSION_KEYS: (keyof SmoothedExpression)[] = [
  'alertness', 'baseBlinkL', 'baseBlinkR', 'squashStretch', 'breathBias', 'tiltBias', 'turnBias',
  'lookX', 'lookY', 'eyeOffsetLX', 'eyeOffsetLY', 'eyeOffsetRX', 'eyeOffsetRY',
];

export class MotionCoordinator {
  readonly library: ClipLibrary;
  private readonly random: () => number;
  private readonly onEvent: (event: MascotEvent) => void;

  private timeMs = 0;
  private paused = false;

  // Live layers.
  private readonly layers: LayerInputs = createLayerInputs();
  private expression: ExpressionName = 'neutral';
  private readonly expr = createSmoothedExpression();
  private readonly exprTarget = createSmoothedExpression();
  private attTargetX = 0;
  private attTargetY = 0;
  private attentionActive = false;
  private gazeX = 0;
  private gazeY = 0;
  private tiltAtt = 0;
  private turnAtt = 0;
  private proximityTarget = 0;
  private proximity = 0;
  private proximityNoticed = false;
  // Secondary damped spring (cord follow-through).
  private cordX = 0;
  private cordXv = 0;
  private cordY = 0;
  private cordYv = 0;

  // Blink scheduling.
  private nextBlinkAtMs = 0;
  private pendingBlink: { atMs: number; kind: BlinkRequest } | null = null;
  private blink: BlinkState = { kind: null, ageMs: 0, totalMs: 0, pulses: [] };
  private readonly blinkEnvelope = { left: 0, right: 0 };

  // Clip playback.
  private active: ActiveClip | null = null;
  private carry: PhysicalCarry | null = null;
  private transition: Transition | null = null;

  // Pose scratch buffers (no per-frame allocations).
  private readonly livePose: ComposedPose = emptyPose();
  private readonly clipPose: ComposedPose = emptyPose();
  private readonly targetPose: ComposedPose = emptyPose();
  private readonly fromPose: ComposedPose = emptyPose();
  private readonly outputPose: ComposedPose = emptyPose();
  private readonly lastOutput: ComposedPose = emptyPose();

  // Counters for state/diagnostics.
  private hopCount = 0;
  private landingCount = 0;

  constructor(library: ClipLibrary, options: MotionOptions = {}) {
    this.library = library;
    this.random = options.random ?? Math.random;
    this.onEvent = options.onEvent ?? (() => {});
    this.nextBlinkAtMs = 1800 + this.random() * 1600;
  }

  // -------------------------------------------------------------------------
  // Public controls

  get currentTimeMs(): number { return this.timeMs; }

  get currentPose(): Readonly<ComposedPose> { return this.outputPose; }

  getState(): MotionState {
    return {
      timeMs: this.timeMs,
      paused: this.paused,
      expression: this.expression,
      activeClipId: this.active ? this.active.clip.id : null,
      activeClipTimeMs: this.active ? this.active.timeMs : 0,
      transitionMs: this.transition ? this.transition.elapsedMs : 0,
      carryClipId: this.carry ? this.carry.clip.id : null,
      carryTimeMs: this.carry ? this.carry.timeMs : 0,
      rootZ: this.outputPose.rootZ,
      airborne: this.outputPose.rootZ > 1e-5 || (this.carry ? this.carry.timeMs < this.carry.endMs && this.sampleCarryRoot() > 0 : false),
      blinkKind: this.blink.kind,
      attentionActive: this.attentionActive,
      proximity: this.proximity,
      hopCount: this.hopCount,
      landingCount: this.landingCount,
    };
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  get isPaused(): boolean { return this.paused; }

  /** Set the expression preset. Smoothly interrupts any active clip performance (the physical
   *  hop arc is carried through until the character has landed and settled). */
  setExpression(name: ExpressionName, options: { interruptClip?: boolean } = {}): void {
    if (!(name in this.library.presets)) return;
    const changed = name !== this.expression;
    this.expression = name;
    this.updateExpressionTarget();
    if (options.interruptClip !== false && this.active) {
      this.interruptToLive(180, 'expression');
    }
    if (changed) {
      this.onEvent({ type: 'expressionchange', timeMs: this.timeMs, expression: name });
    }
  }

  getExpression(): ExpressionName { return this.expression; }

  /** Normalised attention target: x right, y up, 1 = mascot visible edge; null/NaN = neutral. */
  setAttentionTarget(x: number | null, y = 0): void {
    if (x === null || !Number.isFinite(x) || !Number.isFinite(y)) {
      if (this.attentionActive) {
        // Return-to-neutral settles with a soft blink.
        this.pendingBlink = { atMs: this.timeMs + 150, kind: 'both' };
      }
      this.attentionActive = false;
      this.attTargetX = 0;
      this.attTargetY = 0;
      return;
    }
    this.attentionActive = true;
    this.attTargetX = clamp(x, -1.6, 1.6);
    this.attTargetY = clamp(y, -1.6, 1.6);
  }

  /** Proximity 0 (far) .. 1 (close to the mascot). Drives the initiative/curiosity response. */
  setProximity(value: number): void {
    const v = clamp(Number.isFinite(value) ? value : 0, 0, 1);
    this.proximityTarget = v;
  }

  /** Queue an authored-like blink envelope (independent per eye when requested). */
  requestBlink(kind: BlinkRequest = 'both'): void {
    this.pendingBlink = { atMs: this.timeMs, kind };
  }

  /** Resolve a clip id, slug, or uppercase variant. */
  resolveClip(idOrSlug: string): ClipTrack | undefined {
    const key = idOrSlug.trim();
    if (!key) return undefined;
    const direct = this.library.byId.get(key);
    if (direct) return direct;
    const upper = key.toUpperCase().replace(/-/g, '_');
    if (this.library.byId.has(upper)) return this.library.byId.get(upper);
    const lower = key.toLowerCase();
    return this.library.clips.find((c) => c.slug === lower || c.id.toLowerCase() === lower || c.display.toLowerCase() === lower);
  }

  /** Start a clip from the library with a bounded crossfade from the current output pose. */
  playClip(idOrSlug: string, options: { fadeMs?: number; exitFadeMs?: number; reason?: string } = {}): boolean {
    const clip = this.resolveClip(idOrSlug);
    if (!clip) return false;
    this.startClip(clip, {
      fadeMs: options.fadeMs ?? 150,
      exitFadeMs: options.exitFadeMs ?? 180,
      reason: options.reason ?? 'api',
    });
    return true;
  }

  stopClip(fadeMs = 180): void {
    if (!this.active && !this.carry) return;
    this.interruptToLive(fadeMs, 'stopped');
  }

  /** Trigger the playful hop. Returns false while a hop arc is still in progress. */
  hop(): boolean {
    if (this.isHopArcActive()) return false;
    const clip = this.library.byId.get('A05_HOP_780');
    if (!clip) return false;
    this.hopCount += 1;
    this.onEvent({ type: 'hopstart', timeMs: this.timeMs, clipId: clip.id });
    this.startClip(clip, { fadeMs: 100, exitFadeMs: 140, reason: 'hop' });
    return true;
  }

  /** Click / tap reaction. */
  react(reason = 'click'): void {
    const clip = this.library.byId.get('A05_EXPR_SURPRISE_1200');
    if (!clip) return;
    this.onEvent({ type: 'reaction', timeMs: this.timeMs, reason, clipId: clip.id });
    this.startClip(clip, { fadeMs: 80, exitFadeMs: 160, reason: 'reaction' });
  }

  /** Return to the idle neutral character. */
  reset(): void {
    this.active = null;
    this.carry = null;
    this.transition = null;
    this.expression = 'neutral';
    this.updateExpressionTarget();
    for (const key of EXPRESSION_KEYS) this.expr[key] = 0;
    this.attTargetX = 0; this.attTargetY = 0; this.attentionActive = false;
    this.gazeX = 0; this.gazeY = 0; this.tiltAtt = 0; this.turnAtt = 0;
    this.proximityTarget = 0; this.proximity = 0; this.proximityNoticed = false;
    this.cordX = 0; this.cordXv = 0; this.cordY = 0; this.cordYv = 0;
    this.blink = { kind: null, ageMs: 0, totalMs: 0, pulses: [] };
    this.pendingBlink = null;
    this.nextBlinkAtMs = this.timeMs + 1800;
    copyPose(emptyPose(), this.outputPose);
    copyPose(emptyPose(), this.lastOutput);
  }

  // -------------------------------------------------------------------------
  // Internal helpers

  private updateExpressionTarget(): void {
    const preset = this.library.presets[this.expression];
    const t = this.exprTarget;
    for (const key of EXPRESSION_KEYS) t[key] = 0;
    if (!preset) return;
    const v = preset.values;
    t.alertness = v.alertness ?? 0;
    t.baseBlinkL = v.blinkL ?? 0;
    t.baseBlinkR = v.blinkR ?? 0;
    t.squashStretch = v.squashStretch ?? 0;
    t.breathBias = v.breath ?? 0;
    t.tiltBias = v.tilt ?? 0;
    t.turnBias = v.turn ?? 0;
    t.lookX = v.lookX ?? 0;
    t.lookY = v.lookY ?? 0;
    t.eyeOffsetLX = v.eyeOffsetLX ?? 0;
    t.eyeOffsetLY = v.eyeOffsetLY ?? 0;
    t.eyeOffsetRX = v.eyeOffsetRX ?? 0;
    t.eyeOffsetRY = v.eyeOffsetRY ?? 0;
  }

  private snapshotOutput(): void {
    copyPose(this.lastOutput, this.fromPose);
  }

  private beginTransition(durationMs: number): void {
    this.transition = {
      from: this.fromPose,
      elapsedMs: 0,
      durationMs: Math.max(0, durationMs),
    };
  }

  /** End time of the physical part of a root-bearing clip. */
  private physicalEndMs(clip: ClipTrack): number {
    if (!clip.rootMotion) return 0;
    const settled = clip.markers.find((m) => m.id === 'settled');
    const landing = clip.markers.find((m) => m.id === 'landing');
    if (settled) return Math.min(clip.durationMs, settled.ms);
    if (landing) return Math.min(clip.durationMs, landing.ms + 200);
    return clip.durationMs;
  }

  private markerMs(clip: ClipTrack, id: string): number | null {
    const m = clip.markers.find((mk) => mk.id === id);
    return m ? m.ms : null;
  }

  private isHopArcActive(): boolean {
    if (this.carry && this.carry.timeMs < this.carry.endMs) return true;
    if (this.active && this.active.clip.rootMotion) {
      return this.active.timeMs < this.physicalEndMs(this.active.clip);
    }
    return false;
  }

  /** Preserve an in-flight physical arc when a root-bearing clip is interrupted. */
  private captureCarry(outgoing: ActiveClip): void {
    if (!outgoing.clip.rootMotion) return;
    const endMs = this.physicalEndMs(outgoing.clip);
    if (outgoing.timeMs >= endMs) return;
    const landingMs = this.markerMs(outgoing.clip, 'landing');
    const settledMs = this.markerMs(outgoing.clip, 'settled');
    this.carry = {
      clip: outgoing.clip,
      timeMs: outgoing.timeMs,
      endMs,
      source: outgoing.reason,
      landingEmitted: landingMs !== null && outgoing.timeMs >= landingMs,
      settledEmitted: settledMs !== null && outgoing.timeMs >= settledMs,
    };
  }

  private startClip(clip: ClipTrack, opts: { fadeMs: number; exitFadeMs: number; reason: string }): void {
    if (this.active) this.captureCarry(this.active);
    this.snapshotOutput();
    this.beginTransition(opts.fadeMs);
    this.active = {
      clip,
      timeMs: 0,
      fadeInMs: opts.fadeMs,
      exitFadeMs: opts.exitFadeMs,
      reason: opts.reason,
    };
    this.onEvent({ type: 'clipstart', timeMs: this.timeMs, clipId: clip.id, reason: opts.reason });
    // Emit time-zero markers (anticipation / start).
    this.emitClipMarkers(clip, -1, 0, opts.reason);
  }

  private interruptToLive(fadeMs: number, reason: string): void {
    const outgoing = this.active;
    if (outgoing) {
      this.captureCarry(outgoing);
      this.snapshotOutput();
      this.beginTransition(fadeMs);
      this.onEvent({ type: 'clipend', timeMs: this.timeMs, clipId: outgoing.clip.id, reason });
      this.active = null;
    } else if (!this.transition) {
      this.snapshotOutput();
      this.beginTransition(fadeMs);
    }
  }

  private emitClipMarkers(clip: ClipTrack, prevMs: number, nowMs: number, reason: string): void {
    if (!clip.rootMotion) return;
    const landingMs = this.markerMs(clip, 'landing');
    const settledMs = this.markerMs(clip, 'settled');
    const takeoffMs = this.markerMs(clip, 'takeoff');
    const apexMs = this.markerMs(clip, 'apex');
    const crossed = (ms: number | null): boolean => ms !== null && prevMs < ms && ms <= nowMs;
    if (crossed(takeoffMs)) {
      this.onEvent({ type: 'takeoff', timeMs: this.timeMs, clipId: clip.id, reason });
    }
    if (crossed(apexMs)) {
      this.onEvent({ type: 'apex', timeMs: this.timeMs, clipId: clip.id, reason, rootZ: this.outputPose.rootZ });
    }
    if (crossed(landingMs)) {
      this.landingCount += 1;
      this.onEvent({ type: 'landing', timeMs: this.timeMs, clipId: clip.id, reason, rootZ: 0 });
    }
    if (crossed(settledMs)) {
      this.onEvent({ type: 'settled', timeMs: this.timeMs, clipId: clip.id, reason, rootZ: 0 });
    }
  }

  private sampleCarryRoot(): number {
    if (!this.carry) return 0;
    const c = this.carry;
    return sampleScalar(c.clip, c.timeMs, 'root');
  }

  private advanceCarry(dtMs: number): void {
    if (!this.carry) return;
    const c = this.carry;
    c.timeMs = Math.min(c.endMs, c.timeMs + dtMs);
    const landingMs = this.markerMs(c.clip, 'landing');
    const settledMs = this.markerMs(c.clip, 'settled');
    if (!c.landingEmitted && landingMs !== null && c.timeMs >= landingMs) {
      c.landingEmitted = true;
      this.landingCount += 1;
      this.onEvent({ type: 'landing', timeMs: this.timeMs, clipId: c.clip.id, reason: c.source, rootZ: 0 });
    }
    if (!c.settledEmitted && settledMs !== null && c.timeMs >= settledMs) {
      c.settledEmitted = true;
      this.onEvent({ type: 'settled', timeMs: this.timeMs, clipId: c.clip.id, reason: c.source, rootZ: 0 });
    }
    if (c.timeMs >= c.endMs) {
      // If no 'settled' marker exists, the physical end is the settle point.
      if (settledMs === null) {
        this.onEvent({ type: 'settled', timeMs: this.timeMs, clipId: c.clip.id, reason: c.source, rootZ: 0 });
      }
      this.carry = null;
      // Release physical ownership with a short bounded crossfade so squash never pops.
      if (!this.active) {
        this.snapshotOutput();
        this.beginTransition(140);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Per-frame update

  update(dtMs: number): void {
    if (this.paused) return;
    const dt = clamp(Number.isFinite(dtMs) ? dtMs : 0, 0, 100);
    this.timeMs += dt;

    this.updateBlink(dt);
    this.updateAttributionSprings(dt);

    // Compute the live layered pose (used directly or as the crossfade target).
    this.composeLivePose(dt);

    // Compute the clip target pose, if any.
    let usingClip = false;
    if (this.active) {
      const a = this.active;
      const prev = a.timeMs;
      a.timeMs += dt;
      let carryEnded = false;
      if (this.carry) {
        this.advanceCarry(dt);
        if (!this.carry) carryEnded = true;
      }
      this.emitClipMarkers(a.clip, prev, Math.min(a.timeMs, a.clip.durationMs), a.reason);
      if (a.clip.loop) {
        a.timeMs %= a.clip.durationMs;
        usingClip = true;
      } else if (a.timeMs >= a.clip.durationMs) {
        // Sample the final pose before completing.
        this.library.sample(a.clip, a.clip.durationMs, this.targetPose);
        this.applyPhysicalCarry(this.targetPose);
        usingClip = true;
        this.finishClip(this.targetPose, a);
      } else {
        usingClip = true;
        if (carryEnded) {
          // Physical ownership released mid-clip: crossfade so squash cannot pop.
          this.snapshotOutput();
          this.beginTransition(140);
        }
      }
    } else if (this.carry) {
      this.advanceCarry(dt);
    }

    if (usingClip && this.active) {
      this.library.sample(this.active.clip, this.active.timeMs, this.targetPose);
      this.applyPhysicalCarry(this.targetPose);
    } else if (usingClip) {
      // Completion frame: targetPose already holds the final clip pose.
      this.applyPhysicalCarry(this.targetPose);
    } else {
      copyPose(this.livePose, this.targetPose);
      this.applyPhysicalCarry(this.targetPose);
    }

    // Crossfade from the captured output pose to the current target pose.
    if (this.transition) {
      const tr = this.transition;
      tr.elapsedMs += dt;
      const u = tr.durationMs <= 0 ? 1 : clamp(tr.elapsedMs / tr.durationMs, 0, 1);
      const w = smoothstep(u);
      lerpPose(tr.from, this.targetPose, w, this.outputPose);
      if (u >= 1) this.transition = null;
    } else {
      copyPose(this.targetPose, this.outputPose);
    }
    // Physical carry has absolute ownership of root height: a facial crossfade must never
    // pull the character back toward the ground while the authored arc is still airborne.
    if (this.carry) {
      const root = Math.max(0, sampleScalar(this.carry.clip, this.carry.timeMs, 'root'));
      const squash = clamp(sampleScalar(this.carry.clip, this.carry.timeMs, 'squashStretch'), -1, 1);
      this.outputPose.rootZ = Math.max(this.outputPose.rootZ, root);
      this.outputPose.squashStretch = squash;
    }
    copyPose(this.outputPose, this.lastOutput);
  }

  private finishClip(finalPose: ComposedPose, a: ActiveClip): void {
    const ended = a.clip;
    this.onEvent({ type: 'clipend', timeMs: this.timeMs, clipId: ended.id, reason: a.reason });
    if (ended.endPreset) {
      if (ended.endPreset !== this.expression) {
        this.expression = ended.endPreset;
        this.updateExpressionTarget();
        this.onEvent({ type: 'expressionchange', timeMs: this.timeMs, expression: this.expression });
      }
      // The held end pose is reached during the exit crossfade; snap the live expression
      // state to the preset so the fade lands exactly on the documented hold.
      for (const key of EXPRESSION_KEYS) this.expr[key] = this.exprTarget[key];
    }
    // Capture the overlay-weighted pose that was just displayed as the fade origin.
    copyPose(finalPose, this.fromPose);
    this.transition = {
      from: this.fromPose,
      elapsedMs: 0,
      durationMs: a.exitFadeMs,
    };
    this.active = null;
  }

  private applyPhysicalCarry(pose: ComposedPose): void {
    if (!this.carry) return;
    const t = this.carry.timeMs;
    const root = Math.max(0, sampleScalar(this.carry.clip, t, 'root'));
    const squash = sampleScalar(this.carry.clip, t, 'squashStretch');
    pose.rootZ = Math.max(pose.rootZ, root);
    pose.squashStretch = clamp(squash, -1, 1);
  }

  private updateBlink(dt: number): void {
    // Pending (queued) blinks.
    if (this.pendingBlink && this.timeMs >= this.pendingBlink.atMs) {
      const { pulses, totalMs } = blinkPulses(this.pendingBlink.kind);
      this.blink = { kind: this.pendingBlink.kind, ageMs: 0, totalMs, pulses };
      this.pendingBlink = null;
    }
    // Autonomous blinks only while the live layers are visible (idle / no clip).
    if (!this.active && !this.carry && !this.pendingBlink && this.timeMs >= this.nextBlinkAtMs) {
      const r = this.random();
      const kind: BlinkRequest = r < 0.72 ? 'both' : r < 0.84 ? 'left' : r < 0.96 ? 'right' : 'double';
      const { pulses, totalMs } = blinkPulses(kind);
      this.blink = { kind, ageMs: 0, totalMs, pulses };
      this.onEvent({ type: 'reaction', timeMs: this.timeMs, reason: 'blink-' + kind });
      this.nextBlinkAtMs = this.timeMs + 2700 + this.random() * 2800;
    }
    // Advance the active blink envelope.
    if (this.blink.kind) {
      this.blink.ageMs += dt;
      let l = 0;
      let r = 0;
      for (const p of this.blink.pulses) {
        const v = blinkPulse(this.blink.ageMs, p);
        if (p.left && v > l) l = v;
        if (p.right && v > r) r = v;
      }
      this.blinkEnvelope.left = clamp(l, 0, 1);
      this.blinkEnvelope.right = clamp(r, 0, 1);
      if (this.blink.ageMs >= this.blink.totalMs) {
        this.blink = { kind: null, ageMs: 0, totalMs: 0, pulses: [] };
        this.blinkEnvelope.left = 0;
        this.blinkEnvelope.right = 0;
      }
    } else {
      this.blinkEnvelope.left = 0;
      this.blinkEnvelope.right = 0;
    }
  }

  private updateAttributionSprings(dt: number): void {
    const k = 1 - Math.exp(-dt / EXPR_TAU_MS);
    for (const key of EXPRESSION_KEYS) {
      this.expr[key] += (this.exprTarget[key] - this.expr[key]) * k;
    }
    const kg = 1 - Math.exp(-dt / GAZE_TAU_MS);
    const kh = 1 - Math.exp(-dt / HEAD_TAU_MS);
    const kp = 1 - Math.exp(-dt / PROX_TAU_MS);

    // Previous proximity for notice detection.
    const wasNear = this.proximity >= PROXIMITY_NOTICE_THRESHOLD;
    this.proximity += (this.proximityTarget - this.proximity) * kp;
    const isNear = this.proximity >= PROXIMITY_NOTICE_THRESHOLD;
    if (!wasNear && isNear && !this.proximityNoticed) {
      this.proximityNoticed = true;
      this.pendingBlink = { atMs: this.timeMs + 90, kind: 'both' };
      this.onEvent({ type: 'reaction', timeMs: this.timeMs, reason: 'proximity-curiosity' });
    } else if (!isNear && this.proximity < 0.35) {
      this.proximityNoticed = false;
    }

    const tx = this.attentionActive ? this.attTargetX : 0;
    const ty = this.attentionActive ? this.attTargetY : 0;
    this.gazeX += (tx - this.gazeX) * kg;
    this.gazeY += (ty - this.gazeY) * kg;
    this.tiltAtt += (tx * ATTENTION_TILT - this.tiltAtt) * kh;
    this.turnAtt += (tx * ATTENTION_TURN - this.turnAtt) * kh;

    // Secondary damped spring (units: control channel per second^2).
    const dtS = dt / 1000;
    const targetCordX = clamp(-0.8 * this.turnAtt, -1, 1);
    const targetCordY = clamp(-0.22 * this.gazeY - 0.12 * (this.proximityTarget - this.proximity), -1, 1);
    const stiffness = 110;
    const damping = 13;
    this.cordXv += ((targetCordX - this.cordX) * stiffness - this.cordXv * damping) * dtS;
    this.cordX += this.cordXv * dtS;
    this.cordYv += ((targetCordY - this.cordY) * stiffness - this.cordYv * damping) * dtS;
    this.cordY += this.cordYv * dtS;
    this.cordX = clamp(this.cordX, -1, 1);
    this.cordY = clamp(this.cordY, -1, 1);
  }

  private composeLivePose(dt: number): void {
    const l = this.layers;
    resetLayerInputs(l);
    const t = this.timeMs / 1000;

    // 1. Ambient: live idle breath, 4.6 s period, ±0.55.
    l.ambient.breath = LIVE_BREATH_AMP * Math.sin((2 * Math.PI * this.timeMs) / LIVE_BREATH_PERIOD_MS);

    const prox = clamp(this.proximity, 0, 1);
    const e = this.expr;

    // 2. Attention: pointer gaze + head follow, biased by expression and proximity.
    l.attention.lookX = clamp(this.gazeX * ATTENTION_GAZE_X + e.lookX, -1, 1);
    l.attention.lookY = clamp(this.gazeY * ATTENTION_GAZE_Y + e.lookY + PROXIMITY_LOOK_Y * prox, -1, 1);
    l.attention.eyeOffsetLX = clamp(e.eyeOffsetLX, -1, 1);
    l.attention.eyeOffsetLY = clamp(e.eyeOffsetLY, -1, 1);
    l.attention.eyeOffsetRX = clamp(e.eyeOffsetRX, -1, 1);
    l.attention.eyeOffsetRY = clamp(e.eyeOffsetRY, -1, 1);
    l.attention.tilt = clamp(this.tiltAtt, -1, 1);
    l.attention.turn = clamp(this.turnAtt, -1, 1);

    // 3. Expression (+ proximity curiosity bias): alertness, base lids, posture, breath bias.
    l.expression.alertness = clamp(e.alertness + PROXIMITY_ALERT * prox, -1, 1);
    l.expression.baseBlinkL = clamp(e.baseBlinkL, 0, 1);
    l.expression.baseBlinkR = clamp(e.baseBlinkR, 0, 1);
    l.expression.squashStretch = clamp(e.squashStretch + PROXIMITY_SQUASH * prox, -1, 1);
    l.expression.breathBias = e.breathBias;
    l.expression.tiltBias = clamp(e.tiltBias + PROXIMITY_TILT * prox, -1, 1);
    l.expression.turnBias = clamp(e.turnBias, -1, 1);

    // 4. Blink: independent left/right envelopes composed with the closure formula.
    l.blink.envL = this.blinkEnvelope.left;
    l.blink.envR = this.blinkEnvelope.right;

    // 5. Physical: live layers never carry ROOT height; squash comes from expression.
    l.physical.rootZ = 0;
    l.physical.squashWeight = 0;

    // 6. Secondary: monocle follow + damped cord bend.
    l.secondary.monocleFollow = clamp(0.35 * this.gazeY - 0.25 * prox, -1, 1);
    l.secondary.cordBendX = this.cordX;
    l.secondary.cordBendY = this.cordY;

    // composeLayers applies the bounded blink closure formula:
    // closure = baseClosure + (1 - baseClosure) * envelope.
    composeLayers(l, this.livePose);
    void t;
    void dt;
  }
}

/** Sample a scalar (16 channels or rootZ) from a clip at time t (linear interpolation, clamped). */
function sampleScalar(clip: ClipTrack, timeMs: number, key: ChannelName | 'root'): number {
  const times = clip.timesMs;
  const n = times.length;
  const t = clamp(timeMs, 0, clip.durationMs);
  let lo = 0;
  let hi = n - 1;
  if (t <= times[0]) { lo = 0; hi = 0; }
  else if (t >= times[n - 1]) { lo = n - 1; hi = n - 1; }
  else {
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid; else hi = mid;
    }
  }
  const arr = key === 'root' ? clip.rootZ : clip.samples[key as ChannelName];
  const span = times[hi] - times[lo];
  const u = span > 0 ? (t - times[lo]) / span : 0;
  return arr[lo] + (arr[hi] - arr[lo]) * u;
}

/** Bounded convex blend of complete poses. */
export function lerpPose(a: Readonly<ComposedPose>, b: Readonly<ComposedPose>, w: number, out: ComposedPose): ComposedPose {
  const t = clamp(w, 0, 1);
  out.lookX = a.lookX + (b.lookX - a.lookX) * t;
  out.lookY = a.lookY + (b.lookY - a.lookY) * t;
  out.eyeOffsetLX = a.eyeOffsetLX + (b.eyeOffsetLX - a.eyeOffsetLX) * t;
  out.eyeOffsetLY = a.eyeOffsetLY + (b.eyeOffsetLY - a.eyeOffsetLY) * t;
  out.eyeOffsetRX = a.eyeOffsetRX + (b.eyeOffsetRX - a.eyeOffsetRX) * t;
  out.eyeOffsetRY = a.eyeOffsetRY + (b.eyeOffsetRY - a.eyeOffsetRY) * t;
  out.blinkL = a.blinkL + (b.blinkL - a.blinkL) * t;
  out.blinkR = a.blinkR + (b.blinkR - a.blinkR) * t;
  out.alertness = a.alertness + (b.alertness - a.alertness) * t;
  out.breath = a.breath + (b.breath - a.breath) * t;
  out.squashStretch = a.squashStretch + (b.squashStretch - a.squashStretch) * t;
  out.tilt = a.tilt + (b.tilt - a.tilt) * t;
  out.turn = a.turn + (b.turn - a.turn) * t;
  out.monocleFollow = a.monocleFollow + (b.monocleFollow - a.monocleFollow) * t;
  out.cordBendX = a.cordBendX + (b.cordBendX - a.cordBendX) * t;
  out.cordBendY = a.cordBendY + (b.cordBendY - a.cordBendY) * t;
  out.rootZ = Math.max(0, a.rootZ + (b.rootZ - a.rootZ) * t);
  return out;
}

/** Convenience wrapper used by tests and integrations. */
export function createMotion(library: ClipLibrary, options?: MotionOptions): MotionCoordinator {
  return new MotionCoordinator(library, options);
}
