// Scheme in a command that may wait: its lambdas are compiled a second time, when they are first called there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshFrame } from './frame-runtime.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types

for (const mode of ['direct', 'gen'] as const) test(`${mode}: a lambda in a let* binding sees what a name was before it is bound again`, async () => {
  const ctx = freshFrame(mode) as Runtime, { Ed, L } = ctx;
  Ed.boot({ host: ctx.EdHost });
  L.evalText(`
    (define (after n) (let* ((m 1) (n (find (lambda (x) (> x n)) '(1 2 3)))) (+ m n)))
    (define (earlier n) (let* ((old (lambda () n)) (m 5) (n 7) (new (lambda () n))) (list (old) m n (new))))
    (define (global) (let* ((f (lambda (x) (abs x))) (abs 3)) (+ abs (f -4))))
    (define (twice n) (let* ((n (map (lambda (x) (+ x n)) '(1))) (n (map (lambda (x) (+ x (car n))) '(1)))) (car n)))
    (define seen #f)
    (define (all) (format #f "~s" (list (after 1) (earlier 2) (global) (twice 1))))
    (define-command (test-let-star) (set! seen (all)))
    (set-command-cooperative! 'test-let-star)
    (global-set-key "<f13>" 'test-let-star)`);
  Ed.feedKey('<f13>'); await Ed.whenIdle();
  assert.equal(L.evalText('seen'), '(3 (2 5 7 7) 7 3)');
  assert.equal(L.evalText('(all)'), '(3 (2 5 7 7) 7 3)');
});
