import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadScheme, MODES } from './scheme-load.mts';

for (const mode of MODES) {
  test(`${mode}: a procedural definition reached through syntax-rules stays local`, () => {
    const S = loadScheme(mode);
    assert.equal(S.write(S.evalString(`
      (define-macro (emit-def name) (list 'define name 7))
      (define-syntax via (syntax-rules () ((_ name) (emit-def name))))
      (list (let () (via leaked) leaked) (bound? 'leaked))`)), '(7 #f)');
  });

  test(`${mode}: definition discovery and live replay do not rerun procedural transformers`, () => {
    const S = loadScheme(mode);
    S.evalString(`
      (define expansions 0)
      (define-macro (emit-def name)
        (set! expansions (+ expansions 1))
        (list 'begin (list 'define name 7)))
      (define (f)
        (define (read-local) local)
        (emit-def local)
        (read-local))`);
    assert.equal(S.write(S.evalString('(list (f) expansions)')), '(7 1)');
    S.evalString('(trace f)');
    assert.equal(S.write(S.evalString('(list (f) expansions)')), '(7 1)');
  });

  test(`${mode}: expected difference: live replay conflates a repeated macro argument`, () => {
    const S = loadScheme(mode);
    S.evalString(`
      (define-syntax twice
        (syntax-rules ()
          ((_ key expr)
           (list (let-syntax ((key (syntax-rules () ((_) 1)))) expr)
                 (let-syntax ((key (syntax-rules () ((_) 2)))) expr)))))
      (define (f) (twice pick (pick)))`);
    assert.equal(S.write(S.evalString('(f)')), '(1 2)');
    S.evalString('(trace f)');
    assert.equal(S.write(S.evalString('(f)')), '(2 2)',
      'if tracing now preserves both occurrences, remove the documented difference');
  });

  test(`${mode}: a name of a body is what its latest definition makes it, a variable or a macro`, () => {
    const S = loadScheme(mode);
    const one = '(define-syntax m (syntax-rules () ((_) 1)))', five = '(define-syntax m (syntax-rules () ((_) 5)))';
    for (const [body, value] of [
      [`${one} (define m 2) m`, '2'],
      [`${one} 0 (define m 2) m`, '2'],
      [`(define-macro (m) 1) (define a (m)) (define m 2) (define-macro (m) 3) (list a (m))`, '(1 3)'],
      [`${one} (define (m n) (if (= n 0) 'end (m (- n 1)))) (m 3)`, 'end'],
      [`${one} (define m list) (define a (m 2)) (define-syntax k (syntax-rules () ((_) (m 3)))) (list a (k))`, '((2) (3))'],
      [`${one} 0 (define-values (m n) (values 2 3)) (list m n)`, '(2 3)'],
      [`${one} 0 (define-record-type point (m x) point? (x point-x)) (point-x (m 7))`, '7'],
      [`${one} (define-syntax set (syntax-rules () ((_ name v) (define name v)))) (set m 9) m`, '9'],
      [`${one} (define here (the-environment)) (define m 6) (eval '(+ m 1) here)`, '7'],
      [`(define m 1) (define a m) ${five} (list a (m))`, '(1 5)'],
      [`(define m 1) ${five} (define a (m)) (define m 7) (list a m)`, '(5 7)'],
      [`(define (f) (m)) ${five} (f)`, '5'],
    ]) assert.equal(S.write(S.evalString(`(let () ${body})`)), value, body);
    assert.throws(() => S.evalString(`(let () ${one} (set! m 2) m)`), /Cannot assign to a macro: m/);
  });

  test(`${mode}: the expression of a macro defined in an environment sees the variables of that environment`, () => {
    const S = loadScheme(mode);
    S.evalString("(define e (make-environment)) (eval '(define x 5) e)");
    for (const text of ['(begin (define-macro m (lambda () x)) (m))', '(begin (define-macro (m) x) (m))', '(begin (define-syntax m (lambda () x)) (m))',
      '(let () (define-macro m (lambda () x)) (m))', '(let ((y 1)) (let () (define-macro (m) (list (quote +) (- x 1) (quote y))) (m)))'])
      assert.equal(S.evalString(`(eval '${text} e)`), 5, text);
  });
}
