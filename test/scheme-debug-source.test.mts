import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import { EditClient, makeDir, startEdwind, stopEdwind, transport, type FakeSocket, type Msg } from './edit-client.mts';
import { makeDocument } from './frame-input.mts';
import { freshFrame } from './frame-runtime.mts';

const command = 'debugger-visit-source', unavailable = /Debugger source is unavailable or has changed/;
const form = '(begin (break) 17)', prefix = '; prefix\n  ';

function show(t: TestContext, Ed: any, source: any) {
  const doc = makeDocument(), el = doc.createElement('div');
  doc.body.appendChild(el);
  const frame = Ed.makeFrame(el, { buffer: source, kind: 'card' });
  t.after(() => frame.destroy());
  Ed.selectFrame(frame);
  return frame;
}

for (const mode of ['direct', 'gen'] as const) test(`a local stack row visits only its live source revision (${mode})`, { timeout: 5000 }, async t => {
  const { Ed, L, EdHost, EdSchemeDev: dev } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const b = Ed.getBufferCreate('reopened-source.scm');
  show(t, Ed, b);
  const stop = (bufferText = form) => {
    b.text = prefix + bufferText;
    const done = Promise.withResolvers<{ quit?: boolean }>();
    assert.equal(dev.evaluate({ text: form, buf: b, start: prefix.length, onResult: done.resolve }), true);
    const trace = Ed.E.current;
    assert.equal(trace.mode, 'backtrace-mode');
    return { trace, done: done.promise };
  };
  async function visit(trace: any) {
    Ed.setWindowBuffer(trace);
    trace.pt = trace.text.indexOf('  0:');
    Ed.feedKey(`<cmd:${command}>`);
    await Ed.whenIdle();
  }
  t.after(() => dev.interrupt());
  const first = stop();
  await visit(first.trace);
  assert.equal(Ed.E.current, b);
  assert.equal(b.pt, prefix.length + form.indexOf('(break)'));
  b.text = '; an edit changed the revision\n' + b.text;
  await visit(first.trace);
  assert.equal(Ed.E.current, first.trace);
  assert.match(Ed.E.echo, unavailable);
  dev.interrupt();
  assert.equal((await first.done).quit, true);
  const mismatched = stop(form.replace('17', '19'));
  await visit(mismatched.trace);
  assert.equal(Ed.E.current, mismatched.trace, 'an evaluation context is not necessarily the source read');
  assert.match(Ed.E.echo, unavailable);
  dev.interrupt(); await mismatched.done;

  const second = stop();
  L.call('kill-buffer', [b]);
  const reopened = Ed.getBufferCreate('reopened-source.scm');
  reopened.text = prefix + form;
  await visit(second.trace);
  assert.equal(Ed.E.current, second.trace);
  assert.match(Ed.E.echo, unavailable);
  dev.interrupt();
  assert.equal((await second.done).quit, true);

  const canonical = 'edwin:scm/emacs.scm';
  const impostor = Ed.getBufferCreate(canonical);
  impostor.text = '(not-shipped)\n';
  const [unbound] = L.S.readAll('(still-not-shipped)', canonical);
  const before = Ed.E.current;
  await assert.rejects(dev.visitDebugSource(L.S.sourceLocation(unbound)), unavailable);
  const loc = L.S.sourceLocation(L.get('add-hook!'));
  assert.equal(loc.file, canonical);
  await assert.rejects(dev.visitDebugSource(loc), unavailable, 'installed config is location-only');
  assert.equal(Ed.E.current, before);
});

for (const mode of ['direct', 'gen'] as const) test(`attached source visits use the requesting frame’s receipt, not names or another client’s locations (${mode})`, { timeout: 10000 }, async t => {
  const dir = makeDir(), child = await startEdwind(dir);
  t.after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const { Ed, L, EdSchemeDev: dev } = freshFrame(mode);
  const connect = transport(dir.cfg.socket);
  let socket!: FakeSocket;
  const sync = await Ed.bootServed({ transport: () => socket = connect() });
  t.after(() => sync.shutdown());
  const b = Ed.getBufferCreate('attached-reader-source.scm'), frame = show(t, Ed, b);
  function wire(predicate: (msg: Msg) => boolean): Promise<Msg> {
    return new Promise(resolve => {
      const previous = Ed.hooks.syncBufferState;
      Ed.hooks.syncBufferState = (msg: Msg) => {
        previous?.(msg);
        if (predicate(msg)) { Ed.hooks.syncBufferState = previous; resolve(msg); }
      };
    });
  }
  const text = '(define (test-private-frame-source) (break) 17)\n(test-private-frame-source)';
  async function stop(input = text, buf = b) {
    const done = Promise.withResolvers<{ quit?: boolean }>();
    const paused = wire(m => m.t === 'scheme-stop' && m.stopped);
    if (buf) buf.text = prefix + input;
    assert.equal(dev.evaluate({ text: input, buf: buf ?? undefined, start: buf ? prefix.length : 0, onResult: done.resolve }), true);
    const pause = await paused;
    if (frame.sel.buffer.id !== pause.buf) await new Promise<void>(resolve => {
      const unsubscribe = Ed.onSelectedBufferChange(frame, () => {
        if (frame.sel.buffer.id === pause.buf) { unsubscribe(); resolve(); }
      });
    });
    return { pause, trace: frame.sel.buffer, done: done.promise };
  }
  async function visit(trace: any, changes: boolean) {
    Ed.setWindowBuffer(trace);
    trace.pt = trace.text.lastIndexOf('\n  0:') + 1;
    const reply = wire(m => m.t === 'result' && m.value === true);
    Ed.feedKey(`<cmd:${command}>`);
    await reply; await Ed.whenIdle();
    if (changes) {
      assert.equal(frame.sel.buffer, trace);
      assert.match(Ed.E.echo, unavailable);
    } else {
      assert.equal(frame.sel.buffer, b);
      assert.equal(b.pt, prefix.length + text.indexOf('(break)'));
    }
  }
  const { trace, pause, done } = await stop();
  await visit(trace, false);
  b.text = '; edited\n' + b.text;
  await visit(trace, true);
  dev.interrupt(); assert.equal((await done).quit, true);

  // The caller owns the live job. Closing its separate definition source must
  // invalidate that location without also cancelling the evaluation under test.
  const definition = '(define (test-private-frame-source) (break) 17)';
  b.text = prefix + definition;
  const defined = Promise.withResolvers<{ error?: string }>();
  assert.equal(dev.evaluate({ text: definition, buf: b, start: prefix.length, onResult: defined.resolve }), true);
  assert.equal((await defined.promise).error, undefined);
  const reopenedTest = await stop('(test-private-frame-source)', Ed.getBufferCreate('reader-caller.scm'));
  L.call('kill-buffer', [b]);
  const replacement = Ed.getBufferCreate('attached-reader-source.scm');
  replacement.text = prefix + text;
  await visit(reopenedTest.trace, true);
  const loc = { file: pause.loc.file, line: 2, col: 2 };
  socket.onmessage!({ data: JSON.stringify({ t: 'scheme-source', loc }) });
  await Ed.whenIdle();
  assert.equal(frame.sel.buffer.name, reopenedTest.trace.name, 'legacy debugger messages cannot visit a same-named replacement');
  socket.onmessage!({ data: JSON.stringify({ t: 'scheme-definition', loc }) });
  await Ed.whenIdle();
  assert.equal(frame.sel.buffer, replacement, 'explicit definition lookup still visits by name');
  dev.interrupt(); assert.equal((await reopenedTest.done).quit, true);

  const other = new EditClient(dir.cfg.socket, { kind: 'frame' });
  await other.connect();
  const identity = await other.hello();
  t.after(() => other.close());
  const rid = other.newRid();
  other.send({ t: 'call', rid, form: '(test-private-frame-source)', evaluation: {} });
  const otherPause = await other.next(m => m.t === 'scheme-stop' && m.rid === rid && m.stopped);
  const display = await other.next(m => m.t === 'display' && m.buf === otherPause.buf);
  assert.equal(otherPause.loc.file, pause.loc.file);
  assert.equal(otherPause.loc.binding, undefined, 'a shared definition does not transfer its originating receipt');
  const refused = await other.call(command, [], { point: display.point + 1, debugStop: display.debugger }, display.buf);
  assert.match(refused.error?.report ?? refused.msg, unavailable);
  other.send({ t: 'interrupt', rid });
  await other.next(m => m.t === 'result' && m.rid === rid);

  const forged = other.newRid();
  other.send({ t: 'call', rid: forged, form: form, evaluation: { source: {
    file: pause.loc.file, line: 2, col: 2, binding: pause.loc.binding, token: pause.loc.binding.token,
  } } });
  const forgedPause = await other.next(m => m.t === 'scheme-stop' && m.rid === forged && m.stopped);
  assert.equal(forgedPause.loc.binding.owner, identity.sourceOwner, 'the daemon does not trust a claimed source owner');
  assert.notEqual(forgedPause.loc.binding.owner, pause.loc.binding.owner);
  other.send({ t: 'interrupt', rid: forged });
  await other.next(m => m.t === 'result' && m.rid === forged);

  const sourceName = 'edwin:scm/emacs.scm';
  const impostor = Ed.getBufferCreate(sourceName);
  impostor.text = '(not-daemon-source)';
  assert.equal((await other.form("(breakpoint 'add-hook!)")).error, undefined);
  const shipped = await stop("(add-hook! 'source-test-unused-hook (lambda () #f))", null);
  assert.equal(shipped.pause.loc.file, sourceName);
  Ed.setWindowBuffer(shipped.trace);
  shipped.trace.pt = shipped.trace.text.lastIndexOf('\n  0:') + 1;
  const reply = wire(m => m.t === 'error' || m.t === 'result' && m.error);
  Ed.feedKey(`<cmd:${command}>`);
  const refusal = await reply;
  assert.match(refusal.error?.report ?? refusal.msg, unavailable);
  await Ed.whenIdle();
  assert.equal(frame.sel.buffer, shipped.trace);
  dev.interrupt(); assert.equal((await shipped.done).quit, true);
});

for (const mode of ['direct', 'gen'] as const) test(`debugger pages are bounded reads for one checked layout (${mode})`, () => {
  const { L, EdSchemeDev: dev } = freshFrame(mode), S = L.S;
  const page = (key: unknown) => L.call('debugger-page', [key]);
  let generated = 0, current = true, retained: unknown;
  function* rows() {
    for (let i = 0; i < 1_000_000; i++) {
      generated++;
      yield { fields: [i, 'multi\nline' + 'x'.repeat(300)], children: rows };
    }
  }
  const check = () => { if (!current) throw Error('stop retired'); };
  dev.withDebugPage(rows(), (key: object) => {
    assert.throws(() => page(Object.create(Object.getPrototypeOf(key))), /Invalid/);
    const previous = S.switchTo(new S.ThreadState('different owner'));
    try { assert.throws(() => page(key), /another layout/); } finally { S.switchTo(previous); }
    let [first, next] = page(key);
    assert.equal(first.length, 32);
    assert.equal(generated, 33);
    assert.equal(first[31][0][0], 31);
    assert.equal(first[0][0][1].length, 256);
    assert.doesNotMatch(first[0][0][1], /\n/);
    assert.throws(() => page(key), /Invalid/);
    const [second] = page(next);
    assert.equal(second[0][0][0], 32);
    assert.equal(generated, 65);
    for (let depth = 1; depth <= 8; ++depth) [first, next] = page(first[0][1]);
    assert.equal(first[0][1], false);
    retained = next;
    current = false;
    assert.throws(() => page(next), /retired/);
    current = true;
  }, check);
  assert.throws(() => page(retained), /No active/);
  dev.withDebugPage(rows(), () => assert.throws(() => page(retained), /Invalid/), check);
});

for (const mode of ['direct', 'gen'] as const) test(`preview pages never call getters, proxy traps, record printers or object hooks (${mode})`, () => {
  const { L, EdSchemeDev: dev } = freshFrame(mode), S = L.S;
  let calls = 0;
  const trap = () => { ++calls; throw Error('preview executed inspected code'); };
  const proxy = new Proxy({}, { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, ownKeys: trap });
  const parts = (x: unknown) => Array.from(S.debugParts(x));
  assert.equal(S.debugText(proxy, 64), '#<object>');
  assert.deepEqual(parts(proxy), []);
  assert.deepEqual(parts({ get __inspect() { return trap(); } }), []);
  assert.match(S.liveErrorMessage(new S.Raise(proxy, false), S.debugText), /Uncaught exception: #<object>/);
  assert.throws(() => dev.debugLines(proxy, 1), /Invalid/);
  const vector = L.call('vector', [proxy]);
  Object.defineProperty(vector, '0', { get: trap });
  assert.equal(S.debugText(vector, 64), '#(#<object>)');
  assert.throws(() => dev.debugLines(vector, 1), /Invalid/);
  const pair = S.cons(proxy, false); pair.cdr = pair;
  assert.match(S.debugText(pair, 64), /#<cycle>/);
  const rec = S.evalString(`(begin (define preview-calls 0)
    (define-record-type (sample :printer (lambda args (set! preview-calls (+ 1 preview-calls))))
      (make-sample v) sample? (v sample-v)) (make-sample 17))`);
  assert.equal(S.debugText(rec, 64), '#<record sample>');
  assert.deepEqual(Array.from(parts(rec)[0] as unknown[]), ['v', 17]);
  assert.equal(S.evalString('preview-calls'), 0);
  assert.equal(calls, 0);
});
