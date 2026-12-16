/** Public entry point for the LUNES mascot runtime. */

export { MascotRuntime, createMascot } from './runtime.ts';
export type { MascotRuntimeOptions, RuntimeMode, RuntimeQuality } from './runtime.ts';
export {
  ASSETS, CONTROL_LIMITS, EXPRESSION_LABELS, EXPRESSION_NAMES, PALETTE, PHYSICS,
  RIG_MATH, VIEW, type ThemeName,
} from './constants.ts';
export {
  MORPH_CORD_COUNT, MORPH_LID_COUNT, DEFAULT_REST, clamp, clampPose, copyPose, createRigPose,
  emptyPose, evaluatePose, type RigPose, type RigRest,
} from './pose.ts';
export {
  BLINK_FORMULA, LAYER_ORDER, LAYER_OWNERS, LAYER_PRIORITY, blinkClosure, composeLayers,
  createLayerInputs, resetLayerInputs, type LayerId, type LayerInputs,
} from './compose.ts';
export { ClipLibrary, resolveClipTime, sampleChannel } from './tracks.ts';
export {
  MotionCoordinator, createMotion, blinkPulse, lerpPose,
  type MotionOptions, type MotionState,
} from './motion.ts';
export { MascotEngine, isWebGL2Supported } from './engine.ts';
export { createStudioMaterials, CLAY_SHADER_KEY } from './materials.ts';
export { CHANNEL_NAMES } from './types.ts';
export type {
  BlinkRequest, ChannelName, ClipPack, ClipTrack, ComposedPose, ExpressionName,
  MascotEvent, MascotEventListener, MascotEventName, MascotStats, RigControls, RigManifest,
} from './types.ts';
