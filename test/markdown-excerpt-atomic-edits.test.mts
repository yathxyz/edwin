import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, L, ev, command, openNote, groups } = await excerptFixture();
ev(`(define-command (trim-test-lines)
      (interactive "*")
      (delete-trailing-blanks (list (cons 1 (line-number-at-pos (point-max))))))
    (let ((old fence-editing-commands))
      (set! fence-editing-commands (lambda () (cons 'trim-test-lines (old)))))`);

test('bulk buffer edits preflight every original range and observers see only the final text', async () => {
  const b = Ed.getBufferCreate('atomic-edits.txt'); Ed.setWindowBuffer(b);
  b.text = 'abcdef\n'; b.pt = 1;
  ev('(narrow-to-region 2 7)');
  const before = b.ver;
  assert.throws(() => ev('(apply-buffer-edits! #(#(2 3 "x") #(6 8 "y")))'), /out of range/i);
  assert.throws(() => ev('(apply-buffer-edits! #(#(2 5 "x") #(4 6 "y")))'), /overlap/i);
  assert.equal(b.text, 'abcdef\n');
  assert.equal(b.ver, before);
  ev(`(define atomic-edit-observations '())
      (define (observe-atomic-edit . args) (set! atomic-edit-observations (cons (buffer-string) atomic-edit-observations)))
      (add-hook! 'after-change-functions observe-atomic-edit)`);
  ev('(apply-buffer-edits! #(#(2 3 "long") #(5 6 "z")))');
  assert.equal(b.text, 'alongcdzf\n');
  assert.deepEqual(L.arr(ev('atomic-edit-observations')), ['longcdzf']);
  ev("(remove-hook! 'after-change-functions observe-atomic-edit) (widen)");
});

for (const inline of [false, true]) {
  test(`${inline ? 'inline' : 'excerpt'}: bulk whitespace cleanup respects bounds and undoes both rows together`, async () => {
    const prefix = 'outside \t\n\n```scheme\n', body = 'hidden  \nfirst  \nsecond \t\nkeep-tail  ';
    const suffix = '\n```\nafter  \n', note = prefix + body + suffix;
    const { source, main, pane, view } = await openNote(note, prefix.length + body.indexOf('first'));
    const origin = inline ? main : pane;
    Ed.selectWindow(origin);
    const other = Ed.splitWindow(origin, 'right');
    const b = origin.buffer, offset = inline ? prefix.length : 0;
    b.pt = offset + body.indexOf('first');
    other.pt = offset + body.indexOf('second') + 1;
    if (!inline) ev(`(narrow-to-region ${body.indexOf('first') + 1} ${body.indexOf('keep-tail') + 1})`);
    const before = groups(source);
    source.readOnly = true;
    await command('trim-test-lines');
    assert.equal(source.text, note);
    assert.equal(groups(source), before);
    source.readOnly = false;
    const expected = inline ? 'hidden\nfirst\nsecond\nkeep-tail' : 'hidden  \nfirst\nsecond\nkeep-tail  ';
    await command('trim-test-lines');
    assert.equal(source.text, prefix + expected + suffix);
    assert.equal(view.text, expected);
    assert.equal(groups(source), before + 1);
    assert.equal(b.text.slice(other.pt, other.pt + 5), 'econd');
    assert.equal(E.sel, origin);
    await command('undo');
    assert.equal(source.text, note);
  });
}
