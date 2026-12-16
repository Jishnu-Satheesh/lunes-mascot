import { EXPRESSION_LABELS, EXPRESSION_NAMES } from './runtime/constants.ts';
import { MascotRuntime, type RuntimeQuality } from './runtime/runtime.ts';
import type { ExpressionName, MascotEvent } from './runtime/types.ts';

const params = new URLSearchParams(location.search);
const initialTheme = params.get('theme') === 'dark' ? 'dark' : 'light';
const quality: RuntimeQuality = params.get('quality') === 'baseline' ? 'baseline' : 'optimized';
const initialWidth = Math.min(320, Math.max(56, Number(params.get('width')) || 256));

const html = document.documentElement;
html.dataset.theme = initialTheme;

const stage = document.getElementById('stage') as HTMLElement;
const mount = document.getElementById('mascot-mount') as HTMLElement;
const statusDot = document.getElementById('status-dot') as HTMLElement;
const statusText = document.getElementById('status-text') as HTMLElement;
const pillBuffer = document.getElementById('pill-buffer') as HTMLElement;
const pillMode = document.getElementById('pill-mode') as HTMLElement;
const expressionChips = document.getElementById('expression-chips') as HTMLElement;
const scaleGroup = document.getElementById('scale-group') as HTMLElement;
const scaleRange = document.getElementById('scale-range') as HTMLInputElement;
const scaleOutput = document.getElementById('scale-output') as HTMLOutputElement;
const clipSelect = document.getElementById('clip-select') as HTMLSelectElement;
const btnHop = document.getElementById('btn-hop') as HTMLButtonElement;
const btnReact = document.getElementById('btn-react') as HTMLButtonElement;
const btnPause = document.getElementById('btn-pause') as HTMLButtonElement;
const btnReset = document.getElementById('btn-reset') as HTMLButtonElement;
const btnPlay = document.getElementById('btn-play') as HTMLButtonElement;
const toggleFallback = document.getElementById('toggle-fallback') as HTMLInputElement;
const toggleReduced = document.getElementById('toggle-reduced') as HTMLInputElement;
const toggleLoopClip = document.getElementById('toggle-loop-clip') as HTMLInputElement;
const eventLog = document.getElementById('event-log') as HTMLElement;
const stFps = document.getElementById('st-fps') as HTMLElement;
const stFrame = document.getElementById('st-frame') as HTMLElement;
const stP95 = document.getElementById('st-p95') as HTMLElement;
const stCalls = document.getElementById('st-calls') as HTMLElement;
const stTris = document.getElementById('st-tris') as HTMLElement;
const stCanvas = document.getElementById('st-canvas') as HTMLElement;
const stHeap = document.getElementById('st-heap') as HTMLElement;
const stQuality = document.getElementById('st-quality') as HTMLElement;
const stGpu = document.getElementById('st-gpu') as HTMLElement;

stQuality.textContent = quality;
let currentWidth = initialWidth;
let runtime: MascotRuntime | null = null;

// --- Expression chips -------------------------------------------------------
for (const name of EXPRESSION_NAMES) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chip';
  btn.dataset.expr = name;
  btn.textContent = EXPRESSION_LABELS[name as ExpressionName];
  if (name === 'neutral') btn.classList.add('is-active');
  btn.addEventListener('click', () => {
    runtime?.setExpression(name as ExpressionName);
  });
  expressionChips.appendChild(btn);
}

function setActiveExpression(name: string): void {
  for (const el of Array.from(expressionChips.querySelectorAll<HTMLButtonElement>('.chip'))) {
    el.classList.toggle('is-active', el.dataset.expr === name);
  }
}

// --- Scale ------------------------------------------------------------------
function applyWidth(width: number, updateControls = true): void {
  currentWidth = Math.min(320, Math.max(56, Math.round(width)));
  runtime?.setSize(currentWidth);
  if (updateControls) {
    scaleRange.value = String(currentWidth);
  }
  scaleOutput.textContent = `${currentWidth} px`;
  for (const el of Array.from(scaleGroup.querySelectorAll<HTMLButtonElement>('.segmented__btn'))) {
    el.classList.toggle('is-active', Number(el.dataset.width) === currentWidth);
  }
}

for (const el of Array.from(scaleGroup.querySelectorAll<HTMLButtonElement>('.segmented__btn'))) {
  el.addEventListener('click', () => applyWidth(Number(el.dataset.width)));
}
scaleRange.addEventListener('input', () => applyWidth(Number(scaleRange.value), false));

// --- Theme ------------------------------------------------------------------
for (const el of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-theme-btn]'))) {
  el.addEventListener('click', () => {
    const theme = el.dataset.themeBtn === 'dark' ? 'dark' : 'light';
    html.dataset.theme = theme;
    stage.dataset.theme = theme;
    if (runtime) runtime.root.dataset.theme = theme;
    for (const other of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-theme-btn]'))) {
      other.classList.toggle('is-active', other === el);
    }
  });
}

// --- Event log --------------------------------------------------------------
function logEvent(text: string, detail = ''): void {
  const li = document.createElement('li');
  const stamp = document.createElement('span');
  stamp.textContent = text;
  const info = document.createElement('span');
  info.textContent = detail;
  li.append(stamp, info);
  eventLog.prepend(li);
  while (eventLog.children.length > 9) eventLog.lastElementChild?.remove();
}

function describeEvent(ev: MascotEvent): string {
  switch (ev.type) {
    case 'landing': return `clip ${ev.clipId ?? '—'} · rootZ ${(ev.rootZ ?? 0).toFixed(3)} BU`;
    case 'settled': return `clip ${ev.clipId ?? '—'}`;
    case 'clipstart': return ev.clipId ?? '';
    case 'clipend': return ev.clipId ?? '';
    case 'expressionchange': return ev.expression ?? '';
    case 'fallback': return ev.reason ?? '';
    case 'error': return ev.reason ?? '';
    default: return ev.reason ?? ev.clipId ?? '';
  }
}

function handleEvent(ev: MascotEvent): void {
  logEvent(ev.type, describeEvent(ev));
  if (ev.type === 'expressionchange' && ev.expression) setActiveExpression(ev.expression);
  if (ev.type === 'clipend' && toggleLoopClip.checked && ev.clipId) {
    runtime?.playClip(ev.clipId, { fadeMs: 140 });
  }
  if (ev.type === 'fallback') {
    toggleFallback.checked = ev.reason === 'demo';
  }
  refreshStatus();
}

// --- Status -----------------------------------------------------------------
function refreshStatus(): void {
  if (!runtime) return;
  const mode = runtime.getMode();
  const reason = runtime.getFallbackReason();
  statusDot.classList.toggle('is-live', mode === 'live');
  statusDot.classList.toggle('is-fallback', mode === 'fallback');
  if (mode === 'live') {
    const state = runtime.getMotionState();
    const expr = runtime.getExpression();
    const clip = state?.activeClipId ? ` · ${state.activeClipId}` : '';
    const hop = state?.airborne ? ' · airborne' : '';
    statusText.textContent = `Live · ${EXPRESSION_LABELS[expr]}${clip}${hop}`;
  } else if (mode === 'fallback') {
    statusText.textContent = `Static fallback (${reason ?? 'fallback'})`;
  } else {
    statusText.textContent = 'Loading runtime…';
  }
  pillMode.textContent = `mode ${mode}`;
  pillBuffer.textContent = runtime.root.dataset.buffer ? `buffer ${runtime.root.dataset.buffer}` : 'buffer —';
  btnPause.textContent = runtime.isPaused() ? 'Resume' : 'Pause';
  toggleReduced.checked = runtime.getReducedMotion();
}

// --- Controls ---------------------------------------------------------------
btnHop.addEventListener('click', () => { runtime?.hop(); });
btnReact.addEventListener('click', () => { runtime?.react('button'); });
btnPause.addEventListener('click', () => {
  if (!runtime) return;
  if (runtime.isPaused()) runtime.resume(); else runtime.pause();
  refreshStatus();
});
btnReset.addEventListener('click', () => {
  runtime?.reset();
  toggleLoopClip.checked = false;
  setActiveExpression('neutral');
  refreshStatus();
});
btnPlay.addEventListener('click', () => {
  runtime?.playClip(clipSelect.value);
});
toggleFallback.addEventListener('change', () => {
  runtime?.setStaticFallback(toggleFallback.checked, 'demo');
  refreshStatus();
});
toggleReduced.addEventListener('change', () => {
  runtime?.setReducedMotion(toggleReduced.checked);
  refreshStatus();
});

// --- Stats ticker -----------------------------------------------------------
function fmt(n: number, digits = 1): string {
  return Number.isFinite(n) ? n.toFixed(digits) : '—';
}

setInterval(() => {
  if (!runtime) return;
  const s = runtime.getStats();
  stFps.textContent = s.mode === 'live' ? fmt(s.fps, 0) : '—';
  stFrame.textContent = s.mode === 'live' && s.frameMs > 0 ? `${fmt(s.frameMs, 1)} ms` : '—';
  stP95.textContent = s.mode === 'live' && s.frameMsP95 > 0 ? `${fmt(s.frameMsP95, 1)} ms` : '—';
  stCalls.textContent = s.mode === 'live' ? String(s.drawCalls) : '—';
  stTris.textContent = s.mode === 'live' ? String(s.triangles) : '—';
  stCanvas.textContent = `${s.canvasWidth}×${s.canvasHeight}`;
  stHeap.textContent = s.jsHeapMB === null ? 'n/a' : `${fmt(s.jsHeapMB, 1)} MB`;
  stGpu.textContent = `${s.gpuRenderer || 'WebGL renderer —'} · ${s.webglVersion || 'WebGL2'} · dpr ${fmt(s.pixelRatio, 2)}`;
  refreshStatus();
}, 400);

// --- Boot -------------------------------------------------------------------
async function boot(): Promise<void> {
  runtime = new MascotRuntime({
    container: mount,
    baseUrl: './assets',
    visibleWidth: initialWidth,
    interactive: true,
    theme: initialTheme as 'light' | 'dark',
    quality,
    onEvent: handleEvent,
  });
  (window as unknown as { __lunes?: unknown }).__lunes = {
    runtime,
    applyWidth,
    MascotRuntime,
    get quality() { return quality; },
  };
  await runtime.mount();
  applyWidth(currentWidth);
  refreshStatus();
  const pack = runtime.getClipLibrary()?.pack;
  if (pack) {
    clipSelect.innerHTML = '';
    for (const clip of pack.clips) {
      const opt = document.createElement('option');
      opt.value = clip.id;
      opt.textContent = `${clip.id.replace(/^A05_/, '')} — ${clip.durationMs} ms · ${clip.layer}`;
      clipSelect.appendChild(opt);
    }
    clipSelect.value = 'A05_COMBINED_CURIOUS_VISITOR_5500';
  }
  setActiveExpression(runtime.getExpression());
  logEvent('runtime', `mounted · ${runtime.getMode()}`);
}

void boot();
