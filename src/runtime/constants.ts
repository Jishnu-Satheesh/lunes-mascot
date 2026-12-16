/** Runtime constants: validated control limits, physical equations and Graphite Flare palette. */

import type { ChannelName, ExpressionName } from './types.ts';

/** Rig 04 / Animation 05 validated limits. Never widen these. */
export const CONTROL_LIMITS: Record<ChannelName, { min: number; max: number }> = {
  lookX: { min: -1, max: 1 },
  lookY: { min: -1, max: 1 },
  eyeOffsetLX: { min: -1, max: 1 },
  eyeOffsetLY: { min: -1, max: 1 },
  eyeOffsetRX: { min: -1, max: 1 },
  eyeOffsetRY: { min: -1, max: 1 },
  blinkL: { min: 0, max: 1 },
  blinkR: { min: 0, max: 1 },
  alertness: { min: -1, max: 1 },
  breath: { min: -1, max: 1 },
  squashStretch: { min: -1, max: 1 },
  tilt: { min: -1, max: 1 },
  turn: { min: -1, max: 1 },
  monocleFollow: { min: -1, max: 1 },
  cordBendX: { min: -1, max: 1 },
  cordBendY: { min: -1, max: 1 },
};

/** Physical equations (Rig 04 driver expressions). Angles in radians. */
export const RIG_MATH = {
  /** Body height factor: +1 squash => -18 % height, -1 stretch => +13 % height. */
  SQUASH_UP: 0.18,
  STRETCH_DOWN: 0.13,
  BREATH_WIDTH: 0.013,
  BREATH_HEIGHT: 0.016,
  TILT_RADIANS: (12 * Math.PI) / 180,
  TURN_RADIANS: (20 * Math.PI) / 180,
  EYE_RADIUS_L: 0.055,
  EYE_RADIUS_R: 0.033,
  EYE_RADIUS_R_ALERT_REDUCTION: 0.008,
  EYE_LID_DEPTH: 0.37,
  EYE_BLINK_RETRACT: 0.016,
  ALERTNESS_OPEN: 0.065,
  ALERTNESS_RELAX: 0.14,
  LID_ROLL_STEPS: 8,
  CORD_RESPONSE_CM: 1.5,
} as const;

/** Rig 04 rest locations in Blender coordinates (BU). Confirmed by scripts/export_runtime_assets.py. */
export const REST_BLENDER = {
  eyeSocketL: [-0.22214198112487793, -0.43825894594192505, 0.31817084550857544] as const,
  eyeSocketR: [0.2341756969690323, -0.4362353980541229, 0.3200962543487549] as const,
  ring: [0.2341756969690323, -0.4572354257106781, 0.3200962245464325] as const,
  cordOffset: [0.16558362543582916, 0.012121886014938354, -0.1097472757101059] as const,
};

/** Approved live presets (same vectors as exported in lunes-clips-v1.json "presets"). */
export const EXPRESSION_NAMES: ExpressionName[] = [
  'neutral', 'curious', 'focused', 'surprised', 'discovery', 'proud', 'resting', 'farewell',
];

export const EXPRESSION_LABELS: Record<ExpressionName, string> = {
  neutral: 'Neutral',
  curious: 'Curious',
  focused: 'Focused',
  surprised: 'Surprised',
  discovery: 'Discovery',
  proud: 'Proud',
  resting: 'Resting',
  farewell: 'Farewell',
};

/** Review camera: matches Animation 05 / Rig 04 approved framing (ortho scale 2.85, 1024 square). */
export const VIEW = {
  orthoScale: 2.85,
  cameraZ: 5,
  /** Neutral silhouette is 1.99612 BU wide inside the 2.85 BU square => 70.04 % of container width. */
  neutralVisibleFraction: 1.99612 / 2.85,
} as const;

export const PALETTE = {
  light: {
    background: '#F5F2EE',
    surface: '#FFFDFA',
    surfaceAlt: '#F1ECE7',
    ink: '#211D1B',
    muted: '#6D6661',
    line: '#E0D9D2',
    accent: '#F08A5D',
    accentDeep: '#A63311',
    good: '#3D6B48',
    warn: '#8A5A12',
  },
  dark: {
    background: '#1D1D1E',
    surface: '#2B2725',
    surfaceAlt: '#171514',
    ink: '#F5F2EE',
    muted: '#B3A89E',
    line: '#443B35',
    accent: '#F08A5D',
    accentDeep: '#F09A86',
    good: '#94C6A2',
    warn: '#E0B36A',
  },
} as const;

export type ThemeName = 'light' | 'dark';

/** Runtime asset manifest (versioned). */
export const ASSETS = {
  version: 1,
  glb: 'lunes-mascot-v1.glb',
  rig: 'lunes-rig-v1.json',
  clips: 'lunes-clips-v1.json',
  fallback512: 'lunes-fallback-512.png',
  fallback256: 'lunes-fallback-256.png',
} as const;

export const PHYSICS = {
  HOP_CLIP: 'A05_HOP_780',
  HOP_DURATION_MS: 780,
  HOP_TAKEOFF_MS: 110,
  HOP_APEX_MS: 345,
  HOP_LANDING_MS: 580,
  HOP_SETTLED_MS: 780,
  HOP_APEX_BU: 0.29986419,
  HOP_ANTICIPATION_MS: 110,
  HOP_SETTLE_AFTER_LANDING_MS: 200,
  MAX_FRAME_DT_MS: 100,
} as const;
