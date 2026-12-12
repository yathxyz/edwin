import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc } from './fake-proc.mts';
import { installVcPathIdentities } from './vc-test-helpers.mts';
import type { Edwin } from './headless.mts';

// Like a command, the host question must own the input loop while it reads.
function confirm(Ed: Edwin, L: Edwin, token: unknown, op: string, answer = () => Ed.feedKey('y', true)) {
  const result = Promise.withResolvers<unknown>();
  Ed.deferCommand(async () => {
    try {
      const question = Ed.callWithEditorIO(L.intern('%worktree-confirm-apply!'), [token, L.intern(op)]);
      if (Ed.confirmationToken(Ed.E.frame)) answer();
      result.resolve(await question);
    } catch (e) { result.reject(e); }
  });
  return result.promise;
}

for (const mode of ['direct', 'gen'] as const) test(`an issued hunk compares the complete Git index under its real lock (${mode})`, async t => {
  const { Ed, EdHost, EvilCore, L } = freshFrame(mode);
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
  const make = (buffer: Edwin) => Ed.makeFrame(null, { buffer, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const owner = make(origin), elsewhere = make(Ed.getBufferCreate('other frame'));
  Ed.selectFrame(owner); t.after(() => { elsewhere.destroy(); owner.destroy(); });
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
  const apply = async (token: unknown, op: string, receipt?: unknown) => Ed.callWithEditorIO(L.intern('worktree-apply!'),
    [token, [L.intern(op)], receipt === undefined ? await confirm(Ed, L, token, op) : receipt]);
  await assert.rejects(apply(await pick('stage'), 'stage', true), /consent/i);
  assert.equal(git('show', ':a'), 'before\n', 'Scheme true is not a user gesture');
  const declined = await pick('stage');
  assert.equal(await confirm(Ed, L, declined, 'stage', () => {
    Ed.feedKey('y', true, elsewhere); Ed.feedKey('n', true, owner);
  }), false, 'another frame cannot answer the question');
  await assert.rejects(apply(declined, 'stage', true), /expired/i);
  const synthetic = await pick('stage');
  await assert.rejects(confirm(Ed, L, synthetic, 'stage', () => Ed.feedKey('y', false)), /fresh input/i);
  const interrupted = await pick('stage');
  await assert.rejects(confirm(Ed, L, interrupted, 'stage', () => {
    Ed.selectFrame(elsewhere); Ed.feedKey('y', true, elsewhere); Ed.feedKey('ESC', true, elsewhere);
  }));
  await Ed.whenIdle(); Ed.selectFrame(owner);
  assert.equal(git('show', ':a'), 'before\n', 'focus change cannot carry an answer back to the original question');
  const quitPrompt = await pick('stage');
  await assert.rejects(confirm(Ed, L, quitPrompt, 'stage', () => Ed.feedKey('C-g', true)));
  await assert.rejects(apply(quitPrompt, 'stage', true), /expired/i);
  const pending = await pick('stage');
  await assert.rejects(confirm(Ed, L, pending, 'stage', () => {
    go('-before'); go('+after'); Ed.feedKey('y', true);
  }), /Git status changed/);
  // Leaving Visual state runs Scheme hooks. Neither the old selection nor
  // the new row is approved if one moves point before the question.
  go('+after'); await keys('V');
  L.evalText("(define (jump-from-index-selection) (goto-char 1)) (add-hook! 'evil-visual-state-exit-hook 'jump-from-index-selection)");
  try {
    await keys('s'); if (owner.prompt) await keys('y');
    assert.equal(git('show', ':a'), 'before\n', 'a Visual-state hook displaced the selected row');
  } finally { L.evalText("(remove-hook! 'evil-visual-state-exit-hook 'jump-from-index-selection)"); }
  // Synchronous callers must freeze the issued row too. Move from a hunk
  // to a whole-file heading before the deferred continuation can run.
  go('+after'); L.evalText("(call-interactively 'git-status-stage)"); go('modified   a');
  await Ed.whenIdle();
  assert.equal(git('show', ':a'), 'before\n', 'no fallback to whole-file add');
  assert.equal(owner.prompt, null);
  const queued = await pick('stage');
  const refused = Promise.withResolvers<unknown>();
  Ed.deferCommand(async () => {
    Ed.unreadKeys(['y'], true);
    try { refused.resolve(await Ed.callWithEditorIO(L.intern('%worktree-confirm-apply!'), [queued, L.intern('stage')])); }
    catch (e) { refused.reject(e); }
  });
  await assert.rejects(refused.promise, /fresh input/i);
  assert.equal(git('show', ':a'), 'before\n');
  const replayed = await pick('stage');
  await assert.rejects(confirm(Ed, L, replayed, 'stage', () => Ed.replayMacro(['y'], 1)), /fresh input/i);
  assert.equal(git('show', ':a'), 'before\n');
  const index = path.join(repo, '.git', 'index'), real = proc.gitIndex;
  for (const move of ['row', 'Visual', 'buffer', 'in-command row', 'in-command Visual'] as const) {
    await t.test(`issued consent cannot survive ${move} ABA`, async () => {
      await pick('stage');
      if (move === 'Visual') { go('-before'); await keys('V j'); }
      if (move === 'in-command Visual') EvilCore.setState(b, 'normal');
      const old = L.call('%worktree-apply-target', [L.intern('stage')]);
      const receipt = await confirm(Ed, L, old, 'stage');
      assert.equal(L.pr(receipt), '#<worktree-consent>');
      const before = fs.readFileSync(index);
      // Stop a regression from installing anything, without hiding whether it
      // reached the real transaction's prepare boundary.
      proc.gitIndex = (...args: Parameters<typeof real>) => {
        if (args[0] === 'prepare') throw Error('expired selection reached index prepare');
        return real(...args);
      };
      try {
        if (move.startsWith('in-command')) {
          L.evalText(`(define (apply-after-detour old receipt detour)
            (detour) (worktree-apply! old (vector 'stage) receipt))`);
          const detour = move === 'in-command row' ? '(let ((at (point))) (goto-char 1) (goto-char at))'
            : '(evil-select-region (point) (+ (point) 1)) (evil-exit-visual-state)';
          await assert.rejects(Ed.callWithEditorIO(L.intern('apply-after-detour'),
            [old, receipt, L.evalText(`(lambda () ${detour})`)]), /Git status changed/);
        } else {
          if (move === 'buffer') { Ed.setWindowBuffer(origin); Ed.setWindowBuffer(b); }
          else await keys(move === 'row' ? 'k j' : 'V ESC');
          if (move === 'Visual') EvilCore.setState(b, 'motion');
          await assert.rejects(apply(old, 'stage', receipt), /Git status changed/);
        }
        assert.deepEqual(fs.readFileSync(index), before);
      } finally {
        proc.gitIndex = real;
        if (b.evilState !== 'motion') EvilCore.setState(b, 'motion');
      }
    });
  }
  await t.test('another frame cannot spend an issued file grant', async () => {
    go('modified   a');
    const request = L.call('%git-index-request', [L.intern('unstage')]);
    const run = () => Ed.callWithEditorIO(L.intern('%git-apply-files!'), [request[1], L.intern('unstage')]);
    const before = fs.readFileSync(index);
    await assert.rejects(Ed.withCommandFrame(elsewhere, run), /Git status changed/);
    assert.equal(await run(), false, 'the owner still has its one-shot request');
    await ready();
    assert.deepEqual(fs.readFileSync(index), before);
  });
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
  const receipt = await confirm(Ed, L, status, 'stage', () => {
    assert.match(owner.prompt, /^Stage this hunk of a\?/);
    Ed.feedKey('y', true);
  });
  fs.writeFileSync(other, 'two\n'); git('add', '--', 'other');
  const original = fs.readFileSync(index);
  await assert.rejects(apply(status, 'stage', receipt), /Git status changed/);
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
  await assert.rejects(apply(rows[0], 'stage', true), /Invalid or expired/);
  await assert.rejects(apply(await pick('stage'), 'unstage', true), /issued hunk operation/);
  await assert.rejects(apply(await pick('stage'), 'stage', false), /consent/);
  const approved = await confirm(Ed, L, valid, 'stage');
  await assert.rejects(apply(await pick('stage'), 'stage', approved), /consent/, 'even another pick of the same row cannot borrow consent');
  let blocked = false;
  const beforeQuit = fs.readFileSync(index);
  proc.gitIndex = async (...args: Parameters<typeof real>) => {
    const result = await real(...args);
    if (args[0] === 'prepare') Ed.feedKey('C-g', true);
    return result;
  };
  await assert.rejects(apply(await pick('stage'), 'stage'), /cancelled before installation/);
  assert.deepEqual(fs.readFileSync(index), beforeQuit); assert.equal(fs.existsSync(index + '.lock'), false);
  const rejectOtherFrame = () => assert.rejects(
    Ed.withCommandFrame(elsewhere, () => apply(valid, 'stage', true)), /Git status changed/);
  await rejectOtherFrame();
  proc.gitIndex = async (...args: Parameters<typeof real>) => {
    const result = await real(...args);
    if (args[0] === 'prepare') {
      fs.writeFileSync(other, 'three\n');
      assert.throws(() => git('add', '--', 'other'), /index.lock/); blocked = true;
      await rejectOtherFrame(); // Not even a running operation belongs to this caller.
      await assert.rejects(apply(valid, 'stage', true), /fresh consent/, 'another call in this frame does not own it either');
    }
    return result;
  };
  await apply(valid, 'stage', approved); assert.ok(blocked);
  await assert.rejects(apply(valid, 'stage', approved), /expired/i);
  assert.equal(git('show', ':a'), 'after\n'); assert.equal(git('show', ':other'), 'two\n');
  proc.gitIndex = real; await keys('g r');
  await ready();
  const restore = await pick('unstage'), restoreConsent = await confirm(Ed, L, restore, 'unstage');
  go('modified   a'); await assert.rejects(apply(restore, 'unstage', restoreConsent)); assert.equal(git('show', ':a'), 'after\n');
  await apply(await pick('unstage'), 'unstage'); assert.equal(git('show', ':a'), 'before\n');
  assert.equal(fs.readFileSync(a, 'utf8'), 'after\n'); assert.equal(fs.existsSync(index + '.lock'), false);
  // Successive edits to independent paths are allowed after our own exact
  // install, without re-reading everybody's diffs between them.
  await keys('g r');
  await ready();
  await pick('stage'); await keys('s');
  assert.match(owner.prompt, /^Stage this hunk of a\?/); await keys('y'); await ready();
  assert.equal(git('show', ':a'), 'after\n');
  const unfoldOther = async () => {
    if (!b.text.split('\n').includes('+three')) { go('modified   other…'); await keys('TAB'); }
    go('+three');
  };
  await unfoldOther(); await keys('s'); assert.match(owner.prompt, /^Stage this hunk of other\?/); await keys('y'); await ready();
  assert.equal(git('show', ':other'), 'three\n');
  // A third-party writer immediately after the final rename is not our
  // successor receipt. The (unchanged) other row must still reject globally.
  proc.gitIndex = async (...args: Parameters<typeof real>) => {
    const receipt = await real(...args);
    if (args[0] === 'install') { fs.writeFileSync(path.join(repo, 'third'), 'raced\n'); git('add', '--', 'third'); }
    return receipt;
  };
  await pick('unstage'); await keys('u'); assert.match(owner.prompt, /^Unstage this hunk of a\?/); await keys('y');
  proc.gitIndex = real;
  assert.equal(git('show', ':a'), 'before\n');
  await unfoldOther();
  const oldOther = L.call('%worktree-apply-target', [L.intern('unstage')]);
  await assert.rejects(apply(oldOther, 'unstage'), /Git status changed/);
  assert.equal(git('show', ':third'), 'raced\n');
  assert.equal(git('show', ':other'), 'three\n');
  await keys('g r'); await ready();
  await pick('stage'); await keys('V s');
  assert.match(owner.prompt, /^Stage the selected lines of a/); await keys('y'); await ready();
  assert.equal(b.evilState, 'motion');
  assert.equal(git('show', ':a'), 'before\nafter\n', 'only the Visual addition was staged');
  assert.equal(fs.readFileSync(a, 'utf8'), 'after\n');
});

for (const mode of ['direct', 'gen'] as const) test(`checked hunk publication evidence (${mode})`, async t => {
  const { Ed, EdHost, Vc, VcDiff, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-publish-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const repo = path.join(dir, 'checkout'), main = path.join(dir, 'main');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
  git(dir, 'init', '-q', main);
  fs.writeFileSync(path.join(main, 'a'), 'before\n'); fs.writeFileSync(path.join(main, 'other'), 'one\n');
  git(main, 'add', '.'); git(main, '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base');
  const earlier = git(main, 'rev-parse', 'HEAD');
  git(main, '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'tip');
  git(main, 'worktree', 'add', '-q', '-b', 'selection', repo);
  const a = path.join(repo, 'a'), other = path.join(repo, 'other'), gitfile = path.join(repo, '.git');
  const admin = git(repo, 'rev-parse', '--absolute-git-dir').trim(), index = path.join(admin, 'index');
  fs.writeFileSync(a, 'after\n');
  const patch = git(repo, 'diff', '--', 'a'), file = VcDiff.parse(patch)[0];
  // Capture two ordinary indexes as opaque, inert data. No helper is registered or run.
  git(repo, 'add', '--', 'a'); fs.writeFileSync(other, 'two\n'); git(repo, 'add', '--', 'other');
  const extra = fs.readFileSync(index); git(repo, 'reset', '-q', 'HEAD', '--', 'a', 'other');
  const unchanged = fs.readFileSync(index);
  const proc = EdHost.proc = fakeProc(), spawn = proc.spawn, io = proc.gitIndex, write = proc.write, runIndexProof = Vc.runIndexProof;
  EdHost.files = { cwd: repo, truename: fs.realpathSync, resolve: (p: string) => path.resolve(repo, p),
    exists: fs.existsSync, tree: { names: fs.readdirSync, entry(p: string) {
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      return st ? { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', size: st.size, mode: st.mode & 0o7777 } : null;
    } } };
  installVcPathIdentities(EdHost.files, Ed, L);
  const head = path.join(admin, 'HEAD'), branch = git(repo, 'symbolic-ref', 'HEAD').trim();
  const oid = git(repo, 'rev-parse', 'HEAD').trim(), ref = path.join(main, '.git', branch);
  const branchHead = fs.readFileSync(head), pointer = fs.readFileSync(gitfile), refBytes = fs.readFileSync(ref);
  for (const change of ['missing group receipt', 'extra entry', 'wrong blob', 'quit at seal', 'quit at manifest',
    'blob write failed', 'blob budget', 'quit at replay', 'quit after dispatch', 'published bytes', 'selected file', 'symbolic HEAD', 'branch tip', 'gitfile'] as const) {
    await t.test(change, async () => {
      const r = await Ed.openWorktreeRepo(repo, 'git', (close: () => void) => t.after(close));
      const revision = await Ed.worktreeIndexRevision(r);
      const token = Ed.issueWorktreeApply({ operation: 'stage', repo: r, origin: Ed.E.current, frame: Ed.E.implicit,
        win: Ed.E.sel, path: 'a', revision, diffRevision: '', file, hunk: 0, question: 'Stage this hunk of a?', patch: () => patch, check() {}, async verify() {} });
      let candidate: string | null = null, reached = false;
      let applies = 0;
      const start = proc.calls.length;
      if (change === 'blob budget') {
        // Leave room for the sealed manifest and only one byte of object data.
        // Each read by itself would fit the cap if the second forgot the first.
        Vc.runIndexProof = (repoHandle: unknown, proof: string, _max: number, select: Function) => {
          const bytes = execFileSync('git', ['ls-files', '--stage', '-v', '-z', '--debug'], { cwd: repo, env: { ...env, GIT_INDEX_FILE: proof } });
          return runIndexProof(repoHandle, proof, bytes.length + 1, select);
        };
      }
      if (change === 'blob write failed') proc.write = (id, text) => {
        if (proc.calls.some(c => c.id === id && c.argv.includes('--batch'))) { reached = true; throw Error('cannot send proof query'); }
        return write(id, text);
      };
      proc.spawn = (args, opts, on) => spawn(args, opts, (kind, data) => {
        if (kind === 'exit' && candidate && args.includes('--cached') && args.includes('apply') && typeof data !== 'string') {
          if (change === 'extra entry' || change === 'wrong blob') { fs.writeFileSync(candidate, change === 'extra entry' ? extra : unchanged); reached = true; }
          if (change === 'missing group receipt') { data = { ...data }; delete data.groupComplete; reached = true; }
          if (change === 'quit at replay' && ++applies === 2) { Ed.feedKey('C-g', true); reached = true; }
        }
        if (kind === 'exit' && change === 'quit at manifest' && opts.env?.GIT_INDEX_FILE?.endsWith('/proof') && args.includes('ls-files')) {
          Ed.feedKey('C-g', true); reached = true;
        }
        if (kind === 'exit' && change === 'blob budget' && args.includes('--batch') && typeof data !== 'string') reached = data.truncated;
        on(kind, data);
      });
      proc.gitIndex = async (...args: Parameters<typeof io>) => {
        if (args[0] === 'install') {
          if (change === 'published bytes') { fs.writeFileSync(args[1], unchanged); reached = true; }
          if (change === 'selected file') { fs.writeFileSync(a, 'later\n'); reached = true; }
          if (change === 'symbolic HEAD') { fs.writeFileSync(head, oid + '\n'); reached = true; }
          if (change === 'branch tip') { fs.writeFileSync(ref, earlier); reached = true; }
          if (change === 'gitfile') { fs.writeFileSync(gitfile, 'gitdir: changed\n'); reached = true; }
        }
        const result = await io(...args);
        if (args[0] === 'prepare') candidate = result;
        if (args[0] === 'seal' && change === 'quit at seal' || args[0] === 'install' && change === 'quit after dispatch') {
          Ed.feedKey('C-g', true); reached = true;
        }
        return result;
      };
      try {
        const consent = await confirm(Ed, L, token, 'stage');
        const outcome = await Ed.callWithEditorIO(L.intern('worktree-apply!'), [token, [L.intern('stage')], consent]).then(() => 'installed', () => 'refused');
        assert.ok(reached, 'exercised the requested boundary');
        if (change === 'quit after dispatch') {
          assert.equal(outcome, 'installed'); assert.equal(git(repo, 'show', ':a'), 'after\n');
          assert.match(Ed.getBuffer('*Messages*').text, /installation finished after the quit request/);
        } else {
          assert.equal(outcome, 'refused'); assert.deepEqual(fs.readFileSync(index), unchanged);
        }
        assert.equal(fs.existsSync(index + '.lock'), false);
        if (change === 'quit at manifest' || change === 'extra entry')
          assert.ok(!proc.calls.slice(start).some(c => c.argv.includes('--batch')), 'no object query for a refused manifest');
        assert.deepEqual(proc.running(), [], 'proof reads drained before refusal');
      } finally {
        proc.spawn = spawn; proc.gitIndex = io; proc.write = write; Vc.runIndexProof = runIndexProof;
        fs.writeFileSync(a, 'after\n'); fs.writeFileSync(head, branchHead); fs.writeFileSync(ref, refBytes);
        fs.writeFileSync(gitfile, pointer); fs.writeFileSync(index, unchanged);
      }
    });
  }
});
