// jj's log and change view (src/vc-jj.ts: SPC g g in a jj workspace, SPC g J, RET, + and g r) in the headless
// runtime, with real jj from PATH (the check brings nixpkgs' jujutsu, whose template language this pins) through
// Ed.proc over fake-proc.mts's host.proc, in throwaway workspaces under a throwaway HOME whose jj config changes
// the shape of jj's own log (its template, graph style, word wrap): the log is read from Edwin's template, never
// from the graph text. host.files is node:fs, as host-native.ts has it.
// One Edwin per process, so the cases run in order.
// Run: node --test test/vc-jj.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';
import { afterReplay, installVcPathIdentities } from './vc-test-helpers.mts';
import { readRegular } from './checked-local-files.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-jj-')));
const HOME = path.join(root, 'home');
/* The user's jj config: its own log template, an ASCII graph and word wrap, none of which may change what is read. */
fs.mkdirSync(path.join(HOME, '.config', 'jj'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.config', 'jj', 'config.toml'), [
  '[templates]', 'log = \'"user template " ++ change_id ++ "\\n"\'',
  '[ui]', 'graph.style = "ascii"', 'log-word-wrap = true', '',
].join('\n'));
/* The children inherit this process's environment: no config of the user's, git's or jj's, is read; fixed dates. */
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid', JJ_TIMESTAMP: '2026-01-01T00:00:00+00:00',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'JJ_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS']) delete process.env[k];
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const proc = fakeProc();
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
installVcPathIdentities(host.files, Ed);

/* A program run directly (not through Vc), for the fixtures and to look at the result. */
const run = (cwd: string, prog: string, args: string[], input?: string) =>
  execFileSync(prog, args, { cwd, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' });
const jj = (cwd: string, ...args: string[]) => run(cwd, 'jj', ['--no-pager', '--color=never', ...args]);
const mkdir = (...p: string[]) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
/* What jj itself says of REV, by a template of the test's own. */
const of = (cwd: string, rev: string, template: string) => jj(cwd, 'log', '--no-graph', '--ignore-working-copy', '-r', rev, '-T', template + ' ++ "\\n"').trim();
const ids = (cwd: string, rev: string) => of(cwd, rev, 'change_id.shortest(8) ++ " " ++ commit_id.short(8)');
const commitOf = (cwd: string, rev: string) => of(cwd, rev, 'commit_id');
const changeOf = (cwd: string, rev: string) => of(cwd, rev, 'change_id');

const from = (file: string) => { const b = Ed.getBufferCreate(path.basename(file) + ' (vc-jj test)'); b.file = file; Ed.setWindowBuffer(b); return b; };
const keys = async (k: string) => { await ed.keys(k); await Ed.whenIdle(); await Ed.vcDisplayCheck(E.current); };
const lines = (): string[] => E.current.text.split('\n');
const lineOf = (s: string) => { const i = lines().indexOf(s); assert.ok(i >= 0, `a line ${JSON.stringify(s)} in\n${E.current.text.slice(0, 4000)}`); return i + 1; };
const goTo = (s: string) => { const b = E.current; b.pt = Ed.lineStartB(b, lineOf(s)); };
const lineAtPoint = () => { const b = E.current, n = Ed.lineNoB(b, b.pt); return lines()[n - 1]; };
const classes = (b: Edwin, n: number) => { const s = Ed.lineStartB(b, n), e = Ed.eol(b.rope, s), lx = Ed.hooks.lexSeg(b, s, e, b.rope.slice(s, e)); return [...lx.cls].map((c: number) => lx.names[c]); };
const L = (name: string, ...args: unknown[]) => ed.L.call(name, args);
const errorOf = async (p: Promise<unknown>) => { try { await p; } catch (e) { return Ed.errorText(e) as string; } return null; };
const jjCalls = (n: number) => proc.calls.slice(n).map(c => c.argv);
/* An argv's part after the runner's fixed switches. */
const sub = (argv: string[]) => argv.slice(argv.findIndex((a, i) => i > 0 && ['log', 'op', 'diff', 'file', 'abandon'].includes(a)));
const logCalls = (n: number) => jjCalls(n).map(sub).filter(a => a[0] === 'log');
/* A structurally invalid final record delivered by the host, after jj's genuine rows. */
async function malformedLog(body: () => Promise<void>) {
  const spawn = proc.spawn;
  proc.spawn = (argv, opts, on) => spawn(argv, opts, sub(argv)[0] !== 'log' ? on : (kind, data) => {
    if (kind === 'exit') on('out', '[]\n');
    on(kind, data);
  });
  try { await body(); } finally { proc.spawn = spawn; }
}

/* ---------- the fixture ---------- */
/*  @    (empty, the merge's conflict inherited)
    ×    merge: B and S, a conflict in a.txt
    ├ B  "second": a.txt two, b.txt added
    └ S  a description with quotes, brackets and a control character
    ◆ A  "first" and a body, bookmark main, tag v1 (immutable: a tag)
    ◆ root() */
const ws = mkdir('ws');
jj(ws, 'git', 'init');
write(path.join(ws, 'a.txt'), 'one\n');
jj(ws, 'describe', '-m', 'first\n\nThe body\nof it.');
jj(ws, 'new', '-m', 'second');
jj(ws, 'bookmark', 'create', 'main', '-r', '@-');
jj(ws, 'tag', 'set', 'v1', '-r', '@-');
const A = changeOf(ws, '@-');
write(path.join(ws, 'a.txt'), 'two\n'); write(path.join(ws, 'b.txt'), 'b\nadded\n');
jj(ws, 'status');
const B = changeOf(ws, '@');
jj(ws, 'new', '-m', 'side "quoted" ]["x"]\n\u0007 not the first line', `change_id(${A})`);
write(path.join(ws, 'a.txt'), 'side\n');
jj(ws, 'status');
const S = changeOf(ws, '@');
jj(ws, 'new', '-m', 'merge', `change_id(${B})`, `change_id(${S})`);
const M = changeOf(ws, '@');
jj(ws, 'new');
const DATE = '2026-01-01';
const expectedLog = () => [
  `Changes in ${ws} (last jj snapshot)`,
  `@ ${ids(ws, '@')} (conflict) (empty) (no description set)  Test ${DATE}`,
  `× ${ids(ws, `change_id(${M})`)} (conflict) (empty) merge  Test ${DATE}`,
  `○ ${ids(ws, `change_id(${S})`)} side "quoted" ]["x"]  Test ${DATE}`,
  `○ ${ids(ws, `change_id(${B})`)} second  Test ${DATE}`,
  `◆ ${ids(ws, `change_id(${A})`)} main v1 first  Test ${DATE}`,
  `◆ ${ids(ws, 'root()')} root()`,
];

test('SPC g g in a jj workspace shows its log, read from Edwin\'s template, not the graph text the user\'s config would make', async () => {
  /* the control: the user's jj log is their template on an ASCII graph */
  assert.match(jj(ws, 'log', '--ignore-working-copy'), /^@ {2}user template [k-z]{32}\n/);
  from(path.join(ws, 'a.txt'));
  const n = proc.calls.length;
  await keys('SPC g g');
  const b = E.current;
  assert.equal(b.name, '*jj-log: ws*');
  assert.equal(b.mode, 'jj-log-mode');
  assert.equal(Ed.MODE_NAMES['jj-log-mode'], 'jj Log');
  assert.ok(b.readOnly);
  assert.equal(b.text, expectedLog().join('\n') + '\n');
  // The log read uses the captured operation and the read-only policy.
  const [a] = logCalls(n);
  const pinned = '--at-operation=' + jj(ws, 'op', 'log', '--ignore-working-copy', '--no-graph', '-n1', '-T', 'id');
  assert.ok(a.includes(pinned) && a.includes('--ignore-working-copy'));
  assert.deepEqual(a.slice(0, 4), ['log', '--no-graph', '--limit', '257']);
  assert.equal(a[4], '-T');
  assert.match(a[5], /^"\[" \+\+ json\(change_id\) \+\+ "," \+\+ json\(commit_id\)/);
  assert.ok(!a.includes('-r'), 'the default revset');
  /* the order is jj's */
  assert.deepEqual(lines().slice(1).filter(l => l).map(l => l.split(' ')[2]),
    jj(ws, 'log', '--no-graph', '--ignore-working-copy', '-T', 'commit_id.short(8) ++ "\\n"').trim().split('\n'));
  /* faces: the node, the change id's unique prefix and the rest, the commit id, bookmarks and tags, the states */
  const cls = classes(b, 6), line = lines()[5], [ch, co] = ids(ws, `change_id(${A})`).split(' ');
  const prefix = of(ws, `change_id(${A})`, 'change_id.shortest(8).prefix()');
  assert.equal(cls[0], 'git-dim');
  assert.deepEqual(new Set(cls.slice(2, 2 + prefix.length)), new Set(['git-remote']));
  assert.deepEqual(new Set(cls.slice(2 + prefix.length, 2 + ch.length)), new Set(['git-dim']));
  assert.deepEqual(new Set(cls.slice(3 + ch.length, 3 + ch.length + co.length)), new Set(['git-hash']));
  for (const ref of ['main', 'v1']) assert.deepEqual(new Set(cls.slice(line.indexOf(ref), line.indexOf(ref) + ref.length)), new Set(['git-branch']));
  assert.deepEqual(new Set(classes(b, 2).slice(lines()[1].indexOf('(conflict)'), lines()[1].indexOf('(conflict)') + 10)), new Set(['git-removed']));
  assert.equal(classes(b, 2)[0], 'git-branch', 'the working copy\'s @');
  assert.deepEqual(new Set(classes(b, 1)), new Set(['git-section']));
});

test('RET on a change shows it: its header, description and diff by file and hunk, read one after the other', async () => {
  goTo(expectedLog()[4]);
  const n = proc.calls.length;
  await keys('RET');
  const b = E.current;
  assert.equal(b.name, '*jj-change: ws*');
  assert.equal(b.mode, 'jj-change-mode');
  assert.equal(Ed.MODE_NAMES['jj-change-mode'], 'jj Change');
  const commit = commitOf(ws, `change_id(${B})`), parent = commitOf(ws, `change_id(${A})`), pch = changeOf(ws, `change_id(${A})`).slice(0, 8);
  // Some jj versions include function context after the second @@. It belongs
  // to the displayed hunk, including when section motion puts point on it.
  const headers = jj(ws, 'diff', '--ignore-working-copy', '--git', '-r', `commit_id(${commit})`).split('\n').filter(l => l.startsWith('@@'));
  assert.equal(headers.length, 2);
  assert.match(headers[0], /^@@ -1,1 \+1,1 @@(?: |$)/);
  assert.match(headers[1], /^@@ -0,0 \+1,2 @@(?: |$)/);
  assert.equal(b.text, [
    `Change:    ${B}`,
    `Commit:    ${commit}`,
    `Parent:    ${pch} ${parent}`,
    'Author:    Test <test@example.invalid> 2026-01-01T00:00:00+00:00',
    '',
    '    second',
    '',
    'modified   a.txt',
    headers[0],
    '-one',
    '+two',
    'new file   b.txt',
    headers[1],
    '+b',
    '+added',
    '',
  ].join('\n'));
  const calls = jjCalls(n).map(sub).filter(a => a[0] === 'log' || a[0] === 'diff');
  assert.equal(calls.length, 2);
  const op = '--at-operation=' + jj(ws, 'op', 'log', '--ignore-working-copy', '--no-graph', '-n1', '-T', 'id');
  assert.ok(calls.every(a => a.includes(op) && a.includes('--ignore-working-copy')));
  assert.equal(calls[0][calls[0].indexOf('-r') + 1], `commit_id(${commit})`);
  assert.equal(calls[1][calls[1].indexOf('-r') + 1], `commit_id(${commit})`);
  /* faces of the header and the diff */
  assert.deepEqual(new Set(classes(b, 1).slice(11)), new Set(['git-remote']));
  assert.deepEqual(new Set(classes(b, 2).slice(11)), new Set(['git-hash']));
  assert.deepEqual(new Set(classes(b, 6)), new Set(['git-section']));
  assert.deepEqual(new Set(classes(b, 9)), new Set(['git-hunk']));
  assert.deepEqual(new Set(classes(b, 11)), new Set(['git-added']));
  /* TAB folds a file, C-j steps to the next section, RET on an added line visits the work tree's file there */
  goTo('modified   a.txt');
  await keys('TAB');
  assert.ok(lines().includes('modified   a.txt…'));
  assert.ok(!lines().includes('-one'));
  await keys('C-j');
  assert.equal(lineAtPoint(), 'new file   b.txt');
  await keys('C-j');
  assert.equal(lineAtPoint(), headers[1]);
  await keys('j j');
  assert.equal(lineAtPoint(), '+added');
  await keys('RET');
  assert.equal(E.current.file, path.join(ws, 'b.txt'));
  assert.equal(Ed.lineNoB(E.current, E.current.pt), 2);
  L('switch-to-buffer', b);
  await Ed.whenIdle();
});

test('a merge: its parents, its conflict; RET on a parent shows it in the same buffer, its folds forgotten', async () => {
  L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
  goTo(expectedLog()[2]);
  await keys('RET');
  const b = E.current;
  assert.equal(b.name, '*jj-change: ws*');
  const pb = commitOf(ws, `change_id(${B})`), ps = commitOf(ws, `change_id(${S})`);
  assert.deepEqual(lines().slice(0, 9), [
    `Change:    ${M}`,
    `Commit:    ${commitOf(ws, `change_id(${M})`)}`,
    `Parents:   ${B.slice(0, 8)} ${pb}`,
    `           ${S.slice(0, 8)} ${ps}`,
    'State:     empty, conflict',
    'Author:    Test <test@example.invalid> 2026-01-01T00:00:00+00:00',
    '',
    '    merge',
    '',
  ]);
  /* RET on the second parent: the side change, whose description holds a control character, shown as ? */
  goTo(`           ${S.slice(0, 8)} ${ps}`);
  await keys('RET');
  assert.equal(E.current, b);
  assert.equal(b.pt, 0, 'another change: point at its start');
  assert.deepEqual(lines().slice(0, 9), [
    `Change:    ${S}`,
    `Commit:    ${ps}`,
    `Parent:    ${A.slice(0, 8)} ${commitOf(ws, `change_id(${A})`)}`,
    'Author:    Test <test@example.invalid> 2026-01-01T00:00:00+00:00',
    '',
    '    side "quoted" ]["x"]',
    '    ? not the first line',
    '',
    'modified   a.txt',
  ]);
  /* the immutable first change: bookmarks, tags, its state and its body */
  goTo(`Parent:    ${A.slice(0, 8)} ${commitOf(ws, `change_id(${A})`)}`);
  await keys('RET');
  assert.deepEqual(lines().slice(0, 11), [
    `Change:    ${A}`,
    `Commit:    ${commitOf(ws, `change_id(${A})`)}`,
    `Parent:    zzzzzzzz ${'0'.repeat(40)}`,
    'Bookmarks: main',
    'Tags:      v1',
    'State:     immutable',
    'Author:    Test <test@example.invalid> 2026-01-01T00:00:00+00:00',
    '',
    '    first',
    '',
    '    The body',
  ]);
  /* and the root */
  goTo(`Parent:    zzzzzzzz ${'0'.repeat(40)}`);
  await keys('RET');
  assert.deepEqual(lines(), [`Change:    ${'z'.repeat(32)}`, `Commit:    ${'0'.repeat(40)}`, 'State:     root, immutable, empty', '']);
  await keys('q');
});

test('g r refreshes the log; refreshing a change view reads its recorded commit without snapshotting', async () => {
  L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
  goTo(expectedLog()[4]);
  /* a change made outside Edwin: the log read again shows it first, point kept on its change */
  jj(ws, 'new', '-m', 'made outside');
  await keys('g r');
  assert.equal(lines()[1], `@ ${ids(ws, '@')} (conflict) (empty) made outside  Test ${DATE}`);
  assert.equal(lineAtPoint(), expectedLog()[4]);
  assert.equal(lines().filter(l => l).length, expectedLog().length + 1);
  /* SPC g g again in the workspace reads it again, in the same buffer */
  jj(ws, 'describe', '-m', 'described outside');
  from(path.join(ws, 'a.txt'));
  await keys('SPC g g');
  assert.equal(E.current.name, '*jj-log: ws*');
  assert.match(lines()[1], / described outside {2}Test /);
  /* Disk-only edits don't change what an explicit change refresh displays. */
  goTo(lines()[1]);
  await keys('RET');
  assert.ok(!lines().includes('new file   c.txt'));
  const before = commitOf(ws, '@');
  write(path.join(ws, 'c.txt'), 'c\n');
  await keys('g r');
  assert.ok(!lines().includes('new file   c.txt'), E.current.text);
  assert.equal(commitOf(ws, '@'), before);
  assert.equal(lines()[1], `Commit:    ${commitOf(ws, '@')}`);
  fs.rmSync(path.join(ws, 'c.txt'));
  jj(ws, 'abandon', '@');
  await keys('q');
});

test('RET on the working copy after a disk edit visits the issued commit without taking a snapshot', async () => {
  L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
  await keys('g r');
  const drawn = commitOf(ws, '@');
  goTo(lines()[1]);
  assert.ok(lineAtPoint().startsWith(`@ ${ids(ws, '@')}`));
  /* This edit is not part of the issued commit. */
  write(path.join(ws, 'd.txt'), 'd\n');
  await keys('RET');
  const now = commitOf(ws, '@');
  assert.equal(now, drawn);
  assert.equal(E.current.name, '*jj-change: ws*');
  assert.equal(lines()[0], `Change:    ${changeOf(ws, '@')}`);
  assert.equal(lines()[1], `Commit:    ${now}`);
  assert.ok(lines().some(l => /^State: +working copy/.test(l)), E.current.text);
  assert.ok(!lines().includes('new file   d.txt'), E.current.text);
  fs.rmSync(path.join(ws, 'd.txt'));
  jj(ws, 'abandon', '@');
  await keys('q');
});

test('a diff larger than 16 MiB is not shown: a note says so', async () => {
  const big = mkdir('big');
  jj(big, 'git', 'init');
  /* 17 MiB in one file, past jj's own limit on a new file's size for this snapshot only */
  write(path.join(big, 'big.txt'), 'x'.repeat(1023).concat('\n').repeat(17 * 1024));
  jj(big, '--config', 'snapshot.max-new-file-size=100000000', 'describe', '-m', 'big');
  from(path.join(big, 'big.txt'));
  await keys('SPC g J');
  goTo(lines()[1]);
  await keys('RET');
  assert.equal(E.current.name, '*jj-change: big*');
  assert.ok(E.current.text.endsWith('\n    big\n\n(the diff is not shown: it is larger than 16 MiB)\n'), E.current.text);
  assert.ok(!lines().some(l => l.startsWith('new file')));
  await keys('q');
  L('kill-buffer', '*jj-log: big*');
});

test('a bookmark named like a change id cannot redirect a commit visit', async () => {
  /* a bookmark named as B's change id, on S: jj's own `-r ID` takes the bookmark */
  jj(ws, 'bookmark', 'create', B, '-r', `change_id(${S})`);
  assert.equal(of(ws, B, 'change_id'), S, 'the control: a bare id is the bookmark');
  L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
  await keys('g r');
  const line = lines().find(l => l.startsWith(`○ ${ids(ws, `change_id(${B})`)} second`))!;
  goTo(line);
  await keys('RET');
  assert.equal(lines()[0], `Change:    ${B}`);
  await keys('g r');
  assert.equal(lines()[0], `Change:    ${B}`, 'read again by commit ID');
  jj(ws, 'bookmark', 'delete', B);
  await keys('q');
});

test('+ reads more changes, the log read again with a larger limit; at the end it says so', async () => {
  /* 300 commits on a branch of the colocated git repository, which jj imports */
  const long = mkdir('long');
  jj(long, 'git', 'init');
  const parts: string[] = [];
  const data = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  for (let i = 1; i <= 300; i++)
    parts.push(`commit refs/heads/long\nmark :${i}\nauthor Test <test@example.invalid> 1767225600 +0000\ncommitter Test <test@example.invalid> 1767225600 +0000\n`
      + data(`change ${i}\n`) + (i > 1 ? `from :${i - 1}\n` : '') + 'M 100644 inline n.txt\n' + data(`${i}\n`));
  run(long, 'git', ['fast-import', '--quiet'], parts.join(''));
  const all = jj(long, 'log', '--no-graph', '-T', 'commit_id.short(8) ++ "\\n"').trim().split('\n');
  assert.equal(all.length, 302, '300, the working copy\'s and the root');
  from(path.join(long, 'n.txt'));
  await keys('SPC g J');
  assert.equal(E.current.name, '*jj-log: long*');
  const shownIds = () => lines().slice(1).filter(l => /^[@○◆×] /.test(l)).map(l => l.split(' ')[2]);
  assert.deepEqual(shownIds(), all.slice(0, 256));
  assert.equal(lines().filter(l => l).at(-1), '(more: + or RET here reads the next 256)');
  /* a + whose read fails keeps the limit it had: g r then asks for the same */
  await malformedLog(async () => {
    await keys('+');
    assert.equal(lastMessage(), 'process-error: jj log printed what Edwin cannot read (see *vc-process*)');
  });
  const k = proc.calls.length;
  await keys('g r');
  assert.deepEqual(logCalls(k)[0].slice(0, 4), ['log', '--no-graph', '--limit', '257']);
  assert.deepEqual(shownIds(), all.slice(0, 256));
  // An unchanged commit in the previous page can acquire a bookmark.
  const tip = all[10];
  jj(long, 'bookmark', 'create', '-r', tip, 'page-marker');
  const n = proc.calls.length;
  await keys('+');
  assert.deepEqual(logCalls(n)[0].slice(0, 4), ['log', '--no-graph', '--limit', '513']);
  assert.deepEqual(shownIds(), all);
  assert.ok(lines().some(l => l.includes(` ${tip} `) && l.includes(' page-marker ')));
  assert.ok(!lines().some(l => l.startsWith('(more')));
  await keys('+');
  assert.equal(lastMessage(), 'No more changes');
  /* RET on the more line reads more too */
  L('kill-buffer', '*jj-log: long*');
  from(path.join(long, 'n.txt'));
  await keys('SPC g J');
  goTo(lines().filter(l => l).at(-1)!);
  await keys('RET');
  assert.deepEqual(shownIds(), all);
  await keys('q');
});

test('refused: outside a jj workspace; git\'s commands in a jj buffer; under the image\'s replay nothing starts', async () => {
  const plain = mkdir('plain');
  from(path.join(plain, 'f.txt'));
  const n = proc.calls.length;
  await keys('SPC g J');
  assert.equal(lastMessage(), `Not in a jj workspace: ${plain}`);
  const gitOnly = mkdir('git-only');
  run(gitOnly, 'git', ['init', '-q']);
  from(path.join(gitOnly, 'f.txt'));
  await keys('SPC g J');
  assert.equal(lastMessage(), `Not in a jj workspace: ${gitOnly}`);
  assert.equal(proc.calls.length, n, 'nothing ran');
  /* git's log and commit from a jj view: the jj workspace refused, no git run with jj's repository */
  from(path.join(ws, 'a.txt'));
  await keys('SPC g g');
  const k = proc.calls.length;
  await keys('M-x'); await ed.type('git-log\n'); await Ed.whenIdle();
  assert.match(lastMessage(), /is a jj workspace: use jj log/);
  await keys('M-x'); await ed.type('git-commit\n'); await Ed.whenIdle();
  assert.match(lastMessage(), /^jj has its own commands for its changes and bookmarks/);
  assert.equal(proc.calls.length, k, 'nothing ran');
  /* SPC g G there is git's status of the colocated repository */
  await keys('SPC g G');
  assert.equal(E.current.mode, 'git-status-mode');
  /* the image's replay: jj-log, jj-log-more and RET on a change start nothing */
  L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
  goTo(lines()[1]);
  const m = proc.calls.length;
  const ps: Promise<unknown>[] = [];
  Ed.proc.replay(() => { for (const c of ['jj-log', 'jj-log-more', 'git-status-visit', 'git-status-refresh']) { try { ps.push(Promise.resolve(L(c))); } catch (e) { ps.push(Promise.reject(e)); } } });
  for (const p of ps) assert.match(String(await errorOf(p)), /while the image replays/);
  await afterReplay(Ed.proc);
  assert.equal(proc.calls.length, m, 'no child started');
  /* the desktop-only stub is gone; SPC g J names jj-log */
  assert.equal(ed.eval("(bound? 'vile-majutsu-status)"), false);
  assert.equal(ed.L.call('lookup-key', [ed.L.get('evil-normal-state-map'), 'SPC g J']).name, 'jj-log');
});

test('a log line jj prints that is not the template\'s shape is refused whole, not half read', async () => {
  await malformedLog(async () => {
    L('switch-to-buffer', '*jj-log: ws*'); await Ed.whenIdle();
    const text = E.current.text;
    await keys('g r');
    assert.equal(lastMessage(), 'process-error: jj log printed what Edwin cannot read (see *vc-process*)');
    assert.equal(E.current.text, text, 'the buffer keeps what it showed');
  });
});

test('a jj log publishes only issued rows in order, never mutated fields or a copied receipt', async () => {
  const dir = mkdir('receipts');
  jj(dir, 'git', 'init');
  jj(dir, 'describe', '-m', 'issued subject');
  const file = from(path.join(dir, 'f'));
  const collision = Ed.getBufferCreate('*jj-log: receipts*');
  collision.text = 'not a jj view';
  const kind = ed.L.intern('log'), backend = ed.L.intern('jj'), origin = L('%worktree-origin', backend, kind, false);
  const call = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(ed.L.intern(name), args);
  const repo = await call('worktree-open', origin, backend);
  const s = L('worktree-snapshot', repo, kind, false);
  try {
    const rows = [];
    for (;;) {
      const [batch, again] = await call('view-stream-next', s, 1, 4);
      rows.push(...batch); if (!again) break;
    }
    const pages: Edwin[] = [];
    const publish = () => L('%worktree-publish!', origin, repo, s, pages);
    const real = rows[0], was = real[2][13];
    rows.reverse();
    pages.push(L('worktree--jj-present-page', rows));
    rows.reverse();
    assert.throws(publish, /issued jj log row/, 'restoring receipt order cannot swap already rendered lines');
    pages.pop();
    real[2][13] = 'forged before formatting';
    pages.push(L('worktree--jj-present-page', rows));
    real[2][13] = was;
    rows[0] = real.slice();
    assert.throws(publish, /issued jj log row/);
    rows[0] = real;
    real[2][13] = 'forged subject';
    assert.throws(publish, /issued jj log row/);
    real[2][13] = was;
    rows.reverse();
    assert.throws(publish, /issued jj log row/);
    assert.equal(E.current, file);
    rows.reverse();
    const b = publish();
    await Ed.vcDisplayCheck(b);
    assert.notEqual(b, collision);
    assert.equal(collision.text, 'not a jj view');
    assert.match(b.text, /issued subject/);
    b.pt = Ed.lineStartB(b, 2);
    const n = proc.calls.length;
    b.text = b.text.replace('issued subject', 'wrong change');
    await keys('o');
    assert.match(lastMessage(), /unchanged jj log|Stale version control display/);
    assert.equal(proc.calls.length, n, 'no preflight or write for an edited display');
  } finally { L('view-stream-close!', s); }
});

test('one raw jj row fetches only its prefix and lookahead; a changed bookmark invalidates continuation', async () => {
  const dir = mkdir('raw-prefix');
  jj(dir, 'git', 'init');
  jj(dir, 'describe', '-m', 'oldest');
  jj(dir, 'new', '-m', 'newest');
  from(path.join(dir, 'f'));
  const backend = ed.L.intern('jj'), kind = ed.L.intern('log'), origin = L('%worktree-origin', backend, kind, false);
  const call = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(ed.L.intern(name), args);
  const repo = await call('worktree-open', origin, backend);
  const stream = L('worktree-snapshot', repo, kind, false);
  try {
    const n = proc.calls.length;
    const [rows, next] = await call('view-stream-next', stream, 1, 4);
    assert.equal(rows[0][2][13], 'newest');
    assert.equal(next, stream);
    assert.deepEqual(logCalls(n)[0].slice(0, 4), ['log', '--no-graph', '--limit', '2']);
    jj(dir, 'bookmark', 'create', 'moved-prefix');
    await assert.rejects(call('view-stream-next', stream, 1, 4), /operation changed/);
    assert.equal(logCalls(n).length, 1, 'no extension read from a newer operation');
  } finally { L('view-stream-close!', stream); }
});

test('refresh moves @ and its face when jj edits an existing commit without rewriting either log entry', async () => {
  const dir = mkdir('move-current');
  jj(dir, 'git', 'init');
  jj(dir, 'describe', '-m', 'parent');
  jj(dir, 'new', '-m', 'child');
  jj(dir, 'bookmark', 'create', 'keep-child');
  const child = ids(dir, '@'), parent = ids(dir, '@-');
  from(path.join(dir, 'f')); await keys('SPC g J');
  const b = E.current;
  assert.ok(lines().some(l => l.startsWith(`@ ${child} keep-child `)));
  jj(dir, 'edit', '@-');
  await keys('g r');
  for (const [prefix, face] of [[`○ ${child} keep-child `, 'git-dim'], [`@ ${parent} `, 'git-branch']]) {
    const row = lines().find(l => l.startsWith(prefix));
    assert.ok(row, `expected ${prefix} in ${b.text}`);
    assert.equal(classes(b, lineOf(row))[0], face);
  }
});

test('abandon refuses a rewrite of the selected change during confirmation', async () => {
  const dir = mkdir('recheck');
  jj(dir, 'git', 'init');
  jj(dir, 'describe', '-m', 'first description');
  from(path.join(dir, 'f')); await keys('SPC g J');
  E.current.pt = Ed.lineStartB(E.current, 2);
  const id = changeOf(dir, '@');
  const n = proc.calls.length;
  await keys('x');
  assert.match(E.prompt, /Abandon .*first description/);
  jj(dir, 'describe', '-m', 'replacement');
  await keys('y');
  assert.match(lastMessage(), /operation changed; refresh/);
  assert.equal(changeOf(dir, '@'), id);
  assert.equal(of(dir, '@', 'description.first_line()'), 'replacement');
  assert.ok(jjCalls(n).every(argv => sub(argv)[0] !== 'abandon'), 'nothing dispatched');
});

test('a write from a nondivergent row names the displayed immutable commit', async () => {
  const dir = mkdir('immutable-target');
  jj(dir, 'git', 'init');
  jj(dir, 'describe', '-m', 'issued parent');
  const commit = commitOf(dir, '@');
  const op = jj(dir, 'op', 'log', '--no-graph', '--ignore-working-copy', '-n1', '-T', 'id');
  from(path.join(dir, 'f')); await keys('SPC g J');
  E.current.pt = Ed.lineStartB(E.current, 2);
  const n = proc.calls.length;
  await keys('o');
  const argv = jjCalls(n).find(a => a.includes('new'));
  assert.equal(argv?.[argv.indexOf('-r') + 1], `commit_id(${commit})`);
  assert.ok(argv?.includes('--at-operation=' + op));
  assert.equal(commitOf(dir, '@-'), commit);
});

test('reading a raw jj cursor does not snapshot unsnapshotted files', async () => {
  const dir = mkdir('readonly');
  jj(dir, 'git', 'init');
  const file = path.join(dir, 'f'), before = commitOf(dir, '@');
  write(file, 'on disk only\n'); from(file);
  const kind = ed.L.intern('log'), backend = ed.L.intern('jj'), origin = L('%worktree-origin', backend, kind, false);
  const call = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(ed.L.intern(name), args);
  const repo = await call('worktree-open', origin, backend), stream = L('worktree-snapshot', repo, kind, false);
  try {
    const [rows] = await call('view-stream-next', stream, 1, 4);
    assert.equal(rows[0][1], before);
    assert.equal(commitOf(dir, '@'), before);
  } finally { L('view-stream-close!', stream); }
});

for (const [view, filter] of [['log', false], ['status', [ed.L.intern('display')]]] as const)
  test(`exhausted jj ${view} rows refuse a newer operation even when their commit is unchanged`, async () => {
    const dir = mkdir('stale-' + view);
    jj(dir, 'git', 'init'); jj(dir, 'describe', '-m', 'issued');
    from(path.join(dir, 'f'));
    const kind = ed.L.intern(view), backend = ed.L.intern('jj'), origin = L('%worktree-origin', backend, kind, filter);
    const call = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(ed.L.intern(name), args);
    const repo = await call('worktree-open', origin, backend), stream = L('worktree-snapshot', repo, kind, filter);
    try {
      const pages = [];
      for (;;) {
        const [rows, next] = await call('view-stream-next', stream, 64, 4);
        if (rows.length) pages.push(L('worktree--jj-present-page', rows));
        if (!next) break;
      }
      jj(dir, 'bookmark', 'create', 'after-issue');
      const b = L('%worktree-publish!', origin, repo, stream, pages);
      await assert.rejects(Ed.vcDisplayCheck(b), /stale jj view.*operation changed/i);
      b.pt = Ed.lineStartB(b, 2);
      await ed.keys('RET');
      assert.equal(E.current.mode, 'jj-log-mode', 'stale row must not open a change');
      assert.match(lastMessage(), /operation.*changed|stale.*view/i);
    } finally { L('view-stream-close!', stream); }
    await keys('g r');
    assert.match(lines()[1], / after-issue /, 'refresh issued the new bookmark');
    goTo(lines()[1]);
    await keys('RET');
    assert.equal(E.current.mode, 'jj-change-mode', 'only fresh rows permit a visit');
  });

test('a registered JJ repository and workspace configuration cannot reshape an issued log field', async () => {
  const dir = mkdir('registered');
  jj(dir, 'git', 'init');
  jj(dir, 'describe', '-m', 'recorded subject');
  jj(dir, 'config', 'set', '--repo', 'template-aliases.empty', 'commit_id.short(8)');
  jj(dir, 'config', 'set', '--workspace', 'template-aliases.empty', 'description.first_line()');
  const co = commitOf(dir, '@');
  assert.equal(of(dir, '@', 'empty'), 'recorded subject');
  from(path.join(dir, 'f')); await keys('SPC g J');
  assert.equal(E.current.mode, 'jj-log-mode', lastMessage());
  assert.match(lines()[1], / \(empty\) recorded subject /);
  E.current.pt = Ed.lineStartB(E.current, 2);
  await keys('RET');
  assert.equal(lines()[1], `Commit:    ${co}`);
  assert.equal(of(dir, '@', 'empty'), 'recorded subject', 'the original configuration is unchanged');
});
