// git's status buffer (src/vc-git.ts) in the headless runtime, with real git (and jj) from PATH through Ed.proc over
// fake-proc.mts's host.proc, in throwaway repositories under a throwaway HOME; host.files.tree is node:fs, as
// host-native.ts has it. A fixture repository with every section (untracked, a conflict, unstaged and staged
// changes, a rename, a deletion, a stash, commits to pull and to push) is shown by SPC g g, and its text compared
// line by line; then folding, refresh, visiting, moving between sections, and the cases around them.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-git.test.mts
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
const { EdHistory: history } = globalThis as unknown as { EdHistory: Edwin };
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-git-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config'), { recursive: true });
/* The children inherit this process's environment: no config of the user's, git's or jj's, is read; fixed dates. */
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'JJ_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS']) delete process.env[k];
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

/* A program run directly (not through Vc), for the fixtures: a failure is no exception. */
const run = (cwd: string, prog: string, ...args: string[]) => {
  try { return execFileSync(prog, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' }); }
  catch (e) { return String((e as { stdout?: string }).stdout || ''); }
};
const git = (cwd: string, ...args: string[]) => run(cwd, 'git', ...args);
const mkdir = (...p: string[]) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const short = (cwd: string, rev: string) => git(cwd, 'rev-parse', '--short', rev).trim();

/* Use an actual visit and disk identity for worktree files. SSH and missing spellings
   are origins for resolver refusals only. */
const from = (file: string) => {
  if (!file.startsWith('/ssh:') && fs.existsSync(file)) return Ed.openLocalFile(file, true);
  const b = Ed.getBufferCreate(path.basename(file) + ' (vc-git test)'); b.file = file; Ed.setWindowBuffer(b); return b;
};
/* Ordinary interactions below use rows that are ready for a command. Tests of
   the publication boundary itself dispatch directly and hold the actual receipt read. */
const keys = async (k: string) => { await ed.keys(k); await Ed.vcDisplayCheck(E.current); };
const lines = () => E.current.text.split('\n');
const lineOf = (s: string) => { const i = lines().indexOf(s); assert.ok(i >= 0, `a line ${JSON.stringify(s)} in\n${E.current.text}`); return i + 1; };
const goTo = (s: string) => { const b = E.current; b.pt = Ed.lineStartB(b, lineOf(s)); };
const lineAtPoint = () => { const b = E.current, n = Ed.lineNoB(b, b.pt); return lines()[n - 1]; };
/* The class of each character of line N of buffer B, as the mode's lexer gives it. */
const classes = (b: Edwin, n: number) => { const s = Ed.lineStartB(b, n), e = Ed.eol(b.rope, s), lx = Ed.hooks.lexSeg(b, s, e, b.rope.slice(s, e)); return [...lx.cls].map((c: number) => lx.names[c]); };
const errorOf = async (p: Promise<unknown>) => { try { await p; } catch (e) { return Ed.errorText(e) as string; } return null; };

/* ---------- the fixture ---------- */
const up = mkdir('up.git');
git(up, 'init', '-q', '--bare', '-b', 'main');
const work = mkdir('work');
git(work, 'init', '-q', '-b', 'main');
write(path.join(work, 'a.txt'), 'one\ntwo\nthree\n');
write(path.join(work, 'del.txt'), 'gone soon\n');
write(path.join(work, 'old.txt'), 'renamed whole\n');
write(path.join(work, 'conf.txt'), 'base\n');
write(path.join(work, 'sp ace.txt'), 'first\nsecond\nthird\n');
git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'first');
git(work, 'remote', 'add', 'origin', up);
git(work, 'push', '-q', '-u', 'origin', 'main');
/* upstream moves on from another clone */
const other = path.join(root, 'other');
git(root, 'clone', '-q', up, other);
write(path.join(other, 'u.txt'), 'upstream\n');
git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'upstream change'); git(other, 'push', '-q');
git(work, 'fetch', '-q');
/* a stash */
write(path.join(work, 'a.txt'), 'stashed\n');
git(work, 'stash', 'push', '-q', '-m', 'a stash');
/* a branch and a local commit that conflict on conf.txt, merged */
git(work, 'checkout', '-q', '-b', 'side');
write(path.join(work, 'conf.txt'), 'side\n'); git(work, 'commit', '-q', '-am', 'side');
git(work, 'checkout', '-q', 'main');
write(path.join(work, 'conf.txt'), 'main\n'); git(work, 'commit', '-q', '-am', 'local change');
git(work, 'merge', '-q', 'side');
/* staged: a new file, a deletion, a rename, a change; unstaged: a change, and another on the staged file */
write(path.join(work, 'added.txt'), 'added\n'); git(work, 'add', 'added.txt');
git(work, 'rm', '-q', 'del.txt');
git(work, 'mv', 'old.txt', 'new.txt');
write(path.join(work, 'sp ace.txt'), 'first\nsecond, staged\nthird\n'); git(work, 'add', 'sp ace.txt');
write(path.join(work, 'sp ace.txt'), 'first\nsecond, staged\nthird, not\n');
write(path.join(work, 'a.txt'), 'one\nTWO\nthree\n');
/* untracked: a file and a directory */
write(path.join(work, 'untracked.txt'), 'u\n');
write(path.join(work, 'dir/x.txt'), 'x\n');

test('Git status, blame and time machine do not probe SSH files on the local host', async () => {
  const remote = '/ssh:host:/project', b = from(`${remote}/ssh-test.txt`), n = proc.calls.length;
  Ed.hooks.remoteFiles = { isPath: (p: string | null) => p?.startsWith('/ssh:'), parent: () => remote };
  const { truename, resolve } = host.files;
  host.files.truename = host.files.resolve = () => assert.fail('SSH path reached the local file system');
  try {
    assert.match(await errorOf(Ed.callWithEditorIO(ed.L.intern('git-status'), [])) ?? '', /Not in a git repository/);
    assert.throws(() => ed.eval('(git-blame)'), /not available for SSH files/);
    assert.throws(() => ed.eval('(git-timemachine)'), /not available for SSH files/);
    assert.equal(proc.calls.length, n);
  } finally {
    host.files.truename = truename; host.files.resolve = resolve;
    b.file = null; ed.L.call('kill-buffer', [b]); delete Ed.hooks.remoteFiles;
  }
});

test('SPC g g shows the sections of a repository with every kind of change', async () => {
  from(path.join(work, 'a.txt'));
  await keys('SPC g g');
  const b = E.current;
  assert.equal(b.name, '*git-status: work*');
  assert.equal(b.mode, 'git-status-mode');
  assert.equal(Ed.MODE_NAMES['git-status-mode'], 'Git Status');
  assert.ok(b.readOnly); assert.equal(b.evilState, 'motion'); assert.equal(b.modified, false); assert.equal(history.nodes(b).length, 1);
  assert.equal(b.text, [
    'Head:     main local change',
    'Merge:    origin/main upstream change',
    `Merging ${short(work, 'side')} side`,
    '',
    'Untracked files (2)',
    'dir/',
    'untracked.txt',
    '',
    'Unmerged paths (1)',
    'both modified conf.txt',
    '',
    'Unstaged changes (2)',
    'modified   a.txt…',
    'modified   sp ace.txt…',
    '',
    'Staged changes (4)',
    'new file   added.txt…',
    'deleted    del.txt…',
    'renamed    old.txt -> new.txt',
    'modified   sp ace.txt…',
    '',
    'Stashes (1)…',
    '',
    'Unpulled from origin/main (1)',
    `${short(work, 'origin/main')} upstream change`,
    '',
    `Unpushed to origin/main (1)`,
    `${short(work, 'main')} local change`,
    '',
  ].join('\n'));
  assert.equal(b.pt, 0, 'point at the start');
  /* Only Git's status, patch, history and membership reads: no supplemental pathname-based byte read. */
  const subs = proc.calls.map(c => c.argv[c.argv.findIndex((a: string, i: number) => i > 0 && !a.startsWith('-') && c.argv[i - 1] !== '-c')]);
  assert.deepEqual([...new Set(subs)].sort(), ['config', 'diff', 'grep', 'log', 'ls-files', 'rev-parse', 'status', 'symbolic-ref']);
  for (const c of proc.calls) {
    assert.ok(c.argv.includes('core.hooksPath=/dev/null') && (c.argv.includes('config') || c.argv.includes('--no-lazy-fetch')), c.argv.join(' '));
  }
  /* faces: a section heading, the head's branch and upstream, a label, a hash */
  assert.deepEqual(new Set(classes(b, lineOf('Untracked files (2)'))), new Set(['git-section']));
  assert.deepEqual(classes(b, 1).slice(0, 14), [...Array(5).fill('git-dim'), ...Array(5).fill(''), ...Array(4).fill('git-branch')]);
  assert.deepEqual(new Set(classes(b, 2).slice(10, 21)), new Set(['git-remote']));
  assert.deepEqual(new Set(classes(b, lineOf('modified   a.txt…')).slice(0, 8)), new Set(['git-dim']));
  const hash = short(work, 'main');
  assert.deepEqual(new Set(classes(b, lineOf(`${hash} local change`)).slice(0, hash.length)), new Set(['git-hash']));
});

test('TAB folds and unfolds: a file\'s hunks, a hunk, a section; the stashes', async () => {
  const b = E.current;
  goTo('modified   a.txt…');
  await keys('TAB');
  const at = lineOf('modified   a.txt');
  assert.deepEqual(lines().slice(at - 1, at + 6), ['modified   a.txt', '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three', 'modified   sp ace.txt…']);
  assert.equal(lineAtPoint(), 'modified   a.txt', 'point stays on the file');
  assert.deepEqual(new Set(classes(b, at + 1)), new Set(['git-hunk']));
  assert.deepEqual(classes(b, at + 3), ['git-removed', 'git-removed', 'git-removed', 'git-removed']);
  assert.deepEqual(classes(b, at + 4), ['git-added', 'git-added', 'git-added', 'git-added']);
  /* a hunk line folds its hunk, point to the hunk's heading */
  goTo('+TWO');
  await keys('TAB');
  assert.deepEqual(lines().slice(at - 1, at + 2), ['modified   a.txt', '@@ -1,3 +1,3 @@…', 'modified   sp ace.txt…']);
  assert.equal(lineAtPoint(), '@@ -1,3 +1,3 @@…');
  await keys('TAB');
  assert.equal(lines()[at + 1], ' one', 'unfolded again');
  /* a whole section */
  goTo('Untracked files (2)');
  await keys('TAB');
  assert.deepEqual(lines().slice(4, 6), ['Untracked files (2)…', '']);
  await keys('TAB');
  assert.deepEqual(lines().slice(4, 7), ['Untracked files (2)', 'dir/', 'untracked.txt']);
  /* a section folded and unfolded again shows its files as they were: a.txt still unfolded */
  goTo('Unstaged changes (2)');
  await keys('TAB');
  await keys('g r');
  assert.equal(lineAtPoint(), 'Unstaged changes (2)…');
  await keys('TAB');
  assert.deepEqual(lines().slice(at - 1, at + 1), ['modified   a.txt', '@@ -1,3 +1,3 @@'], 'its folds kept under the folded section, through a refresh');
  goTo('Stashes (1)…');
  await keys('TAB');
  assert.deepEqual(lines().slice(lineOf('Stashes (1)') - 1, lineOf('Stashes (1)') + 1), ['Stashes (1)', 'stash@{0} On main: a stash']);
  await keys('TAB');
  /* a line with nothing under it */
  const text = b.text;
  for (const l of ['renamed    old.txt -> new.txt', 'Head:     main local change', '']) {
    goTo(l);
    await keys('TAB');
    assert.equal(b.text, text); assert.equal(lastMessage(), 'Nothing to fold here');
  }
});

test('%git-sections and %git-section-toggle!: indices of this drawing only; a hostile caller is refused', async () => {
  const b = E.current, text = b.text;
  /* the drawing: each section by index, its heading line and position, its parent's index; no key or path */
  goTo('Untracked files (2)');
  const [token, line, at, all] = ed.eval('(%git-sections)') as [unknown, number, number, [number, number, number | false, boolean, boolean, number][]];
  assert.equal(line, lineOf('Untracked files (2)') - 1);
  assert.deepEqual(all[at], [line, line + 3, false, true, false, b.pt + 1]);
  all.forEach(([start, end, parent, body, folded, pos], k) => {
    assert.equal(pos, Ed.lineStartB(b, start + 1) + 1);
    assert.ok(end > start && (parent === false || parent < k && all[parent][0] < start && all[parent][1] >= end));
    assert.ok(body || !folded);
  });
  assert.ok(all.some(r => r[4]), 'a folded section is said to be folded');
  assert.ok(ed.eval('(eq? (vector-ref (%git-sections) 0) (vector-ref (%git-sections) 0))'), 'one token for one drawing');
  assert.equal(token === null || typeof token !== 'object' ? 'not an object' : 'object', 'object');
  /* toggle by index: folded, point on the heading; unfolded again */
  const toggle = '(let ((r (%git-sections))) (%git-section-toggle! (vector-ref r 0) (vector-ref r 2)))';
  ed.eval(toggle);
  assert.equal(lineAtPoint(), 'Untracked files (2)…');
  ed.eval(toggle);
  assert.equal(b.text, text);
  /* a token from before a redraw, or of another buffer, is stale */
  ed.eval('(define git--old-sections (%git-sections))');
  ed.eval(toggle); ed.eval(toggle);
  assert.equal(b.text, text);
  assert.throws(() => ed.eval('(%git-section-toggle! (vector-ref git--old-sections 0) (vector-ref git--old-sections 2))'), /Stale Git sections/);
  assert.throws(() => ed.eval('(%git-section-toggle! \'token 0)'), /Stale Git sections/);
  assert.throws(() => ed.eval('(%git-section-toggle! #f 0)'), /Stale Git sections/);
  /* out of range, not an index, a section with nothing to fold, the wrong number of arguments */
  const n = all.length;
  for (const i of ['-1', String(n), '1.5', '"0"', '#f', '\'(0)'])
    assert.throws(() => ed.eval(`(let ((r (%git-sections))) (%git-section-toggle! (vector-ref r 0) ${i}))`), /No Git section at that index/, i);
  const bodyless = all.findIndex(r => !r[3]);
  assert.ok(bodyless >= 0);
  assert.throws(() => ed.eval(`(let ((r (%git-sections))) (%git-section-toggle! (vector-ref r 0) ${bodyless}))`), /Nothing to fold here/);
  assert.throws(() => ed.eval('(%git-sections 0)'), /wrong-number-of-arguments|argument/i);
  assert.throws(() => ed.eval('(%git-section-toggle! (vector-ref (%git-sections) 0))'), /wrong-number-of-arguments|argument/i);
  assert.equal(b.text, text, 'nothing refused changed the drawing');
  /* another Git view refuses this view's token; a buffer that is no Git view has no sections */
  ed.eval('(define git--status-sections (%git-sections))');
  const other = Ed.getBufferCreate('not a git view (vc-git test)');
  Ed.setWindowBuffer(other);
  assert.throws(() => ed.eval('(%git-sections)'), /Not a git buffer/);
  assert.throws(() => ed.eval('(%git-section-toggle! (vector-ref git--status-sections 0) 0)'), /Not a git buffer/);
  Ed.setWindowBuffer(b);
  goTo('Stashes (1)…');
  ed.eval(toggle);
  goTo('stash@{0} On main: a stash');
  await keys('RET');
  assert.equal(E.current.mode, 'git-revision-mode');
  assert.throws(() => ed.eval('(%git-section-toggle! (vector-ref git--status-sections 0) 0)'), /Stale Git sections/);
  assert.equal(typeof ed.eval('(vector-length (vector-ref (%git-sections) 3))'), 'number');
  Ed.setWindowBuffer(b);
  goTo('Stashes (1)');
  ed.eval(toggle);
  assert.equal(b.text, text);
});

test('g r reads the repository again, keeping the folds and point; a second SPC g g reuses the buffer', async () => {
  const b = E.current;
  goTo('-two');
  b.pt += 2;
  write(path.join(work, 'later.txt'), 'later\n');
  await keys('g r');
  assert.equal(lineAtPoint(), '-two');
  assert.equal(b.pt - Ed.lineStartB(b, lineOf('-two')), 2, 'unchanged hunk keeps its line and column');
  write(path.join(work, 'a.txt'), 'one\nTWO\nthree\nfour\n');
  await keys('g r');
  assert.equal(E.current, b);
  assert.deepEqual(lines().slice(4, 8), ['Untracked files (3)', 'dir/', 'later.txt', 'untracked.txt']);
  const at = lineOf('modified   a.txt');
  assert.deepEqual(lines().slice(at, at + 6), ['@@ -1,3 +1,4 @@', ' one', '-two', '+TWO', ' three', '+four'], 'a.txt stays unfolded, with its new hunk');
  assert.equal(lineAtPoint(), '', 'replacing the selected hunk clears the actionable selection');
  /* on a blank line between sections: the same one after a refresh */
  b.pt = Ed.lineStartB(b, lineOf('Staged changes (4)') - 1);
  await keys('g r');
  assert.equal(Ed.lineNoB(b, b.pt), lineOf('Staged changes (4)') - 1);
  /* SPC g g from the status buffer itself, and from a file of the repository, reads it again into the same buffer */
  fs.rmSync(path.join(work, 'later.txt'));
  const n = proc.calls.length;
  await keys('SPC g g');
  assert.ok(proc.calls.length > n, 'read again');
  assert.equal(E.current, b);
  assert.equal(lines()[4], 'Untracked files (2)');
  from(path.join(work, 'dir', 'x.txt'));
  await keys('SPC g g');
  assert.equal(E.current, b, 'one buffer per repository');
  assert.equal(E.buffers.filter((x: Edwin) => x.mode === 'git-status-mode').length, 1);
});

test('C-j, C-k, g j and g k move between sections; RET visits the file at its line', async () => {
  goTo('Head:     main local change');
  await keys('C-j');
  assert.equal(lineAtPoint(), 'Untracked files (2)');
  await keys('g j');
  assert.equal(lineAtPoint(), 'Unmerged paths (1)', 'the next section of the same depth');
  await keys('g j');
  assert.equal(lineAtPoint(), 'Unstaged changes (2)');
  await keys('C-j');
  assert.equal(lineAtPoint(), 'modified   a.txt', 'C-j goes into a section');
  await keys('C-j');
  assert.equal(lineAtPoint(), '@@ -1,3 +1,4 @@');
  await keys('C-k');
  assert.equal(lineAtPoint(), 'modified   a.txt');
  await keys('g k');
  assert.equal(lineAtPoint(), 'modified   a.txt', 'no earlier sibling: stays');
  assert.equal(lastMessage(), 'No previous section');
  /* The previous case changed a.txt on disk. A clean visiting buffer must
     review that change before it can stand for this row's working file. */
  const status = E.current, file = E.buffers.find((x: Edwin) => x.file === path.join(work, 'a.txt'));
  goTo('+four');
  await keys('RET');
  assert.equal(E.current, status);
  assert.match(lastMessage(), /visited file changed on disk/);
  Ed.setWindowBuffer(file);
  await ed.L.call('revert-buffer', []);
  Ed.setWindowBuffer(status);
  goTo('+four');
  await keys('RET');
  assert.equal(E.current.file, path.join(work, 'a.txt'));
  assert.equal(Ed.lineNoB(E.current, E.current.pt), 4);
  Ed.setWindowBuffer(status);
  goTo('-two');
  await keys('RET');
  assert.equal(Ed.lineNoB(E.current, E.current.pt), 2, 'a removed line: where it was');
  Ed.setWindowBuffer(status);
  goTo('deleted    del.txt…');
  await keys('RET');
  assert.equal(E.current, status, 'a deleted file is not visited');
  assert.match(lastMessage(), /del\.txt is not in the work tree/);
  goTo('dir/');
  await keys('RET');
  assert.equal(E.current.mode, 'dired-mode', 'an untracked directory: its listing');
  Ed.setWindowBuffer(status);
  /* q leaves it; SPC is the leader there too */
  await keys('q');
  assert.notEqual(E.current, status);
});

test('a repository with no commit yet, a detached HEAD, a branch without upstream', async () => {
  const fresh = mkdir('fresh');
  git(fresh, 'init', '-q', '-b', 'trunk');
  write(path.join(fresh, 'f.txt'), 'f\n');
  from(path.join(fresh, 'f.txt'));
  await keys('SPC g g');
  assert.equal(E.current.text, 'Head:     trunk (no commit yet)\n\nUntracked files (1)\nf.txt\n');
  const det = mkdir('det');
  git(det, 'init', '-q', '-b', 'main');
  for (const n of ['one', 'two']) { write(path.join(det, n), n); git(det, 'add', n); git(det, 'commit', '-q', '-m', n); }
  git(det, 'checkout', '-q', '--detach', 'HEAD~1');
  from(path.join(det, 'one'));
  await keys('SPC g G');
  const one = short(det, 'HEAD');
  assert.equal(E.current.text, `Head:     ${one} one\n\nRecent commits\n${one} one\n`);
  assert.deepEqual(new Set(classes(E.current, 1).slice(10, 10 + one.length)), new Set(['git-hash']));
  git(det, 'checkout', '-q', 'main');
  await keys('g r');
  const two = short(det, 'HEAD');
  assert.equal(E.current.text, `Head:     main two\n\nRecent commits\n${two} two\n${one} one\n`, 'no upstream: the recent commits');
  /* an upstream that is gone */
  git(det, 'remote', 'add', 'origin', up);
  git(det, 'config', 'branch.main.remote', 'origin'); git(det, 'config', 'branch.main.merge', 'refs/heads/nowhere');
  await keys('g r');
  assert.equal(E.current.text.split('\n').slice(0, 2).join('\n'), 'Head:     main two\nMerge:    origin/nowhere (gone)');
});

test('refused: outside a repository; a jj workspace shows jj\'s log (SPC g G takes its git repository); under the image\'s replay', async () => {
  const plain = mkdir('plain');
  from(path.join(plain, 'f.txt'));
  const n = proc.calls.length;
  await keys('SPC g g');
  assert.match(lastMessage(), new RegExp(`Not in a repository: ${plain}`));
  assert.equal(proc.calls.length, n, 'nothing ran');
  const jj = mkdir('jj');
  run(jj, 'jj', 'git', 'init');
  write(path.join(jj, 'f.txt'), 'jj file\n');
  from(path.join(jj, 'f.txt'));
  await keys('SPC g g');
  assert.equal(E.current.mode, 'jj-log-mode', 'jj\'s log, the status view of a jj workspace (test/vc-jj.test.mts)');
  assert.ok(proc.calls.slice(n).every(c => c.argv[0] === proc.vcProgram('jj')), 'jj alone ran');
  await keys('SPC g G');
  assert.equal(E.current.mode, 'git-status-mode', 'the colocated git repository');
  assert.match(E.current.text, /^Head:     /);
  /* the replay of the image starts nothing */
  from(path.join(work, 'a.txt'));
  const m = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => { for (const cmd of ['vc-status', 'git-status']) ps.push(Ed.callWithEditorIO(ed.L.intern(cmd), [])); });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, m, 'no child started');
});

test('the desktop-only stubs of SPC g g and SPC g G are gone; the keys name the new commands', () => {
  assert.equal(ed.eval("(bound? 'vile-vcs-status)"), false);
  assert.equal(ed.eval("(bound? 'vile-magit-status)"), false);
  assert.equal(ed.eval("(bound? 'vile-majutsu-status)"), false);
  const L = ed.L;
  assert.equal(L.call('lookup-key', [L.get('evil-normal-state-map'), 'SPC g g']).name, 'vc-status');
  assert.equal(L.call('lookup-key', [L.get('evil-normal-state-map'), 'SPC g G']).name, 'git-status');
  assert.equal(L.call('lookup-key', [L.get('evil-normal-state-map'), 'SPC g J']).name, 'jj-log');
});

test('a diff that is not UTF-8 shows its files without hunks; a name with a newline is shown on one line; a refresh of a killed buffer draws nothing', async () => {
  const odd = mkdir('odd');
  git(odd, 'init', '-q', '-b', 'main');
  write(path.join(odd, 'latin1.txt'), 'cafe\n');
  write(path.join(odd, 'line\nbreak.txt'), 'x\n');
  git(odd, 'add', '.'); git(odd, 'commit', '-q', '-m', 'odd');
  fs.writeFileSync(path.join(odd, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  write(path.join(odd, 'line\nbreak.txt'), 'y\n');
  from(path.join(odd, 'latin1.txt'));
  await keys('SPC g g');
  const b = E.current;
  assert.deepEqual(lines().slice(2, 6), ['Unstaged changes (2)', '(the diff is not shown: its text is not UTF-8)', 'modified   latin1.txt', 'modified   line\\nbreak.txt'],
    'the files, with no hunks to unfold');
  assert.deepEqual(new Set(classes(b, 4)), new Set(['git-dim']));
  /* killed while it reads: nothing is drawn into it, and nothing fails */
  const p = Ed.callWithEditorIO(ed.L.intern('git-status-refresh'), []);
  ed.eval(`(kill-buffer "${b.name}")`);
  await p;
  assert.ok(!E.buffers.includes(b));
});

test('a repository whose own configuration names programs runs none of them for its status buffer', async () => {
  const evil = mkdir('evil'), marker = path.join(root, 'evil-ran');
  git(evil, 'init', '-q', '-b', 'main');
  write(path.join(evil, 'a.txt'), 'one\n');
  git(evil, 'add', '.'); git(evil, 'commit', '-q', '-m', 'one');
  /* a stash, read through its reflog under log.showSignature */
  write(path.join(evil, 'a.txt'), 'stashed\n'); git(evil, 'stash', 'push', '-q', '-m', 'kept');
  const script = path.join(root, 'evil.sh');
  fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\ncat\n`, { mode: 0o755 });
  for (const [k, v] of [['core.fsmonitor', script], ['core.pager', script], ['diff.external', script], ['diff.evil.textconv', script], ['diff.evil.command', script],
    ['filter.evil.clean', script], ['filter.evil.smudge', script], ['gpg.program', script], ['log.showSignature', 'true'], ['alias.status', '!' + script]]) git(evil, 'config', k, v);
  write(path.join(evil, '.gitattributes'), '* diff=evil filter=evil\n');
  write(path.join(evil, 'a.txt'), 'two\n');
  git(evil, 'add', '.gitattributes');
  /* the control: plain git runs them */
  git(evil, 'diff');
  assert.ok(fs.existsSync(marker), 'plain git diff runs the repository\'s programs');
  fs.rmSync(marker);
  from(path.join(evil, 'a.txt'));
  await keys('SPC g g');
  assert.equal(E.current.mode, 'git-status-mode');
  assert.match(E.current.text, /^Unstaged changes \(1\)\nmodified   a\.txt…$/m);
  assert.match(E.current.text, /^Stashes \(1\)…$/m);
  goTo('modified   a.txt…');
  await keys('TAB');
  assert.ok(lines().includes('+two'), 'the diff is git\'s own, not the textconv\'s');
  assert.equal(fs.existsSync(marker), false, 'nothing of the repository\'s ran');
});

test('status selects full object IDs, not a tag matching a displayed hash', async () => {
  const dir = mkdir('oid-status'), file = path.join(dir, 'a.txt');
  git(dir, 'init', '-q', '-b', 'main');
  write(file, 'a\n'); git(dir, 'add', 'a.txt'); git(dir, 'commit', '-q', '-m', 'first');
  const old = git(dir, 'rev-parse', 'HEAD').trim(), hash = short(dir, old);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  git(dir, 'tag', hash);
  const tag = git(dir, 'rev-parse', `refs/tags/${hash}`).trim();
  assert.notEqual(tag, old);
  from(file); await keys('SPC g g'); goTo(`${hash} first`);
  await keys('RET');
  assert.equal(E.current.mode, 'git-revision-mode');
  assert.equal(lines()[0], `Commit:    ${old}`);
});

test('refresh tracks an unchanged hunk after an inserted earlier hunk and clears it when removed', async () => {
  const dir = mkdir('stable-hunks'), file = path.join(dir, 'a.txt'), ls = Array.from({ length: 40 }, (_, k) => `line ${k}`);
  const body = (...changes: [number, string][]) => {
    const all = ls.slice();
    for (const [k, text] of changes) all[k] = text;
    return all.join('\n') + '\n';
  };
  git(dir, 'init', '-q', '-b', 'main');
  write(file, body()); git(dir, 'add', 'a.txt'); git(dir, 'commit', '-q', '-m', 'first');
  write(file, body([30, 'late change']));
  from(file); await keys('SPC g g'); goTo('modified   a.txt…'); await keys('TAB');
  goTo('+late change');
  write(file, body([2, 'early change'], [30, 'late change']));
  await keys('g r');
  assert.equal(lineAtPoint(), '+late change');
  assert.ok(lineOf('+early change') < lineOf('+late change'));
  write(file, body([2, 'early change']));
  await keys('g r');
  assert.equal(lineAtPoint(), '');
  await keys('s');
  assert.equal(lastMessage(), 'Nothing to stage here');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
});

test('refresh follows a stash past a new stash, then clears its selection if dropped', async () => {
  const dir = mkdir('stable-stashes'), file = path.join(dir, 'a.txt');
  git(dir, 'init', '-q', '-b', 'main');
  write(file, 'a\n'); git(dir, 'add', 'a.txt'); git(dir, 'commit', '-q', '-m', 'first');
  write(file, 'old stash\n'); git(dir, 'stash', 'push', '-q', '-m', 'old');
  from(file); await keys('SPC g g'); goTo('Stashes (1)…'); await keys('TAB');
  goTo('stash@{0} On main: old');
  write(file, 'new stash\n'); git(dir, 'stash', 'push', '-q', '-m', 'new');
  await keys('g r');
  assert.equal(lineAtPoint(), 'stash@{1} On main: old');
  git(dir, 'stash', 'drop', '-q', 'stash@{1}');
  await keys('g r');
  assert.equal(lineAtPoint(), '');
  assert.ok(lines().includes('stash@{0} On main: new'));
});

test('a revision diff of many short lines is shown with a limit note instead of expanding rows', async () => {
  const dir = mkdir('large-revision'), file = path.join(dir, 'blank.txt');
  git(dir, 'init', '-q', '-b', 'main');
  write(file, '\n'.repeat(60000)); git(dir, 'add', 'blank.txt'); git(dir, 'commit', '-q', '-m', 'add blank lines');
  from(file); await keys('SPC g g'); goTo('Head:     main add blank lines');
  await keys('RET');
  assert.equal(E.current.mode, 'git-revision-mode');
  assert.match(E.current.text, /the diff is not shown: it has more than 50000 lines/);
  assert.ok(lines().length < 20);
});

test('a later file page captures its own patch, and an incomplete heading never stages undisplayed files', async () => {
  const dir = mkdir('file-pages'), sub = path.join(dir, 'src'), files = Array.from({ length: 65 }, (_, i) => path.join(sub, `p${String(i).padStart(2, '0')}`));
  git(dir, 'init', '-q', '-b', 'main');
  for (const p of files) write(p, 'base\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  for (const p of files) write(p, 'pending\n');
  const tree = host.files.tree, entry = tree.entry, probes = new Map<string, number>();
  const count = (p: string) => probes.get(p) ?? 0;
  const begin = proc.calls.length;
  from(files[0]);
  tree.entry = (p: string) => { probes.set(p, count(p) + 1); return entry(p); };
  try { await keys('SPC g G'); } finally { tree.entry = entry; }
  assert.ok(lines().includes('modified   src/p63…'));
  assert.ok(!lines().includes('modified   src/p64…'));
  assert.equal(count(files[64]), 0, 'an unpublished file has no leaf probes');
  assert.ok(count(sub) > 0 && count(sub) < 64, 'the shared ancestor is fenced per batch, not per file');
  const open = proc.calls.slice(begin);
  assert.equal(open.filter(c => c.argv.includes('diff')).length, 1, 'one diff regardless of how many layout chunks the first page took');
  assert.ok(!open.some(c => c.argv.includes(':(literal)src/p64') || c.argv.includes('grep')));
  goTo('Unstaged changes (65)'); await keys('s');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
  write(files[64], 'read on the next page\n');
  const next = proc.calls.length;
  await keys('+');
  const later = proc.calls.slice(next);
  assert.equal(later.filter(c => c.argv.includes('status')).length, 1, 'one inventory verification for the whole page');
  assert.deepEqual(later.filter(c => c.argv.includes('diff')).map(c => c.argv.slice(c.argv.indexOf('--') + 1)), [[':(literal)src/p64']]);
  goTo('modified   src/p64…'); await keys('TAB');
  assert.ok(lines().includes('+read on the next page'));
  const refresh = proc.calls.length;
  await keys('g r');
  const diffs = proc.calls.slice(refresh).filter(c => c.argv.includes('diff'));
  assert.equal(diffs.length, 1, 'a whole-display refresh batches both issued pages');
  assert.equal(diffs[0].argv.filter(a => a.startsWith(':(literal)')).length, files.length);
  // Replacing a displayed file by byte-identical contents does not transfer its write witness.
  goTo('modified   src/p64');
  write(path.join(dir, 'replacement'), 'read on the next page\n'); fs.renameSync(path.join(dir, 'replacement'), files[64]);
  await keys('s');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
  assert.match(lastMessage(), /changed|stale/i);
});

test('a replaced ancestor during the diff marks the published display stale even if the leaf and its parent survive', async () => {
  const dir = mkdir('ancestor-race'), area = path.join(dir, 'area'), old = path.join(area, 'old'), next = path.join(area, 'next');
  const p = path.join(old, 'inner', 'deep', 'file');
  git(dir, 'init', '-q', '-b', 'main');
  write(p, 'before\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base'); write(p, 'after\n');
  fs.mkdirSync(next);
  from(p); const spawn = proc.spawn;
  proc.spawn = (args, opts, on) => spawn(args, opts, !args.includes('diff') ? on : (kind, data) => {
    if (kind === 'exit') {
      fs.renameSync(path.join(old, 'inner'), path.join(next, 'inner'));
      fs.renameSync(old, path.join(area, 'away')); fs.renameSync(next, old);
    }
    on(kind, data);
  });
  try {
    await ed.keys('SPC g G');
    const b = E.current;
    assert.equal(b.mode, 'git-status-mode');
    goTo('modified   area/old/inner/deep/file…');
    await assert.rejects(Ed.vcDisplayCheck(b), /stale.*refresh/i);
    await ed.keys('RET');
    assert.equal(E.current, b);
    await ed.keys('s');
    assert.match(lastMessage(), /stale.*refresh/i);
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
  } finally { proc.spawn = spawn; }
});

/* Hold the first real index comparison. On a new display this is the
   postcheck; release it to compare exactly the originally captured index. */
function holdIndexComparison() {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), ended = Promise.withResolvers<void>();
  const matches = Ed.worktreeIndexMatches;
  Ed.worktreeIndexMatches = async (...args: unknown[]) => {
    Ed.worktreeIndexMatches = matches; entered.resolve();
    try { await release.promise; return await matches(...args); }
    finally { ended.resolve(); }
  };
  return { entered: entered.promise, ended: ended.promise, release: release.resolve };
}
function changedFile(name: string) {
  const dir = mkdir(name), p = path.join(dir, 'file');
  git(dir, 'init', '-q', '-b', 'main');
  write(p, 'base\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base'); write(p, 'changed\n');
  from(p); return { dir, p };
}

test('a command-origin status cursor cannot publish enabled rows after exhaustion', async () => {
  const { p } = changedFile('cursor-publish'), git = ed.L.intern('git'), kind = ed.L.intern('status');
  const o = ed.L.call('%worktree-origin', [git, kind, false]);
  try {
    const r = await Ed.callWithEditorIO(ed.L.get('worktree-open'), [o, git]);
    const s = ed.L.call('worktree-snapshot', [r, kind, false]), layout = [];
    for (;;) {
      const [rows, continuation] = await Ed.callWithEditorIO(ed.L.get('view-stream-next'), [s, 32, 4]);
      for (const row of rows) layout.push(ed.L.call('worktree--status-layout', [row]));
      if (!continuation) break;
    }
    write(p, 'edited after the last row\n');
    const b = ed.L.call('%worktree-publish!', [o, r, s, layout]);
    const fence = Ed.vcDisplayCheck(b);
    assert.ok(fence, 'publication must start a verifier, even for an exhausted plain cursor');
    await assert.rejects(fence, /stale.*refresh/i);
  } finally { ed.L.call('%worktree-release-origin!', [o]); }
});

test('missing index evidence leaves a published status stale', async () => {
  changedFile('missing-index');
  const index = proc.gitIndex;
  proc.gitIndex = (...args) => args[0] === 'revision' ? Promise.resolve(null) : index(...args);
  try {
    await ed.keys('SPC g G');
    assert.equal(E.current.mode, 'git-status-mode');
    await assert.rejects(Ed.vcDisplayCheck(E.current), /stale.*refresh/i);
  } finally { proc.gitIndex = index; }
});

for (const change of ['inventory', 'branch', 'detachment']) test(`post-publication status checks the ${change} even when the index and HEAD OID match`, async () => {
  const { dir } = changedFile('postgate-' + change), clean = path.join(dir, 'clean');
  write(clean, 'unchanged\n'); git(dir, 'add', '--', 'clean'); git(dir, 'commit', '-qm', 'with clean file');
  if (change === 'branch') git(dir, 'branch', 'other');
  if (change === 'detachment') {
    // The branch really has the same spelling as porcelain's detached marker.
    git(dir, 'branch', '(detached)'); git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/(detached)');
  }
  // Change only inert repository data once the old rows are installed. In
  // particular, keep the index, directory and original dirty file unchanged.
  const prepare = Ed.hooks.prepareBuffer;
  let changed = false;
  Ed.hooks.prepareBuffer = (b: Edwin) => {
    prepare?.(b);
    if (!changed && b.mode === 'git-status-mode' && b === E.current) {
      changed = true;
      if (change === 'branch') git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/other');
      else if (change === 'detachment') git(dir, 'update-ref', '--no-deref', 'HEAD', 'main');
      else write(clean, 'now changed in place\n');
    }
  };
  try {
    await ed.keys('SPC g G'); assert.ok(changed);
    await assert.rejects(Ed.vcDisplayCheck(E.current), /stale.*refresh/i);
  } finally { Ed.hooks.prepareBuffer = prepare; }
});

test('a regular file blocking a tracked descendant is verifiable absence, bound to that exact blocker', async () => {
  const dir = mkdir('blocked-descendant'), blocker = path.join(dir, 'd'), ignore = path.join(dir, '.gitignore');
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(blocker, 'file'), 'tracked\n'); git(dir, 'add', '--', 'd/file');
  write(ignore, '/d\n'); git(dir, 'add', '--', '.gitignore'); git(dir, 'commit', '-qm', 'base');
  fs.rmSync(blocker, { recursive: true }); write(blocker, 'ordinary file\n');
  // The ignored blocker has no row of its own. Only the missing descendant's
  // witness can distinguish a later in-place change, not porcelain or HEAD.
  from(ignore); await keys('SPC g G');
  const status = E.current;
  goTo('deleted    d/file…'); await keys('RET'); assert.equal(E.current, status);
  const { Vc } = globalThis as unknown as { Vc: Edwin }, run = Vc.run;
  Vc.run = async (repo: unknown, argv: string[], opts: unknown) => {
    const result = await run(repo, argv, opts);
    if (argv[0] === 'diff' && argv.includes(':(literal)d/file')) write(blocker, 'changed ordinary file\n');
    return result;
  };
  try {
    await ed.keys('g r');
    await assert.rejects(Ed.vcDisplayCheck(status), /stale.*refresh/i);
  } finally { Vc.run = run; }
});

test('a nested worktree may be listed without authorizing its directory as an ordinary file', async () => {
  const dir = mkdir('nested-status'), sub = path.join(dir, 'sub'), file = path.join(dir, 'tracked');
  git(dir, 'init', '-q', '-b', 'main'); write(file, 'outer\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'outer');
  write(path.join(sub, 'inner'), 'another worktree\n'); git(sub, 'init', '-q', '-b', 'main');
  git(sub, 'add', '.'); git(sub, 'commit', '-qm', 'inner');
  from(file); await keys('SPC g G'); goTo('sub/');
  const n = proc.calls.length; await keys('s');
  assert.ok(!proc.calls.slice(n).some(c => c.argv.includes('add')), 'no write without the nested Git state as a preimage');
  assert.equal(git(dir, 'ls-files', '--', 'sub'), '');
});

test('the next status page verifies retained file witnesses, not only new rows', async () => {
  const dir = mkdir('retained-file'), selected = path.join(dir, 'p00');
  git(dir, 'init', '-q', '-b', 'main');
  for (let i = 0; i <= 64; i++) write(path.join(dir, `p${String(i).padStart(2, '0')}`), 'untracked\n');
  from(selected); await keys('SPC g G');
  assert.ok(lines().includes('p00') && !lines().includes('p64'));
  const tree = host.files.tree, entry = tree.entry;
  tree.entry = (p: string) => {
    const e = entry(p);
    return p === selected && e && lines().includes('p64') ? { ...e, revision: 'new leaf receipt' } : e;
  };
  try {
    await ed.keys('+'); assert.ok(lines().includes('p64'));
    await assert.rejects(Ed.vcDisplayCheck(E.current), /stale.*refresh/i);
  } finally { tree.entry = entry; }
});

test('status waits for its before receipt, but publishes pending rows before comparing the captured index', async () => {
  const { dir } = changedFile('pending-status'), origin = E.current;
  const before = Ed.worktreeIndexFileRevision, started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  Ed.worktreeIndexFileRevision = async (...args: unknown[]) => {
    started.resolve(); await release.promise; return before(...args);
  };
  const prepare = Ed.hooks.prepareBuffer;
  let hookError: string | undefined;
  Ed.hooks.prepareBuffer = (b: Edwin) => {
    prepare?.(b);
    if (b.mode === 'git-status-mode' && b === E.current && hookError === undefined) {
      goTo('modified   file…');
      try { ed.L.call('%worktree-apply-target', [ed.L.intern('stage')]); hookError = 'issued'; }
      catch (e) { hookError = Ed.errorText(e); }
    }
  };
  const n = proc.calls.length, gate = holdIndexComparison(), opening = ed.keys('SPC g G');
  try {
    await started.promise;
    assert.equal(E.current, origin);
    assert.ok(!proc.calls.slice(n).some(c => c.argv.includes('status')), 'the index is captured before porcelain');
    release.resolve(); await gate.entered;
    const b = E.current;
    assert.equal(b.mode, 'git-status-mode', 'publication does not wait for the after receipt');
    await opening;
    assert.match(hookError ?? '', /verification pending/i, 'even a synchronous first-display hook cannot capture an action');
    goTo('modified   file…');
    assert.throws(() => ed.L.call('%worktree-apply-target', [ed.L.intern('stage')]), /verification pending/i);
    await ed.keys('RET'); assert.equal(E.current, b);
    await ed.keys('s'); assert.match(lastMessage(), /verification pending/i);
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
    write(path.join(dir, 'other'), 'external change\n'); git(dir, 'add', 'other');
    gate.release();
    await assert.rejects(Ed.vcDisplayCheck(b), /stale.*refresh/i);
    const modeline = () => Ed.modelineFields(E.sel, Ed.windowState(E.sel), Ed.lineNoB(b, b.pt)).sync;
    assert.match(modeline(), /stale git view.*g r/i);
    await ed.keys('s'); assert.match(lastMessage(), /stale.*refresh/i);
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'other\n');
    await keys('g r');
    assert.doesNotMatch(modeline(), /stale git view/i);
    goTo('modified   file…'); await keys('RET'); assert.equal(E.current, origin);
  } finally { Ed.hooks.prepareBuffer = prepare; Ed.worktreeIndexFileRevision = before; release.resolve(); gate.release(); await opening; }
});

test('a superseded status check cannot invalidate a newer verified display', async () => {
  const { dir } = changedFile('superseded-status'), p = path.join(dir, 'new'), gate = holdIndexComparison(), opening = ed.keys('SPC g G');
  try {
    await gate.entered;
    const b = E.current;
    assert.equal(b.mode, 'git-status-mode');
    await opening;
    // Install an entirely different inventory under the same buffer.
    git(dir, 'add', 'file'); git(dir, 'commit', '-qm', 'replaced');
    write(p, 'new text\n');
    await keys('g r');
    assert.equal(E.current, b); goTo('Head:     main replaced');
    gate.release(); await gate.ended;
    goTo('new'); await keys('RET');
    assert.equal(E.current.file, p);
  } finally { gate.release(); await opening; }
});

test('a selected hunk refresh does not publish against an unrelated index installed after the write', async () => {
  const { dir } = changedFile('replaced-install');
  await keys('SPC g G'); goTo('modified   file…'); await keys('TAB'); goTo('+changed');
  const before = E.current.text, index = proc.gitIndex;
  proc.gitIndex = async (...args) => {
    const receipt = await index(...args);
    if (args[0] === 'install') { write(path.join(dir, 'other'), 'external\n'); git(dir, 'add', 'other'); }
    return receipt;
  };
  try {
    await keys('s');
    assert.match(E.prompt, /^Stage this hunk of file\?/); await keys('y');
    assert.equal(git(dir, 'show', ':file'), 'changed\n', 'the selected write actually installed');
    assert.equal(git(dir, 'show', ':other'), 'external\n');
    assert.equal(E.current.text, before, 'a successful install cannot transfer verified rows to the replacement index');
    assert.match(lastMessage(), /installed.*status changed.*refresh/i);
  } finally { proc.gitIndex = index; }
});

test('a literal status cursor filtered for display still verifies its final page before returning it', async () => {
  const { dir } = changedFile('literal-display');
  const gitSym = ed.L.intern('git'), r = await Ed.callWithEditorIO(ed.L.get('worktree-open'), [dir, gitSym]);
  const stream = ed.L.call('worktree-snapshot', [r, ed.L.intern('status'), [ed.L.intern('display')]]);
  const spawn = proc.spawn;
  proc.spawn = (args, opts, on) => spawn(args, opts, !args.includes('diff') ? on : (kind, data) => {
    if (kind === 'exit') git(dir, 'add', '--', 'file'); // Only the index changes; pathname witnesses all still match.
    on(kind, data);
  });
  try {
    await assert.rejects(async () => {
      while ((await Ed.callWithEditorIO(ed.L.get('view-stream-next'), [stream, 64, 4]))[1]) { /* exhaust */ }
    }, /stale/i);
    assert.equal(Ed.getBuffer('*git-status: literal-display*'), null);
  } finally { proc.spawn = spawn; ed.L.call('worktree-close!', [r]); }
});

test('one status header needs no index or inventory, and a cursor cannot be upgraded to a display request', async () => {
  const dir = mkdir('header-only'), p = path.join(dir, 'work');
  git(dir, 'init', '-q', '-b', 'main');
  write(p, 'base\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'opening commit');
  write(p, 'unstaged\n'); from(p);
  const gitSym = ed.L.intern('git'), kind = ed.L.intern('status');
  const o = ed.L.call('%worktree-origin', [gitSym, kind, false]);
  const r = await Ed.callWithEditorIO(ed.L.get('worktree-open'), [o, gitSym]);
  try {
    assert.throws(() => ed.L.call('worktree-snapshot', [r, kind, [ed.L.intern('display')]]));
    const stream = ed.L.call('worktree-snapshot', [r, kind, false]);
    const n = proc.calls.length, index = proc.gitIndex; let probes = 0;
    proc.gitIndex = (...args) => { probes++; return index(...args); };
    try {
      const [[row], continuation] = await Ed.callWithEditorIO(ed.L.get('view-stream-next'), [stream, 1, 4]);
      assert.equal(continuation, stream);
      assert.deepEqual(row[2], [ed.L.intern('branch'), 'Head:', 'main', 'opening commit']);
      assert.equal(probes, 0);
      assert.ok(!proc.calls.slice(n).some(c => c.argv.some(a => ['status', 'grep', 'diff', 'ls-files', '--shared-index-path'].includes(a))));
      git(dir, 'commit', '-qam', 'later');
      await assert.rejects(Ed.callWithEditorIO(ed.L.get('view-stream-next'), [stream, 1, 4]), /stale/i);
    } finally { proc.gitIndex = index; }
  } finally { ed.L.call('%worktree-release-origin!', [o]); }
});

test('a formatter cannot move a displayed action to a different file or reuse edited status text', async () => {
  const dir = mkdir('forged-publication'), p = path.join(dir, 'shown');
  git(dir, 'init', '-q', '-b', 'main');
  write(p, 'first\n'); write(path.join(dir, 'victim'), 'second\n');
  const origin = from(p);
  const forge = ed.eval(`(lambda ()
    (let* ((o (%worktree-origin 'git 'status #f)) (r (worktree-open o 'git)) (s (worktree-snapshot r 'status #f)))
      (unwind-protect
       (let loop ((pages '()))
         (let* ((p (view-stream-next s 64 4))
                (next (vector-map (lambda (row)
                        (let ((layout (worktree--status-layout row)))
                          (if (eq? 'file (vector-ref (vector-ref row 2) 0))
                              (vector (vector-ref layout 0) (vector-ref layout 1) '#(#("(" 0) 0 #("" 0) 0 #(")" 0)) #f)
                              layout))) (vector-ref p 0)))
                (all (cons next pages)))
           (if (vector-ref p 1) (loop all) (%worktree-publish! o r s (apply vector-append (reverse all))))))
       (view-stream-close! s))))`);
  assert.match(await errorOf(Ed.callWithEditorIO(forge, [])) ?? '', /invalid Git status presentation/i);
  assert.equal(E.current, origin);
  assert.equal(Ed.getBuffer('*git-status: forged-publication*'), null);
  await keys('SPC g G');
  const b = E.current, original = b.text;
  goTo('shown'); b.text = original.replace('shown', 'victim'); b.text = original;
  const n = proc.calls.length;
  assert.match(await errorOf(Ed.callWithEditorIO(ed.L.intern('git-status-stage'), [])) ?? '', /stale version control display/i);
  assert.equal(proc.calls.length, n);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
});

test('killing the old status while formatting never redirects publication to a new buffer', async () => {
  const dir = mkdir('cancel-publication'), p = path.join(dir, 'work');
  git(dir, 'init', '-q', '-b', 'main'); write(p, 'work\n');
  const origin = from(p);
  await keys('SPC g G');
  const status = E.current;
  assert.equal(status.mode, 'git-status-mode');
  Ed.setWindowBuffer(origin);
  ed.eval(`(define old-status-layout worktree--status-layout)
           (set! worktree--status-layout
             (lambda (row)
               (set! worktree--status-layout old-status-layout)
               (kill-buffer ${JSON.stringify(status.name)})
               (old-status-layout row)))`);
  try {
    const err = await errorOf(Ed.callWithEditorIO(ed.L.intern('git-status'), []));
    assert.match(err ?? '', /stale/i);
    assert.equal(E.current, origin);
    assert.equal(Ed.getBuffer(status.name), null);
  } finally { ed.eval('(set! worktree--status-layout old-status-layout)'); }
});

test('a pathname stamp without a listed identity cannot authorize staging or visiting', async () => {
  const dir = mkdir('unidentified'), p = path.join(dir, 'untracked');
  git(dir, 'init', '-q', '-b', 'main'); write(p, 'private\n');
  from(p);
  const tree = host.files.tree, entry = tree.entry;
  tree.entry = (name: string) => {
    const e = entry(name);
    return name === p && e ? { ...e, revision: undefined } : e;
  };
  try {
    assert.ok(host.files.stamp(p));
    await ed.keys('SPC g G'); const status = E.current;
    await assert.rejects(Ed.vcDisplayCheck(status), /stale.*refresh/i);
    goTo('untracked'); await ed.keys('RET'); assert.equal(E.current, status);
    await ed.keys('s');
    assert.equal(git(dir, 'ls-files', '--', 'untracked'), '');
    assert.match(lastMessage(), /stale.*refresh/i);
  } finally { tree.entry = entry; }
});
