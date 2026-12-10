import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, openNote, groups } = await excerptFixture();
let serial = 0;
function show(text: string, point: number) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`cursor-commands-${++serial}.txt`);
  Ed.setWindowBuffer(b);
  b.text = text;
  b.pt = point - 1;
  ev('(evil-emacs-state)');
  return b;
}
const points = () => L.arr(ev('(cursors)')).map((cursor: unknown) => L.arr(cursor)[0]);

test('adjacent cursors use the outermost row but keep the primary tab column', async () => {
  const text = '\talpha\nx\n\tlonger\n\nlast';
  show(text, 4);
  ev('(evil-normal-state)');
  await ed.keys('C-c m n');
  assert.deepEqual(points(), [4, 8], 'Normal state stays on the last character of a short row');
  await command('cursor-add-next-line');
  assert.deepEqual(points(), [4, 8, 13], 'the short row does not become the goal column');
  await command('cursor-add-next-line');
  await command('cursor-add-next-line');
  await command('cursor-add-next-line');
  await command('cursor-add-previous-line');
  assert.deepEqual(points(), [4, 8, 13, 18, 22], 'empty rows and the final row keep valid carets');
  assert.equal(ed.text(), text);
});

test('adjacent placement respects partial first and last accessible lines', async () => {
  const text = 'before\nleft\ncenter\nright\nafter\n';
  const lower = text.indexOf('left') + 2, upper = text.indexOf('right') + 3;
  const primary = text.indexOf('center') + 4;
  show(text, primary);
  ev(`(add-cursor 1) (narrow-to-region ${lower} ${upper})`);
  await ed.keys('C-c m p');
  await command('cursor-add-previous-line');
  await command('cursor-add-next-line');
  await command('cursor-add-next-line');
  assert.deepEqual(points(), [primary, 1, lower + 2, upper], 'hidden carets do not set the accessible outermost row');
  assert.equal(ed.text(), text);
});

test('an adjacent caret belongs to its window and participates in the next undo group', async () => {
  const text = 'abcd\nabcd\nabcd\n';
  const b = show(text, 2), origin = E.sel;
  const sibling = Ed.splitWindow(origin, 'below');
  sibling.pt = 10;
  b.readOnly = true;
  await command('cursor-add-next-line');
  assert.deepEqual(points(), [2, 7]);
  const history = groups(b);
  await ed.type('x');
  assert.match(E.echo, /read.only/i);
  assert.equal(b.text, text);
  assert.equal(groups(b), history);
  assert.deepEqual(points(), [2, 7]);
  b.readOnly = false;

  Ed.selectWindow(sibling);
  assert.deepEqual(points(), [11]);
  Ed.selectWindow(origin);
  assert.deepEqual(points(), [2, 7]);
  await ed.type('x');
  assert.equal(b.text, 'axbcd\naxbcd\nabcd\n');
  assert.deepEqual(points(), [3, 9]);
  assert.equal(groups(b), history + 1);
  assert.equal(sibling.pt, 12);
  await command('undo');
  assert.equal(b.text, text);
  assert.deepEqual(points(), [2, 7]);
  assert.equal(sibling.pt, 10);
  await command('undo-redo');
  assert.equal(b.text, 'axbcd\naxbcd\nabcd\n');
  assert.deepEqual(points(), [3, 9]);
});

test('adjacent placement cannot change the cursor set during command replay', async () => {
  show('one\ntwo\nthree\n', 1);
  await command('cursor-add-next-line');
  assert.throws(() => ev('(for-each-cursor cursor-add-next-line)'), /Cannot change the cursor set during replay/);
  assert.deepEqual(points(), [1, 5]);
});

test('adding an adjacent caret ends the old skip-match sequence', async () => {
  show('hit\nother\nhit\nhit\n', 1);
  await command('cursor-add-next-match');
  assert.deepEqual(points(), [4, 14]);
  await command('cursor-add-next-line');
  await command('cursor-skip-match');
  assert.deepEqual(points(), [18, 14], 'skip moves the primary instead of dropping the former last match');
});

for (const inline of [true, false]) {
  const context = inline ? 'inline' : 'excerpt';
  test(`${context}: cursor placement does not grant multiple-caret fence edits`, async () => {
    const note = 'outside\n\n> ```scheme\n> alpha\n> beta\n> ```\n\nafter\n';
    const alpha = note.indexOf('alpha'), beta = note.indexOf('beta');
    const { source, main, view, pane } = await openNote(note, alpha);
    Ed.selectWindow(inline ? main : pane);
    ev('(evil-emacs-state)');
    const b = inline ? source : view;
    b.pt = inline ? alpha : 0;
    const before = groups(source);
    await command('cursor-add-next-line');
    assert.deepEqual(points(), inline ? [alpha + 1, beta + 1] : [1, 7]);
    await ed.type('x');
    assert.match(E.echo, /one active caret|multiple.cursor editing is not available in a fence view/i);
    assert.equal(source.text, note);
    assert.equal(groups(source), before);

    await ed.keys('C-g');
    await ed.type('x');
    assert.equal(source.text, note.replace('alpha', 'xalpha'));
    assert.equal(view.text, 'xalpha\nbeta');
    assert.equal(groups(source), before + 1);
    await command('undo');
    assert.equal(source.text, note);
  });
}
