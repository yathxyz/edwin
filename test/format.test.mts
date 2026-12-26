// format-buffer (src/format.ts) and define-formatter (scm/prog.scm): the buffer's mode's formatter run with the
// buffer's text on its standard input, its output applied as a line diff. Real formatters from PATH (alejandra,
// black, shfmt; the check puts them there), and sh for formatters that fail, hang or print garbage. Nothing
// changes when the formatter fails; nothing starts while the image replays, in a web frame or with no host.proc.
// Headless Edwin on the Node host, with the desktop program's host.proc stood in by fake-proc.mts. One Edwin per
// process, so the cases run in order.
// Run: node --test test/format.test.mts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import type { FakeProc } from './fake-proc.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-format-')));
/* A stand-in direnv, first on PATH: in a directory under an .envrc it exports a PATH with bin/ of that directory
   first, where a formatter only direnv's environment has lives. */
const fakeBin = path.join(root, 'fake-bin');
fs.mkdirSync(fakeBin);
fs.writeFileSync(path.join(fakeBin, 'direnv'), `#!/bin/sh\nprintf '{"PATH":"%s/bin:%s","FMT_FROM_DIRENV":"yes"}' "$PWD" "$PATH"\n`, { mode: 0o755 });
process.env.PATH = `${fakeBin}:${process.env.PATH}`;

const proc = fakeProc();
const host = createHost({ workers: false }) as NodeHost & { proc?: FakeProc; files?: unknown };
host.proc = proc;
const Ed: Edwin = loadEdwin(host, { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
const history = (globalThis as typeof globalThis & { EdHistory: Edwin }).EdHistory;
L.evalText('(set! corfu-auto #f)');
const files = checkedLocalFiles(root, globalThis.EdFileCodec);
host.files = { ...files, label: (p: string) => path.relative(root, p), remove: (p: string) => fs.rmSync(p, { force: true }) };
// All ordinary cases exercise an explicitly trusted fixture checkout.
fs.mkdirSync(path.join(root, '.git'));
Ed.host.storage.set(`project-trust:${root}`, 'yes');
after(() => { L.evalText('(global-auto-revert-mode 0)'); for (const id of proc.running()) proc.kill(id, 'KILL'); fs.rmSync(root, { recursive: true, force: true }); });

const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
const until = async (cond: () => unknown, what: string, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = cond(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for ' + what); await new Promise(r => setTimeout(r, 10)); } };
const settled = async () => { await until(() => proc.running().length === 0 && E.running === 0, 'the command to end'); await Ed.whenIdle(); };
const lastCall = () => proc.calls[proc.calls.length - 1];
/* SPC b f, waited for. */
const format = async () => { await keys('SPC b f'); await settled(); };

/* A buffer visiting FILE (under root) in MODE, holding TEXT, alone in the frame, unmodified, in Normal state. */
let n = 0;
function visit(file: string | null, mode: string, text: string) {
  Ed.deleteOtherWindows();
  const b = Ed.getBufferCreate(`*format-${++n}*`);
  Ed.setWindowBuffer(b);
  if (file) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); b.file = path.join(root, file);
    Ed.noteDisk(b, undefined, files.diskState(b.file));
  }
  L.call(mode, []);
  b.text = text; b.pt = 0; b.mark = null; Ed.markSaved(b); Ed.clearUndo(b);
  L.evalText('(evil-normal-state)');
  return b;
}
/* Line and column (from 0) of position P in B. */
const lineCol = (b: { text: string }, p: number) => { const before = b.text.slice(0, p).split('\n'); return [before.length - 1, before[before.length - 1].length]; };
const posOf = (b: { text: string }, line: number, col: number) => b.text.split('\n').slice(0, line).reduce((a, l) => a + l.length + 1, 0) + col;
/* What PROGRAM prints for INPUT, run directly. */
const direct = (argv: string[], input: string, cwd = root) => execFileSync(argv[0], argv.slice(1), { input, cwd, encoding: 'utf8' });

L.evalText('(define-derived-mode fmt-test-mode prog-mode "FmtTest" #f)');

test('alejandra formats a Nix buffer: its output in place, point and the mark on their lines, one undo step, modified', async () => {
  const src = '{ pkgs, ... }:\n{\n  keep = "this line";\n  a=1;b=  2;\n  also = "kept";\n}\n';
  const b = visit('nix/default.nix', 'nix-mode', src);
  b.pt = posOf(b, 2, 9); b.mark = posOf(b, 4, 3);
  await format();
  const want = direct(['alejandra', '--quiet', '-'], src);
  assert.notEqual(want, src, 'the fixture is not formatted already');
  assert.equal(b.text, want);
  assert.deepEqual(lastCall().argv, ['alejandra', '--quiet', '-']);
  assert.equal(lastCall().opts.cwd, path.join(root, 'nix'), "run in the file's directory");
  assert.equal(lastCall().opts.lossy, false);
  /* The first two lines become one, so the kept line is now the second. */
  assert.deepEqual(lineCol(b, b.pt), [1, 9], 'point stays on its unchanged line, at its column');
  assert.equal(b.text.split('\n')[1], '  keep = "this line";');
  assert.equal(b.text.split('\n')[lineCol(b, b.mark!)[0]], '  also = "kept";', 'the mark stays with its line');
  assert.equal(b.modified, true);
  assert.match(E.echo, /^Formatted \*format-\d+\* with alejandra$/);
  await keys('u');
  assert.equal(b.text, src, 'one undo brings the text back');
  assert.equal(b.modified, false);
  await keys('C-r');
  assert.equal(b.text, want);
  assert.equal(b.modified, true);
  /* Formatted text again: nothing changes. */
  Ed.markSaved(b);
  const nodes = history.nodes(b), current = history.current(b);
  await format();
  assert.equal(b.text, want); assert.equal(b.modified, false);
  assert.deepEqual(history.nodes(b), nodes);
  assert.equal(history.current(b), current);
  assert.match(E.echo, /is formatted already \(alejandra\)/);
});

test("past the line diff's budget (1000 changed lines) point, the mark and the other windows' points keep their line and column, clamped", async () => {
  /* Every other line of 2000 changed: past MAX_D, so the diff is one replacement of nearly all the text. */
  const src = Array.from({ length: 2000 }, (_, i) => `${i % 2 ? 'odd' : 'even'} ${i}`).join('\n') + '\n';
  L.evalText(`(define-formatter 'fmt-test-mode '("sed" "s/^odd/ODD/"))`);
  const b = visit('t/big.txt', 'fmt-test-mode', src);
  b.pt = posOf(b, 400, 3); b.mark = posOf(b, 1000, 2);
  const after = b.marker(posOf(b, 1500, 4), 'after');
  Ed.splitWindow(E.sel, 'below');
  const other = Ed.allWindows().find((w: { buffer: unknown }) => w.buffer === b && w !== E.sel);
  assert.ok(other, 'a second window on the buffer');
  other.pt = posOf(b, 1201, 5);
  await format();
  assert.equal(b.text, src.replace(/^odd/gm, 'ODD'));
  assert.deepEqual(lineCol(b, b.pt), [400, 3], 'point');
  assert.deepEqual(lineCol(b, b.mark!), [1000, 2], 'the mark');
  assert.deepEqual(lineCol(b, after.pos), [1500, 4], 'a marker');
  assert.deepEqual(lineCol(b, other.pt), [1201, 5], "the other window's point");
  after.release();
  await keys('u');
  assert.equal(b.text, src, 'one undo brings the text back');
  /* Lines made shorter than the column: it is clamped to the line's end. */
  L.evalText(`(define-formatter 'fmt-test-mode '("sed" "s/^even [0-9]*$/e/"))`);
  const c = visit('t/big2.txt', 'fmt-test-mode', src);
  c.pt = posOf(c, 400, 6); c.mark = posOf(c, 401, 2);
  await format();
  assert.equal(c.text, src.replace(/^even \d+$/gm, 'e'));
  assert.deepEqual(lineCol(c, c.pt), [400, 0], "point on its shorter line's last character (Normal state)");
  assert.deepEqual(lineCol(c, c.mark!), [401, 2], 'the mark on an unchanged line');
});

test("a file whose directory does not exist yet is refused, naming the directory, with nothing spawned", async () => {
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  const b = visit(null, 'fmt-test-mode', 'abc\n');
  b.file = path.join(root, 'no-such-dir', 'new.txt');
  const calls = proc.calls.length;
  await format();
  assert.equal(b.text, 'abc\n'); assert.equal(b.modified, false);
  assert.equal(E.echo, `tr runs in ${path.join(root, 'no-such-dir')}, which does not exist yet; create it first`);
  assert.equal(proc.calls.length, calls, 'nothing spawned');
});

test("black formats Python; shfmt gets the file's absolute name and reads the directory's .editorconfig", async () => {
  const py = 'x = ( 1,2 )\ndef f( a ):\n  return a\n';
  const b = visit('py/m.py', 'python-mode', py);
  await format();
  assert.equal(b.text, direct(['black', '--quiet', '-'], py));
  assert.equal(b.text, 'x = (1, 2)\n\n\ndef f(a):\n    return a\n');
  assert.deepEqual(lastCall().argv, ['black', '--quiet', '-']);
  fs.mkdirSync(path.join(root, 'sh'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sh', '.editorconfig'), 'root = true\n[*]\nindent_style = space\nindent_size = 3\n');
  /* A name that starts with - and holds a space stays one argument, and an absolute one. */
  const s = visit('sh/-odd name.sh', 'sh-mode', 'if true; then\necho  x\nfi\n');
  await format();
  assert.deepEqual(lastCall().argv, ['shfmt', '--filename', path.join(root, 'sh', '-odd name.sh')]);
  assert.equal(s.text, 'if true; then\n   echo x\nfi\n', "the .editorconfig's indent_size = 3");
});

test('a failing formatter leaves text, point, the mark, undo and the modified flag as they were', async () => {
  /* alejandra prints its input back on its standard output when it fails, then exits 1. */
  const src = '{\n  a = 1;\n  b =\n';
  const b = visit('nix/broken.nix', 'nix-mode', src);
  b.pt = 5; b.mark = 2;
  const check = (what: string) => {
    assert.equal(b.text, src, what); assert.equal(b.pt, 5, what); assert.equal(b.mark, 2, what);
    assert.equal(b.modified, false, what); assert.equal(history.nodes(b).length, 1, what);
  };
  await format();
  check('alejandra');
  assert.match(E.echo, /^alejandra exited with code 1: Failed! .*; the buffer is left as it was$/);
  const output = Ed.getBuffer('*Format Output*');
  assert.match(output.text, /unexpected end of file/, 'its whole error is kept');
  assert.equal(history.nodes(output).length, 1);
  assert.equal(output.log.length, 0);
  /* Formatters that fail in the other ways, as sh. */
  const cases: [string, RegExp][] = [
    ['printf "half"; echo bad >&2; exit 2', /^sh exited with code 2: bad; the buffer is left as it was$/],
    ['cat >/dev/null', /^sh printed nothing; the buffer is left as it was$/],
    ['printf "\\377"', /^sh stopped: .*; the buffer is left as it was$/],
    ['kill -TERM $$', /^sh was killed by (SIG)?TERM; the buffer is left as it was$/],
    ['head -c 17000000 /dev/zero', /^sh printed more than 16 MiB; the buffer is left as it was$/],
  ];
  for (const [line, why] of cases) {
    L.evalText(`(define-formatter 'fmt-test-mode '("sh" "-c" ${JSON.stringify(line)}))`);
    const t = visit('t/x.txt', 'fmt-test-mode', src);
    t.pt = 5; t.mark = 2;
    await format();
    assert.equal(t.text, src, line); assert.equal(t.pt, 5, line); assert.equal(t.mark, 2, line);
    assert.equal(t.modified, false, line); assert.equal(history.nodes(t).length, 1, line);
    assert.match(E.echo, why, line);
  }
  /* A program not on PATH. */
  L.evalText(`(define-formatter 'fmt-test-mode '("edwin-no-such-formatter"))`);
  const t = visit('t/x.txt', 'fmt-test-mode', src);
  await format();
  assert.equal(t.text, src); assert.equal(t.modified, false);
  assert.match(E.echo, /cannot run edwin-no-such-formatter/);
});

test('a buffer changed while its formatter ran, or killed, is left alone', async t => {
  const gate = path.join(root, 'formatter-gate');
  execFileSync('mkfifo', [gate]);
  const writer = fs.openSync(gate, 'r+');
  t.after(() => fs.closeSync(writer));
  L.evalText(`(define-formatter 'fmt-test-mode '("sh" "-c" "read -r gate < \\"$1\\"; tr a-z A-Z" "sh" ${JSON.stringify(gate)}))`);
  const b = visit('t/y.txt', 'fmt-test-mode', 'abc\n');
  await keys('SPC b'); Ed.feedKey('f');
  await until(() => proc.running().length === 1, 'the formatter');
  Ed.replaceText(b, 0, 0, 'z');   /* as an edit from elsewhere would */
  fs.writeSync(writer, '\n');
  await settled();
  assert.equal(b.text, 'zabc\n');
  assert.match(E.echo, /changed while sh ran; the buffer is left as it was/);
  const k = visit('t/z.txt', 'fmt-test-mode', 'abc\n');
  Ed.insertText(k, 'unsaved ');
  // Start the formatter outside the key loop so it can dispatch a checked close while the child waits.
  const pending = Ed.callInteractively(L.S.intern('format-buffer'));
  await until(() => proc.running().length === 1, 'the formatter');
  await keys('<cmd:kill-current-buffer>');
  assert.match(E.prompt ?? '', /z\.txt.*discard its unsaved changes/, E.echo);
  Ed.feedKey('y', true); await Ed.whenIdle();
  assert.equal(Ed.bufferLive(k), false);
  fs.writeSync(writer, '\n');
  await pending; await settled();
  assert.match(E.echo, /was killed while sh ran/);
});

test('C-g kills a formatter that hangs and leaves the text; the frame takes keys again', async () => {
  L.evalText(`(define-formatter 'fmt-test-mode '("tail" "-f" "/dev/null"))`);
  const b = visit('t/w.txt', 'fmt-test-mode', 'abc\n');
  await keys('SPC b');
  Ed.feedKey('f');   /* not waited for: the loop is idle again only once the command ends */
  await until(() => proc.running().length === 1, 'the formatter');
  const id = proc.running()[0];
  Ed.feedKey('C-g');
  await until(() => !proc.running().includes(id), 'the formatter gone');
  await until(() => E.running === 0, 'the command over');
  assert.equal(E.echo, 'Quit');
  assert.equal(b.text, 'abc\n'); assert.equal(b.modified, false);
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  await format();
  assert.equal(b.text, 'ABC\n');
});

test("the formatter runs in the directory's direnv environment: one only on direnv's PATH is found", async () => {
  const dir = path.join(root, 'envrc');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.envrc'), 'PATH_add bin\n');
  fs.writeFileSync(path.join(dir, 'bin', 'fmt-from-direnv'), '#!/bin/sh\nprintf "%s\\n" "$FMT_FROM_DIRENV"; cat\n', { mode: 0o755 });
  L.evalText(`(define-formatter 'fmt-test-mode '("fmt-from-direnv"))`);
  const b = visit('envrc/sub.txt', 'fmt-test-mode', 'body\n');
  await format();
  assert.equal(b.text, 'yes\nbody\n');
  assert.equal(lastCall().opts.env!.FMT_FROM_DIRENV, 'yes');
  /* Outside it the program is not found. */
  const c = visit('t/v.txt', 'fmt-test-mode', 'body\n');
  await format();
  assert.equal(c.text, 'body\n');
  assert.match(E.echo, /cannot run fmt-from-direnv/);
});

test('refused before anything runs: no formatter for the mode, a read-only buffer, a file name the buffer has not', async () => {
  const calls = proc.calls.length;
  visit('t/u.txt', 'text-mode', 'x\n');
  await format();
  assert.match(E.echo, /No formatter for text-mode/);
  const r = visit('nix/ro.nix', 'nix-mode', '{a=1;}\n');
  r.readOnly = true;
  await format();
  assert.equal(r.text, '{a=1;}\n');
  assert.match(E.echo, /read-only/i);
  visit(null, 'sh-mode', 'echo  x\n');
  await format();
  assert.match(E.echo, /shfmt needs the buffer's file name/);
  assert.equal(proc.calls.length, calls, 'nothing spawned');
  /* The declaration's own checks. */
  for (const bad of [`'fmt-test-mode '()`, `'fmt-test-mode '(1)`, `'fmt-test-mode '(file)`, `"x" '("cat")`, `'() '("cat")`])
    assert.throws(() => L.evalText(`(define-formatter ${bad})`), /define-formatter/, bad);
  /* #f takes the formatter away. */
  L.evalText(`(define-formatter 'fmt-test-mode #f)`);
  visit('t/u.txt', 'fmt-test-mode', 'x\n');
  await format();
  assert.match(E.echo, /No formatter for fmt-test-mode/);
});

test('R16.15: a declaration while the image replays is skipped, and format-buffer starts nothing; nor in a web frame or with no host.proc', async () => {
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  Ed.proc.replay(() => L.evalText(`(define-formatter 'fmt-test-mode '("sh" "-c" "echo replayed"))`));
  assert.match(E.echo, /define-formatter: fmt-test-mode is not declared while the image replays/);
  await until(() => !Ed.proc.replaying(), 'the replay guard to clear');
  const b = visit('t/s.txt', 'fmt-test-mode', 'abc\n');
  await format();
  assert.equal(b.text, 'ABC\n', 'the declaration made outside the replay stands');
  assert.deepEqual(lastCall().argv, ['tr', 'a-z', 'A-Z']);
  const c = visit('t/s2.txt', 'fmt-test-mode', 'abc\n');
  const calls = proc.calls.length;
  await assert.rejects(async () => Ed.proc.replay(() => L.evalText('(format-buffer)')),
    (e: unknown) => L.S.conditionIs(e, 'process-error') && /while the image replays/.test(Ed.errorText(e)));
  await until(() => !Ed.proc.replaying(), 'the replay guard to clear');
  Ed.host.kind = 'browser';
  try { await format(); assert.match(E.echo, /No processes in a web frame/); } finally { Ed.host.kind = 'node'; }
  delete host.proc;
  try { await format(); assert.match(E.echo, /No processes here/); } finally { host.proc = proc; }
  assert.equal(proc.calls.length, calls, 'nothing spawned');
  assert.equal(c.text, 'abc\n'); assert.equal(c.modified, false);
});

test('SPC b f is format-buffer, and the desktop-only stub is gone', () => {
  assert.equal(L.evalText('(symbol->string (lookup-key evil-normal-state-map "SPC b f"))'), 'format-buffer');
  assert.equal(L.evalText("(bound? 'apheleia-format-buffer)"), false);
});

/* ---------- format-on-save-mode ---------- */

/* A buffer visiting FILE in MODE as visit gives it, then holding TEXT as typed: modified. */
function typed(file: string | null, mode: string, text: string) {
  const b = visit(file, mode, '');
  b.text = text; b.pt = 0; b.modified = true;
  return b;
}
const saved = (b: { file: string | null }) => Ed.Store.get(b.file);
const on = (b: unknown) => L.call('minor-mode-active-p', [L.S.intern('format-on-save-mode'), b]);
const UGLY = '{ pkgs, ... }:\n{\n  a=1;b=  2;\n}\n';

test('format-on-save-mode is off unless its language is in format-on-save-modes; then SPC f s, C-x C-s, :w, :wq and ZZ format before saving', async () => {
  const want = direct(['alejandra', '--quiet', '-'], UGLY);
  /* Off by default: saved as typed, nothing spawned. */
  assert.equal(L.evalText('format-on-save-modes'), L.NIL);
  let calls = proc.calls.length;
  const off = typed('fos/off.nix', 'nix-mode', UGLY);
  assert.equal(on(off), false);
  await keys('SPC f s');
  assert.equal(saved(off), UGLY); assert.equal(off.modified, false);
  assert.equal(proc.calls.length, calls, 'nothing spawned');
  L.evalText("(set! format-on-save-modes '(nix-mode))");
  for (const [how, k] of [['SPC f s', 'SPC f s'], ['C-x C-s', 'C-x C-s'], [':w', ': w RET'], [':wq', ': w q RET'], ['ZZ', 'Z Z']]) {
    const b = typed(`fos/${how.replace(/\W/g, '_')}.nix`, 'nix-mode', UGLY);
    assert.equal(on(b), true, `${how}: on in a Nix buffer`);
    b.pt = posOf(b, 3, 0);
    calls = proc.calls.length;
    if (how === 'C-x C-s') L.evalText('(evil-emacs-state)');
    await keys(k); await settled();
    assert.equal(proc.calls.length, calls + 1, `${how}: one formatter run`);
    assert.deepEqual(lastCall().argv, ['alejandra', '--quiet', '-']);
    assert.equal(saved(b), want, `${how}: the formatted text is what is saved`);
    assert.equal(b.modified, false, `${how}: unmodified after`);
    if (how === ':wq' || how === 'ZZ') assert.ok(!E.buffers.includes(b), `${how}: the buffer is closed`);
    else { assert.equal(b.text, want); assert.match(E.echo, /^Wrote /); assert.equal(b.text.split('\n')[lineCol(b, b.pt)[0]], '}', `${how}: point stays on its line`); }
  }
  /* A part of the buffer is not saved over the file, so nothing is formatted. */
  calls = proc.calls.length;
  const part = typed('fos/part.nix', 'nix-mode', UGLY);
  for (const k of [': 2 w RET', ': 2 w q RET', ': 2 x RET']) { await keys(k); await settled(); assert.match(E.echo, /^E140/, k); }
  assert.equal(part.text, UGLY); assert.equal(proc.calls.length, calls);
  Ed.markSaved(part);
  /* A buffer of a language not listed, and one where the mode was turned off by hand. */
  calls = proc.calls.length;
  const sh = typed('fos/a.sh', 'sh-mode', 'echo   x\n');
  assert.equal(on(sh), false);
  await keys('SPC f s');
  assert.equal(saved(sh), 'echo   x\n');
  const by = typed('fos/by-hand.nix', 'nix-mode', UGLY);
  /* the visit's language server start (the table's nixd, missing here) says so once envFor has answered */
  await settled();
  await Ed.callInteractively(L.S.intern('format-on-save-mode'));
  assert.equal(on(by), false);
  assert.match(E.echo, /Format on save disabled in current buffer/);
  await keys('SPC f s');
  assert.equal(saved(by), UGLY);
  assert.equal(proc.calls.length, calls, 'nothing spawned');
  /* :w FILE writes a copy and formats nothing. */
  const copy = typed('fos/copy.nix', 'nix-mode', UGLY);
  await keys(`: w SPC ${path.join(root, 'fos/copy2.nix').split('').map(c => (c === ' ' ? 'SPC' : c)).join(' ')} RET`); await settled();
  assert.equal(copy.text, UGLY);
  Ed.markSaved(copy);
  assert.equal(proc.calls.length, calls, ':w FILE spawned nothing');
});

test('on save a formatter that fails, is not on PATH or has no file to run by leaves the text, and the save goes on and says why', async () => {
  L.evalText("(set! format-on-save-modes '(nix-mode sh-mode fmt-test-mode))");
  const broken = '{ a = ;\n';
  const b = typed('fos/broken.nix', 'nix-mode', broken);
  const calls = proc.calls.length;
  await keys('SPC f s'); await settled();
  assert.equal(proc.calls.length, calls + 1);
  assert.equal(saved(b), broken); assert.equal(b.text, broken); assert.equal(b.modified, false);
  assert.match(E.echo, /^alejandra exited with code 1.*; \*format-\d+\* is saved as it was$/);
  L.evalText(`(define-formatter 'fmt-test-mode '("no-such-formatter-anywhere"))`);
  const c = typed('fos/c.txt', 'fmt-test-mode', 'x\n');
  await keys('SPC f s'); await settled();
  assert.equal(saved(c), 'x\n');
  assert.match(E.echo, /cannot run no-such-formatter-anywhere.*is saved as it was/);
  /* A buffer with no file (save-buffer asks for a name) or a read-only one: nothing to format, so the save is not held. */
  const d = typed('fos/d.sh', 'sh-mode', 'echo   y\n');
  assert.notEqual(Ed.hooks.formatOnSave('save-buffer', []), null, 'a changed sh buffer with a file is formatted');
  d.file = null;
  assert.equal(Ed.hooks.formatOnSave('save-buffer', []), null, 'not with no file');
  d.file = path.join(root, 'fos/d.sh'); d.readOnly = true;
  assert.equal(Ed.hooks.formatOnSave('save-buffer', []), null, 'nor read-only');
  d.readOnly = false; Ed.markSaved(d);
  assert.equal(Ed.hooks.formatOnSave('save-buffer', []), null, 'nor unmodified');
  assert.equal(Ed.hooks.formatOnSave('find-file', []), null, 'nor for a command that does not save');
});

test(':wa formats each changed buffer in format-on-save-mode, and saves the others as typed; a save from code formats nothing', async () => {
  L.evalText("(set! format-on-save-modes '(nix-mode))");
  const want = direct(['alejandra', '--quiet', '-'], UGLY);
  const x = typed('fos/wa1.nix', 'nix-mode', UGLY);
  const y = typed('fos/wa2.nix', 'nix-mode', UGLY);
  const z = typed('fos/wa.sh', 'sh-mode', 'echo   z\n');
  const calls = proc.calls.length;
  await keys(': w a RET'); await settled();
  assert.equal(proc.calls.length, calls + 2, 'one run for each Nix buffer');
  assert.equal(saved(x), want); assert.equal(saved(y), want); assert.equal(saved(z), 'echo   z\n');
  assert.match(E.echo, /^Saved \d+ buffers$/);
  const w = typed('fos/code.nix', 'nix-mode', UGLY);
  L.call('save-buffer', []);
  assert.equal(saved(w), UGLY);
  assert.equal(proc.calls.length, calls + 2, 'nothing spawned for a save from code');
});

test('C-g while the formatter of a save runs quits the save: nothing written, the text as typed', async () => {
  L.evalText("(set! format-on-save-modes '(fmt-test-mode))");
  L.evalText(`(define-formatter 'fmt-test-mode '("tail" "-f" "/dev/null"))`);
  const b = typed('fos/hang.txt', 'fmt-test-mode', 'abc\n');
  await keys('SPC f');
  Ed.feedKey('s');
  await until(() => proc.running().length === 1, 'the formatter');
  Ed.feedKey('C-g');
  await until(() => proc.running().length === 0 && E.running === 0, 'the command over');
  assert.equal(E.echo, 'Quit');
  assert.equal(saved(b), null); assert.equal(b.text, 'abc\n'); assert.equal(b.modified, true);
});

test('R16.15: no formatter starts on save while the image replays, in a web frame or with no host.proc; the save goes on', async () => {
  L.evalText("(set! format-on-save-modes '(fmt-test-mode))");
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  const calls = proc.calls.length;
  const a = typed('fos/r1.txt', 'fmt-test-mode', 'abc\n');
  assert.equal(on(a), true);
  try {
    await Ed.proc.replay(() => Ed.callInteractively(L.S.intern('save-buffer')));
    assert.equal(saved(a), 'abc\n');
  } finally { await until(() => !Ed.proc.replaying(), 'the replay guard to clear'); }
  const b = typed('fos/r2.txt', 'fmt-test-mode', 'abc\n');
  Ed.host.kind = 'browser';
  try { await keys('SPC f s'); } finally { Ed.host.kind = 'node'; }
  assert.equal(saved(b), 'abc\n');
  const c = typed('fos/r3.txt', 'fmt-test-mode', 'abc\n');
  delete host.proc;
  try { await keys('SPC f s'); } finally { host.proc = proc; }
  assert.equal(saved(c), 'abc\n');
  assert.equal(proc.calls.length, calls, 'nothing spawned');
  /* And with processes back, the same save formats. */
  const d = typed('fos/r4.txt', 'fmt-test-mode', 'abc\n');
  await keys('SPC f s'); await settled();
  assert.equal(saved(d), 'ABC\n');
});

test('SSH files are never sent to a local formatter, even on save with the mode enabled', async () => {
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  const b = typed(null, 'fmt-test-mode', 'abc\n');
  const remote = '/ssh:fake:/project/a.txt', orig = Ed.hooks.remoteFiles;
  const calls = proc.calls.length, writes: [string, string][] = [];
  b.file = remote;
  Ed.hooks.remoteFiles = {
    isPath: (name: string | null) => name?.startsWith('/ssh:') ?? false,
    async prepareSave(buf: Edwin, name: string) {
      return { commit(check: () => void) { check(); writes.push([name, buf.text]); Ed.markSaved(buf); return false; } };
    },
  };
  try {
    L.call('format-on-save-mode', [1]);
    assert.equal(on(b), true);
    await format();
    assert.match(E.echo, /local formatters do not run on SSH files/);
    assert.equal(b.text, 'abc\n');
    assert.equal(b.modified, true);
    await keys('SPC f s'); await settled();
    assert.deepEqual(writes, [[remote, 'abc\n']]);
    assert.equal(proc.calls.length, calls);
  } finally { Ed.hooks.remoteFiles = orig; }
});

test('an untrusted project saves without starting its formatter and remembers the answer', async () => {
  const project = path.join(root, 'untrusted');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  const b = typed('untrusted/a.txt', 'fmt-test-mode', 'abc\n'), calls = proc.calls.length;
  L.call('format-on-save-mode', [1]);
  const save = keys('SPC f s');
  await until(() => /Trust this project to run its own tools/.test(E.prompt || ''), 'the trust prompt');
  Ed.feedKey('n', true, undefined, true); await save; await settled();
  assert.equal(saved(b), 'abc\n');
  assert.match(E.echo, /project is untrusted/);
  assert.equal(proc.calls.length, calls);
  assert.equal(Ed.host.storage.get(`project-trust:${project}`), 'no');
  b.text = 'again\n'; b.modified = true;
  await keys('SPC f s'); await settled();
  assert.equal(saved(b), 'again\n');
  assert.equal(proc.calls.length, calls);
});

test('incomplete formatter output cannot change text or overwrite an unrelated error buffer', async () => {
  const original = Ed.getBuffer('*Format Output*');
  // Retire the display left by earlier cases in this process to free the fixture name.
  if (original) Ed.closeServerBuffer(original);
  const unrelated = Ed.getBufferCreate('*Format Output*');
  unrelated.text = 'unsaved note'; unrelated.modified = true;
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  const b = visit('incomplete/a.txt', 'fmt-test-mode', 'abc\n');
  const spawn = proc.spawn;
  proc.spawn = (_argv, _opts, on) => {
    queueMicrotask(() => {
      on('out', 'AB'); on('err', 'worker still active\n');
      on('exit', { code: 0, signal: null, timedOut: false, truncated: false, stdoutComplete: false });
    });
    return -1;
  };
  try {
    await format();
    assert.equal(b.text, 'abc\n');
    assert.equal(b.modified, false);
    assert.equal(unrelated.text, 'unsaved note');
    assert.equal(unrelated.modified, true);
    assert.match(E.echo, /stopped before closing its output/);
    assert.ok(E.buffers.some((o: Edwin) => o !== unrelated && o.name.startsWith('*Format Output*') && o.text === 'worker still active\n'));
  } finally { proc.spawn = spawn; Ed.closeServerBuffer(unrelated); }
});

/* ---------- the save-time order, and hostile callers of format-buffer ---------- */

test('on save the formatter runs first: before-save-hook sees its text, after-save-hook runs next, and a failure is said last', async () => {
  L.evalText("(set! format-on-save-modes '(fmt-test-mode))");
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  L.evalText(`(begin (define fmt-order '())
    (define (fmt-before) (set! fmt-order (cons (list 'before (buffer-string)) fmt-order)))
    (define (fmt-after) (set! fmt-order (cons (list 'after (buffer-string)) fmt-order)) (message "after-save ran"))
    (add-hook! 'before-save-hook fmt-before) (add-hook! 'after-save-hook fmt-after))`);
  const order = () => L.evalText('(reverse fmt-order)');
  try {
    const b = typed('order/a.txt', 'fmt-test-mode', 'abc\n');
    await keys('SPC f s'); await settled();
    assert.equal(saved(b), 'ABC\n');
    assert.equal(L.evalText(`(equal? (reverse fmt-order) '((before "ABC\n") (after "ABC\n")))`), true, L.S.toString?.(order()) ?? 'order');
    assert.equal(E.echo, 'after-save ran', 'nothing said after a save that formatted');
    L.evalText(`(set! fmt-order '())`);
    L.evalText(`(define-formatter 'fmt-test-mode '("sh" "-c" "echo nope >&2; exit 3"))`);
    const c = typed('order/b.txt', 'fmt-test-mode', 'abc\n');
    await keys('SPC f s'); await settled();
    assert.equal(saved(c), 'abc\n');
    assert.equal(L.evalText(`(equal? (reverse fmt-order) '((before "abc\n") (after "abc\n")))`), true);
    assert.match(E.echo, /^sh exited with code 3: nope; \*format-\d+\* is saved as it was$/, 'the failure is said after after-save-hook');
  } finally {
    L.evalText(`(begin (remove-hook! 'before-save-hook fmt-before) (remove-hook! 'after-save-hook fmt-after))`);
  }
});

test('two format-buffer runs at once on one buffer: both start, the first applies, the second leaves the text', async t => {
  const gate = path.join(root, 'twice-gate');
  execFileSync('mkfifo', [gate]);
  const writer = fs.openSync(gate, 'r+');
  t.after(() => fs.closeSync(writer));
  L.evalText(`(define-formatter 'fmt-test-mode '("sh" "-c" "read -r gate < \\"$1\\"; tr a-z A-Z" "sh" ${JSON.stringify(gate)}))`);
  const b = visit('t/twice.txt', 'fmt-test-mode', 'abc\n');
  const calls = proc.calls.length;
  const first = Ed.callInteractively(L.S.intern('format-buffer'));
  await until(() => proc.running().length === 1, 'the first formatter');
  const second = Ed.callInteractively(L.S.intern('format-buffer'));
  await until(() => proc.running().length === 2, 'the second formatter');
  assert.equal(proc.calls.length, calls + 2, 'no refusal while one runs');
  fs.writeSync(writer, '\n');
  await until(() => b.text === 'ABC\n', 'the first output applied');
  assert.match(E.echo, /^Formatted \*format-\d+\* with sh$/);
  fs.writeSync(writer, '\n');
  await first; await second; await settled();
  assert.equal(b.text, 'ABC\n');
  assert.match(E.echo, /^\*format-\d+\* changed while sh ran; the buffer is left as it was$/);
});

test('format-buffer in a buffer of another kind: a special buffer, one with no formatter, a read-only one', async () => {
  const calls = proc.calls.length;
  const s = visit(null, 'special-mode', 'x\n');
  await format();
  assert.match(E.echo, /No formatter for special-mode/);
  assert.equal(s.text, 'x\n');
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  const r = visit('t/ro.txt', 'fmt-test-mode', 'abc\n');
  r.readOnly = true;
  await format();
  assert.match(E.echo, /read-only/i);
  assert.equal(r.text, 'abc\n');
  assert.equal(proc.calls.length, calls, 'nothing spawned');
});

test('%format-buffer: only the current buffer, only from a caller that can wait, refusing as format-buffer refuses', async t => {
  L.evalText(`(begin (define fmt-probe-result #f)
    (define-command (fmt-probe) (set! fmt-probe-result #f) (set! fmt-probe-result (%format-buffer)))
    (set-command-cooperative! 'fmt-probe))`);
  const probe = () => Ed.callInteractively(L.S.intern('fmt-probe'));
  const result = () => { const r = L.evalText('fmt-probe-result'); return r === false ? r : [(r[0] as { name: string }).name, r[1], r[2]]; };
  const calls = proc.calls.length;
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  const b = visit('prim/a.txt', 'fmt-test-mode', 'abc\n');
  /* Arguments are refused: no buffer, program, argument or on-save flag can be passed. */
  assert.throws(() => L.evalText('(%format-buffer (current-buffer))'), (e: unknown) => L.S.conditionIs(e, 'wrong-number-of-arguments'));
  /* A caller that cannot wait is refused before anything starts. */
  assert.throws(() => L.evalText('(%format-buffer)'), (e: unknown) => L.S.conditionIs(e, 'cannot-block'));
  assert.equal(proc.calls.length, calls, 'nothing spawned');
  await probe(); await settled();
  assert.deepEqual(result(), ['formatted', 'tr', '']);
  assert.equal(b.text, 'ABC\n');
  await probe(); await settled();
  assert.deepEqual(result(), ['unchanged', 'tr', '']);
  /* Another kind of buffer, and a read-only one: refused by a signal, nothing spawned. */
  const before = proc.calls.length;
  visit(null, 'special-mode', 'x\n');
  await assert.rejects(probe(), /No formatter for special-mode/);
  const r = visit('prim/ro.txt', 'fmt-test-mode', 'abc\n');
  r.readOnly = true;
  await assert.rejects(probe(), (e: unknown) => /read-only/i.test(Ed.errorText(e)));
  assert.equal(r.text, 'abc\n');
  assert.equal(proc.calls.length, before, 'nothing spawned');
  /* %format-ready? answers only for a live buffer. */
  assert.equal(L.evalText('(%format-ready? "prim/a.txt")'), false);
  assert.equal(L.evalText('(%format-ready? 42)'), false);
  /* While it runs: two at once, a switch of buffers, an edit, a kill. */
  const gate = path.join(root, 'prim-gate');
  execFileSync('mkfifo', [gate]);
  const writer = fs.openSync(gate, 'r+');
  t.after(() => fs.closeSync(writer));
  L.evalText(`(define-formatter 'fmt-test-mode '("sh" "-c" "read -r gate < \\"$1\\"; tr a-z A-Z" "sh" ${JSON.stringify(gate)}))`);
  const release = async (n: number) => { fs.writeSync(writer, '\n'); await until(() => proc.running().length === n, 'a formatter to end'); await settled(); };
  const c = visit('prim/c.txt', 'fmt-test-mode', 'abc\n');
  const first = probe();
  await until(() => proc.running().length === 1, 'the formatter');
  const second = probe();
  await until(() => proc.running().length === 2, 'the second formatter');
  /* The window shows another buffer meanwhile: the run still acts on the buffer it started in. */
  const other = visit('prim/other.txt', 'fmt-test-mode', 'xyz\n');
  fs.writeSync(writer, '\n');
  await until(() => c.text === 'ABC\n', 'the first output applied');
  fs.writeSync(writer, '\n');
  await first; await second; await settled();
  assert.deepEqual(result(), ['failed', 'sh', `${c.name} changed while sh ran`]);
  assert.equal(c.text, 'ABC\n'); assert.equal(other.text, 'xyz\n');
  const d = visit('prim/d.txt', 'fmt-test-mode', 'abc\n');
  const edited = probe();
  await until(() => proc.running().length === 1, 'the formatter');
  Ed.replaceText(d, 0, 0, 'z');
  await release(0); await edited;
  assert.deepEqual(result(), ['failed', 'sh', `${d.name} changed while sh ran`]);
  assert.equal(d.text, 'zabc\n');
  const k = visit('prim/k.txt', 'fmt-test-mode', 'abc\n');
  const killed = probe();
  await until(() => proc.running().length === 1, 'the formatter');
  const name = k.name;
  await keys('<cmd:kill-current-buffer>');
  assert.equal(Ed.bufferLive(k), false);
  await release(0); await killed;
  assert.deepEqual(result(), ['failed', 'sh', `${name} was killed while sh ran`]);
  assert.equal(proc.calls.length, before + 4);
});

test('format-on-save policy only narrows: an unlisted command formats nothing; a listed non-save, :w FILE, another buffer and an ineligible one are never formatted', async () => {
  L.evalText("(set! format-on-save-modes '(fmt-test-mode))");
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  L.evalText('(begin (define fmt-saved-commands format-on-save-commands) (define fmt-saved-pred format-on-save-buffer?))');
  try {
    L.evalText(`(set! format-on-save-commands '())`);
    const a = typed('policy/a.txt', 'fmt-test-mode', 'abc\n');
    const calls = proc.calls.length;
    await keys('SPC f s'); await settled();
    assert.equal(saved(a), 'abc\n', 'save-buffer taken out: saved as typed');
    assert.equal(proc.calls.length, calls, 'nothing spawned');
    /* A predicate that says yes to everything, and a command that does not save listed. */
    L.evalText(`(begin (set! format-on-save-commands (cons 'find-file fmt-saved-commands))
                       (set! format-on-save-buffer? (lambda (b) #t)))`);
    assert.equal(Ed.hooks.formatOnSave('find-file', []), null, 'a listed command that does not save');
    const other = typed('policy/other.txt', 'fmt-test-mode', 'other\n');
    const off = typed('policy/off.txt', 'fmt-test-mode', 'off\n');
    L.call('format-on-save-mode', [0]);
    assert.equal(Ed.hooks.formatOnSave('save-buffer', []), null, 'mode off: not eligible, whatever Scheme says');
    const clean = typed('policy/clean.txt', 'fmt-test-mode', 'clean\n'); Ed.markSaved(clean);
    assert.equal(Ed.hooks.formatOnSave('save-buffer', []), null, 'unmodified');
    const nofile = typed(null, 'fmt-test-mode', 'nofile\n');
    assert.equal(Ed.hooks.formatOnSave('save-buffer', []), null, 'no file');
    const b = typed('policy/b.txt', 'fmt-test-mode', 'abc\n');
    await keys(`: w SPC ${path.join(root, 'policy/copy.txt').split('').join(' ')} RET`); await settled();
    assert.equal(b.text, 'abc\n', ':w FILE formats nothing');
    await keys(': w RET'); await settled();
    assert.equal(saved(b), 'ABC\n', ':w formats the current buffer');
    assert.equal(other.text, 'other\n', 'and no other');
    assert.equal(off.text, 'off\n'); assert.equal(nofile.text, 'nofile\n');
    assert.equal(proc.calls.length, calls + 1);
  } finally { L.evalText('(begin (set! format-on-save-commands fmt-saved-commands) (set! format-on-save-buffer? fmt-saved-pred))'); }
});

test('an error in the format-on-save policy saves unformatted and is reported; one in the report does not undo the save', async () => {
  L.evalText("(set! format-on-save-modes '(fmt-test-mode))");
  L.evalText('(begin (define fmt-saved-pred format-on-save-buffer?) (define fmt-saved-report format-on-save-report) (define fmt-saved-commands format-on-save-commands))');
  try {
    L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
    L.evalText(`(set! format-on-save-buffer? (lambda (b) (error "policy broke")))`);
    const a = typed('policy-err/a.txt', 'fmt-test-mode', 'abc\n'), calls = proc.calls.length;
    await keys('SPC f s'); await settled();
    assert.equal(saved(a), 'abc\n'); assert.equal(a.modified, false);
    assert.match(E.echo, /policy broke/);
    assert.equal(proc.calls.length, calls);
    L.evalText(`(set! format-on-save-buffer? fmt-saved-pred)`);
    L.evalText(`(set! format-on-save-commands 42)`);
    const c = typed('policy-err/c.txt', 'fmt-test-mode', 'abc\n');
    await keys('SPC f s'); await settled();
    assert.equal(saved(c), 'abc\n', 'a malformed list formats nothing and saves');
    L.evalText(`(set! format-on-save-commands fmt-saved-commands)`);
    L.evalText(`(define-formatter 'fmt-test-mode '("sh" "-c" "exit 4"))`);
    L.evalText(`(set! format-on-save-report (lambda (f) (error "report broke")))`);
    const b = typed('policy-err/b.txt', 'fmt-test-mode', 'abc\n');
    await keys('SPC f s'); await settled();
    assert.equal(saved(b), 'abc\n'); assert.equal(b.modified, false);
    assert.match(E.echo, /report broke/);
  } finally {
    L.evalText('(begin (set! format-on-save-buffer? fmt-saved-pred) (set! format-on-save-report fmt-saved-report) (set! format-on-save-commands fmt-saved-commands))');
  }
});

test('format-buffer names the buffer as it is when the formatter ends', async t => {
  const gate = path.join(root, 'rename-gate');
  execFileSync('mkfifo', [gate]);
  const writer = fs.openSync(gate, 'r+');
  t.after(() => fs.closeSync(writer));
  L.evalText(`(define-formatter 'fmt-test-mode '("sh" "-c" "read -r gate < \\"$1\\"; tr a-z A-Z" "sh" ${JSON.stringify(gate)}))`);
  const b = visit('t/rename.txt', 'fmt-test-mode', 'abc\n');
  const run = Ed.callInteractively(L.S.intern('format-buffer'));
  await until(() => proc.running().length === 1, 'the formatter');
  L.call('rename-buffer', ['*renamed-while-formatting*']);
  fs.writeSync(writer, '\n');
  await run; await settled();
  assert.equal(b.text, 'ABC\n');
  assert.equal(E.echo, 'Formatted *renamed-while-formatting* with sh');
});

test('SPC b f in an untrusted project asks, and on n starts nothing and leaves the buffer', async () => {
  const project = path.join(root, 'untrusted-explicit');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  L.evalText(`(define-formatter 'fmt-test-mode '("tr" "a-z" "A-Z"))`);
  const b = visit('untrusted-explicit/a.txt', 'fmt-test-mode', 'abc\n'), calls = proc.calls.length;
  const run = keys('SPC b f');
  await until(() => /Trust this project to run its own tools/.test(E.prompt || ''), 'the trust prompt');
  Ed.feedKey('n', true, undefined, true); await run; await settled();
  assert.equal(b.text, 'abc\n'); assert.equal(b.modified, false);
  assert.equal(E.echo, 'Formatting skipped: the project is untrusted; the buffer is left as it was');
  assert.equal(proc.calls.length, calls, 'nothing spawned');
});
