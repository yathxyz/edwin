import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHost, loadEdwin, type Edwin } from './headless.mts';
import type { FakeSocket, Msg } from './edit-client.mts';

// Use the frame evaluator, not edwind's replacement timer primitives.
const host = createHost({ configDir: null, workers: false });
const Ed = loadEdwin(host, { mode: 'gen' });
const { L } = globalThis as unknown as { L: Edwin };
Ed.boot({ host });
await Ed.whenIdle();
const ev = (src: string) => { L.resetOps(); return L.evalText(src); };
const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k); await Ed.whenIdle(); };
const fresh = (name: string) => { const b = Ed.getBufferCreate(name); Ed.setWindowBuffer(b); return b; };
const slice = L.D('test-timer-slice', '', '', () => false);
slice.gen = function* () { yield L.S.PREEMPT; return false; };
const afterDue = () => new Promise<void>(resolve => Ed.deferCommand(resolve));

// Registered before the command yields, so the zero-delay timer is due before its slice resumes.
test('a timer due in a command slice sees the restored buffer and edits in a separate undo step', async () => {
  const b = fresh('timer-command'), temp = Ed.getBufferCreate('timer-temporary');
  ev(`(define timer-ran #f)
      (define timer-ran-in-command #f)
      (define-command (timer-sliced-command)
        (insert "A")
        (with-current-buffer "timer-temporary"
          (run-with-timer 0 #f (lambda (text) (set! timer-ran #t) (goto-char (point-max)) (insert text) (insert "!")) "tick")
          (test-timer-slice)
          (set! timer-ran-in-command timer-ran))
        (insert "B"))
      (set-command-cooperative! 'timer-sliced-command)
      (global-set-key "<f13>" 'timer-sliced-command)`);
  await keys('<f13>');
  assert.equal(ev('timer-ran-in-command'), false, 'the due timer waited for the command');
  assert.equal(temp.text, '');
  assert.equal(b.text, 'ABtick!');
  Ed.undoStep(b); assert.equal(b.text, 'AB');
  Ed.undoStep(b); assert.equal(b.text, '');
});

test('a timer separates the edits before and after it in an Evil insert session', async () => {
  const b = fresh('timer-insert');
  await keys('i', 'a', 'b');
  const done = Promise.withResolvers<void>();
  L.D('test-insert-tick', '', '', () => { done.resolve(); return false; });
  ev('(run-with-timer 0 #f (lambda () (insert "!") (test-insert-tick)))');
  await done.promise;
  await keys('c', 'ESC');
  assert.equal(b.text, 'ab!c');
  for (const expected of ['ab!', 'ab', '']) { Ed.undoStep(b); assert.equal(b.text, expected); }
});

test('a timer further away than setTimeout can wait does not fire at once', async t => {
  const waits: { fn: () => void; ms: number }[] = [], set = globalThis.setTimeout;
  t.after(() => { globalThis.setTimeout = set; });
  ev('(define far-ticks 0)');
  globalThis.setTimeout = ((fn: () => void, ms: number) => { waits.push({ fn, ms }); return waits.length; }) as unknown as typeof setTimeout;
  ev('(define far (run-with-timer 2592000 2592000 (lambda () (set! far-ticks (+ far-ticks 1)))))'); // 30 days
  const limit = 2 ** 31 - 1, rest = 2_592_000_000 - limit;
  for (const round of [0, 1]) {
    assert.deepEqual(waits.map(w => w.ms), [limit]); waits.pop()!.fn();
    assert.deepEqual(waits.map(w => w.ms), [rest]); assert.equal(ev('far-ticks'), round);
    waits.pop()!.fn(); await Ed.whenIdle(); assert.equal(ev('far-ticks'), round + 1);
  }
  waits.pop()!.fn(); globalThis.setTimeout = set;
  const n = Ed.E.timers.size; ev('(cancel-timer far)'); assert.equal(Ed.E.timers.size, n - 1);
});

test('a due timer can be cancelled before delivery; missed repeats do not pile up', async t => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  L.D('test-wait-timer', '', '', () => false).gen = function* () {
    entered.resolve(); yield new L.S.Block(finish.promise, 'test wait'); return false;
  };
  ev(`(define ticks 0) (define cancelled-ticks 0)
      (define-command (wait-for-timer-test) (test-wait-timer) (cancel-timer cancelled))
      (set-command-cooperative! 'wait-for-timer-test)`);
  const command = Ed.runCommand(L.intern('wait-for-timer-test'));
  await entered.promise;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    ev(`(define cancelled (run-with-timer 1 #f (lambda () (set! cancelled-ticks (+ cancelled-ticks 1)))))
        (define repeating (run-with-timer 1 1 (lambda ()
          (set! ticks (+ ticks 1)) (when (= ticks 2) (cancel-timer repeating)))))`);
    t.mock.timers.tick(1000);
    t.mock.timers.tick(5000);
    await Promise.resolve(); // let the parked command loop receive the due timers
    assert.equal(ev('ticks'), 0);
  } finally { finish.resolve(); await command; await afterDue(); }
  assert.equal(ev('cancelled-ticks'), 0);
  assert.equal(ev('ticks'), 1);
  t.mock.timers.tick(1000); await afterDue();
  assert.equal(ev('ticks'), 2);
  t.mock.timers.tick(5000); await afterDue();
  assert.equal(ev('ticks'), 2, 'cancelling inside the repeat prevents the next call');
});

test('a frame timer sends its own undo group; remote edits remain visible across a command yield', async t => {
  const id = 'shared-timer.txt';
  const deliver = (m: Msg) => socket.onmessage!({ data: JSON.stringify(m) });
  const socket: FakeSocket = {
    onopen: null, onmessage: null, onclose: null, onerror: null, close() {},
    send(raw) {
      const m = JSON.parse(raw);
      if (m.t === 'hello') queueMicrotask(() => deliver({ t: 'welcome', proto: 1, writer: 'timer-writer', resume: 'private', boot: 'boot', imageEpoch: 'image', caps: {} }));
      if (m.t === 'open') queueMicrotask(() => {
        deliver({ t: 'snap', rid: m.rid, buf: id, ver: 0, text: '', meta: { file: id, readOnly: false, locals: {} } });
        deliver({ t: 'opened', rid: m.rid, buf: id, ver: 0 });
      });
    },
  };
  const start = Ed.sync.start({ cid: 'local', transport: () => socket });
  t.after(() => Ed.sync.shutdown());
  socket.onopen!(); await start;
  const b = await Ed.sync.open(id); Ed.setWindowBuffer(b);
  L.D('test-peer-edit', '', '', () => {
    setTimeout(() => deliver({ t: 'edits', buf: id, ver: 1, ops: [[0, '', 'P']], by: { kind: 'cli', cid: 'peer' } }), 0);
    return false;
  });
  ev(`(define peer-seen #f)
      (define-command (shared-timer-command)
        (insert "A")
        (test-peer-edit)
        (run-with-timer 0 #f (lambda () (goto-char (point-max)) (insert "!") (insert "!")))
        (test-timer-slice)
        (set! peer-seen (buffer-string))
        (insert "B"))
      (set-command-cooperative! 'shared-timer-command)
      (global-set-key "<f15>" 'shared-timer-command)`);
  await keys('<f15>');
  assert.equal(ev('peer-seen'), 'PA');
  assert.equal(b.text, 'PAB!!');
  assert.deepEqual(b.queue.map((batch: Edwin) => batch.ops.map((op: string[]) => op[2])), [['B'], ['!', '!']]);
  assert.equal(b.queue[0].undo.g, b.inflight.undo.g, 'both command edits use the same group');
  assert.notEqual(b.queue[1].undo.g, b.inflight.undo.g, 'timer edits use a new group');
});
