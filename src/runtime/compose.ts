/**
 * Animation 05 six-layer composition model.
 *
 *   1 Ambient    owns breath (base breathing)
 *   2 Attention  owns lookX, lookY, eye offsets, tilt, turn
 *   3 Expression owns alertness, base lid closure, squash, breath/tilt/turn biases
 *   4 Blink      owns blink envelopes; closure = baseClosure + (1 - baseClosure) * envelope
 *   5 Physical   owns ROOT height and squash weight (bounded blend over expression squash)
 *   6 Secondary  owns monocle depth and cord bend curves
 *
 * Every layer is declared with explicit channel ownership. Channels are combined only by
 * bounded rules (clamped sums for biases, convex blends for weights, closure formula for
 * blinking). Complete pose vectors are never added together without bounds.
 */

import { CONTROL_LIMITS } from './constants.ts';
import { clamp } from './pose.ts';
import type { ComposedPose } from './types.ts';

export const LAYER_ORDER = ['ambient', 'attention', 'expression', 'blink', 'physical', 'secondary'] as const;
export type LayerId = (typeof LAYER_ORDER)[number];

export const LAYER_OWNERS: Record<LayerId, string[]> = {
  ambient: ['breath'],
  attention: ['lookX', 'lookY', 'eyeOffsetLX', 'eyeOffsetLY', 'eyeOffsetRX', 'eyeOffsetRY', 'tilt', 'turn'],
  expression: ['alertness', 'baseBlinkL', 'baseBlinkR', 'squashStretch', 'breathBias', 'tiltBias', 'turnBias'],
  blink: ['blinkL', 'blinkR'],
  physical: ['rootZ', 'squashStretch'],
  secondary: ['monocleFollow', 'cordBendX', 'cordBendY'],
};

export const LAYER_PRIORITY: Record<LayerId, number> = {
  ambient: 10, attention: 20, expression: 30, blink: 40, physical: 50, secondary: 60,
};

export const BLINK_FORMULA = 'closure = baseClosure + (1 - baseClosure) * blinkEnvelope';

export interface LayerInputs {
  ambient: { breath: number };
  attention: {
    lookX: number; lookY: number;
    eyeOffsetLX: number; eyeOffsetLY: number; eyeOffsetRX: number; eyeOffsetRY: number;
    tilt: number; turn: number;
  };
  expression: {
    alertness: number;
    baseBlinkL: number; baseBlinkR: number;
    squashStretch: number;
    breathBias: number; tiltBias: number; turnBias: number;
  };
  blink: { envL: number; envR: number };
  physical: { rootZ: number; squashStretch: number; squashWeight: number };
  secondary: { monocleFollow: number; cordBendX: number; cordBendY: number };
}

export function createLayerInputs(): LayerInputs {
  return {
    ambient: { breath: 0 },
    attention: {
      lookX: 0, lookY: 0,
      eyeOffsetLX: 0, eyeOffsetLY: 0, eyeOffsetRX: 0, eyeOffsetRY: 0,
      tilt: 0, turn: 0,
    },
    expression: {
      alertness: 0, baseBlinkL: 0, baseBlinkR: 0,
      squashStretch: 0, breathBias: 0, tiltBias: 0, turnBias: 0,
    },
    blink: { envL: 0, envR: 0 },
    physical: { rootZ: 0, squashStretch: 0, squashWeight: 0 },
    secondary: { monocleFollow: 0, cordBendX: 0, cordBendY: 0 },
  };
}

export function resetLayerInputs(l: LayerInputs): void {
  l.ambient.breath = 0;
  l.attention.lookX = 0; l.attention.lookY = 0;
  l.attention.eyeOffsetLX = 0; l.attention.eyeOffsetLY = 0;
  l.attention.eyeOffsetRX = 0; l.attention.eyeOffsetRY = 0;
  l.attention.tilt = 0; l.attention.turn = 0;
  l.expression.alertness = 0; l.expression.baseBlinkL = 0; l.expression.baseBlinkR = 0;
  l.expression.squashStretch = 0; l.expression.breathBias = 0; l.expression.tiltBias = 0; l.expression.turnBias = 0;
  l.blink.envL = 0; l.blink.envR = 0;
  l.physical.rootZ = 0; l.physical.squashStretch = 0; l.physical.squashWeight = 0;
  l.secondary.monocleFollow = 0; l.secondary.cordBendX = 0; l.secondary.cordBendY = 0;
}

export function copyLayerInputs(src: LayerInputs, dst: LayerInputs): void {
  dst.ambient.breath = src.ambient.breath;
  dst.attention.lookX = src.attention.lookX; dst.attention.lookY = src.attention.lookY;
  dst.attention.eyeOffsetLX = src.attention.eyeOffsetLX; dst.attention.eyeOffsetLY = src.attention.eyeOffsetLY;
  dst.attention.eyeOffsetRX = src.attention.eyeOffsetRX; dst.attention.eyeOffsetRY = src.attention.eyeOffsetRY;
  dst.attention.tilt = src.attention.tilt; dst.attention.turn = src.attention.turn;
  dst.expression.alertness = src.expression.alertness;
  dst.expression.baseBlinkL = src.expression.baseBlinkL; dst.expression.baseBlinkR = src.expression.baseBlinkR;
  dst.expression.squashStretch = src.expression.squashStretch;
  dst.expression.breathBias = src.expression.breathBias; dst.expression.tiltBias = src.expression.tiltBias; dst.expression.turnBias = src.expression.turnBias;
  dst.blink.envL = src.blink.envL; dst.blink.envR = src.blink.envR;
  dst.physical.rootZ = src.physical.rootZ; dst.physical.squashStretch = src.physical.squashStretch; dst.physical.squashWeight = src.physical.squashWeight;
  dst.secondary.monocleFollow = src.secondary.monocleFollow; dst.secondary.cordBendX = src.secondary.cordBendX; dst.secondary.cordBendY = src.secondary.cordBendY;
}

/** Blink layer composition (bounded; a blink only closes the remaining distance). */
export function blinkClosure(baseClosure: number, envelope: number): number {
  const base = clamp(baseClosure, 0, 1);
  const env = clamp(envelope, 0, 1);
  return clamp(base + (1 - base) * env, 0, 1);
}

/** Compose layer inputs into one bounded pose using the authored evaluation order. */
export function composeLayers(l: LayerInputs, out: ComposedPose): ComposedPose {
  // 1 Ambient + Expression breath bias.
  out.breath = clamp(l.ambient.breath + l.expression.breathBias, -1, 1);

  // 2 Attention (eye trims/gaze are projected onto the eye disk by the pose evaluator).
  out.lookX = clamp(l.attention.lookX, -1, 1);
  out.lookY = clamp(l.attention.lookY, -1, 1);
  out.eyeOffsetLX = clamp(l.attention.eyeOffsetLX, -1, 1);
  out.eyeOffsetLY = clamp(l.attention.eyeOffsetLY, -1, 1);
  out.eyeOffsetRX = clamp(l.attention.eyeOffsetRX, -1, 1);
  out.eyeOffsetRY = clamp(l.attention.eyeOffsetRY, -1, 1);
  out.tilt = clamp(l.attention.tilt + l.expression.tiltBias, -1, 1);
  out.turn = clamp(l.attention.turn + l.expression.turnBias, -1, 1);

  // 3 Expression.
  out.alertness = clamp(l.expression.alertness, -1, 1);

  // 4 Blink: closure = baseClosure + (1 - baseClosure) * envelope.
  out.blinkL = blinkClosure(l.expression.baseBlinkL, l.blink.envL);
  out.blinkR = blinkClosure(l.expression.baseBlinkR, l.blink.envR);

  // 5 Physical: bounded blend of expression squash toward physical squash; ROOT is independent.
  const w = clamp(l.physical.squashWeight, 0, 1);
  const exprSquash = clamp(l.expression.squashStretch, -1, 1);
  const physSquash = clamp(l.physical.squashStretch, -1, 1);
  out.squashStretch = clamp(exprSquash * (1 - w) + physSquash * w, -1, 1);
  out.rootZ = Math.max(0, l.physical.rootZ);

  // 6 Secondary.
  out.monocleFollow = clamp(l.secondary.monocleFollow, CONTROL_LIMITS.monocleFollow.min, CONTROL_LIMITS.monocleFollow.max);
  out.cordBendX = clamp(l.secondary.cordBendX, -1, 1);
  out.cordBendY = clamp(l.secondary.cordBendY, -1, 1);
  return out;
}
