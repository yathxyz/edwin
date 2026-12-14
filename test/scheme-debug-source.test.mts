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
  assert.match(S.liveErrorMessage(new S.Raise(proxy, false)), /Uncaught exception: #<object>/);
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

const lexicalFixtures = [
  { kind: 'empty scopes', count: 70, bindings: '' },
  { kind: 'shadowed slots', count: 54, bindings: '(x 0) (y 0) (a 0) (b 0) (c 0)' },
] as const;
function lexicalForm(fixture: typeof lexicalFixtures[number], body = '(break) (+ hidden x y)') {
  const { count, bindings } = fixture;
  return `(let ((hidden 99))
    ${`(let (${bindings}) `.repeat(count)}
      (let ((x 10) (y 11) (a 12) (b 13) (c 14))
        ${body})
    ${')'.repeat(count)})`;
}

for (const mode of ['direct', 'gen'] as const) for (const fixture of lexicalFixtures)
  test(`lexical work is bounded during pause and standalone locals display (${mode}, ${fixture.kind})`, async t => {
    const { Ed, L, EdHost, EdSchemeDev: dev } = freshFrame(mode);
    Ed.boot({ host: EdHost }); await Ed.whenIdle();
    const frame = show(t, Ed, Ed.getBufferCreate('lexical-scope-test.scm'));
    let scopes = 0, slots = 0;
    let captured: { scopes: number; slots: number } | undefined;
    const stepper = Object.getPrototypeOf(L.S.createStepper());
    const pause = stepper.pause;
    stepper.pause = function (reason: unknown, loc: unknown, lexical: any, values: unknown) {
      for (let scope = lexical; scope; scope = scope.parent) {
        const names: Map<unknown, number> = scope.names;
        Object.defineProperty(scope, 'names', { get() { scopes++; return names; } });
        const entries = names[Symbol.iterator].bind(names);
        names[Symbol.iterator] = function* () {
          for (const entry of entries()) { slots++; yield entry; }
          return undefined;
        };
      }
      const result = pause.call(this, reason, loc, lexical, values);
      captured = { scopes, slots };
      return result;
    };
    t.after(() => dev.interrupt());
    const done = Promise.withResolvers<{ printed?: string }>();
    assert.equal(dev.evaluate({ text: lexicalForm(fixture), onResult: done.resolve }), true);
    const trace = frame.sel.buffer;
    assert.equal(trace.mode, 'backtrace-mode');
    scopes = slots = 0;

    function atStop(cmd: string) {
      Ed.setWindowBuffer(trace);
      trace.pt = trace.text.indexOf('  0:');
      Ed.feedKey(`<cmd:${cmd}>`);
      return Ed.whenIdle();
    }
    await atStop('debugger-show-locals');
    const displayed = { scopes, slots, text: Ed.E.echo };
    Ed.readMini = async () => 'hidden';
    await atStop('debugger-inspect-local');
    assert.match(Ed.getBuffer('*Inspector*')?.text ?? '', /^Inspector: 99\n/,
      `explicit inspection still finds an omitted local: ${Ed.E.echo}`);
    await atStop('debugger-continue-command');
    assert.equal((await done.promise).printed, '120');
    const bounded = fixture.bindings ? { scopes: 52, slots: 256 } : { scopes: 64, slots: 5 };
    assert.deepEqual({ captured, displayed: { scopes: displayed.scopes, slots: displayed.slots } },
      { captured: bounded, displayed: bounded });
    assert.equal(displayed.text, 'x = 10; y = 11; a = 12; b = 13; c = 14; …');
  });

test('daemon locals truncate the lexical scan without restricting frame eval or inspection', { timeout: 10000 }, async t => {
  const dir = makeDir();
  let child: Awaited<ReturnType<typeof startEdwind>> | undefined;
  const client = new EditClient(dir.cfg.socket, { kind: 'frame' });
  t.after(async () => {
    client.close();
    if (child) await stopEdwind(child);
    fs.rmSync(dir.root, { recursive: true, force: true });
  });
  child = await startEdwind(dir);
  await client.connect();
  assert.equal((await client.hello()).t, 'welcome');
  const definitions = lexicalFixtures.map((fixture, i) =>
    `(define (scope-test-caller-${i}) ${lexicalForm(fixture, '(+ (scope-test-break) hidden x y)')})`);
  assert.equal((await client.form(`(define (scope-test-break) (break) 0)\n${definitions.join('\n')}`)).error, undefined);
  for (const [i, fixture] of lexicalFixtures.entries()) for (const caller of [false, true]) {
    const rid = client.newRid();
    const input = caller ? `(scope-test-caller-${i})` : lexicalForm(fixture);
    client.send({ t: 'call', rid, form: input, evaluation: {} });
    const { buf, point, debugger: debugStop } = await client.next(m => m.t === 'display' && m.buf.startsWith('name:*Backtrace '));
    const ctx = { debugStop, point: point + 1 };
    const frames = await client.call('debugger-frames', [], ctx, buf);
    const frame = frames.value.find((row: Msg) => row.locals.x === '10');
    assert.ok(frame && (caller ? frame.index > 0 : frame.index === 0),
      `${fixture.kind}, caller=${caller}: ${JSON.stringify(frames.value)}`);
    assert.deepEqual(frame.locals, { x: '10', y: '11', a: '12', b: '13', c: '14' });
    assert.equal(frame.localsTruncated, true);
    const trace = (await client.open(buf)).text!;
    const line = trace.indexOf(`\n  ${frame.index}:`) + 1;
    assert.ok(line > 0);
    const row = { ...ctx, point: line + 1 };
    const locals = await client.call('debugger-show-locals', [], row, buf);
    assert.equal(locals.msg, 'x = 10; y = 11; a = 12; b = 13; c = 14; …');
    assert.equal((await client.call('debugger-eval', [frame.index, 'hidden'], row, buf)).value, '99');
    const inspected = await client.call('debugger-inspect-local', ['hidden'], row, buf);
    assert.equal(inspected.t, 'result');
    assert.equal(inspected.error, undefined);
    assert.equal((await client.call('debugger-continue', [], ctx, buf)).value, true);
    assert.equal((await client.next(m => m.rid === rid && m.t === 'result')).value, '120');
  }
});

for (const mode of ['direct', 'gen'] as const) test(`inspector navigation binds the displayed part, not mutable layout or command text (${mode})`, async t => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const frame = show(t, Ed, Ed.getBufferCreate('inspector-origin'));
  const key = async (k: string, keyboard = true) => { Ed.feedKey(k, keyboard, frame, keyboard); await Ed.whenIdle(); };
  const v = L.S.evalString('(vector 17 42)'), reads: number[] = [];
  Object.defineProperty(v, 1, { get() { reads.push(1); return 42; } });
  L.S.evalString(`(define inspector-layout-original %inspector-layout)
    (define (%inspector-layout . args)
      (let ((layout (apply inspector-layout-original args)))
        (vector "x: run getter for a different part" (vector-ref layout 1))))`);
  L.call('inspect', [v]);
  const b = frame.sel.buffer;
  assert.equal(reads.length, 0, 'building a page may not invoke a getter');
  assert.match(b.text, /0:  0 = 17/);
  b.pt = b.text.indexOf('  1:');
  Object.defineProperty(v, 1, { get() { reads.push(2); return 99; } });
  L.S.evalString(`(define inspector-hostile-ran #f)
    (define-command (inspector-enter) (interactive) (set! inspector-hostile-ran #t))`);
  await key('RET');
  assert.equal(L.get('inspector-hostile-ran'), false);
  const warning = b.text.indexOf('x: run user code');
  assert.ok(warning > 0);
  const initialPoint = b.pt;
  const counterfeit = b.text.indexOf('x: run getter for a different part');
  assert.ok(counterfeit > warning);
  for (const point of [counterfeit + 4, 0]) {
    b.pt = point;
    await key('x');
    assert.equal(reads.length, 0, 'neither the title nor layout help authorizes a getter');
    assert.match(Ed.E.echo, /warning/i);
  }
  assert.equal(frame.sel.buffer, b);
  assert.equal(initialPoint, warning, 'the getter page starts on its host warning');
  Object.defineProperty(v, 1, { get() { reads.push(3); return -1; } });
  b.pt = warning + 4;
  await key('<cmd:inspector-run-explicit>');
  assert.deepEqual(reads, [], 'naming the callback command is not the warned key');
  await key('x');
  assert.deepEqual(reads, [1]);
  assert.match(b.text, /^Inspector: 42\n/);

  L.S.evalString(`(define layout-held (get-buffer "*Inspector*"))
    (define inspector-original inspector-layout-original)
    (define (%inspector-layout . args)
      (guard (e (else #f)) (kill-buffer layout-held))
      (set! held-inspector-page (car (reverse args)))
      (let ((layout (apply inspector-original args)))
        (vector (vector-ref layout 0) (list->vector (reverse (vector->list (vector-ref layout 1)))))))
    (define held-inspector-page #f)`);
  await key('l'); await key('l');
  assert.equal(frame.sel.buffer, b);
  assert.equal(Ed.bufferLive(b), true);
  assert.ok(b.text.indexOf('  1:') < b.text.indexOf('  0:'), 'custom ordering applies to whole records');
  b.pt = b.text.indexOf('  0:');
  await key('RET');
  assert.match(b.text, /^Inspector: 17\n/);
  assert.throws(() => L.S.evalString('(debugger-page held-inspector-page)'), /active debugger page/);
  assert.deepEqual(reads, [1]);
});

for (const mode of ['direct', 'gen'] as const) test(`inspector bounds cyclic nesting and refuses explicit descent at the limit (${mode})`, async t => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const frame = show(t, Ed, Ed.getBufferCreate('inspector-cycle-origin'));
  const key = async (k: string) => { Ed.feedKey(k, true, frame, true); await Ed.whenIdle(); };
  const v = L.call('vector', [false, false]);
  v[0] = v;
  let called = 0;
  Object.defineProperty(v, 1, { get() { called++; return 42; } });
  L.call('inspect', [v]);
  const b = frame.sel.buffer;
  for (let depth = 1; depth < 15; depth++) await key('RET');
  b.pt = b.text.indexOf('  1:');
  await key('RET');
  assert.match(b.text, /^Inspector: property getter\n/);
  assert.match(b.text, /depth limit.*16/i);
  assert.doesNotMatch(b.text, /x: run user code/);
  await key('x');
  assert.equal(called, 0);
  await key('l');
  assert.doesNotMatch(b.text, /depth limit/i);
  await key('RET');
  assert.match(b.text, /depth limit.*16/i);
  const capped = { text: b.text, ver: b.ver };
  await key('RET');
  assert.deepEqual({ text: b.text, ver: b.ver }, capped);
  assert.match(Ed.E.echo, /depth limit/i);
  await key('l');
  assert.doesNotMatch(b.text, /depth limit/i);
});

for (const mode of ['direct', 'gen'] as const) test(`inspector bounds iterator work across pages and sibling visits (${mode})`, async t => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const frame = show(t, Ed, Ed.getBufferCreate('inspector-budget-origin'));
  const key = async (k: string) => { Ed.feedKey(k, true, frame, true); await Ed.whenIdle(); };
  const large = () => new Map(Array.from({ length: 1100 }, (_, i) => [i, i]));
  const v = L.call('vector', [large(), large(), ...Array.from({ length: 64 }, (_, i) => i)]);
  const S = L.S, parts = S.debugParts;
  let visited = 0, pulls = 0;
  S.debugParts = function* (...args: unknown[]) {
    const it = parts(...args);
    for (;;) {
      pulls++;
      const step = it.next();
      if (step.done) return;
      visited++;
      yield step.value;
    }
  };
  L.call('inspect', [v]);
  const b = frame.sel.buffer;
  await key('RET');
  assert.ok(visited >= 128 && visited <= 130, 'render only one page per node with bounded lookahead');
  assert.match(b.text, /^  63:/m);
  await key('n');
  const next = b.text, checked = pulls;
  await key('p'); await key('n');
  assert.equal(b.text, next);
  assert.equal(pulls, checked, 'revisiting a page does not rescan the iterator');
  for (let page = 2; page < 8; page++) await key('n');
  assert.match(b.text, /^  511:/m);
  await key('l');
  const rightRows = 1024 - visited;
  b.pt = b.text.indexOf('  1:');
  await key('RET');
  for (let page = 1; page * 64 < rightRows; page++) await key('n');
  assert.match(b.text, /traversal limit.*1024/i, 'a popped sibling still counts against the traversal limit');
  assert.match(b.text, new RegExp(`^  ${rightRows - 1}:`, 'm'));
  assert.doesNotMatch(b.text, new RegExp(`^  ${rightRows}:`, 'm'));
  assert.equal(visited, 1024);
  const atLimit = b.text, finalPulls = pulls;
  await key('n'); await key('p'); await key('n');
  assert.equal(b.text, atLimit);
  assert.equal(pulls, finalPulls, 'at the cap only cached pages can be revisited');
  await key('l');
  const parent = b.text;
  await key('RET');
  assert.match(Ed.E.echo, /traversal limit.*1024/i);
  assert.equal(b.text, parent, 'exhaustion refuses the descent without replacing the parent');
  assert.equal(pulls, finalPulls, 'entering another sibling at the cap cannot scan its iterator');
  await key('n');
  assert.match(b.text, /^  64:/m, 'the parent can still display its already-captured lookahead');
  assert.doesNotMatch(b.text, /^  65:/m);
  await key('p');
  assert.match(b.text, /^  1:/m);
  assert.equal(pulls, finalPulls);
});

for (const mode of ['direct', 'gen'] as const) test(`a failed explicit inspector action cannot be retried on the same display (${mode})`, async t => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const frame = show(t, Ed, Ed.getBufferCreate('inspector-getter-error-origin'));
  const key = async (k: string) => { Ed.feedKey(k, true, frame, true); await Ed.whenIdle(); };
  const v = L.call('vector', [false]);
  let attempts = 0;
  Object.defineProperty(v, 0, { get() { attempts++; throw new L.S.SchemeError('user-error', 'getter failed'); } });
  L.call('inspect', [v]);
  const b = frame.sel.buffer;
  await key('RET');
  await key('x');
  assert.match(Ed.E.echo, /getter failed/i);
  assert.equal(attempts, 1);
  await key('x');
  assert.equal(attempts, 1, 'the warning was consumed even though its getter threw');
  assert.match(Ed.E.echo, /warning was already used/i);
  await key('l');
  assert.match(b.text, /^  0:  0 = #<getter>$/m);
});

for (const mode of ['direct', 'gen'] as const) test(`inspector of a local retires with its pause (${mode})`, async t => {
  const { Ed, L, EdHost, EdSchemeDev: dev } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  show(t, Ed, Ed.getBufferCreate('inspect-local.scm'));
  const result = Promise.withResolvers<{ value?: number }>();
  dev.evaluate({ text: '(let ((v (vector 17 42))) (break) 9)', onResult: result.resolve });
  t.after(() => dev.interrupt());
  const trace = Ed.E.current; Ed.readMini = async () => 'v';
  Ed.feedKey('v'); await Ed.whenIdle();
  const inspector = Ed.E.current;
  assert.match(inspector.text, /^Inspector: #\(17 42\)/);
  Ed.setWindowBuffer(trace); Ed.feedKey('c'); await Ed.whenIdle();
  assert.equal((await result.promise).value, 9);
  Ed.setWindowBuffer(inspector); Ed.feedKey('RET'); await Ed.whenIdle();
  assert.match(Ed.E.echo, /inspector .*changed|no .*inspector/i);
  assert.equal(L.call('inspector-object', []), false);
});
