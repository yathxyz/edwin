import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';

for (const mode of ['direct', 'gen'] as const) test(`REPL transcript and live input (${mode})`, { timeout: 10000 }, async () => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const key = async (keys: string) => { for (const k of keys.split(' ')) Ed.feedKey(k, true); await Ed.whenIdle(); };
  const user = Ed.getBufferCreate('*Scheme REPL*'); user.text = 'not a transcript';
  const b = L.call('scheme-repl'); assert.equal(Ed.E.current, b); assert.notEqual(b, user);
  assert.equal(b.text, 'scheme> ');
  const type = (text: string) => Ed.insertText(b, text);
  type('(begin'); await key('RET'); assert.equal(b.text, 'scheme> (begin\n');
  type('(display "open") (values 1 2))'); await key('RET');
  assert.match(b.text, /\nopen\n#<values 1 2>\nscheme> $/);
  type('(error "closed")'); await key('RET'); assert.match(b.text, /\nError: .*closed.*\nscheme> $/);
  const transcript = b.text;
  assert.throws(() => Ed.editText(b, 1, 1, ''), /read-only/);
  type('my draft'); await key('M-p'); assert.equal(b.text, transcript + '(error "closed")');
  await key('M-p'); assert.equal(b.text, transcript + '(begin\n(display "open") (values 1 2))');
  await key('<up>'); assert.ok(b.pt < b.rope.length); assert.equal(b.text.slice(transcript.length), '(begin\n(display "open") (values 1 2))');
  await key('M-n M-n'); assert.equal(b.text, transcript + 'my draft');
  const source = Ed.getBufferCreate('from\nsource.scm'); source.text = '; first line\n(+ 4 5)'; source.pt = source.text.indexOf('(+');
  Ed.setWindowBuffer(source); L.call('scheme-send-form');
  assert.equal(Ed.E.current, source); assert.equal(b.text, transcript + '; from from source.scm:2\n(+ 4 5)\n9\nscheme> my draft');
  assert.equal(user.text, 'not a transcript');

  L.call('scheme-repl'); L.call('%repl-replace-input!', ['']);
  for (const interrupt of ['C-c C-c', 'C-g']) {
    const entered = Promise.withResolvers<void>(), cleaned = Promise.withResolvers<void>();
    L.D('repl-test-enter', '', '', () => { entered.resolve(); return false; });
    L.D('repl-test-clean', '', '', () => { cleaned.resolve(); return false; });
    type('(dynamic-wind (lambda () #f) (lambda () (repl-test-enter) (let loop () (loop))) repl-test-clean)');
    Ed.feedKey('RET', true); await entered.promise;
    assert.throws(() => type('x'), /evaluating/);
    await key(interrupt); await cleaned.promise;
    assert.match(b.text, /\nInterrupted\nscheme> $/);
    type('(+ 1 2)'); await key('RET'); assert.match(b.text, /\n3\nscheme> $/);
  }
});

for (const mode of ['direct', 'gen'] as const) test(`REPL completion and source spans (${mode})`, async () => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const key = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };
  L.evalText('(define (unique-for-repl-completion) "Completion entry." 42)');
  const b = L.call('scheme-repl'); Ed.insertText(b, 'unique-for-repl');
  await key('TAB'); assert.equal(Ed.E.mini?.prompt, 'Complete Scheme name: ');
  assert.ok(Ed.miniCandidates().includes('unique-for-repl-completion'));
  await key('RET'); assert.equal(b.text, 'scheme> unique-for-repl-completion');
  await key('TAB'); await key('C-g'); assert.equal(b.text, 'scheme> unique-for-repl-completion');

  const src = Ed.getBufferCreate('repl-source-commands.scm'); Ed.setWindowBuffer(src);
  src.text = '(+ 3 4)\n(* 5 6)'; src.pt = 7;
  L.call('eval-last-sexp', [true]); assert.equal(src.text, '(+ 3 4)7\n(* 5 6)');
  L.call('eval-region', [src.rope.length + 1, 10]); assert.equal(Ed.E.echo, '30');
  L.call('eval-buffer'); assert.equal(Ed.E.echo, '30 — Evaluated repl-source-commands.scm');
});
