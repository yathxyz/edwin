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
}
