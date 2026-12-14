// The debugger, the inspector and introspection of the server image (spec §4.7 R4.35, R4.37; §4.9 R4.48,
// R4.50), against a real edwind: a frame's failing call suspends its thread, *Backtrace* shows restarts and
// locals, forms evaluate in a frame's environment, restarts and continue resume the thread, abort ends it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { Msg, TestDir, EdwindChild, ClientOptions } from './edit-client.mts';
import { Server, loadConfig, makeLog } from '../server/main.mts';

let dir: TestDir, child: EdwindChild;
before(async () => { dir = makeDir(); child = await startEdwind(dir); });
after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
const client = async (opts?: ClientOptions) => { const c = new EditClient(dir.cfg.socket, opts); await c.connect(); const w = await c.hello(); assert.equal(w.t, 'welcome'); return c; };
const value = async (c: EditClient, form: string) => { const r = await c.form(form); assert.equal(r.error, undefined, JSON.stringify(r.error)); return r.value; };
const result = (c: EditClient, rid: string) => c.next(m => m.t === 'result' && m.rid === rid);
const stopped = (c: EditClient, rid: string) => c.next(m => m.t === 'scheme-stop' && m.rid === rid && m.stopped);
const display = (c: EditClient, buf: string) => c.next(m => m.t === 'display' && m.buf === buf);
const debugCtx = ({ rid, stop }: Msg, point?: number) => ({ debugStop: { rid, stop }, point });
const receipt = async (c: EditClient, buf: string) => debugCtx((await display(c, buf)).debugger);
const inspected = (c: EditClient) => c.next(m => m.t === 'display' && m.debugger?.kind === 'inspector');
const threadsShown = (c: EditClient) => c.next(m => m.t === 'display' && m.debugger?.kind === 'threads');
const threadReport = async (c: EditClient) => {
  const reply = await c.call('list-threads');
  assert.equal(reply.error ?? reply.code, undefined, report(reply));
  return threadsShown(c);
};
const threadRows = (text: string) => [...text.matchAll(/^  (\d+): (.+)$/gm)];
const threadPoint = (text: string, id: number) => {
  const row = threadRows(text).find(m => Number(m[1]) === id);
  assert.ok(row, `thread ${id} is not in the report`);
  return row.index! + 1;
};
const report = (m: Msg) => m.error?.report ?? m.msg ?? '';

test('R4.35 a frame call that signals suspends in the debugger: *Backtrace* shows the report, restarts, frames and locals; e evaluates in a frame; q aborts', async () => {
  const f = await client({ kind: 'frame' });
  assert.equal(await value(f, '(define (bad x) (+ 1 (car x)))'), 'bad', 'car is not in tail position, so bad\'s frame is live');
  const rid = f.newRid();
  f.send({ t: 'call', rid, form: '(bad 5)', ctx: {} });
  const d = await f.next(m => m.t === 'display');
  const bt = d.buf;
  assert.equal(d.debugger.kind, 'condition');
  assert.notEqual(d.debugger.rid, rid);
  const ctx = debugCtx(d.debugger);
  assert.match(bt, /^name:\*Backtrace \d+\*$/);
  const o = await f.open(bt);
  assert.equal(o.meta?.mode, 'backtrace-mode');
  assert.match(o.text!, /Debugger entered: wrong-type-argument/);
  assert.match(o.text!, /0: \[abort\] Abort the command\./);
  assert.match(o.text!, /\n  0:  \(car\) at :1/); assert.match(o.text!, /\n  1:  \(bad x=5\)/);
  const state = (await f.call('debugger-state')).value;
  assert.equal(state.sessions.length, 1); assert.equal(state.sessions[0].condition, 'wrong-type-argument'); assert.equal(state.sessions[0].continuable, false);
  const frames = (await f.call('debugger-frames', [], ctx, bt)).value;
  assert.equal(frames[0].name, 'car'); assert.equal(frames[1].name, 'bad'); assert.deepEqual(frames[1].locals, { x: '5' });
  assert.equal((await f.call('debugger-eval', [1, '(+ x 1)'], ctx, bt)).value, '6', 'e: the form sees the frame\'s locals');
  const restartLine = o.text!.indexOf('  0: [abort]');
  assert.match(report(await f.call('debugger-show-locals', [], { ...ctx, point: restartLine + 3 }, bt)), /stack frame/i);
  /* The backtrace-mode keys are server commands reading the frame number at point. */
  const line = o.text!.indexOf('  1:  (bad');
  const row = { ...ctx, point: line + 3 };
  const r = await f.request({ t: 'call', cmd: 'debugger-show-locals', args: [], ctx: row, buf: bt });
  assert.equal(r.msg, 'x = 5');
  const evalRid = f.newRid();
  f.send({ t: 'call', rid: evalRid, cmd: 'debugger-eval-in-frame', buf: bt, ctx: row });
  assert.equal((await f.next(m => m.t === 'ask' && m.rid === evalRid)).prompt, 'Eval in frame: ');
  assert.equal((await f.request({ t: 'call', buf: bt, form: '(goto-char 1)' })).error, undefined);
  f.send({ t: 'answer', rid: evalRid, value: '(+ x 2)' });
  assert.equal((await f.next(m => m.t === 'result' && m.rid === evalRid)).msg, '7');
  const inspectRid = f.newRid();
  f.send({ t: 'call', rid: inspectRid, cmd: 'debugger-inspect-local', buf: bt, ctx: row });
  assert.equal((await f.next(m => m.t === 'ask' && m.rid === inspectRid)).prompt, 'Inspect local: ');
  f.send({ t: 'answer', rid: inspectRid, value: 'x' });
  assert.equal((await f.next(m => m.t === 'result' && m.rid === inspectRid)).error, undefined);
  const { buf: inspectBuf, debugger: inspectTag } = await inspected(f);
  const inspector = await f.open(inspectBuf);
  assert.equal(inspector.meta?.mode, 'inspector-mode');
  assert.match(inspector.text!, /Inspecting the number 5/);
  assert.equal((await f.call('inspector-pop', [], debugCtx(inspectTag), inspectBuf)).value, true);
  const localCtx = debugCtx((await inspected(f)).debugger);
  /* Other clients are served while the thread is parked; the thread holds nothing and still exists. */
  const c = await client();
  assert.equal(await value(c, '(+ 2 2)'), '4');
  assert.equal((await c.call('thread-list')).value.filter((t: Msg) => t.state === 'suspended').length, 1);
  assert.equal((await c.call('status')).value.debugger, 1);
  /* q: abort. The call's result arrives as the aborted condition. */
  assert.equal((await f.call('debugger-abort-command', [], ctx, bt)).msg, 'Aborted');
  const res = await f.next(m => m.rid === rid && m.t === 'result');
  assert.equal(res.error.condition, 'aborted');
  assert.match(report(await f.call('inspector-pop', [], localCtx, inspectBuf)), /stop receipt/i);
  assert.equal((await f.call('debugger-state')).value.sessions.length, 0);
  assert.equal(await value(f, '(+ 1 1)'), '2', 'the frame goes on');
  f.close(); c.close();
});

test('only the issuing client can bring an inspected local into its REPL beyond the stop', async () => {
  const owner = await client({ kind: 'frame' }), other = await client();
  try {
    const rid = owner.newRid();
    owner.send({ t: 'call', rid, form: '(let ((held (vector 781))) (break) (vector-ref held 0))', evaluation: {} });
    const pause = await stopped(owner, rid), shown = await display(owner, pause.buf);
    const ctx = debugCtx(shown.debugger, shown.point + 1);
    assert.equal((await owner.call('debugger-inspect-local', ['held'], ctx, pause.buf)).error, undefined);
    await inspected(owner);
    assert.equal(await value(other, '(inspector-object)'), '#f');
    await value(other, '(inspect #(963))');
    assert.equal(await value(other, '(inspector-object)'), '#(963)');
    assert.equal(await value(owner, '(thread-join (make-thread inspector-object))'), '#f');
    await value(owner, '(inspect (inspector-object))');
    const kept = await inspected(owner);
    assert.equal((await owner.call('debugger-continue', [], ctx, pause.buf)).value, true);
    assert.equal((await result(owner, rid)).value, '781');
    assert.equal((await owner.call('inspector-enter', [], debugCtx(kept.debugger, kept.point + 1), kept.buf)).value, true);
    assert.equal(await value(owner, '(inspector-object)'), '781');
    assert.equal(await value(other, '(inspector-object)'), '#(963)');
  } finally { owner.close(); other.close(); }
});

test('R4.33, R4.35 restarts: use-value on an unbound variable resumes the computation with the value', async () => {
  const f = await client({ kind: 'frame' });
  const rid = f.newRid();
  f.send({ t: 'call', rid, form: '(+ 1 no-such-variable)', ctx: {} });
  const d = await f.next(m => m.t === 'display');
  const state = (await f.call('debugger-state')).value;
  assert.equal(state.sessions[0].condition, 'unbound-variable');
  const names = state.sessions[0].restarts.map((r: Msg) => r.name);
  assert.ok(names.includes('use-value') && names.includes('store-value') && names.includes('abort'), names.join(','));
  assert.equal((await f.call('debugger-restart', [names.indexOf('use-value'), null, [41]], debugCtx(d.debugger), d.buf)).value, 'use-value');
  assert.equal((await f.next(m => m.rid === rid && m.t === 'result')).value, '42');
  f.close();
});

test('R4.35 c continues a continuable condition with a value; the frame\'s C-g (interrupt) quits a suspended thread', async () => {
  const f = await client({ kind: 'frame' });
  const rid = f.newRid();
  f.send({ t: 'call', rid, form: '(+ 1 (raise-continuable (quote oops)))', ctx: {} });
  const d = await f.next(m => m.t === 'display');
  assert.equal((await f.call('debugger-state')).value.sessions[0].continuable, true);
  assert.equal((await f.call('debugger-continue', [41], debugCtx(d.debugger), d.buf)).value, true);
  assert.equal((await f.next(m => m.rid === rid && m.t === 'result')).value, '42');
  const rid2 = f.newRid();
  f.send({ t: 'call', rid: rid2, form: '(error "stuck")', ctx: {} });
  await f.next(m => m.t === 'display');
  f.send({ t: 'interrupt', rid: rid2 });
  assert.equal((await f.next(m => m.rid === rid2 && m.t === 'result')).error.condition, 'quit');
  assert.equal((await f.call('debugger-state')).value.sessions.length, 0);
  f.close();
});

test('R13.10, R4.35 cli calls and background threads never suspend; debug-on-error nil turns the debugger off for frames', async () => {
  const c = await client(), f = await client({ kind: 'frame' });
  const r = await c.form('(car 5)');
  assert.equal(r.error.condition, 'wrong-type-argument');
  assert.equal((await c.form('(thread-join (make-thread (lambda () (car 5))))')).error.condition, 'thread-died');
  assert.equal((await c.call('debugger-state')).value.sessions.length, 0);
  await value(f, '(set! debug-on-error #f)');
  assert.equal((await f.form('(car 5)')).error.condition, 'wrong-type-argument', 'reported, not suspended');
  await f.form('(set! debug-on-error #t)');
  c.close(); f.close();
});

test('R4.50 the inspector walks lists, vectors, records, hash tables, buffers and threads', async () => {
  const f = await client({ kind: 'frame' });
  const r = await f.call('inspect', ['(list 1 (vector 2 3) (quote (a . b)))']);
  assert.equal(r.value.title, 'a list of 3');
  const id = r.value.buf, shown = await inspected(f), o = await f.open(id);
  assert.match(o.text!, /Inspecting a list of 3/); assert.match(o.text!, /\n  1:  1 +#\(2 3\)/);
  assert.match(report(await f.request({ t: 'call', form: '(%inspect-nth 1)', evaluation: {} })), /named debugger action/i);
  assert.equal((await f.call('inspector-enter', [], debugCtx(shown.debugger, o.text!.indexOf('  1:') + 1), id)).value, true);
  assert.equal(await value(f, '(inspector-object)'), '#(2 3)');
  assert.equal((await f.call('inspector-pop', [], await receipt(f, id), id)).value, true);
  assert.equal(await value(f, '(inspector-object)'), '(1 #(2 3) (a . b))');
  assert.equal(await value(f, '(define-record-type point (make-point x y) point? (x point-x) (y point-y)) (inspect (make-point 1 2)) (length (debugger-sessions))'), '0');
  const o2 = await f.open(id);
  assert.match(o2.text!, /Inspecting a record of type point/); assert.match(o2.text!, /x +1\n/); assert.match(o2.text!, /y +2\n/);
  await value(f, '(inspect (current-buffer))');
  assert.match((await f.open(id)).text!, /Inspecting the buffer .*\n[\s\S]*size/);
  await value(f, '(inspect (current-thread))');
  assert.match((await f.open(id)).text!, /Inspecting the thread \d+ \(call\)/);
  f.close();
});

test('R4.50 apropos, find-definition, room, list-threads and list-clients', async () => {
  const f = await client({ kind: 'frame' });
  const ap = (await f.call('apropos-list', ['^thread-'])).value;
  assert.ok(ap.some((x: Msg) => x.name === 'thread-join' && x.kind === 'function' && x.where === 'server'), JSON.stringify(ap.slice(0, 3)));
  await f.request({ t: 'call', cmd: 'apropos', args: ['^mailbox'], ctx: {} });
  assert.match((await f.open('name:*Apropos*')).text!, /mailbox-receive! +function +server/);
  const fd = (await f.call('definition-of', ['make-thread'])).value;
  assert.equal(fd.kind, 'primitive'); assert.equal(fd.file, 'edwin/server/threads.mts'); assert.ok(fd.line > 0);
  assert.equal((await f.call('definition-of', ['car'])).value.file, 'edwin/src/scheme.ts');
  assert.equal((await f.call('definition-of', ['caar'])).value.file, 'edwin/src/scheme.ts', 'defined in a loop: the file, no line');
  await value(f, '(define (my-proc a) (+ a 1))');
  const fd2 = (await f.call('definition-of', ['my-proc'])).value;
  assert.equal(fd2.kind, 'procedure');
  const room = (await f.call('room-info')).value;
  assert.match((await f.request({ t: 'call', cmd: 'room', args: [], ctx: {} })).msg, /^Heap [\d.]+ of/);
  assert.ok(room.heapUsedMiB > 0 && room.buffers > 0 && typeof room.journalBytes === 'number');
  const listing = await f.open((await threadReport(f)).buf);
  assert.equal(listing.meta?.mode, 'threads-mode');
  assert.match(listing.text!, /\d+ threads?[\s\S]*list-threads/);
  await f.request({ t: 'call', cmd: 'list-clients', args: [], ctx: {} });
  assert.match((await f.open('name:*Clients*')).text!, /1 client[\s\S]*frame/);
  assert.equal((await f.call('client-list')).value.length, 1);
  assert.match(await value(f, '(describe-function (quote make-thread)) (with-current-buffer "*Help*" (buffer-string))'), /runs on the server/, 'describe-function shows where (R4.48)');
  f.close();
});

test('thread report pages are bounded and cannot replay a selection from another page', async () => {
  const f = await client({ kind: 'frame' });
  try {
    await value(f, `(define thread-page-mailbox (make-mailbox "thread report fixture"))
      (define thread-page-workers
        (let spawn ((i 0) (out '()))
          (if (= i 35) out
              (spawn (+ i 1) (cons (make-thread (lambda () (mailbox-receive! thread-page-mailbox))
                                                (string-append "report-worker-" (number->string i))) out)))))`);
    const first = await threadReport(f), a = await f.open(first.buf), rows = threadRows(a.text!);
    const ctx = { ...debugCtx(first.debugger, first.point + 1), ver: a.ver };
    assert.equal(rows.length, 32);
    assert.match(a.text!, /\bid: name \/ waiting for +│ state +kind +client +runnable +held/);
    const worker = rows.find(m => m[2].startsWith('report-worker-'))!;
    const workerCtx = { ...ctx, point: worker.index! + 1 };
    assert.match(report(await f.call('threads-interrupt', [], workerCtx, first.buf)), /not owned/i);
    assert.equal((await f.call('threads-next-page', [], ctx, first.buf)).value, true);
    const next = await threadsShown(f), b = await f.open(next.buf);
    assert.equal(next.buf, first.buf);
    const workers = [...rows, ...threadRows(b.text!)].map(m => /^report-worker-(\d+)\b/.exec(m[2])?.[1]).filter(x => x !== undefined);
    assert.deepEqual(workers.map(Number), Array.from({ length: 35 }, (_, i) => i));
    assert.match(report(await f.call('threads-next-page', [], ctx, next.buf)), /receipt/i);
    assert.equal((await f.call('threads-previous-page', [], { ...debugCtx(next.debugger), ver: b.ver }, next.buf)).value, true);
    const prior = await f.open((await threadsShown(f)).buf);
    assert.deepEqual(threadRows(prior.text!).map(m => Number(m[1])), rows.map(m => Number(m[1])));
  } finally {
    await f.form("(when (bound? 'thread-page-workers) (for-each thread-kill thread-page-workers))");
    f.close();
  }
});

test('thread report rows bind the displayed record, owner, buffer version and exact stop', async () => {
  const a = await client({ kind: 'frame' }), b = await client({ kind: 'frame' });
  const target = 'name:thread-visit-target';
  let ar: string | undefined, br: string | undefined;
  try {
    assert.equal((await a.open(target, { create: true })).error, null);
    ar = a.newRid();
    a.send({ t: 'call', rid: ar, buf: target, form: '(begin (break) (break) 42)', evaluation: {} });
    const first = await stopped(a, ar), initialStop = await display(a, first.buf);
    br = b.newRid();
    b.send({ t: 'call', rid: br, form: '(break)', evaluation: {} });
    const foreign = await stopped(b, br);
    const aid = (await a.call('debugger-state')).value.current, bid = (await b.call('debugger-state')).value.current;
    const reverse = `(lambda (total start facts)
      (when (or (bound? 'all-threads) (bound? 'thread-kill) (bound? 'kill-buffer) (bound? 'inspector-object))
        (error "thread layout inherited authority from the shared image"))
      (let ((layout (%threads-layout total start facts)))
        (vector-set! (vector-ref facts 0) 0 99999999)
        (vector-set! (vector-ref facts 0) 6 "forged-thread-name")
        (vector (vector-ref layout 0) (list->vector (reverse (vector->list (vector-ref layout 1)))))))`;
    await value(a, `(set! threads-layout-source ${JSON.stringify(reverse)})`);
    const shown = await threadReport(a), o = await a.open(shown.buf);
    const own = { ...debugCtx(shown.debugger, threadPoint(o.text!, aid)), ver: o.ver };
    const other = { ...own, point: threadPoint(o.text!, bid) };
    assert.ok(other.point < own.point!);
    assert.doesNotMatch(o.text!, /99999999|forged-thread-name/);
    assert.match(threadRows(o.text!).find(m => Number(m[1]) === aid)![2], /^call \(waiting for the debugger\) +│ suspended +command +frame:\S{4} +\d+ ms +0$/);
    const bReport = await threadReport(b);
    assert.notEqual(shown.buf, bReport.buf);
    assert.equal((await b.open(shown.buf)).error?.code, 'no_buffer');
    assert.equal((await b.call('threads-interrupt', [], own, shown.buf)).code, 'no_buffer');
    assert.match(report(await b.call('threads-interrupt', [], own, bReport.buf)), /receipt/i);
    assert.match(report(await a.call('threads-interrupt', [], other, shown.buf)), /not owned/i);
    assert.match(report(await a.call('threads-visit', [], { ...own, ver: o.ver! - 1 }, shown.buf)), /receipt/i);
    assert.equal((await a.call('threads-visit', [], own, shown.buf)).value, true);
    await display(a, target);
    assert.match(report(await a.call('threads-visit', [], own, shown.buf)), /receipt/i);
    const visit = await threadReport(a), visitPage = await a.open(visit.buf);
    const visitCtx = { ...debugCtx(visit.debugger, threadPoint(visitPage.text!, aid)), ver: visitPage.ver };
    a.send({ t: 'threads-leave', buf: shown.buf, stop: shown.debugger.stop });
    assert.equal((await a.call('threads-debug', [bid], visitCtx, visit.buf)).value, true);
    const reopened = await display(a, first.buf);
    assert.equal(reopened.debugger.stop, initialStop.debugger.stop);
    assert.match(report(await a.call('threads-debug', [], visitCtx, visit.buf)), /receipt/i);
    const beforeStep = await threadReport(a), beforePage = await a.open(beforeStep.buf);
    const beforeCtx = { ...debugCtx(beforeStep.debugger, threadPoint(beforePage.text!, aid)), ver: beforePage.ver };
    assert.equal((await a.call('debugger-continue', [], debugCtx(reopened.debugger), first.buf)).value, true);
    const second = await stopped(a, ar), secondDisplay = await display(a, second.buf);
    assert.notEqual(secondDisplay.debugger.stop, reopened.debugger.stop);
    for (const cmd of ['threads-debug', 'threads-interrupt', 'threads-visit'])
      assert.match(report(await a.call(cmd, [], beforeCtx, beforeStep.buf)), /receipt/i);
    const fresh = await threadReport(a), v = await a.open(fresh.buf);
    assert.match(report(await a.call('threads-visit', [], beforeCtx, fresh.buf)), /receipt/i);
    a.send({ t: 'threads-leave', buf: fresh.buf, stop: fresh.debugger.stop });
    const latest = { ...debugCtx(fresh.debugger, threadPoint(v.text!, aid)), ver: v.ver };
    assert.match(report(await a.call('threads-visit', [], latest, fresh.buf)), /receipt/i);
    const closed = await threadReport(a), closedPage = await a.open(closed.buf);
    const closedCtx = { ...debugCtx(closed.debugger, threadPoint(closedPage.text!, aid)), ver: closedPage.ver };
    a.send({ t: 'close', buf: closed.buf });
    assert.match(report(await a.call('threads-visit', [], closedCtx, closed.buf)), /receipt/i);
    const renewed = await threadReport(a), renewedPage = await a.open(renewed.buf);
    const renewedCtx = { ...debugCtx(renewed.debugger, threadPoint(renewedPage.text!, aid)), ver: renewedPage.ver };
    assert.equal((await a.call('threads-interrupt', [], renewedCtx, renewed.buf)).value, true);
    assert.equal((await result(a, ar)).error.condition, 'quit');
    assert.match(report(await a.call('threads-interrupt', [], renewedCtx, renewed.buf)), /receipt/i);
    assert.equal((await b.call('debugger-continue', [], await receipt(b, foreign.buf), foreign.buf)).value, true);
    await result(b, br);
  } finally {
    if (ar) a.send({ t: 'interrupt', rid: ar });
    if (br) b.send({ t: 'interrupt', rid: br });
    await a.form('(set! threads-layout-source #f)');
    a.close(); b.close();
  }
});

test('thread report keeps the original row identities when one thread exits', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const deadBuffer = 'name:report-dead-thread', liveBuffer = 'name:report-live-thread';
    const park = async (buf: string) => {
      await f.open(buf, { create: true });
      const rid = f.newRid();
      f.send({ t: 'call', rid, buf, form: '(+ 1 (car 0))' });
      const shown = await f.next(m => m.t === 'display' && m.debugger?.kind === 'condition');
      const id = (await f.call('debugger-state')).value.current;
      return { id, rid, shown };
    };
    const dead = await park(deadBuffer), live = await park(liveBuffer);
    const shown = await threadReport(f), page = await f.open(shown.buf);
    const row = (id: number) => ({ ...debugCtx(shown.debugger), point: threadPoint(page.text!, id), ver: page.ver });
    const deadRow = row(dead.id), liveRow = row(live.id);
    assert.ok(deadRow.point < liveRow.point);
    assert.equal((await f.call('debugger-abort', [], debugCtx(dead.shown.debugger), dead.shown.buf)).value, 'abort');
    await result(f, dead.rid);
    assert.match(report(await f.call('threads-visit', [], deadRow, shown.buf)), /receipt/i);
    assert.equal((await f.call('threads-visit', [], liveRow, shown.buf)).value, true);
    await display(f, liveBuffer);
  } finally { f.close(); }
});

test('R4.48 the primitive registry: every JS primitive with arity, documentation, where and source; no JS escape hatch (R16.15)', async () => {
  const c = await client();
  const prims = (await c.call('primitives')).value;
  assert.ok(prims.length > 500, String(prims.length));
  const by = Object.fromEntries(prims.map((p: Msg) => [p.name, p]));
  assert.equal(by.car.where, 'both'); assert.match(by.car.source, /^edwin\/src\/scheme\.ts:\d+$/); assert.equal(by.car.args, 'p');
  assert.equal(by['make-thread'].where, 'server'); assert.equal(by['thread-join'].blocking, true);
  assert.equal(by['notes-query'].where, 'server');
  for (const p of prims) { assert.ok(typeof p.name === 'string' && ['server', 'frame', 'both'].includes(p.where), p.name); assert.doesNotMatch(p.name, /js-eval|javascript|js->|->js|eval-js|new-function/i); }
  const missing = prims.filter((p: Msg) => !p.source).map((p: Msg) => p.name);
  assert.equal(missing.length, 0, 'every primitive has a source (R4.48): missing ' + missing.slice(0, 20).join(' '));
  assert.equal(await (async () => (await c.form('(primitive-where (quote make-thread))')).value)(), 'server');
  assert.equal((await c.form('(primitive-where (quote car))')).value, 'both');
  c.close();
});

test('live Scheme evaluation streams output, records definitions and inspects the actual result', async () => {
  const f = await client({ kind: 'frame' });
  const replica = await client({ kind: 'frame' });
  try {
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(display "first\\n") (thread-sleep! 0.02) (define (live-answer v) "Returns V." v)\n(vector (live-answer 42))',
      evaluation: { source: { file: 'buffer:live.scm', line: 12, col: 3 } } });
    const first = await f.next(m => m.rid === rid);
    assert.equal(first.t, 'scheme-output');
    assert.equal(first.text, 'first\n');
    const result = await f.next(m => m.rid === rid && m.t === 'result');
    assert.equal(result.value, '#(42)');
    assert.equal(result.out, undefined, 'output was not replayed on completion');
    const image = await replica.next(m => m.t === 'image');
    assert.ok(image.forms.some((form: string) => form.includes('(live-answer v)')));
    const def = (await f.call('scheme-documentation', ['live-answer'])).value;
    assert.equal(def.file, 'buffer:live.scm');
    assert.equal(def.line, 12);
    assert.equal(def.args, '(v)');
    assert.equal(def.doc, 'Returns V.');
    assert.equal((await f.request({ t: 'call', form: '(+ 1 2)', evaluation: {} })).value, '3');
    const inspectBuf = (await f.call('scheme-inspect-value', [rid])).value.buf;
    assert.match((await f.open(inspectBuf)).text!, /Inspecting a vector of 1/);
    assert.equal((await replica.call('scheme-inspect-value', [rid])).code, 'bad_request');
    const ordinary = await f.form('(display "legacy") (live-answer 43)');
    assert.equal(ordinary.value, '43'); assert.equal(ordinary.out, 'legacy');
  } finally { f.close(); replica.close(); }
});

test('live Scheme stepping, breakpoints, interrupts and the saved error reuse the debugger', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const rid = f.newRid(), file = 'buffer:step.scm';
    f.send({ t: 'call', rid, form: '(begin\n  (display "step")\n  (+ 1 2))', evaluation: { step: true, source: { file, line: 24, col: 5 } } });
    const first = await stopped(f, rid);
    assert.equal(first.loc.file, file);
    assert.ok(first.loc.line >= 24 && first.loc.line < 26);
    if (first.loc.line === 24) assert.equal(first.loc.col, 5);
    const firstCtx = await receipt(f, first.buf);
    assert.match((await f.open(first.buf)).text!, /Debugger stopped: step/);
    assert.equal((await f.call('debugger-step-into', [], firstCtx, first.buf)).error, undefined);
    const second = await stopped(f, rid);
    assert.ok(second.loc.line > first.loc.line);
    assert.equal(second.buf, first.buf, 'stepping reuses only this request’s view');
    assert.equal((await f.call('debugger-continue-command', [], await receipt(f, second.buf), second.buf)).error, undefined);
    assert.equal((await f.next(m => m.t === 'result' && m.rid === rid)).value, '3');

    const setup = await f.request({ t: 'call', form: '(define (live-break x) (+ x 1)) (breakpoint (quote live-break))', evaluation: {} });
    assert.equal(setup.error, undefined);
    const br = f.newRid();
    f.send({ t: 'call', rid: br, form: '(live-break 17)', evaluation: { source: { file, line: 37, col: 0 } } });
    const breakpoint = await stopped(f, br);
    assert.equal((await f.call('debugger-state')).value.sessions[0].condition, 'breakpoint');
    assert.equal((await f.call('debugger-eval', [0, '(+ x 2)'], await receipt(f, breakpoint.buf), breakpoint.buf)).value, '19');
    f.send({ t: 'interrupt', rid: br });
    assert.equal((await f.next(m => m.t === 'result' && m.rid === br)).error.condition, 'quit');
    assert.equal((await f.call('debugger-state')).value.sessions.length, 0);
    await f.request({ t: 'call', form: '(clear-breakpoint (quote live-break))', evaluation: {} });

    const error = await f.request({ t: 'call', form: '(define (live-bad x) (+ 1 (car x))) (live-bad 7)', evaluation: {} });
    assert.equal(error.error.condition, 'wrong-type-argument');
    const errorBuf = (await f.call('scheme-debug-error', [error.rid])).value.buf;
    const backtrace = await f.open(errorBuf);
    assert.match(backtrace.text!, /has ended[\s\S]*live-bad x=7/);
    const savedCtx = await receipt(f, errorBuf);
    assert.equal((await f.call('debugger-eval', [1, '(+ x 3)'], savedCtx, errorBuf)).value, '10');
    const localLine = backtrace.text!.indexOf('  1:  (live-bad');
    assert.ok(localLine >= 0);
    assert.equal((await f.call('debugger-inspect-local', ['x'], { ...savedCtx, point: localLine + 1 }, errorBuf)).error, undefined);
    const local = await inspected(f);
    assert.equal((await f.call('inspector-pop', [], debugCtx(local.debugger), local.buf)).value, true);
    const localCtx = await receipt(f, local.buf);
    assert.equal((await f.call('debugger-abort-command', [], savedCtx, errorBuf)).error, undefined);
    assert.match(report(await f.call('inspector-pop', [], localCtx, local.buf)), /stop receipt/i);
  } finally { f.close(); }
});

test('live trace output and interruption are scoped to the evaluation', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(define (live-traced x) (+ x 2)) (trace (quote live-traced)) (live-traced 3)', evaluation: {} });
    const entry = await f.next(m => m.rid === rid && m.t === 'scheme-output');
    const transfer = await f.next(m => m.rid === rid && m.t === 'scheme-output');
    assert.match(entry.text, /→ live-traced .*3/);
    assert.match(transfer.text, /↪ live-traced #<procedure \+>/);
    assert.equal((await f.next(m => m.rid === rid && m.t === 'result')).value, '5');
    await f.request({ t: 'call', form: '(untrace (quote live-traced))', evaluation: {} });

    const running = f.newRid();
    f.send({ t: 'call', rid: running, form: '(guard (x (else (quote caught))) (display "ready") (thread-sleep! 10))', evaluation: {} });
    assert.equal((await f.next(m => m.rid === running && m.t === 'scheme-output')).text, 'ready');
    f.send({ t: 'interrupt', rid: running });
    assert.equal((await f.next(m => m.rid === running && m.t === 'result')).error.condition, 'quit');
    assert.equal(await value(f, '(+ 3 4)'), '7');
  } finally { f.close(); }
});

test('simultaneous frame stops, saved errors, and kill commands retain exact view ownership', async () => {
  const a = await client({ kind: 'frame' }), b = await client({ kind: 'frame' }), op = await client();
  try {
    const saved = await a.request({ t: 'call', form: '(error "saved before pausing")', evaluation: {} });
    assert.equal(saved.error.condition, 'error');
    const ar = 'owned-a', br = 'owned-b';
    a.send({ t: 'call', rid: ar, form: '(let ((x 1)) (break) x)', evaluation: {} });
    const av = await stopped(a, ar);
    b.send({ t: 'call', rid: br, form: '(let ((x 2)) (break) x)', evaluation: {} });
    const bv = await stopped(b, br);
    const aCtx = await receipt(a, av.buf), bCtx = await receipt(b, bv.buf);
    assert.notEqual(av.buf, bv.buf);
    assert.match((await a.open(av.buf)).text!, /x=1/);
    assert.match((await b.open(bv.buf)).text!, /x=2/);
    const at = (await a.call('debugger-state')).value.current, bt = (await b.call('debugger-state')).value.current;
    assert.notEqual(at, bt);
    assert.deepEqual((await a.call('debugger-state')).value.sessions.map((s: Msg) => s.thread), [at]);
    assert.deepEqual((await op.call('debugger-state')).value, { current: null, sessions: [] });
    assert.equal((await op.call('debugger-eval', [0, 'x', at])).code, 'bad_request');
    assert.equal((await op.open(av.buf)).error?.code, 'no_buffer');
    assert.equal((await a.open(bv.buf)).error?.code, 'no_buffer');
    assert.equal(await value(a, `(get-buffer ${JSON.stringify(bv.buf.slice(5))})`), '#f');
    assert.equal((await a.call('debugger-eval', [0, '(set! x 9)', bt])).code, 'bad_request');
    assert.equal((await a.call('debugger-abort', [bt])).code, 'bad_request');
    assert.equal((await a.call('kill-buffer', [bv.buf])).code, 'no_buffer');
    assert.equal((await a.call('scheme-abort-stop', [bCtx.debugStop.rid, bv.buf, bCtx.debugStop.stop])).value, false);
    assert.equal((await a.request({ t: 'call', form: '0', evaluation: {} })).code, 'bad_request', 'the daemon rejects overlapping live calls');

    const errorBuf = (await a.call('scheme-debug-error', [saved.rid])).value.buf;
    assert.notEqual(errorBuf, av.buf);
    assert.match((await a.open(errorBuf)).text!, /saved before pausing/);
    const savedCtx = await receipt(a, errorBuf);
    assert.equal((await a.call('debugger-eval', [0, 'x'], aCtx, av.buf)).value, '1',
      'opening a saved error does not select it over a live stop');
    assert.equal((await a.call('debugger-abort-command', [], savedCtx, errorBuf)).error, undefined);
    assert.equal((await a.call('debugger-state')).value.current, at, 'dismissing the saved error only closes that view');

    const abortArgs = [aCtx.debugStop.rid, av.buf, aCtx.debugStop.stop];
    assert.equal((await a.call('scheme-abort-stop', abortArgs)).value, true);
    assert.equal((await result(a, ar)).error.condition, 'aborted');
    const cleared = await a.next(m => m.t === 'scheme-stop' && m.rid === ar && m.stopped === false);
    assert.equal(cleared.buf, av.buf);
    assert.equal(cleared.stop, av.stop);
    assert.equal(cleared.evaluation, av.evaluation);
    assert.equal((await a.open(av.buf)).error?.code, 'no_buffer');
    assert.equal((await b.call('debugger-eval', [0, '(begin (set! x 22) x)'], bCtx, bv.buf)).value, '22');
    assert.equal((await b.call('debugger-continue-command', [], bCtx, bv.buf)).error, undefined);
    assert.equal((await result(b, br)).value, '22');

    a.send({ t: 'call', rid: ar, form: '(begin (break) 3)', evaluation: {} });
    const later = await stopped(a, ar);
    assert.notEqual(later.buf, av.buf);
    assert.notEqual(later.evaluation, av.evaluation, 'reusing an RPC rid does not reuse an evaluation identity');
    assert.equal((await a.call('scheme-abort-stop', abortArgs)).value, false, 'a stale view cannot abort a reused rid');
    assert.equal((await a.call('debugger-continue-command', [], await receipt(a, later.buf), later.buf)).error, undefined);
    assert.equal((await result(a, ar)).value, '3');
  } finally { a.close(); b.close(); op.close(); }
});

test('a delayed receiptless q cannot abort the next stop in the same backtrace view', async () => {
  const f = await client({ kind: 'frame' }), op = await client();
  try {
    const saved = await f.request({ t: 'call', form: '(error "saved for dismissal")', evaluation: {} });
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(begin (break) (break) 42)', evaluation: {} });
    const first = await stopped(f, rid);
    const oldQ = { t: 'call', rid: f.newRid(), cmd: 'debugger-abort-command', args: [], ctx: {}, buf: first.buf };
    assert.equal((await f.call('debugger-continue', [], await receipt(f, first.buf), first.buf)).value, true);
    const second = await stopped(f, rid);
    const secondDisplay = (await display(f, second.buf)).debugger;
    assert.equal(secondDisplay.rid, second.evaluation);
    assert.equal(second.buf, first.buf);
    assert.notEqual(second.stop, first.stop);
    assert.equal((await f.call('scheme-abort-stop', [second.evaluation, second.buf, second.stop])).value, false,
      'a previous client using the latest notification cannot abort the next stop');
    const secondCtx = debugCtx(secondDisplay);
    assert.equal((await f.call('debugger-show', [], secondCtx, second.buf)).value.buf, second.buf);
    assert.deepEqual((await display(f, second.buf)).debugger, secondDisplay, 'refresh republishes the same receipt');
    assert.equal((await op.call('debugger-show', [], {}, second.buf)).code, 'no_buffer');

    f.send(oldQ);
    const refused = await f.next(m => m.rid === oldQ.rid && (m.t === 'result' || m.t === 'error'));
    assert.match(refused.error?.report ?? refused.msg ?? '', /stop receipt/i, JSON.stringify(refused));
    for (const msg of [
      { t: 'call', cmd: 'debugger-abort', buf: second.buf, args: [(await f.call('debugger-state')).value.current] },
      { t: 'call', cmd: 'debugger-abort', buf: second.buf },
      { ...oldQ, buf: undefined },
    ]) {
      const refused = await f.request(msg);
      assert.match(refused.error?.report ?? refused.msg ?? '', /stop receipt/i, JSON.stringify(refused));
    }
    const primitive = await f.request({ t: 'call', buf: second.buf, form: '(guard (x (else (error-object-message x))) (debugger-abort))' });
    assert.match(primitive.value, /stop receipt/i);

    const errorBuf = (await f.call('scheme-debug-error', [saved.rid])).value.buf;
    const savedDisplay = (await display(f, errorBuf)).debugger;
    assert.equal(savedDisplay.kind, 'saved');
    assert.match((await f.open(errorBuf)).text!, /saved for dismissal/);
    assert.equal((await f.call('debugger-abort-command', [], debugCtx(savedDisplay), errorBuf)).error, undefined);
    assert.equal((await f.open(errorBuf)).error?.code, 'no_buffer');
    assert.equal((await f.call('debugger-abort-command', [], {}, errorBuf)).code, 'no_buffer', 'a retired view cannot fall back to the live stop');
    assert.equal((await f.call('debugger-continue', [], secondCtx, second.buf)).value, true);
    assert.equal((await result(f, rid)).value, '42');

    for (const how of ['interrupt', 'owner abort']) {
      const rid = f.newRid();
      f.send({ t: 'call', rid, form: '(break)', evaluation: {} });
      const { buf } = await stopped(f, rid);
      if (how === 'interrupt') f.send({ t: 'interrupt', rid });
      else assert.equal((await f.call('debugger-abort', [], await receipt(f, buf), buf)).value, 'abort');
      assert.equal((await result(f, rid)).error.condition, how === 'interrupt' ? 'quit' : 'aborted');
    }
  } finally { f.close(); op.close(); }
});

test('abort-stop receipts authorize only one pause, even when the next pause renders identically', async () => {
  const f = await client({ kind: 'frame' }), op = await client();
  try {
    await value(f, '(define repeated-stop-counter 0)');
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: `(let loop ()
      (break)
      (set! repeated-stop-counter (+ repeated-stop-counter 1))
      (if (< repeated-stop-counter 3) (loop) repeated-stop-counter))`, evaluation: {} });

    // Both later trips through the loop enter via the same call site.
    const first = await stopped(f, rid);
    assert.equal((await f.call('debugger-continue', [], await receipt(f, first.buf), first.buf)).value, true);
    const second = await stopped(f, rid);
    const secondDisplay = (await display(f, second.buf)).debugger;
    const secondReceipt = secondDisplay.stop;
    const previous = await f.open(second.buf);
    assert.match(previous.text!, /Debugger stopped: break/);
    assert.equal((await f.call('debugger-continue', [], debugCtx(secondDisplay), second.buf)).value, true);
    const third = await stopped(f, rid);
    const { rid: evaluation, stop: thirdReceipt } = (await display(f, third.buf)).debugger;
    assert.equal(third.buf, second.buf);
    assert.deepEqual(third.loc, second.loc);
    assert.equal((await f.open(third.buf)).text, previous.text);
    assert.match(thirdReceipt, /^[0-9a-f]{32}$/);
    assert.notEqual(thirdReceipt, secondReceipt);

    const abort = (args: unknown[]) => f.call('scheme-abort-stop', args);
    const exact = [evaluation, third.buf, thirdReceipt];
    const forged = (thirdReceipt[0] === '0' ? '1' : '0') + thirdReceipt.slice(1);
    assert.equal((await abort(exact.slice(0, 2))).value, false, 'no receipt means no authority');
    assert.equal((await abort([evaluation, third.buf, forged])).value, false);
    assert.equal((await abort([rid, third.buf, thirdReceipt])).value, false, 'the RPC id is not the evaluation id');
    assert.equal((await abort([evaluation, 'name:*Backtrace 0*', thirdReceipt])).value, false);
    assert.equal((await abort([evaluation, third.buf, secondReceipt])).value, false, 'prior stop on the same evaluation and view');
    assert.equal((await op.call('scheme-abort-stop', exact)).value, false, 'another connection cannot replay the frame’s receipt');
    const [claimed, replayed] = await Promise.all([abort(exact), abort(exact)]);
    assert.equal(claimed.value, true);
    assert.equal(replayed.value, false, 'two requests cannot claim one pause');
    assert.equal((await result(f, rid)).error.condition, 'aborted');
    assert.equal((await abort(exact)).value, false, 'a consumed receipt cannot be replayed');
  } finally { f.close(); op.close(); }
});

test('daemon interrupt and debugger abort unwind once without stepping into cleanup', async () => {
  const f = await client({ kind: 'frame' });
  try {
    await value(f, '(define daemon-cleaned #f)');
    for (const how of ['quit', 'aborted']) {
      await value(f, '(set! daemon-cleaned #f)');
      const rid = f.newRid();
      f.send({ t: 'call', rid, form: '(dynamic-wind (lambda () #f) (lambda () (break)) (lambda () (break) (read-from-minibuffer "Cleanup: ") (set! daemon-cleaned #t)))', evaluation: {} });
      const view = await stopped(f, rid);
      const { rid: evaluation, stop } = (await display(f, view.buf)).debugger;
      const abortArgs = [evaluation, view.buf, stop];
      if (how === 'aborted') assert.equal((await f.call('scheme-abort-stop', abortArgs)).value, true);
      else f.send({ t: 'interrupt', rid });
      const event = await f.next(m => m.rid === rid && (m.t === 'ask' || m.t === 'result' || m.t === 'scheme-stop' && m.stopped));
      assert.equal(event.t, 'ask', 'cleanup reached its blocking point without another stop');
      assert.equal(event.prompt, 'Cleanup: ');
      assert.equal((await f.call('scheme-abort-stop', abortArgs)).value, false, 'the receipt cannot interrupt unwinding');
      f.send({ t: 'interrupt', rid });
      f.send(how === 'quit' ? { t: 'answer', rid, quit: true } : { t: 'answer', rid, value: 'finish cleanup' });
      assert.equal((await result(f, rid)).error.condition, how);
      assert.equal(await value(f, 'daemon-cleaned'), '#t', 'cleanup completed despite a second interrupt while blocked');
    }
  } finally { f.close(); }
});

test('a cyclic daemon live exception settles as its original condition and has a safe saved report', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(begin (break) (let ((v (vector #f))) (vector-set! v 0 v) (raise v)))', evaluation: {} });
    const { buf } = await stopped(f, rid);
    assert.equal((await f.call('debugger-continue-command', [], await receipt(f, buf), buf)).error, undefined);
    const error = await f.next(m => m.rid === rid && (m.t === 'result' || m.t === 'error'));
    assert.equal(error.t, 'result');
    assert.equal(error.error.condition, 'raise');
    assert.match(error.error.report, /^Uncaught exception:/);
    assert.ok(error.error.report.length < 1024);
    const savedBuf = (await f.call('scheme-debug-error', [rid])).value.buf;
    assert.match((await f.open(savedBuf)).text!, /Debugger entered: raise\nUncaught exception:/);
    assert.equal((await f.request({ t: 'call', form: '42', evaluation: {} })).value, '42');
  } finally { f.close(); }
});

test('daemon debugger eval in a caller uses its active lexical shadow and paused dynamics', async () => {
  const f = await client({ kind: 'frame' });
  try {
    await value(f, '(define daemon-debug-param (make-parameter 0)) (define (daemon-debug-inner) (break) 0) (define (daemon-debug-outer x) (let ((x 42)) (+ (daemon-debug-inner) x)))');
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(parameterize ((daemon-debug-param 7)) (daemon-debug-outer 1))', evaluation: {} });
    const { buf } = await stopped(f, rid);
    const ctx = await receipt(f, buf);
    const frames = (await f.call('debugger-frames', [], ctx, buf)).value;
    const frame = frames.find((x: Msg) => x.name === 'daemon-debug-outer');
    assert.equal(frame.locals.x, '42');
    assert.equal((await f.call('debugger-eval', [frame.index, '(list x (daemon-debug-param))'], ctx, buf)).value, '(42 7)');
    const { text } = await f.open(buf);
    const line = text!.indexOf(`  ${frame.index}:  (daemon-debug-outer`);
    assert.ok(line >= 0);
    const evalRid = f.newRid();
    f.send({ t: 'call', rid: evalRid, cmd: 'debugger-eval-in-frame', buf, ctx: { ...ctx, point: line + 3 } });
    assert.equal((await f.next(m => m.t === 'ask' && m.rid === evalRid)).prompt, 'Eval in frame: ');
    f.send({ t: 'answer', rid: evalRid, value: '(begin (set! x (+ 92 (daemon-debug-param))) x)' });
    assert.equal((await result(f, evalRid)).msg, '99');
    assert.equal((await f.call('debugger-continue', [], ctx, buf)).value, true);
    assert.equal((await result(f, rid)).value, '99');
    assert.equal(await value(f, '(daemon-debug-param)'), '0');
  } finally { f.close(); }
});

test('daemon inspector pages large collections, retains parent pages and clips scalars', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const r = await f.request({ t: 'call', form: '(let ((v (make-vector 5000000 0))) (vector-set! v 64 (make-string 2000000 #\\x)) v)', evaluation: { repl: true } });
    assert.equal(r.error, undefined);
    const buf = (await f.call('scheme-inspect-value', [r.rid])).value.buf;
    const first = (await f.open(buf)).text!;
    assert.match(first, /Inspecting a vector of 5000000\n[\s\S]*Page 1 \(n next\)/);
    assert.match(first, /\n  63:/);
    assert.doesNotMatch(first, /\n  64:/);
    assert.ok(first.length < 16 * 1024);
    assert.equal((await f.call('inspector-next-page', [], await receipt(f, buf), buf)).value, true);
    const second = (await f.open(buf)).text!;
    assert.match(second, /Page 2 \(p previous, n next\)/);
    assert.match(second, /\n  64: 64 +"/);
    assert.doesNotMatch(second, /\n  128:/);
    assert.ok(second.length < 16 * 1024);
    assert.equal((await f.call('inspector-enter', [], { ...await receipt(f, buf), point: second.indexOf('  64:') + 3 }, buf)).value, true);
    const scalar = (await f.open(buf)).text!;
    assert.match(scalar, /Inspecting a string of 2000000/);
    assert.ok(scalar.length < 1024);
    assert.equal((await f.call('inspector-pop', [], await receipt(f, buf), buf)).value, true);
    assert.equal((await f.open(buf)).text, second);
    assert.equal((await f.call('inspector-previous-page', [], await receipt(f, buf), buf)).value, true);
    assert.equal((await f.open(buf)).text, first);
  } finally { f.close(); }
});

test('a large live write cannot overflow the daemon’s queue even while the frame is not reading', async () => {
  const f = await client({ kind: 'frame' }), op = await client();
  try {
    await value(op, '(define daemon-output-complete (make-mailbox))');
    f.sock.pause();
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(display (make-string 5000000 (integer->char 0))) (display "not streamed") (mailbox-send! daemon-output-complete #t) 42', evaluation: {} });
    assert.equal(await value(op, '(mailbox-receive! daemon-output-complete 5)'), '#t');
    f.sock.resume();
    let bytes = 0, truncations = 0;
    for (;;) {
      const msg = await f.next(m => m.rid === rid);
      if (msg.t === 'result') { assert.equal(msg.value, '42'); break; }
      assert.equal(msg.t, 'scheme-output');
      bytes += Buffer.byteLength(JSON.stringify(msg));
      if (msg.text.includes('truncated')) truncations++;
      assert.doesNotMatch(msg.text, /not streamed/);
    }
    assert.ok(bytes < 3 * 1024 * 1024);
    assert.equal(truncations, 1);
    assert.equal((await f.request({ t: 'call', form: '(+ 1 2)', evaluation: {} })).value, '3');
  } finally { f.close(); op.close(); }
});

test('the daemon retains and releases the latest successful REPL result independently of source calls', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const first = await f.request({ t: 'call', form: '(vector 42)', evaluation: { repl: true } });
    for (let i = 0; i < 17; i++) assert.equal((await f.request({ t: 'call', form: String(i), evaluation: {} })).value, String(i));
    assert.equal((await f.request({ t: 'call', form: '(error "REPL failed")', evaluation: { repl: true } })).error.condition, 'error');
    const buf = (await f.call('scheme-inspect-value', [first.rid])).value.buf;
    assert.match((await f.open(buf)).text!, /Inspecting a vector of 1[\s\S]*\n  0: +0 +42/);
    const later = await f.request({ t: 'call', form: '(vector 99)', evaluation: { repl: true } });
    assert.equal((await f.call('scheme-inspect-value', [first.rid])).code, 'bad_request');
    assert.equal((await f.call('scheme-release-value', [first.rid])).value, false);
    assert.equal((await f.call('scheme-inspect-value', [later.rid])).value.buf, buf);
    assert.equal((await f.call('scheme-release-value', [later.rid])).value, true);
    assert.equal((await f.call('scheme-inspect-value', [later.rid])).code, 'bad_request');
  } finally { f.close(); }
});

test('daemon definition lookup and documentation use the macro definition source origin', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const file = 'buffer:macro-location.scm';
    const defined = await f.request({ t: 'call', form: '(define-syntax daemon-inc (syntax-rules () ((_ x) (+ x 1))))\n(daemon-inc 41)',
      evaluation: { source: { file, line: 31, col: 5 } } });
    assert.equal(defined.value, '42');
    assert.deepEqual((await f.call('definition-of', ['daemon-inc'])).value, { file, line: 31, col: 5, kind: 'macro' });
    const doc = (await f.call('scheme-documentation', ['daemon-inc'])).value;
    assert.deepEqual([doc.file, doc.line, doc.col], [file, 31, 5]);
    assert.equal((await f.call('find-definition', ['daemon-inc'])).error, undefined);
    assert.deepEqual((await f.next(m => m.t === 'scheme-definition')).loc, { file, line: 31, col: 5 });
  } finally { f.close(); }
});

test('named view actions refuse absent, forged, foreign and stale receipts, and never resume saved errors', async () => {
  const f = await client({ kind: 'frame' }), foreign = await client({ kind: 'frame' });
  try {
    const failed = await f.request({ t: 'call', form: '(error "saved for receipt test")', evaluation: {} });
    const saved = (await f.call('scheme-debug-error', [failed.rid])).value.buf;
    const savedCtx = await receipt(f, saved);
    for (const cmd of ['debugger-step-into', 'debugger-continue-command', 'debugger-restart'])
      assert.match(report(await f.call(cmd, [], savedCtx, saved)), /saved|ended|not suspended/i);
    assert.equal((await f.call('debugger-abort-command', [], savedCtx, saved)).msg, 'Aborted');
    assert.equal((await f.call('scheme-debug-error', [failed.rid])).value.buf, saved);
    const reopened = await receipt(f, saved);
    assert.match(report(await f.call('debugger-abort-command', [], savedCtx, saved)), /stop receipt/i);
    assert.equal((await f.call('debugger-abort-command', [], reopened, saved)).msg, 'Aborted');

    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(begin (break) (break) 17)', evaluation: {} });
    const { buf } = await stopped(f, rid);
    const first = await receipt(f, buf);
    assert.equal((await foreign.call('debugger-step-into', [], first, buf)).code, 'no_buffer');
    assert.match(report(await f.call('debugger-step-over', [], {}, buf)), /stop receipt/i);
    assert.match(report(await f.call('kill-buffer', [buf])), /stop receipt/i);
    const forged = { debugStop: { rid: first.debugStop.rid, stop: '0'.repeat(32) } };
    assert.match(report(await f.call('debugger-continue-command', [], forged, buf)), /stop receipt/i);
    assert.match(report(await f.request({ t: 'call', buf, form: '(debugger-continue)', ctx: first })), /named debugger action/i);
    assert.match(report(await f.call('debugger-continue-command', [], { debugStop: { ...first.debugStop, rid: 'wrong' } }, buf)), /stop receipt/i);
    assert.match(report(await f.call('debugger-restart', [0], first, buf)), /restart/i);
    assert.equal((await f.call('debugger-continue-command', [], first, buf)).msg, 'Continued');
    await stopped(f, rid);
    const second = await receipt(f, buf);
    assert.match(report(await f.call('debugger-step-out', [], first, buf)), /stop receipt/i);
    assert.equal((await f.call('debugger-continue-command', [], second, buf)).msg, 'Continued');
    assert.equal((await result(f, rid)).value, '17');
  } finally { f.close(); foreign.close(); }
});

test('named debugger actions ignore image redefinitions and a late prompt cannot run in the next pause', async () => {
  const f = await client({ kind: 'frame' }), op = await client();
  try {
    await value(op, `(begin
      (define original-daemon-eval-command debugger-eval-in-frame)
      (define original-daemon-locals debugger-locals)
      (define-command (debugger-eval-in-frame) "Replacement" (interactive) (:where 'server) (debugger-continue))
      (set! debugger-locals (lambda args (error "replacement helper ran"))))`);
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(let ((x 5)) (break) (break) x)', evaluation: {} });
    const { buf } = await stopped(f, rid);
    const first = await receipt(f, buf);
    const { text } = await f.open(buf);
    const point = text!.indexOf('\n  0:  (') + 4;
    assert.match((await f.call('debugger-show-locals', [], { ...first, point }, buf)).msg, /x = 5/);
    assert.match(report(await f.call('debugger-show-locals', [], { ...first, point: 1 }, buf)), /stack frame/i);
    const askRid = f.newRid();
    f.send({ t: 'call', rid: askRid, cmd: 'debugger-eval-in-frame', buf, ctx: { ...first, point } });
    assert.equal((await f.next(m => m.rid === askRid && ['ask', 'result', 'error'].includes(m.t))).prompt, 'Eval in frame: ');
    assert.equal((await f.call('debugger-continue', [], first, buf)).value, true);
    await stopped(f, rid);
    const second = await receipt(f, buf);
    assert.equal((await result(f, askRid)).error.condition, 'aborted');
    f.send({ t: 'answer', rid: askRid, value: '(set! x 99)' });
    assert.equal((await f.call('debugger-continue', [], second, buf)).value, true);
    assert.equal((await result(f, rid)).value, '5');
  } finally {
    await op.form('(set! debugger-eval-in-frame original-daemon-eval-command) (set! debugger-locals original-daemon-locals)');
    f.close(); op.close();
  }
});

test('daemon layout only sees its client and current page; its text cannot select or consume a stop', async () => {
  const a = await client({ kind: 'frame' }), b = await client({ kind: 'frame' }), op = await client();
  try {
    const br = b.newRid();
    b.send({ t: 'call', rid: br, form: '(begin (break) 22)', evaluation: {} });
    const bv = await stopped(b, br), bc = await receipt(b, bv.buf);
    await value(op, `(begin
      (define original-daemon-frame-lines %debug-frame-lines)
      (define original-daemon-prompt %debug-prompt)
      (define original-daemon-header %debug-daemon-header)
      (set! %debug-daemon-header (lambda args
        (string-append "999: fabricated header" (string (integer->char #x202e)) "\\n"
                       (apply original-daemon-header args))))
      (set! %debug-prompt (lambda (action) (guard (e (else "Custom frame query: ")) (debugger-continue))))
      (define retained-daemon-page #f)
      (define daemon-layout-state #f)
      (set! %debug-frame-lines
        (lambda (style page)
          (set! daemon-layout-state
            (list (debugger-sessions)
                  (get-buffer ${JSON.stringify(bv.buf.slice(5))})
                  (guard (e (else 'refused-abort)) (debugger-abort))
                  (guard (e (else 'refused-continue)) (debugger-continue))
                  (guard (e (else 'refused-step)) (debugger-step-mode 'into))
                  (if retained-daemon-page
                    (guard (e (else 'stale)) (debugger-page retained-daemon-page))
                    'first)))
          (set! retained-daemon-page page)
          (let* ((lines (original-daemon-frame-lines style page)) (leaf (vector-ref lines 1)))
            (vector-set! lines 1 (vector-ref lines 2))
            (vector-set! lines 2 leaf)
            (vector-set! lines 0 (string-append ") at forged.scm:91" (string (integer->char 8))))
            lines))))`);
    const ar = a.newRid();
    a.send({ t: 'call', rid: ar, form: `(define (daemon-layout-leaf x) (break) (break) x)
(define (daemon-layout-caller y) (list (daemon-layout-leaf 13) y))
(daemon-layout-caller 213)`, evaluation: { source: { file: 'buffer:daemon-layout.scm', line: 1 } } });
    const av = await stopped(a, ar), shown = await display(a, av.buf);
    const aId = (await a.call('debugger-state')).value.current;
    assert.equal(await value(op, 'daemon-layout-state'), `((${aId}) #f refused-abort refused-continue refused-step first)`);
    assert.equal(await value(b, "(guard (e (else 'stale)) (debugger-page retained-daemon-page))"), 'stale');
    const { text } = await a.open(av.buf);
    const leaf = /^  1:  \(daemon-layout-leaf\b[^\n]* at buffer:daemon-layout\.scm:2:\d+$/m.exec(text!);
    const caller = /^  2:  \(daemon-layout-caller\b[^\n]* at buffer:daemon-layout\.scm:3:\d+$/m.exec(text!);
    assert.ok(leaf && caller, `the visible frame numbers, procedures and sources must stay paired:\n${text}`);
    assert.ok(leaf.index < caller.index);
    assert.doesNotMatch(text!, /^ *999:|[\x08\u202e]/m);
    assert.match(text!.slice(shown.point).split('\n', 1)[0], /\) at buffer:daemon-layout\.scm:1:\d+$/);
    assert.match((await a.call('debugger-show-locals', [], debugCtx(shown.debugger, caller.index + 1), av.buf)).msg, /y = 213/);
    const ac = debugCtx(shown.debugger, leaf.index + 1);
    assert.match((await a.call('debugger-show-locals', [], ac, av.buf)).msg, /x = 13/);
    const ask = a.newRid();
    a.send({ t: 'call', rid: ask, cmd: 'debugger-eval-in-frame', buf: av.buf, ctx: ac });
    assert.equal((await a.next(m => m.rid === ask && ['ask', 'result', 'error'].includes(m.t))).prompt, 'Custom frame query: ');
    a.send({ t: 'answer', rid: ask, value: 'x' });
    assert.equal((await result(a, ask)).value, '13');
    assert.equal((await a.call('debugger-continue-command', [], ac, av.buf)).msg, 'Continued');
    await stopped(a, ar);
    const next = await display(a, av.buf), nc = debugCtx(next.debugger);
    assert.equal(await value(op, 'daemon-layout-state'), `((${aId}) #f refused-abort refused-continue refused-step stale)`);

    await value(op, `(set! %debug-frame-lines
      (lambda (style page) (vector "forged\\nextra row")))`);
    assert.equal((await a.call('debugger-show', [], nc, av.buf)).value.buf, av.buf);
    const fallback = await display(a, av.buf), fc = debugCtx(fallback.debugger, 1);
    assert.match((await a.open(av.buf)).text!, /layout unavailable/);
    assert.match(report(await a.call('debugger-show-locals', [], fc, av.buf)), /stack frame/i);
    assert.match(report(await a.call('debugger-continue-command', [], nc, av.buf)), /stop receipt/i);
    assert.equal((await a.call('debugger-continue-command', [], fc, av.buf)).msg, 'Continued');
    assert.equal((await result(a, ar)).value, '(13 213)');
    assert.equal((await b.call('debugger-continue-command', [], bc, bv.buf)).msg, 'Continued');
    assert.equal((await result(b, br)).value, '22');
  } finally {
    await op.form('(set! %debug-frame-lines original-daemon-frame-lines) (set! %debug-daemon-header original-daemon-header) (set! %debug-prompt original-daemon-prompt) (set! retained-daemon-page #f)');
    a.close(); b.close(); op.close();
  }
});

test('daemon backtrace pages cover the stack and actions use the displayed page’s absolute frame', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(define (daemon-deep n) (if (= n 0) (begin (break) 0) (+ 1 (daemon-deep (- n 1))))) (daemon-deep 96)', evaluation: {} });
    const { buf } = await stopped(f, rid);
    const { frames: total } = (await f.call('debugger-state')).value.sessions[0];
    assert.ok(total > 96);
    let view = await display(f, buf);
    const first = debugCtx(view.debugger);
    for (let start = 0; start < total; start += 32) {
      const ctx = debugCtx(view.debugger, view.point + 1);
      const { value: rows } = await f.call('debugger-frames', [], ctx, buf);
      assert.deepEqual(rows.map((r: Msg) => r.index), Array.from({ length: Math.min(32, total - start) }, (_, i) => start + i));
      if (start === 32) {
        assert.match(report(await f.call('debugger-show-locals', [], { ...first, point: view.point + 1 }, buf)), /stop receipt/i);
        assert.equal((await f.call('debugger-eval-in-frame', ['n'], ctx, buf)).value, rows[0].locals.n);
      }
      const next = await f.call('debugger-next-page', [], ctx, buf);
      assert.equal(next.error, undefined);
      if (start + 32 < total) view = await display(f, buf);
      else assert.match(next.msg, /no more/i);
    }
    assert.equal((await f.call('debugger-previous-page', [], debugCtx(view.debugger), buf)).error, undefined);
    const prior = await receipt(f, buf);
    assert.equal((await f.call('debugger-continue-command', [], prior, buf)).msg, 'Continued');
    assert.equal((await result(f, rid)).value, '96');
  } finally { f.close(); }
});

test('a CLI can act only on its own displayed stop, and cannot replay a continue at the next pause', async () => {
  const a = await client(), b = await client();
  try {
    const rid = 'cli-owned-evaluation';
    a.send({ t: 'call', rid, form: '(let ((x 41)) (break) (break) (+ x 1))', evaluation: {} });
    const first = await stopped(a, rid), ctx = await receipt(a, first.buf);
    const { current: thread } = (await a.call('debugger-state')).value;
    const args = [null, thread];
    assert.match(report(await b.call('debugger-continue', args)), /stop receipt/i);
    assert.match(report(await a.call('debugger-continue', args)), /stop receipt/i);
    assert.match(report(await a.call('debugger-continue', args, {}, first.buf)), /stop receipt/i);
    assert.equal((await b.call('debugger-continue', args, ctx, first.buf)).code, 'no_buffer');
    assert.equal((await b.call('debugger-frames', [], ctx, first.buf)).code, 'no_buffer');
    assert.match(report(await a.form(`(debugger-continue #f ${thread})`)), /stop receipt/i);

    // Neither a thread number on the wire nor a raw thread object can spend the pause.
    assert.match(report(await b.call('thread-kill', [thread])), /stop receipt/i);
    const interrupt = `(let find ((ts (all-threads)))
      (if (= (thread-number (car ts)) ${thread})
          (thread-interrupt (car ts) #f)
          (find (cdr ts))))`;
    assert.match(report(await a.form(interrupt)), /stop receipt/i);
    assert.match(await value(b, `(thread-join (make-thread (lambda ()
      (guard (e (else (error-object-message e))) ${interrupt}))) 1)`), /stop receipt/i);

    assert.equal((await a.call('debugger-continue', args, ctx, first.buf)).value, true);
    const second = await stopped(a, rid), nextCtx = await receipt(a, second.buf);
    assert.equal(second.buf, first.buf);
    assert.equal(second.evaluation, first.evaluation);
    assert.match(report(await a.call('debugger-continue', args, ctx, first.buf)), /stop receipt/i);
    assert.equal((await a.call('debugger-eval', [0, 'x'], nextCtx, second.buf)).value, '41');
    assert.equal((await a.call('debugger-continue', args, nextCtx, second.buf)).value, true);
    assert.equal((await result(a, rid)).value, '42');
  } finally { a.close(); b.close(); }
});

test('a host evaluation without an RPC id publishes a usable debugger stop', async t => {
  const local = makeDir(), server = new Server(loadConfig(local.file), makeLog('error'));
  const f = new EditClient(local.cfg.socket, { kind: 'frame' });
  t.after(async () => {
    if (f.sock) f.close();
    await server.stop();
    fs.rmSync(local.root, { recursive: true, force: true });
  });
  await server.start();
  await server.listen();
  await f.connect();
  assert.equal((await f.hello()).t, 'welcome');
  const owner = [...server.clients].find(c => c.cid === f.cid);
  assert.ok(owner);

  let getterCalls = 0;
  const foreignProc = Object.defineProperty(() => false, 'procName', { get() { getterCalls++; return 'getter-name'; } });
  server.L.S.gdef('daemon-foreign-debug-value', foreignProc);
  const live = server.evalForm(owner, '(let ((x 41) (y daemon-foreign-debug-value)) (break) (+ x 1))', {}, undefined, {});
  const shown = await f.next(m => m.t === 'display' && m.buf.startsWith('name:*Backtrace '));
  assert.equal(typeof shown.debugger, 'object', 'a host evaluation without a request id still issues a receipt');
  const ctx = debugCtx(shown.debugger, shown.point + 1);
  const paused = await f.next(m => m.t === 'scheme-stop' && m.stopped && m.buf === shown.buf);
  assert.equal(paused.rid, undefined);
  assert.equal(ctx.debugStop.rid, paused.evaluation);
  const locals = (await f.call('debugger-show-locals', [], ctx, paused.buf)).msg;
  assert.match(locals, /x = 41/);
  assert.match(locals, /y = #<procedure anonymous>/);
  assert.equal(getterCalls, 0, 'rendering a local must not read its custom procedure name');
  assert.equal((await f.call('debugger-continue', [], ctx, paused.buf)).value, true);
  assert.equal((await live).value, '42');
  const cleared = await f.next(m => m.t === 'scheme-stop' && !m.stopped);
  assert.equal(cleared.rid, undefined);
  assert.deepEqual([cleared.evaluation, cleared.buf, cleared.stop], [paused.evaluation, paused.buf, paused.stop]);

  const condition = server.evalForm(owner, "(define (host-recoverable x) (+ x (raise-continuable 'host-condition))) (host-recoverable 1)");
  const trace = await f.next(m => m.t === 'display' && m.debugger?.kind === 'condition');
  const frames = await f.call('debugger-frames', [], debugCtx(trace.debugger), trace.buf);
  assert.equal(frames.value.find((row: Msg) => row.name === 'host-recoverable')?.locals.x, '1');
  assert.equal((await f.call('debugger-continue', [41], debugCtx(trace.debugger), trace.buf)).value, true);
  assert.equal((await condition).value, '42');
});

test('a locals layout cannot retire even a retained backtrace object on edwind', async () => {
  const f = await client({ kind: 'frame' });
  try {
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(let ((x 73)) (break) x)', evaluation: {} });
    const pause = await stopped(f, rid), shown = await display(f, pause.buf);
    const ctx = debugCtx(shown.debugger, shown.point + 1);
    await value(f, `(define close-layout-buffer (get-buffer ${JSON.stringify(pause.buf.slice(5))}))
      (define close-layout-original %debug-local-lines) (define close-layout-hooks 0)
      (define (close-layout-count) (when (eq? (current-buffer) close-layout-buffer)
                                     (set! close-layout-hooks (+ 1 close-layout-hooks))))
      (add-hook! 'kill-buffer-hook 'close-layout-count)
      (define (%debug-local-lines . args)
        (guard (e (else (error-object-message e))) (kill-buffer close-layout-buffer) "closed"))`);
    const reply = await f.call('debugger-show-locals', [], ctx, pause.buf);
    assert.equal(await value(f, 'close-layout-hooks'), '0');
    assert.match(reply.msg ?? '', /layout cannot close/i);
    assert.equal((await f.call('debugger-continue', [], ctx, pause.buf)).value, true);
    assert.equal((await result(f, rid)).value, '73');
  } finally {
    await f.form(`(when (bound? 'close-layout-original)
      (set! %debug-local-lines close-layout-original) (remove-hook! 'kill-buffer-hook 'close-layout-count))`);
    f.close();
  }
});

test('daemon layout uses ordinary vector bounds; an allocation refusal leaves the stop usable', async () => {
  const f = await client({ kind: 'frame' });
  try {
    // Exercise the real allocator with modest inputs. No exhausted heap or timing deadline in this test.
    const probe = `(lambda (n) (guard (e (else -1)) (vector-length (make-vector n #f))))`;
    const expr = '(list (test-vector-bound 4096) (test-vector-bound -1))';
    await value(f, `(define test-vector-bound ${probe})`);
    const ordinary = await value(f, expr);
    assert.equal(ordinary, '(4096 -1)');
    await value(f, `(define vector-layout-prompt %debug-prompt)
      (define (%debug-prompt action) (format "~a" ${expr}))`);
    const rid = f.newRid();
    f.send({ t: 'call', rid, form: '(begin (break) 17)', evaluation: {} });
    const pause = await stopped(f, rid), shown = await display(f, pause.buf);
    const ctx = debugCtx(shown.debugger, shown.point + 1), ask = f.newRid();
    f.send({ t: 'call', rid: ask, cmd: 'debugger-eval-in-frame', buf: pause.buf, ctx });
    assert.equal((await f.next(m => m.rid === ask && ['ask', 'result', 'error'].includes(m.t))).prompt, ordinary);
    f.send({ t: 'answer', rid: ask, value: '12' });
    assert.equal((await result(f, ask)).value, '12');
    assert.equal((await f.call('debugger-continue', [], ctx, pause.buf)).value, true);
    assert.equal((await result(f, rid)).value, '17');
  } finally {
    await f.form(`(when (bound? 'vector-layout-prompt) (set! %debug-prompt vector-layout-prompt))`);
    f.close();
  }
});

test('inspector receipts are private to each CLI and expire on identical redisplay or buffer retirement', async () => {
  const a = await client(), b = await client();
  try {
    await value(a, '(inspect #(17))');
    await value(b, '(inspect #(29))');
    const av = await inspected(a), bv = await inspected(b);
    assert.notEqual(av.buf, bv.buf);
    assert.equal((await b.open(av.buf)).error?.code, 'no_buffer');
    const ac = debugCtx(av.debugger, av.point + 1), bc = debugCtx(bv.debugger, bv.point + 1);
    assert.equal((await b.call('inspector-enter', [], ac, av.buf)).code, 'no_buffer');
    assert.match(report(await b.call('inspector-enter', [], ac, bv.buf)), /stop receipt/i);
    assert.match(report(await a.call('inspector-enter', [], {}, av.buf)), /stop receipt/i);
    const before = (await a.open(av.buf)).ver;
    await value(a, '(inspect #(17))');
    const same = await inspected(a);
    assert.equal(same.buf, av.buf);
    assert.equal((await a.open(same.buf)).ver, before, 'identical text does not bump the buffer version');
    assert.match(report(await a.call('inspector-enter', [], ac, av.buf)), /stop receipt/i);
    assert.equal((await b.call('inspector-enter', [], bc, bv.buf)).value, true);
    assert.equal(await value(b, '(inspector-object)'), '29');
    assert.equal((await a.call('kill-buffer', [av.buf])).value, true);
    assert.equal((await a.call('inspector-enter', [], debugCtx(same.debugger, same.point + 1), av.buf)).code, 'no_buffer');
    await value(a, '(inspect #(17))');
    const reopened = await inspected(a);
    assert.notEqual(reopened.buf, av.buf);
    assert.equal((await a.call('inspector-enter', [], debugCtx(reopened.debugger, reopened.point + 1), reopened.buf)).value, true);
    assert.equal(await value(a, '(inspector-object)'), '17');
  } finally { a.close(); b.close(); }
});

test('daemon inspector layout may reorder host rows but cannot replace or retire its view', async () => {
  const f = await client({ kind: 'frame' });
  try {
    await value(f, '(define inspected-layout-vector (vector 17 29)) (inspect inspected-layout-vector)');
    const { buf } = await inspected(f);
    await value(f, `(define original-inspector-layout %inspector-layout)
      (define retained-inspector (get-buffer ${JSON.stringify(buf.slice(5))}))
      (define inspector-kill-hooks 0) (define inspector-layout-checks #f)
      (define (count-inspector-close)
        (when (eq? (current-buffer) retained-inspector) (set! inspector-kill-hooks (+ inspector-kill-hooks 1))))
      (add-hook! 'kill-buffer-hook 'count-inspector-close)
      (define (%inspector-layout style depth page more? facts)
        (if (= depth 1)
            (begin
              (set! inspector-layout-checks
                (list (inspector-object)
                      (guard (e (else 'refused-close)) (kill-buffer retained-inspector))
                      (guard (e (else 'refused-replace)) (inspect #(123)))))
              (vector-set! inspected-layout-vector 1 43)
              (vector "reversed" (vector 1 0)))
            (original-inspector-layout style depth page more? facts)))`);
    await value(f, '(inspect inspected-layout-vector)');
    const shown = await inspected(f), text = (await f.open(buf)).text!;
    assert.equal(await value(f, 'inspector-layout-checks'), '(#f refused-close refused-replace)');
    assert.equal(await value(f, 'inspector-kill-hooks'), '0');
    assert.match(text.slice(shown.point), /^  1: +1 +29\n  0: +0 +17\n/);
    assert.equal((await f.call('inspector-enter', [], debugCtx(shown.debugger, shown.point + 1), buf)).value, true);
    assert.equal(await value(f, '(inspector-object)'), '29', 'RET follows the exact captured host part visible at point');

    await inspected(f);
    await value(f, '(set! %inspector-layout (lambda args (vector "forged\\n  4: false row" (vector 0 0))))');
    await value(f, '(inspect inspected-layout-vector)');
    const fallback = await inspected(f);
    assert.doesNotMatch((await f.open(buf)).text!, /forged|false row/);
    assert.notEqual((await f.call('inspector-enter', [], debugCtx(fallback.debugger, 1), buf)).value, true);
  } finally {
    await f.form(`(when (bound? 'original-inspector-layout)
      (set! %inspector-layout original-inspector-layout) (remove-hook! 'kill-buffer-hook 'count-inspector-close))`);
    f.close();
  }
});

