import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, ev, command, groups, openNote } = await excerptFixture();
const { keys } = ed;
let serial = 0;
function buffer(text: string, pt = 0) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`case-transpose-${++serial}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = pt;
  ev('(text-mode) (evil-emacs-state)');
  return b;
}

test('word case keeps point and undo unchanged on protected text', async () => {
  const b = buffer('hidden Straße rest');
  ev("(narrow-to-region 8 (point-max)) (goto-char 8) (put-text-property 9 10 'read-only #t)");
  const prior = groups(b);
  await keys('M-u');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual([b.text, b.pt, groups(b)], ['hidden Straße rest', 7, prior]);
  ev("(remove-text-property 9 10 'read-only)");
  await keys('M-u');
  assert.deepEqual([b.text, b.pt, groups(b)], ['hidden STRASSE rest', 14, prior + 1]);
});

test('a refused block case conversion preserves its selection and both rows', async () => {
  const b = buffer('aa\nbb'); ev("(evil-normal-state) (put-text-property 4 5 'read-only #t)");
  await keys('C-v j');
  const before = [b.text, b.pt, b.mark, b.visual, groups(b)];
  await keys('U');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual([b.text, b.pt, b.mark, b.visual, groups(b)], before);
  await keys('ESC');
});

test('region and word case do not retain half a supplementary scalar as a common prefix', async () => {
  const b = buffer('x 𐐨𐐩 y', 2);
  ev('(set-mark 7)');
  await command('upcase-region');
  assert.equal(b.text, 'x 𐐀𐐁 y', E.echo);
  await command('undo'); assert.equal(b.text, 'x 𐐨𐐩 y');
  b.pt = 2;
  await keys('M-u');
  assert.deepEqual([b.text, b.pt], ['x 𐐀𐐁 y', 6], E.echo);
});

test('Evil ~ counts supplementary letters as characters', async () => {
  const b = buffer('𐐨x Z'); ev('(evil-normal-state)');
  await keys('2 ~');
  assert.deepEqual([b.text, b.pt], ['𐐀X Z', 3], E.echo);
});

test('a refused character transpose changes neither text nor point even at end of line', async () => {
  const b = buffer('abc\ndef', 3);
  ev("(put-text-property 3 4 'read-only #t)");
  const before = [b.text, b.pt, groups(b)];
  await command('transpose-chars');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual([b.text, b.pt, groups(b)], before);
});

test('transpose-chars swaps a supplementary character and honours a positive count', async () => {
  const b = buffer('a😀bc', 3);
  await command('transpose-chars');
  assert.deepEqual([b.text, b.pt], ['ab😀c', 4], E.echo);
  await command('undo'); assert.equal(b.text, 'a😀bc');
  b.pt = 1;
  ev('(transpose-chars 2)');
  assert.deepEqual([b.text, b.pt], ['😀bac', 4]);
});

test('transpose-words moves a word across a counted group and keeps the punctuation between the groups', async () => {
  const b = buffer('before\na, b; c.\nafter', 8), first = E.sel;
  ev('(split-window-right)');
  const sibling = Ed.windowList().find((w: Edwin) => w !== first);
  ev('(narrow-to-region 8 16)'); sibling.pt = 14;
  const before = groups(b);
  await keys('C-u 2 M-t');
  assert.equal(b.text, 'before\nb; c, a.\nafter');
  assert.equal(sibling.pt, 14);
  assert.equal(groups(b), before + 1);
  await command('undo'); assert.equal(b.text, 'before\na, b; c.\nafter');
});

test('transpose-lines keeps CRLF and an unterminated EOF', async () => {
  const b = buffer('out\r\nalpha\r\nbeta', 13);
  const before = groups(b);
  await command('transpose-lines');
  assert.deepEqual([b.text, b.pt, groups(b)], ['out\r\nbeta\r\nalpha', 16, before + 1], E.echo);
  await command('undo'); assert.equal(b.text, 'out\r\nalpha\r\nbeta');
});

for (const inline of [false, true]) {
  test(`transpose-words in the ${inline ? 'inline' : 'focused'} quoted fence`, async () => {
    const prefix = 'outside\r\n> ```scheme\r\n> ', suffix = '\r\n> ```\r\noutside\r\n';
    const { source, main, view } = await openNote(prefix + 'one two' + suffix, prefix.length + 3);
    if (inline) { Ed.selectWindow(main); source.pt = prefix.length + 3; }
    else view.pt = 3;
    await command('transpose-words');
    assert.equal(source.text, prefix + 'two one' + suffix, E.echo);
    await command('undo'); assert.equal(source.text, prefix + 'one two' + suffix);
  });
}

test('a transpose across excerpt occurrences refuses both sources', async () => {
  const a = buffer('one '), b = buffer('two');
  const list = Ed.makeExcerptList('transpose list', [a, b].map(source => ({ source, start: 0, end: source.rope.length })));
  Ed.setWindowBuffer(list); list.pt = 3;
  const before = [a.text, b.text, list.text, groups(a), groups(b)];
  await command('transpose-words');
  assert.match(E.echo, /source|excerpt|cross|words/i);
  assert.deepEqual([a.text, b.text, list.text, groups(a), groups(b)], before);
});
