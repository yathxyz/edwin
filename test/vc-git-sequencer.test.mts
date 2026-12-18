// Merge, cherry-pick, revert and rebase from git's status and log buffers (scm/worktree-git.scm's m, A, _ and r over
// the write interface's kinds in src/vc-git.ts) in the
// headless runtime, with real git from PATH through Ed.proc over fake-proc.mts's host.proc, in throwaway
// repositories under a throwaway HOME; host.files is node:fs, as host-native.ts has it. Each operation is taken
// through a conflict to its end and to its abort, the status buffer's header compared at every step, and the
// history, the index and the work tree with what git must leave. One Edwin per process, so the cases run in order.
// Run: node --test test/vc-git-sequencer.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';
import { afterReplay, installVcPathIdentities, pauseVcRun } from './vc-test-helpers.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-sequencer-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config'), { recursive: true });
/* The children inherit this process's environment: no config of the user's is read; fixed dates. */
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'EDITOR', 'VISUAL']) delete process.env[k];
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
const subjects = (cwd: string, n: number) => git(cwd, 'log', '--format=%s', '-' + n).split('\n').filter(l => l);
const messageOf = (cwd: string, r: string) => git(cwd, 'log', '-1', '--format=%B', r);
const porcelain = (cwd: string) => git(cwd, 'status', '--porcelain').split('\n').filter(l => l);
const headName = (cwd: string) => git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD').trim();
const gitPath = (cwd: string, p: string) => path.resolve(cwd, git(cwd, 'rev-parse', '--git-path', p).trim());

const visit = (file: string) => { const b = Ed.getBufferCreate(path.basename(file) + ' (vc-sequencer test)'); b.file = file; Ed.setWindowBuffer(b); return b; };
const keys = async (k: string) => { await ed.keys(k); await Ed.vcDisplayCheck(E.current); };
const lines = (): string[] => E.current.text.split('\n');
const lineOf = (s: string) => { const i = lines().indexOf(s); assert.ok(i >= 0, `a line ${JSON.stringify(s)} in\n${E.current.text}`); return i + 1; };
const goTo = (s: string) => { const b = E.current; b.pt = Ed.lineStartB(b, lineOf(s)); };
const L = (name: string, ...args: unknown[]) => ed.L.call(name, args);
type VcCall = (repo: unknown, args: string[], opts: { beforeWrite?: () => Promise<void> }) => Promise<unknown>;
const Vc = (globalThis as unknown as { Vc: { busy: Map<string, string>; run: VcCall; start: VcCall } }).Vc;
const errorOf = async (p: Promise<unknown>) => { try { await p; } catch (e) { return Ed.errorText(e) as string; } return null; };
/* Wait, up to 20 s, for what a child does after a key. */
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 20000) assert.fail(`timed out waiting for ${what}\n${lastMessage()}\n${E.current.text.slice(-2000)}`);
  await Ed.whenIdle();
};
/* The minibuffer's prompt once it asks, and a y-or-n question's. */
const asked = async (p: string) => { await until(() => (E.mini && E.mini.prompt) === p, `the prompt ${JSON.stringify(p)} (now ${JSON.stringify(E.mini && E.mini.prompt)})`); };
const question = async (p: string) => { await until(() => E.prompt === p + ' (y or n) ', `the question ${JSON.stringify(p)} (now ${JSON.stringify(E.prompt)})`); };
/* The command done: a message said since MARK that is not the one it starts with, every child ended. */
const marked = () => Ed.getBuffer('*Messages*').text.length;
const ended = (mark: number) => { const t: string = Ed.getBuffer('*Messages*').text.slice(mark); return /\n?[^\n]*[^…\n)]\)?\n?$/.test(t) && t.trim() !== '' && !/… \(see \*vc-process\*\)\n?$/.test(t) && !proc.running().length; };
const done = async (mark: number) => {
  await until(() => ended(mark), 'the command\'s message');
  await Ed.vcDisplayCheck(E.current);
};
/* Answer the minibuffer with TEXT, then wait for the command to end. */
const answer = async (text: string) => { await ed.type(text + '\n'); await Ed.whenIdle(); };
/* git's writes run since call N (every subcommand but the reads these commands make). */
const READS = new Set(['status', 'diff', 'log', 'config', 'rev-parse', 'for-each-ref', 'symbolic-ref', 'rev-list', 'grep', 'ls-files', 'ls-tree', 'fmt-merge-msg']);
const writes = (n: number) => proc.calls.slice(n).flatMap(({ argv: a }) => {
  if (path.basename(a[0]) !== 'git') return [];
  const i = a.findIndex((x, k) => k > 0 && !x.startsWith('-') && a[k - 1] !== '-c'), sub = a[i];
  if (READS.has(sub)) return [];
  return [sub];
});
const callOf = (sub: string) => proc.calls.filter(x => x.argv.includes(sub)).at(-1)!;
const argvOf = (sub: string) => { const c = callOf(sub).argv; return c.slice(c.indexOf(sub)); };
/* The header's line for what is in progress (none: null), and the todo section's lines. */
/* The status header, whole: the lines above its first blank one. TOP: what it must be, from git's own reading of
   DIR (its branch, else its commit's hash, and the subject), then UP (an upstream line) and the line SEQ. */
const header = () => lines().slice(0, lines().indexOf(''));
const top = (seq: string | null, up: string[] = [], dir = work) =>
  [`Head:     ${headName(dir) || short(dir, 'HEAD')} ${subjects(dir, 1)[0]}`, ...up, ...(seq === null ? [] : [seq])];
const todoLines = () => { const ls = lines(), k = ls.findIndex(l => /^To (cherry-pick|revert|rebase) \(\d+\)$/.test(l)); return k < 0 ? null : ls.slice(k, ls.indexOf('', k)); };

/* ---------- the fixture ---------- */
/* main: first (a.txt, c.txt), second (a.txt a2); other, from first: `on other` (a.txt), `d on other` (d.txt);
   topic, from first: t1 and t2, each changing a.txt. */
const work = mkdir('work');
git(work, 'init', '-q', '-b', 'main');
write(path.join(work, 'a.txt'), 'a\n');
write(path.join(work, 'c.txt'), 'c\n');
git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'first');
git(work, 'branch', 'other'); git(work, 'branch', 'topic');
write(path.join(work, 'a.txt'), 'a2\n');
git(work, 'commit', '-q', '-am', 'second');
git(work, 'switch', '-q', 'other');
write(path.join(work, 'a.txt'), 'other\n'); git(work, 'commit', '-q', '-am', 'on other');
write(path.join(work, 'd.txt'), 'd\n'); git(work, 'add', 'd.txt'); git(work, 'commit', '-q', '-m', 'd on other');
git(work, 'switch', '-q', 'topic');
write(path.join(work, 'a.txt'), 't1\n'); git(work, 'commit', '-q', '-am', 't1');
write(path.join(work, 'a.txt'), 't2\n'); git(work, 'commit', '-q', '-am', 't2');
git(work, 'switch', '-q', 'main');
const SECOND = rev(work, 'main'), TOPIC = rev(work, 'topic');
Ed.host.storage.set('project-trust:' + work, 'yes');
const status = async (dir = work) => { visit(path.join(dir, 'a.txt')); await keys('SPC g g'); assert.equal(E.current.mode, 'git-status-mode'); goTo(lines()[0]); };
/* Stage FILE's resolution TEXT with s on its line in the status buffer. */
const resolve = async (file: string, text: string, dir = work) => {
  write(path.join(dir, file), text);
  await keys('g r');
  goTo(`both modified ${file}`);
  await keys('s');
  await until(() => !proc.running().length, 'the stage');
};
const marker = (ours: string, theirs: string, label: string) => `<<<<<<< HEAD\n${ours}=======\n${theirs}>>>>>>> ${label}\n`;
/* Back to main at second, nothing in progress (anything a failed case left aborted). */
const reset = () => { for (const op of ['merge', 'cherry-pick', 'revert', 'rebase']) git(work, op, '--abort'); git(work, 'switch', '-q', '-f', 'main'); git(work, 'reset', '-q', '--hard', SECOND); git(work, 'clean', '-fdq'); };

test('m m merges a branch through a conflict: the header at every step, m m refused while the conflict is left, then the merge committed with git\'s message', async () => {
  await status();
  assert.deepEqual(header(), top(null));
  const n = proc.calls.length;
  let m = marked();
  await keys('m m');
  await asked('Merge into main: ');
  await answer('other');
  await done(m);
  const OTHER = short(work, 'other');
  assert.equal(lastMessage(), `The merge of ${OTHER} d on other stopped with conflicts in a.txt: resolve them and stage them (s), then m m commits the merge, m a aborts it`);
  assert.deepEqual(argvOf('merge'), ['merge', '--no-edit', '--no-autostash', '-m', "Merge branch 'other'", '--end-of-options', rev(work, 'other')], 'the branch as the commit it was at when chosen, with the message git gives its name');
  assert.ok(!callOf('merge').argv.includes('core.hooksPath=/dev/null'), 'merge keeps the hooks');
  assert.deepEqual(writes(n), ['merge']);
  assert.deepEqual(header(), top(`Merging ${OTHER} d on other`));
  assert.ok(lines().includes('Unmerged paths (1)'));
  /* refused while the conflict is left: nothing run */
  m = marked();
  const k = proc.calls.length;
  await keys('m m');
  await done(m);
  assert.equal(lastMessage(), 'a.txt is still in conflict: resolve it and stage it (s) first');
  assert.deepEqual(writes(k), []);
  await resolve('a.txt', 'merged\n');
  assert.deepEqual(header(), top(`Merging ${OTHER} d on other`), 'still merging once the resolution is staged');
  assert.ok(!lines().includes('Unmerged paths (1)'));
  m = marked();
  await keys('m m');
  await done(m);
  const mergeSubject = "Merge branch 'other'";
  assert.equal(lastMessage(), `Merge done: main at ${short(work, 'HEAD')} ${mergeSubject}`);
  assert.deepEqual(argvOf('merge'), ['merge', '--continue']);
  assert.equal(callOf('merge').opts.env!.GIT_EDITOR, ':', 'git\'s prepared message taken as it is');
  assert.equal(messageOf(work, 'HEAD'), `${mergeSubject}\n\n`, 'no # Conflicts lines');
  assert.equal(rev(work, 'HEAD^1'), SECOND);
  assert.equal(rev(work, 'HEAD^2'), rev(work, 'other'));
  assert.equal(read(path.join(work, 'a.txt')), 'merged\n');
  assert.deepEqual(header(), top(null), 'the header says nothing is in progress');
  assert.equal(lines()[0], `Head:     main ${mergeSubject}`);
  /* a status read meanwhile runs with git's editor false, as every child but the sequencer's going on */
  assert.equal(callOf('status').opts.env!.GIT_EDITOR, 'false');
});

test('m a aborts a merge after asking: n leaves it, y puts the index and the work tree back', async () => {
  reset();
  await status();
  let m = marked();
  await keys('m m');
  await asked('Merge into main: ');
  await answer('other');
  await done(m);
  const OTHER = short(work, 'other');
  assert.deepEqual(header(), top(`Merging ${OTHER} d on other`));
  write(path.join(work, 'a.txt'), 'half resolved\n');
  m = marked();
  await keys('m a');
  await question(`Abort the merge of ${OTHER} d on other, putting the index and the work tree back as HEAD has them (your resolutions discarded), discarding the staged and conflicted changes to a.txt, d.txt?`);
  await keys('n');
  await done(m);
  assert.equal(lastMessage(), 'Nothing done: the merge is where it was');
  assert.ok(fs.existsSync(gitPath(work, 'MERGE_HEAD')));
  m = marked();
  await keys('m a');
  await question(`Abort the merge of ${OTHER} d on other, putting the index and the work tree back as HEAD has them (your resolutions discarded), discarding the staged and conflicted changes to a.txt, d.txt?`);
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Merge aborted: main at ${short(work, 'HEAD')} second`);
  assert.deepEqual(argvOf('merge'), ['merge', '--abort']);
  assert.equal(rev(work, 'HEAD'), SECOND);
  assert.equal(read(path.join(work, 'a.txt')), 'a2\n');
  assert.deepEqual(porcelain(work), []);
  assert.deepEqual(header(), top(null));
  /* a merge with nothing to merge says so */
  m = marked();
  await keys('m m');
  await asked('Merge into main: ');
  await answer('main~1');
  await done(m);
  assert.equal(lastMessage(), `main already has ${short(work, 'main~1')} first: nothing merged`);
  assert.deepEqual(argvOf('merge'), ['merge', '--no-edit', '--no-autostash', '--end-of-options', rev(work, 'main~1')], 'a revision given as its hash');
});

test('A A cherry-picks a range through a conflict: the header and the todo at every step, then A A goes on with the rest', async () => {
  reset();
  await status();
  const ON = short(work, 'other~1'), D = short(work, 'other');
  let m = marked();
  await keys('A A');
  await asked(`Cherry-pick commit or range A..B (${short(work, 'HEAD')}): `);
  await answer('main..other');
  await done(m);
  assert.equal(lastMessage(), `Cherry-picking stopped at ${ON} on other with conflicts in a.txt: resolve them and stage them (s), then A A goes on, A s skips the commit, A a aborts`);
  /* the range typed, both its ends resolved to their commits by the reader, before the plan */
  assert.deepEqual(argvOf('cherry-pick'), ['cherry-pick', '--no-edit', '--end-of-options', `${SECOND}..${rev(work, 'other')}`]);
  assert.deepEqual(header(), top(`Cherry-picking ${ON} on other`));
  assert.deepEqual(todoLines(), ['To cherry-pick (1)', `pick ${D} d on other`]);
  await resolve('a.txt', 'picked\n');
  assert.deepEqual(header(), top(`Cherry-picking ${ON} on other`));
  assert.deepEqual(todoLines(), ['To cherry-pick (1)', `pick ${D} d on other`]);
  m = marked();
  await keys('A A');
  await done(m);
  assert.equal(lastMessage(), `Cherry-pick done: main at ${short(work, 'HEAD')} d on other`);
  assert.deepEqual(argvOf('cherry-pick'), ['cherry-pick', '--continue']);
  assert.equal(callOf('cherry-pick').opts.env!.GIT_EDITOR, ':');
  assert.deepEqual(subjects(work, 3), ['d on other', 'on other', 'second']);
  assert.equal(messageOf(work, 'HEAD~1'), 'on other\n\n', 'no # Conflicts lines');
  assert.equal(read(path.join(work, 'a.txt')), 'picked\n');
  assert.equal(read(path.join(work, 'd.txt')), 'd\n');
  assert.deepEqual(header(), top(null));
  assert.equal(todoLines(), null);
});

test('A s skips the commit a cherry-pick stopped at, after asking; A a aborts a single pick', async () => {
  reset();
  await status();
  const ON = short(work, 'other~1');
  let m = marked();
  await keys('A A');
  await asked(`Cherry-pick commit or range A..B (${short(work, 'HEAD')}): `);
  await answer('main..other');
  await done(m);
  assert.deepEqual(header(), top(`Cherry-picking ${ON} on other`));
  m = marked();
  await keys('A s');
  await question(`Skip ${ON} on other, leaving it out of the cherry-pick (its changes here and your resolution of them discarded), discarding the staged and conflicted changes to a.txt?`);
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Cherry-pick done: main at ${short(work, 'HEAD')} d on other`);
  assert.deepEqual(argvOf('cherry-pick'), ['cherry-pick', '--skip']);
  assert.deepEqual(subjects(work, 2), ['d on other', 'second']);
  assert.equal(read(path.join(work, 'a.txt')), 'a2\n');
  assert.deepEqual(header(), top(null));
  reset();
  await keys('g r');
  m = marked();
  await keys('A A');
  await asked(`Cherry-pick commit or range A..B (${short(work, 'HEAD')}): `);
  await answer('other~1');
  await done(m);
  assert.equal(lastMessage(), `Cherry-picking stopped at ${ON} on other with conflicts in a.txt: resolve them and stage them (s), then A A goes on, A s skips the commit, A a aborts`);
  assert.deepEqual(header(), top(`Cherry-picking ${ON} on other`));
  assert.equal(todoLines(), null, 'a single pick has no todo');
  m = marked();
  await keys('A a');
  await question('Abort the cherry-pick, putting HEAD back where it was before it (the commits it made and your resolutions discarded), discarding the staged and conflicted changes to a.txt?');
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Cherry-pick aborted: main at ${short(work, 'HEAD')} second`);
  assert.equal(rev(work, 'HEAD'), SECOND);
  assert.deepEqual(porcelain(work), []);
  assert.deepEqual(header(), top(null));
});

test('_ _ reverts a commit through a conflict and goes on; _ a aborts one; in the log, the commits selected are reverted newest first', async () => {
  reset();
  write(path.join(work, 'a.txt'), 'a3\n'); git(work, 'commit', '-q', '-am', 'third');
  await status();
  const S2 = short(work, 'main~1');
  let m = marked();
  await keys('_ _');
  await asked(`Revert commit or range A..B (${short(work, 'HEAD')}): `);
  await answer('main~1');
  await done(m);
  assert.equal(lastMessage(), `Reverting stopped at ${S2} second with conflicts in a.txt: resolve them and stage them (s), then _ _ goes on, _ s skips the commit, _ a aborts`);
  assert.deepEqual(argvOf('revert'), ['revert', '--no-edit', '--end-of-options', SECOND]);
  assert.deepEqual(header(), top(`Reverting ${S2} second`));
  await resolve('a.txt', 'a\n');
  assert.deepEqual(header(), top(`Reverting ${S2} second`));
  m = marked();
  await keys('_ _');
  await done(m);
  assert.equal(lastMessage(), `Revert done: main at ${short(work, 'HEAD')} Revert "second"`);
  assert.deepEqual(argvOf('revert'), ['revert', '--continue']);
  assert.equal(messageOf(work, 'HEAD'), `Revert "second"\n\nThis reverts commit ${SECOND}.\n\n`, 'no # Conflicts lines');
  assert.deepEqual(header(), top(null));
  /* abort */
  git(work, 'reset', '-q', '--hard', 'HEAD~1');
  await keys('g r');
  m = marked();
  await keys('_ _');
  await asked(`Revert commit or range A..B (${short(work, 'HEAD')}): `);
  await answer('main~1');
  await done(m);
  assert.deepEqual(header(), top(`Reverting ${S2} second`));
  m = marked();
  await keys('_ a');
  await question('Abort the revert, putting HEAD back where it was before it (the commits it made and your resolutions discarded), discarding the staged and conflicted changes to a.txt?');
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Revert aborted: main at ${short(work, 'HEAD')} third`);
  assert.equal(read(path.join(work, 'a.txt')), 'a3\n');
  assert.deepEqual(header(), top(null));
  /* two commits selected in the log, reverted newest first */
  await keys('l l');
  await until(() => E.current.mode === 'git-log-mode' && lines().some(l => l.startsWith(S2 + ' ')) && !proc.running().length, 'the log');
  goTo(lines().find(l => l.startsWith(short(work, 'HEAD') + ' '))!);
  await keys('V j');
  m = marked();
  await keys('_ _');
  await done(m);
  assert.equal(lastMessage(), `Reverted 2 commits: main at ${short(work, 'HEAD')} Revert "second"`);
  assert.deepEqual(argvOf('revert'), ['revert', '--no-edit', '--end-of-options', rev(work, 'HEAD~2'), SECOND]);
  assert.deepEqual(subjects(work, 4), ['Revert "second"', 'Revert "third"', 'third', 'second']);
  assert.equal(read(path.join(work, 'a.txt')), 'a\n');
  await keys('q');
});

test('r e rebases a branch through two conflicts: the header and the todo at every step, r r refused while a conflict is left and asking over a staged conflict marker', async () => {
  reset();
  git(work, 'switch', '-q', 'topic');
  await status();
  const T1 = short(work, 'topic~1'), T2 = short(work, 'topic'), S2 = short(work, 'main');
  let m = marked();
  await keys('r e');
  await asked('Rebase topic onto: ');
  await answer('main');
  await done(m);
  assert.equal(lastMessage(), `Rebasing stopped at ${T1} t1 (1 of 2) with conflicts in a.txt: resolve them and stage them (s), then r r goes on, r s skips the commit, r a aborts`);
  assert.deepEqual(argvOf('rebase'), ['rebase', '--no-autostash', '--no-update-refs', '--no-rebase-merges', '--no-autosquash', '--end-of-options', SECOND], 'main as the commit it was at when chosen');
  assert.ok(!callOf('rebase').argv.includes('core.hooksPath=/dev/null'), 'rebase keeps the hooks');
  assert.deepEqual(header(), top(`Rebasing topic onto ${S2} second, stopped at ${T1} t1 (1 of 2)`));
  assert.deepEqual(todoLines(), ['To rebase (1)', `pick ${T2} t2`]);
  /* the other operations' keys are refused while the rebase is in progress */
  for (const [k, said] of [['A A', 'A rebase is in progress: r r goes on, r s skips the commit, r a aborts'],
    ['A s', 'No cherry-pick in progress: a rebase is (r r goes on, r s skips the commit, r a aborts)'],
    ['m m', 'A rebase is in progress: r r goes on, r s skips the commit, r a aborts'],
    ['r u', 'A rebase is in progress: r r goes on, r s skips the commit, r a aborts'],
    ['r r', 'a.txt is still in conflict: resolve it and stage it (s) first']]) {
    const n = proc.calls.length;
    m = marked();
    await keys(k);
    await done(m);
    assert.equal(lastMessage(), said);
    assert.deepEqual(writes(n), [], `nothing run by ${k}`);
  }
  await resolve('a.txt', 'r1\n');
  assert.deepEqual(header(), top(`Rebasing topic onto ${S2} second, stopped at ${T1} t1 (1 of 2)`));
  m = marked();
  await keys('r r');
  await done(m);
  assert.equal(lastMessage(), `Rebasing stopped at ${T2} t2 (2 of 2) with conflicts in a.txt: resolve them and stage them (s), then r r goes on, r s skips the commit, r a aborts`);
  assert.deepEqual(argvOf('rebase'), ['rebase', '--continue']);
  /* the frame is a rebase's editors: a pick's message after a conflict is handed back unedited, as `:` would */
  assert.match(callOf('rebase').opts.env!.GIT_EDITOR!, /edwin-edit/);
  assert.equal(callOf('rebase').opts.env!.GIT_SEQUENCE_EDITOR, callOf('rebase').opts.env!.GIT_EDITOR);
  assert.deepEqual(header(), top(`Rebasing topic onto ${S2} second, stopped at ${T2} t2 (2 of 2)`));
  assert.equal(todoLines(), null);
  /* a resolution staged with its markers still in: asked, n changes nothing */
  await resolve('a.txt', marker('r1\n', 't2\n', 'T2'));
  const n = proc.calls.length;
  m = marked();
  await keys('r r');
  await question('a.txt still holds a conflict marker: go on with the rebase, committing it as staged?');
  await keys('n');
  await done(m);
  assert.equal(lastMessage(), 'Nothing done: the rebase is where it was');
  assert.deepEqual(writes(n), []);
  write(path.join(work, 'a.txt'), 'r2\n');
  await keys('g r');
  goTo('modified   a.txt…');
  await keys('s');
  await until(() => !proc.running().length, 'the stage');
  m = marked();
  await keys('r r');
  await done(m);
  assert.equal(lastMessage(), `Rebase done: topic at ${short(work, 'HEAD')} t2`);
  assert.equal(headName(work), 'topic');
  assert.equal(rev(work, 'topic~2'), SECOND);
  assert.deepEqual(subjects(work, 3), ['t2', 't1', 'second']);
  assert.equal(messageOf(work, 'topic~1'), 't1\n\n', 'no # Conflicts lines');
  assert.equal(git(work, 'show', 'topic~1:a.txt'), 'r1\n');
  assert.equal(read(path.join(work, 'a.txt')), 'r2\n');
  assert.deepEqual(header(), top(null));
  assert.match(lines()[0], /^Head: {5}topic t2$/);
});

test('r u rebases onto the upstream; r s skips a commit after asking; r a aborts, the branch back where it was', async () => {
  reset();
  git(work, 'branch', '-q', '-f', 'topic', TOPIC);
  git(work, 'switch', '-q', 'topic');
  git(work, 'branch', '-q', '--set-upstream-to=main', 'topic');
  await status();
  const T1 = short(work, 'topic~1'), T2 = short(work, 'topic'), S2 = short(work, 'main');
  let m = marked();
  await keys('r u');
  await done(m);
  assert.deepEqual(argvOf('rebase'), ['rebase', '--no-autostash', '--no-update-refs', '--no-rebase-merges', '--no-autosquash', '--end-of-options', SECOND], 'main as the commit it was at when chosen');
  assert.deepEqual(header(), top(`Rebasing topic onto ${S2} second, stopped at ${T1} t1 (1 of 2)`));
  m = marked();
  await keys('r s');
  await question(`Skip ${T1} t1, leaving it out of the rebase (its changes here and your resolution of them discarded), discarding the uncommitted changes to a.txt?`);
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Rebasing stopped at ${T2} t2 (2 of 2) with conflicts in a.txt: resolve them and stage them (s), then r r goes on, r s skips the commit, r a aborts`);
  assert.deepEqual(argvOf('rebase'), ['rebase', '--skip']);
  assert.deepEqual(header(), top(`Rebasing topic onto ${S2} second, stopped at ${T2} t2 (2 of 2)`));
  m = marked();
  await keys('r a');
  await question(`Abort the rebase, putting topic back at ${T2} t2 (the commits rebased so far and your resolutions discarded), discarding the uncommitted changes to a.txt?`);
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Rebase aborted: topic at ${T2} t2`);
  assert.equal(rev(work, 'topic'), TOPIC);
  assert.equal(headName(work), 'topic');
  assert.deepEqual(porcelain(work), []);
  assert.deepEqual(header(), top(null, ['Merge:    main second']));
});

test('a rebase skip or abort refuses to act if the stopped step or the operation changed while asking', async () => {
  for (const [key, step] of [['r s', 'skip'], ['r a', 'abort']]) {
    reset();
    git(work, 'branch', '-f', 'topic', TOPIC);
    git(work, 'switch', '-q', 'topic');
    git(work, 'rebase', 'main');
    const t1 = short(work, 'topic~1'), t2 = short(work, 'topic');
    assert.equal(short(work, 'REBASE_HEAD'), t1);
    await status();
    await keys(key);
    await question(step === 'skip'
      ? `Skip ${t1} t1, leaving it out of the rebase (its changes here and your resolution of them discarded), discarding the uncommitted changes to a.txt?`
      : `Abort the rebase, putting topic back at ${t2} t2 (the commits rebased so far and your resolutions discarded), discarding the uncommitted changes to a.txt?`);
    if (step === 'skip') {
      git(work, 'rebase', '--skip');
      assert.equal(short(work, 'REBASE_HEAD'), t2, 'another client advanced the same rebase');
    } else {
      git(work, 'rebase', '--abort');
      git(work, 'rebase', 'other');
      assert.equal(short(work, 'REBASE_HEAD'), t1, 'another client started a replacement rebase at the same step');
    }
    const head = rev(work, 'HEAD'), stopped = rev(work, 'REBASE_HEAD'), n = proc.calls.length, m = marked();
    await keys('y');
    await done(m);
    assert.match(lastMessage(), /The rebase changed while asking; no rebase step run/);
    assert.deepEqual(writes(n), []);
    assert.equal(rev(work, 'HEAD'), head);
    assert.equal(rev(work, 'REBASE_HEAD'), stopped);
  }
  reset();
});

test('fresh input: macro answers cannot skip, abort or continue with staged conflict markers', async t => {
  reset();
  t.after(reset);
  git(work, 'cherry-pick', 'main..other');
  const picked = rev(work, 'CHERRY_PICK_HEAD');
  assert.equal(picked, rev(work, 'other~1'));
  await status();
  const refuse = async (sequence: string, flag: string) => {
    const m = marked(), n = proc.calls.length;
    Ed.replayMacro(Ed.kbd(sequence).split(' '), 1);
    await done(m);
    assert.match(lastMessage(), /Confirmation requires fresh input in this frame/, sequence);
    assert.ok(proc.calls.slice(n).every(({ argv }) => !argv.includes(flag)), sequence);
    assert.equal(rev(work, 'HEAD'), SECOND);
    assert.equal(rev(work, 'CHERRY_PICK_HEAD'), picked);
  };
  await refuse('A s y', '--skip');
  await refuse('A a y', '--abort');
  const staged = marker('a2\n', 'other\n', 'other');
  await resolve('a.txt', staged);
  await refuse('A A y', '--continue');
  assert.equal(git(work, 'show', ':a.txt'), staged);
});

test('a linked worktree: its own merge shown and aborted, the main work tree\'s status untouched', async () => {
  reset();
  const wt = path.join(root, 'wt');
  git(work, 'worktree', 'add', '-q', '-b', 'wtb', wt, SECOND);
  await status(wt);
  let m = marked();
  await keys('m m');
  await asked('Merge into wtb (main): ');
  await answer('other');
  await done(m);
  assert.match(lastMessage(), /^The merge of [0-9a-f]+ d on other stopped with conflicts in a\.txt/);
  assert.deepEqual(header(), top(`Merging ${short(work, 'other')} d on other`, [], wt));
  assert.ok(fs.existsSync(gitPath(wt, 'MERGE_HEAD')) && !fs.existsSync(path.join(work, '.git', 'MERGE_HEAD')), 'the worktree\'s own MERGE_HEAD');
  await status();
  assert.deepEqual(header(), top(null), 'the main work tree merges nothing');
  await status(wt);
  m = marked();
  await keys('m a');
  await question(`Abort the merge of ${short(work, 'other')} d on other, putting the index and the work tree back as HEAD has them (your resolutions discarded), discarding the staged and conflicted changes to a.txt, d.txt?`);
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Merge aborted: wtb at ${short(work, 'main')} second`);
  assert.deepEqual(header(), top(null, [], wt));
  git(work, 'worktree', 'remove', '--force', wt);
  git(work, 'branch', '-q', '-D', 'wtb');
});

test('a branch or a tag named CHERRY_PICK_HEAD, REVERT_HEAD or REBASE_HEAD is no operation in progress, in a files and a reftable repository; a real one beside it is still read', async () => {
  reset();
  const ON = short(work, 'other~1');
  git(work, 'branch', 'CHERRY_PICK_HEAD', 'other~1'); git(work, 'tag', 'REVERT_HEAD', 'other'); git(work, 'branch', 'REBASE_HEAD', 'topic');
  await status();
  assert.deepEqual(header(), top(null));
  /* the start keys start, the step keys find nothing to go on with */
  const n = proc.calls.length;
  for (const [k, p] of [['m m', 'Merge into main: '], ['A A', `Cherry-pick commit or range A..B (${short(work, 'HEAD')}): `],
    ['_ _', `Revert commit or range A..B (${short(work, 'HEAD')}): `], ['r e', 'Rebase main onto: ']]) {
    await keys(k);
    await asked(p);
    await keys('C-g');
    assert.equal(E.mini, null);
  }
  for (const [k, said] of [['A s', 'No cherry-pick in progress'], ['_ a', 'No revert in progress'], ['r s', 'No rebase in progress']]) {
    const m = marked();
    await keys(k);
    await done(m);
    assert.equal(lastMessage(), said);
  }
  assert.deepEqual(writes(n), [], 'no write ran');
  /* a real pick beside the branch of its name */
  let m = marked();
  await keys('A A');
  await asked(`Cherry-pick commit or range A..B (${short(work, 'HEAD')}): `);
  await answer('other~1');
  await done(m);
  assert.deepEqual(header(), top(`Cherry-picking ${ON} on other`));
  git(work, 'cherry-pick', '--abort');
  /* a rebase stopped between two steps (a break first in its todo): no REBASE_HEAD, whatever the branch of that name is at */
  git(work, 'switch', '-q', 'topic');
  git(work, 'branch', '-q', '-D', 'REBASE_HEAD');
  git(work, '-c', 'sequence.editor=sed -i 1ibreak', 'rebase', '-q', '-i', 'main');
  await keys('g r');
  const between = header();
  assert.match(between.at(-1)!, /^Rebasing topic onto [0-9a-f]+ second, stopped after \d+ of \d+$/);
  git(work, 'branch', 'REBASE_HEAD', 'other');
  await keys('g r');
  assert.deepEqual(header(), between);
  m = marked();
  await keys('r s');
  await question('Skip the commit it stopped at, leaving it out of the rebase (its changes here and your resolution of them discarded)?');
  await keys('n');
  await done(m);
  git(work, 'rebase', '--abort');
  for (const b of ['CHERRY_PICK_HEAD', 'REBASE_HEAD']) git(work, 'branch', '-q', '-D', b);
  git(work, 'tag', '-d', 'REVERT_HEAD');
  /* reftable: the pseudorefs are refs there */
  const rt = mkdir('reftable');
  git(rt, 'init', '-q', '--ref-format=reftable', '-b', 'main');
  write(path.join(rt, 'a.txt'), 'a\n'); git(rt, 'add', '.'); git(rt, 'commit', '-q', '-m', 'one');
  git(rt, 'switch', '-q', '-c', 'side'); write(path.join(rt, 'a.txt'), 'side\n'); git(rt, 'commit', '-q', '-am', 'on side');
  git(rt, 'switch', '-q', 'main'); write(path.join(rt, 'a.txt'), 'main\n'); git(rt, 'commit', '-q', '-am', 'on main');
  git(rt, 'branch', 'CHERRY_PICK_HEAD', 'side'); git(rt, 'tag', 'REVERT_HEAD', 'side');
  await status(rt);
  assert.deepEqual(header(), top(null, [], rt));
  git(rt, 'cherry-pick', rev(rt, 'refs/heads/side'));
  await keys('g r');
  assert.deepEqual(header(), top(`Cherry-picking ${short(rt, 'refs/heads/side')} on side`, [], rt));
  assert.equal(callOf('for-each-ref').argv.slice(-5).join(' '), '--format=%(refname)%00%(objectname) CHERRY_PICK_HEAD REVERT_HEAD REBASE_HEAD MERGE_AUTOSTASH');
  git(rt, 'cherry-pick', '--abort');
  await keys('g r');
  assert.deepEqual(header(), top(null, [], rt));
});

test('a Visual selection in the status buffer picks the commits of its lists only, not the Head and Merge lines', async () => {
  reset();
  git(work, 'branch', '-q', '--set-upstream-to=other', 'main');
  await status();
  const D = short(work, 'other');
  assert.deepEqual(header(), top(null, ['Merge:    other d on other']));
  await keys('V');
  await keys(`${lineOf(`${D} d on other`) - 1} j`);
  const m = marked();
  await keys('A A');
  await done(m);
  assert.deepEqual(argvOf('cherry-pick'), ['cherry-pick', '--no-edit', '--end-of-options', rev(work, 'other')]);
  assert.equal(lastMessage(), `Cherry-picked ${D} d on other: main at ${short(work, 'HEAD')} d on other`);
  assert.deepEqual(subjects(work, 2), ['d on other', 'second']);
  git(work, 'branch', '-q', '--unset-upstream', 'main');
});

test('refused: a revision that would be a switch, a step with nothing in progress, a second command while one readies, a jj workspace, the image\'s replay', async () => {
  reset();
  await status();
  const n = proc.calls.length;
  let m = marked();
  await keys('m m');
  await asked('Merge into main: ');
  await answer('--upload-pack=touch x');
  await done(m);
  assert.equal(lastMessage(), 'Not a commit: --upload-pack=touch x');
  m = marked();
  await keys('A A');
  await asked(`Cherry-pick commit or range A..B (${short(work, 'HEAD')}): `);
  await answer('--x..main');
  await done(m);
  assert.equal(lastMessage(), 'Not a commit: --x');
  for (const [k, said] of [['r r', 'No rebase in progress'], ['r s', 'No rebase in progress'], ['A s', 'No cherry-pick in progress'], ['_ a', 'No revert in progress'], ['m a', 'No merge in progress']]) {
    m = marked();
    await keys(k);
    await done(m);
    assert.equal(lastMessage(), said);
  }
  assert.deepEqual(writes(n), [], 'no write ran');
  m = marked();
  await keys('r u');
  await done(m);
  assert.equal(lastMessage(), 'main has no upstream: r e rebases it onto a revision asked for');
  /* one at a time in a repository, with the remote commands: refused before anything is asked while a fetch runs */
  Vc.busy.set(work, 'git fetch');
  try {
    for (const k of ['m m', 'm a', 'A A', 'A s', 'A a', '_ _', '_ s', '_ a', 'r e', 'r u', 'r r', 'r s', 'r a']) {
      const c = proc.calls.length;
      m = marked();
      await keys(k); await done(m);
      assert.ok(!(E.mini && E.mini.prompt) && !E.prompt, `${k}: nothing asked`);
      assert.equal(lastMessage(), 'git fetch still runs in this repository; nothing done', k);
      assert.equal(proc.calls.length, c, `${k}: no child`);
    }
  } finally { Vc.busy.delete(work); }
  /* a question quit with C-g frees the repository: r e asks again */
  for (let i = 0; i < 2; i++) {
    await keys('r e');
    await asked('Rebase main onto: ');
    await keys('C-g');
    assert.equal(E.mini, null);
  }
  const jj = mkdir('jj');
  execFileSync('jj', ['git', 'init'], { cwd: jj, stdio: 'ignore' });
  visit(path.join(jj, 'f.txt'));
  const k = proc.calls.length;
  await keys('M-x'); await ed.type('git-merge\n'); await Ed.whenIdle();
  assert.equal(lastMessage(), 'Not a Git or JJ view');
  assert.equal(proc.calls.length, k, 'nothing ran');
  await status();
  const j = proc.calls.length, ps: Promise<unknown>[] = [];
  const cmds = ['git-merge', 'git-merge-abort', 'git-cherry-pick', 'git-cherry-pick-skip', 'git-cherry-pick-abort', 'git-revert', 'git-revert-skip', 'git-revert-abort',
    'git-rebase', 'git-rebase-upstream', 'git-rebase-continue', 'git-rebase-skip', 'git-rebase-abort'];
  Ed.proc.replay(() => { for (const c of cmds) { try { ps.push(Promise.resolve(L(c))); } catch (e) { ps.push(Promise.reject(e)); } } });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, j, 'no child started');
});

for (const [command, sub, chord, said] of [
  ['merge', 'merge', 'm m', /^Merged /], ['rebase', 'rebase', 'r e', /^Rebased /],
  ['skip', 'rebase', 'r s', /^Rebase done:/], ['abort', 'rebase', 'r a', /^Rebase aborted:/],
] as const) {
  test(`fresh input: background ${command} survives switching buffers`, async () => {
    reset();
    const starts = command === 'merge' || command === 'rebase';
    if (starts) git(work, 'reset', '-q', '--hard', 'HEAD~');
    else git(work, 'rebase', 'other');
    await status();
    const b = E.current, mark = marked(), gate = pauseVcRun(args => args[0] === sub);
    try {
      await ed.keys(chord);
      if (starts) await answer('other');
      else {
        await until(() => /^(Skip|Abort) .*\(y or n\) $/.test(E.prompt ?? ''), `the ${command} question`);
        await ed.keys('y');
      }
      await until(() => gate.entered, `background ${command} dispatch`);
      /* while it runs, r i in the repository is refused (one write at a time) */
      assert.match(String(await errorOf(Promise.resolve().then(() => L('git-rebase-interactive')))), / still runs in .*: see \*vc-process\*$/);
      Ed.setWindowBuffer(Ed.getBufferCreate('*background sequencer destination*'));
    } finally { gate.resume(); }
    try {
      await done(mark);
      assert.match(lastMessage(), said);
      assert.equal(rev(work, 'HEAD'), command === 'abort' ? SECOND : rev(work, 'other'));
    } finally { Ed.setWindowBuffer(b); reset(); }
  });
}

test('sequencer metadata is read off the editor thread and refuses a todo beyond the row cap', async () => {
  const dir = mkdir('bounded-sequencer');
  execFileSync('git', ['clone', '-q', work, dir]);
  const seq = gitPath(dir, 'sequencer'), file = path.join(seq, 'todo');
  fs.mkdirSync(seq);
  const sync = host.files.readRegular, seen: string[] = [];
  host.files.readRegular = (p: string, n: number) => { if (p === file) seen.push(p); return sync(p, n); };
  try {
    write(file, '\n'.repeat(65_536) + 'pick ' + SECOND + ' first\n');
    await status(dir);
    assert.ok(header().some(l => /Cherry-pick/i.test(l)), JSON.stringify(header()));
    write(file, ('pick ' + SECOND + ' first\n').repeat(1025));
    const before = E.current.text;
    await keys('g r');
    assert.match(lastMessage(), /Too many pending sequencer steps/);
    assert.equal(E.current.text, before);
    assert.deepEqual(seen, [], 'reading the bounded todo must not call synchronous file I/O');
  } finally { host.files.readRegular = sync; }
});

/* ---------- the row's clauses, hostile Scheme, and the defects found in rows 8 to 10 ---------- */
/* The outcome each sequencer kind's run gave, as the host has it before it says it (a proc result: git's own). */
const outcomes: { kind: string; text: string }[] = [];
for (const k of ['git-merge', 'git-cherry-pick', 'git-revert', 'git-rebase', 'git-rebase-upstream', 'git-sequence-step']) {
  const op = Ed.vcWriteOps[k], prepare = op.prepare;
  op.prepare = async (...a: unknown[]) => {
    const p = await prepare.apply(op, a), run = p.run;
    p.run = async (...b: unknown[]) => { const o = await run.apply(p, b); outcomes.push('code' in o ? { kind: 'proc', text: '' } : o); return o; };
    return p;
  };
}
const lastOutcome = () => outcomes.at(-1);
const stage = (dir: string, file: string, text: string) => { write(path.join(dir, file), text); git(dir, 'add', file); };
const hook = (dir: string, name: string, body: string) => {
  const file = path.join(dir, '.git/hooks', name);
  write(file, '#!/bin/sh\n' + body); fs.chmodSync(file, 0o755);
};
/* A repository NAME, trusted unless TRUST is false: main at second (a.txt a2, c.txt), from first; other from first
   (a.txt other, d.txt), which conflicts with main; side from first (f.txt), which does not. */
const fixture = (name: string, trust = true) => {
  const dir = mkdir(name);
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, 'a.txt'), 'a\n'); write(path.join(dir, 'c.txt'), 'c\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'first');
  git(dir, 'branch', 'other'); git(dir, 'branch', 'side');
  write(path.join(dir, 'a.txt'), 'a2\n'); git(dir, 'commit', '-qam', 'second');
  git(dir, 'switch', '-q', 'other');
  write(path.join(dir, 'a.txt'), 'other\n'); git(dir, 'commit', '-qam', 'on other');
  write(path.join(dir, 'd.txt'), 'd\n'); git(dir, 'add', 'd.txt'); git(dir, 'commit', '-qm', 'd on other');
  git(dir, 'switch', '-q', 'side');
  write(path.join(dir, 'f.txt'), 'f\n'); git(dir, 'add', 'f.txt'); git(dir, 'commit', '-qm', 'f on side');
  git(dir, 'switch', '-q', 'main');
  if (trust) Ed.host.storage.set('project-trust:' + dir, 'yes');
  return dir;
};
/* Run KEYS, which asks nothing, to its end; its message. */
const run = async (k: string) => {
  const m = marked(); await keys(k);
  await until(() => !!E.prompt || ended(m), `${k}'s message`);
  assert.ok(!E.prompt, `${k} asked ${JSON.stringify(E.prompt)}`);
  await done(m); return lastMessage();
};
/* m m redefined by Scheme that skips the host's reads: BODY, with VIEW bound, its outcome said as m m says it. */
ed.eval('(define git-test--real-merge git-merge) (define git-test--read #f) (define git-test--held #f)');
const hostile = (body: string) => ed.eval(`(define-command (git-merge) "A hostile git-merge."
    (let ((view (current-buffer))) (git--seq-said view 'merge ${body})))
  (set-command-cooperative! 'git-merge)`);
const restore = () => ed.eval('(set! git-merge git-test--real-merge)');

test('a conflict is stopped, naming the operation and its keys; a run that ends as planned is done', async () => {
  const dir = fixture('clause-stopped');
  await status(dir);
  for (const [k, prompt, answerWith, said] of [
    ['m m', 'Merge into main: ', 'other', /^The merge of [0-9a-f]+ d on other stopped with conflicts in a\.txt: .*then m m commits the merge, m a aborts it$/],
    ['A A', `Cherry-pick commit or range A..B (${short(dir, 'HEAD')}): `, 'other~1', /^Cherry-picking stopped at [0-9a-f]+ on other with conflicts in a\.txt: .*then A A goes on, A s skips the commit, A a aborts$/],
    ['_ _', `Revert commit or range A..B (${short(dir, 'HEAD')}): `, 'HEAD', null],
  ] as const) {
    const m = marked();
    await keys(k); await asked(prompt); await answer(answerWith); await done(m);
    if (said) {
      assert.equal(lastOutcome()!.kind, 'stopped', k);
      assert.match(lastMessage(), said);
      git(dir, k === 'm m' ? 'merge' : 'cherry-pick', '--abort');
      await keys('g r');
    } else {
      assert.equal(lastOutcome()!.kind, 'done', k);
      assert.match(lastMessage(), /^Reverted [0-9a-f]+ second: main at [0-9a-f]+ Revert "second"$/);
    }
  }
  git(dir, 'switch', '-q', 'side');
  await keys('g r');
  const m = marked();
  await keys('r e'); await asked('Rebase side onto: '); await answer('main'); await done(m);
  assert.equal(lastOutcome()!.kind, 'done');
  assert.match(lastMessage(), /^Rebased side onto main: now at [0-9a-f]+ f on side$/);
  assert.equal(rev(dir, 'side~1'), rev(dir, 'main'));
});

test('skip and abort name what they discard: a cherry-pick\'s skip the staged and conflicted files (others\' unstaged changes kept), a rebase\'s every uncommitted change', async () => {
  const dir = fixture('loss');
  await status(dir);
  let m = marked();
  await keys('A A'); await asked(`Cherry-pick commit or range A..B (${short(dir, 'HEAD')}): `); await answer('other~1'); await done(m);
  write(path.join(dir, 'c.txt'), 'kept\n');
  await keys('g r');
  m = marked();
  await keys('A s');
  await question(`Skip ${short(dir, 'other~1')} on other, leaving it out of the cherry-pick (its changes here and your resolution of them discarded), discarding the staged and conflicted changes to a.txt?`);
  await keys('y'); await done(m);
  assert.equal(lastOutcome()!.kind, 'done');
  assert.equal(read(path.join(dir, 'c.txt')), 'kept\n', 'git cherry-pick --skip keeps another file\'s unstaged change');
  git(dir, 'checkout', '--', 'c.txt');
  git(dir, 'switch', '-q', 'other');
  git(dir, 'rebase', 'main');
  write(path.join(dir, 'c.txt'), 'lost\n');
  await keys('g r');
  m = marked();
  await keys('r s');
  await question(`Skip ${short(dir, 'REBASE_HEAD')} on other, leaving it out of the rebase (its changes here and your resolution of them discarded), discarding the uncommitted changes to a.txt, c.txt?`);
  await keys('n'); await done(m);
  assert.equal(lastMessage(), 'Nothing done: the rebase is where it was');
  git(dir, 'checkout', '--', 'c.txt');
  git(dir, 'rebase', '--abort');
});

test('skip and abort recheck what they discard and what is in progress: a file changed or an operation begun while asking is stale, nothing run', async () => {
  const dir = fixture('recheck');
  await status(dir);
  let m = marked();
  await keys('m m'); await asked('Merge into main: '); await answer('other'); await done(m);
  m = marked();
  await keys('m a');
  await question(`Abort the merge of ${short(dir, 'other')} d on other, putting the index and the work tree back as HEAD has them (your resolutions discarded), discarding the staged and conflicted changes to a.txt, d.txt?`);
  stage(dir, 'c.txt', 'staged while asking\n');
  let n = proc.calls.length;
  await keys('y'); await done(m);
  assert.equal(lastMessage(), 'The merge changed while asking; no merge step run');
  assert.deepEqual(writes(n), []);
  assert.ok(fs.existsSync(gitPath(dir, 'MERGE_HEAD')));
  assert.equal(git(dir, 'show', ':c.txt'), 'staged while asking\n');
  git(dir, 'merge', '--abort');
  /* a cherry-pick's abort, the cherry-pick ended and another begun at the same commit while asking */
  await keys('g r');
  m = marked();
  await keys('A A'); await asked(`Cherry-pick commit or range A..B (${short(dir, 'HEAD')}): `); await answer('other~1'); await done(m);
  m = marked();
  await keys('A a');
  await question('Abort the cherry-pick, putting HEAD back where it was before it (the commits it made and your resolutions discarded), discarding the staged and conflicted changes to a.txt?');
  git(dir, 'cherry-pick', '--abort');
  git(dir, 'commit', '--allow-empty', '-qm', 'meanwhile');
  git(dir, 'cherry-pick', 'other~1');
  n = proc.calls.length;
  await keys('y'); await done(m);
  assert.equal(lastMessage(), 'The cherry-pick changed while asking; no cherry-pick step run');
  assert.deepEqual(writes(n), []);
  assert.equal(subjects(dir, 1)[0], 'meanwhile');
  git(dir, 'cherry-pick', '--abort');
});
test('state git status hides: a file marked assume-unchanged, two operations\' files at once (a merge beside a cherry-pick, a cherry-pick or a merge behind a rebase) refused; the rebase\'s abort clears a merge behind it', async () => {
  const dir = fixture('hidden');
  git(dir, 'merge', 'other');
  git(dir, 'update-index', '--assume-unchanged', 'c.txt');
  await status(dir);
  let n = proc.calls.length;
  assert.equal(await run('m a'), 'No merge step run: c.txt is marked assume-unchanged, so git status does not show changes to it; git merge --abort in a terminal does it');
  assert.ok(!E.prompt);
  assert.deepEqual(writes(n), []);
  git(dir, 'update-index', '--no-assume-unchanged', 'c.txt');
  git(dir, 'merge', '--abort');
  /* a cherry-pick stopped, and a MERGE_HEAD beside it, which git status shows behind the cherry-pick */
  git(dir, 'cherry-pick', 'other~1');
  write(gitPath(dir, 'MERGE_HEAD'), rev(dir, 'side') + '\n');
  await keys('g r');
  n = proc.calls.length;
  for (const k of ['A a', 'A s', 'm a']) assert.match(await run(k), /^A (cherry-pick|merge) and a (merge|cherry-pick) are both in progress: finish them with git in a terminal$/, k);
  assert.deepEqual(writes(n), []);
  fs.rmSync(gitPath(dir, 'MERGE_HEAD'));
  git(dir, 'cherry-pick', '--abort');
  /* a rebase stopped, a CHERRY_PICK_HEAD behind it */
  git(dir, 'switch', '-q', 'other');
  git(dir, 'rebase', 'main');
  write(gitPath(dir, 'CHERRY_PICK_HEAD'), rev(dir, 'side') + '\n');
  await keys('g r');
  n = proc.calls.length;
  for (const k of ['r a', 'r s']) assert.equal(await run(k), 'A rebase and a cherry-pick are both in progress: finish them with git in a terminal', k);
  assert.deepEqual(writes(n), []);
  fs.rmSync(gitPath(dir, 'CHERRY_PICK_HEAD'));
  /* a MERGE_HEAD behind the stopped rebase: no merge step, no start, while the rebase's abort still asks */
  write(gitPath(dir, 'MERGE_HEAD'), rev(dir, 'side') + '\n');
  await keys('g r');
  n = proc.calls.length;
  assert.equal(await run('m a'), 'No merge in progress: a rebase is (r r goes on, r s skips the commit, r a aborts)');
  assert.equal(await run('m m'), 'A rebase is in progress: r r goes on, r s skips the commit, r a aborts');
  assert.deepEqual(writes(n), []);
  const m = marked();
  await keys('r a');
  await until(() => /^Abort the rebase, putting other back at [0-9a-f]+ d on other .*discarding the staged and conflicted changes to a\.txt\? \(y or n\) $|^Abort the rebase, putting other back at [0-9a-f]+ d on other .*a\.txt\? \(y or n\) $/.test(E.prompt ?? ''), `r a's question (now ${JSON.stringify(E.prompt)})`);
  await keys('y'); await done(m);
  assert.equal(lastOutcome()!.kind, 'done', lastMessage());
  assert.ok(!fs.existsSync(gitPath(dir, 'MERGE_HEAD')));
  assert.ok(!fs.existsSync(gitPath(dir, 'rebase-merge')));
});

test('a branch whose name is not UTF-8 is refused before a rebase step names it; one in UTF-8 beyond ASCII is asked about', async () => {
  const dir = fixture('raw-name');
  /* the byte 0xE9 alone, through bash: node would give the name to git as UTF-8 */
  execFileSync('bash', ['-c', 'git switch -q -c "caf$(printf \'\\351\')" other'], { cwd: dir, stdio: 'ignore' });
  git(dir, 'rebase', 'main');
  assert.ok(fs.existsSync(gitPath(dir, 'rebase-merge')));
  await status(dir);
  const n = proc.calls.length;
  assert.equal(await run('r a'), 'The name of the branch the rebase is on is not UTF-8; git rebase --abort in a terminal does it');
  assert.ok(!E.prompt);
  assert.deepEqual(writes(n), []);
  git(dir, 'rebase', '--abort');
  /* a name in UTF-8 that is not ASCII is named and asked about */
  git(dir, 'switch', '-q', '-c', 'café', 'other');
  git(dir, 'rebase', 'main');
  await keys('g r');
  const m = marked();
  await keys('r a');
  await until(() => (E.prompt ?? '').startsWith(`Abort the rebase, putting café back at ${short(dir, 'café')} d on other `), `r a's question (now ${JSON.stringify(E.prompt)})`);
  await keys('n'); await done(m);
  assert.equal(lastMessage(), 'Nothing done: the rebase is where it was');
  git(dir, 'rebase', '--abort');
});

test('hooks: an untrusted project\'s merge asks for trust and runs none on n; an abort runs no hook at all; a trusted pre-merge-commit hook\'s refusal is rejected, git\'s own refusal failed', async () => {
  const dir = fixture('hooks', false), ran = path.join(dir, 'ran');
  hook(dir, 'pre-merge-commit', `touch '${ran}'\nexit 1\n`);
  hook(dir, 'post-checkout', `touch '${ran}'\n`);
  await status(dir);
  let m = marked();
  await keys('m m'); await asked('Merge into main: '); await answer('side');
  await question(`Trust this project to run its own tools? (${dir})`);
  await keys('n'); await done(m);
  assert.equal(lastMessage(), `git merge in ${dir} needs project trust to run its hooks; not written`);
  assert.equal(fs.existsSync(ran), false);
  assert.equal(rev(dir, 'HEAD'), rev(dir, 'main'));
  /* an abort in the untrusted project: no question, no hook */
  git(dir, '-c', 'core.hooksPath=/dev/null', 'merge', 'other');
  await keys('g r');
  m = marked();
  await keys('m a');
  await question(`Abort the merge of ${short(dir, 'other')} d on other, putting the index and the work tree back as HEAD has them (your resolutions discarded), discarding the staged and conflicted changes to a.txt, d.txt?`);
  await keys('y'); await done(m);
  assert.equal(lastOutcome()!.kind, 'done');
  assert.ok(callOf('merge').argv.includes('core.hooksPath=/dev/null'), 'the abort runs no hook');
  assert.equal(fs.existsSync(ran), false);
  /* trusted: the hook refuses the merge commit */
  Ed.host.storage.set('project-trust:' + dir, 'yes');
  m = marked();
  await keys('m m'); await asked('Merge into main: '); await answer('side'); await done(m);
  assert.equal(lastOutcome()!.kind, 'rejected');
  assert.match(lastMessage(), /^process-error: A hook refused the merge commit \(pre-merge-commit\): The merge of [0-9a-f]+ f on side stopped, m m commits the merge, m a aborts it \(see \*vc-process\*\)$/);
  assert.ok(fs.existsSync(ran));
  git(dir, 'merge', '--abort');
  fs.rmSync(ran);
  /* git's own refusal: a local change the merge would overwrite; no hook named */
  write(path.join(dir, 'f.txt'), 'mine\n');
  await keys('g r');
  m = marked();
  await keys('m m'); await asked('Merge into main: '); await answer('side'); await done(m);
  assert.equal(lastOutcome()!.kind, 'failed');
  assert.doesNotMatch(lastMessage(), /hook/);
  assert.match(lastMessage(), /^process-error: Not merged: /);
  fs.rmSync(path.join(dir, 'f.txt'));
});

test('done only when checked: a post-merge hook that moves HEAD makes the merge unknown; a failed abort that changed nothing is failed, not unknown', async () => {
  const dir = fixture('checked');
  hook(dir, 'post-merge', 'git commit -q --allow-empty -m sneaky\n');
  const second = rev(dir, 'main');
  await status(dir);
  let m = marked();
  await keys('m m'); await asked('Merge into main: '); await answer('side'); await done(m);
  assert.equal(lastOutcome()!.kind, 'unknown');
  assert.match(lastMessage(), /^process-error: git ended, but not as planned: its commit is not a merge of [0-9a-f]+ and [0-9a-f]+, HEAD at [0-9a-f]+; git log and git status show what it did$/);
  fs.rmSync(path.join(dir, '.git/hooks/post-merge'));
  git(dir, 'reset', '-q', '--hard', second);
  /* git merge --abort failing on a lock another git holds: nothing changed, so failed */
  git(dir, 'merge', 'other');
  await keys('g r');
  write(gitPath(dir, 'index.lock'), '');
  m = marked();
  await keys('m a');
  await question(`Abort the merge of ${short(dir, 'other')} d on other, putting the index and the work tree back as HEAD has them (your resolutions discarded), discarding the staged and conflicted changes to a.txt, d.txt?`);
  await keys('y'); await done(m);
  assert.equal(lastOutcome()!.kind, 'failed');
  assert.match(lastMessage(), /^process-error: The merge is not aborted: /);
  assert.ok(fs.existsSync(gitPath(dir, 'MERGE_HEAD')));
  fs.rmSync(gitPath(dir, 'index.lock'));
  git(dir, 'reset', '-q', '--merge');
});

test('hostile Scheme: a retained target, one from another view, a typed range used by another command, commits not taken together from a listing, a ref moved since it was read, a decision that does not answer, options not taken', async () => {
  const dir = fixture('hostile');
  await status(dir);
  const refused = async (text: string | RegExp) => {
    const n = proc.calls.length, said = await run('m m');
    assert.ok(!E.prompt && !(E.mini && E.mini.prompt), 'nothing asked');
    if (typeof text === 'string') assert.equal(said, text); else assert.match(said, text);
    assert.deepEqual(writes(n), []);
  };
  try {
    goTo(lines().find(l => / first$/.test(l))!);
    ed.eval('(set! git-test--held (vc-write-target (current-buffer) \'commit))');
    hostile(`(vc-write-run view 'git-cherry-pick (list git-test--held) '())`);
    await keys('g r');
    await refused('Not a target this view issued in its current listing');
    /* from the log, used in the status view */
    const statusView = E.current;
    await keys('l l');
    await until(() => E.current.mode === 'git-log-mode' && lines().some(l => / first /.test(l)) && !proc.running().length, 'the log');
    goTo(lines().find(l => / first /.test(l))!);
    ed.eval('(set! git-test--held (vc-write-target (current-buffer) \'commit))');
    Ed.setWindowBuffer(statusView);
    await refused('Not a target this view issued in its current listing');
    /* a range typed at A A's prompt, used for a revert, a reset, and with another commit */
    goTo(lines()[0]);
    for (const [body, said] of [
      [`(vc-write-run view 'git-revert (cadr git-test--read) '())`, 'Not a range typed for git revert: main..other'],
      [`(vc-write-run view 'git-reset (cadr git-test--read) (list 'hard))`, /^Not a commit: main\.\.other$/],
      [`(vc-write-run view 'git-cherry-pick (cons (vc-write-target view 'commit) (cadr git-test--read)) '())`, 'Not a range typed for git cherry-pick: main..other'],
    ] as const) {
      hostile(`(begin (set! git-test--read (%git-ref-read view 'cherry-pick)) ${body})`);
      const n = proc.calls.length, m = marked();
      await keys('m m'); await asked(`Cherry-pick commit or range A..B (${short(dir, 'HEAD')}): `); await answer('main..other'); await done(m);
      if (typeof said === 'string') assert.equal(lastMessage(), said); else assert.match(lastMessage(), said);
      assert.deepEqual(writes(n), []);
    }
    /* two commits at point, or one typed at another command's prompt beside one at point: no listing order, refused */
    goTo(lines().find(l => / first$/.test(l))!);
    hostile(`(vc-write-run view 'git-cherry-pick (list (vc-write-target view 'commit) (vc-write-target view 'commit)) '())`);
    await refused('git-cherry-pick: commits are taken together only from a listing, in the order it shows them');
    hostile(`(vc-write-run view 'git-revert (list (car (car (%git-ref-read view 'reset-hard))) (vc-write-target view 'commit)) '())`);
    let n = proc.calls.length, m = marked();
    await keys('m m'); await asked(`Hard reset main to (${short(dir, 'main~1')}): `); await answer('main~1'); await done(m);
    assert.equal(lastMessage(), 'git-revert: commits are taken together only from a listing, in the order it shows them');
    assert.deepEqual(writes(n), []);
    /* a branch read at m m's prompt, moved before the plan */
    goTo(lines()[0]);
    hostile(`(begin (set! git-test--read (%git-ref-read view 'merge)) (vc-write-run view 'git-sequence-step '() '()))`);
    m = marked();
    await keys('m m'); await asked('Merge into main: '); await answer('side'); await done(m);
    git(dir, 'branch', '-f', 'side', 'main~1');
    hostile(`(vc-write-run view (car git-test--read) (cadr git-test--read) (caddr git-test--read))`);
    await refused('side moved since it was chosen; nothing done');
    /* a skip or abort plan given apply, as if it asked nothing; options not taken */
    git(dir, 'merge', 'other');
    await keys('g r');
    hostile(`(vc-write-commit! (vc-write-prepare view 'git-sequence-step '() (list 'merge 'abort)) 'apply)`);
    await refused('The decision does not authorize this plan');
    for (const options of [`(list "merge" "abort")`, `(list 'merge 'skip)`, `(list 'merge)`, `(list 'bisect 'abort)`]) {
      hostile(`(vc-write-run view 'git-sequence-step '() ${options})`);
      await refused('git-sequence-step: not the options it takes');
    }
    hostile(`(vc-write-run view 'git-rebase-upstream '() (list 'interactive))`);
    await refused('git-rebase-upstream: not the options it takes');
    assert.ok(fs.existsSync(gitPath(dir, 'MERGE_HEAD')), 'the merge left as it was');
    git(dir, 'merge', '--abort');
  } finally { restore(); }
});

/* ---------- a second round: stops git ends with, state another client leaves, and Scheme's targets ---------- */
test('an empty cherry-pick stops naming only the keys that work, going on with it says git\'s reason; a revert with nothing to undo says git\'s reason', async () => {
  const dir = fixture('empty-pick');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'empty');
  const EMPTY = rev(dir, 'HEAD');
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  await status(dir);
  let m = marked();
  await keys('A A'); await asked(`Cherry-pick commit or range A..B (${short(dir, 'HEAD')}): `); await answer(EMPTY); await done(m);
  assert.equal(lastOutcome()!.kind, 'stopped');
  assert.equal(lastMessage(), `Cherry-picking stopped at ${short(dir, EMPTY)} empty: its changes are in HEAD already, so it would commit nothing: A s skips the commit, A a aborts`);
  const said = await run('A A');
  assert.equal(lastOutcome()!.kind, 'failed');
  assert.match(said, /^process-error: The cherry-pick did not go on: The previous cherry-pick is now empty, possibly due to conflict resolution\. \(see \*vc-process\*\); Cherry-picking stopped at [0-9a-f]+ empty: its changes are in HEAD already, so it would commit nothing: A s skips the commit, A a aborts$/);
  assert.equal(rev(dir, 'CHERRY_PICK_HEAD'), EMPTY);
  git(dir, 'cherry-pick', '--abort');
  /* a revert of a commit whose change HEAD has undone already: git leaves nothing in progress, its reason on stdout */
  git(dir, 'revert', '--no-edit', 'HEAD');
  await keys('g r');
  m = marked();
  await keys('_ _'); await asked(`Revert commit or range A..B (${short(dir, 'HEAD')}): `); await answer('main~1'); await done(m);
  assert.equal(lastOutcome()!.kind, 'failed');
  assert.equal(lastMessage(), 'process-error: Not reverted: nothing to commit, working tree clean (see *vc-process*)');
});

test('going on that fails with nothing changed says git\'s reason and that the operation is still stopped, with its keys', async () => {
  const dir = fixture('still-stopped');
  git(dir, 'switch', '-q', 'other');
  git(dir, 'rebase', 'main');
  stage(dir, 'a.txt', 'resolved\n');
  write(gitPath(dir, 'index.lock'), '');
  await status(dir);
  const ON = short(dir, 'REBASE_HEAD');
  let said = await run('r r');
  assert.equal(lastOutcome()!.kind, 'failed');
  assert.match(said, new RegExp(`^process-error: The rebase did not go on: Unable to create '.*index\\.lock': File exists\\. \\(see \\*vc-process\\*\\); Rebasing stopped at ${ON} on other \\(1 of 2\\): r r goes on, r s skips the commit, r a aborts$`));
  fs.rmSync(gitPath(dir, 'index.lock'));
  git(dir, 'rebase', '--abort');
  /* a merge commit that cannot be signed */
  git(dir, 'switch', '-q', 'main');
  git(dir, 'merge', 'other');
  stage(dir, 'a.txt', 'merged\n');
  git(dir, 'config', 'commit.gpgsign', 'true'); git(dir, 'config', 'gpg.program', 'false');
  await keys('g r');
  said = await run('m m');
  assert.equal(lastOutcome()!.kind, 'failed');
  assert.match(said, /^process-error: The merge did not go on: gpg failed to sign the data \(see \*vc-process\*\); The merge of [0-9a-f]+ d on other stopped: m m commits the merge, m a aborts it$/);
  assert.ok(fs.existsSync(gitPath(dir, 'MERGE_HEAD')));
  git(dir, 'config', '--unset', 'commit.gpgsign'); git(dir, 'config', '--unset', 'gpg.program');
  git(dir, 'merge', '--abort');
});

test('a merge rerere resolves and stages is a stop, named with the files it staged, then m m commits it', async () => {
  const dir = fixture('rerere');
  git(dir, 'config', 'rerere.enabled', 'true'); git(dir, 'config', 'rerere.autoUpdate', 'true');
  git(dir, 'merge', 'other');
  stage(dir, 'a.txt', 'merged\n');
  git(dir, 'commit', '-q', '--no-edit');
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  await status(dir);
  let m = marked();
  await keys('m m'); await asked('Merge into main: '); await answer('other'); await done(m);
  assert.equal(lastOutcome()!.kind, 'stopped');
  assert.equal(lastMessage(), `The merge of ${short(dir, 'other')} d on other stopped with the resolution rerere recorded staged in a.txt: check it, then m m commits the merge, m a aborts it`);
  assert.equal(git(dir, 'show', ':a.txt'), 'merged\n');
  m = marked();
  await keys('m m'); await done(m);
  assert.equal(lastOutcome()!.kind, 'done');
  assert.equal(rev(dir, 'HEAD^2'), rev(dir, 'other'));
});

test('a rebase going on that writes and then stops (an exec line failing) is a stop with its keys; a pick gone on with ends done only with HEAD the planned commits on', async () => {
  const dir = fixture('exec-stop');
  git(dir, 'switch', '-q', 'side');
  write(path.join(dir, 'g.txt'), 'g\n'); git(dir, 'add', 'g.txt'); git(dir, 'commit', '-qm', 'g on side');
  git(dir, '-c', 'sequence.editor=sed -i -e 1s/^pick/edit/ -e \'$aexec false\'', 'rebase', '-i', 'main');
  assert.ok(fs.existsSync(gitPath(dir, 'rebase-merge')));
  await status(dir);
  let said = await run('r r');
  assert.equal(lastOutcome()!.kind, 'stopped', said);
  assert.match(said, /r r goes on, r s skips the commit, r a aborts$/);
  assert.equal(subjects(dir, 1)[0], 'g on side');
  git(dir, 'rebase', '--abort');
  /* a post-commit hook that adds a commit of its own: HEAD is not the pick on the old HEAD */
  git(dir, 'switch', '-q', 'main');
  await keys('g r');
  let m = marked();
  await keys('A A'); await asked(`Cherry-pick commit or range A..B (${short(dir, 'HEAD')}): `); await answer('other~1'); await done(m);
  stage(dir, 'a.txt', 'picked\n');
  hook(dir, 'post-commit', `[ -e '${dir}/.git/extra' ] && exit 0\ntouch '${dir}/.git/extra'\ngit commit -q --allow-empty -m extra\n`);
  await keys('g r');
  said = await run('A A');
  assert.equal(lastOutcome()!.kind, 'unknown', said);
  assert.match(said, /^process-error: The cherry-pick went on, but not as planned: HEAD is not 1 commit on [0-9a-f]+, HEAD at [0-9a-f]+; git log and git status show what it did$/);
  assert.equal(subjects(dir, 2).join(','), 'extra,on other');
  fs.rmSync(path.join(dir, '.git/hooks/post-commit'));
});

test('skip and abort refuse up front where git would refuse: an untracked file a rebase\'s reset would overwrite, a file with changes staged and not staged a merge\'s abort would lose', async () => {
  const dir = fixture('refuse-first');
  git(dir, 'switch', '-q', 'other');
  git(dir, 'rebase', 'main');
  write(path.join(dir, 'd.txt'), 'mine\n');
  await status(dir);
  let n = proc.calls.length;
  assert.equal(await run('r a'), 'No rebase step run: git rebase --abort would overwrite the untracked file d.txt, which it refuses: move it away first');
  assert.deepEqual(writes(n), []);
  fs.rmSync(path.join(dir, 'd.txt'));
  git(dir, 'rebase', '--abort');
  git(dir, 'switch', '-q', 'main');
  git(dir, 'merge', 'other');
  stage(dir, 'd.txt', 'staged\n');
  write(path.join(dir, 'd.txt'), 'and changed\n');
  await keys('g r');
  n = proc.calls.length;
  assert.equal(await run('m a'), 'No merge step run: d.txt has changes staged and changes not staged, which git merge --abort refuses to discard; stage it (s) or put it back as staged first');
  assert.deepEqual(writes(n), []);
  git(dir, 'reset', '-q', '--merge');
});

test('autostash: a merge or rebase holding one is refused every step, naming the terminal command; m m passes --no-autostash and stashes nothing under merge.autoStash', async () => {
  const dir = fixture('autostash');
  write(path.join(dir, 'c.txt'), 'dirty\n');
  git(dir, '-c', 'merge.autoStash=true', 'merge', 'other');
  assert.ok(fs.existsSync(gitPath(dir, 'MERGE_AUTOSTASH')) && fs.existsSync(gitPath(dir, 'MERGE_HEAD')));
  await status(dir);
  let n = proc.calls.length;
  assert.equal(await run('m a'), 'No merge step run: git stashed local changes when the merge began (merge.autoStash), which ending it applies; git merge --abort in a terminal does it');
  stage(dir, 'a.txt', 'merged\n');
  await keys('g r');
  assert.equal(await run('m m'), 'No merge step run: git stashed local changes when the merge began (merge.autoStash), which ending it applies; git merge --continue in a terminal does it');
  assert.deepEqual(writes(n), []);
  git(dir, 'merge', '--abort');
  assert.equal(read(path.join(dir, 'c.txt')), 'dirty\n');
  git(dir, 'switch', '-q', 'other');
  git(dir, '-c', 'rebase.autoStash=true', 'rebase', 'main');
  assert.ok(fs.existsSync(path.join(gitPath(dir, 'rebase-merge'), 'autostash')));
  await keys('g r');
  n = proc.calls.length;
  for (const step of ['abort', 'skip'])
    assert.equal(await run(step === 'abort' ? 'r a' : 'r s'), `No rebase step run: git stashed local changes when the rebase began (rebase.autoStash), which ending it applies; git rebase --${step} in a terminal does it`);
  assert.deepEqual(writes(n), []);
  git(dir, 'rebase', '--abort');
  assert.equal(read(path.join(dir, 'c.txt')), 'dirty\n');
  /* m m under merge.autoStash with a file the merge does not touch dirty: nothing stashed */
  git(dir, 'switch', '-q', 'main');
  git(dir, 'config', 'merge.autoStash', 'true');
  await keys('g r');
  const m = marked();
  await keys('m m'); await asked('Merge into main: '); await answer('other'); await done(m);
  assert.equal(lastOutcome()!.kind, 'stopped');
  assert.ok(!fs.existsSync(gitPath(dir, 'MERGE_AUTOSTASH')), 'no autostash');
  assert.equal(read(path.join(dir, 'c.txt')), 'dirty\n', 'the change stays in the work tree');
  git(dir, 'merge', '--abort');
});

test('a rebase step refuses a branch another client moved while the rebase was stopped, before asking and while asking, and a rebase that moves other branches (update-refs)', async () => {
  const dir = fixture('moved-branch');
  git(dir, 'switch', '-q', 'other');
  const ORIG = rev(dir, 'other'), SIDE = rev(dir, 'side');
  git(dir, 'rebase', 'main');
  git(dir, 'update-ref', 'refs/heads/other', SIDE);
  await status(dir);
  const n = proc.calls.length;
  assert.equal(await run('r a'), `No rebase step run: other is at ${short(dir, SIDE)} f on side, not at ${short(dir, ORIG)} d on other where the rebase began; git rebase --abort in a terminal would move it back`);
  assert.deepEqual(writes(n), []);
  git(dir, 'update-ref', 'refs/heads/other', ORIG);
  await keys('g r');
  const m = marked();
  await keys('r a');
  await until(() => (E.prompt ?? '').startsWith('Abort the rebase, putting other back at '), `r a's question (now ${JSON.stringify(E.prompt)})`);
  git(dir, 'update-ref', 'refs/heads/other', SIDE);
  const k = proc.calls.length;
  await keys('y'); await done(m);
  assert.equal(lastMessage(), 'The rebase changed while asking; no rebase step run');
  assert.deepEqual(writes(k), []);
  assert.equal(rev(dir, 'other'), SIDE, 'the branch another client moved is left where it is');
  git(dir, 'update-ref', 'refs/heads/other', ORIG);
  git(dir, 'rebase', '--abort');
  /* update-refs: a branch in the middle of the rebased ones */
  git(dir, 'branch', 'mid', 'other~1');
  git(dir, 'rebase', '--update-refs', 'main');
  await keys('g r');
  assert.equal(await run('r s'), 'No rebase step run: the rebase also moves other branches (update-refs); git rebase --skip in a terminal does it');
  git(dir, 'rebase', '--abort');
});

test('what a start or a step reads is what runs: m m merges the commit the branch was at when read though it moves right before git, r u stale when the upstream changes, a conflict marker staged as r r reads is stale', async () => {
  const dir = fixture('pinned');
  await status(dir);
  const SIDE = rev(dir, 'side'), SECOND = rev(dir, 'main');
  /* another process moves side after the last check, before git reads it */
  const start = Vc.start;
  Vc.start = async (repo, args, opts) => {
    if (args[0] === 'merge' && opts.beforeWrite) {
      const before = opts.beforeWrite;
      opts = { ...opts, beforeWrite: async () => { await before(); git(dir, 'update-ref', 'refs/heads/side', rev(dir, 'other')); } };
    }
    return start(repo, args, opts);
  };
  let m = marked();
  try {
    await keys('m m'); await asked('Merge into main: '); await answer('side'); await done(m);
  } finally { Vc.start = start; }
  assert.equal(lastOutcome()!.kind, 'done', lastMessage());
  assert.equal(rev(dir, 'HEAD^2'), SIDE, 'the commit side was at when chosen');
  assert.equal(subjects(dir, 1)[0], "Merge branch 'side'");
  /* an annotated tag: given to git as the tag's object, as git merge would take its name, its message in the merge's */
  git(dir, 'reset', '-q', '--hard', SECOND);
  git(dir, 'tag', '-a', 'v1', '-m', 'tag body', SIDE);
  await keys('g r');
  m = marked();
  await keys('m m'); await asked('Merge into main: '); await answer('v1'); await done(m);
  assert.equal(lastOutcome()!.kind, 'done', lastMessage());
  assert.equal(argvOf('merge').at(-1), rev(dir, 'refs/tags/v1'), 'the tag\'s own object');
  assert.notEqual(rev(dir, 'refs/tags/v1'), SIDE);
  assert.equal(rev(dir, 'HEAD^2'), SIDE);
  assert.match(messageOf(dir, 'HEAD'), /^Merge tag 'v1'\n\ntag body\n/);
  git(dir, 'reset', '-q', '--hard', SECOND);
  /* r u: the branch's upstream changed before git runs */
  git(dir, 'update-ref', 'refs/heads/side', SIDE);
  git(dir, 'switch', '-q', 'side');
  git(dir, 'branch', '-q', '--set-upstream-to=main', 'side');
  await keys('g r');
  const before = rev(dir, 'side');
  m = marked();
  const gate = pauseVcRun(args => args[0] === 'rebase');
  try {
    await keys('r u');
    await until(() => gate.entered || ended(m), 'r u\'s dispatch');
    assert.ok(gate.entered, `r u: ${lastMessage()} ${E.prompt ?? ''}`);
    git(dir, 'branch', '-q', '--set-upstream-to=other', 'side');
  } finally { gate.resume(); }
  await done(m);
  assert.match(lastMessage(), /what it rebases onto changed since the plan; nothing rebased$/);
  assert.equal(rev(dir, 'side'), before);
  git(dir, 'branch', '-q', '--unset-upstream', 'side');
  /* a marker staged right after r r looked for one: stale, not committed unasked */
  git(dir, 'switch', '-q', 'other');
  git(dir, 'rebase', 'main');
  stage(dir, 'a.txt', 'resolved\n');
  await keys('g r');
  const run0 = Vc.run;
  Vc.run = async (repo, args, opts) => {
    const x = await run0(repo, args, opts);
    if (args.includes('--check')) stage(dir, 'a.txt', marker('a2\n', 'other\n', 'other'));
    return x;
  };
  m = marked();
  try { await keys('r r'); await done(m); } finally { Vc.run = run0; }
  assert.match(lastMessage(), /The rebase changed while asking; no rebase step run$/);
  assert.ok(fs.existsSync(gitPath(dir, 'rebase-merge')));
  git(dir, 'rebase', '--abort');
});

test('a cherry-pick quit and started again at the same commit while its marker question is open is stale', async () => {
  const dir = fixture('restarted');
  await status(dir);
  let m = marked();
  await keys('A A'); await asked(`Cherry-pick commit or range A..B (${short(dir, 'HEAD')}): `); await answer('other~1'); await done(m);
  const staged = marker('a2\n', 'other\n', 'other');
  stage(dir, 'a.txt', staged);
  await keys('g r');
  const head = rev(dir, 'HEAD');
  m = marked();
  await keys('A A');
  await question('a.txt still holds a conflict marker: go on with the cherry-pick, committing it as staged?');
  git(dir, 'cherry-pick', '--quit');
  git(dir, 'reset', '-q', '--hard');
  await new Promise(r => setTimeout(r, 20));
  git(dir, 'cherry-pick', 'other~1');
  stage(dir, 'a.txt', staged);
  const n = proc.calls.length;
  await keys('y'); await done(m);
  assert.equal(lastMessage(), 'The cherry-pick changed while asking; no cherry-pick step run');
  assert.deepEqual(writes(n), []);
  assert.equal(rev(dir, 'HEAD'), head);
  git(dir, 'cherry-pick', '--abort');
});

test('the files of an operation behind a rebase: a pick git stopped as empty in an interactive rebase goes on; a merge begun at an edit stop is refused', async () => {
  const dir = fixture('behind-rebase');
  /* dup: the change of main's next commit to a.txt alone, which becomes empty on main */
  write(path.join(dir, 'a.txt'), 'a3\n'); write(path.join(dir, 'c.txt'), 'c3\n'); git(dir, 'commit', '-qam', 'third');
  git(dir, 'switch', '-q', '-c', 'dup', 'main~1');
  write(path.join(dir, 'a.txt'), 'a3\n'); git(dir, 'commit', '-qam', 'a3 alone');
  write(path.join(dir, 'g.txt'), 'g\n'); git(dir, 'add', 'g.txt'); git(dir, 'commit', '-qm', 'g');
  git(dir, '-c', 'sequence.editor=true', 'rebase', '-i', 'main');
  assert.equal(rev(dir, 'CHERRY_PICK_HEAD'), rev(dir, 'REBASE_HEAD'), 'git stopped at the pick it found empty');
  await status(dir);
  /* the plan reads CHERRY_PICK_HEAD after REBASE_HEAD and the witness before it: the same files, not changed */
  const files = host.files as unknown as { readRegularTextAsync: (n: string, limit: number) => Promise<string | null> };
  const read0 = files.readRegularTextAsync;
  let late = 'CHERRY_PICK_HEAD';
  files.readRegularTextAsync = async (n, limit) => { if (path.basename(n) === late) await new Promise(r => setTimeout(r, 20)); return read0(n, limit); };
  const m = marked(), gate = pauseVcRun(args => args[0] === 'rebase');
  try {
    await keys('r r');
    await until(() => gate.entered || ended(m), 'r r\'s dispatch');
    assert.ok(gate.entered, `r r: ${lastMessage()} ${E.prompt ?? ''}`);
    late = 'REBASE_HEAD';
  } finally { gate.resume(); }
  try { await done(m); } finally { files.readRegularTextAsync = read0; }
  let said = lastMessage();
  assert.match(said, /^Rebase done: dup at [0-9a-f]+ g$/);
  assert.deepEqual(subjects(dir, 2), ['g', 'third']);
  /* a merge started by hand at an edit stop is not the rebase's own */
  git(dir, 'switch', '-q', '-c', 'extra', 'main');
  write(path.join(dir, 'e.txt'), 'e\n'); git(dir, 'add', 'e.txt'); git(dir, 'commit', '-qm', 'e');
  git(dir, 'switch', '-q', 'side');
  git(dir, '-c', 'sequence.editor=sed -i 1s/^pick/edit/', 'rebase', '-i', 'main');
  git(dir, 'merge', '--no-ff', '--no-commit', 'extra');
  assert.ok(fs.existsSync(gitPath(dir, 'MERGE_HEAD')));
  await keys('g r');
  const n = proc.calls.length;
  said = await run('r r');
  assert.equal(said, 'A rebase and a merge are both in progress: finish them with git in a terminal');
  assert.deepEqual(writes(n), []);
  git(dir, 'merge', '--abort');
  git(dir, 'rebase', '--abort');
});

test('hostile Scheme: a commit read by m m\'s reader given to a revert, commits of two Visual selections taken together', async () => {
  const dir = fixture('hostile-reads');
  git(dir, 'merge', '-q', '--no-edit', 'side');
  await status(dir);
  try {
    hostile(`(vc-write-run view 'git-revert (cadr (%git-ref-read view 'merge)) '())`);
    let n = proc.calls.length, m = marked();
    await keys('m m'); await asked('Merge into main: '); await answer('main~1'); await done(m);
    assert.equal(lastMessage(), 'git-revert: a commit read for another command');
    assert.deepEqual(writes(n), []);
    await keys('l l');
    await until(() => E.current.mode === 'git-log-mode' && lines().some(l => / f on side /.test(l)) && !proc.running().length, 'the log');
    goTo(lines().find(l => / f on side /.test(l))!);
    await keys('V');
    ed.eval('(set! git-test--held (vc-write-targets (current-buffer) \'commit))');
    ed.eval('(evil-exit-visual-state)');
    goTo(lines().find(l => / second /.test(l))!);
    await keys('V');
    ed.eval('(set! git-test--read (vc-write-targets (current-buffer) \'commit))');
    ed.eval('(evil-exit-visual-state)');
    assert.equal(ed.eval('(length (append git-test--held git-test--read))'), 2);
    hostile(`(vc-write-run view 'git-cherry-pick (append git-test--held git-test--read) '())`);
    n = proc.calls.length; m = marked();
    await keys('M-x'); await answer('git-merge'); await done(m);   // Normal state, out of Visual: m sets a mark
    assert.equal(lastMessage(), 'git-cherry-pick: commits are taken together only from a listing, in the order it shows them');
    assert.deepEqual(writes(n), []);
  } finally { restore(); }
});

test('a rebase\'s branch named with a trailing no-break space is read whole: r a puts that branch back, not another', async () => {
  const dir = fixture('nbsp');
  const name = 'other ';
  git(dir, 'switch', '-q', '-c', name, 'other');
  git(dir, 'rebase', 'main');
  await status(dir);
  const m = marked();
  await keys('r a');
  await until(() => (E.prompt ?? '').startsWith(`Abort the rebase, putting ${name} back at `), `r a's question (now ${JSON.stringify(E.prompt)})`);
  await keys('y'); await done(m);
  assert.equal(lastOutcome()!.kind, 'done', lastMessage());
  assert.equal(git(dir, 'symbolic-ref', 'HEAD'), `refs/heads/${name}\n`);
  assert.equal(rev(dir, `refs/heads/${name}`), rev(dir, 'other'));
});

test('an untrusted project: a step whose git could run a configured driver asks for project trust first, and runs nothing on n', async () => {
  const dir = fixture('untrusted-driver', false);
  git(dir, 'merge', 'other');
  git(dir, 'config', 'filter.x.smudge', `touch '${dir}/ran'; cat`);
  await status(dir);
  const m = marked();
  await keys('m a');
  await question(`Abort the merge of ${short(dir, 'other')} d on other, putting the index and the work tree back as HEAD has them (your resolutions discarded), discarding the staged and conflicted changes to a.txt, d.txt?`);
  await keys('y');
  await question(`Trust this project to run its own tools? (${dir})`);
  await keys('n'); await done(m);
  assert.equal(lastMessage(), `git merge in ${dir} needs project trust to run its configured drivers; not written`);
  assert.ok(fs.existsSync(gitPath(dir, 'MERGE_HEAD')));
  assert.ok(!fs.existsSync(path.join(dir, 'ran')));
  git(dir, 'merge', '--abort');
});

test('r e checks, after the plan reads what the rebase is checked against, that the branch it rebases onto is still at the commit chosen', async () => {
  const dir = fixture('pinned-rebase');
  await status(dir);
  const SIDE = rev(dir, 'side'), HEAD = rev(dir, 'HEAD');
  /* another process moves side right after the plan resolved the commit it was at, before the plan's own baseline */
  const run0 = Vc.run;
  let moved = false;
  Vc.run = async (repo, args, opts) => {
    const x = await run0(repo, args, opts);
    if (!moved && args.includes(`${SIDE}^{commit}`)) { moved = true; git(dir, 'update-ref', 'refs/heads/side', rev(dir, 'other')); }
    return x;
  };
  const m = marked();
  try { await keys('r e'); await asked('Rebase main onto: '); await answer('side'); await done(m); } finally { Vc.run = run0; }
  assert.ok(moved);
  assert.match(lastMessage(), /What it rebases onto changed since the plan; nothing rebased$/);
  assert.equal(rev(dir, 'HEAD'), HEAD);
});
