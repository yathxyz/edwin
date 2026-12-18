// save-place (point remembered per file, put back on a fresh visit) and recentf (the recently visited files):
// what is recorded and when, the limits and exclusions, the stores' format, and where the restore runs relative
// to the conflict check of the visit. Headless Edwin on the Node host with files on disk; one Edwin per process,
// so the cases run in order. Follows EDWIN_TEST_MODE.
// Run: node --test test/save-place.test.mts
import { after, test } from 'node:test';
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
