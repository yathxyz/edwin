// Editing *grep* (src/compile.ts, grep-edit-mode): rg from PATH over a throwaway tree, the rows changed in the
// buffer and written back to their files with C-c C-c, and the refusals: a file changed since the search, a row
// line that is no longer what rg found, a visiting buffer with unsaved changes, a changed prefix, lines added; a
// changed line that is no row put back.
// Headless Edwin on the Node host, host.proc stood in by fake-proc.mts and host.files by a stand-in for
// host-native.ts over the real directory, including ordinary shape-normalized I/O and exact UTF-8 I/O for
// grep preimages. Each write, stamp and true name is counted.
// Run: node --test test/grep-edit.test.mts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import type { FakeProc, ProcHandler } from './fake-proc.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-grep-edit-')));
const T = path.join(root, 'tree');
after(() => { L.evalText('(global-auto-revert-mode 0)'); for (const id of proc.running()) proc.kill(id, 'KILL'); fs.rmSync(root, { recursive: true, force: true }); });

const resolve = (n: string) => (n.startsWith('/') ? path.normalize(n) : path.resolve(T, n));
const writes: string[] = [];
let stampFor: ((p: string) => string | null) | null = null;
let truenames = 0, onWrite: (() => void) | null = null;
/* A single escaped byte in the fixture, as native Unix paths would represent it. */
const rawName = (p: string) => p.includes('\udcff') ? Buffer.concat(p.split('\udcff').flatMap((s, i) => i ? [Buffer.from([0xff]), Buffer.from(s)] : [Buffer.from(s)])) : p;
let pathFromBytes: ((bytes: Uint8Array) => string) | undefined;
const realStamp = (p: string) => { try { const s = fs.statSync(rawName(p), { bigint: true }); return s.isDirectory() ? null : `${s.ino}:${s.mtimeNs}:${s.size}`; } catch (e) { return null; } };
function readDisk(n: string) {
  let bytes; try { bytes = fs.readFileSync(rawName(resolve(n))); } catch (e) { return null; }
  return EdFileCodec.decode(bytes);
}
const files = {
  resolve, get cwd() { return T; }, temp: [] as string[],
  truename: (n: string) => { truenames++; const p = resolve(n); try { return p.includes('\udcff') ? p : fs.realpathSync(p); } catch (e) { return p; } },
  label: (p: string) => (p.startsWith(T + '/') ? p.slice(T.length + 1) : p),
  read: (n: string) => readDisk(n)?.text ?? null, readDisk,
  get pathFromBytes() { return pathFromBytes; },
  write(n: string, text: string, format?: EdFileFormat) {
    const p = resolve(n);
    const content = format ? EdFileCodec.encode(text, format) : text;
    writes.push(p); fs.writeFileSync(rawName(p + '.new'), content); fs.renameSync(rawName(p + '.new'), rawName(p));
    onWrite?.();
  },
  remove(n: string) { fs.rmSync(resolve(n), { force: true }); },
  list: () => [] as string[],
  exists: (n: string) => fs.existsSync(rawName(resolve(n))),
  stamp: (n: string) => (stampFor ? stampFor(resolve(n)) : realStamp(resolve(n))),
};

const proc = fakeProc();
const host = createHost({ workers: false }) as NodeHost & { proc?: FakeProc; files?: unknown; dirs?: unknown };
host.proc = proc;
host.files = files;
host.dirs = { home: root, cwd: T, config: path.join(root, '.config/edwin'), state: path.join(root, '.local/state/edwin') };
const Ed: Edwin = loadEdwin(host, { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
/* A C-c C-c writes its files in slices across turns of the event loop: KEYS waits for the last one too. */
const writing = () => !!Ed.getBuffer('*grep*')?.grepEdit?.writing;
const written = async () => { const end = Date.now() + 20000; while (writing() && Date.now() < end) await new Promise(r => setTimeout(r, 5)); await Ed.whenIdle(); };
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); if (writing()) await written(); };
L.evalText('(set! corfu-auto #f)');
L.evalText('(set! auto-revert-interval 3600)');

const at = (p: string) => path.join(T, p);
/* A fresh tree: three files with rows, one CRLF, one with two rows; one with none. */
function tree() {
  fs.rmSync(T, { recursive: true, force: true });
  fs.mkdirSync(path.join(T, 'src'), { recursive: true });
  fs.writeFileSync(at('alpha.txt'), 'first line\nold needle one\nmiddle\nold needle two\nlast\n');
  fs.writeFileSync(at('src/beta.rs'), 'fn main() {\n    let needle = 1;\n}\n');
  fs.writeFileSync(at('crlf.txt'), 'top\r\nneedle in crlf\r\nbottom\r\n');
  fs.writeFileSync(at('none.txt'), 'nothing here\n');
}
const bytes = (p: string) => fs.readFileSync(at(p), 'utf8');
const gbuf = () => Ed.getBuffer('*grep*');
const glines = (): string[] => gbuf().text.split('\n');
/* rg sorted by path: its order is not fixed otherwise. */
const CMD = 'rg -nSH --no-heading --column --sort=path needle';
async function grep(cmd = CMD) {
  Ed.deleteOtherWindows(); Ed.setWindowBuffer(Ed.getBufferCreate('*scratch-grep*'));
  const c = await Ed.compile.grep(cmd, T); await c.exit;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === gbuf()));
  assert.equal(E.current, gbuf());
}
/* The buffer line holding ROW (its prefix), from 0. */
const lineOf = (prefix: string) => { const i = glines().findIndex(l => l.startsWith(prefix)); assert.ok(i >= 0, `no row ${prefix}`); return i; };
/* Put TEXT in place of the row's text after PREFIX, as an edit of the buffer. */
function setRow(prefix: string, text: string) {
  const b = gbuf(), i = lineOf(prefix), start = glines().slice(0, i).reduce((n, l) => n + l.length + 1, 0) + prefix.length;
  const end = start + glines()[i].length - prefix.length;
  Ed.editText(b, start, end - start, text);
}

test('C-c C-p makes *grep* editable; C-c C-c writes the changed rows of three files, each in one write', async () => {
  tree(); await grep();
  const b = gbuf();
  assert.equal(b.readOnly, true);
  assert.deepEqual(glines().slice(4, 9), ['alpha.txt:2:5:old needle one', 'alpha.txt:4:5:old needle two', 'crlf.txt:2:1:needle in crlf', 'src/beta.rs:2:9:    let needle = 1;', '']);
  await keys('C-c C-p');
  assert.equal(b.readOnly, false); assert.equal(b.evilState, 'normal');
  assert.equal(Ed.localValue(b, 'grep-edit-enabled'), true); assert.equal(Ed.localValue(Ed.getBuffer('*scratch-grep*'), 'grep-edit-enabled'), false, 'the mode is the buffer\'s own');
  assert.match(E.echo, /^Editing \*grep\*/);
  /* One edit by Evil keys (the text of the first row, from its point on), the others in place. */
  b.pt = b.text.indexOf('old needle one'); await keys('c w'); for (const ch of 'new') Ed.feedKey(ch); await keys('<escape>');
  assert.equal(glines()[4], 'alpha.txt:2:5:new needle one');
  setRow('crlf.txt:2:1:', 'pin in crlf');
  setRow('src/beta.rs:2:9:', '    let pin = 2;');
  writes.length = 0;
  await keys('C-c C-c');
  assert.equal(E.echo, 'Wrote 3 lines in 3 files');
  assert.equal(bytes('alpha.txt'), 'first line\nnew needle one\nmiddle\nold needle two\nlast\n', 'only the changed line of alpha.txt');
  assert.equal(bytes('crlf.txt'), 'top\r\npin in crlf\r\nbottom\r\n', 'a CRLF line keeps its \\r');
  assert.equal(bytes('src/beta.rs'), 'fn main() {\n    let pin = 2;\n}\n');
  assert.equal(bytes('none.txt'), 'nothing here\n');
  assert.deepEqual(writes.sort(), [at('alpha.txt'), at('crlf.txt'), at('src/beta.rs')], 'one write per file, none for a file with no change');
  assert.equal(b.readOnly, true, 'read-only again'); assert.equal(b.evilState, 'motion'); assert.equal(b.modified, false);
  assert.equal(Ed.localValue(b, 'grep-edit-enabled'), false);
  assert.equal(glines()[6], 'crlf.txt:2:1:pin in crlf', 'the buffer shows what was written');
  /* The rows are lines, not offsets: after the shorter texts were written, editing again finds the same four,
     and the status line (`… at 2026-11-16 09:46:54, …`, shaped like FILE:LINE:) is none of them. */
  await keys('C-c C-p');
  assert.deepEqual(b.grepEdit.rows.map((r: { line: number; file: string; n: number }) => [r.line, r.file, r.n]),
    [[4, at('alpha.txt'), 2], [5, at('alpha.txt'), 4], [6, at('crlf.txt'), 2], [7, at('src/beta.rs'), 2]]);
  await keys('C-c C-k');
});

test('stamping 3000 grep files does one stamp per file as each batch arrives', async t => {
  tree();
  const paths = Array.from({ length: 3000 }, (_, i) => `f${i}.txt`);
  const chunk = (names: string[]) => names.flatMap(name => [1, 2].map(line =>
    JSON.stringify({ type: 'match', data: { path: { text: name }, lines: { text: 'a needle\n' }, line_number: line, submatches: [{ start: 2, end: 8 }] } }))).join('\n') + '\n';
  let event!: ProcHandler, stamps = 0;
  const actual = proc.spawn;
  const spawn = t.mock.method(proc, 'spawn', (...args: Parameters<FakeProc['spawn']>) => {
    if (args[0][0] !== 'sh') return actual(...args); // Pinned direnv lookup is a separate process.
    event = args[2]; return -1;
  });
  stampFor = p => p.endsWith('/.envrc') ? null : `stamp-${++stamps}`;
  try {
    const run = await Ed.compile.grep(CMD, T);
    spawn.mock.restore();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    event('out', chunk(paths.slice(0, 1500)));
    t.mock.timers.tick(30);
    assert.equal(stamps, 1500, 'the first batch stamped its files once, before exit');
    event('out', chunk(paths.slice(1500)) + '{"type":"summary"}\n');
    t.mock.timers.tick(30);
    assert.equal(stamps, 3000, 'the second batch did not restamp any file');
    event('exit', { code: 0, signal: null, timedOut: false, truncated: false });
    await run.exit;
    assert.equal(stamps, 3000, 'exit does no further stamping');
    assert.equal(gbuf().grepRows.stamps.size, 3000);
  } finally { stampFor = null; }
});

test('a file changed since the search is refused and nothing of it is written; the others are; C-c C-k gives its rows back', async () => {
  tree(); await grep();
  await keys('C-c C-p');
  setRow('alpha.txt:2:5:', 'A1'); setRow('alpha.txt:4:5:', 'A2');
  setRow('crlf.txt:2:1:', 'C');
  setRow('src/beta.rs:2:9:', 'B');
  /* Another program changes alpha.txt after the search, on a line no row names: only the stamp can tell. */
  const stale = 'first line changed\nold needle one\nmiddle\nold needle two\nlast\n';
  fs.writeFileSync(at('alpha.txt'), stale);
  writes.length = 0;
  await keys('C-c C-c');
  assert.equal(bytes('alpha.txt'), stale, 'the stale file is as the other program left it');
  assert.ok(!writes.includes(at('alpha.txt')), 'no write reached it');
  assert.equal(bytes('crlf.txt'), 'top\r\nC\r\nbottom\r\n');
  assert.equal(bytes('src/beta.rs'), 'fn main() {\nB\n}\n');
  assert.equal(E.echo, 'Wrote 2 lines in 2 files; not written: alpha.txt: it changed since the search');
  const b = gbuf();
  assert.equal(b.readOnly, false, 'still editing: the refused rows keep their edits');
  assert.equal(glines()[4], 'alpha.txt:2:5:A1');
  /* A second C-c C-c refuses it again: the stamp is still not the search's. */
  writes.length = 0;
  await keys('C-c C-c');
  assert.equal(E.echo, 'Wrote 0 lines in 0 files; not written: alpha.txt: it changed since the search');
  assert.deepEqual(writes, []);
  await keys('C-c C-k');
  assert.equal(E.echo, 'Edits in *grep* given up');
  assert.deepEqual(glines().slice(4, 8), ['alpha.txt:2:5:old needle one', 'alpha.txt:4:5:old needle two', 'crlf.txt:2:1:C', 'src/beta.rs:2:9:B'], 'the refused rows show the search\'s text, the written ones what was written');
  assert.equal(b.readOnly, true); assert.equal(b.modified, false);
  assert.equal(bytes('alpha.txt'), stale);
});

test('without a changed stamp, a row whose line no longer holds what rg found refuses its file', async () => {
  /* Lines drift: one inserted above the rows of alpha.txt. The stamp is blind from the search on, so only the
     text can tell. */
  stampFor = () => 'same';
  try {
    tree(); await grep();
    await keys('C-c C-p');
    setRow('alpha.txt:4:5:', 'changed');
    setRow('src/beta.rs:2:9:', 'B');
    const drifted = 'inserted\nfirst line\nold needle one\nmiddle\nold needle two\nlast\n';
    fs.writeFileSync(at('alpha.txt'), drifted);
    writes.length = 0;
    await keys('C-c C-c');
    assert.equal(bytes('alpha.txt'), drifted);
    assert.ok(!writes.includes(at('alpha.txt')));
    assert.equal(E.echo, 'Wrote 1 line in 1 file; not written: alpha.txt: its line 2 is not what the search found');
  } finally { stampFor = null; await keys('C-c C-k'); }
});

test('a buffer visiting the file with unsaved changes refuses it; an unmodified one takes the new text', async t => {
  tree();
  const { readWithRevision, writeChecked, diskState, stamp } = checkedLocalFiles(T, EdFileCodec);
  host.files = { ...files, readWithRevision, writeChecked, diskState, stamp };
  t.after(() => { host.files = files; });
  const beta = L.call('find-file', [at('src/beta.rs')]), alpha = L.call('find-file', [at('alpha.txt')]);
  try {
  beta.pt = 0; Ed.insertText(beta, '// mine\n');
  assert.equal(beta.modified, true);
  Ed.setWindowBuffer(alpha);
  await keys('i x ESC'); await L.call('save-buffer', []);
  const before = 'xfirst line\nold needle one\nmiddle\nold needle two\nlast\n';
  const after = 'xfirst line\nA\nmiddle\nold needle two\nlast\n';
  assert.equal(alpha.text, before); assert.equal(alpha.modified, false);
  await grep();
  await keys('C-c C-p');
  setRow('alpha.txt:2:5:', 'A');
  setRow('src/beta.rs:2:9:', 'B');
  await keys('C-c C-c');
  assert.equal(E.echo, `Wrote 1 line in 1 file; not written: src/beta.rs: ${at('src/beta.rs')} has unsaved changes to it`);
  assert.equal(bytes('src/beta.rs'), 'fn main() {\n    let needle = 1;\n}\n');
  assert.equal(alpha.text, after, 'the visiting buffer follows');
  assert.equal(alpha.modified, false);
  Ed.undoStep(alpha);
  assert.equal(alpha.text, before, 'one undo restores the pre-write text');
  assert.equal(alpha.modified, true, 'the pre-write text now differs from disk');
  assert.equal(bytes('alpha.txt'), after, 'undo does not rewrite the file');
  Ed.undoStep(alpha);
  assert.equal(alpha.text, before.slice(1), 'the previous edit stays in the undo tree');
  Ed.redoStep(alpha);
  assert.equal(alpha.text, before); assert.equal(alpha.modified, true);
  Ed.redoStep(alpha);
  assert.equal(alpha.text, after);
  assert.equal(alpha.modified, false, 'redo returns to the saved node');
  await keys('C-c C-k');
  // The legacy grep writer reports a stamp, not a checked publication receipt.
  // It cannot silently authorize a later overwrite by the lifecycle writer.
  Ed.setWindowBuffer(alpha); alpha.pt = 0; Ed.insertText(alpha, 'y');
  await keys('<cmd:save-buffer>');
  assert.match(E.prompt ?? '', /verified disk baseline/);
  assert.equal(bytes('alpha.txt'), after);
  Ed.feedKey('y', true); await Ed.whenIdle();
  assert.match(E.echo, /^Wrote /);
  assert.equal(bytes('alpha.txt'), 'y' + after);
  } finally { for (const b of [alpha, beta]) Ed.closeServerBuffer(b); }
});

test('lines added refuse the whole write; a changed prefix refuses its file; a changed line that is no row is put back', async () => {
  tree(); await grep();
  await keys('C-c C-p');
  const b = gbuf();
  setRow('src/beta.rs:2:9:', 'B');
  const before = b.text;
  const i = b.text.indexOf('crlf.txt'); Ed.editText(b, i, 0, 'extra\n');
  writes.length = 0;
  await keys('C-c C-c');
  assert.match(E.echo, /^Lines were added to \*grep\* or taken from it/);
  assert.deepEqual(writes, [], 'nothing written');
  assert.equal(b.readOnly, false, 'still editing');
  Ed.applyLineDiff(b, before);
  /* The prefix of alpha.txt's first row and the header's first line changed: alpha.txt is refused, the header
     put back, and src/beta.rs written. */
  setRow('alpha.txt:4:5:', 'A2');
  const a = b.text.indexOf('alpha.txt:2:5:'); Ed.editText(b, a + 10, 1, '9');
  Ed.editText(b, 0, 3, '!!!');
  await keys('C-c C-c');
  assert.equal(E.echo, 'Wrote 1 line in 1 file; 1 changed line that is no row put back; not written: alpha.txt: its row on line 5 of *grep* had its alpha.txt:2:5: changed');
  assert.deepEqual(writes, [at('src/beta.rs')]);
  assert.equal(bytes('src/beta.rs'), 'fn main() {\nB\n}\n');
  assert.equal(bytes('alpha.txt'), 'first line\nold needle one\nmiddle\nold needle two\nlast\n');
  assert.ok(glines()[0].startsWith('-*- mode: grep'), 'the header is back');
  assert.equal(glines()[4], 'alpha.txt:9:5:old needle one', 'the refused row keeps its edit');
  assert.equal(b.readOnly, false, 'still editing');
  await keys('C-c C-k');
});

test(':%s over all of *grep* writes every row; the command line holding the pattern is put back; a file named by the pattern is refused alone', async () => {
  tree();
  fs.writeFileSync(at('needle.txt'), 'a needle here\n');
  await grep();
  const b = gbuf(), command = glines()[3], status = glines().slice(9);
  assert.equal(command, CMD);
  await keys('C-c C-p');
  writes.length = 0;
  await keys(':'); for (const ch of '%s/needle/pin/g') Ed.feedKey(ch); await keys('<return>');
  assert.equal(glines()[3], CMD.replace('needle', 'pin'), 'the substitution reached the command line');
  await keys('C-c C-c');
  assert.equal(E.echo, 'Wrote 4 lines in 3 files; 1 changed line that is no row put back; not written: needle.txt: its row on line 8 of *grep* had its needle.txt:1:3: changed');
  assert.equal(bytes('alpha.txt'), 'first line\nold pin one\nmiddle\nold pin two\nlast\n');
  assert.equal(bytes('crlf.txt'), 'top\r\npin in crlf\r\nbottom\r\n');
  assert.equal(bytes('src/beta.rs'), 'fn main() {\n    let pin = 1;\n}\n');
  assert.equal(bytes('needle.txt'), 'a needle here\n');
  assert.deepEqual(writes.sort(), [at('alpha.txt'), at('crlf.txt'), at('src/beta.rs')]);
  assert.equal(glines()[3], command, 'the command line is as the grep ran it');
  assert.deepEqual(glines().slice(9), status, 'and so is the status line');
  assert.equal(b.readOnly, false, 'still editing: needle.txt\'s row');
  await keys('C-c C-k');
  assert.equal(glines()[7], 'needle.txt:1:3:a needle here');
});

test('outside Evil, C-c C-p, typing and C-c C-c write the row; Emacs state stays Emacs state', async () => {
  tree(); await grep();
  const b = gbuf();
  L.call('evil-mode', []);
  try {
    assert.equal(E.evil, false);
    await keys('C-c C-p');
    assert.equal(b.readOnly, false);
    b.pt = b.text.indexOf('    let needle') + 4;
    for (const ch of 'mut') Ed.feedKey(ch);
    await keys('SPC');
    await Ed.whenIdle();
    await keys('C-c C-c');
    assert.equal(E.echo, 'Wrote 1 line in 1 file');
    assert.equal(bytes('src/beta.rs'), 'fn main() {\n    mut let needle = 1;\n}\n');
  } finally { L.call('evil-mode', []); }
  assert.equal(E.evil, true);
  L.call('evil-emacs-state', []);
  await keys('C-c C-p');
  assert.equal(b.evilState, 'emacs');
  await keys('C-c C-k');
  assert.equal(b.evilState, 'emacs');
});

test('one map of true names per C-c C-c: writing 200 files with 50 visiting buffers open', async () => {
  fs.rmSync(T, { recursive: true, force: true });
  fs.mkdirSync(T, { recursive: true });
  for (let i = 0; i < 200; i++) fs.writeFileSync(at(`f${String(i).padStart(3, '0')}.txt`), 'a needle\n');
  for (let i = 0; i < 50; i++) fs.writeFileSync(at(`v${i}.txt`), 'visited\n');
  const visiting = Array.from({ length: 50 }, (_, i) => L.call('find-file', [at(`v${i}.txt`)]));
  try {
    await grep();
    await keys('C-c C-p');
    const b = gbuf(); Ed.applyLineDiff(b, b.text.split('\n').map((l: string) => (/^f\d+\.txt:/.test(l) ? l.replace('needle', 'pin') : l)).join('\n'));
    truenames = 0;
    await keys('C-c C-c');
    assert.equal(E.echo, 'Wrote 200 lines in 200 files');
    assert.equal(bytes('f199.txt'), 'a pin\n');
    assert.ok(truenames <= 200 + 50, `${truenames} true names for 200 files and 50 buffers`);
  } finally {
    // The legacy files fixture cannot verify a close; these visits only belong to this case.
    for (const v of visiting) Ed.closeServerBuffer(v);
  }
});

test('a file of mixed line ends keeps its \\r on the CRLF line written; a byte order mark is kept', async () => {
  tree();
  fs.writeFileSync(at('mixed.txt'), 'lf\nneedle crlf\r\nneedle lf\n');
  fs.writeFileSync(at('bom.txt'), '﻿needle first\nsecond\n');
  await grep(`${CMD} mixed.txt bom.txt`);
  await keys('C-c C-p');
  setRow('mixed.txt:2:1:', 'pin crlf'); setRow('mixed.txt:3:1:', 'pin lf');
  assert.equal(glines()[lineOf('bom.txt:')], 'bom.txt:1:4:\\ufeffneedle first');
  setRow('bom.txt:1:4:\\ufeff', 'pin first');
  await keys('C-c C-c');
  assert.equal(E.echo, 'Wrote 3 lines in 2 files');
  assert.equal(bytes('mixed.txt'), 'lf\npin crlf\r\npin lf\n');
  assert.equal(bytes('bom.txt'), '﻿pin first\nsecond\n');
});

test('no editing while the grep runs, nor in *compilation*; C-c C-c with no change writes nothing', async () => {
  tree();
  Ed.deleteOtherWindows(); Ed.setWindowBuffer(Ed.getBufferCreate('*scratch-grep*'));
  const c = await Ed.compile.grep(`sleep 0.5; ${CMD}`, T);
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === gbuf()));
  await assert.rejects(Promise.resolve().then(() => L.call('grep-change-to-grep-edit-mode', [])), (e: unknown) => /still running/.test(Ed.errorText(e)));
  assert.equal(gbuf().readOnly, true);
  await c.exit;
  const k = await Ed.compile.start('true', T); await k.exit;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === k.buffer));
  assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), (e: unknown) => /Not a grep's output/.test(Ed.errorText(e)));
  await grep();
  await keys('C-c C-p'); writes.length = 0;
  await keys('C-c C-c');
  assert.equal(E.echo, '(No changes to write)'); assert.deepEqual(writes, []); assert.equal(gbuf().readOnly, true);
});

test('rg --vimgrep rows of one line: one changed is written, two changed differently refuse the file', async () => {
  tree();
  fs.writeFileSync(at('alpha.txt'), 'needle and needle\n');
  await grep('rg --vimgrep --sort=path needle alpha.txt');
  assert.deepEqual(glines().slice(4, 6), ['alpha.txt:1:1:needle and needle', 'alpha.txt:1:12:needle and needle']);
  await keys('C-c C-p');
  setRow('alpha.txt:1:1:', 'pin and needle'); setRow('alpha.txt:1:12:', 'needle and pin');
  await keys('C-c C-c');
  assert.equal(E.echo, 'Wrote 0 lines in 0 files; not written: alpha.txt: two rows of its line 1 were changed to different texts');
  assert.equal(bytes('alpha.txt'), 'needle and needle\n');
  setRow('alpha.txt:1:12:', 'needle and needle');
  await keys('C-c C-c');
  assert.equal(E.echo, 'Wrote 1 line in 1 file');
  assert.equal(bytes('alpha.txt'), 'pin and needle\n');
  assert.deepEqual(glines().slice(4, 6), ['alpha.txt:1:1:pin and needle', 'alpha.txt:1:12:pin and needle'], 'the other row of the line shows the written text');
});

test('Latin-1 search edits keep the file encoding and refuse an unencodable replacement', async () => {
  tree();
  const latin = Buffer.concat([Buffer.from('needle readable\nneedle '), Buffer.from([0xe9, 0x0a])]);
  fs.writeFileSync(at('latin.txt'), latin);
  await grep('rg -nSH --no-heading --column needle latin.txt');
  assert.deepEqual(glines().slice(4, 6), ['latin.txt:1:1:needle readable', 'latin.txt:2:1:needle é']);
  await keys('C-c C-p');
  setRow('latin.txt:1:1:', 'needle edited');
  setRow('latin.txt:2:1:', 'needle €');
  await keys('C-c C-c');
  assert.match(E.echo, /cannot be saved as Latin-1/);
  assert.deepEqual(fs.readFileSync(at('latin.txt')), latin);
  setRow('latin.txt:2:1:', 'needle à');
  await keys('C-c C-c');
  assert.equal(E.echo, 'Wrote 2 lines in 1 file');
  assert.deepEqual(fs.readFileSync(at('latin.txt')), Buffer.from('needle edited\nneedle à\n', 'latin1'));
});

test('structured file names and line text round-trip independently of escaped display', async () => {
  tree();
  const name = 'chapter:2:notes\nmore.txt';
  fs.writeFileSync(at(name), 'needle\tlast\rpart \x1b[0m \\r'); // intentionally no final newline
  const prefix = 'chapter:2:notes\\x0amore.txt:1:1:';
  await grep("rg --column -F -e 'needle' --sort path");
  assert.equal(glines()[lineOf(prefix)], prefix + 'needle\\tlast\\rpart \\x1b[0m \\\\r');
  await keys('C-c C-p');
  setRow(prefix, 'new\\tlast\\rpart \\x1b[0m \\\\r');
  writes.length = 0;
  await keys('C-c C-c');
  assert.deepEqual(writes, [at(name)]);
  assert.equal(bytes(name), 'new\tlast\rpart \x1b[0m \\r');
});

test('a host with no byte-path support refuses non-UTF-8 filenames', async () => {
  tree();
  const file = Buffer.concat([Buffer.from(at('note-')), Buffer.from([0xff])]);
  fs.writeFileSync(file, 'needle in file\n');
  await grep('rg -F "needle in file"');
  assert.match(gbuf().text, /Match skipped: filename is not representable/);
  assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), /No editable rows/);
  assert.equal(gbuf().readOnly, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'needle in file\n');
});

test('a byte-capable host edits the original raw filename, not a similar UTF-8 spelling', async () => {
  tree();
  const file = rawName(at('note-\udcff'));
  const other = at('note-ÿ');
  fs.writeFileSync(file, 'needle here\n');
  fs.writeFileSync(other, 'needle here\n');
  pathFromBytes = bytes => Buffer.from(bytes).toString('latin1').replace(/ÿ/g, '\udcff');
  try {
    await grep('rg -F "needle here"');
    await keys('C-c C-p');
    setRow('note-\\udcff:1:', 'edited');
    await keys('C-c C-c');
    assert.equal(E.echo, 'Wrote 1 line in 1 file');
    assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
    assert.equal(fs.readFileSync(other, 'utf8'), 'needle here\n');
  } finally { pathFromBytes = undefined; }
});

test('shell pipelines and incomplete structured searches remain read-only', async () => {
  tree();
  await grep('rg -nH -F needle alpha.txt | cat');
  assert.ok(glines().includes('alpha.txt:2:old needle one'));
  assert.equal(gbuf().grepRows, undefined);
  assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), /read-only/);
  const spawn = proc.spawn;
  proc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
    if (kind === 'exit' && typeof data !== 'string') on(kind, { ...data, stdoutComplete: false });
    else on(kind, data);
  });
  try {
    await grep();
    assert.ok(glines().includes('alpha.txt:2:5:old needle one'));
    assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), /read-only/);
  } finally { proc.spawn = spawn; }
  assert.equal(bytes('alpha.txt'), 'first line\nold needle one\nmiddle\nold needle two\nlast\n');
});

test('C-c C-c over many slow files bounds the writes per turn; *grep* is read-only until the last', async t => {
  fs.rmSync(T, { recursive: true, force: true });
  fs.mkdirSync(T, { recursive: true });
  const N = 600;
  for (let i = 0; i < N; i++) fs.writeFileSync(at(`f${String(i).padStart(3, '0')}.txt`), 'a needle\n');
  await grep();
  await keys('C-c C-p');
  const b = gbuf(); Ed.applyLineDiff(b, b.text.split('\n').map((l: string) => (/^f\d+\.txt:/.test(l) ? l.replace('needle', 'pin') : l)).join('\n'));
  // A deterministic 3 ms per write against the 5 ms slice: no more than two writes before yielding.
  let now = 0, largest = 0;
  const clock = t.mock.method(performance, 'now', () => now);
  onWrite = () => { now += 3; };
  writes.length = 0;
  const call = Ed.runCallback;
  Ed.runCallback = (fn: () => unknown) => {
    const before = writes.length;
    try { return call(fn); } finally { largest = Math.max(largest, writes.length - before); }
  };
  try {
    for (const k of Ed.kbd('C-c C-c').split(' ')) Ed.feedKey(k); await Ed.whenIdle();
    assert.ok(writes.length <= 2, `the first slice wrote ${writes.length} files`);
    assert.ok(b.grepEdit && b.grepEdit.writing, 'the command returned before the last slice');
    assert.match(E.echo, /^Writing the rows of \*grep\*: \d+ of 600 files$/);
    assert.ok(b.readOnly, '*grep* is read-only while its rows are written');
    assert.equal(b.evilState, 'motion');
    assert.throws(() => L.call('grep-edit-finish', []), (e: unknown) => /being written/.test(Ed.errorText(e)));
    assert.throws(() => L.call('grep-edit-abort', []), (e: unknown) => /being written/.test(Ed.errorText(e)));
    const n = proc.calls.length; Ed.feedKey('g'); Ed.feedKey('r'); await Ed.whenIdle();
    assert.equal(proc.calls.length, n, 'no grep ran'); assert.match(E.echo, /being written/);
    await written();
  } finally { clock.mock.restore(); onWrite = null; Ed.runCallback = call; }
  assert.ok(largest <= 2, `a scheduled slice wrote ${largest} files`);
  assert.equal(writes.length, N, 'each file once');
  assert.equal(E.echo, `Wrote ${N} lines in ${N} files`);
  assert.equal(bytes('f000.txt'), 'a pin\n'); assert.equal(bytes('f599.txt'), 'a pin\n');
  assert.ok(!b.grepEdit && b.readOnly, 'read-only, the editing over');
});

test('rerunning a grep refuses an output buffer with unsaved rows', async () => {
  tree(); await grep();
  const before = gbuf();
  await keys('C-c C-p');
  before.pt = before.text.indexOf('old needle one');
  Ed.insertText(before, 'unsaved edition: ');
  assert.equal(before.modified, true);
  const oldText = before.text, calls = proc.calls.length;
  await keys('g r');
  assert.match(E.echo, /owned|changed|output/i); assert.equal(proc.calls.length, calls);
  assert.equal(before.text, oldText);
  assert.equal(before.modified, true);
  assert.ok(before.grepEdit);
  assert.match(bytes('alpha.txt'), /old needle one/);
});
