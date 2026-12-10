import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, ev, command } = await excerptFixture();
function buffer(name: string, text: string) {
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  return b;
}

test('the line guard rejects a second source before rounding to source EOL', () => {
  const a = buffer('first hit', 'a'), b = buffer('second hit', 'B');
  const list = Ed.makeExcerptList('two short hits', [a, b].map(source => ({ source, start: 0, end: 1 })));
  Ed.setWindowBuffer(list); list.pt = 0;
  assert.throws(() => ev('(check-edit-line-range! 1 (point-max))'), /accessible occurrence/i);
  assert.equal(ev('(check-edit-line-range! 1 2 #t)'), false);
});

test('Evil list line operators also reject an endpoint outside the occurrence', () => {
  const a = buffer('first Evil hit', 'a'), b = buffer('second Evil hit', 'B');
  const list = Ed.makeExcerptList('two short Evil hits', [a, b].map(source => ({ source, start: 0, end: 1 })));
  Ed.setWindowBuffer(list); list.pt = 0;
  for (const form of ['(evil--list-whole-lines 1 1 (point-max))', '(evil--list-line-delete-start 1 (point-max))'])
    assert.throws(() => ev(form), /accessible occurrence/i, form);
});

test('an exact edit span can be visible even when its natural line is not', () => {
  const source = buffer('clipped line', 'hidden visible hidden');
  const list = Ed.makeExcerptList('partial hit', [{ source, start: 7, end: 14 }]);
  Ed.setWindowBuffer(list); list.pt = 0;
  assert.throws(() => ev('(check-edit-line-range! 1 7)'), /accessible occurrence/i);
  assert.equal(ev('(check-edit-line-range! 1 8 #t)'), false);
  assert.equal(source.text, 'hidden visible hidden');
});

test('range guard and indentation planner reject reversed ranges', () => {
  buffer('ordered ranges', 'abc');
  assert.throws(() => ev('(check-edit-line-range! 3 1)'), /ordered endpoints/i);
  assert.throws(() => ev("(syntax-indentation 3 1 'lisp)"), /ordered endpoints/i);
});

test('Lisp planner never proposes an inaccessible natural margin', () => {
  const b = buffer('restricted margin', '  x');
  ev('(scheme-mode) (narrow-to-region 2 4)');
  assert.throws(() => ev("(syntax-indentation 2 4 'lisp)"), /margin extends beyond/i);
  assert.equal(b.text, '  x');
});

test('indent-region keeps point on its original grapheme when a Lisp margin shrinks', async () => {
  const b = buffer('Lisp margin and emoji', ' 😀😀\n');
  ev('(scheme-mode) (evil-emacs-state) (set-mark (point-min)) (goto-char 4)');
  await command('indent-region');
  assert.equal(b.text, '😀😀\n', Ed.E.echo);
  assert.equal(b.pt, 2);
});

test('one large Lisp form uses changed margins for its nested body and one undo', async () => {
  const body = '(list\ny)\nx\n'.repeat(650);
  const original = `(begin\n${body}z)\n`;
  const b = buffer('large Lisp form', original);
  ev('(scheme-mode) (goto-char (point-min)) (set-mark (point-max))');
  await command('indent-region');
  assert.equal(b.text, `(begin\n${'  (list\n   y)\n  x\n'.repeat(650)}  z)\n`);
  await command('undo');
  assert.equal(b.text, original);
});
