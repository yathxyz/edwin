import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, openNote } = await excerptFixture();
function open(name: string, text: string) {
  const file = join(Ed.host.files.cwd, name);
  writeFileSync(file, text);
  return L.call('find-file', [file]);
}
const piece = (source: Edwin, start: number, end: number) => ({ source, start, end });
function show(b: Edwin, pt: number) {
  Ed.setWindowBuffer(b);
  ev('(evil-emacs-state)');
  b.pt = pt;
}

ev(`(define-command (marker-test-delete-source) (interactive) (delete-region 3 7))
    (define draft-marker #f)
    (define moved-marker #f)
    (define incoming-marker #f)
    (define released-marker #f)
    (define following-marker #f)
    (define-command (marker-test-insert) (interactive)
      (insert "X")
      (set! draft-marker (point-marker))
      (set-marker moved-marker (point)))
    (define-command (marker-test-insert-twice) (interactive)
      (insert "X")
      (set! draft-marker (copy-marker (point) #t))
      (set-marker moved-marker (point))
      (set-marker incoming-marker (point))
      (set! following-marker (copy-marker (point-max)))
      (insert "Y"))
    (define-command (marker-test-abort) (interactive)
      (insert "123456")
      (set! draft-marker (point-marker))
      (set-marker moved-marker (point))
      (set-marker incoming-marker (point))
      (set-marker released-marker #f)
      (goto-char (point-max))
      (insert "refused"))
    (define-command (marker-test-insert-at-retained) (interactive)
      (goto-char draft-marker) (insert "!"))`);

test('list undo refuses hidden anchor recovery; the next typed character still edits A', async () => {
  const a = open('marker-first.txt', '0123456789'), b = open('marker-second.txt', 'WXYZ');
  const view = Ed.makeExcerptList('Adjacent', [piece(a, 4, 8), piece(b, 0, 4)]);
  show(a, 2);
  await command('marker-test-delete-source');
  assert.deepEqual([a.text, view.text], ['016789', '67WXYZ']);
  show(view, 1);
  await command('undo');
  const afterUndo = [a.text, b.text, view.text, view.pt];
  const refusal = E.echo;
  await ed.type('q');
  assert.deepEqual({ afterUndo, afterType: [a.text, b.text, view.text, view.pt] }, {
    afterUndo: ['016789', 'WXYZ', '67WXYZ', 1],
    afterType: ['016q789', 'WXYZ', '6q7WXYZ', 2],
  });
  assert.match(refusal, /marker-first\.txt.*visit the source/i);
  show(a, 3);
  await command('undo');
  assert.equal(a.text, '016789');
  await command('undo');
  assert.deepEqual([a.text, b.text, view.text], ['0123456789', 'WXYZ', '4567WXYZ']);
});

test('list redo refuses hidden end-marker recovery in a narrowed later duplicate', async () => {
  const source = open('marker-redo.txt', '01236789');
  show(source, 4);
  E.pasteText = '45';
  await command('clipboard-yank');
  assert.equal(source.text, '0123456789');
  const excerpt = piece(source, 2, 5);
  const view = Ed.makeExcerptList('Redo duplicate', [excerpt, '|', excerpt]);
  await command('undo');
  assert.deepEqual([source.text, view.text], ['01236789', '23|23']);
  show(view, 4);
  ev('(narrow-to-region 4 6)');
  await command('undo-redo');
  assert.deepEqual([source.text, view.text, view.pt], ['01236789', '23|23', 4]);
  assert.match(E.echo, /marker-redo\.txt.*visit the source/i);

  show(source, 4);
  await command('undo-redo');
  assert.deepEqual([source.text, view.text], ['0123456789', '234|234']);
});

test('marker creation and repositioning in ordinary text and one list splice land after X', async () => {
  const ordinary = open('marker-ordinary.txt', 'abcd'), source = open('marker-single.txt', 'abcd');
  const view = Ed.makeExcerptList('Single marker', [piece(source, 0, 4)]);
  const results = [];
  for (const buffer of [ordinary, view]) {
    show(buffer, 1);
    ev('(set! moved-marker (copy-marker 4))');
    await command('marker-test-insert');
    const positions = [ev('(marker-position draft-marker)'), ev('(marker-position moved-marker)')];
    await command('marker-test-insert-at-retained');
    results.push({ positions, text: buffer.text });
  }
  assert.deepEqual(results, [
    { positions: [3, 3], text: 'aX!bcd' },
    { positions: [3, 3], text: 'aX!bcd' },
  ]);
  assert.equal(source.text, 'aX!bcd');
});

test('retained draft markers follow later draft splices and the new duplicate layout', async () => {
  const source = open('marker-duplicate.txt', 'abcd');
  const view = Ed.makeExcerptList('Duplicate marker', [piece(source, 0, 4), '|', piece(source, 0, 4), '|end']);
  show(source, 0);
  ev('(set! incoming-marker (point-marker))');
  show(view, 6);
  ev('(set! moved-marker (copy-marker 2))');
  await command('marker-test-insert-twice');
  const state = [view.text, view.pt, ev('(marker-position draft-marker)'), ev('(marker-position moved-marker)'),
    ev('(marker-position incoming-marker)'), ev('(marker-position following-marker)')];
  await command('marker-test-insert-at-retained');
  assert.deepEqual({ state, source: source.text, view: view.text }, {
    state: ['aXYbcd|aXYbcd|end', 10, 11, 10, 10, 18],
    source: 'aXY!bcd', view: 'aXY!bcd|aXY!bcd|end',
  });
});

test('an aborted list draft detaches new markers and restores existing bindings', async () => {
  const source = open('marker-abort.txt', 'abcd');
  const view = Ed.makeExcerptList('Aborted marker', [piece(source, 0, 4), '|end']);
  show(source, 3);
  ev('(set! incoming-marker (point-marker))');
  show(view, 1);
  ev('(set! moved-marker (copy-marker 4)) (set! released-marker (copy-marker 2))');
  await command('marker-test-abort');
  const afterAbort = [view.text, source.text, view.pt, ev('(marker-buffer draft-marker)'), ev('(marker-position draft-marker)'),
    ev('(marker-buffer incoming-marker)') === source, ev('(marker-position incoming-marker)'),
    ev('(marker-position moved-marker)'), ev('(marker-position released-marker)')];
  assert.deepEqual(afterAbort, ['abcd|end', 'abcd', 1, false, false, true, 4, 4, 2]);
});

test('an aborted fence draft detaches the new marker and restores a released one', async () => {
  const note = 'pre\n~~~text\nabcd\n~~~\n';
  const { source, view } = await openNote(note, note.indexOf('abcd') + 1);
  view.pt = 1;
  ev(`(set! released-marker (copy-marker 2))
      (define-command (marker-fence-abort) (interactive)
        (insert "123456") (set! draft-marker (point-marker))
        (set-marker released-marker #f) (error "abort draft"))`);
  await command('marker-fence-abort');
  assert.equal(source.text, note);
  assert.deepEqual([view.pt, ev('(marker-position draft-marker)'), ev('(marker-position released-marker)')], [1, false, 2]);
});
