import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openChromium } from './chromium.mts';

const web = process.env.EDWIN_WEB_ROOT;
const ok = '[data-prompt-key="RET"]', yes = '[data-prompt-key="y"]';
const button = (cmd: string) => `button[data-cmd="${cmd}"]`;

async function editor(t: TestContext, fallback = false) {
  const server = createServer((request, response) => {
    const path = request.url === '/' ? '/index.html' : request.url ?? '';
    if (!/^\/(index\.html|src\/[\w-]+\.js|scm\/[\w-]+\.scm)$/.test(path)) { response.writeHead(404).end(); return; }
    const type = path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/plain';
    try { response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(readFileSync(join(web!, path))); }
    catch (e) { response.destroy(e instanceof Error ? e : undefined); }
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const b = await openChromium(t, true);
  const { call, evaluate, until, tap } = b;
  await call('Page.enable');
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  if (fallback) await call('Page.addScriptToEvaluateOnNewDocument', { source: `
    Object.defineProperties(window, { showOpenFilePicker: { value: undefined }, showDirectoryPicker: { value: undefined } });
    Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined });
  ` });
  const ready = () => until(() => evaluate('!!window.__edwin && !Ed.sync.ready'), 'standalone browser boot');
  assert.equal((await call('Page.navigate', { url })).errorText, undefined);
  await ready();
  assert.deepEqual(await evaluate('[innerWidth, navigator.maxTouchPoints, document.querySelector("#status .st").textContent]'), [390, 1, 'Browser files']);
  assert.equal(await evaluate('typeof navigator.storage.getDirectory'), fallback ? 'undefined' : 'function');
  if (fallback) assert.equal(await evaluate('typeof showOpenFilePicker'), 'undefined');

  const text = (value: string) => call('Input.insertText', { text: value });
  const prompt = (kind: string) => until(() => evaluate(`!!document.querySelector(${JSON.stringify(ok)}) && Ed.E.mini?.prompt.includes(${JSON.stringify(kind)})`), `${kind} prompt`);
  async function ex(line: string) {
    await tap(button('evil-ex')); await prompt(':'); await text(line); await tap(ok);
  }
  async function find(name: string) {
    await tap(button('execute-extended-command')); await prompt('M-x'); await text('find-file'); await tap(ok);
    await prompt('Find file'); await text(name); await tap(ok);
    await buffer(name);
  }
  const buffer = (name: string) => until(() => evaluate(`Ed.E.current.file === ${JSON.stringify('/browser/' + name)} && !Ed.E.mini`), `opened ${name}`);
  const echo = (match: RegExp) => until(() => evaluate(`${match}.test(document.querySelector('.ed-echo').textContent)`), `echo ${match}`);
  async function reload() {
    const then = await evaluate('performance.timeOrigin');
    await call('Page.reload');
    await until(() => evaluate(`performance.timeOrigin !== ${then} && !!window.__edwin`), 'reloaded page');
    await ready();
  }
  return { ...b, buffer, echo, ex, find, prompt, reload, text };
}

for (const fallback of [false, true]) test(`daemon-free static files (${fallback ? 'IndexedDB' : 'OPFS'})`, { timeout: 30000, skip: !web }, async t => {
  const b = await editor(t, fallback), { evaluate, until, tap, key, text, ex, find, prompt, echo, buffer, reload } = b;
  const contents = 'Reliable — café 🐈\n';
  await ex('enew');
  await until(() => evaluate('Ed.E.current.name.startsWith("*new*")'), 'new unnamed buffer');
  await key('i', 'KeyI', 73, 0, 'i'); await text(contents); await key('Escape', 'Escape', 27);
  await tap(button('save-buffer')); await prompt('File to save in'); await text('note.txt'); await tap(ok);
  await echo(/Wrote note\.txt/);
  await buffer('note.txt');
  assert.equal(await evaluate('Ed.E.current.modified'), false);
  await reload();
  await find('note.txt');
  assert.equal(await evaluate('Ed.E.current.text'), contents);
  await until(() => evaluate('document.querySelector(".ml-sync").textContent === "Browser files"'), 'browser store in the mode line');

  await ex('w copy.txt'); await echo(/Wrote copy\.txt/);
  await ex('e copy.txt'); await buffer('copy.txt');
  assert.equal(await evaluate('Ed.E.current.text'), contents);
  await ex('saveas renamed.txt'); await echo(/Wrote renamed\.txt/); await buffer('renamed.txt');
  await tap(button('dired-jump'));
  await until(() => evaluate('Ed.E.current.mode === "dired-mode" && Ed.E.current.text.includes("renamed.txt")'), 'browser directory listing');
  await text('R'); await prompt('Rename renamed.txt'); await text('moved.txt'); await tap(ok);
  await echo(/Renamed renamed\.txt/);
  assert.match(await evaluate('Ed.E.current.text'), /moved\.txt/);
  assert.doesNotMatch(await evaluate('Ed.E.current.text'), /renamed\.txt/);
  await reload(); await find('moved.txt');
  assert.equal(await evaluate('Ed.E.current.text'), contents);
  await tap(button('dired-jump'));
  await until(() => evaluate('Ed.E.current.mode === "dired-mode"'), 'renamed file in Dired');
  await text('D'); await echo(/Delete moved\.txt/); await tap(yes);
  await echo(/Deleted 1 of 1/);
  assert.doesNotMatch(await evaluate('Ed.E.current.text'), /moved\.txt/);
  await reload();
  await tap(button('dired-jump'));
  await until(() => evaluate('Ed.E.current.mode === "dired-mode"'), 'persisted directory listing');
  assert.match(await evaluate('Ed.E.current.text'), /note\.txt/);
  assert.doesNotMatch(await evaluate('Ed.E.current.text'), /renamed\.txt|moved\.txt/);

  await find('note.txt');
  await key('A', 'KeyA', 65, 8, 'A'); await text('unsaved'); await key('Escape', 'Escape', 27);
  assert.equal(await evaluate('Ed.E.current.modified'), true);
  // Refuse the actual platform write, not the editor/storage adapter. A save must not
  // clear the dirty mark, change stores, or damage the prior committed bytes.
  await evaluate(fallback ? `(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'bytes') throw new DOMException('test quota', 'QuotaExceededError');
      return put.apply(this, args);
    };
  })()` : `(() => {
    FileSystemFileHandle.prototype.createWritable = async () => { throw new DOMException('test quota', 'QuotaExceededError'); };
  })()`);
  await tap(button('save-buffer')); await echo(/Cannot write.*quota exceeded/i);
  assert.equal(await evaluate('Ed.E.current.modified'), true);
  const draft = await evaluate('Ed.E.current.text');
  await delay(350); // Allow the ordinary edit checkpoint; do not call the recovery API.
  await reload();
  await echo(/Recover unsaved edits for note\.txt/); await tap(yes);
  await buffer('note.txt');
  await echo(/Recovered unsaved edits/);
  assert.equal(await evaluate('Ed.E.current.text'), draft);
  assert.equal(await evaluate('Ed.E.current.modified'), true);
  await ex('e!'); await echo(/note\.txt.*reloaded/);
  assert.equal(await evaluate('Ed.E.current.text'), contents);
  assert.equal(await evaluate('Ed.E.current.modified'), false);

  await ex('enew');
  await until(() => evaluate('Ed.E.current.name.startsWith("*new*")'), 'new unnamed draft');
  await key('i', 'KeyI', 73, 0, 'i'); await text('unnamed draft'); await key('Escape', 'Escape', 27);
  await delay(350);
  await reload();
  await echo(/Recover unsaved edits for \*new\*/); await tap(yes);
  await echo(/Recovered unsaved edits for \*new\*/);
  assert.deepEqual(await evaluate('[Ed.E.current.file, Ed.E.current.text, Ed.E.current.modified]'), [null, 'unnamed draft', true]);
});

test('phone import and confirmed download use real gestures', { timeout: 30000, skip: !web }, async t => {
  const { dir, call, evaluate, until, tap, buffer, echo, reload, find } = await editor(t, true);
  const fixture = join(dir, 'profile', 'from-device.txt'), downloaded = join(dir, 'from-device.txt');
  const contents = 'Imported bytes\r\nfrom device\r\n';
  writeFileSync(fixture, contents);
  await call('Page.setInterceptFileChooserDialog', { enabled: true });
  await tap(button('import-device-file'));
  const input = 'input[type=file]';
  await until(() => evaluate(`!!document.querySelector(${JSON.stringify(input)})`), 'device import picker');
  const { root } = await call('DOM.getDocument');
  const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId, selector: input });
  await call('DOM.setFileInputFiles', { files: [fixture], nodeId });
  await echo(/Imported from-device\.txt/); await buffer('from-device.txt');
  await reload(); await find('from-device.txt');
  await tap(button('download-buffer'));
  const confirm = '.ed-download button[type=button]';
  await until(() => evaluate('!!document.querySelector(".ed-download[open]")'), 'download confirmation');
  await evaluate(`document.querySelector(${JSON.stringify(confirm)}).click()`);
  assert.equal(await evaluate('!!document.querySelector(".ed-download[open]")'), true);
  assert.equal(existsSync(downloaded), false);
  await tap(confirm);
  await until(() => existsSync(downloaded), 'device download');
  assert.equal(readFileSync(downloaded, 'utf8'), contents);
});
