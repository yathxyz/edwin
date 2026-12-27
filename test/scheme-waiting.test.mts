// Scheme in a command that may wait: its lambdas are compiled a second time, when they are first called there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshFrame } from './frame-runtime.mts';

const ALL = '(3 (2 5 7 7) 7 3 (2 7) (#f 2 #f 2 3 4) (2 1) ((9 y) 9 2) (8 6 6) (1 2 3 4) (1 1 #t (5 5)) (7 #f 1 #f) (1 9 8 8) (6 6))';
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
    (define-macro (pick) 2)
    (define (local-macro) (let* ((d (begin (define-macro (pick) 1) 0)) (e (the-environment))) (eval '(pick) e)))
    (define (local-rules) (let* ((x 1) (d (begin (define-syntax read-x (syntax-rules () ((_) x))) 0)) (x 2)) (read-x)))
    (define (both-places) (let* ((early (the-environment)) (late (the-environment))) (eval '(define extra 9) early) (environment-bound? late 'extra)))
    (define (put-again) (let* ((x 1) (f (lambda () x)) (here (the-environment))) (environment-define here 'x 5) (list (f) x)))
    (define (place n) (let* ((x n) (here (the-environment))) here))
    (define (apart) (let ((one (place 1)) (two (place 2)))
      (environment-define one 'fresh 7) (eval '(define abs 5) one)
      (list (eval 'fresh one) (environment-bound? two 'fresh) (eval '(abs -1) two) (environment-bound? (place 3) 'fresh))))
    (define (over-macro) (let* ((x 1) (old (lambda () x)) (d (begin (define-macro (x) 2) 0)) (e (the-environment)) (g (the-environment)))
      (environment-define e 'x 9) (let ((then (eval 'x g))) (eval '(define x 8) g) (list (old) then (eval 'x g) (environment-lookup e 'x)))))
    (define (macro-sees) (define-syntax get (syntax-rules () ((_) given))) (define here (the-environment))
      (environment-define here 'given 6)
      (list (eval '(get) here) (eval '(let ((y 1)) (define-syntax again (syntax-rules () ((_) (get)))) (again)) here)))
    (define seen #f)
    (define (all) (format #f "~s" (list (after 1) (earlier 2) (global) (twice 1) (by-macro 2) (later-name) (in-rules 1) (defined) (assigned 1) (thrice 1) (list (local-macro) (local-rules) (both-places) (put-again)) (apart) (over-macro) (macro-sees))))
    (define-command (test-let-star) (set! seen (all)))
    (set-command-cooperative! 'test-let-star)
    (global-set-key "<f13>" 'test-let-star)`);
  Ed.feedKey('<f13>'); await Ed.whenIdle();
  assert.equal(L.evalText('seen'), ALL);
  assert.equal(L.evalText('(all)'), ALL);
});
