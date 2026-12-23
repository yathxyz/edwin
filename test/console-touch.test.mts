import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openChromium } from './chromium.mts';

test('packaged web console works without edwind, with desktop keys and 360×740 touch input', { timeout: 35_000 }, async t => {
  const web = process.env.EDWIN_WEB;
  assert.ok(web, 'Set EDWIN_WEB to the edwin-web build output');
  const server = createServer((req, res) => {
    const file = (req.url || '/').split('?')[0];
    if (!/^\/(?:index\.html|src\/[\w-]+\.js|scm\/[\w-]+\.scm|modules\/notmuch\/1\.0\.0\/notmuch\.scm)?$/.test(file)) { res.writeHead(404).end(); return; }
    const type = file === '/' || file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/plain';
    res.setHeader('Content-Security-Policy', "connect-src 'self'; font-src 'self'");
    try { res.setHeader('Content-Type', type + '; charset=utf-8'); res.end(readFileSync(join(web, file === '/' ? 'index.html' : file))); }
    catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const { call: cdp, evaluate, until: waitFor, requests } = await openChromium(t, true);
  // Only serve static files; even a retried WebSocket cannot connect to a daemon.
  await cdp('Network.setBlockedURLs', { urls: ['ws://*', 'wss://*'] });
  const until = (expression: string) => waitFor(() => evaluate(expression), expression);
  const open = async (query: string) => {
    await cdp('Page.navigate', { url: url + query });
    await until(`location.search === ${JSON.stringify(query)} && window.__edwin && document.querySelector('.ln')`);
    await until('__edwin.state === "offline" && document.querySelector("#status .st").textContent === "Browser files"');
  };
  const keyboard = async (key: string, modifiers: number) => {
    for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key, code: 'Key' + key.toUpperCase(), modifiers });
  };
  const text = async (text: string) => { await cdp('Input.insertText', { text }); await evaluate('Ed.whenIdle()'); };
  type Point = { x: number; y: number; id?: number };
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: Point[]) => cdp('Input.dispatchTouchEvent', { type, touchPoints });
  const at = (selector: string, fraction = 0.5) => evaluate<Point>(`(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: r.left + r.width * ${fraction}, y: (r.top + r.bottom) / 2 };
  })()`);
  const tap = async (selector: string, fraction?: number) => { await touch('touchStart', await at(selector, fraction)); await touch('touchEnd'); };
  const key = (name: string) => tap(`#touch-keys [data-touch-key="${name}"]`);
  const ctrl = '#touch-keys [data-modifier="ctrl"]', meta = '#touch-keys [data-modifier="meta"]';
  const b = '__edwin.frame.buffer', w = '__edwin.frame.sel';
  const sample = async (name: string) => {
    const dir = process.env.EDWIN_TOUCH_SAMPLES;
    if (!dir) return;
    await until('__edwin.state === "offline" && visualViewport.width === 360 && visualViewport.height === 740');
    const { data } = await cdp<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(dir, `touch-${name}.png`), Buffer.from(data, 'base64'));
  };

  await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
  await open('?desktop');
  assert.ok(await evaluate("getComputedStyle(document.querySelector('#touch-keys')).display === 'none' && document.activeElement.matches('.ed-input')"));
  await keyboard('x', 1); // Alt is Emacs Meta.
  await until('Ed.E.mini?.prompt === "M-x "');
  assert.equal(await evaluate('document.querySelector(".cands button")'), null);
  await keyboard('g', 2);
  await until('!Ed.E.mini');

  const phone = { width: 360, height: 740, deviceScaleFactor: 1, mobile: true };
  await cdp('Emulation.setDeviceMetricsOverride', phone);
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  await open('?touch');
  assert.ok(await evaluate(`innerWidth === 360 && visualViewport.height === 740 && document.documentElement.scrollWidth === 360 &&
    [...document.querySelectorAll('#touch-keys button')].every(e => e.offsetWidth >= 44 && e.offsetHeight >= 44)`));

  // An empty scratch row still takes touch focus and draws point at the insertion position.
  assert.deepEqual(await evaluate(`[${b}.name, ${b}.mode, ${b}.text]`), ['*scratch*', 'markdown-mode', '']);
  assert.equal(await evaluate("document.activeElement.matches('.ed-input')"), false);
  await tap('.text .ln:first-child', 0.35);
  await until(`(() => {
    const caret = document.querySelector('.text .ln:first-child .cur:not(.ghost)');
    return ${b}.pt === 0 && document.activeElement.matches('.ed-input') &&
      caret && caret.getBoundingClientRect().width > 0 && caret.getBoundingClientRect().height > 0;
  })()`);
  // Markdown editing is available even though this console never receives a server welcome.
  await text('i- Touch');
  await key('Enter');
  await until(`${b}.text === "- Touch\\n- "`);
  await key('Escape');

  // The remaining gestures need scrollable text, and the final one needs Scheme completion.
  const fixture = Array.from({ length: 60 }, (_, i) => `;; Scheme touch fixture line ${i + 1}`).join('\n') + '\n';
  await evaluate(`(() => {
    const sample = Ed.getBufferCreate('touch.scm');
    sample.text = ${JSON.stringify(fixture)};
    Ed.setWindowBuffer(sample);
    L.call('scheme-interaction-mode', []);
    Ed.render();
  })()`);

  // Tap the text (not the modeline), then use a one-shot Ctrl chord through the IME input path.
  await tap('.text .ln:nth-child(3)', 0.35);
  await until(`${b}.pt > 2 && document.activeElement.matches('.ed-input')`);
  const original = await evaluate<string>(`${b}.text`);
  const atPoint = await evaluate<number>(`${b}.pt`);
  const inserted = 'Edited locally ';
  await text('i');
  await text(inserted);
  assert.equal(await evaluate(`${b}.text`), original.slice(0, atPoint) + inserted + original.slice(atPoint));
  assert.ok(await evaluate(`document.querySelector('.text').textContent.includes(${JSON.stringify(inserted)})`));
  await key('Escape');
  await text('u');
  assert.equal(await evaluate(`${b}.text`), original);
  // The page builds its worker script (the word index of completion) itself, as a blob: of its own origin.
  assert.deepEqual(requests.filter(request => !request.startsWith(url) && !request.startsWith('blob:' + url)), [], 'all page resources came from the static loopback server');
  await sample('editor');
  await tap(ctrl);
  assert.equal(await evaluate(`document.querySelector('${ctrl}').getAttribute('aria-pressed')`), 'true');
  await text('z');
  assert.equal(await evaluate(`${b}.evilState`), 'emacs');
  assert.equal(await evaluate(`document.querySelector('${ctrl}').getAttribute('aria-pressed')`), 'false');
  await tap(ctrl); await text('z');
  assert.equal(await evaluate(`${b}.evilState`), 'normal');
  const point = await evaluate<number>(`${b}.pt`);
  await key('ArrowRight');
  await until(`${b}.pt === ${point + 1}`);

  await tap(meta); await text('x');
  await until('Ed.E.mini?.prompt === "M-x "');
  await key('g');
  await until('!Ed.E.mini');
  await key('x');
  await until('document.querySelector(".miniline") && document.querySelector("button[data-pick]")');
  await sample('mx');

  // A shorter visible viewport exercises the compact layout without pretending to show an OS keyboard.
  await cdp('Emulation.setDeviceMetricsOverride', { ...phone, height: 390 });
  await until('visualViewport.height === 390 && document.body.hasAttribute("data-compact")');
  assert.ok(await evaluate(`(() => {
    const prompt = document.querySelector('.miniline').getBoundingClientRect();
    const bar = document.querySelector('#touch-keys').getBoundingClientRect();
    const row = document.querySelector('button[data-pick]').getBoundingClientRect();
    return bar.bottom <= visualViewport.height && row.height >= 44 && prompt.height >= 44 && row.bottom < bar.top;
  })()`));
  await text('zbeginning-of-buffer');
  await tap('.mb [data-o]', 0.01);
  await until('Ed.E.minibuf.pt === 0');
  await keyboard('Delete', 0);
  await until('document.querySelector("button[data-pick] .cl")?.textContent === "beginning-of-buffer"');
  await tap('button[data-pick]');
  await until('!Ed.E.mini');
  assert.equal(await evaluate(`${b}.pt`), 0);
  await cdp('Emulation.setDeviceMetricsOverride', phone);
  await until('visualViewport.height === 740 && !document.body.hasAttribute("data-compact")');

  await key(' ');
  await until('document.querySelector("button.wk[data-which-key=f]")');
  assert.ok(await evaluate('document.querySelector("button.wk").offsetHeight >= 44'));
  const popup = await evaluate<{ top: number; bottom: number; x: number }>(`(() => {
    const r = document.querySelector('.ed-echo').getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, x: r.left + 65 };
  })()`);
  const shown = `(() => {
    const button = document.querySelector('button.wk[data-which-key=f]');
    const r = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(r.left + 15, (r.top + r.bottom) / 2));
  })()`;
  for (let swipe = 0; swipe < 4 && !await evaluate(shown); swipe++) {
    const y = popup.bottom - 12;
    await touch('touchStart', { x: popup.x, y });
    for (let i = 1; i <= 5; i++) {
      await delay(30);
      await touch('touchMove', { x: popup.x, y: y + (popup.top + 12 - y) * i / 5 });
    }
    await delay(100);
    await touch('touchEnd');
  }
  assert.ok(await evaluate(shown), 'File prefix row was not reachable by scrolling');
  await tap('button.wk[data-which-key=f]');
  await until('Ed.E.pendingKeys === "SPC f"');
  await key('g');
  await until('!Ed.E.pendingKeys');

  // Start at the top, then scroll and distinguish a long-press from a drag.
  assert.equal(await evaluate(`${w}.start`), 0);
  const start = await at('.text', 0.65);
  await touch('touchStart', start);
  await touch('touchMove', { x: start.x, y: start.y - 150 });
  await touch('touchEnd');
  await until(`${w}.start > 0 && !${b}.markActive`);
  const anchor = await at('.text .ln:nth-child(2)', 0.2);
  const end = await at('.text .ln:nth-child(4)', 0.35);
  await touch('touchStart', anchor);
  await until(`${b}.markActive && document.querySelector('.text .rg')`);
  const mark = await evaluate<number>(`${b}.mark`);
  await touch('touchMove', end);
  await touch('touchEnd');
  await until(`${b}.mark === ${mark} && ${b}.pt > ${mark} + 5 && document.querySelectorAll('.text .rg').length > 1`);
  await sample('selection');
  await key('Escape');
  await until(`!${b}.markActive`);

  // Hardware gg must return from the scrolled selection before completion.
  await keyboard('g', 0); await keyboard('g', 0);
  await until(`${b}.pt === 0 && ${w}.start === 0`);
  await keyboard('i', 0);
  await text('evil-');
  await until('document.querySelectorAll(".corfu button.cand").length > 1');
  const second = '.corfu button.cand:nth-child(2)';
  const completion = await evaluate<string>(`document.querySelector('${second} .cl').textContent`);
  assert.ok(await evaluate(`document.querySelector('${second}').offsetHeight >= 44 && !document.querySelector('${second}').classList.contains('sel')`));
  await tap(second);
  await until(`!Ed.E.corfu && ${b}.rope.slice(0, ${completion.length}) === ${JSON.stringify(completion)}`);
  await key('Escape');
  await until(`${b}.evilState === 'normal'`);

  // Pinch across editor rows: no accidental point/region change, no responsive reflow at the zoomed width.
  const before = await evaluate<number[]>(`[${b}.pt, ${w}.start, document.querySelector('#frame').offsetWidth]`);
  const pair = (gap: number) => [{ x: 180 - gap, y: 240, id: 1 }, { x: 180 + gap, y: 240, id: 2 }] as const;
  await touch('touchStart', ...pair(30));
  for (const gap of [45, 70, 95]) await touch('touchMove', ...pair(gap));
  await touch('touchEnd');
  await until('visualViewport.scale > 1');
  assert.deepEqual(await evaluate(`[${b}.pt, ${w}.start, document.querySelector('#frame').offsetWidth]`), before);
  assert.equal(await evaluate(`${b}.markActive`), false);
});
