// Scheme in a command that may wait: its lambdas are compiled a second time, when they are first called there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshFrame } from './frame-runtime.mts';

const ALL = '(3 (2 5 7 7) 7 3 (2 7) (#f 2 #f 2 3 4) (2 1) ((9 y) 9 2) (8 6 6) (1 2 3 4))';
type Runtime = any; // any: Edwin's core (src) is outside this program's types

for (const mode of ['direct', 'gen'] as const) test(`${mode}: a lambda in a let* binding sees what a name was before it is bound again`, async () => {
  const ctx = freshFrame(mode) as Runtime, { Ed, L } = ctx;
  Ed.boot({ host: ctx.EdHost });
  L.evalText(`
    (define (after n) (let* ((m 1) (n (find (lambda (x) (> x n)) '(1 2 3)))) (+ m n)))
    (define (earlier n) (let* ((old (lambda () n)) (m 5) (n 7) (new (lambda () n))) (list (old) m n (new))))
    (define (global) (let* ((f (lambda (x) (abs x))) (abs 3)) (+ abs (f -4))))
    (define (twice n) (let* ((n (map (lambda (x) (+ x n)) '(1))) (n (map (lambda (x) (+ x (car n))) '(1)))) (car n)))
    (define-macro (prior-x) 'x)
    (define (by-macro x) (let* ((f (lambda () (prior-x))) (x 7)) (list (f) x)))
    (define (later-name) (let* ((f (lambda () (the-environment))) (later 2) (here (the-environment)) (final 3))
      (eval '(define added 4) here)
      (list (environment-bound? (f) 'later) (eval 'later here) (environment-bound? here 'final) later final (eval 'added here))))
    (define (in-rules x) (let* ((p (delay x)) (x 2)) (let-syntax ((get (syntax-rules () ((_) x)))) (list (get) (force p)))))
    (define (defined) (let* ((x 1) (f (lambda () (list x 'y))) (y 2)) (define x 9) (list (f) x y)))
    (define (assigned x) (let* ((get (lambda () x)) (put (lambda (v) (set! x v))) (x 5) (now (lambda () x))) (put 8) (set! x 6) (list (get) x (now))))
    (define (thrice x) (let* ((a (lambda () x)) (x 2) (b (lambda () x)) (x 3) (c (lambda () x)) (x 4)) (list (a) (b) (c) x)))
    (define seen #f)
    (define (all) (format #f "~s" (list (after 1) (earlier 2) (global) (twice 1) (by-macro 2) (later-name) (in-rules 1) (defined) (assigned 1) (thrice 1))))
    (define-command (test-let-star) (set! seen (all)))
    (set-command-cooperative! 'test-let-star)
    (global-set-key "<f13>" 'test-let-star)`);
  Ed.feedKey('<f13>'); await Ed.whenIdle();
  assert.equal(L.evalText('seen'), ALL);
  assert.equal(L.evalText('(all)'), ALL);
});
