import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadScheme, MODES } from './scheme-load.mts';

for (const mode of MODES) {
  test(`procedural macros can inspect and return a template identifier (${mode})`, () => {
    const S = loadScheme(mode);
    assert.equal(S.evalString(`
      (define x 3)
      (define-macro (inspect id) (if (symbol? id) id 0))
      (define-syntax read-x (syntax-rules () ((_) (inspect x))))
      (define-macro (enter) '(read-x))
      (let ((x 4)) (enter))`), 3);
    assert.equal(S.evalString(`
      (define-macro (inspect-name id)
        (if (and (symbol=? id 'x) (string=? (symbol->string id) "x")) id 0))
      (define-syntax inspect-x (syntax-rules () ((_) (inspect-name x))))
      (let ((x 4)) (inspect-x))`), 3);
  });

  for (const rebind of ['load', 'eval']) {
    test(`later ${rebind} shadows a transformer's free name (expected difference; ${mode})`, () => {
      const S = loadScheme(mode);
      S.hooks.readFile = path => path === 'rebind.scm'
        ? readFileSync(new URL('./scheme-conformance/fixtures/rebind.scm', import.meta.url), 'utf8') : null;
      const value = S.evalString(`
        (define x 'global)
        (define e (make-environment))
        (eval '(define-syntax get-x (syntax-rules () ((_) x))) e)
        ${rebind === 'load' ? '(load "rebind.scm" e)' : "(eval '(define x 'loaded) e)"}
        (eval '(get-x) e)`);
      assert.equal(S.write(value), 'loaded', 'expected difference: the transformer sees the new local binding, not global');
    });
  }

  test(`Edwin writes escaped symbols from template vectors as data (${mode})`, () => {
    const S = loadScheme(mode);
    assert.equal(S.write(S.evalString(`
      (define x 'global)
      (define datum
        (let ((x 'local))
          (let-syntax ((v (syntax-rules () ((_) #(x |a b|))))) (v))))
      (list (symbol? (vector-ref datum 0))
            (call-with-output-string (lambda (p) (write (vector-ref datum 1) p))))`)), '(#t "|a b|")');
    assert.equal(S.write(S.evalString('(eval (vector-ref datum 0) (interaction-environment))')), 'global');
  });
}
