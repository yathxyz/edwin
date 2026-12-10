import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, groups, command } = await excerptFixture();
let id = 0;
function buffer(text: string, pt = 0, mode = 'text') {
  const b = Ed.getBufferCreate(`typing-${++id}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = pt;
  ev(`(${mode}-mode) (evil-emacs-state)`);
  return b;
}
const install = (key: string, body: string) => ev(`(hash-table-set! self-insert-handlers "${key}" (lambda (s) ${body}))`);

test('throwing typed handler discards edits, caret, mark and undo', async () => {
  const b = buffer('abcd', 2);
  ev('(set-mark 2)');
  const before = [b.text, b.pt, b.mark, b.markActive, groups(b), b.ver];
  install('x', '(goto-char 1) (insert "!") (set-mark (point-max)) (error "stop typing")');
  await ed.type('x');
  assert.match(E.echo, /stop typing/);
  assert.deepEqual([b.text, b.pt, b.mark, b.markActive, groups(b), b.ver], before);
});

test('fallthrough typed handler discards its draft before the default insertion', async () => {
  const b = buffer('ab', 1);
  install('x', '(goto-char (point-max)) (insert "!") #f');
  await ed.type('x');
  assert.deepEqual([b.text, b.pt], ['axb', 2]);
  await command('undo'); assert.equal(b.text, 'ab');
});

test('recursive self insertion invokes the registered procedure once per key', async () => {
  const b = buffer('ab', 1);
  ev('(define typing-calls 0)');
  install('x', `(set! typing-calls (+ typing-calls 1))
    (if (> typing-calls 2) (error "redispatched") (self-insert-command 1)) (insert "!") #t`);
  await ed.type('xx');
  assert.deepEqual([b.text, b.pt, ev('typing-calls')], ['ax!x!b', 5, 2]);
});

test('electric Lisp insertion still wraps a typed space in a Scheme comment', async () => {
  const b = buffer('; alpha beta', 12, 'scheme');
  ev('(electric-pair-mode 1) (auto-fill-mode 1) (setq-local fill-column 10)');
  const before = groups(b);
  await ed.type(' ');
  assert.deepEqual([b.text, b.pt], ['; alpha\n; beta ', 15]);
  assert.equal(groups(b), before + 1);
  await command('undo'); assert.equal(b.text, '; alpha beta');
});

test('a typed handler cannot unbalance a Lisp form, but can delegate to ordinary electric pairing', async () => {
  const b = buffer('(ok)', 1, 'scheme');
  ev('(electric-pair-mode 1)');
  install('x', '(insert "(") #t');
  await ed.type('x'); assert.match(E.echo, /unbalance/);
  assert.deepEqual([b.text, b.pt], ['(ok)', 1]);
  install('(', '(self-insert-command 1) #t');
  await ed.type('('); assert.deepEqual([b.text, b.pt], ['(() ok)', 2]);
});

test('a handled Lisp backslash does not consume the next keystroke as an escape', async () => {
  const b = buffer('()', 1, 'scheme');
  ev('(electric-pair-mode 1)');
  install('\\\\', '(insert "!") #t');
  await ed.type('\\z'); assert.deepEqual([b.text, b.pt], ['(!z)', 3]);
});

test('reloading emacs.scm composes auto-fill with the existing space handler exactly once', async () => {
  const b = buffer('alpha beta', 10);
  ev('(define space-calls 0)');
  install(' ', '(set! space-calls (+ space-calls 1)) (if (= space-calls 1) (begin (insert "!") #t) #f)');
  ev('(load "emacs.scm") (load "emacs.scm") (auto-fill-mode 0)');
  await ed.type('  ');
  assert.deepEqual([b.text, ev('space-calls')], ['alpha beta! ', 2]);
  ev('(auto-fill-mode 1) (setq-local fill-column 10)');
  await ed.type(' ');
  assert.match(b.text, /\n/); assert.equal(ev('space-calls'), 2);
});
