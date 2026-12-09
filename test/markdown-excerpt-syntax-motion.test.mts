import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, ev, command, openNote, groups } = await excerptFixture();

test('bounded syntax motions report blocked steps without stepping outside narrowing', () => {
  const b = Ed.getBufferCreate('bounded.scm');
  Ed.setWindowBuffer(b);
  ev('(scheme-mode)');
  b.text = '(hidden)\n(a) (bb)\n(after)';
  ev('(narrow-to-region 10 16) (goto-char 10)'); // Right edge is inside bb.
  assert.equal(ev("(scan-syntax 'sexp 10 1)"), 13);
  assert.equal(ev('(point)'), 10);
  assert.throws(() => ev('(backward-sexp)'), /Containing expression ends prematurely/);
  assert.throws(() => ev('(forward-sexp 2)'), /Containing expression ends prematurely/);
  assert.equal(ev('(point)'), 13, 'the completed step is kept');
  assert.throws(() => ev('(transpose-sexps)'), /Don.t have two things/);
  assert.equal(b.text, '(hidden)\n(a) (bb)\n(after)');
  ev('(end-of-defun) (beginning-of-defun 2)');
  assert.equal(ev('(point)'), 10);
});

test('transpose uses the current fence as a bounded object and records one undo group', async () => {
  const prefix = 'before\n```scheme\n', body = '(left right next)\n(untouched)', suffix = '\n```\nafter\n';
  const initial = prefix + body + suffix;
  const { source, main, view, pane } = await openNote(initial, prefix.length);
  const other = Ed.splitWindow(pane, 'below');
  other.pt = 16;
  ev('(narrow-to-region 2 17) (goto-char 6)');
  const history = groups(source);
  source.readOnly = true;
  await command('forward-sexp');
  assert.equal(ev('(point)'), 12);
  ev('(goto-char 6)');
  await command('transpose-sexps');
  assert.match(E.echo, /read.only/i);
  assert.equal(source.text, initial);
  assert.equal(groups(source), history);
  source.readOnly = false;
  ev('(define-command (test-transpose-twice) (interactive) (transpose-sexps 2))');
  await command('test-transpose-twice');
  assert.equal(source.text, prefix + '(right next left)\n(untouched)' + suffix);
  assert.equal(groups(source), history + 1);
  assert.equal(other.pt, 16);
  assert.equal(main.buffer, source);
  assert.equal(E.current, view);
  await command('undo');
  assert.equal(source.text, initial);
});
