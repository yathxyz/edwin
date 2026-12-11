// Scheme Dired and find-file's path reading in a served Edwin against a real edwind (server/fs.mts):
// the listing, walking a tree, the marks, delete, rename, copy and mkdir with their questions, and the path
// completed a name at a time in the minibuffer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EditClient, makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import type { TestDir, EdwindChild } from './edit-client.mts';

type EdwinCore = any; // any: Edwin's core (src) is outside this program's types

const require = createRequire(import.meta.url);
const { createHost, loadEdwin, memoryStorage } = require('../src/host-node.cts');

let dir: TestDir, child: EdwindChild, Ed: EdwinCore, E: EdwinCore, L: EdwinCore, sync: EdwinCore;
const at = (p: string) => path.join(dir.dirs.home, p);
const put = (p: string, text = 'x\n') => { fs.mkdirSync(path.dirname(at(p)), { recursive: true }); fs.writeFileSync(at(p), text); };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(pred: () => unknown, what = 'condition', ms = 8000) { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(10); } }
/* A WebSocket-like object over the unix socket, as frame.test.mts has it. */
function transport(sockPath: string) {
  return () => {
    const s = net.connect(sockPath); s.setEncoding('utf8');
    const ws: { onopen: (() => void) | null; onmessage: ((e: { data: string }) => void) | null; onclose: (() => void) | null; onerror: ((e: Error) => void) | null; send(str: string): void; close(): void } =
      { onopen: null, onmessage: null, onclose: null, onerror: null, send: str => { s.write(str + '\n'); }, close: () => s.destroy() };
    let buf = '';
    s.on('connect', () => ws.onopen && ws.onopen());
    s.on('data', d => { buf += d; let i: number; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line && ws.onmessage) ws.onmessage({ data: line }); } });
    s.on('close', () => ws.onclose && ws.onclose());
    s.on('error', e => ws.onerror && ws.onerror(e));
    return ws;
  };
}
const feed = async (ks: string[]) => { for (const k of ks) Ed.feedKey(k); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch)));
const messages = (): string => Ed.getBuffer('*Messages*').text;
const cur = () => E.current;
const listedDir = () => L.call('buffer-directory', [cur()]);
const faceAt = (line: number, col: number) => {
  const pos = Ed.lineStartB(cur(), line) + col + 1; // Scheme positions are one-based.
  const face = L.call('get-text-property', [pos, L.intern('face')]);
  return face === false ? false : face.name;
};
/* The listing as [mark, name] of each entry line, and the name point is on. */
const NAME = 38;
const rows = (): [string, string][] => cur().text.split('\n').slice(1, -1).map((l: string) => [l[0], l.slice(NAME)]);
const names = () => rows().map(r => r[1]);
const here = () => { const b = cur(), ln = Ed.lineNoB(b, b.pt); return b.text.split('\n')[ln - 1].slice(NAME); };
const goTo = (name: string) => { const b = cur(), i = names().indexOf(name); assert.ok(i >= 0, `${name} is listed: ${names()}`); b.pt = Ed.lineStartB(b, i + 2) + NAME; };
/* Open dired on ~/P from wherever: the path typed after the offered directory starts again at ~. */
async function dired(p: string) { E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current); await keys('SPC f d'); assert.ok(E.mini, 'the minibuffer asks for a directory'); await type(`~/${p}/`); await keys('RET'); }

before(async () => {
  dir = makeDir();
  for (const d of ['.ssh', 'tree/sub/deep', 'tree/empty', 'tree/Zed']) fs.mkdirSync(at(d), { recursive: true });
  put('.ssh/authorized_keys', 'key\n'); put('tree/b.md', 'bee\n'); put('tree/a.md', 'ay\n'); put('tree/.hidden'); put('tree/sub/in.md', 'inside\n'); put('tree/sub/deep/d.md');
  fs.symlinkSync('a.md', at('tree/link')); fs.symlinkSync('sub', at('tree/sublink'));
  fs.writeFileSync(path.join(dir.dirs.notes, 'note.md'), 'a note\n');
  child = await startEdwind(dir);
  const host = createHost({ storage: memoryStorage(), workers: false });
  Ed = loadEdwin(host); E = Ed.E; L = (globalThis as unknown as { L: EdwinCore }).L;
  sync = await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'dired-test' });
  await Ed.whenIdle();
});
after(async () => { if (sync) sync.shutdown(); if (child) await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });

test('checked server operations compare the selected object at use', async () => {
  put('checked-source/sub/report', 'report');
  const src = at('checked-source/sub'), dst = at('checked-copy');
  const call = (cmd: string, a: unknown) => sync.call({ cmd, args: [a] });
  const { value: listing } = await call('fs-list', { dir: path.dirname(src) });
  const entry = listing.entries.find((e: { name: string }) => e.name === 'sub');
  const listed = { parentIdentity: listing.identity, entryRevision: entry.revision, referent: entry.revision };
  const wrong = { ...listed, entryRevision: 'other-entry' };
  for (const [cmd, args] of [
    ['fs-delete', { dir: path.dirname(src), identity: listing.identity, name: 'sub', recursive: true, listed: wrong }],
    ['fs-copy', { src, dst, listed: wrong }], ['fs-list', { dir: src, listed: { ...listed, referent: 'other-directory' } }],
  ] as const) assert.match((await call(cmd, args)).error.report, /Listed directory changed/);
  assert.equal(fs.existsSync(dst), false);
  const copied = await call('fs-copy', { src, dst, listed });
  assert.ok(copied.value?.ok, copied.error?.report);
  assert.equal(fs.readFileSync(path.join(dst, 'report'), 'utf8'), 'report');
});

test('a configured refusal on a later marked directory prevents the whole delete', async () => {
  const first = path.join(dir.root, 'disposable'), previous = cur();
  fs.mkdirSync(first);
  await Ed.callWithEditorIO(L.intern('dired'), [dir.root]);
  const listing = cur();
  try {
    goTo('disposable'); await keys('d'); goTo(path.basename(dir.dirs.notes)); await keys('d x'); await type('y');
    assert.ok(fs.existsSync(first), 'no earlier deletion before the server checks all operands');
    assert.ok(fs.existsSync(dir.dirs.notes));
    assert.match(messages(), /holds.*configured/);
  } finally { L.call('switch-to-buffer', [previous]); L.call('kill-buffer', [listing]); }
});

test('an acknowledgement lost after a copy distinguishes confirmed destinations from the unknown outcome', async () => {
  const dirName = 'uncertain-batch', root = at(dirName), previous = cur();
  for (const name of ['a', 'b', 'c']) put(`${dirName}/${name}`, name);
  fs.mkdirSync(path.join(root, 'out'));
  await Ed.callWithEditorIO(L.intern('dired'), [root]);
  const listing = cur(), call = Ed.sync.call, before = messages().length;
  Ed.sync.call = async (req: { cmd: string; args: { src?: string }[] }) => {
    const r = await call(req);
    return req.cmd === 'fs-copy' && req.args[0].src === path.join(root, 'b') && r.value?.ok
      ? { error: { condition: 'disconnected', report: 'lost reply' } } : r;
  };
  try {
    goTo('a'); await keys('m m m C'); await type('out/'); await keys('RET');
    assert.deepEqual(fs.readdirSync(path.join(root, 'out')).sort(), ['a', 'b']);
    const result = messages().slice(before);
    assert.match(result, /Confirmed: Copied 1 of 3: a -> ~\/uncertain-batch\/out\/a\n/);
    assert.match(result, /Outcome unknown: b -> ~\/uncertain-batch\/out\/b; check before retrying/);
  } finally { Ed.sync.call = call; L.call('switch-to-buffer', [previous]); L.call('kill-buffer', [listing]); }
});

test('SPC f d reads a directory, offering the notes directory; the listing has directories first and point on a name', async () => {
  E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
  await keys('SPC f d');
  assert.equal(E.minibuf.text, fs.realpathSync(dir.dirs.notes) + '/', 'a buffer with no file starts in the notes directory');
  assert.deepEqual(Ed.miniCandidates(), ['note.md']);
  await type('~/tree/'); await keys('RET');
  const b = cur();
  assert.equal(b.mode, 'dired-mode'); assert.equal(b.name, '~/tree/'); assert.equal(b.readOnly, true); assert.equal(b.evilState, 'motion');
  const lines = b.text.split('\n');
  assert.equal(lines[0], '  ~/tree:');
  assert.deepEqual(names(), ['empty', 'sub', 'sublink -> sub', 'Zed', '.hidden', 'a.md', 'b.md', 'link -> a.md']);
  assert.match(lines[1], /^  drwx[r-][w-][x-][r-][w-][x-] +[\d.]+k? \d{4}-\d\d-\d\d \d\d:\d\d empty$/);
  assert.match(lines[6], /^  -rw-[r-][w-]-[r-]-- +3 \d{4}-\d\d-\d\d \d\d:\d\d a\.md$/);
  assert.equal(lines[8][2], 'l');
  assert.equal(here(), 'empty', 'point starts on the first name');
  await keys('j'); assert.equal(here(), 'sub', 'j keeps the name column');
  // The faces: the header, the details dimmed, a directory, a link.
  assert.deepEqual([faceAt(1, 2), faceAt(2, 5), faceAt(2, NAME), faceAt(7, NAME), faceAt(9, NAME), faceAt(9, NAME + 5)], ['dired-header', 'dired-dim', 'dired-dir', false, 'dired-link', 'dired-dim']);
});

test('RET enters a directory and opens a file; - goes up to the directory left; one listing stays behind', async () => {
  await dired('tree');
  goTo('sub'); await keys('RET');
  assert.equal(cur().name, '~/tree/sub/'); assert.deepEqual(names(), ['deep', 'in.md']);
  assert.equal(Ed.getBuffer('~/tree/'), null, 'the listing left is gone');
  await keys('-');
  assert.equal(cur().name, '~/tree/'); assert.equal(here(), 'sub');
  goTo('sublink -> sub'); await keys('RET');
  assert.equal(cur().name, '~/tree/sub/', 'a link to a directory lists what it leads to');
  goTo('in.md'); await keys('RET');
  await until(() => cur().file === fs.realpathSync(at('tree/sub/in.md')), 'the file is visited');
  assert.equal(cur().text, 'inside\n'); assert.equal(cur().shared, true);
  // From a file, dired-jump lists its directory with point on it; q leaves the listing.
  await Ed.callInteractively(L.intern('dired-jump'));
  assert.equal(cur().name, '~/tree/sub/'); assert.equal(here(), 'in.md');
  await keys('q');
  assert.equal(cur().text, 'inside\n');
});

test('a replaced directory link cannot publish a checked child page from its old inventory', async () => {
  put('linked-page/real/inside');
  const link = at('linked-page/alias'), previous = cur(), call = Ed.sync.call;
  fs.symlinkSync('real', link);
  await Ed.callWithEditorIO(L.intern('dired'), [at('linked-page')]);
  const listing = cur(), before = messages().length;
  let replaced = false;
  Ed.sync.call = async (req: { cmd: string; args: { listed?: unknown; dir?: string; index?: boolean }[] }) => {
    const r = await call(req), a = req.args[0];
    if (req.cmd === 'fs-list' && a.dir === link && a.listed && a.index && !replaced && r.value) {
      fs.renameSync(link, link + '-original'); fs.symlinkSync('real', link); replaced = true;
    }
    return r;
  };
  try {
    goTo('alias -> real'); await keys('RET'); assert.equal(replaced, true);
    assert.match(messages().slice(before), /Listed directory changed/);
    assert.equal(cur(), listing, 'do not display the child after its listed spelling changed');
  } finally { Ed.sync.call = call; L.call('switch-to-buffer', [previous]); if (Ed.E.buffers.includes(listing)) L.call('kill-buffer', [listing]); }
});

test('m, d, u, t and U mark; Y copies the paths of the marked files or of the one at point', async () => {
  await dired('tree');
  goTo('a.md'); await keys('m'); assert.equal(here(), 'b.md', 'a mark moves down');
  await keys('d');
  goTo('empty'); await keys('m k u');
  assert.deepEqual(rows().filter(r => r[0] !== ' '), [['*', 'a.md'], ['D', 'b.md']]);
  const face = (name: string, col: number) => faceAt(names().indexOf(name) + 2, col);
  assert.deepEqual([face('a.md', 0), face('a.md', NAME), face('b.md', 0), face('b.md', NAME)], ['dired-mark', 'dired-marked', 'dired-flag', 'dired-flagged']);
  await keys('Y'); assert.equal(E.killRing[0], fs.realpathSync(at('tree')) + '/a.md');
  await keys('t');
  assert.deepEqual(rows().filter(r => r[0] === '*').map(r => r[1]), ['empty', 'sub', 'sublink -> sub', 'Zed', '.hidden', 'link -> a.md'], 't flips the marks and leaves the flag');
  await keys('U'); assert.ok(rows().every(r => r[0] === ' '));
  goTo('Zed'); await keys('Y'); assert.equal(E.killRing[0], fs.realpathSync(at('tree')) + '/Zed');
});

test('D deletes after y; a directory that is not empty takes a typed yes; d and x delete the flagged files', async () => {
  put('rm/one.md'); put('rm/two.md'); put('rm/three.md'); put('rm/full/in.md'); put('rm/keep/in.md');
  await dired('rm');
  goTo('one.md'); await keys('D');
  await type('n'); assert.ok(fs.existsSync(at('rm/one.md')), 'n deletes nothing');
  await keys('D'); await type('y');
  assert.equal(fs.existsSync(at('rm/one.md')), false); assert.deepEqual(names(), ['full', 'keep', 'three.md', 'two.md']);
  goTo('three.md'); await keys('d d'); assert.deepEqual(rows().filter(r => r[0] === 'D').map(r => r[1]), ['three.md', 'two.md']);
  await keys('x'); await type('y');
  assert.deepEqual(names(), ['full', 'keep']); assert.deepEqual(fs.readdirSync(at('rm')).sort(), ['full', 'keep']);
  goTo('keep'); await keys('D'); await type('y');
  assert.match(E.mini.prompt, /keep is not empty/); await type('no\n');
  assert.ok(fs.existsSync(at('rm/keep/in.md')), 'anything but yes keeps the directory');
  goTo('full'); await keys('D'); await type('y'); await type('yes\n');
  assert.equal(fs.existsSync(at('rm/full')), false); assert.deepEqual(names(), ['keep']);
  assert.match(messages(), /Deleted 1 of 1/);
});

test('quitting a recursive confirmation refreshes entries already deleted in the same batch', async () => {
  fs.mkdirSync(at('partial/empty'), { recursive: true }); put('partial/full/keep.txt');
  await dired('partial');
  goTo('empty'); await keys('m m D'); await type('y');
  assert.match(E.mini.prompt, /full is not empty/);
  await keys('C-g');
  assert.deepEqual(names(), ['full']);
  assert.ok(fs.existsSync(at('partial/full/keep.txt')));
});

test('recursive confirmation never deletes from a directory substituted for the served listing', async () => {
  put('stale/inbox/full/report.md', 'listed\n');
  put('stale/archive/full/report.md', 'not listed\n');
  await dired('stale/inbox');
  goTo('full'); await keys('D'); await type('y');
  assert.match(E.mini.prompt, /full is not empty/);
  fs.renameSync(at('stale/inbox'), at('stale/original'));
  fs.symlinkSync('archive', at('stale/inbox'));
  await type('yes\n');
  assert.match(messages(), /Listed directory changed/);
  assert.equal(fs.readFileSync(at('stale/archive/full/report.md'), 'utf8'), 'not listed\n');
  assert.equal(fs.readFileSync(at('stale/original/full/report.md'), 'utf8'), 'listed\n');
});

test('R renames the file at point and an open buffer follows; with marks R and C go into a directory; + makes one', async () => {
  put('mv/a.md', 'ay\n'); put('mv/b.md', 'bee\n'); put('mv/c.md');
  await dired('mv');
  // An open buffer of a.md follows the rename.
  goTo('a.md'); await keys('RET'); await until(() => cur().text === 'ay\n', 'a.md is open');
  const fileBuf = cur();
  await dired('mv');
  goTo('a.md'); await keys('R');
  assert.match(E.mini.prompt, /^Rename a\.md to: /); assert.equal(E.minibuf.text, '~/mv/');
  await type('renamed.md'); await keys('RET');
  assert.deepEqual(fs.readdirSync(at('mv')).sort(), ['b.md', 'c.md', 'renamed.md']);
  assert.equal(here(), 'renamed.md', 'point follows the new name');
  await until(() => fileBuf.file === fs.realpathSync(at('mv')) + '/renamed.md', 'the buffer is re-keyed');
  // Nothing is overwritten: the refusal is edwind's.
  await keys('R'); await type('b.md'); await keys('M-RET');
  assert.match(messages(), /destination exists/); assert.equal(fs.readFileSync(at('mv/b.md'), 'utf8'), 'bee\n');
  await keys('+'); assert.match(E.mini.prompt, /^Create directory: /); await type('into/deeper'); await keys('RET');
  assert.ok(fs.statSync(at('mv/into/deeper')).isDirectory()); assert.equal(here(), 'into');
  goTo('b.md'); await keys('m m'); // b.md and c.md
  await keys('C'); assert.match(E.mini.prompt, /^Copy 2 files to directory: /); await type('into/'); await keys('RET');
  assert.deepEqual(fs.readdirSync(at('mv/into')).sort(), ['b.md', 'c.md', 'deeper']); assert.ok(fs.existsSync(at('mv/b.md')));
  await keys('R'); await type('renamed.md'); await keys('M-RET');
  assert.match(messages(), /renamed\.md is not a directory/);
  await keys('R'); await type('into/dee'); await until(() => Ed.miniCandidates().includes('deeper/'), 'the candidates of into/'); await keys('RET');
  assert.deepEqual(fs.readdirSync(at('mv/into/deeper')).sort(), ['b.md', 'c.md']); assert.deepEqual(names(), ['into', 'renamed.md']);
});

test('find-file reads a path a name at a time: TAB takes a directory, RET a file; a directory opens as a listing', async () => {
  await dired('tree'); goTo('a.md'); await keys('RET'); await until(() => cur().text === 'ay\n', 'a.md is open');
  await keys('SPC f f');
  assert.equal(E.mini.prompt, 'Find file: '); assert.equal(E.minibuf.text, '~/tree/', 'the directory of the current file is offered');
  assert.deepEqual(Ed.miniCandidates(), ['empty/', 'sub/', 'sublink/', 'Zed/', 'a.md', 'b.md', 'link', '.hidden'], 'directories first, dot files last');
  assert.equal(E.mini.index, -1, 'nothing is highlighted while only the directory is typed');
  await type('su'); assert.deepEqual(Ed.miniCandidates(), ['sub/', 'sublink/']);
  await keys('TAB'); assert.equal(E.minibuf.text, '~/tree/sub', 'TAB completes what the candidates share');
  await keys('TAB'); assert.equal(E.minibuf.text, '~/tree/sub/', 'and then takes the highlighted one');
  await until(() => Ed.miniCandidates().length === 2, 'the names of sub/');
  assert.deepEqual(Ed.miniCandidates(), ['deep/', 'in.md']);
  await type('in'); await keys('RET');
  await until(() => cur().file === fs.realpathSync(at('tree/sub/in.md')), 'in.md is visited');
  // RET with only a directory typed lists it.
  await keys('SPC f f'); assert.equal(E.minibuf.text, '~/tree/sub/'); await keys('RET');
  assert.equal(cur().mode, 'dired-mode'); assert.equal(cur().name, '~/tree/sub/');
  // A new name makes a new file there; // starts again at the root, as in Emacs.
  await keys('SPC f f'); await type('new.md'); await keys('RET');
  await until(() => cur().id === '~/tree/sub/new.md' || cur().file === fs.realpathSync(at('tree/sub')) + '/new.md', 'a new file is visited');
  await keys('SPC f f'); await type('/' + fs.realpathSync(at('tree')) + '/b'); await until(() => Ed.miniCandidates().length, 'the names of tree/'); assert.deepEqual(Ed.miniCandidates(), ['b.md', 'sub/', 'sublink/'], 'a name that starts with the input sorts first'); await keys('RET');
  await until(() => cur().text === 'bee\n', 'b.md is visited');
  // From Scheme, a directory name without the slash is still a listing.
  assert.equal(L.call('find-file', ['~/tree/Zed']), L.UNSPEC);
  await Ed.whenIdle();
  assert.equal(cur().name, '~/tree/Zed/'); assert.deepEqual(names(), []);
});

test('C-g during the initial find-file listing does not leave a late path prompt', { timeout: 5000 }, async () => {
  const origin = Ed.getBufferCreate('cancel slow file picker'), call = sync.call;
  const listed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), delivered = Promise.withResolvers<void>();
  Ed.setWindowBuffer(origin);
  sync.call = async (options: { cmd: string }) => {
    const reply = await call(options);
    if (options.cmd === 'fs-list') { listed.resolve(); await release.promise; delivered.resolve(); }
    return reply;
  };
  try {
    Ed.feedKey('<cmd:find-file>');
    await listed.promise;
    assert.equal(E.mini, null, 'the first listing is still in flight');
    Ed.feedKey('C-g');
    await new Promise<void>(resolve => setImmediate(resolve));
    release.resolve();
    await delivered.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(E.mini?.prompt, undefined, 'the reply cannot install an abandoned minibuffer');
    assert.equal(cur(), origin);
  } finally {
    release.resolve();
    sync.call = call;
    if (E.mini) { Ed.feedKey('C-g'); await new Promise<void>(resolve => setImmediate(resolve)); }
  }
});

test('what edwind refuses stays refused: no listing of ~/.ssh, no delete of the notes directory', async () => {
  const before = E.buffers.length;
  await dired('.ssh');
  assert.match(messages(), /\.ssh: refused/); assert.equal(E.buffers.length, before); assert.notEqual(cur().mode, 'dired-mode');
  await dired('.');
  assert.ok(names().includes('.ssh'), 'the home directory lists, and names it');
  goTo('.ssh'); await keys('RET'); assert.equal(cur().name, '~/', 'entering it is refused');
  goTo('.ssh'); await keys('D'); await type('y');
  assert.ok(fs.existsSync(at('.ssh/authorized_keys'))); assert.match(messages(), /\.ssh: refused/);
});

test('a note starts find-file and dired-jump in its own directory under the notes', async () => {
  fs.mkdirSync(path.join(dir.dirs.notes, 'area'), { recursive: true });
  fs.writeFileSync(path.join(dir.dirs.notes, 'area', 'deep.md'), 'deep\n');
  fs.writeFileSync(path.join(dir.dirs.notes, 'area', 'next.md'), 'next\n');
  await Ed.visit('area/deep.md');
  await until(() => cur().id === 'area/deep.md' && cur().text === 'deep\n', 'the note');
  const area = path.join(fs.realpathSync(dir.dirs.notes), 'area');
  await keys('SPC f f');
  assert.equal(E.minibuf.text, area + '/');
  await until(() => Ed.miniCandidates().length === 2, 'the names of the note\'s directory');
  assert.deepEqual(Ed.miniCandidates(), ['deep.md', 'next.md']);
  await type('next.md'); await keys('RET');
  await until(() => cur().id === 'area/next.md', 'the note beside it');
  await keys('C-x C-j');
  await until(() => cur().mode === 'dired-mode', 'the listing');
  assert.equal(listedDir(), area);
  assert.equal(here(), 'next.md');
});

test('find-file lists the same pathname on the local machine or edwind according to its origin', async () => {
  const named = at('split/notes'), disk = at('native-side/notes');
  put('split/notes/report.md', 'served copy\n');
  put('split/notes/kids/served-only.md');
  put('split/notes/served.txt');
  put('native-side/notes/report.md', 'native copy\n');
  put('native-side/notes/kids/native-only.md', 'native child\n');
  put('native-side/notes/native.txt');
  const files = Ed.host.files, dirs = Ed.host.dirs, { servedPath, visit } = Ed.hooks;
  const routed = (name: string) => name === named || name.startsWith(named + '/');
  // Map the client machine's path to separate fixture files but keep its displayed names unchanged.
  const localPath = (p: string) => routed(p) ? disk + p.slice(named.length) : p;
  const identity = (st: fs.Stats) => `${st.dev}:${st.ino}:${st.ctimeMs}`;
  Ed.host.files = {
    cwd: named, resolve: (p: string) => path.resolve(named, p), truename: (p: string) => path.resolve(named, p),
    read: (p: string) => fs.readFileSync(localPath(p), 'utf8'), label: (p: string) => p,
    tree: {
      list: (p: string) => ({ names: fs.readdirSync(localPath(p)), identity: identity(fs.statSync(localPath(p))) }),
      async readListed(p: string, guard: { parentIdentity: string; entryRevision: string; referent: string }) {
        const file = localPath(p), fd = fs.openSync(file, 'r');
        try {
          if (identity(fs.statSync(path.dirname(file))) !== guard.parentIdentity || identity(fs.lstatSync(file)) !== guard.entryRevision
              || identity(fs.fstatSync(fd)) !== guard.referent) throw new Error('Listed directory changed');
          const { text, ...format } = globalThis.EdFileCodec.decode(fs.readFileSync(fd));
          return { rope: new (Ed.E.current.rope.constructor)(text), format, revision: guard.referent };
        } finally { fs.closeSync(fd); }
      },
      entry: (p: string) => {
        const st = fs.statSync(localPath(p), { throwIfNoEntry: false });
        return st ? { kind: st.isDirectory() ? 'dir' : 'file', revision: `${st.dev}:${st.ino}:${st.ctimeMs}`, size: st.size, mode: st.mode, mtime: st.mtimeMs } : null;
      },
    },
  };
  Ed.host.dirs = { cwd: named, home: '' };
  Ed.hooks.servedPath = routed;
  Ed.hooks.visit = (name: string, display = true) => routed(name) ? visit(name.slice(named.length + 1), display) : Ed.openLocalFile(name, display);
  try {
    Ed.setWindowBuffer(Ed.getBuffer('*scratch*'));
    // Outside edwind's routed subtree the parent is local. find-file from that
    // listing must keep its authority even when the child normally routes to edwind.
    L.call('find-file', [path.dirname(named) + '/']); await Ed.whenIdle();
    L.call('find-file', [named + '/']); await Ed.whenIdle();
    assert.equal(listedDir(), named);
    assert.deepEqual(names(), ['kids', 'native.txt', 'report.md']);
    goTo('kids'); await keys('RET');
    assert.deepEqual(names(), ['native-only.md'], 'RET descends on the native machine');
    await keys('^');
    assert.equal(listedDir(), named); assert.equal(here(), 'kids');
    goTo('report.md'); await keys('RET');
    assert.equal(cur().file, named + '/report.md'); assert.equal(cur().text, 'native copy\n'); assert.ok(!cur().shared);
    const nativeReport = cur();
    await keys('C-x C-j');
    const nativeListing = cur();
    assert.deepEqual(names(), ['kids', 'native.txt', 'report.md']);
    await keys('SPC f f'); await type('kids/');
    await until(() => Ed.miniCandidates().includes('native-only.md'), 'native completion');
    assert.deepEqual(Ed.miniCandidates(), ['native-only.md']);
    await type('native-only.md\n');
    assert.equal(cur().file, named + '/kids/native-only.md'); assert.equal(cur().text, 'native child\n'); assert.ok(!cur().shared);

    // From a file, not a local listing, the identical directory argument follows the ordinary route.
    L.call('find-file', [named + '/']); await Ed.whenIdle();
    assert.equal(listedDir(), named);
    assert.notEqual(cur(), nativeListing);
    assert.ok(E.buffers.includes(nativeListing), 'the local listing still exists');
    assert.deepEqual(names(), ['kids', 'report.md', 'served.txt']);
    goTo('kids'); await keys('RET'); assert.deepEqual(names(), ['served-only.md']);
    await keys('^'); assert.equal(listedDir(), named);
    goTo('report.md'); await keys('RET');
    await until(() => cur().shared && cur().text === 'served copy\n', 'served copy opened beside local copy');
    assert.equal(cur().file, nativeReport.file);
  } finally {
    Ed.host.files = files; Ed.host.dirs = dirs; Ed.hooks.servedPath = servedPath; Ed.hooks.visit = visit;
  }
});

test('a CLI redefinition changes m in an already open Dired listing', async t => {
  put('live/a.md'); put('live/b.md');
  await dired('live');
  const listing = cur();
  await keys('m');
  assert.deepEqual(rows(), [['*', 'a.md'], [' ', 'b.md']]);

  // The same call{form,ctx:{}} on a CLI connection that edwinclient -e sends.
  const cli = new EditClient(dir.cfg.socket, { kind: 'cli' });
  await cli.connect();
  t.after(() => cli.close());
  assert.equal((await cli.hello()).t, 'welcome');
  const evalForm = async (form: string) => {
    const r = await cli.form(form);
    assert.equal(r.error, undefined, JSON.stringify(r));
    return r.value;
  };
  const source = await evalForm('(procedure-source dired-mark)');
  assert.match(source, /^\(lambda \(/);
  assert.equal(L.evalText(`(equal? (procedure-source dired-mark) '${source})`), true, 'the open frame has that Scheme definition');
  await evalForm('(define-command (dired-mark) (dired-flag-file-deletion))');
  const gen = (await cli.call('status')).value.imageGen;
  await until(() => sync.gen >= gen, 'the redefinition to arrive at the open frame');

  await keys('m');
  assert.equal(cur(), listing, 'no reopen or mode reinitialization');
  assert.deepEqual(rows(), [['*', 'a.md'], ['D', 'b.md']]);
});
