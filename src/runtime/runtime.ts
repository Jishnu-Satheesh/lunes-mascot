/**
 * MascotRuntime — public facade for embedding the LUNES mascot.
 *
 * Responsibilities:
 *   - DOM shell sized with a fixed square aspect ratio (zero layout shift), canvas and
 *     optimized static fallback image stacked in the same box;
 *   - asset loading (compact GLB + clip pack + rig manifest) with failure fallback;
 *   - lifecycle: mount, ResizeObserver sizing, reduced-motion static default, offscreen and
 *     hidden-tab suspension, WebGL context-loss recovery, safe dispose/remount;
 *   - minimal interaction: native pointer tracking on the mascot element only (no global
 *     pointer listeners), click/tap reaction and keyboard equivalents;
 *   - a single requestAnimationFrame loop shared across all animation layers.
 */

import {
  ASSETS, EXPRESSION_NAMES, PHYSICS, VIEW, type ThemeName,
} from './constants.ts';
import {
  MascotEngine, isWebGL2Supported, joinUrl, type LoadedAssets,
} from './engine.ts';
import { MotionCoordinator } from './motion.ts';
import { clamp, createRigPose, evaluatePose, type RigPose, type RigRest } from './pose.ts';
import { ClipLibrary } from './tracks.ts';
import type {
  ClipPack, ComposedPose, ExpressionName, MascotEvent, MascotEventListener,
  MascotEventName, MascotStats, RigManifest,
} from './types.ts';

export type RuntimeMode = 'loading' | 'live' | 'fallback';
export type RuntimeQuality = 'optimized' | 'baseline';

export interface MascotRuntimeOptions {
  /** Element or CSS selector that receives the runtime root. */
  container: HTMLElement | string;
  /** Directory containing the versioned runtime assets. Default './assets'. */
  baseUrl?: string;
  /** Requested visible mascot width in CSS px. If omitted the root fills its container. */
  visibleWidth?: number;
  /** Pointer tracking + click/tap reaction. Default true. */
  interactive?: boolean;
  /** Decorative mode removes the accessible name and keyboard focus. Default false. */
  decorative?: boolean;
  /** Accessible label when not decorative. */
  label?: string;
  /** Forces reduced motion; defaults to prefers-reduced-motion. */
  reducedMotion?: boolean;
  /** Expression applied on mount. Default 'neutral'. */
  initialExpression?: ExpressionName;
  /** Start advance/change listening automatically once live. Default true. */
  autoplay?: boolean;
  /** Theme hint used only for data attributes; the mascot itself paints no background. */
  theme?: ThemeName;
  /** Hooks for tests / debugging. */
  quality?: RuntimeQuality;
  maxDpr?: number;
  shadowMapSize?: number;
  lightGain?: number;
  antialias?: boolean;
  onEvent?: MascotEventListener;
}

interface PointerState {
  inside: boolean;
}

const STYLE_ID = 'lunes-runtime-styles';
const RUNTIME_CSS = `
.lunes-runtime{position:relative;display:block;aspect-ratio:1/1;line-height:0;outline:none;-webkit-tap-highlight-color:transparent;user-select:none;-webkit-user-select:none;touch-action:manipulation;cursor:pointer;background:transparent}
.lunes-runtime[data-interactive="false"]{cursor:default}
.lunes-runtime:focus-visible{outline:2px solid #F08A5D;outline-offset:5px;border-radius:14px}
.lunes-runtime__canvas,.lunes-runtime__fallback{position:absolute;inset:0;width:100%;height:100%;display:block;margin:0;padding:0;border:0;background:transparent}
.lunes-runtime__canvas{outline:none;pointer-events:none}
.lunes-runtime__fallback{object-fit:contain;pointer-events:none;-webkit-user-drag:none}
.lunes-runtime[data-mode="live"] .lunes-runtime__fallback{display:none}
.lunes-runtime[data-mode="fallback"] .lunes-runtime__canvas{display:none}
.lunes-runtime[data-mode="loading"] .lunes-runtime__canvas{visibility:hidden}
.lunes-runtime[data-mode="loading"] .lunes-runtime__fallback{display:none}
`;

function ensureStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = RUNTIME_CSS;
  document.head.appendChild(style);
}

function resizedWithAspect(width: number, height: number): { width: number; height: number } {
  return { width: Math.max(1, width), height: Math.max(1, height) };
}

export class MascotRuntime {
  readonly root: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly fallbackImage: HTMLImageElement;

  private readonly options: MascotRuntimeOptions;
  private readonly container: HTMLElement;
  private readonly baseUrl: string;
  private readonly interactive: boolean;
  private readonly decorative: boolean;
  private readonly label: string;
  private readonly quality: RuntimeQuality;
  private readonly maxDpr: number;
  private readonly antialias: boolean;
  private readonly lightGain: number;
  private readonly shadowMapSize: number;
  private readonly initialExpression: ExpressionName;

  private engine: MascotEngine | null = null;
  private motion: MotionCoordinator | null = null;
  private library: ClipLibrary | null = null;
  private rig: RigManifest | null = null;
  private rigRest: RigRest | null = null;
  private readonly rigPose: RigPose = createRigPose();

  private mode: RuntimeMode = 'loading';
  private mounted = false;
  private disposed = false;
  private ready = false;
  private paused = false;
  private contextLost = false;
  private hidden = false;
  private intersecting = true;
  private suspended = false;
  private fallbackReason: string | null = null;
  private fallbackImageLoaded = false;

  private reducedMotion: boolean;
  private reducedMotionExplicit = false;
  private manualProximity = false;
  private lastAutoProximity = 0;

  private raf = 0;
  private lastTs = 0;
  private loadToken = 0;
  private loadPromise: Promise<boolean> | null = null;
  private frameDurations: number[] = [];
  private frameIndex = 0;
  private frameCount = 0;

  private resizeObserver: ResizeObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private mediaQuery: MediaQueryList | null = null;

  private lastCssWidth = 1;
  private lastCssHeight = 1;
  private pixelRatio = 1;
  private bufferWidth = 0;
  private bufferHeight = 0;
  private lastInfo = { drawCalls: 0, triangles: 0, geometries: 0, textures: 0, programs: 0, gpuRenderer: '', glVersion: 'WebGL2' };

  private pointer: PointerState = { inside: false };
  private keyboardTarget = { x: 0, y: 0, active: false };

  private listeners = new Map<string, Set<MascotEventListener>>();

  constructor(options: MascotRuntimeOptions) {
    this.options = options;
    const container = typeof options.container === 'string'
      ? document.querySelector<HTMLElement>(options.container)
      : options.container;
    if (!container) throw new Error('MascotRuntime: container not found');
    this.container = container;
    this.baseUrl = options.baseUrl ?? './assets';
    this.interactive = options.interactive !== false;
    this.decorative = options.decorative === true;
    this.label = options.label ?? 'Lunes, the Lunes mascot';
    this.quality = options.quality ?? 'optimized';
    this.maxDpr = options.maxDpr ?? 2;
    this.antialias = options.antialias !== false;
    this.lightGain = options.lightGain ?? 1;
    this.shadowMapSize = options.shadowMapSize ?? (this.quality === 'baseline' ? 2048 : 1024);
    this.initialExpression = options.initialExpression ?? 'neutral';

    const mq = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    this.mediaQuery = mq;
    this.reducedMotion = options.reducedMotion ?? mq?.matches ?? false;

    ensureStyles();

    const root = document.createElement('div');
    root.className = 'lunes-runtime';
    root.dataset.mode = 'loading';
    root.dataset.interactive = String(this.interactive);
    root.dataset.reducedMotion = String(this.reducedMotion);
    if (options.theme) root.dataset.theme = options.theme;
    root.dataset.buffer = '0x0';
    root.dataset.suspended = 'false';
    root.dataset.paused = 'false';
    root.dataset.lunesRuntime = 'v1';
    if (this.decorative) {
      root.setAttribute('aria-hidden', 'true');
    } else {
      root.setAttribute('role', 'img');
      root.setAttribute('aria-label', this.label);
    }
    if (this.interactive && !this.decorative) {
      root.tabIndex = 0;
      root.setAttribute('aria-description',
        'Interactive mascot. Enter or Space reacts, H hops, arrow keys look around, Escape returns to neutral.');
    }

    const canvas = document.createElement('canvas');
    canvas.className = 'lunes-runtime__canvas';
    canvas.setAttribute('aria-hidden', 'true');

    const img = document.createElement('img');
    img.className = 'lunes-runtime__fallback';
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    img.hidden = false;

    root.append(canvas, img);
    container.appendChild(root);

    this.root = root;
    this.canvas = canvas;
    this.fallbackImage = img;

    if (options.visibleWidth) this.setSize(options.visibleWidth);
    if (options.onEvent) this.on('*', options.onEvent);

    this.attachRootListeners();
  }

  // -------------------------------------------------------------------------
  // Public API

  /** Mount: observes layout/visibility, then initialises WebGL or the static fallback. */
  async mount(): Promise<void> {
    if (this.mounted || this.disposed) return;
    this.mounted = true;
    this.attachEnvironmentListeners();

    if (this.reducedMotion) {
      this.showFallback('reduced-motion');
      return;
    }
    const ok = await this.ensureLive();
    if (ok && !this.disposed) {
      this.setMode('live');
    }
  }

  /** Normalised attention target (x right, y up; 1 = mascot visible edge). Null returns to neutral. */
  setAttentionTarget(x: number | null, y = 0): void {
    this.keyboardTarget.active = false;
    if (x === null) {
      this.motion?.setAttentionTarget(null);
      return;
    }
    this.motion?.setAttentionTarget(x, y);
  }

  /** Proximity override 0..1, or null to return to automatic pointer proximity. */
  setProximity(value: number | null): void {
    if (value === null) {
      this.manualProximity = false;
      this.motion?.setProximity(this.lastAutoProximity);
      return;
    }
    this.manualProximity = true;
    const v = clamp(Number.isFinite(value) ? value : 0, 0, 1);
    this.motion?.setProximity(v);
  }

  /** Smoothly change expression (interrupts an active clip performance, never a hop arc). */
  setExpression(name: ExpressionName, options: { interruptClip?: boolean } = {}): void {
    if (!EXPRESSION_NAMES.includes(name)) return;
    this.motion?.setExpression(name, options);
    this.renderIfStaticLive();
  }

  /** Play an Animation 05 clip by id or slug. Returns false for unknown clips. */
  playClip(id: string, options: { fadeMs?: number; exitFadeMs?: number } = {}): boolean {
    if (!this.motion) return false;
    const ok = this.motion.playClip(id, options);
    this.renderIfStaticLive();
    return ok;
  }

  /** Stop the active clip and fade back to the live layers (physical arc is preserved). */
  stopClip(fadeMs = 180): void {
    this.motion?.stopClip(fadeMs);
    this.renderIfStaticLive();
  }

  /** Trigger the 780 ms playful hop. Returns false while a hop arc is still in flight. */
  hop(): boolean {
    if (!this.motion) return false;
    const ok = this.motion.hop();
    this.renderIfStaticLive();
    return ok;
  }

  /** Trigger the click/tap reaction performance. */
  react(reason = 'api'): void {
    this.motion?.react(reason);
    this.renderIfStaticLive();
  }

  /** Queue a blink envelope in live mode ('both' | 'left' | 'right' | 'double'). */
  requestBlink(kind: 'both' | 'left' | 'right' | 'double' = 'both'): void {
    this.motion?.requestBlink(kind);
  }

  /** Return to live neutral (clears clips, expression, attention and proximity). */
  reset(): void {
    this.keyboardTarget.active = false;
    this.keyboardTarget.x = 0;
    this.keyboardTarget.y = 0;
    this.manualProximity = false;
    this.lastAutoProximity = 0;
    this.motion?.reset();
    this.renderIfStaticLive();
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.motion?.setPaused(true);
    this.root.dataset.paused = 'true';
    this.updateActivity();
    this.renderIfStaticLive();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.motion?.setPaused(false);
    this.root.dataset.paused = 'false';
    this.updateActivity();
  }

  isPaused(): boolean { return this.paused; }

  /** Reduced motion defaults to the static approved character image. */
  setReducedMotion(reduced: boolean): void {
    this.reducedMotionExplicit = true;
    this.reducedMotion = reduced;
    this.root.dataset.reducedMotion = String(reduced);
    if (reduced) {
      this.showFallback('reduced-motion');
    } else if (this.fallbackReason === 'reduced-motion') {
      void this.restoreLive('reduced-motion');
    }
  }

  getReducedMotion(): boolean { return this.reducedMotion; }

  /** Demo / integration switch for the optimised transparent static fallback. */
  setStaticFallback(enabled: boolean, reason = 'demo'): void {
    if (enabled) {
      this.showFallback(reason);
      return;
    }
    if (this.mode === 'fallback' && this.fallbackReason && this.isSoftFallback(this.fallbackReason)) {
      if (this.fallbackReason === 'reduced-motion' && this.reducedMotion) return;
      void this.restoreLive(reason);
    }
  }

  /** Set the requested visible mascot width in CSS px (root becomes a square around it). */
  setSize(visibleWidth: number): void {
    const side = Math.max(16, visibleWidth / VIEW.neutralVisibleFraction);
    const px = `${Math.round(side * 100) / 100}px`;
    this.root.style.width = px;
    this.root.style.height = px;
    this.root.style.maxWidth = '100%';
    this.resize();
  }

  /** Re-measure the root element and update the canvas buffer / camera / fallback sizes. */
  resize(): void {
    if (this.disposed) return;
    this.applyResize();
    if (this.ready && this.engine) {
      if (!this.raf || this.paused || this.mode !== 'live') {
        this.renderOnceSafe();
      }
    }
  }

  /** Subscribe to runtime events. Use '*' for all events. Returns an unsubscribe function. */
  on(type: MascotEventName | '*', listener: MascotEventListener): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    return () => this.off(type, listener);
  }

  off(type: MascotEventName | '*', listener: MascotEventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  getMode(): RuntimeMode { return this.mode; }
  getFallbackReason(): string | null { return this.fallbackReason; }
  isReady(): boolean { return this.ready; }
  getElement(): HTMLElement { return this.root; }
  getClipLibrary(): ClipLibrary | null { return this.library; }

  getExpression(): ExpressionName {
    return this.motion ? this.motion.getExpression() : this.initialExpression;
  }

  /** Current composed 17-channel pose (16 controls + rootZ), or null before the live runtime loads. */
  getPose(): Readonly<ComposedPose> | null {
    return this.motion ? this.motion.currentPose : null;
  }

  getMotionState() {
    return this.motion ? this.motion.getState() : null;
  }

  /** Engine handle for parity tests and evidence tooling (read-only use). */
  getEngineForTesting(): MascotEngine | null { return this.engine; }

  getStats(): MascotStats {
    const n = this.frameDurations.length;
    let mean = 0;
    let p95 = 0;
    if (n > 0) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += this.frameDurations[i];
      mean = sum / n;
      const sorted = this.frameDurations.slice().sort((a, b) => a - b);
      p95 = sorted[Math.min(n - 1, Math.floor((n - 1) * 0.95))];
    }
    const info = this.engine ? this.engine.getInfo() : null;
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    return {
      mode: this.mode,
      ready: this.ready,
      paused: this.paused,
      reducedMotion: this.reducedMotion,
      suspended: this.suspended,
      contextLost: this.contextLost,
      fps: mean > 0 ? 1000 / mean : 0,
      frameMs: mean,
      frameMsP95: p95,
      frameCount: this.frameCount,
      drawCalls: info ? info.drawCalls : 0,
      triangles: info ? info.triangles : 0,
      geometries: info ? info.geometries : 0,
      textures: info ? info.textures : 0,
      programs: info ? info.programs : 0,
      canvasWidth: this.bufferWidth,
      canvasHeight: this.bufferHeight,
      pixelRatio: this.pixelRatio,
      jsHeapMB: heap ? heap.usedJSHeapSize / (1024 * 1024) : null,
      gpuRenderer: info ? info.gpuRenderer : this.lastInfo.gpuRenderer,
      webglVersion: info ? info.glVersion : this.lastInfo.glVersion,
      activeLoops: this.raf ? 1 : 0,
      gl: {
        textures: info ? info.textures : 0,
        geometries: info ? info.geometries : 0,
        programs: info ? info.programs : 0,
      },
    };
  }

  /** Safe teardown: removes every listener/observer, the DOM node and GPU resources. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mounted = false;
    this.loadToken += 1;
    this.ready = false;
    this.stopLoop();

    this.detachRootListeners();
    this.detachEnvironmentListeners();

    if (this.engine) {
      try { this.engine.dispose(); } catch { /* context already gone */ }
      this.engine = null;
    }
    this.motion = null;
    this.library = null;
    this.rig = null;
    this.rigRest = null;
    this.listeners.clear();
    this.root.remove();
  }

  // -------------------------------------------------------------------------
  // DOM listeners (root-scoped pointer/keyboard only; env listeners are removed on dispose)

  private attachRootListeners(): void {
    this.root.addEventListener('pointermove', this.onPointerMove, { passive: true });
    this.root.addEventListener('pointerleave', this.onPointerLeave, { passive: true });
    this.root.addEventListener('pointercancel', this.onPointerLeave, { passive: true });
    this.root.addEventListener('click', this.onClick);
    this.root.addEventListener('keydown', this.onKeyDown);
    this.canvas.addEventListener('webglcontextlost', this.onContextLost as EventListener, false);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored, false);
  }

  private detachRootListeners(): void {
    this.root.removeEventListener('pointermove', this.onPointerMove);
    this.root.removeEventListener('pointerleave', this.onPointerLeave);
    this.root.removeEventListener('pointercancel', this.onPointerLeave);
    this.root.removeEventListener('click', this.onClick);
    this.root.removeEventListener('keydown', this.onKeyDown);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost as EventListener, false);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored, false);
  }

  private attachEnvironmentListeners(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.root);
    } else {
      window.addEventListener('resize', this.onWindowResize);
    }
    if (typeof IntersectionObserver !== 'undefined') {
      this.intersectionObserver = new IntersectionObserver((entries) => {
        const entry = entries[entries.length - 1];
        this.intersecting = entry ? entry.isIntersecting : true;
        this.updateActivity();
      }, { threshold: 0.01 });
      this.intersectionObserver.observe(this.root);
    }
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.hidden = document.visibilityState === 'hidden';
    this.mediaQuery?.addEventListener('change', this.onMediaQueryChange);
  }

  private detachEnvironmentListeners(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    if (typeof ResizeObserver === 'undefined') {
      window.removeEventListener('resize', this.onWindowResize);
    }
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.mediaQuery?.removeEventListener('change', this.onMediaQueryChange);
  }

  private onWindowResize = (): void => { this.resize(); };

  private onVisibilityChange = (): void => {
    this.hidden = document.visibilityState === 'hidden';
    this.updateActivity();
  };

  private onMediaQueryChange = (e: MediaQueryListEvent): void => {
    if (this.reducedMotionExplicit) return;
    this.reducedMotion = e.matches;
    this.root.dataset.reducedMotion = String(e.matches);
    if (e.matches) this.showFallback('reduced-motion');
    else if (this.fallbackReason === 'reduced-motion') void this.restoreLive('reduced-motion');
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this.interactive || this.disposed || this.mode !== 'live' || !this.motion) return;
    this.pointer.inside = true;
    const rect = this.root.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const radius = Math.max(1, (rect.width * VIEW.neutralVisibleFraction) / 2);
    const nx = (e.clientX - cx) / radius;
    const ny = -(e.clientY - cy) / radius;
    this.keyboardTarget.active = false;
    this.motion.setAttentionTarget(clamp(nx, -1.6, 1.6), clamp(ny, -1.6, 1.6));
    if (!this.manualProximity) {
      const dist = Math.hypot(nx, ny);
      const auto = clamp((1.3 - dist) / 0.75, 0, 1);
      this.lastAutoProximity = auto;
      this.motion.setProximity(auto);
    }
  };

  private onPointerLeave = (): void => {
    this.pointer.inside = false;
    if (this.disposed || this.mode !== 'live' || !this.motion) return;
    if (!this.manualProximity) {
      this.lastAutoProximity = 0;
      this.motion.setProximity(0);
    }
    if (!this.keyboardTarget.active) this.motion.setAttentionTarget(null);
  };

  private onClick = (e: MouseEvent): void => {
    if (!this.interactive || this.disposed || this.mode !== 'live' || !this.motion) return;
    e.preventDefault();
    this.motion.react('click');
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.interactive || this.disposed || this.mode !== 'live' || !this.motion) return;
    const step = 0.35;
    switch (e.key) {
      case 'Enter':
      case ' ':
      case 'Spacebar':
        e.preventDefault();
        this.motion.react('keyboard');
        break;
      case 'h':
      case 'H':
        e.preventDefault();
        this.motion.hop();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        this.setKeyboardTarget(-step, 0, false);
        break;
      case 'ArrowRight':
        e.preventDefault();
        this.setKeyboardTarget(step, 0, false);
        break;
      case 'ArrowUp':
        e.preventDefault();
        this.setKeyboardTarget(0, step, true);
        break;
      case 'ArrowDown':
        e.preventDefault();
        this.setKeyboardTarget(0, -step, true);
        break;
      case 'Escape':
      case '0':
        e.preventDefault();
        this.keyboardTarget.active = false;
        this.keyboardTarget.x = 0;
        this.keyboardTarget.y = 0;
        this.motion.setAttentionTarget(null);
        break;
      default:
        break;
    }
  };

  private setKeyboardTarget(dx: number, dy: number, verticalOnly: boolean): void {
    if (!this.keyboardTarget.active) {
      this.keyboardTarget.active = true;
      this.keyboardTarget.x = 0;
      this.keyboardTarget.y = 0;
      if (!verticalOnly) this.keyboardTarget.y = 0;
      if (verticalOnly) this.keyboardTarget.x = 0;
    }
    this.keyboardTarget.x = clamp(this.keyboardTarget.x + dx, -1, 1);
    this.keyboardTarget.y = clamp(this.keyboardTarget.y + dy, -1, 1);
    this.motion?.setAttentionTarget(this.keyboardTarget.x, this.keyboardTarget.y);
  }

  // -------------------------------------------------------------------------
  // WebGL context loss

  private onContextLost = (e: Event): void => {
    if (!this.engine) return;
    e.preventDefault();
    this.contextLost = true;
    this.root.dataset.context = 'lost';
    this.stopLoop();
    this.emit({ type: 'contextlost', reason: 'webglcontextlost' });
    // Keep the approved character visible while the GPU context is gone.
    this.showFallback('context-lost');
  };

  private onContextRestored = (): void => {
    if (!this.engine) return;
    this.contextLost = false;
    delete this.root.dataset.context;
    this.emit({ type: 'contextrestored' });
    if (this.mode === 'fallback' && this.fallbackReason === 'context-lost') {
      void this.restoreLive('contextrestored');
      return;
    }
    try {
      this.renderOnceSafe(true);
    } catch (err) {
      this.handleRenderError(err);
      return;
    }
    this.updateActivity();
  };

  // -------------------------------------------------------------------------
  // Loading, modes and fallbacks

  private isSoftFallback(reason: string): boolean {
    return reason === 'reduced-motion' || reason === 'demo' || reason === 'static-fallback'
      || reason === 'context-lost';
  }

  private showFallback(reason: string): void {
    if (this.disposed) return;
    this.fallbackReason = reason;
    this.setMode('fallback');
    this.ensureFallbackImage();
    this.updateActivity();
    this.emit({ type: 'fallback', reason });
  }

  private ensureFallbackImage(): void {
    if (this.fallbackImageLoaded) return;
    this.fallbackImageLoaded = true;
    const base = this.baseUrl;
    const src512 = joinUrl(base, ASSETS.fallback512);
    const src256 = joinUrl(base, ASSETS.fallback256);
    this.fallbackImage.srcset = `${src256} 256w, ${src512} 512w`;
    this.fallbackImage.sizes = `${Math.max(1, Math.round(this.lastCssWidth))}px`;
    this.fallbackImage.src = src512;
  }

  private setMode(mode: RuntimeMode): void {
    this.mode = mode;
    this.root.dataset.mode = mode;
    if (mode === 'live') delete this.root.dataset.fallbackReason;
    else if (mode === 'fallback' && this.fallbackReason) this.root.dataset.fallbackReason = this.fallbackReason;
    this.updateActivity();
  }

  private async restoreLive(reason: string): Promise<void> {
    if (this.disposed) return;
    if (this.mode !== 'fallback') return;
    if (!this.fallbackReason || !this.isSoftFallback(this.fallbackReason)) return;
    this.fallbackReason = null;
    const ok = await this.ensureLive();
    if (!ok || this.disposed) return;
    if (this.reducedMotion) {
      this.showFallback('reduced-motion');
      return;
    }
    if (this.mode === 'fallback' && this.fallbackReason && !this.isSoftFallback(this.fallbackReason)) return;
    this.fallbackReason = null;
    this.setMode('live');
    this.renderOnceSafe(true);
    this.emit({ type: 'resumed', reason });
  }

  private async ensureLive(): Promise<boolean> {
    if (this.ready && this.engine) return true;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.loadLive();
    try {
      return await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  private async loadLive(): Promise<boolean> {
    const token = this.loadToken;
    if (!isWebGL2Supported()) {
      this.showFallback('webgl2-unavailable');
      return false;
    }
    let engine: MascotEngine | null = null;
    try {
      engine = new MascotEngine(this.canvas, {
        shadowMapSize: this.shadowMapSize,
        antialias: this.antialias,
        lightGain: this.lightGain,
      });
      this.engine = engine;
      const assets: LoadedAssets = await engine.loadAssets(this.baseUrl);
      if (this.disposed || token !== this.loadToken) {
        engine.dispose();
        if (this.engine === engine) this.engine = null;
        return false;
      }
      this.rig = assets.rig;
      this.rigRest = {
        ground: assets.rig.rest.ground,
        bodyCenter: assets.rig.rest.bodyCenter,
        eyeSocketL: assets.rig.rest.eyeSocketL,
        eyeSocketR: assets.rig.rest.eyeSocketR,
        ring: assets.rig.rest.ring,
        cordOffset: assets.rig.rest.cordOffset,
      };
      this.library = new ClipLibrary(assets.clips);
      this.motion = new MotionCoordinator(this.library, {
        onEvent: (event) => this.emit(event),
      });
      if (this.initialExpression !== 'neutral') {
        this.motion.setExpression(this.initialExpression, { interruptClip: false });
      }
      this.ready = true;
      this.applyResize();
      this.applyPoseAndRender();
      this.lastInfo = engine.getInfo();
      if (this.mode === 'loading') {
        if (this.reducedMotion) {
          this.mode = 'fallback';
          this.fallbackReason = 'reduced-motion';
          this.root.dataset.mode = 'fallback';
          this.root.dataset.fallbackReason = 'reduced-motion';
          this.ensureFallbackImage();
        } else {
          this.setMode('live');
        }
      }
      this.emit({ type: 'ready' });
      this.updateActivity();
      return true;
    } catch (err) {
      if (engine && this.engine === engine) {
        try { engine.dispose(); } catch { /* ignore */ }
        this.engine = null;
      }
      this.motion = null;
      this.library = null;
      this.ready = false;
      this.showFallback('load-failed');
      this.emit({ type: 'error', reason: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Sizing and rendering

  private applyResize(): void {
    if (this.disposed) return;
    const rect = this.root.getBoundingClientRect();
    const size = resizedWithAspect(Math.round(rect.width * 100) / 100, Math.round(rect.height * 100) / 100);
    this.lastCssWidth = size.width;
    this.lastCssHeight = size.height;

    if (this.quality === 'baseline') {
      // Pre-optimisation baseline: render at the reference 1024 px buffer regardless of size.
      this.pixelRatio = 1;
      this.bufferWidth = 1024;
      this.bufferHeight = 1024;
      this.root.dataset.buffer = '1024x1024';
      if (this.fallbackImageLoaded) this.fallbackImage.sizes = `${Math.round(size.width)}px`;
      if (this.engine) this.engine.resize(1024, 1024, 1);
      return;
    }

    const deviceDpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const maxSide = Math.max(size.width, size.height);
    // Size-appropriate buffer: never larger than 1024 px on its longest side, DPR capped at 2.
    const fitDpr = Math.max(1, Math.min(this.maxDpr, 1024 / Math.max(1, maxSide)));
    const dpr = Math.min(deviceDpr, fitDpr);
    this.pixelRatio = dpr;
    this.bufferWidth = Math.max(1, Math.round(size.width * dpr));
    this.bufferHeight = Math.max(1, Math.round(size.height * dpr));
    this.root.dataset.buffer = `${this.bufferWidth}x${this.bufferHeight}`;
    if (this.fallbackImageLoaded) this.fallbackImage.sizes = `${Math.round(size.width)}px`;
    if (this.engine) this.engine.resize(size.width, size.height, dpr);
  }

  private applyPoseAndRender(): void {
    if (!this.engine || !this.motion) return;
    const pose: Readonly<ComposedPose> = this.motion.currentPose;
    evaluatePose(pose as ComposedPose, this.rigPose, this.rigRest ?? undefined);
    this.engine.applyPose(this.rigPose);
    this.engine.render();
    this.lastInfo = this.engine.getInfo();
  }

  private renderOnceSafe(force = false): void {
    if (!this.engine || !this.motion || this.mode !== 'live' || this.contextLost) return;
    if (!force && this.raf) return;
    try {
      this.applyPoseAndRender();
    } catch (err) {
      this.handleRenderError(err);
    }
  }

  private renderIfStaticLive(): void {
    if (this.mode !== 'live' || !this.engine || this.raf) return;
    // While paused the pose is frozen; API changes become visible on resume. When the loop
    // is stopped for another reason (hidden/offscreen), nothing should render either.
    if (this.paused || this.hidden || !this.intersecting || this.contextLost) return;
    this.renderOnceSafe(true);
  }

  private handleRenderError(err: unknown): void {
    this.stopLoop();
    this.emit({ type: 'error', reason: err instanceof Error ? err.message : String(err) });
    this.showFallback('render-failed');
  }

  private shouldAnimate(): boolean {
    return this.mounted && !this.disposed && this.mode === 'live' && this.ready
      && !this.paused && !this.contextLost && !this.hidden && this.intersecting
      && this.engine !== null && this.motion !== null;
  }

  private updateActivity(): void {
    if (this.disposed) return;
    const suspendedNow = this.ready && (this.hidden || !this.intersecting);
    if (suspendedNow !== this.suspended) {
      this.suspended = suspendedNow;
      this.root.dataset.suspended = String(suspendedNow);
      if (this.ready && this.mode === 'live') {
        this.emit({
          type: suspendedNow ? 'suspended' : 'resumed',
          reason: suspendedNow ? (this.hidden ? 'hidden-tab' : 'offscreen') : 'visible',
        });
      }
    }
    if (this.shouldAnimate()) {
      if (!this.raf) {
        this.lastTs = 0;
        this.raf = requestAnimationFrame(this.frame);
      }
    } else if (this.raf) {
      this.stopLoop();
    }
  }

  private stopLoop(): void {
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    this.lastTs = 0;
  }

  private recordFrame(rawMs: number): void {
    const capacity = 120;
    if (this.frameDurations.length < capacity) {
      this.frameDurations.push(rawMs);
    } else {
      this.frameDurations[this.frameIndex] = rawMs;
      this.frameIndex = (this.frameIndex + 1) % capacity;
    }
    this.frameCount += 1;
  }

  private frame = (now: number): void => {
    this.raf = 0;
    if (!this.shouldAnimate() || !this.motion || !this.engine) return;
    let dt = 0;
    if (this.lastTs !== 0) {
      const raw = now - this.lastTs;
      if (raw > 0 && raw < 1000) this.recordFrame(raw);
      dt = raw;
    }
    this.lastTs = now;
    this.motion.update(dt);
    try {
      this.applyPoseAndRender();
    } catch (err) {
      this.handleRenderError(err);
      return;
    }
    if (this.shouldAnimate()) this.raf = requestAnimationFrame(this.frame);
  };

  // -------------------------------------------------------------------------
  // Events

  private emit(raw: Omit<MascotEvent, 'timeMs'> & { timeMs?: number }): void {
    const event: MascotEvent = {
      ...raw,
      timeMs: raw.timeMs ?? this.motion?.getState().timeMs ?? 0,
    };
    const dispatch = (set: Set<MascotEventListener> | undefined): void => {
      if (!set) return;
      for (const listener of Array.from(set)) {
        try { listener(event); } catch (err) { console.error('[LunesRuntime] listener error', err); }
      }
    };
    dispatch(this.listeners.get(event.type));
    dispatch(this.listeners.get('*'));
  }
}

/** Convenience factory: creates the runtime, appends it and resolves after mount. */
export async function createMascot(options: MascotRuntimeOptions): Promise<MascotRuntime> {
  const runtime = new MascotRuntime(options);
  await runtime.mount();
  return runtime;
}

export type { ClipPack };
