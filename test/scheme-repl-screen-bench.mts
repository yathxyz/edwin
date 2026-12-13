// Node 24+, headed Chromium, usable local fonts, and a private X11 display
// (e.g. Xvfb -screen 0 1280x1024x24). External fonts are not loaded.
// Pass a checkout with stripped classic scripts (node tools/strip.mts --in-place src)
// or a standalone site with those same files. No editor or driver build is required.
// DISPLAY=:99 CHROMIUM=/path/to/chromium node test/scheme-repl-screen-bench.mts /path/to/checkout
// REPL_WARMUP / REPL_SAMPLES override the per-mode, per-key counts (defaults 12 / 60).
// Start = trusted keydown event timestamp. End = Chromium's display/reference
// timestamp of the first observed compositor frame matching the new REPL pixels.
// This measures the headed browser surface, not a physical display's scanout.
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openChromium } from './chromium.mts';

const root = resolve(process.argv[2] ?? '.');
const warmup = Number(process.env.REPL_WARMUP ?? 12), samples = Number(process.env.REPL_SAMPLES ?? 60);
assert.ok(Number.isInteger(warmup) && warmup >= 0 && Number.isInteger(samples) && samples > 0);
assert.ok(process.env.DISPLAY, 'Run on a private X11 display; this benchmark does not use headless Chromium');
const modes = ['direct', 'gen'] as const;
const cases = {
  RET: { key: 'Enter', code: 'Enter', vk: 13, alt: false },
  'M-p': { key: 'p', code: 'KeyP', vk: 80, alt: true },
  'M-n': { key: 'n', code: 'KeyN', vk: 78, alt: true },
};
type Key = keyof typeof cases;
type Crop = { x: number; y: number; width: number; height: number };
type Probe = { crop: Crop; start: number };
type Frame = { data: string; metadata: { timestamp: number }; sessionId: number };

async function standaloneSite(t: TestContext) {
  const page = readFileSync(join(root, 'index.html'), 'utf8');
  const modeSetting = "globalThis.SCHEME_MODE = 'gen';";
  assert.ok(page.includes(modeSetting), 'Expected the standalone index.html with its Scheme mode selector');
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    if (/^\/(direct|gen)$/.test(path)) {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(page.replace(modeSetting, `globalThis.SCHEME_MODE = '${path.slice(1)}';`));
      return;
    }
    if (!/^\/(src\/[\w-]+\.js|scm\/[\w-]+\.scm|docs\/changes\.md)$/.test(path)) {
      response.writeHead(404).end(); return;
    }
    try {
      const bytes = readFileSync(join(root, path));
      response.setHeader('content-type', path.endsWith('.js') ? 'text/javascript' : 'text/plain; charset=utf-8');
      response.end(bytes);
    } catch { response.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

// Runs in Chromium. Observe the actual selected REPL rows and capture-phase trusted
// keydown, without instrumenting the editor or calling its renderer in a sample.
const watchRows = `(expected, input) => {
  const view = document.querySelector('.win.selected .text');
  const suffix = () => Array.from(view.querySelectorAll(':scope > .ln')).slice(-expected.length);
  const matches = rows => rows.length === expected.length &&
    rows.every((row, i) => row.textContent.trimEnd() === expected[i]);
  return new Promise((ok, fail) => {
    let start = 0;
    const check = () => {
      if ((input && !start) || !matches(suffix())) return;
      observer.disconnect();
      // Settle for the *reference* screenshot. Neither rAF is the sample clock.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const rows = suffix(), box = view.getBoundingClientRect();
        const first = rows[0].getBoundingClientRect(), last = rows.at(-1).getBoundingClientRect();
        const x = Math.ceil(Math.max(box.left, first.left)), y = Math.ceil(first.top);
        const width = Math.min(300, Math.floor(box.right) - x), height = Math.floor(last.bottom) - y;
        cleanup();
        if (!matches(rows) || first.top < box.top || last.bottom > box.bottom || x < 0 || y < 0 ||
            x + width > innerWidth || y + height > innerHeight || width <= 0 || height <= 0) {
          fail(Error('Expected visible REPL lines: ' + JSON.stringify(expected))); return;
        }
        ok({ crop: { x, y, width, height }, start });
      }));
    };
    const keydown = event => {
      if (!input || !event.isTrusted || event.repeat || event.target?.id !== 'input' ||
          event.code !== input.code || event.altKey !== input.alt) return;
      start = performance.timeOrigin + event.timeStamp;
    };
    const observer = new MutationObserver(check);
    function cleanup() {
      observer.disconnect();
      document.removeEventListener('keydown', keydown, true);
      clearTimeout(timer);
    }
    const timer = setTimeout(() => {
      cleanup();
      fail(Error(JSON.stringify({ expected, actual: suffix().map(row => row.textContent), trustedKeySeen: !!start })));
    }, 3500);
    if (input) document.addEventListener('keydown', keydown, true);
    observer.observe(view, { childList: true, subtree: true, characterData: true });
    check();
  });
}`;

// Compare lossless compositor frames to a separately captured, DOM-verified
// reference crop. PNG decoding/comparison happens after the measured interval.
const matchFrames = `async (crop, before, after, frames) => {
  const { x, y, width, height } = crop;
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  const pixels = async data => {
    const image = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)], { type: 'image/png' }));
    try {
      if (image.width !== innerWidth || image.height !== innerHeight) throw Error('Screenshot is not 1:1 with the visible viewport');
      ctx.drawImage(image, x, y, width, height, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height).data;
    } finally { image.close(); }
  };
  const final = await pixels(after);
  const difference = data => data.reduce((sum, n, i) => sum + Math.abs(final[i] - n), 0);
  const change = difference(await pixels(before));
  // The paths can differ slightly by colour conversion. A match must be much
  // closer to the settled screenshot than the pre-key screen is.
  const distances = [];
  for (const data of frames) distances.push(difference(await pixels(data)));
  return { change, distances };
}`;

function percentiles(ms: number[]) {
  ms.sort((a, b) => a - b);
  return Object.fromEntries([50, 95].map(p => [`p${p}Ms`, +ms[Math.ceil(ms.length * p / 100) - 1].toFixed(2)]));
}

for (const mode of modes) test(`Scheme REPL key-to-composited-frame (${mode})`, { timeout: 120_000 }, async t => {
  const site = await standaloneSite(t);
  const updates = new EventEmitter();
  let collect: Frame[] | undefined;
  let ackError: Error | undefined;
  const { call, evaluate, until, key } = await openChromium(t, true, {
    headed: true,
    onEvent(method, params: Frame) {
      if (method !== 'Page.screencastFrame') return;
      void call('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(error => {
        ackError = error; updates.emit('frame');
      });
      collect?.push(params);
      updates.emit('frame');
    },
  });
  const version = (await call('Browser.getVersion')).product;
  assert.ok(!version.startsWith('Headless'), version);
  await call('Page.enable');
  await call('Network.setBlockedURLs', { urls: ['https://*'] });
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal((await call('Page.navigate', { url: site + mode })).errorText, undefined);
  await until(() => evaluate('globalThis.Ed?.E.booted && document.querySelector(".win.selected .text")?.children.length'), 'standalone boot');
  assert.equal(await evaluate('Scheme.mode'), mode);
  assert.equal(await evaluate('!!EdSchemeDev.remoteEvaluate'), false);
  await evaluate('document.fonts.ready.then(() => null)');
  // Untimed setup: open the REPL and focus the textarea used by the real key loop.
  await evaluate("L.call('scheme-repl'); Ed.render(); document.getElementById('input').focus(); null");
  const arm = (expected: string[], input?: { code: string; alt: boolean }) =>
    `(${watchRows})(${JSON.stringify(expected)}, ${JSON.stringify(input)})`;
  await evaluate(arm(['scheme>']));
  const screenshot = () => call<{ data: string }>('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
  await call('Page.startScreencast', { format: 'png', everyNthFrame: 1 });

  const results: Record<Key, number[]> = { RET: [], 'M-p': [], 'M-n': [] };
  async function measure(name: Key, expected: string[], i: number) {
    const input = cases[name], before = (await screenshot()).data;
    const frames: Frame[] = [];
    collect = frames;
    // Arm before sending the key. Vary phase relative to the compositor cadence;
    // this delay is outside the measurement.
    await evaluate(`window.replBench = ${arm(expected, input)}; replBench.catch(() => {}); null`);
    await delay((i * 13 + input.vk) % 23);
    await key(input.key, input.code, input.vk, input.alt ? 1 : 0);
    const { crop, start } = await evaluate<Probe>('replBench');
    const after = (await screenshot()).data;
    const abort = AbortSignal.timeout(2500);
    let checked = 0, last;
    for (;;) {
      if (ackError) throw ackError;
      const now = frames.length;
      const candidates = frames.slice(checked, now).filter(f => f.metadata.timestamp * 1000 >= start);
      if (candidates.length) {
        last = await evaluate<{ change: number; distances: number[] }>(
          `(${matchFrames})(${JSON.stringify(crop)}, ${JSON.stringify(before)}, ${JSON.stringify(after)}, ${JSON.stringify(candidates.map(f => f.data))})`);
        assert.ok(last.change > 0, `${name}: expected the key to change visible pixels`);
        const match = last.distances.findIndex(d => d < last!.change / 8);
        if (match >= 0) {
          collect = undefined;
          return candidates[match].metadata.timestamp * 1000 - start;
        }
      }
      checked = now;
      if (frames.length > now) continue;
      try { await once(updates, 'frame', { signal: abort }); }
      catch (error) { throw Error(`${name}: no matching compositor frame (${JSON.stringify(last)})`, { cause: error }); }
    }
  }
  for (let i = 0; i < warmup + samples; i++) {
    const n = 1000 + i, form = `(+ ${n} 17)`;
    await call('Input.insertText', { text: form });
    await evaluate(arm([`scheme> ${form}`]));
    const ret = await measure('RET', [String(n + 17), 'scheme>'], i);
    const previous = await measure('M-p', [`scheme> ${form}`], i);
    const next = await measure('M-n', ['scheme>'], i);
    if (i >= warmup) { results.RET.push(ret); results['M-p'].push(previous); results['M-n'].push(next); }
  }
  await call('Page.stopScreencast');
  console.log(JSON.stringify({ mode, chromium: version, warmup, samples, unit: 'ms',
    keys: Object.fromEntries(Object.entries(results).map(([name, ms]) => [name, percentiles(ms)])) }));
});
