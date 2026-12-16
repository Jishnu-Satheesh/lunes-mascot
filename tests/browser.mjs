/**
 * Browser integration tests against the production build, driven by the Chrome DevTools
 * Protocol (no test framework dependency). Covers WP D (interaction API) and WP G (fallbacks,
 * lifecycle) on the real Intel HD Graphics 620 GPU.
 *
 * Usage: node tests/browser.mjs [baseUrl]
 */

import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { launchChrome } from './cdp.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:4173/';
const GPU_ARGS = ['--use-gl=angle', '--use-angle=gl', '--ignore-gpu-blocklist', '--enable-gpu'];
const OUT_DIR = '/tmp/opencode/lunes/browser';
mkdirSync(OUT_DIR, { recursive: true });

const results = [];
let failures = 0;

async function run(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`✔ ${name}`);
  } catch (err) {
    failures += 1;
    results.push({ name, ok: false, ms: Date.now() - started, error: err instanceof Error ? err.message : String(err) });
    console.log(`✖ ${name}`);
    console.log(`  ${err instanceof Error ? err.message : err}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await launchChrome({ width: 1280, height: 1000, extraArgs: GPU_ARGS });
const { evaluate, waitFor, sendMouse, pressKey, screenshot, send } = browser;

async function reset() {
  await evaluate(`(() => { window.__lunes.runtime.reset(); if (window.__ev) window.__ev.length = 0; return true; })()`);
  await sleep(250);
}

async function fallbackInfo() {
  return evaluate(`(() => {
    const i = document.querySelector('.lunes-runtime__fallback');
    return { complete: i.complete, naturalWidth: i.naturalWidth, currentSrc: i.currentSrc, src: i.getAttribute('src'), display: getComputedStyle(i).display, opacity: getComputedStyle(i).opacity };
  })()`);
}

async function rootRect() {
  return evaluate(`(() => { const r = document.querySelector('.lunes-runtime').getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height, cx:r.x+r.width/2, cy:r.y+r.height/2 }; })()`);
}

async function installRecorder() {
  await evaluate(`(() => {
    const r = window.__lunes.runtime;
    window.__ev = [];
    r.on('*', (e) => window.__ev.push({ ...e }));
    return true;
  })()`);
}

async function events() {
  return evaluate(`window.__ev || []`);
}

async function stats() {
  return evaluate(`window.__lunes.runtime.getStats()`);
}

async function pose() {
  return evaluate(`window.__lunes.runtime.getPose()`);
}

async function motionState() {
  return evaluate(`window.__lunes.runtime.getMotionState()`);
}

try {
  await browser.navigate(BASE);
  await waitFor(`window.__lunes && window.__lunes.runtime && window.__lunes.runtime.getMode() === 'live'`, { timeout: 30000 });
  await installRecorder();
  await sleep(300);

  await run('boots live WebGL2 on the Intel HD 620 with 9 meshes and no page errors', async () => {
    const s = await stats();
    assert.equal(s.mode, 'live');
    assert.equal(s.ready, true);
    assert.match(s.webglVersion, /WebGL 2\.0/);
    assert.match(s.gpuRenderer, /Intel|ANGLE/);
    assert.ok(s.drawCalls >= 9, `draw calls ${s.drawCalls}`);
    assert.ok(s.triangles >= 65392, `triangles ${s.triangles}`);
    assert.equal(s.geometries, 9);
    assert.equal(browser.pageErrors.length, 0, browser.pageErrors.join('\n'));
    const dom = await evaluate(`(() => {
      const root = document.querySelector('.lunes-runtime');
      const canvas = root.querySelector('canvas');
      const rr = root.getBoundingClientRect();
      const cr = canvas.getBoundingClientRect();
      return {
        square: Math.abs(rr.width - rr.height) < 0.5,
        canvasFills: Math.abs(cr.width - rr.width) < 0.5 && Math.abs(cr.height - rr.height) < 0.5,
        cursor: getComputedStyle(root).cursor,
        canvasPointerEvents: getComputedStyle(canvas).pointerEvents,
        background: getComputedStyle(root).backgroundColor,
        buffer: root.dataset.buffer,
        role: root.getAttribute('role'),
        label: root.getAttribute('aria-label'),
        tabIndex: root.tabIndex,
      };
    })()`);
    assert.equal(dom.square, true, 'root is square (zero layout shift)');
    assert.equal(dom.canvasFills, true, 'canvas fills root');
    assert.equal(dom.cursor, 'pointer', 'native cursor preserved');
    assert.equal(dom.canvasPointerEvents, 'none');
    assert.match(dom.background, /rgba\(0, 0, 0, 0\)|transparent/);
    assert.match(dom.buffer, /^\d+x\d+$/);
    assert.equal(dom.role, 'img');
    assert.match(dom.label, /Lunes/);
    assert.equal(dom.tabIndex, 0);
    assert.ok(s.canvasWidth <= 1024 && s.canvasHeight <= 1024, `size-appropriate buffer ${s.canvasWidth}x${s.canvasHeight}`);
  });

  await run('pointer listeners are root-scoped (document pointer does not move the mascot)', async () => {
    await reset();
    const before = await motionState();
    assert.equal(before.attentionActive, false);
    await sendMouse('mouseMoved', 5, 5);
    await sleep(250);
    const after = await motionState();
    assert.equal(after.attentionActive, false, 'global pointer ignored');
    assert.equal(after.proximity, 0);
  });

  await run('pointer gaze tracks right/left, reverses smoothly, and returns to neutral', async () => {
    await reset();
    const r = await rootRect();
    await sendMouse('mouseMoved', r.cx + r.width * 0.4, r.cy);
    await sleep(600);
    const right = await pose();
    assert.ok(right.lookX > 0.55, `right lookX ${right.lookX}`);
    assert.ok(right.tilt > 0.05, `right tilt ${right.tilt}`);
    await sendMouse('mouseMoved', r.cx - r.width * 0.4, r.cy);
    await sleep(120);
    const mid = await pose();
    assert.ok(mid.lookX < right.lookX - 0.05, 'gaze moves back through the middle');
    await sleep(800);
    const left = await pose();
    assert.ok(left.lookX < -0.4, `left lookX ${left.lookX}`);
    assert.ok(left.tilt < -0.02, `left tilt ${left.tilt}`);
    await sendMouse('mouseMoved', 5, 5);
    await sleep(1400);
    const neutral = await pose();
    assert.ok(Math.abs(neutral.lookX) < 0.05, `neutral lookX ${neutral.lookX}`);
    const state = await motionState();
    assert.equal(state.attentionActive, false);
  });

  await run('proximity curiosity triggers once on approach', async () => {
    await reset();
    const r = await rootRect();
    await sendMouse('mouseMoved', r.cx + 2, r.cy - 2);
    await sleep(900);
    const state = await motionState();
    assert.ok(state.proximity > 0.75, `proximity ${state.proximity}`);
    const ev = await events();
    const notice = ev.filter((e) => e.type === 'reaction' && e.reason === 'proximity-curiosity');
    assert.equal(notice.length, 1);
    const p = await pose();
    assert.ok(p.alertness > 0.15, `curiosity alertness ${p.alertness}`);
    await sleep(500);
    const ev2 = await events();
    assert.equal(ev2.filter((e) => e.type === 'reaction' && e.reason === 'proximity-curiosity').length, 1);
  });

  await run('click/tap reaction plays A05_EXPR_SURPRISE_1200', async () => {
    await reset();
    const r = await rootRect();
    await sendMouse('mouseMoved', r.cx, r.cy);
    await sendMouse('mousePressed', r.cx, r.cy, { clickCount: 1 });
    await sendMouse('mouseReleased', r.cx, r.cy, { clickCount: 1 });
    await sleep(150);
    const ev = await events();
    assert.ok(ev.some((e) => e.type === 'reaction' && e.reason === 'click'));
    assert.equal((await motionState()).activeClipId, 'A05_EXPR_SURPRISE_1200');
  });

  await run('keyboard equivalents: arrows look, Escape neutral, Enter reacts, H hops', async () => {
    await reset();
    await evaluate(`document.querySelector('.lunes-runtime').focus()`);
    await pressKey('ArrowRight', 'ArrowRight', 39);
    await sleep(450);
    const pRight = await pose();
    assert.ok(pRight.lookX > 0.1, `ArrowRight lookX ${pRight.lookX}`);
    await pressKey('ArrowUp', 'ArrowUp', 38);
    await sleep(450);
    const pUp = await pose();
    assert.ok(pUp.lookY > 0.05, `ArrowUp lookY ${pUp.lookY}`);
    await pressKey('Escape', 'Escape', 27);
    await sleep(700);
    assert.equal((await motionState()).attentionActive, false);
    await pressKey('Enter', 'Enter', 13, '\r');
    await sleep(150);
    const ev1 = await events();
    assert.ok(ev1.some((e) => e.type === 'reaction' && e.reason === 'keyboard'));
    assert.equal((await motionState()).activeClipId, 'A05_EXPR_SURPRISE_1200');
    await sleep(1350);
    await pressKey('h', 'KeyH', 72, 'h');
    await sleep(220);
    const ev2 = await events();
    assert.ok(ev2.some((e) => e.type === 'hopstart'), 'H starts the hop');
    const p1 = await pose();
    assert.ok(p1.rootZ > 0.1, `airborne after H (${p1.rootZ})`);
    await sleep(800);
  });

  await run('touch tap reacts (touch + mouse + keyboard parity)', async () => {
    await reset();
    const r = await rootRect();
    await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(r.cx), y: Math.round(r.cy), id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(350);
    await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    const ev = await events();
    assert.equal(ev.filter((e) => e.type === 'reaction').length, 1, 'one reaction for one tap');
    assert.equal(ev.find((e) => e.type === 'reaction').reason, 'click');
    assert.equal((await motionState()).activeClipId, 'A05_EXPR_SURPRISE_1200');
  });

  await run('hop: 780 ms arc with takeoff/apex/landing/settled and 0.299864 BU peak', async () => {
    await reset();
    await evaluate(`window.__lunes.runtime.hop()`);
    let peak = 0;
    let peakAt = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 1000) {
      const p = await pose();
      if (p.rootZ > peak) { peak = p.rootZ; peakAt = Date.now() - t0; }
      await sleep(15);
    }
    const ev = await events();
    for (const type of ['hopstart', 'takeoff', 'apex', 'landing', 'settled', 'clipend']) {
      assert.ok(ev.some((e) => e.type === type), `missing ${type}`);
    }
    assert.ok(peak > 0.295 && peak < 0.3005, `root peak ${peak}`);
    assert.ok(peakAt > 300 && peakAt < 430, `peak at ${peakAt} ms`);
    assert.equal(ev.filter((e) => e.type === 'landing').length, 1);
    const hopstart = ev.find((e) => e.type === 'hopstart');
    const at = (type) => ev.find((e) => e.type === type);
    assert.ok(Math.abs(at('takeoff').timeMs - hopstart.timeMs - 110) <= 45, `takeoff +${at('takeoff').timeMs - hopstart.timeMs} ms`);
    assert.ok(Math.abs(at('apex').timeMs - hopstart.timeMs - 345) <= 45, `apex +${at('apex').timeMs - hopstart.timeMs} ms`);
    assert.ok(Math.abs(at('landing').timeMs - hopstart.timeMs - 580) <= 45, `landing +${at('landing').timeMs - hopstart.timeMs} ms`);
    assert.ok(Math.abs(at('settled').timeMs - hopstart.timeMs - 780) <= 45, `settled +${at('settled').timeMs - hopstart.timeMs} ms`);
    const clip = at('clipend');
    assert.ok(clip.clipId === 'A05_HOP_780');
  });

  await run('facial reaction mid-air cannot cancel the hop arc; landing fires exactly once', async () => {
    await reset();
    await evaluate(`window.__lunes.runtime.hop()`);
    await sleep(260);
    const r = await rootRect();
    await sendMouse('mouseMoved', r.cx, r.cy);
    await sendMouse('mousePressed', r.cx, r.cy, { clickCount: 1 });
    await sendMouse('mouseReleased', r.cx, r.cy, { clickCount: 1 });
    await sleep(60);
    const state = await motionState();
    assert.equal(state.carryClipId, 'A05_HOP_780');
    let maxAfter = 0;
    for (let i = 0; i < 40; i++) {
      const p = await pose();
      maxAfter = Math.max(maxAfter, p.rootZ);
      await sleep(16);
    }
    assert.ok(maxAfter > 0.25, `arc continues (${maxAfter})`);
    const ev = await events();
    assert.equal(ev.filter((e) => e.type === 'landing').length, 1);
    assert.equal(ev.filter((e) => e.type === 'settled').length, 1);
  });

  await run('expression changes interrupt clips smoothly (no pose snap)', async () => {
    await reset();
    await evaluate(`window.__lunes.runtime.playClip('A05_EXPR_CURIOUS_1900', { fadeMs: 140 })`);
    await sleep(550);
    await evaluate(`window.__lunes.runtime.setExpression('surprised')`);
    assert.equal((await motionState()).activeClipId, null);
    const samples = await evaluate(`new Promise((resolve) => {
      const r = window.__lunes.runtime;
      const out = [];
      let n = 0;
      const step = () => {
        const p = r.getPose();
        out.push({ lookX: p.lookX, alertness: p.alertness, squash: p.squashStretch, blink: p.blinkL });
        n += 1;
        if (n < 36) requestAnimationFrame(step); else resolve(out);
      };
      requestAnimationFrame(step);
    })`);
    let maxJump = 0;
    for (let i = 1; i < samples.length; i++) {
      for (const key of ['lookX', 'alertness', 'squash', 'blink']) {
        maxJump = Math.max(maxJump, Math.abs(samples[i][key] - samples[i - 1][key]));
      }
    }
    assert.ok(maxJump < 0.25, `max per-frame pose jump ${maxJump}`);
    assert.equal(await evaluate(`window.__lunes.runtime.getExpression()`), 'surprised');
  });

  await run('pause freezes the clock and pose; resume continues', async () => {
    await reset();
    await evaluate(`window.__lunes.runtime.pause()`);
    const s0 = await stats();
    const t0 = (await motionState()).timeMs;
    const p0 = await pose();
    await sleep(600);
    const t1 = (await motionState()).timeMs;
    const p1 = await pose();
    assert.equal(t1, t0, 'controller clock frozen');
    assert.deepEqual(p1, p0, 'pose frozen');
    assert.equal((await stats()).activeLoops, 0);
    assert.equal(s0.paused, true);
    await evaluate(`window.__lunes.runtime.resume()`);
    await sleep(350);
    const t2 = (await motionState()).timeMs;
    assert.ok(t2 > t1 + 200, `clock resumed (${t1} -> ${t2})`);
    assert.equal((await stats()).activeLoops, 1);
  });

  await run('reduced motion defaults to the approved static image; demo fallback restores live', async () => {
    await reset();
    await evaluate(`window.__lunes.runtime.setReducedMotion(true)`);
    await sleep(200);
    let s = await stats();
    assert.equal(s.mode, 'fallback');
    assert.equal(await evaluate(`window.__lunes.runtime.getFallbackReason()`), 'reduced-motion');
    const img = await fallbackInfo();
    assert.equal(img.complete, true);
    assert.match(img.currentSrc, /lunes-fallback-(512|256)\.png/);
    assert.ok(img.naturalWidth >= 256, `fallback natural width ${img.naturalWidth}`);
    assert.match(img.src, /lunes-fallback-512\.png/);
    assert.notEqual(img.display, 'none');
    assert.equal(img.opacity, '1');
    assert.equal(s.activeLoops, 0);
    await evaluate(`window.__lunes.runtime.setReducedMotion(false)`);
    await waitFor(`window.__lunes.runtime.getMode() === 'live'`, { timeout: 8000 });
    s = await stats();
    assert.equal(s.activeLoops, 1);
    await evaluate(`window.__lunes.runtime.setStaticFallback(true, 'demo')`);
    await sleep(200);
    assert.equal(await evaluate(`window.__lunes.runtime.getMode()`), 'fallback');
    assert.equal(await evaluate(`window.__lunes.runtime.getFallbackReason()`), 'demo');
    await evaluate(`window.__lunes.runtime.setStaticFallback(false)`);
    await waitFor(`window.__lunes.runtime.getMode() === 'live'`, { timeout: 8000 });
  });

  await run('no dark-mode recolour: canvas pixels are identical on light and dark backgrounds', async () => {
    await reset();
    await evaluate(`window.__lunes.runtime.pause()`);
    const read = await evaluate(`(() => {
      const r = window.__lunes.runtime;
      const e = r.getEngineForTesting();
      const gl = e.renderer.getContext();
      const px = new Uint8Array(4 * 6);
      e.render();
      const w = e.renderer.domElement.width, h = e.renderer.domElement.height;
      const pts = [[0.5,0.35],[0.42,0.55],[0.62,0.6],[0.3,0.7],[0.7,0.3],[0.5,0.8]];
      const out = [];
      for (const [u,v] of pts) {
        gl.readPixels(Math.round(u*w), Math.round((1-v)*h), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        out.push(Array.from(px));
      }
      return out;
    })()`);
    assert.ok(read.some((p) => p[3] > 0), 'canvas contains the mascot');
    await evaluate(`document.querySelector('[data-theme-btn="dark"]').click()`);
    await sleep(420); // theme background transition is 160 ms
    const readDark = await evaluate(`(() => {
      const r = window.__lunes.runtime;
      const e = r.getEngineForTesting();
      const gl = e.renderer.getContext();
      const px = new Uint8Array(4 * 6);
      e.render();
      const w = e.renderer.domElement.width, h = e.renderer.domElement.height;
      const pts = [[0.5,0.35],[0.42,0.55],[0.62,0.6],[0.3,0.7],[0.7,0.3],[0.5,0.8]];
      const out = [];
      for (const [u,v] of pts) {
        gl.readPixels(Math.round(u*w), Math.round((1-v)*h), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        out.push(Array.from(px));
      }
      return out;
    })()`);
    assert.deepEqual(readDark, read, 'mascot pixels unchanged by theme');
    const bg = await evaluate(`getComputedStyle(document.getElementById('stage')).backgroundColor`);
    assert.equal(bg, 'rgb(29, 29, 30)');
    await evaluate(`document.querySelector('[data-theme-btn="light"]').click()`);
    await evaluate(`window.__lunes.runtime.resume()`);
  });

  await run('resize: visible-width sizing keeps a square, size-appropriate buffer', async () => {
    await reset();
    const headerTop0 = await evaluate(`document.querySelector('.topbar').getBoundingClientRect().top`);
    await evaluate(`window.__lunes.applyWidth(160)`);
    await sleep(250);
    const rect = await rootRect();
    assert.ok(Math.abs(rect.width - rect.height) < 0.5);
    assert.ok(Math.abs(rect.width - 160 / (1.99612 / 2.85)) < 1, `root side ${rect.width}`);
    const s = await stats();
    assert.ok(Math.abs(s.canvasWidth - Math.round(rect.width)) <= 1, `buffer ${s.canvasWidth} vs ${rect.width}`);
    await evaluate(`window.__lunes.applyWidth(256)`);
    await sleep(250);
    const headerTop1 = await evaluate(`document.querySelector('.topbar').getBoundingClientRect().top`);
    assert.equal(headerTop1, headerTop0, 'no surrounding layout shift');
  });

  await run('hidden tab and offscreen suspension stop the animation loop', async () => {
    await reset();
    await evaluate(`(() => {
      window.__vis = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
      document.dispatchEvent(new Event('visibilitychange'));
      return true;
    })()`);
    await sleep(250);
    assert.equal(await evaluate(`document.querySelector('.lunes-runtime').dataset.suspended`), 'true');
    assert.equal((await stats()).activeLoops, 0);
    await evaluate(`(() => { window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); })()`);
    await sleep(250);
    assert.equal(await evaluate(`document.querySelector('.lunes-runtime').dataset.suspended`), 'false');
    assert.equal((await stats()).activeLoops, 1);
    // Offscreen instance (absolute container below the viewport).
    const ok = await evaluate(`(async () => {
      const holder = document.createElement('div');
      holder.style.cssText = 'position:absolute;left:0;top:2500px;width:200px;height:200px';
      document.body.appendChild(holder);
      const rt = new window.__lunes.MascotRuntime({ container: holder, baseUrl: './assets', visibleWidth: 120, interactive: false, decorative: true });
      window.__offscreenRuntime = rt;
      await rt.mount();
      await new Promise((r) => setTimeout(r, 700));
      return { suspended: rt.root.dataset.suspended, loops: rt.getStats().activeLoops, mode: rt.getMode() };
    })()`);
    assert.equal(ok.suspended, 'true');
    assert.equal(ok.loops, 0);
    await evaluate(`(() => { window.__offscreenRuntime.dispose(); window.__offscreenRuntime = null; })()`);
    await evaluate(`delete document.visibilityState`);
  });

  await run('WebGL context loss shows the static fallback and restores the live runtime', async () => {
    await reset();
    await evaluate(`(() => { window.__loseExt = window.__lunes.runtime.getEngineForTesting().renderer.getContext().getExtension('WEBGL_lose_context'); window.__loseExt.loseContext(); return true; })()`);
    await waitFor(`window.__lunes.runtime.getMode() === 'fallback'`, { timeout: 5000 });
    assert.equal(await evaluate(`window.__lunes.runtime.getFallbackReason()`), 'context-lost');
    const ev = await events();
    assert.ok(ev.some((e) => e.type === 'contextlost'));
    assert.equal((await stats()).activeLoops, 0);
    const img = await fallbackInfo();
    assert.ok(img.naturalWidth >= 256, `fallback natural width ${img.naturalWidth}`);
    assert.match(img.currentSrc, /lunes-fallback-(512|256)\.png/);
    assert.notEqual(img.display, 'none');
    await evaluate(`window.__loseExt.restoreContext()`);
    await waitFor(`window.__lunes.runtime.getMode() === 'live'`, { timeout: 8000 });
    const ev2 = await events();
    assert.ok(ev2.some((e) => e.type === 'contextrestored'));
    assert.equal((await stats()).activeLoops, 1);
    await sleep(200);
  });

  await run('teardown and remount in the same container', async () => {
    const container = await evaluate(`(() => { const c = document.querySelector('#mascot-mount'); c.id = 'mascot-mount-remount'; return c.id; })()`);
    assert.equal(container, 'mascot-mount-remount');
    await evaluate(`window.__lunes.runtime.dispose()`);
    assert.equal(await evaluate(`document.querySelectorAll('.lunes-runtime').length`), 0);
    const ok = await evaluate(`(async () => {
      const holder = document.getElementById('mascot-mount-remount');
      const rt = new window.__lunes.MascotRuntime({ container: holder, baseUrl: './assets', visibleWidth: 256 });
      window.__lunes.runtime = rt;
      await rt.mount();
      return { mode: rt.getMode(), canvases: holder.querySelectorAll('canvas').length, stats: rt.getStats() };
    })()`);
    assert.equal(ok.mode, 'live');
    assert.equal(ok.canvases, 1);
    assert.equal(ok.stats.geometries, 9);
    await sleep(300);
    assert.equal(browser.pageErrors.length, 0, browser.pageErrors.join('\n'));
  });

  await run('load failure falls back to the optimized static image', async () => {
    await send('Network.setBlockedURLs', { urls: ['*lunes-mascot-v1.glb*'] });
    await browser.navigate(BASE + '?test=load-failed');
    await waitFor(`window.__lunes && window.__lunes.runtime && window.__lunes.runtime.getMode() === 'fallback'`, { timeout: 20000 });
    assert.equal(await evaluate(`window.__lunes.runtime.getFallbackReason()`), 'load-failed');
    const img = await fallbackInfo();
    assert.equal(img.complete, true);
    assert.ok(img.naturalWidth >= 256, `fallback natural width ${img.naturalWidth}`);
    assert.match(img.currentSrc, /lunes-fallback-(512|256)\.png/);
    assert.notEqual(img.display, 'none');
    await send('Network.setBlockedURLs', { urls: [] });
  });

  await run('WebGL2 unavailable falls back before creating a renderer', async () => {
    const { identifier } = await browser.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const orig = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function(type, ...args) {
          if (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl') return null;
          return orig.call(this, type, ...args);
        };
      })();`,
    });
    await browser.navigate(BASE + '?test=no-webgl2');
    await waitFor(`window.__lunes && window.__lunes.runtime && window.__lunes.runtime.getMode() === 'fallback'`, { timeout: 20000 });
    assert.equal(await evaluate(`window.__lunes.runtime.getFallbackReason()`), 'webgl2-unavailable');
    assert.equal(await evaluate(`document.querySelectorAll('.lunes-runtime canvas').length`), 1);
    await browser.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  });

  await run('prefers-reduced-motion at boot defaults to the static approved character', async () => {
    await browser.setReducedMotion(true);
    await browser.navigate(BASE + '?test=reduced-motion-boot');
    await waitFor(`window.__lunes && window.__lunes.runtime && window.__lunes.runtime.getMode() === 'fallback'`, { timeout: 20000 });
    assert.equal(await evaluate(`window.__lunes.runtime.getFallbackReason()`), 'reduced-motion');
    const info = await fallbackInfo();
    assert.equal(info.complete, true);
    assert.ok(info.naturalWidth >= 256, `fallback natural width ${info.naturalWidth}`);
    assert.match(info.currentSrc, /lunes-fallback-(512|256)\.png/);
    await browser.setReducedMotion(false);
  });

  await screenshot(`${OUT_DIR}/final.png`);
} finally {
  const summary = {
    baseUrl: BASE,
    browser: await evaluate(`navigator.userAgent`).catch(() => 'unknown'),
    results,
    failures,
    consoleErrors: browser.consoleMessages.filter((m) => m.type === 'error' || m.type === 'log:error'),
    pageErrors: browser.pageErrors,
  };
  writeFileSync(`${OUT_DIR}/results.json`, JSON.stringify(summary, null, 2));
  console.log(`\n${results.length - failures}/${results.length} browser checks passed`);
  if (failures > 0) console.log(`Failures: ${results.filter((r) => !r.ok).map((r) => r.name).join(' | ')}`);
  await browser.close();
  process.exit(failures > 0 ? 1 : 0);
}
