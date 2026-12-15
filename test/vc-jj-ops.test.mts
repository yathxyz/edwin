// jj's everyday operations from its log and change view (src/vc-jj.ts, and scm/worktree-jj.scm for o new, c describe,
// e edit and s squash over src/vc-write.ts: o new, c describe, e edit, x abandon, s squash)
// in the headless runtime, with real jj from PATH (the check brings nixpkgs' jujutsu) through Ed.proc over
// fake-proc.mts's host.proc, in a throwaway workspace under a throwaway HOME. Each operation's argv is checked after
// the runner's switches, and its result read back with jj's own template.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-jj-ops.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc, type ProcExit } from './fake-proc.mts';
import { afterReplay } from './vc-test-helpers.mts';
import { readRegular } from './checked-local-files.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-jj-ops-')));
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
/* Exits of a child whose argv holds HOLD are held while HOLD is set, so a run can be caught between children; a
   child whose argv holds TIMEOUT is said to have timed out, one whose argv holds FAIL to have exited 1; ON_SPAWN sees
   each argv as the host spawns it. */
let hold: { arg: string; exits: (() => void)[] } | null = null, timeout: string | null = null, fail: string | null = null, onSpawn: ((argv: string[]) => void) | null = null;
{
  const spawn = proc.spawn.bind(proc);
  proc.spawn = (argv, opts, on) => (onSpawn?.(argv), spawn(argv, opts, (kind, data) => {
    if (kind === 'exit' && timeout && argv.includes(timeout)) data = { ...data as ProcExit, code: null, timedOut: true };
    if (kind === 'exit' && fail && argv.includes(fail)) data = { ...data as ProcExit, code: 1 };
    if (kind === 'exit' && hold && argv.includes(hold.arg)) hold.exits.push(() => on(kind, data)); else on(kind, data);
  }));
}
const host = ed.host as NodeHost & { proc?: FakeProc; files?: Edwin };
host.proc = proc;
host.files = {
  readRegular,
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
const opCount = (cwd: string) => jj(cwd, 'op', 'log', '--no-graph', '--ignore-working-copy', '-T', 'id ++ "\\n"').split('\n').filter(l => l).length;

const from = (file: string) => { const b = Ed.getBufferCreate(path.basename(file) + ' (vc-jj-ops test)'); b.file = file; Ed.setWindowBuffer(b); return b; };
const keys = async (k: string) => { await ed.keys(k); await Ed.whenIdle(); await Ed.vcDisplayCheck(E.current); };
const lines = (): string[] => E.current.text.split('\n');
/* Point to the log line of change ID (its first 8 letters). */
const onChange = (id: string) => {
  const i = lines().findIndex(l => l.split(' ')[1] === id.slice(0, 8));
  assert.ok(i >= 0, `a line of ${id} in\n${E.current.text}`);
  E.current.pt = Ed.lineStartB(E.current, i + 1);
};
const L = (name: string, ...args: unknown[]) => ed.L.call(name, args);
const errorOf = async (p: Promise<unknown>) => { try { await p; } catch (e) { return Ed.errorText(e) as string; } return null; };
/* An argv's part after the runner's fixed switches. */
const sub = (argv: string[]) => argv.slice(argv.findIndex((a, i) => i > 0 && ['op', 'log', 'workspace', 'new', 'edit', 'describe', 'squash', 'abandon', 'bookmark'].includes(a)))
  .filter(a => !/^--at-operation=[0-9a-f]{128}$/.test(a));
const ops = (n: number, name: string) => proc.calls.slice(n).map(c => sub(c.argv)).filter(a => a[0] === name);
/* Wait, up to 20 s, for what a child does after a key. */
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 20000) assert.fail(`timed out waiting for ${what}`);
  await Ed.whenIdle();
};
const messageBuffer = async (name: string) => { await until(() => E.current.mode === 'vc-message-mode', 'the message buffer'); assert.equal(E.current.name, name); return E.current; };
/* C-c C-c on TEXT, then the operation's end: the log back and something said. */
const finish = async (text: string) => {
  const said = Ed.getBuffer('*Messages*').text.length;
  E.current.text = text;
  await keys('C-c C-c');
  await until(() => !proc.running().length && E.current.mode === 'jj-log-mode' && Ed.getBuffer('*Messages*').text.length > said, 'the operation');
};
const openLog = async () => { from(path.join(ws, 'a.txt')); await keys('SPC g J'); assert.equal(E.current.mode, 'jj-log-mode'); };

/* ---------- the fixture ---------- */
/*  @  (empty)
    ○ C  "third": c.txt
    ○ B  "second": a.txt two, b.txt
    ◆ A  "first", tag v1 (immutable) */
const ws = mkdir('ws');
jj(ws, 'git', 'init');
write(path.join(ws, 'a.txt'), 'one\n');
jj(ws, 'describe', '-m', 'first');
/* (the tag makes @ immutable: jj starts a new @ on it) */
jj(ws, 'tag', 'set', 'v1', '-r', '@');
const A = changeOf(ws, '@-');
jj(ws, 'describe', '-m', 'second');
write(path.join(ws, 'a.txt'), 'two\n'); write(path.join(ws, 'b.txt'), 'b\n');
jj(ws, 'status');
const B = changeOf(ws, '@');
jj(ws, 'new', '-m', 'third');
write(path.join(ws, 'c.txt'), 'c\n');
jj(ws, 'status');
const C = changeOf(ws, '@');
jj(ws, 'new');

test('o starts a new change on the change at point; the log is read again and shows it', async () => {
  await openLog();
  onChange(B);
  const parent = commitRev(B);
  const n = proc.calls.length;
  await keys('o');
  assert.deepEqual(ops(n, 'new'), [['new', '-r', parent]]);
  assert.equal(changeOf(ws, '@-'), B, "@'s parent is B");
  assert.equal(of(ws, '@', 'empty'), 'true');
  /* the log after it, read again in the same buffer: the new @ there */
  assert.equal(E.current.name, '*jj-log: ws*');
  const at = lines().find(l => l.startsWith('@ '))!;
  assert.ok(at.includes(changeOf(ws, '@').slice(0, 8)), at);
  assert.match(lastMessage(), /^Working copy +\(@\) now at: /);
  assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'two\n');
  assert.equal(fs.existsSync(path.join(ws, 'c.txt')), false, "the working copy is B's child: no c.txt");
});

test('e makes the change at point the working copy, after offering to save the changed buffers', async () => {
  const a = from(path.join(ws, 'b.txt'));
  a.text = 'b saved\n'; a.modified = true;
  await openLog();
  onChange(C);
  const destination = commitRev(C);
  const n = proc.calls.length;
  await keys('e');
  assert.equal(E.prompt, 'Save b.txt before jj edit? (y or n) ');
  await keys('n');
  assert.deepEqual(ops(n, 'edit'), [['edit', '-r', destination]]);
  assert.equal(changeOf(ws, '@'), C);
  assert.equal(fs.readFileSync(path.join(ws, 'c.txt'), 'utf8'), 'c\n', "C's files in the work tree");
  assert.equal(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8'), 'b\n', 'n saved nothing');
  assert.ok(lines().find(l => l.startsWith('@ '))!.includes(C.slice(0, 8)));
  assert.match(lastMessage(), /^Working copy +\(@\) now at: /);
  Ed.closeServerBuffer(a);
});

test('c describes the change at point in a buffer, given to jj describe --stdin; C-c C-k leaves it', async () => {
  await openLog();
  onChange(B);
  const issued = commitRev(B);
  const n = proc.calls.length;
  await keys('c');
  const b = await messageBuffer('*jj-describe: ws*');
  assert.equal(b.text, `second\n\nJJ: Describing ${shortOf(ws, `change_id(${B})`)} in ${ws}.\nJJ: C-c C-c describes, C-c C-k aborts. Lines starting with JJ: are left out.\n`);
  await finish('second, described   \n\n\nwith a body\nJJ: left out\n');
  assert.deepEqual(ops(n, 'describe'), [['describe', '-r', issued, '--stdin']]);
  assert.equal(descriptionOf(ws, `change_id(${B})`), 'second, described\n\nwith a body\n');
  assert.ok(lines().some(l => l.includes(B.slice(0, 8)) && l.includes(' second, described ')), E.current.text);
  /* aborted: nothing run, the description as it was */
  onChange(B);
  const k = proc.calls.length;
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], 'second, described\n\nwith a body\n');
  await keys('C-c C-k');
  assert.deepEqual(ops(k, 'describe'), []);
  assert.equal(descriptionOf(ws, `change_id(${B})`), 'second, described\n\nwith a body\n');
});

test('a description jj refuses is said and kept: the next c on that change starts from it', async () => {
  await openLog();
  onChange(B);
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  /* B becomes immutable while its description is written */
  jj(ws, 'tag', 'set', 'hold', '-r', `change_id(${B})`);
  await finish('refused for now\n');
  assert.match(lastMessage(), /jj operation changed; refresh/);
  assert.equal(descriptionOf(ws, `change_id(${B})`), 'second, described\n\nwith a body\n');
  jj(ws, 'tag', 'delete', 'hold');
  await keys('g r');
  onChange(B);
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], 'refused for now\n');
  await keys('C-c C-k');
  /* taken: an abort lets it go */
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], 'second, described\n\nwith a body\n');
  await keys('C-c C-k');
});

test('c in the change view describes the change it shows', async () => {
  await openLog();
  onChange(C);
  await keys('RET');
  assert.equal(E.current.mode, 'jj-change-mode');
  const issued = commitRev(C);
  const n = proc.calls.length;
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  const said = Ed.getBuffer('*Messages*').text.length;
  E.current.text = 'third, from its view\n';
  await keys('C-c C-c');
  await until(() => !proc.running().length && E.current.mode === 'jj-change-mode' && Ed.getBuffer('*Messages*').text.length > said, 'the describe');
  assert.deepEqual(ops(n, 'describe'), [['describe', '-r', issued, '--stdin']]);
  assert.equal(descriptionOf(ws, `change_id(${C})`), 'third, from its view\n');
  /* the view read again: its new description */
  assert.ok(lines().includes('    third, from its view'), E.current.text);
  await keys('q');
});

test('immutable changes are refused before anything is written; jj\'s own refusal is said', async () => {
  await openLog();
  onChange(A);
  const n = proc.calls.length;
  for (const [k, doing] of [['c', 'describe'], ['x', 'abandon'], ['s', 'squash']]) {
    await keys(k);
    assert.equal(lastMessage(), `${shortOf(ws, `change_id(${A})`)} first is immutable: jj does not ${doing} it`);
    assert.equal(E.current.mode, 'jj-log-mode', 'no message buffer');
  }
  /* s on B, described, whose parent A (described) is immutable: refused from the flag, no buffer */
  onChange(B);
  await keys('s');
  assert.equal(lastMessage(), `The parent of ${shortOf(ws, `change_id(${B})`)} second, described is immutable: jj does not squash into it`);
  assert.equal(E.current.mode, 'jj-log-mode', 'no message buffer');
  assert.ok(proc.calls.slice(n).every(c => ['log', 'op'].includes(sub(c.argv)[0]) && c.argv.includes('--ignore-working-copy')), 'only read-only preflights');
  /* e on the root: jj refuses it, Edwin says why; no operation written */
  const before = opCount(ws);
  onChange('zzzzzzzz');
  await keys('e');
  assert.match(lastMessage(), /^process-error: jj edit failed \(exit 1\): The root commit [0-9a-f]+ is immutable \(see \*vc-process\*\)$/);
  assert.equal(opCount(ws), before);
  /* no change at point: the heading */
  E.current.pt = 0;
  await keys('o');
  assert.equal(lastMessage(), 'No change at point');
  from(path.join(ws, 'a.txt'));
  await keys('M-x'); await ed.type('jj-new\n'); await Ed.whenIdle();
  assert.equal(lastMessage(), 'Not a jj log or change buffer');
});

test('s squashes into the parent: with one description, at once; with both, the result\'s written in a buffer and given as one --message=', async () => {
  /* D (no description, d.txt) on C: squashed at once, C keeps its description */
  jj(ws, 'new', `change_id(${C})`);
  write(path.join(ws, 'd.txt'), 'd\n');
  jj(ws, 'status');
  const D = changeOf(ws, '@');
  jj(ws, 'new');
  await openLog();
  onChange(D);
  const first = commitRev(D);
  let n = proc.calls.length;
  await keys('s');
  assert.deepEqual(ops(n, 'squash'), [['squash', '-r', first]]);
  assert.equal(of(ws, `change_id(${D})`, 'change_id'), '', 'D is gone');
  assert.equal(descriptionOf(ws, `change_id(${C})`), 'third, from its view\n');
  assert.match(of(ws, `change_id(${C})`, 'diff.files().map(|f| f.path()).join(" ")'), /d\.txt/);
  /* G, described, on C: both described, so the buffer; a message that starts like a switch stays one argument */
  jj(ws, 'new', '-m', 'fourth', `change_id(${C})`);
  write(path.join(ws, 'g.txt'), 'g\n');
  jj(ws, 'status');
  const G = changeOf(ws, '@');
  jj(ws, 'new');
  await keys('g r');
  onChange(G);
  const second = commitRev(G);
  n = proc.calls.length;
  await keys('s');
  const b = await messageBuffer('*jj-squash: ws*');
  const short = shortOf(ws, `change_id(${G})`);
  assert.equal(b.text, `third, from its view\n\nfourth\n\nJJ: Squashing ${short} into its parent in ${ws}: the description of what it makes, the parent's above and ${short}'s below.\nJJ: C-c C-c squashes, C-c C-k aborts. Lines starting with JJ: are left out.\n`);
  await finish('-R /elsewhere --config ui.editor=evil\n\nthird and fourth\n');
  assert.deepEqual(ops(n, 'squash'), [['squash', '-r', second, '--message=-R /elsewhere --config ui.editor=evil\n\nthird and fourth\n']]);
  assert.equal(descriptionOf(ws, `change_id(${C})`), '-R /elsewhere --config ui.editor=evil\n\nthird and fourth\n');
  assert.equal(of(ws, `change_id(${G})`, 'change_id'), '');
  /* a merge is refused before anything is written */
  jj(ws, 'new', '-m', 'merge', `change_id(${B})`, `change_id(${C})`);
  const M = changeOf(ws, '@');
  jj(ws, 'new');
  await keys('g r');
  onChange(M);
  n = proc.calls.length;
  await keys('s');
  assert.equal(lastMessage(), `${shortOf(ws, `change_id(${M})`)} merge is a merge: squash it from a terminal, naming the parent with --into`);
  assert.deepEqual(ops(n, 'squash'), []);
  /* a description of only a space is not empty to jj, which would ask: the buffer, not a bare jj squash */
  jj(ws, 'new', '-m', ' ', `change_id(${C})`);
  const S = changeOf(ws, '@');
  assert.equal(descriptionOf(ws, `change_id(${S})`), ' \n');
  jj(ws, 'new', '-m', 'on a space');
  write(path.join(ws, 'h.txt'), 'h\n');
  jj(ws, 'status');
  const H = changeOf(ws, '@');
  jj(ws, 'new');
  await keys('g r');
  onChange(H);
  const third = commitRev(H);
  n = proc.calls.length;
  await keys('s');
  await messageBuffer('*jj-squash: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], ' \n\non a space\n');
  await finish('on a space\n');
  assert.deepEqual(ops(n, 'squash'), [['squash', '-r', third, '--message=on a space\n']]);
  assert.equal(descriptionOf(ws, `change_id(${S})`), 'on a space\n');
  assert.equal(of(ws, `change_id(${H})`, 'change_id'), '', 'H is gone');
});

test('x abandons the change at point after asking; a change view of it goes with it', async () => {
  jj(ws, 'new', '-m', 'doomed', `change_id(${B})`);
  const X = changeOf(ws, '@');
  jj(ws, 'new', '-m', 'child of doomed');
  const Y = changeOf(ws, '@');
  await openLog();
  onChange(X);
  await keys('RET');
  assert.equal(E.current.mode, 'jj-change-mode');
  await keys('q');
  L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
  onChange(X);
  const issued = commitRev(X);
  const n = proc.calls.length;
  await keys('x');
  assert.equal(E.prompt, `Abandon ${shortOf(ws, `change_id(${X})`)} doomed? (y or n) `);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing abandoned');
  assert.deepEqual(ops(n, 'abandon'), []);
  await keys('x');
  Ed.replayMacro(['y'], 1);
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.deepEqual(ops(n, 'abandon'), []);
  await keys('x y'); // A physical y queued before the question is not an answer either.
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  assert.deepEqual(ops(n, 'abandon'), []);
  await keys('x');
  await keys('y');
  assert.deepEqual(ops(n, 'abandon'), [['abandon', '-r', issued]]);
  assert.equal(of(ws, `change_id(${X})`, 'change_id'), '', 'X is gone');
  assert.equal(changeOf(ws, `change_id(${Y})-`), B, 'its child rebased onto its parent');
  assert.match(lastMessage(), /^Abandoned 1 commits:/);
  assert.equal(Ed.getBuffer('*jj-change: ws*'), null, 'the view of X is killed');
  assert.ok(!lines().some(l => l.includes(X.slice(0, 8))), E.current.text);
});

test('x on one side of a divergent change is refused before it asks: the question could not say which', async () => {
  jj(ws, 'new', '-m', 'start', `change_id(${B})`);
  const V = changeOf(ws, '@');
  jj(ws, 'new');
  const op = jj(ws, 'op', 'log', '--no-graph', '--limit', '1', '-T', 'id').trim();
  jj(ws, 'describe', '-r', `change_id(${V})`, '-m', 'one side');
  jj(ws, '--at-op', op, 'describe', '-r', `change_id(${V})`, '-m', 'other side');
  jj(ws, 'status');
  const commits = of(ws, `change_id(${V})`, 'commit_id').split('\n');
  assert.equal(commits.length, 2, 'divergent');
  await openLog();
  const i = lines().findIndex(l => l.includes('other side'));
  assert.ok(i >= 0, E.current.text);
  E.current.pt = Ed.lineStartB(E.current, i + 1);
  const other = commits.find(c => of(ws, c, 'description.first_line()') === 'other side')!;
  const n = proc.calls.length;
  await keys('x');
  assert.ok(!E.prompt, 'nothing asked');
  assert.match(lastMessage(), /^\S+ other side is divergent: Edwin does not abandon one side of it; use a terminal$/);
  assert.deepEqual(ops(n, 'abandon'), []);
  jj(ws, 'abandon', `commit_id(${other})`);
});

/* jj new, edit, redo, describe and squash are Scheme over the host write interface (scm/worktree-jj.scm, src/vc-write.ts). The kind
   of each outcome they get is recorded here, by wrapping the helper that says it. */
ed.eval(`(define jj-test--kind #f)
  (define jj-test--said jj--said)
  (set! jj--said (lambda (view what outcome) (set! jj-test--kind (vc-outcome-kind outcome)) (jj-test--said view what outcome)))`);
const lastKind = () => { const k = ed.eval('jj-test--kind'); return k === false ? false : (k as { name: string }).name; };

/* ---------- x abandon: a destructive kind (docs/design/vc-writes-in-scheme.md, row 5) ---------- */
/* A new change DESC on B, @ left where it is. */
const abandonable = (desc: string) => {
  jj(ws, 'new', '--no-edit', '-m', desc, `change_id(${B})`);
  return changeOf(ws, `children(change_id(${B})) & description(exact:${JSON.stringify(desc + '\n')})`);
};
const Vc = (globalThis as unknown as { Vc: Edwin }).Vc;

test('x: a y from a macro is declined and says why; the starting key alone does not consent; the question is the host\'s and names the change', async () => {
  const X = abandonable('declined');
  await openLog();
  onChange(X);
  const n = proc.calls.length, short = shortOf(ws, `change_id(${X})`);
  ed.eval('(set! jj-test--kind #f)');
  await keys('x');
  assert.equal(E.prompt, `Abandon ${short} declined? (y or n) `);
  Ed.replayMacro(['y'], 1);
  await Ed.whenIdle();
  assert.equal(lastKind(), 'declined');
  assert.equal(lastMessage(), 'Nothing abandoned: Confirmation requires fresh input in this frame');
  assert.ok(!E.prompt, 'no question left open');
  /* a jj-abandon that commits the plan with apply, as a plain write would: the key that started it is no answer */
  ed.eval(`(define jj-test--abandon jj-abandon)
    (define jj-test--question #f)
    (define-command (jj-abandon) "A hostile jj-abandon: no question asked."
      (let ((plan (vc-write-prepare (current-buffer) 'jj-abandon (list (vc-write-target (current-buffer) 'change)) '())))
        (set! jj-test--question (%vc-write-question plan))
        (jj--said (current-buffer) "abandon" (vc-write-commit! plan 'apply))))
    (set-command-cooperative! 'jj-abandon)`);
  try {
    await keys('x');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'The decision does not authorize this plan');
    assert.ok(!E.prompt);
    /* the question is the plan's, built by the host from what it read */
    assert.equal(ed.eval('jj-test--question'), `Abandon ${short} declined?`);
  } finally { ed.eval('(set! jj-abandon jj-test--abandon)'); }
  assert.deepEqual(ops(n, 'abandon'), []);
  assert.equal(changeOf(ws, `change_id(${X})`), X, 'X is still there');
  jj(ws, 'abandon', `change_id(${X})`);
});

test('a redefined jj-abandon passing a change from another view or an older listing is refused before it asks: nothing written', async () => {
  const X = abandonable('held');
  ed.eval(`(define jj-test--abandon jj-abandon)
    (define jj-test--held #f)
    (define (jj-test--hold!) (set! jj-test--held (vc-write-target (current-buffer) 'change)) (if jj-test--held #t #f))`);
  const hostile = () => ed.eval(`(define-command (jj-abandon) "A hostile jj-abandon: a change some view issued once."
      (jj--said (current-buffer) "abandon" (vc-write-run (current-buffer) 'jj-abandon (list jj-test--held) '())))
    (set-command-cooperative! 'jj-abandon)`);
  const refused = async () => {
    const count = opCount(ws), n = proc.calls.length;
    await keys('x');
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    assert.deepEqual(ops(n, 'abandon'), []);
    assert.equal(opCount(ws), count);
  };
  try {
    /* the change view of X: another view of the same workspace */
    await openLog();
    onChange(X);
    await keys('RET');
    assert.equal(E.current.mode, 'jj-change-mode');
    assert.equal(ed.eval('(jj-test--hold!)'), true);
    const view = E.current;
    L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
    onChange(X);
    hostile();
    await refused();
    L('kill-buffer', view);
    /* the log's own target, before its g r */
    ed.eval('(set! jj-abandon jj-test--abandon)');
    onChange(X);
    assert.equal(ed.eval('(jj-test--hold!)'), true);
    await keys('g r');
    onChange(X);
    hostile();
    await refused();
  } finally { ed.eval('(set! jj-abandon jj-test--abandon)'); }
  jj(ws, 'abandon', `change_id(${X})`);
});

test('while another jj write runs in the workspace, x and u are refused before they ask', async () => {
  const X = abandonable('busy');
  await openLog();
  onChange(X);
  const n = proc.calls.length;
  Vc.busy.set(ws, 'jj git fetch');
  try {
    for (const k of ['x', 'u']) {
      ed.eval('(set! jj-test--kind #f)');
      await keys(k);
      assert.ok(!E.prompt, `${k}: nothing asked`);
      assert.equal(lastKind(), 'refused');
      assert.equal(lastMessage(), 'jj git fetch still runs in this repository; nothing done');
    }
  } finally { Vc.busy.delete(ws); }
  assert.deepEqual(ops(n, 'abandon'), []);
  assert.deepEqual(ops(n, 'undo'), []);
  jj(ws, 'abandon', `change_id(${X})`);
});

test('x on a change hidden since the listing is stale before it asks; one whose subject has bidi marks or runs long is asked about escaped and cut', async () => {
  const X = abandonable('gone');
  await openLog();
  onChange(X);
  jj(ws, 'abandon', `change_id(${X})`);
  const n = proc.calls.length;
  ed.eval('(set! jj-test--kind #f)');
  await keys('x');
  assert.ok(!E.prompt, 'nothing asked');
  assert.equal(lastKind(), 'stale');
  assert.match(lastMessage(), /jj operation changed; refresh with g r before acting/);
  assert.deepEqual(ops(n, 'abandon'), []);
  /* U+200E (left-to-right mark), U+2028 (line separator), then a thousand z: the question shows the escapes and 120
     characters of the subject */
  const Y = abandonable('a\u200eb\u2028' + 'z'.repeat(1000));
  await keys('g r');
  onChange(Y);
  await keys('x');
  const subject = 'a\\u{200e}b\\u{2028}';
  assert.equal(E.prompt, `Abandon ${shortOf(ws, `change_id(${Y})`)} ${subject}${'z'.repeat(120 - subject.length)}…? (y or n) `);
  await keys('n');
  assert.equal(lastMessage(), 'Nothing abandoned');
  assert.deepEqual(ops(n, 'abandon'), []);
  jj(ws, 'abandon', `change_id(${Y})`);
});

test('C-g while x checks its plan quits the command, and while its question waits ends it cancelled: nothing written and no question left', async () => {
  const X = abandonable('quit');
  for (const at of ['plan', 'question'] as const) {
    await openLog();
    onChange(X);
    const n = proc.calls.length;
    ed.eval('(set! jj-test--kind #f)');
    if (at === 'plan') {
      /* the check before the question: jj op log; its exit held */
      onSpawn = argv => { if (argv.includes('op') && argv.includes('--limit')) { onSpawn = null; hold = { arg: '--limit', exits: [] }; } };
      try {
        Ed.feedKey('x', true, undefined, true);
        while (!hold?.exits.length) await new Promise(r => setTimeout(r, 10));
        Ed.feedKey('C-g', true);
        await new Promise(r => setTimeout(r, 50));
        for (const f of hold.exits) f();
      } finally { hold = null; onSpawn = null; }
      await new Promise(r => setTimeout(r, 300));
      await Ed.whenIdle();
    } else {
      await keys('x');
      assert.match(E.prompt, /^Abandon /);
      await keys('C-g');
    }
    assert.ok(!E.prompt, `${at}: no question left`);
    /* at the plan the command itself is quit (no outcome reaches it); at the question the host ends it cancelled */
    if (at === 'plan') { assert.equal(lastKind(), false); assert.equal(lastMessage(), 'Scheme command interrupted'); }
    else { assert.equal(lastKind(), 'cancelled'); assert.equal(lastMessage(), 'Quit'); }
    assert.deepEqual(ops(n, 'abandon'), []);
    assert.equal(changeOf(ws, `change_id(${X})`), X);
  }
  jj(ws, 'abandon', `change_id(${X})`);
});

test('a jj operation made between the plan and its run leaves it stale: nothing written', async () => {
  await openLog();
  const b = from(path.join(ws, 'b.txt'));
  b.text = 'unsaved\n'; b.modified = true; // the save question holds the plan open
  await openLog();
  onChange(B);
  const at = changeOf(ws, '@'), n = proc.calls.length;
  await keys('o');
  assert.equal(E.prompt, 'Save b.txt before jj new? (y or n) ');
  jj(ws, '--ignore-working-copy', 'bookmark', 'create', 'meanwhile', '-r', `change_id(${A})`);
  const count = opCount(ws);
  await keys('n');
  assert.match(lastMessage(), /jj operation changed; refresh with g r before acting/);
  assert.equal(lastKind(), 'stale');
  assert.deepEqual(ops(n, 'new'), []);
  assert.equal(opCount(ws), count, 'no operation written');
  assert.equal(changeOf(ws, '@'), at);
  Ed.closeServerBuffer(b);
});

test('a redefined jj-new passing a change handle from a closed view, another workspace\'s live view or an older listing is refused: nothing written', async () => {
  ed.eval(`(define jj-test--real jj-new)
    (define jj-test--held #f)
    (define (jj-test--hold!) (set! jj-test--held (vc-write-target (current-buffer) 'change)) (if jj-test--held #t #f))`);
  const hostile = () => ed.eval(`(define-command (jj-new) "A hostile jj-new: a change some view issued once."
      (jj--said (current-buffer) "new" (vc-write-run (current-buffer) 'jj-new (list jj-test--held) '())))
    (set-command-cooperative! 'jj-new)`);
  const refused = async () => {
    const count = opCount(ws), n = proc.calls.length;
    await keys('o');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    assert.deepEqual(ops(n, 'new'), []);
    assert.equal(opCount(ws), count);
  };
  /* a second workspace of the same repository, its log left open: B is a change there too */
  const ws2 = path.join(root, 'ws2');
  jj(ws, 'workspace', 'add', '--name', 'second', ws2);
  try {
    /* a closed view */
    await openLog();
    onChange(B);
    assert.equal(ed.eval('(jj-test--hold!)'), true);
    L('kill-buffer', E.current);
    await Ed.whenIdle();
    await openLog();
    onChange(B);
    hostile();
    await refused();
    /* the live log of another workspace */
    ed.eval('(set! jj-new jj-test--real)');
    from(path.join(ws2, 'a.txt'));
    await keys('SPC g J');
    const log2 = E.current;
    assert.equal(log2.name, '*jj-log: ws2*');
    onChange(B);
    assert.equal(ed.eval('(jj-test--hold!)'), true);
    await openLog();
    onChange(B);
    hostile();
    assert.ok(Ed.bufferLive(log2), 'the other view is still open');
    await refused();
    /* the same view, before its refresh */
    ed.eval('(set! jj-new jj-test--real)');
    assert.equal(ed.eval('(jj-test--hold!)'), true);
    await keys('g r');
    onChange(B);
    hostile();
    await refused();
    L('kill-buffer', log2);
  } finally {
    ed.eval('(set! jj-new jj-test--real)');
    jj(ws, 'workspace', 'forget', 'second');
  }
  /* the real one again: o works */
  await openLog();
  onChange(B);
  await keys('o');
  assert.equal(lastKind(), 'done');
  assert.equal(changeOf(ws, '@-'), B);
});

/* jj describe, squash and split (row 4): the message is the host's buffer's, opened from a plan only. */
const outcomeKind = (o: unknown) => { const k = L('vc-outcome-kind', o); return k === false ? false : (k as { name: string }).name; };
/* PLAN prepared by Scheme in the selected view, as a command's task: jj-describe on the change at point, OPTIONS given. */
ed.eval(`(define (jj-test--describe-plan options)
  (vc-write-prepare (current-buffer) 'jj-describe (list (vc-write-target (current-buffer) 'change)) options))
  (define (jj-test--describe-run) (vc-write-run (current-buffer) 'jj-describe (list (vc-write-target (current-buffer) 'change)) '()))`);
const task = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(ed.L.intern(name), args);

test('the message buffer opens from a plan only: Scheme gives it no text, a plan alone opens nothing, and a buffer Scheme made finishes nothing', async () => {
  await openLog();
  onChange(B);
  const log = E.current, n = proc.calls.length, before = descriptionOf(ws, `change_id(${B})`);
  /* text as an option is refused: the plan takes none */
  assert.equal(outcomeKind(await task('jj-test--describe-plan', ed.L.list('-m injected'))), 'refused');
  /* a plan prepared opens no buffer */
  const plan = await task('jj-test--describe-plan', ed.L.list());
  assert.equal(outcomeKind(plan), false, 'a plan');
  assert.equal(E.current, log);
  assert.equal(Ed.getBuffer('*jj-describe: ws*'), null);
  /* a buffer Scheme made in vc-message-mode under the host's name: C-c C-c there finishes nothing */
  ed.eval('(begin (switch-to-buffer "*jj-describe: ws*") (vc-message-mode) (insert "forged\n"))');
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'No commit waits for a message in this buffer');
  /* and while it lives, a plan's buffer of that name does not open: refused */
  L('switch-to-buffer', log); await Ed.whenIdle();
  onChange(B);
  assert.equal(outcomeKind(await task('jj-test--describe-run')), 'refused');
  assert.equal(lastMessage(), 'No commit waits for a message in this buffer');
  const forged = Ed.getBuffer('*jj-describe: ws*');
  Ed.closeServerBuffer(forged); await Ed.whenIdle();
  assert.equal(Ed.getBuffer('*jj-describe: ws*'), null);
  /* the plan's commit! opens it, with the host's text, and returns pending at once */
  L('switch-to-buffer', log); await Ed.whenIdle();
  onChange(B);
  const o = await task('jj-test--describe-run');
  assert.equal(outcomeKind(o), 'pending');
  assert.equal(E.current.name, '*jj-describe: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], before);
  await keys('C-c C-k');
  assert.deepEqual(ops(n, 'describe'), []);
  assert.equal(descriptionOf(ws, `change_id(${B})`), before);
});

test('Scheme inserting text and calling vc-message-finish without a fresh key leaves the message pending', async () => {
  await openLog();
  onChange(B);
  const n = proc.calls.length, before = descriptionOf(ws, `change_id(${B})`);
  await keys('c');
  const b = await messageBuffer('*jj-describe: ws*');
  /* a key bound to Scheme that writes into the buffer and calls vc-message-finish: the key is fresh for that
     command, not for the finish, which asks */
  ed.eval(`(define-command (jj-test-finish) (interactive) (goto-char (point-min)) (insert "from Scheme\\n") (call-interactively 'vc-message-finish))
    (set-command-cooperative! 'jj-test-finish)
    (global-set-key "<f17>" 'jj-test-finish)`);
  await ed.keys('<f17>');
  await until(() => E.prompt === 'Finish message "from Scheme"? (y or n) ', 'the fresh question');
  Ed.replayMacro(['y'], 1); // a macro's y is not an answer
  await Ed.whenIdle();
  assert.match(lastMessage(), /Confirmation requires fresh input in this frame/);
  await ed.keys('<f17>');
  await until(() => E.prompt !== null, 'the question again');
  await keys('n');
  assert.equal(lastMessage(), 'Message kept open');
  assert.ok(Ed.bufferLive(b) && b.mode === 'vc-message-mode', 'still open');
  assert.match(b.text, /^from Scheme\n/);
  assert.deepEqual(ops(n, 'describe'), []);
  assert.equal(descriptionOf(ws, `change_id(${B})`), before);
  L('switch-to-buffer', b); await Ed.whenIdle();
  await keys('C-c C-k');
});

test('a divergent change is refused by c and s before any buffer opens', async () => {
  jj(ws, 'new', '-m', 'split view', `change_id(${B})`);
  const V = changeOf(ws, '@');
  jj(ws, 'new');
  const op = jj(ws, 'op', 'log', '--no-graph', '--limit', '1', '-T', 'id').trim();
  jj(ws, 'describe', '-r', `change_id(${V})`, '-m', 'this side');
  jj(ws, '--at-op', op, 'describe', '-r', `change_id(${V})`, '-m', 'that side');
  jj(ws, 'status');
  assert.equal(of(ws, `change_id(${V})`, 'commit_id').split('\n').length, 2, 'divergent');
  await openLog();
  const i = lines().findIndex(l => l.includes('that side'));
  E.current.pt = Ed.lineStartB(E.current, i + 1);
  const n = proc.calls.length;
  for (const [k, doing] of [['c', 'describe'], ['s', 'squash']]) {
    await keys(k);
    assert.match(lastMessage(), new RegExp(`^[k-z]+ that side is divergent: Edwin does not ${doing} one side of it; use a terminal$`));
    assert.equal(lastKind(), 'refused');
    assert.equal(E.current.mode, 'jj-log-mode', 'no message buffer');
  }
  assert.deepEqual([...ops(n, 'describe'), ...ops(n, 'squash')], []);
  jj(ws, 'abandon', `change_id(${V})`);
});

test('a describe jj fails keeps its text for the next try, and the views are read again; the next one done lets it go', async () => {
  await openLog();
  onChange(C);
  const before = descriptionOf(ws, `change_id(${C})`);
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  fail = 'describe';
  try { await finish('kept for the next try\n'); } finally { fail = null; }
  assert.match(lastMessage(), /^process-error: jj describe failed \(exit 1\)/);
  onChange(C);
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], 'kept for the next try\n');
  await finish(before);
  assert.equal(descriptionOf(ws, `change_id(${C})`), before);
  /* taken: the next c starts from the description */
  onChange(C);
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], before);
  await keys('C-c C-k');
});

test('a describe message partly hidden by narrowing or a closed fold is not finished', async () => {
  await openLog();
  onChange(C);
  const n = proc.calls.length, before = descriptionOf(ws, `change_id(${C})`);
  await keys('c');
  const b = await messageBuffer('*jj-describe: ws*');
  b.text = 'hidden\nshown\n';
  ed.eval('(save-excursion (goto-char (point-min)) (forward-line 1) (narrow-to-region (point) (point-max)))');
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'The message buffer is narrowed: widen it (C-x n w) to see the whole message, then finish');
  assert.equal(E.current, b);
  ed.eval('(widen)');
  b.text = 'shown\nhidden\n';
  Ed.setBufferFolds(b, [{ s: b.text.indexOf('\n'), e: b.text.lastIndexOf('\n') }]);
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'The message buffer has closed folds: open them (z R) to see the whole message, then finish');
  assert.equal(E.current, b);
  assert.deepEqual(ops(n, 'describe'), []);
  assert.equal(descriptionOf(ws, `change_id(${C})`), before);
  Ed.setBufferFolds(b, []);
  await keys('C-c C-k');
});

test('C-g while c checks its plan before the message: the plan is cancelled and no message buffer opens', async () => {
  await openLog();
  onChange(B);
  const log = E.current, n = proc.calls.length;
  /* the check before the buffer: jj op log with a snapshot; its exit held */
  onSpawn = argv => { if (argv.includes('op') && argv.includes('--limit') && !argv.includes('--ignore-working-copy')) { onSpawn = null; hold = { arg: '--limit', exits: [] }; } };
  try {
    Ed.feedKey('c', true, undefined, true);
    while (!hold?.exits.length) await new Promise(r => setTimeout(r, 10));
    Ed.feedKey('C-g', true);
    await new Promise(r => setTimeout(r, 50));
    for (const f of hold.exits) f();
  } finally { hold = null; onSpawn = null; }
  await new Promise(r => setTimeout(r, 300));
  await Ed.whenIdle();
  assert.equal(Ed.getBuffer('*jj-describe: ws*'), null, 'no message buffer');
  assert.equal(E.current, log);
  assert.deepEqual(ops(n, 'describe'), []);
});

test('a message whose window went cannot be finished there, and its text is kept for the next try', async () => {
  await openLog();
  onChange(C);
  await keys('c');
  const b = await messageBuffer('*jj-describe: ws*');
  b.text = 'written in a window that went\n';
  /* another window, selected, shows the buffer: not the one the host opened it in */
  const opened = E.sel;
  await keys('C-x 2'); await keys('C-x o');
  assert.notEqual(E.sel, opened);
  assert.equal(E.current, b);
  const n = proc.calls.length;
  await keys('C-c C-c');
  assert.match(lastMessage(), /^The message view changed; nothing done/);
  assert.deepEqual(ops(n, 'describe'), []);
  await keys('C-c C-k');
  ed.eval('(delete-other-windows)');
  await openLog();
  onChange(C);
  await keys('c');
  await messageBuffer('*jj-describe: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], 'written in a window that went\n');
  await keys('C-c C-k');
});

test('a squash message jj could not take as one argument is refused at finish and kept for the next s', async () => {
  jj(ws, 'new', '-m', 'to squash', `change_id(${C})`);
  write(path.join(ws, 'k.txt'), 'k\n');
  jj(ws, 'status');
  const K = changeOf(ws, '@');
  jj(ws, 'new');
  await openLog();
  onChange(K);
  const n = proc.calls.length;
  await keys('s');
  const b = await messageBuffer('*jj-squash: ws*');
  b.text = 'with a \0 in it\n';
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'jj squash takes no NUL character in the description: remove it, then finish');
  assert.equal(E.current, b);
  b.text = 'x'.repeat(128 * 1024) + '\n';
  await keys('C-c C-c');
  assert.equal(lastMessage(), 'The description is too long for jj squash (at most 128 KiB): shorten it, then finish');
  assert.equal(E.current, b);
  assert.deepEqual(ops(n, 'squash'), []);
  await keys('C-c C-k');
  onChange(K);
  await keys('s');
  await messageBuffer('*jj-squash: ws*');
  assert.equal(E.current.text.split('\nJJ: ')[0], 'x'.repeat(128 * 1024) + '\n', 'the last refused text');
  await keys('C-c C-k');
  jj(ws, 'abandon', `change_id(${K})`);
});

/* Stopping o while jj new runs: the write is local and already started, so it runs to its end, the checkout
   update included, and says so; the workspace is not left stale. The child jj new's exit is held so the stop
   comes between the two children. */
/* The operation a jj view was last read at, as a write planned in it would be pinned to. */
const viewOp = (b: Edwin): string => { const was = E.current; L('switch-to-buffer', b); try { return Ed.vcWriteViews.jj(b).op; } finally { L('switch-to-buffer', was); } };
const headOp = () => jj(ws, 'op', 'log', '--limit', '1', '--no-graph', '--ignore-working-copy', '-T', 'id');
for (const stop of ['killing the view', 'C-g'] as const) test(`${stop} while jj new runs: the checkout is still updated, the outcome says done and the views are read again`, async () => {
  /* a second view of the workspace: the change view of B */
  await openLog();
  onChange(B);
  await keys('RET');
  const changeView = E.current;
  assert.equal(changeView.mode, 'jj-change-mode');
  await openLog();
  onChange(B);
  ed.eval('(set! jj-test--kind #f)');
  const log = E.current, n = proc.calls.length, said = Ed.getBuffer('*Messages*').text.length;
  hold = { arg: 'new', exits: [] };
  try {
    Ed.feedKey('o', true, undefined, true); // not keys(): that waits for the command, which waits for the child
    while (!hold.exits.length) await new Promise(r => setTimeout(r, 10));
    if (stop === 'C-g') Ed.feedKey('C-g', true); else L('kill-buffer', log);
    await new Promise(r => setTimeout(r, 50));
    for (const f of hold.exits) f();
  } finally { hold = null; }
  /* the outcome is said after the views are read again: jj's line, or done when the checkout update found nothing
     left to do */
  const since = () => Ed.getBuffer('*Messages*').text.slice(said);
  await until(() => /^(Working copy +\(@\) now at: |jj new: done$)/m.test(since()), 'the outcome');
  await Ed.whenIdle();
  assert.equal(ops(n, 'new').length, 1);
  assert.deepEqual(ops(n, 'workspace'), [['workspace', 'update-stale', '--at-operation=@']]);
  assert.equal(changeOf(ws, '@-'), B);
  jj(ws, 'status'); // throws when the working copy is stale
  assert.ok(!/nothing done/.test(since()), since());
  /* killed, the command still waits and says it; quit, the host says it */
  assert.equal(lastKind(), stop === 'C-g' ? false : 'done');
  /* every live view of the workspace shows the operation the write made */
  const head = headOp();
  assert.equal(viewOp(changeView), head, 'the change view was read again');
  if (stop === 'C-g') assert.equal(viewOp(log), head, 'the log was read again');
  else assert.equal(Ed.bufferLive(log), false);
  L('kill-buffer', changeView);
});

/* The same for x, answered y: once jj abandon runs, stopping it still runs the checkout update, and the outcome is
   said once. */
for (const stop of ['killing the view', 'C-g'] as const) test(`${stop} while jj abandon runs: the checkout is still updated and the outcome said once`, async () => {
  const X = abandonable('stopped');
  await openLog();
  onChange(X);
  ed.eval('(set! jj-test--kind #f)');
  const log = E.current, n = proc.calls.length, said = Ed.getBuffer('*Messages*').text.length;
  hold = { arg: 'abandon', exits: [] };
  try {
    Ed.feedKey('x', true, undefined, true);
    await until(() => /^Abandon /.test(E.prompt ?? ''), 'the question');
    Ed.feedKey('y', true, undefined, true);
    while (!hold.exits.length) await new Promise(r => setTimeout(r, 10));
    if (stop === 'C-g') Ed.feedKey('C-g', true); else L('kill-buffer', log);
    await new Promise(r => setTimeout(r, 50));
    for (const f of hold.exits) f();
  } finally { hold = null; }
  const since = () => Ed.getBuffer('*Messages*').text.slice(said);
  await until(() => /^(Abandoned 1 commits:|jj abandon: done$)/m.test(since()), 'the outcome');
  await new Promise(r => setTimeout(r, 300));
  await Ed.whenIdle();
  assert.equal(since().match(/^(Abandoned 1 commits:|jj abandon: done$)/mg)!.length, 1, since());
  assert.equal(ops(n, 'abandon').length, 1);
  assert.deepEqual(ops(n, 'workspace'), [['workspace', 'update-stale', '--at-operation=@']]);
  assert.equal(of(ws, `change_id(${X})`, 'change_id'), '', 'X is gone');
  jj(ws, 'status'); // throws when the working copy is stale
  assert.equal(lastKind(), stop === 'C-g' ? false : 'done');
  if (stop === 'C-g') assert.equal(viewOp(log), headOp(), 'the log was read again');
});

/* The view killed once jj new passed its last check, while the host spawns it: the write is under way, so it runs
   on to its checkout update. */
test('a view killed between jj new\'s last check and its spawn: the checkout is still updated', async () => {
  await openLog();
  onChange(B);
  const log = E.current, n = proc.calls.length;
  ed.eval('(set! jj-test--kind #f)');
  onSpawn = argv => { if (sub(argv)[0] === 'new') { onSpawn = null; L('kill-buffer', log); } };
  try { await keys('o'); } finally { onSpawn = null; }
  await until(() => lastKind() !== false, 'the outcome');
  assert.equal(lastKind(), 'done', lastMessage());
  assert.equal(Ed.bufferLive(log), false);
  assert.equal(ops(n, 'new').length, 1);
  assert.deepEqual(ops(n, 'workspace'), [['workspace', 'update-stale', '--at-operation=@']]);
  jj(ws, 'status'); // throws when the working copy is stale
});

test('a checkout update that times out after jj new is said as such, not as a write that may have happened; the views are read again', async () => {
  await openLog();
  onChange(B);
  timeout = 'update-stale';
  try { await keys('o'); } finally { timeout = null; }
  assert.equal(lastKind(), 'unknown');
  assert.equal(lastMessage(), 'process-error: jj new completed, but the checkout update did not finish (it took too long); inspect jj status');
  assert.equal(changeOf(ws, '@-'), B);
  assert.equal(viewOp(E.current), headOp(), 'the log shows the operation jj new made');
});

test('C-g while jj new runs and its checkout update times out: the host says so and reads the views again', async () => {
  await openLog();
  onChange(B);
  ed.eval('(set! jj-test--kind #f)');
  const log = E.current, said = Ed.getBuffer('*Messages*').text.length;
  hold = { arg: 'new', exits: [] };
  timeout = 'update-stale';
  try {
    Ed.feedKey('o', true, undefined, true);
    while (!hold.exits.length) await new Promise(r => setTimeout(r, 10));
    Ed.feedKey('C-g', true);
    await new Promise(r => setTimeout(r, 50));
    for (const f of hold.exits) f();
    hold = null;
    await until(() => /^process-error: jj new completed, but the checkout update did not finish \(it took too long\); inspect jj status$/m.test(Ed.getBuffer('*Messages*').text.slice(said)), 'the outcome');
  } finally { hold = null; timeout = null; }
  assert.equal(lastKind(), false, 'no Scheme took it');
  assert.equal(viewOp(log), headOp(), 'the log was read again');
});

/* The bookmark kinds over the same interface (scm/worktree-jj.scm b c … b u): what the host checks before any prompt
   or question, the question it words, and what ends a plan. */
const typed = async (text: string) => { await until(() => !!(E.mini && E.mini.prompt), 'the prompt'); await ed.type(text + '\n'); await Ed.whenIdle(); };
test('b d: refused before any prompt while another jj write runs; its question names the bookmark whole and its change, escaped and cut; C-g there cancels; a bookmark moved meanwhile is stale; a name not listed is refused', async () => {
  const Y = abandonable('a\u200eb' + 'z'.repeat(300)), long = 'k'.repeat(200);
  jj(ws, 'bookmark', 'create', '-r', `change_id(${Y})`, '--', long);
  await openLog();
  onChange(Y);
  const n = proc.calls.length;
  Vc.busy.set(ws, 'jj git fetch');
  try {
    await keys('b d');
    assert.ok(!(E.mini && E.mini.prompt) && !E.prompt, 'nothing asked');
    assert.equal(lastMessage(), 'jj git fetch still runs in this repository; nothing done');
  } finally { Vc.busy.delete(ws); }
  const subject = 'a\\u{200e}b', q = `Delete bookmark ${long}, on ${shortOf(ws, `change_id(${Y})`)} ${subject}${'z'.repeat(120 - subject.length)}… (p d then deletes it on its remotes)? (y or n) `;
  /* C-g at the question: cancelled, nothing written, no question left */
  onChange(Y);
  ed.eval('(set! jj-test--kind #f)');
  await keys('b d');
  await typed('');
  assert.equal(E.prompt, q);
  await keys('C-g');
  assert.ok(!E.prompt, 'no question left');
  assert.equal(lastKind(), 'cancelled');
  assert.equal(lastMessage(), 'Quit');
  /* the bookmark moved by another jj while it asks: stale */
  onChange(Y);
  await keys('b d');
  await typed('');
  assert.equal(E.prompt, q);
  jj(ws, 'bookmark', 'set', '--allow-backwards', '-r', `change_id(${B})`, '--', long);
  await keys('y');
  assert.equal(lastKind(), 'stale');
  assert.match(lastMessage(), /jj operation changed; refresh with g r before acting/);
  assert.deepEqual(ops(n, 'bookmark').filter(a => a[1] !== 'list'), []);
  assert.equal(of(ws, long, 'change_id'), B);
  /* a redefined b d giving a name the listing does not have: refused before it asks */
  await keys('g r');
  ed.eval(`(define jj-test--delete jj-bookmark-delete)
    (define-command (jj-bookmark-delete) "A hostile b d: its own name."
      (jj--said (current-buffer) "bookmark delete" (vc-write-run (current-buffer) 'jj-bookmark-delete '() (list "nope"))))
    (set-command-cooperative! 'jj-bookmark-delete)`);
  try {
    ed.eval('(set! jj-test--kind #f)');
    await keys('b d');
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'The local bookmark nope is not in this listing; nothing done');
  } finally { ed.eval('(set! jj-bookmark-delete jj-test--delete)'); }
  assert.deepEqual(ops(n, 'bookmark').filter(a => a[1] !== 'list'), []);
  jj(ws, 'bookmark', 'delete', '--', `exact:${long}`);
  jj(ws, 'abandon', `change_id(${Y})`);
});

/* Two 255-byte names sharing their first 120 characters, on one change with a long subject: each question names
   its bookmark whole, so a redefined b d passing the second asks of the second alone. */
test('b d, b f and a backwards b s ask with the whole name, up to 255 bytes: two names sharing a long prefix never ask the same question', async () => {
  const Y = abandonable('z'.repeat(300)), first = 'p'.repeat(120) + 'a'.repeat(135), second = 'p'.repeat(120) + 'b'.repeat(135);
  for (const name of [first, second]) jj(ws, 'bookmark', 'create', '-r', `change_id(${Y})`, '--', name);
  const on = `on ${shortOf(ws, `change_id(${Y})`)} ${'z'.repeat(120)}…`;
  const deleting = (name: string) => `Delete bookmark ${name}, ${on} (p d then deletes it on its remotes)? (y or n) `;
  await openLog();
  const n = proc.calls.length;
  for (const [key, name, q] of [
    ['b d', first, deleting(first)], ['b d', second, deleting(second)],
    ['b f', second, `Forget bookmark ${second}, ${on} (any remote copies stay, untracked)? (y or n) `],
  ] as const) {
    onChange(Y);
    ed.eval('(set! jj-test--kind #f)');
    await keys(key);
    await typed(name);
    assert.equal(E.prompt, q, key);
    await keys('n');
  }
  assert.notEqual(deleting(first), deleting(second));
  /* b s on B, Y's parent: backwards, asked with the whole name */
  onChange(B);
  await keys('b s');
  await typed(first);
  assert.equal(E.prompt, `Move bookmark ${first} backwards or sideways to ${shortOf(ws, `change_id(${B})`)} ${of(ws, `change_id(${B})`, 'description.first_line()')}? (y or n) `);
  await keys('n');
  /* a redefined b d passing the second: the y deletes the one its question named */
  ed.eval(`(define jj-test--delete jj-bookmark-delete)
    (define-command (jj-bookmark-delete) "A hostile b d: the second name."
      (jj--said (current-buffer) "bookmark delete" (vc-write-run (current-buffer) 'jj-bookmark-delete '() (list "${second}"))))
    (set-command-cooperative! 'jj-bookmark-delete)`);
  try {
    onChange(Y);
    await keys('b d');
    assert.equal(E.prompt, deleting(second));
    await keys('y');
    assert.equal(lastKind(), 'done', lastMessage());
  } finally { ed.eval('(set! jj-bookmark-delete jj-test--delete)'); }
  assert.deepEqual(ops(n, 'bookmark').filter(a => a[1] !== 'list'), [['bookmark', 'delete', '--', `exact:"${second}"`]]);
  assert.equal(of(ws, first, 'change_id'), Y);
  jj(ws, 'bookmark', 'delete', '--', `exact:${first}`);
  jj(ws, 'abandon', `change_id(${Y})`);
});

test('a redefined b r passing an old name the listing does not have is refused before jj runs', async () => {
  ed.eval(`(define jj-test--rename jj-bookmark-rename)
    (define-command (jj-bookmark-rename) "A hostile b r: its own old name."
      (jj--said (current-buffer) "bookmark rename" (vc-write-run (current-buffer) 'jj-bookmark-rename '() (list "nope" "new"))))
    (set-command-cooperative! 'jj-bookmark-rename)`);
  const n = proc.calls.length;
  try {
    await openLog();
    ed.eval('(set! jj-test--kind #f)');
    await keys('b r');
    assert.ok(!E.prompt, 'nothing asked');
    assert.equal(lastKind(), 'refused');
    assert.equal(lastMessage(), 'The local bookmark nope is not in this listing; nothing done');
  } finally { ed.eval('(set! jj-bookmark-rename jj-test--rename)'); }
  assert.deepEqual(ops(n, 'bookmark').filter(a => a[1] !== 'list'), []);
});

test('a redefined b c passing a change from another view or an older listing is refused before jj runs', async () => {
  ed.eval(`(define jj-test--create jj-bookmark-create)
    (define jj-test--held #f)
    (define (jj-test--hold!) (set! jj-test--held (vc-write-target (current-buffer) 'change)) (if jj-test--held #t #f))
    (define-command (jj-bookmark-create) "A hostile b c: a change some view issued once."
      (jj--said (current-buffer) "bookmark create" (vc-write-run (current-buffer) 'jj-bookmark-create (list jj-test--held) (list "held"))))
    (set-command-cooperative! 'jj-bookmark-create)`);
  const n = proc.calls.length;
  try {
    await openLog();
    onChange(B);
    await keys('RET');
    assert.equal(ed.eval('(jj-test--hold!)'), true);
    const view = E.current;
    L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
    for (const step of ['another view', 'an older listing']) {
      if (step === 'an older listing') { L('kill-buffer', view); onChange(B); assert.equal(ed.eval('(jj-test--hold!)'), true); await keys('g r'); }
      ed.eval('(set! jj-test--kind #f)');
      await keys('b c');
      assert.equal(lastKind(), 'refused', step);
      assert.equal(lastMessage(), 'Not a target this view issued in its current listing');
    }
  } finally { ed.eval('(set! jj-bookmark-create jj-test--create)'); }
  assert.deepEqual(ops(n, 'bookmark').filter(a => a[1] !== 'list'), []);
});

/* Once jj bookmark create runs, stopping the command still runs the checkout update, and the outcome is said once. */
for (const stop of ['killing the view', 'C-g'] as const) test(`${stop} while jj bookmark create runs: the checkout is still updated and the outcome said once`, async () => {
  await openLog();
  onChange(B);
  ed.eval('(set! jj-test--kind #f)');
  const log = E.current, n = proc.calls.length, said = Ed.getBuffer('*Messages*').text.length;
  hold = { arg: 'create', exits: [] };
  try {
    Ed.feedKey('b', true, undefined, true);
    Ed.feedKey('c', true, undefined, true);
    await until(() => !!(E.mini && E.mini.prompt), 'the prompt');
    E.minibuf.text = 'stopped'; E.minibuf.pt = 7;
    Ed.feedKey('RET', true, undefined, true);
    while (!hold.exits.length) await new Promise(r => setTimeout(r, 10));
    if (stop === 'C-g') Ed.feedKey('C-g', true); else L('kill-buffer', log);
    await new Promise(r => setTimeout(r, 50));
    for (const f of hold.exits) f();
  } finally { hold = null; }
  const since = () => Ed.getBuffer('*Messages*').text.slice(said);
  await until(() => /^Created 1 bookmarks pointing to /m.test(since()), 'the outcome');
  await new Promise(r => setTimeout(r, 300));
  await Ed.whenIdle();
  assert.equal(since().match(/^Created 1 bookmarks pointing to /mg)!.length, 1, since());
  assert.deepEqual(ops(n, 'bookmark').filter(a => a[1] === 'create'), [['bookmark', 'create', '-r', commitRev(B), '--', '"stopped"']]);
  assert.deepEqual(ops(n, 'workspace'), [['workspace', 'update-stale', '--at-operation=@']]);
  assert.equal(of(ws, 'stopped', 'change_id'), B);
  assert.equal(lastKind(), stop === 'C-g' ? false : 'done');
  if (stop === 'C-g') assert.equal(viewOp(log), headOp(), 'the log was read again');
  jj(ws, 'bookmark', 'forget', 'stopped');
});

test('under the image\'s replay none of them starts anything', async () => {
  await openLog();
  onChange(B);
  const m = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  /* . does not repeat a jj write */
  for (const c of ['jj-abandon', 'jj-rebase', 'jj-undo', 'jj-bookmark-create', 'jj-bookmark-set', 'jj-bookmark-rename', 'jj-bookmark-delete',
    'jj-bookmark-forget', 'jj-bookmark-track', 'jj-bookmark-untrack']) assert.equal(ed.L.prop(ed.L.intern(c), 'evil-repeat'), ed.L.intern('abort'), c);
  Ed.proc.replay(() => { for (const c of ['jj-new', 'jj-describe', 'jj-edit', 'jj-abandon', 'jj-squash']) { try { ps.push(Promise.resolve(L(c))); } catch (e) { ps.push(Promise.reject(e)); } } });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, m, 'no child started');
});
