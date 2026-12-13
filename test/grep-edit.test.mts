// Editable grep against real rg, using a local filesystem fixture for checked
// inventory, guarded visits and compare-and-save. Run with node --test.
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import type { FakeProc, ProcHandler } from './fake-proc.mts';
import { checkedLocalFiles, type CheckedProjectFile } from './checked-local-files.mts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-grep-edit-')));
const T = path.join(root, 'tree');
after(() => { L.evalText('(global-auto-revert-mode 0)'); for (const id of proc.running()) proc.kill(id, 'KILL'); fs.rmSync(root, { recursive: true, force: true }); });

const resolve = (n: string) => (n.startsWith('/') ? path.normalize(n) : path.resolve(T, n));
const writes: string[] = [];
let stampFor: ((p: string) => string | null) | null = null;
/* A single escaped byte in the fixture, as native Unix paths would represent it. */
const rawName = (p: string) => p.includes('\udcff') ? Buffer.concat(p.split('\udcff').flatMap((s, i) => i ? [Buffer.from([0xff]), Buffer.from(s)] : [Buffer.from(s)])) : p;
let pathFromBytes: ((bytes: Uint8Array) => string) | undefined;
const realStamp = (p: string) => { try { const s = fs.statSync(rawName(p), { bigint: true }); return s.isDirectory() ? null : `${s.ino}:${s.mtimeNs}:${s.size}`; } catch (e) { return null; } };
let checked: ReturnType<typeof checkedLocalFiles>;
const fileVersion = (d: EdDiskFileRevision) => `${d.identity}:${d.stamp}:${d.permissions}`;
const rootId = (p: string) => { const s = fs.statSync(p, { bigint: true }); return `${s.dev}:${s.ino}`; };
function rawReceipt(p: string) {
  const raw = rawName(p), s = fs.lstatSync(raw, { bigint: true });
  if (!s.isFile()) throw new Error('Linked or non-regular file');
  const data = fs.readFileSync(raw);
  const location = `${rootId(path.dirname(p))}:${path.basename(p)}`;
  const diskRevision: EdDiskFileRevision = { kind: 'file', identity: `${s.dev}:${s.ino}`,
    parent: location, location, links: Number(s.nlink), stamp: realStamp(p)!, permissions: `${s.mode}:${s.ctimeNs}`,
    content: createHash('sha256').update(data).digest('hex') };
  return { data, diskRevision };
}
const files = {
  resolve, get cwd() { return T; }, temp: [] as string[],
  truename: (n: string) => { const p = resolve(n); try { return p.includes('\udcff') ? p : fs.realpathSync(p); } catch { return p; } },
  label: (p: string) => (p.startsWith(T + '/') ? p.slice(T.length + 1) : p),
  read: (n: string): string | null => files.readDisk(n)?.text ?? null,
  readDisk(n: string, coding?: EdFileCoding) {
    try { return EdFileCodec.decode(fs.readFileSync(rawName(resolve(n))), coding); } catch { return null; }
  },
  get pathFromBytes() { return pathFromBytes; },
  readWithRevision: (...args: Parameters<typeof checked.readWithRevision>) => checked.readWithRevision(...args),
  diskState: (...args: Parameters<typeof checked.diskState>) => args[0].includes('\udcff') ? rawReceipt(args[0]).diskRevision : checked.diskState(...args),
  sameFile(a: string, b: string) {
    if (!a.includes('\udcff') && !b.includes('\udcff')) return checked.sameFile(a, b);
    try { return (fs.statSync(rawName(a), { bigint: true }).ino === fs.statSync(rawName(b), { bigint: true }).ino); }
    catch { return false; }
  },
  async projectFiles(dir: string, publish: (names: string[], count: number, revisions: string[]) => void) {
    const root = fs.realpathSync(dir), names: string[] = [], revisions: string[] = [];
    function scan(d: string) {
      for (const raw of fs.readdirSync(d, { encoding: 'buffer' })) {
        let name: string | null | undefined;
        try { name = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { name = pathFromBytes?.(raw); }
        if (!name || name.startsWith('.')) continue;
        const p = path.join(d, name), stat = fs.lstatSync(rawName(p));
        if (stat.isDirectory()) scan(p);
        else if (stat.isFile()) {
          const revision = p.includes('\udcff') ? rawReceipt(p).diskRevision : checked.diskState(p);
          if (revision.kind === 'file') { names.push(p); revisions.push(fileVersion(revision)); }
        }
      }
    }
    scan(root); publish(names, names.length, revisions);
    return { root, rootIdentity: rootId(root) };
  },
  async readForVisit(p: string, _register: unknown, coding?: EdFileCoding, _known?: unknown, guard?: CheckedProjectFile) {
    const raw = p.includes('\udcff'), disk = raw ? (() => {
      const { data, diskRevision } = rawReceipt(p);
      return { ...EdFileCodec.decode(data, coding), diskRevision };
    })() : checked.readWithRevision(p, coding);
    if (!('text' in disk)) return disk;
    const { text, diskRevision, encoding, eol, binary, bom } = disk, revision = fileVersion(diskRevision);
    if (guard && (guard.root !== T || guard.rootIdentity !== rootId(T) || !p.startsWith(T + '/') ||
        (!raw && fs.realpathSync(p) !== p) || revision !== guard.revision)) throw new Error('Search source changed');
    return { rope: new Rope(text), format: { encoding, eol, binary, bom }, revision, diskRevision, diskStamp: diskRevision.stamp };
  },
  writeChecked(n: string, text: string, format: EdFileFormat | undefined, expected: EdWritableDiskRevision) {
    let receipt: EdDiskFileRevision;
    if (n.includes('\udcff')) {
      if (expected.kind !== 'file' || fileVersion(expected) !== fileVersion(rawReceipt(n).diskRevision))
        throw new Error('changed on disk before writing');
      fs.writeFileSync(rawName(n + '.new'), format ? EdFileCodec.encode(text, format) : text, { flag: 'wx' });
      fs.renameSync(rawName(n + '.new'), rawName(n));
      receipt = rawReceipt(n).diskRevision;
    } else receipt = checked.writeChecked(n, text, format, expected);
    writes.push(n);
    return receipt;
  },
  write() { assert.fail('unchecked write'); },
  remove(n: string) { fs.rmSync(resolve(n), { force: true }); },
  list: () => [] as string[],
  exists: (n: string) => fs.existsSync(rawName(resolve(n))),
  stamp: (n: string) => (stampFor ? stampFor(resolve(n)) : n.includes('\udcff') ? realStamp(n) : checked.stamp(n)),
};

const proc = fakeProc();
const host = createHost({ workers: false }) as NodeHost & { proc?: FakeProc; files?: unknown; dirs?: unknown };
host.proc = proc;
host.files = files;
host.dirs = { home: root, cwd: T, config: path.join(root, '.config/edwin'), state: path.join(root, '.local/state/edwin') };
const Ed: Edwin = loadEdwin(host, { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Rope } = globalThis as unknown as { Rope: new (s: string) => Edwin };
checked = checkedLocalFiles(T, EdFileCodec);
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
const accept = async () => {
  assert.ok(E.prompt, E.echo);
  Ed.feedKey('y', true); await Ed.whenIdle();
  assert.ok(!E.prompt, 'one fresh confirmation answers the entire review');
};
const review = async () => { await keys('C-c C-c'); assert.ok(E.prompt, E.echo); };
const finish = async () => {
  const win = E.sel, shown = E.win;
  await review(); await accept();
  assert.equal(E.sel, win);
  assert.equal(E.win, shown);
  assert.equal(E.current, shown);
};
const applied = (lines: number, buffers: number) => {
  assert.match(E.echo, new RegExp(`Edited ${lines} lines? in ${buffers} buffers?\\b`, 'i'));
  assert.match(E.echo, /\bsave commands\b.*\bdisk\b/i);
};
const save = async (b: Edwin) => { Ed.setWindowBuffer(b); await keys('C-x C-s'); };
L.evalText('(set! corfu-auto #f)');
L.evalText('(set! auto-revert-interval 3600)');

const at = (p: string) => path.join(T, p);
/* A fresh tree: three files with rows, one CRLF, one with two rows; one with none. */
function tree() {
  fs.rmSync(T, { recursive: true, force: true });
  fs.mkdirSync(path.join(T, 'src'), { recursive: true });
  fs.writeFileSync(at('alpha.txt'), 'first line\nold needle one\nmiddle\nold needle two\nlast\n');
  fs.writeFileSync(at('src/beta.rs'), 'fn main() {\n    let needle = 1;\n}\n');
  fs.writeFileSync(at('crlf.txt'), 'top\r\nneedle in crlf\r\nbottom\r\n');
  fs.writeFileSync(at('none.txt'), 'nothing here\n');
}
const bytes = (p: string) => fs.readFileSync(at(p), 'utf8');
const visitors = (): Edwin[] => E.buffers.filter((b: Edwin) => b.file?.startsWith(T + '/'));
const visitor = (name: string) => {
  const found = visitors().filter(b => b.file === at(name));
  assert.equal(found.length, 1, `expected exactly one visiting buffer for ${name}`);
  return found[0];
};
afterEach(() => {
  for (const b of visitors()) Ed.closeServerBuffer(b);
  writes.length = 0;
});
let report: Edwin;
const gbuf = () => report;
const editing = () => !!report && Ed.localValue(report, 'grep-edit-enabled');
const glines = (): string[] => gbuf().text.split('\n');
/* rg sorted by path: its order is not fixed otherwise. */
const CMD = 'rg -nSH --no-heading --column --sort=path needle';
async function grep(cmd = CMD) {
  Ed.deleteOtherWindows(); Ed.setWindowBuffer(Ed.getBufferCreate('*scratch-grep*'));
  const c = await Ed.compile.grep(cmd, T); report = c.buffer; await c.exit;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === gbuf()));
  assert.equal(E.current, gbuf());
}
/* The buffer line holding ROW (its prefix), from 0. */
const lineOf = (prefix: string) => { const i = glines().findIndex(l => l.startsWith(prefix)); assert.ok(i >= 0, `no row ${prefix}`); return i; };
/* Put TEXT in place of the row's text after PREFIX, as an edit of the buffer. */
function setRow(prefix: string, text: string) {
  const b = gbuf(), i = lineOf(prefix), start = glines().slice(0, i).reduce((n, l) => n + l.length + 1, 0) + prefix.length;
  const end = start + glines()[i].length - prefix.length;
  Ed.editText(b, start, end - start, text);
}

test('C-c C-p enters *grep*; C-c C-c applies one linked transaction to three visiting buffers', async () => {
  tree();
  const opened = await Promise.all(['alpha.txt', 'crlf.txt', 'src/beta.rs'].map(name => Ed.openLocalFile(at(name), false)));
  const [alpha, crlf, beta] = opened, original = opened.map(b => b.text);
  await grep();
  const b = gbuf();
  assert.equal(b.readOnly, true);
  assert.deepEqual(glines().slice(4, 9), ['alpha.txt:2:5:old needle one', 'alpha.txt:4:5:old needle two', 'crlf.txt:2:1:needle in crlf', 'src/beta.rs:2:9:    let needle = 1;', '']);
  await keys('C-c C-p');
  assert.equal(b.readOnly, false); assert.equal(b.evilState, 'normal');
  assert.equal(Ed.localValue(b, 'grep-edit-enabled'), true); assert.equal(Ed.localValue(Ed.getBuffer('*scratch-grep*'), 'grep-edit-enabled'), false, 'the mode is the buffer\'s own');
  assert.match(E.echo, /^Editing \*grep\*/);
  /* One edit by Evil keys (the text of the first row, from its point on), the others in place. */
  b.pt = b.text.indexOf('old needle one'); await keys('c w'); for (const ch of 'new') Ed.feedKey(ch); await keys('<escape>');
  assert.equal(glines()[4], 'alpha.txt:2:5:new needle one');
  setRow('crlf.txt:2:1:', 'pin in crlf');
  setRow('src/beta.rs:2:9:', '    let pin = 2;');
  writes.length = 0;
  await finish();
  applied(3, 3);
  assert.equal(alpha.text, 'first line\nnew needle one\nmiddle\nold needle two\nlast\n');
  assert.equal(crlf.text, 'top\npin in crlf\nbottom\n', 'the visiting buffer keeps its CRLF coding');
  assert.equal(beta.text, 'fn main() {\n    let pin = 2;\n}\n');
  assert.equal(bytes('none.txt'), 'nothing here\n');
  assert.deepEqual(writes, [], 'applying to live buffers does not save any file');
  assert.equal(bytes('crlf.txt'), 'top\r\nneedle in crlf\r\nbottom\r\n');
  assert.ok(opened.every(b => b.modified));
  Ed.undoStep(beta);
  assert.deepEqual(opened.map(b => b.text), original);
  assert.ok(opened.every(b => !b.modified));
  Ed.redoStep(alpha);
  assert.equal(beta.text, 'fn main() {\n    let pin = 2;\n}\n', 'redo from another participant reapplies the group');
  assert.equal(b.readOnly, true, 'read-only again'); assert.equal(b.evilState, 'motion'); assert.equal(b.modified, false);
  assert.equal(Ed.localValue(b, 'grep-edit-enabled'), false);
  assert.equal(glines()[6], 'crlf.txt:2:1:pin in crlf', 'the report shows the applied text');
  await keys('C-c C-p');
  assert.match(E.echo, /read-only/, 'applying does not mint a new search receipt');
  assert.equal(b.readOnly, true);
});

test('stamping 3000 grep files does one stamp per file as each batch arrives', async t => {
  tree();
  Ed.deleteOtherWindows(); Ed.setWindowBuffer(Ed.getBufferCreate('*scratch-grep*'));
  const paths = Array.from({ length: 3000 }, (_, i) => `f${i}.txt`);
  const chunk = (names: string[]) => names.flatMap(name => [1, 2].map(line =>
    JSON.stringify({ type: 'match', data: { path: { text: name }, lines: { text: 'a needle\n' }, line_number: line, submatches: [{ start: 2, end: 8 }] } }))).join('\n') + '\n';
  let event!: ProcHandler, stamps = 0;
  const actual = proc.spawn;
  const spawn = t.mock.method(proc, 'spawn', (...args: Parameters<FakeProc['spawn']>) => {
    if (args[0][0] !== 'sh') return actual(...args); // Pinned direnv lookup is a separate process.
    event = args[2]; return -1;
  });
  stampFor = p => p.endsWith('/.envrc') ? null : `stamp-${++stamps}`;
  try {
    const run = await Ed.compile.grep(CMD, T);
    spawn.mock.restore();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    event('out', chunk(paths.slice(0, 1500)));
    t.mock.timers.tick(30);
    assert.equal(stamps, 1500, 'the first batch stamped its files once, before exit');
    event('out', chunk(paths.slice(1500)) + '{"type":"summary"}\n');
    t.mock.timers.tick(30);
    assert.equal(stamps, 3000, 'the second batch did not restamp any file');
    event('exit', { code: 0, signal: null, timedOut: false, truncated: false });
    await run.exit;
    assert.equal(stamps, 3000, 'exit does no further stamping');
    assert.match(run.buffer.text, /^f2999\.txt:2:3:a needle$/m);
  } finally { stampFor = null; }
});

test('a change outside one result row refuses the whole draft; C-c C-k restores the report', async () => {
  tree(); await grep();
  await keys('C-c C-p');
  setRow('alpha.txt:2:5:', 'A1'); setRow('alpha.txt:4:5:', 'A2');
  setRow('crlf.txt:2:1:', 'C');
  setRow('src/beta.rs:2:9:', 'B');
  // Another program changes a line omitted from the report; the checked inventory catches it.
  const stale = 'first line changed\nold needle one\nmiddle\nold needle two\nlast\n';
  fs.writeFileSync(at('alpha.txt'), stale);
  writes.length = 0;
  await keys('C-c C-c');
  assert.equal(bytes('alpha.txt'), stale, 'the stale file is as the other program left it');
  assert.deepEqual(writes, []);
  assert.equal(bytes('crlf.txt'), 'top\r\nneedle in crlf\r\nbottom\r\n');
  assert.equal(bytes('src/beta.rs'), 'fn main() {\n    let needle = 1;\n}\n');
  assert.match(E.echo, /changed|stale/i);
  const b = gbuf();
  assert.equal(b.readOnly, false, 'still editing: the refused rows keep their edits');
  assert.equal(glines()[4], 'alpha.txt:2:5:A1');
  // A second finish still has the original search receipt.
  await keys('C-c C-c');
  assert.match(E.echo, /changed|stale/i);
  assert.deepEqual(writes, []);
  await keys('C-c C-k');
  assert.equal(E.echo, 'Grep edits discarded');
  assert.deepEqual(glines().slice(4, 8), ['alpha.txt:2:5:old needle one', 'alpha.txt:4:5:old needle two',
    'crlf.txt:2:1:needle in crlf', 'src/beta.rs:2:9:    let needle = 1;']);
  assert.equal(b.readOnly, true); assert.equal(b.modified, false);
  assert.equal(bytes('alpha.txt'), stale);
});

test('an unchanged receipt cannot make a fabricated rg line preimage writable', async t => {
  tree();
  let event!: ProcHandler;
  const actual = proc.spawn;
  const spawn = t.mock.method(proc, 'spawn', (...args: Parameters<FakeProc['spawn']>) => {
    if (args[0][0] !== 'sh') return actual(...args);
    event = args[2]; return -1;
  });
  Ed.deleteOtherWindows(); Ed.setWindowBuffer(Ed.getBufferCreate('*scratch-grep*'));
  const run = await Ed.compile.grep(CMD, T); report = run.buffer; spawn.mock.restore();
  const row = { type: 'match', data: { path: { text: 'alpha.txt' }, lines: { text: 'a needle\n' },
    line_number: 2, submatches: [{ start: 2, end: 8 }] } };
  event('out', JSON.stringify(row) + '\n{"type":"summary"}\n');
  event('exit', { code: 0, signal: null, timedOut: false, truncated: false }); await run.exit;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === report));
  await keys('C-c C-p');
  setRow('alpha.txt:2:3:', 'changed');
  writes.length = 0;
  await keys('C-c C-c');
  assert.match(E.echo, /alpha\.txt:2:.*not what the search read/);
  assert.deepEqual(writes, []);
  assert.match(bytes('alpha.txt'), /old needle one/);
  await keys('C-c C-k');
});

test('an unsaved disk-search visitor refuses all edits and keeps the previous undo groups', async () => {
  tree();
  const alpha = await Ed.openLocalFile(at('alpha.txt'), false), beta = await Ed.openLocalFile(at('src/beta.rs'), false);
  try {
    Ed.setWindowBuffer(alpha); await keys('i x ESC'); await L.call('save-buffer', []);
    const before = alpha.text;
    beta.pt = 0; Ed.insertText(beta, '// mine\n');
    await grep(); await keys('C-c C-p');
    setRow('alpha.txt:2:5:', 'A');
    setRow('src/beta.rs:2:9:', 'B');
    await keys('C-c C-c');
    assert.match(E.echo, /visiting buffer does not match the disk search/);
    assert.equal(alpha.text, before);
    assert.equal(alpha.modified, false);
    assert.equal(beta.text, '// mine\n' + bytes('src/beta.rs'));
    Ed.undoStep(alpha);
    assert.equal(alpha.text, before.slice(1), 'the next undo is from before grep');
    assert.equal(bytes('alpha.txt'), before);
    Ed.redoStep(alpha);
    assert.equal(alpha.text, before);
    assert.equal(alpha.modified, false);
  } finally { if (editing()) await keys('C-c C-k'); }
});

test('insertions and changed row prefixes refuse the entire draft, not just one file', async () => {
  tree(); await grep(); await keys('C-c C-p');
  const b = gbuf();
  setRow('src/beta.rs:2:9:', 'B');
  const i = b.text.indexOf('crlf.txt');
  Ed.editText(b, i, 0, 'extra\n');
  writes.length = 0;
  await keys('C-c C-c');
  assert.match(E.echo, /inserted, split or joined/);
  assert.deepEqual(writes, []);
  Ed.editText(b, i, 'extra\n'.length, '');
  setRow('alpha.txt:4:5:', 'A2');
  const a = b.text.indexOf('alpha.txt:2:5:'); Ed.editText(b, a + 10, 1, '9');
  Ed.editText(b, 0, 3, '!!!');
  await keys('C-c C-c');
  assert.match(E.echo, /prefix changed/);
  assert.deepEqual(writes, []);
  assert.equal(bytes('src/beta.rs'), 'fn main() {\n    let needle = 1;\n}\n');
  assert.equal(glines()[4], 'alpha.txt:9:5:old needle one');
  assert.equal(b.readOnly, false);
  await keys('C-c C-k');
  assert.ok(glines()[0].startsWith('-*- mode: grep'), 'abort restores the header');
});

test(':%s against a row prefix refuses all edits; edits to the command header are never applied', async () => {
  tree();
  fs.writeFileSync(at('needle.txt'), 'a needle here\n');
  await grep();
  const command = glines()[3], status = glines().slice(9);
  await keys('C-c C-p');
  writes.length = 0;
  await keys(':'); for (const ch of '%s/needle/pin/g') Ed.feedKey(ch); await keys('<return>');
  assert.equal(glines()[3], CMD.replace('needle', 'pin'), 'the substitution reached the command line');
  await keys('C-c C-c');
  assert.match(E.echo, /prefix changed/);
  assert.match(bytes('alpha.txt'), /old needle one/);
  assert.equal(bytes('needle.txt'), 'a needle here\n');
  assert.deepEqual(writes, []);
  await keys('C-c C-k C-c C-p');
  await keys(':'); for (const ch of '2,6s/needle/pin/g') Ed.feedKey(ch); await keys('<return>');
  await finish(); // only alpha's two rows, plus harmless changes to the report
  assert.equal(visitor('alpha.txt').text, 'first line\nold pin one\nmiddle\nold pin two\nlast\n');
  assert.equal(bytes('alpha.txt'), 'first line\nold needle one\nmiddle\nold needle two\nlast\n');
  assert.deepEqual(writes, []);
  assert.equal(glines()[3], command);
  assert.deepEqual(glines().slice(9), status);
});

test('outside Evil, C-c C-p, typing and C-c C-c edit an unseen file in the background', async () => {
  tree(); await grep();
  const b = gbuf();
  L.call('evil-mode', []);
  try {
    assert.equal(E.evil, false);
    await keys('C-c C-p');
    assert.equal(b.readOnly, false);
    b.pt = b.text.indexOf('    let needle') + 4;
    for (const ch of 'mut') Ed.feedKey(ch);
    await keys('SPC');
    await Ed.whenIdle();
    await review();
    assert.deepEqual(visitors(), [], 'the review does not visit the file');
    await accept();
    assert.equal(E.win, b);
    assert.equal(E.current, b);
    applied(1, 1);
    const beta = visitor('src/beta.rs');
    assert.equal(beta.text, 'fn main() {\n    mut let needle = 1;\n}\n');
    assert.equal(beta.modified, true);
    assert.equal(bytes('src/beta.rs'), 'fn main() {\n    let needle = 1;\n}\n');
    assert.deepEqual(writes, []);
    await save(beta);
    assert.deepEqual(writes, [at('src/beta.rs')]);
    assert.equal(bytes('src/beta.rs'), beta.text);
  } finally { L.call('evil-mode', []); }
  assert.equal(E.evil, true);
  await grep();
  L.call('evil-emacs-state', []);
  await keys('C-c C-p');
  assert.equal(gbuf().evilState, 'emacs');
  await keys('C-c C-k');
  assert.equal(gbuf().evilState, 'emacs');
});

test('several unseen targets become background visitors linked by one undo', async () => {
  tree();
  const names = ['alpha.txt', 'crlf.txt', 'src/beta.rs'], original = names.map(bytes);
  await grep(); await keys('C-c C-p');
  setRow('alpha.txt:2:5:', 'A');
  setRow('alpha.txt:4:5:', 'AA');
  setRow('crlf.txt:2:1:', 'C');
  setRow('src/beta.rs:2:9:', 'B');
  const win = E.sel;
  await review();
  assert.deepEqual(visitors(), [], 'none of the participants is visited before consent');
  await accept();
  applied(4, 3);
  assert.equal(E.sel, win);
  assert.equal(E.win, gbuf());
  assert.equal(E.current, gbuf());
  const opened = names.map(visitor);
  assert.deepEqual(opened.map(b => b.text), ['first line\nA\nmiddle\nAA\nlast\n', 'top\nC\nbottom\n', 'fn main() {\nB\n}\n']);
  assert.ok(opened.every(b => b.modified && !Ed.windowList().some((w: Edwin) => w.buffer === b)));
  assert.deepEqual(names.map(bytes), original);
  assert.deepEqual(writes, []);
  Ed.undoStep(opened[2]);
  assert.deepEqual(opened.map(b => b.text), original.map(s => s.replaceAll('\r\n', '\n')));
  assert.ok(opened.every(b => !b.modified));
});

test('a pinned visitor and a newly opened target share a transaction and an undo', async () => {
  tree();
  const alpha = await Ed.openLocalFile(at('alpha.txt'), false), original = alpha.text, crlfOriginal = bytes('crlf.txt');
  await grep(); await keys('C-c C-p');
  setRow('alpha.txt:2:5:', 'A');
  setRow('crlf.txt:2:1:', 'C');
  await review();
  assert.deepEqual(visitors(), [alpha]);
  assert.equal(alpha.text, original);
  await accept();
  applied(2, 2);
  assert.equal(E.win, gbuf());
  assert.equal(visitor('alpha.txt'), alpha);
  const crlf = visitor('crlf.txt');
  assert.equal(alpha.text, original.replace('old needle one', 'A'));
  assert.equal(crlf.text, 'top\nC\nbottom\n');
  assert.equal(bytes('alpha.txt'), original);
  assert.equal(bytes('crlf.txt'), crlfOriginal);
  assert.deepEqual(writes, []);
  Ed.undoStep(crlf);
  assert.equal(alpha.text, original);
  assert.equal(crlf.text, crlfOriginal.replaceAll('\r\n', '\n'));
  assert.ok(!alpha.modified && !crlf.modified);
  Ed.redoStep(alpha);
  await save(crlf);
  assert.deepEqual(writes, [at('crlf.txt')]);
  assert.equal(bytes('crlf.txt'), 'top\r\nC\r\nbottom\r\n');
  assert.equal(bytes('alpha.txt'), original, 'saving one participant does not save another');
});

test('a stale later background visit retires our private visit without touching the pinned participant or its undo', async () => {
  tree();
  const alpha = await Ed.openLocalFile(at('alpha.txt'), false);
  Ed.setWindowBuffer(alpha); await keys('i x ESC'); await save(alpha);
  const before = alpha.text, revision = alpha.ver, crlf = bytes('crlf.txt'), beta = bytes('src/beta.rs');
  writes.length = 0;
  const visited: string[] = [];
  const hook = () => {
    const file = E.current.file;
    if (!file?.startsWith(T + '/')) return;
    visited.push(file);
    if (file === at('crlf.txt')) fs.appendFileSync(at('src/beta.rs'), '// other writer\n');
  };
  L.call('add-hook!', [L.intern('find-file-hook'), hook]);
  try {
    await grep(); await keys('C-c C-p');
    setRow('alpha.txt:2:5:', 'A');
    setRow('crlf.txt:2:1:', 'C');
    setRow('src/beta.rs:2:9:', 'B');
    await review();
    assert.deepEqual(visited, []);
    await accept();
    assert.match(E.echo, /changed|stale/i);
    assert.deepEqual(visited, [at('crlf.txt')], 'the first background visit ran its hook, but the stale file was not visited');
    assert.deepEqual(visitors(), [alpha], 'the private clean visit was retired');
    assert.equal(E.win, gbuf());
    assert.equal(editing(), true);
    assert.equal(alpha.text, before);
    assert.equal(alpha.ver, revision);
    assert.equal(alpha.modified, false);
    assert.equal(bytes('alpha.txt'), before);
    assert.equal(bytes('crlf.txt'), crlf);
    assert.equal(bytes('src/beta.rs'), beta + '// other writer\n');
    assert.deepEqual(writes, []);
    Ed.undoStep(alpha);
    assert.equal(alpha.text, before.slice(1), 'the next undo is from before grep');
    Ed.redoStep(alpha);
  } finally {
    L.call('remove-hook!', [L.intern('find-file-hook'), hook]);
    if (editing()) await keys('C-c C-k');
  }
});

test('mixed line ends and a BOM survive editing a visitor and saving normally', async () => {
  tree();
  fs.writeFileSync(at('mixed.txt'), 'lf\nneedle crlf\r\nneedle lf\n');
  fs.writeFileSync(at('bom.txt'), '﻿needle first\nsecond\n');
  await grep(`${CMD} mixed.txt`);
  await keys('C-c C-p');
  setRow('mixed.txt:2:1:', 'pin crlf'); setRow('mixed.txt:3:1:', 'pin lf');
  await finish();
  assert.equal(bytes('mixed.txt'), 'lf\nneedle crlf\r\nneedle lf\n');
  assert.deepEqual(writes, []);
  await save(visitor('mixed.txt'));
  assert.deepEqual(writes, [at('mixed.txt')]);
  assert.equal(bytes('mixed.txt'), 'lf\npin crlf\r\npin lf\n');
  await grep(`${CMD} bom.txt`); await keys('C-c C-p');
  assert.equal(glines()[lineOf('bom.txt:')], 'bom.txt:1:4:\\ufeffneedle first');
  setRow('bom.txt:1:4:\\ufeff', 'pin first');
  await finish();
  assert.equal(bytes('bom.txt'), '﻿needle first\nsecond\n');
  assert.deepEqual(writes, [at('mixed.txt')]);
  await save(visitor('bom.txt'));
  assert.deepEqual(writes, [at('mixed.txt'), at('bom.txt')]);
  assert.equal(bytes('bom.txt'), '﻿pin first\nsecond\n');
});

test('no editing while the grep runs, nor in *compilation*; C-c C-c with no change writes nothing', async () => {
  tree();
  Ed.deleteOtherWindows(); Ed.setWindowBuffer(Ed.getBufferCreate('*scratch-grep*'));
  const c = await Ed.compile.grep(`sleep 0.1; ${CMD}`, T); report = c.buffer;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === gbuf()));
  await assert.rejects(Promise.resolve().then(() => L.call('grep-change-to-grep-edit-mode', [])), (e: unknown) => /still running/.test(Ed.errorText(e)));
  assert.equal(gbuf().readOnly, true);
  await c.exit;
  const k = await Ed.compile.start('true', T); await k.exit;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === k.buffer));
  assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), (e: unknown) => /Not a grep's output/.test(Ed.errorText(e)));
  await grep();
  await keys('C-c C-p'); writes.length = 0;
  await keys('C-c C-c');
  assert.equal(E.echo, '(No source changes to apply)'); assert.deepEqual(writes, []); assert.equal(gbuf().readOnly, true);
  assert.ok(!E.prompt);
  assert.deepEqual(visitors(), []);
});

test('rg --vimgrep rows of one line: one changed edits the visitor, two changed differently refuse it', async () => {
  tree();
  fs.writeFileSync(at('alpha.txt'), 'needle and needle\n');
  await grep('rg --vimgrep --sort=path needle alpha.txt');
  assert.deepEqual(glines().slice(4, 6), ['alpha.txt:1:1:needle and needle', 'alpha.txt:1:12:needle and needle']);
  await keys('C-c C-p');
  setRow('alpha.txt:1:1:', 'pin and needle'); setRow('alpha.txt:1:12:', 'needle and pin');
  await keys('C-c C-c');
  assert.match(E.echo, /two rows of its line 1 were changed to different texts/);
  assert.equal(bytes('alpha.txt'), 'needle and needle\n');
  assert.deepEqual(visitors(), [], 'ambiguous rows do not visit the source');
  setRow('alpha.txt:1:12:', 'needle and needle');
  await finish();
  applied(1, 1);
  assert.equal(visitor('alpha.txt').text, 'pin and needle\n');
  assert.equal(bytes('alpha.txt'), 'needle and needle\n');
  assert.deepEqual(writes, []);
  assert.deepEqual(glines().slice(4, 6), ['alpha.txt:1:1:pin and needle', 'alpha.txt:1:12:pin and needle'], 'the other row of the line shows the applied text');
});

test('Latin-1 search edits keep the file encoding and refuse an unencodable replacement', async () => {
  tree();
  const latin = Buffer.concat([Buffer.from('needle readable\nneedle '), Buffer.from([0xe9, 0x0a])]);
  fs.writeFileSync(at('latin.txt'), latin);
  await grep('rg -nSH --no-heading --column needle latin.txt');
  assert.deepEqual(glines().slice(4, 6), ['latin.txt:1:1:needle readable', 'latin.txt:2:1:needle é']);
  await keys('C-c C-p');
  setRow('latin.txt:1:1:', 'needle edited');
  setRow('latin.txt:2:1:', 'needle €');
  await keys('C-c C-c');
  if (E.prompt) await accept();
  assert.match(E.echo, /not encodable in Latin-1/);
  assert.deepEqual(fs.readFileSync(at('latin.txt')), latin);
  assert.deepEqual(visitors(), []);
  setRow('latin.txt:2:1:', 'needle à');
  await finish();
  applied(2, 1);
  const b = visitor('latin.txt');
  assert.equal(b.text, 'needle edited\nneedle à\n');
  assert.deepEqual(fs.readFileSync(at('latin.txt')), latin);
  assert.deepEqual(writes, []);
  await save(b);
  assert.deepEqual(writes, [at('latin.txt')]);
  assert.deepEqual(fs.readFileSync(at('latin.txt')), Buffer.from('needle edited\nneedle à\n', 'latin1'));
});

test('structured file names and line text round-trip independently of escaped display', async () => {
  tree();
  const name = 'chapter:2:notes\nmore.txt';
  fs.writeFileSync(at(name), 'needle\tlast\rpart \x1b[0m \\r'); // intentionally no final newline
  const prefix = 'chapter:2:notes\\x0amore.txt:1:1:';
  await grep("rg --column -F -e 'needle' --sort path");
  assert.equal(glines()[lineOf(prefix)], prefix + 'needle\\tlast\\rpart \\x1b[0m \\\\r');
  await keys('C-c C-p');
  setRow(prefix, 'invalid\\x0aescape');
  writes.length = 0;
  await keys('C-c C-c');
  assert.match(E.echo, /invalid display escape/);
  assert.deepEqual(writes, []);
  setRow(prefix, 'new\\tlast\\rpart \\x1b[0m \\\\r');
  await finish();
  const b = visitor(name);
  assert.equal(b.text, 'new\tlast\rpart \x1b[0m \\r');
  assert.equal(bytes(name), 'needle\tlast\rpart \x1b[0m \\r');
  assert.deepEqual(writes, []);
  await save(b);
  assert.deepEqual(writes, [at(name)]);
  assert.equal(bytes(name), 'new\tlast\rpart \x1b[0m \\r');
});

test('a host with no byte-path support refuses non-UTF-8 filenames', async () => {
  tree();
  const file = Buffer.concat([Buffer.from(at('note-')), Buffer.from([0xff])]);
  fs.writeFileSync(file, 'needle in file\n');
  await grep('rg -F "needle in file"');
  assert.match(gbuf().text, /Match skipped: filename is not representable/);
  assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), /No editable rows/);
  assert.equal(gbuf().readOnly, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'needle in file\n');
});

test('a byte-capable host edits the original raw filename, not a similar UTF-8 spelling', async () => {
  tree();
  const file = rawName(at('note-\udcff'));
  const other = at('note-ÿ');
  fs.writeFileSync(file, 'needle here\n');
  fs.writeFileSync(other, 'needle here\n');
  pathFromBytes = bytes => Buffer.from(bytes).toString('latin1').replace(/ÿ/g, '\udcff');
  try {
    await grep('rg -F "needle here"');
    await keys('C-c C-p');
    setRow('note-\\udcff:1:', 'edited');
    await finish();
    applied(1, 1);
    const b = visitor('note-\udcff');
    assert.equal(b.text, 'edited\n');
    assert.equal(fs.readFileSync(file, 'utf8'), 'needle here\n');
    assert.deepEqual(writes, []);
    await save(b);
    assert.deepEqual(writes, [at('note-\udcff')]);
    assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
    assert.equal(fs.readFileSync(other, 'utf8'), 'needle here\n');
  } finally { pathFromBytes = undefined; }
});

test('shell pipelines and incomplete structured searches remain read-only', async () => {
  tree();
  await grep('rg -nH -F needle alpha.txt | cat');
  assert.ok(glines().includes('alpha.txt:2:old needle one'));
  assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), /read-only/);
  const spawn = proc.spawn;
  proc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
    if (kind === 'exit' && typeof data !== 'string') on(kind, { ...data, stdoutComplete: false });
    else on(kind, data);
  });
  try {
    await grep();
    assert.ok(glines().includes('alpha.txt:2:5:old needle one'));
    assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), /read-only/);
  } finally { proc.spawn = spawn; }
  assert.equal(bytes('alpha.txt'), 'first line\nold needle one\nmiddle\nold needle two\nlast\n');
});

test('a stale draft cannot finish after a different search takes over', async () => {
  tree(); await grep();
  const old = gbuf();
  await keys('C-c C-p'); setRow('alpha.txt:2:5:', 'old draft');
  await grep();
  assert.notEqual(gbuf(), old);
  Ed.setWindowBuffer(old);
  writes.length = 0;
  await keys('C-c C-c');
  assert.match(E.echo, /stale|owned/i);
  assert.deepEqual(writes, []);
  assert.match(bytes('alpha.txt'), /old needle one/);
  await keys('C-c C-k');
});

test('rerunning a grep refuses an output buffer with unsaved rows', async () => {
  tree(); await grep();
  const before = gbuf();
  await keys('C-c C-p');
  before.pt = before.text.indexOf('old needle one');
  Ed.insertText(before, 'unsaved edition: ');
  assert.equal(before.modified, true);
  const oldText = before.text, calls = proc.calls.length;
  await keys('g r');
  assert.match(E.echo, /owned|changed|output/i); assert.equal(proc.calls.length, calls);
  assert.equal(before.text, oldText);
  assert.equal(before.modified, true);
  assert.equal(editing(), true);
  assert.match(bytes('alpha.txt'), /old needle one/);
  await keys('C-c C-k');
});

test('a stale row in a multi-file finish leaves every file and every visiting buffer unchanged', async () => {
  tree();
  const alpha = await Ed.openLocalFile(at('alpha.txt'), false), beta = await Ed.openLocalFile(at('src/beta.rs'), false);
  try {
    await grep();
    await keys('C-c C-p');
    setRow('alpha.txt:2:5:', 'would be published');
    setRow('src/beta.rs:2:9:', 'would be stale');
    await keys('C-c C-c');
    assert.ok(E.prompt, E.echo);
    fs.appendFileSync(at('src/beta.rs'), '// other writer\n');
    const before = alpha.text, revision = alpha.ver;
    await accept();
    assert.match(E.echo, /changed|stale/i);
    assert.equal(bytes('alpha.txt'), before);
    assert.equal(alpha.text, before);
    assert.equal(alpha.ver, revision);
    assert.equal(alpha.modified, false);
    assert.equal(gbuf().readOnly, false);
    assert.deepEqual(writes, []);
  } finally { if (editing()) await keys('C-c C-k'); }
});

test('deleting a whole row keeps the later row attached to its original source line', async () => {
  tree(); await grep(); await keys('C-c C-p');
  const b = gbuf(); b.pt = b.text.indexOf('alpha.txt:2:5:');
  await keys('d d');
  assert.ok(!b.text.includes('alpha.txt:2:5:'));
  b.pt = b.text.indexOf('crlf.txt:2:1:'); await keys('d d');
  assert.ok(!b.text.includes('crlf.txt:2:1:'));
  setRow('alpha.txt:4:5:', 'still the fourth source line');
  await finish();
  assert.equal(visitor('alpha.txt').text, 'first line\nold needle one\nmiddle\nstill the fourth source line\nlast\n');
  assert.deepEqual(visitors().map(b => b.file), [at('alpha.txt')], 'a file with only deleted rows is not visited');
  assert.equal(bytes('alpha.txt'), 'first line\nold needle one\nmiddle\nold needle two\nlast\n');
  assert.deepEqual(writes, []);
});

test('a split plus a join does not become two unchanged row boundaries merely because the count matches', async () => {
  tree(); await grep(); await keys('C-c C-p');
  const b = gbuf(), start = b.text.indexOf('old needle one');
  Ed.editText(b, start + 3, 0, '\n');
  const end = b.text.indexOf('\n', b.text.indexOf('old needle two'));
  Ed.editText(b, end, 1, '');
  setRow('src/beta.rs:2:9:', 'must not publish');
  const draft = b.text;
  try {
    await keys('C-c C-c');
    assert.match(E.echo, /split or joined/);
    assert.equal(b.text, draft, 'refusal preserves the draft');
    assert.equal(bytes('alpha.txt'), 'first line\nold needle one\nmiddle\nold needle two\nlast\n');
    assert.equal(bytes('crlf.txt'), 'top\r\nneedle in crlf\r\nbottom\r\n');
    assert.equal(bytes('src/beta.rs'), 'fn main() {\n    let needle = 1;\n}\n');
    assert.deepEqual(visitors(), [], 'ambiguous row boundaries do not visit any source');
  } finally { if (editing()) await keys('C-c C-k'); }
});

test('a same-text inode swapped after inventory cannot become a write target', async t => {
  tree();
  const file = at('alpha.txt'), original = bytes('alpha.txt'), actual = proc.spawn;
  const spy = t.mock.method(proc, 'spawn', (...args: Parameters<FakeProc['spawn']>) => {
    if (args[0][0] === 'sh') {
      fs.renameSync(file, file + '.old');
      fs.writeFileSync(file, original);
    }
    return actual(...args);
  });
  await grep(`${CMD} alpha.txt`); spy.mock.restore();
  await keys('C-c C-p'); setRow('alpha.txt:2:5:', 'would be applied to another inode');
  writes.length = 0;
  try {
    await keys('C-c C-c');
    assert.match(E.echo, /changed|stale/i);
    assert.deepEqual(writes, []);
    assert.equal(bytes('alpha.txt'), original);
  } finally { if (editing()) await keys('C-c C-k'); }
});

test('structured rg cannot grant write authority for an explicit outside or linked path', async () => {
  tree();
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'outside needle\n');
  fs.symlinkSync(outside, at('alias.txt'));
  await grep(`${CMD} alias.txt '${outside}'`);
  assert.match(gbuf().text, /outside needle/);
  assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), /no row has a checked source/);
  assert.equal(bytes('alias.txt'), 'outside needle\n');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside needle\n');
});

test('typing no at the review leaves the draft and source untouched', async () => {
  tree(); await grep(); await keys('C-c C-p');
  setRow('alpha.txt:2:5:', 'reviewed replacement');
  const draft = gbuf().text, original = bytes('alpha.txt');
  writes.length = 0;
  try {
    await keys('C-c C-c');
    assert.ok(E.prompt, E.echo);
    Ed.feedKey('n', true); await Ed.whenIdle();
    assert.equal(gbuf().text, draft);
    assert.equal(editing(), true);
    assert.deepEqual(writes, []);
    assert.equal(bytes('alpha.txt'), original);
    assert.deepEqual(visitors(), []);
  } finally { if (editing()) await keys('C-c C-k'); }
});

test('declining a review of more than 100 unopened targets runs no visit hooks', async () => {
  tree();
  const names = Array.from({ length: 101 }, (_, i) => `bulk-${i}.log`);
  for (const name of names) fs.writeFileSync(at(name), 'needle\n');
  const visited: string[] = [];
  const hook = () => { if (E.current.file?.startsWith(T + '/')) visited.push(E.current.file); };
  L.call('add-hook!', [L.intern('find-file-hook'), hook]);
  try {
    await grep(`${CMD} -g '*.log'`); await keys('C-c C-p');
    for (const name of names) setRow(`${name}:1:1:`, 'replacement');
    const draft = gbuf().text;
    await review();
    assert.match(E.prompt, /\b101 unopened files\b/i);
    assert.deepEqual(visitors(), []);
    assert.deepEqual(visited, []);
    Ed.feedKey('n', true); await Ed.whenIdle();
    assert.equal(gbuf().text, draft);
    assert.equal(editing(), true);
    assert.equal(E.win, gbuf());
    assert.deepEqual(visitors(), []);
    assert.deepEqual(visited, []);
    assert.deepEqual(writes, []);
    assert.ok(names.every(name => bytes(name) === 'needle\n'));
  } finally {
    L.call('remove-hook!', [L.intern('find-file-hook'), hook]);
    if (editing()) await keys('C-c C-k');
  }
});
