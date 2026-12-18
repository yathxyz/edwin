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

test('while its functions run, the buffer of a visit or write stands for the file the host named, and no other buffer does', async () => {
  await fresh();
  write('ev.txt', LINES);
  write('other.txt', LINES);
  await visit('other.txt');
  ev('(define other (current-buffer))');
  ev(`(define (ev-probe b . _) (set! ev-other (%recentf-record! other 300)) (set! ev-self (%recentf-record! b 300)))
      (define ev-other #f) (define ev-self #f) (add-hook! 'after-write-functions ev-probe #t)`);
  try {
    // A buffer told about a file it does not visit, as the palette's tests and an SSH visit do.
    const scratch = Ed.getBuffer('*scratch*');
    Ed.hooks.wrote(scratch, abs('ev.txt'));
    assert.equal(ev('ev-self'), true);
    assert.equal(ev('ev-other'), true);
    host.suspend();
    assert.deepEqual(recent().slice(0, 2), [abs('ev.txt'), abs('other.txt')], "each buffer stood for its own file");
    assert.equal(ev('(%recentf-record! (get-buffer "*scratch*") 300)'), false, 'not once the functions are done');
    ev('(set! ev-self #f)');
    Ed.hooks.wrote(scratch, '/' + 'x'.repeat(5000));
    assert.equal(ev('ev-self'), false, 'a name too long to store runs nothing');
  } finally { ev(`(remove-hook! 'after-write-functions ev-probe)`); }
});

test('the primitives take only a buffer: a path, a name, a symbol or a number is refused and records nothing', async () => {
  await fresh();
  const before = storeText();
  for (const bad of [`"${abs('a.txt')}"`, '"/etc/passwd"', "'a.txt", '42', "'()", '(list (current-buffer))'])
    for (const call of [`(%save-place-get ${bad})`, `(%save-place-record! ${bad} 10)`, `(%recentf-record! ${bad} 10)`])
      raises(call, /expected a buffer/);
  host.suspend();
  assert.deepEqual(storeText(), before);
});

test('a buffer visiting no file, a killed one, or one whose file name is too long, has no place and records nothing', async () => {
  await fresh();
  write('k.txt', LINES);
  ev('(define named (get-buffer-create "/etc/passwd"))');
  assert.equal(ev('(%save-place-get named)'), false);
  assert.equal(ev('(%save-place-record! named 10)'), false);
  assert.equal(ev('(%recentf-record! named 10)'), false);
  ev('(kill-buffer named)');
  await visit('k.txt');
  await keys('j');
  ev('(define killed (current-buffer))');
  Ed.closeServerBuffer(E.buffers.find((b: Edwin) => b.file === abs('k.txt')));
  host.suspend();
  const before = storeText();
  assert.equal(ev('(%save-place-get killed)'), false);
  assert.equal(ev('(%save-place-record! killed 10)'), false);
  assert.equal(ev('(%recentf-record! killed 10)'), false);
  const long = Ed.getBufferCreate('*long*');
  long.file = '/' + 'x'.repeat(5000);
  assert.equal(ev('(%save-place-record! (get-buffer "*long*") 10)'), false);
  assert.equal(ev('(%recentf-record! (get-buffer "*long*") 10)'), false);
  long.file = null; Ed.closeServerBuffer(long);
  host.suspend();
  assert.deepEqual(storeText(), before, 'nothing recorded');
  assert.equal('/etc/passwd' in places(), false);
});

test('limits: a huge one is the host\'s 5000, a negative or NaN one keeps nothing, a non-number is refused', async () => {
  await fresh();
  const many = Array.from({ length: 6000 }, (_, i) => abs(`many/${i}.txt`));
  host.storage.set('edwin:recentf', JSON.stringify(many));
  host.storage.set('edwin:places', JSON.stringify(Object.fromEntries(many.map((f, i) => [f, i]))));
  Ed.reloadPersistent();
  ev('(set! recentf-max-saved-items 1e9) (set! save-place-limit (expt 10 30))');
  write('lim.txt', LINES);
  try { await visit('lim.txt'); } finally { ev('(set! recentf-max-saved-items 300) (set! save-place-limit 600)'); }
  ev('(define lim (current-buffer))');
  assert.equal(ev('(%recentf-record! lim (expt 10 30))'), true);
  assert.equal(ev('(%save-place-record! lim 1e300)'), true);
  host.suspend();
  assert.equal(recent().length, 5000);
  assert.equal(recent()[0], abs('lim.txt'));
  assert.equal(Object.keys(places()).length, 5000);
  assert.equal(Object.keys(places()).at(-1), abs('lim.txt'));
  raises('(%recentf-record! lim "10")', /expected a number/);
  raises('(%save-place-record! lim #t)', /expected a number/);
  assert.equal(ev('(%recentf-record! lim -5)'), true);
  assert.equal(ev('(%save-place-record! lim +nan.0)'), true);
  host.suspend();
  assert.deepEqual(recent(), []);
  assert.deepEqual(places(), {});
});

test('a corrupt store is read as far as it is sound; one past the size bound is read as empty and replaced', async () => {
  await fresh();
  write('sound.txt', LINES);
  host.storage.set('edwin:places', '{"__proto__": 5, "/neg": -1, "/frac": 1.5, "/str": "7", "/big": 1e300, "' + abs('sound.txt') + '": 4}');
  host.storage.set('edwin:recentf', JSON.stringify([1, null, { a: 1 }, ['x'], '', 'x'.repeat(5000), abs('sound.txt'), abs('sound.txt')]));
  Ed.reloadPersistent();
  assert.deepEqual(L.arr(ev('(recentf-list)')), ['sound.txt']);
  await visit('sound.txt');
  assert.equal(E.current.pt, 4);
  host.suspend();
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(Object.keys(places()).filter(f => f.startsWith('/') && f !== abs('sound.txt')), []);
  assert.equal(Object.getPrototypeOf(places()), Object.prototype);
  // Text that is not JSON reads as what this session last wrote (Meta's in-memory copy), as before.
  for (const junk of ['{not json', 'null', '[1,2,3]', '"text"', '42']) {
    await fresh();
    host.storage.set('edwin:places', junk); host.storage.set('edwin:recentf', junk);
    Ed.reloadPersistent();
    await visit('sound.txt');
    if (junk !== '{not json') assert.equal(E.current.pt, 0, junk);
    assert.equal(E.current.file, abs('sound.txt'), junk);
  }
  await fresh();
  const huge = JSON.stringify(Object.fromEntries([[abs('sound.txt'), 4], ...Array.from({ length: 60000 }, (_, i) => [abs('pad/' + 'p'.repeat(64) + i), 1])]));
  assert.ok(huge.length > 1 << 22);
  host.storage.set('edwin:places', huge);
  host.storage.set('edwin:recentf', JSON.stringify(Array.from({ length: 60000 }, (_, i) => abs('pad/' + 'p'.repeat(64) + i))));
  Ed.reloadPersistent();
  assert.deepEqual(L.arr(ev('(recentf-list)')), []);
  await visit('sound.txt');
  assert.equal(E.current.pt, 0, 'an oversize store is not read');
  await keys('j');
  await fresh();
  assert.deepEqual(places(), { [abs('sound.txt')]: 4 });
  assert.deepEqual(recent(), [abs('sound.txt')]);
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
