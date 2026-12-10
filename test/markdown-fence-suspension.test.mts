import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, openNote } = await excerptFixture();
ev(`(define-command (fence-append-answer answer) (interactive "sAppend: ") (insert answer))
    (define-key python-mode-map "C-c ?" 'fence-append-answer)`);
const text = '```python\nfirst_value = 1\n```\nprose\n```python\nsecond_value = 2\n```\n';

test('a language prefix cannot finish in another occurrence', async () => {
  const { main, source } = await openNote(text, 0);
  Ed.selectWindow(main); source.pt = text.indexOf('first');
  await ed.keys('C-c');
  source.pt = text.indexOf('second');
  await ed.keys('?');
  assert.equal(E.mini, null); assert.equal(source.text, text);
  assert.match(E.echo, /cancelled/i);
});

test('a prompt resumes in its private context, or drops the edit on replacement', async () => {
  const { main, source } = await openNote(text, 0);
  Ed.selectWindow(main); source.pt = text.indexOf('first');
  await ed.keys('C-c ?'); assert.equal(E.mini?.prompt, 'Append: ');
  await ed.type('x'); await ed.keys('RET'); assert.equal(source.text, text.replace('first', 'xfirst'));
  assert.equal(E.current, source);
  const v = source.text;
  await ed.keys('C-c ?'); assert.equal(E.mini?.prompt, 'Append: ');
  // Same bytes and mode, but the original opener was removed and retyped.
  Ed.applyOps(source, [[0, '```', ''], [0, '', '```']]);
  await ed.type('STALE'); await ed.keys('RET');
  assert.equal(source.text, v); assert.equal(E.current, source);
});

test('a completion cannot replace a different block or prose after a source edit', async () => {
  const t = '```python\nfence_qa_one = fence_qa_two = 1\nfence_qa_\n```\nplain\n';
  const { source, main } = await openNote(t, 0);
  Ed.selectWindow(main); source.pt = t.lastIndexOf('fence_qa_') + 'fence_qa_'.length;
  await ed.keys('<cmd:completion-at-point>'); assert.ok(E.corfu, E.echo);
  const clipped = t.slice(t.indexOf('plain'));
  Ed.editText(source, 0, t.indexOf('plain'), ''); source.pt = 0;
  await ed.keys('RET'); assert.equal(source.text, clipped); assert.equal(E.corfu, null);
});

test('M-x invokes a language command on the body as one source undo step', async () => {
  const { main, source } = await openNote(text, 0);
  Ed.selectWindow(main); source.pt = text.indexOf('first');
  await ed.keys('M-x'); await ed.type('comment-line'); await ed.keys('RET');
  assert.equal(source.text, text.replace('first_value', '# first_value'));
  await ed.keys('<cmd:undo>'); assert.equal(source.text, text);
});

test('switching windows during a focused language prompt never inserts into the newly selected buffer', async () => {
  const { main, source } = await openNote(text, 0);
  await ed.keys('C-c ?'); assert.equal(E.mini?.prompt, 'Append: ');
  Ed.selectWindow(main); source.pt = text.indexOf('prose');
  await ed.type('WRONG'); await ed.keys('RET');
  assert.equal(E.current, source); assert.equal(source.text, text);
});

for (const returnToView of [false, true]) {
  test(`ds cancels and leaves the next key for the displayed window (return to view: ${returnToView})`, async () => {
    const note = '(prose)\n~~~python\n(code)\n~~~\n';
    const { source, main, view, pane } = await openNote(note, note.indexOf('code'));
    ev('(evil-normal-state)'); view.pt = 2;
    await ed.keys('d s');
    assert.equal(view.evilState, 'operator');
    Ed.selectWindow(main); source.pt = 2;
    if (returnToView) Ed.selectWindow(pane);
    await ed.keys(')');
    assert.equal(source.text, returnToView ? note : '(p)rose)\n~~~python\n(code)\n~~~\n');
    assert.equal(view.evilState, 'normal');
  });
}
