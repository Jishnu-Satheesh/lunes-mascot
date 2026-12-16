/**
 * Controller / composition unit tests (no DOM, no WebGL): clip library, six-layer live
 * composition, blink closure, hop physical ownership, interruption carry, pointer attention,
 * proximity curiosity and deterministic time-based playback.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BLINK_FORMULA, composeLayers, createLayerInputs, blinkClosure,
} from '../src/runtime/compose.ts';
import { MotionCoordinator, blinkPulse, lerpPose } from '../src/runtime/motion.ts';
import { emptyPose, createRigPose, evaluatePose } from '../src/runtime/pose.ts';
import { ClipLibrary, resolveClipTime, sampleChannel } from '../src/runtime/tracks.ts';
import type { ClipPack, ComposedPose, MascotEvent } from '../src/runtime/types.ts';

const here = new URL('.', import.meta.url);
const pack = JSON.parse(readFileSync(new URL('../public/assets/lunes-clips-v1.json', here), 'utf8')) as ClipPack;

function makeMotion(seed = 0.5) {
  const library = new ClipLibrary(pack);
  const events: MascotEvent[] = [];
  let tick = 0;
  const random = () => {
    tick += 1;
    return (seed + tick * 0.137) % 1;
  };
  const motion = new MotionCoordinator(library, {
    random,
    onEvent: (e) => events.push(e),
  });
  return { library, motion, events };
}

function advance(motion: MotionCoordinator, ms: number, stepMs = 10): void {
  let remaining = ms;
  while (remaining > 1e-9) {
    const dt = Math.min(stepMs, remaining);
    motion.update(dt);
    remaining -= dt;
  }
}

test('clip pack contract: 36 clips, 30 one-shot/loop clips + 6 holds, 16 channels + rootZ', () => {
  assert.equal(pack.clips.length, 36);
  const holds = pack.clips.filter((c) => c.layer === 'Held pose');
  assert.equal(holds.length, 6);
  for (const clip of pack.clips) {
    assert.equal(clip.timesMs.length, clip.frames, `${clip.id} frame count`);
    assert.equal(clip.rootZ.length, clip.frames, `${clip.id} root track`);
    for (const ch of pack.channels) {
      assert.equal(clip.samples[ch].length, clip.frames, `${clip.id}/${ch}`);
    }
  }
  assert.equal(pack.authoringFps, 60);
  assert.equal(pack.interpolation.toLowerCase(), 'linear');
});

test('clip sampling: linear interpolation, clamped one-shots, wrapped loops', () => {
  const library = new ClipLibrary(pack);
  const hop = library.get('A05_HOP_780');
  assert.ok(hop);
  const times = [0, 10, 20];
  const values = [0, 1, 2];
  assert.equal(sampleChannel(times, values, -5), 0);
  assert.equal(sampleChannel(times, values, 5), 0.5);
  assert.equal(sampleChannel(times, values, 15), 1.5);
  assert.equal(sampleChannel(times, values, 30), 2);
  const loop = library.get('A05_IDLE_4600');
  assert.ok(loop?.loop);
  assert.equal(resolveClipTime(loop, 4700), 100);
  assert.equal(resolveClipTime(loop, -100), 4500);
  assert.equal(resolveClipTime(hop!, 900), 780);
  // Authored sample parity at node times.
  const out = emptyPose();
  const idx = 12;
  library.sample(hop!, hop!.timesMs[idx], out);
  assert.equal(out.rootZ, hop!.rootZ[idx]);
  for (const ch of pack.channels) assert.equal(out[ch], hop!.samples[ch][idx]);
});

test('six-layer composition: explicit ownership and bounded outputs', () => {
  const l = createLayerInputs();
  l.ambient.breath = 0.4;
  l.expression.breathBias = 0.2;
  l.attention.lookX = 4; // out of range input must clamp
  l.expression.tiltBias = 0.5;
  l.attention.tilt = 0.9;
  l.expression.baseBlinkL = 0.45;
  l.blink.envL = 0.5;
  l.expression.baseBlinkR = 1.0;
  l.blink.envR = 0.8;
  l.expression.squashStretch = 0.8;
  l.physical.squashStretch = -0.5;
  l.physical.squashWeight = 0.25;
  l.physical.rootZ = -3;
  l.secondary.monocleFollow = 8;
  l.secondary.cordBendX = -2;
  const out = emptyPose();
  composeLayers(l, out);
  assert.ok(Math.abs(out.breath - 0.6) < 1e-12);
  assert.equal(out.lookX, 1);
  assert.equal(out.tilt, 1);
  assert.equal(out.blinkL, blinkClosure(0.45, 0.5));
  assert.ok(Math.abs(out.blinkL - 0.725) < 1e-12);
  // Base closure 1 stays fully closed regardless of envelope.
  assert.equal(out.blinkR, 1);
  // Physical squash is a bounded convex blend over expression squash.
  assert.ok(Math.abs(out.squashStretch - (0.8 * 0.75 + -0.5 * 0.25)) < 1e-12);
  assert.equal(out.rootZ, 0);
  assert.equal(out.monocleFollow, 1);
  assert.equal(out.cordBendX, -1);
  assert.equal(BLINK_FORMULA, 'closure = baseClosure + (1 - baseClosure) * blinkEnvelope');
  // Formula boundary values.
  assert.equal(blinkClosure(0, 0), 0);
  assert.equal(blinkClosure(0, 1), 1);
  assert.equal(blinkClosure(1, 1), 1);
  assert.equal(blinkClosure(0.3, 0), 0.3);
});

test('convex pose blending stays bounded', () => {
  const a = emptyPose();
  const b = emptyPose();
  a.rootZ = 0.3; b.rootZ = 0.1;
  a.squashStretch = 1; b.squashStretch = -1;
  a.blinkL = 0; b.blinkL = 1;
  const out = emptyPose();
  lerpPose(a, b, 0.25, out);
  assert.ok(Math.abs(out.rootZ - 0.25) < 1e-12);
  assert.ok(Math.abs(out.squashStretch - 0.5) < 1e-12);
  assert.ok(Math.abs(out.blinkL - 0.25) < 1e-12);
  lerpPose(a, b, 5, out);
  assert.equal(out.squashStretch, -1);
});

test('hop plays A05_HOP_780: markers at 110/345/580/780 ms and root peak 0.299864 BU', () => {
  const { motion, events } = makeMotion();
  assert.equal(motion.hop(), true);
  assert.equal(motion.hop(), false, 'second hop refused while arc is in flight');
  const hopstart = events.find((e) => e.type === 'hopstart');
  assert.ok(hopstart);
  assert.equal(hopstart.clipId, 'A05_HOP_780');

  let peak = 0;
  let peakTime = 0;
  let t = 0;
  const step = 1000 / 60;
  for (let i = 0; i < 70; i++) {
    motion.update(step);
    t += step;
    const z = motion.currentPose.rootZ;
    if (z > peak) { peak = z; peakTime = t; }
  }
  const types = events.map((e) => e.type);
  assert.ok(types.includes('takeoff'));
  assert.ok(types.includes('apex'));
  assert.ok(types.includes('landing'));
  assert.ok(types.includes('settled'));
  assert.ok(types.includes('clipend'));
  const takeoff = events.find((e) => e.type === 'takeoff')!;
  const apex = events.find((e) => e.type === 'apex')!;
  const landing = events.find((e) => e.type === 'landing')!;
  const settled = events.find((e) => e.type === 'settled')!;
  assert.ok(Math.abs(takeoff.timeMs - 110) <= step, `takeoff at ${takeoff.timeMs}`);
  assert.ok(Math.abs(apex.timeMs - 345) <= step, `apex at ${apex.timeMs}`);
  assert.ok(Math.abs(landing.timeMs - 580) <= step, `landing at ${landing.timeMs}`);
  assert.ok(Math.abs(settled.timeMs - 780) <= step, `settled at ${settled.timeMs}`);
  assert.ok(peak > 0.295 && peak < 0.3005, `root peak ${peak}`);
  assert.ok(Math.abs(peakTime - 350) <= 25, `peak time ${peakTime}`);
  // After the clip ends the character is grounded and available again.
  assert.equal(motion.currentPose.rootZ, 0);
  assert.equal(events.filter((e) => e.type === 'landing').length, 1);
  assert.equal(motion.hop(), true, 'hop available again after settle');
});

test('facial reaction cannot cancel the airborne hop arc; landing still fires once', () => {
  const { motion, events } = makeMotion();
  assert.equal(motion.hop(), true);
  advance(motion, 290, 10); // mid-air, before apex
  assert.ok(motion.currentPose.rootZ > 0.2, 'airborne before interruption');
  motion.react('click'); // plays the surprise expression clip
  assert.equal(motion.getState().activeClipId, 'A05_EXPR_SURPRISE_1200');
  assert.equal(motion.getState().carryClipId, 'A05_HOP_780');

  let maxAfterInterrupt = 0;
  let airborneAtLanding = false;
  let sawLanding = false;
  for (let i = 0; i < 60; i++) {
    motion.update(10);
    const z = motion.currentPose.rootZ;
    if (z > maxAfterInterrupt) maxAfterInterrupt = z;
    if (!sawLanding && events.some((e) => e.type === 'landing')) {
      sawLanding = true;
      airborneAtLanding = z > 0;
    }
  }
  assert.ok(maxAfterInterrupt > 0.25, `arc continues after interruption (max ${maxAfterInterrupt})`);
  assert.ok(sawLanding, 'landing event fires after interruption');
  assert.equal(events.filter((e) => e.type === 'landing').length, 1);
  assert.equal(events.filter((e) => e.type === 'settled').length, 1);
  assert.equal(motion.getState().carryClipId, null);
  advance(motion, 1400, 10);
  assert.equal(motion.currentPose.rootZ, 0);
  assert.equal(motion.getState().activeClipId, null);
  // landing event fires around 580 ms from the original takeoff, not reset by the reaction.
  const landing = events.find((e) => e.type === 'landing')!;
  assert.ok(Math.abs(landing.timeMs - 580) <= 20, `landing at ${landing.timeMs}`);
});

test('setExpression interrupts clip performance but preserves an in-flight hop arc', () => {
  const { motion, events } = makeMotion();
  motion.hop();
  advance(motion, 250, 10);
  motion.setExpression('surprised');
  assert.equal(motion.getExpression(), 'surprised');
  assert.equal(motion.getState().activeClipId, null);
  assert.equal(motion.getState().carryClipId, 'A05_HOP_780');
  let maxZ = 0;
  for (let i = 0; i < 70; i++) {
    motion.update(10);
    maxZ = Math.max(maxZ, motion.currentPose.rootZ);
  }
  assert.ok(maxZ > 0.29, `arc peak retained after expression interruption (${maxZ})`);
  assert.equal(events.filter((e) => e.type === 'landing').length, 1);
  assert.equal(events.filter((e) => e.type === 'settled').length, 1);
  assert.ok(motion.currentPose.rootZ === 0);
  // Expression bias has settled into the live pose.
  assert.ok(motion.currentPose.alertness > 0.4);
});

test('A05_INTERRUPT_HOP_EXPRESSION_1400 keeps root arc after its authored interrupt marker', () => {
  const { motion, events } = makeMotion();
  assert.equal(motion.playClip('A05_INTERRUPT_HOP_EXPRESSION_1400', { fadeMs: 0 }), true);
  let sawInterrupt = false;
  let maxZAfterInterrupt = 0;
  let landingAt = 0;
  for (let i = 0; i < 160; i++) {
    motion.update(10);
    const t = motion.getState().activeClipTimeMs;
    if (t >= 300 && t < 780) sawInterrupt = true;
    if (sawInterrupt && t >= 300 && t <= 780) {
      maxZAfterInterrupt = Math.max(maxZAfterInterrupt, motion.currentPose.rootZ);
    }
    if (!landingAt && events.some((e) => e.type === 'landing')) landingAt = i * 10 + 10;
  }
  assert.ok(sawInterrupt);
  assert.ok(maxZAfterInterrupt > 0.25, `clip root continues after interrupt marker (${maxZAfterInterrupt})`);
  assert.ok(Math.abs(landingAt - 580) <= 20, `clip landing at ${landingAt}`);
  assert.equal(events.filter((e) => e.type === 'landing').length, 1);
});

test('pointer attention: gaze follows target, reverses smoothly, returns to neutral with blink', () => {
  const { motion, events } = makeMotion();
  motion.setAttentionTarget(1, 0.5);
  advance(motion, 700, 10);
  const right = motion.currentPose.lookX;
  const tiltRight = motion.currentPose.tilt;
  const turnRight = motion.currentPose.turn;
  assert.ok(right > 0.6, `lookX right ${right}`);
  assert.ok(tiltRight > 0.08, `tilt right ${tiltRight}`);
  assert.ok(turnRight > 0.15, `turn right ${turnRight}`);
  // Gaze reaches the target within a few frames and never exceeds bounds.
  assert.ok(right <= 1);
  motion.setAttentionTarget(-1, -0.5);
  advance(motion, 260, 10);
  const mid = motion.currentPose.lookX;
  assert.ok(mid < 0.35 && mid > -0.75, `reversal is smoothed (mid ${mid})`);
  advance(motion, 900, 10);
  assert.ok(motion.currentPose.lookX < -0.6, `lookX left ${motion.currentPose.lookX}`);
  assert.ok(motion.currentPose.tilt < -0.08);
  // Return to neutral: settles to near zero and queues a soft blink.
  motion.setAttentionTarget(null);
  advance(motion, 1600, 10);
  assert.ok(Math.abs(motion.currentPose.lookX) < 0.02, `lookX neutral ${motion.currentPose.lookX}`);
  assert.ok(Math.abs(motion.currentPose.turn) < 0.015);
  assert.ok(events.some((e) => e.type === 'reaction' && e.reason?.startsWith('blink-')));
  // Invalid targets behave like neutral.
  motion.setAttentionTarget(NaN, 0);
  assert.equal(motion.getState().attentionActive, false);
});

test('proximity curiosity: notice once, bias expression, release resets', () => {
  const { motion, events } = makeMotion(0.2);
  motion.setProximity(1);
  advance(motion, 900, 10);
  const state = motion.getState();
  assert.ok(state.proximity > 0.9, `proximity ${state.proximity}`);
  const notice = events.filter((e) => e.type === 'reaction' && e.reason === 'proximity-curiosity');
  assert.equal(notice.length, 1);
  assert.ok(motion.currentPose.alertness > 0.25, `curiosity alertness ${motion.currentPose.alertness}`);
  assert.ok(motion.currentPose.tilt > 0.1, `curiosity tilt ${motion.currentPose.tilt}`);
  assert.ok(motion.currentPose.squashStretch < -0.03, `curiosity squash ${motion.currentPose.squashStretch}`);
  advance(motion, 800, 10);
  assert.equal(events.filter((e) => e.type === 'reaction' && e.reason === 'proximity-curiosity').length, 1);
  motion.setProximity(0);
  advance(motion, 1600, 10);
  assert.ok(motion.currentPose.alertness < 0.04);
  motion.setProximity(1);
  advance(motion, 900, 10);
  assert.equal(events.filter((e) => e.type === 'reaction' && e.reason === 'proximity-curiosity').length, 2);
});

test('independent blinks: envelopes are per-eye and do not exceed full closure', () => {
  const { motion } = makeMotion(0.99);
  motion.requestBlink('left');
  let maxL = 0;
  let maxR = 0;
  for (let i = 0; i < 40; i++) {
    motion.update(8);
    maxL = Math.max(maxL, motion.currentPose.blinkL);
    maxR = Math.max(maxR, motion.currentPose.blinkR);
  }
  assert.ok(maxL > 0.85, `left blink closes (${maxL})`);
  assert.equal(maxR, 0, 'right eye stays open for a left-only blink');
  motion.requestBlink('right');
  maxL = 0; maxR = 0;
  for (let i = 0; i < 40; i++) {
    motion.update(8);
    maxL = Math.max(maxL, motion.currentPose.blinkL);
    maxR = Math.max(maxR, motion.currentPose.blinkR);
  }
  assert.ok(maxR > 0.85, `right blink closes (${maxR})`);
  assert.equal(maxL, 0, 'left eye stays open for a right-only blink');
  motion.requestBlink('both');
  let bothMax = 0;
  for (let i = 0; i < 50; i++) { motion.update(8); bothMax = Math.max(bothMax, motion.currentPose.blinkL, motion.currentPose.blinkR); }
  assert.ok(bothMax > 0.99 && bothMax <= 1);
  const pulse = { start: 0, rise: 62, hold: 18, fall: 98, peak: 0.9, left: true, right: true };
  assert.equal(blinkPulse(0, pulse), 0);
  assert.ok(Math.abs(blinkPulse(80, pulse) - 0.9) < 1e-12);
  assert.equal(blinkPulse(178, pulse), 0);
});

test('expression presets and clip end presets', () => {
  const { motion, events } = makeMotion();
  motion.setExpression('focused');
  advance(motion, 1200, 10);
  assert.ok(motion.currentPose.blinkL > 0.4, 'focused preset applies base lid closure');
  // Discovery clip snaps expression to its held end preset at completion.
  assert.equal(motion.playClip('A05_EXPR_DISCOVERY_1600', { fadeMs: 120 }), true);
  advance(motion, 1800, 10);
  assert.equal(motion.getExpression(), 'discovery');
  assert.ok(events.some((e) => e.type === 'expressionchange' && e.expression === 'discovery'));
  assert.equal(motion.playClip('A05_FAREWELL_1100', { fadeMs: 120 }), true);
  advance(motion, 1300, 10);
  assert.equal(motion.getExpression(), 'farewell');
  assert.equal(motion.playClip('does-not-exist'), false);
  assert.equal(motion.playClip('A05_HOP_780'.toLowerCase(), { fadeMs: 0 }), true, 'case-insensitive id');
});

test('clip crossfade is smooth and bounded; pause freezes the controller clock', () => {
  const { motion } = makeMotion(0.1);
  motion.playClip('A05_EXPR_CURIOUS_1900', { fadeMs: 160 });
  advance(motion, 600, 10);
  motion.playClip('A05_EXPR_SURPRISE_1200', { fadeMs: 120 });
  let prev = { ...motion.currentPose } as ComposedPose;
  let maxJump = 0;
  for (let i = 0; i < 30; i++) {
    motion.update(10);
    for (const key of ['lookX', 'lookY', 'alertness', 'squashStretch', 'tilt', 'turn', 'blinkL', 'rootZ'] as const) {
      const jump = Math.abs(motion.currentPose[key] - prev[key]);
      if (jump > maxJump) maxJump = jump;
    }
    prev = { ...motion.currentPose } as ComposedPose;
  }
  assert.ok(maxJump < 0.2, `bounded crossfade jump ${maxJump}`);
  // Pause: no time advance, no pose change.
  motion.setPaused(true);
  const t0 = motion.getState().timeMs;
  const pose0 = { ...motion.currentPose } as ComposedPose;
  for (let i = 0; i < 20; i++) motion.update(16);
  assert.equal(motion.getState().timeMs, t0);
  assert.deepEqual({ ...motion.currentPose }, pose0);
  motion.setPaused(false);
  motion.update(16);
  assert.equal(motion.getState().timeMs, t0 + 16);
});

test('timing is time-based (frame-rate independent) and dt is clamped', () => {
  const a = makeMotion(0.5);
  const b = makeMotion(0.5);
  a.motion.hop();
  b.motion.hop();
  // 60 fps stepping vs coarse 40 ms stepping: events land at the same controller times.
  for (let i = 0; i < 48; i++) a.motion.update(1000 / 60);
  for (let i = 0; i < 20; i++) b.motion.update(40);
  const ta = a.events.find((e) => e.type === 'landing')!.timeMs;
  const tb = b.events.find((e) => e.type === 'landing')!.timeMs;
  assert.ok(Math.abs(ta - tb) <= 40, `landing timing ${ta} vs ${tb} (one coarse step)`);
  const c = makeMotion(0.5);
  c.motion.update(5000); // clamped to 100 ms
  assert.equal(c.motion.getState().timeMs, 100);
});

test('reset clears clips, expression, attention, proximity and root', () => {
  const { motion } = makeMotion();
  motion.hop();
  advance(motion, 200, 10);
  motion.setExpression('proud');
  motion.setAttentionTarget(1, 0);
  motion.setProximity(1);
  advance(motion, 200, 10);
  motion.reset();
  const state = motion.getState();
  assert.equal(state.expression, 'neutral');
  assert.equal(state.activeClipId, null);
  assert.equal(state.carryClipId, null);
  assert.equal(state.attentionActive, false);
  assert.equal(state.proximity, 0);
  assert.equal(motion.currentPose.rootZ, 0);
  advance(motion, 1200, 10);
  assert.ok(Math.abs(motion.currentPose.lookX) < 1e-6);
  assert.ok(motion.currentPose.alertness < 1e-6);
  assert.ok(motion.currentPose.rootZ === 0);
});

test('live pose evaluates through the rig without NaN and within limits', () => {
  const { motion } = makeMotion();
  motion.setExpression('resting');
  motion.setAttentionTarget(-0.7, 0.9);
  motion.setProximity(0.8);
  const rigPose = createRigPose();
  for (let i = 0; i < 600; i++) {
    motion.update(10);
    evaluatePose(motion.currentPose, rigPose);
    for (const v of [rigPose.rootY, rigPose.bodyAnchorsY, rigPose.bodySx, rigPose.bodySy, rigPose.pivotQuat[0], rigPose.pivotQuat[3]]) {
      assert.ok(Number.isFinite(v), 'finite rig output');
    }
  }
  assert.ok(rigPose.lidL.length === 8 && rigPose.cordMorphs.length === 8);
  assert.ok(rigPose.bodySy > 0.7 && rigPose.bodySy < 1.3);
});
