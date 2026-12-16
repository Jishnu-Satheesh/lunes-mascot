/** Shared public types for the LUNES mascot runtime. */

export const CHANNEL_NAMES = [
  'lookX', 'lookY',
  'eyeOffsetLX', 'eyeOffsetLY', 'eyeOffsetRX', 'eyeOffsetRY',
  'blinkL', 'blinkR',
  'alertness', 'breath', 'squashStretch', 'tilt', 'turn',
  'monocleFollow', 'cordBendX', 'cordBendY',
] as const;

export type ChannelName = (typeof CHANNEL_NAMES)[number];

/** The 16 validated Rig 04 controls. */
export type RigControls = Record<ChannelName, number>;

/** Evaluated pose: 16 controls plus independent physical ROOT +Y (Blender +Z). */
export interface ComposedPose extends RigControls {
  rootZ: number;
}

export type ExpressionName =
  | 'neutral' | 'curious' | 'focused' | 'surprised'
  | 'discovery' | 'proud' | 'resting' | 'farewell';

export type BlinkRequest = 'both' | 'left' | 'right' | 'double';

export type MascotEventName =
  | 'hopstart' | 'takeoff' | 'apex' | 'landing' | 'settled'
  | 'clipstart' | 'clipend' | 'expressionchange' | 'reaction'
  | 'fallback' | 'ready' | 'contextlost' | 'contextrestored'
  | 'suspended' | 'resumed' | 'error';

export interface MascotEvent {
  type: MascotEventName;
  /** Controller clock in ms at the event. */
  timeMs: number;
  clipId?: string;
  expression?: ExpressionName;
  reason?: string;
  rootZ?: number;
}

export type MascotEventListener = (event: MascotEvent) => void;

export interface MascotStats {
  mode: 'loading' | 'live' | 'fallback';
  ready: boolean;
  paused: boolean;
  reducedMotion: boolean;
  suspended: boolean;
  contextLost: boolean;
  fps: number;
  frameMs: number;
  frameMsP95: number;
  frameCount: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  programs: number;
  canvasWidth: number;
  canvasHeight: number;
  pixelRatio: number;
  jsHeapMB: number | null;
  gpuRenderer: string;
  webglVersion: string;
  activeLoops: number;
  gl: { textures: number; geometries: number; programs: number };
}

/** One exported Animation 05 control track (60 fps authored samples). */
export interface ClipTrack {
  id: string;
  slug: string;
  display: string;
  layer: string;
  durationMs: number;
  loop: boolean;
  tags: string[];
  frames: number;
  authoringFps: number;
  timesMs: number[];
  samples: Record<ChannelName, number[]>;
  rootZ: number[];
  markers: { id: string; label: string; ms: number }[];
  rootMotion: boolean;
  endPreset: ExpressionName | null;
}

export interface ClipPack {
  version: number;
  authoringFps: number;
  interpolation: string;
  timebase: string;
  channels: ChannelName[];
  clips: ClipTrack[];
  presets: Record<ExpressionName, { source: string; values: Partial<RigControls> }>;
  quantization: { decimals: number; [k: string]: unknown };
  source: Record<string, unknown>;
}

export interface RigManifest {
  version: number;
  asset: string;
  source: Record<string, unknown>;
  coordinates: Record<string, string>;
  geometry: {
    meshes: Record<string, { blenderName: string; role: string; vertices: number; triangles: number; morphTargets: string[] }>;
    vertices: number;
    triangles: number;
    drawCalls: number;
    glbBytes: number;
    glbSha256: string;
  };
  rest: {
    ground: number;
    bodyCenter: number;
    eyeSocketL: [number, number, number];
    eyeSocketR: [number, number, number];
    ring: [number, number, number];
    cordOffset: [number, number, number];
    eyeScale: [number, number, number];
  };
  channelLimits: Record<ChannelName, { min: number; max: number; default: number }>;
  morphMap: Record<string, unknown>;
  materials: Record<string, Record<string, unknown>>;
}
