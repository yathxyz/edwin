import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openChromium } from './chromium.mts';
import { browserStoreFixture, staticUrl } from './browser-file-fixture.mts';
import { makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import { start, type FrontConfig } from '../server/front.mts';

const web = process.env.EDWIN_WEB_ROOT;
const ok = '[data-prompt-key="RET"]', yes = '[data-prompt-key="y"]';
const button = (cmd: string) => `button[data-cmd="${cmd}"]`;

async function editor(t: TestContext, fallback = false, front?: { url: string; secret: string }, privateSession = false) {
  const url = front?.url ?? await staticUrl(t);
  const b = await openChromium(t, true);
  const { call, evaluate, until, tap } = b;
  await call('Page.enable');
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  if (front) await call('Network.setExtraHTTPHeaders', { headers: { 'x-edwin-proxy-secret': front.secret } });
  if (fallback) await call('Page.addScriptToEvaluateOnNewDocument', { source: `
    Object.defineProperties(window, { showOpenFilePicker: { value: undefined }, showDirectoryPicker: { value: undefined } });
    Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined });
  ` });
  if (privateSession) await call('Page.addScriptToEvaluateOnNewDocument', { source: `
    Object.defineProperty(window, 'EdHost', { configurable: true, set(host) {
      host.private = true;
      Object.defineProperty(window, 'EdHost', { value: host, writable: true, configurable: true });
    } });
  ` });
  const status = front ? 'Server connected' : 'Browser files';
  const ready = () => until(() => evaluate(`!!window.__edwin && Ed.sync.ready === ${!!front}`), `${status} boot`);
  assert.equal((await call('Page.navigate', { url })).errorText, undefined);
  await ready();
  assert.deepEqual(await evaluate('[innerWidth, navigator.maxTouchPoints, document.querySelector("#status .st").textContent]'), [390, 1, status]);
  assert.equal(await evaluate('typeof navigator.storage.getDirectory'), fallback ? 'undefined' : 'function');
  if (fallback) assert.equal(await evaluate('typeof showOpenFilePicker'), 'undefined');

  const text = (value: string) => call('Input.insertText', { text: value });
  const prompt = (kind: string) => until(() => evaluate(`!!document.querySelector(${JSON.stringify(ok)}) && Ed.E.mini?.prompt.includes(${JSON.stringify(kind)})`), `${kind} prompt`);
  async function ex(line: string) {
    await tap(button('evil-ex')); await prompt(':'); await text(line); await tap(ok);
  }
  async function mx(name: string) {
    await tap(button('execute-extended-command')); await prompt('M-x'); await text(name); await tap(ok);
  }
  async function findPath(name: string) {
    await mx('find-file'); await prompt('Find file'); await text(name); await tap(ok);
  }
  async function find(name: string) {
    await findPath(name);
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
  return { ...b, buffer, echo, ex, find, findPath, mx, prompt, reload, text };
}

test('evil discard requires keyboard events on the browser', { timeout: 15000, skip: !web }, async t => {
  const { evaluate, key, until, text, find, prompt, tap } = await editor(t);
  const path = '/browser/discard.txt';
  await evaluate(`EdHost.asyncFiles.write(${JSON.stringify(path)}, new TextEncoder().encode("original\\n"))`);
  const colon = () => key(':', 'Semicolon', 186, 8, ':');
  const enter = () => key('Enter', 'Enter', 13);
  const openDraft = async () => {
    await find('discard.txt');
    await key('i', 'KeyI', 73, 0, 'i');
    await text('draft ');
    await key('Escape', 'Escape', 27);
    assert.equal(await evaluate('Ed.E.current.modified'), true);
  };
  await openDraft();
  await colon(); await prompt(':'); await text('q!'); await enter(); await evaluate('Ed.whenIdle()');
  assert.deepEqual(await evaluate('[Ed.E.current.file, Ed.E.current.modified]'), [path, true], 'inserted text cannot discard');
  const typeBang = async () => { await key('q', 'KeyQ', 81, 0, 'q'); await key('!', 'Digit1', 49, 8, '!'); };
  await colon(); await prompt(':'); await typeBang(); await tap(ok); await evaluate('Ed.whenIdle()');
  assert.deepEqual(await evaluate('[Ed.E.current.file, Ed.E.current.modified]'), [path, true], 'a prompt button cannot discard');
  await colon(); await prompt(':');
  await typeBang(); await enter();
  const closed = () => until(() => evaluate(`!Ed.E.buffers.some(b => b.file === ${JSON.stringify(path)})`), 'discarded buffer');
  await closed();
  await openDraft();
  await key('Z', 'KeyZ', 90, 8, 'Z'); await key('Q', 'KeyQ', 81, 8, 'Q');
  await closed();
  await find('discard.txt');
  assert.equal(await evaluate('Ed.E.current.text'), 'original\n');
});

test('only an IME commit begun in this overwrite prompt grants confirmation', { timeout: 30000, skip: !web }, async t => {
  const { call, evaluate, until } = await editor(t);
  const input = 'Ed.E.frame.el("input")';
  await evaluate(`L.evalText('(evil-emacs-state)'); ${input}.focus()`);
  const ask = async () => {
    await evaluate(`window.answer = null; Ed.deferCommand(async () => {
      try { window.answer = await Ed.yesOrNo('Overwrite?', undefined, true); } catch { window.answer = false; }
    });`);
    await until(() => evaluate('Ed.E.prompt?.startsWith("Overwrite?")'), 'overwrite prompt');
  };
  const answered = async () => {
    await until(() => evaluate('window.answer !== null'), 'confirmation finished');
    return evaluate('window.answer');
  };
  const start = () => call('Input.imeSetComposition', { text: 'y', selectionStart: 1, selectionEnd: 1 });
  const commit = (text: string) => call('Input.insertText', { text });
  const synthetic = (type: string) => evaluate(`${input}.dispatchEvent(new CompositionEvent(${JSON.stringify(type)}, {data:'y'}))`);

  await ask(); await synthetic('compositionstart'); await synthetic('compositionend');
  assert.equal(await answered(), false, 'DOM-dispatched composition');
  await start(); await ask(); await commit('y');
  assert.equal(await answered(), false, 'composition begun before the prompt');
  await ask(); await start(); await evaluate(`Ed.feedKey('C-g')`); assert.equal(await answered(), false);
  await ask(); await commit('y');
  assert.equal(await answered(), false, 'composition begun in an earlier prompt in the same frame');
  await ask(); await start(); await commit('yy');
  assert.equal(await answered(), false, 'multi-character commit');
  // Chromium's textarea IME may mark the CDP-generated end untrusted even
  // though its provisional updates are trusted. They cannot attest a commit.
  await evaluate(`window.imeEvents = []; for (const type of ['compositionstart', 'compositionend']) {
    ${input}.addEventListener(type, e => imeEvents.push([type, e.isTrusted, e.data]), true);
  }`);
  await ask(); await start(); await commit('y');
  const result = await answered(), [begin, end] = await evaluate('imeEvents');
  assert.deepEqual(begin, ['compositionstart', true, '']);
  assert.equal(end[0], 'compositionend'); assert.equal(end[2], 'y');
  assert.equal(result, end[1], 'only an attested commit may answer');
});

test('XIM Compose commits text, not its NUL placeholder keydown', { timeout: 30000, skip: !web }, async t => {
  const { call, evaluate, until } = await editor(t);
  await evaluate(`Ed.E.frame.el('input').focus()`);
  // X11 Chromium exposes the Compose release, but no compositionstart/end.
  // Its final keydown has neither a key name nor a physical code; handling it
  // as a shortcut prevents the real insertText event from ever arriving.
  const begin = () => call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Compose', code: 'AltRight' });
  for (const prior of [false, true]) {
    if (prior) await begin();
    await evaluate(`window.answer = null; Ed.deferCommand(async () => {
      try { window.answer = await Ed.yesOrNo('Overwrite?', undefined, true); } catch { window.answer = false; }
    });`);
    await until(() => evaluate('Ed.E.prompt?.startsWith("Overwrite?")'), 'overwrite prompt');
    if (!prior) await begin();
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: '\0', code: '', text: 'y' });
    await evaluate('Ed.whenIdle()');
    assert.equal(await evaluate('window.answer'), !prior);
  }
});

test('IndexedDB copies get their own listed read identity', { timeout: 10000, skip: !web }, async t => {
  const { call, evaluate, until } = await openChromium(t, true);
  const url = await staticUrl(t) + 'src/browser-files.js';
  await call('Page.navigate', { url });
  await until(() => evaluate('location.href').then(href => href === url), 'browser-store fixture');
  const [original, copied] = await evaluate(`(async () => {
    window.EdHost = {};
    Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined });
    await import('/src/browser-files.js');
    const files = EdHost.asyncFiles, a = '/browser/a', b = '/browser/b';
    await files.write(a, new TextEncoder().encode('fixture'));
    await files.copy(a, b);
    const listed = await files.list('/browser'), guard = { revision: listed.entries.find(e => e.name === 'a').revision, parentIdentity: listed.identity };
    const read = async path => new TextDecoder().decode((await files.read(path, 256, guard)).bytes);
    return [await read(a), await read(b).catch(error => error.message)];
  })()`);
  assert.equal(original, 'fixture');
  assert.match(copied, /changed|stale/i, 'a receipt for the original cannot authorize its byte-identical copy');
});

test('a long Browser files mount keeps the scope captured at script load', { timeout: 10000, skip: !web }, async t => {
  const prefix = `edwin-mount:${encodeURIComponent('/teams/' + 'long-label/'.repeat(32) + 'red/')}:`;
  const evaluate = await browserStoreFixture(t, prefix);
  const result = await evaluate(`(async () => {
    localStorage.setItem(${JSON.stringify(prefix + 'lmacs:file:legacy.txt')}, 'captured');
    // The test host is mutable, so a change before first use catches late scope selection.
    EdHost.browserStoragePrefix = '';
    const files = EdHost.asyncFiles, path = '/browser/legacy.txt';
    const file = await files.read(path), entry = await files.entry(path);
    return [file && new TextDecoder().decode(file.bytes), entry?.handle?.kind];
  })()`);
  assert.deepEqual(result, ['captured', 'file']);
});

test('Device grants in root and mounted frames serialize without blocking a root Browser write', { timeout: 10000, skip: !web }, async t => {
  const evaluate = await browserStoreFixture(t);
  const observed = await evaluate(`(async () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const mounted = frame.contentWindow;
    mounted.EdHost = { browserStoragePrefix: 'edwin-mount:%2Fred%2F:' };
    const loaded = Promise.withResolvers(), script = frame.contentDocument.createElement('script');
    script.onload = loaded.resolve; script.onerror = loaded.reject;
    script.src = '/src/browser-files.js'; frame.contentDocument.head.append(script);
    await loaded.promise;
    // Two picker grants to the very same Chromium file handle.
    const handle = await (await navigator.storage.getDirectory()).getFileHandle('picked', { create: true });
    const create = handle.createWritable.bind(handle), rootFiles = EdHost.asyncFiles;
    const available = name => navigator.locks.request(name, { ifAvailable: true }, lock => !!lock);
    const observations = [], local = '/browser/independent';
    for (const [win, byte] of [[mounted, 1], [window, 2]]) {
      win.showOpenFilePicker = async () => [handle];
      const files = win.EdHost.asyncFiles, picked = await files.pick('file');
      handle.createWritable = async (...args) => {
        // Inside the real Device write. Probe exclusivity without a timer or a pending lock request.
        const browserFree = await available('edwin-browser-files');
        if (browserFree) await rootFiles.write(local, Uint8Array.of(byte));
        observations.push([browserFree, await available('edwin-device-files')]);
        return create(...args);
      };
      await files.write(picked, Uint8Array.of(byte + 2));
    }
    return [observations, (await rootFiles.read(local))?.bytes[0], new Uint8Array(await (await handle.getFile()).arrayBuffer())[0]];
  })()`);
  assert.deepEqual(observed, [[[true, false], [true, false]], 2, 4]);
});

async function legacyDirectory(t: TestContext, populate: string) {
  const evaluate = await browserStoreFixture(t);
  await evaluate(`(async () => {
    Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined });
    const req = indexedDB.open('edwin-browser-files', 1);
    req.onupgradeneeded = () => {
      const nodes = req.result.createObjectStore('nodes', { keyPath: 'path' }), bytes = req.result.createObjectStore('bytes');
      nodes.createIndex('parent', 'parent');
      const add = (path, parent, kind) => {
        nodes.put({ path, parent, kind, id: path, mtime: 1, size: kind === 'file' ? 1 : 0 });
        if (kind === 'file') bytes.put(Uint8Array.of(42), path);
      };
      add('/browser', '', 'dir');
      ${populate}
    };
    const ready = Promise.withResolvers(); req.onsuccess = () => { req.result.close(); ready.resolve(); };
    req.onerror = () => ready.reject(req.error); await ready.promise;
    window.files = EdHost.asyncFiles;
    await files.entry('/browser');
  })()`);
  return evaluate;
}

test('IndexedDB directory pages seek in display order without cloning intervening metadata', { timeout: 10000, skip: !web }, async t => {
  const evaluate = await legacyDirectory(t, `
    for (const [name,kind] of [['z','dir'],['Beta','dir'],['beta','dir'],['.a','dir'],['.b','file'],['A','file']])
      add('/browser/' + name, '/browser', kind);
    for (let i=0; i<384; i++) add('/browser/q' + String(i).padStart(3, '0'), '/browser', 'file');
  `);
  await evaluate(`(() => {
    window.cloned = 0;
    for (const proto of [IDBIndex.prototype, IDBObjectStore.prototype]) {
      const getAll = proto.getAll;
      proto.getAll = function (...args) {
        const req = getAll.apply(this, args); req.addEventListener('success', () => cloned += req.result.length); return req;
      };
    }
    const desc = Object.getOwnPropertyDescriptor(IDBCursorWithValue.prototype, 'value');
    Object.defineProperty(IDBCursorWithValue.prototype, 'value', { ...desc, get() { cloned++; return desc.get.call(this); } });
  })()`);
  const result = await evaluate(`(async () => {
    const {page, entries, identity} = await files.list('/browser', undefined, true, {order:'dired',limit:3});
    const first = await page.read(0,3), last = await page.read(388,2), names = await page.names(4,3);
    const retained = last[1], guard = { revision: retained.revision, parentIdentity: identity };
    const found = await page.offset('q383'), before = cloned;
    const {page: picker} = await files.list('/browser', undefined, true, {order:'picker',limit:3});
    const order = await picker.names(0,4);
    await files.rename('/browser/q382','/browser/Zed');
    return {first:first.map(e=>e.name), last:last.map(e=>e.name), found, count:page.count, before, immediate:entries.length,
      names:names.map(e=>e.name), order:order.map(e=>e.name), prefix:picker.prefix,
      byte:(await files.read('/browser/q383', 10, guard)).bytes[0], stale:await page.read(0,3).then(()=>'', e=>e.message)};
  })()`);
  assert.deepEqual(result.first, ['.a', 'Beta', 'beta']);
  assert.deepEqual(result.last, ['q382', 'q383']);
  assert.deepEqual(result.names, ['.b', 'A', 'q000']);
  assert.deepEqual(result.order, ['Beta', 'beta', 'z', 'A']);
  assert.equal(result.count, 390); assert.equal(result.found, 389);
  assert.equal(result.prefix, ''); assert.equal(result.byte, 42); assert.equal(result.immediate, 0);
  assert.ok(result.before <= 5, `${result.before} child metadata records cloned for five requested rows`);
  assert.match(result.stale, /changed|stale/i);
});

test('IndexedDB pages preserve the raw cap and promote or evict only its boundary', { timeout: 30000, skip: !web }, async t => {
  const evaluate = await legacyDirectory(t, `
    add('/browser/Z', '/browser', 'dir');
    for (let i=0; i<10000; i++) add('/browser/x' + String(i).padStart(4,'0'), '/browser', 'dir');
  `);
  const result = await evaluate(`(async () => {
    const open = async () => (await files.list('/browser', undefined, true, {order:'picker',limit:1})).page;
    // A homogeneous folded prefix can require every key if computed by scanning.
    // Clipped prefix extrema must also work when the retained set is not contiguous in display order.
    let visited = 0;
    for (const method of ['openKeyCursor','openCursor','getAllKeys','getAll']) {
      const original = IDBIndex.prototype[method];
      IDBIndex.prototype[method] = function (...args) {
        const req = original.apply(this,args);
        req.addEventListener('success', () => { const r = req.result; visited += Array.isArray(r) ? r.length : r ? 1 : 0; });
        return req;
      };
    }
    const initial = await open(), before = [initial.count, initial.prefix, await initial.offset('Z'), await initial.offset('x9999')];
    await files.remove('/browser/Z');
    const next = await open(), promoted = [next.prefix, await next.offset('x9999')];
    await files.mkdir('/browser/A');
    const full = await open(), evicted = [full.prefix, await full.offset('x9999')];
    await files.rename('/browser/A','/browser/zz');
    visited = 0;
    const renamed = await open();
    const firstPageKeys = visited;
    return { boundary: [before, promoted, evicted, [renamed.prefix, await renamed.offset('x9999'), await renamed.offset('zz')]], firstPageKeys };
  })()`);
  assert.deepEqual(result.boundary, [[10000, '', 9999, -1], ['x', 9999], ['', -1], ['x', 9999, -1]]);
  assert.ok(result.firstPageKeys <= 2, `read ${result.firstPageKeys} names merely to open the capped picker`);
});

test('OPFS and device grant pages snapshot only emitted files, even for name-only seeks', { timeout: 10000, skip: !web }, async t => {
  const evaluate = await browserStoreFixture(t);
  const result = await evaluate(`(async () => {
    const root = await navigator.storage.getDirectory(), dir = await root.getDirectoryHandle('edwin-files', {create:true});
    const handles = [];
    for (const n of ['zed','Beta','beta','.dot']) handles.push(await dir.getFileHandle(n,{create:true}));
    await dir.getDirectoryHandle('Zulu',{create:true});
    const files = EdHost.asyncFiles;
    for (const h of handles) { window.showOpenFilePicker = async () => [h]; await files.pick('file'); }
    const original = FileSystemFileHandle.prototype.getFile, got = [];
    FileSystemFileHandle.prototype.getFile = function () { got.push(this.name); return original.call(this); };
    const open = async path => (await files.list(path, undefined, true, {order:'dired',limit:2})).page;
    const page = await open('/browser'), grants = await open('/device');
    const names = await page.names(0,page.count), index = await page.offset('beta',false);
    const registered = (await grants.names(0,4)).map(e=>e.name);
    const read = await page.read(index,1), device = await grants.read(3,1);
    return { names:names.map(e=>e.name), index, snapshot:read[0].snapshot.name, got, bound:
      await device[0].handle.isSameEntry(handles[0]) && device[0].name === registered[3]};
  })()`);
  assert.deepEqual(result.names, ['Zulu', '.dot', 'Beta', 'beta', 'zed']);
  assert.equal(result.index, 3); assert.equal(result.snapshot, 'beta'); assert.equal(result.bound, true);
  assert.deepEqual(result.got, ['beta', 'zed']);
});

test('OPFS counts unaddressable names against the raw directory limit', { timeout: 10000, skip: !web }, async t => {
  const evaluate = await browserStoreFixture(t);
  const result = await evaluate(`(async () => {
    const files = EdHost.asyncFiles, root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('edwin-files',{create:true}), h = await dir.getFileHandle('tail',{create:true});
    let visited = 0;
    FileSystemDirectoryHandle.prototype.entries = async function* () {
      for (let i=0; i<10000; i++) { visited++; yield ['bad\\\\' + i,h]; }
      visited++; yield ['tail',h];
    };
    const result = await files.list('/browser', undefined, true, {order:'picker',limit:3});
    return [result.page.count,result.truncated,visited];
  })()`);
  assert.deepEqual(result, [0, true, 10001]);
});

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
  await reload();
  await b.mx('project-find-file');
  await prompt('Find file');
  await text('moved.txt');
  await until(() => evaluate('document.querySelector(".cand.sel .cl")?.textContent.endsWith("/moved.txt")'), 'browser project candidate');
  await until(() => evaluate(`(() => {
    const preview = window.__edwin.frame.preview;
    return (preview?.buffer.file ?? preview?.buffer.name) === "/browser/moved.txt"
      && [...document.querySelectorAll(".text")].some(view => view._win === preview && view.textContent.includes("Reliable"));
  })()`), 'rendered preview of moved.txt');
  await tap(ok); await buffer('moved.txt');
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
  await ex('e!'); await echo(/Discard edits.*note\.txt/); await tap(yes); await echo(/note\.txt.*reloaded/);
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
for (const fallback of [false, true]) test(`note capture only creates absent Browser files (${fallback ? 'IndexedDB' : 'OPFS'})`,
  { timeout: 15000, skip: !web }, async t => {
    const { evaluate, reload } = await editor(t, fallback);
    await evaluate(`L.evalText('(set! note-capture-templates (list (list "n" "Note" "capture.md" "%?" (list))))')`);
    const file = '/browser/capture.md';
    const read = () => evaluate(`EdHost.asyncFiles.read("${file}").then(s => s === null ? null : new TextDecoder().decode(s.bytes))`);
    await evaluate(`EdHost.asyncFiles.write("${file}", new Uint8Array())`);
    const capture = () => evaluate(`Notes.createNote("Synthetic").then(n => [n.buffer.file, n.buffer.text, n.buffer.modified], e => Ed.errorText(e))`);
    assert.match(await capture(), /already exists/);
    assert.equal(await read(), '');
    await evaluate(`EdHost.asyncFiles.remove("${file}")`);
    const [path, text, dirty] = await capture();
    assert.equal(path, file);
    assert.equal(dirty, false);
    assert.match(text, /^---\nid: .+\ntitle: "Synthetic"\n/);
    assert.equal(await read(), text);
    assert.notEqual(await evaluate('Ed.E.current.file'), file, 'capture itself does not select the buffer');
    const id = /^---\nid: ([^\n]+)/.exec(text)![1];
    await reload();
    await evaluate(`L.call('brain-node-find', ['markdown-id:${id}'])`);
    assert.deepEqual(await evaluate('[Ed.E.current.file, Ed.E.current.text]'), [file, text],
      'an indexed visit reads the same browser store that accepted the capture');
  });

for (const fallback of [false, true]) test(`private checked saves keep recovery off (${fallback ? 'IndexedDB' : 'OPFS'})`,
  { timeout: 15000, skip: !web }, async t => {
    const { evaluate, echo, ex, key, mx, prompt, tap, text, until } = await editor(t, fallback, undefined, true);
    const path = '/browser/private.txt', draft = 'private draft';
    const read = (file = path) => evaluate(`EdHost.asyncFiles.read(${JSON.stringify(file)})
      .then(s => s ? new TextDecoder().decode(s.bytes) : null)`);
    const checkJournal = async () => {
      assert.equal(await evaluate('EdBrowserRecovery.offer()'), 0);
      assert.equal(await evaluate(`EdBrowserRecovery.flush().then(() => indexedDB.databases())
        .then(dbs => dbs.some(db => db.name === 'edwin-recovery'))`), false);
    };
    const writeFile = async () => {
      await mx('write-file'); await prompt('Write file:'); await text(path); await tap(ok);
    };
    const schemeError = (name: string, args: string) => evaluate(`Ed.callWithEditorIO(L.intern(${JSON.stringify(name)}), ${args})
      .then(() => null, e => Ed.errorText(e))`);
    const append = async (value: string) => {
      await key('A', 'KeyA', 65, 8, 'A'); await text(value); await key('Escape', 'Escape', 27);
    };
    await ex('enew');
    await until(() => evaluate('Ed.E.current.name.startsWith("*new*")'), 'new private draft');
    await append(draft);
    await writeFile(); await echo(/Private buffers cannot write browser files/);
    assert.equal(await read(), null);

    await evaluate('EdHost.allowPrivateBrowserWrites = true');
    await evaluate(`L.evalText('(set! note-capture-templates (list (list "n" "Note" "not-a-save.md" "%?" (list))))')`);
    assert.match(await evaluate(`Notes.createNote("Synthetic private note").then(() => "", e => Ed.errorText(e))`), /private/i);
    assert.equal(await read('/browser/not-a-save.md'), null, 'the explicit-save opt-in does not authorize capture');
    await checkJournal();
    assert.match(await schemeError('write-file', '["/browser/background.txt"]'), /Private buffers cannot write browser files/);
    assert.match(await schemeError('write-region', '[false, false, "/browser/unchecked.txt"]'), /confirm a private browser save/);
    await writeFile(); await echo(/Save to Browser files.*private\.txt/);
    await evaluate(`document.querySelector(${JSON.stringify(yes)}).click()`);
    await until(() => evaluate('Ed.E.prompt === null && Ed.E.running === 0'), 'synthetic confirmation refused');
    assert.equal(await read(), null);

    await writeFile(); await echo(/Save to Browser files.*private\.txt/);
    await evaluate('EdHost.allowPrivateBrowserWrites = false');
    await tap(yes); await echo(/Private browser save permission changed/);
    assert.equal(await read(), null);
    assert.deepEqual(await evaluate('[Ed.E.current.file, Ed.E.current.text, Ed.E.current.modified]'), [null, draft, true]);

    await evaluate('EdHost.allowPrivateBrowserWrites = true');
    await writeFile(); await echo(/Save to Browser files.*private\.txt/); await tap(yes);
    await echo(/Wrote private\.txt \[Browser files\]/);
    assert.equal(await read(), draft);
    assert.deepEqual(await evaluate('[Ed.E.current.file, Ed.E.current.modified]'), [path, false]);

    await append(' more');
    assert.match(await schemeError('save-buffer', '[]'), /Private buffers cannot write browser files/);
    assert.equal(await read(), draft);
    for (const [operation, opts, error] of [
      ['revert', 'false', /host or permission changed/], ['close', 'false', /host or permission changed/],
      ['rename', '[L.intern("file"), "/browser/moved.txt"]', /cannot rename a visited file/],
    ] as const) {
      assert.match(await schemeError('buffer-lifecycle-prepare', `[Ed.E.current, L.intern(${JSON.stringify(operation)}), ${opts}]`), error);
    }
    assert.deepEqual(await evaluate('[Ed.E.current.file, Ed.E.current.text, Ed.E.current.modified]'), [path, draft + ' more', true]);
    await tap(button('save-buffer')); await echo(/Save to Browser files.*private\.txt/);
    await evaluate(`EdHost.asyncFiles.write(${JSON.stringify(path)}, new TextEncoder().encode('other writer'))`);
    await tap(yes); await echo(/Cannot write.*changed since the lifecycle request/);
    assert.equal(await read(), 'other writer');
    assert.equal(await evaluate('Ed.E.current.modified'), true);

    await tap(button('save-buffer')); await echo(/private\.txt changed since it was read.*Overwrite it/); await tap(yes);
    await echo(/Wrote private\.txt \[Browser files\]/);
    assert.equal(await read(), draft + ' more');
    assert.deepEqual(await evaluate('EdHost.asyncFiles.list("/browser").then(list => list.entries.map(e => e.name))'), ['private.txt']);
    await append(' unsaved');
    await checkJournal();
    assert.equal(await read(), draft + ' more');
  });

test('browser crash recovery excludes Brain journal drafts and editable conflict comparisons', { timeout: 30000, skip: !web }, async t => {
  const { evaluate } = await editor(t);
  const records = await evaluate(`(async () => {
    const day = '2031-12-10', id = '9142d95c-20a8-452b-bc5a-d7292a70ed36';
    const entry = { id, kind: 'note', title: 'Private recovery fixture', body: 'Private baseline', tags: ['journal', 'prv'],
      props: { journal: { date: day, tz: 'UTC' } }, revision: 1 };
    Ed.sync.started = true;
    Ed.sync.call = async ({ cmd }) => {
      if (cmd === 'brain-journal-list') return { value: { entries: [{ id, date: day }], next_cursor: null } };
      if (cmd === 'brain-journal-whoami') return { value: { hiding: { prv: 'fixture' } } };
      if (cmd === 'brain-journal-node') return { value: entry };
      if (cmd === 'brain-note-set' || cmd === 'brain-journal-set') return {
        error: { condition: 'brain-note-conflict', report: 'Changed', currentBody: 'Private comparison contents' } };
      throw new Error('Unexpected journal fixture command');
    };
    await L.call('dailies-goto-date', [day]);
    const source = Ed.E.current;
    Ed.insertText(source, 'Private unsaved draft'); ++entry.revision; entry.body = 'Private comparison contents';
    try { await L.call('save-buffer', []); } catch { /* expected revision conflict */ }
    const comparison = Ed.windowList().find(w => w.buffer !== source && w.buffer.text === entry.body)?.buffer;
    if (!comparison) throw new Error('No journal conflict comparison to edit');
    comparison.readOnly = false; Ed.insertText(comparison, 'Private merge text');
    const other = Ed.getBufferCreate('Ordinary recovery control'); Ed.insertText(other, 'Public recovery control');
    await EdBrowserRecovery.flush();
    const db = await new Promise(resolve => { const r = indexedDB.open('edwin-recovery'); r.onsuccess = () => resolve(r.result); });
    try { return await new Promise(resolve => { const r = db.transaction('drafts').objectStore('drafts').getAll();
      r.onsuccess = () => resolve(r.result); }); }
    finally { db.close(); }
  })()`);
  assert.ok(records.some((r: { text: string }) => r.text === 'Public recovery control'));
  assert.doesNotMatch(JSON.stringify(records), /Private (baseline|recovery fixture|unsaved draft|comparison contents|merge text)/);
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

test('touch pickers visit device handles without granting unchecked saves', { timeout: 30000, skip: !web }, async t => {
  const { evaluate, until, tap, key, text, echo, ex } = await editor(t);
  // Headless Chromium cannot drive the OS picker. Supply real Chromium filesystem handles
  // at that boundary, and require the command to reach the picker with an active gesture.
  await evaluate(`(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('picked-folder', {create: true});
    const file = await dir.getFileHandle('picked.txt', {create: true});
    const writer = await file.createWritable();
    await writer.write('Original');
    await writer.close();
    window.fixture = file;
    window.showOpenFilePicker = () => {
      if (!navigator.userActivation.isActive) throw new DOMException('No activation', 'NotAllowedError');
      return Promise.resolve([file]);
    };
    window.showDirectoryPicker = ({mode}) => {
      if (!navigator.userActivation.isActive || mode !== 'readwrite') throw new DOMException('No write grant', 'NotAllowedError');
      return Promise.resolve(dir);
    };
  })()`);
  await tap(button('open-device-file'));
  await until(() => evaluate('Ed.E.current.file?.startsWith("/device/") && document.querySelector(".ml-sync").textContent === "Device"'), 'Device file buffer');
  assert.equal(await evaluate('Ed.E.current.text'), 'Original');
  await key('A', 'KeyA', 65, 8, 'A'); await text(' edit'); await key('Escape', 'Escape', 27);
  await tap(button('save-buffer'));
  await echo(/device picker cannot verify.*save/i);
  assert.equal(await evaluate('(async () => (await fixture.getFile()).text())()'), 'Original');
  assert.equal(await evaluate('Ed.E.current.modified'), true);
  await ex('saveas /browser/picked.txt'); await echo(/Wrote picked\.txt \[Browser files\]/);

  // Another writer replaced these bytes. A scripted button activation must
  // not grant overwrite; the same button pressed by the user must still work.
  await evaluate(`EdHost.asyncFiles.write('/browser/picked.txt', new TextEncoder().encode('External version'))`);
  await key('A', 'KeyA', 65, 8, 'A'); await text(' again'); await key('Escape', 'Escape', 27);
  await tap(button('save-buffer')); await echo(/Overwrite it/);
  await evaluate(`document.querySelector(${JSON.stringify(yes)}).click()`);
  await until(() => evaluate('Ed.E.prompt === null && Ed.E.running === 0'), 'overwrite command finished');
  const contents = `EdHost.asyncFiles.read('/browser/picked.txt').then(s => new TextDecoder().decode(s.bytes))`;
  assert.equal(await evaluate(contents), 'External version');
  assert.equal(await evaluate('Ed.E.current.modified'), true);
  await tap(button('save-buffer')); await echo(/Overwrite it/); await tap(yes);
  await echo(/Wrote picked\.txt \[Browser files\]/);
  assert.equal(await evaluate(contents), 'Original edit again');
  await tap(button('open-device-folder'));
  await until(() => evaluate('Ed.E.current.mode === "dired-mode" && Ed.E.current.text.includes("picked.txt")'), 'Device folder listing');
  assert.equal(await evaluate('document.querySelector(".ml-sync").textContent'), 'Device');
  await key('Enter', 'Enter', 13);
  await until(() => evaluate('Ed.E.current.file?.endsWith("/picked.txt")'), 'file opened from the granted folder');
  assert.equal(await evaluate('Ed.E.current.text'), 'Original');
});

test('attached console uses real edwind files and keeps browser files separate', { timeout: 30000, skip: !web }, async t => {
  const fixture = makeDir();
  const disk = join(fixture.dirs.notes, 'same.txt'), copy = join(fixture.dirs.notes, 'copy.txt');
  writeFileSync(disk, 'Server contents\n');
  writeFileSync(join(fixture.dirs.config, 'init.scm'), "(require 'notmuch)\n");
  const starting = startEdwind(fixture, { env: { HOME: fixture.dirs.home, NOTMUCH_CONFIG: join(fixture.root, 'notmuch-config') } });
  t.after(async () => {
    const daemon = await starting.catch(() => null);
    if (daemon) await stopEdwind(daemon);
    rmSync(fixture.root, { recursive: true, force: true });
  });
  await starting;
  const secret = 'local-test-proxy-secret-for-edwin-front';
  const cfg: FrontConfig = {
    listen: { host: '127.0.0.1', port: 0 }, publicOrigin: '', host: '', trustedProxy: '127.0.0.1',
    secret: Buffer.from(secret), webRoot: web!, editSocket: fixture.cfg.socket,
  };
  const front = await start(cfg, () => {});
  t.after(() => front.stop());
  cfg.host = `127.0.0.1:${(front.server.address() as AddressInfo).port}`;
  cfg.publicOrigin = `http://${cfg.host}`;
  const { evaluate, until, tap, key, text, prompt, echo, ex, findPath, buffer, mx } = await editor(t, false, { url: cfg.publicOrigin, secret });
  assert.equal(await evaluate(`L.evalText("(featurep 'notmuch)")`), true, 'packaged web frame replays require from shared init');
  await findPath('same.txt');
  await until(() => evaluate('Ed.E.current.shared && Ed.E.current.text === "Server contents\\n" && document.querySelector(".ml-sync").textContent === "Server"'), 'server file and store label');
  await key('A', 'KeyA', 65, 8, 'A'); await text(' edit'); await key('Escape', 'Escape', 27);
  await tap(button('save-buffer'));
  await echo(/Wrote .*same\.txt/);
  assert.equal(readFileSync(disk, 'utf8'), 'Server contents edit\n');
  assert.equal(await evaluate('Ed.E.current.modified'), false);
  await ex('w copy.txt');
  await echo(/Wrote copy\.txt \[Server\]/);
  assert.equal(readFileSync(copy, 'utf8'), 'Server contents edit\n');

  await ex('enew');
  await until(() => evaluate('!Ed.E.current.shared && !Ed.E.current.file'), 'unnamed local buffer');
  await key('i', 'KeyI', 73, 0, 'i'); await text('Browser contents'); await key('Escape', 'Escape', 27);
  await tap(button('save-buffer')); await prompt('[Server]');
  await text('/browser/same.txt'); await tap(ok);
  await echo(/Wrote same\.txt \[Browser files\]/);
  await buffer('same.txt');
  assert.equal(readFileSync(disk, 'utf8'), 'Server contents edit\n');
  assert.equal(await evaluate('Ed.E.current.text'), 'Browser contents');

  await evaluate('Object.assign(EdHost, { private: true, allowPrivateBrowserWrites: true })');
  await ex('enew');
  await until(() => evaluate('!Ed.E.current.shared && !Ed.E.current.file'), 'unnamed private browser buffer');
  await key('i', 'KeyI', 73, 0, 'i'); await text('Private draft'); await key('Escape', 'Escape', 27);
  await mx('write-file'); await prompt('[Server]'); await text('private-denied.txt'); await tap(ok);
  await echo(/Private buffers cannot write browser files/);
  assert.equal(existsSync(join(fixture.dirs.notes, 'private-denied.txt')), false);
  assert.deepEqual(await evaluate(`EdHost.asyncFiles.read('/browser/private-denied.txt')
    .then(s => [s, Ed.E.current.file, Ed.E.current.text, Ed.E.current.modified])`), [null, null, 'Private draft', true]);
});
