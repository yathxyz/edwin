import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { Msg, TestDir, EdwindChild } from './edit-client.mts';

let dir: TestDir, child: EdwindChild;
before(async () => { dir = makeDir(); child = await startEdwind(dir); });
after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });

async function client(kind = 'frame') {
  const c = new EditClient(dir.cfg.socket, { kind });
  await c.connect();
  assert.equal((await c.hello()).t, 'welcome');
  return c;
}
const event = (c: EditClient, rid: string, ...types: string[]) => c.next(m => m.rid === rid && types.includes(m.t));
const result = (c: EditClient, rid: string) => event(c, rid, 'result', 'error');
const ask = (c: EditClient, rid: string) => event(c, rid, 'ask', 'result', 'error');
const display = (c: EditClient) => c.next(m => m.t === 'display' && m.buf.startsWith('name:*Backtrace '));
const context = (d: Msg) => ({ debugStop: d.debugger });
const value = async (c: EditClient, form: string) => {
  const r = await c.form(form);
  assert.equal(r.error, undefined, JSON.stringify(r));
  return r.value;
};

const blockedAssignment = `(dynamic-wind (lambda () #f)
  (lambda () (read-from-minibuffer "Before assignment: ") (set! x 99))
  (lambda () (set! x 98)))`;

test('stepping revokes both kinds of blocked frame eval before either can write to the same activation', async t => {
  const f = await client();
  t.after(() => f.close());
  const rid = f.newRid();
  f.send({ t: 'call', rid, form: '(let ((x 7))\n  (break)\n  (+ x 1))', evaluation: {} });
  const first = await display(f), { buf, point } = first;
  const ctx = context(first);
  const frames = (await f.call('debugger-frames', [], ctx, buf)).value;
  assert.equal(frames[0].locals.x, '7');

  const direct = f.newRid(), interactive = f.newRid(), unwinding = f.newRid();
  f.send({ t: 'call', rid: direct, cmd: 'debugger-eval', args: [0, blockedAssignment], ctx, buf });
  assert.equal((await ask(f, direct)).prompt, 'Before assignment: ');

  f.send({ t: 'call', rid: interactive, cmd: 'debugger-eval-in-frame', ctx: { ...ctx, point: point + 1 }, buf });
  assert.equal((await ask(f, interactive)).prompt, 'Eval in frame: ');
  f.send({ t: 'answer', rid: interactive, value: blockedAssignment });
  assert.equal((await ask(f, interactive)).prompt, 'Before assignment: ');

  f.send({ t: 'call', rid: unwinding, cmd: 'debugger-eval', ctx, buf, args: [0,
    `(dynamic-wind (lambda () #f) (lambda () (read-from-minibuffer "Interrupt me: "))
       (lambda () (read-from-minibuffer "Before cleanup: ") (set! x 97)))`] });
  assert.equal((await ask(f, unwinding)).prompt, 'Interrupt me: ');
  f.send({ t: 'interrupt', rid: unwinding });
  assert.equal((await ask(f, unwinding)).prompt, 'Before cleanup: ');

  assert.equal((await f.call('debugger-step-into', [], ctx, buf)).error, undefined);
  const second = await display(f);
  assert.equal(second.buf, buf);
  assert.notEqual(second.debugger.stop, first.debugger.stop);
  for (const pending of [direct, interactive, unwinding]) {
    f.send({ t: 'answer', rid: pending, value: 'write now' });
    const r = await result(f, pending);
    assert.equal(r.error?.condition, 'aborted', JSON.stringify(r));
  }
  assert.equal((await f.call('debugger-continue', [], context(second), buf)).value, true);
  assert.equal((await result(f, rid)).value, '8', 'neither the old eval nor its Scheme cleanup touched x');
});

test('a prompted restart consumes its stop without revoking its own command', async t => {
  const f = await client();
  t.after(() => f.close());
  const rid = f.newRid();
  f.send({ t: 'call', rid, form: '(restart-case (error "choose a restart") (resume () 42))' });
  const d = await display(f), ctx = context(d);
  const state = (await f.call('debugger-state')).value;
  const index = state.sessions[0].restarts.findIndex((r: Msg) => r.name === 'resume');
  assert.ok(index >= 0);
  const restart = f.newRid();
  f.send({ t: 'call', rid: restart, cmd: 'debugger-restart', ctx, buf: d.buf });
  assert.equal((await ask(f, restart)).prompt, 'Restart number: ');
  f.send({ t: 'answer', rid: restart, value: String(index) });
  assert.equal((await result(f, restart)).msg, 'Invoked restart resume');
  assert.equal((await result(f, rid)).value, '42');
});

test('dismissing a saved backtrace revokes an eval blocked on that view', async t => {
  const f = await client();
  t.after(() => f.close());
  await value(f, '(define stop-work-saved-write #f)');
  const saved = await f.request({ t: 'call', form: '(+ 1 (car 7))', evaluation: {} });
  assert.equal(saved.error?.condition, 'wrong-type-argument');
  const shown = await f.call('scheme-debug-error', [saved.rid]);
  const d = await display(f), ctx = context(d);
  assert.equal(d.buf, shown.value.buf);

  const evalRid = f.newRid();
  f.send({ t: 'call', rid: evalRid, cmd: 'debugger-eval', ctx, buf: d.buf, args: [0,
    '(begin (read-from-minibuffer "Saved frame eval: ") (set! stop-work-saved-write #t))'] });
  assert.equal((await ask(f, evalRid)).prompt, 'Saved frame eval: ');
  assert.equal((await f.call('debugger-abort-command', [], ctx, d.buf)).msg, 'Aborted');
  f.send({ t: 'answer', rid: evalRid, value: 'write now' });
  assert.equal((await result(f, evalRid)).error?.condition, 'aborted');
  assert.equal(await value(f, 'stop-work-saved-write'), '#f');
});

test('disconnect revokes a non-prompting frame eval even without a logical editor frame', async t => {
  const f = await client(), ctl = await client('cli');
  t.after(() => { f.close(); ctl.close(); });
  await value(ctl, `(define stop-work-entered (make-mailbox))
    (define stop-work-disconnected (make-mailbox))
    (define stop-work-gate (make-mailbox))
    (define stop-work-disconnect-write #f)`);
  const rid = f.newRid();
  f.send({ t: 'call', rid, evaluation: {}, form: `(dynamic-wind (lambda () #f)
    (lambda () (break)) (lambda () (mailbox-send! stop-work-disconnected #t)))` });
  const d = await display(f);
  f.send({ t: 'call', rid: f.newRid(), frame: undefined, cmd: 'debugger-eval', ctx: context(d), buf: d.buf, args: [0,
    `(begin (mailbox-send! stop-work-entered (current-thread)) (mailbox-receive! stop-work-gate)
       (set! stop-work-disconnect-write #t))`] });
  assert.equal(await value(ctl, '(define stop-work-child (mailbox-receive! stop-work-entered 2 #f)) (thread? stop-work-child)'), '#t');
  f.close();
  assert.equal(await value(ctl, '(mailbox-receive! stop-work-disconnected 2 #f)'), '#t');
  await value(ctl, '(mailbox-send! stop-work-gate #t)');
  assert.equal((await ctl.form('(thread-join stop-work-child 2)')).error?.condition, 'thread-cancelled');
  assert.equal(await value(ctl, 'stop-work-disconnect-write'), '#f');
});
