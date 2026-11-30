import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../tools/export-shared-html.mts', import.meta.url));
const hostile = '</ScRiPt><script>globalThis.documentCodeRan = true</script><img id="injected" src="https://network.invalid/pixel">';
const note = `# Shared Scheme\n\nHTML stays text: ${hostile}\n\n\`\`\`scheme\n(display "Answer:")\n(+ 20 22)\n\`\`\`\n`;

function exportNote(dir: string, text: string, name = 'note.md', options: string[] = []) {
  const input = join(dir, name), output = join(dir, 'shared.html');
  writeFileSync(input, text);
  const exporter = process.env.EDWIN_EXPORT_SHARED_HTML;
  execFileSync(exporter || process.execPath, [...(exporter ? [] : [cli]), ...options, input, output], { stdio: 'pipe' });
  return output;
}

function readDocument(file: string) {
  const html = readFileSync(file, 'utf8');
  const data = /id="edwin-data">([^<]*)<\/script>/.exec(html);
  assert.ok(data, 'a single inert data element');
  return JSON.parse(data[1]);
}

test('the CLI preserves exact hostile Unicode text as inert data', t => {
  const dir = mkdtempSync(join(tmpdir(), 'edwin-share-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const text = '\r\n' + note + '\0é 🐈\r\n' + '<!--<script></script>';
  const file = exportNote(dir, text, 'Note.MARKDOWN'), html = readFileSync(file, 'utf8');
  assert.deepEqual(readDocument(file), { text, mode: 'markdown', keys: 'plain' });
  assert.ok(!html.includes(hostile));
  assert.match(html, /Content-Security-Policy" content="default-src 'none';/);
});

async function openBrowser(t: TestContext, loopback = false) {
  const dir = mkdtempSync(join(tmpdir(), 'edwin-share-browser-'));
  const chrome = spawn(process.env.CHROMIUM || 'chromium', [
    '--headless', '--disable-gpu', '--disable-background-networking', '--disable-dev-shm-usage', '--no-first-run',
    '--no-proxy-server', `--host-resolver-rules=MAP * ~NOTFOUND${loopback ? ', EXCLUDE 127.0.0.1' : ''}`,
    '--remote-debugging-pipe', '--window-size=1100,900',
    `--user-data-dir=${dir}/profile`, ...(process.env.NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: dir,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent', DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/nonexistent' } });
  const closed = once(chrome, 'close');
  // Browser traffic stays on a private pipe, not a debugging port or a loopback server.
  let id = 0, buffer = '', stderr = '', failure: Error | undefined, sessionId: string | undefined;
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  const exceptions: string[] = [], requests: string[] = [];
  function fail(error: Error) {
    failure = error;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  }
  chrome.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  chrome.on('error', fail);
  chrome.on('close', code => fail(Error(`Chromium closed (${code}): ${stderr}`)));
  (chrome.stdio[4] as Readable).setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const msg = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.error) p.reject(Error(msg.error.message)); else p.resolve(msg.result);
    }
  });
  t.after(async () => {
    chrome.kill();
    await closed.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  function call(method: string, params = {}, target = sessionId): Promise<any> {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      (chrome.stdio[3] as Writable).write(JSON.stringify({ id, method, params, sessionId: target }) + '\0');
    });
  }
  async function evaluate(expression: string) {
    const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description || exceptionDetails?.text);
    return result.value;
  }
  async function until<T>(check: () => T | Promise<T>, description: string) {
    for (let i = 0; i < 100; i++) {
      const value = await check();
      if (value) return value;
      await delay(25);
    }
    assert.fail(`${description}; page errors: ${exceptions.join('\n')}`);
  }
  async function navigate(file: string) {
    const url = pathToFileURL(file).href;
    const { errorText } = await call('Page.navigate', { url });
    assert.equal(errorText, undefined);
    await until(() => evaluate(`location.href === ${JSON.stringify(url)} && !!document.querySelector('textarea.edwin-embed-surface')`), `opening ${file}`);
  }
  async function key(key: string, code: string, windowsVirtualKeyCode: number, modifiers = 0, text?: string) {
    const details = { key, code, windowsVirtualKeyCode, modifiers };
    await call('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...details, text });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', ...details });
  }
  async function point(selector: string, ratio = 0.5): Promise<{ x: number; y: number }> {
    const target = JSON.stringify(selector);
    const result = await evaluate(`(async () => {
      const el = document.querySelector(${target});
      el.scrollIntoView({block: 'nearest'});
      // Wait for the scrolling compositor to catch up before injecting hardware input.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const r = el.getBoundingClientRect(), x = r.left + r.width * ${ratio}, y = r.top + r.height / 2;
      return { x, y, hit: el.contains(document.elementFromPoint(x, y)) };
    })()`);
    assert.ok(result.hit, `${selector} is not clickable at (${result.x}, ${result.y})`);
    return { x: result.x, y: result.y };
  }
  async function clickAt(coordinates: { x: number; y: number }) {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...coordinates, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...coordinates, button: 'left', clickCount: 1 });
  }
  async function click(selector: string) {
    await clickAt(await point(selector));
  }

  const { targetInfos } = await call('Target.getTargets');
  ({ sessionId } = await call('Target.attachToTarget', { targetId: targetInfos.find((info: { type: string }) => info.type === 'page').targetId, flatten: true }));
  await call('Runtime.enable');
  await call('Network.enable');
  if (!loopback) await call('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*'] });
  await call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
  return { dir, call, evaluate, until, navigate, key, point, clickAt, click, exceptions, requests };
}

test('private Chromium edits, runs and downloads a file-only shared buffer', { timeout: 30000 }, async t => {
  const { dir, call, evaluate, until, navigate, key, click, exceptions, requests } = await openBrowser(t);
  const file = exportNote(dir, note);
  const input = 'document.querySelector("textarea.edwin-embed-surface")';
  await navigate(file);
  assert.deepEqual(await evaluate(`[${input}.value, document.querySelectorAll('.edwin-embed-block').length,
    document.querySelector('output').hidden, document.querySelector('output').textContent,
    !!document.querySelector('#injected'), typeof globalThis.documentCodeRan]`), [note, 1, true, '', false, 'undefined']);
  await click('textarea.edwin-embed-surface');
  await key('End', 'End', 35, 2);
  await key('o', 'KeyO', 79, 0, 'o');
  await key('k', 'KeyK', 75, 0, 'k');
  assert.equal(await evaluate(`${input}.value`), note + 'ok');
  await key('z', 'KeyZ', 90, 2);
  assert.equal(await evaluate(`${input}.value`), note);
  await key('End', 'End', 35, 2);
  await call('Input.insertText', { text: 'Edited offline.' });
  await key('ArrowLeft', 'ArrowLeft', 37, 8);
  assert.equal(await evaluate(`${input}.value.slice(${input}.selectionStart, ${input}.selectionEnd)`), '.');
  await key('c', 'KeyC', 67, 2);
  await key('ArrowRight', 'ArrowRight', 39);
  await key('v', 'KeyV', 86, 2);
  const edited = note + 'Edited offline..';
  assert.equal(await evaluate(`${input}.value`), edited);
  await click('.edwin-embed-block button');
  assert.deepEqual(await evaluate(`[document.querySelector('output').hidden, document.querySelector('output').textContent]`), [false, 'Answer:\n42']);
  assert.ok(!(await evaluate('document.querySelectorAll("#injected, link[rel=stylesheet], img, iframe").length')));
  if (process.env.EDWIN_EMBED_SCREENSHOT) {
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    writeFileSync(process.env.EDWIN_EMBED_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  await click('#edwin-download');
  const downloaded = join(dir, await until(() => readdirSync(dir).find(name => /^edwin-shared.*\.html$/.test(name)), 'downloaded HTML'));
  assert.deepEqual(readDocument(downloaded), { text: edited, mode: 'markdown', keys: 'plain' });
  await navigate(downloaded);
  assert.deepEqual(await evaluate(`[${input}.value, document.querySelector('output').hidden, typeof globalThis.documentCodeRan]`), [edited, true, 'undefined']);

  // Mounts don't take the surrounding DOM, global editor, focus, or each other's buffer.
  assert.deepEqual(await evaluate(`(() => {
    const roots = Array.from({length: 3}, () => document.body.appendChild(document.createElement('div')));
    roots[0].appendChild(document.createElement('hr'));
    globalThis.testEditors = [Edwin.mount(roots[0], {text:'plain'}),
      Edwin.mount(roots[1], {text:'evil', keys:'evil'}), Edwin.mount(roots[2], {text:'emacs', keys:'emacs'})];
    globalThis.testRoots = roots;
    return [typeof globalThis.Ed, typeof globalThis.EdHost, !!roots[0].querySelector('hr'), ...testEditors.map(e => e.getText())];
  })()`), ['undefined', 'undefined', true, 'plain', 'evil', 'emacs']);
  await evaluate('testRoots[1].querySelector("textarea").focus()');
  await key('i', 'KeyI', 73, 0, 'i');
  await key('x', 'KeyX', 88, 0, 'x');
  await key('Escape', 'Escape', 27);
  await evaluate('testRoots[2].querySelector("textarea").focus()');
  await key('e', 'KeyE', 69, 2); // Emacs end-of-line, not insert.
  await key('y', 'KeyY', 89, 0, 'y');
  assert.deepEqual(await evaluate(`testEditors.map(e => e.getText())`), ['plain', 'xevil', 'emacsy']);
  assert.deepEqual(await evaluate(`(() => {
    testEditors.forEach(e => {e.destroy(); e.destroy()});
    return testRoots.map(root => [root.querySelectorAll('.edwin-embed').length, !!root.querySelector('hr')]);
  })()`), [[0, true], [0, false], [0, false]]);

  const schemes = `\`\`\`\`text\n\`\`\`scheme\n(error "not a runnable fence")\n\`\`\`\n\`\`\`\`\n~~~scheme\n(list (symbol-bound? #f 'load) (symbol-bound? #f 'load-module) (symbol-bound? #f 'require))\n~~~\n\`\`\`scheme\n(include "note.md")\n\`\`\`\n`;
  assert.deepEqual(await evaluate(`(() => {
    const root = document.body.appendChild(document.createElement('div'));
    Edwin.mount(root, {mode:'markdown', text:${JSON.stringify(schemes)}});
    const buttons = Array.from(root.querySelectorAll('button'));
    const result = Array.from(root.querySelectorAll('output'), o => o.textContent);
    buttons.forEach(b => b.click());
    return [buttons.length, result, ...Array.from(root.querySelectorAll('output'), o => o.textContent)];
  })()`), [2, ['', ''], '(#f #f #f)', 'Error: Cannot read note.md: no file reader is installed']);
  assert.deepEqual(exceptions, []);
  assert.ok(requests.includes(pathToFileURL(file).href));
  assert.ok(requests.includes(pathToFileURL(downloaded).href));
  assert.deepEqual(requests.filter(url => !url.startsWith('file:') && !url.startsWith('blob:')), []);
});

test('shared widgets edit their literals and draw live in private desktop and touch Chromium', { timeout: 30000 }, async t => {
  const { dir, call, evaluate, until, navigate, key, point, click, exceptions, requests } = await openBrowser(t);
  const sample = readFileSync(new URL('../docs/samples/shared-widgets.md', import.meta.url), 'utf8');
  const file = exportNote(dir, sample, 'shared-widgets.md'), mobileFile = join(dir, 'mobile.html');
  copyFileSync(file, mobileFile);
  const shared = '#edwin-document', mounted = '#mounted-widgets';
  const kinds = ['button', 'slider', 'toggle', 'pick'] as const;
  const widget = (root: string, kind: typeof kinds[number]) => `${root} .edwin-embed-block pre button.ed-widget-${kind}`;
  const surface = (root: string) => `document.querySelector(${JSON.stringify(root + ' textarea.edwin-embed-surface')})`;
  const expectedText = (x: number, night = false, hue = 'orange') => sample
    .replace('(slider 72', `(slider ${x}`)
    .replace('(toggle #f)', `(toggle ${night ? '#t' : '#f'})`)
    .replace('(pick "orange"', `(pick "${hue}"`);
  const readScene = `(root) => {
    const output = root.querySelector('.edwin-embed-block output');
    const svg = output?.querySelector('svg');
    if (!svg || output.hidden) return null;
    const [sun, glint] = svg.querySelectorAll('circle');
    const sky = svg.querySelector('rect');
    if (!sun || !glint || !sky) return null;
    const { left, right, width, height } = svg.getBoundingClientRect();
    return { x: Number(sun.getAttribute('cx')), sky: sky.getAttribute('fill'), hue: sun.getAttribute('fill'),
      left, right, width, height, viewBox: svg.getAttribute('viewBox'), glintLeft: glint.getBoundingClientRect().left };
  }`;
  interface Scene {
    x: number; sky: string; hue: string; left: number; right: number;
    width: number; height: number; viewBox: string; glintLeft: number;
  }
  const scene = (root: string): Promise<Scene | null> =>
    evaluate(`(${readScene})(document.querySelector(${JSON.stringify(root)}))`);
  const day = '#e2f4ff', night = '#18294c', orange = '#ffa500', red = '#ff0000';

  async function assertDormant(root: string) {
    assert.deepEqual(await evaluate(`[
      ${surface(root)}.value,
      document.querySelectorAll(${JSON.stringify(root + ' .edwin-embed-block')}).length,
      document.querySelector(${JSON.stringify(root + ' .edwin-embed-block output')}).hidden,
      document.querySelector(${JSON.stringify(root + ' output svg')}) === null,
      document.querySelector(${JSON.stringify(widget(root, 'toggle'))}).getAttribute('aria-pressed'),
      ${JSON.stringify(kinds.map(kind => widget(root, kind)))}.map(sel => document.querySelector(sel)?.tabIndex)
    ]`), [sample, 1, true, true, 'false', [0, 0, 0, 0]]);
  }
  async function waitForScene(root: string, x: number, sky = day, hue = orange) {
    const picture = await until(async () => {
      const current = await scene(root);
      if (current?.x === x && current.sky === sky && current.hue === hue) return current;
    }, `drawing sun at ${x} in ${sky} and ${hue}`);
    assert.ok(picture);
    assert.equal(picture.viewBox, '0 0 240 78');
    assert.ok(picture.width > 0 && picture.height > 0, 'inline SVG occupies visible space');
    return picture;
  }
  async function assertAnimated(root: string) {
    await evaluate(`document.querySelector(${JSON.stringify(root + ' output svg')}).scrollIntoView({block:'nearest'})`);
    const first = await scene(root);
    assert.ok(first);
    await until(async () => {
      const current = await scene(root);
      return current && Math.abs(current.glintLeft - first.glintLeft) > 4;
    }, 'animated glint moves more than four CSS pixels');
  }
  function touch(type: 'touchStart' | 'touchMove' | 'touchEnd', at?: { x: number; y: number }) {
    return call('Input.dispatchTouchEvent', { type, touchPoints: at ? [{ ...at, id: 1 }] : [] });
  }
  async function tap(selector: string) {
    await touch('touchStart', await point(selector));
    await touch('touchEnd');
  }
  async function drag(ratio: number, useTouch = false) {
    const selector = widget(shared, 'slider');
    const start = await point(selector), end = await point(selector, ratio);
    if (useTouch) {
      await touch('touchStart', start);
      await touch('touchMove', end);
      await touch('touchEnd');
    } else {
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', clickCount: 1 });
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, buttons: 1 });
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 });
    }
  }
  async function capture(device: 'desktop' | 'mobile') {
    const prefix = process.env.EDWIN_EMBED_SCREENSHOT_PREFIX;
    if (!prefix) return;
    await evaluate(`document.querySelector('#edwin-document .edwin-embed-block').scrollIntoView({block:'end'})`);
    const { data } = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(`${prefix}-${device}.png`, Buffer.from(data, 'base64'));
  }

  await navigate(file);
  await delay(300); // No boot-time evaluation, even after the live-edit debounce window.
  await assertDormant(shared);
  await click(widget(shared, 'button'));
  await waitForScene(shared, 72);
  await assertAnimated(shared);
  await drag(0.75);
  assert.equal(await evaluate(`${surface(shared)}.value`), expectedText(168));
  await waitForScene(shared, 168);
  await drag(0.125);
  assert.equal(await evaluate(`${surface(shared)}.value`), expectedText(48));
  await waitForScene(shared, 48);

  // Track only the drawing state set by the Scheme literals, not every animation tick.
  await evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(shared)});
    root.querySelector('.edwin-embed-block').scrollIntoView({block:'start'});
    const scene = ${readScene};
    const probe = globalThis.testLiveProbe = { states: [], releases: [] };
    const record = () => {
      const s = scene(root);
      if (!s) return;
      const key = [s.x, s.sky, s.hue].join('|');
      if (key !== probe.states.at(-1)?.key) probe.states.push({ key, at: performance.now() });
    };
    new MutationObserver(record).observe(root, { subtree: true, childList: true, attributes: true });
    root.addEventListener('pointerup', event => {
      if (event.target.closest('button.ed-widget-toggle, button.ed-widget-pick')) probe.releases.push(performance.now());
    }, true);
    record();
  })()`);
  await click(widget(shared, 'toggle'));
  await click(widget(shared, 'pick'));
  assert.equal(await evaluate(`${surface(shared)}.value`), expectedText(48, true, 'red'));
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(widget(shared, 'toggle'))}).getAttribute('aria-pressed')`), 'true');
  await waitForScene(shared, 48, night, red);
  const { states, releases } = await evaluate('testLiveProbe');
  assert.deepEqual(states.map(({ key }: { key: string }) => key), [`48|${day}|${orange}`, `48|${night}|${red}`]);
  assert.equal(releases.length, 2);
  assert.ok(states[1].at - releases[1] >= 150, 'the coalesced drawing is not published immediately after the last edit');
  await capture('desktop');

  // A fresh file navigation discards the desktop page and its animation timers.
  await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: true });
  await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await navigate(mobileFile);
  await assertDormant(shared);
  assert.deepEqual(await evaluate('[innerWidth, innerHeight, matchMedia("(pointer: coarse)").matches, navigator.maxTouchPoints]'),
    [360, 740, true, 1]);
  for (const kind of kinds) {
    const [width, height] = await evaluate(`(() => {
      const { width, height } = document.querySelector(${JSON.stringify(widget(shared, kind))}).getBoundingClientRect();
      return [width, height];
    })()`);
    assert.ok(width >= 44 && height >= 44, `${kind} touch target is ${width}×${height} CSS pixels`);
  }
  await tap(widget(shared, 'button'));
  await waitForScene(shared, 72);
  await assertAnimated(shared);
  await drag(0.625, true);
  assert.equal(await evaluate(`${surface(shared)}.value`), expectedText(144));
  await waitForScene(shared, 144);
  await tap(widget(shared, 'toggle'));
  assert.equal(await evaluate(`${surface(shared)}.value`), expectedText(144, true));
  await waitForScene(shared, 144, night);
  await tap(widget(shared, 'pick'));
  assert.equal(await evaluate(`${surface(shared)}.value`), expectedText(144, true, 'red'));
  const mobilePicture = await waitForScene(shared, 144, night, red);
  assert.ok(mobilePicture.left >= 0 && mobilePicture.right <= 360, 'drawing fits the phone viewport');
  assert.deepEqual(await evaluate(`(() => {
    const pre = document.querySelector('.edwin-embed-block pre');
    return [document.documentElement.scrollWidth, scrollX, pre.scrollWidth <= pre.clientWidth];
  })()`), [360, 0, true]);
  await capture('mobile');
  await evaluate('scrollTo(0, 0)');
  assert.ok(await evaluate('document.querySelector("output svg").getBoundingClientRect().top >= innerHeight'));
  await delay(150); // Let the intersection observer stop an in-flight frame.
  await evaluate('globalThis.offscreenFrame = document.querySelector("output svg")');
  await delay(220);
  assert.ok(await evaluate('offscreenFrame === document.querySelector("output svg")'), 'a scrolled-out drawing stops animating');
  await assertAnimated(shared);

  await call('Emulation.setTouchEmulationEnabled', { enabled: false });
  await call('Emulation.clearDeviceMetricsOverride');
  await navigate(file);
  await evaluate(`(() => {
    const root = document.body.appendChild(document.createElement('div'));
    root.id = 'mounted-widgets';
    globalThis.testMounted = Edwin.mount(root, { text: ${JSON.stringify(sample)}, mode:'markdown' });
  })()`);
  await assertDormant(mounted);
  assert.equal(await evaluate('testMounted.getText()'), sample);
  await click(`${mounted} .edwin-embed-block h2 button`);
  await waitForScene(mounted, 72);
  const mountedToggle = `document.querySelector(${JSON.stringify(widget(mounted, 'toggle'))})`;
  assert.equal(await evaluate(`(${mountedToggle}.focus(), document.activeElement === ${mountedToggle})`), true);
  await key(' ', 'Space', 32);
  assert.equal(await evaluate('testMounted.getText()'), expectedText(72, true));
  assert.equal(await evaluate(`${surface(shared)}.value`), sample, 'the host embed is unaffected');
  await waitForScene(mounted, 72, night);
  await evaluate(`${surface(mounted)}.focus()`);
  await key('z', 'KeyZ', 90, 2);
  assert.equal(await evaluate('testMounted.getText()'), sample, 'native undo restores the widget literal');
  await delay(300);
  assert.equal(await scene(mounted), null, 'undo clears the old drawing without rerunning the block');
  await evaluate('testMounted.destroy()');
  assert.ok(!(await evaluate(`document.querySelector('${mounted} .edwin-embed')`)));

  assert.deepEqual(exceptions, []);
  assert.ok(requests.includes(pathToFileURL(file).href) && requests.includes(pathToFileURL(mobileFile).href));
  assert.deepEqual(requests.filter(url => !url.startsWith('file:') && !url.startsWith('blob:')), []);
});

const music = '```strudel live\nnote("c3").gain(slider(0.5, 0, 1))\n```\n';
const stubLibrary = `
  globalThis.musicCalls = [];
  globalThis.evaluate = (code, play) => { musicCalls.push(['evaluate', code.trim(), play]); };
  globalThis.hush = () => musicCalls.push(['stop']);
`;
const patternCall = (value: string) => ['evaluate', `note("c3").gain((${value}))`, true];

test('only an opted-in Strudel location changes the exported policy', t => {
  const dir = mkdtempSync(join(tmpdir(), 'edwin-strudel-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policy = (options: string[]) => readFileSync(exportNote(dir, music, 'music.md', options), 'utf8')
    .match(/Content-Security-Policy" content="([^"]+)"/)![1];
  const offline = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  assert.equal(policy([]), offline);
  assert.equal(policy(['--strudel']), offline);
  assert.equal(policy(['--strudel-library', 'https://example.invalid;script-src/strudel.js']), offline);
  assert.equal(policy(['--strudel-library', 'https://example.invalid:8443/path/runner.html']),
    offline + '; frame-src https://example.invalid:8443');
  assert.equal(policy(['--strudel-library', 'https://example.invalid:8443/path/strudel.js']),
    offline.replace("script-src 'unsafe-inline'", "script-src 'unsafe-inline' https://example.invalid:8443") +
    '; connect-src https://example.invalid:8443; media-src https://example.invalid:8443');
});

test('a shared Strudel fence runs from gestures and live edits, and Stop cancels live playback', { timeout: 30000 }, async t => {
  const { dir, evaluate, until, navigate, key, point, click, clickAt, requests, exceptions } = await openBrowser(t);
  const run = '.edwin-embed-run', stop = '.edwin-embed-stop', slider = '.ed-widget-slider';
  const output = 'document.querySelector(".edwin-embed-block output").textContent';
  const calls = 'JSON.stringify(globalThis.musicCalls ?? [])';
  const waitCalls = (expected: unknown[]) => until(async () => await evaluate(calls) === JSON.stringify(expected), 'Strudel calls');
  const library = join(dir, 'strudel.js');
  writeFileSync(library, stubLibrary);
  const file = exportNote(dir, music, 'music.md', ['--strudel-library', './strudel.js']);
  await navigate(file);
  await evaluate(`document.querySelector('${run}').click()`);
  assert.equal(await evaluate(calls), '[]');
  assert.ok(!requests.includes(pathToFileURL(library).href), 'no library loads on open or synthetic click');
  await clickAt(await point(slider, 0.75));
  await delay(350);
  assert.equal(await evaluate(calls), '[]', 'a dormant live slider edit does not start playback');
  await evaluate(`document.querySelector('textarea').setSelectionRange(19, 19); document.querySelector('textarea').focus()`);
  await key('c', 'KeyC', 67, 2);
  await key('c', 'KeyC', 67, 2);
  const expected: unknown[] = [patternCall('0.75')];
  await waitCalls(expected);
  await click(run);
  expected.push(patternCall('0.75'));
  await waitCalls(expected);
  await clickAt(await point(slider, 0.25));
  expected.push(patternCall('0.25'));
  await waitCalls(expected);
  await click(stop);
  expected.push(['stop']);
  await waitCalls(expected);
  await clickAt(await point(slider, 0.5));
  await delay(350);
  assert.deepEqual(JSON.parse(await evaluate(calls)), expected);
  assert.equal(await evaluate(output), 'Stopped');
  assert.equal(await evaluate(`document.querySelector('textarea').value`), music);
  assert.equal(requests.filter(url => url === pathToFileURL(library).href).length, 1);
  assert.deepEqual(exceptions, []);

  for (const [options, message, name] of [
    [['--strudel'], 'Strudel library is not configured.', 'unset'],
    [['--strudel-library', './absent.js'], 'Could not load the Strudel library.', 'absent'],
  ] as const) {
    const target = join(dir, `${name}.html`);
    copyFileSync(exportNote(dir, music, 'music.md', [...options]), target);
    await navigate(target);
    await click(run);
    await until(async () => (await evaluate(output)).startsWith(message + ' Set strudel-library'), message);
  }
});

test('the browser editor loads the Scheme module; a shared runner can evaluate without unsafe-eval in Edwin', { timeout: 30000 }, async t => {
  const { dir, call, evaluate, until, key, click, point, clickAt, exceptions } = await openBrowser(t, true);
  const shared = exportNote(dir, music, 'music.md', ['--strudel-library', './runner.html']);
  const runner = new URL('../modules/strudel/runner.html', import.meta.url);
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    const file = path === '/shared.html' ? shared : path === '/runner.html' ? runner
      : /^\/(?:index\.html|docs\/changes\.md|src\/[\w-]+\.js|scm\/[\w-]+\.scm)$/.test(path)
        ? new URL('..' + path, import.meta.url) : null;
    res.setHeader('content-type', path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/plain');
    if (path === '/strudel.js') {
      res.end(stubLibrary + `
        if (parent !== window) {
          globalThis.evaluate = code => parent.postMessage({ testPattern: new Function('return ' + JSON.stringify(code.trim()))() }, '*');
          globalThis.hush = () => parent.postMessage({ testPattern: 'stopped' }, '*');
        }
      `);
    } else {
      try { if (!file) res.writeHead(404).end(); else res.end(readFileSync(file)); }
      catch { res.writeHead(404).end(); }
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await call('Page.navigate', { url: origin + '/index.html' })).errorText, undefined);
  await until(() => evaluate('globalThis.Ed?.E.booted === true && !!Ed.E.frame'), 'browser boot');
  const buttons = '.ed-widget-button', slider = '.ed-widget-slider';
  await evaluate(`(() => {
    const buffer = Ed.getBufferCreate('song.md');
    buffer.text = ${JSON.stringify(music)};
    Ed.setWindowBuffer(buffer);
    L.call('markdown-mode', []);
    L.call('evil-emacs-state', []);
    Ed.E.frame.focus();
    Ed.E.frame.setPoint(20);
    Ed.render();
  })()`);
  assert.equal(await evaluate(`document.querySelectorAll('${buttons}').length`), 0);
  await evaluate(`L.evalText("(begin (require 'strudel) (set! strudel-library \\"./strudel.js\\"))")`);
  await until(() => evaluate(`document.querySelectorAll('${buttons}').length === 2`), 'browser Run and Stop');
  const expected: unknown[] = [patternCall('0.5')];
  const waitCalls = () => until(async () => await evaluate('JSON.stringify(globalThis.musicCalls)') === JSON.stringify(expected), 'browser Strudel calls');
  await key('c', 'KeyC', 67, 2);
  await key('c', 'KeyC', 67, 2);
  await waitCalls();
  await click(`${buttons}:nth-of-type(1)`);
  expected.push(patternCall('0.5'));
  await waitCalls();
  await clickAt(await point(slider, 0.25));
  expected.push(patternCall('0.25'));
  await waitCalls();
  assert.equal(await evaluate('Ed.E.current.text'), music.replace('0.5', '0.25'));
  await evaluate(`L.call('strudel-stop', [])`);
  expected.push(['stop']);
  await waitCalls();

  assert.equal((await call('Page.navigate', { url: origin + '/shared.html' })).errorText, undefined);
  await until(() => evaluate('!!document.querySelector(".edwin-embed-run")'), 'shared runner export');
  await evaluate(`window.addEventListener('message', e => {
    if (e.source === document.querySelector('iframe')?.contentWindow && e.data?.testPattern) window.testPattern = e.data.testPattern;
  })`);
  await click('.edwin-embed-run');
  await until(() => evaluate(`window.testPattern === ${JSON.stringify('note("c3").gain((0.5))')}`), 'runner evaluated pattern');
  await click('.edwin-embed-stop');
  await until(() => evaluate('window.testPattern === "stopped"'), 'runner received Stop');
  assert.deepEqual(exceptions, []);
});
