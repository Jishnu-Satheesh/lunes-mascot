# LUNES — Mascot Runtime v1

Reusable, interactive Three.js runtime for the approved LUNES character. Built from the
authoritative Animation 05 / Rig 04 sources without modifying them, and verified against the
approved neutral render and the Blender reference samples.

```
runtime/
├─ src/runtime/          framework-free runtime (TypeScript, Three.js only at the engine edge)
│  ├─ pose.ts            TypeScript pose evaluator (16 controls + ROOT, 8 lid keys, 8 cord keys)
│  ├─ compose.ts         Animation 05 six-layer composition with explicit channel ownership
│  ├─ tracks.ts          Clip library + linear 60 fps sampling
│  ├─ motion.ts          Live motion coordinator (no DOM/Three imports; unit-tested in Node)
│  ├─ materials.ts       Calibrated studio materials + procedural clay shader
│  ├─ engine.ts          Three.js WebGL2 scene, morph targets, lights, quality/resize
│  └─ runtime.ts         Public MascotRuntime facade (DOM, interaction, fallbacks, lifecycle)
├─ src/main.ts           Review page (index.html)
├─ src/compare.ts        Visual comparison sheet (compare.html)
├─ public/assets/        Versioned runtime assets (GLB, rig, clips, static fallbacks)
├─ evidence/             Parity, payload, performance and visual-comparison evidence
├─ tests/                Unit tests (pose + controller) and CDP browser test suite
├─ scripts/evidence.mjs  Evidence capture (payload, perf, screenshots)
└─ dist/                 Production build (`pnpm run build`)
```

## Quick start

Requirements: Node ≥ 22.18 (Node 26 used here, for native TypeScript test execution), pnpm.
Runtime dependency: `three@0.187.0` only. Build/test tooling: `vite@8.4.4`,
`typescript@5.9.3`, `@types/three@0.187.0`, `@types/node@26.6.12` (exact pins, lockfile
committed as `pnpm-lock.yaml`). No UI framework, animation library or image loader.

```bash
cd runtime
pnpm install --frozen-lockfile
pnpm run typecheck      # tsc --noEmit
pnpm test:unit          # 23 tests: Blender parity + clip/controller behaviour
pnpm run build          # production build -> dist/
pnpm run preview        # loopback only: http://127.0.0.1:4173/
pnpm test:browser       # 20 CDP checks against the production build (needs preview running)
pnpm run evidence       # writes evidence/payload.json, perf.json, screenshots/ (needs preview)
```

Review page (`/`): light default, live pointer tracking, light/dark theme, scale
(80/110/160/256 px + slider), expressions, clips, hop, pause/reset, static-fallback and
reduced-motion demos, performance stats and event log. URL parameters:
`?theme=light|dark&quality=optimized|baseline&width=N`.
Comparison sheet (`/compare.html`): `?theme=&widths=80,110,160,256&freeze=1&quality=`.

## Embedding API

```ts
import { createMascot, MascotRuntime } from './src/runtime/index.ts';

const runtime = await createMascot({
  container: '#lunes-mascot',   // element or selector
  baseUrl: '/lunes',            // directory containing the files from public/assets/
  visibleWidth: 160,            // requested visible character width in CSS px
  interactive: true,            // pointer attention + click/tap reaction (default true)
  decorative: false,            // true removes role/label/tab stop for decorative use
  reducedMotion: undefined,     // defaults to prefers-reduced-motion
  theme: 'light',               // only sets data-theme; the runtime paints no background
});
```

The root element is a square `aspect-ratio: 1/1` box (`width = visibleWidth / 0.70039`, the
neutral visible fraction of the framing); only an initial `visibleWidth` or a container with a
defined width is needed, so there is no layout shift when the canvas sizes itself. The WebGL
canvas has a transparent clear colour and the injected CSS adds no border, shadow or
background; the page/parent supplies `#F5F2EE` (light) or `#1D1D1E` (dark). The character is
never recoloured for dark mode.

### Methods

| Method | Behaviour |
| --- | --- |
| `mount(): Promise<void>` | Creates the DOM shell and loads rig/clips/GLB; falls back to the static PNG on failure. Can also be called via constructor + `mount()`. |
| `setAttentionTarget(x, y)` | Normalised attention target (`x` right, `y` up, 1 ≈ visible edge); `null` returns to neutral with a soft blink. |
| `setProximity(p)` | Manual proximity 0–1 for curiosity (overrides automatic pointer-derived proximity until cleared with `setProximity(null)`). |
| `setExpression(name)` | Smoothly interrupts any active clip to the live expression (`neutral`, `curious`, `focused`, `surprised`, `discovery`, `proud`, `resting`, `farewell`). |
| `playClip(idOrSlug, { loop?, fadeMs?, reason? })` | Plays one of the 36 Animation 05 clips (30 clips + 6 holds). |
| `stopClip(fadeMs?)` | Releases a clip back to live motion (in-flight root arcs still land). |
| `hop(): boolean` | Plays `A05_HOP_780` (780 ms). Returns `false` while an arc is already airborne. |
| `react(reason?)` | Click/tap/keyboard reaction: `A05_EXPR_SURPRISE_1200`. |
| `requestBlink('both' \| 'left' \| 'right' \| 'double')` | Requests an independent blink pulse. |
| `reset()` | Returns to live neutral (clears clips, expression, attention, proximity, events state). |
| `pause()` / `resume()` / `isPaused()` | Freezes/continues the controller clock and rAF loop. |
| `setReducedMotion(bool)` / `getReducedMotion()` | Reduced motion shows the approved static image by default; can be toggled at runtime. |
| `setStaticFallback(bool, reason?)` | Demo/forced static fallback (`reason` e.g. `'demo'`, `'static-fallback'`). |
| `setSize(visibleWidth)` / `resize()` | Sets visible width / re-measures the container. Buffer is CSS size × DPR, capped at 1024. |
| `on(type, listener)` / `off(type, listener)` | Subscribes to events (`'*'` for all). |
| `getMode()`, `getFallbackReason()`, `isReady()` | `'loading' \| 'live' \| 'fallback'` and reason. |
| `getStats()` | FPS/frame/p95, draw calls, triangles, geometries, textures, programs, buffer, DPR, JS heap, GPU renderer, WebGL version, active loops. |
| `getPose()`, `getMotionState()`, `getExpression()`, `getClipLibrary()` | Introspection for integration/tests. |
| `getEngineForTesting()` | Low-level engine handle (tests/debug only). |
| `dispose()` | Stops rAF, detaches all listeners/observers, frees GL resources, removes DOM; safe to remount. |

### Events

Listeners receive `{ type, timeMs, clipId?, expression?, reason?, rootZ? }`. `timeMs` is the
controller clock in milliseconds (not wall time, not affected by page animations). Hop events
relative to `hopstart`: `takeoff` +110, `apex` +345, `landing` +580, `settled` +780.
Full list: `ready`, `clipstart`, `clipend`, `expressionchange`, `hopstart`, `takeoff`, `apex`,
`landing`, `settled`, `reaction`, `fallback`, `contextlost`, `contextrestored`, `suspended`,
`resumed`, `error`.

### Interaction and accessibility

- Pointer tracking is attached only to the runtime root (`pointermove`, `pointerleave`,
  `pointercancel`, `click`, `keydown` on the focusable root). There are **no** global pointer
  listeners; moving the pointer elsewhere on the page does not move the mascot.
- Native cursor (`cursor: pointer`) is preserved on the interactive root; the canvas itself has
  `pointer-events: none`. `touch-action: manipulation` avoids double-tap zoom.
- Keyboard (when focused): `Enter`/`Space` react, `H` hops, arrow keys look around, `Escape`/`0`
  returns to neutral. Decorative mode is not focusable and has no accessible name.
- Default accessibility: `role="img"`, `aria-label` ("Interactive mascot. Enter or Space
  reacts, H hops, arrow keys look around, Escape returns to neutral."), `tabindex="0"`,
  `:focus-visible` outline.
- Reduced motion (`prefers-reduced-motion: reduce`) mounts the optimized static PNG with no
  animation loop. Users can opt back into live motion with the API/toggle.
- Offscreen and hidden-tab instances suspend their rAF loop via `IntersectionObserver` and
  `visibilitychange`; they resume automatically.
- WebGL2 is detected before creating a renderer. Load failure, render failure, context loss and
  missing WebGL2 show the static approved PNG (`fallbackReason` reports the cause); context
  restore returns to live.

## Astro boundary

The runtime is browser-only and framework-agnostic; integrate it as a client island. Keep all
`three`/WebGL code out of server frontmatter and out of SSR routes. In an Astro project using
this directory as a workspace source (or copied under `src/runtime/`):

1. Copy `runtime/public/assets/` to the Astro site's `public/lunes/` (or import URLs from
   `src/assets/`). Keep the filenames; they are the asset contract.
2. Create a small wrapper component:

```astro
---
// src/components/LunesMascot.astro
interface Props { visibleWidth?: number; decorative?: boolean; label?: string }
const { visibleWidth = 160, decorative = false, label } = Astro.props;
---
<div class="lunes-mascot" data-lunes-mascot data-width={visibleWidth}
     data-decorative={String(decorative)} data-label={label ?? ''}
     style={`width:${visibleWidth / 0.70039}px`}></div>

<script>
  import { createMascot, type MascotRuntime } from '../../runtime/src/runtime/index.ts';
  const mount = document.querySelector<HTMLElement>('[data-lunes-mascot]');
  if (mount) {
    const runtime: MascotRuntime = await createMascot({
      container: mount,
      baseUrl: '/lunes',
      visibleWidth: Number(mount.dataset.width) || 160,
      decorative: mount.dataset.decorative === 'true',
      label: mount.dataset.label || undefined,
    });
    // Optional hooks for page copy / analytics:
    runtime.on('landing', (e) => window.dispatchEvent(new CustomEvent('lunes:landing', { detail: e })));
  }
</script>

<style>
  .lunes-mascot :global(.lunes-runtime) { width: 100%; }
</style>
```

Notes for the boundary:

- Astro bundles the `<script>` with Vite; `three` is only imported in the client bundle. Never
  import the runtime from `.astro` frontmatter or an SSR endpoint.
- The host component owns layout/background (`#F5F2EE` / `#1D1D1E`). Do not add a card, border,
  shadow or rounded box around the canvas; the runtime root and canvas are transparent.
- `baseUrl` must resolve to the directory holding `lunes-mascot-v1.glb`, `lunes-rig-v1.json`,
  `lunes-clips-v1.json` and the fallback PNGs relative to the deployed page.
- For text-heavy pages pass `decorative: true` when a heading already names Lunes; otherwise
  keep the default accessible `role="img"` + keyboard controls.
- Respect reduced motion automatically (`prefers-reduced-motion`); no extra host logic needed.
- The runtime adds one `<style id="lunes-runtime-styles">` to `<head>` and one root element per
  mount; `dispose()` removes the root, listeners and observers (the shared style element stays).

## Asset contract and regeneration

Shipped files in `public/assets/`:

| File | Purpose | Size |
| --- | --- | --- |
| `lunes-mascot-v1.glb` | 9 unparented meshes (Body, Eye_L/R, UpperLidL/R, LowerLidL/R, Monocle_Ring, Monocle_Cord); int16-quantised positions/normals/morph deltas (`KHR_mesh_quantization`), u16 indices; 8 relative lid shape keys per lid, 8 cord keys. 32,712 vertices / 65,392 triangles. | 1,343,720 B raw; 895,274 gzip; 360,407 brotli |
| `lunes-rig-v1.json` | Rest measurements, channel limits, morph map, geometry/encoding manifest. | 5,838 B |
| `lunes-clips-v1.json` | Animation 05 30 clips + 6 holds, 60 fps linear samples for 16 channels + `rootZ`, markers, end presets. | 629,759 B raw; 98,416 gzip; 61,662 brotli |
| `lunes-fallback-512.png`, `lunes-fallback-256.png`, `lunes-fallback-v1.json` | Optimized transparent static fallback from `renders/animation-05/stills/neutral.png`. | 124,141 / 34,771 / 396 B |

Reproducible generators (run with the Blender 5.2.6 LTS at `~/.local/bin/blender` on a
working copy; canonical `.blend` files are never modified):

```bash
python3 scripts/export_runtime_assets.py   # working copy + GLB + rig manifest (writer is pure Python)
python3 scripts/export_runtime_clips.py    # clip pack
python3 scripts/export_runtime_parity.py   # Blender reference samples (30 poses + 36 clip checks)
python3 scripts/export_runtime_fallback.py # optimized fallback PNGs
```

Working copies are written under `runtime/build/working/` (ignored). Material note: the GLB
carries one inert placeholder material; the runtime builds the calibrated studio materials
procedurally, including the object-space FBM clay roughness/colour and screen-derivative bump.
Morph-target normals are omitted from the GLB (base normals retained) as a deliberate size
trade-off; the clay shading hides the difference.

## Implementation notes

- **Coordinates**: Blender `(x, y, z)` → runtime `(x, z, −y)`. The hierarchy is rebuilt in the
  engine (`root → pivot → frame → body / eye sockets → eyes+lids / ring → cord`). Pose outputs:
  socket local `(bx, bz, −by)` scale `(1, szAlert, 1−0.37·blink)`, ring local
  `(rx·W, rz·H, −(ry − 0.448(W−1) − 0.0015·monocleFollow))`, cord offset, head
  `q = qZ(−12°·tilt) · qY(+20°·turn)` (verified against Blender world matrices).
- **Blink closure**: `closure = baseClosure + (1 − baseClosure) × blinkEnvelope`; envelopes are
  independent per eye (both/left/right/double pulses) and never exceed 1. Lid shape-key
  weights are `max(0, 1 − |8·blink − k|)`, k = 1..8.
- **Six layers**: Ambient (breath ±0.55 / 4.6 s) → Attention (gaze/head springs, pointer and
  keyboard targets, biases) → Expression (presets, smoothed τ 170 ms, proximity curiosity
  bias) → Blink (envelopes + closure formula) → Physical (root height + squash weight; a
  carried hop arc keeps absolute ownership of `rootZ` during facial crossfades) → Secondary
  (monocle follow + damped cord spring). Channels have explicit owners and bounded combination
  rules; poses are never summed wholesale.
- **Clips**: time-based playback from accumulated `dt` (clamped 100 ms), never frame counts or
  any page/ambient speed factor. Clip switches snapshot the outgoing pose and crossfade with a
  smoothstep; interrupting a root-bearing clip spawns a physical carry that samples the
  outgoing arc/squash until landing/settle.
- **Lighting**: orthographic camera (scale 2.85), `NoToneMapping`, sRGB output, transparent
  clear; calibrated spot key at `(-3, 3.6, 3.6)` intensity 76, directional fill `(2.6, −2.4,
  3.4)` 1.7, warm rim `(3, 3, −2)` 0.45, hemisphere 0.8; `PCFShadowMap` (Three r187; soft PCF
  was removed), shadow map 1024 optimized / 2048 baseline.
- **Quality**: `optimized` (default) caps the drawing buffer at 1024 on the longest side and
  sizes it to CSS px × min(DPR, 2) with a 1024 shadow map and no MSAA. `baseline` forces the
  1024² buffer, DPR 1, 2048 shadow map and MSAA for comparison.

## Validation evidence

All checks were run against the production build (`dist/` served by `vite preview` on
`127.0.0.1:4173`) with Chrome 159 on the real GPU —
`ANGLE (Intel, Mesa Intel(R) HD Graphics 620 (KBL GT2), OpenGL 4.6)`, WebGL 2.0.

| Check | Result | Evidence |
| --- | --- | --- |
| Pose parity vs Blender (30 poses, 9 parts) | world matrices, morph weights, sampled vertices and bounds match within GLB int16 quantisation tolerance (unit test `pose.test.ts`) | `evidence/parity-blender-reference.json` |
| Clip pack vs Blender action evaluation (36 clips, 87,934 samples) | max abs error 3.33e-8 | `evidence/parity-blender-reference.json` |
| Unit tests (`pnpm test:unit`) | 23/23 pass — pose parity, clip sampling, six-layer rules, blink closure, hop 110/345/580/780 ms and 0.299864 BU peak, arc carry on interruption, pointer reversal/neutral, proximity, independent blinks, presets, pause, time-based timing, reset | `tests/pose.test.ts`, `tests/controller.test.ts` |
| Browser tests (`pnpm test:browser`) | 20/20 pass — live WebGL2 boot, root-scoped pointers, gaze reversal/neutral, proximity, click/tap/keyboard, hop events, arc preservation, smooth expression change, pause/resume, reduced-motion default/static demo, dark/light pixel identity, resize/no layout shift, hidden/offscreen suspension, context loss/restore, teardown/remount, load failure, WebGL2 unavailable, `prefers-reduced-motion` boot | `tests/browser.mjs` |
| Visual calibration vs approved neutral render (1024²) | silhouette IoU 0.9973; mean abs RGB difference ≈ 1.3–2.6/255 on light and dark; body median sRGB ≈ (219, 89, 51) vs approved (219, 89, 51) area | captured during calibration; comparison sheets below |
| Visual comparison on `#F5F2EE` / `#1D1D1E` at 80/110/160/256 px | all live, buffers 114/157/228/366 px, visible widths 80/110/160/256 px, square, transparent root/canvas, no border/shadow, identical character pixels across themes | `evidence/screenshots/compare-light.png`, `compare-dark.png`, `compare-light-dark.png`, review page light/dark/fallback |
| Payload budget | live payload **568.6 kB brotli** (1.17 MB gzip, 2.67 MB raw); assets: GLB 360.4 kB / clips 61.7 kB brotli; fallback-inclusive brotli 267.8 kB (512 PNG) / 179.5 kB (256 PNG) | `evidence/payload.json` |
| Performance on Intel HD Graphics 620 (hardware) | optimized: 58.4–59.8 fps (mean 16.6–17.0 ms, p95 16.7–16.8 ms) across 80–256 px; baseline (fixed 1024²): 56.6–57.8 fps (mean 17.2–17.6 ms, p95 16.8–33.3 ms); 18 draw calls (main + shadow), 130,784 triangles, 9 geometries, 8 textures/programs, JS heap ~13–51 MB | `evidence/perf.json` |
| Software renderer comparison | SwiftShader at 256 px: baseline 2.1 fps (426 ms/frame), optimized 4.5 fps (208 ms/frame) — clearly not a GPU target; hardware results above are from the real Intel GPU | `evidence/perf.json` (`softwareRuns`) |

Performance target: ~60 fps at review sizes on the Intel HD Graphics 620 (achieved, 58–60 fps
with optimized buffers) and ≥30 fps on that GPU (comfortably exceeded). The more expensive
baseline configuration still reaches ~57 fps on the GPU, but uses a 1024² buffer even at 80 px,
which is why the optimized configuration is the default. Software-only headless Chrome falls
back to SwiftShader and is not representative; run evidence capture with
`--use-gl=angle --use-angle=gl --ignore-gpu-blocklist --enable-gpu` (as `engine`/tests do) or on
a normal GPU-backed browser.

## Protected sources

The canonical `.blend` files, product app, `lunes-website` and other non-runtime sources were
not modified. Export scripts read canonical sources into working copies under
`runtime/build/working/`. Pre/post hashes of the 2,321 non-runtime files and the three
canonical `.blend` sources were compared with `sha256sum -c` after all work.
