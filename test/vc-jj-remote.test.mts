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
const L = (name: string, ...args: unknown[]) => ed.L.call(name, args);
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
  assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch']]);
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
  assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch', '--all-remotes']]);
  assert.equal(lastMessage(), 'Fetched from every remote: nothing new');
});

test('non-device fetches ask about the remotes; a changed URL is refused', async () => {
  await openLog(ws);
  let n = proc.calls.length, m = marked();
  Ed.unreadKeys(['f', 'f']);
  await question("Fetch from jj's configured remotes (available: origin)?");
  await keys('y');
  await done(m);
  assert.deepEqual(ops(n, 'git', 'fetch'), [['git', 'fetch']]);
  n = proc.calls.length; m = marked();
  Ed.unreadKeys(['f', 'a']);
  await question('Fetch from every remote (origin)?');
  git(ws, 'remote', 'set-url', 'origin', other);
  try {
    await keys('y');
    await done(m);
    assert.match(lastMessage(), /The jj fetch remotes changed; nothing fetched/);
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
  assert.deepEqual(ops(n, 'git', 'push'), [['git', 'push', '--bookmark=exact:"feat"', '--dry-run']]);
  assert.equal(remoteHas(remote, 'feat'), '');
  n = proc.calls.length;
  const m = marked(), at = commitOf(ws, `change_id(${W})`);
  const pushOp = atHead(ws);
  await keys('p p');
  await done(m);
  const dry = ['git', 'push', '--bookmark=exact:"feat"', '--dry-run'];
  assert.deepEqual(ops(n, 'git', 'push'), [dry, dry, ['git', 'push', '--bookmark=exact:"feat"']]);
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
  const r = Vc.repo(ws), push = ['git', 'push', '--bookmark=exact:"vc-hook-policy-missing"'], opts = { timeout: 10000 };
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
  await question(`Push to origin, bookmark: feat [move sideways from ${w.slice(0, 12)} to ${s.slice(0, 12)}]?`);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing pushed');
  assert.equal(ops(n, 'git', 'push').length, 1, 'the dry run alone');
  onChange(S);
  n = proc.calls.length;
  await keys('p p');
  await question(`Push to origin, bookmark: feat [move sideways from ${w.slice(0, 12)} to ${s.slice(0, 12)}]?`);
  await macroYes();
  assert.equal(ops(n, 'git', 'push').length, 1, 'the dry run alone');
  assert.equal(remoteHas(remote, 'feat'), w);
  onChange(S);
  const m = marked();
  await keys('p p');
  await question(`Push to origin, bookmark: feat [move sideways from ${w.slice(0, 12)} to ${s.slice(0, 12)}]?`);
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
  await question(`Push to origin, bookmark: feat [move backward from ${s.slice(0, 12)} to ${mc.slice(0, 12)}]?`);
  await keys('y');
  await done(b);
  assert.deepEqual(ops(n, 'git', 'push').at(-1), ['git', 'push', '--bookmark=exact:"feat"', '--bookmark=exact:"main"']);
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
  const args = ['git', 'push', '--change', `commit_id(${w})`], dry = [...args, '--dry-run'];
  assert.deepEqual(ops(n, 'git', 'push'), [dry, dry, args]);
  assert.equal(lastMessage(), `Pushed to origin: bookmark: ${name} [add to ${w.slice(0, 12)}]`);
  assert.equal(remoteHas(remote, name), w);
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
  await question(`Push to origin, bookmark: ${name} [delete from ${w.slice(0, 12)}]?`);
  await macroYes();
  assert.deepEqual(ops(n, 'git', 'push'), [['git', 'push', '--deleted', '--dry-run']]);
  assert.equal(remoteHas(remote, name), w);
  n = proc.calls.length;
  let m = marked();
  await keys('p d');
  await question(`Push to origin, bookmark: ${name} [delete from ${w.slice(0, 12)}]?`);
  await keys('y');
  await done(m);
  const dry = ['git', 'push', '--deleted', '--dry-run'];
  assert.deepEqual(ops(n, 'git', 'push'), [dry, dry, ['git', 'push', '--deleted']]);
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
  await question(`Push to origin, bookmark: alpha [delete from ${alpha.slice(0, 12)}]?`);
  jj(dir, 'bookmark', 'delete', 'beta');
  const m = marked();
  await keys('y');
  await done(m);
  assert.match(lastMessage(), /The jj push plan changed; nothing pushed/);
  assert.deepEqual(ops(n, 'git', 'push'), [['git', 'push', '--deleted', '--dry-run']]);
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
    jj(ws, 'git', 'push', '--bookmark', 'ctl');
    assert.ok(ranMark('receivepack'), 'the control: plain jj runs the repository\'s receivepack');
    fs.rmSync(marker('receivepack'));
    jj(ws, 'bookmark', 'set', '-r', 'main', '--allow-backwards', 'ctl');
    await openLog(ws);
    let n = proc.calls.length;
    assert.match(String(await errorOf(L('jj-git-push-deleted'))), /'s own configuration names a program as origin's receivepack: not run here/);
    await Ed.whenIdle();
    assert.equal(ops(n, 'git').length, 0, 'no jj git push run');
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
  jj(nc, 'git', 'push', '--bookmark', 'nc-one');
  assert.ok(ranMark('nc-receivepack'), 'the control: plain jj runs it');
  fs.rmSync(marker('nc-receivepack'));
  jj(nc, 'bookmark', 'create', '-r', '@', 'nc-two');
  await openLog(nc);
  onChange(changeOf(nc, '@'));
  const n = proc.calls.length;
  assert.match(String(await errorOf(L('jj-git-push'))), /'s own configuration names a program as origin's receivepack: not run here/);
  await Ed.whenIdle();
  assert.ok(gitCalls(n).some(c => c.argv.includes('--git-dir=' + store)), 'read from the store\'s git repository');
  assert.equal(ops(n, 'git').length, 0);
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
  assert.match(String(await errorOf(L('jj-git-push'))), /'s own configuration names a program as origin's receivepack: not run here/);
  assert.ok(gitCalls(k).some(c => c.argv.some(a => a.startsWith('--git-dir=') && a.endsWith('/.jj/repo/store/git') && a.includes('nc/.jj/repo'))),
    'read from the first workspace\'s store');
  assert.equal(ops(k, 'git').length, 0);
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
  jj(sl, 'git', 'push', '--bookmark', 'sl-one');
  assert.ok(ranMark('sl-receivepack'), 'the control: plain jj runs the receivepack of sl/a/b/.git');
  fs.rmSync(marker('sl-receivepack'));
  jj(sl, 'bookmark', 'create', '-r', '@', 'sl-two');
  await openLog(sl);
  onChange(changeOf(sl, '@'));
  const n = proc.calls.length;
  assert.match(String(await errorOf(L('jj-git-push'))), /'s own configuration names a program as origin's receivepack: not run here/);
  assert.equal(ops(n, 'git').length, 0);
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
  jj(w2, 'git', 'push', '--bookmark', 'ln-one');
  assert.ok(ranMark('ln-receivepack'), 'the control: plain jj in top/w2 runs the receivepack of real/w/.git');
  fs.rmSync(marker('ln-receivepack'));
  jj(w2, 'bookmark', 'create', '-r', '@', 'ln-two');
  await openLog(w2);
  onChange(changeOf(w2, '@'));
  const n = proc.calls.length;
  assert.match(String(await errorOf(L('jj-git-push'))), /'s own configuration names a program as origin's receivepack: not run here/);
  await Ed.whenIdle();
  const gitDirs = gitCalls(n).flatMap(c => c.argv.filter(a => a.startsWith('--git-dir=')).map(a => fs.realpathSync(a.slice(10))));
  assert.deepEqual(gitDirs, [path.join(root, 'real', 'w', '.git')], 'read from real/w\'s git repository');
  assert.equal(ops(n, 'git').length, 0);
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
  jj(pad, 'git', 'push', '--bookmark', 'pad-one');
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
      assert.match(String(await errorOf(L('jj-git-push'))), /'s jj repository names no git repository it keeps its commits in that Edwin reads as jj does/);
    } else {
      assert.match(String(await errorOf(L('jj-git-push'))), /Worktree repository identity changed or was closed/, JSON.stringify(t));
      assert.equal(proc.calls.length, n, 'the old view cannot be used with the replacement store');
      // The transport policy still refuses this spelling independently of a stale display.
      assert.match(String(await errorOf(Vc.run(Vc.repo(pad), ['git', 'push', '--deleted']))),
        /'s jj repository names no git repository it keeps its commits in that Edwin reads as jj does/, JSON.stringify(t));
    }
    assert.equal(ops(n, 'git').length, 0, `no jj git run for ${JSON.stringify(t)}`);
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
  jj(ps, 'git', 'push', '--bookmark', 'ps-one');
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
    for (const c of ['jj-git-fetch', 'jj-git-fetch-all', 'jj-git-push', 'jj-git-push-change', 'jj-git-push-deleted']) {
      try { ps.push(Promise.resolve(L(c))); } catch (e) { ps.push(Promise.reject(e)); }
    }
    /* the bookmark commands are Scheme that waits for its write: each runs as a command's task does */
    for (const c of ['jj-bookmark-create', 'jj-bookmark-set', 'jj-bookmark-rename', 'jj-bookmark-delete', 'jj-bookmark-forget', 'jj-bookmark-track', 'jj-bookmark-untrack'])
      ps.push(Ed.callWithEditorIO(ed.L.intern(c), []));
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
    if (movement === 'window') await openLog(dir);
    else from(path.join(dir, 'a.txt'));
    const original = E.sel, spare = movement === 'window' ? Ed.splitWindow(original, 'below') : null, mark = marked();
    const there = movement === 'frame' ? Ed.makeFrame(null, frameOptions) : null;
    const gate = pauseVcRun(args => args[0] === 'git' && args[1] === 'fetch');
    try {
      try {
        Ed.feedKey('<cmd:jj-git-fetch>');
        await question("Fetch from jj's configured remotes (available: origin)?");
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
    assert.match(E.prompt ?? '', /^(Fetch from jj's configured remotes |Push to origin, bookmark: ).*\? \(y or n\) $/, lastMessage());
    await ed.keys('n');
    assert.ok(ops(n, 'git', subcommand).every(args => args.includes('--dry-run')));
    assert.equal(remoteHas(remote, name), '');
  });
}

for (const change of ['buffer', 'version']) {
  test(`jj fetch rejects a device start from a different ${change}`, async () => {
    const name = `starting-key-${change}`, dir = path.join(root, name);
    jj(root, 'git', 'clone', remote, name);
    const b = from(path.join(dir, 'a.txt')), otherBuffer = from(path.join(dir, 'b.txt'));
    Ed.setWindowBuffer(b);
    const prepare = change === 'buffer' ? `(switch-to-buffer ${JSON.stringify(otherBuffer.name)})` : '(insert "edited")';
    ed.eval(`(define-command (test-jj-starting-key) (interactive) ${prepare} (jj-git-fetch))
      (set-command-cooperative! 'test-jj-starting-key)
      (global-set-key "<f16>" 'test-jj-starting-key)`);
    const mark = marked(), n = proc.calls.length;
    await ed.keys('<f16>');
    await until(() => E.prompt !== null || marked() > mark, 'jj fetch to ask or start');
    if (E.prompt === null) await done(mark);
    assert.equal(E.prompt, "Fetch from jj's configured remotes (available: origin)? (y or n) ", lastMessage());
    await ed.keys('n');
    assert.deepEqual(ops(n, 'git', 'fetch'), []);
  });
}
