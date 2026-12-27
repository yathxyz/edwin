import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadScheme, type Scheme, type SchemeValue, type StackFrame } from './scheme-load.mts';

function frameFor(trace: StackFrame[], proc: SchemeValue): SchemeValue[] {
  const entry = trace.find(f => f.proc === proc);
  assert.ok(Array.isArray(entry?.frame), `missing lexical frame for ${proc.procName}`);
  return entry.frame;
}

interface Thread { canSuspend: boolean }
interface ThreadedScheme extends Scheme {
  ThreadState: new (name: string) => Thread;
  switchTo(thread: Thread): Thread;
  evalFormG(form: SchemeValue): Generator<unknown, SchemeValue, unknown>;
  Suspend: new (condition: unknown, continuable: boolean) => { condition: unknown; continuable: boolean };
}

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: a handler's condition frame survives unwinding and a second failure`, () => {
    const S = loadScheme(mode);
    S.evalString('(define (fault x) (+ x (car x)))');
    const proc = S.gref('fault'), held: SchemeValue[][] = [];
    for (const x of [11, 22]) {
      assert.throws(() => S.withHandler(condition => {
        const frame = frameFor(S.conditionBacktrace(condition)!, proc);
        assert.equal(frame[1], x);
        held.push(frame);
        return S.DECLINE;
      }, () => S.callProc(proc, [x])), e => e instanceof S.SchemeError && e.kind === 'wrong-type-argument');
    }
    assert.deepEqual(held.map(f => f[1]), [11, 22]);
    assert.notEqual(held[0], held[1]);
  });

  test(`${mode}: each recursive activation keeps its live local after the same depths are reused`, () => {
    const S = loadScheme(mode), held: SchemeValue[][] = [];
    S.def('%inspect-recursion', () => {
      const chain = S.backtrace().filter(f => f.proc === S.gref('descend'));
      assert.deepEqual(chain.map(f => f.frame[1]), [0, 1, 2]);
      held.push(...chain.map(f => f.frame));
      chain[1].frame[2] += 5; // The suspended caller reads this after the recursive call returns.
    });
    S.evalString(`(define (descend n x)
      (if (= n 0) (begin (%inspect-recursion) x)
          (+ (descend (- n 1) (+ x 1)) x)))`);
    assert.equal(S.evalString('(descend 2 10)'), 38);
    assert.equal(S.evalString('(descend 2 30)'), 98);
    assert.deepEqual(held.map(f => f[2]), [12, 16, 10, 32, 36, 30]);
  });

  test(`${mode}: a tail transfer replaces the application, not its published locals`, () => {
    const S = loadScheme(mode), held: SchemeValue[][] = [];
    S.def('%inspect-tail', () => {
      const chain = S.backtrace().filter(f => f.proc === S.gref('left') || f.proc === S.gref('right'));
      assert.equal(chain.length, 1, 'the tail caller has been replaced');
      held.push(chain[0].frame);
    });
    S.evalString(`(define (left x) (%inspect-tail) (right (+ 10 x)))
      (define (right x) (%inspect-tail) (if (= x 11) (left 2) x))`);
    assert.equal(S.evalString('(left 1)'), 12);
    assert.deepEqual(held.map(f => f[1]), [1, 11, 2, 12]);
  });

  test(`${mode}: an escape leaves the abandoned frame available to Scheme inspection`, () => {
    const S = loadScheme(mode);
    S.evalString(`(define seen #f)
      (define (depart x k)
        (set! seen (car (stack-backtrace)))
        (k x)
        (error "escape returned"))
      (define (jump x) (call/cc (lambda (k) (+ 1 (depart x k)))))`);
    assert.equal(S.evalString('(jump 7)'), 7);
    S.evalString('(define abandoned seen)');
    assert.equal(S.evalString('(jump 19)'), 19);
    assert.equal(S.evalString("(eval 'x (stack-frame/environment abandoned))"), 7);
    assert.equal(S.evalString("(eval 'x (stack-frame/environment seen))"), 19);
  });

  test(`${mode}: dynamic-wind cleanup at the body's depth preserves the earlier frames`, () => {
    const S = loadScheme(mode), held: SchemeValue[][] = [];
    S.def('%inspect-wind', () => held.push(frameFor(S.backtrace(), S.gref('visit'))));
    S.evalString(`(define leave #f)
      (define (visit x)
        (%inspect-wind)
        (if (= x 22) (begin (leave x) (error "escape returned")) x))
      (define (around k)
        (set! leave k)
        (dynamic-wind (lambda () (visit 11)) (lambda () (visit 22)) (lambda () (visit 33))))`);
    assert.equal(S.evalString('(call/cc around)'), 22);
    assert.deepEqual(held.map(f => f[1]), [11, 22, 33]);
  });

  test(`${mode}: suspended threads resume with their own debugger-visible frames`, () => {
    const S = loadScheme(mode) as ThreadedScheme;
    // The same debugger protocol as edwind: park on a condition, supply a value when resuming.
    S.hooks.debugG = function* (condition, continuable) {
      return { value: yield new S.Suspend(condition, continuable) };
    };
    S.evalString("(define (paused x) (set! x (+ (raise-continuable 'increment) x)) x)");
    const proc = S.gref('paused');
    function onThread<T>(thread: Thread, fn: () => T) {
      const previous = S.switchTo(thread);
      try { return fn(); } finally { S.switchTo(previous); }
    }
    function pause(thread: Thread, x: number) {
      const run = S.evalFormG(S.read(`(paused ${x})`));
      const next = (value?: number) => onThread(thread, () => run.next(value));
      const r = next();
      assert.ok(!r.done && r.value instanceof S.Suspend);
      assert.equal(r.value.continuable, true);
      const frame = frameFor(S.conditionBacktrace(r.value.condition)!, proc);
      assert.equal(frame[1], x);
      return { frame, next };
    }
    const first = new S.ThreadState('first'), other = new S.ThreadState('other');
    first.canSuspend = other.canSuspend = true;
    const a = pause(first, 5), b = pause(other, 17);
    assert.notEqual(a.frame, b.frame);
    assert.equal(onThread(first, () => frameFor(S.backtrace(), proc)), a.frame);
    a.frame[1] = 50;
    assert.deepEqual(a.next(1), { done: true, value: 51 });
    const c = pause(first, 99); // Reoccupy A's original depth while B is still stopped.
    assert.equal(onThread(other, () => frameFor(S.backtrace(), proc)), b.frame);
    assert.deepEqual(b.next(2), { done: true, value: 19 });
    assert.deepEqual(c.next(3), { done: true, value: 102 });
    assert.deepEqual([a.frame[1], b.frame[1], c.frame[1]], [51, 19, 102]);
  });
}

test('a local syntax-rules macro costs a small procedure no frame of its own for each call', () => {
  const S = loadScheme('direct');
  S.evalString(`(define (plain x) (define-syntax twice (syntax-rules () ((_ e) (* 2 e)))) (twice x))
    (define (kept x) (define-syntax later (syntax-rules () ((_ e) (lambda () e)))) (later x))`);
  assert.equal(S.evalString('(+ (plain 3) ((kept 4)))'), 10);
  assert.deepEqual(['plain', 'kept'].map(name => S.gref(name).scope.frameMayEscape), [false, true]);
});
