// Committing from git's status and log views (c c, c a, c w and c f): Scheme commands (scm/worktree-git.scm) over
// the host write interface (src/vc-write.ts) and its Git kinds git-commit and git-commit-fixup (src/vc-git.ts), in
// the headless runtime with real git from PATH through Ed.proc over fake-proc.mts's host.proc, in throwaway
// repositories under a throwaway HOME; host.files is node:fs, as host-native.ts has it. After each command the log,
// the refs and the index are compared with what it must leave, and the message with what git did. Each clause of
// the plan's row 10 has a case: the message only what the host's buffer held at a fresh C-c C-c, an amend after
// HEAD moved stale, a published commit and a typed fixup asked about, an untrusted project's hooks untrusted, a
// hook's refusal rejected (its text bounded), a timeout unknown; then hostile Scheme.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-git-commit.test.mts (EDWIN_TEST_MODE=gen for the second evaluator)
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc, type ProcExit } from './fake-proc.mts';
import { afterReplay, installVcPathIdentities } from './vc-test-helpers.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-git-commit-')));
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
/* EXIT, when set, may change the exit a child whose argv it is given reports. */
let exit = null as ((argv: string[], data: ProcExit) => ProcExit) | null;
/* SPAWNING, when set, is given each child's argv just before it starts: past every check of Edwin's. */
let spawning = null as ((argv: string[]) => void) | null;
{
  const spawn = proc.spawn.bind(proc);
  proc.spawn = (argv, opts, on) => {
    spawning?.(argv);
    return spawn(argv, opts, (kind, data) => on(kind, kind === 'exit' && exit ? exit(argv, data as ProcExit) : data));
  };
}
const host = ed.host as NodeHost & { proc?: FakeProc; files?: Edwin };
host.proc = proc;
host.files = {
  ...checkedLocalFiles(root, globalThis.EdFileCodec),
  remove() { throw new Error('not here'); },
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
const hook = (dir: string, name: string, body: string) => {
  const file = path.join(dir, '.git/hooks', name);
  write(file, '#!/bin/sh\n' + body); fs.chmodSync(file, 0o755);
};
/* The log, newest first: each commit's whole message, and what it changed. */
const messages = (cwd: string) => git(cwd, 'log', '--format=%B%x00').split('\0\n').filter(m => m).map(m => m.replace(/^\n/, ''));
const changed = (cwd: string, r = 'HEAD') => git(cwd, 'show', '--format=', '--name-only', r).split('\n').filter(l => l).sort();
const staged = (cwd: string) => git(cwd, 'diff', '--cached', '--name-only').split('\n').filter(l => l);

const visit = (file: string) => {
  const previous = Ed.findLocalFile(file);
  if (previous) Ed.closeServerBuffer(previous);
  return ed.L.call('find-file', [file]);
};
const keys = async (k: string) => { await ed.keys(k); await Ed.vcDisplayCheck(E.current); };
const lines = (): string[] => E.current.text.split('\n');
const lineOf = (s: string) => { const i = lines().indexOf(s); assert.ok(i >= 0, `a line ${JSON.stringify(s)} in\n${E.current.text}`); return i + 1; };
const goTo = (s: string) => { const b = E.current; b.pt = Ed.lineStartB(b, lineOf(s)); };
/* Wait, up to 20 s, for what a child does after a key. */
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 20000) assert.fail(`timed out waiting for ${what}: ${lastMessage()}`);
  await Ed.whenIdle();
};
const marked = () => Ed.getBuffer('*Messages*').text.length;
const since = (m: number) => Ed.getBuffer('*Messages*').text.slice(m);
const commits = () => proc.calls.filter(c => c.argv.includes('commit') && !c.argv.includes('cat-file'));
const question = async (p: string) => { await until(() => E.prompt === p + ' (y or n) ', `the question ${JSON.stringify(p)} (now ${JSON.stringify(E.prompt)})`); };
/* The kind of each outcome the commands get from Scheme's side (pending for a message or a fixup; a refusal from
   prepare; a declined question), recorded by wrapping the helper that says it. */
ed.eval(`(define git-test--kind #f)
  (define git-test--said git--said)
  (set! git--said (lambda (view which outcome) (set! git-test--kind (vc-outcome-kind outcome)) (git-test--said view which outcome)))`);
const lastKind = () => { const k = ed.eval('git-test--kind'); return k === false ? false : (k as { name: string }).name; };
const noKind = () => ed.eval('(set! git-test--kind #f)');
const Vc = (globalThis as unknown as { Vc: { busy: Map<string, string> } }).Vc;

/* The message buffer NAME open. */
const messageBuffer = async (name: string) => { await until(() => E.current.mode === 'vc-message-mode', 'the message buffer'); assert.equal(E.current.name, name); return E.current; };
/* The message buffer's text set, C-c C-c, and the outcome the host says: a message since then matching SAID, every
   child ended. */
const finish = async (text: string, said: RegExp = /^\[/) => {
  const m = marked();
  E.current.text = text;
  await keys('C-c C-c');
  await until(() => !proc.running().length && since(m).length > 0 && said.test(lastMessage()), `the outcome ${said}`);
};
/* DIR's status view, through the file FILE (a.txt by default) */
const statusOf = async (dir: string, file = 'a.txt') => {
  while (E.mini || E.prompt) await keys('C-g');
  visit(path.join(dir, file)); await keys('SPC g g');
  await until(() => E.current.mode === 'git-status-mode' && E.current.text.startsWith('Head:') && !proc.running().length, 'the status');
  goTo(lines()[0]);
};
/* A repository NAME: main with one commit, first, of a.txt; trusted unless TRUST is false. */
const repoOf = (name: string, trust = true) => {
  const dir = mkdir(name);
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, 'a.txt'), 'a\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'first');
  if (trust) Ed.host.storage.set('project-trust:' + dir, 'yes');
  return dir;
};
const stage = (dir: string, file: string, text: string) => { write(path.join(dir, file), text); git(dir, 'add', file); };

/* ---------- the commands ---------- */
const work = repoOf('work'), NAME = '*git-commit: work*';
write(path.join(work, 'b.txt'), 'b\n'); git(work, 'add', '.'); git(work, 'commit', '-qm', 'second');

test('c c commits what is staged, with the message written in its buffer, on standard input', async () => {
  write(path.join(work, 'a.txt'), 'A\n');
  write(path.join(work, 'b.txt'), 'B\n');
  git(work, 'add', 'a.txt');
  await statusOf(work);
  noKind();
  await keys('c c');
  const b = await messageBuffer(NAME);
  assert.equal(lastKind(), 'pending');
  assert.equal(b.text, `\n\n# Committing on branch main in ${work}.\n# C-c C-c commits, C-c C-k aborts. Lines starting with # are left out.\n#\n# Changes to be committed:\n#\tmodified:   a.txt\n`);
  assert.equal(b.pt, 0);
  await finish('Change a\n\nThe body,  kept as written.\n#  a comment\n' + b.text);
  assert.deepEqual(messages(work).slice(0, 2), ['Change a\n\nThe body,  kept as written.\n', 'second\n']);
  assert.deepEqual(changed(work), ['a.txt'], 'only the staged change');
  assert.equal(read(path.join(work, 'b.txt')), 'B\n');
  assert.deepEqual(staged(work), []);
  assert.match(lastMessage(), /^\[main [0-9a-f]{7,}\] Change a$/);
  assert.ok(!E.current.text.includes('Staged changes'), 'the status read again');
  /* the message on standard input, never in the argv; commit keeps its hooks */
  const c = commits().at(-1)!;
  assert.deepEqual(c.argv.slice(c.argv.indexOf('commit')), ['commit', '--cleanup=verbatim', '-F', '-']);
  assert.ok(!c.argv.some(a => a.includes('Change a')));
  assert.ok(!c.argv.includes('core.hooksPath=/dev/null'), 'commit keeps the hooks');
  assert.equal(Ed.getBuffer(NAME), null, 'the message buffer gone');
});

test('c a amends: the last message to edit, the staged changes taken as well', async () => {
  git(work, 'add', 'b.txt');
  await keys('g r');
  await keys('c a');
  const b = await messageBuffer(NAME);
  const head = short(work, 'HEAD');
  assert.equal(b.text, `Change a\n\nThe body,  kept as written.\n\n# Amending ${head} Change a on branch main in ${work}.\n# C-c C-c commits, C-c C-k aborts. Lines starting with # are left out.\n#\n# Staged changes it takes as well:\n#\tmodified:   b.txt\n`);
  await finish(b.text.replace('Change a', 'Change a and b'));
  assert.deepEqual(messages(work).slice(0, 2), ['Change a and b\n\nThe body,  kept as written.\n', 'second\n']);
  assert.deepEqual(changed(work), ['a.txt', 'b.txt']);
  assert.deepEqual(staged(work), []);
  assert.deepEqual(commits().at(-1)!.argv.slice(-4), ['--amend', '--cleanup=verbatim', '-F', '-']);
});

test('c w rewords the last commit alone: the staged changes stay staged, no pre-commit or commit-msg hook runs; c f on a commit\'s line fixes it up with the hooks, unasked', async () => {
  const marker = path.join(root, 'commit-msg-ran'), pre = path.join(root, 'pre-commit-ran');
  hook(work, 'commit-msg', `touch '${marker}'\n`); hook(work, 'pre-commit', `touch '${pre}'\n`);
  stage(work, 'a.txt', 'AA\n');
  const tree = rev(work, 'HEAD^{tree}');
  await keys('g r');
  await keys('c w');
  const b = await messageBuffer(NAME);
  assert.match(b.text, /^Change a and b\n\nThe body, {2}kept as written\.\n\n# Rewording [0-9a-f]+ Change a and b on branch main in .*\n# C-c C-c commits, C-c C-k aborts\. Lines starting with # are left out\.\n# Only the message changes: the staged changes stay staged, and no hook runs\.\n$/);
  await finish('Reworded\n');
  assert.deepEqual(messages(work).slice(0, 2), ['Reworded\n', 'second\n']);
  assert.equal(rev(work, 'HEAD^{tree}'), tree, 'the tree as it was');
  assert.deepEqual(staged(work), ['a.txt'], 'still staged');
  assert.equal(fs.existsSync(marker), false, 'reword runs no commit-msg hook');
  assert.equal(fs.existsSync(pre), false, 'nor pre-commit');
  assert.deepEqual(commits().at(-1)!.argv.slice(-6), ['--amend', '--only', '--no-verify', '--cleanup=verbatim', '-F', '-']);
  /* c f on the second commit's line in Recent commits: fixup! second, the staged change in it, the hooks run */
  const row = `${short(work, 'HEAD~1')} second`;
  await statusOf(work);
  goTo(row);
  const n = commits().length, m = marked();
  noKind();
  await keys('c f');
  assert.equal(E.prompt, null, 'nothing asked');
  assert.equal(lastKind(), 'pending');
  await until(() => commits().length > n && !proc.running().length && /^\[main [0-9a-f]+\] fixup! second$/.test(lastMessage()) && since(m).length > 0, 'the fixup');
  assert.deepEqual(messages(work).slice(0, 3), ['fixup! second\n', 'Reworded\n', 'second\n']);
  assert.deepEqual(changed(work), ['a.txt']);
  assert.equal(fs.existsSync(marker), true, 'the fixup ran the commit-msg hook');
  assert.equal(fs.existsSync(pre), true, 'and pre-commit');
  assert.equal(commits().at(-1)!.argv.at(-1), '--fixup=' + rev(work, 'HEAD~2'));
  for (const h of ['commit-msg', 'pre-commit']) fs.rmSync(path.join(work, '.git/hooks', h));
});

test('a fixup of a typed revision asks, naming the commit it resolved to; n commits nothing; what is typed is never a switch', async () => {
  stage(work, 'b.txt', 'BB\n');
  await statusOf(work);
  const target = rev(work, 'HEAD~2'), n = commits().length;
  /* on the Head line, which is no commit's line to fix up: asked for */
  await keys('c f');
  assert.equal(E.mini?.prompt, 'Fix up commit (HEAD): ');
  await ed.type('--amend\n'); await Ed.whenIdle();
  await until(() => /Not a commit: --amend/.test(lastMessage()), 'the refusal');
  await keys('c f');
  await ed.type('main~2\n');
  await question(`Commit the staged changes as a fixup of ${short(work, target)} second, the commit main~2 names?`);
  noKind();
  await keys('n');
  await until(() => lastKind() === 'declined', 'the declined fixup');
  assert.equal(lastMessage(), 'Nothing committed');
  assert.equal(commits().length, n, 'no commit');
  await keys('c f');
  await ed.type('main~2\n');
  await question(`Commit the staged changes as a fixup of ${short(work, target)} second, the commit main~2 names?`);
  await keys('y');
  await until(() => commits().length > n && !proc.running().length && /fixup! second$/.test(lastMessage()), 'the fixup');
  assert.deepEqual(messages(work).slice(0, 2), ['fixup! second\n', 'fixup! second\n']);
  assert.equal(commits().at(-1)!.argv.at(-1), '--fixup=' + target);
  assert.deepEqual(changed(work), ['b.txt']);
  /* a commit not in HEAD's history is refused: autosquash would not fix it up */
  stage(work, 'b.txt', 'B3\n');
  git(work, 'branch', 'aside', 'HEAD~1'); git(work, 'update-ref', 'refs/heads/aside', git(work, 'commit-tree', '-p', 'HEAD~1', '-m', 'aside', 'HEAD^{tree}').trim());
  await statusOf(work);
  await keys('c f'); await ed.type('aside\n');
  await until(() => /is not in HEAD's history/.test(lastMessage()), 'the refusal');
  assert.equal(commits().length, n + 1);
  git(work, 'reset', '-q');
});

test('the message is only what the host\'s buffer held at a fresh C-c C-c: a macro\'s or a Scheme finish is refused, not asked, since no question could show the whole message', async () => {
  const dir = repoOf('fresh-message');
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir); await keys('c c');
  const b = await messageBuffer('*git-commit: fresh-message*'), n = commits().length;
  const refused = (what: string) => {
    assert.equal(E.prompt, null, `${what}: nothing asked`);
    assert.equal(lastMessage(), 'Only C-c C-c pressed in this buffer finishes its message, not a macro\'s nor a command that changed it first: press C-c C-c here (a fresh C-c C-c); nothing done', what);
    assert.equal(E.current, b, what);
    assert.equal(commits().length, n, what);
  };
  b.text = 'Pending subject\n\nA body no question would show\n';
  Ed.replayMacro(['C-c', 'C-c'], 1);
  await Ed.whenIdle();
  refused('a macro');
  /* Scheme inserts its own text and finishes, or finishes the text as it is */
  ed.eval(`(define-command (test-inject-message) (interactive) (insert "Injected by Scheme\n") (call-interactively 'vc-message-finish))
    (set-command-cooperative! 'test-inject-message)
    (global-set-key "<f16>" 'test-inject-message)`);
  b.text = ''; b.pt = 0;
  await ed.keys('<f16>'); await Ed.whenIdle();
  refused('Scheme\'s text');
  ed.eval(`(define-command (test-finish-message) (interactive) (call-interactively 'vc-message-finish))
    (set-command-cooperative! 'test-finish-message)
    (global-set-key "<f17>" 'test-finish-message)`);
  b.text = 'Subject\n\nA body no question would show\n'; b.pt = 0;
  await ed.keys('<f17>'); await Ed.whenIdle();
  refused('a command finishing');
  /* the same, by a call in a command that does not wait */
  ed.eval(`(define-command (test-finish-directly) (interactive) (vc-message-finish))
    (global-set-key "<f18>" 'test-finish-directly)`);
  await ed.keys('<f18>'); await Ed.whenIdle();
  refused('a command calling it');
  await finish('Pressed\n\nWith its body\n');
  assert.equal(messages(dir)[0], 'Pressed\n\nWith its body\n');
});

test('a message partly hidden by narrowing or a closed fold is not finished: what is given is only what the person can see whole', async () => {
  const dir = repoOf('hidden-message');
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir); await keys('c c');
  const b = await messageBuffer('*git-commit: hidden-message*'), n = commits().length;
  b.text = 'Hidden line\nShown subject\n';
  ed.eval('(save-excursion (goto-char (point-min)) (forward-line 1) (narrow-to-region (point) (point-max)))');
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'The message buffer is narrowed: widen it (C-x n w) to see the whole message, then finish');
  assert.equal(commits().length, n);
  ed.eval('(widen)');
  b.text = 'Shown subject\n\nHidden body\n';
  Ed.setBufferFolds(b, [{ s: b.text.indexOf('\n'), e: b.text.lastIndexOf('\n') }]);
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'The message buffer has closed folds: open them (z R) to see the whole message, then finish');
  assert.equal(commits().length, n);
  Ed.setBufferFolds(b, []);
  await finish('Shown subject\n');
  assert.equal(messages(dir)[0], 'Shown subject\n');
});

test('a view read again while the message is written does not refuse the commit: its witness checks HEAD', async () => {
  const dir = repoOf('read-again');
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir);
  const status = E.current;
  await keys('c c');
  await messageBuffer('*git-commit: read-again*');
  /* staged meanwhile from outside, the status read again (by a key in the message buffer) */
  stage(dir, 'b.txt', 'b\n');
  ed.eval(`(define-command (test-refresh) (interactive) (%git-refresh-views (get-buffer ${JSON.stringify(status.name)})))
    (set-command-cooperative! 'test-refresh) (global-set-key "<f15>" 'test-refresh)`);
  await ed.keys('<f15>');
  await until(() => status.text.includes('b.txt') && !proc.running().length, 'the status read again');
  await finish('Both\n');
  assert.deepEqual(changed(dir), ['a.txt', 'b.txt'], 'what the index holds at C-c C-c');
});

/* ---------- stale ---------- */
test('stale: an amend or reword after HEAD moved, or its ref changed at the same commit; a commit after HEAD moved; the message kept', async () => {
  const dir = repoOf('rewrite-stale'), name = '*git-commit: rewrite-stale*';
  const old = rev(dir, 'HEAD');
  stage(dir, 'a.txt', 'staged\n');
  await statusOf(dir);
  await keys('c a'); await messageBuffer(name);
  git(dir, 'switch', '-q', '-c', 'other');
  const n = commits().length;
  const external = (msg: string) => git(dir, 'update-ref', 'HEAD', git(dir, 'commit-tree', '-p', 'HEAD', '-m', msg, 'HEAD^{tree}').trim());
  await finish('Do not amend other\n', /^HEAD changed since c a read it/);
  assert.equal(lastMessage(), 'HEAD changed since c a read it (a commit, a checkout, or a merge, cherry-pick, revert or rebase begun or ended); nothing amended');
  assert.equal(commits().length, n, 'a ref change with the same commit prevents the write');
  assert.equal(rev(dir, 'refs/heads/other'), old);
  assert.equal(rev(dir, 'refs/heads/main'), old);
  git(dir, 'switch', '-q', 'main');
  /* the message kept for the next c a there */
  await statusOf(dir);
  await keys('c a');
  const b = await messageBuffer(name);
  assert.ok(b.text.startsWith('Do not amend other\n\n# Amending'), b.text);
  external('external');
  const moved = rev(dir, 'HEAD');
  await finish('Do not amend external\n', /^HEAD changed since c a read it/);
  assert.equal(commits().length, n, 'a commit moved prevents the write');
  assert.equal(rev(dir, 'HEAD'), moved);
  assert.equal(messages(dir)[0], 'external\n');
  /* reword, and a new commit: the same */
  await statusOf(dir);
  await keys('c w'); await messageBuffer(name);
  external('external 2');
  await finish('Do not reword\n', /^HEAD changed since c w read it/);
  await statusOf(dir);
  await keys('c c'); await messageBuffer(name);
  external('external 3');
  await finish('Do not commit on external 3\n', /^HEAD changed since c c read it/);
  assert.equal(commits().length, n);
  assert.equal(messages(dir)[0], 'external 3\n');
  assert.deepEqual(staged(dir), ['a.txt']);
});

test('stale: a merge, cherry-pick or revert begun while the message is written; an amend or reword during one refused; c c\'s template says it concludes it', async () => {
  const dir = repoOf('in-progress');
  git(dir, 'switch', '-qc', 'side'); stage(dir, 'b.txt', 'b\n'); git(dir, 'commit', '-qm', 'side');
  git(dir, 'switch', '-q', 'main'); stage(dir, 'c.txt', 'c\n'); git(dir, 'commit', '-qm', 'main');
  stage(dir, 'a.txt', 'staged\n');
  await statusOf(dir);
  await keys('c c'); await messageBuffer('*git-commit: in-progress*');
  /* MERGE_HEAD written as git merge --no-commit would, the index as it was: git status shows nothing new */
  fs.writeFileSync(path.join(dir, '.git/MERGE_HEAD'), rev(dir, 'side') + '\n');
  fs.writeFileSync(path.join(dir, '.git/MERGE_MSG'), 'Merge side\n');
  const n = commits().length;
  await finish('Not a merge\n', /^HEAD changed since c c read it/);
  assert.equal(commits().length, n);
  await statusOf(dir);
  for (const k of ['c a', 'c w', 'c f']) {
    noKind();
    await keys(k);
    if (E.mini) await ed.type('HEAD\n');
    await until(() => lastKind() === 'refused', k);
    assert.match(lastMessage(), new RegExp(`^Not (amended|reworded|committed): a merge is in progress; c c concludes it, m a aborts it$`), k);
  }
  await keys('c c');
  const b = await messageBuffer('*git-commit: in-progress*');
  assert.match(b.text, /# It concludes the merge in progress\.\n/);
  await finish('Merge side\n');
  assert.deepEqual(git(dir, 'log', '-1', '--format=%P').trim().split(' '), [rev(dir, 'HEAD~1'), rev(dir, 'side')], 'the merge concluded');
});

test('stale: an amend of a commit that became known to be published while its message was written', async () => {
  const dir = repoOf('published-meanwhile');
  await statusOf(dir);
  await keys('c a'); await messageBuffer('*git-commit: published-meanwhile*');
  const old = rev(dir, 'HEAD'), n = commits().length;
  git(dir, 'update-ref', 'refs/remotes/origin/main', old);
  await finish('Amended\n', /is now known to be published/);
  assert.equal(lastMessage(), `${old.slice(0, 7)} is now known to be published (it is in origin/main); nothing amended: c a again asks first`);
  assert.equal(commits().length, n);
  assert.equal(rev(dir, 'HEAD'), old);
});

/* ---------- published ---------- */
test('rewriting a published commit asks a fresh question naming the commit and the ref that has it; n and a macro\'s y write nothing', async () => {
  const dir = repoOf('rewrite-published');
  for (const [key, verb, subject, past] of [['c a', 'Amend', 'Amended', 'amended'], ['c w', 'Reword', 'Reworded', 'reworded']]) {
    const old = rev(dir, 'HEAD'), n = commits().length, subjectOld = messages(dir)[0].trim();
    git(dir, 'update-ref', 'refs/remotes/origin/main', old);
    await statusOf(dir);
    const q = `${verb} published commit ${old.slice(0, 7)} ${subjectOld} (it is in origin/main)?`;
    noKind();
    Ed.replayMacro(Ed.kbd(key + ' y').split(' '), 1);
    await until(() => lastKind() === 'declined', 'the macro\'s y');
    assert.equal(lastMessage(), `Nothing ${past}: Confirmation requires fresh input in this frame`);
    await keys(key);
    await question(q);
    noKind();
    await keys('n');
    await until(() => lastKind() === 'declined', 'n');
    assert.equal(lastMessage(), `Nothing ${past}`);
    assert.equal(Ed.getBuffer('*git-commit: rewrite-published*'), null, 'no message opened');
    await keys(key);
    await question(q);
    await keys('y');
    await messageBuffer('*git-commit: rewrite-published*');
    await finish(subject + '\n');
    assert.equal(commits().length, n + 1);
    assert.equal(messages(dir)[0], subject + '\n');
    assert.notEqual(rev(dir, 'HEAD'), old);
    assert.equal(rev(dir, 'refs/remotes/origin/main'), old);
  }
  /* published by the upstream alone, a local branch: named */
  git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(dir, 'branch', 'base'); git(dir, 'branch', '--set-upstream-to=base');
  await statusOf(dir);
  await keys('c a');
  await question(`Amend published commit ${short(dir, 'HEAD')} Reworded (it is in base)?`);
  await keys('n');
  git(dir, 'branch', '--unset-upstream');
});

test('the published question names the subject whole and escaped; one too long is refused with what to run', async () => {
  const dir = repoOf('published-escaped');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'a‮b\\c');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await statusOf(dir);
  await keys('c w');
  await question(`Reword published commit ${short(dir, 'HEAD')} a\\u{202e}b\\\\c (it is in origin/main)?`);
  await keys('n');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'x'.repeat(600));
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await statusOf(dir);
  noKind();
  await keys('c a');
  await until(() => lastKind() === 'refused', 'the refusal');
  assert.equal(lastMessage(), 'Not amended: the commit is published, and its subject is too long to ask about whole; git commit --amend in a terminal rewrites it');
});

/* ---------- untrusted, rejected, failed, unknown ---------- */
test('untrusted: a project with hooks, trust declined, runs no git commit; the outcome kind is untrusted; the message kept', async () => {
  const dir = repoOf('untrusted', false), ran = path.join(dir, 'ran');
  hook(dir, 'pre-commit', `touch '${ran}'\n`);
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir);
  await keys('c c');
  const b = await messageBuffer('*git-commit: untrusted*'), n = commits().length;
  b.text = 'With a hook\n';
  await keys('C-c C-c');
  await question(`Trust this project to run its own tools? (${dir})`);
  await keys('n');
  await until(() => /needs project trust/.test(lastMessage()), 'the refusal');
  assert.equal(lastMessage(), `git commit in ${dir} needs project trust to run its hooks; not written`);
  assert.equal(commits().length, n);
  assert.equal(fs.existsSync(ran), false);
  await statusOf(dir);
  await keys('c c');
  const again = await messageBuffer('*git-commit: untrusted*');
  assert.ok(again.text.startsWith('With a hook\n\n# Committing'), again.text);
  await keys('C-c C-k');
  /* the kind Scheme gets, through a write it waits for: a checkout with a filter driver configured */
  git(dir, 'config', 'filter.x.clean', 'cat'); git(dir, 'branch', 'other');
  await statusOf(dir);
  noKind();
  await keys('b b');
  await ed.type('other\n');
  await until(() => lastKind() !== false, 'the outcome');
  assert.equal(lastKind(), 'untrusted');
  assert.equal(lastMessage(), `git switch in ${dir} needs project trust to run its configured drivers; not written`);
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
});

test('a macro cannot grant trust for a commit\'s hooks; a fresh y does, and the hook runs', async () => {
  const dir = repoOf('trust-question', false), ran = path.join(dir, 'ran');
  hook(dir, 'pre-commit', `touch '${ran}'\n`);
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir); await keys('c c');
  const b = await messageBuffer('*git-commit: trust-question*'), n = commits().length;
  b.text = 'With a hook\n';
  await keys('C-c C-c');
  await question(`Trust this project to run its own tools? (${dir})`);
  Ed.replayMacro(['y'], 1);
  await until(() => /needs project trust|Confirmation requires fresh input/.test(lastMessage()) && E.prompt === null, 'the refusal');
  assert.equal(Ed.proc.projectTrusted(dir), false);
  assert.equal(commits().length, n);
  assert.equal(fs.existsSync(ran), false);
  await statusOf(dir); await keys('c c');
  await messageBuffer('*git-commit: trust-question*');
  E.current.text = 'With an approved hook\n';
  await keys('C-c C-c');
  await question(`Trust this project to run its own tools? (${dir})`);
  await keys('y');
  await until(() => messages(dir)[0] === 'With an approved hook\n', 'the commit');
  assert.equal(fs.existsSync(ran), true);
});

test('rejected: a hook\'s refusal, its last line said, HEAD unchanged, the message kept for the next c c; git\'s own failure is not a rejection', async () => {
  const dir = repoOf('rejected');
  hook(dir, 'commit-msg', 'echo "subject too short" >&2\nexit 1\n');
  stage(dir, 'a.txt', 'changed\n');
  const head = rev(dir, 'HEAD');
  await statusOf(dir);
  await keys('c c'); await messageBuffer('*git-commit: rejected*');
  await finish('Kept message\n\nIts body.\n', /^process-error: A hook refused/);
  assert.equal(lastMessage(), 'process-error: A hook refused the commit: subject too short; HEAD unchanged; the message is kept for the next c c (see *vc-process*)');
  assert.equal(rev(dir, 'HEAD'), head);
  assert.deepEqual(staged(dir), ['a.txt']);
  fs.rmSync(path.join(dir, '.git/hooks/commit-msg'));
  /* git's own refusal: the index locked by another program */
  fs.writeFileSync(path.join(dir, '.git/index.lock'), '');
  await statusOf(dir);
  await keys('c c');
  const b = await messageBuffer('*git-commit: rejected*');
  assert.ok(b.text.startsWith('Kept message\n\nIts body.\n\n# Committing'), b.text);
  await finish(b.text, /^process-error: git commit failed/);
  assert.match(lastMessage(), /^process-error: git commit failed \(exit 128\): .*; HEAD unchanged; the message is kept for the next c c \(see \*vc-process\*\)$/);
  assert.match(Ed.getBuffer('*vc-process*').text, /fatal: Unable to create .*index\.lock/);
  fs.rmSync(path.join(dir, '.git/index.lock'));
  /* nothing to commit (staged meanwhile out of the index) is git's own word too */
  await statusOf(dir);
  await keys('c c');
  await messageBuffer('*git-commit: rejected*');
  git(dir, 'reset', '-q');
  await finish('Nothing\n', /^process-error: git commit failed/);
  git(dir, 'add', 'a.txt');
  /* C-c C-k lets the kept message go */
  await statusOf(dir);
  await keys('c c');
  assert.ok((await messageBuffer('*git-commit: rejected*')).text.startsWith('Nothing\n'));
  await keys('C-c C-k');
  assert.equal(lastMessage(), 'Message aborted');
  await statusOf(dir);
  await keys('c c');
  assert.ok((await messageBuffer('*git-commit: rejected*')).text.startsWith('\n\n# Committing'));
  await keys('C-c C-k');
});

test('rejected: a hook that prints megabytes is not cut short; its last line is said, the outcome bounded; one that passes commits', async () => {
  const dir = repoOf('verbose');
  const verbose = (code: number, last: string) => hook(dir, 'pre-commit', `head -c 3000000 /dev/zero | tr '\\000' x >&2\necho >&2\necho '${last}' >&2\nexit ${code}\n`);
  stage(dir, 'a.txt', 'verbose\n');
  verbose(1, 'lint failed after all that');
  const head = rev(dir, 'HEAD');
  await statusOf(dir);
  await keys('c c'); await messageBuffer('*git-commit: verbose*');
  await finish('Verbose\n', /^process-error: A hook refused/);
  assert.equal(lastMessage(), 'process-error: A hook refused the commit: lint failed after all that; HEAD unchanged; the message is kept for the next c c (see *vc-process*)');
  assert.equal(rev(dir, 'HEAD'), head);
  verbose(0, 'lint passed');
  await statusOf(dir);
  await keys('c c');
  const b = await messageBuffer('*git-commit: verbose*');
  await finish(b.text);
  assert.match(lastMessage(), /^\[main [0-9a-f]{7,}\] Verbose$/);
  assert.equal(messages(dir)[0], 'Verbose\n');
});

test('unknown: a commit that timed out may have written; the message kept', async () => {
  const dir = repoOf('timeout');
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir);
  await keys('c c'); await messageBuffer('*git-commit: timeout*');
  exit = (argv, data) => argv.includes('commit') ? { ...data, timedOut: true } : data;
  try { await finish('Timed\n', /^process-error: Timed out/); } finally { exit = null; }
  assert.equal(lastMessage(), 'process-error: Timed out; the write may have happened: refresh the view');
  /* git did commit here (only its exit is made a timeout): the message is kept for HEAD as it was, offered once
     HEAD is back there */
  stage(dir, 'b.txt', 'b\n');
  await statusOf(dir);
  await keys('c c');
  assert.ok((await messageBuffer('*git-commit: timeout*')).text.startsWith('\n\n# Committing'));
  await keys('C-c C-k');
  git(dir, 'reset', '-q', '--soft', 'HEAD~1');
  await statusOf(dir);
  await keys('c c');
  assert.ok((await messageBuffer('*git-commit: timeout*')).text.startsWith('Timed\n'));
  await keys('C-c C-k');
});

test('unknown: HEAD moved to another ref as git commit ran (a hook switched it): said, not done', async () => {
  const dir = repoOf('moved-under');
  hook(dir, 'pre-commit', 'git branch -q elsewhere && git symbolic-ref HEAD refs/heads/elsewhere\n');
  stage(dir, 'a.txt', 'changed\n');
  const old = rev(dir, 'HEAD');
  await statusOf(dir);
  await keys('c c'); await messageBuffer('*git-commit: moved-under*');
  await finish('Moved\n', /^process-error: \[/);
  assert.match(lastMessage(), new RegExp(`^process-error: \\[elsewhere [0-9a-f]+\\] Moved, but HEAD may have moved as git commit started: it is at [0-9a-f]{7}, which was not made on ${old.slice(0, 7)} as planned; git reflog shows where it was$`));
  assert.equal(rev(dir, 'refs/heads/main'), old);
});

test('unknown: a hook that moved HEAD and then refused is not said to leave HEAD unchanged', async () => {
  const dir = repoOf('moved-refused');
  hook(dir, 'pre-commit', 'git update-ref refs/heads/main "$(git commit-tree -p HEAD -m sneaked HEAD^{tree})"\necho no >&2\nexit 1\n');
  stage(dir, 'a.txt', 'changed\n');
  const old = rev(dir, 'HEAD');
  await statusOf(dir);
  await keys('c c'); await messageBuffer('*git-commit: moved-refused*');
  await finish('Refused\n', /^process-error: git commit failed/);
  assert.match(lastMessage(), new RegExp(`^process-error: git commit failed \\(exit 1\\): no, but HEAD moved meanwhile \\(it is at [0-9a-f]{7}, not ${old.slice(0, 7)}\\): git log shows what was written \\(see \\*vc-process\\*\\)$`));
  assert.notEqual(rev(dir, 'HEAD'), old);
});

/* ---------- refusals ---------- */
test('refused before any message is written: nothing staged, a conflict, no commit yet, a branch name that is not UTF-8, a fetch running, the image\'s replay, a file buffer', async () => {
  const dir = repoOf('refusals');
  await statusOf(dir);
  const n = commits().length;
  noKind();
  await keys('c c');
  assert.equal(lastKind(), 'refused', 'the plan refuses');
  assert.equal(lastMessage(), 'Nothing staged: stage changes with s first');
  await keys('c f');
  assert.ok(!E.mini, 'c f refuses before its prompt');
  assert.equal(lastMessage(), 'Nothing staged: stage changes with s first');
  assert.equal(Ed.getBuffer('*git-commit: refusals*'), null);
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir);
  Vc.busy.set(dir, 'git fetch');
  try {
    for (const k of ['c c', 'c a', 'c w', 'c f']) {
      await keys(k);
      assert.equal(lastMessage(), 'git fetch still runs in this repository; nothing done', k);
      assert.ok(!E.mini && !E.prompt, k);
    }
  } finally { Vc.busy.delete(dir); }
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => { for (const c of ['git-commit', 'git-commit-amend', 'git-commit-reword', 'git-commit-fixup']) { try { ps.push(Promise.resolve(ed.L.call(c, []))); } catch (e) { ps.push(Promise.reject(e)); } } });
  for (const p of ps) { let e: unknown = null; try { await p; } catch (x) { e = x; } assert.match(String(Ed.errorText(e)), /while the image replays/); }
  await afterReplay(Ed.proc);
  visit(path.join(dir, 'a.txt'));
  await keys('M-x'); await ed.type('git-commit\n'); await Ed.whenIdle();
  assert.equal(lastMessage(), 'Not a Git or JJ view');
  assert.equal(commits().length, n);

  const fresh = mkdir('fresh');
  git(fresh, 'init', '-q', '-b', 'trunk');
  stage(fresh, 'f.txt', 'f\n');
  await statusOf(fresh, 'f.txt');
  for (const [k, what] of [['c a', 'amend'], ['c w', 'reword'], ['c f', 'fix up']]) {
    await keys(k);
    assert.equal(lastMessage(), `No commit yet: nothing to ${what}`);
  }
  await keys('c c');
  const b = await messageBuffer('*git-commit: fresh*');
  assert.match(b.text, /^\n\n# Committing on branch trunk in .*fresh\.\n/);
  await finish('Start\n');
  assert.deepEqual(messages(fresh), ['Start\n']);

  const cf = repoOf('conflict');
  git(cf, 'checkout', '-q', '-b', 'side'); write(path.join(cf, 'a.txt'), 'side\n'); git(cf, 'commit', '-q', '-am', 'side');
  git(cf, 'checkout', '-q', 'main'); write(path.join(cf, 'a.txt'), 'main\n'); git(cf, 'commit', '-q', '-am', 'main');
  git(cf, 'merge', '-q', 'side');
  await statusOf(cf);
  await keys('c c');
  assert.equal(lastMessage(), '1 conflicted file: resolve and stage it first');
});

test('a branch whose name is not UTF-8 is never amended under another name', async () => {
  const dir = repoOf('bytes-branch');
  const head = rev(dir, 'HEAD');
  fs.writeFileSync(Buffer.concat([Buffer.from(path.join(dir, '.git', 'refs', 'heads') + path.sep), Buffer.of(0x62, 0xff)]), head + '\n');
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), Buffer.concat([Buffer.from('ref: refs/heads/'), Buffer.of(0x62, 0xff), Buffer.from('\n')]));
  try {
    await statusOf(dir);
    const n = commits().length;
    for (const k of ['c a', 'c w']) {
      await keys(k);
      await until(() => !proc.running().length, k);
      assert.ok(!E.prompt && E.current.mode !== 'vc-message-mode', `${k}: nothing asked or opened`);
      assert.match(lastMessage(), /not UTF-8/, k);
    }
    assert.equal(commits().length, n);
    assert.equal(rev(dir, 'HEAD'), head);
  } finally { fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n'); }
});

test('save first: the changed buffers of the repository are offered, one question; n commits what the files hold', async () => {
  const dir = repoOf('save-first'), outside = mkdir('outside');
  const other = visit(path.join(outside, 'o.txt'));
  other.text = 'not asked about\n'; other.modified = true;
  stage(dir, 'b.txt', 'b\n');
  const a = visit(path.join(dir, 'a.txt'));
  a.text = 'saved\n'; a.modified = true;
  await keys('SPC g g');
  await until(() => E.current.mode === 'git-status-mode' && !proc.running().length, 'the status');
  await keys('c c');
  await question('Save a.txt before committing?');
  await keys('y');
  await messageBuffer('*git-commit: save-first*');
  assert.equal(read(path.join(dir, 'a.txt')), 'saved\n');
  assert.equal(a.modified, false);
  assert.equal(fs.existsSync(path.join(outside, 'o.txt')), false, 'a buffer outside the repository is left');
  await keys('C-c C-k');
  a.text = 'not saved\n'; a.modified = true;
  await statusOf(dir, 'b.txt');
  await keys('c c');
  await question('Save a.txt before committing?');
  await keys('n');
  await messageBuffer('*git-commit: save-first*');
  await finish('B\n');
  assert.deepEqual(changed(dir), ['b.txt']);
  assert.equal(read(path.join(dir, 'a.txt')), 'saved\n');
  for (const b of [a, other]) Ed.closeServerBuffer(b);
});

/* ---------- hostile Scheme ---------- */
test('hostile Scheme: a message as an option, a commit target retained past its listing or from another view, a decision not the host\'s, a typed commit chosen without the question', async () => {
  const dir = repoOf('hostile');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  stage(dir, 'a.txt', 'staged\n');
  await statusOf(dir);
  const status = E.current, n = commits().length;
  const refused = async (form: string, text: string) => {
    ed.eval(`(define-command (test-hostile) (interactive) (let ((view (current-buffer))) (git--said view 'hostile ${form})))
      (set-command-cooperative! 'test-hostile) (global-set-key "<f18>" 'test-hostile)`);
    noKind();
    await keys('<f18>');
    await until(() => lastKind() !== false, form);
    assert.ok(!E.prompt && !E.mini && E.current.mode !== 'vc-message-mode', `${form}: nothing asked or opened`);
    assert.equal(lastKind(), 'refused', form);
    assert.equal(lastMessage(), text, form);
    assert.equal(commits().length, n, form);
  };
  /* the message passed as an option, alone or beside the mode */
  await refused(`(vc-write-run view 'git-commit '() (list "Injected"))`, 'git-commit: not the options it takes');
  await refused(`(vc-write-run view 'git-commit '() (list 'new "Injected"))`, 'git-commit: not the options it takes');
  await refused(`(vc-write-run view 'git-commit-fixup (list) '())`, 'git-commit-fixup takes 1 target');
  /* a commit target read in the log, used in the status view; and in the log after it is read again */
  await keys('l l');
  await until(() => E.current.mode === 'git-log-mode' && !!lines().find(l => l.startsWith(short(dir, 'HEAD~1') + ' ')) && !proc.running().length, 'the log');
  goTo(lines().find(l => l.startsWith(short(dir, 'HEAD~1') + ' '))!);
  const log = E.current;
  ed.eval(`(define git-test--held (vc-write-target (current-buffer) 'commit))`);
  Ed.setWindowBuffer(status);
  await refused(`(vc-write-run view 'git-commit-fixup (list git-test--held) '())`, 'Not a target this view issued in its current listing');
  Ed.setWindowBuffer(log);
  await keys('g r');
  await until(() => !proc.running().length && !E.current.text.includes('(reading'), 'the log read again');
  await refused(`(vc-write-run view 'git-commit-fixup (list git-test--held) '())`, 'Not a target this view issued in its current listing');
  /* a typed commit chosen through vc-write-choose: the plan still asks, and apply does not authorize it */
  ed.eval(`(define-command (test-choose) (interactive)
      (let* ((view (current-buffer)) (t (vc-write-choose view 'commit "Fix up")) (plan (vc-write-prepare view 'git-commit-fixup (list t) '())))
        (set! git-test--question (%vc-write-question plan))
        (git--said view 'hostile (vc-write-commit! plan 'apply))))
    (define git-test--question #f)
    (set-command-cooperative! 'test-choose) (global-set-key "<f19>" 'test-choose)`);
  noKind();
  await keys('<f19>');
  await until(() => !!E.mini, 'the prompt');
  await ed.type('HEAD~1\n');
  await until(() => lastKind() !== false, 'the outcome');
  assert.equal(ed.eval('git-test--question'), `Commit the staged changes as a fixup of ${short(dir, 'HEAD~1')} first, the commit HEAD~1 names?`);
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), 'The decision does not authorize this plan');
  assert.equal(commits().length, n);
  assert.deepEqual(staged(dir), ['a.txt']);
});

/* ---------- second readers' findings ---------- */
test('the message buffer left for another buffer and come back to: a fresh C-c C-c there commits', async () => {
  const dir = repoOf('come-back'), name = '*git-commit: come-back*';
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir);
  const status = E.current;
  await keys('c c');
  const b = await messageBuffer(name);
  b.text = 'Came back\n';
  await keys('C-x b'); await ed.type(status.name + '\n'); await Ed.whenIdle();
  assert.equal(E.current, status);
  await keys('C-x b'); await ed.type(name + '\n'); await Ed.whenIdle();
  assert.equal(E.current, b);
  const m = marked();
  await keys('C-c C-c');
  await until(() => !proc.running().length && since(m).length > 0 && /^\[main [0-9a-f]+\] Came back$/.test(lastMessage()), 'the commit');
  assert.equal(messages(dir)[0], 'Came back\n');
});

test('git\'s own refusal with no hook to run is git\'s, not a hook\'s: c a back to the parent\'s content, c w of an empty commit', async () => {
  const dir = repoOf('own-refusal');
  stage(dir, 'b.txt', 'b\n'); git(dir, 'commit', '-qm', 'add b');
  git(dir, 'rm', '-q', '--cached', 'b.txt');
  const head = rev(dir, 'HEAD');
  await statusOf(dir);
  await keys('c a');
  await finish((await messageBuffer('*git-commit: own-refusal*')).text, /^process-error: /);
  assert.match(lastMessage(), /^process-error: git commit failed \(exit 1\): .*; HEAD unchanged; the message is kept for the next c a \(see \*vc-process\*\)$/);
  git(dir, 'reset', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'empty');
  const empty = rev(dir, 'HEAD');
  assert.equal(rev(dir, 'HEAD^{tree}'), rev(dir, 'HEAD~1^{tree}'), 'an empty commit');
  assert.notEqual(empty, head);
  await statusOf(dir);
  await keys('c w');
  await finish('Empty, reworded\n', /^process-error: /);
  assert.match(lastMessage(), /^process-error: git commit failed \(exit 1\): .*; HEAD unchanged; the message is kept for the next c w \(see \*vc-process\*\)$/);
  assert.equal(rev(dir, 'HEAD'), empty);
});

test('c f on a commit\'s line in the log fixes it up, unasked', async () => {
  const dir = repoOf('log-fixup');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  stage(dir, 'a.txt', 'fix\n');
  await statusOf(dir);
  await keys('l l');
  const row = `${short(dir, 'HEAD~1')} `;
  await until(() => E.current.mode === 'git-log-mode' && !!lines().find(l => l.startsWith(row)) && !proc.running().length, 'the log');
  goTo(lines().find(l => l.startsWith(row))!);
  const n = commits().length, m = marked();
  await keys('c f');
  assert.equal(E.prompt, null, 'nothing asked');
  assert.ok(!E.mini, 'nothing read');
  await until(() => commits().length > n && !proc.running().length && since(m).length > 0 && /fixup! first$/.test(lastMessage()), 'the fixup');
  assert.equal(messages(dir)[0], 'fixup! first\n');
});

test('the status view killed while c f runs in the background: the commit runs to its end and is said', async () => {
  const dir = repoOf('killed-fixup'), flag = path.join(dir, '.git', 'go');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  hook(dir, 'pre-commit', `while [ ! -e '${flag}' ]; do sleep 0.05; done\n`);
  stage(dir, 'a.txt', 'fix\n');
  await statusOf(dir);
  const status = E.current;
  goTo(`${short(dir, 'HEAD~1')} first`);
  const m = marked(), n = proc.calls.length;
  await keys('c f');
  /* (the fixture's commits are the same in every repository: only a call made since counts) */
  await until(() => proc.calls.slice(n).some(c => c.argv.includes('--fixup=' + rev(dir, 'HEAD~1'))) && proc.running().length > 0, 'git commit running');
  ed.L.call('kill-buffer', [status]);
  fs.writeFileSync(flag, '');
  await until(() => !proc.running().length && /fixup! first$/.test(lastMessage()) && since(m).length > 0, 'the outcome');
  assert.match(lastMessage(), /^\[main [0-9a-f]+\] fixup! first$/);
  assert.equal(messages(dir)[0], 'fixup! first\n');
});

test('a commit target the reset reader issued for a revision typed is asked about by c f', async () => {
  const dir = repoOf('reset-read-fixup');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'third');
  stage(dir, 'a.txt', 'fix\n');
  await statusOf(dir);
  ed.eval(`(define-command (test-reset-read-fixup) (interactive)
      (let* ((view (current-buffer)) (read (%git-ref-read view 'reset-soft)))
        (git--said view 'fixup (vc-write-run view 'git-commit-fixup (car read) '()))))
    (set-command-cooperative! 'test-reset-read-fixup) (global-set-key "<f20>" 'test-reset-read-fixup)`);
  const n = commits().length;
  await keys('<f20>');
  await until(() => !!E.mini, 'the reset prompt');
  await ed.type('main~2\n');
  await until(() => !!E.prompt || commits().length > n, 'a question or a commit');
  await question(`Commit the staged changes as a fixup of ${short(dir, 'HEAD~2')} first?`);
  noKind();
  await keys('n');
  await until(() => lastKind() === 'declined', 'n');
  assert.equal(commits().length, n);
  assert.deepEqual(staged(dir), ['a.txt']);
});

test('hooks and the message: c w runs none, trusted or not; a hook that changed the message of c c is said', async () => {
  const dir = repoOf('message-hook'), ran = path.join(dir, '.git', 'ran');
  hook(dir, 'prepare-commit-msg', `touch '${ran}'\necho replaced > "$1"\n`);
  await statusOf(dir);
  await keys('c w');
  await finish('Reworded as approved\n', /^\[main [0-9a-f]+\] /);
  assert.equal(messages(dir)[0], 'Reworded as approved\n');
  assert.equal(fs.existsSync(ran), false, 'no hook ran');
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir);
  await keys('c c');
  await finish('Approved\n', /hook/);
  assert.equal(messages(dir)[0], 'replaced\n');
  assert.match(lastMessage(), /^\[main [0-9a-f]+\] replaced; git stored another message than the one written: a hook changed it/);
  /* untrusted: c w asks nothing about trust, and runs no hook */
  const untrusted = repoOf('message-hook-untrusted', false), ran2 = path.join(untrusted, '.git', 'ran');
  hook(untrusted, 'prepare-commit-msg', `touch '${ran2}'\necho replaced > "$1"\n`);
  await statusOf(untrusted);
  await keys('c w');
  (await messageBuffer('*git-commit: message-hook-untrusted*')).text = 'Untrusted reword\n';
  await keys('C-c C-c');
  await until(() => !!E.prompt || messages(untrusted)[0] === 'Untrusted reword\n', 'the reword or a question');
  assert.equal(E.prompt, null, 'no trust question');
  await until(() => !proc.running().length, 'the end');
  assert.equal(fs.existsSync(ran2), false);
  assert.equal(Ed.proc.projectTrusted(untrusted), false);
});

test('a fixup with commit.cleanup=verbatim set is not said to have had its message changed; c w in a linked worktree runs none of the common hooks', async () => {
  const dir = repoOf('fixup-verbatim');
  git(dir, 'config', 'commit.cleanup', 'verbatim');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  stage(dir, 'a.txt', 'fixed\n');
  await statusOf(dir);
  goTo(`${short(dir, 'HEAD~1')} first`);
  await keys('c f');
  await until(() => !proc.running().length && /^\[main [0-9a-f]+\] fixup! first/.test(lastMessage()), 'the fixup');
  assert.match(lastMessage(), /^\[main [0-9a-f]+\] fixup! first$/);
  const linked = path.join(path.dirname(dir), 'fixup-verbatim-linked'), ran = path.join(dir, '.git', 'ran');
  git(dir, 'worktree', 'add', '-q', '-b', 'side', linked);
  hook(dir, 'prepare-commit-msg', `touch '${ran}'\necho replaced > "$1"\n`);
  Ed.host.storage.set('project-trust:' + linked, 'yes');
  await statusOf(linked);
  await keys('c w');
  await finish('Reworded in the linked worktree\n', /^\[side [0-9a-f]+\] /);
  assert.equal(messages(linked)[0], 'Reworded in the linked worktree\n');
  assert.equal(fs.existsSync(ran), false, 'no hook ran');
});

test('an amend or reword of a commit another moved the branch from, at the same parents, as git started: unknown, not done', async () => {
  const dir = repoOf('amend-swapped');
  stage(dir, 'b.txt', 'b\n'); git(dir, 'commit', '-qm', 'witnessed');
  const witnessed = rev(dir, 'HEAD');
  for (const k of ['c w', 'c a']) {
    await statusOf(dir);
    await keys(k);
    await messageBuffer('*git-commit: amend-swapped*');
    spawning = argv => {
      if (!argv.includes('--amend')) return;
      spawning = null;
      git(dir, 'update-ref', 'refs/heads/main', git(dir, 'commit-tree', '-p', 'HEAD~1', '-m', 'swapped in', 'HEAD^{tree}').trim());
    };
    try { await finish('Rewritten\n', /^(process-error: )?\[/); } finally { spawning = null; }
    assert.deepEqual(git(dir, 'log', '-1', '--format=%P').trim(), rev(dir, witnessed + '~1'), `${k}: the same parents`);
    assert.match(lastMessage(), /^process-error: \[main [0-9a-f]+\] Rewritten, but /, k);
    git(dir, 'update-ref', 'refs/heads/main', witnessed);
  }
});

test('concluding a merge: its merge heads are witnessed whole, and the parents checked after', async () => {
  const dir = repoOf('merge-heads');
  const side = (name: string) => { git(dir, 'switch', '-qc', name, 'main'); git(dir, 'commit', '-q', '--allow-empty', '-m', name); const o = rev(dir, 'HEAD'); git(dir, 'switch', '-q', 'main'); return o; };
  const b = side('b'), c = side('c'), d = side('d');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'main moved on');
  const merging = (...heads: string[]) => fs.writeFileSync(path.join(dir, '.git/MERGE_HEAD'), heads.map(h => h + '\n').join(''));
  fs.writeFileSync(path.join(dir, '.git/MERGE_MSG'), 'Merge\n');
  stage(dir, 'a.txt', 'merged\n');
  merging(b, c);
  await statusOf(dir);
  await keys('c c'); await messageBuffer('*git-commit: merge-heads*');
  merging(b, d);
  const n = commits().length;
  await finish('Merge b and c\n', /^HEAD changed since c c read it/);
  assert.equal(commits().length, n, 'another merge with the same first head is stale');
  /* changed as git starts: the parents say so */
  merging(b, c);
  await statusOf(dir);
  await keys('c c'); await messageBuffer('*git-commit: merge-heads*');
  spawning = argv => { if (argv.includes('commit')) { spawning = null; merging(b, d); } };
  try { await finish('Merge b and c\n', /^process-error: /); } finally { spawning = null; }
  assert.match(lastMessage(), /^process-error: \[main [0-9a-f]+\] Merge b and c, but .*not .*as planned/);
  assert.deepEqual(git(dir, 'log', '-1', '--format=%P').trim().split(' ').slice(1), [b, d]);
});

test('a published commit\'s ref whose name is not UTF-8 is not named by another\'s: refused', async () => {
  const dir = repoOf('published-bytes');
  const remotes = path.join(dir, '.git', 'refs', 'remotes', 'o');
  fs.mkdirSync(remotes, { recursive: true });
  fs.writeFileSync(Buffer.concat([Buffer.from(remotes + path.sep), Buffer.of(0x62, 0xff)]), rev(dir, 'HEAD') + '\n');
  /* a ref holding an unrelated commit, whose name is what o/b\xff decodes to lossily */
  fs.writeFileSync(path.join(remotes, 'b\u{fffd}'), git(dir, 'commit-tree', '-m', 'unrelated', 'HEAD^{tree}').trim() + '\n');
  await statusOf(dir);
  noKind();
  await keys('c a');
  await until(() => lastKind() !== false || !!E.prompt, 'the outcome');
  assert.equal(E.prompt, null, 'no question naming o/b\u{fffd}');
  assert.equal(lastKind(), 'refused');
  assert.match(lastMessage(), /not UTF-8/);
});

test('a kept message of a new commit is offered on the branch it was written on, not on another', async () => {
  const dir = repoOf('kept-branch'), name = '*git-commit: kept-branch*';
  stage(dir, 'a.txt', 'changed\n');
  await statusOf(dir);
  await keys('c c'); await messageBuffer(name);
  git(dir, 'switch', '-q', '-c', 'other');
  await finish('Written on main\n', /^HEAD changed since c c read it/);
  await statusOf(dir);
  await keys('c c');
  assert.ok((await messageBuffer(name)).text.startsWith('\n\n# Committing on branch other'), E.current.text);
  await keys('C-c C-k');
  git(dir, 'switch', '-q', 'main');
  await statusOf(dir);
  await keys('c c');
  assert.ok((await messageBuffer(name)).text.startsWith('Written on main\n\n# Committing on branch main'), E.current.text);
  await keys('C-c C-k');
});
