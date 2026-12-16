/**
 * Minimal Chrome DevTools Protocol harness built on Node's global WebSocket + fetch.
 * No external packages. Used by tests/browser.mjs and the evidence scripts.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';

export async function launchChrome(options = {}) {
  const {
    width = 1280, height = 900, port = 9333 + Math.floor(Math.random() * 400),
    extraArgs = [], headless = true, userDataDir = null, startUrl = 'about:blank',
  } = options;
  const ownsProfile = !userDataDir;
  const profile = userDataDir || mkdtempSync(join(tmpdir(), 'lunes-chrome-'));
  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--hide-scrollbars',
    '--mute-audio',
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    ...extraArgs,
  ];
  if (headless) args.unshift('--headless=new');
  if (!args.some((a) => a.startsWith('--enable-unsafe-swiftshader'))) args.push('--enable-unsafe-swiftshader');
  args.push(startUrl);

  const proc = spawn(CHROME, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += String(d); });

  const deadline = Date.now() + 20000;
  let target = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) break;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!target) {
    proc.kill('SIGKILL');
    throw new Error(`Chrome did not expose CDP on port ${port}: ${stderr.slice(-800)}`);
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const handlers = new Map();
  const consoleMessages = [];
  const pageErrors = [];

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`)); else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      consoleMessages.push({ type: msg.params.type, text });
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push(d.exception?.description || d.text || 'exception');
    } else if (msg.method === 'Log.entryAdded') {
      const e = msg.params.entry;
      if (e.level === 'error' || e.level === 'warning') consoleMessages.push({ type: `log:${e.level}`, text: e.text });
    }
    const set = handlers.get(msg.method);
    if (set) for (const fn of Array.from(set)) fn(msg.params);
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  const once = (method, timeout = 15000) => new Promise((resolve, reject) => {
    let timer;
    const fn = (params) => {
      clearTimeout(timer);
      handlers.get(method)?.delete(fn);
      resolve(params);
    };
    if (!handlers.has(method)) handlers.set(method, new Set());
    handlers.get(method).add(fn);
    timer = setTimeout(() => {
      handlers.get(method)?.delete(fn);
      reject(new Error(`Timed out waiting for CDP event ${method}`));
    }, timeout);
  });

  const on = (method, fn) => {
    if (!handlers.has(method)) handlers.set(method, new Set());
    handlers.get(method).add(fn);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable').catch(() => {});
  if (width && height) {
    await send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
  }

  const evaluate = async (expression, { awaitPromise = true, returnByValue = true } = {}) => {
    const res = await send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue, userGesture: true, replMode: false,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`Evaluation failed: ${d.exception?.description || d.text}\nExpression: ${expression.slice(0, 260)}`);
    }
    return res.result?.value;
  };

  const waitFor = async (expression, { timeout = 20000, interval = 120, label = '' } = {}) => {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeout) {
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch (err) {
        last = err.message;
      }
      await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(`waitFor timed out${label ? ` (${label})` : ''}: ${expression} (last: ${JSON.stringify(last)})`);
  };

  const navigate = async (url, { waitForLoad = true } = {}) => {
    const loaded = waitForLoad ? once('Page.loadEventFired', 20000).catch(() => null) : null;
    await send('Page.navigate', { url });
    if (loaded) await loaded;
  };

  const sendMouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', {
    type, x, y, button: extra.button ?? (type === 'mouseMoved' ? 'none' : 'left'),
    buttons: extra.buttons ?? (type === 'mousePressed' ? 1 : 0), clickCount: extra.clickCount ?? (type === 'mouseMoved' ? 0 : 1),
    ...extra,
  });

  const pressKey = async (key, code = key, keyCode = 0, text) => {
    const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, text });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  };

  const screenshot = async (path, options = {}) => {
    const res = await send('Page.captureScreenshot', { format: 'png', ...options });
    writeFileSync(path, Buffer.from(res.data, 'base64'));
    return path;
  };

  const screenshotClip = async (path, clip, options = {}) => {
    const res = await send('Page.captureScreenshot', {
      format: 'png', clip: { ...clip, scale: 1 }, captureBeyondViewport: true, ...options,
    });
    writeFileSync(path, Buffer.from(res.data, 'base64'));
    return path;
  };

  const setOffline = (offline) => send('Network.emulateNetworkConditions', {
    offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });

  const setReducedMotion = (reduced) => send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }],
  });

  const setViewport = (w, h, dpr = 1) => send('Emulation.setDeviceMetricsOverride', {
    width: w, height: h, deviceScaleFactor: dpr, mobile: false,
  });

  const close = async () => {
    try { ws.close(); } catch { /* ignore */ }
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 250));
    if (ownsProfile) {
      try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };

  return {
    send, on, once, evaluate, waitFor, navigate, screenshot, screenshotClip, sendMouse, pressKey,
    setOffline, setReducedMotion, setViewport, close,
    consoleMessages, pageErrors, stderr: () => stderr, profileDir: profile, port,
  };
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
  return path;
}
