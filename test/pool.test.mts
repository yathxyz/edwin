// The worker pool on the Node host (R4.47, R15.3): `node --test test/pool.test.mts`, plain and under
// edwind's flag (`node --disallow-code-generation-from-strings --test ...`).
//
// Edwin boots headless as edwind does (host-node.cts), with threads from server/worker.mts running the
// named jobs of server/jobs.mts and the Scheme futures of pool.ts. One Edwin per process, so the cases
// run in order; the pool-off switch is checked in a child process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { startEdwin, createHost, coreSource, FILES } from './headless.mts';
import type { Edwin } from './headless.mts';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { workerCount } = require('../src/host-node.cts');
const jobs = await import('../server/jobs.mts');

const ed = await startEdwin();
type Globals = typeof globalThis & { EdPool: Edwin };
/* What a failed future rejects with: an Edwin condition. */
type Condition = { kind: string };
const P = (globalThis as Globals).EdPool;
let n = 0;
async function fresh(text: string, ext = 'txt') {
  await ed.type(`:e p${++n}.${ext}\n`);
  assert.equal(ed.text(), '');
  if (text) { ed.Ed.insertText(ed.E.current, text); ed.E.current.pt = 0; }
  return ed.E.current;
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (pred: () => unknown, ms = 5000) => { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await sleep(10); } };
const SRC = '[A-Za-z]';
/* A future is a thenable, not a Promise: assert.rejects wants the latter. */
const pr = (x: unknown) => Promise.resolve(x);

test('the thread count is min(6, CPUs - 1), at least 1 (R4.47)', () => {
  const cpus = os.availableParallelism();
  assert.equal(workerCount(), Math.min(6, Math.max(1, cpus - 1)));
  assert.equal(ed.host.workerCount, workerCount());
  assert.equal(P.size, workerCount());
  assert.equal(ed.eval('thread-pool-size'), workerCount());
});

test('only demand boots an isolate; its Scheme base is available on the first job', async () => {
  assert.equal(ed.host.workers, true);
  assert.equal(P.ok, true);
  assert.ok(P._slots.every((slot: { w: unknown } | undefined) => !slot?.w), 'boot has not started a worker');
  assert.equal(P.alive, 0);
  const first = await ed.eval(`(thread-run (lambda () (list #\\λ (+ 9007199254740992 1) (vector 'name "💡"))))`);
  assert.equal(ed.L.write(first), '(#\\λ 9007199254740993 #(name "💡"))');
  assert.equal(P.alive, 1);
  assert.equal(ed.eval('(thread-pool-ok?)'), true);
  assert.equal(ed.eval('(thread-count)'), 1);
});

test('the flags in effect: code generation from strings is off when the suite asks for it (R14.11)', () => {
  if (process.execArgv.includes('--disallow-code-generation-from-strings')) assert.throws(() => new Function('return 1'), EvalError);
  else assert.equal(new Function('return 1')(), 1);
});

test('every job of jobs.mts is registered without a define call; the core\'s own are too', () => {
  const defs = new Set(P.stats().defs);
  for (const [k, v] of Object.entries(jobs)) if (typeof v === 'function') assert.ok(defs.has(k), k);
  for (const k of ['words', 'list', 'unlist', 'rank-candidates', 'lex', 'grep']) assert.ok(defs.has(k), k);
  for (const k of jobs.LOCAL_ONLY) assert.ok(defs.has(k), k + ' (main thread only)');
});

test('typing in a big buffer does not read all of it again after every pause', async () => {
  const rebuilds = async (chars: number) => {
    const b = await fresh('some plain words\n'.repeat(chars / 17));
    P.wordsIn(b, SRC); await until(() => b._wix.ver === b.ver);
    b._wix.next = 0; // After a rest the first edit shows up at once.
    ed.Ed.insertText(b, 'one'); P.wordsIn(b, SRC); await until(() => b._wix.ver === b.ver);
    const seen = new Set([b._wix.ix]);
    for (let k = 0; k < 5; k++) {
      ed.Ed.insertText(b, 'x');
      for (let t = 0; t < 20; t++) { seen.add(P.wordsIn(b, SRC)); await sleep(20); }
    }
    return { b, n: seen.size - 1 };
  };
  assert.ok((await rebuilds(17_000)).n >= 3, 'a small buffer is indexed again after each edit');
  const { b, n } = await rebuilds(1_700_000);
  assert.equal(n, 0);
  b._wix.next = 0; // The wait is over.
  await until(() => { P.wordsIn(b, SRC); return b._wix.ver === b.ver; }, 15_000);
  assert.ok(b._wix.ix.words.includes('xxxxx'));
  ed.Ed.insertText(b, 'x'); P.wordsIn(b, SRC);
  ed.Ed.markSaved(b); ed.L.call('kill-buffer', [b]);
  assert.equal(b._wix, null, 'a killed buffer is not indexed again');
});

test('run(words): a thread and the main-thread fallback agree, and so does pool.js\'s own wordIndex', async () => {
  const text = 'hello world hello there worldly\nHello again, worldly words and more words';
  const b = await fresh(text);
  const args = { id: b.id, src: SRC, cap: 50000 };
  const p = P.run('words', args, { buffers: [b] });
  assert.equal(typeof p.then, 'function');
  assert.equal(typeof p.cancel, 'function');
  const got = await p;
  const want = P.local('words', args, [b]);
  assert.deepEqual(got, want);
  assert.deepEqual(got, P.wordIndex(text, SRC, 50000));
  assert.ok(got.off instanceof Int32Array);
  assert.equal(got.n, 9);   /* words of three or more letters, case kept: hello Hello world worldly there again words and more */
  assert.ok(p.versions instanceof Map);
  assert.equal(p.versions.get(b.id), b.ver);
});

test('run(grep) over a buffer, through map: the same hits as the main thread, typed arrays transferred', async () => {
  const text = 'alpha beta\ngamma alpha\n\nALPHA delta alpha';
  const b = await fresh(text);
  const res = await P.grep('alpha', 'gi', [b], 1000);
  assert.equal(res.length, 1);
  assert.equal(res[0].target, b);
  assert.ok(res[0].hits instanceof Int32Array);
  const local = P.local('grep', { id: b.id }, [b], { source: 'alpha', flags: 'gi', max: 1000 });
  assert.deepEqual(res[0].hits, local.hits);
  assert.equal(res[0].hits.length / 5, 4);
  assert.deepEqual([...res[0].hits].filter((x, i) => i % 5 === 1), [1, 2, 4, 4]);
  assert.equal(res[0].truncated, false);
});

test('candidate ranking reuses a worker list and agrees with local scores', async () => {
  const list = { labels: ['apple pie', 'banana split', 'apple tart', 'cherry', 'pineapple'] };
  for (const [query, expected] of [['apl tar', [2]], ['apple', [0, 2, 4]]] as const) {
    const opts = { query, highlight: true };
    const got = await P.rankAsync(list, opts);
    assert.deepEqual(got, EdFuzzy.rankWithMarks(list, opts));
    assert.deepEqual([...got.indices], expected);
    assert.ok(got.offsets && got.spans?.length, 'the worker returns display spans along with the rank');
  }
  P.unlist(list);
});

test('(thread-run (lambda () (+ 1 2))) is a future whose value is 3', async () => {
  const f = ed.eval('(define f1 (thread-run (lambda () (+ 1 2)))) f1');
  assert.equal(ed.eval('(future? f1)'), true);
  assert.equal(await f, 3);
  assert.equal(ed.eval('(future-value f1)'), 3);
  assert.equal(ed.eval('(future-done? f1)'), true);
  assert.equal(ed.eval('(future-status f1)').name, 'done');
  assert.equal(ed.eval('(future-error f1)'), false);
});

test('a thread is given what a let* bound before and after a lambda in it', async () => {
  assert.equal(await ed.eval('(let* ((a 1) (f (lambda () a)) (b 2)) (thread-run (lambda () (+ a b))))'), 3);
});

test('equal hash tables retain their key comparison in both directions across a worker', async () => {
  await ed.eval(`(define table-future
    (let ((h (make-equal-hash-table)))
      (hash-table-set! h (list (vector 1)) 7)
      (thread-run (lambda (h)
                    (hash-table-update! h (list (vector 1)) (lambda (n) (+ 1 n))) h) h)))
    table-future`);
  assert.equal(ed.eval('(hash-table-ref (future-value table-future) (list (vector 1)))'), 8);
});

test('closure conversion ships free variables; (future ...) and thread-eval work; handlers run', async () => {
  assert.equal(await ed.eval('(let ((k 10)) (thread-run (lambda (x) (+ x k)) 5))'), 15);
  assert.equal(await ed.eval('(future (string-append "a" "b"))'), 'ab');
  assert.equal(ed.L.write(await ed.eval("(thread-eval '(map (lambda (x) (* 2 x)) (list 1 2 3)))")), '(2 4 6)');
  const f = ed.eval('(define got #f) (define f2 (thread-run (lambda () 5))) (future-then f2 (lambda (v) (set! got (* v 2)))) f2');
  assert.equal(await f, 5);
  assert.equal(ed.eval('got'), 10);
});

test('a self-recursive global procedure ships by value as by name; a closure over local state still ships its copy', async () => {
  ed.eval('(define (pfib n) (if (< n 2) n (+ (pfib (- n 1)) (pfib (- n 2)))))');
  assert.equal(await ed.eval('(thread-run pfib 15)'), 610);
  assert.equal(await ed.eval("(thread-run 'pfib 15)"), 610);
  assert.equal(ed.L.write(await ed.eval("(parallel-map pfib '(10 11 12) 1)")), '(55 89 144)');
  assert.equal(await ed.eval('(let ((f pfib)) (thread-run (lambda () (f 12))))'), 144);
  /* A global bound to a closure over a let: global converts that definition itself (no (define g g)). */
  ed.eval('(define pcount (let ((n 41)) (lambda () (set! n (+ n 1)) n)))');
  assert.equal(await ed.eval('(thread-run pcount)'), 42);
  assert.equal(await ed.eval('(thread-run (lambda () (pcount)))'), 42);
  assert.equal(ed.eval('(pcount)'), 42, 'the thread changed its copy of n, not the main thread\'s');
  /* A closure capturing such a global goes again with every job, bound to that job's fresh copy (Codex, PR #5). */
  ed.eval('(define pwrapped (let ((f pcount)) (lambda () (f))))');
  const k = await ed.eval('(thread-run (lambda () (thread-id)))');
  for (let i = 0; i < 3; i++) assert.equal(await ed.eval(`(thread-run pwrapped :worker ${k})`), 43, 'each job sees n as the main thread has it');
});

test('future-wait on the main thread: the value of a settled future, cannot-block while it runs', async () => {
  const f = ed.eval('(define fw (thread-run (lambda () (* 6 7)))) fw');
  await f;
  assert.equal(ed.eval('(future-wait fw)'), 42);
  assert.throws(() => ed.eval('(future-wait (thread-run (lambda () (car 1))))'), (e: Condition) => e.kind === 'cannot-block');
  const g = ed.eval('(define fbad (thread-run (lambda () (car 1)))) fbad');
  await pr(g).catch(() => {});
  assert.throws(() => ed.eval('(future-wait fbad)'), (e: Condition) => e.kind !== 'cannot-block');
});

test('(thread-id) is the pool index in a thread and #f on the main thread', async () => {
  assert.equal(ed.eval('(thread-id)'), false);
  const k = await ed.eval('(thread-run (lambda () (thread-id)))');
  assert.ok(Number.isInteger(k) && k >= 0 && k < P.size);
});

test('parallel-map over a list, in order, and parallel-filter', async () => {
  assert.equal(ed.L.write(await ed.eval("(parallel-map (lambda (x) (* x x)) '(1 2 3 4 5 6 7 8 9 10) 2)")), '(1 4 9 16 25 36 49 64 81 100)');
  assert.equal(ed.L.write(await ed.eval("(parallel-filter odd? '(1 2 3 4 5 6 7))")), '(1 3 5 7)');
  assert.equal(await ed.eval("(parallel-reduce + '(1 2 3 4 5 6 7 8 9 10) 0 3)"), 55);
});

test('a buffer crosses as a mirror: the thread reads its text, and reports the version it saw', async () => {
  const b = await fresh('one\ntwo\nthree');
  assert.equal(await ed.eval('(thread-run (lambda (b) (buffer-string b)) (current-buffer))'), 'one\ntwo\nthree');
  assert.equal(await ed.eval('(thread-run (lambda () (buffer-line-count)) :buffers (list (current-buffer)))'), 3);
  const f = ed.eval('(define f3 (thread-run (lambda (b) (buffer-substring 5 8 b)) (current-buffer))) f3');
  assert.equal(await f, 'two');
  assert.equal(ed.L.write(ed.eval('(map cdr (future-versions f3))')), '(' + b.ver + ')');
  assert.equal(ed.L.write(await ed.eval('(thread-run (lambda () (list (in-thread?) (integer? (thread-id)))))')), '(#t #t)');
});

test('a shared buffer (edwind\'s string id) reports its version under that id', async () => {
  const b = await fresh('shared text');
  b.id = 'notes/shared-' + n + '.md';   /* as sync.ts names a shared buffer */
  const f = ed.eval('(define f3s (thread-run (lambda (b) (buffer-string b)) (current-buffer))) f3s');
  assert.equal(await f, 'shared text');
  assert.equal(f.versions.get(b.id), b.ver);
  assert.equal(ed.eval('(eq? (car (car (future-versions f3s))) (current-buffer))'), true);
});

test('workers read the captured UTF-16 revision, while proposals require the live revision', async () => {
  const text = '🦉\ud800tail\n' + 'text\n'.repeat(14000);
  const b = await fresh(text);
  ed.eval('(define old-text (buffer-snapshot))');
  const old = ed.eval('(thread-run (lambda (s) (list (snapshot-length s) (snapshot-char-code s 3) (snapshot-string s))) old-text)');
  ed.Ed.insertText(b, '!');
  const [length, unit, value] = ed.L.S.arr(await old);
  assert.equal(length, text.length);
  assert.equal(unit, 0xd800);
  assert.equal(value, text);
  assert.equal(ed.eval('(apply-buffer-edit-proposal! old-text 1 2 "wrong")'), false);
  assert.equal(b.text, '!' + text);
  const other = await fresh('other');
  const name = ed.L.write(b.name);
  assert.equal(ed.eval(`(apply-buffer-edit-proposal! (buffer-snapshot (get-buffer ${name})) 1 2 "?")`), true);
  assert.equal(b.text, '?' + text);
  assert.equal(other.text, 'other');
  ed.Ed.undoStep(b);
  assert.equal(b.text, '!' + text);
});

test('an encoded snapshot cannot mutate the captured text without an edit', async () => {
  const b = await fresh('a'.repeat(65536));
  const snapshot = ed.eval('(define wire-snapshot (buffer-snapshot)) wire-snapshot');
  const revision = b.ver;
  const encoded = P._codec.encode(snapshot);
  if (ArrayBuffer.isView(encoded.data)) (encoded.data as Uint16Array)[0] = 90;
  encoded.data = 'X';
  assert.equal(await ed.eval('(future (snapshot-char-code wire-snapshot 1))'), 97);
  assert.equal(b.ver, revision);
});

test('closing a channel notifies all receivers even when an inline listener throws', () => {
  ed.eval('(define close-ch (make-channel))');
  const first = ed.eval('(channel-receive close-ch)');
  const second = ed.eval('(channel-receive close-ch)');
  first.then(() => { throw new Error('broken listener'); }, assert.fail);
  let notified = false;
  first.then(() => { notified = true; }, assert.fail);
  ed.eval('(channel-close! close-ch)');
  assert.equal(notified, true);
  assert.equal(second.settled, true);
  assert.equal(second.value, ed.L.S.EOF);
});

test('pending receives are bounded and cancellation frees capacity', () => {
  ed.eval('(define waiting-ch (make-channel 1)) (define waits (map (lambda (n) (channel-receive waiting-ch)) (iota 64)))');
  assert.throws(() => ed.eval('(channel-receive waiting-ch)'), (e: Condition) => e.kind === 'channel-full');
  assert.equal(ed.eval('(future-cancel (car waits))'), true);
  const last = ed.eval('(channel-receive waiting-ch)');
  ed.eval('(channel-close! waiting-ch)');
  assert.equal(last.value, ed.L.S.EOF);
});

test('redisplay lex labels its result with the revision read after queuing', async () => {
  const saved = P.size;
  P.size = 1;
  const b = await fresh('(define (f) #t)\n');
  const occupying = ed.eval('(thread-run (lambda () (let spin () (spin))) :worker 0)');
  const cancelled = assert.rejects(pr(occupying), (e: Condition) => e.kind === 'thread-cancelled');
  try {
    await until(() => P.stats().busy.includes(0));
    assert.equal(P.lexAsync(b), true);
    ed.Ed.insertText(b, '; comment\n');
    occupying.job.promise.cancel({ hard: true });
    await cancelled;
    await until(() => !b._lexBusy);
    assert.equal(b._lv, b.ver);
    assert.deepEqual(b._lc, ed.Ed.markDocstrings(b.text, ed.Ed.lex(b.text)));
  } finally {
    occupying.job.promise.cancel({ hard: true });
    P.size = saved;
  }
});

test('define-threaded and thread-broadcast define in every thread; output lands in *Messages*', async () => {
  ed.eval('(define-threaded (sq x) (* x x))');
  assert.equal(await ed.eval('(thread-run (lambda () (sq 7)))'), 49);
  await ed.eval("(thread-broadcast '(define bc 11))");
  assert.equal(await ed.eval('(thread-run (lambda () (+ bc 1)))'), 12);
  await ed.eval('(thread-run (lambda () (display "from-a-thread") 1))');
  assert.match(ed.Ed.getBuffer('*Messages*').text, /\[thread \d+\] from-a-thread/);
});
test('worker threads start once and touch/join re-signal the worker failure', async () => {
  ed.eval('(define wt (make-worker-thread (lambda () (error "worker boom" 17))))');
  assert.throws(() => ed.eval('(worker-thread-join! wt)'), (e: Condition) => e.kind === 'control-error');
  ed.eval('(worker-thread-start! wt)');
  assert.throws(() => ed.eval('(worker-thread-start! wt)'), (e: Condition) => e.kind === 'control-error');
  await assert.rejects(pr(ed.eval('(worker-thread-future wt)')), /worker boom/);
  assert.equal(ed.eval('(guard (e (#t (error-kind e))) (worker-thread-join! wt))').name, 'error');
  assert.equal(ed.eval('(guard (e (#t (error-kind e))) (touch (worker-thread-future wt)))').name, 'error');
  assert.equal(ed.eval('(worker-thread-cancel! wt)'), false);
  assert.equal(ed.L.write(await ed.eval("(pmap (lambda (x) (+ x 1)) '(3 1 2) 1)")), '(4 2 3)');
});

test('channels copy data, order queued messages, and remove a cancelled receive', async () => {
  const work = ed.eval(`
    (define ch (make-channel 2))
    (define abandoned (channel-receive ch))
    (future-cancel abandoned)
    (define first-msg (channel-receive ch))
    (thread-run (lambda (out)
      (let ((value (vector 'first)))
        (channel-send! out value)
        (vector-set! value 0 'second)
        (channel-send! out value))) ch)`);
  await assert.rejects(pr(ed.eval('abandoned')), (e: Condition) => e.kind === 'thread-cancelled');
  assert.equal(ed.L.write(await ed.eval('first-msg')), '#(first)');
  await work;
  ed.eval('(channel-close! ch)');
  assert.equal(ed.L.write(await ed.eval('(channel-receive ch)')), '#(second)');
  assert.equal(ed.eval('(eof-object? (touch (channel-receive ch)))'), true);
  assert.throws(() => ed.eval('(channel-send! ch 1)'), (e: Condition) => e.kind === 'channel-closed');
});

test('channel overflow wins over an already-posted worker completion', async () => {
  const work = ed.eval(`
    (define small-ch (make-channel 1))
    (thread-run (lambda (out) (channel-send! out 1) (channel-send! out 2) 3) small-ch)`);
  await assert.rejects(pr(work), (e: Condition) => e.kind === 'channel-full');
  assert.equal(ed.eval('(touch (channel-receive small-ch))'), 1);
  assert.equal(await ed.eval('(future 42)'), 42);
});

test('cancellation after the worker has executed Scheme cannot deliver a result', async () => {
  const work = ed.eval(`
    (define started-ch (make-channel))
    (define observed (channel-receive started-ch))
    (define wt-run (make-worker-thread (lambda ()
      (channel-send! started-ch 'started)
      (let loop () (loop)))))
    (worker-thread-start! wt-run)
    (worker-thread-future wt-run)`);
  assert.equal((await ed.eval('observed')).name, 'started');
  assert.equal(ed.eval('(worker-thread-cancel! wt-run)'), true);
  await assert.rejects(pr(work), (e: Condition) => e.kind === 'thread-cancelled');
  assert.equal(ed.eval('(worker-thread-cancel! wt-run)'), false);
  assert.equal(await ed.eval('(future 17)'), 17);
});

test('an error on a thread comes back as the condition, with its kind', async () => {
  const f = ed.eval('(define f4 (thread-run (lambda () (car 1)))) f4');
  await assert.rejects(pr(f), (e: Condition) => e.kind === 'wrong-type-argument');
  assert.equal(ed.eval('(future-failed? f4)'), true);
  assert.equal(ed.eval('(error-kind (future-error f4))').name, 'wrong-type-argument');
  assert.equal(await ed.eval('(guard (e (#t (error-kind e))) (future-value f4))'), ed.L.intern('wrong-type-argument'));
  assert.equal(await ed.eval('(guard (e (#t (error-kind e))) (future-value f4))'), ed.L.intern('wrong-type-argument'), 'each read signals the failure afresh');
});

test('define: an exported name is accepted, a LOCAL_ONLY name runs on the main thread, any other raises (R15.3)', async () => {
  P.define('words', (a: Edwin, ctx: Edwin) => P.wordIndex(ctx.buffer(a.id), a.src, a.cap));
  assert.throws(() => P.define('not-a-job', (a: unknown) => a), /not shipped to a thread.*jobs\.mts/);
  assert.throws(() => P.define('not-a-job', (a: unknown) => a, []), /export the job as "not-a-job"/);
  assert.ok(!P.stats().defs.includes('not-a-job'));
  P.define('gptel-grep', (it: { x: number }) => ({ out: 'main thread ' + it.x }));
  assert.deepEqual(await P.run('gptel-grep', { x: 1 }), { out: 'main thread 1' });
  assert.deepEqual(await P.map('gptel-grep', [{ x: 2 }, { x: 3 }]), [{ out: 'main thread 2' }, { out: 'main thread 3' }]);
  await assert.rejects(P.run('no-such-job', {}), /no such job/);
});

test('a killed thread fails its job; the next request can start a replacement', async () => {
  await P.ready;
  const s = P._slots.find((s: Edwin) => s && s.ready && !s.busy);
  assert.ok(s, 'a ready slot');
  const k = s.k, crashes = P.stats().crashes;
  const f = ed.eval(`(thread-run (lambda () (let loop ((i 0)) (if (< i 1e12) (loop (+ i 1)) i))) :worker ${k} :timeout 30)`);
  await until(() => P.stats().busy.includes(k));
  s.w.thread.terminate();   /* the thread under the slot, as a crash of the thread would */
  await assert.rejects(pr(f), (e: Condition) => e.kind === 'thread-died');
  assert.equal(P._slots[k].w, null);
  assert.equal(P.stats().crashes, crashes + 1);
  assert.equal(P._slots[k].dead, false);
  assert.equal(await ed.eval(`(thread-run (lambda () (* 6 7)) :worker ${k})`), 42);
});

test('a job cancelled while it runs restarts its thread; the pool stays whole', async () => {
  const f = ed.eval('(define f5 (thread-run (lambda () (let loop ((i 0)) (if (< i 1e12) (loop (+ i 1)) i))) :timeout 30)) f5');
  await until(() => P.stats().busy.length > 0);
  assert.equal(ed.eval('(future-cancel f5)'), true);
  await assert.rejects(pr(f), (e: Condition) => e.kind === 'thread-cancelled');
  assert.equal(ed.eval('(future-cancelled? f5)'), true);
  assert.equal(await ed.eval('(thread-run (lambda () 1))'), 1);
});

test('deep recursion on a thread raises and leaves the thread alive (R4.34 on a thread)', async () => {
  const alive = P.alive;
  await assert.rejects(pr(ed.eval('(thread-run (lambda () (let loop ((i 0)) (if (< i 1000000) (+ 1 (loop (+ i 1))) 0))))')), (e: Condition) => /recursion-depth|error/.test(e.kind));
  assert.equal(await ed.eval('(thread-run (lambda () (let loop ((i 0)) (if (< i 3000) (+ 1 (loop (+ i 1))) 0))))'), 3000);
  assert.ok(P.alive >= Math.min(alive, 1));
  assert.ok(P._slots.every((s: Edwin) => !s || !s.dead));
});

test('a timeout stops a Scheme job', async () => {
  await assert.rejects(pr(ed.eval('(thread-run (lambda () (let loop () (loop))) :timeout 0.5)')), (e: Condition) => e.kind === 'thread-timeout');
  assert.equal(await ed.eval('(thread-run (lambda () 2))'), 2);
});

test('with host.workers false the pool is off: every path runs on the main thread', () => {
  const headless = fileURLToPath(new URL('./headless.mts', import.meta.url));
  const src = `
    import { startEdwin } from ${JSON.stringify(headless)};
    const ed = await startEdwin({ workers: false });
    const P = globalThis.EdPool;
    const out = { workers: ed.host.workers, ok: P.ok, scheme: P.scheme, three: await ed.eval('(thread-run (lambda () (+ 1 2)))'),
      pm: ed.L.write(await ed.eval("(parallel-map (lambda (x) (* x x)) '(1 2 3))")), poolOk: ed.eval('(thread-pool-ok?)'), count: ed.eval('(thread-count)') };
    try { await P.run('words', { id: 0, src: '[a-z]', cap: 10 }); out.run = 'resolved'; } catch (e) { out.run = e.kind; }
    await ed.type(':e off.txt\\n'); ed.Ed.insertText(ed.E.current, 'aaa bbb aaa');
    out.local = (await P.run('words', { id: ed.E.current.id, src: '[a-z]', cap: 10 }, { buffers: [ed.E.current], fallback: 'local' })).n;
    /* What fails on the main thread fails with the condition a thread would send back. */
    try { await ed.eval("(define fr (thread-run (lambda () (raise 'boom)))) fr"); } catch (e) { out.rejected = e.kind; }
    out.raised = ed.L.write(ed.eval('(let ((e (future-error fr))) (list (condition? e) (error-kind e) (condition/report-string e)))'));
    try { await P.run('words', { id: 12345, src: '[a-z]', cap: 10 }, { fallback: 'local' }); } catch (e) { out.localErr = e.kind; }
    try { P.define('not-a-job', a => a); out.define = 'accepted'; } catch (e) { out.define = 'raised'; }
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, [...process.execArgv.filter(a => !a.startsWith('--test')), '--input-type=module', '-e', src], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop()!);
  assert.deepEqual(out, { workers: false, ok: false, scheme: false, three: 3, pm: '(1 4 9)', poolOk: false, count: 0, run: 'no-worker', local: 2, define: 'raised',
    rejected: 'raise', raised: '(#t raise "Uncaught exception: boom")', localErr: 'job-error' });
});

test('createHost: the worker switch, the job table and the thread factory are the host\'s (R4.1)', () => {
  const h = createHost({ workers: false });
  assert.equal(h.workers, false);
  assert.equal(typeof h.makeWorker, 'function');
  assert.ok(h.jobs!.fns.has('words'));
  assert.ok(h.jobs!.localOnly.has('gptel-grep'));
  assert.equal(h.workerCount, workerCount());
});

test('idle retirement keeps Scheme state on the slot, but releases a cache-only worker', { timeout: 5000 }, async t => {
  const size = P.size, stateful = size, cacheOnly = size + 1;
  P.setSize(size + 2);
  t.after(() => P.setSize(size));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await ed.eval(`(thread-eval '(define idle-private-value 42) :worker ${stateful})`);
  const grep = { args: { source: 'test', flags: 'g', max: 10 }, worker: cacheOnly };
  assert.equal((await P.map('grep', [{ text: 'test' }], grep))[0].hits[0], 0);
  t.mock.timers.tick(30000);
  assert.ok(!P._slots[cacheOnly].ready, 'an idle cache-only worker was retired');
  assert.equal(await ed.eval(`(thread-eval '(+ idle-private-value 0) :worker ${stateful})`), 42);

  ed.eval('(define-thread-local idle-thread-id (thread-id))');
  await P.map('grep', [{ text: 'test' }], grep);
  t.mock.timers.tick(30000);
  assert.ok(P._slots[cacheOnly].ready, 'a new Scheme worker initializes the thread-local even before its first Scheme job');
  assert.equal(await ed.eval(`(thread-eval '(+ idle-thread-id 0) :worker ${cacheOnly})`), cacheOnly);
});

test('the warm worker can still run Scheme when a lower slot is JS-only', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createHost(), make = host.makeWorker;
  host.workerCount = 2;
  host.makeWorker = data => {
    const options = data as { k: number; withScheme: boolean };
    return make(options.k === 0 ? { ...options, withScheme: false } : options);
  };
  const ctx = vm.createContext({ console, performance, queueMicrotask, setTimeout, clearTimeout, EdHost: host });
  for (const file of FILES) {
    const { text, filename } = coreSource(file);
    vm.runInContext(text, ctx, { filename });
  }
  const { Ed, EdPool: pool, L } = ctx;
  t.after(() => pool._fail());
  Ed.boot({ host });
  for (const worker of [0, 1]) {
    await pool.map('grep', [{ text: 'test' }], { args: { source: 'test', flags: 'g', max: 10 }, worker });
  }
  await assert.rejects(pr(L.evalText('(thread-run (lambda () 0) :worker 0)')), (e: Condition) => e.kind === 'no-worker');
  assert.equal(pool.alive, 2);
  t.mock.timers.tick(30000);
  assert.equal(pool.alive, 1);
  assert.equal(L.evalText('(thread-pool-ok?)'), true, 'the sole warm worker still supports Scheme');
  const result = L.evalText(`
    (define out (make-channel 1))
    (define reply (channel-receive out))
    (define worker (make-worker-thread
      (lambda () (channel-send! out (thread-id)) (+ 40 2))))
    (worker-thread-start! worker)
    (futures-all (list reply (worker-thread-future worker)))`);
  assert.equal(L.write(await result), '(1 42)');
});
