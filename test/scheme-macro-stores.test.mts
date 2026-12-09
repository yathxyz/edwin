import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScheme, MODES } from './scheme-load.mts';

for (const mode of MODES) {
  const unboundKind = mode === 'gen' ? 'wrong-type-argument' : 'unbound-variable';
  const difference = mode === 'gen' ? '; expected difference: compiled primitive call bypasses unbound-variable' : '';
  test(`unbinding a primitive used by a macro (${mode}${difference})`, () => {
    const S = loadScheme(mode);
    assert.equal(S.write(S.evalString(`
      (define op +)
      (define-syntax run-op (syntax-rules () ((_) (op 1 2))))
      (define (f) (list (run-op)))
      (global-unbind! 'op)
      (guard (e (else (error-kind e))) (f))`)), unboundKind);
  });

  test(`a private definition leaves public variable documentation intact (${mode})`, () => {
    const S = loadScheme(mode);
    assert.equal(S.write(S.evalString(`
      (define cell 1)
      (set-variable-documentation! 'cell "public")
      (define-syntax install
        (syntax-rules () ((_) (define cell "private" 2))))
      (install)
      (list cell (variable-documentation 'cell))`)), '(1 "public")');
  });

  test(`a generated local definition with a docstring keeps its lexical value (${mode})`, () => {
    const S = loadScheme(mode);
    assert.equal(S.write(S.evalString(`
      (define-syntax make
        (syntax-rules ()
          ((_) (lambda () (define cell "private" 1) cell))))
      (define f (make))
      (list (f) (f))`)), '(1 1)');
    assert.equal(S.evalString("(variable-documentation 'cell)"), false);
  });
}
