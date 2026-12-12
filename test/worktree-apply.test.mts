import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc } from './fake-proc.mts';
import { installVcPathIdentities } from './vc-test-helpers.mts';

for (const mode of ['direct', 'gen'] as const) test(`an issued hunk compares the complete Git index under its real lock (${mode})`, async t => {
  const { Ed, EdHost, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-index-')));
  t.after(() => fs.rmSync(repo, { force: true, recursive: true }));
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: null, GIT_WORK_TREE: null, GIT_INDEX_FILE: null })) {
    saved.set(k, process.env[k]); if (v === null) delete process.env[k]; else process.env[k] = v;
  }
  t.after(() => { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const a = path.join(repo, 'a'), other = path.join(repo, 'other');
  git('init', '-q'); fs.writeFileSync(a, 'before\n'); fs.writeFileSync(other, 'one\n'); git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base');
  if (mode === 'gen') git('update-index', '--split-index');
  fs.writeFileSync(a, 'after\n');
  const proc = EdHost.proc = fakeProc();
  EdHost.files = { cwd: repo, truename: (n: string) => fs.realpathSync(n), resolve: (n: string) => path.resolve(repo, n),
    exists: fs.existsSync,
    tree: { names: (n: string) => fs.readdirSync(n), entry(n: string) {
      const st = fs.lstatSync(n, { throwIfNoEntry: false });
      return st ? { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', size: st.size, mode: st.mode & 0o7777 } : null;
    } } };
  installVcPathIdentities(EdHost.files, Ed, L);
  const origin = Ed.getBufferCreate('index test'); origin.file = a; Ed.setWindowBuffer(origin);
  const keys = async (k: string) => { for (const key of Ed.kbd(k).split(' ')) Ed.feedKey(key, true); await Ed.whenIdle(); };
  const ready = () => Ed.vcDisplayCheck(Ed.E.current);
  await keys('SPC g g');
  await ready();
  const b = Ed.E.current;
  assert.equal(b.mode, 'git-status-mode', Ed.getBuffer('*Messages*')?.text);
  function go(s: string) { const i = b.text.split('\n').indexOf(s); assert.notEqual(i, -1, b.text); b.pt = Ed.lineStartB(b, i + 1); }
  async function pick(op: string) {
    if (!b.text.split('\n').includes('+after')) { go('modified   a…'); await keys('TAB'); }
    go('+after'); return L.call('%worktree-apply-target', [L.intern(op)]);
  }
  const apply = (token: unknown, op: string, yes = true) => Ed.callWithEditorIO(L.intern('worktree-apply!'), [token, [L.intern(op)], yes]);
  if (mode === 'gen') {
    const shared = git('rev-parse', '--path-format=absolute', '--shared-index-path').trimEnd();
    const key = await pick('stage'), bytes = fs.readFileSync(shared), altered = Buffer.from(bytes);
    altered[altered.length - 1] ^= 1; fs.writeFileSync(shared, altered);
    try { await assert.rejects(apply(key, 'stage'), /Git status changed/); }
    finally { fs.writeFileSync(shared, bytes); }
    assert.equal(git('show', ':a'), 'before\n', 'changing only the split base invalidated the selection');
  }
  const status = await pick('stage');
  // The chosen path and every byte of its diff still match. Only a *different*
  // index entry has changed since the rows were issued.
  fs.writeFileSync(other, 'two\n'); git('add', '--', 'other');
  const index = path.join(repo, '.git', 'index'), original = fs.readFileSync(index);
  await assert.rejects(apply(status, 'stage'), /Git status changed/);
  assert.deepEqual(fs.readFileSync(index), original); assert.equal(git('show', ':a'), 'before\n'); assert.equal(git('show', ':other'), 'two\n');
  await keys('g r');
  await ready();
  const valid = await pick('stage');
  const gitSym = L.intern('git'), diff = L.intern('diff'), filter = [valid];
  const issued = L.call('%worktree-origin', [gitSym, diff, filter]);
  const r = await Ed.callWithEditorIO(L.intern('worktree-open'), [issued, gitSym]);
  const stream = L.call('worktree-snapshot', [r, diff, filter]);
  const rows: unknown[][][] = [];
  for (;;) {
    const [page, more] = await Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, 8, 4]);
    rows.push(...page); if (!more) break;
  }
  assert.ok(rows.some(row => row[2][1] === '+after'));
  rows[0][2][1] = 'forged patch'; L.call('view-stream-close!', [stream]);
  await assert.rejects(apply(rows[0], 'stage'), /Invalid or expired/);
  await assert.rejects(apply(await pick('stage'), 'unstage'), /issued hunk operation/);
  await assert.rejects(apply(await pick('stage'), 'stage', false), /affirmative consent/);
  const real = proc.gitIndex; let blocked = false;
  const beforeQuit = fs.readFileSync(index);
  proc.gitIndex = async (...args: Parameters<typeof real>) => {
    const result = await real(...args);
    if (args[0] === 'prepare') Ed.feedKey('C-g', true);
    return result;
  };
  await assert.rejects(apply(await pick('stage'), 'stage'), /cancelled before installation/);
  assert.deepEqual(fs.readFileSync(index), beforeQuit); assert.equal(fs.existsSync(index + '.lock'), false);
  proc.gitIndex = async (...args: Parameters<typeof real>) => {
    const result = await real(...args);
    if (args[0] === 'prepare') {
      fs.writeFileSync(other, 'three\n');
      assert.throws(() => git('add', '--', 'other'), /index.lock/); blocked = true;
    }
    return result;
  };
  await apply(valid, 'stage'); assert.ok(blocked);
  assert.equal(git('show', ':a'), 'after\n'); assert.equal(git('show', ':other'), 'two\n');
  proc.gitIndex = real; await keys('g r');
  await ready();
  const restore = await pick('unstage');
  go('modified   a'); await assert.rejects(apply(restore, 'unstage')); assert.equal(git('show', ':a'), 'after\n');
  await apply(await pick('unstage'), 'unstage'); assert.equal(git('show', ':a'), 'before\n');
  assert.equal(fs.readFileSync(a, 'utf8'), 'after\n'); assert.equal(fs.existsSync(index + '.lock'), false);
  // Successive edits to independent paths are allowed after our own exact
  // install, without re-reading everybody's diffs between them.
  await keys('g r');
  await ready();
  await pick('stage'); await keys('s');
  assert.equal(git('show', ':a'), 'after\n');
  const unfoldOther = async () => {
    if (!b.text.split('\n').includes('+three')) { go('modified   other…'); await keys('TAB'); }
    go('+three');
  };
  await unfoldOther(); await keys('s');
  assert.equal(git('show', ':other'), 'three\n');
  // A third-party writer immediately after the final rename is not our
  // successor receipt. The (unchanged) other row must still reject globally.
  proc.gitIndex = async (...args: Parameters<typeof real>) => {
    const receipt = await real(...args);
    if (args[0] === 'install') { fs.writeFileSync(path.join(repo, 'third'), 'raced\n'); git('add', '--', 'third'); }
    return receipt;
  };
  await pick('unstage'); await keys('u');
  proc.gitIndex = real;
  assert.equal(git('show', ':a'), 'before\n');
  await unfoldOther();
  const oldOther = L.call('%worktree-apply-target', [L.intern('unstage')]);
  await assert.rejects(apply(oldOther, 'unstage'), /Git status changed/);
  assert.equal(git('show', ':third'), 'raced\n');
  assert.equal(git('show', ':other'), 'three\n');
});
