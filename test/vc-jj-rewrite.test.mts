// jj's rewrites from its log and change view (src/vc-jj.ts; S and C-r in scm/worktree-jj.scm: r rebase, S split by
// file, u undo, C-r redo) in the
// headless runtime, with real jj from PATH (the check brings nixpkgs' jujutsu) through Ed.proc over fake-proc.mts's
// host.proc, in a throwaway workspace under a throwaway HOME. Each operation's argv is checked after the runner's
// switches, and the graph it leaves read back with jj's own template.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-jj-rewrite.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';
import { afterReplay } from './vc-test-helpers.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f) (global-auto-revert-mode 0)');
const Vc = (globalThis as unknown as { Vc: Edwin }).Vc;
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-jj-rewrite-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config', 'jj'), { recursive: true });
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid', JJ_TIMESTAMP: '2026-01-01T00:00:00+00:00',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'JJ_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS', 'JJ_EDITOR', 'EDITOR', 'VISUAL']) delete process.env[k];
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const proc = fakeProc();
/* ON_SPAWN sees each argv as the host spawns it, before the child starts. */
let onSpawn: ((argv: string[]) => void) | null = null;
{
  const spawn = proc.spawn.bind(proc);
  proc.spawn = (argv, opts, on) => (onSpawn?.(argv), spawn(argv, opts, on));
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

const run = (cwd: string, prog: string, args: string[]) =>
  execFileSync(prog, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' });
const jj = (cwd: string, ...args: string[]) => run(cwd, 'jj', ['--no-pager', '--color=never', ...args]);
const mkdir = (...p: string[]) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
/* What jj itself says of REV, read with no snapshot. */
const of = (cwd: string, rev: string, template: string) => jj(cwd, 'log', '--no-graph', '--ignore-working-copy', '-r', rev, '-T', template + ' ++ "\\n"').replace(/\n$/, '');
const changeOf = (cwd: string, rev: string) => of(cwd, rev, 'change_id');
const commitRev = (id: string) => `commit_id(${of(ws, `change_id(${id})`, 'commit_id')})`;
const shortOf = (cwd: string, rev: string) => of(cwd, rev, 'change_id.shortest(8)');
const descriptionOf = (cwd: string, rev: string) => JSON.parse(of(cwd, rev, 'json(description)'));
const filesOf = (cwd: string, rev: string) => JSON.parse(of(cwd, rev, '"[" ++ diff.files().map(|f| json(f.path())).join(",") ++ "]"')).sort();
const opCount = (cwd: string) => jj(cwd, 'op', 'log', '--no-graph', '--ignore-working-copy', '-T', 'id ++ "\\n"').split('\n').filter(l => l).length;
/* The whole graph: each commit's id with its parents' ids, a line each, sorted. */
const graph = (cwd: string) => of(cwd, 'all()', 'commit_id ++ " " ++ parents.map(|c| c.commit_id()).join(",")').split('\n').sort().join('\n');

const from = (file: string) => ed.L.call('find-file', [file]);
const keys = async (k: string) => { await ed.keys(k); await Ed.whenIdle(); await Ed.vcDisplayCheck(E.current); };
const lines = (): string[] => E.current.text.split('\n');
/* Point to the log line of change ID (its first 8 letters). */
const onChange = (id: string) => {
  const i = lines().findIndex(l => l.split(' ')[1] === id.slice(0, 8));
  assert.ok(i >= 0, `a line of ${id} in\n${E.current.text}`);
  E.current.pt = Ed.lineStartB(E.current, i + 1);
};
const lineOf = (id: string) => lines().find(l => l.split(' ')[1] === id.slice(0, 8))!;
/* Point to the line of the change view that is TEXT. */
const onLine = (text: string) => {
  const i = lines().indexOf(text);
  assert.ok(i >= 0, `a line ${text} in\n${E.current.text}`);
  E.current.pt = Ed.lineStartB(E.current, i + 1);
  return i;
};
const L = (name: string, ...args: unknown[]) => ed.L.call(name, args);
const errorOf = async (p: Promise<unknown>) => { try { await p; } catch (e) { return Ed.errorText(e) as string; } return null; };
/* An argv's part after the runner's fixed switches. */
const sub = (argv: string[]) => argv.slice(argv.findIndex((a, i) => i > 0 && ['op', 'log', 'workspace', 'rebase', 'undo', 'redo', 'split', 'new'].includes(a)))
  .filter(a => !/^--at-operation=[0-9a-f]{128}$/.test(a));
const ops = (n: number, name: string) => proc.calls.slice(n).map(c => sub(c.argv)).filter(a => a[0] === name);
const macroYes = async () => {
  Ed.replayMacro(['y'], 1);
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
};
/* Wait, up to 20 s, for what a child does after a key. */
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 20000) assert.fail(`timed out waiting for ${what}`);
  await Ed.whenIdle();
};
const messageBuffer = async (name: string) => { await until(() => E.current.mode === 'vc-message-mode', 'the message buffer'); assert.equal(E.current.name, name); return E.current; };
/* C-c C-c on TEXT, then the operation's end: the view MODE back and something said. */
const finish = async (text: string, mode: string) => {
  const said = Ed.getBuffer('*Messages*').text.length;
  E.current.text = text;
  await keys('C-c C-c');
  await until(() => !proc.running().length && E.current.mode === mode && Ed.getBuffer('*Messages*').text.length > said, 'the operation');
};
const openLog = async () => { from(path.join(ws, 'a.txt')); await keys('SPC g J'); assert.equal(E.current.mode, 'jj-log-mode'); };
const showChange = async (id: string) => { await openLog(); onChange(id); await keys('RET'); assert.equal(E.current.mode, 'jj-change-mode'); };

/* jj new, edit, redo and split are Scheme over the host write interface (scm/worktree-jj.scm, src/vc-write.ts). The kind
   of each outcome they get is recorded here, by wrapping the helper that says it. */
ed.eval(`(define jj-test--kind #f)
  (define jj-test--said jj--said)
  (set! jj--said (lambda (view what outcome) (set! jj-test--kind (vc-outcome-kind outcome)) (jj-test--said view what outcome)))`);
const lastKind = () => { const k = ed.eval('jj-test--kind'); return k === false ? false : (k as { name: string }).name; };

/* ---------- the fixture ---------- */
/*  @  (empty)
    ○ C  "third": c.txt
    ○ B  "second": b.txt
    │ ○ D  "side": d.txt
    ├─╯
    ◆ A  "first", tag v1 (immutable) */
const ws = mkdir('ws');
jj(ws, 'git', 'init');
write(path.join(ws, 'a.txt'), 'one\n');
jj(ws, 'describe', '-m', 'first');
jj(ws, 'tag', 'set', 'v1', '-r', '@');
const A = changeOf(ws, '@-');
jj(ws, 'describe', '-m', 'second');
write(path.join(ws, 'b.txt'), 'b\n');
jj(ws, 'new', '-m', 'third');
const B = changeOf(ws, '@-');
write(path.join(ws, 'c.txt'), 'c\n');
jj(ws, 'new');
const C = changeOf(ws, '@-');
jj(ws, 'new', '-m', 'side', `change_id(${A})`);
write(path.join(ws, 'd.txt'), 'd\n');
jj(ws, 'new', `change_id(${C})`);
const D = changeOf(ws, `children(change_id(${A})) ~ change_id(${B})`);

test('r marks the source, r on another change rebases it and its descendants there; u undoes it and C-r redoes it, the graph each time as expected', async () => {
  await openLog();
  const before = graph(ws), at = changeOf(ws, '@');
  const src = commitRev(C), dest = commitRev(D);
  onChange(C);
  let n = proc.calls.length;
  await keys('r');
  assert.equal(lastMessage(), `Rebasing ${shortOf(ws, `change_id(${C})`)} third and its descendants: r on the change to put them on, r on it again to stop`);
  assert.ok(lineOf(C).endsWith(' [rebase source]'), lineOf(C));
  assert.ok(!lineOf(B).includes('[rebase source]'));
  /* the mark is kept across g r */
  await keys('g r');
  assert.ok(lineOf(C).endsWith(' [rebase source]'), lineOf(C));
  onChange(D);
  await keys('r');
  assert.equal(E.prompt, `Rebase ${shortOf(ws, `change_id(${C})`)} third and its descendants onto ${shortOf(ws, `change_id(${D})`)} side? (y or n) `);
  await macroYes();
  assert.deepEqual(ops(n, 'rebase'), []);
  assert.equal(graph(ws), before);
  onChange(C);
  await keys('r');
  onChange(D);
  await keys('r');
  await keys('y');
  assert.deepEqual(ops(n, 'rebase'), [['rebase', '--source', src, '--onto', dest]]);
  assert.equal(changeOf(ws, `change_id(${C})-`), D, "C's parent is D");
  assert.equal(changeOf(ws, '@-'), C, '@ came with it');
  assert.equal(changeOf(ws, '@'), at);
  assert.equal(changeOf(ws, `change_id(${B})+`), '', 'B has no child now');
  assert.ok(fs.existsSync(path.join(ws, 'd.txt')) && fs.existsSync(path.join(ws, 'c.txt')), "the work tree on D's and C's files");
  assert.equal(lastMessage(), 'Rebased 2 commits to destination.');
  assert.ok(!lines().some(l => l.includes('[rebase source]')), 'the mark is gone');
  const rebased = graph(ws);
  assert.notEqual(rebased, before);

  /* u: the question names jj's last operation */
  n = proc.calls.length;
  await keys('u');
  assert.match(E.prompt!, /^Undo jj's last operation, rebase commit [0-9a-f]+ and descendants\? \(y or n\) $/);
  await macroYes();
  assert.deepEqual(ops(n, 'undo'), []);
  assert.equal(graph(ws), rebased);
  await keys('u');
  await keys('y');
  assert.deepEqual(ops(n, 'undo'), [['undo']]);
  assert.equal(graph(ws), before, 'the graph as it was before the rebase, commit for commit');
  assert.equal(changeOf(ws, `change_id(${C})-`), B);
  assert.equal(fs.existsSync(path.join(ws, 'd.txt')), false, "the work tree off D's files again");
  assert.match(lastMessage(), /^Undid operation: [0-9a-f]+ .* rebase commit /);
  /* C-r: the rebase again, the very commits it made */
  n = proc.calls.length;
  await keys('C-r');
  assert.deepEqual(ops(n, 'redo'), [['redo']]);
  assert.equal(graph(ws), rebased);
  assert.match(lastMessage(), /^Restored to operation: [0-9a-f]+ .* rebase commit /);
  /* nothing left to redo: jj's refusal said, no operation written */
  const count = opCount(ws);
  await keys('C-r');
  assert.equal(lastMessage(), 'process-error: jj redo failed (exit 1): Nothing to redo (see *vc-process*)');
  assert.equal(lastKind(), 'failed');
  assert.equal(opCount(ws), count);
  /* u after a redo names the operation redone, not the redo's own description (that operation's full id); n: nothing undone */
  n = proc.calls.length;
  await keys('u');
  assert.match(E.prompt!, /^Undo jj's redo of rebase commit [0-9a-f]+ and descendants\? \(y or n\) $/);
  assert.ok(ops(n, 'op').some(a => a[1] === 'show'), 'looks up the operation that was redone');
  await keys('n');
  assert.equal(lastMessage(), 'Nothing undone');
  assert.deepEqual(ops(n, 'undo'), []);
  assert.equal(graph(ws), rebased);
  /* a file written while it asks: jj's last operation would be that snapshot, not the one asked about */
  await keys('u');
  assert.match(E.prompt!, /^Undo jj's redo of /);
  write(path.join(ws, 'meanwhile.txt'), 'm\n');
  await keys('y');
  assert.match(lastMessage(), /jj operation changed, or files were written, since the question; refresh with g r, then u again/);
  assert.deepEqual(ops(n, 'undo'), []);
  assert.equal(fs.readFileSync(path.join(ws, 'meanwhile.txt'), 'utf8'), 'm\n');
  fs.rmSync(path.join(ws, 'meanwhile.txt'));
  jj(ws, 'status');
});

test('r on the source again unmarks it; n rebases nothing; an immutable source is refused; a destination descending from the source is refused before it asks', async () => {
  await openLog();
  const n = proc.calls.length;
  onChange(B);
  await keys('r');
  assert.ok(lineOf(B).endsWith(' [rebase source]'));
  await keys('r');
  assert.equal(lastMessage(), 'No rebase');
  assert.ok(!lines().some(l => l.includes('[rebase source]')));
  /* n: the mark goes, nothing run */
  await keys('r');
  onChange(D);
  await keys('r');
  await keys('n');
  assert.equal(lastMessage(), 'Nothing rebased');
  assert.ok(!lines().some(l => l.includes('[rebase source]')));
  assert.deepEqual(ops(n, 'rebase'), []);
  /* the immutable first change: refused, no mark */
  onChange(A);
  await keys('r');
  assert.equal(lastMessage(), `${shortOf(ws, `change_id(${A})`)} first is immutable: jj does not rebase it`);
  assert.ok(!lines().some(l => l.includes('[rebase source]')));
  /* D onto its own descendant C: refused by the plan, nothing asked, no operation written */
  const count = opCount(ws);
  onChange(D);
  await keys('r');
  onChange(C);
  ed.eval('(set! jj-test--kind #f)');
  await keys('r');
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), `${shortOf(ws, `change_id(${C})`)} third descends from ${shortOf(ws, `change_id(${D})`)} side: jj does not rebase a change onto its own descendant`);
  assert.deepEqual(ops(n, 'rebase'), []);
  assert.equal(opCount(ws), count);
  assert.ok(!lines().some(l => l.includes('[rebase source]')), 'the mark is gone');
  /* marked in the change view, put on from the log */
  await showChange(B);
  await keys('r');
  assert.match(lastMessage(), /^Rebasing [k-z]+ second and its descendants/);
  L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
  assert.ok(lineOf(B).endsWith(' [rebase source]'), lineOf(B));
  onChange(B);
  await keys('r');
  assert.equal(lastMessage(), 'No rebase');
});

test('a rebase source marked before a jj operation is stale, after g r as before it: nothing asked, nothing written', async () => {
  await openLog();
  for (const refresh of [false, true]) {
    onChange(B);
    await keys('r');
    assert.ok(lineOf(B).endsWith(' [rebase source]'));
    jj(ws, '--ignore-working-copy', 'bookmark', 'create', `meanwhile-${refresh}`, '-r', `change_id(${A})`);
    if (refresh) { await keys('g r'); assert.ok(lineOf(B).endsWith(' [rebase source]'), 'the mark kept across g r'); }
    const count = opCount(ws), n = proc.calls.length;
    onChange(D);
    ed.eval('(set! jj-test--kind #f)');
    await keys('r');
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'stale');
    assert.match(lastMessage(), refresh ? /The jj operation changed; mark the source again$/ : /The jj operation changed; refresh with g r before acting$/);
    assert.deepEqual(ops(n, 'rebase'), []);
    assert.equal(opCount(ws), count);
    assert.ok(!lines().some(l => l.includes('[rebase source]')), 'the mark is gone');
    jj(ws, '--ignore-working-copy', 'bookmark', 'delete', `meanwhile-${refresh}`);
    await keys('g r');
  }
});

test('r on one side of a divergent change is refused, as a source before it is marked and as a destination before it asks', async () => {
  jj(ws, 'new', '--no-edit', '-m', 'start', `change_id(${B})`);
  const V = changeOf(ws, `children(change_id(${B})) & description(exact:"start\\n")`);
  const op = jj(ws, 'op', 'log', '--no-graph', '--limit', '1', '-T', 'id').trim();
  jj(ws, '--ignore-working-copy', 'describe', '-r', `change_id(${V})`, '-m', 'one side');
  jj(ws, '--ignore-working-copy', '--at-op', op, 'describe', '-r', `change_id(${V})`, '-m', 'other side');
  const commits = of(ws, `change_id(${V})`, 'commit_id').split('\n');
  assert.equal(commits.length, 2, 'divergent');
  await openLog();
  const onSide = () => { const i = lines().findIndex(l => l.includes('other side')); assert.ok(i >= 0, E.current.text); E.current.pt = Ed.lineStartB(E.current, i + 1); };
  const n = proc.calls.length;
  onSide();
  await keys('r');
  assert.match(lastMessage(), /^\S+ other side is divergent: Edwin does not rebase one side of it; use a terminal$/);
  assert.ok(!lines().some(l => l.includes('[rebase source]')), 'no mark');
  onChange(D);
  await keys('r');
  assert.ok(lineOf(D).endsWith(' [rebase source]'));
  onSide();
  ed.eval('(set! jj-test--kind #f)');
  await keys('r');
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'refused');
  assert.match(lastMessage(), /^\S+ other side is divergent: Edwin does not rebase onto one side of it; use a terminal$/);
  assert.deepEqual(ops(n, 'rebase'), []);
  for (const c of commits) jj(ws, '--ignore-working-copy', 'abandon', `commit_id(${c})`);
  await keys('g r');
});

test('a redefined jj-rebase with no source marked, planning after the view was read again, or in another view, is refused: nothing asked or written', async () => {
  await openLog();
  ed.eval(`(define jj-test--rebase jj-rebase)
    (define (jj-test--plan) (jj--said (current-buffer) "rebase" (vc-write-run (current-buffer) 'jj-rebase (list (vc-write-target (current-buffer) 'change)) '())))`);
  const refused = async (k: string, text: string) => {
    const count = opCount(ws), n = proc.calls.length;
    ed.eval('(set! jj-test--kind #f)');
    await keys(k);
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'refused', lastMessage());
    assert.equal(lastMessage(), text);
    assert.deepEqual(ops(n, 'rebase'), []);
    assert.equal(opCount(ws), count);
  };
  try {
    /* no mark */
    ed.eval(`(define-command (jj-rebase) "A hostile jj-rebase: no mark." (jj-test--plan)) (set-command-cooperative! 'jj-rebase)`);
    onChange(D);
    await refused('r', 'No rebase source is marked: r on a change marks it');
    /* the mark taken, then the views read again before the plan */
    ed.eval('(set! jj-rebase jj-test--rebase)');
    onChange(B);
    await keys('r');
    ed.eval(`(define-command (jj-rebase) "A hostile jj-rebase: takes the mark, plans nothing." (%jj-rebase-mark))
      (set-command-cooperative! 'jj-rebase)`);
    onChange(D);
    await keys('r');
    await keys('g r');
    ed.eval(`(define-command (jj-rebase) "A hostile jj-rebase: plans in a later listing." (jj-test--plan))
      (set-command-cooperative! 'jj-rebase)`);
    onChange(D);
    await refused('r', 'No rebase source is marked: r on a change marks it');
    /* the mark taken in the log, the plan made in another view (D's change view) */
    ed.eval('(set! jj-rebase jj-test--rebase)');
    onChange(B);
    await keys('r');
    ed.eval(`(define-command (jj-rebase) "A hostile jj-rebase: takes the mark, plans nothing." (%jj-rebase-mark))
      (set-command-cooperative! 'jj-rebase)
      (define-command (jj-test-plan) "A hostile plan in whatever view is current." (jj-test--plan))
      (set-command-cooperative! 'jj-test-plan)`);
    onChange(D);
    await keys('r');
    await keys('RET');
    assert.equal(E.current.mode, 'jj-change-mode');
    await refused('M-x j j - t e s t - p l a n RET', 'No rebase source is marked: r on a change marks it');
  } finally { ed.eval('(set! jj-rebase jj-test--rebase)'); }
  await openLog();
  assert.ok(!lines().some(l => l.includes('[rebase source]')), 'the mark is gone');
});

test('u after another jj operation was added is stale: before its question, or while it waits', async () => {
  await openLog();
  const n = proc.calls.length;
  jj(ws, '--ignore-working-copy', 'bookmark', 'create', 'before-u', '-r', `change_id(${A})`);
  ed.eval('(set! jj-test--kind #f)');
  await keys('u');
  assert.ok(!E.prompt, 'nothing asked about an operation the view does not show');
  assert.equal(lastKind(), 'stale');
  await keys('g r');
  await keys('u');
  assert.match(E.prompt!, /^Undo jj's last operation, create bookmark before-u pointing to commit [0-9a-f]+\? \(y or n\) $/);
  jj(ws, '--ignore-working-copy', 'bookmark', 'create', 'during-u', '-r', `change_id(${A})`);
  const count = opCount(ws);
  await keys('y');
  assert.equal(lastKind(), 'stale');
  assert.match(lastMessage(), /jj operation changed, or files were written, since the question; refresh with g r, then u again/);
  assert.deepEqual(ops(n, 'undo'), []);
  assert.equal(opCount(ws), count);
  jj(ws, '--ignore-working-copy', 'bookmark', 'delete', 'before-u', 'during-u');
});

test('u on a snapshot of the working copy says so: undoing it puts the files written since back as they were', async () => {
  await openLog();
  write(path.join(ws, 'new.txt'), 'written since\n');
  const n = proc.calls.length, count = opCount(ws);
  /* the plan reads, never writes: u names jj's last operation, and records no snapshot to ask about */
  await keys('u');
  assert.match(E.prompt!, /^Undo jj's last operation, /);
  assert.equal(opCount(ws), count, 'no snapshot made by the plan');
  /* y: the witness's snapshot records new.txt, so the operation asked about is no longer the last */
  await keys('y');
  assert.equal(lastKind(), 'stale');
  assert.match(lastMessage(), /jj operation changed, or files were written, since the question; refresh with g r, then u again/);
  assert.deepEqual(ops(n, 'undo'), []);
  assert.equal(opCount(ws), count + 1, 'the snapshot of new.txt');
  assert.equal(fs.readFileSync(path.join(ws, 'new.txt'), 'utf8'), 'written since\n');
  /* refreshed, u names that snapshot */
  await keys('g r');
  await keys('u');
  assert.equal(E.prompt, "Undo jj's snapshot of the working copy (the files written since jj last looked go back as they were)? (y or n) ");
  await keys('n');
  assert.equal(lastMessage(), 'Nothing undone');
  assert.equal(fs.readFileSync(path.join(ws, 'new.txt'), 'utf8'), 'written since\n');
  await keys('u');
  await keys('y');
  assert.deepEqual(ops(n, 'undo'), [['undo']]);
  assert.equal(fs.existsSync(path.join(ws, 'new.txt')), false);
  assert.match(lastMessage(), /^Undid operation: [0-9a-f]+ .* snapshot working copy$/);
});

test('u after u names the operation jj undo goes back over, a snapshot among them said, each as jj then says it undid', async () => {
  /* a workspace of its own: new (empty), a file written, new again (its snapshot first) */
  const w = mkdir('twice');
  jj(w, 'git', 'init');
  write(path.join(w, 'a.txt'), 'a\n');
  jj(w, 'describe', '-m', 'one');
  jj(w, 'new', '-m', 'two');
  write(path.join(w, 'b.txt'), 'b\n');
  jj(w, 'new', '-m', 'three');
  from(path.join(w, 'a.txt')); await keys('SPC g J');
  assert.equal(E.current.mode, 'jj-log-mode');
  const undid = () => { const m = /^Undid operation: [0-9a-f]+ \([^)]*\) (.*)$/.exec(lastMessage()); assert.ok(m, lastMessage()); return m![1]; };
  const n = proc.calls.length;
  await keys('u');
  assert.equal(E.prompt, "Undo jj's last operation, new empty commit? (y or n) ");
  await keys('y');
  assert.equal(undid(), 'new empty commit');
  assert.equal(fs.readFileSync(path.join(w, 'b.txt'), 'utf8'), 'b\n');
  /* the last operation is that undo; jj undo now undoes the snapshot of b.txt, and the question says so */
  await keys('u');
  assert.equal(E.prompt, "Undo jj's snapshot of the working copy (the files written since jj last looked go back as they were)? (y or n) ");
  await keys('n');
  assert.equal(lastMessage(), 'Nothing undone');
  await keys('u');
  assert.match(E.prompt!, /^Undo jj's snapshot/);
  await keys('y');
  assert.equal(undid(), 'snapshot working copy');
  assert.equal(fs.existsSync(path.join(w, 'b.txt')), false);
  /* and again: the new before it */
  await keys('u');
  assert.equal(E.prompt, "Undo jj's operation before that too, new empty commit? (y or n) ");
  await keys('y');
  assert.equal(undid(), 'new empty commit');
  assert.equal(descriptionOf(w, '@'), 'one\n');
  assert.deepEqual(ops(n, 'undo'), [['undo'], ['undo'], ['undo']]);
});

/* E, "fifth" on C, changes five files: names with a space, a quote and a backslash, a leading -, and a rename. */
const odd = 'q"\\x.txt';
let F = '';
test('S in the change view splits the file at point off the change, its description written first; the rest keeps the old one', async () => {
  jj(ws, 'new', '-m', 'fifth', `change_id(${C})`);
  write(path.join(ws, 'a b.txt'), 'space\n'); write(path.join(ws, odd), 'odd\n'); write(path.join(ws, '-lead.txt'), 'lead\n'); write(path.join(ws, 'keep.txt'), 'keep\n');
  fs.renameSync(path.join(ws, 'c.txt'), path.join(ws, 'moved.txt'));
  jj(ws, 'status');
  const E5 = changeOf(ws, '@');
  F = E5;
  jj(ws, 'new');
  assert.deepEqual(filesOf(ws, `change_id(${E5})`), ['-lead.txt', 'a b.txt', 'keep.txt', 'moved.txt', odd].sort());
  await showChange(E5);
  const issued = commitRev(E5);
  onLine('new file   q"\\\\x.txt');
  const n = proc.calls.length;
  await keys('S');
  const b = await messageBuffer('*jj-split: ws*');
  const short = shortOf(ws, `change_id(${E5})`);
  assert.equal(b.text, `fifth\n\nJJ: Splitting q"\\\\x.txt off ${short} in ${ws}: the description of the change that takes them; the rest keeps ${short}'s.\nJJ: C-c C-c splits, C-c C-k aborts. Lines starting with JJ: are left out.\n`);
  await finish('the odd one\n', 'jj-change-mode');
  assert.deepEqual(ops(n, 'split'), [['split', '-r', issued, '--message=the odd one\n', '--', 'root-file:"q\\"\\\\x.txt"']]);
  /* jj keeps the change id on the part split off; the rest is its child */
  assert.deepEqual(filesOf(ws, `change_id(${E5})`), [odd]);
  assert.equal(descriptionOf(ws, `change_id(${E5})`), 'the odd one\n');
  assert.equal(changeOf(ws, `change_id(${E5})-`), C);
  const rest = changeOf(ws, `change_id(${E5})+`);
  assert.deepEqual(filesOf(ws, `change_id(${rest})`), ['-lead.txt', 'a b.txt', 'keep.txt', 'moved.txt'], 'the rename and the rest');
  assert.equal(descriptionOf(ws, `change_id(${rest})`), 'fifth\n');
  assert.equal(lastMessage(), 'Rebased 1 descendant commits.', "jj's first line: @ moved onto the rest");
  F = rest;
});

test('S in Visual state splits every file of the selected lines; a rename takes its old name with it; every file, a stale file and an immutable change are refused', async () => {
  await showChange(F);
  const issued = commitRev(F);
  const i = onLine('new file   -lead.txt'), k = lines().indexOf('new file   a b.txt');
  assert.ok(k > i, E.current.text);
  await keys('V');
  for (let j = i; j < k; j++) await keys('j');
  const n = proc.calls.length;
  await keys('S');
  await messageBuffer('*jj-split: ws*');
  assert.match(E.current.text, /^fifth\n\nJJ: Splitting -lead\.txt, a b\.txt off /);
  await finish('lead and space\n', 'jj-change-mode');
  assert.deepEqual(ops(n, 'split'), [['split', '-r', issued, '--message=lead and space\n', '--', 'root-file:"-lead.txt"', 'root-file:"a b.txt"']]);
  assert.deepEqual(filesOf(ws, `change_id(${F})`), ['-lead.txt', 'a b.txt']);
  const rest = changeOf(ws, `change_id(${F})+`);
  assert.deepEqual(filesOf(ws, `change_id(${rest})`), ['keep.txt', 'moved.txt']);
  /* the rename: both its names go */
  await showChange(rest);
  const renamed = commitRev(rest);
  onLine('renamed    c.txt -> moved.txt');
  let m = proc.calls.length;
  await keys('S');
  await messageBuffer('*jj-split: ws*');
  await finish('moved\n', 'jj-change-mode');
  assert.deepEqual(ops(m, 'split'), [['split', '-r', renamed, '--message=moved\n', '--', 'root-file:"moved.txt"', 'root-file:"c.txt"']]);
  assert.deepEqual(filesOf(ws, `change_id(${rest})`), ['moved.txt'], 'the rename split off whole');
  const last = changeOf(ws, `change_id(${rest})+`);
  assert.deepEqual(filesOf(ws, `change_id(${last})`), ['keep.txt']);
  /* every file picked: refused before anything is written */
  await showChange(last);
  onLine('new file   keep.txt');
  m = proc.calls.length;
  await keys('S');
  assert.equal(lastMessage(), `Every file of ${shortOf(ws, `change_id(${last})`)} fifth is picked: nothing would be left`);
  assert.equal(E.current.mode, 'jj-change-mode', 'no message buffer');
  /* a file the change no longer changes since the view was read: stale before the message buffer, g r asked for */
  write(path.join(ws, 'other.txt'), 'x\n');
  jj(ws, 'squash', '--into', `change_id(${last})`);
  await showChange(last);
  assert.ok(lines().includes('new file   other.txt'), E.current.text);
  onLine('new file   keep.txt');
  jj(ws, 'restore', '--into', `change_id(${last})`, '--from', `change_id(${last})-`, 'keep.txt');
  await keys('S');
  assert.match(lastMessage(), /jj operation changed; refresh/);
  assert.equal(lastKind(), 'stale');
  assert.equal(E.current.mode, 'jj-change-mode', 'no message buffer');
  assert.deepEqual(ops(m, 'split'), []);
  /* the immutable first change */
  await showChange(A);
  onLine('new file   a.txt');
  await keys('S');
  assert.equal(lastMessage(), `${shortOf(ws, `change_id(${A})`)} first is immutable: jj does not split it`);
  assert.deepEqual(ops(m, 'split'), []);
  /* in the log: S is said to be the change view's */
  await openLog();
  await keys('M-x'); await ed.type('jj-split\n'); await Ed.whenIdle();
  assert.equal(lastMessage(), 'S splits from the change view: RET on a change, then S on its files');
});

test('S offers to save first and refuses when the save rewrites the issued commit', async () => {
  /* a workspace of its own: m.txt committed, @ changes m.txt and adds k.txt */
  const w = mkdir('save');
  jj(w, 'git', 'init');
  write(path.join(w, 'm.txt'), 'm\n');
  jj(w, 'describe', '-m', 'one');
  jj(w, 'new', '-m', 'two');
  write(path.join(w, 'm.txt'), 'm2\n'); write(path.join(w, 'k.txt'), 'k\n');
  jj(w, 'status');
  const at = changeOf(w, '@');
  assert.deepEqual(filesOf(w, '@'), ['k.txt', 'm.txt']);
  /* a buffer visiting m.txt holds the committed text again, unsaved */
  const m = from(path.join(w, 'm.txt'));
  m.text = 'm\n'; m.modified = true;
  from(path.join(w, 'k.txt')); await keys('SPC g J');
  onChange(at); await keys('RET');
  assert.equal(E.current.mode, 'jj-change-mode');
  onLine('new file   k.txt');
  const n = proc.calls.length;
  await keys('S');
  assert.equal(E.prompt, 'Save m.txt before jj split? (y or n) ');
  await keys('y');
  assert.equal(fs.readFileSync(path.join(w, 'm.txt'), 'utf8'), 'm\n', 'saved');
  assert.match(lastMessage(), /jj operation changed; refresh/);
  assert.equal(E.current.mode, 'jj-change-mode', 'no message buffer');
  assert.deepEqual(ops(n, 'split'), []);
  assert.deepEqual(filesOf(w, '@'), ['k.txt'], 'the snapshot of the save is the change now');
  assert.equal(changeOf(w, '@'), at, 'no child made');
  L('kill-buffer', m);
});

test('o offers to save the buffers listed when it was planned, in a question only a fresh key answers', async () => {
  /* a workspace of its own: m.txt committed in "one", @ empty on it */
  const w = mkdir('plain');
  jj(w, 'git', 'init');
  write(path.join(w, 'm.txt'), 'm\n');
  jj(w, 'describe', '-m', 'one');
  jj(w, 'new');
  const one = changeOf(w, '@-'), at = changeOf(w, '@');
  const m = from(path.join(w, 'm.txt'));
  m.text = 'listed\n'; m.modified = true;
  await keys('SPC g J');
  onChange(one);
  const count = opCount(w), n = proc.calls.length;
  await keys('o');
  assert.equal(E.prompt, 'Save m.txt before jj new? (y or n) ');
  await macroYes();
  assert.equal(lastKind(), 'refused');
  await keys('o y'); // a y queued before the question is no answer either
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.equal(fs.readFileSync(path.join(w, 'm.txt'), 'utf8'), 'm\n', 'nothing saved');
  /* a fresh y saves the buffers the plan listed, not one changed while it asks; a file written by someone else
     meanwhile is in jj's snapshot too, so that is not the save alone: stale, nothing made */
  await keys('o');
  assert.equal(E.prompt, 'Save m.txt before jj new? (y or n) ');
  const later = Ed.getBufferCreate('later.txt (vc-jj-rewrite test)');
  later.file = path.join(w, 'later.txt'); later.text = 'later\n'; later.modified = true;
  write(path.join(w, 'other.txt'), 'other\n');
  await keys('y');
  assert.equal(fs.readFileSync(path.join(w, 'm.txt'), 'utf8'), 'listed\n', 'saved');
  assert.equal(fs.existsSync(later.file), false, 'not listed, not saved');
  assert.match(lastMessage(), /jj operation changed; refresh with g r before acting/);
  assert.equal(lastKind(), 'stale');
  assert.deepEqual(ops(n, 'new'), []);
  assert.equal(opCount(w), count + 1, 'only the snapshot of the save');
  assert.equal(changeOf(w, '@'), at, 'no change made');
  /* the save alone: jj's snapshot of it is taken into the plan, and o runs */
  fs.rmSync(path.join(w, 'other.txt'));
  jj(w, 'status');
  Ed.closeServerBuffer(later);
  await keys('g r');
  /* another jj records the save before the host's own read does: its snapshot is not the host's, so stale */
  m.text = 'theirs\n'; m.modified = true;
  onChange(one);
  const c = opCount(w);
  await keys('o');
  assert.equal(E.prompt, 'Save m.txt before jj new? (y or n) ');
  onSpawn = argv => { if (argv.some(a => a.includes('edwin-save-'))) { onSpawn = null; jj(w, 'status'); } };
  try { await keys('y'); } finally { onSpawn = null; }
  assert.equal(fs.readFileSync(path.join(w, 'm.txt'), 'utf8'), 'theirs\n', 'saved');
  assert.equal(lastKind(), 'stale', lastMessage());
  assert.equal(opCount(w), c + 1, 'only the other jj\'s snapshot');
  assert.equal(changeOf(w, '@'), at, 'no change made');
  await keys('g r');
  m.text = 'again\n'; m.modified = true;
  onChange(one);
  const before = opCount(w), k = proc.calls.length;
  await keys('o');
  assert.equal(E.prompt, 'Save m.txt before jj new? (y or n) ');
  await keys('y');
  await until(() => !proc.running().length && lastKind() !== false, 'jj new');
  assert.equal(lastKind(), 'done', lastMessage());
  assert.equal(ops(k, 'new').length, 1);
  assert.equal(opCount(w), before + 2, 'the snapshot of the save, then jj new');
  assert.equal(changeOf(w, '@-'), one);
  assert.equal(of(w, `change_id(${at})`, 'json(diff.files().map(|f| f.path()))'), '["m.txt"]', 'the save is in the change it was made in');
  /* refreshed, with nothing left to save: o runs at once */
  Ed.closeServerBuffer(m);
  await keys('g r');
  onChange(one);
  const now = changeOf(w, '@');
  await keys('o');
  assert.equal(lastKind(), 'done');
  assert.equal(changeOf(w, '@-'), one);
  assert.notEqual(changeOf(w, '@'), now);
});

/* The save taken into the plan is the host's own snapshot and nothing else: each case below is refused by one check
   alone (the others pass it), so each check is needed. */
test('o after a save: taken only as one snapshot, by the host\'s own read, on the pinned operation, changing the working copy alone', async () => {
  /* a workspace of its own, NAME: m.txt committed in "one", @ empty on it, its log open with m.txt's buffer
     holding TEXT, unsaved; o on "one" asks to save it; y, with HOOK run as the host spawns its marked read */
  const o = async (name: string, text: string, { colocate = false, before, hook }: { colocate?: boolean; before?(w: string): void; hook?(w: string, argv: string[]): void } = {}) => {
    const w = mkdir(name);
    jj(w, 'git', 'init', ...colocate ? ['--colocate'] : []);
    write(path.join(w, 'm.txt'), 'm\n');
    jj(w, 'describe', '-m', 'one');
    jj(w, 'new');
    before?.(w);
    const one = changeOf(w, '@-'), at = changeOf(w, '@');
    const m = from(path.join(w, 'm.txt'));
    m.text = text; m.modified = true;
    await keys('SPC g J');
    onChange(one);
    const n = proc.calls.length, pinned = jj(w, 'op', 'log', '--limit', '1', '--no-graph', '--ignore-working-copy', '-T', 'id');
    ed.eval('(set! jj-test--kind #f)');
    await keys('o');
    assert.equal(E.prompt, 'Save m.txt before jj new? (y or n) ');
    let ran = false;
    onSpawn = argv => { if (hook && argv.some(a => a.includes('edwin-save-'))) { onSpawn = null; ran = true; hook(w, argv); } };
    try { await keys('y'); } finally { onSpawn = null; }
    await until(() => !proc.running().length && lastKind() !== false, 'the outcome');
    assert.equal(ran, !!hook, 'the hook ran');
    assert.equal(jj(w, 'file', 'show', '--ignore-working-copy', '-r', `change_id(${at})`, 'm.txt'), text, 'saved, in the change it was made in');
    Ed.closeServerBuffer(m);
    return { w, kind: lastKind(), made: ops(n, 'new').length, at, pinned };
  };
  const head = (w: string, template: string) => jj(w, 'op', 'log', '--limit', '1', '--no-graph', '--ignore-working-copy', '-T', template);

  /* the control: in a colocated workspace, the save alone is taken and o runs */
  let r = await o('save-colocated', 'colocated\n', { colocate: true });
  assert.deepEqual([r.kind, r.made], ['done', 1], lastMessage());

  /* a git ref made before the host's read, the saved text the committed text: jj's read imports it in an operation
     on the pinned one, by the marked read, the working copy unchanged; it is no snapshot, so stale */
  r = await o('save-import', 'm\n', { colocate: true, hook: w => run(w, 'git', ['update-ref', 'refs/heads/zz-new', 'HEAD']) });
  assert.deepEqual([r.kind, r.made], ['stale', 0], lastMessage());
  assert.equal(head(r.w, 'description ++ " " ++ parents.map(|p| p.id()).join(",") ++ " " ++ snapshot'), `import git refs ${r.pinned} false`);
  assert.match(head(r.w, 'attributes'), /edwin-save-/);
  assert.equal(changeOf(r.w, '@'), r.at);

  /* another jj's operation (no snapshot) made before the host's: the host's snapshot is not on the pinned operation */
  r = await o('save-foreign', 'foreign\n', { hook: w => jj(w, 'bookmark', 'create', '--ignore-working-copy', '-r', '@-', 'fb') });
  assert.deepEqual([r.kind, r.made], ['stale', 0], lastMessage());
  assert.equal(head(r.w, 'snapshot'), 'true');

  /* another jj's snapshot whose command line holds the host's mark: it is not the host's command line */
  r = await o('save-copied', 'copied\n', { hook: (w, argv) => jj(w, 'op', 'log', '--limit', '1', '--no-graph', '-T', argv.find(a => a.includes('edwin-save-'))!) });
  assert.deepEqual([r.kind, r.made], ['stale', 0], lastMessage());
  assert.match(head(r.w, 'attributes'), /^args: jj --no-pager '--color=never' op log --limit 1 --no-graph -T 'if\(false, "edwin-save-/);

  /* the host's snapshot moving a bookmark on the working copy with it: not the working copy alone */
  r = await o('save-bookmark', 'bookmarked\n', { before: w => jj(w, 'bookmark', 'create', '-r', '@', 'on-wc') });
  assert.deepEqual([r.kind, r.made], ['stale', 0], lastMessage());
  assert.equal(head(r.w, 'snapshot'), 'true');
});

test('o names the files it offers to save, none in .git or .jj; while a jj fetch runs it is refused before asking; killing the view ends its question', async () => {
  const w = mkdir('named');
  jj(w, 'git', 'init');
  write(path.join(w, 'm.txt'), 'm\n');
  jj(w, 'describe', '-m', 'one');
  jj(w, 'new');
  const one = changeOf(w, '@-');
  const changed = (file: string) => { const b = from(path.join(w, file)); b.text += 'changed\n'; b.modified = true; return b; };
  write(path.join(w, 'n\tq.txt'), 'n\n');
  write(path.join(w, '.jj', 'note'), 'store\n');
  write(path.join(w, 'sub', '.git', 'note'), 'store\n');
  const bufs = ['m.txt', 'n\tq.txt', path.join('.jj', 'note'), path.join('sub', '.git', 'note')].map(changed);
  from(path.join(w, 'm.txt'));
  await keys('SPC g J');
  const log = E.current;
  onChange(one);
  const count = opCount(w), n = proc.calls.length;
  /* a jj fetch of this workspace runs: refused before anything is asked or saved */
  const busy: Map<string, string> = Vc.busy, root = fs.realpathSync(w);
  busy.set(root, 'jj git fetch');
  try { await keys('o'); } finally { busy.delete(root); }
  assert.equal(lastKind(), 'refused');
  assert.equal(lastMessage(), 'jj git fetch still runs in this repository; nothing done');
  assert.equal(E.prompt ?? null, null, 'nothing was asked');
  assert.equal(fs.readFileSync(path.join(w, 'm.txt'), 'utf8'), 'm\n', 'nothing saved');
  /* the question names the two files of the working copy, not the stores' */
  await keys('o');
  assert.equal(E.prompt, `Save m.txt, ${Vc.pathLabel('n\tq.txt')} before jj new? (y or n) `);
  /* killing the view ends the question: nothing saved, nothing written */
  L('kill-buffer', log);
  await until(() => E.prompt == null, 'the question to go');
  await Ed.whenIdle();
  assert.equal(lastKind(), 'cancelled');
  assert.equal(fs.readFileSync(path.join(w, 'm.txt'), 'utf8'), 'm\n', 'nothing saved');
  assert.deepEqual(ops(n, 'new'), []);
  assert.equal(opCount(w), count);
  /* many files: as many named as fit, the rest counted */
  const many = Array.from({ length: 30 }, (_, i) => `file-with-a-long-name-${String(i).padStart(2, '0')}.txt`);
  for (const f of many) write(path.join(w, f), 'x\n');
  jj(w, 'status'); // the files in the working copy before the log is read
  bufs.push(...many.map(changed));
  from(path.join(w, 'm.txt'));
  await keys('SPC g J');
  onChange(one);
  await keys('o');
  const q = E.prompt!;
  assert.match(q, /^Save m\.txt, .*, file-with-a-long-name-\d\d\.txt and \d+ more before jj new\? \(y or n\) $/);
  assert.ok(q.length < 300, q);
  await keys('n');
  assert.equal(lastKind(), 'done');
  for (const b of bufs) Ed.closeServerBuffer(b);
});

test('the save question escapes bidi and zero-width marks, cuts no escape or surrogate pair, quotes names that could pass for its words and leaves out .JJ and .Git', async () => {
  const w = mkdir('labels');
  jj(w, 'git', 'init');
  write(path.join(w, 'm.txt'), 'm\n');
  jj(w, 'describe', '-m', 'one');
  jj(w, 'new');
  const one = changeOf(w, '@-');
  const ask = async (names: string[]) => {
    for (const f of names) write(path.join(w, f), 'x\n');
    jj(w, 'status');
    const bufs = names.map(f => { const b = from(path.join(w, f)); b.text += 'changed\n'; b.modified = true; return b; });
    from(path.join(w, 'm.txt'));
    await keys('SPC g J');
    onChange(one);
    await keys('o');
    const q = E.prompt;
    await keys('n');
    assert.equal(lastKind(), 'done');
    for (const b of bufs) Ed.closeServerBuffer(b);
    return q;
  };
  assert.equal(await ask(['r\u200el\u200fm\u061cz\u200bw\ufeff.txt', 'x and 5 more', 'q"uote', path.join('.JJ', 'n'), path.join('sub', '.Git', 'n')]),
    'Save "q\\"uote", "x and 5 more", r\\u200el\\u200fm\\u061cz\\u200bw\\ufeff.txt before jj new? (y or n) ');
  assert.equal(await ask(['a'.repeat(198) + '\u{1F600}z']), `Save ${'a'.repeat(198)}… before jj new? (y or n) `);
  assert.equal(await ask(['b'.repeat(195) + '\u200e.txt']), `Save ${'b'.repeat(195)}… before jj new? (y or n) `);
});

test('a jj-split given a file target the change view issued for another change is refused: nothing written', async () => {
  ed.eval(`(define jj-test--file #f)
    (define (jj-test--split-held) (vc-write-run (current-buffer) 'jj-split (list (vc-write-target (current-buffer) 'change) jj-test--file) '()))`);
  await showChange(B);
  onLine('new file   b.txt');
  ed.eval(`(set! jj-test--file (vc-write-target (current-buffer) 'file))`);
  assert.notEqual(ed.eval('jj-test--file'), false);
  await showChange(C);
  onLine('new file   c.txt');
  const n = proc.calls.length, count = opCount(ws);
  const o = await Ed.callWithEditorIO(ed.L.intern('jj-test--split-held'), []);
  assert.equal((ed.L.call('vc-outcome-kind', [o]) as { name: string }).name, 'refused');
  assert.equal(ed.L.call('vc-outcome-text', [o]), 'Not a target this view issued in its current listing');
  assert.equal(E.current.mode, 'jj-change-mode', 'no message buffer');
  assert.deepEqual(ops(n, 'split'), []);
  assert.equal(opCount(ws), count);
});

test('a split message jj could not take as one argument is refused at finish and kept for the next S', async () => {
  jj(ws, 'new', '-m', 'two files', `change_id(${C})`);
  write(path.join(ws, 'x1.txt'), '1\n'); write(path.join(ws, 'x2.txt'), '2\n');
  jj(ws, 'status');
  const K = changeOf(ws, '@');
  jj(ws, 'new');
  await showChange(K);
  onLine('new file   x1.txt');
  const n = proc.calls.length;
  await keys('S');
  const b = await messageBuffer('*jj-split: ws*');
  b.text = 'nul \0 here\n';
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'jj split takes no NUL character in the description: remove it, then finish');
  assert.equal(E.current, b);
  assert.deepEqual(ops(n, 'split'), []);
  await keys('C-c C-k');
  await showChange(K);
  onLine('new file   x1.txt');
  await keys('S');
  await messageBuffer('*jj-split: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], 'nul \0 here\n');
  await keys('C-c C-k');
  jj(ws, 'abandon', `change_id(${K})`);
});

test('under the image\'s replay none of them starts anything', async () => {
  await showChange(B);
  const m = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => {
    /* Scheme that waits for its write: each runs as a command's task does. */
    for (const c of ['jj-rebase', 'jj-undo', 'jj-redo', 'jj-split']) ps.push(Ed.callWithEditorIO(ed.L.intern(c), []));
  });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, m, 'no child started');
});
