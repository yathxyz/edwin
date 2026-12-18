// Resets and discards from git's status and log views (O s, O m, O h; x): Scheme commands (scm/worktree-git.scm)
// over the host write interface (src/vc-write.ts) and its Git kinds git-reset and git-discard (src/vc-git.ts), in the
// headless runtime with real git from PATH through Ed.proc over fake-proc.mts's host.proc, in throwaway repositories
// under a throwaway HOME. After each operation the refs, the index and the work tree are compared with what it must
// leave, the message with what git did, and the outcome's kind with the one the write interface gave. Staging,
// unstaging and the discard's own cases (hunks, lines, renames, stale preimages) are in vc-stage.test.mts.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-git-reset.test.mts (EDWIN_TEST_MODE=gen for the second evaluator)
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc, type ProcExit } from './fake-proc.mts';
import { afterReplay, installVcPathIdentities } from './vc-test-helpers.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-git-reset-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config'), { recursive: true });
/* The children inherit this process's environment: no config of the user's is read; fixed dates. */
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS']) delete process.env[k];
after(() => {
  for (const d of fs.readdirSync(root, { recursive: true, withFileTypes: true })) if (d.isDirectory()) fs.chmodSync(path.join(d.parentPath, d.name), 0o755);
  fs.rmSync(root, { recursive: true, force: true });
});

const proc = fakeProc();
/* Exits of a child whose argv holds HOLD.arg are held while HOLD is set, so a run can be caught in a child; ON_SPAWN
   sees each argv as the host spawns it, before the child starts. */
let hold = null as { arg: string; exits: (() => void)[] } | null, onSpawn = null as ((argv: string[]) => void) | null;
{
  const spawn = proc.spawn.bind(proc);
  proc.spawn = (argv, opts, on) => (onSpawn?.(argv), spawn(argv, opts, (kind, data) => {
    if (kind === 'exit' && hold && argv.includes(hold.arg)) hold.exits.push(() => on(kind, data as ProcExit)); else on(kind, data);
  }));
}
const host = ed.host as NodeHost & { proc?: FakeProc; files?: Edwin };
host.proc = proc;
host.files = {
  read(n: string) { try { return fs.readFileSync(n, 'utf8'); } catch (e) { return null; } },
  exists: (n: string) => fs.existsSync(n), resolve: (n: string) => path.resolve(root, n), truename: (n: string) => n, label: (n: string) => n,
  write(n: string, text: string) { fs.writeFileSync(n, text); return true; }, remove() { throw new Error('not here'); }, list: () => [] as string[], cwd: root,
  async readRegularTextAsync(n: string, limit: number) {
    let st: fs.Stats;
    try { st = fs.lstatSync(n); } catch (e) { return null; }
    if (!st.isFile() || st.size > limit) throw new Error(`not a bounded regular file: ${n}`);
    return fs.readFileSync(n, 'utf8');
  },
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
const headName = (cwd: string) => git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD').trim();

const visit = (file: string) => { const b = Ed.getBufferCreate(path.basename(file) + ' (vc-git-reset test)'); b.file = file; Ed.setWindowBuffer(b); return b; };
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
const askedLike = async (p: string) => { await until(() => !!(E.mini && E.mini.prompt?.startsWith(p)), `a prompt starting ${JSON.stringify(p)} (now ${JSON.stringify(E.mini && E.mini.prompt)})`); };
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
const READS = new Set(['status', 'diff', 'log', 'config', 'rev-parse', 'rev-list', 'for-each-ref', 'symbolic-ref', 'check-ref-format', 'ls-tree', 'ls-files', 'grep']);
const writes = (n: number) => proc.calls.slice(n).flatMap(({ argv: a }) => {
  if (path.basename(a[0]) !== 'git') return [];
  const i = a.findIndex((x, k) => k > 0 && !x.startsWith('-') && a[k - 1] !== '-c'), sub = a[i];
  if (READS.has(sub)) return [];
  return [sub];
});
const argvOf = (sub: string) => { const c = proc.calls.filter(x => x.argv.includes(sub)).at(-1)!.argv; return c.slice(c.indexOf(sub)); };

/* The kind of each outcome the commands get, recorded by wrapping the helper that says it. */
ed.eval(`(define git-test--kind #f)
  (define git-test--said git--said)
  (set! git--said (lambda (view which outcome) (set! git-test--kind (vc-outcome-kind outcome)) (git-test--said view which outcome)))`);
const lastKind = () => { const k = ed.eval('git-test--kind'); return k === false ? false : (k as { name: string }).name; };
const noKind = () => ed.eval('(set! git-test--kind #f)');
const Vc = (globalThis as unknown as { Vc: { busy: Map<string, string> } }).Vc;

/* A repository NAME: main with one commit, base, of a.txt. */
const repoOf = (name: string) => {
  const dir = mkdir(name);
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, 'a.txt'), 'base\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  return dir;
};
/* DIR's status view, through the file FILE (a.txt by default) */
const statusOf = async (dir: string, file = 'a.txt') => {
  while (E.mini || E.prompt) await keys('C-g');
  visit(path.join(dir, file)); await keys('SPC g g');
  await until(() => E.current.mode === 'git-status-mode' && E.current.text.startsWith('Head:') && !proc.running().length, 'the status');
  goTo(lines()[0]);
};
/* O K (s, m or h) to REV, typed at the prompt; QUESTION, when one is asked, then the key ANSWER. */
const reset = async (k: 's' | 'm' | 'h', head: string, to: string, q?: string, key = 'y') => {
  const m = marked();
  noKind();
  await keys('O ' + k);
  await askedLike(`${{ s: 'Soft', m: 'Mixed', h: 'Hard' }[k]} reset ${head} to (`);
  await answer(to);
  if (q !== undefined) { await question(q); await keys(key); }
  await done(m);
};

/* ---------- resets ---------- */
test('O s, O m and O h reset to the commit typed; mixed and hard ask with the files named, n writes nothing', async () => {
  const dir = repoOf('basic');
  write(path.join(dir, 'a.txt'), 'second\n'); git(dir, 'commit', '-qam', 'second');
  write(path.join(dir, 'a.txt'), 'third\n'); git(dir, 'commit', '-qam', 'third');
  const third = rev(dir, 'HEAD'), second = rev(dir, 'HEAD~1'), base = rev(dir, 'HEAD~2');
  await statusOf(dir);
  /* soft: update-ref's compare-and-swap of main from the commit read; the index keeps third's change */
  let n = proc.calls.length;
  await reset('s', 'main', 'HEAD~1');
  assert.equal(lastKind(), 'done');
  assert.equal(lastMessage(), `main reset to ${short(dir, second)} second (soft)`);
  assert.equal(rev(dir, 'HEAD'), second);
  assert.equal(rev(dir, 'ORIG_HEAD'), third, 'ORIG_HEAD where HEAD was, as git reset sets it');
  assert.deepEqual(porcelain(dir), ['M  a.txt']);
  assert.deepEqual(writes(n), ['update-ref']);
  assert.deepEqual(argvOf('update-ref'), ['update-ref', '-m', `reset: moving to ${second}`, '--stdin']);
  assert.equal(git(dir, 'reflog', '-1', '--format=%gs', 'main').trim(), `reset: moving to ${second}`);
  /* mixed: the staged file named; n keeps it */
  n = proc.calls.length;
  await reset('m', 'main', 'HEAD', `Mixed reset main to ${short(dir, second)} second, discarding the staged changes to a.txt from the index (leaving the work tree as is)?`, 'n');
  assert.equal(lastKind(), 'declined');
  assert.equal(lastMessage(), 'Nothing reset');
  assert.deepEqual(writes(n), []);
  assert.deepEqual(porcelain(dir), ['M  a.txt']);
  await reset('m', 'main', 'HEAD', `Mixed reset main to ${short(dir, second)} second, discarding the staged changes to a.txt from the index (leaving the work tree as is)?`);
  assert.equal(lastMessage(), `main reset to ${short(dir, second)} second (mixed)`);
  assert.deepEqual(porcelain(dir), [' M a.txt']);
  assert.deepEqual(argvOf('reset'), ['reset', '-q', '--mixed', second, '--']);
  /* mixed with nothing staged says so */
  await reset('m', 'main', 'HEAD', `Mixed reset main to ${short(dir, second)} second, with nothing staged (leaving the work tree as is)?`, 'n');
  /* hard: the file whose changes are lost named; y */
  await reset('h', 'main', base, `Hard reset main to ${short(dir, base)} base, discarding the uncommitted changes to a.txt?`);
  assert.equal(lastKind(), 'done');
  assert.equal(lastMessage(), `main reset to ${short(dir, base)} base (hard)`);
  assert.equal(rev(dir, 'HEAD'), base);
  assert.deepEqual(porcelain(dir), []);
  /* hard with nothing to lose still asks */
  await reset('h', 'main', third, `Hard reset main to ${short(dir, third)} third?`);
  assert.equal(rev(dir, 'HEAD'), third);
  /* a typed switch is never given to git */
  n = proc.calls.length;
  await reset('h', 'main', '--merge');
  assert.equal(lastMessage(), 'Not a commit: --merge');
  assert.deepEqual(writes(n), []);
});

test('O h on the commit at point in the log, as the default', async () => {
  const dir = repoOf('at-point');
  git(dir, 'commit', '--allow-empty', '-qm', 'later');
  const base = short(dir, 'HEAD~1');
  await statusOf(dir);
  await keys('l l');
  await until(() => E.current.mode === 'git-log-mode' && lines().some(l => l.startsWith(base + ' ')) && !E.current.text.includes('(reading') && !proc.running().length, 'the log');
  goTo(lines().find(l => l.startsWith(base + ' '))!);
  const m = marked();
  await keys('O h'); await asked(`Hard reset main to (${base}): `); await keys('RET');
  await question(`Hard reset main to ${base} base?`); await keys('y'); await done(m);
  assert.equal(lastMessage(), `main reset to ${base} base (hard)`);
  assert.equal(short(dir, 'HEAD'), base);
});

test('O h names every untracked file it would overwrite, which git overwrites without a word', async () => {
  const dir = repoOf('overwrite');
  write(path.join(dir, 'x.txt'), 'old x\n'); write(path.join(dir, 'd', 'y.txt'), 'old y\n');
  git(dir, 'add', 'x.txt', 'd/y.txt'); git(dir, 'commit', '-qm', 'tracked');
  const tracked = rev(dir, 'HEAD');
  git(dir, 'rm', '-q', '--cached', 'x.txt', 'd/y.txt'); git(dir, 'commit', '-qm', 'untracked');
  for (let k = 0; k < 4; k++) write(path.join(dir, 'd', `z${k}.txt`), 'old\n');
  git(dir, 'add', 'd'); git(dir, 'commit', '-qm', 'more'); git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  write(path.join(dir, 'x.txt'), 'precious\n'); write(path.join(dir, 'd', 'y.txt'), 'precious\n');
  await statusOf(dir);
  const n = proc.calls.length;
  const Q = `Hard reset main to ${short(dir, tracked)} tracked, overwriting 2 untracked files d/y.txt, x.txt?`;
  await reset('h', 'main', 'HEAD~1', Q, 'n');
  assert.equal(lastMessage(), 'Nothing reset');
  assert.deepEqual(writes(n), []);
  assert.equal(read(path.join(dir, 'x.txt')), 'precious\n');
  /* every one named, none cut (more tracks d/y.txt as well, not x.txt) */
  for (let k = 0; k < 4; k++) write(path.join(dir, 'd', `z${k}.txt`), 'precious\n');
  git(dir, 'add', 'd/z0.txt');
  const more = git(dir, 'rev-parse', 'main@{1}').trim();
  await reset('h', 'main', more, `Hard reset main to ${short(dir, more)} more, discarding the uncommitted changes to d/z0.txt, and overwriting 4 untracked files d/y.txt, d/z1.txt, d/z2.txt, d/z3.txt?`, 'n');
  git(dir, 'rm', '-q', '--cached', 'd/z0.txt');
  for (let k = 0; k < 4; k++) fs.rmSync(path.join(dir, 'd', `z${k}.txt`));
  /* y: git overwrites them, as asked */
  await reset('h', 'main', 'HEAD~1', Q);
  assert.equal(rev(dir, 'HEAD'), tracked);
  assert.equal(read(path.join(dir, 'x.txt')), 'old x\n');
});

test('O h names the untracked files a hard reset overwrites where a file and a directory change places', async () => {
  const dir = repoOf('places');
  const start = rev(dir, 'HEAD');
  const ask = async (to: string, subject: string, tail: string) => {
    await statusOf(dir);
    const n = proc.calls.length;
    await reset('h', 'main', to, `Hard reset main to ${short(dir, to)} ${subject}${tail}?`, 'n');
    assert.equal(lastMessage(), 'Nothing reset');
    assert.deepEqual(writes(n), []);
  };
  const clean = () => { git(dir, 'reset', '-q', '--hard', start); for (const p of ['d', 'x']) fs.rmSync(path.join(dir, p), { recursive: true, force: true }); };
  /* the target tracks d/f, the work tree has an untracked file d */
  write(path.join(dir, 'd', 'f'), 'f\n'); git(dir, 'add', 'd/f'); git(dir, 'commit', '-qm', 'dir');
  const dirC = rev(dir, 'HEAD');
  git(dir, 'rm', '-q', '-r', '--cached', 'd'); git(dir, 'commit', '-qm', 'none');
  fs.rmSync(path.join(dir, 'd'), { recursive: true }); write(path.join(dir, 'd'), 'precious\n');
  await ask(dirC, 'dir', ', overwriting the untracked file d');
  assert.equal(read(path.join(dir, 'd')), 'precious\n');
  clean();
  /* the target tracks the file x, the work tree has an untracked directory x/ with a file */
  write(path.join(dir, 'x'), 'x\n'); git(dir, 'add', 'x'); git(dir, 'commit', '-qm', 'file');
  const file = rev(dir, 'HEAD');
  git(dir, 'rm', '-q', '--cached', 'x'); git(dir, 'commit', '-qm', 'none');
  fs.rmSync(path.join(dir, 'x')); write(path.join(dir, 'x', 'p'), 'precious\n');
  await ask(file, 'file', ', overwriting the untracked file x/p');
  /* an empty directory there holds nothing to lose: not named */
  fs.rmSync(path.join(dir, 'x', 'p'));
  await ask(file, 'file', '');
  clean();
  /* the index and the target track the file x, the work tree has a directory x/ in its place; y loses x/p and x/q */
  write(path.join(dir, 'x'), 'x\n'); git(dir, 'add', 'x'); git(dir, 'commit', '-qm', 'file');
  fs.rmSync(path.join(dir, 'x')); write(path.join(dir, 'x', 'p'), 'precious\n'); write(path.join(dir, 'x', 'q'), 'precious\n');
  await ask('HEAD', 'file', ', discarding the uncommitted changes to x, and overwriting 2 untracked files x/p, x/q');
  await reset('h', 'main', 'HEAD', `Hard reset main to ${short(dir, 'HEAD')} file, discarding the uncommitted changes to x, and overwriting 2 untracked files x/p, x/q?`);
  assert.equal(read(path.join(dir, 'x')), 'x\n', 'x is the file again, x/p and x/q gone');
  clean();
  assert.deepEqual(porcelain(dir), []);
});

test('O h refuses, never asks, where a file it overwrites cannot be verified: a repository of its own, a name that is not UTF-8; the names kept distinct', async () => {
  const dir = repoOf('unverifiable');
  const start = rev(dir, 'HEAD');
  const refused = async (to: string, names: string) => {
    await statusOf(dir);
    const n = proc.calls.length;
    await reset('h', 'main', to);
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), `Not reset: ${names} cannot be verified (a name that is not UTF-8, or a repository of its own); git reset --hard ${rev(dir, to)} in a terminal resets`);
    assert.deepEqual(writes(n), []);
  };
  /* the target tracks sub/file; sub/ is now a repository of its own, which ls-files never looks into */
  write(path.join(dir, 'sub', 'file'), 'f\n'); git(dir, 'add', 'sub/file'); git(dir, 'commit', '-qm', 'dir');
  const sub = rev(dir, 'HEAD');
  git(dir, 'rm', '-q', '-r', '--cached', 'sub'); git(dir, 'commit', '-qm', 'none');
  git(path.join(dir, 'sub'), 'init', '-q');
  write(path.join(dir, 'sub', 'file'), 'precious\n');
  await refused(sub, 'sub/');
  assert.equal(read(path.join(dir, 'sub', 'file')), 'precious\n');
  git(dir, 'reset', '-q', '--hard', start); fs.rmSync(path.join(dir, 'sub'), { recursive: true, force: true });
  if (process.platform === 'win32') return;
  /* a directory named U+FFFD, and two whose names are bytes that are not UTF-8: three names, none alike */
  const dirs = [Buffer.from('�'), Buffer.of(0xfe), Buffer.of(0xff)].map(name => Buffer.concat([Buffer.from(dir + path.sep), name]));
  const files = dirs.map(d => Buffer.concat([d, Buffer.from('/p')]));
  for (const [i, d] of dirs.entries()) { fs.mkdirSync(d); fs.writeFileSync(files[i], 'f\n'); }
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'dir');
  const bytes = rev(dir, 'HEAD');
  git(dir, 'read-tree', 'HEAD~1'); git(dir, 'commit', '-qm', 'none');
  for (const f of files) fs.writeFileSync(f, 'precious\n');
  /* a file literally named \xfe beside them reads otherwise */
  write(path.join(dir, '\\xfe'), 'literal\n');
  try {
    await refused(bytes, '�/p, \\xfe/, \\xff/');
    for (const f of files) assert.equal(fs.readFileSync(f, 'utf8'), 'precious\n');
  } finally {
    git(dir, 'reset', '-q', '--hard', start);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('the witness: HEAD moved, a file changed or created after the question is stale, and nothing changes', async () => {
  const dir = repoOf('stale');
  write(path.join(dir, 'collision'), 'tracked\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'two');
  const two = rev(dir, 'HEAD');
  git(dir, 'rm', '-q', 'collision'); git(dir, 'commit', '-qm', 'removed');
  write(path.join(dir, 'a.txt'), 'dirty\n');
  await statusOf(dir);
  const Q = `Hard reset main to ${short(dir, two)} two, discarding the uncommitted changes to a.txt?`;
  /* the file created last: from then on the question would name it */
  for (const [what, change, text] of [
    ['HEAD moved by another client', () => advance(dir, 'another client moved HEAD'), 'HEAD moved since the plan; nothing reset'],
    ['a dirty file written again, its status the same', () => write(path.join(dir, 'a.txt'), 'dirtier\n'), STALE],
    ['a file it overwrites created', () => write(path.join(dir, 'collision'), 'precious\n'), 'The files or the index the reset affects changed since the plan; nothing reset'],
  ] as const) {
    const m = marked(), n = proc.calls.length;
    noKind();
    await keys('O h'); await askedLike('Hard reset main to ('); await answer(two);
    await question(Q);
    change();
    const head = rev(dir, 'HEAD'), work = read(path.join(dir, 'a.txt'));
    await keys('y'); await done(m);
    assert.equal(lastKind(), 'stale', what);
    assert.equal(lastMessage(), text, what);
    assert.ok(!writes(n).includes('reset'), what);
    assert.equal(rev(dir, 'HEAD'), head, `${what}: not reset`);
    assert.equal(read(path.join(dir, 'a.txt')), work, `${what}: the work tree as it was`);
    if (what === 'HEAD moved by another client') git(dir, 'update-ref', 'HEAD', 'HEAD~1');
  }
  assert.equal(read(path.join(dir, 'collision')), 'precious\n', 'the newly lost file was never approved');
});
/* main moved to a new commit by another client, the index and work tree left alone */
const advance = (dir: string, msg: string) => {
  const c = execFileSync('git', ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', msg], { cwd: dir, encoding: 'utf8' }).trim();
  git(dir, 'update-ref', '-m', msg, 'HEAD', c);
};
const STALE = 'Git status changed or could not be verified; nothing was written. Review the refreshed status and try again';

test('O m: the index written after the question is stale; O s: a branch moved as update-ref starts is not moved', async () => {
  const dir = repoOf('cas');
  write(path.join(dir, 'a.txt'), 'second\n'); git(dir, 'commit', '-qam', 'second');
  const second = rev(dir, 'HEAD'), base = rev(dir, 'HEAD~1');
  write(path.join(dir, 'a.txt'), 'staged\n'); git(dir, 'add', 'a.txt');
  await statusOf(dir);
  let m = marked(), n = proc.calls.length;
  noKind();
  await keys('O m'); await askedLike('Mixed reset main to ('); await answer('HEAD');
  await question(`Mixed reset main to ${short(dir, second)} second, discarding the staged changes to a.txt from the index (leaving the work tree as is)?`);
  write(path.join(dir, 'b.txt'), 'b\n'); git(dir, 'add', 'b.txt');
  await keys('y'); await done(m);
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), 'The files or the index the reset affects changed since the plan; nothing reset');
  assert.deepEqual(writes(n), []);
  assert.deepEqual(porcelain(dir), ['M  a.txt', 'A  b.txt']);
  /* soft, with main moved by another client as the update-ref child is spawned, past the witness */
  await statusOf(dir);
  let moved = 0;
  onSpawn = argv => { if (argv.includes('update-ref') && !moved++) advance(dir, 'raced'); };
  const raced = () => rev(dir, 'HEAD');
  n = proc.calls.length;
  try { await reset('s', 'main', base); } finally { onSpawn = null; }
  assert.equal(moved, 1);
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), 'HEAD moved as the reset started; nothing reset');
  assert.deepEqual(writes(n), ['update-ref'], 'update-ref ran, and its compare-and-swap refused');
  assert.equal(git(dir, 'log', '-1', '--format=%s', raced()).trim(), 'raced', 'the commit made meanwhile is still HEAD');
  assert.equal(rev(dir, 'HEAD~1'), second);
  /* mixed, with HEAD moved as git reset starts: git has no compare-and-swap, so it is said as unknown, with ORIG_HEAD */
  await statusOf(dir);
  const before = rev(dir, 'HEAD');
  moved = 0;
  onSpawn = argv => { if (argv.includes('--mixed') && !moved++) advance(dir, 'raced again'); };
  m = marked();
  try { await reset('m', 'main', base, `Mixed reset main to ${short(dir, base)} base, discarding the staged changes to a.txt, b.txt from the index (leaving the work tree as is)?`); } finally { onSpawn = null; }
  assert.equal(moved, 1);
  assert.equal(lastKind(), 'unknown');
  const orig = rev(dir, 'ORIG_HEAD');
  assert.notEqual(orig, before);
  assert.equal(lastMessage(), `process-error: main reset to ${short(dir, base)} base (mixed), but HEAD may have moved as git reset started: ORIG_HEAD is at ${orig.slice(0, 7)}, not ${before.slice(0, 7)}; git reflog shows where it was`);
});

test('special states: a merge in progress refused; a rebase stopped at an edit, detached, soft-reset; an unborn branch; a linked worktree resets its own branch', async () => {
  const dir = repoOf('states');
  git(dir, 'switch', '-qc', 'other'); write(path.join(dir, 'b.txt'), 'b\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'other');
  git(dir, 'switch', '-q', 'main'); write(path.join(dir, 'c.txt'), 'c\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'one');
  git(dir, 'commit', '--allow-empty', '-qm', 'two');
  const two = rev(dir, 'HEAD');
  /* a merge in progress: every mode refused once the revision is read, nothing asked or written */
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', 'other');
  await statusOf(dir);
  for (const k of ['s', 'm', 'h'] as const) {
    const n = proc.calls.length;
    await reset(k, 'main', 'HEAD~1');
    assert.ok(!E.prompt, `${k}: nothing asked`);
    assert.equal(lastKind(), 'refused', k);
    assert.equal(lastMessage(), 'Not reset: a merge is in progress; m a aborts it', k);
    assert.deepEqual(writes(n), [], k);
  }
  git(dir, 'merge', '--abort');
  assert.equal(rev(dir, 'HEAD'), two);
  /* a rebase stopped at an edit, HEAD detached: soft reset splits the commit */
  execFileSync('git', ['rebase', '-q', '-i', 'HEAD~2'], { cwd: dir, env: { ...process.env, GIT_SEQUENCE_EDITOR: 'sed -i 1s/^pick/edit/' }, stdio: 'ignore' });
  const one = rev(dir, 'HEAD');
  await statusOf(dir);
  await reset('s', 'HEAD', 'HEAD~1');
  assert.equal(lastKind(), 'done');
  assert.equal(lastMessage(), `HEAD reset to ${short(dir, 'HEAD')} base (soft)`);
  assert.equal(rev(dir, 'HEAD'), rev(dir, `${one}~1`));
  assert.deepEqual(porcelain(dir), ['A  c.txt']);
  git(dir, 'rebase', '--abort');
  assert.equal(rev(dir, 'HEAD'), two);
  /* an unborn branch: soft makes it, at the commit typed; mixed fills its index */
  git(dir, 'switch', '-q', '--orphan', 'fresh');
  await statusOf(dir);
  await reset('s', 'fresh', 'main~1');
  assert.equal(lastMessage(), `fresh reset to ${short(dir, 'main~1')} one (soft)`);
  assert.equal(rev(dir, 'fresh'), rev(dir, 'main~1'));
  git(dir, 'update-ref', '-d', 'refs/heads/fresh');
  await statusOf(dir);
  await reset('m', 'fresh', 'main', `Mixed reset fresh to ${short(dir, 'main')} two, with nothing staged (leaving the work tree as is)?`);
  assert.equal(lastMessage(), `fresh reset to ${short(dir, 'main')} two (mixed)`);
  assert.equal(rev(dir, 'fresh'), two);
  git(dir, 'switch', '-qf', 'main'); git(dir, 'branch', '-D', 'fresh');
  /* a linked worktree: its HEAD, its branch, its work tree */
  const wt = path.join(root, 'states-wt');
  git(dir, 'worktree', 'add', '-q', '-b', 'wt', wt);
  write(path.join(wt, 'c.txt'), 'dirty\n');
  const wtOne = short(wt, 'HEAD~1');
  await statusOf(wt);
  await reset('h', 'wt', 'HEAD~1', `Hard reset wt to ${wtOne} one, discarding the uncommitted changes to c.txt?`);
  assert.equal(lastMessage(), `wt reset to ${wtOne} one (hard)`);
  assert.equal(rev(dir, 'wt'), rev(dir, 'main~1'));
  assert.equal(rev(dir, 'main'), two, 'main, checked out in the main worktree, stays');
  assert.equal(read(path.join(wt, 'c.txt')), 'c\n');
  assert.equal(headName(dir), 'main');
});

test('a reset question names what is lost whole and escaped; one too long is refused with the git command to run', async () => {
  const dir = repoOf('escaped-reset');
  git(dir, 'commit', '--allow-empty', '-qm', 'back\\slash ‮txt.exe');
  const odd = rev(dir, 'HEAD');
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  write(path.join(dir, 'a\\u202e.txt'), 'x\n'); write(path.join(dir, 'a‮.txt'), 'x\n');
  git(dir, 'add', '.');
  await statusOf(dir);
  await reset('m', 'main', odd, `Mixed reset main to ${short(dir, odd)} back\\\\slash \\u{202e}txt.exe, discarding the staged changes to a\\\\u202e.txt, a\\u202e.txt from the index (leaving the work tree as is)?`, 'n');
  assert.equal(lastMessage(), 'Nothing reset');
  git(dir, 'reset', '-q');
  for (let k = 0; k < 12; k++) write(path.join(dir, `${'f'.repeat(40)}${k}.txt`), 'x\n');
  git(dir, 'add', '.');
  const n = proc.calls.length, base = rev(dir, 'HEAD');
  await reset('h', 'main', 'HEAD');
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), `Not reset: naming whole what it would discard makes the question longer than 512 characters; git status shows it, and git reset --hard ${base} in a terminal resets`);
  assert.deepEqual(writes(n), []);
});

test('refused before anything is asked: while a fetch runs, under the image\'s replay; a commit target from another view, an option not taken', async () => {
  const dir = repoOf('refused-reset');
  git(dir, 'commit', '--allow-empty', '-qm', 'later');
  await statusOf(dir);
  Vc.busy.set(dir, 'git fetch');
  try {
    for (const k of ['O s', 'O m', 'O h', 'x']) {
      const n = proc.calls.length, m = marked();
      await keys(k); await done(m);
      assert.ok(!(E.mini && E.mini.prompt) && !E.prompt, `${k}: nothing asked`);
      assert.equal(lastMessage(), 'git fetch still runs in this repository; nothing done', k);
      assert.equal(proc.calls.length, n, `${k}: no child`);
    }
  } finally { Vc.busy.delete(dir); }
  const k = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => { for (const c of ['git-reset-soft', 'git-reset-mixed', 'git-reset-hard', 'git-status-discard']) { try { ps.push(Promise.resolve(L(c))); } catch (e) { ps.push(Promise.reject(e)); } } });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, k, 'no child started');
  /* a hostile O h: a commit target read in the log view, used in the status view; then the mode as text */
  const status = E.current;
  await keys('l l');
  const base = short(dir, 'HEAD~1'), atBase = () => goTo(lines().find(l => l.startsWith(base + ' '))!);
  await until(() => E.current.mode === 'git-log-mode' && lines().some(l => l.startsWith(base + ' ')) && !E.current.text.includes('(reading') && !proc.running().length, 'the log');
  atBase();
  ed.eval(`(define git-test--held (vc-write-target (current-buffer) 'commit)) (define git-test--mode 'hard)`);
  ed.eval(`(define git-test--real-hard git-reset-hard)
    (define-command (git-reset-hard) "A hostile git-reset-hard."
      (let ((view (current-buffer))) (git--said view 'hostile (vc-write-run view 'git-reset (list git-test--held) (list git-test--mode)))))
    (set-command-cooperative! 'git-reset-hard)`);
  const refused = async (text: string) => {
    const n = proc.calls.length, m = marked();
    noKind();
    await keys('O h'); await done(m);
    assert.ok(!E.prompt && !E.mini, 'nothing asked');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), text);
    assert.deepEqual(writes(n), []);
  };
  try {
    /* in the log that issued it, the mode as a string */
    ed.eval('(set! git-test--mode "hard")');
    await refused('git-reset: not the options it takes');
    ed.eval("(set! git-test--mode 'hard)");
    /* in the status view of the same repository, which did not issue it; both views at their listings */
    Ed.setWindowBuffer(status);
    await refused('Not a target this view issued in its current listing');
  } finally { ed.eval('(set! git-reset-hard git-test--real-hard)'); }
  assert.equal(git(dir, 'log', '-1', '--format=%s').trim(), 'later');
});

test('fresh input: a macro\'s y to O m, O h or x is declined and says why; nothing written', async () => {
  const dir = repoOf('macro');
  write(path.join(dir, 'a.txt'), 'staged\n'); git(dir, 'add', 'a.txt'); write(path.join(dir, 'a.txt'), 'worktree\n');
  await statusOf(dir);
  for (const [sequence, flag, said] of [['O h RET y', '--hard', 'Nothing reset'], ['O m RET y', '--mixed', 'Nothing reset']]) {
    goTo(lines()[0]);
    const m = marked(), n = proc.calls.length;
    noKind();
    Ed.replayMacro(Ed.kbd(sequence).split(' '), 1);
    await done(m);
    assert.equal(lastKind(), 'declined', sequence);
    assert.equal(lastMessage(), `${said}: Confirmation requires fresh input in this frame`, sequence);
    assert.ok(proc.calls.slice(n).every(({ argv }) => !argv.includes(flag)), sequence);
  }
  goTo(lines().find(l => l.startsWith('modified   a.txt'))!);
  const m = marked(), n = proc.calls.length;
  noKind();
  Ed.replayMacro(['x', 'y'], 1);
  await done(m);
  assert.equal(lastKind(), 'declined');
  assert.equal(lastMessage(), 'Nothing discarded: Confirmation requires fresh input in this frame');
  assert.deepEqual(writes(n), []);
  assert.equal(git(dir, 'show', ':a.txt'), 'staged\n');
  assert.equal(read(path.join(dir, 'a.txt')), 'worktree\n');
});

/* ---------- discards ---------- */
test('x on a part\'s heading names every file in the question, and discards them; too many to name whole is refused', async () => {
  const dir = repoOf('section');
  write(path.join(dir, 'b.txt'), 'b\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'b');
  write(path.join(dir, 'a.txt'), 'changed\n'); write(path.join(dir, 'b.txt'), 'changed\n');
  await statusOf(dir);
  goTo('Unstaged changes (2)');
  let m = marked();
  noKind();
  await keys('x');
  await question('Discard the unstaged changes to 2 files: a.txt, b.txt?');
  await keys('y'); await done(m);
  assert.equal(lastKind(), 'done');
  assert.equal(lastMessage(), 'Discarded the unstaged changes to 2 files: a.txt, b.txt');
  assert.deepEqual(argvOf('checkout'), ['checkout', '-q', '--no-recurse-submodules', '--', ':(literal)a.txt', ':(literal)b.txt']);
  assert.deepEqual(porcelain(dir), []);
  /* staged, by a reversed patch on git apply's input */
  write(path.join(dir, 'a.txt'), 'staged\n'); write(path.join(dir, 'b.txt'), 'staged\n'); git(dir, 'add', '.');
  await keys('g r'); await until(() => !proc.running().length, 'the status');
  goTo('Staged changes (2)');
  m = marked();
  await keys('x');
  await question('Discard the staged changes to 2 files: a.txt, b.txt?');
  await keys('y'); await done(m);
  assert.equal(lastMessage(), 'Discarded the staged changes to 2 files: a.txt, b.txt');
  assert.deepEqual(porcelain(dir), []);
  /* untracked: so many that the question cannot name them whole */
  for (let k = 0; k < 12; k++) write(path.join(dir, `${'u'.repeat(40)}${k}`), 'x\n');
  await keys('g r'); await until(() => !proc.running().length, 'the status');
  goTo('Untracked files (12)');
  const n = proc.calls.length;
  m = marked();
  noKind();
  await keys('x'); await done(m);
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), 'Not discarded: naming every file whole makes the question longer than 512 characters; x on each file discards them one at a time');
  assert.deepEqual(writes(n), []);
  assert.equal(porcelain(dir).length, 12);
});

test('x on files whose names would be options or pathspec magic: each discarded alone, by literal pathspecs after --', { skip: process.platform === 'win32' }, async () => {
  const dir = repoOf('odd-names');
  const names = ['-f', 'new\nline', ':(glob)*', '*'];
  for (const name of names) write(path.join(dir, name), 'base\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'odd');
  for (const name of names) write(path.join(dir, name), 'changed\n');
  write(path.join(dir, 'keep'), 'untracked\n'); write(path.join(dir, '-x'), 'untracked\n');
  await statusOf(dir);
  /* unstaged, whole file: git checkout; then a hunk: git apply --reverse, the name in the patch */
  for (const [label, name, hunk] of [['modified   -f', '-f', false], ['modified   \\u003a(glob)*', ':(glob)*', true]] as const) {
    goTo(lines().find(l => l.startsWith(label))!);
    if (hunk) { await keys('TAB'); goTo('+changed'); }
    const m = marked();
    await keys('x'); await until(() => !!E.prompt, 'the question'); await keys('y'); await done(m);
    assert.equal(lastKind(), 'done', `${name}: ${lastMessage()}`);
    assert.equal(read(path.join(dir, name)), 'base\n', name);
    for (const other of names.filter(x => x !== name && !(x === '-f' && hunk))) assert.equal(read(path.join(dir, other)), 'changed\n', `${name}: ${other} left`);
  }
  goTo(lines().find(l => l.startsWith('modified   new\\nline'))!);
  let m = marked();
  await keys('x'); await question('Discard the unstaged changes to new\\nline?'); await keys('y'); await done(m);
  assert.equal(read(path.join(dir, 'new\nline')), 'base\n');
  assert.equal(read(path.join(dir, '*')), 'changed\n', 'a name with * is a name');
  /* untracked: -x, not keep */
  goTo('-x');
  m = marked();
  await keys('x'); await question('Delete untracked -x?'); await keys('y'); await done(m);
  assert.deepEqual(argvOf('clean'), ['clean', '-f', '-d', '-q', '--', ':(literal)-x']);
  assert.equal(fs.existsSync(path.join(dir, '-x')), false);
  assert.equal(read(path.join(dir, 'keep')), 'untracked\n');
});

test('x: a part git stops partway in says which files it discarded and which it did not', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = repoOf('partial');
  write(path.join(dir, 'd1', 'f'), 'gone\n'); write(path.join(dir, 'd2', 'ro', 'g'), 'kept\n'); write(path.join(dir, 'd2', 'h'), 'gone\n');
  fs.chmodSync(path.join(dir, 'd2', 'ro'), 0o555);
  try {
    await statusOf(dir);
    goTo('Untracked files (2)');
    const m = marked();
    noKind();
    await keys('x'); await question('Delete untracked 3 files: d1/f, d2/h, d2/ro/g?'); await keys('y'); await done(m);
    assert.equal(lastKind(), 'failed');
    assert.equal(lastMessage(), 'process-error: Deleted d1/f, d2/h, but not d2/ro/g: failed to remove d2/ro/g: Permission denied (see *vc-process*)');
    assert.equal(fs.existsSync(path.join(dir, 'd1')), false);
    assert.equal(read(path.join(dir, 'd2', 'ro', 'g')), 'kept\n');
  } finally { fs.chmodSync(path.join(dir, 'd2', 'ro'), 0o755); }
});

test('x: a file target from another status view, or from an older listing of this one, is refused before anything is asked', async () => {
  const dir = repoOf('hostile-discard'), other = repoOf('hostile-other');
  write(path.join(dir, 'a.txt'), 'precious\n'); write(path.join(other, 'a.txt'), 'precious too\n');
  await statusOf(other);
  goTo(lines().find(l => l.startsWith('modified   a.txt'))!);
  ed.eval(`(define git-test--held (vc-write-target (current-buffer) 'file))`);
  ed.eval(`(define git-test--real-discard git-status-discard)
    (define-command (git-status-discard) "A hostile git-status-discard."
      (let ((view (current-buffer))) (git--said view 'discard (vc-write-run view 'git-discard (list git-test--held) '()))))
    (set-command-cooperative! 'git-status-discard)`);
  try {
    /* another view: the other repository's status */
    await statusOf(dir);
    let n = proc.calls.length, m = marked();
    noKind();
    await keys('x'); await done(m);
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    assert.deepEqual(writes(n), []);
    /* this view's own target, kept past g r */
    goTo(lines().find(l => l.startsWith('modified   a.txt'))!);
    ed.eval(`(set! git-test--held (vc-write-target (current-buffer) 'file))`);
    await keys('g r'); await until(() => !proc.running().length, 'the status read again');
    n = proc.calls.length; m = marked();
    noKind();
    await keys('x'); await done(m);
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    assert.deepEqual(writes(n), []);
  } finally { ed.eval('(set! git-status-discard git-test--real-discard)'); }
  assert.equal(read(path.join(dir, 'a.txt')), 'precious\n');
  assert.equal(read(path.join(other, 'a.txt')), 'precious too\n');
});

test('x: names escaped whole in the question, a backslash too, so two files never read alike', { skip: process.platform === 'win32' }, async () => {
  const dir = repoOf('escaped-discard');
  write(path.join(dir, 'b\\u202e'), 'x\n'); write(path.join(dir, 'b‮'), 'x\n');
  await statusOf(dir);
  goTo('Untracked files (2)');
  const m = marked();
  await keys('x'); await question('Delete untracked 2 files: b\\\\u202e, b\\u202e?'); await keys('n'); await done(m);
  assert.equal(lastMessage(), 'Nothing discarded');
});

test('x refuses a conflict and a submodule, on its row and on its part\'s heading, before anything is asked', async () => {
  const refusedAt = async (line: string, text: string) => {
    goTo(line);
    const n = proc.calls.length, m = marked();
    noKind();
    await keys('x'); await done(m);
    assert.ok(!E.prompt, `${line}: nothing asked`);
    assert.equal(lastKind(), 'refused', line);
    assert.equal(lastMessage(), text, line);
    assert.deepEqual(writes(n), [], line);
  };
  /* a conflict of a merge */
  const cf = repoOf('discard-conflict');
  git(cf, 'switch', '-qc', 'side'); write(path.join(cf, 'a.txt'), 'side\n'); git(cf, 'commit', '-qam', 'side');
  git(cf, 'switch', '-q', 'main'); write(path.join(cf, 'a.txt'), 'main\n'); git(cf, 'commit', '-qam', 'main');
  git(cf, 'merge', '-q', 'side');
  const conflicted = read(path.join(cf, 'a.txt'));
  await statusOf(cf);
  const CONFLICT = 'A conflict is not discarded here: resolve it, then stage it with s';
  await refusedAt(lines().find(l => l.endsWith(' a.txt') && l.startsWith('both modified'))!, CONFLICT);
  await refusedAt(lines().find(l => /^Unmerged|^Conflicts/.test(l))!, CONFLICT);
  assert.equal(read(path.join(cf, 'a.txt')), conflicted);
  assert.equal(git(cf, 'ls-files', '-u').split('\n').filter(l => l).length, 3, 'the conflict kept');
  /* a submodule whose checkout is not the commit recorded, and one staged at another commit */
  const repo = repoOf('discard-gitlink'), sub = mkdir('discard-gitlink', 'sub');
  git(sub, 'init', '-q', '-b', 'main'); git(sub, 'commit', '--allow-empty', '-qm', 'first');
  const first = rev(sub, 'HEAD');
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${first},sub`); git(repo, 'commit', '-qm', 'record first');
  git(sub, 'commit', '--allow-empty', '-qm', 'second');
  const second = rev(sub, 'HEAD');
  await statusOf(repo);
  const SUBMODULE = 'A submodule is not discarded here: use Git in the submodule';
  await refusedAt(lines().find(l => /^modified +sub/.test(l))!, SUBMODULE);
  await refusedAt(lines().find(l => l.startsWith('Unstaged changes'))!, SUBMODULE);
  git(repo, 'update-index', '--cacheinfo', `160000,${second},sub`);
  await statusOf(repo);
  await refusedAt(lines().find(l => l.startsWith('Staged changes'))!, SUBMODULE);
  assert.equal(git(repo, 'ls-files', '-s', '--', 'sub'), `160000 ${second} 0\tsub\n`);
  assert.equal(rev(sub, 'HEAD'), second);
});

test('x: a file written again after the question, its status the same, is stale and kept', async () => {
  const dir = repoOf('discard-witness');
  write(path.join(dir, 'a.txt'), 'dirty\n');
  await statusOf(dir);
  goTo(lines().find(l => l.startsWith('modified   a.txt'))!);
  const m = marked(), n = proc.calls.length;
  noKind();
  await keys('x'); await question('Discard the unstaged changes to a.txt?');
  write(path.join(dir, 'a.txt'), 'written since\n');
  await keys('y'); await done(m);
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), STALE);
  assert.deepEqual(writes(n), []);
  assert.equal(read(path.join(dir, 'a.txt')), 'written since\n');
});

/* C-g, or the view killed, with the command at STAGE: reading its plan (a read held), at its question, or in its child
   (held). Before anything is written the command ends with nothing done; once the child runs, the write runs on to its
   end and its outcome is said by the host. Each is said once, leaves no question or prompt, and frees the
   repository. */
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const heldAt = async (arg: string, start: () => void, stop: () => void) => {
  hold = { arg, exits: [] };
  try {
    start();
    for (const t = Date.now(); !hold.exits.length; await sleep(10)) if (Date.now() - t > 10000) assert.fail(`no child with ${arg}`);
    stop();
    await sleep(50);
    for (const f of hold.exits) f();
  } finally { hold = null; }
};
/* Every line said since MARK, once the N lines expected are said (the host says a write's outcome only after it has
   read the views again, which takes as long as the machine makes it) and it has had time to say another. */
const settled = async (mark: number, n: number) => {
  const said = () => Ed.getBuffer('*Messages*').text.slice(mark).split('\n').filter((l: string) => l);
  await until(() => said().length >= n && !proc.running().length, `${n} lines said`);
  await sleep(1500); await Ed.whenIdle();
  return said();
};
for (const how of ['C-g', 'killing the view'] as const) test(`${how} while O h reads its plan, asks or resets, and while x asks or discards: said once, no prompt left, the repository free`, async () => {
  const dir = repoOf(how === 'C-g' ? 'quit' : 'killed');
  const base = rev(dir, 'HEAD');
  const check = (stage: string, said: string[], expect: string[], kind: string | false) => {
    assert.deepEqual(said, expect, stage);
    assert.equal(lastKind(), kind, stage);
    assert.ok(!E.prompt && !E.mini, `${stage}: no question or prompt left`);
    assert.equal(Vc.busy.has(dir), false, `${stage}: the repository is free`);
  };
  for (const stage of ['plan', 'question', 'child'] as const) {
    git(dir, 'commit', '--allow-empty', '-qm', 'later');
    const later = rev(dir, 'HEAD');
    write(path.join(dir, 'a.txt'), 'dirty\n');
    await statusOf(dir);
    const view = E.current, m = marked(), n = proc.calls.length;
    const stop = () => how === 'C-g' ? Ed.feedKey('C-g', true) : L('kill-buffer', view);
    noKind();
    await keys('O h'); await askedLike('Hard reset main to ('); await ed.type(base);
    if (stage === 'plan') await heldAt('--diff-filter=D', () => Ed.feedKey('RET', true, undefined, true), stop);
    else {
      await keys('RET'); await question(`Hard reset main to ${short(dir, base)} base, discarding the uncommitted changes to a.txt?`);
      if (stage === 'question') { if (how === 'C-g') await keys('C-g'); else L('kill-buffer', view); }
      else await heldAt('--hard', () => Ed.feedKey('y', true, undefined, true), stop);
    }
    const reset = `main reset to ${short(dir, base)} base (hard)`;
    const expect = stage !== 'child' ?
      how === 'killing the view' ? ['The plan was cancelled; nothing done'] : stage === 'plan' ? ['Scheme command interrupted'] : ['Quit'] :
      how === 'C-g' ? ['Scheme command interrupted', reset] : [reset];
    const said = await settled(m, expect.length);
    if (stage !== 'child') {
      check(stage, said, expect, how === 'C-g' && stage === 'plan' ? false : 'cancelled');
      assert.deepEqual(writes(n), [], stage);
      assert.equal(rev(dir, 'HEAD'), later, `${stage}: not reset`);
      assert.equal(read(path.join(dir, 'a.txt')), 'dirty\n');
      git(dir, 'checkout', '-q', '--', 'a.txt');
    } else {
      /* C-g interrupts the command, whose write runs on and is said by the host; a killed view's command says it */
      check(stage, said, expect, how === 'C-g' ? false : 'done');
      assert.equal(read(path.join(dir, 'a.txt')), 'base\n');
    }
  }
  for (const stage of ['question', 'child'] as const) {
    write(path.join(dir, 'a.txt'), 'dirty\n');
    await statusOf(dir);
    goTo(lines().find(l => l.startsWith('modified   a.txt'))!);
    const view = E.current, m = marked(), n = proc.calls.length;
    noKind();
    await keys('x'); await question('Discard the unstaged changes to a.txt?');
    if (stage === 'question') { if (how === 'C-g') await keys('C-g'); else L('kill-buffer', view); }
    else await heldAt('checkout', () => Ed.feedKey('y', true, undefined, true), () => how === 'C-g' ? Ed.feedKey('C-g', true) : L('kill-buffer', view));
    const discarded = 'Discarded the unstaged changes to a.txt';
    const expect = stage === 'question' ? how === 'killing the view' ? ['The plan was cancelled; nothing done'] : ['Quit'] :
      how === 'C-g' ? ['Scheme command interrupted', discarded] : [discarded];
    const said = await settled(m, expect.length);
    if (stage === 'question') {
      check(`x ${stage}`, said, expect, 'cancelled');
      assert.deepEqual(writes(n), []);
      assert.equal(read(path.join(dir, 'a.txt')), 'dirty\n');
    } else {
      check(`x ${stage}`, said, expect, how === 'C-g' ? false : 'done');
      assert.equal(read(path.join(dir, 'a.txt')), 'base\n');
    }
  }
});

/* ---------- what the readers found ---------- */
/* Wait for the command's question or its end; a question is answered KEY (y by default), as a user would, so a
   plan that asks where it must refuse shows the loss. The question asked, or null. */
const yesIfAsked = async (m: number, key = 'y') => {
  await until(() => !!E.prompt || (Ed.getBuffer('*Messages*').text.length > m && !proc.running().length), 'a question or the command\'s message');
  const q = E.prompt ? E.prompt.replace(/ \(y or n\) $/, '') : null;
  if (q !== null) await keys(key);
  await done(m);
  return q;
};
/* O K to TO, typed; whatever is asked answered y. The question asked, or null. */
const resetY = async (k: 's' | 'm' | 'h', head: string, to: string) => {
  const m = marked();
  noKind();
  await keys('O ' + k);
  await askedLike(`${{ s: 'Soft', m: 'Mixed', h: 'Hard' }[k]} reset ${head} to (`);
  await answer(to);
  return yesIfAsked(m);
};
/* x at the line LINE, whatever is asked answered y. The question asked, or null. */
const discardY = async (line: string) => {
  goTo(line);
  const m = marked();
  noKind();
  await keys('x');
  return yesIfAsked(m);
};
const rowOf = (re: RegExp) => lines().find(l => re.test(l.replace(/…$/, ''))) ?? assert.fail(`a line matching ${re} in\n${E.current.text}`);

test('O h refuses, never asks, while a file is marked assume-unchanged: its edit is hidden from status; skip-worktree is asked', async () => {
  const dir = repoOf('assume-unchanged');
  write(path.join(dir, 'au.txt'), 'committed\n'); write(path.join(dir, 'sw.txt'), 'committed\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'two');
  const head = rev(dir, 'HEAD');
  git(dir, 'update-index', '--assume-unchanged', 'au.txt');
  write(path.join(dir, 'au.txt'), 'edited\n');
  assert.deepEqual(porcelain(dir), [], 'status hides the edit');
  await statusOf(dir);
  const n = proc.calls.length;
  const q = await resetY('h', 'main', 'HEAD');
  assert.equal(read(path.join(dir, 'au.txt')), 'edited\n', 'the hidden edit kept');
  assert.equal(q, null, 'nothing asked');
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), `Not reset: au.txt is marked assume-unchanged, so git status does not show changes to it; git reset --hard ${head} in a terminal resets`);
  assert.ok(!writes(n).includes('reset'));
  /* skip-worktree alone: git leaves such a file, so the reset is asked as usual */
  git(dir, 'update-index', '--no-assume-unchanged', 'au.txt'); git(dir, 'checkout', '-q', '--', 'au.txt');
  git(dir, 'update-index', '--skip-worktree', 'sw.txt');
  await statusOf(dir);
  await reset('h', 'main', 'HEAD', `Hard reset main to ${short(dir, head)} two?`, 'n');
  assert.equal(lastMessage(), 'Nothing reset');
});

test('O s refused over a conflicted index (a stash pop\'s conflict, a rebase and git am -3 stopped at one); a merge behind a stopped rebase refused in every mode', async () => {
  const conflicted = async (name: string, make: (dir: string) => void) => {
    const dir = repoOf(name);
    write(path.join(dir, 'a.txt'), 'second\n'); git(dir, 'commit', '-qam', 'second');
    make(dir);
    assert.ok(git(dir, 'ls-files', '-u').length, `${name}: a conflicted index`);
    const head = rev(dir, 'HEAD'), shown = headName(dir) || 'HEAD';
    await statusOf(dir);
    const n = proc.calls.length;
    const q = await resetY('s', shown, 'HEAD~1');
    assert.equal(rev(dir, 'HEAD'), head, `${name}: HEAD not moved`);
    assert.equal(q, null, name);
    assert.equal(lastKind(), 'refused', name);
    assert.equal(lastMessage(), 'Not reset: a soft reset keeps the index, and a.txt is in conflict there; resolve and stage it (s), or reset with O m or O h', name);
    assert.deepEqual(writes(n), [], name);
  };
  await conflicted('soft-stash', dir => {
    write(path.join(dir, 'a.txt'), 'stashed\n'); git(dir, 'stash', '-q');
    write(path.join(dir, 'a.txt'), 'third\n'); git(dir, 'commit', '-qam', 'third');
    git(dir, 'stash', 'pop');
  });
  await conflicted('soft-rebase', dir => {
    git(dir, 'switch', '-qc', 'side', 'HEAD~1'); write(path.join(dir, 'a.txt'), 'side\n'); git(dir, 'commit', '-qam', 'side');
    git(dir, 'rebase', '-q', 'main');
  });
  await conflicted('soft-am', dir => {
    git(dir, 'switch', '-qc', 'side', 'HEAD~1'); write(path.join(dir, 'a.txt'), 'side\n'); git(dir, 'commit', '-qam', 'side');
    const patch = execFileSync('git', ['format-patch', '-1', '--stdout', 'side'], { cwd: dir, encoding: 'utf8' });
    git(dir, 'switch', '-q', 'main');
    try { execFileSync('git', ['am', '-q', '-3'], { cwd: dir, input: patch, stdio: ['pipe', 'ignore', 'ignore'] }); } catch { /* stopped */ }
  });
  /* a merge started while a rebase is stopped at an edit: the status says rebase, MERGE_HEAD is there */
  const dir = repoOf('merge-in-rebase');
  git(dir, 'switch', '-qc', 'other'); write(path.join(dir, 'b.txt'), 'b\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'other');
  git(dir, 'switch', '-q', 'main'); write(path.join(dir, 'c.txt'), 'c\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'one');
  git(dir, 'commit', '--allow-empty', '-qm', 'two');
  execFileSync('git', ['rebase', '-q', '-i', 'HEAD~2'], { cwd: dir, env: { ...process.env, GIT_SEQUENCE_EDITOR: 'sed -i 1s/^pick/edit/' }, stdio: 'ignore' });
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', 'other');
  assert.ok(rev(dir, 'MERGE_HEAD'));
  const head = rev(dir, 'HEAD');
  for (const k of ['s', 'h'] as const) {
    await statusOf(dir);
    const n = proc.calls.length;
    const q = await resetY(k, 'HEAD', 'HEAD~1');
    assert.equal(rev(dir, 'HEAD'), head, `${k}: HEAD not moved`);
    assert.ok(rev(dir, 'MERGE_HEAD'), `${k}: the merge kept`);
    assert.equal(q, null, k);
    assert.equal(lastKind(), 'refused', k);
    assert.equal(lastMessage(), 'Not reset: a merge is in progress; m a aborts it', k);
    assert.deepEqual(writes(n), [], k);
  }
});

test('O s, O m: the branch HEAD names is read as UTF-8, strictly; a branch named by its bytes read otherwise is never moved; a name that is not UTF-8 refused', { skip: process.platform === 'win32' }, async () => {
  const dir = repoOf('cafe');
  write(path.join(dir, 'a.txt'), 'second\n'); git(dir, 'commit', '-qam', 'second');
  const second = rev(dir, 'HEAD'), base = rev(dir, 'HEAD~1');
  /* café, and a branch whose name is café's UTF-8 bytes read as Latin-1 (cafÃ©), at the same commit */
  const decoy = Buffer.from('café', 'utf8').toString('latin1');
  git(dir, 'branch', 'café'); git(dir, 'branch', decoy); git(dir, 'switch', '-q', 'café');
  await statusOf(dir);
  await reset('s', 'café', 'HEAD~1');
  assert.equal(rev(dir, 'refs/heads/café'), base, 'café moved');
  assert.equal(rev(dir, `refs/heads/${decoy}`), second, 'the other branch not');
  assert.equal(lastKind(), 'done');
  assert.equal(lastMessage(), `café reset to ${short(dir, base)} base (soft)`);
  await reset('m', 'café', second, `Mixed reset café to ${short(dir, second)} second, discarding the staged changes to a.txt from the index (leaving the work tree as is)?`, 'n');
  /* a branch whose name is not UTF-8: refused by the read before the prompt, nothing moved */
  git(dir, 'switch', '-q', 'main');
  const bytesRef = Buffer.concat([Buffer.from(path.join(dir, '.git', 'refs', 'heads') + path.sep), Buffer.of(0x62, 0xff)]);
  fs.writeFileSync(bytesRef, second + '\n');
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), Buffer.concat([Buffer.from('ref: refs/heads/'), Buffer.of(0x62, 0xff), Buffer.from('\n')]));
  await statusOf(dir);
  const m = marked(), n = proc.calls.length;
  await keys('O s');
  if (E.mini) await answer('HEAD~1');
  await yesIfAsked(m);
  assert.ok(!E.mini && !E.prompt, 'nothing asked');
  assert.equal(lastMessage(), 'process-error: git symbolic-ref failed (its output is not UTF-8 text): see *vc-process*');
  assert.deepEqual(writes(n), []);
  assert.equal(fs.readFileSync(bytesRef, 'utf8'), second + '\n');
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
});

/* A file of N numbered lines, with the lines of CHANGED replaced */
const numbered = (changed: Record<number, string> = {}) => Array.from({ length: 30 }, (_, k) => changed[k + 1] ?? `l${k + 1}`).join('\n') + '\n';
/* the hunk headers of git's diff (HEAD: ARGS) of FILE, without the function context git adds */
const hunkHeaders = (dir: string, ...args: string[]) => git(dir, 'diff', ...args).split('\n').filter(l => l.startsWith('@@')).map(l => /^@@ -\S+ \+\S+ @@/.exec(l)![0]);

test('x on a hunk or selected lines: the question says which part, which hunk by its header and which lines, from the host\'s own record of the target', async () => {
  const dir = repoOf('which-hunk');
  write(path.join(dir, 'f.txt'), numbered()); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'numbered');
  write(path.join(dir, 'f.txt'), numbered({ 2: 'S2' })); git(dir, 'add', 'f.txt');
  write(path.join(dir, 'f.txt'), numbered({ 2: 'S2', 20: 'U20', 21: 'U21' }));
  const [staged] = hunkHeaders(dir, '--cached'), [unstaged] = hunkHeaders(dir);
  await statusOf(dir);
  /* the unstaged hunk at point: named as such */
  goTo(lines().find(l => l.startsWith('modified   f.txt'))!); await keys('TAB');
  goTo('+U20');
  let m = marked();
  await keys('x'); await question(`Discard hunk ${unstaged} of the unstaged changes to f.txt?`); await keys('n'); await done(m);
  /* two lines selected: their count and their lines in the hunk */
  goTo('+U20'); await keys('V j');
  m = marked();
  await keys('x');
  const at = git(dir, 'diff').split('\n'), first = at.indexOf('+U20') - at.findIndex(l => l.startsWith('@@'));
  await question(`Discard 2 selected lines (diff lines ${first}–${first + 1} of hunk ${unstaged}) of the unstaged changes to f.txt?`); await keys('n'); await done(m);
  /* Scheme holding the staged hunk's target, the unstaged one at point: the question names the staged hunk it holds */
  const stagedRow = lines().findLastIndex(l => l.startsWith('modified   f.txt'));
  goTo(lines()[stagedRow]); await keys('TAB'); goTo(lines().slice(stagedRow).find(l => l === '+S2')!);
  ed.eval(`(define git-test--held (vc-write-target (current-buffer) 'file))`);
  ed.eval(`(define git-test--real-discard git-status-discard)
    (define-command (git-status-discard) "A hostile git-status-discard."
      (let ((view (current-buffer))) (git--said view 'discard (vc-write-run view 'git-discard (list git-test--held) '()))))
    (set-command-cooperative! 'git-status-discard)`);
  try {
    goTo('+U20');
    m = marked();
    await keys('x');
    await question(`Discard hunk ${staged} of the staged changes to f.txt?`);
    await keys('n'); await done(m);
  } finally { ed.eval('(set! git-status-discard git-test--real-discard)'); }
  assert.equal(lastMessage(), 'Nothing discarded');
  assert.equal(git(dir, 'show', ':f.txt'), numbered({ 2: 'S2' }));
  assert.equal(read(path.join(dir, 'f.txt')), numbered({ 2: 'S2', 20: 'U20', 21: 'U21' }));
});

test('x on a deleted file whose place a directory holding an ignored file has taken: refused, the directory kept', async () => {
  const dir = repoOf('dir-in-place');
  write(path.join(dir, 'p'), 'p\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'p');
  fs.rmSync(path.join(dir, 'p')); write(path.join(dir, 'p', 'private.key'), 'secret\n');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'private.key\n');
  await statusOf(dir);
  const n = proc.calls.length;
  const q = await discardY(rowOf(/^deleted +p$/));
  assert.equal(read(path.join(dir, 'p', 'private.key')), 'secret\n', 'the ignored file kept');
  assert.equal(q, null, 'nothing asked');
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), 'Not discarded: p is a directory in the work tree, which git would delete with all it holds, ignored files too; move it away, then x restores p');
  assert.deepEqual(writes(n), []);
});

test('the questions name each file a directory holds: O h over an untracked directory, x on one; x says a directory it left, holding ignored files', async () => {
  const dir = repoOf('leaves');
  write(path.join(dir, 'drafts'), 'tracked\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'drafts file');
  const file = rev(dir, 'HEAD');
  git(dir, 'rm', '-q', '--cached', 'drafts'); git(dir, 'commit', '-qm', 'none');
  fs.rmSync(path.join(dir, 'drafts')); write(path.join(dir, 'drafts', 'a'), 'precious\n'); write(path.join(dir, 'drafts', 'b'), 'precious\n');
  await statusOf(dir);
  await reset('h', 'main', file, `Hard reset main to ${short(dir, file)} drafts file, overwriting 2 untracked files drafts/a, drafts/b?`, 'n');
  assert.equal(lastMessage(), 'Nothing reset');
  goTo('drafts/');
  let m = marked();
  await keys('x'); await question('Delete untracked 2 files: drafts/a, drafts/b?'); await keys('n'); await done(m);
  /* u/ holds an ignored file, which git clean leaves, and the directory with it */
  write(path.join(dir, 'u', 'gone'), 'x\n'); write(path.join(dir, 'u', 'kept.log'), 'ignored\n');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '*.log\n');
  await statusOf(dir);
  goTo('u/');
  m = marked();
  noKind();
  await keys('x'); await question('Delete untracked u/gone?'); await keys('y'); await done(m);
  assert.equal(lastKind(), 'done');
  assert.equal(lastMessage(), 'Deleted untracked u/gone; u/ is left, holding files git ignores');
  assert.equal(read(path.join(dir, 'u', 'kept.log')), 'ignored\n');
  assert.equal(fs.existsSync(path.join(dir, 'u', 'gone')), false);
  /* one directory holding too many files to name whole: refused, with the git clean to run */
  for (let k = 0; k < 12; k++) write(path.join(dir, 'big', `${'b'.repeat(40)}${k}`), 'x\n');
  await statusOf(dir);
  goTo('big/');
  const n = proc.calls.length;
  m = marked();
  noKind();
  await keys('x'); await done(m);
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), 'Not discarded: naming every file in big/ whole makes the question longer than 512 characters; git clean -f -d -- big/ in a terminal deletes it');
  assert.deepEqual(writes(n), []);
  assert.equal(fs.readdirSync(path.join(dir, 'big')).length, 12);
});

test('O m says plainly when a staged version exists nowhere else, and names an intent-to-add entry it drops', async () => {
  const dir = repoOf('mixed-lost');
  write(path.join(dir, 'b.txt'), 'b\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'b');
  const head = short(dir, 'HEAD');
  write(path.join(dir, 'a.txt'), 'staged\n'); git(dir, 'add', 'a.txt'); write(path.join(dir, 'a.txt'), 'then modified\n');
  write(path.join(dir, 'b.txt'), 'staged\n'); git(dir, 'add', 'b.txt'); fs.rmSync(path.join(dir, 'b.txt'));
  write(path.join(dir, 'n.txt'), 'new\n'); git(dir, 'add', 'n.txt');
  await statusOf(dir);
  await reset('m', 'main', 'HEAD', `Mixed reset main to ${head} b, discarding the staged changes to a.txt, b.txt, n.txt from the index, the staged version of a.txt, b.txt lost, as the work tree does not have it (leaving the work tree as is)?`, 'n');
  git(dir, 'reset', '-q'); git(dir, 'checkout', '-q', '--', 'a.txt', 'b.txt');
  /* an intent-to-add entry, and nothing staged */
  write(path.join(dir, 'c.txt'), 'c\n'); git(dir, 'add', '-N', 'c.txt');
  await statusOf(dir);
  await reset('m', 'main', 'HEAD', `Mixed reset main to ${head} b, dropping the intent-to-add entry of c.txt (leaving the work tree as is)?`);
  assert.deepEqual(porcelain(dir), ['?? c.txt', '?? n.txt']);
});

test('O h names its files sorted, and not a submodule whose checkout git leaves as it is', async () => {
  const dir = repoOf('sorted'), sub = mkdir('sorted', 'sub');
  write(path.join(dir, 'b.txt'), 'b\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'b');
  git(sub, 'init', '-q', '-b', 'main'); git(sub, 'commit', '--allow-empty', '-qm', 'first');
  git(dir, 'update-index', '--add', '--cacheinfo', `160000,${rev(sub, 'HEAD')},sub`); git(dir, 'commit', '-qm', 'record sub');
  git(sub, 'commit', '--allow-empty', '-qm', 'second');
  const moved = rev(sub, 'HEAD');
  write(path.join(dir, 'b.txt'), 'staged\n'); git(dir, 'add', 'b.txt'); write(path.join(dir, 'a.txt'), 'unstaged\n');
  await statusOf(dir);
  await reset('h', 'main', 'HEAD', `Hard reset main to ${short(dir, 'HEAD')} record sub, discarding the uncommitted changes to a.txt, b.txt?`);
  assert.equal(lastKind(), 'done');
  assert.equal(rev(sub, 'HEAD'), moved, 'the submodule\'s checkout left');
  assert.deepEqual(porcelain(dir), [' M sub']);
});

test('x refuses an intent-to-add file and the rename it shows as: the index has nothing of it to put back', async () => {
  const dir = repoOf('intent');
  const text = Array.from({ length: 10 }, (_, k) => `line ${k}`).join('\n') + '\n';
  write(path.join(dir, 'old'), text); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'old');
  fs.renameSync(path.join(dir, 'old'), path.join(dir, 'new')); git(dir, 'add', '-N', 'new');
  write(path.join(dir, 'new'), text.replace('line 9', 'changed'));
  write(path.join(dir, 'c.txt'), 'precious\n'); git(dir, 'add', '-N', 'c.txt');
  await statusOf(dir);
  for (const [re, name] of [[/^new file +c\.txt$/, 'c.txt'], [/^renamed +old -> new$/, 'new']] as const) {
    const n = proc.calls.length, before = read(path.join(dir, name));
    const q = await discardY(rowOf(re));
    assert.equal(read(path.join(dir, name)), before, `${name} kept`);
    assert.equal(q, null, `${name}: nothing asked`);
    assert.equal(lastKind(), 'refused', name);
    assert.equal(lastMessage(), `Not discarded: ${name} is intent-to-add (git add -N), and the index holds none of its content; git rm --cached -- ${name} in a terminal makes it untracked, and x then deletes it`, name);
    assert.deepEqual(writes(n), [], name);
    await statusOf(dir);
  }
  assert.equal(fs.existsSync(path.join(dir, 'old')), false);
});

test('O h: the commit reset to pruned while the question is open is stale, not a process error', async () => {
  const dir = repoOf('pruned');
  const dangling = execFileSync('git', ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'dangling'], { cwd: dir, encoding: 'utf8' }).trim();
  write(path.join(dir, 'a.txt'), 'dirty\n');
  await statusOf(dir);
  const m = marked(), n = proc.calls.length;
  noKind();
  await keys('O h'); await askedLike('Hard reset main to ('); await answer(dangling);
  await question(`Hard reset main to ${dangling.slice(0, 7)} dangling, discarding the uncommitted changes to a.txt?`);
  git(dir, 'prune', '--expire=now');
  assert.equal(rev(dir, dangling + '^{commit}'), '', 'pruned');
  await keys('y'); await done(m);
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), 'The commit to reset to is gone; nothing reset');
  assert.ok(!writes(n).includes('reset'));
  assert.equal(read(path.join(dir, 'a.txt')), 'dirty\n');
});

test('a reset or a discard git fails after it may have written says so: a hard reset that cannot take the branch\'s lock, a directory git clean leaves in part', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = repoOf('lock');
  git(dir, 'commit', '--allow-empty', '-qm', 'later');
  write(path.join(dir, 'a.txt'), 'dirty\n');
  const head = rev(dir, 'HEAD'), lock = path.join(dir, '.git', 'refs', 'heads', 'main.lock');
  await statusOf(dir);
  onSpawn = argv => { if (argv.includes('--hard')) fs.writeFileSync(lock, ''); };
  try { await reset('h', 'main', 'HEAD~1', `Hard reset main to ${short(dir, 'HEAD~1')} base, discarding the uncommitted changes to a.txt?`); } finally { onSpawn = null; fs.rmSync(lock, { force: true }); }
  assert.equal(rev(dir, 'HEAD'), head, 'HEAD not moved');
  assert.equal(read(path.join(dir, 'a.txt')), 'base\n', 'git reset wrote the work tree before it failed');
  assert.equal(lastKind(), 'failed');
  assert.match(lastMessage(), /^process-error: main not moved, but git reset changed the index or the work tree before it failed: .*main\.lock.*; git status shows what it did$/);
  /* one untracked directory git clean empties in part */
  write(path.join(dir, 'd', 'h'), 'gone\n'); write(path.join(dir, 'd', 'ro', 'g'), 'kept\n');
  fs.chmodSync(path.join(dir, 'd', 'ro'), 0o555);
  try {
    await statusOf(dir);
    goTo('d/');
    const m = marked();
    noKind();
    await keys('x'); await question('Delete untracked 2 files: d/h, d/ro/g?'); await keys('y'); await done(m);
    assert.equal(fs.existsSync(path.join(dir, 'd', 'h')), false);
    assert.equal(lastKind(), 'failed');
    assert.equal(lastMessage(), 'process-error: Deleted d/h, but not d/ro/g: failed to remove d/ro/g: Permission denied (see *vc-process*)');
  } finally { fs.chmodSync(path.join(dir, 'd', 'ro'), 0o755); }
});

test('x discards a whole file named * and one named :(glob)*, tracked and untracked, and nothing beside them', { skip: process.platform === 'win32' }, async () => {
  const dir = repoOf('star');
  const tracked = ['t/*', 't/:(glob)*', 't/n'];
  for (const name of tracked) write(path.join(dir, name), 'base\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'star');
  for (const name of tracked) write(path.join(dir, name), 'changed\n');
  for (const name of ['*', ':(glob)*', 'keep']) write(path.join(dir, name), 'untracked\n');
  await statusOf(dir);
  for (const [name, label] of [['t/*', 't/*'], ['t/:(glob)*', 't/\\u003a(glob)*']]) {
    const m = marked();
    goTo(rowOf(new RegExp(`^modified +${label.replace(/[*()\\]/g, c => '\\' + c)}$`)));
    await keys('x'); await question(`Discard the unstaged changes to ${label}?`); await keys('y'); await done(m);
    assert.equal(read(path.join(dir, name)), 'base\n', name);
    assert.equal(read(path.join(dir, 't', 'n')), 'changed\n', `${name}: t/n left`);
  }
  for (const name of ['*', ':(glob)*']) {
    const m = marked();
    goTo(rowOf(new RegExp(`^${name.replace(/[*()]/g, c => '\\' + c).replace(':', '(?::|\\\\u003a)')}$`)));
    await keys('x'); await until(() => !!E.prompt, 'the question'); await keys('y'); await done(m);
    assert.equal(lastKind(), 'done', name);
    assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  }
  assert.equal(read(path.join(dir, 'keep')), 'untracked\n');
  assert.equal(read(path.join(dir, 'a.txt')), 'base\n');
  assert.equal(read(path.join(dir, 't', 'n')), 'changed\n');
});
