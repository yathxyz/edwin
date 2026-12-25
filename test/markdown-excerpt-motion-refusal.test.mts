import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
const { Ed, E, L, keys, eval: ev } = ed;
let n = 0;
function buffer(text: string, normal = false) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`motion-refusal-${++n}`); Ed.setWindowBuffer(b);
  b.text = text; b.pt = 0;
  ev(`(${normal ? 'evil-normal-state' : 'evil-emacs-state'})`);
  return b;
}
const state = () => [ev('evil-last-find'), ev('evil-this-type')];

test('overshooting character motion refuses without moving in either direction', async () => {
  const b = buffer('abc'); b.pt = 1;
  await keys('C-u 9 C-f'); assert.match(E.echo, /End of buffer/i);
  assert.equal(b.pt, 1);
  await keys('C-u 9 C-b'); assert.match(E.echo, /Beginning of buffer/i);
  assert.equal(b.pt, 1);
});

test('a missed find is the one that semicolon repeats, and leaves point, text and type as they were', async () => {
  const b = buffer('a x x', true);
  await keys('f x');
  const [, type] = state();
  await keys('f z'); assert.match(E.echo, /Search failed/i);
  assert.equal(b.pt, 2);
  assert.deepEqual(state()[1], type);
  await keys(';'); assert.match(E.echo, /Search failed/i); assert.equal(b.pt, 2);
  await keys('0 d f z'); assert.match(E.echo, /Search failed/i);
  assert.equal(b.text, 'a x x'); assert.equal(b.pt, 0); assert.equal(b.evilState, 'normal');
});

test('a hit without an accessible grapheme does not publish history or type', () => {
  const b = buffer('e\u0301x', true);
  ev('(narrow-to-region 2 4) (goto-char 3) (set! evil-this-type \'line)');
  const previous = state();
  assert.throws(() => ev('(evil-find-char-backward 1 (integer->char #x301))'), /splits a grapheme/i);
  assert.equal(b.pt, 2);
  assert.deepEqual(state(), previous);
});

test('a missed snipe does not override the previous find', async () => {
  const b = buffer('a x x', true);
  await keys('f x');
  const previous = state();
  assert.throws(() => ev('(evil-snipe-s 1 #\\z #\\z)'), /Search failed/i);
  assert.equal(b.pt, 2);
  assert.deepEqual(state(), previous);
  await keys(';'); assert.equal(b.pt, 4, E.echo);
});

test('a long character count still treats CRLF and a combining sequence as units', () => {
  const b = buffer('a'.repeat(65) + '\r\ne\u0301' + 'z'.repeat(65));
  ev('(forward-char 67)'); assert.equal(b.pt, 69);
  ev('(backward-char 67)'); assert.equal(b.pt, 0);
});

test('a refused find operator keeps the last find and motion type', async () => {
  const b = buffer('a x x y', true);
  await keys('f x'); b.pt = 0;
  ev("(set! evil-this-type 'line) (put-text-property 7 8 'read-only #t)");
  const previous = state();
  await keys('d f y');
  assert.match(E.echo, /read.only/i);
  assert.equal(b.pt, 0); assert.equal(b.text, 'a x x y');
  assert.deepEqual(state(), previous);
  await keys('d f x'); assert.equal(b.text, ' x y');
  b.pt = 0;
  await keys(';'); assert.equal(b.pt, 1, E.echo);
});

test('a zero or invalid find count does not take a match or rewrite repeat history', () => {
  const b = buffer('ax', true);
  ev('(set! evil-last-find #f) (set! evil-this-type #f)');
  ev('(evil-find-char 0 #\\x)');
  assert.equal(b.pt, 0); assert.deepEqual(state(), [false, false]);
  assert.throws(() => ev('(evil-find-char -1 #\\x)'), /Find count must be nonnegative/i);
  assert.equal(b.pt, 0); assert.deepEqual(state(), [false, false]);
});

test('rotating a narrowed block refuses a mark inside a hidden surrogate pair', async () => {
  const b = buffer('😀ab\nwxyz', true);
  ev('(narrow-to-region 2 (point-max)) (goto-char 3)');
  await keys('C-v'); ev('(goto-char 6)');
  const prior = [b.mark, b.pt, b.evilState, b.visual];
  await keys('O');
  assert.match(E.echo, /splits a grapheme/i);
  assert.deepEqual([b.mark, b.pt, b.evilState, b.visual], prior);
});

test('counted literal search advances across chunks without taking an overlapping match', () => {
  const s = 'x'.repeat(4095) + 'aaa aa' + 'x'.repeat(4100);
  const b = buffer(s); ev(`(narrow-to-region 2 ${s.length})`);
  const low = ev('(point-min)'), high = ev('(point-max)');
  assert.equal(L.call('buffer-find-string', ['aa', low, high, 2]), 4100);
  assert.equal(L.call('buffer-find-string', ['aa', high, low, 2]), 4097);
  assert.equal(L.call('buffer-find-string', ['aa', high, low, 3]), false);
  assert.equal(b.pt, 1);
});

test('one local grapheme move need not materialize the rest of a long edited row', () => {
  const b = buffer('ae\u0301x' + 'x'.repeat(100_000));
  Ed.editText(b, 5, 1, 'y');
  b.pt = 1;
  const r = b.rope, slice = r.slice.bind(r); let largest = 0;
  r.slice = (a: number, z?: number) => {
    largest = Math.max(largest, (z ?? r.length) - a);
    return slice(a, z);
  };
  try { ev('(forward-char)'); }
  finally { delete r.slice; }
  assert.ok(largest < 4096, `materialized ${largest} UTF-16 units`);
  assert.equal(b.pt, 3);
});
