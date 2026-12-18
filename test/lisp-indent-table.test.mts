// The Scheme indent table from Scheme: (put 'NAME 'scheme-indent-function METHOD) adds, overrides and removes the
// method the Lisp indenter (editor-core.ts lispIndentFor) uses for a head; hostile values are refused and leave the
// table and indentation as they were. EDWIN_TEST_MODE=gen runs it in the generator evaluator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, keys, eval: ev } = await startEdwin({ workers: false, mode });
ev('(set! corfu-auto #f)');
const b = Ed.getBufferCreate('lisp-indent-table.scm');
Ed.setWindowBuffer(b);

/* TEXT re-indented by gg=G in scheme-mode. */
async function indent(text: string) {
  b.text = text; Ed.clearUndo(b); b.pt = 0;
  ev('(scheme-mode) (evil-normal-state)');
  await keys('g g = G');
  return b.text;
}
const flat = (head: string) => `(${head} a\nb\nc)\n`;
const show = (v: unknown) => ev(`(with-output-to-string (lambda () (write ${v})))`);

test(`the built-in entries are the properties' defaults (${mode})`, () => {
  assert.equal(show(`(get 'when 'scheme-indent-function)`), '1');
  assert.equal(show(`(get 'syntax-rules 'scheme-indent-function)`), 'defun');
  assert.equal(show(`(get 'let 'scheme-indent-function)`), 'scheme-let-indent');
  assert.equal(show(`(get 'no-such-form 'scheme-indent-function)`), '#f');
});

test(`put adds an entry for a form of the user's own (${mode})`, async () => {
  assert.equal(await indent(flat('with-widget')), '(with-widget a\n             b\n             c)\n');
  ev(`(put 'with-widget 'scheme-indent-function 1)`);
  assert.equal(await indent(flat('with-widget')), '(with-widget a\n  b\n  c)\n');
  ev(`(put 'with-widget 'scheme-indent-function 'defun)`);
  assert.equal(await indent('(with-widget\na\nb)\n'), '(with-widget\n  a\n  b)\n');
  ev(`(put 'with-widget 'scheme-indent-function #f)`);
  assert.equal(await indent(flat('with-widget')), '(with-widget a\n             b\n             c)\n');
});

test(`put overrides a built-in entry, and scheme-let-indent is let's own method (${mode})`, async () => {
  try {
    ev(`(put 'when 'scheme-indent-function 2)`);
    assert.equal(await indent(flat('when')), '(when a\n    b\n  c)\n');
    ev(`(put 'when 'scheme-indent-function 'scheme-let-indent)`);
    assert.equal(await indent('(when loop ((i 0))\nbody)\n'), '(when loop ((i 0))\n  body)\n');
  } finally { ev(`(put 'when 'scheme-indent-function 1)`); }
  assert.equal(await indent(flat('when')), '(when a\n  b\n  c)\n');
});

test(`#f removes an entry: the head lines its arguments up, and a def head is a defun again (${mode})`, async () => {
  try {
    ev(`(put 'when 'scheme-indent-function #f)`);
    assert.equal(show(`(get 'when 'scheme-indent-function)`), '#f');
    assert.equal(await indent(flat('when')), '(when a\n      b\n      c)\n');
    ev(`(put 'define-record-type 'scheme-indent-function #f)`);
    assert.equal(await indent('(define-record-type point (make-point x)\npoint?)\n'),
      '(define-record-type point (make-point x)\n  point?)\n');
  } finally { ev(`(put 'when 'scheme-indent-function 1) (put 'define-record-type 'scheme-indent-function 1)`); }
  assert.equal(await indent('(define-record-type point (make-point x)\npoint?)\n'),
    '(define-record-type point (make-point x)\n                    point?)\n');
});

test(`hostile values are refused and change nothing (${mode})`, async () => {
  const before = await indent(flat('when'));
  for (const v of ['-1', '1.5', '33', '1e300', '+inf.0', '-inf.0', '+nan.0', '"1"', "'(1)", "'let", "'foo", '#t',
    '(lambda () 1)', '(make-vector 3 1)', '(let ((l (list 1 2))) (set-cdr! (cdr l) l) l)',
    '(let loop ((i 0) (l \'())) (if (= i 100000) l (loop (+ i 1) (cons i l))))']) {
    assert.throws(() => ev(`(put 'when 'scheme-indent-function ${v})`), /scheme-indent-function: expected/, v);
    assert.equal(show(`(get 'when 'scheme-indent-function)`), '1', v);
    assert.equal(await indent(flat('when')), before, v);
  }
});

test(`names an object would inherit are only names (${mode})`, async () => {
  for (const name of ['__proto__', 'constructor', 'hasOwnProperty', 'toString']) {
    const col = ' '.repeat(name.length + 2);
    assert.equal(await indent(flat(name)), `(${name} a\n${col}b\n${col}c)\n`, name);
    ev(`(put '${name} 'scheme-indent-function 1)`);
    assert.equal(await indent(flat(name)), `(${name} a\n  b\n  c)\n`, name);
    ev(`(put '${name} 'scheme-indent-function #f)`);
    assert.equal(await indent(flat(name)), `(${name} a\n${col}b\n${col}c)\n`, name);
  }
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

test(`a form at the largest method still indents 2,000 rows quickly (${mode})`, async () => {
  const rows = Array.from({ length: 2000 }, (_, i) => `w${i}`);
  ev(`(put 'wide-form 'scheme-indent-function 32)`);
  try {
    const start = performance.now();
    const got = await indent(`(wide-form\n${rows.join('\n')})\n`);
    const ms = performance.now() - start;
    const lines = got.split('\n');
    assert.equal(lines[1], '    w0');
    assert.equal(lines[32], '    w31');
    assert.equal(lines[33], '  w32');
    assert.equal(lines[2000], '  w1999)');
    assert.ok(ms < 2000, `${ms} ms`);
  } finally { ev(`(put 'wide-form 'scheme-indent-function #f)`); }
});
