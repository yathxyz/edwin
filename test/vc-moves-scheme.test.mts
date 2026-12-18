// The rebase todo's line commands, the time machine and the side-by-side diff commands (scm/worktree-history.scm)
// over their host primitives, in the evaluator EDWIN_TEST_MODE names, with real git from PATH in a throwaway
// repository under a throwaway HOME. One Edwin per process, so the cases run in order.
// Run: EDWIN_TEST_MODE=direct|gen node --test test/vc-moves-scheme.test.mts
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc, type ProcHandler } from './fake-proc.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-moves-')));
Object.assign(process.env, {
  HOME: root, XDG_CONFIG_HOME: path.join(root, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS']) delete process.env[k];
after(() => fs.rmSync(root, { recursive: true, force: true }));

/* Exits of git log are held while HOLD is set, so a read can be caught running; kills are recorded. */
const proc = fakeProc(), killed: number[] = [];
let hold: (() => void)[] | null = null, holdArg = 'log';
const spawn = proc.spawn.bind(proc), kill = proc.kill.bind(proc);
proc.spawn = (argv, opts, on) => spawn(argv, opts, argv.includes(holdArg) && hold ? ((kind, data) => {
  if (kind === 'exit' && hold) hold.push(() => on(kind, data)); else on(kind, data);
}) as ProcHandler : on);
proc.kill = (id, signal) => { killed.push(id); return kill(id, signal); };
const host = ed.host as NodeHost & { proc?: FakeProc; files?: Edwin };
host.proc = proc;
host.files = {
  read(n: string) { try { return fs.readFileSync(n, 'utf8'); } catch { return null; } },
  exists: (n: string) => fs.existsSync(n), resolve: (n: string) => path.resolve(root, n), truename: (n: string) => n, label: (n: string) => n,
  write(n: string, text: string) { fs.writeFileSync(n, text); return true; }, remove() { throw new Error('not here'); }, list: () => [] as string[], cwd: root,
  tree: {
    names: (d: string) => fs.readdirSync(d),
    entry(p: string) {
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch { return null; }
      return { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777 };
    },
  },
};

const lastMessage = (): string => { const t: string = Ed.getBuffer('*Messages*').text.replace(/\n+$/, ''); return t.slice(t.lastIndexOf('\n') + 1); };
const run = async (k: string) => { Ed.feedKey(k, true, undefined, true); await Ed.whenIdle(); };
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 5))) if (Date.now() - t > 20000) assert.fail(`timed out waiting for ${what}: ${lastMessage()}`);
  await Ed.whenIdle();
};
const show = (b: Edwin) => { Ed.deleteOtherWindows(E.sel); Ed.setWindowBuffer(b); E.current = b; };

/* ---------- the rebase todo ---------- */
const handed: (string | null)[] = [];
function todo(text: string) {
  const b = Ed.getBufferCreate('*git-rebase-todo: test*');
  show(b); b.readOnly = false; b.text = text; b.pt = 0; Ed.clearUndo(b);
  Ed.switchMajorMode(b, 'git-rebase-todo-mode');
  b.gitTodo = { repo: { root }, owns: () => true, done: (t: string | null) => { delete b.gitTodo; handed.push(t); } };
  return b;
}
const atLine = (b: Edwin, n: number, col = 0) => { b.pt = Ed.lineStartB(b, n) + col; };
const errorText = (k: string) => { const at = Ed.getBuffer('*Messages*').text.length; return run(k).then(() => Ed.getBuffer('*Messages*').text.slice(at)); };

test('todo verbs accept git\'s commit lines and refuse others, leaving the text alone', async () => {
  const lines = ['pick abcd one', '\tfixup -C 0123abcd two', 'p ' + 'a'.repeat(64) + ' three', 'pick abc short', 'pick ' + 'a'.repeat(65) + ' long',
    'pick ABCD upper', '# pick abcd comment', 'exec make', 'pick abcdg word'];
  const b = todo(lines.join('\n'));
  for (const [n, want] of [[1, 'drop abcd one'], [2, '\tdrop 0123abcd two'], [3, 'drop ' + 'a'.repeat(64) + ' three']] as const) {
    atLine(b, n); await run('<cmd:git-rebase-todo-drop>');
    assert.equal(b.text.split('\n')[n - 1], want);
    assert.equal(Ed.lineNoB(b, b.pt), n + 1, 'point on the next line');
  }
  for (const n of [4, 5, 6, 7, 8, 9]) {
    const before = b.text; atLine(b, n);
    assert.match(await errorText('<cmd:git-rebase-todo-squash>'), /Not a commit's line: only pick, reword, edit, squash, fixup and drop lines change/);
    assert.equal(b.text, before);
  }
});

test('on the last line a verb keeps point there; a move keeps the column in characters and is one undo step', async () => {
  const b = todo('pick aaaa one\n# note\n\tpick bbbb two');
  atLine(b, 3); await run('<cmd:git-rebase-todo-reword>');
  assert.equal(b.text, 'pick aaaa one\n# note\n\treword bbbb two');
  assert.equal(b.pt, Ed.lineStartB(b, 3));
  atLine(b, 3, 3); await run('<cmd:git-rebase-todo-move-up>');
  assert.equal(b.text, '\treword bbbb two\n# note\npick aaaa one');
  assert.equal(b.pt, 3);
  await run('<cmd:git-rebase-todo-move-down>');
  assert.equal(b.text, 'pick aaaa one\n# note\n\treword bbbb two');
  assert.equal(b.pt, Ed.lineStartB(b, 3) + 3);
  assert.match(await errorText('<cmd:git-rebase-todo-move-down>'), /The last step already/);
  atLine(b, 1); assert.match(await errorText('<cmd:git-rebase-todo-move-up>'), /The first step already/);
  atLine(b, 2); assert.match(await errorText('<cmd:git-rebase-todo-move-up>'), /Not a step of the todo/);
  ed.eval('(undo)');
  assert.equal(b.text, '\treword bbbb two\n# note\npick aaaa one');
  b.readOnly = true; atLine(b, 1);
  assert.match(await errorText('<cmd:git-rebase-todo-pick>'), /read-only/i);
  delete b.gitTodo;
  b.readOnly = false;
  assert.match(await errorText('<cmd:git-rebase-todo-pick>'), /No rebase waits for this todo/);
});

test('whatever Scheme writes, the host checks the whole todo before handing it to Git', async () => {
  const b = todo('pick aaaa one\n');
  ed.eval('(define saved-set git-rebase-todo--set)');
  ed.eval('(set! git-rebase-todo--set (lambda (verb) (goto-char (point-max)) (insert (string #\\nul)) #f))');
  try {
    await run('<cmd:git-rebase-todo-pick>');
    assert.match(await errorText('<cmd:git-rebase-todo-finish>'), /holds a NUL character; nothing handed to Git/);
    assert.equal(handed.length, 0);
    b.text = 'pick aaaa one\n' + '#'.repeat(1 << 20);
    assert.match(await errorText('<cmd:git-rebase-todo-finish>'), /too long for Git to be read back; nothing handed to Git/);
    assert.equal(handed.length, 0);
    b.text = 'pick aaaa one\n# ' + 'é'.repeat(600000);
    assert.ok(b.text.length < 1 << 20);
    assert.match(await errorText('<cmd:git-rebase-todo-finish>'), /too long for Git to be read back/, 'counted in bytes, not characters');
    assert.equal(handed.length, 0);
    b.text = 'pick aaaa one\n';
    await run('<cmd:git-rebase-todo-finish>');
    assert.deepEqual(handed, ['pick aaaa one\n']);
  } finally { ed.eval('(set! git-rebase-todo--set saved-set)'); }
});

/* ---------- the time machine ---------- */
const repo = path.join(root, 'r'); fs.mkdirSync(repo);
const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
git('init', '-q', '-b', 'main');
for (let i = 0; i < 3; i++) { fs.writeFileSync(path.join(repo, 'f.txt'), `rev ${i}\n`); git('add', '.'); git('commit', '-q', '-m', i ? `r${i}` : 'r0 ' + 'x'.repeat(2000)); }
const machine = () => Ed.getBuffer('*git-timemachine: f.txt*');
async function open() {
  ed.L.call('find-file', [path.join(repo, 'f.txt')]);
  await run('<cmd:git-timemachine>');
  await until(() => machine()?.text === 'rev 2\n' && !proc.running().length, 'the newest revision');
  show(machine());
}

test('the time machine steps by index, refuses an index it did not list, and asks Scheme for its message', async () => {
  await open();
  assert.match(lastMessage(), /^f\.txt at [0-9a-f]{8} \(3 of 3\), 2026-01-01, T: r2$/);
  assert.deepEqual(ed.eval('(%git-timemachine-state)'), [3, 0]);
  for (const k of ['3', '-1', '1.5', '"0"']) assert.throws(() => ed.eval(`(%git-timemachine-show! ${k})`), /Not a revision of this time machine/);
  assert.deepEqual(ed.eval('(%git-timemachine-state)'), [3, 0]);
  ed.eval('(define saved-message git-timemachine-revision-message)');
  try {
    ed.eval('(set! git-timemachine-revision-message (lambda (row total) (vector-length row)))');
    await run('p');
    await until(() => machine().text === 'rev 1\n' && !proc.running().length, 'the older revision');
    assert.match(lastMessage(), /git-timemachine-revision-message: expected a string/);
    ed.eval('(set! git-timemachine-revision-message (lambda (row total) (number->string (string-length (vector-ref row 5)))))');
    await run('p');
    await until(() => machine().text === 'rev 0\n' && !proc.running().length, 'the oldest revision');
    assert.equal(lastMessage(), '1024', 'a subject of 2003 characters reaches Scheme cut to 1024');
    assert.match(await errorText('p'), /This is the oldest revision/);
    ed.eval('(set! git-timemachine-revision-message (lambda (row total) (make-string 4097 #\\x)))');
    await run('n');
    await until(() => machine().text === 'rev 1\n' && !proc.running().length, 'the newer revision');
    assert.match(lastMessage(), /expected a string of at most 4096 characters/);
  } finally { ed.eval('(set! git-timemachine-revision-message saved-message)'); }
  await run('n'); await until(() => machine().text === 'rev 2\n' && !proc.running().length, 'the newest revision');
  assert.match(lastMessage(), /\(3 of 3\)/);
  await run('q');
  assert.equal(machine(), null);
  assert.equal(E.current.file, path.join(repo, 'f.txt'));
  assert.match(await errorText('<cmd:git-timemachine-quit>'), /Not a git time machine buffer/);
});

test('killing a time machine buffer ends the Git read it started', async () => {
  ed.L.call('find-file', [path.join(repo, 'f.txt')]);
  hold = [];
  try {
    await run('<cmd:git-timemachine>');
    await until(() => proc.calls.some(c => c.argv.includes('log') && !killed.includes(c.id)) && hold!.length > 0, 'the log read');
    const id = proc.calls.findLast(c => c.argv.includes('log'))!.id;
    ed.L.call('kill-buffer', [machine()]);
    assert.ok(killed.includes(id), 'the read was ended');
  } finally { for (const f of hold!) f(); hold = null; }
  await Ed.whenIdle();
  assert.equal(machine(), null);
});

test('the host ends the reads in its own buffer lifecycle, with no Scheme hook, a read still starting included', async () => {
  ed.L.call('find-file', [path.join(repo, 'f.txt')]);
  ed.eval("(%remove-hook 'kill-buffer-hook '%git-timemachine-killed)");
  hold = [];
  try {
    await run('<cmd:git-timemachine>');
    await until(() => hold!.length > 0, 'the log read');
    const id = proc.calls.findLast(c => c.argv.includes('log'))!.id;
    ed.L.call('kill-buffer', [machine()]);
    assert.ok(killed.includes(id), 'the read was ended');
    ed.L.call('find-file', [path.join(repo, 'f.txt')]);
    const before = proc.calls.length;
    ed.L.call('git-timemachine', []);
    ed.L.call('kill-buffer', [machine()]);
    await until(() => proc.calls.length > before, 'the read started after the kill');
    await until(() => killed.includes(proc.calls.at(-1)!.id), 'that read ended');
  } finally { for (const f of hold!) f(); hold = null; }
  await Ed.whenIdle();
});

test('a read lands only in the preview as the host left it, and its message only while its revision is shown', async () => {
  await open();
  const b = machine();
  hold = []; holdArg = 'cat-file';
  try {
    await run('p');
    await until(() => hold!.length > 0, 'the revision read');
    b.readOnly = false; Ed.insertText(b, 'mine ');
  } finally { for (const f of hold!) f(); hold = null; holdArg = 'log'; }
  await until(() => !proc.running().length, 'the read');
  await new Promise(r => setTimeout(r, 300)); await Ed.whenIdle();   // the read's answer has been taken by now
  assert.equal(b.text, 'mine rev 2\n', 'a repurposed preview is left alone');
  b.text = ''; ed.L.call('kill-buffer', [b]);   // an empty draft closes without a question
  await open();
  ed.eval('(define saved-message git-timemachine-revision-message)');
  try {
    ed.eval('(set! git-timemachine-revision-message (lambda (row total) (kill-buffer "*git-timemachine: f.txt*") "stale"))');
    await run('p');
    await until(() => machine() === null && !proc.running().length, 'the formatter to kill the preview');
    assert.notEqual(lastMessage(), 'stale');
  } finally { ed.eval('(set! git-timemachine-revision-message saved-message)'); }
});

test('the source of a time machine is a buffer visiting its file', async () => {
  await open();
  const src = E.buffers.find((x: Edwin) => x.file === path.join(repo, 'f.txt') && !x.gitView), was = src.file;
  fs.writeFileSync(path.join(repo, 'g.txt'), 'g\n');
  src.file = path.join(repo, 'g.txt');
  try { assert.equal(ed.eval('(%git-timemachine-source)'), false); } finally { src.file = was; }
  assert.equal(ed.eval('(%git-timemachine-source)'), src);
  ed.L.call('kill-buffer', [machine()]);
});

/* ---------- side by side ---------- */
const left = Ed.getBufferCreate('moves-left'), right = Ed.getBufferCreate('moves-right');
const ready = async () => until(() => { try { ed.L.call('diff-changes', []); return true; } catch { return false; } }, 'the comparison');
test('diff-buffers asks for two buffers; take and push say what they merged and refuse a stale pane', async () => {
  left.text = 'a\nb\nc\n'; right.text = 'a\nB\nc\n';
  show(left);
  Ed.feedKey('<cmd:diff-buffers>', true);
  await until(() => /^Compare buffer\b/.test(E.mini?.prompt ?? ''), 'the first prompt');
  await ed.type('moves-left\n');
  await until(() => /^With buffer\b/.test(E.mini?.prompt ?? ''), 'the second prompt');
  await ed.type('moves-right\n');
  await ready();
  Ed.selectWindow(Ed.windowList().find((w: Edwin) => w.buffer === left)); E.current = left;
  left.pt = Ed.lineStartB(left, 2);
  left.text = 'a\nb\nc\nd\n';
  assert.match(await errorText('<cmd:diff-take-change>'), /Comparison is updating; try again when it is ready/);
  assert.equal(left.text, 'a\nb\nc\nd\n', 'a stale pane is not edited');
  await ready();
  left.pt = Ed.lineStartB(left, 2);
  await run('<cmd:diff-take-change>');
  assert.equal(left.text, 'a\nB\nc\nd\n');
  assert.equal(lastMessage(), 'Merged 1 change');
  await ready();
  left.pt = Ed.lineStartB(left, 1);
  assert.match(await errorText('<cmd:diff-push-change>'), /No change at point or in the region/);
  assert.equal(ed.L.call('diff-toggle-ignore-case', []), true);
  assert.equal(lastMessage(), 'Ignoring case');
  assert.equal(ed.L.call('diff-toggle-ignore-case', []), false);
  assert.equal(lastMessage(), 'Comparing case');
  assert.throws(() => ed.eval("(%diff-toggle-ignore! 'colour)"), /expected whitespace or case/);
  assert.throws(() => ed.eval("(%diff-choose! 'mine)"), /expected ours, theirs or both/);
  await assert.rejects(async () => ed.eval('(%diff-open-files 42 "moves-left")'), /expected two file names/);
  ed.L.call('diff-close', []);
});

/* Change navigation, closing and :diffsplit, by their keys and messages. */
const messagesFrom = async (what: () => Promise<unknown>) => { const at = Ed.getBuffer('*Messages*').text.length; await what(); return Ed.getBuffer('*Messages*').text.slice(at); };
const ex = (command: string) => messagesFrom(async () => { await ed.keys(':'); await ed.type(command); await ed.keys('RET'); });
const leftPane = () => { const w = Ed.windowList().find((x: Edwin) => x.buffer === left); Ed.selectWindow(w); E.current = left; };
test('] c and [ c step through the changes with a count, say which one, and refuse past either end', async () => {
  left.text = 'a\nb\nc\nd\ne\nf\ng\n'; right.text = 'a\nB\nc\nD\ne\nF\ng\n';
  show(left);
  await ed.L.call('diff-start', [left, right]);
  await ready(); leftPane();
  left.pt = 0;
  await ed.keys('] c');
  assert.equal(left.pt, Ed.lineStartB(left, 2)); assert.equal(lastMessage(), 'Change 1 of 3');
  left.pt = 0;
  await ed.keys('3 ] c');
  assert.equal(left.pt, Ed.lineStartB(left, 6)); assert.equal(lastMessage(), 'Change 3 of 3');
  assert.match(await messagesFrom(() => ed.keys('] c')), /No next change/);
  assert.equal(left.pt, Ed.lineStartB(left, 6), 'point stays');
  await ed.keys('[ c');
  assert.equal(left.pt, Ed.lineStartB(left, 4)); assert.equal(lastMessage(), 'Change 2 of 3');
  await ed.keys('C-c C-p');
  assert.equal(left.pt, Ed.lineStartB(left, 2)); assert.equal(lastMessage(), 'Change 1 of 3');
  assert.match(await messagesFrom(() => ed.keys('[ c')), /No previous change/);
  await ed.keys('C-c C-n');
  assert.equal(lastMessage(), 'Change 2 of 3');
  assert.equal(left.text, 'a\nb\nc\nd\ne\nf\ng\n', 'nothing edited');
  await ed.keys('C-c C-q');
});

test('[ c after ] c into a gap in this pane goes to the change before it, not the same one', async () => {
  left.text = 'a\nb\nc\n'; right.text = 'a\nX\nb\nY\nc\n';
  show(left);
  await ed.L.call('diff-start', [left, right]);
  await ready(); leftPane();
  left.pt = 0;
  await ed.keys('] c ] c');
  assert.equal(lastMessage(), 'Change 2 of 2');
  assert.equal(left.pt, Ed.lineStartB(left, 3));
  await ed.keys('[ c');
  assert.equal(lastMessage(), 'Change 1 of 2');
  assert.equal(left.pt, Ed.lineStartB(left, 2));
  await ed.keys('C-c C-q');
});

test('] c in a three-pane conflict steps through the conflicts', async () => {
  const text = 'x\n<<<<<<< ours\none\n=======\nuno\n>>>>>>> theirs\ny\n<<<<<<< ours\ntwo\n=======\ndos\n>>>>>>> theirs\nz\n';
  const b = Ed.getBufferCreate('moves-conflict'); b.text = text; b.pt = 0;
  show(b);
  await (globalThis as unknown as { EdSideDiff: Edwin }).EdSideDiff.openConflict(b, 'moves-conflict');
  await ready();
  b.pt = 0;
  await ed.keys('] c');
  assert.equal(lastMessage(), 'Change 1 of 2'); assert.equal(b.pt, text.indexOf('<<<<<<<'));
  await ed.keys('] c');
  assert.equal(lastMessage(), 'Change 2 of 2'); assert.equal(b.pt, text.lastIndexOf('<<<<<<<'));
  assert.equal(b.text, text);
  await ed.keys('C-c C-q');
});

test(':diffsplit compares the buffer with a file, and refuses no file and /ssh:', async () => {
  const file = path.join(root, 'diffsplit.txt');
  fs.writeFileSync(file, 'a\nB\nc\n');
  left.text = 'a\nb\nc\n';
  show(left);
  const tab = (E.frame ?? E.implicit).tab;
  assert.match(await ex('diffsplit'), /Usage: :diffsplit FILE/);
  assert.equal((E.frame ?? E.implicit).tab, tab);
  assert.match(await ex('diffsplit /ssh:host:/etc/hosts'), /Side-by-side diff does not read \/ssh: files/);
  assert.equal((E.frame ?? E.implicit).tab, tab);
  host.files.readRegular = (n: string) => { try { return fs.readFileSync(n, 'utf8'); } catch { return null; } };
  try { await ex(`diffsplit ${file}`); } finally { delete host.files.readRegular; }
  await ready();
  assert.notEqual((E.frame ?? E.implicit).tab, tab);
  assert.deepEqual(Ed.leaves((E.frame ?? E.implicit).wroot).map((w: Edwin) => w.buffer.text), ['a\nb\nc\n', 'a\nB\nc\n']);
  assert.equal(Ed.leaves((E.frame ?? E.implicit).wroot)[0].buffer, left);
  assert.equal(ed.L.arr(ed.L.call('diff-changes', [])).length, 1);
  await ed.keys('C-c C-q');
  assert.equal((E.frame ?? E.implicit).tab, tab);
});

test('diff-close outside a comparison tab refuses', async () => {
  show(left);
  const tab = (E.frame ?? E.implicit).tab;
  assert.match(await errorText('<cmd:diff-close>'), /Not in a comparison tab/);
  assert.equal((E.frame ?? E.implicit).tab, tab);
  assert.match(await errorText('<cmd:diff-next-change>'), /Not in a comparison pane/);
});

test('the comparison commands keep their properties: no repeat, one run over cursors, :diffsplit takes no address', () => {
  const prop = (c: string, p: string) => ed.L.prop(ed.L.intern(c), p);
  assert.equal(prop('evil-diffsplit', 'evil-ex-address'), ed.L.intern('none'));
  for (const c of ['diff-next-change', 'diff-previous-change']) assert.equal(prop(c, 'evil-repeat'), ed.L.intern('abort'), c);
  for (const c of ['evil-diffsplit', 'diff-next-change', 'diff-previous-change', 'diff-close'])
    assert.equal(prop(c, 'multiple-cursors'), ed.L.intern('once'), c);
});

test('a count is taken as the command took it: a numeric string counts, below 1 is 1, a fraction finds no change', async () => {
  left.text = 'a\nb\nc\nd\ne\nf\ng\n'; right.text = 'a\nB\nc\nD\ne\nF\ng\n';
  show(left);
  await ed.L.call('diff-start', [left, right]);
  await ready(); leftPane();
  left.pt = 0; ed.eval('(diff-next-change "2")');
  assert.equal(lastMessage(), 'Change 2 of 3'); assert.equal(left.pt, Ed.lineStartB(left, 4));
  left.pt = 0; ed.eval('(diff-next-change -2)');
  assert.equal(lastMessage(), 'Change 1 of 3');
  left.pt = 0;
  assert.throws(() => ed.eval('(diff-next-change 1.5)'), /No next change/);
  assert.equal(left.pt, 0);
  await ed.keys('C-c C-q');
});

test('an index from %diff-changes-near moves point only in the pane and alignment it was given for', async () => {
  left.text = 'a\nb\nc\n'; right.text = 'a\nB\nc\n';
  show(left);
  await ed.L.call('diff-start', [left, right]);
  await ready(); leftPane();
  const near = ed.eval('(%diff-changes-near)');
  const token = near[3];
  assert.throws(() => ed.eval(`(%diff-goto-change! 0 ${token + 1})`), /Comparison changed/);
  Ed.selectWindow(Ed.windowList().find((w: Edwin) => w.buffer === right)); E.current = right;
  assert.throws(() => ed.eval(`(%diff-goto-change! 0 ${token})`), /Comparison changed/);
  leftPane();
  ed.eval(`(%diff-goto-change! 0 ${token})`);
  assert.equal(left.pt, Ed.lineStartB(left, 2));
  await ed.keys('C-c C-q');
});

test('%diff-open-files compares only the buffer of the selected window with a file', async () => {
  const file = path.join(root, 'diffsplit.txt');
  show(left);
  const tab = (E.frame ?? E.implicit).tab;
  await assert.rejects(async () => ed.L.call('%diff-open-files', [right, file]), /Compare the buffer of the selected window/);
  const gone = Ed.getBufferCreate('moves-gone'); ed.L.call('kill-buffer', [gone]);
  await assert.rejects(async () => ed.L.call('%diff-open-files', [gone, file]), /Compare the buffer of the selected window/);
  assert.equal((E.frame ?? E.implicit).tab, tab);
});
