import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../tools/export-shared-html.mts', import.meta.url));
const hostile = '</ScRiPt><script>globalThis.documentCodeRan = true</script><img id="injected" src="https://network.invalid/pixel">';
const note = `# Shared Scheme\n\nHTML stays text: ${hostile}\n\n\`\`\`scheme\n(display "Answer:")\n(+ 20 22)\n\`\`\`\n`;

function exportNote(dir: string, text: string, name = 'note.md') {
  const input = join(dir, name), output = join(dir, 'shared.html');
  writeFileSync(input, text);
  const exporter = process.env.EDWIN_EXPORT_SHARED_HTML;
  execFileSync(exporter || process.execPath, [...(exporter ? [] : [cli]), input, output], { stdio: 'pipe' });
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

test('private Chromium edits, runs and downloads a file-only shared buffer', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'edwin-share-browser-'));
  const chrome = spawn(process.env.CHROMIUM || 'chromium', [
    '--headless', '--disable-gpu', '--disable-background-networking', '--disable-dev-shm-usage', '--no-first-run',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', '--remote-debugging-pipe', '--window-size=1100,900',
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
  async function click(selector: string) {
    const [x, y] = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({block: 'nearest'});
      const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2];
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  const { targetInfos } = await call('Target.getTargets');
  ({ sessionId } = await call('Target.attachToTarget', { targetId: targetInfos.find((info: { type: string }) => info.type === 'page').targetId, flatten: true }));
  await call('Runtime.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*'] });
  await call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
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
