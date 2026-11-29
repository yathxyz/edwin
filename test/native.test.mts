// The core's seams for the desktop program (DT1): a host file system (host.files), leaving with an exit status
// (hooks.killEmacs), suspending, the input half of the display seam, and persistent tables read again.
// The Node host stands in for host-native.ts; the program itself is tested by native/tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { FILES, createHost, loadEdwin, coreSource } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';

type Globals = typeof globalThis & { L: Edwin };
const NATIVE_JS = new URL('../native/js', import.meta.url).pathname;
/* host.files, as host-native.ts shapes it (the Node host has none of its own). */
interface HostFiles {
  resolve(n: string): string; label(p: string): string; read(n: string): string | null; write(n: string, t: string): void; remove(n: string): void;
  preview(n: string): Promise<string | null>;
  list(): string[]; exists(n: string): boolean; truename(n: string): string;
}

const host = createHost({ workers: false }) as NodeHost & { files?: HostFiles };
const Ed = loadEdwin(host);
Ed.boot({ host });
await Ed.whenIdle();
const E = Ed.E, L = (globalThis as Globals).L;
const feed = async (keys: string[]) => { for (const k of keys) Ed.feedKey(k); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch)));
const ev = (src: string) => { L.resetOps(); return L.evalText(src); };
ev('(set! display-line-numbers #f)');

/* A file system in memory, rooted at /w, as host-native.ts shapes host.files. */
const disk = new Map<string, string>(), links = new Map<string, string>();   // links: a symbolic link's path -> its target's
let failWrites = false;
host.files = {
  resolve: (n: string) => (n.startsWith('/') ? n : '/w/' + n),
  label: (p: string) => (p.startsWith('/w/') ? p.slice(3) : p),
  read(n: string) { const p = this.resolve(n); return disk.has(p) ? disk.get(p)! : null; },
  async preview(n: string) { return disk.get(this.resolve(n)) ?? null; },
  write(n: string, t: string) { if (failWrites) throw new Error('Permission denied'); disk.set(this.resolve(n), t); },
  remove(n: string) { disk.delete(this.resolve(n)); },
  list: () => [...disk.keys()].filter(p => p.startsWith('/w/')).map(p => p.slice(3)),
  exists(n: string) { return disk.has(this.resolve(n)); },
  truename(n: string) { const p = this.resolve(n); return links.get(p) || p; },
};
const exits: number[] = [];
let suspended = 0;
Ed.hooks.killEmacs = (code: number) => exits.push(code);
Ed.hooks.suspendFrame = () => { suspended++; };

let size = { cols: 60, rows: 16 }, model: Edwin = null; // any: the display model is built by the core, outside this program's types
const frame = Ed.makeFrame(null, { backend: { tty: true, size: () => size, draw: (m: Edwin) => { model = m; } } });
frame.focused = true;
const fresh = async () => {
  await keys('ESC'); if (E.mini) Ed.abortMini();
  Ed.deleteOtherWindows();
  for (const b of E.buffers.slice()) if (b.file) { b.modified = false; L.call('kill-buffer', [b]); }
  exits.length = 0;
};

test('boot.ts loads the core files in host-node.cts\'s order', () => {
  const src = readFileSync(new URL('../native/js/boot.ts', import.meta.url), 'utf8');
  const m = /const FILES(?::[^=]*)? = (\[[^\]]*\])/.exec(src);
  assert.deepEqual(JSON.parse(m![1].replace(/'/g, '"')), FILES);
});

test('with host.files a file is a path: visit reads it, the buffer keeps the absolute name, save writes it', async () => {
  await fresh();
  disk.set('/w/notes.txt', 'one\ntwo\n');
  await type(':e notes.txt\n');
  const b = E.current;
  assert.equal(b.name, 'notes.txt');
  assert.equal(b.file, '/w/notes.txt');
  assert.equal(b.text, 'one\ntwo\n');
  await type('Ax');
  await keys('ESC');
  await type(':w\n');
  assert.equal(disk.get('/w/notes.txt'), 'onex\ntwo\n');
  assert.equal(E.echo, 'Wrote notes.txt');
});

test('a file under a second name (a symbolic link) is the buffer already open', async () => {
  await fresh();
  disk.set('/w/real.txt', 'r\n'); links.set('/w/alias.txt', '/w/real.txt');
  await type(':e real.txt\n');
  const b = E.current;
  await type(':e alias.txt\n');
  assert.equal(E.current, b);
  assert.equal(E.buffers.filter((x: Edwin) => x.file).length, 1);
});

test('host-native.ts: foo, ./foo and bar/../foo are one path; ~ is the home directory', () => {
  const src = coreSource('host-native', NATIVE_JS).text;
  const N = { windows: () => false, env: (k: string) => ({ HOME: '/home/u' } as Record<string, string>)[k], cwd: () => '/w', realpath: (p: string) => (p === '/w/l' ? '/w/t' : null) };
  const ctx = vm.createContext({ __n: N });
  vm.runInContext(src, ctx);
  const H = ctx.EdNativeHost;
  for (const n of ['foo', './foo', 'bar/../foo', './/foo', '/w/./foo', '../w/foo']) assert.equal(H.resolve(n), '/w/foo', n);
  assert.equal(H.resolve('~/a/../b'), '/home/u/b');
  assert.equal(H.resolve('/../x'), '/x');
  assert.equal(H.truename('./l'), '/w/t');
  assert.equal(H.truename('new.txt'), '/w/new.txt');
});

test('host-native.ts: repeated home separators do not select a root-relative module', () => {
  const loaded: string[] = [];
  const ctx = vm.createContext({ __n: {
    windows: () => false, env: (k: string) => k === 'HOME' ? '/home/u' : null, cwd: () => '/w',
    moduleSuffix: () => '.so', modulePath: (p: string) => p, moduleLoad: (p: string) => loaded.push(p),
  } });
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  assert.equal(ctx.EdNativeHost.createHost().modules.load('~//plugins/x.so'), true);
  assert.deepEqual(loaded, ['/home/u/plugins/x.so']);
});

test('host-native.ts: Windows local files keep their volume and home', () => {
  const ctx = vm.createContext({
    __n: { windows: () => true, env: (k: string) => k === 'USERPROFILE' ? 'C:\\Users\\u' : null, cwd: () => 'D:\\work' },
  });
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const H = ctx.EdNativeHost;
  assert.equal(H.resolve('.\\draft.txt'), 'D:/work/draft.txt');
  assert.equal(H.resolve('C:\\a\\..\\draft.txt'), 'C:/draft.txt');
  assert.equal(H.resolve('~\\draft.txt'), 'C:/Users/u/draft.txt');
  assert.equal(H.resolve('\\\\host\\share\\..\\draft.txt'), '//host/share/draft.txt');
});

test('host-native.ts: Windows verbatim drives reach the module loader, but UNC and devices do not', () => {
  const resolved: string[] = [];
  const ctx = vm.createContext({ __n: {
    windows: () => true, env: () => null, cwd: () => 'D:\\work', moduleSuffix: () => '.dll',
    modulePath: (p: string) => { resolved.push(p); return null; },
  } });
  vm.runInContext(coreSource('scheme').text, ctx);
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const modules = ctx.EdNativeHost.createHost().modules;
  const local = String.raw`\\?\C:\plugins\x.dll`;
  assert.equal(modules.load(local), false);
  for (const path of [String.raw`\\host\share\x.dll`, String.raw`\\?\UNC\host\share\x.dll`,
                      String.raw`\\.\C:\plugins\x.dll`, String.raw`\\?\GLOBALROOT\Device\x.dll`]) {
    assert.throws(() => modules.load(path), /Not a local module path/);
  }
  assert.deepEqual(resolved, [local]);
});

test('host-native.ts routes previews through the native response callback without visiting the file', async () => {
  const replies: ((text: string | null) => void)[] = [];
  const ctx = vm.createContext({ __n: {
    windows: () => false, env: () => null, cwd: () => '/work', now: () => 0,
    moduleSuffix: () => null,
    readFile: () => assert.fail('preview must not use the synchronous full-file read'),
    previewFile: (path: string, done: (text: string | null) => void) => {
      assert.equal(path, '/work/notes/sample.org');
      replies.push(done);
    },
  } });
  for (const name of ['prelude', 'host-native']) vm.runInContext(coreSource(name, NATIVE_JS).text, ctx);
  const files: HostFiles = ctx.EdNativeHost.createHost().files;
  const first = files.preview('./notes/sample.org');
  const second = files.preview('notes/sample.org');
  assert.equal(replies.length, 2);
  replies[1](null);
  assert.equal(await second, null);
  replies[0]('\uFEFFone\r\ntwo\n');
  assert.equal(await first, 'one\ntwo\n');
});

test('a slow frame open leaves the whole welcome deadline after hello', () => {
  let now = 0;
  const sent: string[] = [], errors: string[] = [], exits: number[] = [];
  const scm = new URL('../scm/', import.meta.url);
  const ctx = vm.createContext({
    __scm: Object.fromEntries(readdirSync(scm).map(f => [f, readFileSync(new URL(f, scm), 'utf8')])),
    __n: {
      now: () => now, args: () => [], client: () => true, windows: () => false, edwind: () => ['/test.sock', 1],
      moduleSuffix: () => null, workerCount: () => 1,
      env: () => null, cwd: () => '/', readFile: () => null, mkdirs() {}, guiSize: () => null,
      ttyOpen: () => true, ttySize: () => [80, 24], ttyWrite() {}, ttyFlush() {}, ttyClose() {},
      sockSend: (_id: number, s: string) => sent.push(JSON.parse(s).t),
      eprint: (s: string) => errors.push(s), exit: (code: number) => exits.push(code),
      load: (name: string) => load(name),
    },
  });
  function load(name: string) {
    const s = name.startsWith('native/') ? coreSource(name.slice(7), NATIVE_JS) : coreSource(name);
    vm.runInContext(s.text, ctx, { filename: s.filename });
  }
  for (const name of ['prelude', 'host-native', 'term', 'main']) load('native/' + name);
  assert.deepEqual(sent, []);
  now = 40000; ctx.__native.tick(); // the loop gets to onopen only now
  assert.deepEqual(sent, ['hello']);
  now += 29999; ctx.__native.tick();
  assert.deepEqual(exits, [], errors.join(''));
  now++; ctx.__native.tick();
  assert.deepEqual(exits, [1]);
  assert.match(errors.join(''), /no welcome in 30 s/);
});

test('require-final-newline adds the newline a saved file lacks', async () => {
  await fresh();
  ev('(set! require-final-newline #t)');
  try {
    await type(':e bare.txt\n');
    await type('ihi');
    await keys('ESC');
    await type(':w\n');
    assert.equal(disk.get('/w/bare.txt'), 'hi\n');
  } finally { ev('(set! require-final-newline #f)'); }
});

test('a write that fails is an error, and the buffer stays modified', async () => {
  await fresh();
  await type(':e locked.txt\n');
  await type('ix');
  await keys('ESC');
  failWrites = true;
  try { await type(':wq\n'); } finally { failWrites = false; }
  assert.match(E.echo, /Cannot write \/w\/locked.txt: Permission denied/);
  assert.equal(E.current.modified, true);
  assert.deepEqual(exits, [], ':wq did not quit after the failed write');
});

test(':q on the last window ends the program; changes refuse it until :q!', async () => {
  await fresh();
  disk.set('/w/q.txt', 'q\n');
  await type(':e q.txt\n');
  await type(':q\n');
  assert.deepEqual(exits, [0]);
  exits.length = 0;
  await type('x');
  await type(':q\n');
  assert.match(E.echo, /E37/);
  assert.deepEqual(exits, []);
  await type(':q!\n');
  assert.deepEqual(exits, [0]);
});

test(':q in a split closes the window only', async () => {
  await fresh();
  await type(':e q.txt\n');
  await keys('C-w s');
  assert.equal(Ed.windowList().length, 2);
  await type(':q\n');
  assert.equal(Ed.windowList().length, 1);
  assert.deepEqual(exits, []);
});

test(':cq leaves with status 1 or its argument, saving nothing', async () => {
  await fresh();
  disk.set('/w/c.txt', 'c\n');
  await type(':e c.txt\n');
  await type('dd');
  await type(':cq\n');
  await type(':cq 7\n');
  assert.deepEqual(exits, [1, 7]);
  assert.equal(disk.get('/w/c.txt'), 'c\n');
});

test(':wq and ZZ save first; :qa names another changed buffer; :wqa saves them all', async () => {
  await fresh();
  disk.set('/w/a.txt', 'a\n'); disk.set('/w/b.txt', 'b\n');
  await type(':e a.txt\n'); await type('x');
  await type(':e b.txt\n'); await type('x');
  await type(':w\n');
  await type(':qa\n');
  assert.match(E.echo, /E162: No write since last change for buffer "a.txt"/);
  assert.deepEqual(exits, []);
  await type(':wqa\n');
  assert.equal(disk.get('/w/a.txt'), '\n');
  assert.deepEqual(exits, [0]);
  exits.length = 0;
  await type('Ay'); await keys('ESC');
  await type('ZZ');
  assert.equal(disk.get('/w/b.txt'), 'y\n');
  assert.deepEqual(exits, [0]);
});

test('C-x C-c asks about each changed file, then leaves', async () => {
  await fresh();
  disk.set('/w/x.txt', 'x\n');
  await type(':e x.txt\n'); await type('x');
  await keys('C-x C-c');
  assert.match(E.prompt || '', /Save file \/w\/x.txt\?/);
  await type('y');
  assert.equal(disk.get('/w/x.txt'), '\n');
  assert.deepEqual(exits, [0]);
  exits.length = 0;
  await type('ix'); await keys('ESC');
  await keys('C-x C-c'); await type('n');
  assert.match(E.mini ? E.mini.prompt : '', /Modified buffers exist; exit anyway\?/);
  await type('no\n');
  assert.deepEqual(exits, []);
});

test('suspend-frame, can-kill-emacs? and display-graphic-p ask the host', async () => {
  await fresh();
  ev('(suspend-frame)');
  assert.equal(suspended, 1);
  assert.equal(ev('(can-kill-emacs?)'), true);
  assert.equal(ev('(display-graphic-p)'), false);
});

test('without the host hooks the commands say how to leave the page', async () => {
  await fresh();
  const k = Ed.hooks.killEmacs; Ed.hooks.killEmacs = null;
  try {
    assert.equal(ev('(can-kill-emacs?)'), false);
    await type(':cq\n');
    assert.match(E.echo, /Edwin lives in this page/);
    ev('(kill-emacs 3)');
    assert.match(E.echo, /Edwin runs inside this page/);
  } finally { Ed.hooks.killEmacs = k; }
  assert.deepEqual(exits, []);
});

test('display.input: keys, paste, focus, mouse and wheel in cell terms', async () => {
  await fresh();
  const D = Ed.display;
  disk.set('/w/m.txt', Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
  await type(':e m.txt\n');
  const b = E.current;
  Ed.render();
  D.input(frame, { type: 'mouse', action: 'down', x: 5, y: 2, button: 0 });
  D.input(frame, { type: 'mouse', action: 'up', x: 5, y: 2, button: 0 });
  await Ed.whenIdle();
  assert.equal(b.pt, Ed.lineStartB(b, 3) + 5, 'the click put point on row 2, column 5');
  D.input(frame, { type: 'mouse', action: 'wheel', x: 5, y: 2, dy: 1 });
  await Ed.whenIdle(); Ed.render();
  assert.equal(Ed.lineNoB(b, frame.sel.start), 4, 'one notch scrolled three lines');
  D.input(frame, { type: 'key', key: 'g' }); D.input(frame, { type: 'key', key: 'g' });
  await Ed.whenIdle();
  assert.equal(b.pt, 0);
  D.input(frame, { type: 'paste', text: 'pasted\n' });
  await Ed.whenIdle();
  assert.ok(b.text.startsWith('pasted\nline 1'));
  D.input(frame, { type: 'focus', focused: false });
  await Ed.whenIdle(); Ed.render();
  assert.equal(frame.focused, false);
  assert.equal(model.focused, false);
  D.input(frame, { type: 'focus', focused: true });
  size = { cols: 40, rows: 10 };
  D.input(frame, { type: 'resize' });
  await Ed.whenIdle(); Ed.render();
  assert.equal(model.cols, 40);
  assert.equal(model.rows, 10);
});

test('Ed.reloadPersistent reads the tables again, replacing what it read before', () => {
  host.storage.set('edwin:recentf', JSON.stringify(['/w/one.txt', '/w/two.txt']));
  disk.set('/w/one.txt', '1'); disk.set('/w/two.txt', '2');
  Ed.reloadPersistent();
  Ed.reloadPersistent();
  const recent = L.arr(ev('(recentf-list)'));
  assert.deepEqual(recent.slice(0, 2), ['one.txt', 'two.txt']);
});

test('save-place leaves commit messages at the top, as Vim and Emacs do', async () => {
  for (const [name, kept] of [['.git/COMMIT_EDITMSG', false], ['kept.txt', true]] as [string, boolean][]) {
    await fresh();
    disk.set('/w/' + name, 'a\nb\nc\n');
    await type(`:e ${name}\n`);
    await type('jj');
    await fresh();
    await type(`:e ${name}\n`);
    assert.equal(E.current.pt, kept ? 4 : 0, name);
  }
});

test('native font commands clamp, remember the launch size and reset only the selected frame', async () => {
  const calls: [string, string][] = [];
  const launch = { cols: 60, rows: 16, fontPx: 14, fontOverride: false };
  const ctx = vm.createContext({ Ed, L, __n: {
    guiSize: () => launch, guiDraw() {},
    guiAction: (name: string, arg: string) => { calls.push([name, arg]); },
  } });
  vm.runInContext(coreSource('gui', NATIVE_JS).text, ctx);
  const h = createHost({ workers: false });
  const s = ctx.EdGui.screen();
  s.restoreFont(h);
  const other = ctx.EdGui.screen();
  other.restoreFont(h);
  const view = Ed.makeFrame(null, { backend: s.backend });
  try {
    Ed.selectFrame(view);
    await keys('C-x C-+');
    await keys('C-x C--');
    ev('(set-font-size! 25)');
    const reopened = ctx.EdGui.screen();
    reopened.restoreFont(h);
    assert.equal(reopened.backend.fontScale.current, 25, 'restores the preferred size');
    assert.equal(other.backend.fontScale.current, 14, 'does not change another open frame');
    L.call('text-scale-increase', [999]);
    L.call('text-scale-decrease', [999]);
    await keys('C-x C-0');
    assert.deepEqual(calls, ['15', '14', '25', '25', '72', '6', '14'].map(n => ['font-size', n]));
    assert.equal(view.echo, 'Text size: 14 px');
  } finally {
    Ed.selectFrame(frame);
    Ed.deleteFrame(view);
  }
  h.page.setVar('text-size', '16px');
  const configured = ctx.EdGui.screen();
  configured.restoreFont(h);
  assert.equal(configured.backend.fontScale.current, 16);
  assert.equal(configured.backend.fontScale.baseline, 16);
  launch.fontPx = 20;
  launch.fontOverride = true;
  const forced = ctx.EdGui.screen();
  forced.restoreFont(h);
  assert.equal(forced.backend.fontScale.current, 20, 'EDWIN_FONT overrides init and saved size');
  await keys('C-x C-+');
  assert.equal(frame.echo, 'Text size is controlled by the terminal');
});

test('gui.js: window events reach display.input as the page names them; the backend draws through __n', async () => {
  /* The natives gui.ts uses (natives.rs), and what it defines. */
  interface GuiNatives {
    guiSize(): { cols: number; rows: number; theme?: string } | null;
    guiDraw(json: string): void;
    guiAction(name: string, arg?: string): void;
  }
  const G0 = globalThis as typeof globalThis & { __n?: GuiNatives; EdGui?: Edwin };
  const calls: [string, unknown][] = [];
  G0.__n = {
    guiSize: () => ({ cols: 5, rows: 1, theme: 'light' }),
    guiDraw: json => { calls.push(['draw', JSON.parse(json).cols]); },
    guiAction: (name, arg) => { calls.push([name, arg]); },
  };
  vm.runInThisContext(coreSource('gui', NATIVE_JS).text);
  const G = G0.EdGui, s = G.screen();
  assert.deepEqual(s.backend.size(), { cols: 8, rows: 3 }, 'a window is never smaller than 8x3 cells');
  assert.equal(s.backend.tty, false);
  assert.equal(s.theme(), 'light');
  s.backend.draw({ cols: 8 }); s.backend.bell(); s.backend.clipboard.write('clipboard', 'copied'); s.iconify();
  assert.deepEqual(calls, [['draw', 8], ['bell', undefined], ['clipboard', 'copied'], ['iconify', undefined]]);

  const seen: string[] = [], on = { close: () => { seen.push('close'); }, drop: (p: string) => { seen.push('drop ' + p); } };
  const D = Ed.display, input = D.input;
  D.input = (f: Edwin, e: { type: string; key?: string }) => { assert.equal(f, frame); seen.push(e.type === 'key' ? e.key! : e.type); };
  try {
    const key = (k: string, code: string, mods = {}) => G.handle(JSON.stringify({ type: 'key', key: k, code, ...mods }), frame, on);
    key('x', 'KeyX');
    key('x', 'KeyX', { ctrlKey: true });
    key('x', 'KeyX', { altKey: true });
    key('Shift', 'ShiftLeft', { shiftKey: true });
    key('Escape', 'Escape');
    key('Enter', 'Enter');
    key('@', 'KeyQ', { ctrlKey: true, altKey: true, altGraph: true });
    key('V', 'KeyV', { ctrlKey: true, shiftKey: true });
    key('Insert', 'Insert', { shiftKey: true });
    G.handle(JSON.stringify({ type: 'text', text: 'é a\n' }), frame, on);
    G.handle(JSON.stringify({ type: 'mouse', action: 'down', x: 1, y: 1, button: 0 }), frame, on);
    G.handle(JSON.stringify({ type: 'close' }), frame, on);
    G.handle(JSON.stringify({ type: 'drop', path: '/w/d.txt' }), frame, on);
    G.handle('not json', frame, on);

    const clip = s.backend.clipboard;
    const clipboard = clip.read('clipboard'), primary = clip.read('primary');
    const [a, b] = calls.slice(-2);
    assert.deepEqual([a[0], b[0]], ['clipboard-read', 'primary-read']);
    assert.notEqual(a[1], b[1]);
    const reply = (id: unknown, text: string | null) => G.handle(JSON.stringify({ type: 'clipboard', id: Number(id), text }), frame, on);
    reply(b[1], 'primary');
    reply(a[1], 'clipboard');
    assert.deepEqual(await Promise.all([clipboard, primary]), ['clipboard', 'primary']);
    assert.equal(await clip.read('clipboard'), null, 'a selection owner that never replies does not hold the input queue forever');
    const stale = calls.at(-1)![1];
    const next = clip.read('clipboard');
    reply(stale, 'late');
    reply(calls.at(-1)![1], null);
    assert.equal(await next, null, 'a late reply is not delivered to the next read');
  } finally { D.input = input; delete G0.__n; }
  assert.deepEqual(seen, ['x', 'C-x', 'M-x', 'ESC', 'RET', '@', '<cmd:system-clipboard-yank>', '<cmd:system-clipboard-yank>', 'é', 'SPC', 'a', 'RET', 'mouse', 'close', 'drop /w/d.txt']);

  // Segments past U+02FF carry display.ts's widths, so the window cannot count a character otherwise.
  const m = G.withWidths({ lines: [[{ x: 0, w: 3, text: 'abc', f: 0 }, { x: 3, w: 4, text: 'a漢\u0627\u0670', f: 0 }]] });
  assert.equal(m.lines[0][0].cw, undefined);
  assert.deepEqual(m.lines[0][1].cw, [1, 2, 1, 0]);
});

test('native GUI paste chooses the live clipboard, primary selection or explicitly named register', async () => {
  type Selection = 'clipboard' | 'primary';
  const text: Record<Selection, string | null> = { clipboard: null, primary: null };
  const reads: Selection[] = [], writes: [Selection, string][] = [];
  const clipboard = {
    read(selection: Selection) { reads.push(selection); return Promise.resolve(text[selection]); },
    write(selection: Selection, value: string) { writes.push([selection, value]); text[selection] = value; },
  };
  const copy = host.setClipboard;
  frame.backend.clipboard = clipboard;
  host.setClipboard = value => { copy.call(host, value); clipboard.write('clipboard', value); };
  const buffer = (name: string, value: string) => {
    const b = Ed.getBufferCreate(name);
    Ed.selectFrame(frame); Ed.setWindowBuffer(b); L.call('evil-normal-state', []);
    b.text = value; b.pt = 0;
    return b;
  };
  try {
    const b = buffer('*clipboard choices*', 'alpha\nbeta\n');
    await type('yyp');
    assert.equal(b.text, 'alpha\nalpha\nbeta\n', 'a matching local yank stays linewise');

    const block = buffer('*clipboard block*', 'ab\ncd\n');
    await keys('C-v j y p');
    assert.equal(block.text, 'aab\nccd\n', 'a matching local yank stays blockwise');

    Ed.setWindowBuffer(b);
    text.clipboard = 'outside\ntext';
    b.text = 'abc\n'; b.pt = 0;
    await type('p');
    assert.equal(b.text, 'aoutside\ntextbc\n', 'a different desktop value wins as literal text');

    L.call('evil-set-register', ['a', 'named']);
    b.text = 'abc'; b.pt = 0;
    const beforeNamed = reads.length;
    await type('"ap');
    assert.equal(b.text, 'anamedbc');
    assert.equal(reads.length, beforeNamed);
    b.text = 'abc\n'; b.pt = 0;
    await type('""p');
    assert.equal(reads.length, beforeNamed, 'explicit unnamed register bypasses the clipboard too');

    b.text = 'abc'; b.pt = 0;
    await type('"+p');
    assert.equal(b.text, 'aoutside\ntextbc');
    assert.equal(reads.at(-1), 'clipboard');
    text.clipboard = null;
    b.text = 'abc'; b.pt = 0;
    await type('"+p');
    assert.equal(b.text, 'abc', 'an unavailable explicit clipboard does not paste its stale register');
    await type('p');
    assert.notEqual(b.text, 'abc', 'the implicit put can fall back to its local register');

    b.text = 'xyz\n'; b.pt = 0;
    text.clipboard = 'not primary';
    await type('"*yy');
    assert.deepEqual(writes.at(-1), ['primary', 'xyz\n']);
    assert.equal(text.clipboard, 'not primary');
    await type('"*p');
    assert.equal(b.text, 'xyz\nxyz\n');
    assert.equal(reads.at(-1), 'primary');
    text.primary = null;
    await type('"*p');
    assert.equal(b.text, 'xyz\nxyz\n', 'an unavailable primary does not paste its stale register');

    b.text = 'abcd\n'; b.pt = 0;
    Ed.frameRender();
    const mouse = (action: string, x: number, button = 0) => Ed.display.input(frame, { type: 'mouse', action, x, y: 0, button });
    mouse('down', 0); mouse('drag', 2); mouse('up', 2);
    assert.deepEqual(writes.at(-1), ['primary', 'abc'], 'finished mouse drag owns only the primary selection');
    assert.equal(text.clipboard, 'not primary');
    L.call('evil-normal-state', []);
    text.primary = 'selection';
    mouse('down', 1, 1);
    await Ed.whenIdle();
    assert.equal(b.text, 'aselectionbcd\n');
    assert.equal(reads.at(-1), 'primary');

    L.call('kill-new', ['previous']);
    b.text = ''; b.pt = 0;
    await keys('C-y');
    assert.equal(b.text, '', 'owned clipboard does not replace the Evil scroll action');
    const beforeYank = writes.length;
    text.clipboard = 'desktop';
    await keys('C-y');
    assert.equal(b.text, 'desktop');
    await keys('M-y');
    assert.equal(b.text, 'previous', 'yank-pop replaces the entire external yank even after Evil clamps point');
    assert.equal(writes.length, beforeYank, 'yanking or cycling external text does not republish it');
    assert.equal(text.clipboard, 'desktop');

    b.text = ''; b.pt = 0;
    text.clipboard = 'insert yank';
    await keys('i C-y ESC');
    assert.equal(b.text, 'insert yank');

    let answer: unknown;
    L.CMD('native-clipboard-test-prompt', async () => [await Ed.readMini('Test: ')], 'TEXT', '', ([value]: unknown[]) => { answer = value; });
    text.clipboard = 'minibuffer clipboard';
    await feed(['<cmd:native-clipboard-test-prompt>', '<cmd:system-clipboard-yank>', 'RET']);
    assert.equal(answer, 'minibuffer clipboard');
  } finally {
    delete frame.backend.clipboard;
    host.setClipboard = copy;
  }
});

test('native puts preserve input order and discard replies after the destination changes', async () => {
  let requested = Promise.withResolvers<void>(), reply = Promise.withResolvers<string>();
  frame.backend.clipboard = { read() { requested.resolve(); return reply.promise; } };
  const src = Ed.getBufferCreate('*clipboard order*'), other = Ed.getBufferCreate('*clipboard other*');
  Ed.selectFrame(frame); Ed.setWindowBuffer(src); L.call('evil-normal-state', []);
  src.text = 'abc'; src.pt = 0; other.text = 'untouched';
  try {
    Ed.feedKey('p'); Ed.feedKey('a'); Ed.feedKey('!'); Ed.feedKey('ESC');
    await requested.promise;
    assert.equal(src.text, 'abc', 'later keys wait for the put command');
    reply.resolve('X');
    await Ed.whenIdle();
    assert.equal(src.text, 'aX!bc');

    requested = Promise.withResolvers<void>(); reply = Promise.withResolvers<string>();
    Ed.feedKey('p');
    await requested.promise;
    Ed.setWindowBuffer(other);
    reply.resolve('late');
    await Ed.whenIdle();
    assert.equal(src.text, 'aX!bc');
    assert.equal(other.text, 'untouched');
  } finally { delete frame.backend.clipboard; }
});
