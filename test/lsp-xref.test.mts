// Cross references (src/lsp.ts): g d, g r and the other finds against a stand-in server that is a real child
// through Ed.proc (fake-proc.mts). It answers each textDocument/* request with what the suite wrote for that method
// in its answers file (a result, an error, or nothing at all), logs every message, and keeps each document's text,
// so a request's position can be checked against the text the server holds. Then nil from nixpkgs (when
// EDWIN_LSP_REAL names it): g d from a use to its binding, g r listing both.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import type { FakeProc } from './fake-proc.mts';
import { FAKE } from './lsp-xref-server.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const proc = fakeProc();
const host = createHost({ workers: false }) as NodeHost & { proc?: FakeProc; files?: unknown };
host.proc = proc;
const Ed: Edwin = loadEdwin(host, { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
L.evalText('(set! corfu-auto #f)');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-lsp-xref-')));
/* All attempts through the fixture's file-content readers, including missing files. */
const reads: { file: string; max?: number }[] = [];
const visitLimit = 16 * 1024 * 1024;
const readSource = host.readFile;
host.readFile = p => { reads.push({ file: p }); return readSource(p); };
host.files = {
  cwd: tmp, exists: (p: string) => fs.existsSync(p), resolve: (p: string) => path.resolve(tmp, p),
  read: (p: string) => {
    reads.push({ file: p });
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  },
  readRegularDisk: (p: string, max: number) => {
    reads.push({ file: p, max });
    if (!fs.existsSync(p)) return null;
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > max) throw new Error('not a bounded regular file');
    const bytes = fs.readFileSync(p);
    return { ...EdFileCodec.decode(bytes), bytes: bytes.length };
  },
  write: (p: string, v: string, format?: EdFileFormat) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, format ? EdFileCodec.encode(v, format) : v);
  },
  remove: (p: string) => { fs.rmSync(p, { force: true }); },
  list: () => [] as string[], truename: (p: string) => { try { return fs.realpathSync(p); } catch { return p; } }, label: (p: string) => p, temp: [] as string[],
};
L.evalText(`(define-language fake-mode "Fake" :files '("\\\\.fake$"))`);
after(async () => {
  await Ed.lsp.shutdownAll();
  for (const id of proc.running()) proc.kill(id, 'KILL');
  fs.rmSync(tmp, { recursive: true, force: true });
});

const DEFAULTS = { ...Ed.lsp.timing };
beforeEach(async () => {
  await Ed.lsp.shutdownAll();
  L.evalText(`(for-each (lambda (entry) (when (markerp entry) (set-marker entry #f))) xref--history)
              (set! xref--history '())`);
  assert.equal(L.evalText('(null? xref--history)'), true, 'each test starts with empty xref history');
  Ed.deleteOtherWindows();
  for (const b of E.buffers.slice()) if (b.file || b.excerpt || b.name === '*xref*') Ed.closeServerBuffer(b);
  Object.assign(Ed.lsp.timing, DEFAULTS);
  await until(() => proc.running().length === 0, 'no child left by the test before', 5000);
});

const realTimeout = setTimeout;
host.idle = f => realTimeout(f, 0); // Fake LSP deadlines without freezing the editor's dispatch queue.
const sleep = (ms: number) => new Promise(r => realTimeout(r, ms));
const until = async <T,>(cond: () => T | false | null | undefined, what: string, ms = 8000): Promise<T> => { const end = Date.now() + ms; for (;;) { const v = cond(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for ' + what); await sleep(10); } };
/* KEYS typed, then the command loop idle again (a find that waits on its server holds it until it ends). */
const feed = (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); };
const done = async () => { await until(() => E.running === 0, 'the command to end'); await Ed.whenIdle(); };
const keys = async (s: string) => { feed(s); await done(); };
/* COMMAND by M-x. */
const mx = async (command: string) => { await keys('M-x'); for (const ch of command) Ed.feedKey(ch); await keys('RET'); };
/* P as the client shows a path out of the project: under the home directory as ~/... */
const shown = (p: string) => { const home = Ed.host.dirs ? Ed.host.dirs.home.replace(/\/$/, '') : ''; return home && p.startsWith(home + '/') ? '~' + p.slice(home.length) : p; };

const script = path.join(tmp, 'fake-server.cjs');
fs.writeFileSync(script, FAKE);
const ALL = { definitionProvider: true, referencesProvider: true, implementationProvider: {}, typeDefinitionProvider: true, declarationProvider: true };
let logs = 0;
/* A fresh log and answers file, and the stand-in declared for fake-mode with CAPS. */
function fake(caps: Record<string, unknown> = ALL) {
  const log = path.join(tmp, `log-${++logs}`), answers = path.join(tmp, `answers-${logs}.json`);
  fs.writeFileSync(log, ''); fs.writeFileSync(answers, '{}');
  const argv = [process.execPath, script, log, answers, JSON.stringify(caps)];
  L.evalText(`(define-language-server 'fake :modes '(fake-mode typescript-mode markdown-mode) :command (list ${argv.map(a => JSON.stringify(a)).join(' ')}))`);
  const lines = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => { const k = l.indexOf(' '); return { method: l.slice(0, k), rest: l.slice(k + 1) }; });
  const of = (method: string) => lines().filter(l => l.method === method).map(l => JSON.parse(l.rest));
  /* where the server was asked METHOD: the rest of the line it holds from there */
  const at = (method: string) => lines().filter(l => l.method === 'at').map(l => l.rest).filter(r => r.startsWith(method + ' ')).map(r => JSON.parse(r.slice(method.length + 1)));
  const answer = (a: Record<string, unknown>) => {
    fs.writeFileSync(answers + '.new', JSON.stringify(a));
    fs.renameSync(answers + '.new', answers);
  };
  return { lines, of, at, answer };
}
/* A project (with a .git) under NAME holding FILES (path: text) on the disk; their absolute paths. */
function project(name: string, files: Record<string, string>): Record<string, string> {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  const out: Record<string, string> = {};
  for (const [f, t] of Object.entries(files)) { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t); out[f] = p; }
  return { dir, ...out };   // dir, and each file by its name
}
type Buf = { text: string; file: string | null; mode: string; pt: number; name: string; ver: number };
/* P visited in the selected window, its server ready, in Normal state. */
async function open(p: string): Promise<Buf> {
  await keys('ESC');
  const b = L.call('find-file', [p]) as Buf;
  const s = Ed.lsp.sessionOf(b);
  assert.ok(s, E.echo);
  await Ed.lsp.ready(s);
  return b;
}
const uri = (p: string) => Ed.lsp.uri(p);
const loc = (p: string, line: number, character: number) => ({ uri: uri(p), range: { start: { line, character }, end: { line, character: character + 1 } } });
const lineCol = (b: Buf) => { const t = b.text.slice(0, b.pt), nl = t.lastIndexOf('\n'); return [t.split('\n').length - 1, b.pt - nl - 1]; };

test('initialize says what the client asks for: definitions, declarations, type definitions and implementations with links, references', async () => {
  const f = fake();
  const pr = project('caps', { 'a.fake': 'x\n' });
  await open(pr['a.fake']);
  const td = f.of('initialize')[0].capabilities.textDocument;
  assert.deepEqual(td.definition, { linkSupport: true });
  assert.deepEqual(td.declaration, { linkSupport: true });
  assert.deepEqual(td.typeDefinition, { linkSupport: true });
  assert.deepEqual(td.implementation, { linkSupport: true });
  assert.deepEqual(td.references, {});
});

test('g d: a pending edit is sent first, the position is in UTF-16 units, one place in another file is visited there; C-t and M-, come back', async () => {
  const f = fake();
  const pr = project('gd', { 'a.fake': 'use 😀 thing here\n', 'lib/b.fake': 'one\n\rtwo\n𝄞𝄞 thing = 1\n' });
  const a = await open(pr['a.fake']);
  /* eglot-mode's g d and g r leave Normal state's other g keys */
  a.pt = 5;
  await keys('g g');
  assert.equal(a.pt, 0, 'g g');
  await keys('g U U');
  assert.deepEqual([a.text], ['USE 😀 THING HERE\n'], 'g U U');
  await keys('u');
  assert.deepEqual([a.text], ['use 😀 thing here\n']);
  a.pt = a.text.indexOf('thing');
  Ed.insertText(a, 'X');   // not yet sent: the find flushes it
  a.pt = a.text.indexOf('thing');
  /* line 3 of b by LSP's count (\n, then a lone \r), after two astral characters (4 units) and a blank */
  f.answer({ 'textDocument/definition': { result: loc(pr['lib/b.fake'], 3, 5) } });
  await keys('g d');
  assert.deepEqual(f.at('textDocument/definition'), ['thing here'], 'asked at point, in the text with the edit');
  const ask = f.of('textDocument/definition')[0];
  assert.deepEqual(ask.position, { line: 0, character: 'use 😀 X'.length });
  assert.equal(ask.textDocument.uri, uri(pr['a.fake']));
  const b = E.current as Buf;
  assert.equal(b.file, pr['lib/b.fake']);
  assert.equal(b.text.slice(b.pt), 'thing = 1\n', E.echo);
  assert.equal(Ed.windowList().length, 1, 'visited in the selected window');
  await keys('C-o'); assert.equal(E.current, a); assert.equal(a.text.slice(a.pt), 'thing here\n');
  await keys('C-i'); assert.equal(E.current, b); assert.equal(b.text.slice(b.pt), 'thing = 1\n');
  await keys('C-t');
  assert.equal(E.current, a);
  assert.equal(a.text.slice(a.pt), 'thing here\n');
  /* again, and back with M-, from Emacs state */
  await keys('g d');
  assert.equal(E.current, b);
  await keys('C-z M-,');   // Emacs state in b; a is still in Normal state
  assert.equal(E.current, a);
  assert.equal(a.text.slice(a.pt), 'thing here\n');
  await keys('C-t');
  assert.match(E.echo, /At the start of the xref history/);
});

test('one place in the same buffer: C-o comes back; a LocationLink lands at its selection and an incomplete link is refused', async () => {
  const f = fake();
  const pr = project('link', { 'a.fake': 'def foo\n\nfoo()\n' });
  const a = await open(pr['a.fake']);
  a.pt = a.text.lastIndexOf('foo');
  const p = pr['a.fake'];
  f.answer({ 'textDocument/definition': { result: [{ targetUri: uri(p), targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } }, targetSelectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } } }] } });
  await keys('g d');
  assert.equal(E.current, a);
  assert.deepEqual(lineCol(a), [0, 4]);
  await keys('C-o');
  assert.deepEqual(lineCol(a), [2, 0]);
  f.answer({ 'textDocument/definition': { result: [{ targetUri: uri(p), targetRange: { start: { line: 0, character: 1 }, end: { line: 0, character: 7 } } }] } });
  await keys('g d');
  assert.equal(E.current, a); assert.deepEqual(lineCol(a), [2, 0]);
  assert.equal(E.echo, 'No definitions found');
});

test('location pages validate complete LSP ranges before admitting ordinary or body destinations', async () => {
  const f = fake(), p = project('wire-ranges', { 'a.fake': 'xyz\n', 'note.md': noteText });
  const a = await open(p['a.fake']), window = E.sel, target = uri(p['a.fake']);
  function invalid(u: string) {
    const sel = range(0, 2, 0, 3);
    return [
      { uri: u, range: { start: sel.start } },
      { uri: u, range: range(1, 0, 0, 2) },
      { uri: u, range: range(0, 0, 0, 2 ** 31) },
      { uri: u, range: range(2 ** 31, 0, 2 ** 31, 0) },
      { targetUri: u, targetSelectionRange: sel },
      { targetUri: u, targetRange: sel },
      { targetUri: u, targetRange: range(0, 0, 0, 2), targetSelectionRange: sel },
      { targetUri: u, targetRange: sel, targetSelectionRange: null },
    ];
  }
  f.answer({ [DEFINITION]: { result: invalid(target) } });
  await keys('g d');
  assert.equal(E.current, a); assert.equal(E.sel, window); assert.equal(a.pt, 0);
  assert.equal(Ed.windowList().length, 1);
  assert.equal(E.echo, 'No definitions found');
  // Well-formed ordinary positions retain their clamping policy, including the largest uinteger.
  f.answer({ [DEFINITION]: { result: { uri: target, range: range(0, 2 ** 31 - 1, 0, 2 ** 31 - 1) } } });
  await keys('C-z M-.'); // Observe the gap itself, without Normal state's cursor adjustment.
  assert.equal(E.current, a); assert.equal(a.pt, 3);
  const note = visitNote(p['note.md']), pt = note.pt;
  const req = await askBody(f, 'M-.', DEFINITION);
  f.answer({ [DEFINITION]: { result: invalid(req.textDocument.uri) } });
  await done();
  assert.equal(E.current, note); assert.equal(E.sel, window); assert.equal(note.pt, pt);
  assert.equal(Ed.windowList().length, 1);
  assert.match(E.echo, /No verified definitions in a live code body/);
});

test('cold location pages bound source indexing, unserved preview work and unrelated open-file lookups', async t => {
  const source = 'source\n'.repeat(16000), local = 'local\r'.repeat(25000);
  const f = fake(), p = project('cold-work', { 'a.fake': source, 'local.txt': local, 'unrelated.txt': 'other\n' });
  const localBuffer = L.call('find-file', [p['local.txt']]);
  const unrelated = L.call('find-file', [p['unrelated.txt']]);
  const a = await open(p['a.fake']);
  assert.equal(Ed.lsp.sessionOf(localBuffer), null);
  f.answer({ [REFERENCES]: { result: Array.from({ length: 17 }, (_, i) => loc(p['local.txt'], 12000 + i, 0)) } });
  const doc = L.call('document-ref', [a, 1]);
  const read = (tag: string, arg: unknown) =>
    Ed.callWithEditorIO(L.get('language-request'), [doc, L.intern(tag), arg], 'background');
  const charCodeAt = String.prototype.charCodeAt, rope = localBuffer.rope, chunks = rope.ch;
  const file = Object.getOwnPropertyDescriptor(unrelated, 'file')!;
  const cost = { unrelated: 0, sentUnits: 0, localUnits: 0 }, inspected = new Set<string>();
  const localChar = rope.charCodeAt;
  t.mock.method(rope, 'charCodeAt', (offset: number) => { cost.localUnits++; return localChar.call(rope, offset); });
  let first, next;
  try {
    Object.defineProperty(unrelated, 'file', { configurable: true, get() { cost.unrelated++; return file.value; } });
    rope.ch = new Proxy(chunks, { get(target, key, self) {
      if (typeof key === 'string' && /^\d+$/.test(key)) inspected.add(key);
      return Reflect.get(target, key, self);
    } });
    String.prototype.charCodeAt = function(offset: number) {
      if (this.length === source.length) cost.sentUnits++;
      return charCodeAt.call(this, offset);
    };
    first = await read('references', []);
    next = await read('next', first[2]);
  } finally {
    String.prototype.charCodeAt = charCodeAt;
    rope.ch = chunks;
    Object.defineProperty(unrelated, 'file', file);
  }
  assert.deepEqual([first[1].length, next[1].length], [16, 1]);
  assert.ok(inspected.size < chunks.length / 2, 'nearby previews did not read every destination chunk');
  assert.ok(cost.unrelated === 0 && cost.sentUnits < 4096 && cost.localUnits < 4096,
    `work for 17 wire entries: ${JSON.stringify(cost)}`);
  assert.equal(E.current, a); assert.equal(a.pt, 0);
});

test('mixed line endings stay indexed across edits to a chunk-boundary CRLF', async () => {
  const text = 'x'.repeat(2047) + '\r\n😀right\rthird\n' + 'y'.repeat(4096);
  const f = fake(), p = project('wire-endings', { 'a.fake': text });
  const a = await open(p['a.fake']);
  const check = async (line: number) => {
    a.pt = a.text.indexOf('right');
    f.answer({ [REFERENCES]: { result: loc(p['a.fake'], line + 1, 0) } });
    const doc = L.call('document-ref', [a]);
    const page = await Ed.callWithEditorIO(L.get('language-request'), [doc, L.intern('references'), []], 'background');
    assert.deepEqual(f.of(REFERENCES).at(-1).position, { line, character: 2 });
    assert.equal(f.at(REFERENCES).at(-1), 'right');
    assert.equal(page[1][0][5], 'third');
    assert.equal(L.evalText('(line-number-at-pos)'), 2, 'editor line numbering continues to count LF only');
  };
  await check(1);
  const join = a.text.indexOf('\n');
  Ed.applyOps(a, [[join, 0, '!']]); // the CR and LF now end separate LSP lines
  await check(2);
  Ed.applyOps(a, [[join, 1, '']]);
  await check(1);
});

test('g r lists the references by file in *xref*, the declaration asked for; RET visits a row in the other window, o shows one, M-g n steps, M-, comes back', async () => {
  const f = fake();
  const pr = project('refs', { 'src/a.fake': 'let n = 1\nn + n\n', 'z.fake': '\n\n\n\n\n\n\n\n\nn\n', 'src/b.fake': '\r\n  call(n)   \r\n' });
  const outside = path.join(tmp, 'elsewhere.fake');
  fs.writeFileSync(outside, 'n\n');
  const a = await open(pr['src/a.fake']);
  a.pt = a.text.indexOf('n');
  reads.length = 0;
  /* in the server's order of files, each file's rows by line; one twice (left out), one in no file */
  f.answer({ 'textDocument/references': { result: [
    loc(pr['src/a.fake'], 1, 4), loc(pr['z.fake'], 9, 0), loc(pr['src/a.fake'], 0, 4), loc(pr['src/b.fake'], 1, 7),
    loc(pr['src/a.fake'], 1, 0), loc(pr['src/a.fake'], 1, 4), loc(outside, 0, 0), { uri: 'jdt://x/y', range: { start: { line: 0, character: 0 } } },
    { uri: 42 }, null, { uri: uri(pr['z.fake']), range: { start: { line: -1, character: 0 } } },
  ] } });
  await keys('g r');
  assert.deepEqual(f.of('textDocument/references')[0].context, { includeDeclaration: true });
  const x = E.current;
  assert.equal(x.name, '*xref*');
  assert.equal(x.mode, 'xref-mode');
  assert.equal(x.readOnly, true);
  assert.equal(x.text, [
    'src/a.fake', '  1: let n = 1', '  2: n + n', '  2: n + n',
    'z.fake', '  10: ',
    'src/b.fake', '  2: ',
    shown(outside) + ' [outside project]', '  1: ', ''].join('\n'));
  assert.equal(E.echo, '6 references');
  assert.equal(Ed.windowList().length, 2);
  assert.deepEqual(reads, [], 'rendering server locations reads no files');
  /* point on the first row; j to the third (a.fake line 2, character 4) */
  assert.equal(x.text.slice(x.pt).split('\n')[0], '  1: let n = 1');
  await keys('j j RET');
  assert.equal(E.current, a);
  assert.deepEqual(lineCol(a), [1, 4]);
  assert.equal(Ed.windowList().length, 2, '*xref* stays shown');
  /* o in *xref*: z.fake shown in the other window, *xref* still selected */
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === x));
  await keys('j j o');
  assert.equal(E.current, x);
  const z = Ed.windowList().map((w: { buffer: Buf }) => w.buffer).find((b: Buf) => b.file === pr['z.fake']);
  assert.ok(z, 'z.fake is shown');
  assert.deepEqual(lineCol(z), [9, 0]);
  /* a heading is no row */
  await keys('k RET');
  assert.equal(E.current, x);
  assert.match(E.echo, /No reference here/);
  /* the error list: M-g n goes to the first */
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer !== x));
  await keys('M-g n');
  assert.equal((E.current as Buf).file, pr['src/a.fake']);
  assert.deepEqual(lineCol(E.current), [0, 4]);
  await keys('M-g n M-g p');
  assert.deepEqual(lineCol(E.current), [0, 4], 'M-g p back to the first');
  /* RET in Emacs state too (xref-mode-map) */
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === x));
  await keys('C-z');
  x.pt = 0;
  await keys('C-n C-n RET');
  assert.equal((E.current as Buf).file, pr['src/a.fake']);
  assert.deepEqual(lineCol(E.current), [1, 0]);
  /* back to where g r was typed */
  a.pt = 0;
  await keys('C-t');
  assert.equal(E.current, a);
  assert.deepEqual(lineCol(a), [0, 4]);
});

test('one reference is listed; selecting either an over-limit file or a directory in a definition list is refused without navigating', async () => {
  const f = fake();
  const pr = project('one', { 'a.fake': 'n\n', 'big.data': '' }), big = pr['big.data'], dir = path.join(pr.dir, 'dir');
  fs.truncateSync(big, visitLimit + 1);
  fs.mkdirSync(dir);
  const a = await open(pr['a.fake']);
  reads.length = 0;
  f.answer({ 'textDocument/references': { result: [loc(pr['a.fake'], 0, 0)] }, 'textDocument/definition': { result: [loc(big, 0, 3), loc(dir, 2, 0)] } });
  await keys('g r');
  assert.equal(E.current.name, '*xref*');
  assert.equal(E.current.text, 'a.fake\n  1: n\n');
  assert.equal(E.echo, '1 references');
  Ed.deleteOtherWindows(); Ed.setWindowBuffer(a);
  await keys('g d');
  const list = E.current, window = E.sel, listing = list.text, version = list.ver, history = L.get('xref--history');
  assert.equal(listing, 'big.data\n  1: \ndir\n  3: \n');
  assert.equal(E.echo, '2 definitions');
  assert.deepEqual(reads, [], 'neither listing reads any file content');
  for (const [file, row] of [[big, '  1:'], [dir, '  3:']]) {
    list.pt = listing.indexOf(row);
    const point = list.pt, windows = Ed.windowList(), shown = windows.map((w: { buffer: Buf }) => w.buffer);
    reads.length = 0;
    await keys('RET');
    assert.deepEqual(reads, [{ file, max: visitLimit }], 'the chosen row gets exactly one bounded read attempt');
    assert.match(E.echo, /not a bounded regular file/);
    assert.ok(E.current === list && E.sel === window, 'a refusal stays on the chosen row');
    const now = Ed.windowList();
    assert.equal(now.length, windows.length);
    assert.ok(windows.every((w: { buffer: Buf }, i: number) => w === now[i] && w.buffer === shown[i]));
    assert.deepEqual([list.text, list.ver, list.pt, a.pt], [listing, version, point, 0]);
    assert.equal(L.get('xref--history'), history);
    assert.ok(!E.buffers.some((b: Buf) => b.file === file));
  }
});

test('definition navigation preserves the encoding of a bounded file visit', async t => {
  const f = fake();
  const pr = project('encoded-target', { 'a.fake': 'source\n', 'b.fake': '' });
  const target = pr['b.fake'], format = EdFileCodec.withCoding(undefined, 'utf-16le');
  fs.writeFileSync(target, EdFileCodec.encode('target é\n', format));
  const old = host.files, { writeChecked, diskState, boundedVisit } = checkedLocalFiles(tmp, EdFileCodec);
  host.files = { ...old as object, writeChecked, diskState,
    readRegularDisk: (name: string, limit: number) => boundedVisit(name, limit, true) };
  t.after(() => { host.files = old; });
  await open(pr['a.fake']);
  f.answer({ 'textDocument/definition': { result: loc(target, 0, 7) } });
  await keys('g d');
  const b = E.current;
  assert.equal(b.file, target);
  assert.equal(b.pt, 7);
  assert.equal(b.text, 'target é\n');
  Ed.replaceText(b, 7, 8, 'à');
  await L.call('save-buffer', []);
  assert.deepEqual(fs.readFileSync(target), Buffer.from(EdFileCodec.encode('target à\n', format)));
});

test('a visited source using xref-mode is not a report destination', async t => {
  const f = fake(), p = project('report-source-mode', { 'a.fake': 'my notes\n' });
  const source = await open(p['a.fake']);
  const { name, modes, argv, settings } = Ed.lsp.serverFor(source);
  Ed.lsp.define(name, [...modes, 'xref-mode'], argv, settings);
  t.after(() => Ed.lsp.define(name, modes, argv, settings));
  L.call('xref-mode', []);
  Ed.restrictBuffer(source, 0, 3);
  const revision = source.ver;
  f.answer({ 'textDocument/references': { result: [loc(p['a.fake'], 0, 0)] } });
  await keys('<cmd:xref-find-references>');
  assert.deepEqual([source.text, source.ver], ['my notes\n', revision], 'the source contents are untouched');
  assert.equal(E.current !== source && E.current.name === '*xref*', true, E.echo);
  Ed.selectWindow(Ed.windowList().find((w: { buffer: Buf }) => w.buffer === source));
  assert.equal(L.evalText('(point-max)'), 4, 'rendering does not widen the source');
});

test('xref renders into its own live report despite a name collision and cleared locals; a repurposed buffer is left alone', async t => {
  const f = fake(), p = project('report-owner', { 'a.fake': 'source\n' });
  const source = await open(p['a.fake']);
  f.answer({ 'textDocument/references': { result: [loc(p['a.fake'], 0, 0)] } });
  await keys('g r');
  const report = E.current;
  assert.equal(report.mode, 'xref-mode', E.echo);
  L.call('rename-buffer', ['*renamed xref report*']);
  L.call('kill-all-local-variables', []);
  const user = L.call('get-buffer-create', ['*xref*']);
  t.after(() => { for (const b of [report, user]) L.call('kill-buffer', [b]); });
  Ed.setWindowBuffer(user, E.sel);
  user.text = 'my reference notes\n';
  L.call('xref-mode', []);
  const rev = user.ver;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: Buf }) => w.buffer === source));
  await keys('g r');
  assert.equal(E.current === report, true, 'reuse the owned report, not a buffer chosen by its public attributes');
  assert.equal(report.mode, 'xref-mode');
  assert.deepEqual([user.ver, user.text], [rev, 'my reference notes\n']);
  L.call('fundamental-mode', []);
  const original = report.text, revision = report.ver;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: Buf }) => w.buffer === source));
  await keys('g r');
  const replacement = E.current;
  assert.equal(replacement !== report && replacement !== user, true, 'the old report now belongs to the user');
  t.after(() => L.call('kill-buffer', [replacement]));
  assert.equal(replacement.mode, 'xref-mode');
  assert.deepEqual([report.text, report.ver, report.mode], [original, revision, 'fundamental-mode']);
  assert.deepEqual([user.ver, user.text], [rev, 'my reference notes\n']);
});

test('xref renders the decoded location, independent of how another Scheme consumer labels its facts', async () => {
  const f = fake(), p = project('report-display', { 'a.fake': 'original preview\n' });
  const source = await open(p['a.fake']);
  f.answer({ 'textDocument/references': { result: [loc(p['a.fake'], 0, 0)] } });
  const doc = L.call('document-ref', [source]);
  const page = await Ed.callWithEditorIO(L.get('language-request'), [doc, L.intern('references'), []], 'background');
  const row = page[1][0];
  assert.deepEqual([row[3], row[5]], ['a.fake', 'original preview']);
  row[3] = 'my annotated label'; row[5] = 'my annotated preview';
  L.call('xref--draw', [page]);
  assert.equal(E.current.text, 'a.fake\n  1: original preview\n');
  assert.equal(source.text, 'original preview\n');
});

test('xref refuses the choice on an edited report and preserves that buffer when publishing again', async t => {
  const f = fake(), p = project('report-revision', { 'a.fake': 'before\n', 'b.fake': 'target\n' });
  const source = await open(p['a.fake']);
  f.answer({ 'textDocument/references': { result: [loc(p['b.fake'], 0, 0)] } });
  await keys('g r');
  const report = E.current, window = E.sel, pt = report.pt;
  assert.equal(report.mode, 'xref-mode', E.echo);
  // An ordinary note replacing the heading leaves point on the same numbered line.
  Ed.applyOps(report, [[0, 1, 'B']]);
  const text = report.text, revision = report.ver;
  reads.length = 0;
  await keys('RET');
  assert.deepEqual(reads, [], 'a choice on an edited display performs no file read');
  assert.equal(E.current === report && E.sel === window, true);
  assert.deepEqual([report.text, report.ver, report.pt], [text, revision, pt]);
  assert.ok(!E.buffers.some((b: Buf) => b.file === p['b.fake']));
  Ed.selectWindow(Ed.windowList().find((w: { buffer: Buf }) => w.buffer === source));
  await keys('g r');
  const replacement = E.current;
  assert.equal(replacement !== report, true);
  t.after(() => L.call('kill-buffer', [replacement]));
  assert.equal(replacement.mode, 'xref-mode');
  assert.deepEqual([report.text, report.ver], [text, revision]);
});

for (const changed of ['canonical identity', 'project boundary'] as const) {
  test(`xref refuses the selected row when its displayed ${changed} changes`, async t => {
    const f = fake(), p = project('report-' + changed, { 'a.fake': 'source\n', 'lib/b.fake': 'target\n' });
    await open(p['a.fake']);
    const target = p['lib/b.fake'];
    f.answer({ 'textDocument/references': { result: [loc(target, 0, 0)] } });
    await keys('g r');
    const report = E.current, window = E.sel, pt = report.pt;
    assert.match(report.text, /^lib\/b\.fake\n/);
    // Change only the host's metadata view, without touching any target on disk.
    const files = host.files as { truename(p: string): string; exists(p: string): boolean };
    if (changed === 'canonical identity') {
      const original = files.truename;
      t.mock.method(files, 'truename', (q: string) => q === target ? p['a.fake'] : original(q));
    } else {
      const original = files.exists;
      t.mock.method(files, 'exists', (q: string) => q === path.join(path.dirname(target), '.git') || original(q));
    }
    reads.length = 0;
    await keys('RET');
    assert.deepEqual(reads, [], 'refresh and choose again before reading a different destination');
    assert.equal(E.current === report && E.sel === window, true);
    assert.equal(report.pt, pt);
    assert.ok(!E.buffers.some((b: Buf) => b.file === target));
    await keys('M-g n');
    assert.deepEqual(reads, []);
    assert.equal(E.current === report, true);
    t.mock.restoreAll();
    await keys('M-g n');
    assert.equal(E.current.file, target, 'a refusal did not consume the next-error entry');
  });
}

test('B4: a single external definition requires selecting its row and never auto-attaches LSP', async () => {
  const f = fake();
  const a = project('from', { 'a.fake': 'source\n' });
  const b = project('elsewhere', { 'b.fake': 'outside\n' });
  await open(a['a.fake']);
  const launches = proc.calls.length;
  reads.length = 0;
  f.answer({ 'textDocument/definition': { result: loc(b['b.fake'], 0, 2) } });
  await keys('g d');
  assert.equal(E.current.name, '*xref*');
  assert.match(E.current.text, /\[outside project\]/);
  assert.equal(reads.length, 0);
  assert.ok(!E.buffers.some((x: Buf) => x.file === b['b.fake']));
  await keys('M-g n');
  assert.equal(reads.length, 0, 'generic stepping does not visit external results');
  await keys('RET');
  assert.equal(E.current.file, b['b.fake']);
  assert.equal(E.current.pt, 2);
  const [visit, ...afterVisit] = reads;
  assert.deepEqual(visit, { file: b['b.fake'], max: visitLimit });
  assert.ok(afterVisit.every(r => r.max !== undefined && path.basename(r.file) === '.editorconfig'),
    'only bounded EditorConfig lookups from the successful visit hook may follow');
  assert.equal(Ed.lsp.sessionOf(E.current), null);
  assert.equal(proc.calls.length, launches);
  L.call('lsp--ensure', []);
  assert.equal(Ed.lsp.sessionOf(E.current), null, 'a later automatic hook cannot attach it either');
  assert.ok(f.of('textDocument/didOpen').every((x: { textDocument: { uri: string } }) => x.textDocument.uri !== uri(b['b.fake'])));
});

test('B4: next-error rechecks a listed path if its destination changes', async () => {
  const f = fake();
  const a = project('from-list', { 'a.fake': 'source\n', 'b.fake': 'before\n' });
  const b = project('other-list', { 'b.fake': 'outside\n' });
  await open(a['a.fake']);
  reads.length = 0;
  f.answer({ 'textDocument/references': { result: [loc(a['b.fake'], 0, 0)] } });
  await keys('g r');
  assert.match(E.current.text, /^b\.fake\n/);
  fs.renameSync(a['b.fake'], a['b.fake'] + '.previous');
  fs.symlinkSync(b['b.fake'], a['b.fake']);
  await keys('M-g n');
  assert.match(E.echo, /choose this external target/);
  assert.deepEqual(reads, []);
  assert.ok(!E.buffers.some((x: Buf) => x.file === a['b.fake'] || x.file === b['b.fake']));
});

test('nothing found, places in no file, an error answer, no capability and no server each say so and move nothing', async () => {
  const f = fake({ definitionProvider: true, referencesProvider: true });
  const pr = project('none', { 'a.fake': 'abc\n' });
  const a = await open(pr['a.fake']);
  a.pt = 1;
  const window = E.sel, revision = a.ver;
  f.answer({ 'textDocument/definition': { result: null } });
  await keys('g d');
  assert.equal(E.echo, 'No definitions found');
  f.answer({ 'textDocument/definition': { result: [] } });
  await keys('g d');
  assert.equal(E.echo, 'No definitions found');
  f.answer({ 'textDocument/definition': { result: { uri: 'untitled:x', range: { start: { line: 0, character: 0 } } } } });
  await keys('g d');
  assert.equal(E.echo, 'No definitions in a file: the server names 1 elsewhere');
  f.answer({ 'textDocument/definition': { result: { uri: 'file:///%E0%A4%A', range: { start: { line: 0, character: 0 } } } } });
  await keys('g d');
  assert.equal(E.echo, 'No definitions in a file: the server names 1 elsewhere', 'a malformed escape');
  f.answer({ 'textDocument/definition': { error: { code: -32603, message: 'boom' } } });
  await keys('g d');
  assert.match(E.echo, /textDocument\/definition: boom/);
  f.answer({ 'textDocument/definition': { result: loc(path.join(pr.dir, 'gone.fake'), 0, 0) } });
  await keys('g d');
  assert.match(E.echo, /gone\.fake: no such file/);
  await mx('eglot-find-implementation');
  assert.equal(E.echo, 'fake gives no implementations');
  assert.equal(f.of('textDocument/implementation').length, 0, 'not asked');
  assert.equal(E.current, a); assert.equal(a.pt, 1);
  assert.equal(E.sel, window); assert.deepEqual([a.text, a.ver], ['abc\n', revision]);
  assert.equal(Ed.windowList().length, 1);
  await keys('C-t');
  assert.match(E.echo, /At the start of the xref history/, 'nothing was recorded');
  /* no server: g d is not bound, M-. says so */
  const t = L.call('find-file', [path.join(pr.dir, 'plain.txt')]);
  assert.equal(L.truthy(Ed.localValue(t, 'eglot-enabled')), false);
  await keys('C-z M-.');
  assert.match(E.echo, /No language server for this buffer/);
  await keys('C-z');
});

test('implementation, type definition and declaration ask their methods; a position inside a surrogate pair is its start', async () => {
  const f = fake();
  const pr = project('friends', { 'a.fake': 'a\nb\nc\n𝄞d\n' });
  const a = await open(pr['a.fake']);
  const p = pr['a.fake'];
  f.answer({ 'textDocument/implementation': { result: [loc(p, 1, 0)] }, 'textDocument/typeDefinition': { result: loc(p, 2, 0) }, 'textDocument/declaration': { result: [loc(p, 3, 1)] } });
  await mx('eglot-find-implementation');
  assert.deepEqual(lineCol(a), [1, 0]);
  await mx('eglot-find-typeDefinition');
  assert.deepEqual(lineCol(a), [2, 0]);
  await mx('eglot-find-declaration');
  assert.deepEqual(lineCol(a), [3, 0], 'a character between the halves of a pair: the start of the pair');
  await keys('C-t C-t');
  assert.deepEqual(lineCol(a), [1, 0]);
});

test('a server that does not answer: C-g quits and cancels the request; past timing.request it says so; the frame takes keys again', async t => {
  const f = fake();
  const pr = project('hang', { 'a.fake': 'abc\n' });
  const a = await open(pr['a.fake']);
  const conn = Ed.lsp.sessionOf(a).conn, window = E.sel, revision = a.ver;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expire = async () => {
    t.mock.timers.tick(199);
    await new Promise<void>(r => setImmediate(r));
    assert.ok(E.running > 0, 'the command is still waiting before its deadline');
    t.mock.timers.tick(1);
    await until(() => E.running === 0, 'the command timed out');
  };
  f.answer({ 'textDocument/definition': 'hang' });
  Ed.feedKey('g'); Ed.feedKey('d');
  await until(() => f.of('textDocument/definition').length === 1, 'the request');
  assert.ok(E.running > 0, 'the command waits');
  Ed.feedKey('C-g');
  await until(() => E.running === 0, 'the command over');
  assert.equal(E.echo, 'Quit');
  await until(() => f.lines().some(l => l.method === '$/cancelRequest'), 'the cancel sent');
  assert.equal(conn.pending(), 0, 'quitting removed the request, without waiting for its deadline');
  assert.equal(E.current, a); assert.equal(E.sel, window); assert.equal(a.pt, 0); assert.equal(a.ver, revision);
  assert.equal(Ed.windowList().length, 1);
  await keys('C-t'); assert.match(E.echo, /start of the xref history/);
  Ed.lsp.timing.request = 200;
  Ed.feedKey('g'); Ed.feedKey('d');
  await until(() => f.of('textDocument/definition').length === 2, 'the request waiting for its deadline');
  await expire();
  assert.match(E.echo, /textDocument\/definition/);
  await until(() => f.lines().filter(l => l.method === '$/cancelRequest').length === 2, 'the timed-out request cancelled');
  await keys('l');
  assert.equal(a.pt, 1, 'keys work again');
  /* a server that never answers initialize: waited for at most timing.request */
  L.evalText(`(define-language-server 'slow :modes '(fake-mode) :command (list ${JSON.stringify(process.execPath)} "-e" "setInterval(() => {}, 1000)"))`);
  const b = L.call('find-file', [path.join(project('hang2', { 'b.fake': 'x\n' }).dir, 'b.fake')]);
  const slow = Ed.lsp.sessionOf(b);
  assert.equal(slow.state, 'starting');
  Ed.feedKey('g'); Ed.feedKey('d');
  await until(() => slow.waiters.size > 0, 'the definition waiting for initialize');
  await expire();
  assert.match(E.echo, /^slow in .*hang2: not ready after 0\.2 s$/);
  assert.equal(E.current, b);
});

test('cancelling first use in sixteen cold fences returns their slots, not the shared session or another attachment', async t => {
  const f = fake(), bodies = Array.from({ length: 19 }, (_, i) => `cell${i};`);
  const text = bodies.map(body => '```typescript\n' + body + '\n```\n').join('');
  const p = project('cold-fence-leases', { 'note.md': text });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.answer({ initialize: 'hold' });
  const note = L.call('find-file', [p['note.md']]), s = Ed.lsp.sessionOf(note), revision = note.ver;
  const independent = Ed.lsp.ready(s).then(() => true, () => false);
  await until(() => f.of('initialize').length === 1, 'held initialize');
  Ed.lsp.timing.request = 200;
  const prepare = async (i: number) => {
    note.pt = text.indexOf(bodies[i]);
    feed('M-.');
    await new Promise<void>(r => setImmediate(r));
    await until(() => s.waiters.size === 2 || E.running === 0, 'fence readiness waiter');
    assert.equal(s.waiters.size, 2, E.echo);
  };
  for (let i = 0; i < 16; i++) {
    await prepare(i);
    await keys('C-g');
    assert.equal(E.echo, 'Quit');
  }
  await prepare(16);
  t.mock.timers.tick(Ed.lsp.timing.request);
  await done();
  assert.match(E.echo, /not ready/);
  // Someone explicitly adopts a new attachment while its original prepare is waiting.
  await prepare(17);
  L.call('eglot-mode', [1]);
  await keys('C-g');
  // This one belonged to a caller before the prepare began.
  note.pt = text.indexOf(bodies[18]);
  L.call('eglot-mode', [1]);
  await prepare(18);
  await keys('C-g');
  assert.equal(s.waiters.size, 1);
  s.conn.notify('test/releaseInitialize');
  assert.equal(await independent, true);
  t.mock.timers.reset();
  await until(() => f.of('textDocument/didOpen').length >= 3, 'ordinary file and retained fences opened');
  assert.deepEqual(f.of('textDocument/didOpen').map(m => m.textDocument.text), [text, bodies[17], bodies[18]]);
  assert.deepEqual(f.of('textDocument/definition'), []);
  assert.equal(Ed.lsp.sessionOf(note), s);
  assert.deepEqual([E.current === note, note.ver, note.text, note.pt], [true, revision, text, text.indexOf(bodies[18])]);
});

test('read capabilities accept true and options, never strings, arrays or numbers', async () => {
  const f = fake({ definitionProvider: 'false', referencesProvider: [], declarationProvider: 1,
    implementationProvider: { workDoneProgress: true }, typeDefinitionProvider: true });
  const p = project('provider-shape', { 'a.fake': 'origin\n' }), a = await open(p['a.fake']);
  const doc = L.call('document-ref', [a]), before = a.ver;
  const request = L.evalText('(lambda (doc kind) (language-request doc kind #()))');
  for (const [kind, accepted] of [['definition', false], ['references', false], ['declaration', false],
    ['implementation', true], ['typeDefinition', true]] as const) {
    const tag = L.intern(kind);
    if (!accepted) {
      await assert.rejects(Ed.callWithEditorIO(request, [doc, tag], 'background'), /gives no/);
      assert.deepEqual(f.of(`textDocument/${kind}`), []);
    } else {
      const page = await Ed.callWithEditorIO(request, [doc, tag], 'background');
      assert.equal(page[0], tag);
      assert.equal(f.of(`textDocument/${kind}`).length, 1);
    }
    assert.equal(L.call('language-capable?', [doc, tag]), accepted);
  }
  assert.deepEqual([E.current === a, a.ver, a.pt, Ed.windowList().length], [true, before, 0, 1]);
});

test('disk-backed read documents accept only the clean verified local incarnation, through the reply', async t => {
  const files = host.files;
  const watching = L.get('global-auto-revert-enabled');
  L.set('global-auto-revert-enabled', false); // The test, not the polling timer, drives external changes.
  let probes = 0;
  host.files = { ...files as object, stamp: (file: string) => {
    probes++;
    const st = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
    return st?.isFile() ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : null;
  } };
  t.after(() => { host.files = files; L.set('global-auto-revert-enabled', watching); });
  const f = fake({ ...ALL, textDocumentSync: { openClose: false, change: 0 } });
  const text = 'origin\nsecond\n', p = project('disk-reads', { 'a.fake': text, 'note.md': noteText }), file = p['a.fake'];
  const a = await open(file), s = Ed.lsp.sessionOf(a), window = E.sel;
  const ref = () => L.call('document-ref', [a]);
  const before = probes, acquired = ref();
  assert.equal(probes, before, 'pinning is an indexed lookup, not a disk probe');
  assert.equal(L.call('document-live?', [acquired]), true);
  await keys('x u');
  assert.deepEqual([a.text, L.call('buffer-modified-p', [a])], [text, false]);
  assert.equal(L.call('document-live?', [ref()]), true, 'undo to the accepted disk text allows a new read');
  const revision = a.ver;
  f.answer({ [DEFINITION]: { result: loc(file, 1, 0) } });
  await keys('g d');
  assert.equal(a.pt, 7, E.echo);
  assert.deepEqual(f.of(DEFINITION)[0].textDocument, { uri: uri(file) });
  await keys('C-t'); assert.equal(a.pt, 0);
  const request = L.evalText("(lambda (doc) (language-request doc 'definition #()))");
  const pending = async () => {
    f.answer({ [DEFINITION]: 'defer' });
    const n = f.of(DEFINITION).length, doc = ref(), result = Ed.callWithEditorIO(request, [doc], 'background');
    await until(() => f.of(DEFINITION).length > n, 'disk-backed read pending');
    return { doc, result };
  };
  const first = await pending();
  L.call('eglot-mode', [0]); L.call('eglot-mode', [1]);
  assert.equal(Ed.lsp.sessionOf(a), s);
  f.answer({ [DEFINITION]: { result: loc(file, 1, 0) } });
  assert.equal(await first.result, false, 'a new local attachment cannot supply a reply to the old pin');
  const second = await pending();
  fs.writeFileSync(file, 'changed externally\n');
  f.answer({ [DEFINITION]: { result: loc(file, 1, 0) } });
  assert.equal(await second.result, false);
  assert.equal(L.call('document-live?', [second.doc]), false);
  assert.equal(await Ed.callWithEditorIO(request, [ref()], 'background'), false, 'a new pin does not authorize stale disk text');
  assert.deepEqual([E.current === a, E.sel === window, a.ver, a.text, a.pt], [true, true, revision, text, 0]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed externally\n');
  const { readWithRevision, diskState } = checkedLocalFiles(tmp, EdFileCodec);
  Object.assign(host.files as object, { readWithRevision, diskState });
  const note = await open(p['note.md']);
  Ed.applyOps(note, [[0, 0, '!']]);
  await keys('M-.');
  assert.equal(f.of(DEFINITION).length, 3, 'dirty text is never sent as a disk position');
  L.call('set-buffer-modified-p', [false]);
  assert.throws(() => L.call('document-ref', [note]), /disk|synchroniz/i);
  const reverting = Ed.runCommand(L.intern('revert-buffer'));
  await until(() => E.prompt?.includes('Discard edits'), 'discarding the unsaved disk-only source');
  Ed.feedKey('y', true); await reverting;
  note.pt = note.text.indexOf('use');
  await keys('M-.');
  assert.equal(f.of(DEFINITION).length, 3, 'a fence with no file on disk cannot use a disk-only server');
  assert.deepEqual(f.of('textDocument/didOpen'), []);
  assert.deepEqual(f.of('textDocument/didClose'), []);
  assert.deepEqual(f.of('textDocument/didChange'), []);
  host.files = files; // This host can still read text, but cannot verify the visited file's stamp.
  note.pt = 0;
  assert.throws(() => L.call('document-ref', [note]), /disk|synchroniz/i);
});

test('startup releases each command waiter after C-g or timeout without affecting independent readiness', async t => {
  const f = fake();
  const pr = project('bounded-startup', { 'a.fake': 'origin\nnext\n' });
  f.answer({ initialize: 'hold', 'textDocument/definition': { result: loc(pr['a.fake'], 1, 0) } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const b = L.call('find-file', [pr['a.fake']]);
  const s = Ed.lsp.sessionOf(b);
  await until(() => f.of('initialize').length === 1, 'initialize reached the server');
  assert.equal(s.state, 'starting');
  Ed.lsp.timing.request = 200;
  const consumers = Promise.all([Ed.lsp.ready(s), Ed.lsp.ready(s)]);
  const pending = () => s.waiters.size;
  const start = async () => {
    const before = pending();
    feed('g d');
    await until(() => pending() > before, 'definition waiting for initialize');
  };
  const afterQuit: number[] = [], afterTimeout: number[] = [];
  for (let i = 0; i < 12; i++) {
    await start();
    await keys('C-g');
    assert.equal(E.echo, 'Quit');
    afterQuit.push(pending());
    await start();
    t.mock.timers.tick(Ed.lsp.timing.request);
    await done();
    assert.match(E.echo, /not ready after 0\.2 s$/);
    afterTimeout.push(pending());
  }
  assert.equal(f.of('textDocument/definition').length, 0, 'only initialization was sent');
  await start();
  s.conn.notify('test/releaseInitialize');
  await consumers;
  await done();
  t.mock.timers.reset();
  assert.equal(pending(), 0, 'both independent consumers and the waiting command settled on initialize');
  assert.equal(f.of('textDocument/definition').length, 1, 'only the surviving command was sent');
  assert.deepEqual(lineCol(b), [1, 0]);
  assert.deepEqual({ afterQuit, afterTimeout }, { afterQuit: Array(12).fill(2), afterTimeout: Array(12).fill(2) },
    'only the two independent waiters survive throughout startup');
});

async function referencePages(name: string) {
  const f = fake(), p = project(name, { 'a.fake': 'row\n'.repeat(48) }), b = await open(p['a.fake']);
  f.answer({ 'textDocument/references': { result: Array.from({ length: 48 }, (_, i) => loc(p['a.fake'], i, 0)) } });
  const doc = L.call('document-ref', [b]);
  const read = (tag: string, args: unknown) =>
    Ed.callWithEditorIO(L.get('language-request'), [doc, L.intern(tag), args]);
  return { b, doc, read };
}

test('a permanently stale continuation returns false once and releases its stream', async t => {
  const { b, doc, read } = await referencePages('dead-stream');
  const leases = t.mock.method(doc.pin, 'retainPages');
  const [, , cursor] = await read('references', []);
  const held = leases.mock.calls[0].result;
  assert.ok(held().pull);
  Ed.applyOps(b, [[0, 0, 'changed']]);
  assert.equal(held(), undefined, 'an abandoned cursor no longer owns its decoder, even before next');
  assert.equal(await read('next', cursor), false);
  await assert.rejects(() => read('next', cursor), /Invalid language page cursor|already used/);
});

test('a failed page decode retires the stream rather than silently skipping unpublished rows', async t => {
  const { read } = await referencePages('failed-stream');
  const [, , cursor] = await read('references', []);
  const files = Ed.host.files!;
  const error = t.mock.method(files, 'truename', () => { throw new Error('test: file lookup unavailable'); });
  await assert.rejects(() => read('next', cursor), /file lookup unavailable/);
  error.mock.restore();
  await assert.rejects(() => read('next', cursor), /Invalid language page cursor|already used/);
});

test('several pages with no file locations refuse without changing layout or either history', async () => {
  const f = fake(), p = project('empty-pages', { 'a.fake': 'a\nbinding\n' }), a = await open(p['a.fake']);
  const w = E.sel, jumps = w.jumps.length, history = L.get('xref--history');
  L.evalText(`(next-error-set-list! '(("unchanged" 1)) "before-empty")`);
  const errors = L.call('next-error--state', []);
  const foreign = { uri: 'untitled:elsewhere', range: loc(p['a.fake'], 0, 0).range };
  f.answer({ 'textDocument/definition': { result: Array(33).fill(foreign) } });
  await keys('g d');
  assert.match(E.echo, /No definitions in a file: the server names 33 elsewhere/);
  assert.equal(E.current, a); assert.equal(E.sel, w); assert.equal(Ed.windowList().length, 1);
  assert.equal(w.jumps.length, jumps); assert.equal(L.get('xref--history'), history);
  assert.equal(L.call('next-error--state', []), errors);
  f.answer({ 'textDocument/definition': { result: [...Array(32).fill(foreign), loc(p['a.fake'], 1, 0)] } });
  await keys('g d');
  assert.equal(E.current, a); assert.equal(a.pt, 2, E.echo);
  await keys('C-t'); assert.equal(a.pt, 0, 'the first usable page recorded its origin');
});

test('next page edited between decoding and presentation does not publish', async t => {
  const { b } = await referencePages('publish-stale');
  const pin = Ed.lsp.documentAt;
  t.mock.method(Ed.lsp, 'documentAt', (buf: unknown, pt: number) => {
    const doc = pin(buf, pt), bind = doc.bind; let bound = 0;
    doc.bind = (...args: unknown[]) => {
      bind.apply(doc, args);
      if (++bound === 2) Ed.applyOps(b, [[0, 0, '!']]);
    };
    return doc;
  });
  await keys('g r');
  const list = E.current, text = list.text, pt = list.pt, ver = list.ver, errors = L.call('next-error--state', []);
  await keys('<cmd:xref-next-page>');
  assert.equal(b.text[0], '!'); assert.equal(list.text, text); assert.equal(list.ver, ver);
  assert.equal(list.pt, pt); assert.equal(L.call('next-error--state', []), errors);
  await keys('<cmd:xref-next-page>'); assert.match(E.echo, /No more reference pages/);
});

test('origin commits once per page; closing its unchanged document revokes an uncommitted origin', async () => {
  const { b, read } = await referencePages('once-origin');
  const first = await read('references', []), second = await read('references', []);
  const once = L.call('%xref-origin', [first]), stale = L.call('%xref-origin', [second]);
  assert.ok(once()); const jumps = E.sel.jumps.length;
  assert.equal(once(), false);
  assert.equal(L.call('%xref-origin', [first]), false, 'the same page cannot mint a fresh commit');
  L.call('eglot-mode', [0]);
  assert.equal(E.current, b); assert.equal(stale(), false); assert.equal(E.sel.jumps.length, jumps);
});

test('invalid history destinations and narrowed reference destinations leave windows and point unchanged', async () => {
  const f = fake(), p = project('atomic-go', { 'a.fake': 'a\n', 'b.fake': 'before\nafter\n' });
  const b = await open(p['b.fake']), a = await open(p['a.fake']), w = E.sel;
  L.set('test-xref-other', b);
  L.evalText(`(xref--push! (lambda () (cons test-xref-other 'not-a-position)))`);
  const hist = L.get('xref--history'), jumps = w.jumps.length;
  await keys('C-t'); assert.equal(E.current, a); assert.equal(w.buffer, a); assert.equal(a.pt, 0);
  assert.equal(L.get('xref--history'), hist);
  Ed.restrictBuffer(b, 7, b.text.length);
  f.answer({ 'textDocument/definition': { result: loc(p['b.fake'], 0, 0) } });
  await keys('g d');
  assert.equal(E.current, a); assert.equal(w.buffer, a); assert.equal(a.pt, 0);
  assert.equal(E.sel, w); assert.equal(Ed.windowList().length, 1);
  assert.equal(L.get('xref--history'), hist); assert.equal(w.jumps.length, jumps);
});

test('xref-go-back skips the place of a killed buffer', async () => {
  const f = fake();
  const pr = project('killed', { 'a.fake': 'a\n', 'b.fake': 'b\n', 'c.fake': 'c\n' });
  const a = await open(pr['a.fake']);
  f.answer({ 'textDocument/definition': { result: loc(pr['b.fake'], 0, 0) } });
  await keys('g d');
  const b = E.current;
  f.answer({ 'textDocument/definition': { result: loc(pr['c.fake'], 0, 0) } });
  await keys('g d');
  assert.equal((E.current as Buf).file, pr['c.fake']);
  L.call('kill-buffer', [b]);
  await keys('C-t');
  assert.equal(E.current, a);
});

const DEFINITION = 'textDocument/definition', REFERENCES = 'textDocument/references';
const noteText = 'prose\r\n  ```typescript\r\n  😀def\r\n  use\r\n  ```\r\nafter\r\n';
const range = (line: number, character: number, endLine: number, endCharacter: number) => ({
  start: { line, character }, end: { line: endLine, character: endCharacter },
});
const visitNote = (p: string) => {
  const b = L.call('find-file', [p]);
  L.call('evil-normal-state', []);
  b.pt = b.text.indexOf('use');
  return b;
};
interface BodyRequest { textDocument: { uri: string }; position: { line: number; character: number } }
async function askBody(f: ReturnType<typeof fake>, key: string, method: string) {
  const n = f.of(method).length;
  f.answer({ [method]: 'defer' });
  feed(key);
  await new Promise<void>(r => setImmediate(r));
  const got = await until<BodyRequest | string>(() => f.of(method)[n] || (E.running === 0 && E.echo), `${method} from the code body`);
  assert.ok(typeof got !== 'string', E.echo);
  return got;
}

test('a late inline definition is dropped after the owner is edited, even when the unchanged body relocates', async () => {
  const f = fake();
  const pr = project('body-definition', { 'note.md': noteText });
  const note = visitNote(pr['note.md']);
  reads.length = 0;
  const req = await askBody(f, 'M-.', DEFINITION), u = req.textDocument.uri, p = fileURLToPath(u);
  assert.deepEqual(req.position, { line: 1, character: 0 });
  assert.equal(f.of('textDocument/didOpen').find(msg => msg.textDocument.uri === u)?.textDocument.text, '😀def\r\nuse');
  assert.equal(path.dirname(p), pr.dir);
  assert.ok(!fs.existsSync(p));
  Ed.applyOps(note, [[0, 0, 'new prose\r\n']]);
  note.pt = note.text.indexOf('use');
  f.answer({ [DEFINITION]: { result: [{
    targetUri: u, targetSelectionRange: range(0, 2, 0, 5), targetRange: range(0, 0, 1, 3),
  }] } });
  await done();
  assert.equal(E.current, note);
  assert.equal(note.pt, note.text.indexOf('use'), E.echo);
  assert.equal(Ed.windowList().length, 1);
  assert.ok(!f.of('textDocument/didChange').some(msg => msg.textDocument.uri === u));
  assert.deepEqual(reads, []);
  await keys('C-t');
  assert.match(E.echo, /start of the xref history/);
  assert.equal(E.current, note);
  assert.equal(note.pt, note.text.indexOf('use'), E.echo);
});

test('body definitions accept equivalent localhost file URIs', async () => {
  const f = fake();
  const pr = project('body-localhost', { 'note.md': noteText });
  const note = visitNote(pr['note.md']);
  const req = await askBody(f, 'M-.', DEFINITION);
  const alias = req.textDocument.uri.replace('file://', 'file://LOCALHOST').replace(/\.ts$/, '.%74s');
  f.answer({ [DEFINITION]: { result: { uri: alias, range: range(0, 2, 0, 5) } } });
  await done();
  assert.equal(E.current, note);
  assert.equal(note.pt, note.text.indexOf('def'), E.echo);
});

test('an allocated body basename is an ordinary file name in another directory', async () => {
  const f = fake();
  const pr = project('body-same-basename', { 'note.md': noteText });
  const note = visitNote(pr['note.md']);
  const req = await askBody(f, 'M-.', DEFINITION);
  const dir = path.join(pr.dir, 'other');
  fs.mkdirSync(dir);
  const target = path.join(dir, path.basename(fileURLToPath(req.textDocument.uri)));
  fs.writeFileSync(target, 'ordinary file\n');
  f.answer({ [DEFINITION]: { result: loc(target, 0, 2) } });
  await done();
  assert.notEqual(E.current, note, E.echo);
  assert.equal(E.current.file, target);
  assert.equal(E.current.pt, 2);
  assert.ok(Ed.lsp.sessionOf(E.current), 'the visited file can use its own language server');
});

test('explicit body references validate every UTF-16 range and keep RET, next-error and back in the fileless view', async () => {
  const f = fake();
  const pr = project('body-references', { 'note.md': noteText });
  const note = visitNote(pr['note.md']);
  await keys('<cmd:markdown-edit-code-body>');
  const view = E.current;
  assert.notEqual(view, note);
  assert.equal(view.file, null);
  L.call('evil-normal-state', []);
  view.pt = view.text.indexOf('use') + 1;
  const req = await askBody(f, 'M-?', REFERENCES), u = req.textDocument.uri;
  assert.deepEqual(req.position, { line: 1, character: 1 });
  const valid = { uri: u, range: range(0, 2, 0, 5) };
  f.answer({ [REFERENCES]: { result: [
    { uri: u, range: range(0, 1, 0, 2) }, // split the astral character at the start
    { uri: u, range: range(0, 0, 0, 1) }, // split it at the end
    { uri: u, range: range(0, 2, 0, 6) }, // crosses the CRLF, and shares the valid start
    { uri: u, range: range(1, 0, 2, 0) }, // past body EOF
    { uri: u, range: range(1, 0, 0, 5) }, // backwards
    { targetUri: u, targetSelectionRange: valid.range, targetRange: range(0, 0, 9, 0) },
    valid, { uri: u, range: range(1, 0, 1, 3) },
  ] } });
  await done();
  const xr = E.current, listWindow = E.sel;
  assert.equal(xr.name, '*xref*');
  assert.match(xr.text, /\[code body\]\n  1: 😀def\n  2: use\n$/);
  assert.match(E.echo, /2 references .*skipped 6/);
  await keys('j RET');
  assert.equal(E.current, view);
  assert.equal(view.pt, view.text.indexOf('use'));
  await keys('M-g n');
  assert.equal(E.current, view);
  assert.equal(view.pt, view.text.indexOf('def'));
  await keys('C-t');
  assert.equal(view.pt, view.text.indexOf('use') + 1);
  Ed.selectWindow(listWindow);
  xr.pt = xr.text.indexOf('  1:');
  /* The target starts in the accessible view but its endpoint no longer is. */
  Ed.restrictBuffer(view, 0, view.text.indexOf('def') + 1);
  await keys('RET');
  assert.equal(E.current, xr);
  assert.match(E.echo, /code body location is no longer available/);
});

test('an in-flight body definition drops the reply after focus leaves and returns to a window showing the same note', async () => {
  const f = fake();
  const pr = project('body-window', { 'note.md': noteText, 'target.fake': 'elsewhere\n' });
  const note = visitNote(pr['note.md']), here = E.sel;
  const other = Ed.splitWindow(here, 'below');
  await askBody(f, 'M-.', DEFINITION);
  Ed.selectWindow(other);
  Ed.selectWindow(here);
  f.answer({ [DEFINITION]: { result: loc(pr['target.fake'], 0, 0) } });
  await done();
  assert.equal(E.current, note);
  assert.equal(note.pt, note.text.indexOf('use'));
  assert.ok(!E.buffers.some((b: Buf) => b.file === pr['target.fake']));
  await keys('C-t');
  assert.match(E.echo, /start of the xref history/);
});

test('live other occurrences, stale xref rows, and tombstoned URIs never fall back to a real file visit', async () => {
  const f = fake({ ...ALL, workspaceSymbolProvider: true });
  const pr = project('body-tombstone', { 'note.md': noteText + noteText, 'code.fake': 'real\n' });
  const note = visitNote(pr['note.md']);
  const first = await askBody(f, 'M-.', DEFINITION), u = first.textDocument.uri, p = fileURLToPath(u);
  f.answer({});
  await done();
  note.pt = note.text.lastIndexOf('use');
  f.answer({ [DEFINITION]: { result: loc(p, 0, 2) } });
  await keys('M-.');
  assert.equal(E.current, note);
  assert.equal(note.pt, note.text.lastIndexOf('use'));
  assert.match(E.echo, /No verified definitions/);
  assert.notEqual(f.of(DEFINITION)[1].textDocument.uri, u);

  note.pt = note.text.indexOf('use');
  f.answer({ [REFERENCES]: { result: [loc(p, 0, 2)] } });
  await keys('M-?');
  const xr = E.current;
  assert.equal(xr.name, '*xref*');
  Ed.applyOps(note, [[note.text.indexOf('def'), 1, 'D']]);
  await keys('RET');
  assert.equal(E.current, xr);
  assert.match(E.echo, /code body location is no longer available/);
  /* Retire the occurrence; even if someone else puts a real file at the address, it stays reserved. */
  Ed.applyOps(note, [[note.text.indexOf('```typescript'), 3, '']]);
  await until(() => f.of('textDocument/didClose').some(msg => msg.textDocument.uri === u), 'the virtual document to close');
  fs.writeFileSync(p, 'this is not the former code body\n');
  reads.length = 0;
  await keys('M-g n');
  assert.equal(E.current, xr);
  assert.match(E.echo, /code body location is no longer available/);
  assert.deepEqual(reads, []);
  const real = L.call('find-file', [pr['code.fake']]) as Buf;
  reads.length = 0; // the test itself just opened code.fake
  const localhost = { ...loc(p, 0, 0), uri: u.replace('file://', 'file://localhost') };
  f.answer({ [DEFINITION]: { result: localhost }, 'workspace/symbol': { result: [
    { name: 'wrong', kind: 12, location: loc(p, 0, 0) },
    { name: 'right', kind: 12, location: loc(real.file!, 0, 0) },
  ] } });
  await keys('M-.');
  assert.equal(E.current, real);
  assert.match(E.echo, /No verified definitions/);
  Ed.lsp.timing.symbols = 0;
  feed('<cmd:consult-eglot-symbols>');
  await until(() => E.mini?.prompt?.startsWith('Workspace symbol:'), 'workspace symbol picker');
  feed('r');
  await until(() => Ed.miniCandidates(true).includes('right'), 'the workspace answer');
  assert.deepEqual(Ed.miniCandidates(true), ['right']);
  await keys('RET');
  assert.equal(E.current, real);
  const alias = path.join(pr.dir, 'alias.fake');
  fs.symlinkSync(p, alias);
  f.answer({ [REFERENCES]: { result: [loc(alias, 0, 0)] } });
  await keys('M-?');
  assert.equal(E.current.name, '*xref*');
  await keys('RET');
  assert.match(E.echo, /virtual code body URI is not a file/);
  assert.ok(!E.buffers.some((b: Buf) => b.file === p || b.file === alias));
  assert.deepEqual(reads, []);
});

for (const change of ['edit and undo', 'close', 'close and reopen'] as const) {
  test(`a pending definition cannot navigate after ${change} of its ordinary document`, async () => {
    const f = fake(), p = project('ordinary-' + change, { 'a.fake': 'origin\nnext\n', 'keep.fake': 'sibling\n' });
    await open(p['keep.fake']); // same session stays live even when a.fake is detached
    const a = await open(p['a.fake']), session = Ed.lsp.sessionOf(a), window = E.sel;
    a.pt = 1;
    f.answer({ [DEFINITION]: 'defer' });
    feed('g d');
    await until(() => f.of(DEFINITION).length === 1, 'definition pending at the server');
    if (change === 'edit and undo') {
      Ed.applyOps(a, [[a.text.length, 0, '!']]);
      Ed.applyOps(a, [[a.text.length - 1, 1, '']]);
    } else {
      L.call('eglot-mode', [0]);
      await until(() => f.of('textDocument/didClose').some(m => m.textDocument.uri === uri(p['a.fake'])), 'original document closed');
      if (change === 'close and reopen') {
        L.call('eglot-mode', [1]);
        assert.equal(Ed.lsp.sessionOf(a), session);
        await until(() => f.of('textDocument/didOpen').filter(m => m.textDocument.uri === uri(p['a.fake'])).length === 2, 'same URI reopened');
      }
    }
    const revision = a.ver;
    f.answer({ [DEFINITION]: { result: loc(p['a.fake'], 1, 2) } });
    await done();
    assert.equal(E.current, a); assert.equal(E.sel, window); assert.equal(Ed.windowList().length, 1);
    assert.deepEqual([a.text, a.ver, a.pt], ['origin\nnext\n', revision, 1]);
    await keys('C-t'); assert.match(E.echo, /start of the xref history/);
  });
}

test('release and reopen an identical fence: ignore its pending reply and address a new request to the new URI', async () => {
  const f = fake(), p = project('body-incarnation', { 'note.md': noteText, 'target.fake': 'not reached\n' });
  const note = visitNote(p['note.md']), window = E.sel, revision = note.ver;
  const first = await askBody(f, 'M-.', DEFINITION), old = first.textDocument.uri, session = Ed.lsp.sessionOf(note);
  L.call('eglot-mode', [0]);
  L.call('eglot-mode', [1]);
  const reopened = await until(() => f.of('textDocument/didOpen').find(m =>
    m.textDocument.uri !== old && m.textDocument.text === '😀def\r\nuse'), 'new fence document opened');
  assert.equal(Ed.lsp.sessionOf(note), session);
  assert.ok(f.of('textDocument/didClose').some(m => m.textDocument.uri === old));
  // An ordinary target makes even a bug that rejects tombstoned destination URIs observable here.
  f.answer({ [DEFINITION]: { result: loc(p['target.fake'], 0, 0) } });
  await done();
  assert.equal(E.current, note); assert.equal(E.sel, window); assert.equal(Ed.windowList().length, 1);
  assert.deepEqual([note.ver, note.pt], [revision, note.text.indexOf('use')]);
  assert.ok(!E.buffers.some((b: Buf) => b.file === p['target.fake']));
  await keys('C-t'); assert.match(E.echo, /start of the xref history/);
  const { textDocument: { uri: fresh } } = await askBody(f, 'M-.', DEFINITION);
  assert.equal(fresh, reopened.textDocument.uri);
  f.answer({ [DEFINITION]: { result: { uri: fresh, range: range(0, 2, 0, 5) } } });
  await done(); assert.equal(E.current, note); assert.equal(note.pt, note.text.indexOf('def'), E.echo);
});

test('document-ref validates whole accessible one-based gaps and pins the supplied marker, not current point', async () => {
  const f = fake(), p = project('document-gaps', { 'other.fake': 'foreign\n', 'a.fake': 'ab😀\r\nend' });
  await open(p['other.fake']);
  const foreign = L.evalText('(copy-marker 2)'), a = await open(p['a.fake']), window = E.sel, before = a.ver;
  const ref = (...args: unknown[]) => L.call('document-ref', args);
  for (const pos of [0, a.text.length + 2, 1.5, 4, 6, foreign, L.evalText('(make-marker)')])
    assert.throws(() => ref(a, pos));
  assert.throws(() => ref()); assert.throws(() => ref(a, 1, 1));
  assert.throws(() => ref('a.fake', 1));
  Ed.restrictBuffer(a, 2, 6);
  assert.throws(() => ref(a, 2)); assert.throws(() => ref(a, 8));
  Ed.restrictBuffer(a); a.pt = 0;
  L.evalText(`(define xref-test-doc (document-ref (current-buffer) (copy-marker 8)))
              (define xref-test-page #f)
              (define-command (xref-test-marker-request) (interactive)
                (set! xref-test-page (language-request xref-test-doc 'references #())))
              (set-command-cooperative! 'xref-test-marker-request)`);
  a.pt = 1;
  assert.equal(L.evalText('(document-live? xref-test-doc)'), true);
  assert.equal(L.evalText('(document-at-point? xref-test-doc)'), false);
  f.answer({ [REFERENCES]: { result: [loc(p['a.fake'], 0, 0)] } });
  await keys('<cmd:xref-test-marker-request>');
  assert.deepEqual(f.at(REFERENCES), ['nd'], E.echo);
  assert.equal(L.evalText(`(and (eq? 'references (vector-ref xref-test-page 0))
                               (= 1 (vector-length (vector-ref xref-test-page 1)))
                               (not (vector-ref xref-test-page 2)))`), true);
  assert.equal(E.current, a); assert.equal(E.sel, window); assert.equal(Ed.windowList().length, 1);
  assert.deepEqual([a.pt, a.ver, a.text], [1, before, 'ab😀\r\nend']);
  // Interactive navigation, unlike the explicit read, still owns the original caret.
  f.answer({ [DEFINITION]: 'defer' });
  feed('g d');
  await until(() => f.of(DEFINITION).length === 1, 'interactive definition requested');
  a.pt = 6;
  f.answer({ [DEFINITION]: { result: loc(p['other.fake'], 0, 0) } });
  await done();
  assert.deepEqual([E.current === a, E.sel === window, Ed.windowList().length, a.pt, a.ver], [true, true, 1, 6, before]);
  await keys('C-t'); assert.match(E.echo, /start of the xref history/);
});

test('cancelling an owned language read cancels its RPC without taking the foreground quit or editing its document', async () => {
  const f = fake(), p = project('owned-read', { 'owned.fake': 'before\n' });
  const b = await open(p['owned.fake']), point = b.pt, version = b.ver;
  f.answer({ [REFERENCES]: 'hang', [DEFINITION]: 'hang' });
  L.evalText(`(define owned-task (%language-task))
              (define owned-doc (document-ref (current-buffer)))
              (define (owned-read) (language-request owned-doc 'references (vector owned-task)))`);
  const answer = Ed.callWithEditorIO(L.get('owned-read'), [], 'background');
  await until(() => f.of(REFERENCES).length === 1, 'owned read sent');
  feed('g d');
  await until(() => f.of(DEFINITION).length === 1, 'foreground read sent');
  Ed.feedKey('C-g', true);
  await done();
  await until(() => f.of('$/cancelRequest').length === 1, 'foreground RPC cancelled');
  L.evalText('(%language-cancel! owned-task)');
  assert.equal(await answer, false);
  await until(() => f.of('$/cancelRequest').length === 2, 'owned RPC cancelled');
  const [foreground, background] = f.of('$/cancelRequest');
  assert.ok(foreground.id > background.id, 'C-g belonged to the later foreground call, not the idle read');
  assert.equal(E.current, b);
  assert.deepEqual([b.ver, b.pt, b.text], [version, point, 'before\n']);
  assert.equal(await Ed.callWithEditorIO(L.get('owned-read'), [], 'background'), false);
  assert.equal(f.of(REFERENCES).length, 1, 'a retired task cannot start another RPC');
});

/* Observe the decoded reply as it leaves the real RPC connection. Access to an array slot
   counts even if its value is malformed or a duplicate, and even if no row is ever drawn. */
function observeReferenceWire(t: import('node:test').TestContext, b: Buf) {
  const conn = Ed.lsp.sessionOf(b).conn, request = conn.request, idle = host.idle;
  const indices: number[] = [], perTurn = new Map<number, number>();
  let turn = 0;
  t.mock.method(host, 'idle', (f: () => void) => idle(() => { ++turn; f(); }));
  t.mock.method(conn, 'request', (method: string, ...args: unknown[]) => {
    const reply = request(method, ...args);
    if (method !== REFERENCES) return reply;
    return Object.assign(reply.then((wire: unknown[]) => {
      const received = turn;
      return new Proxy(wire, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) {
            indices.push(Number(key));
            const batch = turn === received ? 0 : turn;
            perTurn.set(batch, (perTurn.get(batch) ?? 0) + 1);
          }
          return Reflect.get(target, key, receiver);
        },
      });
    }), { id: reply.id, cancel: reply.cancel });
  });
  return { indices, perTurn };
}

test('5,000 references over 10,000 lines: bounded wire inspections on first and next pages; a stale continuation publishes nothing', async t => {
  const text = Array.from({ length: 10_000 }, (_, i) => `here ${i}`).join('\n');
  const f = fake(), p = project('paged-references', { 'big.fake': text });
  const file = p['big.fake'], a = await open(file);
  const { indices, perTurn } = observeReferenceWire(t, a);
  // Every four entries: distinct location, malformed, duplicate of entry zero, distinct location.
  const line = (i: number) => i % 4 === 1 ? null : i % 4 === 2 ? 0 : i * 2;
  f.answer({ [REFERENCES]: { result: Array.from({ length: 5000 }, (_, i) => {
    const n = line(i); return n === null ? null : loc(file, n, 0);
  }) } });
  await keys('g r');
  const list = E.current, window = E.sel;
  assert.equal(list.name, '*xref*', E.echo);
  const seen = new Set<number>();
  const checkPage = (start: number) => {
    for (const count of perTurn.values()) assert.ok(count <= 16, `inspected ${count} wire entries on one turn`);
    assert.ok(!perTurn.has(0), 'the transport callback does not inspect locations before a scheduled turn');
    const page = indices.slice(start);
    assert.ok(page.length > 0 && page.length <= 16, `inspected ${page.length} wire entries for this page`);
    const expected: number[] = [];
    for (const [j, index] of page.entries()) {
      assert.equal(index, start + j, 'no wire entry lost or eagerly inspected');
      const n = line(index);
      if (n !== null && !seen.has(n)) { expected.push(n); seen.add(n); }
    }
    const lines: string[] = list.text.split('\n');
    assert.equal(lines.shift(), 'big.fake'); assert.equal(lines.pop(), '');
    assert.deepEqual(lines.map(s => {
      const m = /^ +(\d+): (?:here (\d+))?$/.exec(s);
      assert.ok(m, `unexpected reference row: ${s}`);
      const n = Number(m[1]) - 1;
      if (m[2] !== undefined) assert.equal(Number(m[2]), n);
      return n;
    }), expected);
  };
  checkPage(0);
  const first = indices.length;
  await keys('C-c C-l');
  assert.equal(E.current, list); assert.equal(E.sel, window);
  checkPage(first);
  assert.ok(perTurn.size >= 2, 'separate input turns for first and next pages');
  const inspected = indices.length;
  Ed.applyOps(a, [[a.text.length, 0, '!']]);
  const last = list.text, point = list.pt, revision = a.ver;
  await keys('C-c C-l');
  assert.equal(indices.length, inspected, 'a stale page inspects no wire entries');
  assert.equal(E.current, list); assert.equal(E.sel, window); assert.equal(Ed.windowList().length, 2);
  assert.equal(list.text, last); assert.equal(list.pt, point); assert.equal(a.ver, revision);
  assert.equal(f.of(REFERENCES).length, 1, 'resuming never re-queries the server or acquires a fresh source');
});

test('5,001 wire locations are refused before inspection without presenting a page', async t => {
  const f = fake(), p = project('over-wire-limit', { 'a.fake': 'source\n' });
  const a = await open(p['a.fake']), window = E.sel, point = a.pt, history = L.get('xref--history');
  const { indices } = observeReferenceWire(t, a);
  f.answer({ [REFERENCES]: { result: Array(5001).fill(loc(p['a.fake'], 0, 0)) } });
  await keys('g r');
  assert.match(E.echo, /more than 5000 locations/);
  assert.equal(indices.length, 0, 'length alone suffices to refuse');
  assert.equal(E.current, a); assert.equal(E.sel, window); assert.equal(Ed.windowList().length, 1);
  assert.equal(a.pt, point); assert.equal(L.get('xref--history'), history);
});

test('resuming a primitive references cursor after editing its source returns #f', async () => {
  const f = fake(), p = project('stale-cursor', { 'a.fake': 'source\n' });
  const a = await open(p['a.fake']), doc = L.call('document-ref', [a]);
  const request = (kind: string, arg: unknown) => Ed.callWithEditorIO(L.intern('language-request'), [doc, L.intern(kind), arg]);
  f.answer({ [REFERENCES]: { result: Array(17).fill(loc(p['a.fake'], 0, 0)) } });
  const first = await request('references', []);
  assert.ok(first[2], 'first page has a cursor');
  Ed.applyOps(a, [[a.text.length, 0, '!']]);
  assert.equal(await request('next', first[2]), false);
  assert.equal(f.of(REFERENCES).length, 1);
});

test('nil: g d from a use to its binding, g r lists both', { skip: !process.env.EDWIN_LSP_REAL && 'EDWIN_LSP_REAL names no nil' }, async () => {
  L.evalText(`(define-language-server 'nil :modes '(nix-mode) :command (list ${JSON.stringify(process.env.EDWIN_LSP_REAL)}))`);
  const pr = project('nil', { 'default.nix': '# 😀\nlet\n  x = 1;\nin\n  /* 𝄞 */ x + x\n' });
  const b = await open(pr['default.nix']);
  assert.equal(b.mode, 'nix-mode');
  b.pt = b.text.indexOf('x + x');
  await keys('g d');
  assert.equal(E.current, b, E.echo);
  assert.deepEqual(lineCol(b), [2, 2], E.echo);
  await keys('C-t');
  assert.equal(b.text.slice(b.pt), 'x + x\n');
  await keys('g r');
  assert.equal(E.current.name, '*xref*', E.echo);
  assert.equal(E.current.text, 'default.nix\n  5: /* 𝄞 */ x + x\n  5: /* 𝄞 */ x + x\n');
  Ed.lsp.shutdown(Ed.lsp.sessionOf(b));
  await until(() => proc.running().length === 0, 'nil ended');
});
