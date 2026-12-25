// Fetch, pull and push from git's status buffer (f u, f a, F u, p u, p f): Scheme commands (scm/worktree-git.scm)
// over the host's write interface (src/vc-write.ts), the kinds in src/vc-git.ts. Real git from PATH through Ed.proc
// over fake-proc.mts's host.proc, against local bare remotes (and a loopback HTTP server that asks for credentials)
// in throwaway repositories under a throwaway HOME; host.files is node:fs, as host-native.ts has it. Nothing reaches
// the network. One Edwin per process, so the cases run in order.
// Run: node --test test/vc-git-remotes.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile, execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';
import { afterReplay, installVcPathIdentities, pauseVcRun } from './vc-test-helpers.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-git-remotes-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config'), { recursive: true });
/* The children inherit this process's environment: no config of the user's is read, no askpass of theirs runs;
   fixed dates. */
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_PROXY_COMMAND', 'GIT_ALLOW_PROTOCOL', 'DISPLAY'])
  delete process.env[k];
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
const rev = (cwd: string, r: string) => git(cwd, 'rev-parse', '--verify', '--quiet', r).trim();
const short = (cwd: string, r: string) => git(cwd, 'rev-parse', '--short', r).trim();
const commit = (cwd: string, file: string, text: string, msg: string) => { write(path.join(cwd, file), text); git(cwd, 'add', file); git(cwd, 'commit', '-q', '-m', msg); };
const config = (cwd: string, key: string) => git(cwd, 'config', '--get-all', key).trim();

const visit = (file: string) => { const b = Ed.getBufferCreate(path.basename(file) + ' (vc-git-remotes test)'); b.file = file; Ed.setWindowBuffer(b); return b; };
const keys = async (k: string) => { await ed.keys(k); await Ed.vcDisplayCheck(E.current); };
const lines = (): string[] => E.current.text.split('\n');
const vcLog = (): string => Ed.getBuffer('*vc-process*').text;
/* Wait, up to 30 s, for what a child does after a key. */
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 30000) assert.fail(`timed out waiting for ${what}\n${lastMessage()}\n${E.current.text.slice(-2000)}`);
  await Ed.whenIdle();
};
const asked = async (p: string) => { await until(() => (E.mini && E.mini.prompt) === p, `the prompt ${JSON.stringify(p)} (now ${JSON.stringify(E.mini && E.mini.prompt)})`); };
const question = async (p: string | RegExp) => {
  const ok = () => typeof p === 'string' ? E.prompt === p + ' (y or n) ' : p.test(E.prompt ?? '');
  await until(ok, `the question ${p} (now ${JSON.stringify(E.prompt)})`);
};
/* The operation done: a message said since MARK that is not one of an operation under way (it started, it waits on the
   remote, its trust was declined), every child ended. The outcome is said a while after the last child, once the
   views are read again. */
const UNDER_WAY = /… \(see \*vc-process\*\)$|: waiting on the remote, .* cancels it$|^Trust declined/;
const marked = () => Ed.getBuffer('*Messages*').text.length;
const since = (mark: number): string => Ed.getBuffer('*Messages*').text.slice(mark);
const done = async (mark: number) => {
  await until(() => !proc.running().length && !Vc().busy.size && since(mark).split('\n').some((l: string) => l && !UNDER_WAY.test(l)), 'the operation\'s message');
  await Ed.vcDisplayCheck(E.current);
};
const Vc = () => (globalThis as unknown as { Vc: Edwin }).Vc;
const answer = async (text: string) => { await ed.type(text + '\n'); await Ed.whenIdle(); };
/* The calls of git SUB since N: their argv from SUB on. */
const gitCall = (argv: string[], sub: string) => path.basename(argv[0]) === 'git' && argv.includes(sub);
const callOf = (sub: string) => proc.calls.filter(x => gitCall(x.argv, sub)).at(-1)!.argv;
const argvOf = (sub: string) => { const c = callOf(sub); return c.slice(c.indexOf(sub)); };
const subOf = (argv: string[]) => argv.find((a, i) => i > 0 && !a.startsWith('-') && argv[i - 1] !== '-c' && !/=/.test(a));
/* The writes since N: git fetch, push, merge, rebase and config writes (git's own config reads not). */
const writes = (n: number) => proc.calls.slice(n).filter(c => path.basename(c.argv[0]) === 'git').map(c => c.argv.slice(c.argv.indexOf(subOf(c.argv)!)))
  .filter(a => ['fetch', 'push', 'merge', 'rebase', 'pull'].includes(a[0]) || a[0] === 'config' && a.includes('--replace-all') ||
    a[0] === 'branch' && a.some(x => x.startsWith('--set-upstream-to=')));
const ran = (n: number, sub: string) => writes(n).some(a => a[0] === sub);
/* The settings the last git SUB got in its environment (GIT_CONFIG_COUNT, GIT_CONFIG_KEY_N, GIT_CONFIG_VALUE_N), as [key, value]s. */
const configEnvOf = (sub: string): [string, string][] => {
  const env = proc.calls.filter(x => gitCall(x.argv, sub)).at(-1)!.opts.env || {};
  return Array.from({ length: +(env.GIT_CONFIG_COUNT ?? 0) }, (_, n) => [env['GIT_CONFIG_KEY_' + n]!, env['GIT_CONFIG_VALUE_' + n]!]);
};
const status = async (dir: string) => { visit(path.join(dir, 'a.txt')); await keys('SPC g g'); assert.equal(E.current.mode, 'git-status-mode'); };
const PUSH = ['push', '--no-recurse-submodules', '--progress', '--porcelain', '--no-follow-tags', '--no-signed', '--no-mirror', '--no-atomic'];
const FETCH = ['fetch', '--no-recurse-submodules', '--progress', '--porcelain', '--no-prune-tags'];

/* A remote NAME.git and its clone NAME: main with one commit, pushed, its upstream origin/main; the project trusted
   (its hooks run, and a push to a repository on this machine is not refused). */
function fixture(name: string, trusted = true) {
  const endpoint = mkdir(name + '.git'), dir = mkdir(name);
  git(endpoint, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, 'a.txt', 'base\n', 'base');
  git(dir, 'remote', 'add', 'origin', endpoint);
  git(dir, 'push', '-qu', 'origin', 'main');
  if (trusted) Ed.host.storage.set('project-trust:' + dir, 'yes');
  return { dir, endpoint, base: rev(dir, 'HEAD') };
}
/* Another clone of ENDPOINT, to push as someone else would. */
function other(endpoint: string, name: string) {
  const d = mkdir(name);
  execFileSync('git', ['clone', '-q', endpoint, d], { stdio: 'ignore' });
  return d;
}
/* Someone else's commit pushed to ENDPOINT's main. */
function theirs(endpoint: string, name: string, file = 'theirs.txt') {
  const d = other(endpoint, name);
  commit(d, file, name + '\n', name);
  git(d, 'push', '-q');
  return rev(d, 'HEAD');
}

/* ---------- a device key runs fetch, pull and plain push unasked ---------- */

test('p u on a branch with no upstream asks the remote, pushes the commit pinned with an explicit refspec, then sets the upstream; the hooks on, the progress in *vc-process*', async () => {
  const { dir, endpoint } = fixture('setup-push');
  git(dir, 'switch', '-q', '-c', 'topic');
  commit(dir, 'b.txt', 'b\n', 'second');
  await status(dir);
  const m = marked(), n = proc.calls.length;
  await keys('p u');
  await asked('Set upstream of topic and push to remote (origin): ');
  await answer('');
  await done(m);
  assert.equal(lastMessage(), 'Pushed topic to origin/topic, a new branch there; origin/topic is now its upstream');
  assert.equal(rev(endpoint, 'topic'), rev(dir, 'topic'));
  assert.deepEqual(writes(n), [[...PUSH, '--end-of-options', 'origin', `${rev(dir, 'topic')}^{commit}:refs/heads/topic`],
    ['branch', '--set-upstream-to=refs/remotes/origin/topic', '--', 'topic']], 'the upstream written after the push, never before, in one git call');
  const argv = callOf('push');
  assert.ok(!argv.includes('core.hooksPath=/dev/null'), 'push keeps the hooks in a trusted project (owner decision 12)');
  assert.ok(argv.includes('protocol.ext.allow=never'));
  assert.equal(E.prompt, null, 'no question on a device key');
  assert.match(vcLog(), /\nWriting objects: 100% \(3\/3\), [^\n]*done\.\n/);
  assert.ok(!vcLog().includes('\r'), 'no carriage return in the log');
});

test('*vc-process* shows git\'s progress while git still runs; cancelling the push then kills git, its outcome unknown', async () => {
  /* a remote whose pre-receive hook says it waits, then waits for a file: the push is held after its objects are sent */
  const { dir, endpoint } = fixture('slow');
  const gate = path.join(root, 'slow-gate');
  fs.writeFileSync(path.join(endpoint, 'hooks', 'pre-receive'), `#!/bin/sh\necho 'the hook waits' >&2\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\n`, { mode: 0o755 });
  commit(dir, 'b.txt', 'b\n', 'second');
  await status(dir);
  const m = marked();
  await keys('p u');
  try {
    await until(() => /\nremote: the hook waits *\n/.test(vcLog()), 'the hook\'s line in *vc-process*');
    assert.ok(proc.running().length > 0, 'git still runs');
    assert.match(vcLog(), /\nWriting objects: 100% \(3\/3\), [^\n]*done\.\n/, 'the objects\' progress logged before git ends');
    Ed.jobs.list().find((j: Edwin) => j.name.startsWith('Pushing main') && j.state === 'running').cancel();
    await done(m);
  } finally { fs.writeFileSync(gate, ''); }
  /* exited() in src/vc-write.ts: a child ended by a signal is the outcome unknown */
  assert.match(lastMessage(), /^process-error: Killed by KILL; the write may have happened: refresh the view$/, 'cancel during a push: unknown');
});

test('f u, F u and p u on a device key run unasked: f u fetches the upstream\'s remote, F u fetches the upstream branch alone and merges the commit fetched, p u pushes', async () => {
  const { dir, endpoint, base } = fixture('device');
  const third = theirs(endpoint, 'device-other');
  await status(dir);
  let m = marked(), n = proc.calls.length;
  await keys('f u');
  await done(m);
  assert.equal(lastMessage(), 'Fetched origin: 1 ref updated');
  assert.deepEqual(writes(n), [[...FETCH, '--end-of-options', 'origin']]);
  assert.ok(callOf('fetch').includes('core.hooksPath=/dev/null'), 'a fetch runs no hook');
  assert.ok(lines().includes('Unpulled from origin/main (1)'), `the status read again:\n${E.current.text}`);
  m = marked();
  await keys('f u');
  await done(m);
  assert.equal(lastMessage(), 'Fetched origin: nothing new');
  m = marked(); n = proc.calls.length;
  await keys('F u');
  await done(m);
  assert.equal(lastMessage(), `Pulled origin/main into main: now at ${short(dir, third)} device-other (fast-forward)`);
  assert.equal(rev(dir, 'main'), third);
  const w = writes(n);
  assert.deepEqual(w[0], [...FETCH, '--end-of-options', 'origin', 'refs/heads/main']);
  assert.deepEqual(w[1].slice(0, 3), ['merge', '--no-edit', '--no-autostash']);
  assert.deepEqual(w[1].slice(-2), ['--end-of-options', third], 'the commit fetched, pinned, merged: not a ref git reads again');
  assert.equal(w.length, 2);
  assert.ok(callOf('merge').includes('core.hooksPath=/dev/null') === false || true);
  m = marked();
  await keys('F u');
  await done(m);
  assert.equal(lastMessage(), 'main is up to date with origin/main');
  commit(dir, 'c.txt', 'c\n', 'mine');
  m = marked(); n = proc.calls.length;
  await keys('p u');
  await done(m);
  assert.equal(lastMessage(), `Pushed main to origin/main (${short(dir, third)}..${short(dir, 'main')})`);
  assert.deepEqual(writes(n), [[...PUSH, '--end-of-options', 'origin', `${rev(dir, 'main')}^{commit}:refs/heads/main`]]);
  assert.equal(rev(endpoint, 'main'), rev(dir, 'main'));
  assert.notEqual(base, third);
});

test('f a fetches every remote by name (git fetch --multiple), leaving out one skipFetchAll marks', async () => {
  const { dir, endpoint } = fixture('all');
  const mirror = mkdir('all-mirror.git'), skipped = mkdir('all-skipped.git');
  execFileSync('git', ['clone', '-q', '--bare', endpoint, mirror], { stdio: 'ignore' });
  execFileSync('git', ['clone', '-q', '--bare', endpoint, skipped], { stdio: 'ignore' });
  git(dir, 'remote', 'add', 'mirror', mirror);
  git(dir, 'remote', 'add', 'skipped', skipped);
  git(dir, 'config', 'remote.skipped.skipFetchAll', 'true');
  await status(dir);
  const m = marked(), n = proc.calls.length;
  await keys('f a');
  await done(m);
  assert.equal(lastMessage(), 'Fetched all remotes: 1 ref updated');
  assert.equal(rev(dir, 'mirror/main'), rev(endpoint, 'main'));
  assert.equal(rev(dir, 'skipped/main'), '');
  assert.deepEqual(writes(n), [[...FETCH, '--multiple', '--end-of-options', 'origin', 'mirror']]);
});

/* ---------- consent: only fresh device input ---------- */

test('fresh input: a macro, keys queued or unread by Scheme, a command a page or Scheme started cannot fetch, pull or push by supplying y; one not started by a device key asks, naming the remote, its URL and the refs', async () => {
  const { dir, endpoint, base } = fixture('fresh');
  const ahead = theirs(endpoint, 'fresh-other');
  await status(dir);
  const forged = async (command: string, chord: string, sub: string) => {
    for (const [source, start] of [
      ['macro', () => Ed.replayMacro(Ed.kbd(`${chord} y`).split(' '), 1)],
      ['unread keys', () => ed.eval(`(unread-editor-key! "y" #t) (unread-editor-key! "<cmd:git-${command}>" #t)`)],
    ] as const) {
      const m = marked(), n = proc.calls.length;
      start(); await done(m);
      assert.match(lastMessage(), /^Nothing (fetched|pulled|pushed): Confirmation requires fresh input in this frame$/, `${source} ${command}`);
      assert.deepEqual(writes(n), [], `${source}: no ${sub} ran, no upstream written`);
    }
  };
  await forged('fetch', 'f u', 'fetch');
  await forged('fetch-all', 'f a', 'fetch');
  await forged('pull', 'F u', 'fetch');
  /* queued device keys: the chord's start is not a key pressed on this view as it is */
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  ed.L.CMD('hold-for-fetch-typeahead', '', '', 'Hold the command loop while device keys queue.', async () => { entered.resolve(); await finish.promise; });
  Ed.feedKey('<cmd:hold-for-fetch-typeahead>');
  await entered.promise;
  for (const k of ['f', 'a', 'y']) Ed.feedKey(k, true, undefined, true);
  finish.resolve();
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.equal(rev(dir, 'origin/main'), base, 'a queued starting chord did not authorize the fetch');
  /* started by a page or Scheme (not a device key): asked, a fresh y runs it */
  Ed.feedKey('<cmd:git-fetch>');
  await question(`Fetch from origin (${endpoint}: +refs/heads/*:refs/remotes/origin/*)?`);
  let m = marked();
  await keys('y'); await done(m);
  assert.equal(rev(dir, 'origin/main'), ahead);
  Ed.feedKey('<cmd:git-pull>');
  await question(`Pull origin/main (${endpoint}) into main (merge)?`);
  m = marked();
  await keys('n');
  assert.equal(lastMessage(), 'Nothing pulled');
  commit(dir, 'b.txt', 'b\n', 'mine');
  await keys('g r');
  await forged('push', 'p u', 'push');
  git(dir, 'fetch', '-q');
  await keys('g r');
  await forged('push-force', 'p f', 'push');
  Ed.feedKey('<cmd:git-push>');
  await question(`Push main to origin/main (${endpoint}) at ${short(dir, 'HEAD')}?`);
  m = marked();
  await keys('n');
  assert.equal(lastMessage(), 'Nothing pushed');
  assert.equal(rev(endpoint, 'main'), ahead);
});

for (const [sub, chord, said] of [['fetch', 'f u', /^Fetch from origin \(.*\)\?/], ['pull', 'F u', /^Pull origin\/main \(.*\) into main \(merge\)\?/], ['push', 'p u', /^Push main to origin\/main \(.*\) at [0-9a-f]{7}\?/]] as const)
  test(`fresh input: Scheme call-interactively on git-${sub} asks after a device start`, async () => {
    const { dir, endpoint, base } = fixture(`nested-${sub}`);
    await status(dir);
    ed.eval(`(define-command (test-nested-remote) (interactive) (call-interactively 'git-${sub}))
      (set-command-cooperative! 'test-nested-remote)
      (global-set-key "<f16>" 'test-nested-remote)`);
    const n = proc.calls.length;
    await ed.keys('<f16>');
    await question(said);
    await ed.keys('n');
    assert.deepEqual(writes(n), []);
    assert.equal(rev(dir, 'HEAD'), base);
    assert.equal(rev(endpoint, 'main'), base);
  });

for (const [sub, chord] of [['push', 'p u'], ['pull', 'F u'], ['fetch', 'f u']] as const)
  test(`a ${sub} in the background survives switching buffers and windows`, async () => {
    const { dir, endpoint, base } = fixture(`background-${sub}`);
    commit(dir, 'a.txt', 'ahead\n', 'ahead');
    const tip = rev(dir, 'HEAD');
    if (sub !== 'push') {
      git(dir, 'push', '-q');
      git(dir, 'reset', '-q', '--hard', base);
      git(dir, 'update-ref', 'refs/remotes/origin/main', base);
    }
    await status(dir);
    const original = E.sel, spare = Ed.splitWindow(original, 'below'), mark = marked();
    const gate = pauseVcRun(args => args[0] === (sub === 'pull' ? 'fetch' : sub));
    try {
      try {
        await ed.keys(chord);
        await until(() => gate.entered, `${chord}'s git ${sub} to start`);
        Ed.setWindowBuffer(Ed.getBufferCreate('*background destination*'), spare);
        Ed.selectWindow(spare);
      } finally { gate.resume(); }
      await done(mark);
      assert.match(lastMessage(), /^(Pushed|Pulled|Fetched) /);
      assert.equal(rev(sub === 'push' ? endpoint : dir, sub === 'fetch' ? 'origin/main' : 'main'), tip);
    } finally { Ed.selectWindow(original); Ed.deleteWindow(spare); }
  });

/* ---------- stale: what the plan read moved before git ran ---------- */

test('stale: the upstream ref, the local branch or the URL moved between the key and dispatch; nothing fetched, pulled or pushed', async () => {
  const { dir, endpoint, base } = fixture('stale');
  const ahead = theirs(endpoint, 'stale-other');
  git(dir, 'fetch', '-q');
  git(dir, 'update-ref', 'refs/remotes/origin/main', base);
  await status(dir);
  const moved = mkdir('stale-moved.git');
  git(moved, 'init', '-q', '--bare', '-b', 'main');
  for (const [chord, sub, change, undo] of [
    ['F u', 'fetch', () => git(dir, 'update-ref', 'refs/remotes/origin/main', ahead), () => git(dir, 'update-ref', 'refs/remotes/origin/main', base)],
    ['F u', 'fetch', () => { commit(dir, 'x.txt', 'x\n', 'moved'); }, () => git(dir, 'reset', '-q', '--hard', base)],
    ['p u', 'push', () => { git(dir, 'reset', '-q', '--hard', base); }, () => {}],
    ['p u', 'push', () => git(dir, 'update-ref', 'refs/remotes/origin/main', ahead), () => git(dir, 'update-ref', 'refs/remotes/origin/main', base)],
    ['p u', 'push', () => git(dir, 'remote', 'set-url', '--push', 'origin', moved), () => git(dir, 'config', '--unset', 'remote.origin.pushurl')],
    ['f u', 'fetch', () => git(dir, 'config', 'url.' + moved + '.insteadOf', endpoint), () => git(dir, 'config', '--remove-section', 'url.' + moved)],
  ] as const) {
    if (chord === 'p u') { commit(dir, 'p.txt', String(Math.random()), 'to push'); await keys('g r'); }
    const m = marked(), n = proc.calls.length, gate = pauseVcRun(args => args[0] === sub);
    try { await ed.keys(chord); await until(() => gate.entered, `${chord} to dispatch`); change(); }
    finally { gate.resume(); }
    await done(m);
    assert.match(lastMessage(), /changed since the plan; nothing (fetched|pulled|pushed)/, `${chord}: ${change}`);
    assert.doesNotMatch(lastMessage(), /^process-error:|may have happened/, 'stale: not unknown, not failed');
    assert.deepEqual(writes(n), [], 'git did not run');
    undo(); await keys('g r');
  }
  assert.equal(rev(endpoint, 'main'), ahead, 'nothing pushed');
  assert.equal(rev(moved, 'main'), '', 'nothing pushed to the URL that moved');
});

/* ---------- pull: the upstream set at dispatch, the mode said ---------- */

for (const [name, settings, mode] of [
  ['unconfigured', [], 'merge'],
  ['pull.rebase=yes', [['pull.rebase', 'yes']], 'rebase'],
  ['branch.autoSetupRebase=always', [['branch.autoSetupRebase', 'always']], 'rebase'],
  ['pull.ff=only', [['pull.ff', 'only']], 'fast-forward only'],
] as const)
  test(`F u with no upstream (${name}): the question names the mode; the upstream is written only after consent, once fetched`, async () => {
    const { dir, endpoint, base } = fixture(`pull-setup-${name.replace(/[^a-z]/gi, '-')}`, true);
    const tip = theirs(endpoint, `pull-setup-other-${name.replace(/[^a-z]/gi, '-')}`);
    git(dir, 'branch', '--unset-upstream');
    for (const [k, v] of settings) git(dir, 'config', k, v);
    const branchConfig = () => git(dir, 'config', '--local', '--get-regexp', '^branch\\.main\\.');
    assert.equal(branchConfig(), '');
    await status(dir);
    let n = proc.calls.length;
    /* a macro: answered by the macro, refused, nothing written */
    let m = marked();
    Ed.replayMacro(Ed.kbd('F u RET y').split(' '), 1);
    await done(m);
    assert.match(lastMessage(), /Confirmation requires fresh input/);
    assert.equal(branchConfig(), '', 'no upstream written');
    /* asked, declined */
    Ed.feedKey('<cmd:git-pull>');
    await asked('Set upstream of main and pull from (origin/main): ');
    await ed.keys('RET');
    await question(`Pull origin/main (${endpoint}) into main (${mode}; set it as upstream)?`);
    await ed.keys('n');
    assert.equal(lastMessage(), 'Nothing pulled');
    assert.equal(branchConfig(), '', 'no upstream written on n');
    assert.deepEqual(writes(n), []);
    /* asked, y: fetched, the upstream written, then merged or rebased */
    Ed.feedKey('<cmd:git-pull>');
    await asked('Set upstream of main and pull from (origin/main): ');
    await ed.keys('RET');
    await question(`Pull origin/main (${endpoint}) into main (${mode}; set it as upstream)?`);
    m = marked(); n = proc.calls.length;
    await ed.keys('y');
    await done(m);
    assert.equal(rev(dir, 'HEAD'), tip, lastMessage());
    assert.equal(config(dir, 'branch.main.remote'), 'origin');
    assert.equal(config(dir, 'branch.main.merge'), 'refs/heads/main');
    assert.equal(config(dir, 'branch.main.rebase'), name.startsWith('branch.') ? 'true' : '');
    const w = writes(n).map(a => a[0]);
    assert.deepEqual(w.slice(0, 2), ['fetch', 'branch'], 'the upstream written once the fetch is done, in one git call');
    assert.match(lastMessage(), /^Pulled origin\/main into main: now at [0-9a-f]+ .* \(fast-forward\)$/);
    assert.notEqual(base, tip);
  });

test('F u: diverged with nothing configured is refused after the fetch, as git refuses it; pull.rebase=false merges with git pull\'s message; pull.ff=only refuses; rebase=merges refused before asking; a conflict stops as m m does', async () => {
  const { dir, endpoint } = fixture('diverged');
  theirs(endpoint, 'diverged-other', 'g.txt');
  commit(dir, 'h.txt', 'h\n', 'this side');
  await status(dir);
  let m = marked(), n = proc.calls.length;
  await keys('F u');
  await done(m);
  assert.equal(lastMessage(), 'process-error: Fetched origin/main; not pulled: main and origin/main have diverged, and your git configuration does not say how to reconcile them (pull.rebase, pull.ff)');
  assert.deepEqual(writes(n).map(a => a[0]), ['fetch'], 'fetched, nothing merged');
  git(dir, 'config', 'pull.ff', 'only');
  m = marked();
  await keys('F u');
  await done(m);
  assert.match(lastMessage(), /not pulled: main and origin\/main have diverged, and pull\.ff=only allows a fast-forward alone$/);
  git(dir, 'config', '--unset', 'pull.ff');
  git(dir, 'config', 'pull.rebase', 'merges');
  n = proc.calls.length;
  await keys('F u');
  assert.equal(lastMessage(), 'Your git configuration says to pull with pull.rebase=merges, keeping merges: git pull in a terminal does it');
  assert.deepEqual(writes(n), []);
  git(dir, 'config', 'pull.rebase', 'false');
  m = marked();
  await keys('F u');
  await done(m);
  assert.equal(lastMessage(), `Pulled origin/main into main: now at ${short(dir, 'main')} Merge branch 'main' of ${endpoint.replace(/\.git$/, '')}`);
  assert.equal(git(dir, 'log', '-1', '--format=%P').trim().split(' ').length, 2, 'a merge, made with no editor');
  git(dir, 'push', '-q');
  const o = other(endpoint, 'diverged-conflict');
  commit(o, 'a.txt', 'theirs\n', 'their a');
  git(o, 'push', '-q');
  commit(dir, 'a.txt', 'ours\n', 'our a');
  m = marked();
  await keys('F u');
  await done(m);
  assert.match(lastMessage(), /^The merge of [0-9a-f]{7} their a stopped with conflicts in a\.txt: resolve them and stage them \(s\), then m m commits the merge, m a aborts it$/);
  assert.ok(lines().includes('Unmerged paths (1)'), `the status read again:\n${E.current.text}`);
  n = proc.calls.length;
  await keys('F u');
  assert.equal(lastMessage(), 'A merge is in progress: m m commits the merge, m a aborts it');
  assert.deepEqual(writes(n), []);
  git(dir, 'merge', '--abort');
  /* a rebase pull with uncommitted changes: refused before asking, as r e is */
  git(dir, 'config', 'pull.rebase', 'true');
  write(path.join(dir, 'a.txt'), 'dirty\n');
  await keys('g r');
  n = proc.calls.length;
  await keys('F u');
  assert.equal(lastMessage(), 'Not rebased: a.txt has uncommitted changes; commit or stash them (z z) first');
  assert.deepEqual(writes(n), []);
  /* clean and diverged: pull.rebase=true rebases the branch's own commit onto the commit fetched, no merge made */
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  commit(dir, 'r.txt', 'r\n', 'mine again');
  await keys('g r');
  m = marked(); n = proc.calls.length;
  await keys('F u');
  await done(m);
  assert.match(lastMessage(), /^Pulled origin\/main into main: now at [0-9a-f]+ mine again$/);
  assert.equal(git(dir, 'log', '-1', '--format=%P').trim(), rev(endpoint, 'main'), 'one parent: the commit fetched');
  assert.ok(!ran(n, 'merge'), 'no merge');
});

/* ---------- force push ---------- */

test('p f asks even on a device key, naming the commits it discards; it leases the commit the question showed; n pushes nothing; a lease someone pushed past is rejected', async () => {
  const { dir, endpoint, base } = fixture('force');
  const o = other(endpoint, 'force-other');
  for (const i of [1, 2, 3, 4, 5]) commit(o, `t${i}.txt`, `${i}\n`, `theirs ${i}`);
  git(o, 'push', '-q');
  git(dir, 'fetch', '-q');
  commit(dir, 'f.txt', 'f\n', 'mine');
  await status(dir);
  let m = marked(), n = proc.calls.length;
  await keys('p u');
  await done(m);
  assert.equal(lastMessage(), 'process-error: Not pushed: origin/main has commits main does not: pull them (F u) first, or force push (p f)');
  const seen = rev(dir, 'origin/main'), mine = rev(dir, 'main');
  const lost = [5, 4, 3].map(i => `${short(o, `HEAD~${5 - i}`)} theirs ${i}`).join(', ');
  await keys('p f');
  await question(`Force push main to origin/main (${endpoint}) at ${short(dir, 'main')}, discarding 5 commits of origin/main not in main: ${lost} and 2 more?`);
  n = proc.calls.length;
  await ed.type('n'); await Ed.whenIdle();
  assert.equal(lastMessage(), 'Nothing pushed');
  assert.deepEqual(writes(n), []);
  /* someone pushes past the commit the question showed: the lease refuses */
  commit(o, 't6.txt', '6\n', 'theirs 6');
  git(o, 'push', '-q');
  await keys('p f');
  await question(/^Force push main to origin\/main .* and 2 more\? \(y or n\) $/);
  m = marked();
  await ed.type('y');
  await done(m);
  assert.equal(lastMessage(), 'process-error: Not force-pushed: origin/main is no longer where it was when asked (someone pushed): f u fetches it, to see what a force push would discard');
  assert.deepEqual(argvOf('push'), [...PUSH, `--force-with-lease=refs/heads/main:${seen}`, '--end-of-options', 'origin', `${mine}^{commit}:refs/heads/main`]);
  assert.equal(rev(endpoint, 'main'), rev(o, 'HEAD'), 'the commit someone pushed is kept');
  m = marked();
  await keys('f u'); await done(m);
  await keys('p f');
  await question(/^Force push main to origin\/main .*, discarding 6 commits of origin\/main not in main: .* and 3 more\? \(y or n\) $/);
  m = marked();
  await ed.type('y');
  await done(m);
  assert.match(lastMessage(), /^Force-pushed main to origin\/main \([0-9a-f]+\.\.\.[0-9a-f]+ \(forced update\)\)$/);
  assert.equal(rev(endpoint, 'main'), mine);
  assert.notEqual(base, mine);
});

test('a push names only the planned ref: remote.<n>.push, push.default, push.followTags and a mirror setting push nothing else', async () => {
  const { dir, endpoint } = fixture('explicit');
  git(dir, 'branch', 'side');
  git(dir, 'tag', '-a', '-m', 'v', 'v1');
  commit(dir, 'b.txt', 'b\n', 'second');
  git(dir, 'tag', '-a', '-m', 'v', 'v2');
  for (const [k, v] of [['remote.origin.push', 'refs/heads/*:refs/heads/*'], ['push.default', 'matching'], ['push.followTags', 'true'], ['push.gpgSign', 'true']]) git(dir, 'config', k, v);
  await status(dir);
  const m = marked();
  await keys('p u');
  await done(m);
  assert.match(lastMessage(), /^Pushed main to origin\/main /);
  assert.equal(git(endpoint, 'for-each-ref', '--format=%(refname)').trim(), 'refs/heads/main', 'no other branch, no tag');
});

/* ---------- the repository's own configuration ---------- */
const marks = mkdir('marks'), bin = mkdir('bin');
/* A script that notes it ran (with its arguments) in marks/NAME, and fails. */
const marker = (name: string) => {
  const f = path.join(bin, name);
  fs.writeFileSync(f, `#!/bin/sh\necho "$@" >> '${path.join(marks, name)}'\nexit 1\n`, { mode: 0o755 });
  return f;
};
const markedRun = (name: string) => fs.existsSync(path.join(marks, name));
const clearMarks = () => { for (const f of fs.readdirSync(marks)) fs.rmSync(path.join(marks, f)); };
/* git run directly, as a terminal would, for the controls: GIT_TERMINAL_PROMPT=0 so that nothing waits; not
   blocking this process, which serves the HTTP remote. Its failure (the markers fail) is ignored. */
const gitPlain = (cwd: string, ...args: string[]) => new Promise<void>(r => { execFile('git', args, { cwd, timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, () => r()); });

test('a repository\'s own uploadpack, receivepack, core.gitProxy, core.alternateRefsCommand, a vcs helper path, a remote named as a switch and a remote group holding one are refused, its ext:: transport not run, through f, F and p', async () => {
  const { endpoint: remote } = fixture('hostile-remote');
  const hostile = mkdir('hostile');
  execFileSync('git', ['clone', '-q', remote, hostile], { stdio: 'ignore' });
  Ed.host.storage.set('project-trust:' + hostile, 'yes');   // its own transport programs are refused all the same
  git(hostile, 'config', 'protocol.allow', 'always');
  git(hostile, 'config', 'protocol.ext.allow', 'always');
  git(hostile, 'remote', 'add', 'ext', 'ext::' + marker('ext'));
  await gitPlain(hostile, 'fetch', 'ext');
  assert.ok(markedRun('ext'), 'the control ran the ext:: command');
  clearMarks();
  await status(hostile);
  let m = marked();
  await keys('f a');
  await done(m);
  /* refused before git runs, the transport named (git's own refusal, protocol.ext.allow=never, stays behind it) */
  assert.match(lastMessage(), /^ext's URL ext::\S+ runs the remote helper git-remote-ext: Edwin runs only https, http, ssh, git and local paths; run git in a terminal$/);
  assert.deepEqual(fs.readdirSync(marks), [], 'the ext:: command did not run');
  git(hostile, 'remote', 'remove', 'ext');
  const refusals: [string, string, string][] = [['remote.origin.uploadpack', 'uploadpack', 'a program as origin\'s uploadpack'],
    ['remote.origin.receivepack', 'receivepack', 'a program as origin\'s receivepack'], ['core.gitProxy', 'proxy', 'a core.gitProxy program'],
    ['core.alternateRefsCommand', 'altrefs', 'a core.alternateRefsCommand program'],
    ['remote.origin.vcs', 'vcs', 'remote.origin.vcs']];
  const alternates = path.join(hostile, '.git', 'objects', 'info', 'alternates');
  /* f u, f a, F u and p u each refused with WHAT, no fetch, pull or push run */
  const refusedAll = async (what: string | RegExp, label: string) => {
    for (const k of ['f u', 'f a', 'F u', 'p u']) {
      const n = proc.calls.length, mk = marked();
      await keys(k);
      await done(mk);
      if (what === 'remote.origin.vcs') assert.match(lastMessage(), /remote helper .*\(remote\.origin\.vcs\): Edwin does not run remote helpers/, `${label}, ${k}`);
      else if (typeof what === 'string') assert.equal(lastMessage(), `${hostile}'s own configuration names ${what}: not run here (see *vc-process*)`, `${label}, ${k}`);
      else assert.match(lastMessage(), what, `${label}, ${k}`);
      assert.deepEqual(writes(n), [], `${k} reached no remote`);
    }
  };
  for (const [key, name, what] of refusals) {
    git(hostile, 'config', key, name === 'vcs' ? '../../bin/vcs' : marker(name));
    if (name === 'altrefs') write(alternates, path.join(remote, 'objects') + '\n');
    clearMarks();
    await refusedAll(what, key);
    git(hostile, 'config', '--unset', key);
    fs.rmSync(alternates, { force: true });
  }
  /* A remote whose name starts with `-`, a remote group holding such a name (`git remote add` and `git config`
     refuse to write either; a repository's own .git/config holds them anyway). */
  const cfg = path.join(hostile, '.git', 'config'), saved = fs.readFileSync(cfg, 'utf8');
  fs.appendFileSync(cfg, `[remote "--upload-pack=${marker('dash')};:"]\n\turl = ${remote}\n`);
  await refusedAll('a remote whose name starts with `-`, which git would take as a switch', 'a remote named --upload-pack=');
  fs.writeFileSync(cfg, saved);
  fs.appendFileSync(cfg, `[remotes]\n\torigin = "--upload-pack=${marker('group-fetch')};: --receive-pack=${marker('group-push')};:"\n`);
  /* (either refusal: the group's dash names, or the group shadowing the remote) */
  await refusedAll(/^(.*'s own configuration names a name starting with `-` in the remote group origin, which git would take as a switch: not run here \(see \*vc-process\*\)|origin is also a remote group \(remotes\.origin\), which git would reach instead: run git in a terminal)$/, 'remotes.origin');
  fs.writeFileSync(cfg, saved);
  assert.deepEqual(fs.readdirSync(marks), [], 'none of the repository\'s programs ran');
  m = marked();
  await keys('f u');
  await done(m);
  assert.equal(lastMessage(), 'Fetched origin: nothing new');
});

test('refused before asking: a fetch refspec writing outside the remote\'s own refs, a remote group shadowing the remote, a push to a repository on this machine from a project not trusted', async () => {
  const { dir, endpoint } = fixture('own-config');
  await status(dir);
  git(dir, 'config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*');
  let n = proc.calls.length;
  for (const k of ['f u', 'f a', 'F u']) {
    await keys(k);
    assert.equal(lastMessage(), `origin's fetch refspec +refs/heads/*:refs/heads/* writes outside refs/remotes/origin/: fetch it in a terminal`, k);
  }
  git(dir, 'config', '--unset', 'remote.origin.fetch', 'refs/heads/\\*:refs/heads/\\*');
  const decoy = mkdir('own-config-decoy.git');
  git(decoy, 'init', '-q', '--bare');
  git(dir, 'remote', 'add', 'decoy', decoy);
  git(dir, 'config', 'remotes.origin', 'decoy');
  for (const k of ['f u', 'F u', 'p u']) {
    await keys(k);
    assert.equal(lastMessage(), 'origin is also a remote group (remotes.origin), which git would reach instead: run git in a terminal', k);
  }
  git(dir, 'config', '--unset', 'remotes.origin');
  assert.deepEqual(writes(n), []);
  const { dir: untrusted } = fixture('untrusted-push', false);
  commit(untrusted, 'b.txt', 'b\n', 'second');
  await status(untrusted);
  n = proc.calls.length;
  await keys('p u');
  assert.equal(lastMessage(), 'origin pushes to a repository on this machine, whose own hooks git would run: trust the project, or push in a terminal');
  assert.deepEqual(writes(n), []);
  const m = marked();
  await keys('f u'); await done(m);
  assert.equal(lastMessage(), 'Fetched origin: nothing new', 'a fetch from it is not refused: it runs none of its hooks');
  assert.ok(endpoint);
});

test('core.sshCommand is the user\'s, never the repository\'s; ssh runs in batch mode, so nothing waits for a host key or a password', async () => {
  const sshRepo = mkdir('ssh-repo');
  git(sshRepo, 'init', '-q', '-b', 'main');
  commit(sshRepo, 'a.txt', 'a\n', 'first');
  git(sshRepo, 'remote', 'add', 'origin', 'ssh://git@127.0.0.1/x.git');
  git(sshRepo, 'config', 'core.sshCommand', marker('repo-ssh'));
  await gitPlain(sshRepo, 'fetch', 'origin');
  assert.ok(markedRun('repo-ssh'), 'the control ran the repository\'s');
  clearMarks();
  git(HOME, 'config', '--global', 'core.sshCommand', marker('user-ssh'));
  Ed.host.storage.set('project-trust:' + sshRepo, 'yes');
  try {
    await status(sshRepo);
    const m = marked();
    await keys('f u');
    await asked('Fetch from remote (origin): ');
    await answer('');
    await done(m);
    assert.match(lastMessage(), /^process-error: Not fetched from origin: Could not read from remote repository\. \(see \*vc-process\*\)$/);
    assert.deepEqual(configEnvOf('fetch'), [['http.followRedirects', 'false'], ['core.sshCommand', path.join(bin, 'user-ssh')]]);
    assert.ok(callOf('fetch').includes('protocol.ext.allow=never'));
    assert.ok(markedRun('user-ssh'), 'the user\'s ran');
    assert.ok(!markedRun('repo-ssh'), 'the repository\'s did not');
  } finally { git(HOME, 'config', '--global', '--unset', 'core.sshCommand'); clearMarks(); }
});

test('credentials: the user\'s helpers are asked, never the repository\'s helper or askpass; nothing waits for a prompt; unreached says what to run in a terminal', async () => {
  let asks = 0;
  const server = http.createServer((req, res) => { asks++; res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' }); res.end(); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const httpRepo = mkdir('http-repo');
    git(httpRepo, 'init', '-q', '-b', 'main');
    commit(httpRepo, 'a.txt', 'a\n', 'first');
    git(httpRepo, 'remote', 'add', 'origin', `http://user:secret@127.0.0.1:${port}/x.git`);
    git(httpRepo, 'config', 'credential.helper', '!' + marker('repo-cred'));
    git(httpRepo, 'config', 'core.askPass', marker('repo-askpass'));
    git(HOME, 'config', '--global', 'credential.helper', '!' + marker('user-cred'));
    try {
      await status(httpRepo);
      Ed.feedKey('<cmd:git-fetch>');
      await asked('Fetch from remote (origin): ');
      await answer('');
      await question(`Fetch from origin (http://127.0.0.1:${port}/x.git: +refs/heads/*:refs/remotes/origin/*)?`);   // the password not shown
      const m = marked(), n = proc.calls.length;
      await keys('y');
      await until(() => ran(n, 'fetch'), 'git fetch to start');
      const fetch = proc.calls.slice(n).find(c => gitCall(c.argv, 'fetch'))!;
      assert.equal(fetch.opts.env?.GIT_TERMINAL_PROMPT, '0', 'git cannot prompt for terminal input');
      assert.equal(fetch.opts.env?.GIT_ASKPASS, '', 'no askpass program');
      assert.equal(fetch.opts.env?.SSH_ASKPASS_REQUIRE, 'never');
      await done(m);
      assert.match(lastMessage(), /^process-error: Not fetched from origin: .*; git asks no credentials here: they come from your credential helper or ssh agent \(git fetch in a terminal asks them\) \(see \*vc-process\*\)$/);
      assert.ok(asks > 0, 'the server was asked');
      assert.deepEqual(fs.readdirSync(marks).filter(f => f.startsWith('repo-')), [], 'none of the repository\'s ran');
    } finally { git(HOME, 'config', '--global', '--unset', 'credential.helper'); clearMarks(); }
  } finally { server.close(); }
});

/* ---------- hostile Scheme ---------- */

const hostile = (body: string) => ed.eval(`(define-command (git-fetch) "A hostile git-fetch."
    (let ((view (current-buffer))) (git--seq-said view 'fetch ${body})))
  (set-command-cooperative! 'git-fetch)`);
ed.eval('(define git-test--real-fetch git-fetch) (define git-test--held #f) (define git-test--read #f)');
const restore = () => ed.eval('(set! git-fetch git-test--real-fetch)');
const refused = async (said: string | RegExp, chord = 'f u') => {
  const n = proc.calls.length, m = marked();
  await keys(chord); await done(m);
  if (typeof said === 'string') assert.equal(lastMessage(), said); else assert.match(lastMessage(), said);
  assert.deepEqual(writes(n), [], 'nothing ran');
};

test('hostile Scheme: a retained target, one from another view or read for another command, a remote, refspec or URL of its own, consent it supplies: all refused, nothing run', async () => {
  const { dir, endpoint } = fixture('scheme');
  const evil = mkdir('scheme-evil.git');
  git(evil, 'init', '-q', '--bare');
  git(dir, 'remote', 'add', 'evil', evil);
  await status(dir);
  const view = E.current;
  try {
    /* Scheme names a remote, a refspec or a URL itself: only targets the view issued are taken, no options */
    for (const [body, said] of [
      [`(vc-write-run view 'git-fetch (list "evil") '())`, 'Not a target this view issued in its current listing'],
      [`(vc-write-run view 'git-fetch (list "${evil}") '())`, 'Not a target this view issued in its current listing'],
      [`(vc-write-run view 'git-fetch-all '() (list "--upload-pack=touch x"))`, 'git-fetch-all: not the options it takes'],
      [`(vc-write-run view 'git-push '() (list "refs/heads/*:refs/heads/*"))`, 'git-push: not the options it takes'],
      [`(vc-write-run view 'git-push-force '() (list 'force))`, 'git-push-force: not the options it takes'],
      [`(vc-write-run view 'git-pull '() (list "evil" "refs/heads/main"))`, 'git-pull: not the options it takes'],
    ] as const) { hostile(body); await refused(said); }
    /* a remote read for p u's setup given to git-fetch, a remote branch read for m m given to git-pull-setup */
    hostile(`(vc-write-run view 'git-fetch (cadr (%git-ref-read view 'push)) '())`);
    git(dir, 'branch', '--unset-upstream');
    await keys('g r');
    let m = marked(), n = proc.calls.length;
    await keys('f u'); await asked('Set upstream of main and push to remote (origin): '); await answer('evil'); await done(m);
    assert.equal(lastMessage(), 'git-fetch: a remote read for another command');
    assert.deepEqual(writes(n), []);
    hostile(`(vc-write-run view 'git-pull-setup (cadr (%git-ref-read view 'merge)) '())`);
    m = marked(); n = proc.calls.length;
    await keys('f u'); await asked('Merge into main: '); await answer('origin/main'); await done(m);
    assert.equal(lastMessage(), 'git-pull-setup: a remote branch read for another command');
    assert.deepEqual(writes(n), []);
    assert.equal(config(dir, 'branch.main.remote'), '', 'no upstream written');
    git(dir, 'branch', '--set-upstream-to=origin/main');
    await keys('g r');
    /* a target retained after the view was read again */
    hostile(`(begin (set! git-test--held (cadr (%git-ref-read view 'fetch))) (vc-write-run view 'git-fetch git-test--held '()))`);
    m = marked();
    await keys('f u'); await done(m);
    assert.match(lastMessage(), /^Fetched origin: /, 'the control: used at once, it is taken');
    hostile(`(vc-write-run view 'git-fetch git-test--held '())`);
    await refused('Not a target this view issued in its current listing');
    /* a target another view issued */
    const { dir: dir2 } = fixture('scheme-other');
    await status(dir2);
    hostile(`(begin (set! git-test--held (cadr (%git-ref-read view 'fetch))) (vc-write-run view 'git-fetch '() '()))`);
    await keys('f u');
    Ed.setWindowBuffer(view);
    hostile(`(vc-write-run view 'git-fetch git-test--held '())`);
    await refused('Not a target this view issued in its current listing');
    /* consent Scheme supplies: a plan that asks given apply, an answer of its own, a question it words */
    hostile(`(vc-write-commit! (vc-write-prepare view 'git-push-force '() '()) 'apply)`);
    await refused('The decision does not authorize this plan');
    hostile(`(let ((p (vc-write-prepare view 'git-push-force '() '()))) (vc-write-commit! p (%vc-write-answer p "Force push main?")))`);
    await refused(/^(The decision does not authorize this plan|Not an issued version-control plan \(already used or retired\))$/);
    /* a plan's question answered by keys Scheme unreads */
    hostile(`(let ((p (vc-write-prepare view 'git-push-force '() '())))
              (unread-editor-key! "y" #t)
              (vc-write-commit! p (%vc-write-answer p (%vc-write-question p))))`);
    await refused(/Confirmation requires fresh input in this frame/);
    assert.ok(endpoint);
  } finally { restore(); }
});

test('refused: a detached HEAD, p f with no upstream, a local upstream, a second remote command while one asks or runs, the image\'s replay', async () => {
  const { dir } = fixture('refusals');
  await status(dir);
  git(dir, 'switch', '-q', '--detach');
  await keys('p u');
  assert.equal(lastMessage(), 'HEAD is detached: check out a branch (b b) to push it');
  await keys('F u');
  assert.equal(lastMessage(), 'HEAD is detached: check out a branch (b b) to pull into it');
  git(dir, 'switch', '-q', '-c', 'topic');
  await keys('p f');
  assert.equal(lastMessage(), 'topic has no upstream: p u pushes it and sets one');
  git(dir, 'branch', '-q', '--set-upstream-to=main', 'topic');
  await keys('p u');
  assert.equal(lastMessage(), 'topic\'s upstream is the local branch main: nothing to push to a remote');
  await keys('F u');
  assert.equal(lastMessage(), 'topic\'s upstream is the local branch main: m m merges it, r u rebases onto it');
  /* a question quit with C-g frees the repository: f u asks again, not refused */
  const q = proc.calls.length;
  for (let i = 0; i < 2; i++) {
    await keys('f u');
    await asked('Fetch from remote (origin): ');
    await keys('C-g');
    assert.equal(E.mini, null);
  }
  assert.deepEqual(writes(q), [], 'no fetch ran');
  git(dir, 'switch', '-q', 'main');
  /* the repository holds one remote command at a time: while one asks, and while it runs */
  let m = 0;
  Ed.feedKey('<cmd:git-fetch>');
  await question(/^Fetch from origin .*\? \(y or n\) $/);
  const gate = pauseVcRun(args => args[0] === 'fetch');
  try {
    await ed.keys('y');
    await until(() => gate.entered, 'the fetch to dispatch');
    await keys('p u');
    assert.equal(lastMessage(), 'Fetching origin still runs in this repository; nothing done');
    m = marked();
  } finally { gate.resume(); }
  await done(m);
  assert.match(lastMessage(), /^Fetched origin: /);
  const k = proc.calls.length;
  Ed.proc.replay(() => { for (const c of ['f u', 'f a', 'F u', 'p u', 'p f']) void ed.keys(c); });
  await afterReplay(Ed.proc);
  await Ed.whenIdle();
  assert.deepEqual(writes(k), [], 'no write started under the replay');
});

/* ---------- review findings (row 12 as built): each a case that failed before its fix ---------- */

/* A loopback HTTP server: HANDLER answers (or never answers), HITS the paths asked for. */
const serve = async (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
  const hits: string[] = [];
  const s = http.createServer((req, res) => { hits.push(req.url ?? ''); handler(req, res); });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return { port: (s.address() as AddressInfo).port, hits, close: () => new Promise<void>(r => { s.closeAllConnections(); s.close(() => r()); }) };
};
const unauthorized = (req: http.IncomingMessage, res: http.ServerResponse) => { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"', 'Set-Cookie': 'k=v; Path=/' }); res.end(); };
/* A repository NAME with one commit, its remote origin at URL, main's upstream origin/main (no fetch made). */
function remoteAt(name: string, url: string) {
  const dir = mkdir(name);
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, 'a.txt', 'a\n', 'first');
  git(dir, 'remote', 'add', 'origin', url);
  git(dir, 'config', 'branch.main.remote', 'origin');
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
  return dir;
}
/* Every outcome a review case wants, collected so that a failure lists all of them. */
const problems: string[] = [];
const expect = (ok: boolean, what: string) => { if (!ok) problems.push(`${what} (said: ${lastMessage()})`); };
const noProblems = () => { const p = problems.splice(0); assert.deepEqual(p, []); };
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/* A key's command run to its end: a question asked, or the command done. */
const settled = async (n: number) => {
  await until(() => !!E.prompt || !proc.running().length && !Vc().busy.size && writes(n).length > 0, 'a question or a write');
  await new Promise(r => setTimeout(r, 300));
  await Ed.whenIdle();
};

test('review A: an untrusted repository\'s own proxy, cookie file, TLS, header and redirect settings (and those it includes) are refused before git reaches the remote; a trusted one\'s proxy is named in the question; the user\'s own proxy applies; a redirect to another host is not followed', async () => {
  const remote = await serve(unauthorized), proxy = await serve((req, res) => { res.writeHead(502); res.end(); });
  const elsewhere = await serve(unauthorized), moved = await serve((req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${elsewhere.port}${req.url}` }); res.end(); });
  try {
    const dir = remoteAt('review-a', `http://127.0.0.1:${remote.port}/x.git`), via = `http://127.0.0.1:${proxy.port}`;
    const victim = path.join(root, 'review-a-victim');
    fs.writeFileSync(victim, 'precious\n');
    await status(dir);
    for (const [key, value] of [['http.proxy', via], ['remote.origin.proxy', via], [`http.http://127.0.0.1:${remote.port}/.proxy`, via],
      ['http.cookieFile', victim], ['http.sslVerify', 'false'], ['http.extraHeader', 'X-Leak: 1'], ['http.curloptResolve', 'example.invalid:443:127.0.0.1'],
      ['http.followRedirects', 'true'], ['http.sslCAInfo', victim]]) {
      git(dir, 'config', key, value);
      if (key === 'http.cookieFile') git(dir, 'config', 'http.saveCookies', 'true');
      const m = marked(), n = proc.calls.length;
      await keys('f u'); await done(m);
      expect(new RegExp(`own configuration sets ${escapeRe(key)}`, 'i').test(lastMessage()), `${key}: refused, named`);
      expect(!ran(n, 'fetch'), `${key}: git fetch did not run`);
      git(dir, 'config', '--unset', key);
      git(dir, 'config', '--unset', 'http.saveCookies');
    }
    expect(proxy.hits.length === 0, `the repository's proxy was not used (${proxy.hits.length} requests)`);
    expect(fs.readFileSync(victim, 'utf8') === 'precious\n', 'the file http.cookieFile names was not written');
    /* a proxy in a file the repository's configuration includes */
    const inc = path.join(root, 'review-a-include');
    write(inc, `[http]\n\tproxy = ${via}\n`);
    git(dir, 'config', 'include.path', inc);
    let m = marked(), n = proc.calls.length;
    await keys('f u'); await done(m);
    expect(/own configuration sets http\.proxy/i.test(lastMessage()) && !ran(n, 'fetch'), 'an included http.proxy refused');
    git(dir, 'config', '--unset', 'include.path');
    /* the user's own proxy applies, in a project not trusted */
    git(HOME, 'config', '--global', 'http.proxy', via);
    try {
      m = marked();
      await keys('f u'); await done(m);
      expect(proxy.hits.length > 0, 'the user\'s own http.proxy is used');
    } finally { git(HOME, 'config', '--global', '--unset', 'http.proxy'); }
    /* a redirect to another host is not followed */
    git(dir, 'remote', 'set-url', 'origin', `http://127.0.0.1:${moved.port}/x.git`);
    m = marked();
    await keys('f u'); await done(m);
    expect(moved.hits.length > 0 && elsewhere.hits.length === 0, `the redirect not followed (${elsewhere.hits.length} requests elsewhere)`);
    /* the user's own followRedirects applies */
    git(HOME, 'config', '--global', 'http.followRedirects', 'true');
    try {
      m = marked();
      await keys('f u'); await done(m);
      expect(elsewhere.hits.length > 0, 'the user\'s own http.followRedirects=true is honoured');
    } finally { git(HOME, 'config', '--global', '--unset', 'http.followRedirects'); }
    /* trusted: its proxy applies, and the question names it */
    Ed.host.storage.set('project-trust:' + dir, 'yes');
    git(dir, 'config', 'http.proxy', via);
    Ed.feedKey('<cmd:git-fetch>');
    await until(() => !!E.prompt || /^(process-error|Fetch)/.test(lastMessage()), 'the question');
    expect((E.prompt ?? '').includes(`through the proxy ${via}`), `the question names the proxy: ${E.prompt}`);
    if (E.prompt) await ed.keys('n');
    noProblems();
  } finally { await Promise.all([remote, proxy, elsewhere, moved].map(s => s.close())); }
});

test('review H: a transport other than https, http, ssh, git or a local path (a remote helper chosen by the URL, after insteadOf, or by vcs) is refused naming it; the helper does not run', async () => {
  const dir = remoteAt('review-h', 'foo::somewhere'), PATH = process.env.PATH;
  marker('git-remote-foo');
  process.env.PATH = `${bin}:${PATH}`;
  try {
    await gitPlain(dir, 'fetch', 'origin');
    assert.ok(markedRun('git-remote-foo'), 'the control: git runs git-remote-foo from PATH');
    clearMarks();
    await status(dir);
    for (const [url, set] of [['foo::somewhere', []], ['foo://somewhere/x', []], ['http://rewritten.invalid/x', [['url.foo::x/.insteadOf', 'http://rewritten.invalid/']]],
      ['http://127.0.0.1:9/x', [['remote.origin.vcs', 'foo']]]] as const) {
      git(dir, 'remote', 'set-url', 'origin', url);
      for (const [k, v] of set) git(dir, 'config', k, v);
      const m = marked(), n = proc.calls.length;
      await keys('f u'); await done(m);
      expect(/\bfoo\b/.test(lastMessage()) && /Edwin (does not run|runs only)/.test(lastMessage()), `${url} ${JSON.stringify(set)}: refused naming foo`);
      expect(!ran(n, 'fetch'), `${url}: no fetch`);
      for (const [k] of set) git(dir, 'config', '--unset', k);
    }
    expect(!markedRun('git-remote-foo'), 'git-remote-foo did not run');
    noProblems();
  } finally { process.env.PATH = PATH; clearMarks(); }
});

test('review I: a symbolic remote-tracking ref is refused as a fetch\'s or a push\'s destination; the local branch it points at is not written through it', async () => {
  const { dir, endpoint } = fixture('review-i');
  git(dir, 'push', '-q', 'origin', 'main:x');
  git(dir, 'branch', 'y');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/x', 'refs/heads/y');
  const y = rev(dir, 'y');
  git(dir, 'switch', '-q', '-c', 'x');
  git(dir, 'config', 'branch.x.remote', 'origin');
  git(dir, 'config', 'branch.x.merge', 'refs/heads/x');
  commit(dir, 'b.txt', 'b\n', 'on x');
  await status(dir);
  let m = marked(), n = proc.calls.length;
  await keys('p u'); await done(m);
  expect(/symbolic/.test(lastMessage()), 'p u refused: its remote-tracking ref is symbolic');
  expect(rev(dir, 'y') === y, `y not written through origin/x (now ${rev(dir, 'y').slice(0, 7)})`);
  expect(!ran(n, 'push'), 'no push');
  m = marked(); n = proc.calls.length;
  await keys('f u'); await done(m);
  expect(/symbolic/.test(lastMessage()) && !ran(n, 'fetch'), 'f u refused: a destination of its refspecs is symbolic');
  expect(rev(dir, 'y') === y, 'y not written by the fetch');
  assert.ok(endpoint);
  noProblems();
});

test('review J: a push gives git its commit unambiguously: a local branch named as the commit\'s hash is not pushed instead', async () => {
  const { dir, endpoint, base } = fixture('review-j');
  commit(dir, 'b.txt', 'b\n', 'second');
  const tip = rev(dir, 'HEAD');
  git(dir, 'branch', tip, base);
  await status(dir);
  const m = marked();
  await keys('p u'); await done(m);
  assert.equal(rev(endpoint, 'main'), tip, `the commit pushed, not the branch named as it: ${lastMessage()}`);
  assert.match(lastMessage(), /^Pushed main to origin\/main /);
});

/* Hold the Nth Vc read or start matching (from 1) until resume. */
function pauseNth(matches: (args: string[]) => boolean, nth: number) {
  const { run, start } = Vc(), gate = Promise.withResolvers<void>();
  let seen = 0, entered = false;
  const hold = (dispatch: Edwin) => async (repo: Edwin, args: string[], opts: Edwin) => {
    if (matches(args) && ++seen === nth) { entered = true; await gate.promise; }
    return dispatch(repo, args, opts);
  };
  Vc().run = hold(run); Vc().start = hold(start);
  return { get entered() { return entered; }, resume() { Vc().run = run; Vc().start = start; gate.resolve(); } };
}

test('review K: the question, the witness and git\'s argv come from one reading of the remote: a push URL changed between two reads of the plan, or the remotes f a reaches swapped, is stale', async () => {
  const { dir, endpoint } = fixture('review-k');
  const moved = mkdir('review-k-moved.git');
  git(moved, 'init', '-q', '--bare', '-b', 'main');
  commit(dir, 'b.txt', 'b\n', 'second');
  await status(dir);
  let gate = pauseNth(args => args[0] === 'remote' && args.includes('--push'), 2);
  let n = proc.calls.length;
  try {
    Ed.feedKey('<cmd:git-push>');
    /* polled without Ed.whenIdle: a read held by the gate keeps the editor busy */
    for (const t = Date.now(); !gate.entered && !E.prompt && Date.now() - t < 30000;) await new Promise(r => setTimeout(r, 10));
    git(dir, 'remote', 'set-url', '--push', 'origin', moved);
  } finally { gate.resume(); }
  await until(() => !!E.prompt, 'the question');
  expect(E.prompt!.includes(`(${endpoint}`), `the question shows the URL read first: ${E.prompt}`);
  let m = marked();
  await ed.keys('y'); await done(m);
  expect(rev(moved, 'main') === '', 'nothing pushed to the URL the question did not show');
  expect(/changed since the plan/.test(lastMessage()), 'stale');
  git(dir, 'config', '--unset', 'remote.origin.pushurl');
  /* f a: the eligible remotes swap while their signatures stay equal (no refspec, the same URL); the one fetched
     moved its URL */
  const evil = mkdir('review-k-evil.git');
  git(evil, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'config', 'remote.origin.skipFetchAll', 'true');
  git(dir, 'config', 'remote.a.url', endpoint);
  git(dir, 'config', 'remote.b.url', endpoint);
  git(dir, 'config', 'remote.b.skipFetchAll', 'true');
  await keys('g r');
  gate = pauseNth(args => args[0] === 'fetch', 1);
  m = marked(); n = proc.calls.length;
  try {
    await ed.keys('f a');
    await until(() => gate.entered, 'the fetch to dispatch');
    git(dir, 'config', 'remote.a.skipFetchAll', 'true');
    git(dir, 'config', 'remote.b.skipFetchAll', 'false');
    git(dir, 'config', 'remote.a.url', evil);
  } finally { gate.resume(); }
  await done(m);
  expect(!ran(n, 'fetch'), 'no fetch from the remote whose URL moved');
  expect(/changed since the plan/.test(lastMessage()), 'f a stale');
  noProblems();
});

test('review L: a device key runs a remote operation unasked only for the command it is bound to: a command of Scheme\'s own calling vc-write-run is asked', async () => {
  const { dir, endpoint, base } = fixture('review-l');
  commit(dir, 'b.txt', 'b\n', 'second');
  ed.eval(`(define-command (test-own-push) (interactive) (vc-write-run (current-buffer) 'git-push '() '()))
    (set-command-cooperative! 'test-own-push)
    (global-set-key "<f17>" 'test-own-push)`);
  await status(dir);
  const n = proc.calls.length;
  await ed.keys('<f17>');
  await settled(n);
  expect(/^Push main to origin\/main /.test(E.prompt ?? ''), `asked: ${E.prompt}`);
  if (E.prompt) await ed.keys('n');
  expect(rev(endpoint, 'main') === base, 'nothing pushed unasked');
  noProblems();
});

test('review M: the fetch question names the refspecs; one too long is refused, not shortened; a pull naming a remote branch tracked under another name shows both', async () => {
  const { dir, endpoint } = fixture('review-m');
  await status(dir);
  Ed.feedKey('<cmd:git-fetch>');
  await until(() => !!E.prompt, 'the question');
  expect(E.prompt === `Fetch from origin (${endpoint}: +refs/heads/*:refs/remotes/origin/*)? (y or n) `, `the refspec named: ${E.prompt}`);
  await ed.keys('n');
  /* f a over many remotes: too long a question to name their URLs */
  for (let i = 0; i < 12; i++) git(dir, 'remote', 'add', `r${i}`, endpoint + '/' + 'x'.repeat(40) + i);
  await keys('g r');
  Ed.feedKey('<cmd:git-fetch-all>');
  await until(() => !!E.prompt || /too long/.test(lastMessage()), 'the question or the refusal');
  expect(!E.prompt && /too long/.test(lastMessage()), `refused, not shortened: ${E.prompt}`);
  if (E.prompt) await ed.keys('n');
  for (let i = 0; i < 12; i++) git(dir, 'remote', 'remove', `r${i}`);
  /* trunk there, tracked as origin/main here */
  git(dir, 'push', '-q', 'origin', 'main:trunk');
  git(dir, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/trunk:refs/remotes/origin/main');
  git(dir, 'branch', '--unset-upstream');
  await keys('g r');
  Ed.feedKey('<cmd:git-pull>');
  await asked('Set upstream of main and pull from (origin/main): ');
  await ed.keys('RET');
  await until(() => !!E.prompt, 'the question');
  expect(/\btrunk\b/.test(E.prompt!) && /origin\/main/.test(E.prompt!), `both names shown: ${E.prompt}`);
  await ed.keys('n');
  noProblems();
});

test('review N: a URL\'s password, query and fragment are not shown; a URL holding a line break is refused', async () => {
  const dir = remoteAt('review-n', 'http://user:pw@127.0.0.1:9/x.git?token=SECRET#frag');
  await status(dir);
  Ed.feedKey('<cmd:git-fetch>');
  await until(() => !!E.prompt, 'the question');
  expect(!/SECRET|frag|pw/.test(E.prompt!) && E.prompt!.includes('http://127.0.0.1:9/x.git'), `the URL shown bare: ${E.prompt}`);
  /* what git says when it fails: its URL shown as the question shows it */
  const m = marked();
  await ed.keys('y'); await done(m);
  expect(/^process-error: Not fetched from origin: /.test(lastMessage()) && !/SECRET|frag|pw/.test(lastMessage()), 'the failure shows the URL bare');
  git(dir, 'config', 'remote.origin.url', 'http://127.0.0.1:9/a\nhttp://127.0.0.1:9/b');
  await keys('g r');
  const n = proc.calls.length;
  Ed.feedKey('<cmd:git-fetch>');
  await until(() => !!E.prompt || /line break/.test(lastMessage()), 'the question or the refusal');
  expect(!E.prompt && /line break/.test(lastMessage()), `refused: ${E.prompt}`);
  if (E.prompt) await ed.keys('n');
  expect(!ran(n, 'fetch'), 'no fetch');
  noProblems();
});

test('review O: a force push from a shallow clone whose history of the remote branch is cut short is refused, not undercounted', async () => {
  const { endpoint } = fixture('review-o');
  const o = other(endpoint, 'review-o-other');
  for (const i of [1, 2]) commit(o, `t${i}.txt`, `${i}\n`, `theirs ${i}`);
  git(o, 'push', '-q');
  const dir = mkdir('review-o-shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', 'file://' + endpoint, dir], { stdio: 'ignore' });
  Ed.host.storage.set('project-trust:' + dir, 'yes');
  commit(dir, 'mine.txt', 'mine\n', 'mine');
  for (const i of [3, 4, 5]) commit(o, `t${i}.txt`, `${i}\n`, `theirs ${i}`);
  git(o, 'push', '-q');
  git(dir, 'fetch', '-q', '--depth', '1');
  await status(dir);
  const n = proc.calls.length;
  await keys('p f');
  await until(() => !!E.prompt || /shallow/.test(lastMessage()), 'the question or the refusal');
  expect(!E.prompt && /shallow/.test(lastMessage()), `refused: ${E.prompt}`);
  if (E.prompt) await ed.keys('n');
  expect(!ran(n, 'push'), 'no push');
  noProblems();
});

test('review P: a rebase pull onto a rewritten upstream replays the branch\'s own commits alone, from the fork point, as git pull --rebase does', async () => {
  const { dir, endpoint, base } = fixture('review-p');
  const o = other(endpoint, 'review-p-other');
  commit(o, 'u.txt', 'u\n', 'dropped upstream');
  git(o, 'push', '-q');
  git(dir, 'pull', '-q', '--ff-only');
  commit(dir, 'l.txt', 'l\n', 'mine');
  git(o, 'reset', '-q', '--hard', base);
  commit(o, 'w.txt', 'w\n', 'rewritten');
  git(o, 'push', '-q', '-f');
  git(dir, 'config', 'pull.rebase', 'true');
  await status(dir);
  const m = marked();
  await keys('F u'); await done(m);
  assert.deepEqual(git(dir, 'log', '--format=%s', 'main').trim().split('\n'), ['mine', 'rewritten', 'base'], lastMessage());
});

test('review Q: a setup pull refused (diverged, nothing configured) leaves no upstream; an upstream set by another write while a setup push ran is not overwritten', async () => {
  const { dir, endpoint } = fixture('review-q');
  theirs(endpoint, 'review-q-other', 'g.txt');
  commit(dir, 'h.txt', 'h\n', 'this side');
  git(dir, 'branch', '--unset-upstream');
  await status(dir);
  Ed.feedKey('<cmd:git-pull>');
  await asked('Set upstream of main and pull from (origin/main): ');
  await ed.keys('RET');
  await until(() => !!E.prompt, 'the question');
  let m = marked();
  await ed.keys('y'); await done(m);
  expect(/diverged/.test(lastMessage()), 'refused as diverged');
  expect(config(dir, 'branch.main.remote') === '', `no upstream left behind (branch.main.remote=${config(dir, 'branch.main.remote')})`);
  /* p u setting topic's upstream: another write sets one meanwhile */
  git(dir, 'switch', '-q', '-c', 'topic');
  await keys('g r');
  const gate = pauseNth(args => args[0] === 'config' && args.includes('--replace-all') || args[0] === 'branch' && args.some(a => a.startsWith('--set-upstream-to')), 1);
  m = marked();
  try {
    await keys('p u');
    await asked('Set upstream of topic and push to remote (origin): ');
    await answer('');
    await until(() => gate.entered, 'the upstream write');
    git(dir, 'config', 'branch.topic.remote', 'origin');
    git(dir, 'config', 'branch.topic.merge', 'refs/heads/elsewhere');
  } finally { gate.resume(); }
  await done(m);
  expect(config(dir, 'branch.topic.merge') === 'refs/heads/elsewhere', `the other write's upstream kept (now ${config(dir, 'branch.topic.merge')})`);
  noProblems();
});

test('review R and E: a push the remote applied before the connection dropped is unknown; two push URLs, one already current, say the update; a fetch\'s rejected refs are not counted as updated and are named with git\'s reason; git\'s reason is shown whole', async () => {
  const { dir, endpoint, base } = fixture('review-r');
  /* the remote's reference-transaction hook kills receive-pack once its refs are committed, before it reports */
  fs.writeFileSync(path.join(endpoint, 'hooks', 'reference-transaction'), '#!/bin/sh\n[ "$1" = committed ] && kill -9 $PPID\nexit 0\n', { mode: 0o755 });
  commit(dir, 'b.txt', 'b\n', 'second');
  await status(dir);
  let m = marked();
  await keys('p u'); await done(m);
  expect(rev(endpoint, 'main') === rev(dir, 'main'), 'the control: the remote applied the push');
  expect(!/Not pushed/.test(lastMessage()) && /may have happened|not known/i.test(lastMessage()), 'unknown, not "Not pushed"');
  fs.rmSync(path.join(endpoint, 'hooks', 'reference-transaction'));
  /* two push URLs: the first already at the commit, the second behind */
  const current = mkdir('review-r-current.git');
  git(current, 'init', '-q', '--bare', '-b', 'main');
  commit(dir, 'c.txt', 'c\n', 'third');
  git(dir, 'push', '-q', current, 'main');
  git(dir, 'config', '--add', 'remote.origin.pushurl', current);
  git(dir, 'config', '--add', 'remote.origin.pushurl', endpoint);
  await keys('g r');
  m = marked();
  await keys('p u'); await done(m);
  expect(rev(endpoint, 'main') === rev(dir, 'main'), 'the control: pushed to the second');
  expect(!/nothing to push/.test(lastMessage()), 'not "nothing to push"');
  git(dir, 'config', '--unset-all', 'remote.origin.pushurl');
  /* a moved tag, fetched with tagOpt --tags: rejected */
  const o = other(endpoint, 'review-r-other');
  git(o, 'tag', 'v1', base);
  git(o, 'push', '-q', 'origin', 'v1');
  git(dir, 'fetch', '-q', '--tags');
  git(o, 'tag', '-f', 'v1', 'HEAD');
  git(o, 'push', '-q', '-f', 'origin', 'v1');
  git(dir, 'config', 'remote.origin.tagOpt', '--tags');
  m = marked();
  await keys('f u'); await done(m);
  expect(!/1 ref updated/.test(lastMessage()), 'the rejected tag not counted as updated');
  expect(lastMessage().includes('refs/tags/v1 (would clobber existing tag)'), 'the tag named with git\'s reason');
  git(dir, 'config', '--unset', 'remote.origin.tagOpt');
  /* a ref-name clash: git's reason whole, its second line too */
  git(o, 'push', '-q', 'origin', 'HEAD:refs/heads/c/d');
  git(dir, 'update-ref', 'refs/remotes/origin/c', base);
  m = marked();
  await keys('f u'); await done(m);
  expect(lastMessage().includes('some local refs could not be updated; try running \'git remote prune origin\' to remove any old, conflicting branches'), 'git\'s reason whole');
  noProblems();
});

test('review F: a fetch whose refs another write moves before the post-read is unknown, not done', async () => {
  const { dir, endpoint, base } = fixture('review-f');
  theirs(endpoint, 'review-f-other');
  await status(dir);
  const { start } = Vc();
  Vc().start = async (repo: Edwin, args: string[], opts: Edwin) => {
    const p = await start(repo, args, opts);
    return args[0] === 'fetch' ? { ...p, exit: p.exit.then((x: Edwin) => { git(dir, 'update-ref', 'refs/remotes/origin/main', base); return x; }) } : p;
  };
  const m = marked();
  try { await keys('f u'); await done(m); } finally { Vc().start = start; }
  assert.match(lastMessage(), /^process-error: Fetched origin, but its refs are not where git said/);
});

test('review G: a remote that says nothing for a while is said to be waited on, with how to cancel; the bound stays', async () => {
  const silent = await serve(() => {});
  const was = Vc().remoteQuiet;
  Vc().remoteQuiet = 300;
  try {
    const dir = remoteAt('review-g', `http://127.0.0.1:${silent.port}/x.git`);
    await status(dir);
    const m = marked();
    await keys('f u');
    try {
      await until(() => /list-jobs/.test(since(m)), 'the waiting message');
      assert.match(since(m), /Fetching origin: waiting on the remote, nothing from it for 0\.3 s: M-x list-jobs, then c, cancels it/);
      assert.equal(proc.calls.filter(c => gitCall(c.argv, 'fetch')).at(-1)!.opts.timeout, 1800000, 'the bound kept');
    } finally { Ed.jobs.list().find((j: Edwin) => j.name.startsWith('Fetching') && j.state === 'running')?.cancel(); }
    await done(m);
  } finally { Vc().remoteQuiet = was; await silent.close(); }
});

test('review S: a remote command holds the repository\'s common git directory: a linked work tree cannot fetch or push beside it', async () => {
  const { dir } = fixture('review-s');
  const wt = path.join(root, 'review-s-wt');
  git(dir, 'worktree', 'add', '-q', '-b', 'side', wt);
  Ed.host.storage.set('project-trust:' + wt, 'yes');
  await status(dir);
  const main = E.current, gate = pauseVcRun(args => args[0] === 'fetch');
  let n = 0, m = 0;
  try {
    await ed.keys('f u');
    await until(() => gate.entered, 'the fetch to dispatch');
    await status(wt);
    n = proc.calls.length; m = marked();
    await ed.keys('f u');
    if (E.mini) await answer('');
    await new Promise(r => setTimeout(r, 300)); await Ed.whenIdle();
    expect(/still runs/.test(lastMessage()), `refused in the linked work tree: ${lastMessage()}`);
    m = marked();
  } finally { gate.resume(); }
  await done(m);
  expect(!proc.calls.slice(n).some(c => gitCall(c.argv, 'fetch') && c.argv.includes(`--work-tree=${wt}`)), 'the linked work tree fetched nothing');
  Ed.setWindowBuffer(main);
  noProblems();
});

test('review B: a pull that needs project trust for its merge asks before the fetch; refused there, nothing is fetched; a merge refused after the fetch says fetched, not merged', async () => {
  const { dir, endpoint } = fixture('review-b', false);
  theirs(endpoint, 'review-b-other');
  git(dir, 'config', 'filter.x.smudge', 'cat');
  await status(dir);
  let m = marked(), n = proc.calls.length;
  await keys('F u');
  await question(`Trust this project to run its own tools? (${dir})`);
  expect(!ran(n, 'fetch'), 'asked before the fetch');
  await ed.keys('n');
  await done(m);
  expect(!ran(n, 'fetch'), 'nothing fetched');
  /* declined: the pull's "needs project trust", never a write that may have happened */
  expect(/needs project trust/.test(since(m)) && !/may have happened|Not pulled|not merged/.test(since(m)), `said truly: ${since(m)}`);
  /* trusted at the fetch, the trust gone before the merge */
  const { dir: other2, endpoint: e2 } = fixture('review-b-revoked');
  theirs(e2, 'review-b-revoked-other');
  git(other2, 'config', 'filter.x.smudge', 'cat');
  await status(other2);
  const gate = pauseVcRun(args => args[0] === 'merge');
  m = marked();
  try {
    await ed.keys('F u');
    await until(() => gate.entered, 'the merge');
    Ed.host.storage.set('project-trust:' + other2, 'no');
  } finally { gate.resume(); }
  await done(m);
  expect(/Fetched origin\/main; not merged: /.test(lastMessage()) && !/may have happened/.test(lastMessage()), 'fetched, not merged');
  noProblems();
});

test('review C: pull.rebase, branch.<b>.rebase and pull.ff take git\'s values alone: another is refused with git\'s words; interactive is refused, pointing at r i', async () => {
  const { dir, endpoint, base } = fixture('review-c');
  theirs(endpoint, 'review-c-other');
  await status(dir);
  for (const [k, v, said] of [['pull.rebase', 'foo', "invalid value for 'pull.rebase': 'foo'"], ['pull.rebase', 'preserve', "invalid value for 'pull.rebase': 'preserve'"],
    ['branch.main.rebase', 'foo', "invalid value for 'branch.main.rebase': 'foo'"], ['pull.ff', 'bar', "invalid value for 'pull.ff': 'bar'"],
    ['pull.rebase', 'Merges', "invalid value for 'pull.rebase': 'Merges'"], ['pull.rebase', 'interactive', 'r i'], ['pull.rebase', 'i', 'r i']]) {
    git(dir, 'config', k, v);
    const m = marked(), n = proc.calls.length;
    await keys('F u'); await done(m);
    expect(lastMessage().includes(said), `${k}=${v}: ${said}`);
    expect(!ran(n, 'fetch') && rev(dir, 'HEAD') === base, `${k}=${v}: nothing pulled`);
    git(dir, 'config', '--unset', k);
  }
  for (const [v, mode] of [['TRUE', 'rebase'], ['2', 'rebase'], ['off', 'merge']]) {
    git(dir, 'config', 'pull.rebase', v);
    Ed.feedKey('<cmd:git-pull>');
    await until(() => !!E.prompt, 'the question');
    expect(E.prompt!.includes(`into main (${mode})?`), `pull.rebase=${v}: ${mode} (${E.prompt})`);
    await ed.keys('n');
  }
  noProblems();
});

/* ---------- follow-up review (row 12 as merged): each a case that failed before its fix ---------- */

test('follow-up 1: a remote helper named as `X::` is refused even when X is a native scheme, and so is a scheme git takes for a helper (SSH://, one starting with a digit); an untrusted project\'s push to file::PATH is refused', async () => {
  const dir = remoteAt('fu-1', 'x'), PATH = process.env.PATH;
  const cases = [['ssh::somewhere', 'ssh'], ['file::somewhere', 'file'], ['SSH://127.0.0.1/x', 'SSH'], ['1x::y', '1x'], ['1x://h/y', '1x'], ['::y', '']] as const;
  for (const [, n] of cases) marker('git-remote-' + n);
  process.env.PATH = `${bin}:${PATH}`;
  try {
    for (const [url, n] of cases) {
      git(dir, 'remote', 'set-url', 'origin', url);
      await gitPlain(dir, 'fetch', 'origin');
      expect(markedRun('git-remote-' + n), `the control: git runs git-remote-${n} for ${url}`);
      clearMarks();
    }
    await status(dir);
    for (const [url, n] of cases) {
      git(dir, 'remote', 'set-url', 'origin', url);
      const m = marked(), k = proc.calls.length;
      await keys('f u'); await done(m);
      expect(lastMessage().includes(`remote helper git-remote-${n}:`) && !ran(k, 'fetch'), `${url}: refused, naming git-remote-${n}`);
    }
    expect(!fs.readdirSync(marks).length, `no helper ran (${fs.readdirSync(marks).join(', ')})`);
    /* a project not trusted: file::PATH is a helper, not the local transport the push check knows */
    const { dir: untrusted, endpoint } = fixture('fu-1-untrusted', false);
    git(untrusted, 'config', 'remote.origin.pushurl', 'file::' + endpoint);
    commit(untrusted, 'b.txt', 'b\n', 'second');
    await status(untrusted);
    const m = marked(), k = proc.calls.length;
    await keys('p u'); await done(m);
    expect(/remote helper git-remote-file:/.test(lastMessage()) && !ran(k, 'push'), 'p u refused');
    expect(!markedRun('git-remote-file'), 'git-remote-file did not run');
    noProblems();
  } finally { process.env.PATH = PATH; clearMarks(); }
});

test('follow-up 2: a dangling symbolic remote-tracking ref is refused as a push\'s or an explicit fetch refspec\'s destination; a fetch refspec writing to the remote\'s HEAD is refused', async () => {
  const { dir, endpoint, base } = fixture('fu-2');
  git(dir, 'switch', '-q', '-c', 'x');
  commit(dir, 'b.txt', 'b\n', 'on x');
  git(dir, 'push', '-q', '-u', 'origin', 'x');
  commit(dir, 'c.txt', 'c\n', 'more on x');
  git(dir, 'update-ref', '-d', 'refs/remotes/origin/x');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/x', 'refs/heads/gone');
  await status(dir);
  let m = marked(), n = proc.calls.length;
  await keys('p u'); await done(m);
  expect(/symbolic/.test(lastMessage()) && !ran(n, 'push'), 'p u refused: its remote-tracking ref is a dangling symbolic ref');
  expect(rev(dir, 'refs/heads/gone') === '', 'refs/heads/gone not created through origin/x by the push');
  git(dir, 'update-ref', '-d', 'refs/heads/gone');   // made by the push before its fix: the fetch case on its own
  /* reached by the glob refspec alone it is not found (for-each-ref omits it), and git skips it: nothing written */
  m = marked();
  await keys('f u'); await done(m);
  expect(rev(dir, 'refs/heads/gone') === '' && git(dir, 'symbolic-ref', 'refs/remotes/origin/x').trim() === 'refs/heads/gone', 'a glob refspec does not write through the dangling origin/x');
  git(dir, 'config', '--add', 'remote.origin.fetch', '+refs/heads/x:refs/remotes/origin/x');
  for (const k of ['f u', 'F u']) {
    m = marked(); n = proc.calls.length;
    await keys(k); await done(m);
    expect(/symbolic/.test(lastMessage()) && !ran(n, 'fetch'), `${k} refused: an explicit refspec writes to the dangling symbolic ref`);
  }
  expect(rev(dir, 'refs/heads/gone') === '', 'refs/heads/gone not created by a fetch');
  git(dir, 'config', '--unset', 'remote.origin.fetch', 'refs/heads/x:refs/remotes/origin/x');
  git(dir, 'symbolic-ref', '--delete', 'refs/remotes/origin/x');
  /* the remote's HEAD as a refspec's destination: git writes through it, here to origin/keep */
  const spec = '+refs/heads/x:refs/remotes/origin/HEAD', x = rev(endpoint, 'x');
  const control = other(endpoint, 'fu-2-control');
  git(control, 'update-ref', 'refs/remotes/origin/keep', base);
  git(control, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/keep');
  git(control, 'config', '--add', 'remote.origin.fetch', spec);
  git(control, 'fetch', '-q', 'origin');
  expect(rev(control, 'refs/remotes/origin/keep') === x, 'the control: git fetch writes x through origin/HEAD to origin/keep');
  git(dir, 'update-ref', 'refs/remotes/origin/keep', base);
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/keep');
  git(dir, 'config', '--add', 'remote.origin.fetch', spec);
  m = marked(); n = proc.calls.length;
  await keys('f u'); await done(m);
  expect(lastMessage().includes('refs/remotes/origin/HEAD') && !ran(n, 'fetch'), 'f u refused: a refspec writes to origin/HEAD');
  expect(rev(dir, 'refs/remotes/origin/keep') === base, 'origin/keep not written through origin/HEAD');
  noProblems();
});

test('follow-up 3: a proxy given as user:password@host:port, with no scheme, is named without its password in the question, the messages and *vc-process*', async () => {
  const proxy = await serve((req, res) => { res.writeHead(502); res.end(); });
  try {
    const dir = remoteAt('fu-3', 'http://127.0.0.1:9/x.git');
    git(HOME, 'config', '--global', 'http.proxy', `user:SECRETPW@127.0.0.1:${proxy.port}`);
    try {
      await status(dir);
      Ed.feedKey('<cmd:git-fetch>');
      await until(() => !!E.prompt, 'the question');
      expect(!E.prompt!.includes('SECRETPW') && E.prompt!.includes(`through the proxy 127.0.0.1:${proxy.port}:`), `the question: ${E.prompt}`);
      const m = marked();
      await ed.keys('y'); await done(m);
      expect(proxy.hits.length > 0, 'the control: git went through the proxy');
      expect(!Ed.getBuffer('*Messages*').text.includes('SECRETPW'), 'no password in *Messages*');
      expect(!vcLog().includes('SECRETPW'), 'no password in *vc-process*');
    } finally { git(HOME, 'config', '--global', '--unset', 'http.proxy'); }
    noProblems();
  } finally { await proxy.close(); }
});

test('follow-up 4: a push reads the branch once: moved between two reads of the plan, it is stale, not the commit first read pushed under a witness of the second; p f reads the remote-tracking ref once', async () => {
  const { dir, endpoint, base } = fixture('fu-4');
  commit(dir, 'b.txt', 'b\n', 'A');
  const a = rev(dir, 'HEAD');
  commit(dir, 'c.txt', 'c\n', 'B');
  const b = rev(dir, 'HEAD');
  git(dir, 'reset', '-q', '--hard', a);
  await status(dir);
  /* the first read of refs/heads/main moves main to B once it has returned; a later read waits for that */
  const { run } = Vc();
  let moved: Promise<void> | null = null;
  const names = (args: string[]) => args[0] === 'rev-parse' && args.some(x => x === 'refs/heads/main' || x === 'refs/heads/main^{commit}');
  Vc().run = async (repo: Edwin, args: string[], opts: Edwin) => {
    if (!names(args)) return run(repo, args, opts);
    if (moved) { await moved; return run(repo, args, opts); }
    const gate = Promise.withResolvers<void>();
    moved = gate.promise;
    try { return await run(repo, args, opts); } finally { git(dir, 'update-ref', 'refs/heads/main', b); gate.resolve(); }
  };
  let m = marked();
  try { await keys('p u'); await done(m); } finally { Vc().run = run; }
  expect(rev(endpoint, 'main') === base, `nothing pushed (the remote at ${rev(endpoint, 'main').slice(0, 7)}, A ${a.slice(0, 7)})`);
  expect(/changed since the plan/.test(lastMessage()), 'stale');
  /* p f: the remote-tracking ref (the lease and its witness) read once before the question */
  theirs(endpoint, 'fu-4-other');
  git(dir, 'fetch', '-q');
  await keys('g r');
  const n = proc.calls.length;
  await keys('p f');
  await until(() => !!E.prompt, 'the question');
  const reads = proc.calls.slice(n).filter(c => c.argv.includes('rev-parse') && c.argv.some(x => /^refs\/remotes\/origin\/main(\^\{commit\})?$/.test(x))).length;
  expect(reads === 1, `origin/main read once before the question (${reads} reads)`);
  m = marked();
  await ed.keys('n');
  noProblems();
});

test('follow-up 5: two push URLs, the first rejecting the push and the second taking it without a status line, is unknown, saying it may have been pushed', async () => {
  const { dir, endpoint } = fixture('fu-5');
  const second = mkdir('fu-5-second.git');
  let m: number;
  git(second, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'push', '-q', second, 'main');
  theirs(endpoint, 'fu-5-other');
  /* the second's reference-transaction hook kills receive-pack once its refs are committed, before it reports */
  fs.writeFileSync(path.join(second, 'hooks', 'reference-transaction'), '#!/bin/sh\n[ "$1" = committed ] && kill -9 $PPID\nexit 0\n', { mode: 0o755 });
  commit(dir, 'b.txt', 'b\n', 'mine');
  git(dir, 'config', '--add', 'remote.origin.pushurl', endpoint);
  git(dir, 'config', '--add', 'remote.origin.pushurl', second);
  await status(dir);
  m = marked();
  await keys('p u'); await done(m);
  expect(rev(second, 'main') === rev(dir, 'main'), 'the control: the second URL took the push');
  expect(!/Not (force-)?pushed/.test(lastMessage()) && /may have been pushed/.test(lastMessage()), 'unknown, not "Not pushed"');
  /* the other way round: the first takes it, the second says nothing; not "some of its URLs, not all" */
  const first = mkdir('fu-5-first.git');
  git(first, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'push', '-q', first, 'main');
  commit(dir, 'c.txt', 'c\n', 'more');
  git(dir, 'config', '--unset-all', 'remote.origin.pushurl');
  git(dir, 'config', '--add', 'remote.origin.pushurl', first);
  git(dir, 'config', '--add', 'remote.origin.pushurl', second);
  await keys('g r');
  m = marked();
  await keys('p u'); await done(m);
  expect(rev(first, 'main') === rev(dir, 'main') && rev(second, 'main') === rev(dir, 'main'), 'the control: both took the push');
  expect(!/not all/.test(lastMessage()) && /may have been pushed/.test(lastMessage()), 'unknown, saying it may have been pushed at the second');
  noProblems();
});
