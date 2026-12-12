// Desktop VC commands through the headless display seam, with actual files and argv programs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import '../src/file-codec.ts';
import { createHost, loadEdwin, type Edwin } from './headless.mts';
import { checkedLocalFiles } from './checked-local-files.mts';
import { installVcPathIdentities } from './vc-test-helpers.mts';
import { fakeProc } from './fake-proc.mts';
import { setTimeout } from 'node:timers/promises';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-side-diff-vc-')));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const env: NodeJS.ProcessEnv = { ...process.env, HOME: temp, USERPROFILE: temp, XDG_CONFIG_HOME: temp, GIT_CONFIG_GLOBAL: path.join(temp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'JJ_CONFIG']) delete env[key];
const hasGit = spawnSync('git', ['--no-lazy-fetch', '--version'], { env }).status === 0;
const hasJJ = spawnSync('jj', ['--version'], { env }).status === 0;
const slash = (name: string) => process.platform === 'win32' ? name.replace(/\\/g, '/') : name;
let cwd = slash(temp);
const resolve = (name: string) => slash(path.resolve(cwd, name));
function readRegularDisk(name: string, limit: number) {
  const file = resolve(name), stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('not a regular file');
  if (stat.size > limit) throw new Error(`file exceeds ${limit} bytes`);
  const bytes = fs.readFileSync(file);
  return { ...globalThis.EdFileCodec.decode(bytes), bytes: bytes.length };
}
const proc = fakeProc();
const spawn = proc.spawn;
proc.spawn = (argv, opts, on) => spawn(argv, { ...opts, env: {
  HOME: temp, USERPROFILE: temp, XDG_CONFIG_HOME: temp, GIT_CONFIG_GLOBAL: path.join(temp, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1', JJ_CONFIG: null, ...opts.env,
} }, on);
const { diskState, writeChecked, sameFile } = checkedLocalFiles(temp, globalThis.EdFileCodec);
const host = Object.assign(createHost({ workers: false }), {
  files: {
    diskState, writeChecked, sameFile,
    get cwd() { return cwd; }, resolve, label: (name: string) => path.relative(cwd, name),
    readDisk: (name: string) => readRegularDisk(name, 4 << 20),
    read: (name: string) => readRegularDisk(name, 4 << 20)?.text ?? null,
    write: (name: string, text: string) => fs.writeFileSync(resolve(name), text),
    readRegular: (name: string, limit: number) => readRegularDisk(name, limit)?.text ?? null,
    readRegularDisk,
    truename: (name: string) => { const abs = resolve(name); return fs.existsSync(abs) ? slash(fs.realpathSync(abs)) : abs; },
    exists: fs.existsSync,
    list: () => fs.readdirSync(cwd),
    tree: { entry(name: string) {
      const s = fs.lstatSync(name, { throwIfNoEntry: false });
      return s ? { kind: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : s.isSymbolicLink() ? 'link' : 'other', size: s.size, mtime: s.mtimeMs, mode: s.mode } : null;
    } },
  },
  proc,
});
const Ed = loadEdwin(host, { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' }), E = Ed.E, L = (globalThis as typeof globalThis & { L: Edwin }).L;
Ed.boot({ host });
await Ed.whenIdle();
installVcPathIdentities(host.files, Ed);
const frame = Ed.makeFrame(null, { backend: { tty: true, size: () => ({ cols: 120, rows: 25 }), draw() {} } });
frame.focused = true;
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); await Ed.vcDisplayCheck(E.current); };
const call = async (name: string, ...args: unknown[]) => {
  const result = await Ed.callWithEditorIO(L.intern(name), args);
  await Ed.vcDisplayCheck(E.current);
  return result;
};
function panes() { return Ed.leaves(frame.wroot).map((w: Edwin) => w.buffer); }
function fileRow(name: RegExp) {
  const b = E.current;
  const row = b.text.split('\n').findIndex((line: string) => name.test(line));
  assert.ok(row >= 0, b.text);
  b.pt = Ed.lineStartB(b, row + 1);
}
async function until(screen: RegExp) {
  for (let i = 0; i < 100 && !screen.test(E.current.text); i++) await setTimeout(20);
  assert.match(E.current.text, screen);
}
function command(program: string, args: string[], code = 0) {
  const r = spawnSync(program, args, { cwd, env, encoding: 'utf8' });
  assert.equal(r.status, code, String(r.error || r.stderr));
  return r.stdout;
}
function git(...args: string[]) { command('git', args); }
function jj(...args: string[]) { return command('jj', ['--no-pager', '--color=never', ...args]); }
function write(name: string, text: string | Uint8Array) { fs.writeFileSync(resolve(name), text); }
function workspace(name: string) {
  cwd = slash(path.join(temp, name)); fs.mkdirSync(cwd);
  Ed.setWindowBuffer(Ed.getBufferCreate('*vc test workspace*'));
}
function gitInit(name: string) {
  workspace(name);
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
}

// Suspend a real read after it was requested, without racing a sleep against a child.
async function duringRead(action: () => Promise<unknown>, change: () => void | Promise<void>) {
  const vc = (globalThis as typeof globalThis & { Vc: Edwin }).Vc, run = vc.run;
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  vc.run = async (...args: unknown[]) => { entered.resolve(); await finish.promise; return run(...args); };
  try {
    const pending = action();
    await Promise.race([entered.promise, pending.then(() => assert.fail('command never read the repository'))]);
    try { await change(); } finally { finish.resolve(); }
    return await pending;
  } finally { finish.resolve(); vc.run = run; }
}

for (const vcs of ['git', 'jj'] as const) {
  test(`${vcs} row comparison finishes on its issuing frame and cannot adopt a later visit`, { skip: vcs === 'git' ? !hasGit : !hasJJ }, async () => {
    if (vcs === 'git') {
      gitInit('git-compare-frame');
      write('page', 'original\n'); git('add', 'page'); git('commit', '-qm', 'base');
    } else {
      workspace('jj-compare-frame'); jj('git', 'init');
      write('previous', 'original\n'); jj('commit', '-m', 'base');
      fs.renameSync(resolve('previous'), resolve('page')); jj('status');
    }
    write('page', 'working\n');
    await call('vc-status');
    if (vcs === 'jj') { fileRow(/^@ /); await keys('RET'); }
    fileRow(vcs === 'jj' ? /^renamed +previous -> page/ : /^modified +page/);
    const origin = E.current, other = Ed.getBufferCreate(`unrelated frame: ${vcs}`);
    const away = Ed.makeFrame(null, { buffer: other, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    Ed.selectFrame(frame);
    try {
      const tabs = away.tabs.length;
      await duringRead(() => keys('D'), () => { Ed.selectFrame(away); });
      assert.equal(E.frame === away && E.current === other, true, 'the other frame kept focus and its buffer');
      assert.equal(away.tabs.length, tabs);
      assert.deepEqual(panes().map((b: Edwin) => b.text), ['original\n', 'working\n']);
      Ed.selectFrame(frame);
      const live = E.current;
      await call('diff-close');
      assert.ok(E.current === origin);
      // Revisit the same disk object as a different buffer before any source bytes arrive.
      // Its unsaved text must not be substituted for the live buffer at issuance.
      const count = frame.tabs.length;
      await duringRead(() => keys('D'), async () => {
        Ed.closeServerBuffer(live);
        const replacement = await Ed.visit(resolve('page'), false, true);
        replacement.text = 'other visit\n'; replacement.modified = true;
      });
      assert.equal(frame.tabs.length, count);
      assert.ok(E.current === origin);
    } finally { Ed.selectFrame(frame); away.destroy(); }
  });
}

test('renamed Git rows keep both spellings and do not claim colliding buffers or copied displays', { skip: !hasGit }, async () => {
  gitInit('compare-rename');
  write('old', 'old contents\n'); git('add', 'old'); git('commit', '-qm', 'base');
  git('mv', 'old', 'new');
  write('new', 'unsaved on disk\n');
  const collision = Ed.getBufferCreate('*new (HEAD)*');
  collision.text = 'unrelated notes';
  await call('vc-status');
  fileRow(/^modified +new/);
  const status = E.current, fake = Ed.getBufferCreate('counterfeit status');
  fake.mode = status.mode; fake.text = status.text; fake.pt = status.pt;
  fake.readOnly = true; fake.gitView = status.gitView;
  Ed.setWindowBuffer(fake);
  const tabs = frame.tabs.length;
  await keys('D');
  assert.equal(frame.tabs.length, tabs);
  assert.ok(E.current === fake);
  Ed.setWindowBuffer(status);
  await keys('D');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['old contents\n', 'unsaved on disk\n']);
  assert.ok(panes()[0] !== collision);
  await call('diff-close');
  assert.equal(collision.text, 'unrelated notes');
  await keys('C-c i');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['old contents\n', 'unsaved on disk\n']);
  await call('diff-close');
});

test('a mutable revision table cannot substitute another genuine file row for the one displayed', { skip: !hasGit }, async () => {
  gitInit('forged-revision');
  write('shown', 'chosen\n'); write('substitute', 'not chosen\n');
  git('add', 'shown', 'substitute'); git('commit', '-qm', 'two files');
  await call('vc-status');
  fileRow(/[0-9a-f]{7,} two files$/); await keys('RET');
  const b = E.current;
  assert.equal(b.mode, 'git-revision-mode');
  fileRow(/^new file +substitute/);
  const other = Ed.lineNoB(b, b.pt) - 1;
  fileRow(/^new file +shown/);
  const table = [...(b.gitView.rows ?? [])];
  table[Ed.lineNoB(b, b.pt) - 1] = table[other];
  Reflect.set(b.gitView, 'rows', table); // A copied public marker must not be a row authority.
  await keys('D');
  assert.equal(Ed.findLocalFile(resolve('substitute'), true), null);
  assert.deepEqual(panes().map((p: Edwin) => p.text), ['chosen\n', 'chosen\n']);
  await call('diff-close');
});

test('a jj diff with duplicate file headings cannot authorize a comparison', { skip: !hasJJ }, async t => {
  workspace('jj-duplicate-path'); jj('git', 'init');
  write('path', 'data'); jj('status');
  await call('vc-status');
  fileRow(/^@ /);
  const vc = (globalThis as typeof globalThis & { Vc: Edwin }).Vc, run = vc.run;
  t.mock.method(vc, 'run', async (repo: Edwin, args: string[], opts: Edwin) => {
    const r = await run(repo, args, opts);
    return args[0] === 'diff' ? { ...r, out: r.out + r.out } : r;
  });
  await keys('RET'); t.mock.restoreAll();
  fileRow(/^new file +path/);
  const change = E.current;
  await assert.rejects(call('jj-compare-side-by-side'), /ambiguous file/i);
  assert.ok(E.current === change);
  assert.equal(Ed.findLocalFile(resolve('path'), true), null);
});

test('Git status index/HEAD keys and log file rows compare real blobs with the same live buffer', { skip: !hasGit }, async () => {
  gitInit('git-revisions');
  const file = process.platform === 'win32' ? 'space [x].txt' : 'space [x]\n.txt';
  write(file, 'old\n'); git('add', '--', file); git('commit', '-qm', 'original subject');
  git('commit', '-qm', 'empty subject', '--allow-empty');
  write(file, 'index\n'); git('add', '--', file);
  write(file, 'disk\n');
  const live = await Ed.visit(resolve(file), false);
  live.text = 'unsaved\n'; live.modified = true;
  await call('vc-status');
  const status = E.current;
  assert.equal(status.mode, 'git-status-mode');
  fileRow(/^modified +space \[x\]/);
  assert.equal(status.readOnly, true);

  await keys('C-c i');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['index\n', 'unsaved\n']);
  const [snapshot, working] = panes();
  assert.equal(snapshot.readOnly, true);
  assert.equal(working, live);
  await call('diff-close');
  assert.equal(E.current, status);

  await keys('D');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['old\n', 'unsaved\n']);
  await call('diff-close');
  await keys('l l');
  await until(/original subject/);
  const log = E.current;
  assert.match(log.text, /empty subject/);
  assert.match(log.text, /original subject/);
  fileRow(/original subject/);
  await keys('RET');
  assert.equal(E.current.mode, 'git-revision-mode');
  fileRow(/^new file +space \[x\]/);
  await keys('D');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['old\n', 'unsaved\n']);
  await call('diff-close');
  assert.equal(E.current.mode, 'git-revision-mode');
  assert.notEqual(E.current, log);

  await call('diff-file-revision', resolve(file), 'HEAD~1');
  assert.equal(panes()[0].text, 'old\n');
  await call('diff-close');
  await call('diff-file-index', resolve(file));
  assert.equal(panes()[0].text, 'index\n');
  await call('diff-close');
});

for (const action of ['diff-push-change', 'diff-take-change']) {
  test(`open revision comparison rejects ${action} through a writable snapshot`, { skip: !hasGit }, async () => {
    gitInit(`writable-snapshot-${action}`);
    write('page', 'original\n'); git('add', 'page'); git('commit', '-qm', 'initial');
    write('page', 'working\n');
    const origin = frame.tab;
    await call('diff-file-revision', resolve('page'), 'HEAD');
    try {
      const [snapshot, working] = panes(), version = snapshot.ver;
      assert.equal(snapshot.readOnly, true);
      assert.equal(E.current, working);
      await call('set-buffer-read-only!', false, snapshot);
      assert.equal(snapshot.ver, version);
      working.pt = 0;
      if (action === 'diff-push-change') {
        await keys('C-c C-d');
        assert.equal(snapshot.text, 'original\n');
      } else {
        await assert.rejects(call(action), /Comparison panes changed/);
        assert.equal(working.text, 'working\n');
      }
      await assert.rejects(call('diff-changes'), /Comparison panes changed/);
      await call('set-buffer-read-only!', true, snapshot);
      await assert.rejects(call('diff-changes'), /Comparison panes changed/);
    } finally { await keys('C-c C-q'); }
    assert.equal(frame.tab, origin);
  });

  test(`open revision comparison rejects ${action} through a reassociated working buffer`, { skip: !hasGit }, async () => {
    gitInit(`reassociated-working-${action}`);
    const file = resolve('page'), renamed = resolve('other');
    write(file, 'original\n'); git('add', 'page'); git('commit', '-qm', 'initial');
    write(file, 'working\n');
    const origin = frame.tab;
    await call('diff-file-revision', file, 'HEAD');
    try {
      const [snapshot, working] = panes(), version = working.ver;
      assert.equal(E.current, working);
      await call('write-file', renamed);
      assert.equal(working.file, renamed);
      assert.equal(working.ver, version);
      if (action === 'diff-push-change') Ed.selectWindow(Ed.leaves(frame.wroot)[0]);
      E.current.pt = 0;
      await assert.rejects(call(action), /Comparison panes changed/);
      assert.equal(snapshot.text, 'original\n');
      assert.equal(working.text, 'working\n');
      Ed.selectWindow(Ed.leaves(frame.wroot)[1]);
      L.evalText('(define-command (test-restore-working-file) (interactive) (write-file "page"))');
      Ed.feedKey('<cmd:test-restore-working-file>', true, frame);
      for (let i = 0; i < 100 && !E.prompt?.includes(file); i++) await setTimeout(10);
      assert.match(E.prompt, /already exists/i);
      Ed.feedKey('y', true, frame);
      await Ed.whenIdle();
      assert.equal(working.file, file);
      await assert.rejects(call('diff-changes'), /Comparison panes changed/);
    } finally { await keys('C-c C-q'); }
    assert.equal(frame.tab, origin);
  });
}

test('open conflict comparison cannot resolve into a reassociated result', async () => {
  workspace('reassociated-conflict-result');
  const file = resolve('page'), renamed = resolve('other');
  const text = '<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs\n';
  write(file, text);
  const origin = frame.tab;
  await call('diff-file-conflict', file);
  try {
    const [ours, result, theirs] = panes(), version = result.ver;
    assert.equal(E.current, result);
    await call('write-file', renamed);
    assert.equal(result.file, renamed);
    assert.equal(result.ver, version);
    result.pt = 0;
    await assert.rejects(call('diff-take-theirs'), /Comparison panes changed/);
    assert.deepEqual([ours.text, result.text, theirs.text], ['ours\n', text, 'theirs\n']);
  } finally { await keys('C-c C-q'); }
  assert.equal(frame.tab, origin);
});

test('a revision snapshot is not a diff destination under inhibit-read-only', { skip: !hasGit }, async () => {
  gitInit('inhibit-read-only-snapshot');
  write('page', 'original\n'); git('add', 'page'); git('commit', '-qm', 'initial');
  write('page', 'working\n');
  L.evalText('(define (test-push-under-inhibit-read-only) (with-inhibit-read-only (diff-push-change)))');
  await call('diff-file-revision', resolve('page'), 'HEAD');
  try {
    const [snapshot, working] = panes();
    working.pt = 0;
    await assert.rejects(call('test-push-under-inhibit-read-only'), /read.only/i);
    assert.equal(snapshot.text, 'original\n');
    await call('diff-take-change');
    assert.equal(working.text, 'original\n');
  } finally { await call('diff-close'); }
});

test('status comparison remains actionable after an ordinary working edit', { skip: !hasGit }, async () => {
  gitInit('edited-working-pane');
  write('page', 'original\n'); git('add', 'page'); git('commit', '-qm', 'initial');
  write('page', 'working\n');
  await call('vc-status');
  fileRow(/^modified +page/);
  await keys('D');
  try {
    const [snapshot, working] = panes();
    Ed.editText(working, 0, 'working'.length, 'new edit');
    for (let i = 0; ; i++) {
      try { await call('diff-changes'); break; }
      catch (e) { if (i === 50 || !Ed.errorText(e).includes('Comparison is updating')) throw e; }
      await setTimeout(10);
    }
    working.pt = 0;
    await call('diff-take-change');
    assert.equal(working.text, 'original\n');
    assert.equal(snapshot.text, 'original\n');
  } finally { await call('diff-close'); }
});

test('a generic comparison follows its live buffer after Save As', async () => {
  workspace('generic-diff-live-files');
  const file = resolve('page'), renamed = resolve('other');
  write(file, 'working\n');
  const working = await Ed.visit(file, false), other = Ed.getBufferCreate('other-diff-buffer');
  other.text = 'take this\n';
  await call('diff-buffers', working, other);
  try {
    await call('write-file', renamed);
    assert.equal(working.file, renamed);
    working.pt = 0;
    await call('diff-take-change');
    assert.equal(working.text, 'take this\n');
  } finally { await call('diff-close'); }
});

test('a replaced working file is not the Git status row shown for RET or comparison', { skip: !hasGit }, async () => {
  gitInit('replaced-row');
  write('selected', 'base\n'); git('add', 'selected'); git('commit', '-qm', 'base');
  write('selected', 'working\n');
  await call('vc-status');
  const status = E.current;
  assert.equal(status.mode, 'git-status-mode');
  fileRow(/^modified +selected/);
  // Keep the old object alive; the new directory entry has identical bytes, not its identity.
  fs.renameSync(resolve('selected'), resolve('old-object'));
  write('selected', 'working\n');
  const tabs = frame.tabs.length;
  for (const key of ['RET', 'D', 'C-c i']) {
    await keys(key);
    assert.ok(E.current === status, `${key} left the issued status`);
    assert.equal(frame.tabs.length, tabs);
    assert.equal(Ed.findLocalFile(resolve('selected'), true), null);
  }
});

test('status comparison refuses a clean visited buffer with stale content but keeps unsaved edits', { skip: !hasGit }, async () => {
  gitInit('clean-content');
  write('page', 'base\n'); git('add', 'page'); git('commit', '-qm', 'base');
  write('page', 'first\n');
  const live = await Ed.visit(resolve('page'), false);
  assert.equal(live.modified, false);
  write('page', 'later\n'); // In-place, same inode and byte count; the saved content receipt no longer matches.
  await call('vc-status');
  const status = E.current;
  fileRow(/^modified +page/);
  await assert.rejects(call('git-compare-side-by-side-index'), /changed on disk/);
  assert.ok(E.current === status);
  assert.equal(live.text, 'first\n');
  live.text = 'my edit\n'; live.modified = true;
  await call('git-compare-side-by-side-index');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['base\n', 'my edit\n']);
  await call('diff-close');
});

test('explicit index comparison checks the visited content receipt and never reopens a missing snapshot', { skip: !hasGit }, async () => {
  gitInit('explicit-content');
  write('page', 'base\n'); git('add', 'page'); git('commit', '-qm', 'base');
  const file = resolve('page'), live = await Ed.visit(file, false);
  write('page', 'next\n');
  await assert.rejects(call('diff-file-index', file), /changed on disk/);
  live.text = 'my edit\n'; live.modified = true;
  await call('diff-file-index', file);
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['base\n', 'my edit\n']);
  await call('diff-close');
  const missing = resolve('missing');
  await assert.rejects(call('diff-file-index', missing), /working file/);
  assert.equal(Ed.findLocalFile(missing, true), null);
});

test('status comparison applies the comparison budget to the opened file', { skip: !hasGit || process.platform === 'win32' }, async t => {
  gitInit('comparison-budget');
  write('target', 'visible\n');
  fs.symlinkSync('target', resolve('page'));
  await call('vc-status');
  fileRow(/^page$/);
  const status = E.current, tree: Edwin = host.files.tree, read = tree.readListed;
  // The listed entry fits, but the checked reader reports a larger referent. No large allocation.
  t.mock.method(tree, 'readListed', (p: string, guard: unknown, cancel: unknown, limit?: number, root?: unknown) => {
    if ((4 << 20) + 1 > (limit ?? Infinity)) throw new Error('opened file exceeds comparison budget');
    return read(p, guard, cancel, limit, root);
  });
  await assert.rejects(call('git-compare-side-by-side-index'), /exceeds comparison budget/);
  assert.ok(E.current === status);
  assert.equal(Ed.findLocalFile(resolve('page'), true), null);
  assert.equal(Ed.findLocalFile(resolve('target'), true), null);
  t.mock.restoreAll();
  await call('git-compare-side-by-side-index');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['', 'visible\n']);
  await call('diff-close');
});

test('Git unmerged status opens diff3 panes; resolution changes only the live result', { skip: !hasGit }, async () => {
  gitInit('git-conflicts');
  const f = 'collision.txt';
  write(f, 'before\nbase\nafter\n'); git('add', '--', f); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'other'); write(f, 'before\ntheirs\nafter\n'); git('commit', '-qam', 'theirs');
  git('checkout', '-q', 'main'); write(f, 'before\nours\nafter\n'); git('commit', '-qam', 'ours');
  git('config', 'merge.conflictStyle', 'diff3');
  command('git', ['merge', '--no-edit', 'other'], 1);
  const untouchedDisk = fs.readFileSync(resolve(f), 'utf8');
  await call('vc-status');
  fileRow(/^both modified +collision\.txt/);
  await keys('D');
  const [ours, result, theirs] = panes();
  assert.equal(ours.text, 'before\nours\nafter\n');
  assert.equal(theirs.text, 'before\ntheirs\nafter\n');
  assert.equal(result, E.current);
  assert.equal(ours.readOnly && theirs.readOnly && !result.readOnly, true);
  result.pt = result.text.indexOf('<<<<<<<');
  await call('diff-take-theirs');
  assert.equal(result.text, 'before\ntheirs\nafter\n');
  assert.equal(fs.readFileSync(resolve(f), 'utf8'), untouchedDisk);
  await call('diff-close');
});

test('Jujutsu status/log use literal filesets; default diff markers preserve absent final newlines', { skip: !hasJJ }, async () => {
  workspace('jj-revisions');
  jj('git', 'init');
  jj('config', 'set', '--repo', 'user.name', 'Test');
  jj('config', 'set', '--repo', 'user.email', 'test@example.invalid');
  jj('config', 'set', '--repo', 'ui.conflict-marker-style', 'diff');
  const f = 'odd name [x].txt';
  write(f, 'before\nbase'); jj('commit', '-m', 'base revision'); jj('bookmark', 'create', 'base', '-r', '@-');
  write(f, 'before\nours');
  jj('status'); // Publish the dirty workspace as a JJ operation before opening its read-only log.
  // A bare hex revset resolves a bookmark before a commit. Listing and reading
  // the file must both retain the issued commit, including after resolving 'base'.
  const id = jj('log', '-r', 'base', '--no-graph', '-T', 'commit_id').trim();
  jj('bookmark', 'create', id, '-r', '@');

  await call('vc-status');
  assert.equal(E.current.mode, 'jj-log-mode');
  fileRow(/^@ /);
  await keys('RET');
  fileRow(/^modified +odd name \[x\]\.txt/);
  await keys('D');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['before\nbase', 'before\nours']);
  await call('diff-close');
  await call('vc-log');
  fileRow(/base revision/);
  await keys('RET');
  fileRow(/^new file +odd name \[x\]\.txt/);
  await keys('D');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['before\nbase', 'before\nours']);
  await call('diff-close');
  await call('diff-file-revision', resolve(f), 'base');
  assert.equal(panes()[0].text, 'before\nbase');
  await call('diff-close');
  await assert.rejects(call('diff-file-index', resolve(f)), /no index/i);
  await call('kill-buffer', Ed.findLocalFile(resolve(f))); // The new merge workspace will replace this working file.

  jj('commit', '-m', 'ours'); jj('bookmark', 'create', 'ours', '-r', '@-');
  jj('new', 'base'); write(f, 'before\ntheirs'); jj('commit', '-m', 'theirs'); jj('bookmark', 'create', 'theirs', '-r', '@-');
  jj('new', 'ours', 'theirs');
  const live = await Ed.visit(resolve(f), false);
  await call('vc-status');
  fileRow(/^@ /);
  await keys('RET');
  fileRow(/^(?:unmerged|modified) +odd name \[x\]\.txt/);
  await keys('C-c c');
  assert.deepEqual(panes().map((b: Edwin) => b.text), ['before\nours', live.text, 'before\ntheirs']);
  await call('diff-close');
});

test('VC comparison decodes legacy and BOM revisions but refuses binary sources', { skip: !hasGit }, async () => {
  gitInit('git-binary');
  write('binary.dat', Uint8Array.of(0x61, 0, 0x62));
  write('legacy.dat', Buffer.from('café\r\n', 'latin1'));
  write('wide.txt', Buffer.from('\ufeffbefore\r\n', 'utf16le').swap16());
  git('add', '--', 'binary.dat', 'legacy.dat', 'wide.txt'); git('commit', '-qm', 'encoded sources');
  write('legacy.dat', 'text now\n');
  await call('diff-file-revision', resolve('legacy.dat'), 'HEAD');
  assert.equal(panes()[0].text, 'café\n');
  await call('diff-close');
  write('wide.txt', 'text now\n');
  await call('diff-file-index', resolve('wide.txt'));
  assert.equal(panes()[0].text, 'before\n');
  await call('diff-close');
  await assert.rejects(call('diff-file-revision', resolve('binary.dat'), 'HEAD'), /binary/i);
  await assert.rejects(call('diff-file-conflict', resolve('binary.dat')), /binary/i);
  await assert.rejects(call('diff-file-revision', '/ssh:example:/x', 'HEAD'), /remote.*not supported/i);
});
