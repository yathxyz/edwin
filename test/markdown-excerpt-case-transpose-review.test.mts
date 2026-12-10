import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed: { keys }, Ed, E, ev, groups } = await excerptFixture();
let id = 0;
function buffer(text: string, pt = 0, evil = false) {
  const b = Ed.getBufferCreate(`units-${++id}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = pt;
  ev(`(text-mode) (${evil ? 'evil-normal-state' : 'evil-emacs-state'})`);
  return b;
}

test('C-e C-t swaps the last two characters before CRLF', async () => {
  const b = buffer('ab\r\n');
  await keys('C-e C-t');
  assert.deepEqual([b.text, b.pt], ['ba\r\n', 2], E.echo);
});

test('an ordinary batch refuses a splice into CRLF before applying a valid sibling', () => {
  const b = buffer('ab\r\n'), undo = groups(b);
  assert.throws(() => ev('(apply-buffer-edits! #(#(1 2 "x") #(4 5 "!")))'), /CRLF/i);
  assert.deepEqual([b.text, groups(b)], ['ab\r\n', undo]);
});

test('region case maps point after an expanding letter and a supplementary suffix', () => {
  const b = buffer('ß😀', 3);
  ev('(upcase-region 1 2)');
  assert.deepEqual([b.text, b.pt], ['SS😀', 4]);
});

test('Visual U includes the entire supplementary letter under the cursor', async () => {
  const b = buffer('𐐨', 0, true);
  await keys('v U');
  assert.deepEqual([b.text, b.pt], ['𐐀', 0], E.echo);
});

test('normal toggle clamps to the start of the final supplementary letter', async () => {
  const b = buffer('𐐨', 0, true);
  await keys('~');
  assert.deepEqual([b.text, b.pt], ['𐐀', 0], E.echo);
});

test('Visual deletion includes the whole joined emoji under the cursor', async () => {
  const b = buffer('a👩🏽‍🚀z', 1, true);
  await keys('v d');
  assert.deepEqual([b.text, b.pt], ['az', 1], E.echo);
});

test('a repeated characterwise Visual edit counts selected graphemes, not UTF-16 units', async () => {
  const b = buffer('👩🏽‍🚀axbcd', 0, true);
  await keys('v l d .');
  assert.deepEqual([b.text, b.pt], ['cd', 0], E.echo);
});

test('normal toggle uses a full case mapping and advances past its expansion', async () => {
  const b = buffer('ßx', 0, true);
  await keys('~');
  assert.deepEqual([b.text, b.pt], ['SSx', 2], E.echo);
});

test('g~ toggles a whole word without truncating expanding case mappings', async () => {
  const b = buffer('Straße x', 0, true);
  await keys('g ~ e');
  assert.deepEqual([b.text, b.pt], ['sTRASSE x', 0], E.echo);
});

test('negative word case leaves point at its mapped original position', async () => {
  const b = buffer('one two', 7);
  await keys('C-u - M-u');
  assert.deepEqual([b.text, b.pt], ['one TWO', 7], E.echo);
});

test('word case crosses the combining mark of a decomposed word', async () => {
  const b = buffer('e\u0301lan');
  await keys('M-u');
  assert.deepEqual([b.text, b.pt], ['E\u0301LAN', 5], E.echo);
});

for (const [command, text, pt, count] of [
  ['transpose-chars', 'abc', 1, 4], ['transpose-words', 'a b!', 1, 10],
  ['transpose-chars', 'abc', 3, -4], ['transpose-words', 'a b c', 5, -10],
] as const) {
  test(`${command} refuses count ${count} without moving or editing`, () => {
    const b = buffer(text, pt), undo = groups(b);
    let error = '';
    try { ev(`(${command} ${count})`); } catch (e) { error = String(e); }
    assert.deepEqual([b.text, b.pt, groups(b)], [text, pt, undo], error);
    assert.match(error, /not enough/i);
  });
}

test('word case and word transpose can edit a fragment without selecting its hidden line edges', async () => {
  const source = buffer('hidden one two hidden');
  const list = Ed.makeExcerptList('case fragment', [{ source, start: 7, end: 14 }]);
  Ed.setWindowBuffer(list); list.pt = 0;
  ev('(evil-emacs-state)');
  await keys('M-u M-t');
  assert.deepEqual([list.text, source.text], ['two ONE', 'hidden two ONE hidden'], E.echo);
});
