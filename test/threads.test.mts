// The scheduler of the server image (spec §4.8: R4.38–R4.42, R4.46; §4.6: R4.27–R4.29): threads, blocking
// calls, deadlines, held buffers, ask and answer, interrupt, timers and server commands, against a real edwind.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Scheduler } from '../server/threads.mts';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { Msg, TestDir, EdwindChild, ClientOptions } from './edit-client.mts';
import type { Server } from '../server/main.mts';
import { loadSchemeIn, SCHEME_SOURCE } from './scheme-load.mts';

let dir: TestDir, child: EdwindChild;
before(async () => { dir = makeDir(); child = await startEdwind(dir); });
after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
const client = async (opts?: ClientOptions) => { const c = new EditClient(dir.cfg.socket, opts); await c.connect(); const w = await c.hello(); assert.equal(w.t, 'welcome'); return c; };
const note = (name: string, text: string) => { fs.writeFileSync(path.join(dir.dirs.notes, name), text); return name; };
const value = async (c: EditClient, form: string) => { const r = await c.form(form); assert.equal(r.error, undefined, JSON.stringify(r.error)); return r.value; };

test('R4.40 a waiter that times out or is killed leaves the queue: the next unlock or send wakes the live waiter', async () => {
  const c = await client();
  /* A timed mutex-lock! expires while a second thread still waits; the unlock must wake that one. */
  assert.equal(await value(c, '(define m (make-mutex)) (mutex-lock! m) (define t-timed (make-thread (lambda () (mutex-lock! m 0.05)) "timed")) (define t-live (make-thread (lambda () (mutex-lock! m 5) (quote got)) "live")) (thread-yield) (define r1 (thread-join t-timed)) (mutex-unlock! m) (list r1 (thread-join t-live 1))'), '(#f got)');
  /* A timed mailbox-receive! returns its default; the send then reaches the receiver still waiting. */
  assert.equal(await value(c, '(define mb (make-mailbox)) (define r-timed (make-thread (lambda () (mailbox-receive! mb 0.05 (quote none))) "rt")) (define r-live (make-thread (lambda () (mailbox-receive! mb 5)) "rl")) (thread-yield) (define a (thread-join r-timed)) (mailbox-send! mb (quote msg)) (list a (thread-join r-live 1))'), '(none msg)');
  /* A killed waiter leaves the queue too. */
  assert.equal(await value(c, '(define m2 (make-mutex)) (mutex-lock! m2) (define k (make-thread (lambda () (mutex-lock! m2)) "k")) (define l (make-thread (lambda () (mutex-lock! m2) (quote l-got)) "l")) (thread-yield) (thread-kill k) (thread-yield) (mutex-unlock! m2) (thread-join l 1)'), 'l-got');
  c.close();
});

test('R4.40 a thread that ends holding a mutex releases it and wakes the next waiter', async () => {
  const c = await client();
  assert.equal(await value(c, `
    (define m3 (make-mutex))
    (define release (make-mailbox))
    (define holder (make-thread (lambda () (mutex-lock! m3) (mailbox-receive! release) 'held) "holder"))
    (thread-yield)
    (define waiter (make-thread (lambda () (mutex-lock! m3)) "waiter"))
    (thread-yield)
    (define waiting (thread-state waiter))
    (mailbox-send! release #t)
    (list waiting (thread-join holder) (thread-join waiter) (mutex-owner m3))`), '(blocked held #t #f)');
  assert.equal(await value(c, '(+ 1 2)'), '3', 'the scheduler still runs');
  c.close();
});

test('R4.40 make-thread, mailboxes and thread-join; a background thread is preempted and killed', async () => {
  const c = await client();
  assert.equal(await value(c, '(define mb (make-mailbox)) (define t1 (make-thread (lambda () (mailbox-send! mb (quote hi)) 42) "t1")) (list (mailbox-receive! mb) (thread-join t1) (thread-alive? t1))'), '(hi 42 #f)');
  assert.equal(await value(c, `
    (define started (make-mailbox))
    (define spinner (make-thread (lambda () (mailbox-send! started #t) (let loop () (loop))) "spinner"))
    (mailbox-receive! started)
    (thread-name spinner)`), '"spinner"');
  assert.equal(await value(c, '(list (+ 1 2) (thread-alive? spinner))'), '(3 #t)', 'the command ran while the spinner was still working');
  assert.equal(await value(c, '(thread-kill spinner) (thread-yield) (list (thread-alive? spinner) (memq spinner (all-threads)))'), '(#f #f)');
  assert.equal((await c.form('(thread-join (make-thread (lambda () (error "bg boom"))))')).error.condition, 'thread-died');
  assert.equal(await value(c, '(define m (make-mutex)) (mutex-lock! m) (define t2 (make-thread (lambda () (mutex-lock! m) (quote got)))) (thread-yield) (define st (thread-state t2)) (mutex-unlock! m) (list st (thread-join t2))'), '(blocked got)');
  assert.equal(await value(c, '(with-timeout (0.05 (quote late)) (sleep-for 1) (quote done))'), 'late');
  assert.equal(await value(c, '(thread-join (make-thread (lambda () (with-mutex m (quote inside)))))'), 'inside');
  c.close();
});

test('R4.40 future-wait blocks a thread on a pool future; failure and timeout are signalled; thread-number', async () => {
  const c = await client();
  assert.equal(await value(c, "(future-wait (parallel-map (lambda (x) (* x x)) '(1 2 3 4) 1))"), '(1 4 9 16)');
  assert.equal(await value(c, '(define (wfib n) (if (< n 2) n (+ (wfib (- n 1)) (wfib (- n 2))))) (future-wait (thread-run wfib 20) 30)'), '6765');
  assert.equal(await value(c, '(define fw-t (make-thread (lambda () (future-wait (thread-run (lambda () (+ 1 2))))))) (thread-join fw-t 30)'), '3');
  const bad = await c.form('(future-wait (thread-run (lambda () (car 1))))');
  assert.ok(bad.error && bad.error.condition !== 'cannot-block', JSON.stringify(bad.error));
  const late = await c.form('(future-wait (thread-run (lambda () (let loop ((i 0)) (if (< i 1e12) (loop (+ i 1)) i))) :timeout 30) 0.05)');
  assert.equal(late.error.condition, 'timeout');
  assert.equal((await c.form('(future-wait 1)')).error.condition, 'wrong-type-argument');
  assert.equal(await value(c, '(let ((t (make-thread (lambda () 1)))) (thread-join t) (integer? (thread-number t)))'), '#t');
  assert.equal(await value(c, '(thread-id)'), '#f', '(thread-id) keeps the pool meaning in the server image');
  c.close();
});

test('an edwind command can wait for a worker channel and join its sender', async () => {
  const c = await client();
  try {
    assert.equal(await value(c, `
      (let* ((out (make-channel))
             (t (make-worker-thread (lambda () (channel-send! out 'hello) 42))))
        (worker-thread-start! t)
        (list (touch (channel-receive out) 5) (worker-thread-join! t 5)))`), '(hello 42)');
  } finally { c.close(); }
});

test('R4.39 a command that blocks does not block other clients', async () => {
  const a = await client({ kind: 'frame' }), b = await client();
  try {
    const rid = a.newRid();
    a.send({ t: 'call', rid, form: '(read-string "Release the blocked command: ")', ctx: {} });
    await a.next(m => m.t === 'ask' && m.rid === rid);
    assert.equal((await b.form("'quick")).value, 'quick');
    assert.ok(!a.queue.some(m => m.t === 'result' && m.rid === rid), 'the first command is still waiting');
    a.send({ t: 'answer', rid, value: 'released' });
    assert.equal((await a.next(m => m.t === 'result' && m.rid === rid)).value, '"released"');
  } finally { a.close(); b.close(); }
});

test('R4.41, R4.28 edits by a command thread are sequenced as one batch with the caller as writer; client edits wait for the hold', async () => {
  const id = note('held.md', 'abc\n');
  const f = await client({ kind: 'frame' }), w = await client();
  const o = await f.open(id); assert.equal(o.text, 'abc\n');
  await w.open(id);
  /* Edits on behalf of frame F keep F's cid with via server (R4.28); two inserts become one batch. */
  const r = await f.request({ t: 'call', form: '(goto-char (point-max)) (insert "X") (insert "Y") (buffer-string)', ctx: { point: 1 }, buf: id });
  assert.equal(r.value, '"abc\\nXY"');
  /* The result is sent only once the batch is in the journal (R16.7): a crash right after it loses nothing. */
  const jdir = path.join(dir.dirs.state, 'buffers');
  const journal = fs.readdirSync(jdir).filter(n => n.endsWith('.jsonl')).map(n => fs.readFileSync(path.join(jdir, n), 'utf8')).find(t => JSON.parse(t.split('\n')[0]).id === id);
  assert.ok(journal && journal.split('\n').some(l => l.includes('"t":"b"') && l.includes('"XY"')), 'the thread batch is on disk when the result arrives');
  const e = await f.next(m => m.t === 'edits' && m.buf === id);
  assert.equal(e.ver, 1); assert.deepEqual(e.ops, [[4, '', 'XY']]);
  assert.equal(e.by.kind, 'frame'); assert.equal(e.by.cid, f.cid); assert.equal(e.by.via, 'server');
  const e2 = await w.next(m => m.t === 'edits' && m.buf === id); assert.deepEqual(e2.ops, [[4, '', 'XY']]);
  /* A thread that edits and keeps running holds the buffer: W's edit waits and lands after the batch. */
  const heldRid = w.newRid(), listRid = w.newRid();
  // One read of these messages enters the call and its hold before handling the edit.
  w.sock.write([
    { t: 'call', rid: heldRid, form: '(goto-char (point-min)) (insert "1") (quote held)', ctx: {}, buf: id },
    { t: 'call', rid: listRid, cmd: 'thread-list', ctx: {} },
    { t: 'edit', buf: id, base: 1, seq: 1, ops: [[0, '', 'w']] },
  ].map(msg => JSON.stringify(msg) + '\n').join(''));
  const listed = await w.next(m => m.rid === listRid);
  assert.deepEqual(listed.value.find((t: Msg) => t.rid === heldRid)?.held, [id], 'the command had the buffer before handling the edit');
  const ack = await w.next(m => m.buf === id && m.seq === 1 && (m.t === 'ack' || m.t === 'error'));
  assert.equal(ack.t, 'ack'); assert.equal(ack.ver, 3, 'the held edit is sequenced after the thread batch');
  assert.equal((await w.next(m => m.rid === heldRid)).value, 'held');
  const e3 = await f.next(m => m.t === 'edits' && m.buf === id && m.ver === 2);
  assert.deepEqual(e3.ops, [[0, '', '1']]); assert.equal(e3.by.kind, 'cli'); assert.equal(e3.by.via, 'server');
  const e4 = await f.next(m => m.t === 'edits' && m.buf === id && m.ver === 3);
  assert.deepEqual(e4.ops, [[1, '', 'w']], 'rebased through the thread batch: the sequenced insert goes left (R7.9)');
  assert.equal((await w.request({ t: 'call', form: '(buffer-string)', ctx: {}, buf: id })).value, '"1wabc\\nXY"');
  /* Holding past 250 ms of runnable time is the timeout condition; the edits made so far are still sequenced. */
  const rt = await w.request({ t: 'call', form: '(goto-char (point-max)) (insert "Z") (let loop () (loop))', ctx: {}, buf: id });
  assert.equal(rt.error.condition, 'timeout');
  const e5 = await f.next(m => m.t === 'edits' && m.buf === id && m.ver === 4);
  assert.deepEqual(e5.ops, [[8, '', 'Z']]);
  f.close(); w.close();
});

test('an edit larger than the editor cache log is still durable when made by a daemon command', async t => {
  const id = note('oversized-hold.txt', 'start');
  const opener = await client();
  assert.equal((await opener.open(id)).text, 'start');
  opener.close(); // The large test batch need not be sent to an attached replica.
  const caller = await client(); t.after(() => caller.close());
  const length = 4 * 1024 * 1024 + 1;
  const r = await caller.request({ t: 'call', form: `(goto-char (point-max)) (insert (make-string ${length} #\\x)) (buffer-size)`, ctx: {}, buf: id });
  assert.equal(r.error, undefined, JSON.stringify(r.error));
  const next = await caller.open(id);
  assert.equal(next.ver, 1);
  assert.equal(next.text, 'start' + 'x'.repeat(length));
  const snap = await caller.call('buffer-history', [{ action: 'inspect', version: 0 }], {}, id);
  assert.equal(snap.value?.text, 'start', 'the held edit was captured independently of the log and can be reversed');
});

test('R4.29 read-string, completing-read and y-or-n-p ask the calling frame; quit and a cli caller', async () => {
  const f = await client({ kind: 'frame' }), c = await client();
  const rid = f.newRid();
  f.send({ t: 'call', rid, form: '(string-append "Hi " (read-string "Name: " "Yan"))', ctx: {} });
  const ask = await f.next(m => m.t === 'ask');
  assert.equal(ask.rid, rid); assert.equal(ask.kind, 'string'); assert.equal(ask.prompt, 'Name: '); assert.equal(ask.init, 'Yan');
  f.send({ t: 'answer', rid, value: 'Yanni' });
  assert.equal((await f.next(m => m.rid === rid && m.t === 'result')).value, '"Hi Yanni"');
  const rid2 = f.newRid();
  f.send({ t: 'call', rid: rid2, form: '(completing-read "Pick: " (list "alpha" "beta"))', ctx: {} });
  const ask2 = await f.next(m => m.t === 'ask'); assert.equal(ask2.kind, 'completing'); assert.deepEqual(ask2.table, ['alpha', 'beta']);
  f.send({ t: 'answer', rid: rid2, value: 'beta' });
  assert.equal((await f.next(m => m.rid === rid2 && m.t === 'result')).value, '"beta"');
  const rid3 = f.newRid();
  f.send({ t: 'call', rid: rid3, form: '(if (y-or-n-p "Sure? ") (quote yes) (quote no))', ctx: {} });
  const ask3 = await f.next(m => m.t === 'ask'); assert.equal(ask3.kind, 'y-or-n');
  f.send({ t: 'answer', rid: rid3, quit: true });
  assert.equal((await f.next(m => m.rid === rid3 && m.t === 'result')).error.condition, 'quit');
  assert.equal((await c.form('(read-string "Name: ")')).error.condition, 'user-error', 'a cli has no minibuffer to ask');
  f.close(); c.close();
});

test('R4.36 interrupt{rid} stops a running command with quit; the thread is gone', async () => {
  const f = await client({ kind: 'frame' });
  const rid = f.newRid();
  f.send({ t: 'call', rid, form: '(display "entered") (let loop () (loop))', evaluation: {}, ctx: {} });
  assert.equal((await f.next(m => m.t === 'scheme-output' && m.rid === rid)).text, 'entered');
  f.send({ t: 'interrupt', rid });
  const r = await f.next(m => m.rid === rid && m.t === 'result');
  assert.equal(r.error.condition, 'quit');
  const threads = (await f.call('thread-list')).value;
  assert.equal(threads.filter((t: Msg) => t.client === f.cid).length, 0, 'the interrupted thread is gone');
  f.close();
});

test('another CLI can interrupt an ordinary daemon command with a catchable quit', async t => {
  const caller = await client(), ctl = await client();
  t.after(() => { caller.close(); ctl.close(); });
  await value(ctl, `(define spin-entered (make-mailbox))
    (define spin-cleaned 0)
    (define-command (spin-on-owner) (:where 'server)
      (guard (e ((error? e) 'caught-error) (else (condition-type/name (condition/type e))))
        (dynamic-wind (lambda () #f)
          (lambda () (mailbox-send! spin-entered (current-thread)) (do () (#f)))
          (lambda () (set! spin-cleaned (+ spin-cleaned 1))))))`);
  const result = caller.call('spin-on-owner');
  assert.equal(await value(ctl, `(thread-interrupt (mailbox-receive! spin-entered)
    (make-condition 'command-interrupted "Scheme command interrupted"))`), '#t');
  assert.equal((await result).value, 'command-interrupted');
  assert.equal(await value(ctl, 'spin-cleaned'), '1');
});

test('R4.46 timers run as background threads: run-with-timer, repeat, cancel-timer, run-with-idle-timer', async () => {
  const c = await client();
  assert.equal(await value(c, `
    (define ticks (make-mailbox))
    (define tm (run-with-timer 0.03 0.03 (lambda () (mailbox-send! ticks 'tick))))
    (define first (mailbox-receive! ticks))
    (define second (mailbox-receive! ticks))
    (list first second (begin (cancel-timer tm) (timerp tm)))`), '(tick tick #t)');
  assert.equal(await value(c, "(define idle-tick (make-mailbox)) (run-with-idle-timer 0.1 #f (lambda () (mailbox-send! idle-tick 'idle))) (mailbox-receive! idle-tick)"), 'idle');
  assert.equal(await value(c, '(define at-tick (make-mailbox)) (run-at-time "0.05 sec" #f (lambda (x) (mailbox-send! at-tick x)) 7) (mailbox-receive! at-tick)'), '7');
  c.close();
});

// These isolated scheduler cases have no editor buffers or lifecycle receipts.
const schedulerEditor = { message() {}, finishLifecycleTask() {} };

test('R4.46 cancel-timer clears a pending repeat', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const S = loadSchemeIn(SCHEME_SOURCE) as any;
  const log = { error() {}, warn() {}, info() {}, debug() {} };
  const sched = new Scheduler({ log, L: { S, resetOps() {} }, Ed: schedulerEditor } as unknown as Server);
  t.after(() => sched.lag.disable());
  let hits = 0;
  sched.fireTimer = () => { hits++; };
  const timer = sched.makeTimer(() => {}, [], { at: 30, repeat: 0.03 });
  t.mock.timers.tick(30); assert.equal(hits, 1);
  t.mock.timers.tick(30); assert.equal(hits, 2);
  assert.equal(sched.cancelTimer(timer), true);
  t.mock.timers.tick(90);
  assert.equal(hits, 2, 'a cancelled timer does not fire on another interval');
});

test('a timer further away than setTimeout can wait fires at its time, and can be cancelled on the way', t => {
  // As Node's: past the limit a timer fires after 1 ms. The mocked timers of node:test have no limit.
  let now = Date.now(), timers: { at: number; fn: () => void; unref(): void }[] = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms: number) => {
    const h = { at: now + (ms > 2 ** 31 - 1 ? 1 : ms), fn, unref() {} }; timers.push(h); return h;
  }) as unknown as typeof setTimeout);
  t.mock.method(globalThis, 'clearTimeout', ((h: unknown) => { timers = timers.filter(x => x !== h); }) as typeof clearTimeout);
  const pass = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = timers.sort((x, y) => x.at - y.at)[0];
      if (!next || next.at > end) { now = end; return; }
      timers.shift(); now = next.at; next.fn();
    }
  };
  const S = loadSchemeIn(SCHEME_SOURCE) as any;
  const log = { error() {}, warn() {}, info() {}, debug() {} };
  const sched = new Scheduler({ log, L: { S, resetOps() {} }, Ed: schedulerEditor } as unknown as Server);
  t.after(() => sched.lag.disable());
  const hits: string[] = [], day = 86_400_000;
  sched.fireTimer = tm => { hits.push(tm.label); };
  sched.noteInput();
  sched.makeTimer(() => {}, [], { at: 60 * day, repeat: 30 * 86_400, label: 'far' });
  sched.makeTimer(() => {}, [], { at: 40 * 86_400, idle: true, repeat: null, label: 'idle' });
  const gone = sched.makeTimer(() => {}, [], { at: 60 * day, repeat: null, label: 'gone' });
  pass(30 * day); assert.deepEqual(hits, []);
  sched.cancelTimer(gone);
  pass(10 * day); assert.deepEqual(hits, ['idle']);
  pass(20 * day - 1); assert.deepEqual(hits, ['idle']);
  pass(1); assert.deepEqual(hits, ['idle', 'far']);
  pass(30 * day - 1); assert.equal(hits.length, 2);
  pass(1); assert.deepEqual(hits, ['idle', 'far', 'far']);
});

test('R4.27 a command declared :where server runs on the server; its interactive spec reads through ask', async () => {
  const f = await client({ kind: 'frame' });
  assert.equal(await value(f, '(define-command (greet) "Say hello from the server." (interactive) (:where (quote server)) (message "hello from the server") (quote greeted))'), 'greet');
  assert.equal(await value(f, '(command-where (quote greet))'), 'server');
  const r = await f.call('greet');
  assert.equal(r.value, 'greeted'); assert.equal(r.msg, 'hello from the server');
  assert.equal(await value(f, '(define-command (add2 a b) (interactive "nA: \\nnB: ") (:where (quote server)) (+ a b))'), 'add2');
  assert.equal((await f.call('add2', [1, 2])).value, '3');
  const rid = f.newRid();
  f.send({ t: 'call', rid, cmd: 'add2', args: [], ctx: {} });
  const a1 = await f.next(m => m.t === 'ask' && m.rid === rid); assert.equal(a1.kind, 'number'); assert.equal(a1.prompt, 'A: ');
  f.send({ t: 'answer', rid, value: '40' });
  const a2 = await f.next(m => m.t === 'ask' && m.rid === rid); assert.equal(a2.prompt, 'B: ');
  f.send({ t: 'answer', rid, value: '2' });
  assert.equal((await f.next(m => m.rid === rid && m.t === 'result')).value, '42');
  assert.equal((await f.call('no-such-command')).code, 'bad_request');
  assert.equal(await value(f, '(define-command (local-only) (interactive) 1) (command-where (quote local-only))'), 'frame');
  assert.equal((await f.call('local-only')).code, 'bad_request', 'a frame command is not a server command');
  f.close();
});

test('R15.11 status carries the event-loop lag and ack percentiles and the thread count', async () => {
  const c = await client();
  const s = (await c.call('status')).value;
  assert.ok('loopLagP95Ms' in s); assert.ok('ackP95Ms' in s); assert.equal(typeof s.threads, 'number');
  c.close();
});

test('R4.41, R4.42 scheduler deadlines charge runnable time and use the shorter hold budget', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const S = loadSchemeIn(SCHEME_SOURCE) as any;
  const log = { error() {}, warn() {}, info() {}, debug() {} };
  const buffers = { seq: { drainHeld() {} } };
  const sched = new Scheduler({ log, L: { S, resetOps() {} }, Ed: schedulerEditor, buffers } as unknown as Server);
  sched.stopping = true;
  t.after(() => sched.lag.disable());
  const gate = Promise.withResolvers<void>();
  const command = sched.spawn(function* (thread) {
    now += 5;
    yield new S.Block(gate.promise, 'a test gate');
    return thread.ts.deadlineAt;
  }, { kind: 'command', deadlineMs: 30_000 });
  sched.step(command);
  assert.equal(command.remainingMs, 29_995);
  now += 40_000;
  gate.resolve();
  await Promise.resolve();
  assert.equal(command.state, 'runnable');
  sched.step(command);
  assert.equal(command.result, now + 29_995, 'waiting did not consume runnable budget');

  const held = sched.spawn(function* (thread) { return thread.ts.deadlineAt; }, { kind: 'command', deadlineMs: 30_000 });
  const buffer = {} as Parameters<Scheduler['hold']>[1];
  sched.hold(held, buffer);
  held.runnableMs = 200;
  sched.step(held);
  assert.equal(held.result, now + 50, 'only 50 ms of the 250 ms hold budget remains');
});

test('R4.35 a thread suspended with no debugger, or whose debugger fails, is resumed by the scheduler', () => {
  /* The scheduler alone over the real evaluator; the test steps the threads itself (no pump). */
  const S = loadSchemeIn(SCHEME_SOURCE) as any; // any: the suite uses S.Suspend, which scheme-load's Scheme leaves out
  const errors: string[] = [];
  const log = { error: (ev: string) => errors.push(ev), warn() {}, info() {}, debug() {} };
  const sched = new Scheduler({ log, L: { S, resetOps() {} }, Ed: schedulerEditor } as unknown as Server);
  sched.stopping = true;
  try {
    const cond = new S.SchemeError('error', 'boom', []);
    /* No debugger: the thread goes on with no value. */
    const a = sched.spawn(function* () { const v = yield new S.Suspend(cond, true); return v === undefined ? 'resumed' : v; });
    sched.step(a);
    assert.equal(a.state, 'runnable');
    sched.step(a);
    assert.equal(a.state, 'done'); assert.equal(a.result, 'resumed');
    /* A debugger that throws: the condition is delivered to the thread, and the failure is logged. */
    sched.onSuspend = () => { throw new Error('no frame to show the debugger in'); };
    const b = sched.spawn(function* () { try { yield new S.Suspend(cond, false); return 'continued'; } catch (e) { return e === cond ? 'thrown' : 'other'; } });
    sched.step(b);
    assert.equal(b.state, 'runnable'); assert.deepEqual(errors, ['debugger']);
    sched.step(b);
    assert.equal(b.state, 'done'); assert.equal(b.result, 'thrown');
  } finally { sched.lag.disable(); }
});
