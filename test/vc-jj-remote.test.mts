// jj's remotes and bookmarks from its log and change view (src/vc-jj.ts: f fetch, p push, b bookmarks) in the
// headless runtime, with real jj and git from PATH (the check brings nixpkgs' jujutsu) through Ed.proc over
// fake-proc.mts's host.proc, against local bare remotes in throwaway workspaces under a throwaway HOME. Nothing
// reaches the network. Each operation's argv is checked after the runner's switches, and what it leaves is read
// back with jj's own template and plain git in the remote. One Edwin per process, so the cases run in order.
// Run: node --test test/vc-jj-remote.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';
import { afterReplay, pauseVcRun } from './vc-test-helpers.mts';
import { readRegular } from './checked-local-files.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
const { Vc } = globalThis as unknown as { Vc: Edwin };
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-jj-remote-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config', 'jj'), { recursive: true });
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid', JJ_TIMESTAMP: '2026-01-01T00:00:00+00:00',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'JJ_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_SSH', 'GIT_SSH_COMMAND', 'JJ_EDITOR', 'EDITOR', 'VISUAL']) delete process.env[k];
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const proc = fakeProc();
const host = ed.host as NodeHost & { proc?: FakeProc; files?: Edwin };
host.proc = proc;
/* As the native host (native/js/host-native.ts) names files: `..` dropped as text before the file system sees the
   name (path.resolve does so), and the true name the real path of that. */
const named = (n: string) => path.resolve(root, n);
host.files = {
  readRegular,
  read(n: string) { try { return fs.readFileSync(named(n), 'utf8'); } catch (e) { return null; } },
  exists: (n: string) => fs.existsSync(named(n)), resolve: named, label: (n: string) => n,
  truename: (n: string) => { try { return fs.realpathSync(named(n)); } catch (e) { return named(n); } },
  write(n: string, text: string) { fs.writeFileSync(n, text); return true; }, remove() { throw new Error('not here'); }, list: () => [] as string[], cwd: root,
  tree: {
    names: (d: string) => fs.readdirSync(d),
    entry(p: string) {
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch (e) { return null; }
      const dir = st.isSymbolicLink() ? (() => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } })() : undefined;
      return { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777, dir };
    },
  },
};

const run = (cwd: string, prog: string, args: string[]) =>
  execFileSync(prog, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' });
const jj = (cwd: string, ...args: string[]) => run(cwd, 'jj', ['--no-pager', '--color=never', ...args]);
const git = (cwd: string, ...args: string[]) => run(cwd, 'git', args);
const mkdir = (...p: string[]) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const of = (cwd: string, rev: string, template: string) => jj(cwd, 'log', '--no-graph', '--ignore-working-copy', '-r', rev, '-T', template + ' ++ "\\n"').replace(/\n$/, '');
const changeOf = (cwd: string, rev: string) => of(cwd, rev, 'change_id');
const commitOf = (cwd: string, rev: string) => of(cwd, rev, 'commit_id');
const shortOf = (cwd: string, rev: string) => of(cwd, rev, 'change_id.shortest(8)');
/* A remote's branch, by plain git in the bare repository: its commit, or '' when it has none. */
const remoteHas = (bare: string, branch: string) => { try { return git(bare, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + branch).trim(); } catch (e) { return ''; } };
/* jj's bookmarks, as `NAME` (local) or `NAME@REMOTE`, with the commit each points to, read by jj itself. */
const bookmarks = (cwd: string) => jj(cwd, 'bookmark', 'list', '--all-remotes', '--ignore-working-copy', '-T',
  'if(remote, name ++ "@" ++ remote, name) ++ " " ++ if(tracked, "tracked ", "") ++ if(normal_target, normal_target.commit_id(), "-") ++ "\\n"')
  .split('\n').filter(l => l && !/@git /.test(l)).sort();

const keys = async (k: string) => { await ed.keys(k); await Ed.whenIdle(); await Ed.vcDisplayCheck(E.current); };
const lines = (): string[] => E.current.text.split('\n');
/* A command as a command's task runs it, the way the bookmark and remote commands (Scheme that waits) must run. */
const cmd = (name: string) => Ed.callWithEditorIO(ed.L.intern(name), []) as Promise<unknown>;
const call = (name: string, ...args: unknown[]) => ed.L.call(name, args);
const errorOf = async (p: Promise<unknown>) => { try { await p; } catch (e) { return Ed.errorText(e) as string; } return null; };
/* Wait, up to 30 s, for what a child does after a key. */
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 30000) assert.fail(`timed out waiting for ${what}\n${lastMessage()}`);
  await Ed.whenIdle();
};
const asked = async (p: string) => { await until(() => (E.mini && E.mini.prompt) === p, `the prompt ${JSON.stringify(p)} (now ${JSON.stringify(E.mini && E.mini.prompt)})`); };
const question = async (p: string) => { await until(() => E.prompt === p + ' (y or n) ', `the question ${JSON.stringify(p)} (now ${JSON.stringify(E.prompt)})`); };
const answer = async (text: string) => { await ed.type(text + '\n'); await Ed.whenIdle(); };
const macroYes = async () => {
  Ed.replayMacro(['y'], 1);
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
};
/* The operation done: a message said since MARK that is not the one saying it started, every child ended. */
const marked = () => Ed.getBuffer('*Messages*').text.length;
const done = async (mark: number) => {
  await until(() => !proc.running().length && Ed.getBuffer('*Messages*').text.slice(mark).split('\n').some((l: string) => l && !l.endsWith('… (see *vc-process*)')), 'the operation\'s message');
};
/* An argv's part after the runner's fixed switches; the jj calls since N whose subcommand starts with FIRST. */
const sub = (argv: string[]) => argv.slice(argv.findIndex((a, i) => i > 0 && ['op', 'log', 'workspace', 'bookmark', 'git'].includes(a)))
  .filter(a => a !== '--ignore-working-copy' && !/^--at-operation=[0-9a-f]{128}$/.test(a));
const jjCalls = (n: number, ...first: string[]) => proc.calls.slice(n).filter(c => path.basename(c.argv[0]) === 'jj' && first.every((w, k) => sub(c.argv)[k] === w));
const gitCalls = (n: number) => proc.calls.slice(n).filter(c => path.basename(c.argv[0]) === 'git');
const ops = (n: number, ...first: string[]) => jjCalls(n, ...first).map(c => sub(c.argv));
/* the jj git runs since N other than the local read of the remote list (fetch, push) */
const sent = (n: number) => ops(n, 'git').filter(a => a[1] !== 'remote');
const atHead = (dir: string) => '--at-operation=' + jj(dir, 'op', 'log', '--no-graph', '-n1', '-T', 'id', '--ignore-working-copy');
/* The settings the last jj call since N starting with FIRST got in its environment (GIT_CONFIG_COUNT, …), as [key, value]s. */
const configEnvOf = (n: number, ...first: string[]): [string, string][] => {
  const env = jjCalls(n, ...first).at(-1)!.opts.env || {};
  return Array.from({ length: +(env.GIT_CONFIG_COUNT ?? 0) }, (_, k) => [env['GIT_CONFIG_KEY_' + k]!, env['GIT_CONFIG_VALUE_' + k]!]);
};
const from = (file: string) => { const b = Ed.getBufferCreate(path.basename(file) + ' (vc-jj-remote test)'); b.file = file; Ed.setWindowBuffer(b); return b; };
const openLog = async (dir: string) => { from(path.join(dir, 'a.txt')); await keys('SPC g J'); assert.equal(E.current.mode, 'jj-log-mode', lastMessage()); };
/* Point to the log line of change ID (its first 8 letters). */
const onChange = (id: string) => {
  const i = lines().findIndex(l => l.split(' ')[1] === id.slice(0, 8));
  assert.ok(i >= 0, `a line of ${id} in\n${E.current.text}`);
  E.current.pt = Ed.lineStartB(E.current, i + 1);
};
const marker = (name: string) => path.join(root, 'marks', name);
fs.mkdirSync(path.join(root, 'marks'));
/* A script that records it ran in marks/NAME, then does what REST says (`exec git-receive-pack "$@"`, `exit 1`). */
const script = (name: string, rest: string) => {
  const p = path.join(root, 'bin-' + name);
  fs.writeFileSync(p, `#!/bin/sh\necho "$*" >> '${marker(name)}'\n${rest}\n`, { mode: 0o755 });
  return p;
};
const ranMark = (name: string) => fs.existsSync(marker(name));
/* The bookmark commands are Scheme over the write interface (scm/worktree-jj.scm): the kind of each outcome they get
   is recorded here, by wrapping the helper that says it. */
ed.eval(`(define jj-test--kind #f)
  (define jj-test--said jj--said)
  (set! jj--said (lambda (view what outcome) (set! jj-test--kind (vc-outcome-kind outcome)) (jj-test--said view what outcome)))`);
const lastKind = () => { const k = ed.eval('jj-test--kind'); return k === false ? false : (k as { name: string }).name; };

/* ---------- the fixture ---------- */
/* remote.git, bare, main with one commit; other: a git clone pushing as someone else would; ws: a colocated jj
   clone, main tracked, @ described `local work` with w.txt on main. */
const remote = mkdir('remote.git');
git(remote, 'init', '-q', '--bare', '-b', 'main');
const other = mkdir('other');
git(other, 'init', '-q', '-b', 'main');
write(path.join(other, 'a.txt'), 'a\n');
git(other, 'add', 'a.txt'); git(other, 'commit', '-q', '-m', 'first');
git(other, 'remote', 'add', 'origin', remote);
git(other, 'push', '-q', 'origin', 'main');
const otherCommit = (file: string, msg: string, branch = 'main') => {
  write(path.join(other, file), msg + '\n');
  git(other, 'add', file); git(other, 'commit', '-q', '-m', msg); git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/' + branch);
  return git(other, 'rev-parse', 'HEAD').trim();
};
jj(root, 'git', 'clone', remote, 'ws');
const ws = path.join(root, 'ws');
write(path.join(ws, 'w.txt'), 'w\n');
jj(ws, 'describe', '-m', 'local work');
const W = changeOf(ws, '@');

test('f f fetches from jj\'s remote and says what moved, in the background; f a from every remote; the git jj starts gets the hardening in its environment', async () => {
  const pushed = otherCommit('b.txt', 'second');
  await openLog(ws);
  for (const key of ['f', 'a']) {
    const n = proc.calls.length;
    Ed.replayMacro(['f', key, 'y'], 1);
    await Ed.whenIdle();
    assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
    assert.deepEqual(ops(n, 'git', 'fetch'), []);
    assert.notEqual(commitOf(ws, 'main@origin'), pushed);
  }
  const fetchOp = atHead(ws);
  let n = proc.calls.length, m = marked();
  await keys('f f');
  await done(m);
  assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch', '--remote=exact:"origin"']]);
  assert.ok(jjCalls(n, 'git', 'fetch')[0].argv.includes(fetchOp), 'the fetch uses the issued operation');
  assert.equal(lastMessage(), 'Fetched: bookmark: main@origin [updated] tracked');
  assert.equal(commitOf(ws, 'main@origin'), pushed);
  assert.equal(commitOf(ws, 'main'), pushed, 'the tracked bookmark follows');
  const env = configEnvOf(n, 'git', 'fetch');
  assert.deepEqual(env.slice(0, 4), [['protocol.ext.allow', 'never'], ['fetch.recurseSubmodules', 'false'], ['push.recurseSubmodules', 'no'], ['core.hooksPath', '/dev/null']]);
  assert.ok(env.some(([key, value]) => key === 'hook.reference-transaction.enabled' && value === 'false'));
  const probes = gitCalls(n);
  assert.ok(probes.length && probes.every(c => c.opts.timeout && c.opts.maxBytes), 'Git preflights are present and bounded');
  assert.ok(lines().some(l => l.includes(' main ') && l.includes(' second ')), `the log read again:\n${E.current.text}`);
  /* the git configuration was read from the colocated git repository */
  assert.ok(probes.some(c => c.argv.includes('--git-dir=' + ws + '/.jj/repo/store/../../../.git') && c.argv.includes('config')));
  n = proc.calls.length; m = marked();
  await keys('f f');
  await done(m);
  assert.equal(lastMessage(), 'Fetched: nothing new');
  n = proc.calls.length; m = marked();
  await keys('f a');
  await done(m);
  assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch', '--remote=exact:"origin"']]);
  assert.equal(lastMessage(), 'Fetched from every remote: nothing new');
});

test('non-device fetches ask about the remotes; a changed URL is refused', async () => {
  await openLog(ws);
  let n = proc.calls.length, m = marked();
  Ed.unreadKeys(['f', 'f']);
  await question("Fetch from origin?");
  await keys('y');
  await done(m);
  assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch', '--remote=exact:"origin"']]);
  n = proc.calls.length; m = marked();
  Ed.unreadKeys(['f', 'a']);
  await question('Fetch from every remote (origin)?');
  git(ws, 'remote', 'set-url', 'origin', other);
  try {
    await keys('y');
    await done(m);
    assert.equal(lastMessage(), 'The jj fetch remotes changed; nothing fetched. Review them again');
    assert.deepEqual(ops(n, 'git', 'fetch'), []);
  } finally { git(ws, 'remote', 'set-url', 'origin', remote); }
});

test('b c creates a bookmark on the change at point, its name quoted (one starting with - too); p p pushes it, a new bookmark there, tracked', async () => {
  await openLog(ws);
  onChange(W);
  const issued = `commit_id(${commitOf(ws, `change_id(${W})`)})`;
  let n = proc.calls.length;
  await keys('b c');
  await asked(`Create bookmark at ${shortOf(ws, `change_id(${W})`)} local work: `);
  await answer('feat');
  assert.deepEqual(ops(n, 'bookmark', 'create'), [['bookmark', 'create', '-r', issued, '--', '"feat"']]);
  assert.match(lastMessage(), /^Created 1 bookmarks pointing to /);
  assert.ok(bookmarks(ws).includes(`feat ${commitOf(ws, `change_id(${W})`)}`));
  /* a name that would be a switch, has a space at an end, or is past 255 bytes is refused before jj runs; one
     with a control character or U+FFFD is refused as an option (the prompt itself takes neither: given through a
     redefined command) */
  for (const bad of ['-lead', 'x'.repeat(256)]) {
    n = proc.calls.length;
    await keys('b c');
    await answer(bad);
    assert.equal(lastKind(), 'refused', lastMessage());
    assert.match(lastMessage(), /: Edwin does not give this name to jj; use a terminal$/);
    assert.deepEqual(ops(n, 'bookmark').filter(a => a[1] !== 'list'), []);
  }
  ed.eval(`(define jj-test--create jj-bookmark-create)
    (define-command (jj-bookmark-create) "A hostile b c: its own name." (let ((view (current-buffer)))
      (jj--said view "bookmark create" (vc-write-run view 'jj-bookmark-create (list (vc-write-target view 'change)) (list jj-test--name)))))
    (set-command-cooperative! 'jj-bookmark-create)`);
  try {
    for (const bad of ['a\u0007b', 'a\uFFFDb', 'a\u202Eb', ' lead', '-x', '']) {
      ed.eval(`(define jj-test--name "${bad}")`);
      n = proc.calls.length;
      ed.eval('(set! jj-test--kind #f)');
      await keys('b c');
      assert.equal(lastKind(), 'refused', `${JSON.stringify(bad)}: ${lastMessage()}`);
      assert.deepEqual(ops(n, 'bookmark').filter(a => a[1] !== 'list'), []);
    }
  } finally { ed.eval('(set! jj-bookmark-create jj-test--create)'); }
  /* names that look like a revset, a glob, a remote bookmark or a quoted string are made as those names exactly */
  const odd = ['a|b', 'glob:*', 'x@origin', 'sp ace', 'q"x', 'ab*', 'abc'];
  for (const name of odd) {
    n = proc.calls.length;
    await keys('b c');
    await answer(name);
    assert.deepEqual(ops(n, 'bookmark', 'create'), [['bookmark', 'create', '-r', issued, '--', JSON.stringify(name)]]);
  }
  /* (jj's list shows a name quoted when it is not a plain symbol) */
  const has = (name: string) => bookmarks(ws).some(l => l.startsWith(name + ' ') || l.startsWith(JSON.stringify(name) + ' '));
  for (const name of odd) assert.ok(has(name), `${name} in\n${bookmarks(ws).join('\n')}`);
  n = proc.calls.length;
  await keys('b c');
  await answer('main');
  assert.match(lastMessage(), /jj bookmark create failed \(exit 1\): Bookmark already exists: main/);
  /* deleted by its name exactly: ab* takes abc with it only as a pattern */
  onChange(W);
  n = proc.calls.length;
  await keys('b d');
  await answer('ab*');
  await question(`Delete bookmark ab*, on ${shortOf(ws, `change_id(${W})`)} local work (p d then deletes it on its remotes)?`);
  await keys('y');
  assert.deepEqual(ops(n, 'bookmark', 'delete'), [['bookmark', 'delete', '--', 'exact:"ab*"']]);
  assert.ok(!has('ab*') && has('abc'), bookmarks(ws).join('\n'));
  /* forget glob:* (b f, asked: a macro's y is no answer) */
  n = proc.calls.length;
  await keys('b f');
  await asked('Forget bookmark (abc): ');
  await answer('glob:*');
  const forget = `Forget bookmark glob:*, on ${shortOf(ws, `change_id(${W})`)} local work (any remote copies stay, untracked)?`;
  await question(forget);
  await macroYes();
  assert.equal(lastMessage(), 'Nothing forgotten: Confirmation requires fresh input in this frame');
  assert.deepEqual(ops(n, 'bookmark', 'forget'), []);
  await keys('b f');
  await answer('glob:*');
  await question(forget);
  await keys('y');
  assert.deepEqual(ops(n, 'bookmark', 'forget'), [['bookmark', 'forget', '--', 'exact:"glob:*"']]);
  assert.ok(!has('glob:*') && odd.filter(x => x !== 'ab*' && x !== 'glob:*').every(has), bookmarks(ws).join('\n'));
  jj(ws, 'bookmark', 'forget', '--', ...odd.filter(x => x !== 'ab*' && x !== 'glob:*').map(x => 'exact:' + JSON.stringify(x)));
  /* a name typed through a keyboard macro still asks before b d deletes it; the macro's y is no answer */
  jj(ws, 'bookmark', 'create', '-r', `change_id(${W})`, 'gone');
  await keys('g r');
  onChange(W);
  n = proc.calls.length;
  Ed.replayMacro(['b', 'd', 'g', 'o', 'n', 'e', 'RET', 'y'], 1);
  await Ed.whenIdle();
  assert.match(lastMessage(), /^Nothing deleted: Confirmation requires fresh input in this frame/);
  assert.deepEqual(ops(n, 'bookmark', 'delete'), []);
  assert.ok(bookmarks(ws).some(l => l.startsWith('gone ')));
  jj(ws, 'bookmark', 'forget', 'gone');
  await keys('g r');

  onChange(W);
  n = proc.calls.length;
  Ed.replayMacro(['p', 'p', 'y'], 1);
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.deepEqual(ops(n, 'git', 'push'), [['git', 'push', '--remote=origin', '--bookmark=exact:"feat"', '--dry-run']]);
  assert.equal(remoteHas(remote, 'feat'), '');
  n = proc.calls.length;
  const m = marked(), at = commitOf(ws, `change_id(${W})`);
  const pushOp = atHead(ws);
  await keys('p p');
  await done(m);
  const dry = ['git', 'push', '--remote=origin', '--bookmark=exact:"feat"', '--dry-run'];
  assert.deepEqual(ops(n, 'git', 'push'), [dry, dry, ['git', 'push', '--remote=origin', '--bookmark=exact:"feat"']]);
  for (const { argv } of jjCalls(n, 'git', 'push')) {
    assert.ok(argv.includes(pushOp), 'the plan and push consume the same issued operation');
    if (argv.includes('--dry-run')) assert.ok(argv.includes('--ignore-working-copy'));
  }
  assert.equal(lastMessage(), `Pushed to origin: bookmark: feat [add to ${at.slice(0, 12)}]`);
  assert.equal(remoteHas(remote, 'feat'), at);
  assert.ok(bookmarks(ws).includes(`feat@origin tracked ${at}`), bookmarks(ws).join('\n'));
  const env = new Map(configEnvOf(n, 'git', 'push'));
  assert.equal(env.get('core.hooksPath'), '/dev/null', 'an ordinary untrusted push cannot run repository hooks');
  assert.equal(env.get('hook.pre-push.enabled'), 'false', 'configured hooks are disabled too');
  /* pushing it again: nothing to push, said as jj says it */
  const k = marked();
  n = proc.calls.length;
  onChange(W);
  await keys('p p');
  await until(() => marked() > k && !proc.running().length, 'the message');
  assert.equal(lastMessage(), 'Nothing pushed: nothing changed');
  assert.equal(ops(n, 'git', 'push').length, 1, 'the dry run alone');
});

test('jj Git push requires workspace trust to preserve Git hooks, unlike its dry-run', async () => {
  const hook = path.join(ws, '.git', 'hooks', 'reference-transaction');
  const tree = host.files.tree, entry = tree.entry;
  tree.entry = (p: string) => p === hook ? { kind: 'file', mode: 0o755, size: 0, mtime: 0 } : entry(p);
  const key = `project-trust:${fs.realpathSync(ws)}`, request = Ed.proc.requestProjectTrust, asked: string[] = [];
  Ed.proc.requestProjectTrust = async (d: string) => { asked.push(d); return false; };
  const r = Vc.repo(ws), push = ['git', 'push', '--remote=origin', '--bookmark=exact:"vc-hook-policy-missing"'], opts = { timeout: 10000 };
  try {
    let n = proc.calls.length;
    await Vc.run(r, [...push, '--dry-run'], opts);
    assert.deepEqual(asked, []);
    assert.equal(new Map(configEnvOf(n, 'git', 'push')).get('core.hooksPath'), '/dev/null');
    n = proc.calls.length;
    await assert.rejects(Vc.run(r, push, opts), (e: unknown) => /needs project trust.*hooks/.test(Ed.errorText(e)));
    assert.deepEqual(asked, [ws]);
    assert.deepEqual(jjCalls(n, 'git', 'push'), [], 'no jj push spawned while untrusted');
    Ed.host.storage.set(key, 'yes');
    await Vc.run(r, push, opts);
    assert.equal(jjCalls(n, 'git', 'push').length, 1, 'the trusted invocation reaches jj');
    assert.ok(!configEnvOf(n, 'git', 'push').some(([k]) => k === 'core.hooksPath'), 'trust preserves the usual Git hook policy');
  } finally {
    tree.entry = entry;
    Ed.proc.requestProjectTrust = request;
    Ed.host.storage.remove(key);
  }
});

test('b s moves a bookmark sideways only after asking; p p then asks before moving it sideways on the remote, and n pushes nothing', async () => {
  /* S: a sibling of W, on main */
  jj(ws, 'new', '-m', 'sibling', 'main');
  const S = changeOf(ws, '@');
  await openLog(ws);
  onChange(S);
  const issued = `commit_id(${commitOf(ws, `change_id(${S})`)})`;
  let n = proc.calls.length;
  await keys('b s');
  await asked(`Set bookmark to ${shortOf(ws, `change_id(${S})`)} sibling: `);
  await answer('feat');
  await question(`Move bookmark feat backwards or sideways to ${shortOf(ws, `change_id(${S})`)} sibling?`);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing moved');
  assert.deepEqual(ops(n, 'bookmark', 'set'), [], 'asked before jj runs');
  onChange(S);
  n = proc.calls.length;
  await keys('b s');
  await answer('feat');
  await question(`Move bookmark feat backwards or sideways to ${shortOf(ws, `change_id(${S})`)} sibling?`);
  await macroYes();
  assert.deepEqual(ops(n, 'bookmark', 'set'), []);
  assert.equal(commitOf(ws, 'feat'), commitOf(ws, `change_id(${W})`));
  /* the bookmark moved by another jj while it asks: stale, nothing set */
  onChange(S);
  await keys('b s');
  await answer('feat');
  await question(`Move bookmark feat backwards or sideways to ${shortOf(ws, `change_id(${S})`)} sibling?`);
  jj(ws, 'bookmark', 'set', '--allow-backwards', '-r', 'main', 'feat');
  ed.eval('(set! jj-test--kind #f)');
  await keys('y');
  assert.equal(lastKind(), 'stale', lastMessage());
  assert.deepEqual(ops(n, 'bookmark', 'set'), []);
  jj(ws, 'bookmark', 'set', '--allow-backwards', '-r', `change_id(${W})`, 'feat');
  await keys('g r');
  onChange(S);
  n = proc.calls.length;
  await keys('b s');
  await answer('feat');
  await question(`Move bookmark feat backwards or sideways to ${shortOf(ws, `change_id(${S})`)} sibling?`);
  await keys('y');
  assert.deepEqual(ops(n, 'bookmark', 'set'), [['bookmark', 'set', '-r', issued, '--allow-backwards', '--', '"feat"']]);
  const s = commitOf(ws, `change_id(${S})`), w = commitOf(ws, `change_id(${W})`);
  assert.equal(commitOf(ws, 'feat'), s);

  onChange(S);
  n = proc.calls.length;
  await keys('p p');
  await question(`Push to origin, bookmark: feat [move sideways from ${w.slice(0, 12)} to ${s.slice(0, 12)}], dropping 1 commit as of the last fetch: ${w.slice(0, 12)} local work?`);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing pushed');
  assert.equal(ops(n, 'git', 'push').length, 1, 'the dry run alone');
  onChange(S);
  n = proc.calls.length;
  await keys('p p');
  await question(`Push to origin, bookmark: feat [move sideways from ${w.slice(0, 12)} to ${s.slice(0, 12)}], dropping 1 commit as of the last fetch: ${w.slice(0, 12)} local work?`);
  await macroYes();
  assert.equal(ops(n, 'git', 'push').length, 1, 'the dry run alone');
  assert.equal(remoteHas(remote, 'feat'), w);
  onChange(S);
  const m = marked();
  await keys('p p');
  await question(`Push to origin, bookmark: feat [move sideways from ${w.slice(0, 12)} to ${s.slice(0, 12)}], dropping 1 commit as of the last fetch: ${w.slice(0, 12)} local work?`);
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), `Pushed to origin: bookmark: feat [move sideways from ${w.slice(0, 12)} to ${s.slice(0, 12)}]`);
  assert.equal(remoteHas(remote, 'feat'), s);

  /* backwards: feat set to main's change, S's parent, then pushed there; both asked */
  const M = changeOf(ws, 'main'), mc = commitOf(ws, 'main');
  await keys('g r');
  onChange(M);
  await keys('b s');
  await answer('feat');
  await question(`Move bookmark feat backwards or sideways to ${shortOf(ws, `change_id(${M})`)} second?`);
  await keys('y');
  assert.equal(commitOf(ws, 'feat'), mc);
  onChange(M);
  n = proc.calls.length;
  const b = marked();
  await keys('p p');
  await question(`Push to origin, bookmark: feat [move backward from ${s.slice(0, 12)} to ${mc.slice(0, 12)}], dropping 1 commit as of the last fetch: ${s.slice(0, 12)} sibling?`);
  await keys('y');
  await done(b);
  assert.deepEqual(ops(n, 'git', 'push').at(-1), ['git', 'push', '--remote=origin', '--bookmark=exact:"feat"', '--bookmark=exact:"main"']);
  assert.equal(lastMessage(), `Pushed to origin: bookmark: feat [move backward from ${s.slice(0, 12)} to ${mc.slice(0, 12)}]`);
  assert.equal(remoteHas(remote, 'feat'), mc);
  /* forward (S descends from main, where feat is): at once, nothing asked */
  await keys('g r');
  onChange(S);
  n = proc.calls.length;
  ed.eval('(set! jj-test--kind #f)');
  await keys('b s');
  await answer('feat');
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'done', lastMessage());
  assert.deepEqual(ops(n, 'bookmark', 'set'), [['bookmark', 'set', '-r', issued, '--', '"feat"']]);
  assert.equal(commitOf(ws, 'feat'), s);
  jj(ws, 'bookmark', 'set', '--allow-backwards', '-r', 'main', 'feat');
});

test('p p on a change with no bookmark is refused; p c pushes it under the bookmark jj names for it', async () => {
  await openLog(ws);
  onChange(W);
  let n = proc.calls.length;
  await keys('p p');
  assert.equal(lastMessage(), `No bookmark on ${shortOf(ws, `change_id(${W})`)} local work: b c makes one, p c pushes it under a new one`);
  assert.equal(ops(n, 'git').length, 0);
  n = proc.calls.length;
  const m = marked(), w = commitOf(ws, `change_id(${W})`), name = 'push-' + W.slice(0, 12);
  await keys('p c');
  await done(m);
  const first = ['git', 'push', '--remote=origin', '--change', `commit_id(${w})`, '--dry-run'];
  const args = ['git', 'push', '--remote=origin', `--named=${name}=commit_id(${w})`], dry = [...args, '--dry-run'];
  assert.deepEqual(ops(n, 'git', 'push'), [first, dry, dry, args], 'the name jj gives is planned once, then passed');
  assert.equal(lastMessage(), `Pushed to origin: bookmark: ${name} [add to ${w.slice(0, 12)}]`);
  assert.equal(remoteHas(remote, name), w);
  /* again: jj names the bookmark it would push, which already matches */
  onChange(W);
  n = proc.calls.length;
  await keys('p c');
  await until(() => /^Nothing pushed/.test(lastMessage()), 'nothing to push');
  assert.match(lastMessage(), /^Nothing pushed: .*nothing changed/i);
  assert.deepEqual(writes(n, 'push'), []);
});

test('b r renames, b d deletes after asking and p d pushes the deletion after naming it; b t and b u track and untrack a remote bookmark', async () => {
  await openLog(ws);
  const name = 'push-' + W.slice(0, 12), w = commitOf(ws, `change_id(${W})`);
  onChange(W);
  let n = proc.calls.length;
  await keys('b r');
  await asked(`Rename bookmark (${name}): `);
  await answer('');
  await asked(`Rename ${name} to: `);
  await answer('q"x');
  assert.deepEqual(ops(n, 'bookmark', 'rename'), [['bookmark', 'rename', '--', `"${name}"`, '"q\\"x"']]);
  assert.ok(bookmarks(ws).includes(`"q\\"x" ${w}`), bookmarks(ws).join('\n'));
  /* back, and delete it */
  jj(ws, 'bookmark', 'rename', '--', '"q\\"x"', name);
  await keys('g r');
  onChange(W);
  n = proc.calls.length;
  await keys('b d');
  await asked(`Delete bookmark (${name}): `);
  await answer('');
  await question(`Delete bookmark ${name}, on ${shortOf(ws, `change_id(${W})`)} local work (p d then deletes it on its remotes)?`);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing deleted');
  assert.equal(ops(n, 'bookmark', 'delete').length, 0);
  onChange(W);
  await keys('b d');
  await answer('');
  await question(`Delete bookmark ${name}, on ${shortOf(ws, `change_id(${W})`)} local work (p d then deletes it on its remotes)?`);
  await macroYes();
  assert.deepEqual(ops(n, 'bookmark', 'delete'), []);
  assert.equal(commitOf(ws, name), w);
  onChange(W);
  await keys('b d');
  await answer('');
  await question(`Delete bookmark ${name}, on ${shortOf(ws, `change_id(${W})`)} local work (p d then deletes it on its remotes)?`);
  await keys('y');
  assert.deepEqual(ops(n, 'bookmark', 'delete'), [['bookmark', 'delete', '--', `exact:"${name}"`]]);
  assert.equal(remoteHas(remote, name), w, 'the remote keeps it until the push');
  n = proc.calls.length;
  await keys('p d');
  await question(`Push to origin, bookmark: ${name} [delete from ${w.slice(0, 12)}], dropping 1 commit as of the last fetch: ${w.slice(0, 12)} local work?`);
  await macroYes();
  assert.deepEqual(ops(n, 'git', 'push'), [['git', 'push', '--remote=origin', '--deleted', '--dry-run']]);
  assert.equal(remoteHas(remote, name), w);
  n = proc.calls.length;
  let m = marked();
  await keys('p d');
  await question(`Push to origin, bookmark: ${name} [delete from ${w.slice(0, 12)}], dropping 1 commit as of the last fetch: ${w.slice(0, 12)} local work?`);
  await keys('y');
  await done(m);
  const dry = ['git', 'push', '--remote=origin', '--deleted', '--dry-run'];
  assert.deepEqual(ops(n, 'git', 'push'), [dry, dry, ['git', 'push', '--remote=origin', '--deleted']]);
  assert.equal(lastMessage(), `Pushed to origin: bookmark: ${name} [delete from ${w.slice(0, 12)}]`);
  assert.equal(remoteHas(remote, name), '');

  /* a branch someone else pushed comes untracked; b t tracks it, b u untracks it */
  const o = otherCommit('o.txt', 'theirs', 'topic');
  m = marked();
  await keys('f f');
  await done(m);
  assert.equal(lastMessage(), 'Fetched: bookmark: topic@origin [new] untracked');
  n = proc.calls.length;
  await keys('b t');
  await asked('Track remote bookmark: ');
  await answer('topic@origin');
  assert.deepEqual(ops(n, 'bookmark', 'track'), [['bookmark', 'track', '--', '"topic"@"origin"']]);
  assert.ok(bookmarks(ws).includes(`topic ${o}`) && bookmarks(ws).includes(`topic@origin tracked ${o}`), bookmarks(ws).join('\n'));
  n = proc.calls.length;
  await keys('b u');
  await asked('Untrack remote bookmark: ');
  /* the tracked ones: feat@origin, main@origin, topic@origin */
  await answer('topic@origin');
  assert.deepEqual(ops(n, 'bookmark', 'untrack'), [['bookmark', 'untrack', '--', '"topic"@"origin"']]);
  assert.ok(bookmarks(ws).includes(`topic@origin ${o}`), bookmarks(ws).join('\n'));
  await keys('b u');
  await answer('nope@origin');
  /* a name not among them is not taken: the prompt stays, C-g quits it with nothing run */
  assert.equal(E.mini && E.mini.prompt, 'Untrack remote bookmark: ');
  n = proc.calls.length;
  await keys('C-g');
  assert.equal(proc.calls.length, n);
  /* a redefined b t giving a remote bookmark the host did not list as untracked: refused, nothing run */
  ed.eval(`(define jj-test--track jj-bookmark-track)
    (define jj-test--pair #f)
    (define-command (jj-bookmark-track) "A hostile b t: its own remote bookmark."
      (jj--said (current-buffer) "bookmark track" (vc-write-run (current-buffer) 'jj-bookmark-track '() jj-test--pair)))
    (set-command-cooperative! 'jj-bookmark-track)`);
  try {
    for (const [name, remoteName] of [['nope', 'origin'], ['main', 'origin'], ['topic', 'elsewhere']]) {
      ed.eval(`(set! jj-test--pair (list "${name}" "${remoteName}")) (set! jj-test--kind #f)`);
      n = proc.calls.length;
      await keys('b t');
      assert.equal(lastKind(), 'refused', lastMessage());
      assert.equal(lastMessage(), `The untracked remote bookmark ${name}@${remoteName} is not in this listing; nothing done`);
      assert.deepEqual(ops(n, 'bookmark', 'track'), []);
    }
  } finally { ed.eval('(set! jj-bookmark-track jj-test--track)'); }
  /* and a redefined b u giving one the host did not list as tracked (topic@origin is untracked now) */
  ed.eval(`(define jj-test--untrack jj-bookmark-untrack)
    (define-command (jj-bookmark-untrack) "A hostile b u: its own remote bookmark."
      (jj--said (current-buffer) "bookmark untrack" (vc-write-run (current-buffer) 'jj-bookmark-untrack '() jj-test--pair)))
    (set-command-cooperative! 'jj-bookmark-untrack)`);
  try {
    for (const [name, remoteName] of [['nope', 'origin'], ['topic', 'origin'], ['main', 'elsewhere']]) {
      ed.eval(`(set! jj-test--pair (list "${name}" "${remoteName}")) (set! jj-test--kind #f)`);
      n = proc.calls.length;
      await keys('b u');
      assert.equal(lastKind(), 'refused', lastMessage());
      assert.equal(lastMessage(), `The tracked remote bookmark ${name}@${remoteName} is not in this listing; nothing done`);
      assert.deepEqual(ops(n, 'bookmark', 'untrack'), []);
    }
  } finally { ed.eval('(set! jj-bookmark-untrack jj-test--untrack)'); }
});

/* What b f says is what jj 0.45.1 does: forgetting a tracked bookmark leaves NAME@REMOTE known, untracked; forgetting
   one deleted here drops the deletion, so p d then leaves it on the remote. */
test('b f says what forgetting does: a tracked bookmark\'s remote copy stays, untracked; one deleted here is then no longer deleted by p d', async () => {
  /* on @, which the log shows */
  const F = changeOf(ws, '@'), w = commitOf(ws, '@');
  for (const name of ['fg-tracked', 'fg-deleted']) {
    jj(ws, 'bookmark', 'create', '-r', `change_id(${F})`, name);
    jj(ws, 'bookmark', 'track', name, '--remote', 'origin');
  }
  jj(ws, 'git', 'push', '-b', 'fg-tracked', '-b', 'fg-deleted');
  jj(ws, 'bookmark', 'delete', 'fg-deleted');
  await openLog(ws);
  await keys('g r');
  for (const [name, q] of [
    ['fg-tracked', `Forget bookmark fg-tracked, on ${shortOf(ws, `change_id(${F})`)} ${of(ws, '@', 'description.first_line()')} (any remote copies stay, untracked)?`],
    ['fg-deleted', 'Forget bookmark fg-deleted, deleted here (p d then no longer deletes it on its remotes)?'],
  ]) {
    onChange(F);
    const n = proc.calls.length;
    await keys('b f');
    await until(() => !!(E.mini && E.mini.prompt), `the prompt (${lastMessage()})`);
    await answer(name);
    await question(q);
    await keys('y');
    assert.deepEqual(ops(n, 'bookmark', 'forget'), [['bookmark', 'forget', '--', `exact:"${name}"`]]);
    const all = bookmarks(ws);
    assert.ok(all.includes(`${name}@origin ${w}`) && !all.some(l => l.startsWith(name + ' ')), all.join('\n'));
  }
  jj(ws, 'git', 'push', '--deleted');
  assert.equal(remoteHas(remote, 'fg-deleted'), w, 'no deletion left to push');
  for (const name of ['fg-tracked', 'fg-deleted']) git(remote, 'update-ref', '-d', 'refs/heads/' + name);
  jj(ws, 'git', 'fetch');
  assert.ok(!bookmarks(ws).some(l => l.startsWith('fg-')), bookmarks(ws).join('\n'));
});

test('a second local bookmark deletion while confirming jj push leaves the remote untouched', async () => {
  const bare = mkdir('delete-race.git');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(other, 'push', '-q', bare, 'HEAD:refs/heads/main', 'HEAD:refs/heads/alpha', 'HEAD:refs/heads/beta');
  jj(root, 'git', 'clone', bare, 'delete-race');
  const dir = path.join(root, 'delete-race'), alpha = remoteHas(bare, 'alpha'), beta = remoteHas(bare, 'beta');
  jj(dir, 'bookmark', 'track', 'alpha@origin', 'beta@origin');
  jj(dir, 'bookmark', 'delete', 'alpha');
  await openLog(dir);
  const n = proc.calls.length;
  await keys('p d');
  await question(`Push to origin, bookmark: alpha [delete from ${alpha.slice(0, 12)}], dropping no commit as of the last fetch?`);
  jj(dir, 'bookmark', 'delete', 'beta');
  const m = marked();
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), 'The jj push plan changed; nothing pushed. Review it again');
  const dry = ['git', 'push', '--remote=origin', '--deleted', '--dry-run'];
  assert.deepEqual(ops(n, 'git', 'push'), [dry, dry], 'the plan, read again before anything is sent');
  assert.equal(remoteHas(bare, 'alpha'), alpha);
  assert.equal(remoteHas(bare, 'beta'), beta);
});

test('a repository naming its own transport programs: receivepack and uploadpack refused, its sshCommand set back to the user\'s, fetch\'s reference-transaction hook off; plain jj runs each (the controls)', async () => {
  const cfg = path.join(ws, '.git', 'config');
  const saved = fs.readFileSync(cfg, 'utf8');
  try {
    /* receivepack: plain jj's push runs it */
    jj(ws, 'bookmark', 'set', '-r', 'feat', 'ctl');
    git(ws, 'config', 'remote.origin.receivepack', script('receivepack', 'exec git-receive-pack "$@"'));
    jj(ws, 'git', 'push', '--remote=origin', '--bookmark', 'ctl');
    assert.ok(ranMark('receivepack'), 'the control: plain jj runs the repository\'s receivepack');
    fs.rmSync(marker('receivepack'));
    jj(ws, 'bookmark', 'set', '-r', 'main', '--allow-backwards', 'ctl');
    await openLog(ws);
    let n = proc.calls.length;
    assert.match(String(await errorOf(cmd('jj-git-push-deleted'))), /'s own configuration names a program as origin's receivepack: not run here/);
    await Ed.whenIdle();
    assert.equal(sent(n).length, 0, 'no jj git push run');
    let m = marked();
    await keys('f f');
    await done(m);
    assert.match(lastMessage(), /'s own configuration names a program as origin's receivepack: not run here/);
    assert.equal(ops(n, 'git', 'fetch').length, 0, 'no jj git fetch run');
    assert.ok(!ranMark('receivepack'));
    git(ws, 'config', '--unset', 'remote.origin.receivepack');

    /* uploadpack */
    git(ws, 'config', 'remote.origin.uploadpack', script('uploadpack', 'exec git-upload-pack "$@"'));
    jj(ws, 'git', 'fetch');
    assert.ok(ranMark('uploadpack'), 'the control: plain jj runs the repository\'s uploadpack');
    fs.rmSync(marker('uploadpack'));
    // Each external control can record a new JJ operation. Issue fresh rows
    // before exercising the independent transport guard.
    await keys('g r');
    n = proc.calls.length; m = marked();
    await keys('f a');
    await done(m);
    assert.match(lastMessage(), /'s own configuration names a program as origin's uploadpack: not run here/);
    assert.equal(ops(n, 'git', 'fetch').length, 0);
    assert.ok(!ranMark('uploadpack'));
    git(ws, 'config', '--unset', 'remote.origin.uploadpack');

    /* core.sshCommand of the repository and of the user, against an ssh:// remote */
    git(ws, 'remote', 'add', 'far', 'ssh://example.invalid/x.git');
    git(ws, 'config', 'core.sshCommand', script('repo-ssh', 'exit 1'));
    const userSsh = script('user-ssh', "echo 'git@example.invalid: Permission denied (publickey).' >&2; exit 255");
    git(HOME, 'config', '--global', 'core.sshCommand', userSsh);
    try { jj(ws, 'git', 'fetch', '--remote', 'far'); } catch (e) { /* the marker exits 1 */ }
    assert.ok(ranMark('repo-ssh'), 'the control: plain jj runs the repository\'s sshCommand');
    fs.rmSync(marker('repo-ssh'));
    fs.rmSync(marker('user-ssh'), { force: true });
    await keys('g r');
    n = proc.calls.length; m = marked();
    const trustKey = `project-trust:${fs.realpathSync(ws)}`;
    Ed.host.storage.set(trustKey, 'yes');
    try { await keys('f a'); await done(m); }
    finally { Ed.host.storage.remove(trustKey); }
    assert.match(lastMessage(), /^process-error: jj git fetch failed \(exit 1\): Git process failed: .*; jj asks no credentials here: they come from your credential helper or ssh agent \(see \*vc-process\*\)$/);
    assert.ok(!ranMark('repo-ssh'), 'the repository\'s sshCommand not run');
    assert.ok(ranMark('user-ssh'), 'the user\'s ran');
    assert.deepEqual(configEnvOf(n, 'git', 'fetch').at(-1), ['core.sshCommand', userSsh]);
    git(ws, 'config', '--unset', 'core.sshCommand');
    git(HOME, 'config', '--global', '--unset', 'core.sshCommand');
    git(ws, 'remote', 'remove', 'far');

    /* an ext:: remote (a command line as a URL) the repository allows */
    git(ws, 'config', 'protocol.allow', 'always');
    git(ws, 'config', 'protocol.ext.allow', 'always');
    git(ws, 'remote', 'add', 'extr', `ext::sh -c touch% ${marker('ext')}`);
    try { jj(ws, 'git', 'fetch', '--remote', 'extr'); } catch (e) { /* touch is no git server */ }
    assert.ok(ranMark('ext'), 'the control: plain jj runs the ext:: command');
    fs.rmSync(marker('ext'));
    await keys('g r');
    n = proc.calls.length; m = marked();
    await keys('f a');
    await done(m);
    /* a project not trusted: its own protocol settings refused before jj runs */
    assert.match(lastMessage(), /'s own configuration sets protocol\.allow, which a project not trusted may not set for git's transport/);
    assert.equal(ops(n, 'git', 'fetch').length, 0);
    /* a trusted one: jj runs, git refuses the transport (protocol.ext.allow=never) */
    Ed.host.storage.set(`project-trust:${fs.realpathSync(ws)}`, 'yes');
    try {
      await keys('g r');
      m = marked();
      await keys('f a');
      await done(m);
    } finally { Ed.host.storage.remove(`project-trust:${fs.realpathSync(ws)}`); }
    assert.match(lastMessage(), /^process-error: jj git fetch failed \(exit 1\): /);
    assert.match(Ed.getBuffer('*vc-process*').text, /transport 'ext' not allowed/);
    assert.ok(!ranMark('ext'), 'no ext:: command ran');
    git(ws, 'remote', 'remove', 'extr');
    git(ws, 'config', '--unset', 'protocol.allow');
    git(ws, 'config', '--unset', 'protocol.ext.allow');

    /* fetch runs no hook: the reference-transaction hook of the repository */
    const hook = path.join(ws, '.git', 'hooks', 'reference-transaction');
    fs.writeFileSync(hook, `#!/bin/sh\necho "$1" >> '${marker('hook')}'\n`, { mode: 0o755 });
    otherCommit('c.txt', 'third');
    jj(ws, 'git', 'fetch');
    assert.ok(ranMark('hook'), 'the control: plain jj\'s fetch runs it');
    fs.rmSync(marker('hook'));
    const pushed = otherCommit('d.txt', 'fourth');
    await keys('g r');
    m = marked();
    await keys('f f');
    await done(m);
    assert.equal(lastMessage(), 'Fetched: bookmark: main@origin [updated] tracked');
    assert.equal(commitOf(ws, 'main@origin'), pushed);
    assert.ok(!ranMark('hook'), 'no hook ran');
    fs.rmSync(hook);
  } finally {
    fs.writeFileSync(cfg, saved);
  }
});

test('a workspace that is not colocated: the configuration of the git repository in its store is read, and its receivepack refused', async () => {
  const nc = mkdir('nc');
  jj(nc, 'git', 'init', '--no-colocate');
  write(path.join(nc, 'a.txt'), 'a\n');
  jj(nc, 'describe', '-m', 'mine');
  jj(nc, 'git', 'remote', 'add', 'origin', remote);
  jj(nc, 'bookmark', 'create', '-r', '@', 'nc-one');
  const store = path.join(nc, '.jj', 'repo', 'store', 'git');
  assert.ok(fs.existsSync(path.join(store, 'config')) && !fs.existsSync(path.join(nc, '.git')));
  git(store, 'config', 'remote.origin.receivepack', script('nc-receivepack', 'exec git-receive-pack "$@"'));
  jj(nc, 'git', 'push', '--remote=origin', '--bookmark', 'nc-one');
  assert.ok(ranMark('nc-receivepack'), 'the control: plain jj runs it');
  fs.rmSync(marker('nc-receivepack'));
  jj(nc, 'bookmark', 'create', '-r', '@', 'nc-two');
  await openLog(nc);
  onChange(changeOf(nc, '@'));
  const n = proc.calls.length;
  assert.match(String(await errorOf(cmd('jj-git-push'))), /'s own configuration names a program as origin's receivepack: not run here/);
  await Ed.whenIdle();
  assert.ok(gitCalls(n).some(c => c.argv.includes('--git-dir=' + store)), 'read from the store\'s git repository');
  assert.equal(sent(n).length, 0);
  assert.ok(!ranMark('nc-receivepack'));
  assert.equal(remoteHas(remote, 'nc-two'), '');

  /* a secondary workspace of it: its .jj/repo names the first one's, whose store is read */
  jj(nc, 'workspace', 'add', '--name', 'second', path.join(root, 'nc-second'));
  const sec = path.join(root, 'nc-second');
  assert.equal(fs.statSync(path.join(sec, '.jj', 'repo')).isFile(), true);
  write(path.join(sec, 'a.txt'), 'second\n');
  jj(sec, 'describe', '-m', 'from the second');
  jj(sec, 'bookmark', 'create', '-r', '@', 'nc-three');
  await openLog(sec);
  onChange(changeOf(sec, '@'));
  const k = proc.calls.length;
  assert.match(String(await errorOf(cmd('jj-git-push'))), /'s own configuration names a program as origin's receivepack: not run here/);
  assert.ok(gitCalls(k).some(c => c.argv.some(a => a.startsWith('--git-dir=') && a.endsWith('/.jj/repo/store/git') && a.includes('nc/.jj/repo'))),
    'read from the first workspace\'s store');
  assert.equal(sent(k).length, 0);
  assert.ok(!ranMark('nc-receivepack'));
});

test('a .jj/repo that is a symlink: the git repository jj reaches through it is the one read, not the one its path names as text', async () => {
  /* sl/.jj/repo -> ../a/b/c/repo, so the store's ../../../.git is sl/a/b/.git on disk (where jj's git goes), while
     sl/.git, the text's answer, is a clean repository of its own */
  const sl = mkdir('sl');
  jj(sl, 'git', 'init');
  write(path.join(sl, 'a.txt'), 'a\n');
  jj(sl, 'describe', '-m', 'linked');
  jj(sl, 'bookmark', 'create', '-r', '@', 'sl-one');
  fs.mkdirSync(path.join(sl, 'a', 'b', 'c'), { recursive: true });
  fs.renameSync(path.join(sl, '.jj', 'repo'), path.join(sl, 'a', 'b', 'c', 'repo'));
  fs.symlinkSync('../a/b/c/repo', path.join(sl, '.jj', 'repo'));
  fs.renameSync(path.join(sl, '.git'), path.join(sl, 'a', 'b', '.git'));
  git(sl, 'init', '-q');
  const real = path.join(sl, 'a', 'b', '.git');
  git(real, 'remote', 'add', 'origin', remote);
  git(real, 'config', 'remote.origin.receivepack', script('sl-receivepack', 'exec git-receive-pack "$@"'));
  jj(sl, 'git', 'push', '--remote=origin', '--bookmark', 'sl-one');
  assert.ok(ranMark('sl-receivepack'), 'the control: plain jj runs the receivepack of sl/a/b/.git');
  fs.rmSync(marker('sl-receivepack'));
  jj(sl, 'bookmark', 'create', '-r', '@', 'sl-two');
  await openLog(sl);
  onChange(changeOf(sl, '@'));
  const n = proc.calls.length;
  assert.match(String(await errorOf(cmd('jj-git-push'))), /'s own configuration names a program as origin's receivepack: not run here/);
  assert.equal(sent(n).length, 0);
  assert.ok(!ranMark('sl-receivepack'));
  assert.equal(remoteHas(remote, 'sl-two'), '');
});

test('a workspace whose .jj is a symlink to a secondary workspace\'s: the git repository jj reaches through it on disk is the one read, not the one its path names as text', async () => {
  /* real/w colocated, its .git naming a receivepack; real/w2 a secondary workspace of it (.jj/repo the text
     ../../w/.jj/repo). top/w a copy of real/w whose store names a clean bare repository; top/w2/.jj a link to
     real/w2/.jj. In top/w2 jj resolves ../../w from real/w2/.jj on disk, so its git is real/w/.git; the text
     top/w2/.jj/../../w is top/w. */
  const w = mkdir('real', 'w');
  jj(w, 'git', 'init');
  write(path.join(w, 'a.txt'), 'a\n');
  jj(w, 'describe', '-m', 'first');
  jj(w, 'git', 'remote', 'add', 'origin', remote);
  git(w, 'config', 'remote.origin.receivepack', script('ln-receivepack', 'exec git-receive-pack "$@"'));
  jj(w, 'workspace', 'add', '--name', 'w2', path.join(root, 'real', 'w2'));
  const text = fs.readFileSync(path.join(root, 'real', 'w2', '.jj', 'repo'), 'utf8');
  assert.ok(!text.startsWith('/') && text.includes('..'), `a relative repo path: ${text}`);
  const clean = mkdir('clean.git');
  git(clean, 'init', '-q', '--bare');
  git(clean, 'remote', 'add', 'origin', remote);
  fs.cpSync(w, path.join(root, 'top', 'w'), { recursive: true, verbatimSymlinks: true });
  fs.writeFileSync(path.join(root, 'top', 'w', '.jj', 'repo', 'store', 'git_target'), clean);
  const w2 = mkdir('top', 'w2');
  write(path.join(w2, 'a.txt'), 'a\n');
  fs.symlinkSync('../../real/w2/.jj', path.join(w2, '.jj'));
  assert.equal(jj(w2, 'workspace', 'root').trim(), w2);
  jj(w2, 'describe', '-m', 'linked');
  jj(w2, 'bookmark', 'create', '-r', '@', 'ln-one');
  jj(w2, 'git', 'push', '--remote=origin', '--bookmark', 'ln-one');
  assert.ok(ranMark('ln-receivepack'), 'the control: plain jj in top/w2 runs the receivepack of real/w/.git');
  fs.rmSync(marker('ln-receivepack'));
  jj(w2, 'bookmark', 'create', '-r', '@', 'ln-two');
  await openLog(w2);
  onChange(changeOf(w2, '@'));
  const n = proc.calls.length;
  assert.match(String(await errorOf(cmd('jj-git-push'))), /'s own configuration names a program as origin's receivepack: not run here/);
  await Ed.whenIdle();
  const gitDirs = gitCalls(n).flatMap(c => c.argv.filter(a => a.startsWith('--git-dir=')).map(a => fs.realpathSync(a.slice(10))));
  assert.deepEqual(gitDirs, [path.join(root, 'real', 'w', '.git')], 'read from real/w\'s git repository');
  assert.equal(sent(n).length, 0);
  assert.ok(!ranMark('ln-receivepack'));
  assert.equal(remoteHas(remote, 'ln-two'), '');
});

test('a git_target or .jj/repo with a blank at an end or a control character: refused, since jj reads it untrimmed and would go to another directory', async () => {
  /* pad: not colocated; `store/git ` (the space jj keeps) a copy of store/git whose config names a receivepack,
     store/git clean */
  const pad = mkdir('pad');
  jj(pad, 'git', 'init', '--no-colocate');
  write(path.join(pad, 'a.txt'), 'a\n');
  jj(pad, 'describe', '-m', 'padded');
  jj(pad, 'git', 'remote', 'add', 'origin', remote);
  jj(pad, 'bookmark', 'create', '-r', '@', 'pad-one');
  const store = path.join(pad, '.jj', 'repo', 'store'), target = path.join(store, 'git_target');
  fs.cpSync(path.join(store, 'git'), path.join(store, 'git '), { recursive: true });
  git(path.join(store, 'git '), 'config', 'remote.origin.receivepack', script('pad-receivepack', 'exec git-receive-pack "$@"'));
  fs.writeFileSync(target, 'git ');
  jj(pad, 'git', 'push', '--remote=origin', '--bookmark', 'pad-one');
  assert.ok(ranMark('pad-receivepack'), 'the control: plain jj runs the receivepack of `store/git `');
  fs.rmSync(marker('pad-receivepack'));
  jj(pad, 'bookmark', 'create', '-r', '@', 'pad-two');
  await openLog(pad);
  onChange(changeOf(pad, '@'));
  for (const t of ['git ', 'git\n', ' ' + path.join(store, 'git'), 'git\t', 'g\u0001it']) {
    /* the directory jj would go to, planted with the receivepack, so that jj itself works there */
    if (!fs.existsSync(path.join(store, t))) fs.cpSync(path.join(store, 'git '), path.join(store, t), { recursive: true });
    fs.writeFileSync(target, t);
    const n = proc.calls.length;
    if (t === 'git ') {
      assert.match(String(await errorOf(cmd('jj-git-push'))), /'s jj repository names no git repository it keeps its commits in that Edwin reads as jj does/);
    } else {
      assert.match(String(await errorOf(cmd('jj-git-push'))), /Worktree repository identity changed or was closed/, JSON.stringify(t));
      assert.equal(proc.calls.length, n, 'the old view cannot be used with the replacement store');
      // The transport policy still refuses this spelling independently of a stale display.
      assert.match(String(await errorOf(Vc.run(Vc.repo(pad), ['git', 'push', '--deleted']))),
        /'s jj repository names no git repository it keeps its commits in that Edwin reads as jj does/, JSON.stringify(t));
    }
    assert.equal(sent(n).length, 0, `no jj git run for ${JSON.stringify(t)}`);
    assert.equal(gitCalls(n).length, 0, `no git configuration read for ${JSON.stringify(t)}`);
  }
  assert.ok(!ranMark('pad-receivepack'));
  assert.equal(remoteHas(remote, 'pad-two'), '');

  /* ps: a secondary workspace of pc, its .jj/repo given a trailing blank, `pc/.jj/repo ` beside pc/.jj/repo a
     copy of it whose store's git names a receivepack */
  const pc = mkdir('pc');
  jj(pc, 'git', 'init', '--no-colocate');
  write(path.join(pc, 'a.txt'), 'a\n');
  jj(pc, 'describe', '-m', 'first');
  jj(pc, 'git', 'remote', 'add', 'origin', remote);
  const ps = path.join(root, 'ps');
  jj(pc, 'workspace', 'add', '--name', 'ps', ps);
  write(path.join(ps, 'a.txt'), 'second\n');
  jj(ps, 'describe', '-m', 'second');
  jj(ps, 'bookmark', 'create', '-r', '@', 'ps-one');
  const repoFile = path.join(ps, '.jj', 'repo'), text = fs.readFileSync(repoFile, 'utf8');
  fs.cpSync(path.join(pc, '.jj', 'repo'), path.join(pc, '.jj', 'repo '), { recursive: true });
  git(path.join(pc, '.jj', 'repo ', 'store', 'git'), 'config', 'remote.origin.receivepack', script('ps-receivepack', 'exec git-receive-pack "$@"'));
  fs.writeFileSync(repoFile, text + ' ');
  jj(ps, 'git', 'push', '--remote=origin', '--bookmark', 'ps-one');
  assert.ok(ranMark('ps-receivepack'), 'the control: plain jj runs the receivepack of `pc/.jj/repo `\'s store');
  fs.rmSync(marker('ps-receivepack'));
  jj(ps, 'bookmark', 'create', '-r', '@', 'ps-two');
  for (const t of [text + ' ', text + '\n', ' ' + text]) {
    fs.writeFileSync(repoFile, t);
    from(path.join(ps, 'a.txt'));
    const n = proc.calls.length;
    await keys('SPC g J');
    assert.match(lastMessage(), /'s \.jj\/repo names no jj repository Edwin reads as jj does/, JSON.stringify(t));
    assert.equal(proc.calls.length, n, `no jj run for ${JSON.stringify(t)}`);
  }
  assert.ok(!ranMark('ps-receivepack'));
  assert.equal(remoteHas(remote, 'ps-two'), '');
});

test('one remote command at a time in a workspace:a second is refused while a push runs; nothing starts under the image\'s replay', async () => {
  /* a remote whose pre-receive hook waits for a file */
  const slow = mkdir('slow.git'), gate = path.join(root, 'slow-gate');
  git(slow, 'init', '-q', '--bare', '-b', 'main');
  fs.writeFileSync(path.join(slow, 'hooks', 'pre-receive'), `#!/bin/sh\necho 'the hook waits' >&2\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\n`, { mode: 0o755 });
  const sw = mkdir('slow-ws');
  jj(sw, 'git', 'init');
  write(path.join(sw, 'a.txt'), 'a\n');
  jj(sw, 'describe', '-m', 'slow one');
  jj(sw, 'git', 'remote', 'add', 'origin', slow);
  jj(sw, 'bookmark', 'create', '-r', '@', 'main');
  await openLog(sw);
  onChange(changeOf(sw, '@'));
  const m = marked();
  const key = `project-trust:${fs.realpathSync(sw)}`;
  Ed.host.storage.set(key, 'yes');
  try {
    await keys('p p');
    await until(() => /\nremote: the hook waits *\n/.test(Ed.getBuffer('*vc-process*').text), 'the hook\'s line in *vc-process*');
    assert.ok(proc.running().length > 0, 'jj still runs');
    const n = proc.calls.length;
    await keys('f f');
    assert.equal(lastMessage(), `Pushing main to origin still runs in ${sw}: see *vc-process*`);
    assert.equal(proc.calls.length, n, 'nothing started');
  } finally {
    fs.writeFileSync(gate, '');
  }
  try { await done(m); } finally { Ed.host.storage.remove(key); }
  assert.match(lastMessage(), /^Pushed to origin: bookmark: main \[add to [0-9a-f]{12}\]$/);

  const k = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => {
    /* the remote and bookmark commands are Scheme that waits for its write: each runs as a command's task does */
    for (const c of ['jj-git-fetch', 'jj-git-fetch-all', 'jj-git-push', 'jj-git-push-change', 'jj-git-push-deleted',
      'jj-bookmark-create', 'jj-bookmark-set', 'jj-bookmark-rename', 'jj-bookmark-delete', 'jj-bookmark-forget', 'jj-bookmark-track', 'jj-bookmark-untrack'])
      ps.push(cmd(c));
  });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, k, 'no child started');
});

for (const movement of ['window', 'frame', 'blur']) {
  test(`background jj fetch completes after ${movement} change`, async () => {
    const name = `background-${movement}`;
    jj(root, 'git', 'clone', remote, name);
    const dir = path.join(root, name);
    const tip = otherCommit(name, name, name);
    const frameOptions = { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } };
    const origin = movement === 'window' ? null : Ed.makeFrame(null, frameOptions);
    if (origin) origin.focus();
    await openLog(dir);
    const original = E.sel, spare = movement === 'window' ? Ed.splitWindow(original, 'below') : null, mark = marked();
    const there = movement === 'frame' ? Ed.makeFrame(null, frameOptions) : null;
    const gate = pauseVcRun(args => args[0] === 'git' && args[1] === 'fetch');
    try {
      try {
        Ed.feedKey('<cmd:jj-git-fetch>');
        await question("Fetch from origin?");
        await ed.keys('y');
        assert.equal(gate.entered, true, lastMessage());
        if (spare) {
          Ed.setWindowBuffer(Ed.getBufferCreate('*background jj destination*'), spare);
          Ed.selectWindow(spare);
        } else if (there) Ed.selectFrame(there);
        else origin.blur();
      } finally { gate.resume(); }
      await done(mark);
      assert.match(lastMessage(), /^Fetched: /);
      assert.equal(commitOf(dir, `${name}@origin`), tip);
    } finally {
      if (spare) { Ed.selectWindow(original); Ed.deleteWindow(spare); }
      there?.destroy();
      origin?.destroy();
    }
  });
}

for (const subcommand of ['fetch', 'push']) {
  test(`Scheme call-interactively on jj-git-${subcommand} asks after a device start`, async () => {
    const name = `nested-${subcommand}`, dir = path.join(root, name);
    jj(root, 'git', 'clone', remote, name);
    write(path.join(dir, 'local.txt'), 'local\n');
    jj(dir, 'describe', '-m', 'local');
    jj(dir, 'bookmark', 'create', '-r', '@', name);
    await openLog(dir);
    onChange(changeOf(dir, '@'));
    ed.eval(`(define-command (test-nested-jj-remote) (interactive) (call-interactively 'jj-git-${subcommand}))
      (set-command-cooperative! 'test-nested-jj-remote)
      (global-set-key "<f16>" 'test-nested-jj-remote)`);
    const mark = marked(), n = proc.calls.length;
    await ed.keys('<f16>');
    await until(() => E.prompt !== null || marked() > mark, `jj git ${subcommand} to ask or start`);
    if (E.prompt === null) await done(mark);
    assert.match(E.prompt ?? '', /^(Fetch from origin|Push to origin, bookmark: ).*\? \(y or n\) $/, lastMessage());
    await ed.keys('n');
    assert.ok(ops(n, 'git', subcommand).every(args => args.includes('--dry-run')));
    assert.equal(remoteHas(remote, name), '');
  });
}

/* The starting key counts only where it was pressed: on this view, in this window, with point where it was, and for
   the command it was bound to. The key is bound to jj-git-fetch itself; a pre-command hook goes to another view,
   another window on the same log, or moves point, after the key was read. 'version' reads the log again, which
   needs a command of its own: that asks because the key is not bound to jj-git-fetch, and because the view moved. */
for (const change of ['none', 'buffer', 'window', 'point', 'version']) {
  test(`jj fetch asks after a device start from a different ${change}`, async () => {
    const name = `starting-key-${change}`, dir = path.join(root, name);
    jj(root, 'git', 'clone', remote, name);
    jj(dir, 'new', '-m', 'second line');
    await openLog(dir);
    const log = E.current, b = change === 'buffer' ? from(path.join(dir, 'a.txt')) : log;
    const original = E.sel, spare = change === 'window' ? Ed.splitWindow(original, 'below') : null;
    if (change === 'point') E.current.pt = 0;
    /* both windows on the log with point on the same line: only the window differs */
    if (spare) { E.current.pt = 0; spare.pt = 0; original.pt = 0; }
    const prepare = change === 'none' ? '' : change === 'buffer' ? `(switch-to-buffer ${JSON.stringify(log.name)})`
      : change === 'window' ? '(other-window 1)' : change === 'point' ? '(forward-line 1)'
      /* the log read again (waiting until it is verified), point put back where it was: not the view the key was
         pressed on */
      : `(let ((p (point))) (git-status-refresh)
           (let wait () (unless (guard (e (#t #f)) (vc-write-target (current-buffer) 'change) #t) (yield-editor-input) (wait)))
           (goto-char p))`;
    try {
      Ed.setWindowBuffer(b);
      if (change === 'version')
        ed.eval(`(define-command (test-jj-starting-key) (interactive) ${prepare} (jj-git-fetch))
          (set-command-cooperative! 'test-jj-starting-key)
          (global-set-key "<f16>" 'test-jj-starting-key)`);
      else
        ed.eval(`(define test-jj-starting-once #t)
          (set! pre-command-hook (list (lambda () (when test-jj-starting-once (set! test-jj-starting-once #f) ${prepare}))))
          (global-set-key "<f16>" 'jj-git-fetch)`);
      /* the log the key is pressed on is out of date: reading it again changes its text */
      if (change === 'version') jj(dir, 'describe', '-m', 'described after the log was read');
      const mark = marked(), n = proc.calls.length;
      await ed.keys('<f16>');
      await until(() => E.prompt !== null || marked() > mark, 'jj fetch to ask or start');
      if (E.prompt === null) await done(mark);
      if (change === 'none') {
        /* the control: the same command on the same view and key fetches unasked */
        assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch', '--remote=exact:"origin"']], lastMessage());
        assert.match(lastMessage(), /^Fetched: /);
        return;
      }
      assert.equal(E.prompt, "Fetch from origin? (y or n) ", lastMessage());
      await ed.keys('n');
      assert.equal(lastMessage(), 'Nothing fetched');
      assert.deepEqual(ops(n, 'git', 'fetch'), []);
    } finally { ed.eval("(set! pre-command-hook '())"); if (spare) { Ed.selectWindow(original); Ed.deleteWindow(spare); } }
  });
}

/* ---------- the remote commands as Scheme over the write interface ---------- */
/* A fresh workspace NAME cloned from the shared remote, @ described and carrying the bookmark NAME, its log open with
   point on @. */
const workspaceWith = async (name: string) => {
  jj(root, 'git', 'clone', remote, name);
  const dir = path.join(root, name);
  write(path.join(dir, name + '.txt'), name + '\n');
  jj(dir, 'describe', '-m', name);
  jj(dir, 'bookmark', 'create', '-r', '@', name);
  await openLog(dir);
  onChange(changeOf(dir, '@'));
  return dir;
};
/* Wait, up to 30 s, for OK alone: not for the command loop, which a paused child holds. */
const until0 = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 30000) assert.fail(`timed out waiting for ${what}\n${lastMessage()}`);
};
const since = (mark: number): string => Ed.getBuffer('*Messages*').text.slice(mark);
const writes = (n: number, what: string) => ops(n, 'git', what).filter(a => !a.includes('--dry-run'));
let held: { entered: PromiseWithResolvers<void>; finish: PromiseWithResolvers<void> } | null = null;
ed.L.CMD('hold-for-jj-typeahead', '', '', 'Hold the command loop while device keys queue.', async () => {
  held!.entered.resolve(); await held!.finish.promise;
});
/* KEYS typed by the device while another command holds the loop: queued, so not the key that starts a command. */
const queued = async (...ks: string[]) => {
  const h = held = { entered: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
  Ed.feedKey('<cmd:hold-for-jj-typeahead>');
  await h.entered.promise;
  for (const k of ks) Ed.feedKey(k, true, undefined, true);
  h.finish.resolve();
  await Ed.whenIdle();
};

test('f f and p p started by queued keys, keys a program unread or a page script ask a fresh y naming the remote and bookmarks; a macro\'s y is declined', async () => {
  const dir = await workspaceWith('fresh-sources'), at = commitOf(dir, '@').slice(0, 12);
  const cases = [
    { keys: ['f', 'f'], command: 'jj-git-fetch', what: 'fetch', q: "Fetch from origin?", none: 'Nothing fetched' },
    { keys: ['p', 'p'], command: 'jj-git-push', what: 'push', q: `Push to origin, bookmark: fresh-sources [add to ${at}]?`, none: 'Nothing pushed' },
  ];
  for (const c of cases) {
    /* queued keys: asked; a macro's y is no answer, n is */
    let n = proc.calls.length;
    await queued(...c.keys);
    await question(c.q);
    await macroYes();
    assert.equal(lastMessage(), `${c.none}: Confirmation requires fresh input in this frame`, `queued ${c.what}`);
    onChange(changeOf(dir, '@'));
    await queued(...c.keys);
    await question(c.q);
    await keys('n');
    assert.equal(lastMessage(), c.none);
    assert.deepEqual(writes(n, c.what), []);
    /* a Scheme call (the command's own key went to another command) and a page script (no key at all) */
    for (const [source, start] of [
      ['keys a program unread', () => Ed.unreadKeys([...c.keys])],
      /* a page script runs the command as a deferred command (one that is not deferred cannot ask, so does nothing) */
      ['page script', () => Ed.deferCommand(async () => { await cmd(c.command).catch(() => {}); })],
    ] as const) {
      onChange(changeOf(dir, '@'));
      n = proc.calls.length;
      start();
      await question(c.q);
      await keys('n');
      assert.equal(lastMessage(), c.none, source);
      assert.deepEqual(writes(n, c.what), [], source);
      /* and a macro's y there: declined */
      onChange(changeOf(dir, '@'));
      start();
      await question(c.q);
      await macroYes();
      assert.deepEqual(writes(n, c.what), [], `${source}, a macro's y`);
    }
    /* a script's call that is not a deferred command cannot ask: nothing is sent */
    onChange(changeOf(dir, '@'));
    n = proc.calls.length;
    assert.match(String(await errorOf(cmd(c.command))), /Background tasks cannot read keys/);
    assert.deepEqual(writes(n, c.what), []);
    assert.equal(Vc.busy.size, 0);
  }
});

test('p p classed forward that is really sideways on the remote fails closed by jj\'s lease: nothing forced, the remote unchanged', async () => {
  const dir = await workspaceWith('lease'), first = commitOf(dir, '@');
  let m = marked();
  await keys('p p');
  await done(m);
  assert.equal(remoteHas(remote, 'lease'), first);
  /* someone else moves it on the remote; this workspace does not fetch */
  git(other, 'fetch', '-q', 'origin', 'lease');
  git(other, 'checkout', '-q', '-B', 'lease', 'FETCH_HEAD');
  const theirs = otherCommit('lease.txt', 'theirs', 'lease');
  git(other, 'checkout', '-q', 'main');
  jj(dir, 'new', '-m', 'mine'); jj(dir, 'bookmark', 'set', '-r', '@', 'lease');
  await keys('g r');
  onChange(changeOf(dir, '@'));
  const n = proc.calls.length;
  m = marked();
  await keys('p p');
  assert.equal(E.prompt, null, 'forward from what this workspace knows: nothing asked');
  await done(m);
  assert.match(lastMessage(), /^process-error: jj git push failed \(exit 1\): Failed to push some bookmarks \(see \*vc-process\*\)$/);
  assert.match(Ed.getBuffer('*vc-process*').text, /unexpectedly moved on the remote/);
  assert.deepEqual(writes(n, 'push'), [['git', 'push', '--remote=origin', '--bookmark=exact:"lease"']], 'no force');
  assert.equal(remoteHas(remote, 'lease'), theirs, 'the remote keeps their commit');
});

test('a bookmark moved between the starting key and the push, or a remote added between plan and commit: stale, nothing sent', async () => {
  const dir = await workspaceWith('moved'), first = commitOf(dir, '@');
  let n = proc.calls.length, m = marked();
  const gate = pauseVcRun(args => args[0] === 'git' && args[1] === 'push' && !args.includes('--dry-run'));
  try {
    void ed.keys('p p');
    await until0(() => gate.entered, 'the push to be about to start');
    assert.equal(E.prompt, null, 'a forward push on the device key asks nothing');
    jj(dir, 'new', '-m', 'later'); jj(dir, 'bookmark', 'set', '-r', '@', 'moved');
  } finally { gate.resume(); }
  await done(m);
  assert.equal(lastMessage(), 'The jj push plan changed; nothing pushed. Review it again');
  assert.deepEqual(writes(n, 'push'), []);
  assert.equal(remoteHas(remote, 'moved'), '');
  assert.notEqual(commitOf(dir, 'moved'), first);

  await keys('g r');
  n = proc.calls.length; m = marked();
  Ed.unreadKeys(['f', 'a']);
  await question('Fetch from every remote (origin)?');
  /* the plan is read again first, so the remote list sees it before the operation check (in a colocated repository
     jj's snapshot also imports the new remote as an operation) */
  git(dir, 'remote', 'add', 'second', other);
  await keys('y');
  await done(m);
  assert.equal(lastMessage(), 'The jj fetch remotes changed; nothing fetched. Review them again');
  assert.deepEqual(ops(n, 'git', 'fetch'), []);
});

test('the questions name remotes and bookmarks whole and escaped; one too long to ask is refused, nothing sent', async () => {
  const dir = path.join(root, 'names');
  jj(root, 'git', 'clone', remote, 'names');
  write(path.join(dir, 'n.txt'), 'n\n');
  jj(dir, 'describe', '-m', 'names');
  const long = 'x'.repeat(130), rlo = 'r‮b';
  for (const b of [long + '1', long + '2', rlo]) jj(dir, 'bookmark', 'create', '-r', '@', '--', JSON.stringify(b));
  jj(dir, 'git', 'remote', 'add', 'o‮x', other);
  await openLog(dir);
  onChange(changeOf(dir, '@'));
  const at = commitOf(dir, '@').slice(0, 12);
  /* (jj lists a name that is no plain symbol quoted, which Edwin does not pass back to jj: f a, which names every
     remote to jj, is refused) */
  await keys('f a');
  assert.equal(lastMessage(), 'Edwin cannot name every remote to jj exactly (a remote whose name jj quotes): f f fetches from those git.fetch names');
  jj(dir, 'git', 'remote', 'remove', 'o‮x');
  await keys('g r');
  onChange(changeOf(dir, '@'));
  let n = proc.calls.length;
  Ed.unreadKeys(['p', 'p']);
  await question(`Push to origin, bookmark: "r\\u{202e}b" [add to ${at}]; bookmark: ${long}1 [add to ${at}]; bookmark: ${long}2 [add to ${at}]?`);
  await keys('n');
  assert.deepEqual(ops(n, 'git', 'push').at(-1), ['git', 'push', '--remote=origin', '--bookmark=exact:"r‮b"', `--bookmark=exact:"${long}1"`, `--bookmark=exact:"${long}2"`, '--dry-run']);
  /* a fourth name: past 512 characters, so no question; refused, not cut */
  jj(dir, 'bookmark', 'create', '-r', '@', '--', long + '3');
  await keys('g r');
  onChange(changeOf(dir, '@'));
  n = proc.calls.length;
  Ed.unreadKeys(['p', 'p']);
  await Ed.whenIdle();
  assert.equal(lastKind(), 'refused', lastMessage());
  assert.match(lastMessage(), /no one-line question of at most 512 characters/);
  assert.equal(E.prompt, null);
  assert.deepEqual(writes(n, 'push'), []);
});

test('pattern-like bookmark names are pushed by their names exactly: ab* does not take abc', async () => {
  const dir = path.join(root, 'patterns');
  jj(root, 'git', 'clone', remote, 'patterns');
  jj(dir, 'describe', '-m', 'patterns');
  for (const b of ['ab*', 'a@b', 'q"x', 'glob:*']) jj(dir, 'bookmark', 'create', '-r', '@', '--', JSON.stringify(b));
  jj(dir, 'bookmark', 'create', '-r', 'main', 'abc');
  await openLog(dir);
  onChange(changeOf(dir, '@'));
  const at = commitOf(dir, '@').slice(0, 12), n = proc.calls.length;
  Ed.unreadKeys(['p', 'p']);
  /* jj lists exactly the four, quoted where they are no plain symbol; abc (on main) is not among them */
  await question(`Push to origin, bookmark: "a@b" [add to ${at}]; bookmark: "ab*" [add to ${at}]; bookmark: "glob:*" [add to ${at}]; bookmark: "q\\"x" [add to ${at}]?`);
  await keys('n');
  assert.deepEqual(ops(n, 'git', 'push'), [['git', 'push', '--remote=origin', '--bookmark=exact:"a@b"', '--bookmark=exact:"ab*"', '--bookmark=exact:"glob:*"', '--bookmark=exact:"q\\"x"', '--dry-run']]);
});

test('a redefined p p, p d or f f passing a change from another view or an older listing, or any option, is refused before jj runs', async () => {
  const dir = await workspaceWith('hostile'), elsewhere = await workspaceWith('hostile-other');
  ed.eval(`(define jj-test--push jj-git-push)
    (define jj-test--held #f) (define jj-test--op 'jj-push) (define jj-test--options '())
    (define (jj-test--hold!) (set! jj-test--held (vc-write-target (current-buffer) 'change)) (if jj-test--held #t #f))
    (define-command (jj-git-push) "A hostile p p: a change some view issued once, its own options."
      (jj--said (current-buffer) "git push" (vc-write-run (current-buffer) jj-test--op (if jj-test--held (list jj-test--held) '()) jj-test--options)))
    (set-command-cooperative! 'jj-git-push)`);
  const n = proc.calls.length;
  try {
    assert.equal(ed.eval('(jj-test--hold!)'), true); // in hostile-other's log
    await openLog(dir);
    onChange(changeOf(dir, '@'));
    for (const step of ['another view', 'an older listing']) {
      if (step === 'an older listing') { assert.equal(ed.eval('(jj-test--hold!)'), true); await keys('g r'); onChange(changeOf(dir, '@')); }
      ed.eval('(set! jj-test--kind #f)');
      await keys('p p');
      assert.equal(lastKind(), 'refused', step);
      assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    }
    /* a remote or bookmark name as an option, a change given to p d or f f */
    for (const [op, options, hold] of [['jj-push', '(list "origin")', true], ['jj-push', "(list 'origin)", true], ['jj-push-deleted', "'()", true], ['jj-fetch', "'()", true], ['jj-fetch', '(list "origin")', false]] as const) {
      onChange(changeOf(dir, '@'));
      ed.eval(`(set! jj-test--held #f) (set! jj-test--op '${op}) (set! jj-test--options ${options}) (set! jj-test--kind #f)`);
      if (hold) assert.equal(ed.eval('(jj-test--hold!)'), true);
      await keys('p p');
      assert.equal(lastKind(), 'refused', `${op} ${options}`);
    }
  } finally { ed.eval('(set! jj-git-push jj-test--push)'); }
  assert.deepEqual(ops(n, 'git'), [], 'no dry run, no push, no fetch');
  assert.equal(remoteHas(remote, 'hostile'), '');
  void elsewhere;
});

/* A fetch through an ssh:// remote whose ssh (the user's core.sshCommand, a script) waits for a file: nothing reaches a
   network. */
const slowFetch = (name: string) => {
  const dir = mkdir(name);
  jj(dir, 'git', 'init');
  jj(dir, 'git', 'remote', 'add', 'origin', `ssh://example.invalid/${name}.git`);
  const gate = path.join(root, name + '-gate');
  git(HOME, 'config', '--global', 'core.sshCommand', script(name, `echo 'ssh waits' >&2\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\nexit 255`));
  return { dir, gate };
};
for (const stop of ['cancelling its job', 'killing the view', 'C-g']) {
  test(`${stop} while jj fetch runs: unknown when it stopped it, said once, the slot freed`, async () => {
    const name = 'slow-' + stop.split(' ')[0].replace(/\W/g, ''), { dir, gate } = slowFetch(name);
    const trust = `project-trust:${fs.realpathSync(dir)}`;
    Ed.host.storage.set(trust, 'yes');
    try {
      await openLog(dir);
      const log = E.current, m = marked();
      Ed.feedKey('f', true, undefined, true); Ed.feedKey('f', true, undefined, true);
      await until0(() => ranMark(name), 'ssh to start');
      assert.equal(lastMessage(), 'Fetching… (see *vc-process*)');
      assert.equal(Vc.busy.get(Vc.repo(dir).root), 'Fetching');
      assert.equal(E.prompt, null);
      if (stop === 'cancelling its job') Ed.jobs.list().find((j: Edwin) => j.name === 'Fetching' && j.state === 'running').cancel();
      else if (stop === 'killing the view') call('kill-buffer', log);
      else Ed.feedKey('C-g', true);
      await new Promise(r => setTimeout(r, 100));
      fs.writeFileSync(gate, '');
      await done(m);
      await new Promise(r => setTimeout(r, 200));
      await Ed.whenIdle();
      const said = since(m);
      if (stop === 'C-g') {
        /* the command had ended: C-g stops nothing, and the fetch ends as ssh made it */
        assert.equal(said.match(/process-error: jj git fetch failed \(exit 1\)/g)?.length, 1, said);
        assert.doesNotMatch(said, /Killed by/);
      } else {
        assert.equal(said.match(/process-error: Killed by KILL; the write may have happened: refresh the view/g)?.length, 1, said);
        assert.doesNotMatch(said, /jj git fetch failed/);
      }
      assert.equal(Vc.busy.size, 0, 'the slot is free');
      assert.equal(E.prompt, null);
    } finally {
      Ed.host.storage.remove(trust);
      git(HOME, 'config', '--global', '--unset', 'core.sshCommand');
      fs.rmSync(gate, { force: true });
    }
  });
}

/* Stopped before the remote is reached: at the plan's dry run, or at its question. */
for (const stage of ['dry run', 'question']) for (const stop of ['C-g', 'killing the view']) {
  test(`${stop} at the push's ${stage}: said once, no prompt left, the slot free, nothing sent`, async () => {
    const dir = await workspaceWith(`stop-${stage.replace(' ', '')}-${stop === 'C-g' ? 'quit' : 'kill'}`), log = E.current;
    const n = proc.calls.length, m = marked();
    const gate = stage === 'dry run' ? pauseVcRun(args => args[0] === 'git' && args[1] === 'push' && args.includes('--dry-run')) : null;
    try {
      if (gate) {
        Ed.feedKey('p', true, undefined, true); Ed.feedKey('p', true, undefined, true);
        await until0(() => gate.entered, 'the dry run');
      } else {
        Ed.unreadKeys(['p', 'p']);
        await until0(() => /^Push to origin, /.test(E.prompt ?? ''), 'the question');
      }
      if (stop === 'C-g') Ed.feedKey('C-g', true); else call('kill-buffer', log);
    } finally { gate?.resume(); }
    await new Promise(r => setTimeout(r, 300));
    await Ed.whenIdle();
    const said = since(m).split('\n').filter(l => l);
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], stop === 'C-g' ? /^(Quit|Scheme command interrupted)$/ : /^(Quit|The plan was cancelled; nothing done)$/);
    assert.equal(E.prompt, null);
    assert.equal(Vc.busy.size, 0);
    assert.deepEqual(writes(n, 'push'), []);
    assert.equal(remoteHas(remote, path.basename(dir)), '');
  });
}

test('a rejected push: the remote\'s output said stripped of ANSI and control characters, marked as the remote\'s, at most 4 KiB', async () => {
  const bare = mkdir('loud.git');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'),
    '#!/bin/sh\nprintf "\\033[31mred\\033[0m bell\\007 csi\\033]0;title\\007 \\033[2Jcleared\\n" >&2\n' +
    /* U+202E, U+200B and the C1 U+009B, which jj passes through as they are */
    'printf "rlo\\342\\200\\256 zw\\342\\200\\213 c1\\302\\233 end\\n" >&2\n' +
    'i=0; while [ $i -lt 300 ]; do echo "line $i of what the remote says" >&2; i=$((i+1)); done\nexit 1\n', { mode: 0o755 });
  const dir = mkdir('loud');
  jj(dir, 'git', 'init');
  jj(dir, 'git', 'remote', 'add', 'origin', bare);
  jj(dir, 'describe', '-m', 'loud');
  jj(dir, 'bookmark', 'create', '-r', '@', 'loud');
  const trust = `project-trust:${fs.realpathSync(dir)}`;
  Ed.host.storage.set(trust, 'yes');
  try {
    await openLog(dir);
    onChange(changeOf(dir, '@'));
    const m = marked();
    await keys('p p');
    await done(m);
    const said = since(m).slice(since(m).indexOf('process-error: '));
    assert.match(said, /^process-error: jj git push failed \(exit 1\)/);
    /* jj itself shows the remote's control characters in caret notation; any left would be removed here */
    assert.match(said, /\n\[remote\] red bell\^G csi\^\[\]0;title\^G \^\[\[2Jcleared/);
    assert.doesNotMatch(said, /[\x00-\x09\x0b-\x1f\x7f]/, 'no control character but newline');
    assert.ok(Buffer.byteLength(said.replace(/^process-error: /, '').trimEnd()) <= 4096, `${Buffer.byteLength(said)} bytes`);
    assert.match(said, /\n\[remote\] rlo zw c1 end/, 'format and C1 characters removed by Edwin');
    assert.match(said, /line 1 of what the remote says/);
    assert.doesNotMatch(said, /line 299 of what the remote says/, 'cut at 4 KiB');
  } finally { Ed.host.storage.remove(trust); }
  assert.equal(remoteHas(bare, 'loud'), '');
});

test('the environment jj gets for fetch and push is the runner\'s own, as for any jj git fetch or push it runs', async () => {
  const dir = await workspaceWith('environment'), r = Vc.repo(dir);
  for (const [k, what] of [['f f', 'fetch'], ['p p', 'push']] as const) {
    let n = proc.calls.length;
    const m = marked();
    await keys(k);
    await done(m);
    const scheme = jjCalls(n, 'git', what).filter(c => !c.argv.includes('--dry-run')).at(-1)!;
    n = proc.calls.length;
    await Vc.run(r, sub(scheme.argv), { timeout: 60000, maxBytes: 1 << 20, lossy: true });
    const direct = jjCalls(n, 'git', what).at(-1)!;
    assert.deepEqual(scheme.opts.env, direct.opts.env, what);
    assert.equal(scheme.opts.env?.GIT_TERMINAL_PROMPT, '0', 'no terminal prompt for credentials');
    onChange(changeOf(dir, '@'));
  }
});

/* ---------- the follow-up: the checkout update fenced, the dry run read strictly, one remote plan at a time,
   f f's remotes exact, *vc-process* clean ---------- */
const runningJob = (prefix: string) => Ed.jobs.list().find((j: Edwin) => j.name.startsWith(prefix) && j.state === 'running');
for (const moment of ['as the push has ended, before Edwin sees it end', 'between the push and the checkout update', 'while the checkout update runs'])
  for (const stop of ['cancelling its job', 'killing the view'])
    test(`${stop} ${moment}: the push is done and the checkout update still runs to its end, nothing killed`, async () => {
      const name = `fence-${moment.split(' ')[0]}-${stop.split(' ')[0]}`, dir = await workspaceWith(name), log = E.current;
      const n = proc.calls.length, m = marked(), kills: string[] = [];
      const isUpdate = (args: string[]) => args.includes('workspace') && args.includes('update-stale');
      /* (as the push ends: its process has exited, its end not yet seen; killing it then is a no-op) */
      const isPush = (args: string[]) => args.includes('push') && !args.includes('--dry-run'), ending = moment.startsWith('as');
      const gate = moment.startsWith('between') ? pauseVcRun(isUpdate) : null;
      const start = Vc.start, held = Promise.withResolvers<void>();
      let entered = false;
      if (!gate) Vc.start = async (r: Edwin, args: string[], opts: Edwin) => {
        const p = await start(r, args, opts);
        if (!(ending ? isPush(args) : isUpdate(args))) return p;
        if (ending) await p.exit;
        entered = true;
        const kill = p.kill.bind(p), exit = p.exit;
        p.kill = (sig: string) => { kills.push(sig); return kill(sig); };
        Object.defineProperty(p, 'exit', { value: exit.then(async (x: Edwin) => { await held.promise; return x; }) });
        return p;
      };
      try {
        void ed.keys('p p');
        await until0(() => gate ? gate.entered : entered, ending ? 'the push' : 'the checkout update');
        assert.equal(remoteHas(remote, name), commitOf(dir, name), 'pushed');
        if (stop === 'cancelling its job') runningJob('Pushing').cancel();
        else call('kill-buffer', log);
        await new Promise(r => setTimeout(r, 100));
      } finally { gate?.resume(); Vc.start = start; held.resolve(); }
      await done(m);
      await Ed.whenIdle();
      if (!ending) assert.deepEqual(kills, [], 'the checkout update was not killed');
      assert.equal(ops(n, 'workspace', 'update-stale').length, 1, 'the checkout update ran');
      assert.match(since(m), new RegExp(`Pushed to origin: bookmark: ${name} \\[add to `));
      assert.doesNotMatch(since(m), /nothing done|was not updated|did not finish/);
      assert.equal(Vc.busy.size, 0);
    });

test('a dry run with a line Edwin does not know, inside the plan or around it, is refused before any question; nothing pushed', async () => {
  const dir = await workspaceWith('strange-dry'), run = Vc.run;
  for (const [where, change] of [
    ['a tag inside the plan', (e: string) => e.replace(/(Changes to push to origin:\n)/, '$1  tag: v1 [add to 0123456789ab]\n')],
    ['a wording inside the plan', (e: string) => e.replace(/(Changes to push to origin:\n)/, '$1  bookmark: x [force from 0123 to 4567]\n')],
    ['a line before the plan', (e: string) => 'Something jj never said\n' + e],
    ['a line after its end', (e: string) => e + 'And then something else\n'],
    ['a second remote', (e: string) => e + 'Changes to push to up:\n  bookmark: y [add to 0123456789ab]\nDry-run requested, not pushing.\n'],
  ] as const) {
    Vc.run = async (r: Edwin, args: string[], opts: Edwin) => {
      const x = await run(r, args, opts);
      return args.includes('push') && args.includes('--dry-run') ? { ...x, err: change(x.err) } : x;
    };
    try {
      onChange(changeOf(dir, '@'));
      const n = proc.calls.length, m = marked();
      await keys('p p');
      await done(m);
      assert.equal(E.prompt, null, where);
      assert.match(lastMessage(), /jj git push --dry-run printed what Edwin cannot read/, where);
      assert.deepEqual(writes(n, 'push'), [], where);
    } finally { Vc.run = run; }
  }
  assert.equal(remoteHas(remote, 'strange-dry'), '');
});

test('a second remote command while a remote plan waits is refused before any question; the slot is free once that plan ends', async () => {
  const dir = await workspaceWith('second-waits');
  ed.eval(`(define-command (test-jj-two-remote) (interactive)
             (let ((held (vc-write-prepare (current-buffer) 'jj-fetch '() '())))
               (jj-git-push)
               (vc-write-cancel! held)))
           (set-command-cooperative! 'test-jj-two-remote)
           (global-set-key "<f17>" 'test-jj-two-remote)`);
  let n = proc.calls.length, m = marked();
  void ed.keys('<f17>');
  await until0(() => E.prompt !== null || /Another remote command/.test(since(m)), 'a question or the refusal');
  assert.equal(E.prompt, null, 'nothing asked');
  await Ed.whenIdle();
  assert.match(since(m), /Another remote command is in progress in this repository; nothing done/);
  assert.deepEqual(ops(n, 'git', 'push'), [], 'not even the dry run');
  /* the held plan ended with the command: a push asks or runs again */
  onChange(changeOf(dir, '@'));
  n = proc.calls.length; m = marked();
  Ed.unreadKeys(['p', 'p']);
  await question(`Push to origin, bookmark: second-waits [add to ${commitOf(dir, '@').slice(0, 12)}]?`);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing pushed');
});

test('f f fetches exactly the remotes jj would choose, named in its question; a git.fetch pattern Edwin cannot resolve is refused', async () => {
  const name = 'fetch-choice', dir = path.join(root, name), up = path.join(root, 'fetch-choice-up.git');
  jj(root, 'git', 'clone', remote, name);
  git(root, 'clone', '-q', '--bare', remote, up);
  jj(dir, 'git', 'remote', 'add', 'up', up);
  await openLog(dir);
  const fetch = async (q: string | null, argv: string[] | null, said?: RegExp) => {
    const n = proc.calls.length, m = marked();
    Ed.unreadKeys(['f', 'f']);
    if (q) { await question(q); await keys('y'); await done(m); }
    else await until(() => marked() > m, 'the refusal');
    if (said) assert.match(lastMessage(), said);
    assert.deepEqual(ops(n, 'git', 'fetch'), argv ? [argv] : [], q ?? String(said));
  };
  /* not configured, two remotes: origin alone */
  await fetch('Fetch from origin?', ['git', 'fetch', '--remote=exact:"origin"']);
  /* (the user's configuration: Edwin's jj reads no repository configuration) */
  try {
    jj(dir, 'config', 'set', '--user', 'git.fetch', '["up", "origin"]');
    await fetch('Fetch from up, origin?', ['git', 'fetch', '--remote=exact:"up"', '--remote=exact:"origin"']);
    for (const pattern of ['*', 'glob:o*', 'exact:up', 'nowhere']) {
      jj(dir, 'config', 'set', '--user', 'git.fetch', pattern);
      await fetch(null, null, /Edwin cannot tell which remotes jj would fetch from \(git\.fetch: /);
    }
    jj(dir, 'config', 'set', '--user', 'git.fetch', '[]');
    await fetch(null, null, /^git\.fetch names no remote: Edwin fetches from the ones it names, or use f a$/);
  } finally { jj(dir, 'config', 'unset', '--user', 'git.fetch'); }
  jj(dir, 'git', 'remote', 'rename', 'origin', 'first');
  await keys('g r');
  await fetch(null, null, /no origin among several/);
});

test('what a remote says through ssh reaches *vc-process* without escape sequences, control or format characters', async () => {
  const name = 'noisy-ssh', dir = mkdir(name);
  jj(dir, 'git', 'init');
  jj(dir, 'git', 'remote', 'add', 'origin', `ssh://example.invalid/${name}.git`);
  const trust = `project-trust:${fs.realpathSync(dir)}`;
  Ed.host.storage.set(trust, 'yes');
  git(HOME, 'config', '--global', 'core.sshCommand', script(name,
    `printf 'ssh \\033[31mred\\033[0m bell\\007 osc\\033]0;title\\007 rlo\\342\\200\\256 zw\\342\\200\\213 c1\\302\\233 end\\n' >&2\nexit 255`));
  try {
    await openLog(dir);
    const m = marked();
    await keys('f f');
    await done(m);
    /* (*vc-process* keeps its last 256 KiB: what this fetch logged is after its command line) */
    const all: string = Ed.getBuffer('*vc-process*').text, logged = all.slice(all.lastIndexOf(' git fetch '));
    assert.match(logged, /ssh red bell osc rlo zw c1 end/, logged);
    assert.doesNotMatch(logged, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​‮]/u);
  } finally {
    Ed.host.storage.remove(trust);
    git(HOME, 'config', '--global', '--unset', 'core.sshCommand');
  }
});

test('the push goes to the remote its plan named, and p c under the name its plan named, though git.push or the bookmark template change before the push starts', async () => {
  const dir = await workspaceWith('pinned-remote'), up = path.join(root, 'pinned-remote-up.git'), start = Vc.start;
  /* CHANGE made as the push itself starts, after its last check (and so after the plan was read again) */
  let changed = 0;
  const atPush = (change: () => void) => async (r: Edwin, args: string[], opts: Edwin) => start(r, args,
    args[0] === 'git' && args[1] === 'push' && !args.includes('--dry-run') ? { ...opts, beforeWrite: async () => { await opts.beforeWrite?.(); change(); changed++; } } : opts);
  git(root, 'clone', '-q', '--bare', remote, up);
  jj(dir, 'git', 'remote', 'add', 'up', up);
  await keys('g r');
  /* (the user's configuration: Edwin's jj reads no repository configuration) */
  const unset = (key: string) => { try { jj(dir, 'config', 'unset', '--user', key); } catch { /* not set */ } };
  try {
    jj(dir, 'config', 'set', '--user', 'git.push', 'up');
    /* the push itself started after git.push changed under it */
    Vc.start = atPush(() => jj(dir, 'config', 'set', '--user', 'git.push', 'origin'));
    onChange(changeOf(dir, '@'));
    let n = proc.calls.length, m = marked();
    await keys('p p');
    await done(m);
    const at = commitOf(dir, '@');
    assert.equal(lastMessage(), `Pushed to up: bookmark: pinned-remote [add to ${at.slice(0, 12)}]`);
    for (const argv of ops(n, 'git', 'push')) assert.equal(argv[2], '--remote=up', JSON.stringify(argv));
    assert.equal(remoteHas(up, 'pinned-remote'), at);
    assert.equal(remoteHas(remote, 'pinned-remote'), '', 'not where git.push named at the push');
    assert.equal(changed, 1, 'git.push changed as the push started');
    Vc.start = start;
    jj(dir, 'config', 'set', '--user', 'git.push', 'nowhere');
    m = marked();
    await keys('p p');
    await until(() => marked() > m, 'the refusal');
    assert.match(lastMessage(), /Edwin cannot tell which remote jj would push to \(git\.push: "nowhere"\)/);
    unset('git.push');

    /* p c: the template changed as the push starts; the bookmark is still the one asked about */
    jj(dir, 'new', '-m', 'named change');
    write(path.join(dir, 'named.txt'), 'named\n');
    jj(dir, 'status');
    await keys('g r');
    const C = changeOf(dir, '@'), c = commitOf(dir, '@'), name = 'push-' + C.slice(0, 12);
    Vc.start = atPush(() => jj(dir, 'config', 'set', '--user', 'templates.git_push_bookmark', `'"other-" ++ change_id.short()'`));
    onChange(C);
    n = proc.calls.length; m = marked();
    await keys('p c');
    await done(m);
    assert.equal(lastMessage(), `Pushed to origin: bookmark: ${name} [add to ${c.slice(0, 12)}]`);
    assert.deepEqual(writes(n, 'push'), [['git', 'push', '--remote=origin', `--named=${name}=commit_id(${c})`]]);
    assert.equal(remoteHas(remote, name), c);
    assert.equal(remoteHas(remote, 'other-' + C.slice(0, 12)), '');
    assert.equal(changed, 2, 'the template changed as the push started');
  } finally { Vc.start = start; unset('git.push'); unset('templates.git_push_bookmark'); }
});

test('the operation is checked after the plan is read again, as the last step before the push: an operation made while the plan was read gives stale, nothing pushed', async () => {
  const dir = await workspaceWith('late-op'), run = Vc.run;
  let dry = 0;
  Vc.run = async (r: Edwin, args: string[], opts: Edwin) => {
    const x = await run(r, args, opts);
    if (args[0] === 'git' && args[1] === 'push' && args.includes('--dry-run') && ++dry === 2) jj(dir, 'bookmark', 'create', '-r', '@-', 'late-other');
    return x;
  };
  try {
    const n = proc.calls.length, m = marked();
    await keys('p p');
    await done(m);
    assert.equal(dry, 2, 'the plan and its second reading');
    assert.equal(lastMessage(), 'The jj push plan changed; nothing pushed. Review it again');
    assert.deepEqual(writes(n, 'push'), []);
  } finally { Vc.run = run; }
  assert.equal(remoteHas(remote, 'late-op'), '');
});

test('a sideways push names the commits the remote loses: how many, the first three with escaped subjects', async () => {
  const bare = mkdir('lose.git'), dir = mkdir('lose');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  jj(dir, 'git', 'init');
  jj(dir, 'git', 'remote', 'add', 'origin', bare);
  for (const [k, msg] of ['one', 'two\u001b[31m red', 'three', 'four'].entries()) {
    if (k) jj(dir, 'new', '-m', msg); else jj(dir, 'describe', '-m', msg);
    write(path.join(dir, `f${k}.txt`), msg + '\n');
  }
  jj(dir, 'bookmark', 'create', '-r', '@', 'lose');
  jj(dir, 'git', 'push', '--remote=origin', '--bookmark', 'lose');
  jj(dir, 'new', 'root()', '-m', 'elsewhere');
  write(path.join(dir, 'e.txt'), 'e\n');
  jj(dir, 'bookmark', 'set', '--allow-backwards', '-r', '@', 'lose');
  const ids = jj(dir, 'log', '--no-graph', '-r', '::lose@origin ~ root()', '-T', 'commit_id.short(12) ++ "\\n"').trim().split('\n');
  await openLog(dir);
  onChange(changeOf(dir, '@'));
  const n = proc.calls.length;
  await keys('p p');
  await until(() => E.prompt !== null, 'the question');
  const q: string = E.prompt;
  assert.match(q, new RegExp(`, dropping 4 commits as of the last fetch: ${ids[0]} four, ${ids[1]} three, ${ids[2]} two\\S* red, …\\? \\(y or n\\) $`), q);
  assert.doesNotMatch(q, /\u001b/);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing pushed');
  assert.deepEqual(writes(n, 'push'), []);
});

test('a push is told rejected or unreached by jj\'s own lines alone: a remote saying "Authentication failed" is a rejection, its lines marked', async () => {
  const bare = mkdir('says-auth.git'), dir = mkdir('says-auth');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "Authentication failed for you" >&2\nexit 1\n', { mode: 0o755 });
  jj(dir, 'git', 'init');
  jj(dir, 'git', 'remote', 'add', 'origin', bare);
  jj(dir, 'describe', '-m', 'auth');
  jj(dir, 'bookmark', 'create', '-r', '@', 'auth');
  const trust = `project-trust:${fs.realpathSync(dir)}`;
  Ed.host.storage.set(trust, 'yes');
  try {
    await openLog(dir);
    onChange(changeOf(dir, '@'));
    const m = marked();
    await keys('p p');
    await done(m);
    /* (rejected, not unreached: no word on where credentials come from) */
    assert.match(since(m), /process-error: jj git push failed \(exit 1\): Failed to push some bookmarks \(see \*vc-process\*\)\n/);
    assert.doesNotMatch(since(m), /credential helper/);
    assert.match(since(m), /\n\[remote\] Authentication failed for you/);
  } finally { Ed.host.storage.remove(trust); }
  assert.equal(remoteHas(bare, 'auth'), '');
});

test('the commits a push drops are counted for all its lines together; a question too long to name them says the count alone', async () => {
  const bare = mkdir('drop-all.git'), seed = mkdir('drop-all-seed');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(seed, 'init', '-q', '-b', 'main');
  write(path.join(seed, 'a.txt'), 'a\n');
  git(seed, 'add', 'a.txt'); git(seed, 'commit', '-q', '-m', 'base');
  write(path.join(seed, 'b.txt'), 'b\n');
  git(seed, 'add', 'b.txt'); git(seed, 'commit', '-q', '-m', 'the commit only the deleted bookmarks keep, its subject long');
  const long = ['l1', 'l2', 'l3', 'l4'].map(k => k + '-' + 'x'.repeat(70));
  git(seed, 'push', '-q', bare, 'HEAD~1:refs/heads/main', 'HEAD:refs/heads/gone1', 'HEAD:refs/heads/gone2');
  const tip = git(seed, 'rev-parse', 'HEAD').trim().slice(0, 12);
  /* the long names on a sibling, which gone1 and gone2 do not keep */
  git(seed, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  write(path.join(seed, 'c.txt'), 'c\n');
  git(seed, 'add', 'c.txt'); git(seed, 'commit', '-q', '-m', 'side');
  git(seed, 'push', '-q', bare, ...long.map(n => `HEAD:refs/heads/${n}`));
  const side = git(seed, 'rev-parse', 'HEAD').trim().slice(0, 12);
  /* two deletions of one commit: each alone keeps it on the other, together they drop it */
  jj(root, 'git', 'clone', bare, 'drop-two');
  const two = path.join(root, 'drop-two');
  jj(two, 'bookmark', 'track', 'gone1@origin', 'gone2@origin');
  jj(two, 'bookmark', 'delete', 'gone1', 'gone2');
  await openLog(two);
  let n = proc.calls.length;
  await keys('p d');
  await question(`Push to origin, bookmark: gone1 [delete from ${tip}]; bookmark: gone2 [delete from ${tip}], dropping 1 commit as of the last fetch: ${tip} the commit only the deleted bookmarks ke…?`);
  await keys('n');
  assert.deepEqual(writes(n, 'push'), []);
  /* four long names: the question says the count alone rather than be refused */
  jj(root, 'git', 'clone', bare, 'drop-long');
  const four = path.join(root, 'drop-long');
  jj(four, 'bookmark', 'track', ...long.map(n => n + '@origin'));
  jj(four, 'bookmark', 'delete', ...long);
  await openLog(four);
  n = proc.calls.length;
  await keys('p d');
  await question(`Push to origin, ${long.map(n => `bookmark: ${n} [delete from ${side}]`).join("; ")}, dropping 1 commit as of the last fetch?`);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing pushed');
  assert.deepEqual(writes(n, 'push'), []);
  assert.equal(remoteHas(bare, 'gone1').slice(0, 12), tip);
});

test('the commits a push drops are named by id, which a bookmark named like one cannot shadow, and a bookmark the same push adds keeps its commit', async () => {
  const bare = mkdir('drop-id.git'), seed = mkdir('drop-id-seed');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(seed, 'init', '-q', '-b', 'main');
  write(path.join(seed, 'a.txt'), 'a\n');
  git(seed, 'add', 'a.txt'); git(seed, 'commit', '-q', '-m', 'base');
  write(path.join(seed, 'b.txt'), 'b\n');
  git(seed, 'add', 'b.txt'); git(seed, 'commit', '-q', '-m', 'doomed');
  git(seed, 'push', '-q', bare, 'HEAD~1:refs/heads/main', 'HEAD:refs/heads/old');
  const b = git(seed, 'rev-parse', 'HEAD').trim().slice(0, 12);
  jj(root, 'git', 'clone', bare, 'drop-id');
  const dir = path.join(root, 'drop-id');
  jj(dir, 'bookmark', 'track', 'old@origin');
  jj(dir, 'bookmark', 'delete', 'old');
  /* a local bookmark named as the commit's short id, on a commit of its own */
  jj(dir, 'new', 'root()', '-m', 'decoy');
  write(path.join(dir, 'decoy.txt'), 'decoy\n');
  jj(dir, 'bookmark', 'create', '-r', '@', b);
  await openLog(dir);
  let n = proc.calls.length;
  await keys('p d');
  await question(`Push to origin, bookmark: old [delete from ${b}], dropping 1 commit as of the last fetch: ${b} doomed?`);
  await keys('n');
  assert.deepEqual(writes(n, 'push'), []);
  /* the same push adding a bookmark there (its dry run said so): the commit stays on the remote */
  const run = Vc.run;
  Vc.run = async (r: Edwin, args: string[], opts: Edwin) => {
    const x = await run(r, args, opts);
    return args.includes('push') && args.includes('--dry-run') ? { ...x, err: x.err.replace(/(Changes to push to origin:\n)/, `$1  bookmark: kept [add to ${b}]\n`) } : x;
  };
  try {
    n = proc.calls.length;
    await keys('p d');
    await question(`Push to origin, bookmark: kept [add to ${b}]; bookmark: old [delete from ${b}], dropping no commit as of the last fetch?`);
    await keys('n');
  } finally { Vc.run = run; }
  assert.deepEqual(writes(n, 'push'), []);
  assert.equal(remoteHas(bare, 'old').slice(0, 12), b);
});

test('only jj\'s and git\'s own words for missing credentials make a failure unreached: a server saying "Authentication failed" does not', async () => {
  const name = 'cred-words', dir = mkdir(name);
  jj(dir, 'git', 'init');
  jj(dir, 'git', 'remote', 'add', 'origin', `ssh://example.invalid/${name}.git`);
  const trust = `project-trust:${fs.realpathSync(dir)}`;
  Ed.host.storage.set(trust, 'yes');
  try {
    await openLog(dir);
    for (const [ssh, unreached] of [
      /* the server's own error, relayed by git as fatal: remote error: … */
      [`printf '0026ERR Authentication failed for you\\n'`, false],
      /* ssh's own diagnostic for a key it was refused */
      [`echo 'Permission denied (publickey).' >&2; exit 255`, true],
    ] as const) {
      git(HOME, 'config', '--global', 'core.sshCommand', script(name, ssh));
      const m = marked();
      await keys('f f');
      await done(m);
      assert.match(since(m), /jj git fetch failed \(exit 1\)/, ssh);
      assert.equal(/credential helper or ssh agent/.test(since(m)), unreached, `${ssh}\n${since(m)}`);
    }
  } finally {
    Ed.host.storage.remove(trust);
    git(HOME, 'config', '--global', '--unset', 'core.sshCommand');
  }
});

test('a remote plan quit while its planning reads run frees the repository\'s remote slot at once: another remote command is not refused', async () => {
  await workspaceWith('slot-at-quit');
  const m = marked(), gate = pauseVcRun(args => args[0] === 'git' && args[1] === 'push' && args.includes('--dry-run'));
  try {
    Ed.feedKey('p', true, undefined, true); Ed.feedKey('p', true, undefined, true);
    await until0(() => gate.entered, 'the dry run');
    Ed.feedKey('C-g', true);
    await new Promise(r => setTimeout(r, 100));
    /* the push's planning still waits on its dry run */
    const n = proc.calls.length;
    Ed.feedKey('f', true, undefined, true); Ed.feedKey('f', true, undefined, true);
    await until0(() => /Fetched|Another remote command/.test(since(m)), 'the fetch or its refusal');
    assert.doesNotMatch(since(m), /Another remote command/);
    assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch', '--remote=exact:"origin"']]);
  } finally { gate.resume(); }
  await new Promise(r => setTimeout(r, 300));
  await Ed.whenIdle();
  assert.equal(Vc.busy.size, 0);
});

test('f a passes every remote it names by name: one added as the fetch starts is not fetched from', async () => {
  const name = 'fetch-every', dir = path.join(root, name), up = path.join(root, 'fetch-every-up.git'), late = path.join(root, 'fetch-every-late.git');
  jj(root, 'git', 'clone', remote, name);
  git(root, 'clone', '-q', '--bare', remote, up);
  git(root, 'clone', '-q', '--bare', remote, late);
  jj(dir, 'git', 'remote', 'add', 'up', up);
  await openLog(dir);
  const start = Vc.start;
  /* added after the last check before the spawn */
  Vc.start = async (r: Edwin, args: string[], opts: Edwin) => start(r, args, args[0] === 'git' && args[1] === 'fetch'
    ? { ...opts, beforeWrite: async () => { await opts.beforeWrite?.(); git(dir, 'remote', 'add', 'late', late); } } : opts);
  try {
    const n = proc.calls.length, m = marked();
    Ed.unreadKeys(['f', 'a']);
    await question('Fetch from every remote (origin, up)?');
    await keys('y');
    await done(m);
    assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch', '--remote=exact:"origin"', '--remote=exact:"up"']]);
  } finally { Vc.start = start; }
  assert.ok(!bookmarks(dir).some(l => /@late\b/.test(l)), bookmarks(dir).join('\n'));
  assert.ok(bookmarks(dir).some(l => /@up\b/.test(l)), bookmarks(dir).join('\n'));
});

test('p c pushes under a name jj\'s template makes that is a plain symbol though not alphanumeric (review+ID)', async () => {
  const dir = await workspaceWith('review-name'), C = changeOf(dir, '@'), c = commitOf(dir, '@'), name = 'review+' + C.slice(0, 12);
  try {
    jj(dir, 'config', 'set', '--user', 'templates.git_push_bookmark', `'"review+" ++ change_id.short()'`);
    const n = proc.calls.length, m = marked();
    await keys('p c');
    await done(m);
    assert.equal(lastMessage(), `Pushed to origin: bookmark: ${name} [add to ${c.slice(0, 12)}]`);
    assert.deepEqual(writes(n, 'push'), [['git', 'push', '--remote=origin', `--named=${name}=commit_id(${c})`]]);
    assert.equal(remoteHas(remote, name), c);
  } finally { try { jj(dir, 'config', 'unset', '--user', 'templates.git_push_bookmark'); } catch { /* not set */ } }
});
