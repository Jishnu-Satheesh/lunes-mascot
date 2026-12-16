/**
 * Rig 04 pose evaluator (browser port of the native Blender driver equations).
 *
 * Coordinate systems
 * ------------------
 * Blender rig: +X right, -Y toward viewer, +Z up.
 * Runtime (glTF / Three.js): +X right, +Y up, +Z toward viewer.
 * Conversion: (x, y, z)_blender -> (x, z, -y)_runtime (proper rotation about X by -90 deg).
 * Tilt about Blender +Y maps to rotation about runtime Z by -12 deg * tilt; turn about Blender
 * +Z maps to rotation about runtime Y by +20 deg * turn. World rotation order is tilt * turn.
 *
 * All outputs of this evaluator are in runtime local coordinates (Y up, Z front) and are
 * applied directly to the Three.js node hierarchy.
 * The evaluator is pure, allocation-free per frame and shared by the renderer and tests.
 */

import { CONTROL_LIMITS, RIG_MATH, REST_BLENDER } from './constants.ts';
import type { ComposedPose, RigControls } from './types.ts';

export const MORPH_LID_COUNT = 8;
export const MORPH_CORD_COUNT = 8;

export interface RigPose {
  rootY: number;
  pivotQuat: [number, number, number, number];
  bodyAnchorsY: number;
  bodySx: number;
  bodySy: number;
  bodySz: number;
  socketL: { x: number; y: number; z: number; sx: number; sy: number; sz: number };
  socketR: { x: number; y: number; z: number; sx: number; sy: number; sz: number };
  ring: { x: number; y: number; z: number };
  cord: { x: number; y: number; z: number };
  /** Lid roll target weights in glTF order roll1..roll8. Reused arrays. */
  lidL: Float32Array;
  lidR: Float32Array;
  /** Cord target weights in GLB order. Reused array. */
  cordMorphs: Float32Array;
  /** Derived physical quantities for diagnostics and tests. */
  derived: { h: number; H: number; W: number; blinkL: number; blinkR: number };
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function createRigPose(): RigPose {
  return {
    rootY: 0,
    pivotQuat: [0, 0, 0, 1],
    bodyAnchorsY: 0,
    bodySx: 1,
    bodySy: 1,
    bodySz: 1,
    socketL: { x: 0, y: 0, z: 0, sx: 1, sy: 1, sz: 1 },
    socketR: { x: 0, y: 0, z: 0, sx: 1, sy: 1, sz: 1 },
    ring: { x: 0, y: 0, z: 0 },
    cord: { x: 0, y: 0, z: 0 },
    lidL: new Float32Array(MORPH_LID_COUNT),
    lidR: new Float32Array(MORPH_LID_COUNT),
    cordMorphs: new Float32Array(MORPH_CORD_COUNT),
    derived: { h: 1, H: 1, W: 1, blinkL: 0, blinkR: 0 },
  };
}

export interface RigRest {
  ground: number;
  bodyCenter: number;
  /** Blender-frame rest locations (from lunes-rig-v1.json). */
  eyeSocketL: readonly [number, number, number];
  eyeSocketR: readonly [number, number, number];
  ring: readonly [number, number, number];
  cordOffset: readonly [number, number, number];
}

export const DEFAULT_REST: RigRest = {
  ground: -0.9729424118995667,
  bodyCenter: 0.9729424118995667,
  eyeSocketL: REST_BLENDER.eyeSocketL,
  eyeSocketR: REST_BLENDER.eyeSocketR,
  ring: REST_BLENDER.ring,
  cordOffset: REST_BLENDER.cordOffset,
};

interface SocketOut {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
}

function evalSocket(
  out: SocketOut,
  rest: readonly [number, number, number],
  side: 'L' | 'R',
  trimX: number,
  trimY: number,
  alert: number,
  blinkX: number,
  W: number,
  H: number,
  box: Float32Array,
): void {
  const length = Math.max(1, Math.sqrt(trimX * trimX + trimY * trimY));
  const radius = side === 'L'
    ? RIG_MATH.EYE_RADIUS_L
    : RIG_MATH.EYE_RADIUS_R - RIG_MATH.EYE_RADIUS_R_ALERT_REDUCTION * Math.max(alert, 0);
  const u = (radius * trimX) / length;
  const v = (radius * trimY) / length;
  const k = side === 'L' ? -0.114 : 0.12;

  // Blender socket local position from scripts/build_rig.py eyes(side).
  const bx = rest[0] * W + u;
  const bz = rest[2] * H + v;
  const by = rest[1] - 0.402 * (W - 1) + k * u + 0.164 * v * (W / H)
    + 0.27 * (u * u + (v * v * W) / (H * H)) + RIG_MATH.EYE_BLINK_RETRACT * blinkX;

  // Runtime local: (x, y, z) = (bx, bz, -by). Scale Y = Blender Z (alertness), Z = Blender Y (blink depth).
  out.x = bx;
  out.y = bz;
  out.z = -by;

  const szAlert = 1 + (1 - blinkX)
    * (RIG_MATH.ALERTNESS_OPEN * Math.max(alert, 0) + RIG_MATH.ALERTNESS_RELAX * Math.min(alert, 0));
  out.sx = 1;
  out.sy = szAlert;
  out.sz = 1 - RIG_MATH.EYE_LID_DEPTH * blinkX;

  // Fitted eyelid shape-key progression: key k (1..8) = max(0, 1 - |8b - k|).
  // At most two neighbouring keys are non-zero, so each lid uses at most two morphs.
  const b = blinkX * MORPH_LID_COUNT;
  for (let i = 0; i < MORPH_LID_COUNT; i++) box[i] = 0;
  const lo = Math.floor(b);
  for (let k = lo; k <= lo + 1; k++) {
    if (k < 1 || k > MORPH_LID_COUNT) continue;
    const w = 1 - Math.abs(b - k);
    if (w > 0) box[k - 1] = w;
  }
}

/**
 * Evaluate Rig 04 at a composed pose. Writes into `out` (no allocations).
 * Inputs are clamped to the validated ranges before evaluation.
 */
export function evaluatePose(pose: ComposedPose, out: RigPose, rest: RigRest = DEFAULT_REST): RigPose {
  // 1. Clamp every channel to the validated range.
  const lookX = clamp(pose.lookX, -1, 1);
  const lookY = clamp(pose.lookY, -1, 1);
  const eyeOffsetLX = clamp(pose.eyeOffsetLX, -1, 1);
  const eyeOffsetLY = clamp(pose.eyeOffsetLY, -1, 1);
  const eyeOffsetRX = clamp(pose.eyeOffsetRX, -1, 1);
  const eyeOffsetRY = clamp(pose.eyeOffsetRY, -1, 1);
  const blinkL = clamp(pose.blinkL, 0, 1);
  const blinkR = clamp(pose.blinkR, 0, 1);
  const alertness = clamp(pose.alertness, -1, 1);
  const breath = clamp(pose.breath, -1, 1);
  const squash = clamp(pose.squashStretch, -1, 1);
  const tilt = clamp(pose.tilt, -1, 1);
  const turn = clamp(pose.turn, -1, 1);
  const monocleFollow = clamp(pose.monocleFollow, -1, 1);
  const cordBendX = clamp(pose.cordBendX, -1, 1);
  const cordBendY = clamp(pose.cordBendY, -1, 1);
  const rootZ = Math.max(0, pose.rootZ);

  // 2. Body dimensions: h = squash factor, H = height, W = width/depth.
  const h = 1 - RIG_MATH.SQUASH_UP * Math.max(squash, 0) + RIG_MATH.STRETCH_DOWN * Math.max(-squash, 0);
  const H = h * (1 + RIG_MATH.BREATH_HEIGHT * breath);
  const W = (1 + RIG_MATH.BREATH_WIDTH * breath) / Math.sqrt(h);

  // 3. Root -> GROUND_PIVOT -> Turn -> Body and anchors.
  out.rootY = rootZ;
  const halfTilt = (-RIG_MATH.TILT_RADIANS * tilt) / 2; // runtime Z rotation = -12 deg * tilt
  const halfTurn = (RIG_MATH.TURN_RADIANS * turn) / 2; // runtime Y rotation = +20 deg * turn
  const cy = Math.cos(halfTurn), sy = Math.sin(halfTurn);
  const cz = Math.cos(halfTilt), sz = Math.sin(halfTilt);
  // q = qZ(-12 deg * tilt) * qY(+20 deg * turn), with sz = sin(-12 deg * tilt / 2)
  // and sy = sin(20 deg * turn / 2). Verified against the Blender world matrices for the
  // tilt_left/right, turn_left/right and combined tilt_turn reference poses.
  out.pivotQuat[0] = -sz * sy;
  out.pivotQuat[1] = cz * sy;
  out.pivotQuat[2] = sz * cy;
  out.pivotQuat[3] = cz * cy;
  out.bodyAnchorsY = -rest.ground * H;

  // 4. Body scale.
  out.bodySx = W;
  out.bodySy = H;
  out.bodySz = W;

  // 5. Eye sockets (eye, upper lid, lower lid inherit these transforms).
  evalSocket(out.socketL, rest.eyeSocketL, 'L',
    clamp(lookX + eyeOffsetLX, -1, 1), clamp(lookY + eyeOffsetLY, -1, 1), alertness, blinkL, W, H, out.lidL);
  evalSocket(out.socketR, rest.eyeSocketR, 'R',
    clamp(lookX + eyeOffsetRX, -1, 1), clamp(lookY + eyeOffsetRY, -1, 1), alertness, blinkR, W, H, out.lidR);

  // 6. Rigid monocle ring anchor (child of Body and anchors).
  // Blender: x = x*W, y = y - .448*(W-1) - .0015*f, z = z*H  => runtime (x, z_blender, -y_blender).
  const ringRest = rest.ring;
  out.ring.x = ringRest[0] * W;
  out.ring.y = ringRest[2] * H;
  out.ring.z = -(ringRest[1] - 0.448 * (W - 1) - 0.0015 * monocleFollow);

  // 7. Cord is a child of the ring at its fixed local offset (runtime = (x, z, -y)).
  out.cord.x = rest.cordOffset[0];
  out.cord.y = rest.cordOffset[2];
  out.cord.z = -rest.cordOffset[1];

  // 8. Cord shape keys: [squash -/+, breath -/+, cordBendX -/+, cordBendY -/+].
  out.cordMorphs[0] = Math.max(0, -squash);
  out.cordMorphs[1] = Math.max(0, squash);
  out.cordMorphs[2] = Math.max(0, -breath);
  out.cordMorphs[3] = Math.max(0, breath);
  out.cordMorphs[4] = Math.max(0, -cordBendX);
  out.cordMorphs[5] = Math.max(0, cordBendX);
  out.cordMorphs[6] = Math.max(0, -cordBendY);
  out.cordMorphs[7] = Math.max(0, cordBendY);

  out.derived.h = h;
  out.derived.H = H;
  out.derived.W = W;
  out.derived.blinkL = blinkL;
  out.derived.blinkR = blinkR;
  return out;
}

/** Clamp a complete pose to the validated ranges (used before blending or API input). */
export function clampPose(pose: ComposedPose): ComposedPose {
  for (const key of Object.keys(CONTROL_LIMITS) as (keyof typeof CONTROL_LIMITS)[]) {
    const lim = CONTROL_LIMITS[key];
    pose[key] = clamp(pose[key], lim.min, lim.max);
  }
  pose.rootZ = Math.max(0, pose.rootZ);
  return pose;
}

export function emptyPose(): ComposedPose {
  return {
    lookX: 0, lookY: 0, eyeOffsetLX: 0, eyeOffsetLY: 0, eyeOffsetRX: 0, eyeOffsetRY: 0,
    blinkL: 0, blinkR: 0, alertness: 0, breath: 0, squashStretch: 0, tilt: 0, turn: 0,
    monocleFollow: 0, cordBendX: 0, cordBendY: 0, rootZ: 0,
  };
}

export function copyPose(src: RigControls | ComposedPose, dst: ComposedPose): ComposedPose {
  dst.lookX = src.lookX; dst.lookY = src.lookY;
  dst.eyeOffsetLX = src.eyeOffsetLX; dst.eyeOffsetLY = src.eyeOffsetLY;
  dst.eyeOffsetRX = src.eyeOffsetRX; dst.eyeOffsetRY = src.eyeOffsetRY;
  dst.blinkL = src.blinkL; dst.blinkR = src.blinkR;
  dst.alertness = src.alertness; dst.breath = src.breath;
  dst.squashStretch = src.squashStretch; dst.tilt = src.tilt; dst.turn = src.turn;
  dst.monocleFollow = src.monocleFollow; dst.cordBendX = src.cordBendX; dst.cordBendY = src.cordBendY;
  dst.rootZ = 'rootZ' in src ? (src as ComposedPose).rootZ : 0;
  return dst;
}
