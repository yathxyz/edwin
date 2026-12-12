import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc } from './fake-proc.mts';
import { installVcPathIdentities } from './vc-test-helpers.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`explicit file comparisons (${mode})`, async t => {
  const { Ed, EdHost, L, EdSideDiffAlgorithm } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-compare-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  function repo(name: string) {
    const root = path.join(temp, name); fs.mkdirSync(root);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-q'); fs.writeFileSync(path.join(root, 'page'), name + '\n'); git('add', 'page');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'initial');
    fs.writeFileSync(path.join(root, 'page'), 'working\n'); return root;
  }
  const root = repo('issuer'), foreign = repo('foreign'), file = path.join(root, 'page');
  EdHost.proc = fakeProc(); EdHost.files = { cwd: root, exists: fs.existsSync, resolve: (p: string) => path.resolve(root, p),
    label: (p: string) => path.relative(root, p),
    truename: (p: string) => fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(root, p), tree: { entry(p: string) {
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      return st && { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', size: st.size, mode: st.mode };
    } } };
  installVcPathIdentities(EdHost.files, Ed, L);
  const make = (buffer: Edwin) => Ed.makeFrame(null, { buffer, backend: { size: () => ({ cols: 100, rows: 24 }), draw() {} } });
  const origin = Ed.getBufferCreate('compare issuer'), peer = Ed.getBufferCreate('unrelated frame');
  const a = make(origin), b = make(peer); Ed.selectFrame(a);
  t.after(() => { b.destroy(); a.destroy(); });
  const call = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(L.intern(name), args);
  const index = L.intern('index'), diff = L.intern('diff'), snapshot = L.intern('snapshot'), working = L.intern('working');
  const gitBackend = L.intern('git'), jjBackend = L.intern('jj');
  function go(buffer: Edwin, match: RegExp) {
    const row = buffer.text.split('\n').findIndex((line: string) => match.test(line));
    assert.ok(row >= 0, buffer.text);
    buffer.pt = Ed.lineStartB(buffer, row + 1);
  }
  function choice(command: string, key: string) {
    const offered = L.call('cdr', [L.call(command, [])]);
    return L.call('cadr', [L.call('assq', [L.intern(key), offered])]);
  }
  async function read(o: unknown, backend: unknown) {
    const repo = await call('worktree-open', o, backend), stream = L.call('worktree-snapshot', [repo, diff, false]);
    const [rows, more] = await call('view-stream-next', stream, 3, 4);
    assert.equal(more, false); assert.deepEqual(Array.from(rows, (row: Edwin) => row[0].name), ['snapshot', 'working']);
    return { o, repo, stream, rows };
  }
  const publish = '%worktree-publish-panes!';
  async function restore(o?: unknown) {
    if (a.tab.name === 'Diff') await call('diff-close');
    if (o) L.call('%worktree-release-origin!', [o]);
    Ed.setWindowBuffer(origin);
  }
  await t.test('a supplied file cannot choose an unrelated repository', async () => {
    const other = path.join(foreign, 'page');
    try {
      await assert.rejects(call('diff-file-index', other), /repository|worktree/i);
      assert.equal(Ed.findLocalFile(other, true), null);
      assert.equal(a.sel.buffer, origin);
    } finally { if (a.tab.name === 'Diff') await call('diff-close'); }
  });
  await t.test('a failed conflict comparison releases only its own unchanged file visit', async st => {
    const plain = path.join(root, 'plain'); fs.writeFileSync(plain, 'ordinary file\n');
    let b = Ed.getBufferCreate('plain'); b.text = 'same name, not a file';
    await assert.rejects(call('diff-file-conflict', plain), /conflict markers/);
    assert.equal(Ed.findLocalFile(plain, true), null);
    assert.equal(b.text, 'same name, not a file');
    const beforeKill = Ed.hooks.beforeBufferKill;
    Ed.hooks.beforeBufferKill = (candidate: Edwin) => {
      beforeKill?.(candidate);
      if (candidate.file === plain) candidate.text = 'claimed during cleanup';
    };
    try {
      await assert.rejects(call('diff-file-conflict', plain), /conflict markers/);
      const claimed = Ed.findLocalFile(plain, true);
      assert.equal(claimed?.text, 'claimed during cleanup');
      Ed.closeServerBuffer(claimed);
    } finally { Ed.hooks.beforeBufferKill = beforeKill; }
    const display = Ed.hooks.visited;
    Ed.hooks.visited = (...args: Edwin[]) => {
      display?.(...args);
      if (args[1] === plain) { b = args[0]; b.text = 'edited by the user'; b.modified = true; }
    };
    st.after(() => { Ed.hooks.visited = display; });
    await assert.rejects(call('diff-file-conflict', plain));
    assert.equal(Ed.findLocalFile(plain, true), b); assert.equal(b.text, 'edited by the user');
  });
  await t.test('standalone conflict markers need no repository or process', async () => {
    const loose = path.join(temp, 'loose'); fs.mkdirSync(loose);
    const f = path.join(loose, 'merge'); fs.writeFileSync(f, '<<<<<<< left\nours\n=======\ntheirs\n>>>>>>> right\n');
    const buffer = await Ed.visit(f, false); Ed.setWindowBuffer(buffer);
    const proc = EdHost.proc; EdHost.proc = undefined;
    try {
      await call('diff-file-conflict', f);
      assert.deepEqual(Array.from(Ed.leaves(a.wroot), (w: Edwin) => w.buffer.text), ['ours\n', buffer.text, 'theirs\n']);
      const ours = Ed.leaves(a.wroot)[0].buffer;
      ours.file = path.join(loose, 'taken-over'); ours.text = 'belongs to a different file';
      L.call('insert', ['result edit\n']);
      await new Promise(resolve => setTimeout(resolve, 125)); // Let the debounced comparison refresh run.
      assert.equal(ours.text, 'belongs to a different file');
    } finally { EdHost.proc = proc; if (a.tab.name === 'Merge') await call('diff-close'); Ed.setWindowBuffer(origin); }
  });
  await t.test('a buffer-list hook cannot substitute text for the issued snapshot pane', async () => {
    L.evalText(`(define (compare-test-edit-pane)
                  (let ((b (get-buffer "*page (index)*")))
                    (when b (with-current-buffer b
                              (with-inhibit-read-only (erase-buffer) (insert "not from Git"))))))
                (add-hook! 'buffer-list-update-hook compare-test-edit-pane)`);
    try {
      await assert.rejects(call('diff-file-index', file), /snapshot pane changed/i);
      assert.equal(a.sel.buffer, origin);
      assert.equal(Ed.getBuffer('*page (index)*').text, 'not from Git');
    } finally {
      L.evalText("(remove-hook! 'buffer-list-update-hook compare-test-edit-pane)");
      if (a.tab.name === 'Diff') await call('diff-close');
    }
  });
  await t.test('only matching stream and pane revisions can publish; layout does not supply bytes', async () => {
    function readFile() {
      const [o, backend] = L.call('%worktree-file-comparison', [index, file, false]);
      return read(o, backend);
    }
    const x = await readFile(), y = await readFile(), plan = [working, snapshot];
    try {
      await assert.rejects(call(publish, x.o, x.repo, y.stream, plan, y.rows[0][1], working));
      await assert.rejects(call(publish, x.o, x.repo, x.stream, plan, y.rows[0][1], working));
      assert.equal(a.sel.buffer, origin);
      y.rows[0][2][1] = 'not-the-file'; y.rows[0][2][2] = 'not-the-revision';
      await call(publish, y.o, y.repo, y.stream, plan, y.rows[0][1], working);
      assert.deepEqual(Array.from(Ed.leaves(a.wroot), (w: Edwin) => w.buffer.text), ['working\n', 'issuer\n']);
      assert.equal(a.sel.buffer.file, file);
    } finally {
      if (a.tab.name === 'Diff') await call('diff-close');
      L.call('%worktree-release-origin!', [x.o]); L.call('%worktree-release-origin!', [y.o]);
    }
  });
  await t.test('an exhausted Git status index stream rejects a newer index entry', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    await call('git-status');
    await Ed.vcDisplayCheck(Ed.E.current);
    const status = a.sel.buffer, tab = a.tab;
    go(status, /^modified +page/);
    const o = choice('%git-compare-row', 'index');
    try {
      const x = await read(o, gitBackend);
      git('add', 'page');
      assert.equal(git('show', ':page'), 'working\n');
      await assert.rejects(call(publish, o, x.repo, x.stream, [snapshot, working], x.rows[0][1], working), /index entry changed.*refresh/i);
      assert.equal(a.tab, tab); assert.equal(a.sel.buffer, status);
    } finally { git('reset', '-q', 'HEAD', '--', 'page'); await restore(o); }
  });
  await t.test('interactive diff-file-index rejects insertion of a missing entry during alignment', async st => {
    const untracked = path.join(root, 'untracked');
    fs.writeFileSync(untracked, 'working copy of untracked file\n');
    const indexPath = path.join(root, '.git', 'index'), alternate = path.join(temp, 'staged-index');
    const before = fs.readFileSync(indexPath);
    fs.writeFileSync(alternate, before);
    execFileSync('git', ['add', '--', 'untracked'], {
      cwd: root, env: { ...process.env, GIT_INDEX_FILE: alternate }, stdio: 'pipe',
    });
    const after = fs.readFileSync(alternate);
    const live = await Ed.visit(untracked, false);
    Ed.setWindowBuffer(live);
    const tab = a.tab, calc = EdSideDiffAlgorithm.job;
    const align = st.mock.method(EdSideDiffAlgorithm, 'job', (...args: unknown[]) => {
      // Change the index bytes without also tripping the independent .git directory guard.
      fs.writeFileSync(indexPath, after);
      return calc(...args);
    });
    try {
      const messages = Ed.getBuffer('*Messages*').text.length;
      await Ed.runCommand(L.intern('diff-file-index'));
      await Ed.whenIdle();
      assert.equal(align.mock.callCount(), 1);
      assert.match(Ed.getBuffer('*Messages*').text.slice(messages), /index entry changed.*refresh/i);
      assert.equal(a.tab, tab); assert.equal(a.sel.buffer, live);
    } finally {
      await restore();
      fs.writeFileSync(indexPath, before);
      fs.unlinkSync(untracked);
    }
  });
  await t.test('an exhausted jj working-copy stream rejects an operation changed during alignment', async st => {
    const dir = path.join(temp, 'jj'), name = path.join(dir, 'jj-page');
    fs.mkdirSync(dir);
    const jj = (...args: string[]) => execFileSync('jj', args, {
      cwd: dir, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, JJ_CONFIG: '/dev/null', JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid' },
    });
    jj('git', 'init');
    fs.writeFileSync(name, 'parent\n'); jj('commit', '-m', 'parent');
    fs.writeFileSync(name, 'working\n'); jj('describe', '-m', 'working');
    const from = Ed.getBufferCreate('open jj workspace');
    from.file = path.join(dir, 'not-visited'); Ed.setWindowBuffer(from);
    await call('jj-log');
    await Ed.vcDisplayCheck(Ed.E.current);
    go(a.sel.buffer, /^@ /);
    Ed.feedKey(Ed.kbd('RET'), true); await Ed.whenIdle();
    const change = a.sel.buffer, tab = a.tab;
    assert.equal(change.mode, 'jj-change-mode', Ed.getBuffer('*Messages*').text);
    go(change, /^modified +jj-page/);
    const o = choice('%jj-compare-row', 'parent');
    try {
      const x = await read(o, jjBackend);
      const calc = EdSideDiffAlgorithm.job;
      const align = st.mock.method(EdSideDiffAlgorithm, 'job', (...args: unknown[]) => {
        jj('bookmark', 'create', 'after-alignment-start');
        return calc(...args);
      });
      await assert.rejects(call(publish, o, x.repo, x.stream, [snapshot, working], x.rows[0][1], working), /operation changed.*refresh/i);
      assert.equal(align.mock.callCount(), 1);
      assert.equal(a.tab, tab); assert.equal(a.sel.buffer, change);
    } finally { await restore(o); }
  });
  await t.test('focus changing during alignment publishes only in the issuing frame', async st => {
    const calc = EdSideDiffAlgorithm.job;
    st.mock.method(EdSideDiffAlgorithm, 'job', (...args: unknown[]) => {
      queueMicrotask(() => Ed.selectFrame(b)); return calc(...args);
    });
    const collision = Ed.getBufferCreate('*page (index)*'); collision.text = 'belongs to the user';
    b.sel.dedicated = true;
    try {
      await call('diff-file-index', file);
      assert.equal(Ed.E.frame, b); assert.equal(b.sel.buffer, peer); assert.equal(b.tabs.length, 1);
      assert.equal(a.tab.name, 'Diff');
      assert.deepEqual(Array.from(Ed.leaves(a.wroot), (w: Edwin) => w.buffer.text), ['issuer\n', 'working\n']);
      assert.equal(collision.text, 'belongs to the user');
    } finally { b.sel.dedicated = false; Ed.selectFrame(a); if (a.tab.name === 'Diff') await call('diff-close'); }
  });
  await t.test('replacing the selected file across the revision prompt cannot change its identity', async st => {
    const live = await Ed.visit(file, false); Ed.setWindowBuffer(live);
    st.mock.method(Ed, 'readMini', async () => {
      fs.renameSync(file, file + '.old'); fs.writeFileSync(file, 'a replacement\n');
      Ed.setWindowBuffer(origin); Ed.closeServerBuffer(live); return 'HEAD';
    });
    const old = a.tab;
    await Ed.runCommand(L.intern('diff-file-revision'));
    await Ed.whenIdle();
    assert.equal(a.tab, old); assert.equal(a.sel.buffer, origin);
    assert.equal(Ed.findLocalFile(file, true), null);
  });
});
