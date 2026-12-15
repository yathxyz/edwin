// Committing from git's status buffer (src/vc-git.ts: c c, c a, c w and c f) in the headless runtime, with real
// git from PATH through Ed.proc over fake-proc.mts's host.proc, in throwaway repositories under a throwaway HOME;
// host.files is node:fs, as host-native.ts has it. After each command the log (`git log`) and the index are
// compared with what the command must leave.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-commit.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';
import { afterReplay, installVcPathIdentities } from './vc-test-helpers.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-commit-')));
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
/* The log, newest first: each commit's whole message, and what it changed. */
const messages = (cwd: string) => git(cwd, 'log', '--format=%B%x00').split('\0\n').filter(m => m).map(m => m.replace(/^\n/, ''));
const changed = (cwd: string, rev = 'HEAD') => git(cwd, 'show', '--format=', '--name-only', rev).split('\n').filter(l => l).sort();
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
const commits = () => proc.calls.filter(c => c.argv.includes('commit'));
/* The message buffer open, its text as the user leaves it (comment lines may stay: they are left out), then C-c C-c
   and the commit's end awaited: the status buffer back. */
const messageBuffer = async (name: string) => { await until(() => E.current.mode === 'vc-message-mode', 'the message buffer'); assert.equal(E.current.name, name); return E.current; };
const finish = async (text: string) => {
  const n = commits().length, said = Ed.getBuffer("*Messages*").text.length;
  E.current.text = text;
  await keys("C-c C-c");
  await until(() => commits().length > n && !proc.running().length && Ed.getBuffer("*Messages*").text.length > said && /^(\[|process-error: git commit failed)/.test(lastMessage()), "the commit");
};

/* ---------- the fixture ---------- */
const work = mkdir('work');
git(work, 'init', '-q', '-b', 'main');
write(path.join(work, 'a.txt'), 'a\n');
write(path.join(work, 'b.txt'), 'b\n');
git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'first');
const NAME = '*git-commit: work*';
Ed.host.storage.set('project-trust:' + work, 'yes');

test('c c commits what is staged, with the message written in its buffer, on standard input', async () => {
  write(path.join(work, 'a.txt'), 'A\n');
  write(path.join(work, 'b.txt'), 'B\n');
  git(work, 'add', 'a.txt');
  visit(path.join(work, 'a.txt'));
  await keys('SPC g g');
  assert.equal(E.current.mode, 'git-status-mode');
  await keys('c c');
  const b = await messageBuffer(NAME);
  assert.equal(b.text, `\n\n# Committing on branch main in ${work}.\n# C-c C-c commits, C-c C-k aborts. Lines starting with # are left out.\n#\n# Changes to be committed:\n#\tmodified:   a.txt\n`);
  assert.equal(b.pt, 0);
  await finish('Change a\n\nThe body,  kept as written.\n#  a comment\n' + b.text);
  assert.deepEqual(messages(work), ['Change a\n\nThe body,  kept as written.\n', 'first\n']);
  assert.deepEqual(changed(work), ['a.txt'], 'only the staged change');
  assert.equal(read(path.join(work, 'b.txt')), 'B\n');
  assert.deepEqual(staged(work), []);
  assert.match(lastMessage(), /^\[main [0-9a-f]{7,}\] Change a$/);
  assert.ok(!E.current.text.includes('Staged changes'), 'the status read again');
  /* the message on standard input, never in the argv; commit keeps its hooks, the reads do not */
  const c = commits().at(-1)!;
  assert.deepEqual(c.argv.slice(c.argv.indexOf('commit')), ['commit', '--cleanup=verbatim', '-F', '-']);
  assert.ok(!c.argv.some(a => a.includes('Change a')));
  assert.ok(!c.argv.includes('core.hooksPath=/dev/null'), 'commit keeps the hooks');
  assert.ok(Ed.getBuffer('*vc-process*').text.includes('commit --cleanup=verbatim -F -'));
  assert.equal(Ed.getBuffer(NAME), null, 'the message buffer gone');
});

test('c a amends: the last message to edit, the staged changes taken as well', async () => {
  git(work, 'add', 'b.txt');
  await keys('g r');
  await keys('c a');
  const b = await messageBuffer(NAME);
  const head = git(work, 'rev-parse', '--short', 'HEAD').trim();
  assert.equal(b.text, `Change a\n\nThe body,  kept as written.\n\n# Amending ${head} Change a on branch main in ${work}.\n# C-c C-c commits, C-c C-k aborts. Lines starting with # are left out.\n#\n# Staged changes it takes as well:\n#\tmodified:   b.txt\n`);
  await finish(b.text.replace('Change a', 'Change a and b'));
  assert.deepEqual(messages(work), ['Change a and b\n\nThe body,  kept as written.\n', 'first\n']);
  assert.deepEqual(changed(work), ['a.txt', 'b.txt']);
  assert.deepEqual(staged(work), []);
  assert.deepEqual(commits().at(-1)!.argv.slice(-4), ['--amend', '--cleanup=verbatim', '-F', '-']);
});

test('c w rewords the last commit alone: the staged changes stay staged, no pre-commit or commit-msg hook runs; c f fixes up with the hooks', async () => {
  const marker = path.join(root, 'commit-msg-ran'), pre = path.join(root, 'pre-commit-ran');
  for (const [hook, m] of [['commit-msg', marker], ['pre-commit', pre]]) {
    write(path.join(work, '.git/hooks', hook), `#!/bin/sh\ntouch '${m}'\n`);
    fs.chmodSync(path.join(work, '.git/hooks', hook), 0o755);
  }
  write(path.join(work, 'a.txt'), 'AA\n');
  git(work, 'add', 'a.txt');
  const tree = git(work, 'rev-parse', 'HEAD^{tree}');
  await keys('g r');
  const status = E.current;
  await keys('c w');
  const b = await messageBuffer(NAME);
  assert.match(b.text, /^Change a and b\n\nThe body, {2}kept as written\.\n\n# Rewording [0-9a-f]+ Change a and b on branch main in .*\n# C-c C-c commits, C-c C-k aborts\. Lines starting with # are left out\.\n# Only the message changes: the staged changes stay staged, and no pre-commit or commit-msg hook runs\.\n$/);
  // Hold the final check only after the new rows have been drawn. The
  // commit's result message does not promise that those rows are actionable.
  const matches = Ed.worktreeIndexMatches, release = Promise.withResolvers<void>();
  let postcheck = false;
  Ed.worktreeIndexMatches = async (...args: unknown[]) => {
    if (!postcheck && /^\S+ Reworded$/m.test(status.text)) {
      postcheck = true;
      await release.promise;
    }
    return matches(...args);
  };
  const first = git(work, 'rev-parse', '--short', 'HEAD~1').trim(), row = `${first} first`;
  try {
    await Promise.all([finish('Reworded\n'), (async () => {
      await until(() => postcheck && E.current === status && lines().includes(row), 'the displayed reworded status');
      const verified = Ed.vcDisplayCheck(status);
      assert.ok(verified, 'the new rows are displayed but not yet verified');
      release.resolve();
      await verified;
    })()]);
  } finally { release.resolve(); Ed.worktreeIndexMatches = matches; }
  assert.deepEqual(messages(work), ['Reworded\n', 'first\n']);
  assert.equal(git(work, 'rev-parse', 'HEAD^{tree}'), tree, 'the tree as it was');
  assert.deepEqual(staged(work), ['a.txt'], 'still staged');
  assert.equal(fs.existsSync(marker), false, 'reword runs no commit-msg hook');
  assert.equal(fs.existsSync(pre), false, 'nor pre-commit');
  assert.deepEqual(commits().at(-1)!.argv.slice(-6), ['--amend', '--only', '--no-verify', '--cleanup=verbatim', '-F', '-']);
  /* c f on the first commit's line in Recent commits: fixup! first, the staged change in it, the hook run */
  goTo(row);
  const n = commits().length;
  await keys('c f');
  await until(() => commits().length > n && !proc.running().length && lines().includes(`${git(work, 'rev-parse', '--short', 'HEAD').trim()} fixup! first`), 'the fixup');
  assert.deepEqual(messages(work), ['fixup! first\n', 'Reworded\n', 'first\n']);
  assert.deepEqual(changed(work), ['a.txt']);
  assert.equal(read(path.join(work, 'a.txt')), 'AA\n');
  assert.equal(fs.existsSync(marker), true, 'the fixup ran the commit-msg hook');
  assert.equal(fs.existsSync(pre), true, 'and pre-commit');
  assert.equal(commits().at(-1)!.argv.at(-1), '--fixup=' + git(work, 'rev-parse', 'HEAD~2').trim());
  for (const hook of ['commit-msg', 'pre-commit']) fs.rmSync(path.join(work, '.git/hooks', hook));
});

test('c f elsewhere asks for the commit: HEAD by default; what is typed is never a switch', async () => {
  write(path.join(work, 'b.txt'), 'BB\n');
  git(work, 'add', 'b.txt');
  visit(path.join(work, 'b.txt'));
  const n = commits().length;
  await keys('M-x'); await ed.type('git-commit-fixup\n'); await Ed.whenIdle();
  assert.equal(E.mini?.prompt, 'Fix up commit (HEAD): ');
  await ed.type('--amend\n'); await Ed.whenIdle();
  await until(() => /Not a commit: --amend/.test(lastMessage()), 'the refusal');
  assert.equal(commits().length, n, 'no commit');
  await keys('M-x'); await ed.type('git-commit-fixup\n'); await Ed.whenIdle();
  await keys('RET');
  await until(() => commits().length > n && !proc.running().length, 'the fixup');
  assert.deepEqual(messages(work).slice(0, 2), ['fixup! fixup! first\n', 'fixup! first\n']);
  assert.deepEqual(changed(work), ['b.txt']);
});

test('a commit a hook refuses: git\'s words said, the message kept for the next c c', async () => {
  write(path.join(work, '.git/hooks/pre-commit'), '#!/bin/sh\necho "not today" >&2\nexit 1\n');
  fs.chmodSync(path.join(work, '.git/hooks/pre-commit'), 0o755);
  write(path.join(work, 'a.txt'), 'AAA\n');
  git(work, 'add', 'a.txt');
  const head = git(work, 'rev-parse', 'HEAD');
  await keys('SPC g g');
  await keys('c c');
  await messageBuffer(NAME);
  await finish('Kept message\n\nIts body.\n');
  assert.match(lastMessage(), /^process-error: git commit failed \(exit 1\): not today; the message is kept for the next commit \(see \*vc-process\*\)$/);
  assert.equal(git(work, 'rev-parse', 'HEAD'), head, 'no commit');
  assert.deepEqual(staged(work), ['a.txt']);
  fs.rmSync(path.join(work, '.git/hooks/pre-commit'));
  await keys('c c');
  const b = await messageBuffer(NAME);
  assert.ok(b.text.startsWith('Kept message\n\nIts body.\n\n# Committing on branch main'), b.text);
  await finish(b.text);
  assert.equal(messages(work)[0], 'Kept message\n\nIts body.\n');
  /* used: the next c c starts empty */
  write(path.join(work, 'a.txt'), 'A4\n'); git(work, 'add', 'a.txt');
  await keys('g r');
  await keys('c c');
  const fresh = await messageBuffer(NAME);
  assert.ok(fresh.text.startsWith('\n\n# Committing'));
  const pending = fresh.vcMessage, reply = pending.done;
  let aborted: string | null | undefined;
  pending.done = (msg: string | null) => { aborted = msg; reply(msg); };
  const m = commits().length;
  await keys('C-c C-k');
  assert.equal(lastMessage(), 'Message aborted');
  assert.equal(Ed.getBuffer(NAME), null);
  assert.equal(aborted, null, 'C-c C-k hands back no commit message');
  assert.equal(commits().length, m, 'C-c C-k: no commit started');
  git(work, 'reset', '-q');
});

test('a hook that prints megabytes: the commit is not cut short; refused, its last line is said', async () => {
  const hook = path.join(work, '.git/hooks/pre-commit');
  const verbose = (exit: number, last: string) => {
    write(hook, `#!/bin/sh\nhead -c 3000000 /dev/zero | tr '\\000' x\necho\necho '${last}'\nexit ${exit}\n`);
    fs.chmodSync(hook, 0o755);
  };
  write(path.join(work, 'a.txt'), 'verbose\n'); git(work, 'add', 'a.txt');
  verbose(1, 'lint failed after all that');
  const head = git(work, 'rev-parse', 'HEAD');
  await keys('SPC g g');
  await keys('c c');
  await messageBuffer(NAME);
  await finish('Verbose\n');
  assert.match(lastMessage(), /^process-error: git commit failed \(exit 1\): lint failed after all that; the message is kept for the next commit/);
  assert.equal(git(work, 'rev-parse', 'HEAD'), head, 'no commit');
  verbose(0, 'lint passed');
  await keys('c c');
  const b = await messageBuffer(NAME);
  await finish(b.text);
  assert.match(lastMessage(), /^\[main [0-9a-f]{7,}\] Verbose$/);
  assert.equal(messages(work)[0], 'Verbose\n');
  assert.deepEqual(changed(work), ['a.txt']);
  fs.rmSync(hook);
});

test('save first: the changed buffers of the repository are offered, one question; n commits what the files hold', async () => {
  const outside = mkdir('outside');
  const other = visit(path.join(outside, 'o.txt'));
  other.text = 'not asked about\n'; other.modified = true;
  write(path.join(work, 'b.txt'), 'B5\n'); git(work, 'add', 'b.txt');
  const a = visit(path.join(work, 'a.txt'));
  a.text = 'saved\n'; a.modified = true;
  await keys('SPC g g');
  const diskBefore = read(path.join(work, 'a.txt'));
  await keys('c c');
  Ed.replayMacro(['y'], 1);
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.equal(read(path.join(work, 'a.txt')), diskBefore, 'the replay did not save');
  assert.equal(Ed.getBuffer(NAME), null);
  await keys('c c');
  assert.equal(E.prompt, 'Save a.txt before committing? (y or n) ');
  await keys('y');
  await messageBuffer(NAME);
  assert.equal(read(path.join(work, 'a.txt')), 'saved\n');
  assert.equal(a.modified, false);
  assert.equal(fs.existsSync(path.join(outside, 'o.txt')), false, 'a buffer outside the repository is left');
  await keys('C-c C-k');
  a.text = 'not saved\n'; a.modified = true;
  const c = visit(path.join(work, 'c.txt'));
  c.text = 'c\n'; c.modified = true;
  await keys('SPC g g');
  await keys('c c');
  assert.equal(E.prompt, 'Save c.txt, a.txt before committing? (y or n) ');
  await keys('n');
  await messageBuffer(NAME);
  await finish('B5\n');
  assert.deepEqual(changed(work), ['b.txt']);
  assert.equal(read(path.join(work, 'a.txt')), 'saved\n');
  assert.equal(fs.existsSync(path.join(work, 'c.txt')), false);
  for (const b of [a, c, other]) Ed.closeServerBuffer(b);
});

test('refused before any message is written: nothing staged, a conflict, no commit yet, a jj workspace, the image\'s replay', async () => {
  await keys('SPC g g');
  const n = commits().length;
  for (const k of ['c c', 'c f']) {
    await keys(k);
    assert.equal(lastMessage(), 'Nothing staged: stage changes with s first', k);
  }
  assert.equal(Ed.getBuffer(NAME), null);

  const fresh = mkdir('fresh');
  git(fresh, 'init', '-q', '-b', 'trunk');
  write(path.join(fresh, 'f.txt'), 'f\n'); git(fresh, 'add', 'f.txt');
  visit(path.join(fresh, 'f.txt'));
  await keys('SPC g g');
  await keys('c a');
  assert.equal(lastMessage(), 'No commit yet: nothing to amend');
  await keys('c w');
  assert.equal(lastMessage(), 'No commit yet: nothing to reword');
  await keys('c f');
  assert.equal(lastMessage(), 'No commit yet: nothing to fix up');
  assert.equal(commits().length, n);
  /* the first commit */
  await keys('c c');
  const b = await messageBuffer('*git-commit: fresh*');
  assert.match(b.text, /^\n\n# Committing on branch trunk in .*fresh\.\n/);
  await finish('Start\n');
  assert.deepEqual(messages(fresh), ['Start\n']);

  const cf = mkdir('conflict');
  git(cf, 'init', '-q', '-b', 'main');
  write(path.join(cf, 'c.txt'), 'base\n'); git(cf, 'add', '.'); git(cf, 'commit', '-q', '-m', 'base');
  git(cf, 'checkout', '-q', '-b', 'side'); write(path.join(cf, 'c.txt'), 'side\n'); git(cf, 'commit', '-q', '-am', 'side');
  git(cf, 'checkout', '-q', 'main'); write(path.join(cf, 'c.txt'), 'main\n'); git(cf, 'commit', '-q', '-am', 'main');
  git(cf, 'merge', '-q', 'side');
  visit(path.join(cf, 'c.txt'));
  await keys('SPC g g');
  await keys('c c');
  assert.equal(lastMessage(), '1 conflicted file: resolve and stage it first');

  const jj = mkdir('jj');
  fs.mkdirSync(path.join(jj, '.jj'));
  visit(path.join(jj, 'x.txt'));
  await keys('M-x'); await ed.type('git-commit\n'); await Ed.whenIdle();
  assert.equal(lastMessage(), `${jj} is a jj workspace: describe its change with jj, or commit from SPC g G's status buffer`);

  const m = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => { for (const c of ['git-commit', 'git-commit-amend', 'git-commit-reword', 'git-commit-fixup']) ps.push(ed.L.call(c, [])); });
  for (const p of ps) { let e: unknown = null; try { await p; } catch (x) { e = x; } assert.match(String(Ed.errorText(e)), /while the image replays/); }
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, m, 'no child started');
});

test('amend and reword do not write after the symbolic HEAD or the commit OID changes', async () => {
  const dir = mkdir('rewrite-stale');
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt'); git(dir, 'commit', '-q', '-m', 'first');
  const old = git(dir, 'rev-parse', 'HEAD').trim();
  visit(path.join(dir, 'a.txt')); await keys('SPC g g');

  await keys('c a'); await messageBuffer('*git-commit: rewrite-stale*');
  git(dir, 'switch', '-q', '-c', 'other');
  const afterSwitch = commits().length;
  E.current.text = 'Do not amend other\n';
  await keys('C-c C-c');
  await until(() => /HEAD changed since this message was opened/.test(lastMessage()), 'the stale amend refusal');
  assert.equal(commits().length, afterSwitch, 'a ref change with the same OID prevents the write');
  assert.equal(git(dir, 'rev-parse', 'refs/heads/other').trim(), old);
  assert.equal(git(dir, 'rev-parse', 'refs/heads/main').trim(), old);
  assert.equal(E.current.mode, 'vc-message-mode', 'no text is lost on refusal');
  await keys('C-c C-k');

  await keys('c w'); await messageBuffer('*git-commit: rewrite-stale*');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'external');
  const moved = git(dir, 'rev-parse', 'HEAD').trim(), afterMove = commits().length;
  assert.notEqual(moved, old);
  const mark = Ed.getBuffer('*Messages*').text.length;
  E.current.text = 'Do not reword external\n';
  await keys('C-c C-c');
  await until(() => Ed.getBuffer('*Messages*').text.length > mark && /HEAD changed since this message was opened/.test(lastMessage()), 'the stale reword refusal');
  assert.equal(commits().length, afterMove, 'an OID change with the same ref prevents the write');
  assert.equal(git(dir, 'rev-parse', 'HEAD').trim(), moved);
  await keys('C-c C-k');
});

test('amend and reword need separate consent for a commit known to be published', async () => {
  const dir = mkdir('rewrite-published');
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt'); git(dir, 'commit', '-q', '-m', 'first');
  visit(path.join(dir, 'a.txt')); await keys('SPC g g');
  for (const [key, subject] of [['c a', 'Amended'], ['c w', 'Reworded']]) {
    const old = git(dir, 'rev-parse', 'HEAD').trim(), n = commits().length;
    git(dir, 'update-ref', 'refs/remotes/origin/main', old);
    await keys(key); await messageBuffer('*git-commit: rewrite-published*');
    E.current.text = subject + '\n';
    const finishPublished = async () => {
      await keys('C-c C-c');
      await until(() => E.prompt === `Rewrite published commit ${old.slice(0, 7)}? (y or n) `, 'publication consent');
      assert.equal(commits().length, n, 'no write before consent');
    };
    await finishPublished();
    Ed.feedKey('y', false);
    await Ed.whenIdle();
    assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
    assert.equal(commits().length, n);
    assert.equal(E.current.text, subject + '\n');
    await finishPublished();
    await keys('n');
    await until(() => /No commit rewritten; the message is kept/.test(lastMessage()), 'the declined rewrite');
    assert.equal(git(dir, 'rev-parse', 'HEAD').trim(), old);
    assert.equal(commits().length, n);
    assert.equal(E.current.mode, 'vc-message-mode', 'declining leaves the text open');
    assert.equal(E.current.text, subject + '\n');
    await finishPublished();
    const mark = Ed.getBuffer('*Messages*').text.length;
    await keys('y');
    await until(() => commits().length === n + 1 && Ed.getBuffer('*Messages*').text.length > mark && /^\[/.test(lastMessage()), 'the approved rewrite');
    assert.equal(messages(dir)[0], subject + '\n');
    assert.notEqual(git(dir, 'rev-parse', 'HEAD').trim(), old);
    assert.equal(git(dir, 'rev-parse', 'refs/remotes/origin/main').trim(), old);
  }
});

test('incomplete HEAD verification refuses a rewrite even when the captured output looks valid', async () => {
  const dir = mkdir('rewrite-incomplete');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
  const old = git(dir, 'rev-parse', 'HEAD').trim();
  visit(path.join(dir, 'a.txt')); await keys('SPC g g');
  await keys('c w'); await messageBuffer('*git-commit: rewrite-incomplete*');
  const spawn = proc.spawn, n = commits().length;
  proc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
    on(kind, kind === 'exit' && typeof data !== 'string' && argv.includes('symbolic-ref')
      ? { ...data, stdoutComplete: false } : data);
  });
  try {
    E.current.text = 'Do not rewrite\n';
    await keys('C-c C-c');
    await until(() => /git symbolic-ref failed \(its output was incomplete\)/.test(lastMessage()), 'the incomplete verification refusal');
    assert.equal(commits().length, n);
    assert.equal(git(dir, 'rev-parse', 'HEAD').trim(), old);
  } finally { proc.spawn = spawn; }
});

test('a message partly hidden by narrowing or a closed fold is not finished: what is given is only what the person can see whole', async () => {
  const dir = mkdir('hidden-message'), file = path.join(dir, 'a.txt');
  git(dir, 'init', '-q', '-b', 'main');
  write(file, 'a\n'); git(dir, 'add', '.');
  visit(file); await keys('SPC g g'); await keys('c c');
  const b = await messageBuffer('*git-commit: hidden-message*'), n = commits().length;
  /* text put at the top, then narrowed past it */
  b.text = 'Hidden line\nShown subject\n';
  ed.eval('(save-excursion (goto-char (point-min)) (forward-line 1) (narrow-to-region (point) (point-max)))');
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'The message buffer is narrowed: widen it (C-x n w) to see the whole message, then finish');
  assert.equal(E.current, b);
  assert.equal(commits().length, n);
  ed.eval('(widen)');
  /* the hidden line under a closed fold */
  b.text = 'Shown subject\n\nHidden body\n';
  Ed.setBufferFolds(b, [{ s: b.text.indexOf('\n'), e: b.text.lastIndexOf('\n') }]);
  assert.ok(b.folds?.length, 'a closed fold');
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'The message buffer has closed folds: open them (z R) to see the whole message, then finish');
  assert.equal(commits().length, n);
  Ed.setBufferFolds(b, []);
  b.text = 'Shown subject\n';
  await keys('C-c C-c');
  await until(() => messages(dir)[0] === 'Shown subject\n', 'the commit');
});

test('fresh input: a Scheme finish asks, and replay leaves the commit message pending', async () => {
  const dir = mkdir('pending-message'), file = path.join(dir, 'a.txt');
  git(dir, 'init', '-q', '-b', 'main');
  write(file, 'a\n'); git(dir, 'add', '.');
  visit(file); await keys('SPC g g'); await keys('c c');
  const b = await messageBuffer('*git-commit: pending-message*'), n = commits().length;
  b.text = 'Pending subject\n';
  Ed.replayMacro(['C-c', 'C-c', 'y'], 1);
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.equal(E.current, b);
  assert.equal(commits().length, n);

  ed.eval(`(define-command (test-finish-pending-message) (interactive) (call-interactively 'vc-message-finish))
    (set-command-cooperative! 'test-finish-pending-message)
    (global-set-key "<f16>" 'test-finish-pending-message)`);
  const ask = async () => {
    await ed.keys('<f16>');
    if (E.prompt === null) await until(() => messages(dir).length > 0, 'the unasked finish');
    assert.equal(E.prompt, `Finish message "${b.text.trim()}"? (y or n) `);
  };
  await ask();
  await keys('n');
  assert.equal(lastMessage(), 'Message kept open');
  await ask();
  b.text = 'Edited while asking\n';
  await keys('y');
  assert.match(lastMessage(), /commit message changed while asking/);
  assert.equal(E.current, b);
  assert.equal(commits().length, n);
  await ask();
  await keys('y');
  await until(() => messages(dir)[0] === 'Edited while asking\n', 'the approved commit');
});

test('fresh input: project trust cannot be granted by typeahead or a macro', async () => {
  const dir = mkdir('trust-question'), file = path.join(dir, 'a.txt'), trust = 'project-trust:' + dir;
  git(dir, 'init', '-q', '-b', 'main');
  write(file, 'a\n'); git(dir, 'add', '.');
  visit(file);
  Ed.feedKey('<cmd:project-trust>');
  Ed.feedKey('y', true, undefined, true);
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.equal(Ed.proc.projectTrusted(dir), false);

  Ed.feedKey('<cmd:project-trust>');
  await Ed.whenIdle();
  assert.equal(E.prompt, `Trust this project to run its own tools? (${dir}) (y or n) `);
  await keys('n');
  assert.equal(lastMessage(), `Trust declined for ${dir}`);
  assert.equal(Ed.proc.projectTrusted(dir), false);

  const hook = path.join(dir, '.git/hooks/pre-commit'), ran = path.join(dir, 'ran');
  write(hook, `#!/bin/sh\ntouch '${ran}'\n`); fs.chmodSync(hook, 0o755);
  await keys('SPC g g'); await keys('c c');
  const b = await messageBuffer('*git-commit: trust-question*'), n = commits().length;
  b.text = 'With a hook\n';
  await keys('C-c C-c');
  await until(() => E.prompt === `Trust this project to run its own tools? (${dir}) (y or n) `, 'the hook trust question');
  Ed.replayMacro(['y'], 1);
  await until(() => /Confirmation requires fresh input in this frame/.test(lastMessage()) && E.prompt === null, 'the hook trust refusal');
  assert.equal(Ed.proc.projectTrusted(dir), false);
  assert.equal(commits().length, n);
  assert.equal(fs.existsSync(ran), false);

  Ed.feedKey('<cmd:project-trust>');
  await Ed.whenIdle();
  fs.renameSync(path.join(dir, '.git'), path.join(dir, '.git-old'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    await keys('y');
    assert.match(lastMessage(), /Project changed while asking for trust/);
    assert.equal(Ed.proc.projectTrusted(dir), false);
  } finally {
    fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    fs.renameSync(path.join(dir, '.git-old'), path.join(dir, '.git'));
  }
  Ed.feedKey('<cmd:project-trust>');
  await Ed.whenIdle();
  write(path.join(dir, 'build-output'), 'built\n');
  git(dir, 'status', '--porcelain');
  write(path.join(dir, '.git', 'test-lock'), '');
  await keys('y');
  assert.doesNotMatch(lastMessage(), /Project changed while asking for trust/);
  assert.equal(Ed.host.storage.get(trust), 'yes');

  Ed.host.storage.remove(trust);
  await keys('SPC g g'); await keys('c c');
  const again = await messageBuffer('*git-commit: trust-question*');
  again.text = 'With an approved hook\n';
  await keys('C-c C-c');
  await until(() => E.prompt === `Trust this project to run its own tools? (${dir}) (y or n) `, 'the hook trust question');
  write(path.join(dir, 'more-build-output'), 'built again\n');
  git(dir, 'status', '--porcelain');
  await keys('y');
  assert.equal(Ed.proc.projectTrusted(dir), true, lastMessage());
  await until(() => messages(dir)[0] === 'With an approved hook\n', 'the commit with the approved hook');
  assert.equal(fs.existsSync(ran), true);
});
