import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, ev, command, groups, openNote } = await excerptFixture();
const invalid = '(+ (point-max) 1)';
for (const [label, attempt] of [
  ['deletion', `(delete-region (point) ${invalid})`],
  ['replacement', `(replace-region (point) ${invalid} "")`],
  ['extraction', `(delete-and-extract-region (point) ${invalid})`],
  ['bulk edit', `(apply-buffer-edits! (vector (vector (point) ${invalid} "z")))`],
  ['list-wide replacement', '(replace-string "absent" "z")'],
  ['character delete', '(delete-char 20)'],
]) test(`caught ${label} outside narrowing aborts the entire list command`, async () => {
  const a = Ed.getBufferCreate(`caught ${label}`); a.text = '[abcdef]';
  const b = Ed.getBufferCreate(`other ${label}`); b.text = 'other';
  const view = Ed.makeExcerptList('Mixed hits', [{ source: a, start: 1, end: 7 }, '|', { source: b, start: 0, end: 5 }]);
  Ed.setWindowBuffer(view);
  ev(`(evil-emacs-state) (narrow-to-region 2 5) (goto-char 3)
      (define-command (caught-invalid) (interactive) (insert "Q")
        (guard (e (else #f)) ${attempt}))`);
  const n = groups(a);
  await command('caught-invalid');
  assert.equal(a.text, '[abcdef]', E.echo); assert.equal(groups(a), n);
  assert.equal(b.text, 'other'); assert.equal(view.pt, 2);
});

test('caught invalid write also aborts a focused fence draft', async () => {
  const note = 'pre\n~~~scheme\nabcdef\n~~~\n';
  const { source } = await openNote(note, note.indexOf('abcdef') + 1);
  ev(`(narrow-to-region 2 5) (goto-char 3)
      (define-command (caught-in-fence) (interactive) (insert "Q")
        (guard (e (else #f)) (delete-region (point) (+ (point-max) 1))))`);
  await command('caught-in-fence');
  assert.equal(source.text, note, E.echo);
});
