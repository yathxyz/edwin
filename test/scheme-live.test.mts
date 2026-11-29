import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadScheme } from './scheme-load.mts';
import type { Scheme, SchemeMode, SchemeValue, SourceLoc, StackFrame } from './scheme-load.mts';

type StepMode = 'into' | 'over' | 'out' | 'continue';
interface Stop {
  reason: 'step' | 'breakpoint' | 'break';
  loc: SourceLoc | null;
  proc: SchemeValue;
  depth: number;
  locals: Map<string, SchemeValue>;
  environment: SchemeValue;
  frames: StackFrame[];
  step(mode: StepMode): void;
}
interface Stepper { mode: StepMode; stop: Stop | null }
interface Thread { stepper?: Stepper; canSuspend: boolean; liveEvaluation?: boolean; sliceEnd: number; interrupted?: boolean }
interface LiveScheme extends Omit<Scheme, 'readAll'> {
  readAll(text: string, origin?: string | { file?: string; line?: number; col?: number }): SchemeValue[];
  evalFormG(form: SchemeValue): Generator<unknown, SchemeValue, unknown>;
  evalIn(form: SchemeValue, env: SchemeValue): SchemeValue;
  createStepper(mode?: StepMode): Stepper;
  needsStepper(text?: string): boolean;
  StepPause: new (...args: never[]) => Stop;
  Interrupt: new () => Error;
  ThreadState: new (name?: string) => Thread;
  switchTo(thread: Thread): Thread;
  PREEMPT: object;
  writePreview(value: SchemeValue, limit?: number): string;
  readInput(text: string): { complete: boolean; empty?: boolean; error?: unknown };
}
const setup = (mode: SchemeMode = 'gen') => loadScheme(mode) as LiveScheme;

function session(S: LiveScheme, text: string, mode: StepMode | 'auto' = 'continue') {
  const ts = new S.ThreadState('live test');
  ts.canSuspend = true; ts.liveEvaluation = true;
  if (mode !== 'auto' || S.needsStepper(text)) ts.stepper = S.createStepper(mode === 'auto' ? 'continue' : mode);
  const [form] = S.readAll(text, { file: 'interaction.scm', line: 60, col: 4 });
  const run = S.evalFormG(form);
  function onThread<T>(fn: () => T) { const old = S.switchTo(ts); try { return fn(); } finally { S.switchTo(old); } }
  const next = () => onThread(() => run.next());
  return {
    ts, next, onThread,
    stop: () => { const r = next(); assert.equal(r.done, false); assert.ok(r.value instanceof S.StepPause); return r.value; },
    end: (value: SchemeValue) => assert.deepEqual(next(), { done: true, value }),
    cancel: () => onThread(() => run.throw(new S.Interrupt())),
  };
}

const source = `(define (leaf n)
  (+ n 1))
(define (caller n)
  (let ((base n))
    (set! base (leaf base))
    (+ base 10)))`;

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: step into, over and out of an installed source procedure`, () => {
    const S = setup(mode);
    S.evalString(source, 'installed.scm');
    for (const step of ['over', 'into'] as const) {
      const live = session(S, '(caller 2)', 'into');
      const start = live.stop();
      assert.deepEqual(start.loc, { file: 'interaction.scm', line: 60, col: 4 });
      const entry = live.stop();
      assert.equal(entry.proc, S.gref('caller'));
      assert.deepEqual(entry.loc, { file: 'installed.scm', line: 3, col: 0 });
      assert.deepEqual([...entry.locals], [['n', 2]]);
      assert.equal(live.stop().loc?.line, 4);
      const assignment = live.stop();
      assert.equal(assignment.loc?.line, 5);
      assert.equal(assignment.locals.get('base'), 2);
      assignment.step(step);
      if (step === 'into') {
        assert.deepEqual(live.stop().loc, { file: 'installed.scm', line: 5, col: 15 });
        const callee = live.stop();
        assert.equal(callee.proc, S.gref('leaf'));
        assert.equal(callee.loc?.line, 1);
        assert.equal(callee.depth, 2);
        assert.deepEqual(callee.frames.map(f => f.proc), [S.gref('leaf'), S.gref('caller')]);
        callee.step('out');
      }
      const result = live.stop();
      assert.equal(result.loc?.line, 6);
      assert.equal(result.locals.get('base'), 3);
      result.step('continue');
      live.end(13);
    }
  });
}

test('ordinary live evaluation honors procedure and lexical breakpoints', () => {
  const S = setup('direct');
  S.evalString(`(define (make-counter captured)
  (lambda (n)
    (let ((local (+ captured n)))
      (break)
      local)))
(define count-it (make-counter 4))
(breakpoint count-it)`, 'counter.scm');
  const live = session(S, '(count-it 5)');
  const entry = live.stop();
  assert.equal(entry.reason, 'breakpoint');
  assert.deepEqual([...entry.locals], [['n', 5], ['captured', 4]]);
  entry.step('continue');
  const marker = live.stop();
  assert.equal(marker.reason, 'break');
  assert.equal(marker.loc?.line, 4);
  assert.deepEqual([...marker.locals], [['local', 9], ['n', 5], ['captured', 4]]);
  assert.equal(S.evalIn(S.read('(+ local n captured)'), marker.environment), 18);
  live.end(9);
  S.evalString('(clear-breakpoint count-it)');
  const again = session(S, '(count-it 5)');
  assert.equal(again.stop().reason, 'break');
  again.end(9);
});

test('ordinary evaluations arm source stepping only for actual or configured sites', () => {
  const S = setup();
  assert.equal(S.needsStepper('(+ 1 2) ; (break)'), false);
  assert.equal(S.needsStepper('"(trace)"'), false);
  assert.equal(S.needsStepper("'(break)"), false);
  assert.equal(S.needsStepper('(+ 1 2) ( #| comment |# |break| )'), true);
  const fast = session(S, '(+ 1 2)', 'auto');
  fast.end(3);
  assert.equal(fast.ts.stepper, undefined);
  S.evalString('(define-syntax stop-here (syntax-rules () ((_ ) (break))))');
  assert.equal(S.needsStepper('(stop-here)'), false);
  const expanded = session(S, '(begin (stop-here) 7)', 'auto');
  assert.equal(expanded.stop().reason, 'break');
  expanded.end(7);
  S.evalString('(define (armed) (break) 9)');
  assert.equal(S.needsStepper('(armed)'), true);
  const compiled = session(S, '(armed)', 'auto');
  assert.equal(compiled.stop().reason, 'break');
  compiled.end(9);
});

test('dispatch sees a rebound global even at a call site originally compiled for a primitive', () => {
  const S = setup();
  S.def('rebound', ([x]) => x);
  const box = S.gbox('rebound');
  S.evalString('(define (old x) (let ((v (rebound x))) (+ v 1)))', 'installed.scm');
  assert.equal(S.evalString('(old 2)'), 3);
  S.evalString('(define (rebound x) (break) (+ x 10))', 'replacement.scm');
  assert.equal(S.gbox('rebound'), box);
  const live = session(S, '(old 2)');
  assert.equal(live.stop().loc?.file, 'replacement.scm');
  live.end(13);
});

test('lazy instrumentation reuses the original macro expansion and quoted identity', () => {
  const S = setup('direct');
  S.evalString(`(define expanded 0)
(define-macro (keep form) (set! expanded (+ expanded 1)) form)
(define (compiled) (keep '(1 2)))`, 'installed.scm');
  const original = S.evalString('(compiled)');
  S.evalString('(define-macro (keep form) 99)');
  assert.equal(session(S, '(compiled)').next().value, original);
  assert.equal(S.evalString('expanded'), 1);
});

test('trace logs bounded arguments, returns and nesting, then untrace removes it', () => {
  const S = setup();
  const lines: string[] = [];
  const port = S.makeOutputPort(line => lines.push(line));
  S.evalString(`${source}\n(trace caller leaf)`);
  S.withOutputTo(port, () => S.evalString('(caller 2)'));
  assert.deepEqual(lines, ['1 → caller #(2)\n', '  2 → leaf #(2)\n', '  2 ← leaf 3\n', '1 ← caller 13\n']);
  S.evalString('(untrace caller leaf)');
  S.withOutputTo(port, () => S.evalString('(caller 2)'));
  assert.equal(lines.length, 4);
});

test('interrupting a preempted old direct procedure unwinds guard and dynamic bindings', () => {
  const S = setup('direct');
  S.evalString(`(define (spin) (let loop () (loop)))
(define scratch (make-parameter 0))
(define cleaned 0)
(define caught #f)`);
  const live = session(S, `(guard (c (else (set! caught #t)))
  (parameterize ((scratch 7))
    (dynamic-wind (lambda () #f) (lambda () (spin))
      (lambda () (set! cleaned (scratch))))))`);
  live.ts.sliceEnd = 0;
  assert.deepEqual(live.next(), { done: false, value: S.PREEMPT });
  live.ts.interrupted = true;
  assert.throws(live.next, S.Interrupt);
  assert.equal(live.onThread(() => S.stackDepth()), 0);
  assert.equal(S.evalString('(scratch)'), 0);
  assert.equal(S.evalString('cleaned'), 7);
  assert.equal(S.evalString('caught'), false);
});

test('a host throw aborts a paused break without invoking Scheme handlers', () => {
  const S = setup();
  S.evalString('(define caught #f)');
  const live = session(S, '(guard (c (else (set! caught #t))) (break))');
  assert.equal(live.stop().reason, 'break');
  assert.throws(live.cancel, S.Interrupt);
  assert.equal(S.evalString('caught'), false);
});

test('reader status distinguishes empty, incomplete, invalid, and completed text', () => {
  const S = setup();
  assert.deepEqual(S.readInput('; empty\n #;#(1 2) #|#| nested |# done |#'), { complete: true, empty: true });
  for (const text of ['(list 1', '[a . b', '"hello', '"\\x12', "'", '#;', '#| #| |#', '|name', '#\\']) {
    assert.deepEqual(S.readInput(text), { complete: false }, text);
  }
  for (const text of ['[a)', '(a . b extra)', '[a] )', '#wrong', '"\\x;"']) {
    const status = S.readInput(text);
    assert.equal(status.complete, true, text);
    assert.ok(status.error instanceof S.SchemeError, text);
  }
  assert.deepEqual(S.readInput('(list "[)]" #\\) #;(ignored) 2) 3'), { complete: true });
  const forms = S.readAll(' (a)\n  (b)', { file: 'origin.scm', line: 30, col: 9 });
  assert.deepEqual(forms.map(S.sourceLocation), [{ file: 'origin.scm', line: 30, col: 10 }, { file: 'origin.scm', line: 31, col: 2 }]);
});

test('preview handles cycles, depth, and long values without executing record printers', () => {
  const S = setup();
  const pair = S.cons(1, S.NIL);
  pair.cdr = pair;
  assert.equal(S.writePreview(pair), '(1 . #<cycle>)');
  const vector: SchemeValue[] = [pair]; vector.push(vector);
  assert.match(S.writePreview(vector), /#<cycle>\) #<cycle>/);
  let deep: SchemeValue = 1;
  for (let i = 0; i < 10000; i++) deep = [deep];
  assert.match(S.writePreview(deep), /…/);
  const string = S.writePreview('abc'.repeat(10000), 40);
  assert.ok(string.length <= 40 && string.includes('…'));
  S.evalString(`(define printer-calls 0)
(define (count-printer rec port) (set! printer-calls (+ printer-calls 1)))
(define-record-type (sample :printer count-printer) (make-sample) sample?)`);
  assert.match(S.writePreview(S.evalString('(make-sample)')), /sample/);
  assert.equal(S.evalString('printer-calls'), 0);
});
