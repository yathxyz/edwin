// Resets from git's status and log buffers (src/vc-git.ts: O s, O m and O h; checkout, branches, tags and stashes
// are in vc-git-refs.test.mts) in the headless runtime, with real git from PATH through Ed.proc over fake-proc.mts's host.proc, in throwaway
// repositories under a throwaway HOME; host.files is node:fs, as host-native.ts has it. After each operation the
// refs, the index and the work tree are compared with what it must leave, and the message with what git did.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-history.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';
import { afterReplay, installVcPathIdentities } from './vc-test-helpers.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-history-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config'), { recursive: true });
/* The children inherit this process's environment: no config of the user's is read; fixed dates. */
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS']) delete process.env[k];
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const proc = fakeProc();
const host = ed.host as NodeHost & { proc?: FakeProc; files?: Edwin };
host.proc = proc;
host.files = {
  read(n: string) { try { return fs.readFileSync(n, 'utf8'); } catch (e) { return null; } },
  exists: (n: string) => fs.existsSync(n), resolve: (n: string) => path.resolve(root, n), truename: (n: string) => n, label: (n: string) => n,
  write(n: string, text: string) { fs.writeFileSync(n, text); return true; }, remove() { throw new Error('not here'); }, list: () => [] as string[], cwd: root,
  tree: {
    names: (d: string) => fs.readdirSync(d),
    entry(p: string) {
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch (e) { return null; }
      return { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777 };
    },
  },
};
installVcPathIdentities(host.files, Ed);

/* git run directly (not through Vc), for the fixtures and to look at the result: a failure gives ''. */
const git = (cwd: string, ...args: string[]) => {
  try { return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' }); }
  catch (e) { return String((e as { stdout?: string }).stdout || ''); }
};
const mkdir = (...p: string[]) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (file: string) => fs.readFileSync(file, 'utf8');
const rev = (cwd: string, r: string) => git(cwd, 'rev-parse', '--verify', '--quiet', r).trim();
const short = (cwd: string, r: string) => git(cwd, 'rev-parse', '--short', r).trim();
const porcelain = (cwd: string) => git(cwd, 'status', '--porcelain').split('\n').filter(l => l);

const visit = (file: string) => { const b = Ed.getBufferCreate(path.basename(file) + ' (vc-history test)'); b.file = file; Ed.setWindowBuffer(b); return b; };
const keys = async (k: string) => { await ed.keys(k); await Ed.vcDisplayCheck(E.current); };
const lines = (): string[] => E.current.text.split('\n');
const lineOf = (s: string) => { const i = lines().indexOf(s); assert.ok(i >= 0, `a line ${JSON.stringify(s)} in\n${E.current.text}`); return i + 1; };
const goTo = (s: string) => { const b = E.current; b.pt = Ed.lineStartB(b, lineOf(s)); };
const L = (name: string, ...args: unknown[]) => ed.L.call(name, args);
const errorOf = async (p: Promise<unknown>) => { try { await p; } catch (e) { return Ed.errorText(e) as string; } return null; };
/* Wait, up to 20 s, for what a child does after a key. */
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 20000) assert.fail(`timed out waiting for ${what}\n${lastMessage()}\n${E.current.text.slice(-2000)}`);
  await Ed.whenIdle();
};
/* The minibuffer's prompt once it asks, and a y-or-n question's. */
const asked = async (p: string) => { await until(() => (E.mini && E.mini.prompt) === p, `the prompt ${JSON.stringify(p)} (now ${JSON.stringify(E.mini && E.mini.prompt)})`); };
const question = async (p: string) => { await until(() => E.prompt === p + ' (y or n) ', `the question ${JSON.stringify(p)} (now ${JSON.stringify(E.prompt)})`); };
/* The command done: a message said since MARK, every child ended. */
const marked = () => Ed.getBuffer('*Messages*').text.length;
const done = async (mark: number) => {
  await until(() => Ed.getBuffer('*Messages*').text.length > mark && !proc.running().length, 'the command\'s message');
  await Ed.vcDisplayCheck(E.current);
};
/* Answer the minibuffer with TEXT, then wait for the command to end. */
const answer = async (text: string) => { await ed.type(text + '\n'); await Ed.whenIdle(); };
/* git's writes run since call N (every subcommand but the reads these commands make). */
const READS = new Set(['status', 'diff', 'log', 'config', 'rev-parse', 'for-each-ref', 'symbolic-ref', 'check-ref-format', 'ls-tree', 'ls-files', 'grep']);
const writes = (n: number) => proc.calls.slice(n).flatMap(({ argv: a }) => {
  if (path.basename(a[0]) !== 'git') return [];
  const i = a.findIndex((x, k) => k > 0 && !x.startsWith('-') && a[k - 1] !== '-c'), sub = a[i];
  if (READS.has(sub)) return [];
  return [sub];
});
const argvOf = (sub: string) => { const c = proc.calls.filter(x => x.argv.includes(sub)).at(-1)!.argv; return c.slice(c.indexOf(sub)); };

/* ---------- the fixture ---------- */
/* main: first (a.txt, c.txt), second (a.txt changed); other, from first: its own a.txt. */
const work = mkdir('work');
git(work, 'init', '-q', '-b', 'main');
write(path.join(work, 'a.txt'), 'a\n');
write(path.join(work, 'c.txt'), 'c\n');
git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'first');
git(work, 'branch', 'other');
write(path.join(work, 'a.txt'), 'a2\n');
git(work, 'commit', '-q', '-am', 'second');
git(work, 'switch', '-q', 'other');
write(path.join(work, 'a.txt'), 'other\n');
git(work, 'commit', '-q', '-am', 'on other');
git(work, 'switch', '-q', 'main');
const FIRST = short(work, 'main~1');
const status = async () => { visit(path.join(work, 'a.txt')); await keys('SPC g g'); assert.equal(E.current.mode, 'git-status-mode'); goTo(lines()[0]); };

test('O s, O m and O h reset to the commit at point or one typed; the hard reset asks first, and n writes nothing', async () => {
  write(path.join(work, 'a.txt'), 'a3\n');
  git(work, 'commit', '-q', '-am', 'third');
  const third = rev(work, 'HEAD'), second = rev(work, 'HEAD~1');
  await status();
  goTo('');
  /* soft, to a typed revision: the index keeps third's change */
  let m = marked();
  await keys('O s');
  await asked('Soft reset main to (HEAD): ');
  await answer('HEAD~1');
  await done(m);
  assert.equal(lastMessage(), `main reset to ${short(work, second)} second (soft)`);
  assert.equal(rev(work, 'HEAD'), second);
  assert.deepEqual(porcelain(work), ['M  a.txt']);
  assert.deepEqual(argvOf('reset'), ['reset', '-q', '--soft', second, '--']);
  /* mixed, to HEAD: the index as HEAD, the work tree kept */
  m = marked();
  await keys('O m');
  await asked('Mixed reset main to (HEAD): ');
  await keys('RET');
  assert.match(E.prompt ?? '', /^Mixed reset main to .* \(y or n\) $/);
  await keys('y');
  await done(m);
  assert.deepEqual(porcelain(work), [' M a.txt']);
  assert.equal(read(path.join(work, 'a.txt')), 'a3\n');
  /* hard, from the commit at point (Recent commits): n keeps everything */
  goTo(lines().find(l => l.startsWith(FIRST + ' '))!);
  const n = proc.calls.length;
  m = marked();
  await keys('O h');
  await asked(`Hard reset main to (${FIRST}): `);
  await keys('RET');
  await question(`Hard reset main to ${FIRST} first, discarding every uncommitted change to tracked files?`);
  await keys('n');
  await done(m);
  assert.equal(lastMessage(), 'Nothing reset');
  assert.deepEqual(writes(n), [], 'n: no write ran');
  assert.equal(rev(work, 'HEAD'), second);
  assert.equal(read(path.join(work, 'a.txt')), 'a3\n');
  /* y: HEAD, the index and the work tree at the commit typed */
  goTo('');
  m = marked();
  await keys('O h');
  await asked('Hard reset main to (HEAD): ');
  await answer(third);
  await question(`Hard reset main to ${short(work, third)} third, discarding every uncommitted change to tracked files?`);
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `main reset to ${short(work, third)} third (hard)`);
  assert.equal(rev(work, 'HEAD'), third);
  assert.deepEqual(porcelain(work), []);
  /* a typed switch is never given to git */
  const k = proc.calls.length;
  m = marked();
  await keys('O h');
  await asked('Hard reset main to (HEAD): ');
  await answer('--merge');
  await done(m);
  assert.equal(lastMessage(), 'Not a commit: --merge');
  assert.deepEqual(writes(k), []);
});

test('O h names the untracked files the hard reset would overwrite, which git overwrites without a word', async () => {
  const start = rev(work, 'HEAD');
  write(path.join(work, 'x.txt'), 'old x\n');
  fs.mkdirSync(path.join(work, 'd'));
  write(path.join(work, 'd', 'y.txt'), 'old y\n');
  git(work, 'add', 'x.txt', 'd/y.txt');
  git(work, 'commit', '-q', '-m', 'tracked');
  const tracked = rev(work, 'HEAD');
  git(work, 'rm', '-q', '--cached', 'x.txt', 'd/y.txt');
  git(work, 'commit', '-q', '-m', 'untracked');
  write(path.join(work, 'x.txt'), 'precious\n');
  write(path.join(work, 'd', 'y.txt'), 'precious\n');
  await status();
  goTo('');
  const n = proc.calls.length;
  let m = marked();
  await keys('O h');
  await asked('Hard reset main to (HEAD): ');
  await answer('HEAD~1');
  await question(`Hard reset main to ${short(work, tracked)} tracked, discarding every uncommitted change to tracked files, and overwriting 2 untracked files d/y.txt, x.txt?`);
  await keys('n');
  await done(m);
  assert.equal(lastMessage(), 'Nothing reset');
  assert.deepEqual(writes(n), []);
  assert.equal(read(path.join(work, 'x.txt')), 'precious\n');
  /* y: git overwrites them, as asked */
  m = marked();
  await keys('O h');
  await asked('Hard reset main to (HEAD): ');
  await answer('HEAD~1');
  await question(`Hard reset main to ${short(work, tracked)} tracked, discarding every uncommitted change to tracked files, and overwriting 2 untracked files d/y.txt, x.txt?`);
  await keys('y');
  await done(m);
  assert.equal(rev(work, 'HEAD'), tracked);
  assert.equal(read(path.join(work, 'x.txt')), 'old x\n');
  /* the fixture as the next test expects it */
  git(work, 'reset', '-q', '--hard', start);
});

test('O h names the untracked files a hard reset overwrites where a file and a directory change places', async () => {
  const start = rev(work, 'HEAD');
  /* each case: the commit it resets to, then the work tree's precious data; the question's tail; what is lost */
  const ask = async (to: string, subject: string, tail: string) => {
    await status();
    goTo('');
    const n = proc.calls.length, m = marked();
    await keys('O h');
    await asked('Hard reset main to (HEAD): ');
    await answer(to);
    await question(`Hard reset main to ${short(work, to)} ${subject}, discarding every uncommitted change to tracked files${tail}?`);
    await keys('n');
    await done(m);
    assert.equal(lastMessage(), 'Nothing reset');
    assert.deepEqual(writes(n), []);
  };
  const yes = async (to: string, subject: string, tail: string) => {
    const m = marked();
    await keys('O h');
    await asked('Hard reset main to (HEAD): ');
    await answer(to);
    await question(`Hard reset main to ${short(work, to)} ${subject}, discarding every uncommitted change to tracked files${tail}?`);
    await keys('y');
    await done(m);
  };
  const clean = () => { git(work, 'reset', '-q', '--hard', start); for (const p of ['d', 'x']) fs.rmSync(path.join(work, p), { recursive: true, force: true }); };
  /* A: the target tracks d/f, the work tree has an untracked file d */
  write(path.join(work, 'd', 'f'), 'f\n');
  git(work, 'add', 'd/f'); git(work, 'commit', '-q', '-m', 'dir');
  const dir = rev(work, 'HEAD');
  git(work, 'rm', '-q', '-r', '--cached', 'd'); git(work, 'commit', '-q', '-m', 'none');
  fs.rmSync(path.join(work, 'd'), { recursive: true }); write(path.join(work, 'd'), 'precious\n');
  await ask(dir, 'dir', ', and overwriting the untracked file d');
  assert.equal(read(path.join(work, 'd')), 'precious\n');
  clean();
  /* B: the target tracks the file x, the work tree has an untracked directory x/ with files */
  write(path.join(work, 'x'), 'x\n');
  git(work, 'add', 'x'); git(work, 'commit', '-q', '-m', 'file');
  const file = rev(work, 'HEAD');
  git(work, 'rm', '-q', '--cached', 'x'); git(work, 'commit', '-q', '-m', 'none');
  fs.rmSync(path.join(work, 'x')); write(path.join(work, 'x', 'p'), 'precious\n');
  await ask(file, 'file', ', and overwriting the untracked directory x/');
  assert.equal(read(path.join(work, 'x', 'p')), 'precious\n');
  /* an empty directory there holds nothing to lose: not named */
  fs.rmSync(path.join(work, 'x', 'p'));
  await ask(file, 'file', '');
  clean();
  /* C: the index and the target track d/f, the work tree has an untracked file d in its place; y loses it */
  write(path.join(work, 'd', 'f'), 'f\n');
  git(work, 'add', 'd/f'); git(work, 'commit', '-q', '-m', 'dir');
  const dirC = rev(work, 'HEAD');
  fs.rmSync(path.join(work, 'd'), { recursive: true }); write(path.join(work, 'd'), 'precious\n');
  await ask('HEAD', 'dir', ', and overwriting the untracked file d');
  assert.equal(read(path.join(work, 'd')), 'precious\n');
  await yes('HEAD', 'dir', ', and overwriting the untracked file d');
  assert.equal(rev(work, 'HEAD'), dirC);
  assert.equal(read(path.join(work, 'd', 'f')), 'f\n', 'd is the directory again, the untracked file gone');
  clean();
  /* D: the index and the target track the file x, the work tree has a directory x/ in its place (git's
     --directory lists nothing there); y loses x/p and x/q */
  write(path.join(work, 'x'), 'x\n');
  git(work, 'add', 'x'); git(work, 'commit', '-q', '-m', 'file');
  fs.rmSync(path.join(work, 'x')); write(path.join(work, 'x', 'p'), 'precious\n'); write(path.join(work, 'x', 'q'), 'precious\n');
  await ask('HEAD', 'file', ', and overwriting 2 untracked files x/p, x/q');
  assert.equal(read(path.join(work, 'x', 'p')), 'precious\n');
  await yes('HEAD', 'file', ', and overwriting 2 untracked files x/p, x/q');
  assert.equal(read(path.join(work, 'x')), 'x\n', 'x is the file again, x/p and x/q gone');
  clean();
  assert.deepEqual(porcelain(work), []);
});

test('O h names nested repositories and distinguishes raw pathname bytes from a UTF-8 replacement character', async () => {
  const start = rev(work, 'HEAD');
  const ask = async (to: string, tail: string) => {
    await status();
    goTo('');
    const n = proc.calls.length, m = marked();
    await keys('O h');
    await asked('Hard reset main to (HEAD): ');
    await answer(to);
    await until(() => !!E.prompt, 'the hard-reset question');
    const prompt = E.prompt;
    await keys('n');
    await done(m);
    assert.equal(lastMessage(), 'Nothing reset');
    assert.deepEqual(writes(n), []);
    assert.equal(prompt, `Hard reset main to ${short(work, to)} dir, discarding every uncommitted change to tracked files${tail}? (y or n) `);
  };
  /* the target tracks sub/file; sub/ is now a repository of its own, which ls-files lists as a directory and
     never looks into, holding an untracked sub/file the reset overwrites */
  write(path.join(work, 'sub', 'file'), 'f\n');
  git(work, 'add', 'sub/file'); git(work, 'commit', '-q', '-m', 'dir');
  const dir = rev(work, 'HEAD');
  git(work, 'rm', '-q', '-r', '--cached', 'sub'); git(work, 'commit', '-q', '-m', 'none');
  git(path.join(work, 'sub'), 'init', '-q');
  write(path.join(work, 'sub', 'file'), 'precious\n');
  await ask(dir, ', and overwriting the untracked directory sub/');
  assert.equal(read(path.join(work, 'sub', 'file')), 'precious\n');
  git(work, 'reset', '-q', '--hard', start); fs.rmSync(path.join(work, 'sub'), { recursive: true, force: true });
  /* The valid UTF-8 directory can be queried by its exact name. On Unix, two other
     directories have names that cannot be passed as UTF-8 arguments. */
  const dirs = [Buffer.from('�'), ...(process.platform === 'win32' ? [] : [Buffer.of(0xfe), Buffer.of(0xff)])]
    .map(name => Buffer.concat([Buffer.from(work + path.sep), name]));
  const files = dirs.map(d => Buffer.concat([d, Buffer.from('/p')]));
  for (const [i, d] of dirs.entries()) { fs.mkdirSync(d); fs.writeFileSync(files[i], 'f\n'); }
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'dir');
  const bytes = rev(work, 'HEAD');
  git(work, 'read-tree', 'HEAD~1'); git(work, 'commit', '-q', '-m', 'none');   // the index without it, the file left in the work tree
  for (const f of files) fs.writeFileSync(f, 'precious\n');
  try {
    await ask(bytes, dirs.length === 1 ? ', and overwriting the untracked file �/p' : ', and overwriting 3 untracked files �/p, \\xfe/, \\xff/');
    for (const f of files) assert.equal(fs.readFileSync(f, 'utf8'), 'precious\n');
  } finally {
    git(work, 'reset', '-q', '--hard', start);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
  assert.deepEqual(porcelain(work), []);
});

test('refused: the resets under the image\'s replay, no child started', async () => {
  await status();
  const k = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => { for (const c of ['git-reset-soft', 'git-reset-mixed', 'git-reset-hard']) { try { ps.push(Promise.resolve(L(c))); } catch (e) { ps.push(Promise.reject(e)); } } });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, k, 'no child started');
});

test('fresh input: the resets refuse a macro answer', async () => {
  const dir = mkdir('fresh-history'), file = path.join(dir, 'a.txt');
  git(dir, 'init', '-q', '-b', 'main');
  write(file, 'base\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  git(dir, 'switch', '-qc', 'fork'); git(dir, 'commit', '--allow-empty', '-qm', 'unmerged');
  git(dir, 'switch', '-q', 'main');
  git(dir, 'tag', 'v');
  write(file, 'stashed\n'); git(dir, 'stash', 'push', '-qm', 'kept');
  write(file, 'staged\n'); git(dir, 'add', 'a.txt'); write(file, 'worktree\n');
  visit(file); await keys('SPC g g');

  for (const [sequence, writeFlag] of [
    ['O h RET y', '--hard'], ['O m RET y', '--mixed'],
  ]) {
    goTo('');
    const m = marked(), n = proc.calls.length;
    Ed.replayMacro(Ed.kbd(sequence).split(' '), 1);
    await done(m);
    assert.match(lastMessage(), /Confirmation requires fresh input in this frame/, sequence);
    assert.ok(proc.calls.slice(n).every(({ argv }) => !argv.includes(writeFlag)), sequence);
  }
  assert.equal(git(dir, 'show', ':a.txt'), 'staged\n');
  assert.equal(read(file), 'worktree\n');
});

test('fresh input: the hard reset refuses state changed while asking', async () => {
  const dir = mkdir('stale-history'), file = path.join(dir, 'a.txt'), collision = path.join(dir, 'collision');
  git(dir, 'init', '-q', '-b', 'main');
  write(file, 'base\n'); write(collision, 'tracked\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  const base = rev(dir, 'HEAD');
  git(dir, 'tag', 'v', base);
  git(dir, 'switch', '-qc', 'fork'); git(dir, 'commit', '--allow-empty', '-qm', 'unmerged');
  git(dir, 'switch', '-q', 'main'); git(dir, 'rm', '-q', 'collision'); git(dir, 'commit', '-qm', 'removed');
  visit(file); await keys('SPC g g');
  for (const change of [
    () => git(dir, 'commit', '--allow-empty', '-qm', 'another client moved HEAD'),
    () => write(collision, 'precious\n'),
  ]) {
    goTo('');
    await keys('O h'); await asked('Hard reset main to (HEAD): '); await answer(base);
    await question(`Hard reset main to ${short(dir, base)} base, discarding every uncommitted change to tracked files?`);
    change();
    const m = marked(), n = proc.calls.length, head = rev(dir, 'HEAD');
    await keys('y'); await done(m);
    assert.match(lastMessage(), /changed/i);
    assert.ok(!writes(n).includes('reset'));
    assert.equal(rev(dir, 'HEAD'), head);
  }
  assert.equal(read(collision), 'precious\n', 'the newly lost path was never approved');
});
