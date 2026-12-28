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
interface Thread { stepper?: Stepper; canSuspend: boolean; liveEvaluation?: boolean; sliceEnd: number; interrupted?: boolean; unwinding: boolean }
interface LiveScheme extends Omit<Scheme, 'readAll'> {
  readAll(text: string, origin?: string | { file?: string; line?: number; col?: number }): SchemeValue[];
  evalFormG(form: SchemeValue): Generator<unknown, SchemeValue, unknown>;
  evalIn(form: SchemeValue, env: SchemeValue): SchemeValue;
  createStepper(mode?: StepMode): Stepper;
  Environment: new (scope: SchemeValue, frame: SchemeValue) => SchemeValue;
  withThreadDynamics<T>(source: Thread, run: () => Generator<unknown, T, unknown>): Generator<unknown, T, unknown>;
  liveErrorMessage(error: unknown): string;
  macros: Map<string, { loc?: SourceLoc }>;
  StepPause: new (...args: never[]) => Stop;
  Interrupt: new () => Error;
  ThreadState: new (name?: string) => Thread;
  switchTo(thread: Thread): Thread;
  canSuspendHere(): boolean;
  PREEMPT: object;
  writePreview(value: SchemeValue, limit?: number): string;
  readInput(text: string): { complete: boolean; empty?: boolean; error?: unknown };
}
const setup = (mode: SchemeMode = 'gen') => loadScheme(mode) as LiveScheme;

function session(S: LiveScheme, text: string, mode?: StepMode) {
  const ts = new S.ThreadState('live test');
  ts.canSuspend = true; ts.liveEvaluation = true;
  if (mode) ts.stepper = S.createStepper(mode);
  const [form] = S.readAll(text, { file: 'interaction.scm', line: 60, col: 4 });
  const run = S.evalFormG(form);
  function onThread<T>(fn: () => T) { const old = S.switchTo(ts); try { return fn(); } finally { S.switchTo(old); } }
  const next = () => onThread(() => run.next());
  return {
    ts, next, onThread,
    stop: () => { const r = next(); assert.equal(r.done, false); assert.ok(r.value instanceof S.StepPause); return r.value; },
    end: (value: SchemeValue) => assert.deepEqual(next(), { done: true, value }),
    cancel: () => onThread(() => { ts.unwinding = true; return run.throw(new S.Interrupt()); }),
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

test('a name defined at a stop keeps its value when the let* goes on to bind', () => {
  const S = setup('direct');
  S.evalString('(define saved #f)');
  const live = session(S, "(let* ((x (begin (break) 1))) (+ x (eval 'inspection saved)))"), stop = live.stop();
  S.evalIn(S.read('(begin (define inspection 99) (set! saved (the-environment)))'), stop.environment);
  stop.step('continue');
  live.end(100);
});

for (const mode of ['direct', 'gen'] as const) {
  const at = (S: LiveScheme, stop: Stop, text: string) => S.evalIn(S.read(text), stop.environment);

  test(`${mode}: what is defined at a stop is there at the later stops and in the later environments`, () => {
    const S = setup(mode);
    S.evalString("(define (f a) (break) (let* ((x (begin (break) 1)) (y (begin (break) (environment-bound? (the-environment) 'inspection)))) (list x y)))");
    const live = session(S, '(f 5)', 'into');
    live.stop();
    const entry = live.stop();
    assert.equal(entry.proc, S.gref('f'));
    live.onThread(() => at(S, entry, '(begin (define early a) (list early))')); entry.step('continue');
    assert.deepEqual([...live.stop().locals], [['a', 5], ['early', 5]]);
    const first = live.stop();
    at(S, first, '(begin (define inspection (+ early 1)) (define-macro (twice x) (list (quote *) 2 x)))');
    const second = live.stop();
    assert.equal(at(S, second, '(twice (+ x inspection))'), 14);
    assert.equal(second.locals.get('inspection'), 6);
    const end = live.next();
    assert.equal(end.done && S.write(end.value), '(1 #t)');
  });

  test(`${mode}: a stop sees a macro as it is there, not as it is defined again after it`, () => {
    const S = setup(mode), inside = '(begin (define-macro (m) 1) (break) (define-macro (m) 2) (break) (m))';
    for (const text of [`(let* ((x ${inside})) x)`, `(let ((x 0)) (let ((y 0)) ${inside}))`, `((lambda () ${inside}))`]) {
      const live = session(S, text);
      assert.equal(at(S, live.stop(), '(m)'), 1, text);
      assert.equal(at(S, live.stop(), '(m)'), 2, text);
      live.end(2);
    }
  });

  test(`${mode}: the locals of a stop have no variable that is a macro there`, () => {
    const S = setup(mode), live = session(S, `(let ((x 1) (y 2))
      (define-syntax x (syntax-rules () ((_) 3))) (define a (x)) (break) (define x 4) (break) (list a x))`);
    assert.deepEqual([...live.stop().locals], [['y', 2], ['a', 3]]);
    assert.deepEqual([...live.stop().locals], [['x', 4], ['y', 2], ['a', 3]]);
    const end = live.next();
    assert.equal(end.done && S.write(end.value), '(3 4)');
  });

  test(`${mode}: a live replay gives the names of a body the same slots without its transformers`, () => {
    const S = setup(mode);
    for (const define of ['define-syntax', 'define-macro']) {
      S.evalString(`(define (f)
        (let* ((d (begin (${define} none (if #f (begin (define padding #f) #f) (lambda () 0))) 0)) (x 1) (y 2)
               (e (begin (define-syntax read-x (syntax-rules () ((_) x))) 0)))
          (list (none) (read-x) y)))`);
      const end = session(S, '(f)').next();
      assert.equal(end.done && S.write(end.value), '(0 1 2)');
    }
  });
}

test('unrelated live code does not arm an installed source breakpoint', () => {
  const S = setup();
  S.evalString('(define (armed) (break) 9)');
  const unrelated = session(S, '(let loop ((n 100)) (if (= n 0) 3 (loop (- n 1))))');
  unrelated.end(3);
  assert.equal(unrelated.ts.stepper, undefined);
  const compiled = session(S, '(armed)');
  assert.equal(compiled.stop().reason, 'break');
  compiled.end(9);

  S.evalString('(define-syntax stop-here (syntax-rules () ((_ ) (break))))');
  const expanded = session(S, '(begin (stop-here) 7)');
  assert.equal(expanded.stop().reason, 'break');
  expanded.end(7);
});

test('step out of a lexical breakpoint stops in a plain caller before its return', () => {
  const S = setup();
  S.evalString('(define (pause-here) (break))\n(define (return-answer)\n  (pause-here)\n  42)', 'caller.scm');
  const live = session(S, '(return-answer)');
  live.stop().step('out');
  const caller = live.stop();
  assert.equal(caller.proc, S.gref('return-answer'));
  assert.deepEqual(caller.loc, { file: 'caller.scm', line: 3, col: 2 });
  caller.step('continue');
  live.end(42);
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

test('an environment escaping a stepped closure retains its local macro bindings', () => {
  for (const mode of ['direct', 'gen'] as const) {
    const S = setup(mode);
    S.evalString(`(define (make-env n)
      (define-syntax local (syntax-rules () ((_) n)))
      (the-environment))`);
    assert.equal(S.evalString("(eval '(local) (make-env 40))"), 40);
    const live = session(S, "(eval '(local) (make-env 42))", 'into');
    assert.equal(live.stop().reason, 'step');
    for (let stop = live.stop(); ; stop = live.stop()) if (stop.proc === S.gref('make-env')) {
      stop.step('continue');
      break;
    }
    live.end(42);
  }
});

test('defined macros retain the location of the original, unstripped source form', () => {
  for (const mode of ['direct', 'gen'] as const) {
    const S = setup(mode);
    S.evalString(`; header
  (define-syntax inc (syntax-rules () ((_ x) (+ x 1))))
(define-macro (forty) 40)`, 'macros.scm');
    assert.deepEqual(S.macros.get('inc')?.loc, { file: 'macros.scm', line: 2, col: 2 });
    assert.deepEqual(S.macros.get('forty')?.loc, { file: 'macros.scm', line: 3, col: 0 });
  }
});

test('trace logs bounded arguments, returns and nesting, then untrace removes it', () => {
  const S = setup();
  const lines: string[] = [];
  const port = S.makeOutputPort(line => lines.push(line));
  S.evalString(`${source}\n(trace caller leaf)`);
  S.withOutputTo(port, () => S.evalString('(caller 2)'));
  assert.deepEqual(lines, ['1 → caller #(2)\n', '  2 → leaf #(2)\n', '  2 ↪ leaf #<procedure +>\n', '1 ↪ caller #<procedure +>\n']);
  S.evalString('(untrace caller leaf)');
  S.withOutputTo(port, () => S.evalString('(caller 2)'));
  assert.equal(lines.length, 4);
});

test('tracing a tail-recursive procedure emits transfers instead of deferred returns', () => {
  const S = setup();
  S.evalString("(define (countdown n) (if (= n 0) 'done (countdown (- n 1)))) (trace countdown)");
  let calls = 0, transfers = 0, returns = 0;
  const port = S.makeOutputPort(line => {
    assert.match(line, /^1 [→↪←] countdown /);
    if (line.startsWith('1 →')) calls++;
    else if (line.startsWith('1 ↪')) transfers++;
    else returns++;
    assert.ok(returns <= 1);
  });
  S.withOutputTo(port, () => assert.equal(S.evalString('(countdown 20000)'), S.intern('done')));
  assert.deepEqual([calls, transfers, returns], [20001, 20000, 1]);
});

test('ordinary standalone calls to startup direct closures can yield and be interrupted', () => {
  const S = setup('direct');
  S.evalString('(define (spin) (let loop () (loop)))', 'init.scm');
  const live = session(S, '(spin)');
  live.ts.sliceEnd = 0;
  assert.deepEqual(live.next(), { done: false, value: S.PREEMPT });
  assert.equal(live.ts.stepper, undefined);
  live.ts.interrupted = true;
  assert.throws(live.next, S.Interrupt);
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

test('an interrupt unwinds once through breaks and time slices in dynamic-wind cleanup', () => {
  const S = setup();
  S.evalString('(define cleaned #f)');
  const live = session(S, `(dynamic-wind (lambda () #f) (lambda () (break))
    (lambda () (break) (do ((n 0 (+ n 1))) ((= n 12000))) (set! cleaned #t)))`);
  assert.equal(live.stop().reason, 'break');
  live.ts.sliceEnd = 0;
  assert.deepEqual(live.cancel(), { done: false, value: S.PREEMPT });
  assert.equal(S.evalString('cleaned'), false);
  live.ts.sliceEnd = Infinity;
  assert.throws(live.next, S.Interrupt);
  assert.equal(S.evalString('cleaned'), true);
});

test('a stopped caller frame retains shadowed locals and a debugger child can read current parameters', () => {
  const S = setup();
  S.evalString(`(define p (make-parameter 0))
    (define (inner) (break) 0)
    (define (outer x) (let ((x 42)) (+ (inner) x)))`);
  const live = session(S, '(parameterize ((p 5)) (parameterize ((p 7)) (outer 7)))');
  const stop = live.stop(), outer = stop.frames[1];
  const environment = new S.Environment(outer.scope, outer.frame);
  assert.equal(S.evalIn(S.read('x'), environment), 42);
  assert.equal(S.evalIn(S.read('(set! x 99)'), environment), S.UNSPEC);
  const debuggerThread = new S.ThreadState('debugger');
  const old = S.switchTo(debuggerThread);
  try {
    const inspect = S.withThreadDynamics(live.ts, () => S.evalFormG(S.read('(p)')));
    assert.deepEqual(inspect.next(), { done: true, value: 7 });
    assert.equal(S.evalString('(p)'), 0);
  } finally { S.switchTo(old); }
  live.end(99);
});

test('a synchronous callback cannot block, but its host can enter a separate waiting thread', () => {
  const S = setup(), caller = new S.ThreadState('caller'), nested = new S.ThreadState('nested host entry');
  caller.canSuspend = nested.canSuspend = true;
  S.def('test-enter-other-thread', () => {
    assert.equal(S.canSuspendHere(), false);
    const saved = S.switchTo(nested);
    try { return S.canSuspendHere(); }
    finally { S.switchTo(saved); assert.equal(S.canSuspendHere(), false); }
  });
  const original = S.switchTo(caller);
  try {
    assert.equal(S.evalString('(test-enter-other-thread)'), true);
    assert.equal(S.canSuspendHere(), true, 'the synchronous callback returned');
  } finally { S.switchTo(original); }
});

for (const mode of ['direct', 'gen'] as const) test(`live condition reports use bounded captured data (${mode})`, () => {
  const S = setup(mode);
  const v = S.evalString('(vector #f)');
  v[0] = v;
  assert.equal(S.liveErrorMessage(new S.Raise(v, false)), 'Uncaught exception: #(#<cycle>)');
  S.gdef('test-cyclic-irritant', v);
  const e = S.evalString('(make-condition (quote error) "Problem:" test-cyclic-irritant)');
  let calls = 0;
  const trap = () => { ++calls; return 'spoofed'; };
  for (const key of ['message', 'kind', 'irritants', 'shadow']) Object.defineProperty(e, key, { get: trap });
  assert.equal(S.liveErrorMessage(e), 'Problem: #(#<cycle>)');
  assert.equal(S.conditionBacktrace(e), null);
  const fail = new Proxy(() => { throw e; }, { get: trap });
  assert.throws(() => S.callProc(fail, []), error => error === e);
  assert.equal(S.conditionBacktrace(e)?.[0]?.proc, fail);
  const large = S.evalString('(apply make-condition (quote error) "Many:" (make-list 400 1))');
  assert.match(S.liveErrorMessage(large), /^Many:( 1){1,100} …$/);
  assert.ok(S.liveErrorMessage(new S.SchemeError('error', 'x'.repeat(2000), [v])).length <= 512);
  assert.equal(calls, 0);
});

for (const mode of ['direct', 'gen'] as const) test(`live condition reports treat foreign failures and irritant containers as opaque (${mode})`, () => {
  const S = setup(mode);
  let calls = 0;
  const trap = () => { ++calls; throw new Error('report touched a foreign value'); };
  const traps = { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, ownKeys: trap };
  const proxy = new Proxy(new S.SchemeError('user-error', 'not public'), traps);
  const foreign = new Error('not public');
  Object.defineProperty(foreign, 'message', { get: trap });
  for (const value of [proxy, foreign, Object.create(S.SchemeError.prototype)]) {
    assert.equal(S.liveErrorMessage(value), 'Unable to report the Scheme condition');
    assert.equal(S.conditionBacktrace(value), null);
  }
  assert.equal(S.liveErrorMessage(new S.Raise(proxy, false)), 'Uncaught exception: #<object>');
  assert.equal(S.liveErrorMessage(new S.SchemeError('error', 'Problem:', new Proxy([], traps))), 'Problem:');
  assert.equal(calls, 0);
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

test('a do loop runs its test once for each step, also when its time slice ends', () => {
  const S = setup();
  const live = session(S, `(let ((tests 0))
    (do ((n 0 (+ n 1))) ((begin (set! tests (+ tests 1)) (= n 20000)) tests)))`);
  live.ts.liveEvaluation = false;
  live.ts.sliceEnd = 0;
  let r = live.next(), slices = 0;
  for (; !r.done; r = live.next()) { assert.equal(r.value, S.PREEMPT); slices++; }
  assert.ok(slices > 1);
  assert.equal(r.value, 20001);
});
