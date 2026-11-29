import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const ed = await startEdwin();
let serial = 0;
function show(text: string, point = 1) {
  ed.eval(`(switch-to-buffer "cursor-test-${++serial}.txt") (evil-normal-state)`);
  ed.E.current.text = text;
  ed.eval(`(goto-char ${point})`);
}

type Cursor = [point: number, mark: number | false, active: boolean, main: boolean];
function cursors(): Cursor[] {
  return (ed.L.arr(ed.eval('(cursors)')) as unknown[])
    .map(value => ed.L.arr(value) as Cursor);
}
const points = () => cursors().map(([point]) => point);

// A remote operation is not replayed at every cursor, but must shift their markers.
test('edits before, between, at, and beyond cursors shift their points', async t => {
  for (const [label, at, del, ins, want] of [
    ['insert before', 1, 0, 'XX', [5, 9, 12]],
    ['insert between', 5, 0, 'XX', [3, 9, 12]],
    ['insert exactly at the main point', 3, 0, 'XX', [5, 9, 12]],
    ['insert exactly at a secondary point', 7, 0, 'XX', [3, 9, 12]],
    ['insert after', 12, 0, 'XX', [3, 7, 10]],
    ['delete before', 1, 1, '', [2, 6, 9]],
    ['delete between', 5, 1, '', [3, 6, 9]],
    ['delete ending at a secondary point', 5, 2, '', [3, 5, 8]],
    ['delete across a secondary point', 6, 2, '', [3, 6, 8]],
    ['delete starting at a secondary point', 7, 1, '', [3, 7, 9]],
    ['delete after', 12, 1, '', [3, 7, 10]],
  ] as const) await t.test(label, () => {
    show('abcdefghijkl', 3);
    ed.eval('(add-cursor 7) (add-cursor 10)');
    assert.deepEqual(points(), [3, 7, 10]);
    ed.Ed.applyOps(ed.E.current, [[at - 1, del, ins]], 'remote');
    assert.deepEqual(points(), want);
  });
});

test('a secondary mark stays before an insertion and follows a deletion across it', () => {
  show('abcdefghijkl', 3);
  ed.eval('(set-mark 5) (add-cursor 10 8)');
  ed.Ed.applyOps(ed.E.current, [[7, 0, 'XX']], 'remote');
  assert.deepEqual(cursors(), [[3, 5, true, true], [12, 8, true, false]]);
  ed.Ed.applyOps(ed.E.current, [[5, 3, '']], 'remote');
  assert.deepEqual(cursors(), [[3, 5, true, true], [9, 6, true, false]]);
});

test('a deletion that collides with the main point leaves only one cursor there', async () => {
  show('abcdefghijkl', 3);
  ed.eval('(add-cursor 6) (add-cursor 10)');
  ed.Ed.applyOps(ed.E.current, [[2, 3, '']], 'remote');
  const merged = cursors();
  assert.deepEqual(merged.map(([point, , , main]) => [point, main]), [[3, true], [7, false]]);
  await ed.type('i!');
  await ed.keys('ESC');
  assert.equal(ed.text(), 'ab!fghi!jkl');
});

test('overlapping active selections are edited as a union, not twice', async () => {
  show('0123456789', 2);
  ed.eval('(evil-emacs-state) (set-mark 5) (add-cursor 4 7) (add-cursor 8 10)');
  await ed.keys('C-w');
  assert.equal(ed.text(), '069');
  assert.deepEqual(cursors().map(([point, , , main]) => [point, main]), [[2, true], [3, false]]);
});

test('one Vim insert group restores all cursor positions on undo and redo', async () => {
  show('abc\nabc\nabc\n', 2);
  ed.eval('(add-cursor 6) (add-cursor 10)');
  const before = cursors();
  assert.deepEqual(points(), [2, 6, 10]);
  await ed.type('iXYZ');
  await ed.keys('ESC');
  assert.equal(ed.text(), 'aXYZbc\naXYZbc\naXYZbc\n');
  const after = cursors();
  assert.deepEqual(points(), [4, 11, 18]);
  await ed.keys('l u');
  assert.equal(ed.text(), 'abc\nabc\nabc\n');
  assert.deepEqual(cursors(), before);
  await ed.keys('C-r');
  assert.equal(ed.text(), 'aXYZbc\naXYZbc\naXYZbc\n');
  assert.deepEqual(cursors(), after);
});

test('Emacs kills and yanks each cursor’s own text, and undo restores active marks', async () => {
  show('alpha: beta; gamma!\n');
  ed.eval('(evil-emacs-state) (set-mark 6) (add-cursor 12 8)');
  const selections = cursors();
  assert.deepEqual(selections, [[1, 6, true, true], [12, 8, true, false]]);
  await ed.keys('C-w');
  assert.equal(ed.text(), ': ; gamma!\n');
  const killed = cursors();
  assert.deepEqual(killed.map(([point, , active]) => [point, active]), [[1, false], [3, false]]);
  await ed.keys('C-y');
  assert.equal(ed.text(), 'alpha: beta; gamma!\n');
  await ed.keys('C-_');
  assert.equal(ed.text(), ': ; gamma!\n');
  assert.deepEqual(cursors(), killed);
  await ed.keys('C-_');
  assert.equal(ed.text(), 'alpha: beta; gamma!\n');
  assert.deepEqual(cursors(), selections);
});

test('M-x prompts once and runs the selected edit at each cursor', async () => {
  show('abc\ndef\n', 2);
  ed.eval('(evil-emacs-state) (add-cursor 6)');
  await ed.keys('M-x d e l e t e - c h a r RET');
  assert.equal(ed.text(), 'ac\ndf\n');
  await ed.keys('C-/');
  assert.equal(ed.text(), 'abc\ndef\n');
});

test('Vim operators use each cursor’s local motion and text object; dot repeats once at each', async () => {
  show('red green blue\ncyan white black\n');
  ed.eval('(add-cursor 16)');
  await ed.type('dw');
  assert.equal(ed.text(), 'green blue\nwhite black\n');

  const text = 'one two three\nalpha beta gamma\nhot cold warm\n';
  show(text, 2);
  ed.eval(`(add-cursor ${text.indexOf('alpha') + 2}) (add-cursor ${text.indexOf('hot') + 2})`);
  await ed.type('diw');
  assert.equal(ed.text(), ' two three\n beta gamma\n cold warm\n');
  await ed.type('w.');
  assert.equal(ed.text(), '  three\n  gamma\n  warm\n');
  assert.equal(cursors().length, 3);
});

test('Scheme can run an edit at each cursor and remove a shifted cursor by point', () => {
  show('ab\nab\nab\n', 5);
  ed.eval('(add-cursor 8) (add-cursor 2)');
  assert.deepEqual(points(), [5, 2, 8], 'main first, then secondary points in order');
  ed.eval('(for-each-cursor (lambda () (insert "!")))');
  assert.equal(ed.text(), 'a!b\na!b\na!b\n');
  assert.deepEqual(points(), [7, 3, 11]);
  ed.eval('(remove-cursor 3)');
  assert.deepEqual(cursors().map(([point, , , main]) => [point, main]), [[7, true], [11, false]]);
});

test('two windows on one buffer have independent cursors whose markers follow shared edits', async () => {
  show('abc\nabc\nabc\n', 2);
  ed.eval('(add-cursor 6) (split-window-below) (other-window 1)');
  try {
    assert.deepEqual(points(), [2], 'splitting does not copy secondary cursors');
    ed.eval('(goto-char 10) (add-cursor 1) (other-window 1)');
    assert.deepEqual(points(), [2, 6]);
    await ed.type('i!');
    await ed.keys('ESC');
    assert.equal(ed.text(), 'a!bc\na!bc\nabc\n');
    ed.eval('(other-window 1)');
    assert.deepEqual(points(), [12, 1], 'the other window follows edits without replaying them');
    await ed.keys('C-g');
    assert.deepEqual(points(), [12]);
    ed.eval('(other-window 1)');
    assert.deepEqual(points(), [2, 7], 'collapsing only changes the selected window');
  } finally {
    ed.eval('(delete-other-windows)');
  }
});
