/**
 * Animation 05 clip library: time-based sampling of the exported 60 fps control tracks.
 * Timing is independent of display refresh rate; interpolation is linear between authored samples.
 */

import type { ChannelName, ClipPack, ClipTrack, ComposedPose, ExpressionName, RigControls } from './types.ts';
import { CHANNEL_NAMES } from './types.ts';

/** Linear sample of a scalar channel track at time t (ms). Clamped outside the authored range. */
export function sampleChannel(times: number[], values: number[], t: number): number {
  const n = times.length;
  if (n === 0) return 0;
  if (t <= times[0]) return values[0];
  if (t >= times[n - 1]) return values[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid; else hi = mid;
  }
  const span = times[hi] - times[lo];
  const u = span > 0 ? (t - times[lo]) / span : 0;
  return values[lo] + (values[hi] - values[lo]) * u;
}

/** Wrap a loop time into [0, duration); clamp a one-shot time into [0, duration]. */
export function resolveClipTime(clip: ClipTrack, timeMs: number): number {
  const d = clip.durationMs;
  if (clip.loop) {
    const m = timeMs % d;
    return m < 0 ? m + d : m;
  }
  return timeMs < 0 ? 0 : timeMs > d ? d : timeMs;
}

export class ClipLibrary {
  readonly clips: ClipTrack[];
  readonly byId: Map<string, ClipTrack>;
  readonly presets: ClipPack['presets'];
  readonly pack: ClipPack;

  constructor(pack: ClipPack) {
    this.pack = pack;
    this.clips = pack.clips;
    this.presets = pack.presets;
    this.byId = new Map(pack.clips.map((c) => [c.id, c]));
  }

  get(id: string): ClipTrack | undefined {
    return this.byId.get(id);
  }

  /**
   * Sample a clip at an absolute clip time (ms). Loop clips wrap; one-shots clamp.
   * Writes the 16 channels and rootZ into `out` (no allocations). Returns the resolved time.
   */
  sample(clip: ClipTrack, timeMs: number, out: ComposedPose): number {
    const times = clip.timesMs;
    const n = times.length;
    const t = resolveClipTime(clip, timeMs);
    let lo = 0;
    let hi = n - 1;
    if (t <= times[0]) {
      lo = 0; hi = 0;
    } else if (t >= times[n - 1]) {
      lo = n - 1; hi = n - 1;
    } else {
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= t) lo = mid; else hi = mid;
      }
    }
    const span = hi > lo ? times[hi] - times[lo] : 0;
    const u = span > 0 ? (t - times[lo]) / span : 0;
    for (let i = 0; i < CHANNEL_NAMES.length; i++) {
      const ch: ChannelName = CHANNEL_NAMES[i];
      const arr = clip.samples[ch];
      out[ch] = arr[lo] + (arr[hi] - arr[lo]) * u;
    }
    out.rootZ = clip.rootZ[lo] + (clip.rootZ[hi] - clip.rootZ[lo]) * u;
    return t;
  }

  /** Build a full bounded control vector for a named expression preset. */
  presetPose(name: ExpressionName, out: ComposedPose): ComposedPose {
    for (const ch of CHANNEL_NAMES) out[ch] = 0;
    out.rootZ = 0;
    const preset = this.presets[name];
    if (preset) {
      for (const ch of CHANNEL_NAMES) {
        const v = (preset.values as Partial<RigControls>)[ch];
        if (typeof v === 'number') out[ch] = v;
      }
    }
    return out;
  }

  marker(clip: ClipTrack, id: string): { id: string; label: string; ms: number } | undefined {
    return clip.markers.find((m) => m.id === id);
  }
}
