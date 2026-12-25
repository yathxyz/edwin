// save-place (point remembered per file, put back on a fresh visit) and recentf (the recently visited files):
// what is recorded and when, the limits and exclusions, the stores' format, and where the restore runs relative
// to the conflict check of the visit. Headless Edwin on the Node host with files on disk; one Edwin per process,
// so the cases run in order. Follows EDWIN_TEST_MODE.
// Run: node --test test/save-place.test.mts
import { after, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-save-place-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const host = createHost({ workers: false }) as NodeHost & { files?: unknown };
const Ed: Edwin = loadEdwin(host, { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
const disk = checkedLocalFiles(root, globalThis.EdFileCodec);
host.files = {
  ...disk,
  label: (p: string) => path.relative(root, p),
  async preview(n: string) { return disk.read(n); },
  remove: (n: string) => fs.rmSync(disk.resolve(n), { force: true }),
  list: () => fs.readdirSync(root),
};
const exits: number[] = [];
Ed.hooks.killEmacs = (code: number) => { exits.push(code); host.suspend(); };
const ev = (src: string) => { L.resetOps(); return L.evalText(src); };
ev('(set! corfu-auto #f) (global-auto-revert-mode 0)');

const feed = async (keys: string[]) => { for (const k of keys) Ed.feedKey(k); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch)));
const abs = (name: string) => path.join(root, name);
const write = (name: string, text: string) => { fs.mkdirSync(path.dirname(abs(name)), { recursive: true }); fs.writeFileSync(abs(name), text); };
/* No file buffer left, nothing pending in the stores. */
async function fresh() {
  await keys('ESC'); if (E.mini) Ed.abortMini();
  Ed.deleteOtherWindows();
  for (const b of E.buffers.slice()) if (b.file) Ed.closeServerBuffer(b);
  Ed.setWindowBuffer(Ed.getBuffer('*scratch*'));
  host.suspend();
}
const visit = (name: string) => type(`:e ${name}\n`);
const places = () => JSON.parse(host.storage.get('edwin:places') ?? '{}');
const recent = () => JSON.parse(host.storage.get('edwin:recentf') ?? '[]');
const LINES = 'one\ntwo\nthree\nfour\nfive\n';

test('a fresh visit puts point back where it was; a visit to a live buffer leaves point alone', async () => {
  await fresh();
  write('a.txt', LINES);
  await visit('a.txt');
  assert.equal(E.current.pt, 0);
  await keys('j j l');
  assert.equal(E.current.pt, 9);
  host.suspend();
  assert.equal(places()[abs('a.txt')], 9);
  await keys('g g');
  Ed.setWindowBuffer(Ed.getBuffer('*scratch*')); // then back: the buffer is live, its point stays
  await visit('a.txt');
  assert.equal(E.current.pt, 0);
  await fresh();
  await visit('a.txt');
  assert.equal(E.current.pt, 0, 'the place recorded last was the top');
  await keys('G');
  const end = E.current.pt;
  await fresh();
  await visit('a.txt');
  assert.equal(E.current.pt, end);
});

test('a place past the end of a file that shrank is clamped to its end', async () => {
  await fresh();
  write('shrink.txt', LINES.repeat(4));
  await visit('shrink.txt');
  await keys('G');
  assert.ok(E.current.pt > 20);
  await fresh();
  write('shrink.txt', 'ab\ncd\nef\n');
  await visit('shrink.txt');
  assert.equal(E.current.pt, 6, 'the end, then the start of the last line in Normal state');
});

test('save-place-mode #f restores nothing but still records', async () => {
  await fresh();
  write('off.txt', LINES);
  ev('(set! save-place-mode #f)');
  try {
    await visit('off.txt');
    await keys('j j');
    await fresh();
    assert.equal(places()[abs('off.txt')], 8);
    await visit('off.txt');
    assert.equal(E.current.pt, 0);
  } finally { ev('(set! save-place-mode #t)'); }
  await fresh();
  await visit('off.txt');
  assert.equal(E.current.pt, 0, 'the top was recorded after the visit with the mode off');
});

test('save-place-ignore-files-regexp: an ignored file is neither restored nor recorded; an invalid regexp ignores nothing', async () => {
  await fresh();
  write('.git/COMMIT_EDITMSG', LINES);
  write('kept.txt', LINES);
  for (const [name, kept] of [['.git/COMMIT_EDITMSG', false], ['kept.txt', true]] as [string, boolean][]) {
    await visit(name);
    await keys('j');
    await fresh();
    assert.equal(abs(name) in places(), kept, name);
    await visit(name);
    assert.equal(E.current.pt, kept ? 4 : 0, name);
    await fresh();
  }
  ev('(set! save-place-ignore-files-regexp "(")');
  try {
    await visit('.git/COMMIT_EDITMSG');
    await keys('j j');
    await fresh();
    await visit('.git/COMMIT_EDITMSG');
    assert.equal(E.current.pt, 8);
  } finally { ev(`(set! save-place-ignore-files-regexp "(^|/)(COMMIT_EDITMSG|MERGE_MSG|TAG_EDITMSG|EDIT_DESCRIPTION|git-rebase-todo|addp-hunk-edit\\\\.diff|svn-commit\\\\.tmp)$")`); }
  await fresh();
  ev('(set! save-place-ignore-files-regexp "\\\\d\\\\.txt$")'); // JavaScript syntax, as before: \d is a digit
  try {
    write('n1.txt', LINES);
    await visit('n1.txt');
    await keys('j');
    await fresh();
    assert.equal(abs('n1.txt') in places(), false);
  } finally { ev(`(set! save-place-ignore-files-regexp "(^|/)(COMMIT_EDITMSG|MERGE_MSG|TAG_EDITMSG|EDIT_DESCRIPTION|git-rebase-todo|addp-hunk-edit\\\\.diff|svn-commit\\\\.tmp)$")`); }
});

test('save-place-limit keeps the most recently visited files', async () => {
  await fresh();
  ev('(set! save-place-limit 2)');
  try {
    for (const name of ['l1.txt', 'l2.txt', 'l3.txt']) {
      write(name, LINES);
      await visit(name);
      await keys('j');
      await fresh();
    }
    assert.deepEqual(Object.keys(places()), [abs('l2.txt'), abs('l3.txt')]);
    await visit('l2.txt');
    assert.equal(E.current.pt, 4);
    await keys('j');
    await fresh();
    assert.deepEqual(Object.keys(places()), [abs('l3.txt'), abs('l2.txt')]);
  } finally { ev('(set! save-place-limit 600)'); }
});

test('recentf: visits and saves put the file first; recentf-max-saved-items bounds the list; recentf-mode #f records nothing', async () => {
  await fresh();
  for (const name of ['r1.txt', 'r2.txt', 'r3.txt']) { write(name, 'x\n'); await visit(name); }
  assert.deepEqual(L.arr(ev('(recentf-list)')).slice(0, 3), ['r3.txt', 'r2.txt', 'r1.txt']);
  await visit('r1.txt'); // a live buffer: still a visit
  assert.deepEqual(L.arr(ev('(recentf-list)')).slice(0, 3), ['r1.txt', 'r3.txt', 'r2.txt']);
  const r2 = E.buffers.find((b: Edwin) => b.file === abs('r2.txt'));
  Ed.setWindowBuffer(r2); // shown, not visited
  assert.equal(L.arr(ev('(recentf-list)'))[0], 'r1.txt');
  await type('ix');
  await keys('ESC');
  await type(':w\n');
  assert.equal(fs.readFileSync(abs('r2.txt'), 'utf8'), 'xx\n');
  assert.equal(L.arr(ev('(recentf-list)'))[0], 'r2.txt', 'a save');
  await type(':w r4.txt\n');
  assert.equal(fs.readFileSync(abs('r4.txt'), 'utf8'), 'xx\n');
  assert.equal(L.arr(ev('(recentf-list)'))[0], 'r2.txt', 'a copy written is not recorded');
  await visit('r4.txt');
  host.suspend();
  assert.equal(recent()[0], abs('r4.txt'));
  ev('(set! recentf-max-saved-items 2)');
  try {
    await visit('r3.txt');
    host.suspend();
    assert.deepEqual(recent(), [abs('r3.txt'), abs('r4.txt')]);
  } finally { ev('(set! recentf-max-saved-items 300)'); }
  ev('(set! recentf-mode #f)');
  try {
    await visit('r1.txt');
    host.suspend();
    assert.deepEqual(recent(), [abs('r3.txt'), abs('r4.txt')]);
  } finally { ev('(set! recentf-mode #t)'); }
});

test('recentf-cleanup forgets files that no longer exist', async () => {
  await fresh();
  for (const name of ['c1.txt', 'c2.txt']) { write(name, 'x\n'); await visit(name); }
  await fresh();
  fs.rmSync(abs('c2.txt'));
  assert.equal(recent()[0], abs('c2.txt'));
  await keys('<cmd:recentf-cleanup>');
  host.suspend();
  assert.equal(recent().includes(abs('c2.txt')), false);
  assert.equal(recent()[0], abs('c1.txt'));
});

test('a fresh visit restores point before the conflict check runs, and the check still turns its mode on', async () => {
  await fresh();
  const text = 'top\nsecond\n<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\nend\n';
  write('conflict.txt', text);
  await visit('conflict.txt');
  ev('(vc-conflict-mode 0)');
  await keys('j');
  await fresh();
  ev(`(define seen '())
      (define vc--conflict-check-original vc--conflict-check)
      (define (vc--conflict-check) (set! seen (cons (list (point) vc-conflict-enabled) seen)) (vc--conflict-check-original))`);
  try {
    await visit('conflict.txt');
    assert.deepEqual(L.arr(ev('seen')).map((x: Edwin) => L.arr(x)), [[5, false]]);
    assert.equal(E.current.pt, 4);
    assert.equal(ev('vc-conflict-enabled'), true);
  } finally { ev('(set! vc--conflict-check vc--conflict-check-original)'); }
});

test('the stores keep their format: edwin:places maps a file to its 0-based point, edwin:recentf lists files', async () => {
  await fresh();
  write('fmt.txt', LINES);
  await visit('fmt.txt');
  await keys('j l');
  await fresh();
  assert.equal(places()[abs('fmt.txt')], 5);
  assert.equal(recent()[0], abs('fmt.txt'));
  host.storage.set('edwin:places', JSON.stringify({ [abs('fmt.txt')]: 2 }));
  host.storage.set('edwin:recentf', JSON.stringify([abs('kept.txt'), abs('fmt.txt')]));
  Ed.reloadPersistent();
  await visit('fmt.txt');
  assert.equal(E.current.pt, 2);
  assert.deepEqual(L.arr(ev('(recentf-list)')).slice(0, 2), ['fmt.txt', 'kept.txt']);
});

test('what another Edwin wrote to the stores stays there, but for the files forgotten here', async () => {
  await fresh();
  write('mine.txt', LINES); write('forgotten.txt', LINES); write('theirs.txt', LINES);
  await visit('forgotten.txt');
  await fresh();
  host.storage.set('edwin:places', JSON.stringify({ ...places(), [abs('theirs.txt')]: 4 }));
  host.storage.set('edwin:recentf', JSON.stringify([abs('theirs.txt'), ...recent()]));
  await visit('mine.txt');
  await keys('j');
  await fresh();
  assert.deepEqual(recent().slice(0, 3), [abs('mine.txt'), abs('theirs.txt'), abs('forgotten.txt')]);
  assert.equal(places()[abs('theirs.txt')], 4); assert.equal(places()[abs('mine.txt')], 4);
  assert.deepEqual(L.arr(ev('(recentf-list)')).slice(0, 2), ['mine.txt', 'theirs.txt']);
  await visit('theirs.txt');
  assert.equal(E.current.pt, 4, 'their place is known here');
  fs.rmSync(abs('forgotten.txt'));
  await keys('<cmd:recentf-cleanup>');
  await fresh();
  assert.equal(recent().includes(abs('forgotten.txt')), false);
  assert.deepEqual(recent().slice(0, 2), [abs('theirs.txt'), abs('mine.txt')]);
  host.storage.set('edwin:recentf', JSON.stringify([abs('mine.txt')])); // Another Edwin forgot theirs.txt.
  await visit('mine.txt');
  await fresh();
  assert.deepEqual(recent(), [abs('mine.txt')]);
});

test('a visit and a point that could not be written are written later, the newest point last', async () => {
  await fresh();
  write('locked.txt', LINES);
  const { storage } = host, held: ((ok: boolean) => void)[] = [];
  storage.update = (key: string, update: (text: string | null) => string) => {
    update(storage.get(key));
    return new Promise<void>((done, fail) => held.push(ok => {
      if (!ok) return fail(new Error('locked'));
      storage.set(key, update(storage.get(key))); done();
    }));
  };
  const answer = async (ok: boolean) => { for (const f of held.splice(0)) { f(ok); await Ed.whenIdle(); } };
  try {
    await visit('locked.txt'); await keys('j'); host.suspend();
    await keys('j'); host.suspend();
    assert.ok(held.length >= 3, String(held.length));
    await answer(false);
    assert.equal(recent().includes(abs('locked.txt')), false);
    host.suspend(); await answer(true);
    assert.equal(recent()[0], abs('locked.txt')); assert.equal(places()[abs('locked.txt')], 8);
    host.suspend(); assert.equal(held.length, 0, 'nothing is left to write');
  } finally { delete storage.update; }
});

test('a choice at M-x that could not be written is written later, unless the choices were forgotten', async () => {
  await fresh();
  const { storage } = host, held: ((ok: boolean) => void)[] = [];
  const count = () => JSON.parse(storage.get('edwin:prescient') ?? 'null')?.kinds.command?.['end-of-buffer']?.[0] ?? 0;
  storage.update = (key: string, update: (text: string | null) => string) => new Promise<void>((done, fail) => held.push(ok => {
    if (!ok) return fail(new Error('locked'));
    storage.set(key, update(storage.get(key))); done();
  }));
  const answer = async (ok: boolean) => { for (const f of held.splice(0)) { f(ok); await Ed.whenIdle(); } };
  const choose = async () => { await keys('M-x'); await type('end-of-buffer\n'); host.suspend(); };
  const before = count();
  try {
    await choose(); await answer(false);
    assert.equal(count(), before);
    await choose(); await answer(true);
    host.suspend(); await answer(true);
    assert.equal(count(), before + 2);
    await choose(); ev('(prescient-forget!)'); await answer(false);
    host.suspend(); await answer(true);
    assert.equal(held.length, 0, 'nothing is left to write');
    assert.equal(count(), before + 2, 'the choice from before is not written after all');
  } finally { delete storage.update; }
});

test('kill-emacs after file visits flushes the stores', async () => {
  await fresh();
  write('quit.txt', LINES);
  await visit('quit.txt');
  await keys('j j j');
  await keys('<cmd:kill-emacs>');
  assert.deepEqual(exits, [0]);
  assert.equal(places()[abs('quit.txt')], 14);
  assert.equal(recent()[0], abs('quit.txt'));
  exits.length = 0;
});

/* ---------- the primitives under the policy, and the policy failing ---------- */

const raises = (src: string, re: RegExp) => assert.throws(() => ev(src), re, src);
const storeText = () => [host.storage.get('edwin:places'), host.storage.get('edwin:recentf')];

test('find-file-functions get the buffer, whether the visit read the file afresh and the file; after-write-functions the buffer and the file', async () => {
  await fresh();
  write('h.txt', 'x\n');
  ev(`(define ff-seen '())
      (define (ff-record b . rest) (set! ff-seen (cons (cons (eq? b (current-buffer)) rest) ff-seen)))
      (add-hook! 'find-file-functions ff-record #t) (add-hook! 'after-write-functions ff-record #t)`);
  try {
    await visit('h.txt');
    Ed.setWindowBuffer(Ed.getBuffer('*scratch*'));
    await visit('h.txt');
    await type('iy');
    await keys('ESC');
    await type(':w\n');
    assert.deepEqual(L.arr(ev('(reverse ff-seen)')).map((x: Edwin) => L.arr(x)),
      [[true, true, abs('h.txt')], [true, false, abs('h.txt')], [true, abs('h.txt')]]);
  } finally { ev(`(remove-hook! 'find-file-functions ff-record) (remove-hook! 'after-write-functions ff-record)`); }
});

/* Calls HOOK's functions as the host does after writing BUFFER to NAME, with PROBE (a Scheme lambda) added first. */
function withWriteProbe(probe: string, body: () => void) {
  ev(`(define probe ${probe}) (add-hook! 'after-write-functions probe)`);
  try { body(); } finally { ev(`(remove-hook! 'after-write-functions probe)`); }
}

test('the primitives act only on the buffer of the event the host reports, for the file the host named', async () => {
  await fresh();
  write('ev.txt', LINES);
  write('other.txt', LINES);
  await visit('other.txt');
  ev('(define other (current-buffer))');
  const before = (host.suspend(), storeText());
  // Outside any event no buffer has a key, a visited one included, nor one whose file name is changed.
  for (const call of ['(%recentf-record! other 300)', '(%save-place-record! other 600)', '(%save-place-restore! other)'])
    assert.equal(ev(call), false, call);
  const named = Ed.getBufferCreate('*named*');
  named.file = abs('secret.txt');
  assert.equal(ev('(%recentf-record! (get-buffer "*named*") 300)'), false);
  assert.equal(ev('(%save-place-record! (get-buffer "*named*") 600)'), false);
  named.file = null; Ed.closeServerBuffer(named);
  host.suspend();
  assert.deepEqual(storeText(), before, 'nothing recorded outside an event');
  // During a write event only its buffer has a key, and it is the name the host gave, not the buffer's file.
  ev('(define ev-other #f) (define ev-self #f) (define ev-ran #f)');
  withWriteProbe('(lambda (b . _) (set! ev-ran #t) (set! ev-other (%recentf-record! other 300)) (set! ev-self (%recentf-record! b 300)))', () => {
    const scratch = Ed.getBuffer('*scratch*');
    Ed.hooks.wrote(scratch, abs('ev.txt'));
    assert.deepEqual([ev('ev-self'), ev('ev-other')], [true, false]);
    host.suspend();
    assert.equal(recent()[0], abs('ev.txt'));
    assert.equal(recent().includes(abs('secret.txt')), false);
    // A name too long to store still runs the functions; only the store primitives decline it.
    ev('(set! ev-ran #f)');
    Ed.hooks.wrote(scratch, '/' + 'x'.repeat(5000));
    assert.deepEqual([ev('ev-ran'), ev('ev-self')], [true, false]);
  });
});

test('the primitives take only a buffer: a path, a name, a symbol or a number is refused and records nothing', async () => {
  await fresh();
  const before = storeText();
  for (const bad of [`"${abs('a.txt')}"`, '"/etc/passwd"', "'a.txt", '42', "'()", '(list (current-buffer))'])
    for (const call of [`(%save-place-restore! ${bad})`, `(%save-place-record! ${bad} 10)`, `(%recentf-record! ${bad} 10)`])
      raises(call, /expected a buffer/);
  host.suspend();
  assert.deepEqual(storeText(), before);
});

test('a buffer killed by a function has no key, the functions after it do not run, and the current buffer stays live', async () => {
  await fresh();
  const doomed = Ed.getBufferCreate('*doomed*');
  ev('(define after-ran #f) (define dead-record #t)');
  ev(`(define (after-kill . _) (set! after-ran #t)) (add-hook! 'after-write-functions after-kill)`);
  try {
    withWriteProbe('(lambda (b . _) (kill-buffer b) (set! dead-record (%recentf-record! b 300)))', () => {
      E.current = doomed;
      Ed.hooks.wrote(doomed, abs('doomed.txt'));
    });
  } finally { ev(`(remove-hook! 'after-write-functions after-kill)`); }
  assert.equal(Ed.bufferLive(doomed), false);
  assert.deepEqual([ev('dead-record'), ev('after-ran')], [false, false]);
  assert.equal(Ed.bufferLive(E.current), true, 'the killed buffer is not made current again');
  host.suspend();
  assert.equal(recent().includes(abs('doomed.txt')), false);
});

test('the restore acts on its buffer, only on a fresh visit, keeps a move an earlier function made, and only promotes the place', async () => {
  await fresh();
  write('rs.txt', LINES);
  host.storage.set('edwin:places', JSON.stringify({ [abs('rs.txt')]: 14, [abs('zz.txt')]: 3 }));
  Ed.reloadPersistent();
  const b = Ed.getBufferCreate('*rs*');
  E.current = b; ev(`(insert ${JSON.stringify(LINES)})`);
  b.pt = 0;
  const scratch = Ed.getBuffer('*scratch*');
  ev('(define rs-result #f)');
  // Another buffer current while it runs: the restore still moves its own buffer's point.
  const fn = '(lambda (buf fresh file) (set-buffer (get-buffer "*scratch*")) (set! rs-result (%save-place-restore! buf)))';
  ev(`(define rs-probe ${fn}) (add-hook! 'find-file-functions rs-probe)`);
  try {
    const scratchPt = scratch.pt;
    Ed.hooks.visited(b, abs('rs.txt'), false);
    assert.deepEqual([ev('rs-result'), b.pt], [false, 0], 'not on a revisit');
    Ed.hooks.visited(b, abs('rs.txt'), true);
    assert.deepEqual([ev('rs-result'), b.pt], [true, 14]);
    assert.equal(scratch.pt, scratchPt);
    // Shrunk below the place: clamped in the buffer, while the store keeps 14, promoted, until a command records.
    b.pt = 0;
    E.current = b; ev('(delete-region 5 (point-max))');
    b.pt = 0;
    Ed.hooks.visited(b, abs('rs.txt'), true);
    assert.equal(b.pt, b.rope.length);
    host.suspend();
    assert.equal(places()[abs('rs.txt')], 14, 'the visit alone writes nothing: the place is promoted in memory');
  } finally { ev(`(remove-hook! 'find-file-functions rs-probe)`); }
  // A function ahead of save-place that moves point keeps its move.
  ev(`(define (mover buf . _) (goto-char 2)) (add-hook! 'find-file-functions mover)`);
  try {
    b.pt = 0;
    Ed.hooks.visited(b, abs('rs.txt'), true);
    assert.equal(b.pt, 1);
  } finally { ev(`(remove-hook! 'find-file-functions mover)`); }
  b.pt = 999999;
  ev('(define rec-bad #t)');
  withWriteProbe('(lambda (b . _) (set! rec-bad (%save-place-record! b 600)))', () => Ed.hooks.wrote(b, abs('rs.txt')));
  assert.equal(ev('rec-bad'), false, "a point outside the buffer is not recorded");
  b.pt = 0; Ed.markSaved(b); Ed.closeServerBuffer(b);
  assert.equal(Ed.bufferLive(b), false);
});

test('limits are read as the TypeScript read them, the same when recording and when listing', async () => {
  await fresh();
  const many = Array.from({ length: 6000 }, (_, i) => abs(`many/${i}.txt`));
  host.storage.set('edwin:recentf', JSON.stringify(many));
  Ed.reloadPersistent();
  const scratch = Ed.getBufferCreate('*lim*');
  try {
    for (const [value, n] of [['(expt 10 30)', 5000], ['1e9', 5000], ["'(1 2)", 300], ['2.7', 2], ['"2"', 2], ['#t', 1], ['0', 1], ['-5', 0]] as const) {
      ev(`(set! recentf-max-saved-items ${value})`);
      Ed.hooks.wrote(scratch, abs('lim.txt'));
      host.suspend();
      assert.equal(recent().length, Math.min(n, value === '0' ? 1 : n), value);
      assert.equal(L.arr(ev('(recentf-list)')).length, n === 0 ? 0 : Math.min(n, recent().length), value);
    }
  } finally { ev('(set! recentf-max-saved-items 300)'); Ed.closeServerBuffer(scratch); }
});

test('save-place drops deleted files before trimming to the limit', async () => {
  await fresh();
  const files = host.files;
  host.files = undefined;
  try {
    Ed.Store.set('kept.txt', 'x'); Ed.Store.set('new.txt', 'x');
    host.storage.set('edwin:places', JSON.stringify({ 'kept.txt': 1, 'gone.txt': 2 }));
    Ed.reloadPersistent();
    const b = Ed.getBufferCreate('*trim*');
    withWriteProbe('(lambda (b . _) (%save-place-record! b 2))', () => Ed.hooks.wrote(b, 'new.txt'));
    host.suspend();
    assert.deepEqual(Object.keys(places()), ['kept.txt', 'new.txt']);
    Ed.closeServerBuffer(b);
  } finally { host.files = files; }
});

test('a corrupt store is read as far as it is sound; one that cannot be read leaves the last sound state', async () => {
  await fresh();
  write('sound.txt', LINES);
  host.storage.set('edwin:places', '{"__proto__": 5, "/neg": -1, "/frac": 1.5, "/str": "7", "/big": 1e300, "' + abs('sound.txt') + '": 4}');
  host.storage.set('edwin:recentf', JSON.stringify([1, null, { a: 1 }, ['x'], '', 'x'.repeat(5000), abs('sound.txt'), abs('sound.txt')]));
  Ed.reloadPersistent();
  assert.deepEqual(L.arr(ev('(recentf-list)')), ['sound.txt']);
  await visit('sound.txt');
  assert.equal(E.current.pt, 4);
  await keys('j');
  host.suspend();
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(Object.keys(places()).filter(f => f.startsWith('/') && f !== abs('sound.txt')), []);
  assert.equal(Object.getPrototypeOf(places()), Object.prototype);
  // Not JSON, the wrong shape, over 4 MiB in UTF-8 though under 4 Mi UTF-16 units: the state in memory stays, and the
  // next write publishes it with the new entry.
  const wide = JSON.stringify(Array.from({ length: 1500 }, (_, i) => '/' + '€'.repeat(1000) + i));
  assert.ok(wide.length < 1 << 22 && Buffer.byteLength(wide) > 1 << 22);
  for (const [i, [junkPlaces, junkRecent]] of ([['{not json', '{not json'], ['null', 'null'], ['[1,2,3]', '{"a":1}'], ['"text"', '"text"'], ['42', '42'], [wide, wide]] as const).entries()) {
    await fresh();
    write(`other${i}.txt`, 'x\n');
    host.storage.set('edwin:places', junkPlaces); host.storage.set('edwin:recentf', junkRecent);
    Ed.reloadPersistent();
    assert.equal(L.arr(ev('(recentf-list)')).includes('sound.txt'), true, junkRecent.slice(0, 20));
    await visit('sound.txt');
    assert.equal(E.current.pt, 8, junkPlaces.slice(0, 20));
    await visit(`other${i}.txt`);
    await fresh();
    assert.equal(places()[abs('sound.txt')], 8, junkPlaces.slice(0, 20));
    assert.deepEqual(recent().slice(0, 2), [abs(`other${i}.txt`), abs('sound.txt')], junkRecent.slice(0, 20));
  }
});

test('a write keeps the store within 4 MiB of UTF-8', async () => {
  await fresh();
  const b = Ed.getBufferCreate('*wide*');
  ev('(set! recentf-max-saved-items 5000)');
  try {
    for (let i = 0; i < 400; i++) Ed.hooks.wrote(b, '/' + '€'.repeat(4000) + i);
    host.suspend();
    const text = host.storage.get('edwin:recentf')!;
    assert.ok(Buffer.byteLength(text) <= 1 << 22, String(Buffer.byteLength(text)));
    assert.ok(recent().length > 300 && recent().length < 400);
  } finally { ev('(set! recentf-max-saved-items 300)'); Ed.closeServerBuffer(b); ev('(%recentf-cleanup!)'); host.suspend(); }
});

/* Redefines NAMES to raise for the length of BODY. */
async function failing(names: string[], raise: string, body: () => Promise<void>) {
  for (const n of names) ev(`(define ${n}--kept ${n}) (define (${n} . _) ${raise})`);
  try { await body(); } finally { for (const n of names) ev(`(set! ${n} ${n}--kept)`); }
}
const POLICY = ['save-place-find-file-hook', 'recentf-track-opened-file', 'save-place-to-alist'];

for (const [what, raise] of [['an error', '(error "policy broke")'], ['a raised non-condition', "(raise 'policy-broke)"], ['a quit', '(keyboard-quit)']]) {
  test(`${what} in the policy does not stop a visit, its conflict check, a save, a kill or kill-emacs`, async () => {
    await fresh();
    write('pv.txt', 'a\n<<<<<<< ours\nb\n=======\nc\n>>>>>>> theirs\n');
    await visit('pv.txt');
    ev('(vc-conflict-mode 0)');
    await keys('j');
    await fresh();
    const before = storeText();
    await failing(POLICY, raise, async () => {
      await visit('pv.txt');
      assert.equal(E.current.file, abs('pv.txt'));
      assert.equal(E.current.text.startsWith('a\n<<<<<<<'), true);
      assert.equal(E.current.pt, 0, 'not restored');
      assert.equal(ev('vc-conflict-enabled'), true, 'the conflict check ran');
      await type('ix');
      await keys('ESC');
      await type(':w\n');
      assert.equal(fs.readFileSync(abs('pv.txt'), 'utf8').startsWith('xa\n'), true);
      assert.equal(E.current.modified, false);
      const b = E.current;
      await type(':bd\n');
      assert.equal(Ed.bufferLive(b), false, 'killed');
      await visit('pv.txt');
      await keys('j j');
      await keys('<cmd:kill-emacs>');
      assert.deepEqual(exits, [0]);
      exits.length = 0;
      await keys('g g');
      await type('iy');
      await keys('ESC');
      await type(':wq\n');
      assert.equal(fs.readFileSync(abs('pv.txt'), 'utf8').startsWith('yxa\n'), true, ':wq wrote');
      assert.deepEqual(exits, [0], ':wq exited');
      exits.length = 0;
      assert.deepEqual(storeText(), before, 'nothing recorded');
    });
  });
}

test('a find-file-functions that is not a list of procedures does not stop a visit', async () => {
  await fresh();
  write('junk.txt', LINES);
  ev("(define ff-kept find-file-functions) (set! find-file-functions 42)");
  try {
    await visit('junk.txt');
    assert.equal(E.current.file, abs('junk.txt'));
    assert.equal(E.current.text, LINES);
  } finally { ev('(set! find-file-functions ff-kept)'); }
  ev("(set! after-write-functions (list 'no-such-procedure 7))");
  try {
    await type('ix');
    await keys('ESC');
    await type(':w\n');
    assert.equal(fs.readFileSync(abs('junk.txt'), 'utf8'), 'x' + LINES);
    assert.equal(E.current.modified, false);
  } finally { ev("(set! after-write-functions (list 'recentf-track-opened-file))"); }
});

test('the policy loads with the startup snapshot, before the shipped init.scm sets its variables', () => {
  // The desktop program boots with deferUserInit (native/js/boot.ts); init.scm sets save-place-mode then.
  const script = `
    const { createHost, loadEdwin } = await import(${JSON.stringify(new URL('./headless.mts', import.meta.url).href)});
    const host = createHost({ workers: false });
    const Ed = loadEdwin(host);
    Ed.boot({ host, deferUserInit: true });
    await Ed.whenIdle();
    console.log(JSON.stringify({ messages: Ed.getBuffer('*Messages*').text,
      hooked: globalThis.L.evalText("(and (memq 'save-place-find-file-hook find-file-functions) #t)") }));`;
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').at(-1)!);
  assert.doesNotMatch(out.messages, /Error in init\.scm/);
  assert.equal(out.hooked, true);
});
