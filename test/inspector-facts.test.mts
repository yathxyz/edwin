import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Server, loadConfig, makeLog } from '../server/main.mts';
import { EditClient, makeDir, type Msg } from './edit-client.mts';

const dir = makeDir();
const server = new Server(loadConfig(dir.file), makeLog('error'));
before(async () => { await server.start(); await server.listen(); });
after(async () => {
  try { await server.stop(); } finally { fs.rmSync(dir.root, { recursive: true, force: true }); }
});

const inspected = (c: EditClient) => c.next(m => m.t === 'display' && m.debugger?.kind === 'inspector');
const debugCtx = ({ rid, stop }: Msg, point?: number) => ({ debugStop: { rid, stop }, point });
const at = (m: Msg, offset = m.point) => debugCtx(m.debugger, offset + 1);
const report = (m: Msg) => m.error?.report ?? m.msg ?? '';
const value = async (c: EditClient, form: string) => assert.equal((await c.form(form)).error, undefined);
const action = (c: EditClient, name: string, m: Msg, offset = m.point) => c.call(`inspector-${name}`, [], at(m, offset), m.buf);

test('daemon inspector facts ignore proxy traps and defer a vector slot getter across pages', () => {
  const { debugger: debugger_, L: { S } } = server;
  const trap = () => assert.fail('passive inspection touched a foreign proxy');
  const proxy = new Proxy([], { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, ownKeys: trap });
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  for (const value of [proxy, revoked.proxy]) {
    const page = debugger_.describe(value);
    assert.equal(page.explicit, undefined);
    assert.deepEqual(page.parts, []);
    assert.equal(page.title(), '#<object>');
  }
  const map = new Map([[proxy, true]]);
  Object.defineProperty(map, Symbol.iterator, { get: trap });
  Object.defineProperty(map, 'size', { get: trap });
  assert.deepEqual(debugger_.describe(map).parts, [['#<object>', true]]);

  const vector = S.evalString('(make-vector 66 #f)');
  let calls = 0;
  Object.defineProperty(vector, '64', { get() { calls++; return 42; } });
  const page = debugger_.describe(vector);
  assert.equal(page.title(), 'a vector of 66');
  assert.equal(page.more, true);
  assert.equal(page.parts.at(-1)?.[0], '63');
  page.turn(1);
  assert.equal(page.parts[0][0], '64');
  const token = page.parts[0][1];
  assert.equal(S.debugText(token, 64), '#<getter>');
  const getter = debugger_.describe(token).explicit;
  assert.ok(getter);
  assert.equal(calls, 0);
  assert.equal(getter().title(), 'the number 42');
  assert.equal(calls, 1);

  const record = S.evalString('(define-record-type hidden-label (make-hidden-label x) hidden-label? (x hidden-label-x)) (make-hidden-label 9)');
  Object.defineProperty(record.type.fieldNames, '0', { get: trap });
  assert.deepEqual(debugger_.describe(record).parts, [['0', 9]]);
});

test('explicit legacy hook output never advances effectful data while rendering or paging', () => {
  const { debugger: debugger_, L: { S } } = server;
  let calls = 0, childCalls = 0;
  const child = { __inspect() { childCalls++; return { title: 'Child result' }; } };
  const object = {
    __inspect() {
      return { title: 'Hook title\n2: forged row', parts: (function* () {
        calls++;
        yield ['child', child];
        for (let i = 1; i < 80; i++) { calls++; yield [`slot ${i}\n`, i]; }
      })() };
    },
  };
  const passive = debugger_.describe(object);
  assert.ok(passive.explicit);
  assert.deepEqual(passive.parts, []);
  assert.equal(calls, 0);
  const result = passive.explicit();
  assert.doesNotMatch(result.title(), /\n/);
  assert.match(result.line, /Truncated at 64/);
  assert.equal(result.parts.at(-1)?.[1], 63);
  assert.equal(S.debugText(result.parts[0][1], 64), '#<object>');
  assert.ok(debugger_.describe(result.parts[0][1]).explicit);
  result.turn(1);
  assert.equal(result.more, false);
  assert.equal(calls, 64);
  assert.equal(childCalls, 0);
  assert.equal(debugger_.describe(child).explicit!().title(), 'Child result');
  assert.equal(childCalls, 1);
  const unsafeIterator = { get [Symbol.iterator]() { return assert.fail('an unrelated iterator getter ran'); } };
  assert.deepEqual(debugger_.describe({ __inspect: () => ({ parts: unsafeIterator }) }).explicit!().parts, []);
});

test('ordinary objects without hooks do not enumerate fields or authorize a callback', () => {
  const { debugger: debugger_ } = server;
  const value = {};
  let reads = 0;
  for (let i = 0; i < 65; i++) Object.defineProperty(value, i, { enumerable: true, get() { reads++; return i; } });
  const passive = debugger_.describe(value);
  assert.equal(passive.explicit, undefined);
  assert.deepEqual(passive.parts, []);
  assert.equal(reads, 0);
});

test('only registered host objects expose curated facts, without invoking shadowing getters', async () => {
  const { debugger: debugger_, Ed } = server;
  const trap = () => assert.fail('inspection invoked a host object accessor');
  const buffer = Ed.getBufferCreate('inspection witness');
  const fake = Object.create(Object.getPrototypeOf(buffer), { __inspect: { get: trap } });
  assert.equal(debugger_.describe(fake).explicit, undefined);
  assert.deepEqual(debugger_.describe(fake).parts, []);
  Object.defineProperties(buffer, {
    name: { configurable: true, get: trap }, pt: { configurable: true, get: trap }, file: { configurable: true, get: trap },
  });
  try {
    const page = debugger_.describe(buffer);
    assert.equal(page.title(), 'the buffer inspection witness');
    assert.equal(new Map(page.parts).get('size'), 0);
    assert.equal(new Map(page.parts).get('point'), 1);
  } finally { delete buffer.name; delete buffer.pt; delete buffer.file; }

  const thread = server.threads.spawn(function* () { return true; }, { name: 'inspection witness' });
  const state = Object.getOwnPropertyDescriptor(thread, 'state')!;
  Object.defineProperty(thread, 'state', { configurable: true, get: trap });
  try {
    const page = debugger_.describe(thread);
    assert.match(page.title(), /the thread \d+ \(inspection witness\)/);
    assert.equal(new Map(page.parts).get('id'), thread.id);
  } finally { Object.defineProperty(thread, 'state', state); }
  await thread.done;
  assert.equal(debugger_.describe(thread).explicit, undefined);
  assert.deepEqual(debugger_.describe(thread).parts, []);

  const client = new EditClient(dir.cfg.socket, { kind: 'frame' });
  try {
    await client.connect();
    assert.equal((await client.hello()).t, 'welcome');
    const owner = [...server.clients].find(c => c.cid === client.cid);
    assert.ok(owner);
    const device = Object.getOwnPropertyDescriptor(owner, 'device')!;
    Object.defineProperty(owner, 'device', { configurable: true, get: trap });
    try {
      const page = debugger_.describe(owner);
      assert.match(page.title(), /the client .* \(frame\)/);
      assert.equal(new Map(page.parts).get('cid'), client.cid);
    } finally { Object.defineProperty(owner, 'device', device); }
  } finally { client.close(); }
});

test('daemon inspector authorizes x only on the host warning and consumes its operation once', async t => {
  const f = new EditClient(dir.cfg.socket);
  t.after(() => f.close());
  await f.connect(); assert.equal((await f.hello()).t, 'welcome');
  let effects = 0;
  server.L.S.gdef('test-explicit-inspector', { __inspect() {
    effects++;
    return { title: 'inspector callback result', parts: [['answer', 47]] };
  } });
  const { S } = server.L, original = S.gref('%inspector-layout');
  t.after(() => S.gdef('%inspector-layout', original));
  await value(f, `(let ((layout %inspector-layout))
    (set! %inspector-layout
      (lambda (style depth page more facts)
        (vector "x: run user code for part B" (vector-ref (layout style depth page more facts) 1)))))`);
  await value(f, '(inspect (vector test-explicit-inspector))');
  const root = await inspected(f), parent = debugCtx(root.debugger, root.point + 1);
  assert.doesNotMatch((await f.open(root.buf)).text!, /^x: run user code to inspect this value/m);
  assert.match(report(await f.call('inspector-run-explicit', [], parent, root.buf)), /warned user code/i);
  assert.equal((await f.call('inspector-enter', [], parent, root.buf)).value, true);
  const child = await inspected(f), current = at(child), text = (await f.open(child.buf)).text!;
  assert.match(text.slice(child.point), /^x: run user code to inspect this value/);
  assert.match(report(await f.call('inspector-run-explicit', [], parent, child.buf)), /stop receipt/i);
  const forgery = text.indexOf('x: run user code for part B');
  assert.ok(forgery > child.point);
  for (const point of [undefined, 1, forgery + 1])
    assert.match(report(await f.call('inspector-run-explicit', [], debugCtx(child.debugger, point), child.buf)), /warning row/i);
  assert.match(report(await f.form('(inspector-run-explicit)')), /Use x at the warning/i);
  assert.equal(effects, 0);
  const attempts = await Promise.all([action(f, 'run-explicit', child), action(f, 'run-explicit', child)]);
  assert.equal(attempts.filter(x => x.value === true).length, 1);
  assert.match(report(attempts.find(x => x.value !== true)!), /stop receipt|already been run/i);
  const output = await inspected(f);
  assert.match((await f.open(output.buf)).text!, /inspector callback result[\s\S]*answer +47/i);
  assert.match(report(await f.call('inspector-run-explicit', [], current, child.buf)), /stop receipt/i);
  assert.equal(effects, 1);
  assert.equal((await action(f, 'pop', output)).value, true);
  const fresh = await inspected(f);
  assert.match((await f.open(fresh.buf)).text!.slice(fresh.point), /^x: run user code to inspect this value/);
  assert.match(report(await action(f, 'run-explicit', child)), /stop receipt/i);
  assert.equal((await action(f, 'run-explicit', fresh)).value, true);
  await inspected(f);
  assert.equal(effects, 2, 'a new key on a newly published warning is a separate choice');

  S.gdef('test-failing-inspector', { __inspect() {
    effects++;
    throw new S.SchemeError('user-error', 'failed inspector callback');
  } });
  await value(f, '(inspect test-failing-inspector)');
  const failing = await inspected(f);
  assert.match(report(await action(f, 'run-explicit', failing)), /failed inspector callback/);
  const failed = await inspected(f);
  assert.doesNotMatch((await f.open(failed.buf)).text!, /^x: run user code to inspect this value/m);
  assert.match(report(await action(f, 'run-explicit', failing)), /stop receipt/i);
  assert.match(report(await action(f, 'run-explicit', failed)), /warning row/i);
  assert.equal(effects, 3);
});

test('daemon inspector executes the captured method or accessor despite a descriptor swap', async t => {
  const f = new EditClient(dir.cfg.socket);
  t.after(() => f.close());
  await f.connect(); assert.equal((await f.hello()).t, 'welcome');
  const { S } = server.L;
  const trap = () => assert.fail('an unwarned function or property ran');
  let hookCalls = 0, accessorCalls = 0, entries = 0;
  class Host {
    __inspect() {
      assert.equal(this, host);
      hookCalls++;
      return { title: 'original method', get lines() { return trap(); }, parts: (function* () {
        while (true) { entries++; yield ['entry', entries]; }
      })() };
    }
  }
  const host = new Host();
  Object.defineProperty(host, 'enumerable-getter', { enumerable: true, get: trap });
  S.gdef('test-swapped-inspector', host);
  await value(f, '(inspect test-swapped-inspector)');
  const method = await inspected(f);
  Object.defineProperty(host, '__inspect', { configurable: true, get() {
    assert.equal(this, host);
    accessorCalls++;
    return trap;
  } });
  assert.equal((await action(f, 'run-explicit', method)).value, true);
  const output = await inspected(f);
  assert.match((await f.open(output.buf)).text!, /original method[\s\S]*Truncated at 64 entries/);
  assert.equal((await action(f, 'next-page', output)).value, true);
  await inspected(f);
  assert.deepEqual({ hookCalls, accessorCalls, entries }, { hookCalls: 1, accessorCalls: 0, entries: 64 });

  await value(f, '(inspect test-swapped-inspector)');
  const accessor = await inspected(f);
  Object.defineProperty(host, '__inspect', { get: trap });
  assert.equal((await action(f, 'run-explicit', accessor)).value, true);
  const result = await inspected(f);
  assert.match((await f.open(result.buf)).text!, /^Inspecting an anonymous procedure/);
  assert.deepEqual({ hookCalls, accessorCalls, entries }, { hookCalls: 1, accessorCalls: 1, entries: 64 });

  Object.defineProperty(host, '__inspect', { value: false });
  await value(f, '(inspect test-swapped-inspector)');
  const opaque = await inspected(f);
  assert.doesNotMatch((await f.open(opaque.buf)).text!, /^x: run user code/m);
  assert.match(report(await action(f, 'run-explicit', opaque)), /warning row/i);
});

test('daemon inspector bounds a cyclic path and refuses a callback at the depth limit', async t => {
  const f = new EditClient(dir.cfg.socket);
  t.after(() => f.close());
  await f.connect(); assert.equal((await f.hello()).t, 'welcome');
  let calls = 0;
  const cycle: unknown[] = [];
  cycle.push(cycle, { __inspect() { calls++; } });
  server.L.S.gdef('test-cyclic-inspector', cycle);
  await value(f, '(inspect test-cyclic-inspector)');
  let shown = await inspected(f);
  for (let depth = 1; depth < 16; depth++) {
    assert.equal((await action(f, 'enter', shown)).value, true);
    shown = await inspected(f);
  }
  assert.match((await f.open(shown.buf)).text!, /Inspector depth limit reached \(16 levels\)/i);
  assert.match(report(await action(f, 'enter', shown)), /depth limit/i);
  assert.equal((await action(f, 'pop', shown)).value, true);
  const parent = await inspected(f);
  const hook = (await f.open(parent.buf)).text!.indexOf('  1:');
  assert.ok(hook >= 0);
  assert.equal((await action(f, 'enter', parent, hook)).value, true);
  const limited = await inspected(f), text = (await f.open(limited.buf)).text!;
  assert.match(text, /Inspector depth limit reached \(16 levels\)/i);
  assert.doesNotMatch(text, /^x: run user code/m);
  assert.match(report(await action(f, 'run-explicit', limited)), /depth limit/i);
  assert.equal(calls, 0);
});

test('daemon inspector shares its list traversal budget across sibling visits and preserves cached pages', async t => {
  const f = new EditClient(dir.cfg.socket);
  t.after(() => f.close());
  await f.connect(); assert.equal((await f.hello()).t, 'welcome');
  const { S } = server.L;
  const list = (start: number) => {
    let tail = S.NIL;
    for (let i = 639; i >= 0; i--) tail = S.cons(start + i, tail);
    return tail;
  };
  S.gdef('test-bounded-inspector', [list(0), list(1000)]);
  await value(f, '(inspect test-bounded-inspector)');
  const root = await inspected(f);
  const act = async (name: string, m: Msg, offset?: number) => {
    assert.equal((await action(f, name, m, offset)).value, true);
    return inspected(f);
  };
  let shown = await act('enter', root);
  for (let page = 1; page < 8; page++) shown = await act('next-page', shown);
  assert.match((await f.open(shown.buf)).text!, /^  511:511 +511$/m);
  const parent = await act('pop', shown), sibling = (await f.open(parent.buf)).text!.indexOf('  1:');
  assert.ok(sibling >= 0);
  shown = await act('enter', parent, sibling);
  for (let page = 1; page < 8; page++) shown = await act('next-page', shown);
  const capped = (await f.open(shown.buf)).text!;
  assert.match(capped, /Inspector traversal limit reached \(1024 parts\)/i);
  assert.match(capped, /^  508:508 +1508$/m);
  assert.doesNotMatch(capped, /^  509:/m);
  assert.match(report(await action(f, 'enter', shown)), /traversal limit/i);
  shown = await act('next-page', shown);
  assert.equal((await f.open(shown.buf)).text, capped);
  shown = await act('previous-page', shown);
  assert.match((await f.open(shown.buf)).text!, /^  384:384 +1384$/m);
  shown = await act('next-page', shown);
  assert.equal((await f.open(shown.buf)).text, capped);
  shown = await act('pop', shown);
  assert.match((await f.open(shown.buf)).text!, /^Inspecting a vector of 2/);
});

test('daemon saved-error inspector can run a warned hook without resuming the error', async t => {
  const f = new EditClient(dir.cfg.socket);
  t.after(() => f.close());
  await f.connect(); assert.equal((await f.hello()).t, 'welcome');
  let calls = 0;
  server.L.S.gdef('test-saved-inspector', { __inspect() {
    calls++;
    return { title: 'inspected saved local' };
  } });
  const failed = await f.request({ t: 'call', evaluation: {},
    form: '(define (test-saved-local x) (+ 1 (car x))) (test-saved-local test-saved-inspector)' });
  assert.equal(failed.error.condition, 'wrong-type-argument');
  const saved = await f.call('scheme-debug-error', [failed.rid]);
  const trace = await f.next(m => m.t === 'display' && m.buf === saved.value.buf && m.debugger);
  const row = (await f.open(trace.buf)).text!.search(/^  \d+:  \(test-saved-local/m);
  assert.ok(row >= 0);
  assert.equal((await f.call('debugger-inspect-local', ['x'], at(trace, row), trace.buf)).error, undefined);
  const warning = await inspected(f);
  assert.match((await f.open(warning.buf)).text!.slice(warning.point), /^x: run user code/);
  assert.equal((await action(f, 'run-explicit', warning)).value, true);
  assert.match((await f.open((await inspected(f)).buf)).text!, /inspected saved local/);
  assert.equal(calls, 1);
  assert.match(report(await f.call('debugger-continue-command', [], at(trace), trace.buf)), /saved backtrace cannot be resumed/i);
});
