// Checkout, branches, tags and stashes from git's status and log views (b b, b c, b n, b m, b x, t t, t x, z z, z i,
// z a, z p, z k): Scheme commands (scm/worktree-git.scm) over the host write interface (src/vc-write.ts) and its Git
// kinds (src/vc-git.ts), in the headless runtime with real git from PATH through Ed.proc over fake-proc.mts's
// host.proc, in throwaway repositories under a throwaway HOME. After each operation the refs, the index and the work
// tree are compared with what it must leave, the message with what git did, and the outcome's kind with the one the
// write interface gave. One Edwin per process, so the cases run in order.
// Run: node --test test/vc-git-refs.test.mts (EDWIN_TEST_MODE=gen for the second evaluator)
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

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-git-refs-')));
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
/* Exits of a child whose argv holds HOLD.arg are held while HOLD is set, so a run can be caught in a child or between
   two; ON_SPAWN sees each argv as the host spawns it, before the child starts. */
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
const branches = (cwd: string) => git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(l => l);
const tags = (cwd: string) => git(cwd, 'tag', '--list').split('\n').filter(l => l);
const stashes = (cwd: string) => git(cwd, 'stash', 'list', '--format=%gd %gs').split('\n').filter(l => l);
const porcelain = (cwd: string) => git(cwd, 'status', '--porcelain').split('\n').filter(l => l);
const headName = (cwd: string) => git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD').trim();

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
const READS = new Set(['status', 'diff', 'log', 'config', 'rev-parse', 'rev-list', 'for-each-ref', 'symbolic-ref', 'check-ref-format', 'ls-tree', 'ls-files', 'grep']);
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

/* The kind of each outcome the commands get, recorded by wrapping the helper that says it. */
ed.eval(`(define git-test--kind #f)
  (define git-test--said git--said)
  (set! git--said (lambda (view which outcome) (set! git-test--kind (vc-outcome-kind outcome)) (git-test--said view which outcome)))`);
const lastKind = () => { const k = ed.eval('git-test--kind'); return k === false ? false : (k as { name: string }).name; };
const noKind = () => ed.eval('(set! git-test--kind #f)');
const Vc = (globalThis as unknown as { Vc: { busy: Map<string, string> } }).Vc;
/* Messages since MARK that are TEXT. */
const said = (mark: number, text: string) => Ed.getBuffer('*Messages*').text.slice(mark).split('\n').filter((l: string) => l === text).length;
test('b b with local changes git would overwrite: refused with the files named, HEAD and the work tree as they were', async () => {
  write(path.join(work, 'a.txt'), 'dirty\n');
  await status();
  noKind();
  const n = proc.calls.length, m = marked();
  await keys('b b');
  await asked('Checkout (main): ');
  await answer('other');
  await done(m);
  assert.equal(lastKind(), 'failed');
  assert.equal(lastMessage(), 'process-error: Not checked out: your local changes to a.txt would be overwritten; commit or stash them (z z) first');
  assert.equal(headName(work), 'main');
  assert.equal(read(path.join(work, 'a.txt')), 'dirty\n');
  assert.deepEqual(writes(n), ['switch']);
  assert.deepEqual(argvOf('switch'), ['switch', '--no-overwrite-ignore', '--no-guess', '--end-of-options', 'other']);
  const sw = proc.calls.findLastIndex(c => c.argv.includes('switch'));
  assert.ok(proc.calls.slice(sw).some(c => c.argv.includes('status')), 'the status read again after it');
  write(path.join(work, 'a.txt'), 'a2\n');
});

test('b b carries local changes git need not overwrite, and says so', async () => {
  write(path.join(work, 'c.txt'), 'c changed\n');
  await status();
  const m = marked();
  await keys('b b');
  await asked('Checkout (main): ');
  await answer('other');
  await done(m);
  assert.equal(lastMessage(), "Switched to branch 'other'; local changes kept in 1 file");
  assert.equal(headName(work), 'other');
  assert.equal(read(path.join(work, 'c.txt')), 'c changed\n');
  assert.match(lines()[0], /^Head: {5}other on other$/, 'the status read again');
  /* switch keeps no hook: core.hooksPath=/dev/null, as every command but commit, push and the sequencer */
  assert.ok(proc.calls.filter(c => c.argv.includes('switch')).at(-1)!.argv.includes('core.hooksPath=/dev/null'));
  write(path.join(work, 'c.txt'), 'c\n');
  const m2 = marked();
  await keys('b b');
  await asked('Checkout (other): ');
  await answer('main');
  await done(m2);
  assert.equal(lastMessage(), "Switched to branch 'main'");
});

test('b b on a log line with no branch detaches HEAD; leaving it with a commit made there names the commit left behind', async () => {
  await status();
  await keys('l l');
  await until(() => E.current.mode === 'git-log-mode' && lines().some(l => l.startsWith(FIRST + ' ')) && !E.current.text.includes('(reading') && !proc.running().length, 'the log');
  goTo(lines().find(l => l.startsWith(FIRST + ' '))!);
  const m = marked();
  await keys('b b');
  await asked(`Checkout (${FIRST}): `);
  await keys('RET');
  await done(m);
  assert.equal(lastMessage(), `HEAD detached at ${FIRST} first`);
  assert.equal(headName(work), '', 'detached');
  assert.equal(rev(work, 'HEAD'), rev(work, 'main~1'));
  assert.deepEqual(argvOf('switch'), ['switch', '--no-overwrite-ignore', '--detach', rev(work, 'main~1')]);
  await until(() => !proc.running().length && lines().some(l => l.startsWith(FIRST + ' (HEAD')), 'the log read again from the new HEAD');
  write(path.join(work, 'd.txt'), 'd\n');
  git(work, 'add', 'd.txt'); git(work, 'commit', '-q', '-m', 'detached work');
  const lost = short(work, 'HEAD');
  await status();
  assert.equal(lines()[0], `Head:     ${lost} detached work`, 'the status says HEAD is detached');
  const m2 = marked();
  await keys('b b');
  await asked(`Checkout (${lost}): `);
  await answer('main');
  await done(m2);
  assert.equal(lastMessage(), `Switched to branch 'main'; 1 commit left on no branch, the last ${lost} detached work (b n there names it)`);
  assert.equal(headName(work), 'main');
});

test('b c and b n create a branch at point\'s commit, checked out or not; a name or revision that would be a switch is refused, nothing written', async () => {
  await status();
  await keys('l l');
  await until(() => E.current.mode === 'git-log-mode' && lines().some(l => l.startsWith(FIRST + ' ')) && !E.current.text.includes('(reading') && !proc.running().length, 'the log');
  goTo(lines().find(l => l.startsWith(FIRST + ' '))!);
  let m = marked();
  await keys('b c');
  await asked(`Create and checkout branch starting at (${FIRST}): `);
  await keys('RET');
  await asked('Name for new branch: ');
  await answer('feature');
  await done(m);
  assert.equal(lastMessage(), `Switched to a new branch feature at ${FIRST} first`);
  assert.equal(headName(work), 'feature');
  assert.equal(rev(work, 'feature'), rev(work, 'main~1'));
  await until(() => !proc.running().length && lines().some(l => l.startsWith(FIRST + ' (HEAD -> feature')), 'the log read again');
  /* b n: from a branch name, not checked out */
  m = marked();
  await keys('b n');
  await asked(`Create branch starting at (feature): `);
  await answer('main');
  await asked('Name for new branch: ');
  await answer('topic');
  await done(m);
  assert.equal(lastMessage(), `Branch topic created at ${short(work, 'main')} second`);
  assert.equal(headName(work), 'feature');
  assert.equal(rev(work, 'topic'), rev(work, 'main'));
  assert.deepEqual(argvOf('branch'), ['branch', '--end-of-options', 'topic', 'refs/heads/main']);
  /* refused before any write: a switch as a name, a name git would expand, one that exists, a switch as a revision */
  const n = proc.calls.length;
  for (const [bad, said] of [['--force', 'Not a valid branch name: --force'], ['@{-1}', 'Not a valid branch name: @{-1}'], ['a..b', 'Not a valid branch name: a..b']]) {
    m = marked();
    await keys('b n');
    await asked(`Create branch starting at (feature): `);
    await keys('RET');
    await asked('Name for new branch: ');
    await answer(bad);
    await done(m);
    assert.equal(lastMessage(), said);
  }
  m = marked();
  await keys('b n');
  await asked(`Create branch starting at (feature): `);
  await answer('--output=/tmp/x');
  await done(m);
  assert.equal(lastMessage(), 'Not a commit: --output=/tmp/x');
  assert.deepEqual(writes(n), [], 'no write ran');
  m = marked();
  await keys('b n');
  await asked(`Create branch starting at (feature): `);
  await keys('RET');
  await asked('Name for new branch: ');
  await answer('topic');
  await done(m);
  assert.equal(lastMessage(), "process-error: No branch created: a branch named 'topic' already exists (see *vc-process*)");
  await keys('q');
});

test('b x deletes a merged branch at once, by update-ref -d with its commit, and an unmerged one after a question with the count of its commits; b m renames', async () => {
  await status();
  /* topic is at main: merged into HEAD (feature)? No: feature is behind main, so topic is not merged into it. */
  git(work, 'switch', '-q', 'main');
  await keys('g r');
  let m = marked();
  await keys('b x');
  await asked('Delete branch (topic): ');
  await keys('RET');
  await done(m);
  assert.equal(lastMessage(), `Deleted branch topic (was ${short(work, 'main')}).`);
  assert.ok(!branches(work).includes('topic'));
  assert.deepEqual(argvOf('update-ref'), ['update-ref', '--no-deref', '-d', 'refs/heads/topic', rev(work, 'main')]);
  assert.deepEqual(argvOf('--remove-section'), ['--remove-section', '--', 'branch.topic']);
  /* other has a commit main lacks */
  m = marked();
  await keys('b x');
  await asked('Delete branch: ');
  await answer('other');
  await question('Branch other is not fully merged (1 commit not on HEAD): delete it anyway?');
  await keys('n');
  await done(m);
  assert.equal(lastMessage(), 'Nothing deleted');
  assert.ok(branches(work).includes('other'));
  const was = short(work, 'other'), oid = rev(work, 'other');
  git(work, 'config', 'branch.other.description', 'settings that go with it');
  m = marked();
  await keys('b x');
  await asked('Delete branch: ');
  await answer('other');
  await question('Branch other is not fully merged (1 commit not on HEAD): delete it anyway?');
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Deleted branch other (was ${was}).`);
  assert.deepEqual(argvOf('update-ref'), ['update-ref', '--no-deref', '-d', 'refs/heads/other', oid]);
  assert.equal(git(work, 'config', '--get-regexp', '^branch\\.other\\.'), '', 'its settings removed');
  /* b m: the current branch by default */
  m = marked();
  await keys('b m');
  await asked('Rename branch (main): ');
  await keys('RET');
  await asked('Rename main to: ');
  await answer('trunk');
  await done(m);
  assert.equal(lastMessage(), 'Branch main renamed to trunk');
  assert.equal(headName(work), 'trunk');
  assert.match(lines()[0], /^Head: {5}trunk second$/);
  m = marked();
  await keys('b m');
  await asked('Rename branch (trunk): ');
  await keys('RET');
  await asked('Rename trunk to: ');
  await answer('main');
  await done(m);
  assert.deepEqual(branches(work).sort(), ['feature', 'main']);
});

test('z z and z i stash; z a applies the stash at point with its index; z p with a conflict keeps the stash and says where', async () => {
  write(path.join(work, 'a.txt'), 'staged\n');
  git(work, 'add', 'a.txt');
  write(path.join(work, 'c.txt'), 'unstaged\n');
  await status();
  let m = marked();
  await keys('z z');
  await asked('Stash message: ');
  await answer('both');
  await done(m);
  assert.equal(lastMessage(), 'Saved working directory and index state On main: both');
  assert.deepEqual(stashes(work), ['stash@{0} On main: both']);
  assert.deepEqual(porcelain(work), []);
  assert.deepEqual(argvOf('stash'), ['stash', 'push', '--message=both', '--']);
  /* nothing left to stash */
  m = marked();
  await keys('z z');
  await asked('Stash message: ');
  await answer('');
  await done(m);
  assert.equal(lastMessage(), 'No local changes to save');
  /* z a on the stash's line: both changes back, a.txt staged again; the stash kept */
  await keys('g r');
  const sline = lines().find(l => l.startsWith('Stashes'))!;
  goTo(sline);
  await keys('TAB');
  goTo('stash@{0} On main: both');
  m = marked();
  await keys('z a');
  await done(m);
  assert.equal(lastMessage(), 'stash@{0} applied');
  assert.deepEqual(argvOf('apply'), ['apply', '--index', rev(work, 'stash@{0}')]);
  assert.deepEqual(porcelain(work), ['M  a.txt', ' M c.txt']);
  assert.deepEqual(stashes(work), ['stash@{0} On main: both']);
  /* z i: the staged change alone */
  m = marked();
  await keys('z i');
  await asked('Stash the staged changes, message: ');
  await answer('index');
  await done(m);
  assert.deepEqual(stashes(work), ['stash@{0} On main: index', 'stash@{1} On main: both']);
  assert.deepEqual(porcelain(work), [' M c.txt']);
  git(work, 'checkout', '-q', '--', 'c.txt');
  /* Push a different commit into stash@{0} without refreshing the displayed row. */
  await until(() => !proc.running().length, 'the refresh');
  goTo('stash@{0} On main: index');
  git(work, 'stash', 'store', '-m', 'moved since display', rev(work, 'stash@{1}'));
  m = marked(); await keys('z p'); await done(m);
  assert.match(lastMessage(), /^The stashes changed since stash@\{\d\} was shown: g r reads them again$/);
  assert.equal(stashes(work)[0], 'stash@{0} moved since display');
  git(work, 'stash', 'drop', '-q', 'stash@{0}');
  /* z p of stash@{1} ("both") with a.txt changed and committed since: a conflict, the stash kept */
  write(path.join(work, 'a.txt'), 'conflicting\n');
  git(work, 'commit', '-q', '-am', 'fourth');
  await keys('g r');
  goTo(lines()[0]);
  const n = proc.calls.length;
  m = marked();
  await keys('z p');
  await asked('Pop stash (stash@{0}): ');
  await answer('stash@{1}');
  await question('Pop stash@{1} On main: both (applied, then dropped)?');
  noKind();
  await keys('y');
  await done(m);
  assert.equal(lastKind(), 'stopped');
  assert.equal(lastMessage(), 'stash@{1} applied with conflicts in a.txt: resolve them and stage them (s); the stash is kept (z k drops it)');
  assert.deepEqual(stashes(work), ['stash@{0} On main: index', 'stash@{1} On main: both'], 'the stash kept');
  assert.ok(porcelain(work).includes('UU a.txt'), porcelain(work).join('\n'));
  assert.ok(lines().includes('Unmerged paths (1)'), 'the conflict shown');
  assert.deepEqual(writes(n).filter(s => s === 'stash'), ['stash', 'stash'], 'with --index, then without');
  /* the conflict left: z p and z z refused with its file named, before any write (git would say only `could not
     write index`) */
  const k = proc.calls.length;
  m = marked();
  await keys('z p');
  await asked('Pop stash (stash@{0}): ');
  await keys('RET');
  await done(m);
  assert.equal(lastMessage(), 'stash@{0} not popped: a.txt is in conflict; resolve and stage it (s) first');
  m = marked();
  await keys('z z');
  await done(m);
  assert.equal(lastMessage(), 'Nothing stashed: a.txt is in conflict; resolve and stage it (s) first');
  assert.deepEqual(writes(k), [], 'no write ran');
  assert.deepEqual(stashes(work), ['stash@{0} On main: index', 'stash@{1} On main: both']);
  git(work, 'reset', '-q', '--hard');
});

test('z p with local changes in the way: refused, nothing changed; z k drops after asking', async () => {
  write(path.join(work, 'a.txt'), 'in the way\n');
  await status();
  let m = marked();
  await keys('z p');
  await asked('Pop stash (stash@{0}): ');
  await keys('RET');
  await question('Pop stash@{0} On main: index (applied, then dropped)?');
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), 'process-error: stash@{0} not popped: your local changes to a.txt would be overwritten; commit or stash them (z z) first');
  assert.equal(stashes(work).length, 2);
  assert.equal(read(path.join(work, 'a.txt')), 'in the way\n');
  /* a.txt staged: refused before any write (git's --index would fail and unstage it, `Index was not unstashed`) */
  git(work, 'add', 'a.txt');
  const k = proc.calls.length;
  m = marked();
  await keys('z p');
  await asked('Pop stash (stash@{0}): ');
  await keys('RET');
  await done(m);
  assert.equal(lastMessage(), 'stash@{0} not popped: a.txt is staged, and git would unstage it; commit, unstage (u) or stash (z z) it first');
  assert.deepEqual(writes(k), [], 'no write ran');
  assert.deepEqual(porcelain(work), ['M  a.txt'], 'still staged');
  assert.equal(stashes(work).length, 2);
  git(work, 'reset', '-q', '--hard');
  /* a stash without staged changes (c.txt changed, nothing staged) popped over a staged a.txt: git's --index
     applies it, and a.txt stays staged, so Edwin does not refuse */
  write(path.join(work, 'c.txt'), 'plain\n');
  git(work, 'stash', 'push', '-q', '--message=plain');
  write(path.join(work, 'a.txt'), 'staged meanwhile\n');
  git(work, 'add', 'a.txt');
  await keys('g r');
  const k2 = proc.calls.length;
  m = marked();
  await keys('z p');
  await asked('Pop stash (stash@{0}): ');
  await keys('RET');
  await question('Pop stash@{0} On main: plain (applied, then dropped)?');
  const plain = rev(work, 'stash@{0}');
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), 'stash@{0} popped');
  assert.deepEqual(writes(k2), ['stash', 'stash'], 'applied by its commit, with --index, then dropped by its place');
  assert.deepEqual(argvOf('apply'), ['apply', '--index', plain]);
  assert.deepEqual(argvOf('drop'), ['drop', 'refs/stash@{0}']);
  assert.deepEqual(porcelain(work), ['M  a.txt', ' M c.txt'], 'a.txt still staged, c.txt back unstaged');
  assert.equal(read(path.join(work, 'c.txt')), 'plain\n');
  assert.deepEqual(stashes(work), ['stash@{0} On main: index', 'stash@{1} On main: both'], 'the plain stash dropped');
  git(work, 'reset', '-q', '--hard');
  /* a stash of a staged c.txt, then a.txt staged after that check, just before git runs: git's own refusal (its
     files indented by two spaces, `Index was not unstashed.`) is said with the file named, and that git unstaged
     it; the stash kept */
  write(path.join(work, 'c.txt'), 'stashed\n');
  git(work, 'add', 'c.txt');
  git(work, 'stash', 'push', '-q', '--message=race');
  write(path.join(work, 'a.txt'), 'raced\n');
  await keys('g r');
  const spawn = proc.spawn;
  proc.spawn = (argv, opts, on) => {
    if (argv.includes('stash') && argv.includes('--index')) git(work, 'add', 'a.txt');
    return spawn(argv, opts, on);
  };
  try {
    m = marked();
    await keys('z p');
    await asked('Pop stash (stash@{0}): ');
    await keys('RET');
    await question('Pop stash@{0} On main: race (applied, then dropped)?');
    await keys('y');
    await done(m);
  } finally { proc.spawn = spawn; }
  assert.equal(lastMessage(), 'process-error: stash@{0} not popped: your local changes to a.txt would be overwritten; commit or stash them (z z) first; git unstaged the staged changes (see *vc-process*)');
  assert.deepEqual(porcelain(work), [' M a.txt'], 'unstaged by git, as said');
  assert.equal(stashes(work)[0], 'stash@{0} On main: race');
  git(work, 'stash', 'drop', '-q');
  git(work, 'reset', '-q', '--hard');
  m = marked();
  await keys('z k');
  await asked('Drop stash (stash@{0}): ');
  await keys('RET');
  await question('Drop stash@{0} On main: index?');
  await keys('n');
  await done(m);
  assert.equal(lastMessage(), 'Nothing dropped');
  assert.equal(stashes(work).length, 2);
  m = marked();
  await keys('z k');
  await asked('Drop stash (stash@{0}): ');
  await answer('stash@{1}');
  /* a stash pushed elsewhere while the question is open: stash@{1} is now another stash, and nothing is dropped */
  await question('Drop stash@{1} On main: both?');
  write(path.join(work, 'c.txt'), 'intruder\n');
  git(work, 'stash', 'push', '-q', '--message=intruder');
  noKind();
  await keys('y');
  await done(m);
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), 'The stashes changed since stash@{1} was shown: g r reads them again');
  assert.deepEqual(stashes(work), ['stash@{0} On main: intruder', 'stash@{1} On main: index', 'stash@{2} On main: both']);
  git(work, 'stash', 'drop', '-q');
  m = marked();
  await keys('z k');
  await asked('Drop stash (stash@{0}): ');
  await answer('stash@{1}');
  await question('Drop stash@{1} On main: both?');
  await keys('y');
  await done(m);
  assert.match(lastMessage(), /^Dropped stash@\{1\} \([0-9a-f]+\)$/);
  assert.deepEqual(stashes(work), ['stash@{0} On main: index']);
  /* a stash pushed and popped cleanly */
  write(path.join(work, 'c.txt'), 'popped\n');
  m = marked();
  await keys('z z'); await asked('Stash message: '); await answer('pop me'); await done(m);
  m = marked();
  await keys('z p'); await asked('Pop stash (stash@{0}): '); await keys('RET');
  await question('Pop stash@{0} On main: pop me (applied, then dropped)?'); await keys('y'); await done(m);
  assert.equal(lastMessage(), 'stash@{0} popped');
  assert.deepEqual(porcelain(work), [' M c.txt']);
  assert.deepEqual(stashes(work), ['stash@{0} On main: index']);
  git(work, 'checkout', '-q', '--', 'c.txt');
});

test('t t tags the commit at point, lightweight and never signed; t x deletes after asking', async t => {
  /* a repository that asks for signed tags, with a gpg program that leaves a marker */
  const marker = path.join(root, 'gpg-ran'), gpg = path.join(root, 'gpg.sh');
  write(gpg, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`); fs.chmodSync(gpg, 0o755);
  git(work, 'config', 'tag.gpgSign', 'true'); git(work, 'config', 'gpg.program', gpg);
  /* The no-sign assertion must hold even when project programs would otherwise be allowed. */
  const key = 'project-trust:' + work;
  Ed.host.storage.set(key, 'yes');
  t.after(() => {
    Ed.host.storage.remove(key);
    git(work, 'config', '--unset', 'tag.gpgSign'); git(work, 'config', '--unset', 'gpg.program');
  });
  await status();
  goTo(lines().find(l => l.startsWith(FIRST + ' '))!);
  let m = marked();
  await keys('t t');
  await asked('Tag name: ');
  await answer('v1');
  await asked(`Tag v1 at (${FIRST}): `);
  await keys('RET');
  await done(m);
  assert.equal(lastMessage(), `Tag v1 at ${FIRST} first`);
  assert.equal(rev(work, 'v1'), rev(work, FIRST));
  assert.equal(git(work, 'cat-file', '-t', 'v1').trim(), 'commit', 'lightweight');
  assert.equal(fs.existsSync(marker), false, 'no signature program ran');
  m = marked();
  await keys('t t');
  await asked('Tag name: ');
  await answer('-d');
  await done(m);
  assert.equal(lastMessage(), 'Not a valid tag name: -d');
  m = marked();
  await keys('t x');
  await asked('Delete tag: ');
  await answer('v1');
  await question('Delete tag v1?');
  await keys('n');
  await done(m);
  assert.deepEqual(tags(work), ['v1']);
  m = marked();
  await keys('t x');
  await asked('Delete tag: ');
  await answer('v1');
  await question('Delete tag v1?');
  await keys('y');
  await done(m);
  assert.match(lastMessage(), /^Deleted tag 'v1' \(was [0-9a-f]+\)$/);
  assert.deepEqual(argvOf('update-ref'), ['update-ref', '--no-deref', '-d', 'refs/tags/v1', rev(work, FIRST)]);
  assert.deepEqual(tags(work), []);
});

test('refused: a file buffer, a jj view, and every command under the image\'s replay, no child started', async () => {
  const jj = mkdir('jj');
  execFileSync('jj', ['git', 'init'], { cwd: jj, stdio: 'ignore' });
  visit(path.join(jj, 'f.txt'));
  const n = proc.calls.length;
  await keys('M-x'); await ed.type('git-checkout\n'); await Ed.whenIdle();
  assert.equal(lastMessage(), 'Not a Git or JJ view');
  assert.equal(proc.calls.length, n, 'nothing ran');
  await keys('SPC g J');
  await until(() => E.current.mode === 'jj-log-mode' && !proc.running().length, 'the jj log');
  const j = proc.calls.length;
  await keys('M-x'); await ed.type('git-branch-delete\n'); await Ed.whenIdle();
  assert.match(lastMessage(), /^jj has its own commands for its changes and bookmarks/);
  assert.ok(!E.mini && !E.prompt, 'nothing asked');
  assert.equal(proc.calls.length, j, 'nothing ran');
  await status();
  const k = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  const all = ['git-checkout', 'git-branch-create', 'git-branch-new', 'git-branch-delete', 'git-branch-rename',
    'git-stash', 'git-stash-index', 'git-stash-apply', 'git-stash-pop', 'git-stash-drop', 'git-tag-create', 'git-tag-delete'];
  Ed.proc.replay(() => { for (const c of all) { try { ps.push(Promise.resolve(L(c))); } catch (e) { ps.push(Promise.reject(e)); } } });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, k, 'no child started');
});

test('checkout refuses to overwrite ignored files when switching, detaching, or creating a branch', async () => {
  const dir = mkdir('ignored-checkout'), file = path.join(dir, '.env');
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, '.gitignore'), '.env\n');
  git(dir, 'add', '.gitignore'); git(dir, 'commit', '-q', '-m', 'ignore local settings');
  git(dir, 'switch', '-q', '-c', 'tracks-env');
  write(file, 'tracked setting\n');
  git(dir, 'add', '-f', '.env'); git(dir, 'commit', '-q', '-m', 'track settings');
  const target = rev(dir, 'HEAD');
  git(dir, 'switch', '-q', 'main');
  write(file, 'local settings\n');
  visit(path.join(dir, '.gitignore')); await keys('SPC g g');
  for (const given of ['refs/heads/tracks-env', target]) {
    const m = marked();
    await keys('b b'); await asked('Checkout (main): '); await answer(given); await done(m);
    assert.match(lastMessage(), /^Not checked out:|^process-error: Not checked out:/);
    assert.equal(headName(dir), 'main');
    assert.equal(read(file), 'local settings\n');
  }
  const m = marked();
  await keys('b c'); await asked('Create and checkout branch starting at (main): '); await answer('refs/heads/tracks-env');
  await asked('Name for new branch: '); await answer('new-branch'); await done(m);
  assert.equal(rev(dir, 'refs/heads/new-branch'), '');
  assert.equal(headName(dir), 'main');
  assert.equal(read(file), 'local settings\n');
});

test('fully qualified checkout candidates keep a branch and tag of the same short name distinct', async () => {
  const dir = mkdir('checkout-ref-names');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
  git(dir, 'branch', 'same');
  const branch = rev(dir, 'refs/heads/same');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  git(dir, 'tag', 'same');
  const tag = rev(dir, 'refs/tags/same');
  visit(path.join(dir, 'file')); await keys('SPC g g');
  let m = marked();
  await keys('b b'); await answer('refs/heads/same'); await done(m);
  assert.equal(git(dir, 'symbolic-ref', '--quiet', '--no-recurse', 'HEAD').trim(), 'refs/heads/same');
  assert.equal(rev(dir, 'refs/heads/heads/same'), '', 'the checkout did not create another branch');
  assert.equal(rev(dir, 'HEAD'), branch);
  m = marked();
  await keys('b b'); await answer('refs/tags/same'); await done(m);
  assert.equal(headName(dir), '');
  assert.equal(rev(dir, 'HEAD'), tag);
});

test('a branch command whose log is read again while it reads refs is refused: its commit was issued for the listing before', { timeout: 8000 }, async t => {
  const repo = mkdir('refresh-while-branching'), file = path.join(repo, 'f');
  git(repo, 'init', '-q', '-b', 'main');
  write(file, 'one\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'one');
  const first = rev(repo, 'HEAD');
  write(file, 'two\n'); git(repo, 'commit', '-qam', 'two');
  visit(file); await keys('SPC g g'); await keys('l l');
  await until(() => E.current.mode === 'git-log-mode' && lines().some(l => l.startsWith(first.slice(0, 7))) &&
    !E.current.text.includes('(reading'), 'both commits');
  const log = E.current;
  goTo(lines().find(l => l.startsWith(first.slice(0, 7)))!);
  const spawn = proc.spawn;
  const refresh = Promise.withResolvers<void>(), finishRefresh = Promise.withResolvers<void>();
  const refs = Promise.withResolvers<void>(), finishRefs = Promise.withResolvers<void>();
  const release = () => { refresh.resolve(); finishRefresh.resolve(); refs.resolve(); finishRefs.resolve(); };
  t.signal.addEventListener('abort', release, { once: true });
  proc.spawn = (argv, options, on) => {
    const gate = argv.includes('--skip=0') ? [refresh, finishRefresh] : argv.includes('for-each-ref') ? [refs, finishRefs] : null;
    return spawn(argv, options, (k, value) => {
      if (gate && k === 'exit') { gate[0].resolve(); void gate[1].promise.then(() => on(k, value)); }
      else on(k, value);
    });
  };
  try {
    await keys('g r'); await refresh.promise;
    const m = marked();
    const keypress = keys('b n');
    await refs.promise;
    // A redraw and a move of point after admission must not redirect the command.
    finishRefresh.resolve();
    // The branch command is deliberately suspended; Ed.whenIdle() would wait for it too.
    while (log.text.includes('(reading')) { t.signal.throwIfAborted(); await new Promise(r => setTimeout(r, 1)); }
    goTo(lines().find(l => l.includes(' two '))!);
    finishRefs.resolve();
    await keypress; await asked(`Create branch starting at (${first.slice(0, 7)}): `);
    noKind();
    const n = proc.calls.length;
    await keys('RET'); await done(m);
    assert.equal(E.mini, null, 'no name asked');
    assert.equal(lastMessage(), 'The view or its listing changed; nothing chosen');
    assert.deepEqual(writes(n), [], 'nothing written');
    assert.equal(rev(repo, 'issued-commit'), '');
  } finally { release(); proc.spawn = spawn; t.signal.removeEventListener('abort', release); }
});


/* ---------- the write interface's rules, each case in a repository of its own ---------- */
/* A repository NAME: main with one commit, a.txt; its status view shown. */
const repoOf = async (name: string) => {
  const dir = mkdir(name);
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, 'a.txt'), 'base\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  return dir;
};
const statusOf = async (dir: string) => {
  visit(path.join(dir, 'a.txt')); await keys('SPC g g');
  await until(() => E.current.mode === 'git-status-mode' && E.current.text.startsWith('Head:') && !proc.running().length, 'the status');
};
const logOf = async (dir: string) => {
  await statusOf(dir); await keys('l l');
  await until(() => E.current.mode === 'git-log-mode' && /^[0-9a-f]{7} /m.test(E.current.text) && !E.current.text.includes('(reading') && !proc.running().length, 'the log');
};
/* A command NAME redefined as Scheme might: BODY, given VIEW, the selected view, runs in place of the real one. */
const hostile = (name: string, body: string) => ed.eval(`(define-command (${name}) "A hostile ${name}."
    (let ((view (current-buffer))) (git--said view 'hostile ${body})))
  (set-command-cooperative! '${name})`);
const REDEFINED = ['git-branch-new', 'git-branch-rename', 'git-tag-create', 'git-branch-delete'];
ed.eval(REDEFINED.map(c => `(define git-test--real-${c} ${c})`).join(' '));
const restore = () => ed.eval(REDEFINED.map(c => `(set! ${c} git-test--real-${c})`).join(' '));

test('a branch or tag name check-ref-format rejects, or one starting with -, is refused by the plan itself, even from Scheme that skips the host\'s read: nothing written', async () => {
  const dir = await repoOf('names');
  git(dir, 'branch', 'old');
  await logOf(dir);
  goTo(lines().find(l => / base /.test(l))!);
  ed.eval('(define git-test--name #f)');
  try {
    hostile('git-branch-new', `(vc-write-run view 'git-branch-create (list (vc-write-target view 'commit)) (list git-test--name #f))`);
    hostile('git-tag-create', `(vc-write-run view 'git-tag-create (list (vc-write-target view 'commit)) (list git-test--name))`);
    /* the rename's read gives a ref target; the hostile command keeps it and swaps the new name */
    hostile('git-branch-rename', `(let ((read (%git-ref-read view 'branch-rename))) (vc-write-run view 'git-branch-rename (car read) (list git-test--name)))`);
    for (const bad of ['--force', '-x', 'a..b', '@{-1}', 'x.lock', 'a b', 'tail/', 'é'.repeat(128)]) {
      ed.eval(`(set! git-test--name ${JSON.stringify(bad)})`);
      for (const [k, kind] of [['b n', 'branch'], ['t t', 'tag'], ['b m', 'branch']] as const) {
        if (kind === 'tag' && bad === '@{-1}') continue; // refs/tags/@{-1} is a name check-ref-format allows; git tag takes it
        const n = proc.calls.length, m = marked();
        noKind();
        if (k === 'b m') { await keys(k); await asked('Rename branch (main): '); await answer('old'); await asked('Rename old to: '); await answer('fine'); }
        else await keys(k);
        await done(m);
        assert.equal(lastKind(), 'refused', `${k} ${bad}`);
        assert.equal(lastMessage(), `Not a valid ${kind} name: ${bad.length > 100 ? 'longer than 255 bytes' : bad}`, `${k} ${bad}`);
        assert.deepEqual(writes(n), [], `${k} ${bad}: nothing written`);
      }
    }
  } finally { restore(); }
  assert.deepEqual(branches(dir), ['main', 'old']);
  assert.deepEqual(tags(dir), []);
});

test('a target from an older listing or another view is refused before anything is asked or written', async () => {
  const dir = await repoOf('held-targets');
  git(dir, 'switch', '-qc', 'fork'); git(dir, 'commit', '--allow-empty', '-qm', 'unmerged'); git(dir, 'switch', '-q', 'main');
  git(dir, 'tag', 'v');
  await logOf(dir);
  goTo(lines().find(l => / base /.test(l))!);
  const log = E.current;
  ed.eval(`(define git-test--held (vc-write-target (current-buffer) 'commit))`);
  try {
    hostile('git-branch-new', `(vc-write-run view 'git-branch-create (list git-test--held) (list "taken" #f))`);
    /* the same view after it read its log again */
    await keys('g r');
    await until(() => !E.current.text.includes('(reading') && !proc.running().length, 'the log read again');
    let n = proc.calls.length, m = marked();
    noKind();
    await keys('b n'); await done(m);
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    assert.deepEqual(writes(n), []);
    /* another view of the same repository */
    goTo(lines().find(l => / base /.test(l))!);
    ed.eval(`(set! git-test--held (vc-write-target (current-buffer) 'commit))`);
    await statusOf(dir);
    assert.notEqual(E.current, log);
    n = proc.calls.length; m = marked();
    noKind();
    await keys('b n'); await done(m);
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    assert.deepEqual(writes(n), []);
    /* a ref the host read for a delete, kept past the listing it was read in, and used for a delete: refused, no
       question */
    ed.eval(`(define git-test--read #f)`);
    hostile('git-branch-delete', `(if git-test--read (vc-write-run view 'git-branch-delete (car git-test--read) '())
      (begin (set! git-test--read (%git-ref-read view 'branch-delete)) (vc-write-run view 'git-branch-delete '() '())))`);
    m = marked();
    await keys('b x'); await asked('Delete branch: '); await answer('fork'); await done(m);
    await keys('g r'); await Ed.whenIdle();
    n = proc.calls.length; m = marked();
    noKind();
    await keys('b x'); await done(m);
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    assert.deepEqual(writes(n), []);
  } finally { restore(); }
  assert.deepEqual(branches(dir), ['fork', 'main']);
});

test('refused while a fetch or push runs in the repository, before anything is asked: no child started', async () => {
  const dir = await repoOf('busy');
  git(dir, 'branch', 'fork'); git(dir, 'tag', 'v'); write(path.join(dir, 'a.txt'), 'stashed\n'); git(dir, 'stash', 'push', '-qm', 'kept');
  await statusOf(dir);
  Vc.busy.set(dir, 'git fetch');
  try {
    for (const k of ['b b', 'b c', 'b n', 'b m', 'b x', 't t', 't x', 'z z', 'z i', 'z a', 'z p', 'z k']) {
      const n = proc.calls.length, m = marked();
      await keys(k); await done(m);
      assert.ok(!(E.mini && E.mini.prompt) && !E.prompt, `${k}: nothing asked`);
      assert.equal(lastMessage(), 'git fetch still runs in this repository; nothing done', k);
      assert.equal(proc.calls.length, n, `${k}: no child`);
    }
  } finally { Vc.busy.delete(dir); }
  assert.deepEqual(branches(dir), ['fork', 'main']);
  assert.deepEqual(stashes(dir), ['stash@{0} On main: kept']);
});

test('b x of an unmerged branch asks fresh with the count; a macro\'s y is declined; a branch moved after the question, or as the delete starts, is stale and not deleted', async () => {
  const dir = await repoOf('force-delete');
  git(dir, 'switch', '-qc', 'fork');
  git(dir, 'commit', '--allow-empty', '-qm', 'one'); git(dir, 'commit', '--allow-empty', '-qm', 'two');
  git(dir, 'switch', '-q', 'main');
  const tip = rev(dir, 'fork'), elsewhere = rev(dir, 'fork~1');
  await statusOf(dir);
  const Q = 'Branch fork is not fully merged (2 commits not on HEAD): delete it anyway?';
  const ask = async () => { goTo(lines()[0]); await keys('b x'); await asked('Delete branch: '); await answer('fork'); await question(Q); };
  /* a macro's y */
  await ask();
  let n = proc.calls.length, m = marked();
  noKind();
  Ed.replayMacro(['y'], 1); await done(m);
  assert.equal(lastKind(), 'declined');
  assert.equal(lastMessage(), 'Nothing deleted: Confirmation requires fresh input in this frame');
  assert.ok(!E.prompt, 'no question left');
  assert.deepEqual(writes(n), []);
  assert.equal(rev(dir, 'fork'), tip);
  /* moved by another client while the question waits */
  await ask();
  git(dir, 'update-ref', 'refs/heads/fork', elsewhere);
  n = proc.calls.length; m = marked();
  noKind();
  await keys('y'); await done(m);
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), 'Branch fork changed while asking; nothing deleted');
  assert.deepEqual(writes(n), []);
  assert.equal(rev(dir, 'fork'), elsewhere);
  git(dir, 'update-ref', 'refs/heads/fork', tip);
  /* moved after the last check, as the delete's child is spawned: update-ref -d with the commit asked about fails */
  await ask();
  let moved = 0;
  onSpawn = argv => { if (argv.includes('update-ref') && argv.includes('-d')) { ++moved; git(dir, 'update-ref', 'refs/heads/fork', elsewhere); } };
  n = proc.calls.length; m = marked();
  noKind();
  try { await keys('y'); await done(m); } finally { onSpawn = null; }
  assert.equal(moved, 1, 'the branch was moved once, as the delete started');
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), 'Branch fork changed while asking; nothing deleted');
  assert.deepEqual(writes(n), ['update-ref'], 'the delete ran, and git refused it');
  assert.equal(rev(dir, 'fork'), elsewhere, 'not deleted');
  git(dir, 'update-ref', 'refs/heads/fork', tip);
  /* a fresh y */
  m = marked();
  await ask(); await keys('y'); await done(m);
  assert.equal(lastMessage(), `Deleted branch fork (was ${tip.slice(0, 7)}).`);
  assert.deepEqual(branches(dir), ['main']);
});

test('t x deletes with update-ref -d and the commit asked about: a tag moved after the question, or as the delete starts, is stale and not deleted', async () => {
  const dir = await repoOf('tag-delete');
  const base = rev(dir, 'HEAD');
  git(dir, 'commit', '--allow-empty', '-qm', 'later');
  const later = rev(dir, 'HEAD');
  git(dir, 'tag', 'v', base);
  await statusOf(dir);
  const ask = async () => { goTo(lines()[0]); await keys('t x'); await asked('Delete tag: '); await answer('v'); await question('Delete tag v?'); };
  await ask();
  git(dir, 'tag', '-f', 'v', later);
  let n = proc.calls.length, m = marked();
  noKind();
  await keys('y'); await done(m);
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), 'Tag v changed while asking; nothing deleted');
  assert.deepEqual(writes(n), []);
  git(dir, 'tag', '-f', 'v', base);
  await ask();
  let moved = 0;
  onSpawn = argv => { if (argv.includes('update-ref') && argv.includes('-d')) { ++moved; git(dir, 'tag', '-f', 'v', later); } };
  n = proc.calls.length; m = marked();
  noKind();
  try { await keys('y'); await done(m); } finally { onSpawn = null; }
  assert.equal(moved, 1, 'the tag was moved once, as the delete started');
  assert.deepEqual(argvOf('update-ref'), ['update-ref', '--no-deref', '-d', 'refs/tags/v', base]);
  assert.equal(lastKind(), 'stale');
  assert.equal(lastMessage(), 'Tag v changed while asking; nothing deleted');
  assert.deepEqual(writes(n), ['update-ref']);
  assert.equal(rev(dir, 'v'), later, 'the moved tag is still there');
});

test('b x refuses a branch in use in another worktree: checked out there, being rebased there, or bisected; nothing asked or written', async () => {
  const dir = await repoOf('in-use');
  const wt = path.join(root, 'in-use-wt');
  git(dir, 'worktree', 'add', '-q', '-b', 'there', wt);
  /* rebasing: a linked worktree on its own branch, stopped at a conflict */
  const rb = path.join(root, 'in-use-rebase');
  git(dir, 'worktree', 'add', '-q', '-b', 'rebased', rb);
  write(path.join(rb, 'a.txt'), 'theirs\n'); git(rb, 'commit', '-qam', 'theirs');
  git(dir, 'switch', '-qc', 'onto'); write(path.join(dir, 'a.txt'), 'ours\n'); git(dir, 'commit', '-qam', 'ours'); git(dir, 'switch', '-q', 'main');
  try { git(rb, 'rebase', 'onto'); } catch { /* stopped at the conflict */ }
  assert.equal(git(rb, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD', 'the rebase stopped detached');
  /* bisecting, in the main worktree, on a branch since moved off */
  git(dir, 'branch', 'bisected');
  git(dir, 'switch', '-q', 'bisected');
  git(dir, 'bisect', 'start'); git(dir, 'bisect', 'bad'); git(dir, 'checkout', '-q', '--detach', 'onto');
  try {
    await statusOf(dir);
    for (const [name, use] of [['there', `checked out in ${wt}`], ['rebased', 'being rebased in a worktree (git worktree list shows them)'],
      ['bisected', 'being bisected in a worktree (git worktree list shows them)']]) {
      const n = proc.calls.length, m = marked();
      noKind();
      await keys('b x'); await asked('Delete branch (onto): '); await answer(name); await done(m);
      assert.ok(!E.prompt, `${name}: nothing asked`);
      assert.equal(lastKind(), 'refused', name);
      assert.equal(lastMessage(), `Not deleted: ${name} is ${use}`);
      assert.deepEqual(writes(n), [], name);
    }
  } finally { git(dir, 'bisect', 'reset', '-q'); }
  assert.deepEqual(branches(dir), ['bisected', 'main', 'onto', 'rebased', 'there']);
});

test('a destructive question names what is lost whole, its control and bidi characters escaped; one too long to show whole is refused, not cut', async () => {
  const dir = await repoOf('escaped');
  const bidi = 'v‮exe.txt', long = ['x'.repeat(200), 'y'.repeat(200), 'z'.repeat(200)].join('/');
  git(dir, 'tag', bidi);
  git(dir, 'switch', '-qc', long); git(dir, 'commit', '--allow-empty', '-qm', 'unmerged'); git(dir, 'switch', '-q', 'main');
  await statusOf(dir);
  let m = marked();
  await keys('t x'); await asked('Delete tag: '); await answer(bidi);
  await question('Delete tag v\\u{202e}exe.txt?');
  await keys('n'); await done(m);
  assert.equal(lastMessage(), 'Nothing deleted');
  const n = proc.calls.length;
  m = marked();
  noKind();
  goTo(lines()[0]);
  await keys('b x'); await asked('Delete branch: '); await answer(long); await done(m);
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), 'git-branch-delete: no one-line question of at most 512 characters without control characters');
  assert.deepEqual(writes(n), []);
  assert.deepEqual(branches(dir), ['main', long]);
  assert.deepEqual(tags(dir), [bidi]);
});

test('z p and z k on a stash reordered after the plan are stale: nothing applied or dropped', async () => {
  const dir = await repoOf('reordered');
  write(path.join(dir, 'a.txt'), 'first\n'); git(dir, 'stash', 'push', '-qm', 'first');
  write(path.join(dir, 'b.txt'), 'second\n'); git(dir, 'add', 'b.txt'); git(dir, 'stash', 'push', '-qm', 'second');
  await statusOf(dir);
  for (const [k, verb, q] of [['z p', 'Pop', 'Pop stash@{1} On main: first (applied, then dropped)?'], ['z k', 'Drop', 'Drop stash@{1} On main: first?']]) {
    goTo(lines()[0]);
    await keys(k); await asked(`${verb} stash (stash@{0}): `); await answer('stash@{1}'); await question(q);
    write(path.join(dir, 'c.txt'), 'pushed meanwhile\n'); git(dir, 'add', 'c.txt'); git(dir, 'stash', 'push', '-qm', 'meanwhile');
    const n = proc.calls.length, m = marked();
    noKind();
    await keys('y'); await done(m);
    assert.equal(lastKind(), 'stale', k);
    assert.equal(lastMessage(), 'The stashes changed since stash@{1} was shown: g r reads them again', k);
    assert.deepEqual(writes(n), [], k);
    assert.deepEqual(stashes(dir), ['stash@{0} On main: meanwhile', 'stash@{1} On main: second', 'stash@{2} On main: first'], k);
    assert.deepEqual(porcelain(dir), [], `${k}: the work tree as it was`);
    git(dir, 'stash', 'drop', '-q');
    await keys('g r'); await Ed.whenIdle();
  }
});

/* C-g, or the view killed, with the command at STAGE: reading its plan (git rev-list --count held), at its question,
   or in a child (the delete's update-ref, the pop's apply, held), or between children (released after the stop, so the
   next child starts after it), or in the second child (the delete's config --remove-section, the pop's drop, held).
   Before anything is written the command ends with
   nothing done; once a child runs, the write runs on to its end and its outcome is said by the host. Each is said
   once, leaves no question or prompt, and frees the repository. */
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
/* Every line said since MARK, once the host has said WANT lines (waited for up to 20 s) and had time to say more. */
const settled = async (mark: number, want = 1) => {
  const lines = () => Ed.getBuffer('*Messages*').text.slice(mark).split('\n').filter((l: string) => l);
  await until(() => !proc.running().length, 'the children');
  await until(() => lines().length >= want, `${want} lines said`);
  await sleep(1500); await Ed.whenIdle();
  return lines();
};
for (const how of ['C-g', 'killing the view'] as const) test(`${how} while b x reads its plan, asks, deletes, or removes its settings; and while z p applies or drops, cleanly or with a conflict: said once, no prompt left, the repository free`, async () => {
  const dir = await repoOf(how === 'C-g' ? 'quit' : 'killed');
  const fork = () => { git(dir, 'branch', '-f', 'fork', 'main'); git(dir, 'switch', '-q', 'fork'); git(dir, 'commit', '--allow-empty', '-qm', 'x'); git(dir, 'switch', '-q', 'main'); };
  const Q = 'Branch fork is not fully merged (1 commit not on HEAD): delete it anyway?';
  const check = (stage: string, said: string[], expect: string[], kind: string | false) => {
    assert.deepEqual(said, expect, stage);
    assert.equal(lastKind(), kind, stage);
    assert.ok(!E.prompt && !E.mini, `${stage}: no question or prompt left`);
    assert.equal(Vc.busy.has(dir), false, `${stage}: the repository is free`);
  };
  for (const stage of ['plan', 'question', 'child', 'second child'] as const) {
    fork();
    await statusOf(dir);
    const view = E.current, m = marked(), n = proc.calls.length, tip = rev(dir, 'fork');
    const stop = () => how === 'C-g' ? Ed.feedKey('C-g', true) : L('kill-buffer', view);
    noKind();
    await keys('b x'); await asked('Delete branch: '); await ed.type('fork');
    if (stage === 'plan') await heldAt('--count', () => Ed.feedKey('RET', true, undefined, true), stop);
    else {
      await keys('RET'); await question(Q);
      if (stage === 'question') { if (how === 'C-g') await keys('C-g'); else L('kill-buffer', view); }
      else await heldAt(stage === 'child' ? 'update-ref' : '--remove-section', () => Ed.feedKey('y', true, undefined, true), stop);
    }
    const said = await settled(m, how === 'C-g' && (stage === 'child' || stage === 'second child') ? 2 : 1);
    if (stage === 'plan' || stage === 'question') {
      check(stage, said, how === 'killing the view' ? ['The plan was cancelled; nothing done'] : stage === 'plan' ? ['Scheme command interrupted'] : ['Quit'],
        how === 'C-g' && stage === 'plan' ? false : 'cancelled');
      assert.deepEqual(writes(n), [], stage);
      assert.equal(rev(dir, 'fork'), tip, `${stage}: not deleted`);
    } else {
      /* C-g interrupts the command, whose write runs on and is said by the host; a killed view's command says it */
      const deleted = `Deleted branch fork (was ${tip.slice(0, 7)}).`;
      check(stage, said, how === 'C-g' ? ['Scheme command interrupted', deleted] : [deleted], how === 'C-g' ? false : 'done');
      assert.deepEqual(branches(dir), ['main']);
    }
  }
  /* z p: stopped in its apply, before its drop, or in its drop; then a pop with a conflict, which keeps the stash and says so */
  for (const [conflict, at] of [[false, '--index'], [false, 'drop'], [true, '--index']] as const) {
    write(path.join(dir, 'a.txt'), 'stashed\n'); git(dir, 'stash', 'push', '-qm', 'kept');
    if (conflict) { write(path.join(dir, 'a.txt'), 'committed\n'); git(dir, 'commit', '-qam', 'conflicting'); }
    await statusOf(dir);
    const view = E.current, m = marked(), stash = rev(dir, 'stash@{0}');
    noKind();
    await keys('z p'); await asked('Pop stash (stash@{0}): '); await keys('RET');
    await question('Pop stash@{0} On main: kept (applied, then dropped)?');
    await heldAt(at, () => Ed.feedKey('y', true, undefined, true), () => how === 'C-g' ? Ed.feedKey('C-g', true) : L('kill-buffer', view));
    const said = await settled(m, how === 'C-g' ? 2 : 1), what = conflict ? said.at(-1)! : 'stash@{0} popped';
    if (conflict) assert.match(what, /^stash@\{0\} applied with conflicts in a\.txt/);
    check(`pop${conflict ? ' with a conflict' : ''} at ${at}`, said, how === 'C-g' ? ['Scheme command interrupted', what] : [what],
      how === 'C-g' ? false : conflict ? 'stopped' : 'done');
    assert.deepEqual(stashes(dir), conflict ? ['stash@{0} On main: kept'] : [], 'dropped only when applied cleanly');
    if (conflict) assert.equal(rev(dir, 'stash@{0}'), stash);
    git(dir, 'reset', '-q', '--hard'); git(dir, 'stash', 'clear');
  }
});

test('a macro\'s y to t x, z k or z p is declined and says why: nothing deleted, dropped or popped', async () => {
  const dir = await repoOf('macro-y');
  git(dir, 'tag', 'v');
  write(path.join(dir, 'a.txt'), 'stashed\n'); git(dir, 'stash', 'push', '-qm', 'kept');
  await statusOf(dir);
  for (const [k, prompt, q, said] of [
    ['t x', 'Delete tag: ', 'Delete tag v?', 'Nothing deleted'],
    ['z k', 'Drop stash (stash@{0}): ', 'Drop stash@{0} On main: kept?', 'Nothing dropped'],
    ['z p', 'Pop stash (stash@{0}): ', 'Pop stash@{0} On main: kept (applied, then dropped)?', 'Nothing popped'],
  ]) {
    goTo(lines()[0]);
    await keys(k); await asked(prompt); await answer(k === 't x' ? 'v' : '');
    await question(q);
    const n = proc.calls.length, m = marked();
    noKind();
    Ed.replayMacro(['y'], 1); await done(m);
    assert.equal(lastKind(), 'declined', k);
    assert.equal(lastMessage(), `${said}: Confirmation requires fresh input in this frame`, k);
    assert.ok(!E.prompt, `${k}: no question left`);
    assert.deepEqual(writes(n), [], k);
  }
  assert.deepEqual(tags(dir), ['v']);
  assert.deepEqual(stashes(dir), ['stash@{0} On main: kept']);
  assert.deepEqual(porcelain(dir), []);
});

test('free text from Scheme: a name or stash message with a newline or NUL, or a message over 1 KiB, is refused; a message starting with - is a message', async () => {
  const dir = await repoOf('free-text');
  await logOf(dir);
  goTo(lines().find(l => / base /.test(l))!);
  ed.eval('(define git-test--text #f)');
  REDEFINED.push('git-stash');
  ed.eval('(define git-test--real-git-stash git-stash)');
  try {
    hostile('git-branch-new', `(vc-write-run view 'git-branch-create (list (vc-write-target view 'commit)) (list git-test--text #f))`);
    hostile('git-tag-create', `(vc-write-run view 'git-tag-create (list (vc-write-target view 'commit)) (list git-test--text))`);
    hostile('git-stash', `(vc-write-run view 'git-stash-push '() (list git-test--text #f))`);
    /* as Scheme builds them: a newline, a NUL, 1025 bytes */
    for (const bad of ['(string #\\a #\\newline #\\b)', '(string #\\a (integer->char 0) #\\b)', '(make-string 1025 #\\x)']) {
      ed.eval(`(set! git-test--text ${bad})`);
      assert.equal(ed.eval('(string-length git-test--text)'), bad.includes('1025') ? 1025 : 3);
      for (const k of ['b n', 't t', 'z z']) {
        if (k !== 'z z' && bad.includes('1025')) continue; // a name is refused at 255 bytes (above)
        write(path.join(dir, 'a.txt'), 'changed\n');
        const n = proc.calls.length, m = marked();
        noKind();
        await keys(k); await done(m);
        assert.equal(lastKind(), 'refused', `${k} ${bad}`);
        assert.equal(lastMessage(), 'Options are symbols, booleans and text of at most 1 KiB without control characters');
        assert.deepEqual(writes(n), [], k);
      }
    }
    ed.eval('(set! git-test--text "-x")');
    const m = marked();
    noKind();
    await keys('z z'); await done(m);
    assert.equal(lastKind(), 'done');
    assert.deepEqual(argvOf('push'), ['push', '--message=-x', '--']);
    assert.deepEqual(stashes(dir), ['stash@{0} On main: -x']);
  } finally { restore(); REDEFINED.pop(); }
  assert.deepEqual(branches(dir), ['main']);
  assert.deepEqual(tags(dir), []);
});

test('b b with a buffer visiting a file the checkout changes: as the native command, the buffer is left as it is (not written, not reverted)', async () => {
  const dir = await repoOf('visiting');
  git(dir, 'switch', '-qc', 'other'); write(path.join(dir, 'b.txt'), 'other\n'); git(dir, 'add', 'b.txt'); git(dir, 'commit', '-qm', 'b');
  git(dir, 'switch', '-q', 'main'); write(path.join(dir, 'b.txt'), 'main\n'); git(dir, 'add', 'b.txt'); git(dir, 'commit', '-qm', 'b main');
  L('find-file', path.join(dir, 'b.txt'));
  const visiting = E.current;
  assert.equal(visiting.text, 'main\n');
  await statusOf(dir);
  const m = marked();
  await keys('b b'); await asked('Checkout (main): '); await answer('other'); await done(m);
  assert.equal(lastMessage(), "Switched to branch 'other'");
  assert.equal(read(path.join(dir, 'b.txt')), 'other\n');
  assert.equal(visiting.text, 'main\n');
  assert.equal(visiting.modified, false);
});

/* ---------- what two readers found, each case in a repository of its own ---------- */
/* The minibuffer's prompt once it starts with P. */
const askedLike = async (p: string) => { await until(() => !!(E.mini && E.mini.prompt?.startsWith(p)), `a prompt starting ${JSON.stringify(p)} (now ${JSON.stringify(E.mini && E.mini.prompt)})`); };
/* The exit of the first child whose argv PICK accepts runs THEN first: git has read what it read. */
const afterExit = (pick: (argv: string[]) => boolean, then: () => void) => {
  const spawn = proc.spawn;
  let n = 0;
  proc.spawn = (argv, opts, on) => spawn(argv, opts, (k, d) => { if (k === 'exit' && !n && pick(argv)) { n++; then(); } on(k, d); });
  return { count: () => n, restore: () => { proc.spawn = spawn; } };
};

for (const k of ['z k', 'z p'] as const) test(`${k}: a stash another program pushes as the drop starts is put back, and the outcome says what git dropped`, async () => {
  const dir = await repoOf(`drop-shifted-${k === 'z k' ? 'drop' : 'pop'}`);
  /* the intruder: a stash commit, stored as another program would as the drop child starts */
  write(path.join(dir, 'a.txt'), 'intruder\n'); git(dir, 'stash', 'push', '-qm', 'intruder');
  const intruder = rev(dir, 'stash@{0}');
  git(dir, 'stash', 'drop', '-q');
  write(path.join(dir, 'a.txt'), 'mine\n'); git(dir, 'stash', 'push', '-qm', 'mine');
  const mine = rev(dir, 'stash@{0}');
  await statusOf(dir);
  goTo(lines()[0]);
  if (k === 'z k') { await keys(k); await asked('Drop stash (stash@{0}): '); await keys('RET'); await question('Drop stash@{0} On main: mine?'); }
  else { await keys(k); await asked('Pop stash (stash@{0}): '); await keys('RET'); await question('Pop stash@{0} On main: mine (applied, then dropped)?'); }
  let pushed = 0;
  onSpawn = argv => { if (argv.includes('drop') && !pushed++) git(dir, 'stash', 'store', '-m', 'On main: intruder', intruder); };
  const m = marked();
  noKind();
  try { await keys('y'); await done(m); } finally { onSpawn = null; }
  assert.equal(pushed, 1);
  assert.deepEqual(stashes(dir), ['stash@{0} On main: intruder', 'stash@{1} On main: mine'], 'neither stash lost');
  assert.equal(rev(dir, 'stash@{0}'), intruder); assert.equal(rev(dir, 'stash@{1}'), mine);
  assert.equal(lastKind(), 'failed', lastMessage());
  const what = `the stashes moved as the drop started (another program pushed one), and git dropped another (${intruder.slice(0, 7)} On main: intruder); it is stored again, as the newest stash (stash@{0}) with its commit's subject as message, and the one asked about (${mine.slice(0, 7)}) is kept: g r shows where`;
  assert.equal(lastMessage(), k === 'z k' ? `process-error: stash@{0} not dropped: ${what}`
    : `process-error: stash@{0} applied, but not dropped: ${what}; z k drops it`);
  if (k === 'z p') assert.equal(read(path.join(dir, 'a.txt')), 'mine\n', 'applied');
});

for (const end of ['failed', 'cut'] as const) test(`z k: a stash git dropped by mistake that cannot be stored back (${end}) is said with its commit and the command that stores it`, async () => {
  const dir = await repoOf(`drop-shifted-store-${end}`);
  write(path.join(dir, 'a.txt'), 'intruder\n'); git(dir, 'stash', 'push', '-qm', 'intruder');
  const intruder = rev(dir, 'stash@{0}');
  git(dir, 'stash', 'drop', '-q');
  write(path.join(dir, 'a.txt'), 'mine\n'); git(dir, 'stash', 'push', '-qm', 'mine');
  await statusOf(dir);
  goTo(lines()[0]);
  await keys('z k'); await asked('Drop stash (stash@{0}): '); await keys('RET'); await question('Drop stash@{0} On main: mine?');
  let pushed = 0;
  onSpawn = argv => { if (argv.includes('drop') && !pushed++) git(dir, 'stash', 'store', '-m', 'On main: intruder', intruder); };
  /* the store child is not run: its exit is a failure, or a kill */
  const spawn = proc.spawn;
  proc.spawn = (argv, opts, on) => argv.includes('store')
    ? spawn(['git', '--version'], opts, (k, d) => on(k, k === 'exit' ? { ...(d as ProcExit), ...end === 'failed' ? { code: 1 } : { signal: 'SIGKILL' } } : d))
    : spawn(argv, opts, on);
  const m = marked();
  noKind();
  try { await keys('y'); await done(m); } finally { onSpawn = null; proc.spawn = spawn; }
  assert.deepEqual(stashes(dir), ['stash@{0} On main: mine'], 'the intruder is not back');
  assert.equal(lastKind(), end === 'failed' ? 'failed' : 'unknown', lastMessage());
  assert.ok(lastMessage().includes(`git stash store -m 'On main: intruder' ${intruder} puts it back`), lastMessage());
});

test('b x in a linked worktree of a bare repository: main, which the bare repository\'s HEAD names and no worktree has, is deleted', async () => {
  const src = await repoOf('bare-src'), bare = path.join(root, 'bare.git'), bwt = path.join(root, 'bare-wt');
  git(root, 'clone', '-q', '--bare', src, bare);
  git(bare, 'worktree', 'add', '-q', '-b', 'feature', bwt, 'main');
  await statusOf(bwt);
  const m = marked();
  noKind();
  await keys('b x'); await askedLike('Delete branch'); await answer('main'); await done(m);
  assert.equal(lastKind(), 'done', lastMessage());
  assert.deepEqual(branches(bwt), ['feature']);
});

test('b x in a reftable repository: what each worktree has checked out is read through git, so a merged branch is deleted and one checked out in a worktree refused', async () => {
  const rt = mkdir('reftable'), rtw = path.join(root, 'reftable-wt');
  git(rt, 'init', '-q', '-b', 'main', '--ref-format=reftable');
  write(path.join(rt, 'a.txt'), 'base\n'); git(rt, 'add', '.'); git(rt, 'commit', '-qm', 'base');
  git(rt, 'branch', 'merged'); git(rt, 'worktree', 'add', '-q', '-b', 'there', rtw);
  assert.equal(read(path.join(rt, '.git', 'HEAD')), 'ref: refs/heads/.invalid\n');
  await statusOf(rt);
  let m = marked();
  noKind();
  await keys('b x'); await askedLike('Delete branch'); await answer('merged'); await done(m);
  assert.equal(lastKind(), 'done', lastMessage());
  const n = proc.calls.length;
  m = marked();
  noKind();
  await keys('b x'); await askedLike('Delete branch'); await answer('there'); await done(m);
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), `Not deleted: there is checked out in ${rtw}`);
  assert.deepEqual(writes(n), []);
  assert.deepEqual(branches(rt), ['main', 'there']);
});

test('b x: a worktree whose HEAD names a symbolic ref to a branch protects that branch; a worktree whose directory is gone still counts, as for git branch -D', async () => {
  const chain = await repoOf('chain'), cwt = path.join(root, 'chain-wt'), gwt = path.join(root, 'chain-gone');
  git(chain, 'branch', 'topic'); git(chain, 'worktree', 'add', '-q', '-b', 'own', cwt);
  git(chain, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/topic'); git(cwt, 'symbolic-ref', 'HEAD', 'refs/heads/alias');
  git(chain, 'worktree', 'add', '-q', '-b', 'gone', gwt); fs.rmSync(gwt, { recursive: true });
  await statusOf(chain);
  for (const [name, where] of [['topic', cwt], ['gone', gwt]]) {
    const n = proc.calls.length, m = marked();
    noKind();
    await keys('b x'); await askedLike('Delete branch'); await answer(name); await done(m);
    assert.equal(lastKind(), 'refused', `${name}: ${lastMessage()}`);
    assert.equal(lastMessage(), `Not deleted: ${name} is checked out in ${where}`);
    assert.deepEqual(writes(n), [], name);
  }
  assert.equal(rev(chain, 'refs/heads/topic'), rev(chain, 'main'), 'topic kept');
});

for (const what of ['rewound', 're-pointed'] as const) test(`b x: the count that decides whether it asks is of the tip and upstream the witness checks; the upstream ${what} meanwhile is stale`, async () => {
  const dir = await repoOf(`merged-snapshot-${what}`);
  const base = rev(dir, 'main');
  git(dir, 'switch', '-qc', 'fork'); git(dir, 'commit', '--allow-empty', '-qm', 'x'); git(dir, 'switch', '-q', 'main');
  const tip = rev(dir, 'fork');
  git(dir, 'branch', 'up', tip);
  git(dir, 'config', 'branch.fork.remote', '.'); git(dir, 'config', 'branch.fork.merge', 'refs/heads/up');
  /* fork is merged into its upstream up; rewound, or the upstream set to main, it is not */
  const change = what === 'rewound' ? () => git(dir, 'update-ref', 'refs/heads/up', base) : () => git(dir, 'config', 'branch.fork.merge', 'refs/heads/main');
  await statusOf(dir);
  const m = marked(), n = proc.calls.length;
  noKind();
  await keys('b x'); await askedLike('Delete branch'); await ed.type('fork');
  await heldAt('--count', () => Ed.feedKey('RET', true, undefined, true), change);
  await done(m);
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'stale', lastMessage());
  assert.equal(lastMessage(), "Branch fork's upstream or HEAD changed while asking; nothing deleted");
  assert.deepEqual(writes(n), []);
  assert.equal(rev(dir, 'fork'), tip, 'not deleted');
});

test('b x deletes the commit its picker listed: a branch replaced while the picker is open is stale, not deleted', async () => {
  const dir = await repoOf('listed-oid');
  const base = rev(dir, 'main');
  git(dir, 'switch', '-qc', 'fork'); git(dir, 'commit', '--allow-empty', '-qm', 'unmerged'); git(dir, 'switch', '-q', 'main');
  await statusOf(dir);
  const m = marked(), n = proc.calls.length;
  noKind();
  await keys('b x'); await askedLike('Delete branch');
  git(dir, 'update-ref', 'refs/heads/fork', base); // merged now: no question would be asked
  await answer('fork'); await done(m);
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'stale', lastMessage());
  assert.equal(lastMessage(), 'Branch fork changed since it was listed; nothing deleted');
  assert.deepEqual(writes(n), []);
  assert.equal(rev(dir, 'fork'), base, 'not deleted');
});

test('b b of a tag moved as its commit is read: the detached checkout is of the commit the witness checks, so it is stale', async () => {
  const dir = await repoOf('detach-oid');
  const base = rev(dir, 'main');
  git(dir, 'commit', '--allow-empty', '-qm', 'later');
  const later = rev(dir, 'HEAD');
  git(dir, 'tag', 'v', base);
  await statusOf(dir);
  const m = marked();
  noKind();
  await keys('b b'); await askedLike('Checkout'); await ed.type('refs/tags/v');
  const moved = afterExit(argv => argv.some(a => a.startsWith('refs/tags/v')), () => git(dir, 'tag', '-f', 'v', later));
  try { await keys('RET'); await done(m); } finally { moved.restore(); }
  assert.equal(moved.count(), 1);
  assert.equal(lastKind(), 'stale', lastMessage());
  assert.equal(headName(dir), 'main', 'nothing checked out');
});

test('b x: the settings of a branch created again after the delete are left, and said', async () => {
  const dir = await repoOf('settings-again');
  const tip = rev(dir, 'main');
  git(dir, 'branch', 'gone');
  git(dir, 'config', 'branch.gone.description', 'old');
  await statusOf(dir);
  const again = afterExit(argv => argv.includes('update-ref'), () => { git(dir, 'branch', 'gone'); git(dir, 'config', 'branch.gone.description', 'new'); });
  const m = marked();
  noKind();
  try { await keys('b x'); await askedLike('Delete branch'); await answer('gone'); await done(m); } finally { again.restore(); }
  assert.equal(again.count(), 1);
  assert.equal(git(dir, 'config', 'branch.gone.description').trim(), 'new', 'the new branch\'s settings kept');
  assert.equal(lastKind(), 'done');
  assert.equal(lastMessage(), `Deleted branch gone (was ${tip.slice(0, 7)}); it was created again meanwhile, so the settings under its name were left`);
});

test('b x: a settings removal that was cut says its result is unknown', async () => {
  const dir = await repoOf('settings-cut');
  const tip = rev(dir, 'main');
  git(dir, 'branch', 'gone');
  git(dir, 'config', 'branch.gone.description', 'cut');
  await statusOf(dir);
  const spawn = proc.spawn;
  proc.spawn = (argv, opts, on) => spawn(argv, opts, (k, d) => on(k, k === 'exit' && argv.includes('--remove-section') ? { ...(d as ProcExit), signal: 'SIGKILL' } : d));
  const m = marked();
  noKind();
  try { await keys('b x'); await askedLike('Delete branch'); await answer('gone'); await done(m); } finally { proc.spawn = spawn; }
  assert.equal(lastKind(), 'unknown');
  assert.equal(lastMessage(), `process-error: Deleted branch gone (was ${tip.slice(0, 7)}); whether its settings were removed is not known: Killed by SIGKILL (see *vc-process*)`);
  assert.deepEqual(branches(dir), ['main']);
});

for (const end of ['done', 'failed'] as const) test(`C-g while the views are read again after a write: the outcome (${end}) is said once`, async () => {
  const dir = await repoOf(`refresh-quit-${end}`);
  git(dir, 'switch', '-qc', 'other'); write(path.join(dir, 'a.txt'), 'other\n'); git(dir, 'commit', '-qam', 'other'); git(dir, 'switch', '-q', 'main');
  const base = short(dir, 'main');
  if (end === 'failed') write(path.join(dir, 'a.txt'), 'in the way\n');
  await statusOf(dir);
  const m = marked();
  if (end === 'done') { await keys('t t'); await asked('Tag name: '); await answer('v'); await askedLike('Tag v at'); }
  else { await keys('b b'); await askedLike('Checkout'); await ed.type('other'); }
  await heldAt('status', () => Ed.feedKey('RET', true, undefined, true), () => Ed.feedKey('C-g', true));
  const said = await settled(m);
  const text = end === 'done' ? `Tag v at ${base} base`
    : 'process-error: Not checked out: your local changes to a.txt would be overwritten; commit or stash them (z z) first';
  assert.equal(said.filter((l: string) => l === text).length, 1, said.join('\n'));
  assert.deepEqual(tags(dir), end === 'done' ? ['v'] : []);
});

test('a stash question escapes a literal backslash, so a subject with the six characters \\u{202e} never reads as one with the character', async () => {
  const dir = await repoOf('backslash');
  write(path.join(dir, 'a.txt'), 'literal\n'); git(dir, 'stash', 'push', '-qm', 'a\\u{202e}b');
  await statusOf(dir);
  const m = marked();
  await keys('z k'); await asked('Drop stash (stash@{0}): '); await keys('RET');
  await question('Drop stash@{0} On main: a\\\\u{202e}b?');
  await keys('n'); await done(m);
  assert.equal(stashes(dir).length, 1);
});

test('z k and z p of a stash whose question is too long to ask whole: refused, saying the git stash command to run instead', async () => {
  const dir = await repoOf('long-subject');
  write(path.join(dir, 'a.txt'), 'long\n'); git(dir, 'stash', 'push', '-qm', 'x'.repeat(600));
  await statusOf(dir);
  for (const [k, verb, said] of [['z k', 'Drop', 'stash@{0} is not dropped here: its subject is too long to ask about whole; git stash drop stash@{0} drops it'],
    ['z p', 'Pop', 'stash@{0} is not popped here: its subject is too long to ask about whole; git stash pop stash@{0} pops it']]) {
    const n = proc.calls.length, m = marked();
    noKind();
    goTo(lines()[0]);
    await keys(k); await asked(`${verb} stash (stash@{0}): `); await keys('RET'); await done(m);
    assert.ok(!E.prompt, `${k}: nothing asked`);
    assert.equal(lastKind(), 'refused', k);
    assert.equal(lastMessage(), said, k);
    assert.deepEqual(writes(n), [], k);
  }
  assert.equal(stashes(dir).length, 1);
});

test('z i with nothing staged says so plainly; b c blocked by local changes is a process-error, as b b', async () => {
  const dir = await repoOf('nothing-staged');
  git(dir, 'switch', '-qc', 'other'); write(path.join(dir, 'a.txt'), 'other\n'); git(dir, 'commit', '-qam', 'other'); git(dir, 'switch', '-q', 'main');
  write(path.join(dir, 'a.txt'), 'unstaged\n');
  await statusOf(dir);
  let m = marked();
  await keys('z i'); await asked('Stash the staged changes, message: '); await answer(''); await done(m);
  assert.equal(lastMessage(), 'No staged changes');
  assert.deepEqual(stashes(dir), []);
  m = marked();
  noKind();
  await keys('b c'); await askedLike('Create and checkout branch starting at'); await answer('other');
  await asked('Name for new branch: '); await answer('blocked'); await done(m);
  assert.equal(lastKind(), 'failed');
  assert.equal(lastMessage(), 'process-error: No branch created: your local changes to a.txt would be overwritten; commit or stash them (z z) first');
  assert.equal(rev(dir, 'refs/heads/blocked'), '');
});

/* ---------- what a second reading found ---------- */
test('b x: a [core "x"] section with bare = true (core.x.bare) does not make a repository bare, so its main worktree\'s branch is protected', async () => {
  const dir = await repoOf('core-subsection'), wt = path.join(root, 'core-subsection-wt');
  fs.appendFileSync(path.join(dir, '.git', 'config'), '[core "example"]\n\tbare = true\n');
  assert.equal(git(dir, 'rev-parse', '--is-bare-repository').trim(), 'false');
  git(dir, 'worktree', 'add', '-q', '-b', 'own', wt);
  await statusOf(wt);
  const n = proc.calls.length, m = marked();
  noKind();
  await keys('b x'); await askedLike('Delete branch'); await answer('main'); await done(m);
  assert.equal(lastKind(), 'refused', lastMessage());
  assert.equal(lastMessage(), `Not deleted: main is checked out in ${dir}`);
  assert.deepEqual(writes(n), []);
});

test('b x: a worktree whose HEAD names its own refs/worktree/ ref to a branch protects that branch, read in that worktree', async () => {
  const dir = await repoOf('worktree-ref-chain'), wt = path.join(root, 'worktree-ref-chain-wt');
  git(dir, 'branch', 'topic'); git(dir, 'worktree', 'add', '-q', '-b', 'own', wt);
  git(wt, 'symbolic-ref', 'refs/worktree/alias', 'refs/heads/topic'); git(wt, 'symbolic-ref', 'HEAD', 'refs/worktree/alias');
  await statusOf(dir);
  const n = proc.calls.length, m = marked();
  noKind();
  await keys('b x'); await askedLike('Delete branch'); await answer('topic'); await done(m);
  assert.equal(lastKind(), 'refused', lastMessage());
  assert.equal(lastMessage(), `Not deleted: topic is checked out in ${wt}`);
  assert.deepEqual(writes(n), []);
  assert.deepEqual(branches(dir), ['main', 'own', 'topic']);
});

test('b x: the witness reads the upstream after the worktrees, so one rewound while it reads them is stale, not a plain delete', async () => {
  const dir = await repoOf('witness-order'), wt = path.join(root, 'witness-order-wt');
  const base = rev(dir, 'main');
  git(dir, 'switch', '-qc', 'fork'); git(dir, 'commit', '--allow-empty', '-qm', 'x'); git(dir, 'switch', '-q', 'main');
  const tip = rev(dir, 'fork');
  git(dir, 'branch', 'up', tip);
  git(dir, 'config', 'branch.fork.remote', '.'); git(dir, 'config', 'branch.fork.merge', 'refs/heads/up');
  /* a worktree on a symbolic ref, so that reading what it has checked out runs git: there the upstream is rewound */
  git(dir, 'worktree', 'add', '-q', '-b', 'own', wt);
  git(dir, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/own'); git(wt, 'symbolic-ref', 'HEAD', 'refs/heads/alias');
  await statusOf(dir);
  let hops = 0;
  onSpawn = argv => { if (argv.includes('symbolic-ref') && argv.includes('refs/heads/alias') && ++hops === 2) git(dir, 'update-ref', 'refs/heads/up', base); };
  const m = marked(), n = proc.calls.length;
  noKind();
  try { await keys('b x'); await askedLike('Delete branch'); await answer('fork'); await done(m); } finally { onSpawn = null; }
  assert.equal(hops, 2, 'the plan and the witness each read the chain');
  assert.equal(lastKind(), 'stale', lastMessage());
  assert.equal(lastMessage(), "Branch fork's upstream or HEAD changed while asking; nothing deleted");
  assert.deepEqual(writes(n), []);
  assert.equal(rev(dir, 'fork'), tip, 'not deleted');
});

test('z k: a stash git dropped by mistake that another program has already put back is not stored twice', async () => {
  const dir = await repoOf('drop-shifted-back');
  write(path.join(dir, 'a.txt'), 'intruder\n'); git(dir, 'stash', 'push', '-qm', 'intruder');
  const intruder = rev(dir, 'stash@{0}');
  git(dir, 'stash', 'drop', '-q');
  write(path.join(dir, 'a.txt'), 'mine\n'); git(dir, 'stash', 'push', '-qm', 'mine');
  const mine = rev(dir, 'stash@{0}');
  await statusOf(dir);
  goTo(lines()[0]);
  await keys('z k'); await asked('Drop stash (stash@{0}): '); await keys('RET'); await question('Drop stash@{0} On main: mine?');
  let pushed = 0;
  onSpawn = argv => { if (argv.includes('drop') && !pushed++) git(dir, 'stash', 'store', '-m', 'On main: intruder', intruder); };
  /* the other program puts it back, then pushes one more, so that it is not at the top (storing what is already
     stash@{0} adds no entry) */
  const back = afterExit(argv => argv.includes('drop'), () => {
    git(dir, 'stash', 'store', '-m', 'On main: intruder', intruder);
    write(path.join(dir, 'a.txt'), 'later\n'); git(dir, 'stash', 'push', '-qm', 'later');
  });
  const m = marked();
  noKind();
  try { await keys('y'); await done(m); } finally { onSpawn = null; back.restore(); }
  assert.equal(back.count(), 1);
  assert.deepEqual(stashes(dir), ['stash@{0} On main: later', 'stash@{1} On main: intruder', 'stash@{2} On main: mine'], 'the intruder once');
  assert.equal(lastKind(), 'failed', lastMessage());
  assert.equal(lastMessage(), `process-error: stash@{0} not dropped: the stashes moved as the drop started (another program pushed one), and git dropped another (${intruder.slice(0, 7)} On main: intruder); it is in the stash list again already, so it was not stored again, and the one asked about (${mine.slice(0, 7)}) is kept: g r shows where`);
});
