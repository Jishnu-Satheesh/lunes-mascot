/**
 * Evidence capture for the LUNES mascot runtime (WP E, F, H).
 *
 * Requires a running `pnpm run preview` on http://127.0.0.1:4173/ (production build in dist/).
 * Writes:
 *   evidence/payload.json          raw / gzip / brotli sizes of the shipped payload
 *   evidence/perf.json             baseline vs optimized frame timings on the real GPU
 *                                  (Intel HD Graphics 620) and a software-renderer note
 *   evidence/screenshots/*.png     review page light/dark and the comparison sheets at
 *                                  80 / 110 / 160 / 256 px visible width
 *
 * Usage: node scripts/evidence.mjs [baseUrl]
 */

import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../tests/cdp.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASE = process.argv[2] || 'http://127.0.0.1:4173/';
const EVIDENCE = join(ROOT, 'evidence');
const SHOTS = join(EVIDENCE, 'screenshots');
mkdirSync(SHOTS, { recursive: true });

const GPU_ARGS = ['--use-gl=angle', '--use-angle=gl', '--ignore-gpu-blocklist', '--enable-gpu'];
const QUALITIES = ['baseline', 'optimized'];
const WIDTHS = [80, 110, 160, 256];
const SAMPLE_MS = 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function measureFile(abs) {
  const buf = readFileSync(abs);
  return {
    path: relative(ROOT, abs),
    bytes: buf.length,
    gzip: gzipSync(buf, { level: 9 }).length,
    brotli: brotliCompressSync(buf, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buf.length },
    }).length,
  };
}

function buildPayloadManifest() {
  const distFiles = walk(join(ROOT, 'dist'))
    .map(measureFile)
    .sort((a, b) => a.path.localeCompare(b.path));
  const assetFiles = walk(join(ROOT, 'public/assets'))
    .map(measureFile)
    .filter((f) => !f.path.endsWith('.json') || /lunes-(rig|clips|fallback)-v1/.test(f.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  const pick = (files, pattern) => files.find((f) => pattern.test(f.path));
  const sum = (list, key) => list.reduce((acc, f) => acc + f[key], 0);

  const html = distFiles.filter((f) => f.path.endsWith('.html'));
  const css = distFiles.filter((f) => f.path.endsWith('.css'));
  const js = distFiles.filter((f) => f.path.endsWith('.js'));
  const entryJs = js.filter((f) => !/compare/.test(f.path));
  const glb = pick(assetFiles, /lunes-mascot-v1\.glb$/);
  const rig = pick(assetFiles, /lunes-rig-v1\.json$/);
  const clips = pick(assetFiles, /lunes-clips-v1\.json$/);
  const fbManifest = pick(assetFiles, /lunes-fallback-v1\.json$/);
  const fb512 = pick(assetFiles, /lunes-fallback-512\.png$/);
  const fb256 = pick(assetFiles, /lunes-fallback-256\.png$/);

  const live = [...html, ...css, ...js, glb, rig, clips].filter(Boolean);
  const fallbackDemo = [...html, ...css, ...js, fbManifest, fb512].filter(Boolean);
  const fallbackSmall = [...html, ...css, ...js, fbManifest, fb256].filter(Boolean);

  return {
    capturedAt: new Date().toISOString(),
    note: 'Compressed sizes: gzip level 9, brotli quality 11. dist/ and public/assets are copied to dist/assets at build time; dist files are counted once.',
    dist: { files: distFiles, totals: { bytes: sum(distFiles, 'bytes'), gzip: sum(distFiles, 'gzip'), brotli: sum(distFiles, 'brotli') } },
    assets: { files: assetFiles, totals: { bytes: sum(assetFiles, 'bytes'), gzip: sum(assetFiles, 'gzip'), brotli: sum(assetFiles, 'brotli') } },
    entryJs: { files: entryJs, totals: { bytes: sum(entryJs, 'bytes'), gzip: sum(entryJs, 'gzip'), brotli: sum(entryJs, 'brotli') } },
    livePayload: {
      files: live.map((f) => f.path),
      bytes: sum(live, 'bytes'), gzip: sum(live, 'gzip'), brotli: sum(live, 'brotli'),
      gzipMB: +(sum(live, 'gzip') / 1e6).toFixed(3), brotliMB: +(sum(live, 'brotli') / 1e6).toFixed(3),
    },
    fallbackPayload: {
      r512: { bytes: sum(fallbackDemo, 'bytes'), gzip: sum(fallbackDemo, 'gzip'), brotli: sum(fallbackDemo, 'brotli') },
      r256: { bytes: sum(fallbackSmall, 'bytes'), gzip: sum(fallbackSmall, 'gzip'), brotli: sum(fallbackSmall, 'brotli') },
    },
    budget: { targetCompressedMB: 1.0 },
  };
}

async function samplePerformance(browser) {
  // Sample frame pacing inside the page for SAMPLE_MS, then read the runtime stats snapshot.
  return browser.evaluate(`(async () => {
    const runtime = window.__lunes.runtime;
    const start = performance.now();
    let frames = 0;
    let last = start;
    const deltas = [];
    await new Promise((resolve) => {
      const tick = (now) => {
        frames += 1;
        if (frames > 1) deltas.push(now - last);
        last = now;
        if (now - start >= ${SAMPLE_MS}) resolve(); else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const elapsed = performance.now() - start;
    deltas.sort((a, b) => a - b);
    const p = (q) => deltas[Math.min(deltas.length - 1, Math.floor(deltas.length * q))] ?? 0;
    const stats = runtime.getStats();
    return {
      sampledFrames: frames,
      elapsedMs: +elapsed.toFixed(1),
      fps: +((frames - 1) / (elapsed / 1000)).toFixed(2),
      frameMsMean: +(elapsed / frames).toFixed(2),
      frameMsP50: +p(0.5).toFixed(2),
      frameMsP95: +p(0.95).toFixed(2),
      frameMsMax: +deltas[deltas.length - 1]?.toFixed(2),
      stats,
    };
  })()`);
}

async function captureFullPage(browser, path) {
  const metrics = await browser.send('Page.getLayoutMetrics');
  const cs = metrics.cssContentSize || metrics.contentSize;
  const width = Math.ceil(cs.width);
  const height = Math.ceil(cs.height);
  await browser.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
  const res = await browser.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: 0, y: 0, width, height, scale: 1 },
    captureBeyondViewport: true,
  });
  writeFileSync(path, Buffer.from(res.data, 'base64'));
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
  return { width, height };
}

async function runHardware(browser) {
  const runs = [];
  for (const quality of QUALITIES) {
    for (const width of WIDTHS) {
      const url = `${BASE}?theme=light&quality=${quality}&width=${width}`;
      await browser.navigate(url);
      await browser.waitFor(`window.__lunes && window.__lunes.runtime && window.__lunes.runtime.getMode() === 'live'`, { timeout: 30000 });
      await sleep(1400); // warm-up and shader compilation
      const sample = await samplePerformance(browser);
      const rect = await browser.evaluate(`(() => { const r = document.querySelector('.lunes-runtime').getBoundingClientRect(); return { cssWidth: +r.width.toFixed(2), cssHeight: +r.height.toFixed(2) }; })()`);
      runs.push({
        quality, width,
        url,
        renderer: sample.stats.gpuRenderer,
        webgl: sample.stats.webglVersion,
        cssSize: rect,
        canvasBuffer: `${sample.stats.canvasWidth}x${sample.stats.canvasHeight}`,
        pixelRatio: sample.stats.pixelRatio,
        fps: sample.fps,
        frameMsMean: sample.frameMsMean,
        frameMsP50: sample.frameMsP50,
        frameMsP95: sample.frameMsP95,
        frameMsMax: sample.frameMsMax,
        sampledFrames: sample.sampledFrames,
        drawCalls: sample.stats.drawCalls,
        triangles: sample.stats.triangles,
        sceneMeshes: sample.stats.geometries,
        textures: sample.stats.textures,
        programs: sample.stats.programs,
        jsHeapMB: sample.stats.jsHeapMB,
        stats: sample.stats,
      });
      console.log(`[hw] ${quality.padEnd(9)} ${String(width).padStart(3)}px  buffer ${runs.at(-1).canvasBuffer.padEnd(9)}  ${runs.at(-1).fps.toFixed(1)} fps  mean ${runs.at(-1).frameMsMean} ms  p95 ${runs.at(-1).frameMsP95} ms  calls ${runs.at(-1).drawCalls}`);
    }
  }
  return runs;
}

async function runSoftware() {
  const browser = await launchChrome({ width: 1280, height: 1000 }); // no GPU flags: SwiftShader
  const runs = [];
  try {
    for (const quality of QUALITIES) {
      const width = 256;
      const url = `${BASE}?theme=light&quality=${quality}&width=${width}`;
      await browser.navigate(url);
      await browser.waitFor(`window.__lunes && window.__lunes.runtime && window.__lunes.runtime.getMode() === 'live'`, { timeout: 30000 });
      await sleep(2000);
      const sample = await samplePerformance(browser);
      runs.push({
        quality, width,
        renderer: sample.stats.gpuRenderer,
        canvasBuffer: `${sample.stats.canvasWidth}x${sample.stats.canvasHeight}`,
        fps: sample.fps, frameMsMean: sample.frameMsMean, frameMsP95: sample.frameMsP95,
        drawCalls: sample.stats.drawCalls, triangles: sample.stats.triangles, jsHeapMB: sample.stats.jsHeapMB,
      });
      console.log(`[sw] ${quality.padEnd(9)} ${width}px  ${runs.at(-1).fps} fps  mean ${runs.at(-1).frameMsMean} ms  (${sample.stats.gpuRenderer})`);
    }
  } finally {
    await browser.close();
  }
  return runs;
}

async function captureScreenshots(browser) {
  const shots = [];
  // Review page: light and dark at default 256 px.
  for (const theme of ['light', 'dark']) {
    await browser.navigate(`${BASE}?theme=${theme}&quality=optimized&width=256`);
    await browser.waitFor(`window.__lunes && window.__lunes.runtime && window.__lunes.runtime.getMode() === 'live'`, { timeout: 30000 });
    await sleep(700);
    const file = join(SHOTS, `review-${theme}-256.png`);
    await browser.screenshot(file);
    shots.push({ file: relative(ROOT, file), kind: 'review', theme, width: 256 });
  }

  // Reduced-motion static fallback on the review page.
  await browser.setReducedMotion(true);
  await browser.navigate(`${BASE}?theme=light`);
  await browser.waitFor(`window.__lunes && window.__lunes.runtime && window.__lunes.runtime.getMode() === 'fallback'`, { timeout: 20000 });
  await sleep(400);
  {
    const file = join(SHOTS, 'review-light-static-fallback.png');
    await browser.screenshot(file);
    shots.push({ file: relative(ROOT, file), kind: 'fallback', theme: 'light', width: 256 });
  }
  await browser.setReducedMotion(false);

  // Comparison sheets: both themes and each theme alone (readable, compact).
  const compareUrl = (theme) => `${BASE}compare.html?theme=${theme}&widths=80,110,160,256&freeze=1`;
  const sheets = [];
  for (const theme of ['light', 'dark']) {
    await browser.navigate(compareUrl(theme));
    await browser.waitFor(`window.__lunesCompare && window.__lunesCompare.ready === true`, { timeout: 40000 });
    await sleep(800);
    const results = await browser.evaluate(`window.__lunesCompare.results`);
    const checks = await browser.evaluate(`window.__lunesCompare.runtimes.map((r, i) => {
      const root = r.root;
      const width = window.__lunesCompare.results[i].width;
      const stage = root.parentElement;
      const canvas = root.querySelector('canvas');
      const rr = root.getBoundingClientRect();
      const sr = stage.getBoundingClientRect();
      const cs = getComputedStyle(root);
      const bg = getComputedStyle(stage).backgroundColor;
      const s = r.getStats();
      return {
        mode: r.getMode(), width, buffer: root.dataset.buffer,
        canvasWidth: s.canvasWidth, canvasHeight: s.canvasHeight,
        cssWidth: +rr.width.toFixed(2), cssHeight: +rr.height.toFixed(2),
        square: Math.abs(rr.width - rr.height) < 0.5,
        canvasFill: Math.abs(canvas.getBoundingClientRect().width - rr.width) < 0.5,
        rootBackground: cs.backgroundColor, stageBackground: bg,
        border: cs.borderTopWidth, boxShadow: cs.boxShadow,
        canvasBackground: getComputedStyle(canvas).backgroundColor,
        visiblePx: +(rr.width * (1.99612 / 2.85)).toFixed(2),
      };
    })`);
    const page = await browser.evaluate(`(() => { const r = document.querySelector('.sheet').getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height) }; })()`);
    await sleep(300);
    const file = join(SHOTS, `compare-${theme}.png`);
    {
      const res = await browser.send('Page.captureScreenshot', {
        format: 'png', clip: { x: 0, y: 0, width: page.w, height: page.h, scale: 1 }, captureBeyondViewport: true,
      });
      writeFileSync(file, Buffer.from(res.data, 'base64'));
    }
    shots.push({ file: relative(ROOT, file), kind: 'compare', theme, width: '80,110,160,256', page });
    sheets.push({ theme, results, checks });
    console.log(`[shots] compare-${theme}.png  ${page.w}x${page.h}  ${checks.map((c) => `${c.width}:${c.buffer}`).join(' ')}`);
  }

  // Combined light + dark sheet in one capture (default compare page).
  await browser.navigate(`${BASE}compare.html?widths=80,110,160,256&freeze=1`);
  await browser.waitFor(`window.__lunesCompare && window.__lunesCompare.ready === true`, { timeout: 60000 });
  await sleep(800);
  {
    const page = await browser.evaluate(`(() => { const r = document.querySelector('.sheet').getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height) }; })()`);
    await sleep(300);
    const file = join(SHOTS, 'compare-light-dark.png');
    const res = await browser.send('Page.captureScreenshot', {
      format: 'png', clip: { x: 0, y: 0, width: page.w, height: page.h, scale: 1 }, captureBeyondViewport: true,
    });
    writeFileSync(file, Buffer.from(res.data, 'base64'));
    shots.push({ file: relative(ROOT, file), kind: 'compare', theme: 'light+dark', width: '80,110,160,256', page });
  }
  return { shots, sheets };
}

const payload = buildPayloadManifest();
writeFileSync(join(EVIDENCE, 'payload.json'), JSON.stringify(payload, null, 2));
console.log(`[payload] live: ${payload.livePayload.bytes} B raw / ${payload.livePayload.gzip} B gzip / ${payload.livePayload.brotli} B brotli`);

const hwBrowser = await launchChrome({ width: 1280, height: 1000, extraArgs: GPU_ARGS });
let hardwareRuns = [];
let visual = null;
let viewport = null;
try {
  hardwareRuns = await runHardware(hwBrowser);
  visual = await captureScreenshots(hwBrowser);
  viewport = await hwBrowser.evaluate(`({ ua: navigator.userAgent, dpr: devicePixelRatio, vw: innerWidth, vh: innerHeight })`);
} finally {
  await hwBrowser.close();
}

const softwareRuns = await runSoftware();

const perf = {
  capturedAt: new Date().toISOString(),
  environment: {
    browser: viewport?.ua ?? null,
    browserViewport: viewport ? { width: viewport.vw, height: viewport.vh, dpr: viewport.dpr } : null,
    gpuRenderer: hardwareRuns[0]?.renderer ?? null,
    webgl: hardwareRuns[0]?.webgl ?? null,
    rendering: 'hardware (ANGLE OpenGL on Intel HD Graphics 620)',
    softwareRenderer: softwareRuns[0]?.renderer ?? null,
    note: 'Headless Chrome with --use-gl=angle --use-angle=gl --ignore-gpu-blocklist --enable-gpu uses the real Intel GPU via Mesa/ANGLE. Without those flags Chrome falls back to SwiftShader (software); those runs are reported separately under software.',
  },
  method: {
    sampleMs: SAMPLE_MS,
    warmupMs: 1400,
    baseline: 'Fixed 1024x1024 WebGL buffer, DPR 1, 2048 shadow map, MSAA antialias.',
    optimized: 'Buffer capped at 1024 longest side and matched to CSS size * min(DPR, 2); 1024 shadow map; no MSAA.',
    fps: 'Counted requestAnimationFrame callbacks inside the page over the sample window.',
    trianglesNote: 'drawCalls/triangles cover the main pass plus the shadow pass (9 meshes x 2). Scene content is 9 meshes / 65,392 triangles.',
  },
  hardwareRuns,
  softwareRuns,
  visual,
};

writeFileSync(join(EVIDENCE, 'perf.json'), JSON.stringify(perf, null, 2));
console.log('wrote evidence/payload.json, evidence/perf.json and screenshots');
