// Scheme Dired on the desktop program's own files (host.files.tree): the Node host
// with a stand-in for host-native.ts's files over a real directory. The natives themselves are tested by
// native/tests.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { checkedLocalFiles } from './checked-local-files.mts';

type EdwinCore = any; // any: Edwin's core (src) is outside this program's types

const require = createRequire(import.meta.url);
const { createHost, loadEdwin, memoryStorage } = require('../src/host-node.cts');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-dired-local-')));
const HOME = path.join(root, 'home'), CWD = path.join(HOME, 'proj');
/* The temporary directory, as host.files.temp gives it: its listings never follow it. */
const TEMP = path.join(HOME, 'tmpdir');
const at = (p: string) => path.join(HOME, p);
const put = (p: string, text = 'x\n') => { fs.mkdirSync(path.dirname(at(p)), { recursive: true }); fs.writeFileSync(at(p), text); };
for (const d of ['proj/sub/deep', 'proj/empty', 'other']) fs.mkdirSync(at(d), { recursive: true });
put('proj/a.txt', 'ay\n'); put('proj/b.txt', 'bee\n'); put('proj/sub/in.txt', 'inside\n'); put('proj/sub/deep/d.txt');
fs.symlinkSync('a.txt', at('proj/link')); fs.symlinkSync('sub', at('proj/sublink'));

/* host.files as host-native.ts shapes it, over node:fs. */
let readdirs = 0, lstats = 0;
let localSshProbes = 0;
let projectListed: (() => void) | undefined;
const resolve = (n: string) => {
  if (n.startsWith('/ssh:')) { localSshProbes++; assert.fail(`local filesystem received SSH path ${n}`); }
  return n === '~' ? HOME : n.startsWith('~/') ? path.join(HOME, n.slice(2)) : path.resolve(CWD, n);
};
const truename = (n: string) => { const p = resolve(n); try { return fs.realpathSync(p); } catch (e) { try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch (e2) { return p; } } };
const directoryId = (st: fs.BigIntStats) => `${st.dev}:${st.ino}:${st.ctimeNs}`;
type ListedGuard = { parentIdentity: string; entryRevision: string };
function checkListed(src: string, guard?: ListedGuard) {
  if (guard && (directoryId(fs.statSync(path.dirname(src), { bigint: true })) !== guard.parentIdentity ||
      directoryId(fs.lstatSync(src, { bigint: true })) !== guard.entryRevision)) throw new Error('Listed directory changed');
}
const files = {
  resolve, truename, cwd: CWD,
  label: (p: string) => (p.startsWith(CWD + '/') ? p.slice(CWD.length + 1) : p.startsWith(HOME + '/') ? '~/' + p.slice(HOME.length + 1) : p),
  read(n: string) { try { return fs.readFileSync(resolve(n), 'utf8'); } catch (e) { return null; } },
  async preview(n: string) { throw new Error('Unexpected file preview in Dired: ' + n); },
  write(n: string, t: string) { fs.writeFileSync(resolve(n), t); },
  remove(n: string) { fs.rmSync(resolve(n), { force: true }); },
  list: () => [] as string[],
  async projectFiles(dir: string | null, publish: (names: string[], count: number, revisions?: string[]) => void,
                     _register: unknown, _discover = false, checked = false) {
    const root = resolve(dir ?? CWD);
    let count = 0;
    for await (const entry of await fs.promises.opendir(root, { recursive: true })) {
      if (!entry.isFile()) continue;
      const name = path.join(entry.parentPath, entry.name);
      if (checked) publish([name], ++count, [directoryId(await fs.promises.stat(name, { bigint: true }))]);
      else publish([files.label(name)], ++count);
    }
    projectListed?.();
    if (checked) return { root, rootIdentity: directoryId(await fs.promises.stat(root, { bigint: true })) };
  },
  exists: (n: string) => fs.existsSync(resolve(n)),
  /* a file's stamp, null for a directory, as host-native.ts: global-auto-revert-mode looks where there is one */
  stamp(n: string) { try { const s = fs.statSync(resolve(n), { bigint: true }); return s.isDirectory() ? null : `${s.ino}:${s.mtimeNs}:${s.size}`; } catch (e) { return null; } },
  temp: [TEMP],
  tree: {
    entry(p: string) {
      lstats++;
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch (e) { return null; }
      const e: { kind: string; size: number; mtime: number; mode: number; target?: string; dir?: boolean; revision: string; referent?: string } =
        { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777,
          revision: directoryId(fs.lstatSync(p, { bigint: true })) };
      const target = fs.statSync(p, { bigint: true, throwIfNoEntry: false });
      if (target) e.referent = directoryId(target);
      if (e.kind === 'link') { e.target = fs.readlinkSync(p); try { if (fs.statSync(p).isDirectory()) e.dir = true; } catch (err) { /* dangling */ } }
      return e;
    },
    names(d: string, limit = Infinity) {
      readdirs++;
      const entries: string[] = [], directory = fs.opendirSync(d, { bufferSize: 1 });
      try { let e; while (entries.length < limit && (e = directory.readSync())) entries.push(e.name); }
      finally { directory.closeSync(); }
      return entries;
    },
    list(d: string, _listed?: unknown, _spelling?: string, limit?: number) {
      const identity = directoryId(fs.lstatSync(d, { bigint: true }));
      return { names: this.names(d, limit), identity };
    },
    async readListed(p: string, expected: { parentIdentity: string; entryRevision: string; referent?: string }) {
      const fd = fs.openSync(p, 'r');
      try {
        if (directoryId(fs.statSync(path.dirname(p), { bigint: true })) !== expected.parentIdentity ||
            directoryId(fs.lstatSync(p, { bigint: true })) !== expected.entryRevision ||
            directoryId(fs.fstatSync(fd, { bigint: true })) !== expected.referent) throw new Error('Listed directory changed');
        const { text, ...format } = globalThis.EdFileCodec.decode(fs.readFileSync(fd));
        return { rope: new (Ed.E.current.rope.constructor)(text), format, revision: expected.referent };
      } finally { fs.closeSync(fd); }
    },
    preflight(op: string, src: string, dst: string | null, guard: ListedGuard) {
      checkListed(src, guard);
      if (op !== 'copy') fs.accessSync(path.dirname(src), fs.constants.W_OK | fs.constants.X_OK);
      else if (!fs.lstatSync(src).isSymbolicLink()) fs.accessSync(src, fs.constants.R_OK);
      if (dst !== null) fs.accessSync(path.dirname(dst), fs.constants.W_OK | fs.constants.X_OK);
    },
    rename(src: string, dst: string, guard?: ListedGuard) {
      checkListed(src, guard);
      if (fs.lstatSync(dst, { throwIfNoEntry: false })) throw new Error('destination exists');
      fs.renameSync(src, dst);
    },
    copy(src: string, dst: string, guard?: ListedGuard) {
      checkListed(src, guard);
      fs.cpSync(src, dst, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    },
    removeAt(dir: string, identity: string, name: string, recursive: boolean, guard?: ListedGuard) {
      const st = fs.lstatSync(dir, { bigint: true });
      if (!st.isDirectory() || directoryId(st) !== identity) throw new Error('Listed directory changed');
      const p = path.join(dir, name);
      checkListed(p, guard);
      if (!fs.lstatSync(p).isDirectory()) fs.unlinkSync(p);
      else if (recursive) fs.rmSync(p, { recursive: true });
      else {
        try { fs.rmdirSync(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOTEMPTY') return { deleted: false, identity }; throw e; }
      }
      return { deleted: true, identity: directoryId(fs.lstatSync(dir, { bigint: true })) };
    },
    mkdir: (p: string) => { fs.mkdirSync(p, { recursive: true }); },
  },
};

const host = createHost({ storage: memoryStorage(), workers: false });
host.files = files;
host.dirs = { home: HOME, cwd: CWD, config: path.join(HOME, '.config/edwin'), state: path.join(HOME, '.local/state/edwin') };
const mode = process.env.EDWIN_DIRED_TEST_MODE === 'gen' ? 'gen' : 'direct';
const Ed: EdwinCore = loadEdwin(host, { mode });
Ed.boot({ host });
await Ed.whenIdle();
const E = Ed.E, L = (globalThis as unknown as { L: EdwinCore }).L;
const ev = (src: string) => { L.resetOps(); return L.evalText(src); };
/* The look runs by hand: the timer never fires. */
ev('(set! auto-revert-interval 3600)');
const frame = Ed.makeFrame(null, { backend: { tty: true, size: () => ({ cols: 100, rows: 30 }), draw: () => {} } });
frame.focused = true;

const feed = async (ks: string[]) => { for (const k of ks) Ed.feedKey(k, true); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch)));
const messages = (): string => Ed.getBuffer('*Messages*').text;
const cur = () => E.current;
const listedDir = () => L.call('buffer-directory', [cur()]);
const NAME = 38;
const names = (): string[] => cur().text.split('\n').slice(1, -1).map((l: string) => l.slice(NAME));
const goTo = (name: string) => { const b = cur(), i = names().indexOf(name); assert.ok(i >= 0, `${name} is listed: ${names()}`); b.pt = Ed.lineStartB(b, i + 2) + NAME; };
async function dired(p: string) { E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current); await keys('SPC f d'); assert.ok(E.mini, 'the minibuffer asks for a directory'); await type(`~/${p}/`); await keys('RET'); }

after(() => { ev('(global-auto-revert-mode 0)'); fs.rmSync(root, { recursive: true, force: true }); });

test('SPC f d starts in the working directory; RET visits a file as a buffer of the program, - goes up', async () => {
  E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
  await keys('SPC f d');
  assert.equal(E.minibuf.text, '~/proj/');
  await keys('RET');
  const b = cur();
  assert.equal(b.mode, 'dired-mode'); assert.equal(b.name, '~/proj/');
  assert.deepEqual(names(), ['empty', 'sub', 'sublink -> sub', 'a.txt', 'b.txt', 'link -> a.txt']);
  goTo('b.txt'); await keys('RET');
  assert.equal(cur().file, at('proj/b.txt')); assert.equal(cur().text, 'bee\n');
  await keys('C-x C-j');
  assert.equal(cur().name, '~/proj/', 'dired-jump lists the file\'s directory');
  await keys('-');
  assert.equal(cur().name, '~/');
  assert.deepEqual(names(), ['other', 'proj']);
});

test('find-file answers a file with its buffer at once, and lists a directory', async () => {
  const b = L.call('find-file', ['a.txt']);
  assert.equal(b.file, at('proj/a.txt'), 'a buffer, not a promise: callers set its mode and point');
  const fresh = L.call('find-file', ['~/other/new.txt']);
  assert.equal(fresh.file, at('other/new.txt')); assert.equal(fresh.text, '');
  assert.equal(L.call('find-file', ['sub']), L.UNSPEC);
  await Ed.whenIdle();
  assert.equal(cur().mode, 'dired-mode'); assert.equal(cur().name, '~/proj/sub/');
  E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
  await keys('SPC f f');
  assert.equal(E.minibuf.text, '~/proj/');
  await type('su'); await keys('TAB TAB');
  assert.equal(E.minibuf.text, '~/proj/sub/');
  await type('in.txt'); await keys('RET');
  assert.equal(cur().file, at('proj/sub/in.txt'));
});

for (const [caller, body] of [
  ['ordinary command', '(test-open-directory)'],
  ['call-interactively', "(call-interactively 'dired-jump)"],
  ['frame timer', '(test-open-directory)'],
  ['find-file-hook', '(test-open-directory)'],
]) {
  test(`${mode}: ${caller} defers Dired until the caller returns`, { timeout: 5000 }, async () => {
    const delivered = Promise.withResolvers<void>();
    L.D('test-dired-delivered', '', '', () => { delivered.resolve(); return false; });
    ev(`(define test-dired-return #f)
        (define test-dired-before #f)
        (define test-dired-after #f)
        (define (test-open-directory) (dired ${JSON.stringify(CWD)}))
        (define-command (test-dired-caller)
          (unwind-protect
            (begin
              (set! test-dired-before (current-buffer))
              (set! test-dired-return ${body})
              (set! test-dired-after (current-buffer)))
            (test-dired-delivered)))
        (global-set-key "<f16>" 'test-dired-caller)`);
    try {
      Ed.setWindowBuffer(L.call('find-file', ['a.txt']));
      if (caller === 'frame timer') {
        ev('(run-with-timer 0 #f test-dired-caller)');
        await delivered.promise;
      } else if (caller === 'find-file-hook') {
        put('proj/test-hook.txt');
        ev("(add-hook! 'find-file-hook test-dired-caller)");
        L.call('find-file', ['test-hook.txt']);
      } else Ed.feedKey('<f16>');
      await Ed.whenIdle();
      assert.equal(cur().mode, 'dired-mode', E.echo);
      assert.equal(listedDir(), CWD);
      assert.equal(ev('test-dired-return'), L.UNSPEC);
      assert.equal(ev('test-dired-before'), ev('test-dired-after'));
    } finally {
      ev("(remove-hook! 'find-file-hook test-dired-caller)");
      if (caller === 'find-file-hook') fs.rmSync(at('proj/test-hook.txt'));
    }
  });
}

test('find-file reports unreadable directories without returning a Promise', async () => {
  const directory = at('other/unreadable'), list = files.tree.list;
  fs.mkdirSync(directory);
  // Inject EACCES at readdir, not stat, so this also tests correctly as root.
  files.tree.list = function (p) {
    if (p === directory) throw new Error('EACCES: cannot list unreadable directory');
    return list.call(this, p);
  };
  try {
    const form = `(find-file ${JSON.stringify(directory)})`;
    const result = ev(form);
    if (result instanceof Promise) await result.catch(() => {}); // Keep the red test isolated.
    await Ed.whenIdle();
    assert.equal(result, L.UNSPEC);
    assert.match(E.echo, /EACCES: cannot list unreadable directory/);
    ev(`(define-command (test-wait-find-directory)
          (guard (e (else (error-message e))) ${form} "not caught"))
        (set-command-cooperative! 'test-wait-find-directory)`);
    assert.match(await Ed.callInteractively(L.intern('test-wait-find-directory')), /EACCES: cannot list unreadable directory/);
  } finally { files.tree.list = list; }
});

test('delete: a file after y, a directory with contents after a typed yes', async () => {
  put('proj/gone.txt'); put('proj/full/x.txt');
  await dired('proj');
  goTo('gone.txt'); await keys('D'); await keys('y');
  assert.equal(fs.existsSync(at('proj/gone.txt')), false);
  goTo('full'); await keys('D'); await keys('y');
  assert.ok(E.mini, 'a directory that is not empty asks again');
  await type('no'); await keys('RET');
  assert.equal(fs.existsSync(at('proj/full/x.txt')), true);
  goTo('full'); await keys('D'); await keys('y'); await type('yes'); await keys('RET');
  assert.equal(fs.existsSync(at('proj/full')), false);
  goTo('link -> a.txt'); await keys('D'); await keys('y');
  assert.equal(fs.existsSync(at('proj/a.txt')), true, 'a link goes, its target stays');
  assert.equal(names().includes('link -> a.txt'), false);
});

test('a stale local listing does not delete an identically named file from a replaced directory', async () => {
  put('stale/inbox/report.txt', 'shown\n');
  put('stale/archive/report.txt', 'not shown\n');
  await dired('stale/inbox');
  goTo('report.txt'); await keys('d x');
  assert.match(E.prompt, /Delete report.txt/);
  fs.renameSync(at('stale/inbox'), at('stale/old'));
  fs.symlinkSync('archive', at('stale/inbox'));
  await keys('y');
  assert.match(messages(), /Listed directory changed/);
  assert.equal(fs.readFileSync(at('stale/archive/report.txt'), 'utf8'), 'not shown\n');
  assert.equal(fs.readFileSync(at('stale/old/report.txt'), 'utf8'), 'shown\n');
});

test(`${mode}: filtered flag targets are the matching directory rows`, async () => {
  put('flag-filter/a\nb'); put('flag-filter/name');
  await Ed.callWithEditorIO(L.intern('dired'), [at('flag-filter')]);
  goTo('a\\nb'); await keys('d'); goTo('name'); await keys('d');
  await keys('f'); await type('n'); await keys('RET');
  assert.deepEqual(names(), ['name']);
  assert.deepEqual(Array.from(ev('(list->vector (map (lambda (row) (vector-ref row 0)) (dired-flagged)))')), names());
});

test(`${mode}: a listed visit passes its identity to the reader before publication`, async () => {
  put('read-boundary/file.txt');
  const original = Ed.host.files;
  let bytesRead = false;
  Ed.host.files = { ...files, tree: { ...files.tree, entry(p: string) {
    const e = files.tree.entry(p);
    return e && { ...e, revision: e.kind === 'dir' ? directoryId(fs.statSync(p, { bigint: true })) : 'listed',
      referent: 'listed' };
  }, async readListed(_p: string, expected: { referent?: string; parentIdentity: string; entryRevision: string }) {
    // The operation sees a different object than the metadata probe. No actual file is changed.
    if (expected.entryRevision === 'listed' && expected.parentIdentity === directoryId(fs.statSync(at('read-boundary'), { bigint: true }))
        && expected.referent !== 'opened') throw new Error('Listed directory changed');
    bytesRead = true;
    return { rope: new (Ed.E.current.rope.constructor)('fixture'), format: globalThis.EdFileCodec.decode(new Uint8Array()), revision: 'opened' };
  } } };
  try {
    await Ed.callWithEditorIO(L.intern('dired'), [at('read-boundary')]);
    const b = cur();
    await assert.rejects(Ed.callWithEditorIO(L.intern('dired-find-file'), []), /Listed directory changed/);
    assert.equal(bytesRead, false);
    assert.equal(cur(), b);
    await keys('SPC f f'); await type('file.txt'); await keys('RET');
    assert.equal(cur(), b, 'find-file consumes the checked picker receipt, not its spelling');
    assert.equal(bytesRead, false);
  } finally { Ed.host.files = original; }
});

test(`${mode}: a reused file name is not an authority to open its replacement`, async () => {
  put('stale-file/report.txt', 'old');
  await Ed.callWithEditorIO(L.intern('dired'), [at('stale-file')]);
  const b = cur(), before = b.text, pt = b.pt;
  const p = at('stale-file/report.txt'), stamp = fs.statSync(p);
  fs.renameSync(p, at('stale-file/old'));
  fs.writeFileSync(p, 'new'); fs.utimesSync(p, stamp.atime, stamp.mtime);
  await assert.rejects(Ed.callWithEditorIO(L.intern('dired-find-file'), []), /changed|stale/i);
  assert.equal(cur(), b); assert.equal(b.text, before); assert.equal(b.pt, pt);
});

test(`${mode}: a stale second mark refuses the batch without deleting the first`, async () => {
  put('stale-marks/a'); put('stale-marks/b');
  await Ed.callWithEditorIO(L.intern('dired'), [at('stale-marks')]);
  goTo('a'); await keys('m m D');
  put('stale-marks/b', 'external edit'); // The parent identity and first file are still valid.
  await keys('y');
  assert.match(messages(), /Listed directory changed/);
  assert.equal(fs.readFileSync(at('stale-marks/a'), 'utf8'), 'x\n');
});

for (const key of ['C', 'R']) test(`${mode}: ${key} preflights the occupied second destination`, async () => {
  const dir = `batch-${key}`;
  put(`${dir}/a`, 'first'); put(`${dir}/b`, 'second'); put(`${dir}/out/b`, 'occupied');
  await dired(dir);
  goTo('a'); await keys('m m');
  const b = cur(), stream = ev('dired--stream'), ver = b.ver, pt = b.pt;
  await keys(key); await type('out/'); await keys('RET');
  assert.equal(cur(), b); assert.equal(ev('dired--stream'), stream); assert.equal(b.ver, ver); assert.equal(b.pt, pt);
  assert.deepEqual(ev('(list->vector (map (lambda (e) (vector-ref e 0)) (dired-targets)))'), ['a', 'b']);
  assert.deepEqual(fs.readdirSync(at(`${dir}/out`)), ['b']);
  assert.equal(fs.readFileSync(at(`${dir}/out/b`), 'utf8'), 'occupied');
  assert.deepEqual(fs.readdirSync(at(dir)).sort(), ['a', 'b', 'out']);
  assert.match(messages(), /destination exists/);
});

for (const [key, verb] of [['C', 'Copy'], ['R', 'Rename']]) test(`${mode}: ${key} to a name with a trailing slash means a directory`, async () => {
  const dir = `slash-${key}`;
  put(`${dir}/a`, 'first'); put(`${dir}/tree/in`); fs.mkdirSync(at(`${dir}/out`));
  await dired(dir); goTo('a');
  await keys(key); await type('new/'); await keys('RET');
  assert.match(messages(), new RegExp(`${dir}/new is not a directory`));
  assert.deepEqual(fs.readdirSync(at(dir)).sort(), ['a', 'out', 'tree'], `${verb} did not make a file of that name`);
  await keys(key); await type('out/'); await keys('RET');
  assert.equal(fs.readFileSync(at(`${dir}/out/a`), 'utf8'), 'first');
  goTo('tree'); await keys(key); await type('new/'); await keys('RET');
  assert.deepEqual(fs.readdirSync(at(`${dir}/new`)), ['in'], 'a directory can take the name itself');
});

test(`${mode}: a local listing cannot use an unrelated edwind destination as a local path`, async () => {
  const src = 'batch-store', dst = at('other/served-destination');
  put(`${src}/report`, 'source');
  await dired(src); goTo('report');
  const started = Ed.sync.started, served = Ed.hooks.servedPath;
  try {
    Ed.sync.started = true; Ed.hooks.servedPath = (p: string) => p.startsWith(at('other/'));
    await assert.rejects(Ed.callWithEditorIO(L.intern('dired--batch'), [cur(), ev('dired--stream'), ev('(dired-targets)'),
      'Copy', 'Copied', L.intern('copy'), dst, false]), /different file store/);
    assert.equal(fs.existsSync(dst), false);
  } finally { Ed.sync.started = started; Ed.hooks.servedPath = served; }
});

test(`${mode}: a queued quit between copies reports the completed destination`, async () => {
  const dir = 'batch-quit';
  fs.mkdirSync(at(`${dir}/out`), { recursive: true }); put(`${dir}/a`); put(`${dir}/b`);
  await dired(dir);
  const copy = files.tree.copy, before = messages().length;
  files.tree.copy = (src, dst, guard) => {
    copy(src, dst, guard);
    if (path.basename(src) === 'a') Ed.feedKey('C-g', true);
  };
  try { goTo('a'); await keys('m m C'); await type('out/'); await keys('RET'); }
  finally { files.tree.copy = copy; }
  assert.deepEqual(fs.readdirSync(at(`${dir}/out`)), ['a']);
  assert.match(messages().slice(before), /Copied 1 of 2: a -> ~\/batch-quit\/out\/a\n/);
  assert.deepEqual(L.evalText('(list->vector (map (lambda (e) (vector-ref e 0)) (dired-targets)))'), ['b']);
});

test(`${mode}: a late copy refusal reports exact completions and marks only the remaining files`, async () => {
  const dir = 'batch-refusal';
  fs.mkdirSync(at(`${dir}/out`), { recursive: true });
  for (const name of ['a', 'b', 'c']) put(`${dir}/${name}`, name);
  await dired(dir);
  const before = messages().length, copy = files.tree.copy, attempted: string[] = [];
  let announced = '';
  files.tree.copy = (src, dst, guard) => {
    if (!attempted.length) announced = messages().slice(before);
    attempted.push(path.basename(src));
    if (path.basename(src) === 'b') throw new Error('injected refusal');
    copy(src, dst, guard);
  };
  try { goTo('a'); await keys('m m m C'); await type('out/'); await keys('RET'); }
  finally { files.tree.copy = copy; }
  assert.deepEqual(attempted, ['a', 'b']);
  assert.deepEqual(fs.readdirSync(at(`${dir}/out`)), ['a']);
  assert.match(announced, /one at a time.*stop at the first refusal/i);
  assert.match(announced, /a -> ~\/batch-refusal\/out\/a.*b -> ~\/batch-refusal\/out\/b.*c -> ~\/batch-refusal\/out\/c/);
  const after = messages().slice(before);
  assert.match(after, /Copied 1 of 3: a -> ~\/batch-refusal\/out\/a\n/);
  assert.match(after, /injected refusal/);
  assert.deepEqual(L.evalText('(list->vector (map (lambda (e) (vector-ref e 0)) (dired-targets)))'), ['b', 'c']);
});

for (const answer of ['no', 'C-g']) test(`${mode}: ${answer} stops a sequential deletion at its first refusal`, async () => {
  const dir = `batch-delete-${answer}`;
  fs.mkdirSync(at(`${dir}/a`), { recursive: true }); put(`${dir}/b/keep`); put(`${dir}/c`);
  await dired(dir);
  const before = messages().length;
  goTo('a'); await keys('d d d x'); await keys('y');
  assert.match(E.mini.prompt, /b is not empty/);
  if (answer === 'no') { await type(answer); await keys('RET'); }
  else await keys('C-g');
  assert.deepEqual(fs.readdirSync(at(dir)).sort(), ['b', 'c']);
  assert.deepEqual(L.evalText('(list->vector (map (lambda (e) (vector-ref e 0)) (dired-flagged)))'), ['b', 'c']);
  assert.match(messages().slice(before), /Deleted 1 of 3: a\n/);
});

test(`${mode}: even an unchanged hard link in a substituted directory is not the listed route`, async () => {
  put('swap/in/a'); fs.mkdirSync(at('swap/other')); fs.linkSync(at('swap/in/a'), at('swap/other/a'));
  await Ed.callWithEditorIO(L.intern('dired'), [at('swap/in')]);
  const b = cur(); fs.renameSync(at('swap/in'), at('swap/old')); fs.renameSync(at('swap/other'), at('swap/in'));
  await assert.rejects(Ed.callWithEditorIO(L.intern('dired-find-file'), []), /Listed directory changed/);
  assert.equal(cur(), b);
});

test(`${mode}: an unresolved route is refused before any filesystem work`, () => {
  const reads = readdirs, stats = lstats, b = cur();
  for (const route of [CWD, L.call('file-backend', [CWD]), [CWD]])
    assert.throws(() => L.call('view-stream-open', [b, [L.intern('directory'), route, L.intern('dired'), '']]));
  assert.equal(readdirs, reads); assert.equal(lstats, stats);
});

test(`${mode}: a second frame displaying the same buffer cannot reopen its directory route`, () => {
  const b = cur(), route = L.call('resolve-directory-route', [b, CWD]);
  const other = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  try {
    other.focus(); assert.equal(cur(), b);
    assert.throws(() => L.call('view-stream-open', [b, [L.intern('directory'), route, L.intern('dired'), '']]));
  } finally { other.destroy(); frame.focus(); }
});

test(`${mode}: a failed refresh leaves the previous page, marks, and point usable`, async () => {
  put('refresh-failure/a.txt'); put('refresh-failure/b.txt');
  await Ed.callWithEditorIO(L.intern('dired'), [at('refresh-failure')]);
  goTo('a.txt'); await keys('m');
  const b = cur(), text = b.text, pt = b.pt, list = files.tree.list;
  files.tree.list = function () { throw new Error('test readdir failure'); };
  try { await assert.rejects(Ed.callWithEditorIO(L.intern('dired-revert'), []), /test readdir failure/); }
  finally { files.tree.list = list; }
  assert.equal(cur(), b); assert.equal(b.text, text); assert.equal(b.pt, pt);
  await keys('Y'); assert.equal(ev('(current-kill 0)'), at('refresh-failure/a.txt'));
});

test('rename takes the open buffer along and never overwrites; copy, mkdir', async () => {
  put('proj/old.txt', 'old\n');
  const b = L.call('find-file', ['old.txt']);
  assert.equal(b.name, 'old.txt');
  await dired('proj');
  goTo('old.txt'); await keys('R'); await type('new.txt'); await keys('RET');
  assert.equal(fs.readFileSync(at('proj/new.txt'), 'utf8'), 'old\n'); assert.equal(fs.existsSync(at('proj/old.txt')), false);
  assert.equal(b.file, at('proj/new.txt')); assert.equal(b.name, 'new.txt');
  goTo('new.txt'); await keys('R'); await type('b.txt'); await keys('RET');
  assert.match(messages(), /destination exists/);
  assert.equal(fs.readFileSync(at('proj/b.txt'), 'utf8'), 'bee\n');
  /* A directory moves with the buffers under it. */
  const inside = L.call('find-file', ['sub/in.txt']);
  await dired('proj');
  goTo('sub'); await keys('R'); await type('~/other/'); await keys('RET');
  assert.equal(fs.existsSync(at('other/sub/in.txt')), true);
  assert.equal(inside.file, at('other/sub/in.txt'));
  /* Copy a directory: links stay links; into itself is refused. */
  await dired('other');
  goTo('sub'); await keys('C'); await type('copy'); await keys('RET');
  assert.equal(fs.readFileSync(at('other/copy/in.txt'), 'utf8'), 'inside\n');
  goTo('sub'); await keys('C'); await type('sub/inner'); await keys('RET');
  assert.match(messages(), /into itself/);
  assert.equal(fs.existsSync(at('other/sub/inner')), false);
  await keys('+'); await type('made/deeper'); await keys('RET');
  assert.equal(fs.statSync(at('other/made/deeper')).isDirectory(), true);
  await keys('+'); await type('made'); await keys('RET');
  assert.match(messages(), /exists/);
});

const far = fs.statSync('/dev/shm', { throwIfNoEntry: false });
test('file-rename! to another file system says what to do and changes nothing',
  { skip: !far || far.dev === fs.statSync(HOME).dev && 'needs a second file system' }, async t => {
    const dir = fs.mkdtempSync('/dev/shm/edwin-far-'); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    put('proj/far.txt', 'far\n');
    const b = L.call('find-file', [at('proj/far.txt')]), rename = files.tree.rename;
    // The native host's words for EXDEV.
    files.tree.rename = (src, dst, listed) => {
      try { rename(src, dst, listed); } catch (e) { throw e.code === 'EXDEV' ? new Error(`${src}: Invalid cross-device link`) : e; }
    };
    t.after(() => { files.tree.rename = rename; });
    await assert.rejects(Ed.callWithEditorIO(L.intern('file-rename!'), [L.call('file-backend', [HOME]), at('proj/far.txt'), path.join(dir, 'far.txt')]),
      /Cannot rename to another file system; copy it, then delete it/);
    assert.equal(b.file, at('proj/far.txt')); assert.equal(fs.readFileSync(at('proj/far.txt'), 'utf8'), 'far\n'); assert.deepEqual(fs.readdirSync(dir), []);
  });

test('a Dired rename carries the visited revision but does not accept disk changes at the destination', async () => {
  const checked = checkedLocalFiles(CWD, globalThis.EdFileCodec), oldHostFiles = Ed.host.files;
  const guarded = { ...files, ...checked, resolve, truename, label: files.label, tree: {
    ...files.tree,
    rename(src: string, dst: string, guard?: ListedGuard) {
      files.tree.rename(src, dst, guard);
      if (path.basename(src) === 'racing.txt') fs.writeFileSync(dst, 'external\n');
    },
  } };
  const opened = new Set<EdwinCore>();
  Ed.host.files = guarded;
  try {
    for (const [name, moved, changed] of [['clean.txt', 'moved-clean.txt', false], ['racing.txt', 'moved-racing.txt', true]] as const) {
      put(`proj/guarded/${name}`, 'before\n');
      const b = L.call('find-file', [at(`proj/guarded/${name}`)]);
      opened.add(b);
      b.pt = 0; Ed.insertText(b, 'local ');
      await dired('proj/guarded');
      opened.add(cur());
      goTo(name); await keys('R'); await type(moved); await keys('RET');
      assert.equal(b.file, at(`proj/guarded/${moved}`));
      Ed.setWindowBuffer(b);
      ev('(evil-emacs-state)');
      await keys('C-x C-s');
      if (changed) {
        assert.match(E.prompt, /changed on disk/);
        await keys('n');
        assert.equal(fs.readFileSync(b.file, 'utf8'), 'external\n');
        assert.ok(b.modified);
      } else {
        assert.equal(fs.readFileSync(b.file, 'utf8'), 'local before\n', E.echo);
        assert.equal(b.modified, false);
      }
    }
  } finally {
    for (const b of opened) Ed.closeServerBuffer(b);
    Ed.host.files = oldHostFiles;
    fs.rmSync(at('proj/guarded'), { recursive: true, force: true });
  }
});

test('a host whose files are not a tree has no directories', async () => {
  const tree = files.tree;
  delete (files as { tree?: unknown }).tree;
  try {
    E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
    await keys('SPC f d');
    assert.equal(E.mini, null);
    assert.match(messages(), /No directories here/);
  } finally { files.tree = tree; }
});

/* The earlier tests' listings are followed too: gone, the looks count only these. */
const dropListings = () => { for (const x of [...E.buffers]) if (x.mode === 'dired-mode') L.call('kill-buffer', [x]); };

test('a listing follows its directory: a name made or gone elsewhere shows at the next look, marks and point kept', async () => {
  dropListings();
  for (const n of ['a', 'b', 'c']) put(`watched/${n}.txt`);
  await dired('watched');
  const b = cur();
  const look = (): number => L.call('auto-revert-buffers', []);
  await keys('M-x');
  put('watched/d.txt');
  assert.equal(look(), 0, 'a look first attempted inside a prompt is skipped');
  await keys('C-g');
  assert.deepEqual(names(), ['a.txt', 'b.txt', 'c.txt'], 'closing the prompt did not schedule that skipped look');
  assert.equal(look(), 1, 'a newly opened listing already follows its directory');
  await Ed.whenIdle();
  assert.deepEqual(names(), ['a.txt', 'b.txt', 'c.txt', 'd.txt']);
  goTo('a.txt'); await keys('m');
  goTo('b.txt'); await keys('d');
  goTo('d.txt'); await keys('m');
  goTo('c.txt');
  assert.equal(look(), 0, 'nothing changed');
  const before = b.text;
  // Input already in the queue takes priority over a refresh requested by this look.
  Ed.feedKey('M-x');
  put('watched/aa.txt');
  assert.equal(look(), 1);
  await Ed.whenIdle();
  await type('find-fi');
  const prompt = E.mini;
  assert.ok(prompt);
  fs.rmSync(at('watched/d.txt'));
  assert.equal(look(), 0, 'a new look is skipped inside the prompt');
  await Ed.whenIdle();
  assert.equal(E.mini, prompt);
  assert.equal(E.minibuf.text, 'find-fi');
  assert.equal(b.text, before, 'the pending refresh did not run inside the prompt');
  await keys('C-g');
  assert.equal(E.mini, null);
  assert.equal(cur(), b);
  assert.deepEqual(names(), ['a.txt', 'aa.txt', 'b.txt', 'c.txt']);
  const line = (n: string) => cur().text.split('\n')[names().indexOf(n) + 1];
  assert.equal(line('a.txt')[0], '*'); assert.equal(line('b.txt')[0], 'D'); assert.equal(line('aa.txt')[0], ' ');
  const at0 = cur().pt, ls = Ed.lineStartB(cur(), names().indexOf('c.txt') + 2);
  assert.equal(at0, ls + NAME, 'point stays on its entry, which moved down a line');
  assert.equal(look(), 0, 'nothing changed since');
  /* The same names again: a file's own change is not the directory's. */
  fs.writeFileSync(at('watched/a.txt'), 'longer now\n');
  assert.equal(look(), 0);
  /* A listing not shown in a window follows too, and one whose directory is gone stays as it was. */
  E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
  put('watched/e.txt');
  assert.equal(look(), 1); await Ed.whenIdle();
  assert.match(b.text, /e\.txt/);
  fs.rmSync(at('watched'), { recursive: true });
  assert.equal(look(), 0);
  assert.match(b.text, /e\.txt/);
  L.call('kill-buffer', [b]);
});

test('listings under the temporary directory or of a --private session are not followed; the mode off stops them', async () => {
  dropListings();
  fs.mkdirSync(TEMP, { recursive: true });
  await dired('tmpdir');
  put('tmpdir/unseen.txt');
  assert.equal(L.call('auto-revert-buffers', []), 0, 'the temporary directory');
  await Ed.whenIdle();
  assert.deepEqual(names(), []);
  L.call('kill-buffer', [cur()]);
  fs.mkdirSync(at('priv'), { recursive: true });
  host.private = true;
  try { await dired('priv'); } finally { host.private = false; }
  put('priv/unseen.txt');
  assert.equal(L.call('auto-revert-buffers', []), 0, 'a listing opened in a --private session is not followed');
  await Ed.whenIdle();
  assert.deepEqual(names(), []);
  L.call('kill-buffer', [cur()]);
  await dired('priv');
  const b = cur();
  ev('(global-auto-revert-mode 0)');
  put('priv/new.txt');
  assert.equal(L.call('auto-revert-buffers', []), 0, 'the mode off');
  await Ed.whenIdle();
  assert.deepEqual(names(), ['unseen.txt'], 'the new file is not displayed while the mode is off');
  ev('(global-auto-revert-mode 1)');
  assert.equal(L.call('auto-revert-buffers', []), 1); await Ed.whenIdle();
  assert.deepEqual(names(), ['new.txt', 'unseen.txt']);
  L.call('kill-buffer', [b]);
  fs.rmSync(TEMP, { recursive: true }); fs.rmSync(at('priv'), { recursive: true });
});

test('a quiet directory costs a look one lstat and no readdir; a name made in the tick of the read is still seen', async t => {
  dropListings();
  const dir = at('quiet');
  put('quiet/a.txt');
  const stamp = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => stamp);
  const old = new Date(stamp - 60_000); fs.utimesSync(dir, old, old);
  await dired('quiet');
  const look = (): number => L.call('auto-revert-buffers', []);
  assert.equal(look(), 0, 'the first look reads the names, the same');
  const n = readdirs, stats = lstats;
  assert.equal(look(), 0); assert.equal(look(), 0);
  assert.equal(readdirs, n, 'the directory\'s time has not moved and is long past: no readdir');
  assert.equal(lstats - stats, 2, 'one lstat per quiet look');
  put('quiet/b.txt');
  const recent = new Date(stamp);
  fs.utimesSync(dir, recent, recent);
  assert.equal(look(), 1); await Ed.whenIdle();
  assert.ok(names().includes('b.txt'));
  /* Its time is now recent: a name made with the time put back as it was (the same tick) is still caught. */
  const st = fs.statSync(dir);
  put('quiet/c.txt'); fs.utimesSync(dir, st.atime, st.mtime);
  assert.equal(look(), 1); await Ed.whenIdle();
  assert.ok(names().includes('c.txt'));
  goTo('c.txt'); await keys('D'); await keys('y');
  assert.equal(fs.existsSync(at('quiet/c.txt')), false, 'auto-revert refreshed the deletion identity too');
  L.call('kill-buffer', [cur()]);
  fs.rmSync(dir, { recursive: true });
});

test('a listing of 10000 names follows its directory; one cut at 10000 is not followed', async () => {
  dropListings();
  const dir = at('big');
  fs.mkdirSync(dir);
  for (let i = 0; i < 9999; i++) fs.writeFileSync(path.join(dir, `f${i}`), '');
  await dired('big');
  const b = cur(), look = (): number => L.call('auto-revert-buffers', []);
  look();
  fs.writeFileSync(path.join(dir, 'f9999'), '');
  assert.equal(look(), 1); await Ed.whenIdle();
  const first = names()[0];
  assert.ok(names().includes('f0') && names().length <= 64);
  await Ed.callWithEditorIO(L.intern('dired-next-page'), []);
  assert.ok(names().length > 0 && !names().includes(first));
  await Ed.callWithEditorIO(L.intern('dired-previous-page'), []);
  assert.equal(names()[0], first);
  await keys('f'); await type('f9999'); await keys('RET');
  assert.deepEqual(names(), ['f9999'], 'the filter searches beyond the first page');
  fs.writeFileSync(path.join(dir, 'g'), '');
  assert.equal(look(), 1, 'the 10001st name is seen'); await Ed.whenIdle();
  assert.match(b.text, /the first 10000 names; the directory has more/);
  const cut = b.text;
  fs.writeFileSync(path.join(dir, 'h'), '');
  assert.equal(look(), 0, 'a cut listing is not followed');
  await Ed.whenIdle();
  assert.ok(b.text === cut, 'polling leaves the displayed subset unchanged');
  L.call('kill-buffer', [b]);
  fs.rmSync(dir, { recursive: true });
});

test('Dired escapes directory headers and visits the raw file on each displayed row', async () => {
  const dir = 'other/display\npath', rows = [
    ['name\n.txt', String.raw`name\n.txt`],
    ['name?.txt', 'name?.txt'],
    ['name\\n.txt', String.raw`name\\n.txt`],
  ] as const;
  for (const [raw] of rows) put(`${dir}/${raw}`, raw);
  await Ed.callWithEditorIO(L.intern('dired'), [at(dir)]);
  const listing = cur();
  assert.equal(listing.text.split('\n')[0], String.raw`  ~/other/display\npath:`);
  assert.deepEqual(names(), rows.map(([, display]) => display));
  for (const [raw, display] of rows) {
    Ed.setWindowBuffer(listing);
    goTo(display); await keys('RET');
    assert.equal(cur().file, at(`${dir}/${raw}`));
    assert.equal(cur().text, raw);
  }
});

test('remote grep distinguishes escaped names and delimiter lookalikes and jumps to each raw path', async () => {
  const dir = '/ssh:display:/work\nspace';
  const aliases = ['name\n.txt', 'name?.txt', 'name\\n.txt'].map(name => [name, 'needle\tend']);
  const hits = [...aliases, ['colon', 'needle:2: needle again'], ['colon:2: needle', 'needle again']]
    .map(([name, text], i) => ({ name: `${dir}/${name}`, line: 2, col: 4, text, revision: `token-${i}` }));
  const expected = hits.map(({ name, line, text }) => `${JSON.stringify(name)}:${line}: ${text.replace(/\t/g, '\\t')}`);
  const prev = cur(), origin = Ed.getBufferCreate('remote grep origin'), origRemote = Ed.hooks.remoteFiles;
  origin.file = `${dir}/origin`;
  const visits: string[] = [];
  const results: EdwinCore[] = [];
  Ed.hooks.remoteFiles = {
    isPath: (name: string | null) => name?.startsWith('/ssh:') ?? false,
    parent: (name: string) => name.slice(0, name.lastIndexOf('/')),
    async grep(path: string, pattern: string, publish: (rows: typeof hits) => void) {
      assert.equal(path, dir);
      assert.equal(pattern, 'needle');
      publish(hits);
    },
    async visitMatch(name: string, revision: string, _register: unknown, check: () => void, commit: (b: EdwinCore) => void) {
      check();
      assert.equal(revision, hits.find(hit => hit.name === name)!.revision);
      visits.push(name);
      const b = Ed.getBufferCreate(`remote grep result ${visits.length}`);
      b.file = name; b.text = 'first\n0123needle\n';
      results.push(b);
      commit(b);
      return b;
    },
  };
  try {
    for (let i = 0; i < hits.length; i++) {
      Ed.setWindowBuffer(origin);
      await keys('SPC p g');
      assert.equal(E.mini?.prompt, String.raw`Find regexp in "/ssh:display:/work\nspace": `);
      await type('needle'); await keys('RET');
      assert.equal(E.mini?.opts.kind, 'grep-match');
      assert.deepEqual(Ed.miniCandidates(), expected);
      await feed([...Array<string>(i).fill('C-n'), 'RET']);
      assert.equal(cur().file, hits[i].name);
      assert.equal(cur().pt, 'first\n0123'.length);
    }
    assert.deepEqual(visits, hits.map(hit => hit.name));
  } finally {
    if (E.mini) await keys('C-g');
    for (const b of [origin, ...results]) Ed.closeServerBuffer(b);
    Ed.hooks.remoteFiles = origRemote;
    Ed.setWindowBuffer(prev);
  }
});

test('write-file to SSH leaves local file tracking behind and turns on the new mode after saving', async () => {
  const src = 'other/write-origin.txt', dst = '/ssh:display:/project/main.go';
  put(src, 'package main\n');
  const prev = cur(), origRemote = Ed.hooks.remoteFiles, b = L.call('find-file', [at(src)]);
  assert.ok(b.disk, 'the local visit has a disk stamp');
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  Ed.hooks.remoteFiles = {
    isPath: (name: string | null) => name?.startsWith('/ssh:') ?? false,
    async prepareSave(buf: EdwinCore, name: string) {
      assert.equal(buf, b);
      assert.equal(name, dst);
      return { async commit(check: () => void) {
        await pending;
        check();
        buf.file = name;
        Ed.markSaved(buf);
        return false;
      } };
    },
  };
  try {
    const saving = L.call('write-file', [dst]);
    assert.equal(b.file, at(src), 'no change of visit while the save is pending');
    assert.equal(b.mode, 'fundamental-mode');
    complete();
    await saving;
    assert.equal(b.file, dst);
    assert.equal(b.mode, 'go-mode');
    assert.equal(ev('evil-shift-width'), 4, 'the language mode hook ran');
    assert.equal(b.disk, undefined);
    assert.equal(Ed.looksAt(dst), false);
    assert.equal(L.call('buffer-changed-lines', []), false);
    assert.equal(L.call('location-missing?', [dst]), false, 'a local lookup cannot rule out an SSH path');

    await dired('other');
    goTo('write-origin.txt'); await keys('R'); await type('write-renamed.txt'); await keys('RET');
    assert.ok(fs.existsSync(at('other/write-renamed.txt')));
    assert.equal(b.file, dst, 'a local rename does not include SSH buffers');
    assert.equal(localSshProbes, 0);
  } finally {
    complete();
    Ed.closeServerBuffer(b); // The fake SSH backend supplies save, not close receipts.
    Ed.hooks.remoteFiles = origRemote;
    Ed.setWindowBuffer(prev);
  }
});

test('Dired starts on the first name, filters by typing and keeps raw paths for navigation', async () => {
  put('other/filter /alpha.txt', 'first\n');
  put('other/filter /beta.txt ', 'trailing blank\n');
  const b = await Ed.callWithEditorIO(L.intern('find-file'), [at('other/filter /')]);
  assert.equal(b.mode, 'dired-mode');
  assert.equal(b.pt, Ed.lineStartB(b, 2) + NAME);
  assert.deepEqual(names(), ['alpha.txt', 'beta.txt ']);
  await keys('f'); await type('TA');
  assert.deepEqual(b.text.split('\n').slice(1, -1).map((l: string) => l.slice(NAME)), ['beta.txt ']);
  await keys('RET');
  assert.deepEqual(names(), ['beta.txt ']);
  await keys('f C-u'); await type('alpha'); await keys('C-g');
  assert.deepEqual(names(), ['beta.txt '], 'aborting restores the previous filter');
  await keys('f C-u RET');
  assert.deepEqual(names(), ['alpha.txt', 'beta.txt '], 'an empty filter restores the listing');
  await keys('SPC f f');
  assert.equal(E.minibuf.text, '~/other/filter /');
  await type('beta.txt '); await keys('RET');
  assert.equal(cur().file, at('other/filter /beta.txt '));
  assert.equal(cur().text, 'trailing blank\n');
  Ed.setWindowBuffer(b);
  await keys('^');
  assert.equal(cur().name, '~/other/');
  assert.equal(cur().text.split('\n')[Ed.lineNoB(cur(), cur().pt) - 1].slice(NAME), 'filter ');
});

test('names given in a folder called ~ stay in that folder', async () => {
  put('other/~/old.txt', 'old\n');
  await L.call('find-file', [at('other/~')]); await Ed.whenIdle();
  await keys('+'); await type('made'); await keys('RET');
  assert.equal(fs.existsSync(at('made')), false, 'not in the home directory');
  assert.equal(fs.statSync(at('other/~/made')).isDirectory(), true);
  await L.call('find-file', [at('other/~')]); await Ed.whenIdle();
  goTo('old.txt'); await keys('R'); await type('moved.txt'); await keys('RET');
  assert.equal(fs.existsSync(at('moved.txt')), false, 'not in the home directory');
  assert.equal(fs.readFileSync(at('other/~/moved.txt'), 'utf8'), 'old\n');
  await keys('SPC f f'); await type('~/proj/a.txt'); await keys('RET');
  assert.equal(cur().file, at('proj/a.txt'), 'a typed ~/ still leads home');
  // Erased back into the offered directory, what is left of it is still the path it was.
  put('other/~/sub/in.txt'); put('other/~/up.txt', 'up\n');
  await L.call('find-file', [at('other/~/sub')]); await Ed.whenIdle();
  await keys('SPC f f DEL DEL DEL DEL'); assert.equal(E.minibuf.text, '~/other/~/');
  await type('up.txt'); await keys('RET');
  assert.equal(cur().file, at('other/~/up.txt'));
  await L.call('find-file', [at('other/~')]); await Ed.whenIdle();
  await keys('SPC f f DEL'); assert.equal(E.minibuf.text, '~/other/~'); await keys('RET');
  assert.equal(cur().name, '~/other/~/');
});

test('the palette and project grep use the selected Dired directory, not the working tree', async t => {
  put('proj/outside-scope.txt', 'needle-project-scope\n');
  const dir = 'other/scope';
  const file = at(`${dir}/nested/inside-scope.txt`);
  put(`${dir}/nested/inside-scope.txt`, 'needle-project-scope\n');
  const listed = Promise.withResolvers<void>();
  projectListed = listed.resolve;
  await L.call('find-file', [at(dir)]);
  await keys('SPC SPC'); await type('f:');
  await listed.promise;
  projectListed = undefined;
  assert.deepEqual(Ed.miniCandidates(), [`f:~/other/scope/nested/inside-scope.txt`]);
  await keys('C-g');
  const previous = Ed.host.files;
  Ed.host.files = { ...previous, async readForVisit(name: string, _register: unknown, _coding: unknown, _known: unknown,
                                                   guard: { root: string; rootIdentity: string; revision: string }) {
    const fd = await fs.promises.open(resolve(name), 'r');
    try {
      const stat = await fd.stat({ bigint: true });
      assert.equal(guard.root, at(dir));
      assert.equal(guard.rootIdentity, directoryId(await fs.promises.stat(at(dir), { bigint: true })));
      assert.equal(guard.revision, directoryId(stat));
      const rope = new (cur().rope.constructor)(await fd.readFile('utf8'));
      return { rope, revision: directoryId(stat), format: { encoding: 'utf-8', eol: 'lf', bom: false, binary: false } };
    } finally { await fd.close(); }
  } };
  t.after(() => { Ed.host.files = previous; });
  await keys('SPC p g'); await type('needle-project-scope'); await keys('RET');
  assert.deepEqual(Ed.miniCandidates(), [`${JSON.stringify(file)}:1: needle-project-scope`]);
  await keys('RET');
  assert.equal(cur().file, file);
});

test('journal-today makes the journal directory when it is missing, and keeps one that is there', async () => {
  ev(`(set! notes-directory "${at('other/roam')}")`);
  try {
    assert.equal(fs.existsSync(at('other/roam')), false);
    await keys('<cmd:journal-today>');
    const file = path.join(at('other/roam/journal'), ev('(journal-day-string)') + '.md');
    assert.equal(cur().file, file);
    assert.equal(fs.statSync(path.dirname(file)).isDirectory(), true);
    await keys('<cmd:journal-today>');
    assert.equal(cur().file, file);
  } finally { ev('(set! notes-directory "")'); }
});
