// Staging, unstaging and discarding in git's status buffer (src/vc-git.ts: s, u and x; x is Scheme, scm/worktree-git.scm,
// over the write interface, its rules tested in vc-git-reset.test.mts) in the headless runtime,
// with real git from PATH through Ed.proc over fake-proc.mts's host.proc, in throwaway repositories under a
// throwaway HOME; host.files.tree is node:fs, as host-native.ts has it. After each action the index (`git show
// :PATH`) or the work tree is compared with the text it must hold.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-stage.test.mts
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

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-stage-')));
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
  write() { throw new Error('not here'); }, remove() { throw new Error('not here'); }, list: () => [] as string[], cwd: root,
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
/* What the index holds for P ('' when it holds nothing), and its blob's id, which must be git's own for TEXT. */
const indexed = (cwd: string, p: string) => git(cwd, 'show', ':' + p);
const assertIndex = (cwd: string, p: string, text: string, why?: string) => {
  assert.equal(indexed(cwd, p), text, why);
  const blob = execFileSync('git', ['hash-object', '--stdin'], { cwd, input: text, encoding: 'utf8' }).trim();
  assert.equal(git(cwd, 'rev-parse', ':' + p).trim(), blob, why);
};
const inIndex = (cwd: string) => git(cwd, 'ls-files', '--cached').split('\n').filter(l => l).sort();

const from = (file: string) => { const b = Ed.getBufferCreate(path.basename(file) + ' (vc-stage test)'); b.file = file; Ed.setWindowBuffer(b); return b; };
const keys = async (k: string) => { await ed.keys(k); await Ed.vcDisplayCheck(E.current); };
const editHunk = async (k: string) => {
  await keys(k); assert.equal(E.prompt, null, 'the key itself is the consent');
};
const lines = (): string[] => E.current.text.split('\n');
const lineOf = (s: string) => { const i = lines().indexOf(s); assert.ok(i >= 0, `a line ${JSON.stringify(s)} in\n${E.current.text}`); return i + 1; };
const goTo = (s: string) => { const b = E.current; b.pt = Ed.lineStartB(b, lineOf(s)); };
/* The file heading's line unfolded (its hunks shown): TAB on a folded one. */
const unfold = async (heading: string) => { if (lines().includes(heading + '…')) { goTo(heading + '…'); await keys('TAB'); } lineOf(heading); };

/* ---------- the fixture ---------- */
const N = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
const text = (ls: string[]) => ls.join('\n') + '\n';
const with_ = (changes: Record<number, string>) => text(N.map((l, i) => changes[i + 1] ?? l));
const work = mkdir('work');
git(work, 'init', '-q', '-b', 'main');
write(path.join(work, 'a.txt'), text(N));
write(path.join(work, 'b.txt'), 'b\n');
write(path.join(work, 'old.txt'), 'renamed whole\n');
write(path.join(work, 'ws.txt'), 'w\n');
git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'first');
/* a.txt: two hunks, far apart; the second changes two lines */
const A = with_({ 2: 'L2', 17: 'L17', 18: 'L18' });
write(path.join(work, 'a.txt'), A);
write(path.join(work, 'b.txt'), 'B\n');
git(work, 'mv', 'old.txt', 'new.txt');
write(path.join(work, 'u.txt'), 'u\n');
write(path.join(work, 'star*.txt'), 'literal\n');
write(path.join(work, 'starX.txt'), 'not matched\n');
write(path.join(work, 'dir/x.txt'), 'x\n');

test('s stages a hunk and u unstages it: the index holds that hunk\'s change alone', async () => {
  from(path.join(work, 'a.txt'));
  await keys('SPC g g');
  assert.equal(E.current.mode, 'git-status-mode');
  await unfold('modified   a.txt');
  goTo('+L2');
  const hunkCalls = (start: number) => {
    const calls = proc.calls.slice(start).map(c => c.argv);
    const writes = proc.calls.slice(start).filter(c => c.argv.includes('apply'));
    assert.equal(writes.length, 2, 'candidate and independent proof');
    for (const { opts } of writes) {
      assert.equal(opts.waitGroup, true);
      assert.match(opts.env?.GIT_INDEX_FILE ?? '', /\/\.edwin-index-[a-f0-9]+\/index$/, 'never apply to the live index');
    }
    assert.ok(calls.every(a => !a.includes('log') && !a.includes('grep')), 'no history or TODO inventory');
    for (const a of calls.filter(a => a.includes('ls-files')))
      assert.deepEqual(a.slice(a.indexOf('ls-files')), ['ls-files', '--stage', '-v', '-z', '--debug'], 'index proof, never a worktree inventory');
    const paths = calls.filter(a => a.includes('status') || a.includes('diff'));
    // At most the two live preimage checks and the two new index/worktree
    // patches of this path. Never read all files or even a second file.
    assert.ok(paths.length <= 7);
    for (const argv of paths) assert.deepEqual(argv.slice(argv.indexOf('--') + 1), [':(literal)a.txt']);
  };
  let start = proc.calls.length;
  await editHunk('s');
  hunkCalls(start);
  assertIndex(work, 'a.txt', with_({ 2: 'L2' }));
  assert.equal(read(path.join(work, 'a.txt')), A, 'the work tree is left');
  assert.match(E.current.text, /^Staged changes \(2\)$/m, 'includes the existing staged rename');
  /* the staged hunk, under the staged a.txt */
  const at = lines().lastIndexOf('modified   a.txt…') + 1;
  assert.ok(at > lineOf('Staged changes (2)'));
  E.current.pt = Ed.lineStartB(E.current, at);
  await keys('TAB');
  goTo('@@ -1,5 +1,5 @@');
  start = proc.calls.length;
  await editHunk('u');
  hunkCalls(start);
  assertIndex(work, 'a.txt', text(N), 'unstaged: the index as HEAD');
  /* all a.txt's hunks were picked by apply: only git apply, with the whitespace settings neutral, wrote */
  const applies = proc.calls.filter(c => c.argv.includes('apply'));
  assert.equal(applies.length, 4);
  for (const c of applies) {
    assert.ok(c.argv.includes('--cached') && c.argv.includes('--whitespace=nowarn') && c.argv.includes('--no-ignore-whitespace'), c.argv.join(' '));
    assert.ok(c.argv.includes('core.hooksPath=/dev/null'), 'no hook');
  }
});

test('in Visual state s and u take the changed lines selected within one hunk', async () => {
  await unfold('modified   a.txt');
  /* the second hunk: -l17 -l18 +L17 +L18; select -l18 and +L17 ... no: -l18 and +L18 */
  const hunk = lines().slice(lineOf('modified   a.txt'));
  assert.ok(hunk.includes('-l18') && hunk.includes('+L18'), E.current.text);
  goTo('-l17');
  await keys('V j');
  assert.equal(E.current.evilState, 'visual');
  await editHunk('s');
  assert.equal(E.current.evilState, 'motion', 'Visual state left');
  /* -l17 and -l18 picked, +L17 and +L18 not: both lines removed in the index */
  assertIndex(work, 'a.txt', text(N.filter(l => l !== 'l17' && l !== 'l18')));
  /* back, by the staged hunk's lines */
  const at = lines().lastIndexOf('modified   a.txt…') + 1;
  E.current.pt = Ed.lineStartB(E.current, at);
  await keys('TAB');
  const staged = lines().lastIndexOf('-l17') + 1;
  E.current.pt = Ed.lineStartB(E.current, staged);
  await keys('V');
  await editHunk('u');
  assertIndex(work, 'a.txt', text(N.filter(l => l !== 'l18')), 'only -l17 unstaged');
  E.current.pt = Ed.lineStartB(E.current, lines().lastIndexOf('-l18') + 1);
  await editHunk('u');
  assertIndex(work, 'a.txt', text(N), 'u on a line without a selection: its whole hunk');
  /* now +L18 alone: l18 stays as context, L18 added after it */
  goTo('+L18');
  await editHunk('V s');
  assertIndex(work, 'a.txt', text([...N.slice(0, 18), 'L18', ...N.slice(18)]));
  git(work, 'reset', '-q', '--', 'a.txt');
  await keys('g r');
  /* a selection across two hunks, or of context only, is refused or does nothing */
  await unfold('modified   a.txt');
  goTo('+L2');
  const before = git(work, 'ls-files', '-s');
  E.current.pt = Ed.lineStartB(E.current, lineOf('+L2'));
  await keys('V');
  E.current.pt = Ed.lineStartB(E.current, lineOf('+L17'));
  await keys('s');
  assert.equal(lastMessage(), 'The selection must lie within one hunk');
  assert.equal(E.current.evilState, 'motion');
  goTo(' l3');
  await keys('V s');
  assert.equal(lastMessage(), 'No change selected');
  assert.equal(git(work, 'ls-files', '-s'), before, 'the index is as it was');
});

test('s and u on a file, a rename, a part\'s heading; untracked names are literal pathspecs', async () => {
  goTo('modified   b.txt…');
  await keys('s');
  assertIndex(work, 'b.txt', 'B\n');
  goTo('Staged changes (2)');
  const b = lines().slice(lineOf('Staged changes (2)'));
  assert.ok(b.includes('modified   b.txt…') && b.includes('renamed    old.txt -> new.txt'), E.current.text);
  /* the rename unstaged: old.txt back in the index, new.txt out of it */
  goTo('renamed    old.txt -> new.txt');
  await keys('u');
  assert.deepEqual(inIndex(work), ['a.txt', 'b.txt', 'old.txt', 'ws.txt']);
  assertIndex(work, 'old.txt', 'renamed whole\n');
  assert.ok(lines().includes('new.txt') && lines().includes('deleted    old.txt…'), E.current.text);
  /* untracked star*.txt staged: not starX.txt */
  goTo('star*.txt');
  await keys('s');
  assert.deepEqual(inIndex(work), ['a.txt', 'b.txt', 'old.txt', 'star*.txt', 'ws.txt']);
  /* the Untracked heading: all of them, a directory's files too */
  goTo('Untracked files (4)');
  await keys('s');
  assert.deepEqual(inIndex(work), ['a.txt', 'b.txt', 'dir/x.txt', 'new.txt', 'old.txt', 'star*.txt', 'starX.txt', 'u.txt', 'ws.txt']);
  /* the Staged heading: everything unstaged */
  goTo(lines().find(l => l.startsWith('Staged changes'))!);
  await keys('u');
  assert.deepEqual(inIndex(work), ['a.txt', 'b.txt', 'old.txt', 'ws.txt']);
  assertIndex(work, 'b.txt', 'b\n');
  assert.ok(!E.current.text.includes('Staged changes'));
  /* the Unstaged heading: every tracked change, the deletion of old.txt too */
  goTo(lines().find(l => l.startsWith('Unstaged changes'))!);
  await keys('s');
  assert.deepEqual(inIndex(work), ['a.txt', 'b.txt', 'ws.txt']);
  assertIndex(work, 'a.txt', A);
  /* s on a staged line, u on an unstaged one: said, nothing done */
  goTo(lines().find(l => l.startsWith('Staged changes'))!);
  await keys('s');
  assert.equal(lastMessage(), 'Already staged');
  git(work, 'reset', '-q');
  await keys('g r');
  const index = git(work, 'ls-files', '-s');
  goTo('modified   b.txt…');
  await keys('u');
  assert.equal(lastMessage(), 'Not staged');
  goTo('Head:     main first');
  await keys('s');
  assert.equal(lastMessage(), 'Nothing to stage here');
  assert.equal(git(work, 'ls-files', '-s'), index);
});


test('x asks first: n keeps everything; y discards an unstaged hunk, lines, a file, a deletion, untracked files', async () => {
  await unfold('modified   a.txt');
  goTo('+L2');
  const n = proc.calls.length;
  await keys('x');
  assert.equal(E.prompt, 'Discard hunk @@ -1,5 +1,5 @@ of the unstaged changes to a.txt? (y or n) ');
  await keys('n');
  assert.equal(lastMessage(), 'Nothing discarded');
  assert.equal(read(path.join(work, 'a.txt')), A, 'n: the work tree as it was');
  const reads = new Set(['status', 'diff', 'log', 'config', 'rev-parse', 'symbolic-ref', 'grep', 'ls-files']);
  for (const { argv } of proc.calls.slice(n)) {
    const sub = argv.findIndex((arg, i) => i > 0 && !arg.startsWith('-') && argv[i - 1] !== '-c');
    assert.ok(reads.has(argv[sub]), `n: unexpected command ${argv.join(' ')}`);
    if (argv[sub] === 'symbolic-ref') assert.deepEqual(argv.slice(sub + 1), ['--quiet', 'HEAD']);
  }
  goTo('+L2');
  await keys('x');
  await keys('y');
  assert.equal(read(path.join(work, 'a.txt')), with_({ 17: 'L17', 18: 'L18' }), 'y: that hunk gone from the work tree');
  assertIndex(work, 'a.txt', text(N), 'the index untouched');
  /* lines: +L18 alone; -l18 not picked goes as well (the line stays as the work tree has it: removed) */
  await unfold('modified   a.txt');
  goTo('+L18');
  await keys('V x');
  assert.equal(E.prompt, 'Discard 1 selected line (diff line 7 of hunk @@ -14,7 +14,7 @@) of the unstaged changes to a.txt? (y or n) ');
  await keys('y');
  assert.equal(read(path.join(work, 'a.txt')), text(N.map(l => (l === 'l17' ? 'L17' : l)).filter(l => l !== 'l18')));
  /* a whole file: as the index has it */
  goTo('modified   b.txt…');
  await keys('x'); await keys('y');
  assert.equal(read(path.join(work, 'b.txt')), 'b\n');
  goTo('deleted    old.txt…');
  await keys('x'); await keys('y');
  assert.equal(read(path.join(work, 'old.txt')), 'renamed whole\n', 'a deletion undone');
  /* untracked: a file, by its literal name, and a directory */
  goTo('star*.txt');
  await keys('x');
  assert.equal(E.prompt, 'Delete untracked star*.txt? (y or n) ');
  await keys('y');
  assert.equal(fs.existsSync(path.join(work, 'star*.txt')), false);
  assert.equal(fs.existsSync(path.join(work, 'starX.txt')), true, 'only the file named');
  goTo('dir/');
  await keys('x'); await keys('y');
  assert.equal(fs.existsSync(path.join(work, 'dir')), false);
  assert.deepEqual(lines().slice(lineOf('Untracked files (3)'), lineOf('Untracked files (3)') + 3), ['new.txt', 'starX.txt', 'u.txt']);
  goTo('Untracked files (3)');
  await keys('x'); await keys('y');
  for (const f of ['new.txt', 'starX.txt', 'u.txt']) assert.equal(fs.existsSync(path.join(work, f)), false, f);
  // Inspect the result without letting Git refresh the index under the displayed receipt.
  assert.equal(git(work, '--no-optional-locks', 'status', '--porcelain'), ' M a.txt\n');
});

test('x on staged changes takes them out of the index and the work tree; refused where the work tree differs', async () => {
  goTo('modified   a.txt');
  await keys('s');
  assertIndex(work, 'a.txt', read(path.join(work, 'a.txt')));
  const at = lines().indexOf('modified   a.txt…') + 1;
  E.current.pt = Ed.lineStartB(E.current, at);
  await keys('TAB');
  goTo('+L17');
  await keys('x'); await keys('y');
  assertIndex(work, 'a.txt', text(N), 'the hunk out of the index: as HEAD');
  assert.equal(read(path.join(work, 'a.txt')), text(N), 'and out of the work tree');
  /* the work tree has more of b.txt than the index: refused, nothing changed */
  write(path.join(work, 'b.txt'), 'B\n'); git(work, 'add', 'b.txt'); write(path.join(work, 'b.txt'), 'BB\n');
  await keys('g r');
  const lastStaged = (s: string) => { E.current.pt = Ed.lineStartB(E.current, lines().lastIndexOf(s) + 1); };
  lastStaged('modified   b.txt…');
  assert.ok(Ed.lineNoB(E.current, E.current.pt) > lineOf(lines().find(l => l.startsWith('Staged changes'))!));
  await keys('x'); await keys('y');
  assert.equal(lastMessage(), 'process-error: Not discarded: b.txt: does not match index (see *vc-process*)');
  assertIndex(work, 'b.txt', 'B\n');
  assert.equal(read(path.join(work, 'b.txt')), 'BB\n');
  /* a new file staged, discarded: gone from both */
  write(path.join(work, 'b.txt'), 'b\n'); git(work, 'add', 'b.txt');
  write(path.join(work, 'fresh.txt'), 'fresh\n'); git(work, 'add', 'fresh.txt');
  await keys('g r');
  goTo('new file   fresh.txt…');
  await keys('x'); await keys('y');
  assert.equal(fs.existsSync(path.join(work, 'fresh.txt')), false);
  assert.ok(!inIndex(work).includes('fresh.txt'));
  /* x on a staged rename's heading: both names back */
  git(work, 'mv', 'old.txt', 'new.txt');
  await keys('g r');
  goTo('renamed    old.txt -> new.txt');
  await keys('x'); await keys('y');
  assert.equal(read(path.join(work, 'old.txt')), 'renamed whole\n');
  assert.equal(fs.existsSync(path.join(work, 'new.txt')), false);
  git(work, 'checkout', '-q', '--', '.');
  assert.equal(git(work, 'status', '--porcelain'), '');
});

test('a conflict: s marks it resolved, x refuses; an unborn branch stages and unstages', async () => {
  const cf = mkdir('conflict');
  git(cf, 'init', '-q', '-b', 'main');
  write(path.join(cf, 'c.txt'), 'base\n'); git(cf, 'add', '.'); git(cf, 'commit', '-q', '-m', 'base');
  git(cf, 'checkout', '-q', '-b', 'side'); write(path.join(cf, 'c.txt'), 'side\n'); git(cf, 'commit', '-q', '-am', 'side');
  git(cf, 'checkout', '-q', 'main'); write(path.join(cf, 'c.txt'), 'main\n'); git(cf, 'commit', '-q', '-am', 'main');
  git(cf, 'merge', '-q', 'side');
  from(path.join(cf, 'c.txt'));
  await keys('SPC g g');
  goTo('both modified c.txt');
  await keys('x');
  assert.match(lastMessage(), /A conflict is not discarded here/);
  assert.equal(E.current.mode, 'git-status-mode', 'no question asked');
  write(path.join(cf, 'c.txt'), 'resolved\n');
  await keys('u');
  assert.equal(lastMessage(), 'Not staged');
  await keys('s');
  assert.equal(git(cf, 'ls-files', '-u'), '', 'no conflict left');
  assertIndex(cf, 'c.txt', 'resolved\n');

  const fresh = mkdir('fresh');
  git(fresh, 'init', '-q', '-b', 'trunk');
  write(path.join(fresh, 'f.txt'), 'one\ntwo\n');
  from(path.join(fresh, 'f.txt'));
  await keys('SPC g g');
  goTo('f.txt');
  await keys('s');
  assertIndex(fresh, 'f.txt', 'one\ntwo\n');
  goTo('new file   f.txt…');
  await keys('u');
  assert.deepEqual(inIndex(fresh), [], 'unstaged with no commit yet');
  assert.equal(E.current.text, 'Head:     trunk (no commit yet)\n\nUntracked files (1)\nf.txt\n');
});

test('the repository\'s apply.whitespace and apply.ignoreWhitespace do not change what is staged', async () => {
  const ws = mkdir('ws');
  git(ws, 'init', '-q', '-b', 'main');
  write(path.join(ws, 'w.txt'), 'a  b\nkeep\n'); git(ws, 'add', '.'); git(ws, 'commit', '-q', '-m', 'w');
  git(ws, 'config', 'apply.whitespace', 'fix'); git(ws, 'config', 'apply.ignoreWhitespace', 'change');
  write(path.join(ws, 'w.txt'), 'a  b\nkeep\ntrailing  \n');
  from(path.join(ws, 'w.txt'));
  await keys('SPC g g');
  await unfold('modified   w.txt');
  goTo('+trailing  ');
  await editHunk('s');
  assertIndex(ws, 'w.txt', 'a  b\nkeep\ntrailing  \n', 'the trailing white space kept');
  git(ws, 'config', 'apply.whitespace', 'error');
  write(path.join(ws, 'w.txt'), 'a  b\nkeep\ntrailing  \nmore \n');
  await keys('g r');
  await unfold('modified   w.txt');
  goTo('+more ');
  await editHunk('s');
  assertIndex(ws, 'w.txt', 'a  b\nkeep\ntrailing  \nmore \n');
});

for (const scope of ['porcelain', 'matched paths', 'diff', 'unknown matches']) test(`whole-file staging refuses out-of-selection or missing evidence: ${scope}`, async () => {
  const repo = mkdir('match-' + scope), file = path.join(repo, 'selected');
  git(repo, 'init', '-q', '-b', 'main'); write(file, 'base\n'); write(path.join(repo, 'other'), 'unchanged\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base'); write(file, 'edited\n');
  from(file); await keys('SPC g G'); goTo('modified   selected…');
  const { Vc } = globalThis as unknown as { Vc: Edwin }, run = Vc.run;
  // Model an extra response to a literal selection, never broaden the actual
  // argv. A clean tracked match need not occur in porcelain at all.
  Vc.run = async (r: unknown, argv: string[], opts: unknown) => {
    const result = await run(r, argv, opts);
    if (argv.includes(':(literal)selected')) {
      if (scope === 'porcelain' && argv[0] === 'status') return { ...result, out: result.out + '? other\0' };
      if (scope === 'matched paths' && argv[0] === 'ls-files') return { ...result, out: result.out + 'other\0' };
      if (scope === 'unknown matches' && argv[0] === 'ls-files') return { ...result, code: null, signal: 'TERM', out: '' };
      if (scope === 'diff' && argv[0] === 'diff') return { ...result, out: result.out + result.out.replaceAll('selected', 'other') };
    }
    return result;
  };
  const n = proc.calls.length;
  try {
    await keys('s');
    assert.ok(!proc.calls.slice(n).some(c => c.argv.includes('add')), 'refuse before dispatching the write');
    assertIndex(repo, 'selected', 'base\n');
  } finally { Vc.run = run; }
});

test('a same-commit branch switch after display does not approve whole-file staging', async () => {
  const repo = mkdir('file-branch-change'), file = path.join(repo, 'selected');
  git(repo, 'init', '-q', '-b', 'main'); write(file, 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  git(repo, 'branch', 'other'); write(file, 'edited\n'); from(file); await keys('SPC g G'); goTo('modified   selected…');
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/other');
  const n = proc.calls.length; await keys('s');
  assert.ok(!proc.calls.slice(n).some(c => c.argv.includes('add')));
  assertIndex(repo, 'selected', 'base\n');
});

test('stage and unstage hunks require the shown worktree and index preimages', async () => {
  const repo = mkdir('stale-hunks'), a = path.join(repo, 'a.txt'), other = path.join(repo, 'other.txt');
  git(repo, 'init', '-q', '-b', 'main');
  write(a, text(N)); write(other, 'original\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'base');
  write(a, with_({ 2: 'picked', 17: 'before' }));
  from(a); await keys('SPC g g');
  await unfold('modified   a.txt');
  goTo('+picked');
  const current = with_({ 2: 'picked', 17: 'edited' });
  write(a, current);
  let n = proc.calls.length;
  await editHunk('s');
  assert.match(lastMessage(), /Git status changed.*nothing was written/);
  assert.ok(proc.calls.slice(n).every(c => !c.argv.includes('apply')));
  assertIndex(repo, 'a.txt', text(N));
  assert.equal(read(a), current);
  lineOf('+edited'); // the refused action refreshed the view

  goTo('+picked');
  write(other, 'an unrelated edit\n');
  await editHunk('s');
  assertIndex(repo, 'a.txt', with_({ 2: 'picked' }), 'an unrelated edit does not block staging');
  assert.equal(read(a), current);
  await unfold('modified   a.txt');
  goTo('+picked');
  git(repo, 'add', 'a.txt'); // only the index changed, outside the picked hunk
  n = proc.calls.length;
  await editHunk('u');
  assert.match(lastMessage(), /Git status changed.*nothing was written/);
  assert.ok(proc.calls.slice(n).every(c => !c.argv.includes('apply')));
  assertIndex(repo, 'a.txt', current);
  assert.equal(read(a), current);
  goTo('+picked'); await editHunk('u');
  assertIndex(repo, 'a.txt', with_({ 17: 'edited' }));
  assert.equal(read(a), current);
});

test('discard rechecks the approved hunk, whole file and untracked directory after the prompt', async () => {
  const repo = mkdir('stale-discard'), a = path.join(repo, 'a.txt'), leaf = path.join(repo, 'dir', 'first.txt');
  git(repo, 'init', '-q', '-b', 'main');
  write(a, text(N)); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'base');
  write(a, with_({ 2: 'picked', 17: 'before' })); write(leaf, 'first\n');
  from(a); await keys('SPC g g');
  await unfold('modified   a.txt'); goTo('+picked');
  await keys('x');
  assert.equal(E.prompt, 'Discard hunk @@ -1,5 +1,5 @@ of the unstaged changes to a.txt? (y or n) ');
  const changed = with_({ 2: 'picked', 17: 'edited' });
  write(a, changed);
  let n = proc.calls.length;
  await keys('y');
  assert.match(lastMessage(), /Git status changed.*nothing was written/);
  assert.ok(proc.calls.slice(n).every(c => !c.argv.includes('apply')));
  assert.equal(read(a), changed);
  assertIndex(repo, 'a.txt', text(N));

  goTo('modified   a.txt');
  await keys('x');
  assert.equal(E.prompt, 'Discard the unstaged changes to a.txt? (y or n) ');
  const latest = with_({ 2: 'picked', 17: 'newest' });
  write(a, latest); // the same size, but a different worktree blob
  n = proc.calls.length;
  await keys('y');
  assert.match(lastMessage(), /Git status changed.*nothing was written/);
  assert.ok(proc.calls.slice(n).every(c => !c.argv.includes('checkout')));
  assert.equal(read(a), latest);
  assertIndex(repo, 'a.txt', text(N));

  goTo('dir/'); await keys('x');
  assert.equal(E.prompt, 'Delete untracked dir/first.txt? (y or n) ');
  const added = path.join(repo, 'dir', 'second.txt');
  write(added, 'second\n');
  n = proc.calls.length;
  await keys('y');
  assert.match(lastMessage(), /Git status changed.*nothing was written/);
  assert.ok(proc.calls.slice(n).every(c => !c.argv.includes('clean')));
  assert.equal(read(leaf), 'first\n');
  assert.equal(read(added), 'second\n');
});

test('fresh input: neither a macro nor device typeahead can discard; a live n and y are distinct', async () => {
  const repo = mkdir('fresh-discard'), file = path.join(repo, 'a.txt');
  git(repo, 'init', '-q', '-b', 'main');
  write(file, 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  write(file, 'precious\n');
  from(file); await keys('SPC g g');
  const heading = 'modified   a.txt…';
  goTo(heading);
  Ed.replayMacro(['x', 'y'], 1);
  await Ed.whenIdle(); await Ed.vcDisplayCheck(E.current);
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.equal(read(file), 'precious\n', 'macro did not discard');

  goTo(heading);
  await keys('x y'); // Both physical keys are queued before the question is open.
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.equal(read(file), 'precious\n', 'typeahead did not discard');

  for (const key of ['n', 'y']) {
    goTo(heading); await keys('x');
    assert.equal(E.prompt, 'Discard the unstaged changes to a.txt? (y or n) ');
    await keys(key);
    assert.equal(read(file), key === 'n' ? 'precious\n' : 'base\n');
    if (key === 'n') assert.equal(lastMessage(), 'Nothing discarded');
  }
});

test('a staged gitlink is not discarded by the ordinary status action', async () => {
  const repo = mkdir('gitlink'), sub = mkdir('gitlink', 'sub');
  git(repo, 'init', '-q', '-b', 'main'); git(sub, 'init', '-q', '-b', 'main');
  git(sub, 'commit', '--allow-empty', '-q', '-m', 'first');
  const first = git(sub, 'rev-parse', 'HEAD').trim();
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${first},sub`);
  git(repo, 'commit', '-q', '-m', 'record first');
  git(sub, 'commit', '--allow-empty', '-q', '-m', 'second');
  const second = git(sub, 'rev-parse', 'HEAD').trim();
  assert.notEqual(first, second);
  git(repo, 'update-index', '--cacheinfo', `160000,${second},sub`);
  from(path.join(repo, 'x')); await keys('SPC g g');
  await unfold('modified   sub');
  goTo('modified   sub');
  const n = proc.calls.length;
  await keys('x');
  assert.match(lastMessage(), /A submodule is not discarded here/);
  assert.equal(E.prompt, null);
  assert.ok(proc.calls.slice(n).every(c => !c.argv.includes('apply')));
  assert.equal(git(repo, 'ls-files', '-s', '--', 'sub'), `160000 ${second} 0\tsub\n`);
  assert.equal(git(sub, 'rev-parse', 'HEAD').trim(), second);
});

test('unstaging a new file updates only its TODO and path rows on an unborn branch', async () => {
  const repo = mkdir('unborn-hunk'), file = path.join(repo, 'added');
  git(repo, 'init', '-q', '-b', 'main');
  write(file, 'TODO: selected\n'); write(path.join(repo, 'kept'), 'FIXME: retained\n');
  git(repo, 'add', '.'); from(file); await keys('SPC g g');
  assert.match(E.current.text, /^TODOs \(2\)$/m);
  await unfold('new file   added'); goTo('+TODO: selected');
  const n = proc.calls.length; await editHunk('u');
  assert.deepEqual(inIndex(repo), ['kept']);
  assert.match(E.current.text, /^added$/m); assert.match(E.current.text, /^TODOs \(1\)$/m);
  assert.match(E.current.text, /^FIXME +kept:1 retained$/m);
  for (const { argv } of proc.calls.slice(n).filter(c => c.argv.includes('grep')))
    assert.deepEqual(argv.slice(argv.indexOf('--') + 1), [':(literal)added']);
});

test('a tracked UTF-8 path attaches its own full diff correctly', async () => {
  const repo = mkdir('utf8'), file = path.join(repo, 'café.txt');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'core.quotePath', 'true');
  write(file, 'old\n'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'base');
  write(file, 'new\n');
  from(file); await keys('SPC g g');
  await unfold('modified   café.txt');
  goTo('+new'); await editHunk('s');
  assertIndex(repo, 'café.txt', 'new\n');
});

test('actionable paths and discard questions distinguish controls, escapes and rename boundaries', async () => {
  const repo = mkdir('quoted-paths');
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, 'left'), 'first\n'); write(path.join(repo, 'left -> middle'), 'second\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  git(repo, 'mv', '--', 'left', 'middle -> right'); git(repo, 'mv', '--', 'left -> middle', 'right');
  for (const name of ['a\tb', 'a?b', 'a\\tb']) write(path.join(repo, name), 'untracked\n');
  from(path.join(repo, 'origin')); await keys('SPC g g');

  const questions = async (group: string, count: number) => {
    const start = lineOf(group);
    const entries = [];
    for (let i = 0; i < count; ++i) {
      E.current.pt = Ed.lineStartB(E.current, start + i + 1);
      const label = lines()[start + i];
      await keys('x');
      const prompt = E.prompt;
      assert.match(prompt, /^(Delete|Discard) /);
      await keys('n');
      entries.push([label, prompt]);
    }
    return entries;
  };
  const files = await questions('Untracked files (3)', 3), moves = await questions('Staged changes (2)', 2);
  const distinct = [files, moves].flatMap(rows => [new Set(rows.map(([label]) => label)).size, new Set(rows.map(([, prompt]) => prompt)).size]);
  assert.deepEqual(distinct, [3, 3, 2, 2], JSON.stringify([files, moves]));
  assert.deepEqual(new Set(files.map(([label]) => label)), new Set(['a\\tb', 'a?b', 'a\\\\tb']));
  for (const [label, prompt] of moves) assert.ok(prompt.includes(label.slice('renamed    '.length)), prompt);

  const saves = [];
  for (const name of ['a\tb', 'a?b', 'a\\tb']) {
    const b = await Ed.visit(path.join(repo, name), false);
    b.modified = true;
    await keys('c c');
    saves.push(E.prompt);
    await keys('C-g');
    b.modified = false;
  }
  assert.deepEqual(saves, ['a\\tb', 'a?b', 'a\\\\tb'].map(name => `Save ${name} before committing? (y or n) `));
});

test('TODO rows distinguish raw Git path bytes and never visit an invalid spelling', async () => {
  const repo = mkdir('raw-todos');
  git(repo, 'init', '-q', '-b', 'main');
  for (const suffix of [Buffer.of(0xff), Buffer.from('�'), Buffer.from('\\xff')])
    fs.writeFileSync(Buffer.concat([Buffer.from(repo + '/p'), suffix]), 'TODO: item\n');
  git(repo, 'add', '.');
  from(path.join(repo, 'x'));
  await keys('SPC g g');
  assert.deepEqual(lines().filter(l => /^TODO +p/.test(l)).map(l => l.trim().split(/\s+/)[1]).sort(),
    ['p\\\\xff:1', 'p\\xff:1', 'p�:1']);
  goTo(lines().find(l => /^TODO +p\\xff:1/.test(l))!);
  const status = E.current;
  await keys('RET');
  assert.equal(E.current, status);
  assert.match(lastMessage(), /Nothing to visit/);
});

test('refused: a name that is not UTF-8, under the image\'s replay', async () => {
  const odd = mkdir('odd');
  git(odd, 'init', '-q', '-b', 'main');
  const file = Buffer.concat([Buffer.from(odd + '/caf'), Buffer.from([0xe9]), Buffer.from('.txt')]);
  fs.writeFileSync(file, 'x\n');
  const label = 'caf\\xe9.txt';
  fs.writeFileSync(Buffer.concat([Buffer.from(odd + '/caf'), Buffer.of(0xff), Buffer.from('.txt')]), 'y\n');
  fs.writeFileSync(path.join(odd, 'caf�.txt'), 'z\n');
  from(path.join(odd, 'x'));
  await keys('SPC g g');
  assert.deepEqual(lines().filter(l => l.startsWith('caf')).sort(), ['caf\\xe9.txt', 'caf\\xff.txt', 'caf�.txt']);
  goTo(label);
  const n = proc.calls.length;
  await keys('s');
  assert.ok(lastMessage().startsWith(`${label}: its name is not UTF-8`), lastMessage());
  assert.equal(proc.calls.slice(n).filter(c => c.argv.includes('add')).length, 0, 'nothing added');
  assert.deepEqual(inIndex(odd), []);
  git(odd, 'add', '.'); git(odd, 'commit', '-q', '-m', 'base');
  fs.writeFileSync(file, 'different\n');
  await keys('g r');
  goTo('modified   ' + label);
  assert.ok(!lines().includes('modified   ' + label + '…'), 'the invalid path gets no diff to unfold');
  /* the replay of the image starts nothing */
  const m = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => {
    for (const c of ['git-status-stage', 'git-status-unstage', 'git-status-discard'])
      ps.push(assert.rejects(async () => ed.L.call(c, []), /while the image replays/));
  });
  await Promise.all(ps);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, m, 'no child started');
});

test('a hunk staged by a command of Scheme or a replayed key is asked about', async () => {
  const dir = mkdir('pressed');
  git(dir, 'init', '-q'); write(path.join(dir, 'a.txt'), 'one\ntwo\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  write(path.join(dir, 'a.txt'), 'ONE\nTWO\n');
  from(path.join(dir, 'a.txt'));
  await keys('SPC g G'); await unfold('modified   a.txt'); goTo('+ONE');
  ed.eval('(define-command (stage-by-scheme) (git-status-stage)) (set-command-cooperative! (quote stage-by-scheme)) (define-key evil-motion-state-map "Z s" (quote stage-by-scheme))');
  for (const staging of [() => keys('Z s'), async () => { Ed.feedKey('s', false); await Ed.whenIdle(); }]) {
    await staging();
    assert.match(E.prompt ?? '', /^Stage this hunk of a\.txt\?/);
    await keys('n'); assert.equal(indexed(dir, 'a.txt'), 'one\ntwo\n');
  }
});

test('? shows the keys of the status buffer, and q goes back', async () => {
  const status = E.current;
  assert.equal(status.mode, 'git-status-mode');
  await keys('?');
  assert.match(E.current.text, /^Git status keys/); assert.match(E.current.text, /s stage/);
  await keys('q');
  assert.equal(E.current, status);
});
