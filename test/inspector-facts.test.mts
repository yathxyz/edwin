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

test('daemon inspector facts ignore proxy traps and defer a vector slot getter across pages', () => {
  const { debugger: debugger_, L: { S } } = server;
  const trap = () => assert.fail('passive inspection touched a foreign proxy');
  const proxy = new Proxy([], { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, ownKeys: trap });
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  for (const value of [proxy, revoked.proxy]) {
    const page = debugger_.describe(value);
    assert.equal(page.explicit, false);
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
  assert.equal(debugger_.describe(token).explicit, true);
  assert.equal(calls, 0);
  assert.equal(debugger_.describeExplicit(token).title(), 'the number 42');
  assert.equal(calls, 1);

  const record = S.evalString('(define-record-type hidden-label (make-hidden-label x) hidden-label? (x hidden-label-x)) (make-hidden-label 9)');
  Object.defineProperty(record.type.fieldNames, '0', { get: trap });
  assert.deepEqual(debugger_.describe(record).parts, [['0', 9]]);
});

test('explicit legacy hook output never advances effectful data while rendering or paging', () => {
  const { debugger: debugger_, L: { S } } = server;
  let reads = 0, calls = 0, childCalls = 0;
  const child = { __inspect() { childCalls++; return { title: 'Child result' }; } };
  const object = {
    get __inspect() {
      reads++;
      return () => ({ title: 'Hook title\n2: forged row', parts: (function* () {
        calls++;
        yield ['child', child];
        for (let i = 1; i < 80; i++) { calls++; yield [`slot ${i}\n`, i]; }
      })() });
    },
  };
  const passive = debugger_.describe(object);
  assert.equal(passive.explicit, true);
  assert.deepEqual(passive.parts, []);
  assert.equal(reads, 0);
  const result = debugger_.describeExplicit(object);
  assert.equal(reads, 1);
  assert.doesNotMatch(result.title(), /\n/);
  assert.match(result.line, /Truncated at 64/);
  assert.equal(result.parts.at(-1)?.[1], 63);
  assert.equal(S.debugText(result.parts[0][1], 64), '#<object>');
  assert.equal(debugger_.describe(result.parts[0][1]).explicit, true);
  result.turn(1);
  assert.equal(result.more, false);
  assert.equal(calls, 64);
  assert.equal(childCalls, 0);
  assert.equal(debugger_.describeExplicit(child).title(), 'Child result');
  assert.equal(childCalls, 1);
});

test('explicit ordinary-object decomposition does not read a getter beyond its cap', () => {
  const { debugger: debugger_ } = server;
  const value = {};
  let reads = 0;
  for (let i = 0; i < 65; i++) Object.defineProperty(value, i, { enumerable: true, get() { reads++; return i; } });
  const passive = debugger_.describe(value);
  assert.equal(passive.explicit, true);
  assert.equal(reads, 0);
  const result = debugger_.describeExplicit(value);
  assert.equal(result.parts.at(-1)?.[1], 63);
  assert.match(result.line, /Truncated at 64/);
  assert.equal(reads, 64);
});

test('only registered host objects expose curated facts, without invoking shadowing getters', async () => {
  const { debugger: debugger_, Ed } = server;
  const trap = () => assert.fail('inspection invoked a host object accessor');
  const buffer = Ed.getBufferCreate('inspection witness');
  const fake = Object.create(Object.getPrototypeOf(buffer), { __inspect: { get: trap } });
  assert.equal(debugger_.describe(fake).explicit, false);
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
  assert.equal(debugger_.describe(thread).explicit, false);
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

test('daemon inspector warns before letting a bound command run a host inspector callback', async t => {
  const f = new EditClient(dir.cfg.socket);
  t.after(() => f.close());
  await f.connect(); assert.equal((await f.hello()).t, 'welcome');
  const inspected = (c: EditClient) => c.next(m => m.t === 'display' && m.debugger?.kind === 'inspector');
  const debugCtx = ({ rid, stop }: Msg, point?: number) => ({ debugStop: { rid, stop }, point });
  const report = (m: Msg) => m.error?.report ?? m.msg ?? '';
  const value = async (c: EditClient, form: string) => assert.equal((await c.form(form)).error, undefined);
  let effects = 0;
  server.L.S.gdef('test-explicit-inspector', { __inspect() {
    effects++;
    return { title: 'inspector callback result', parts: [['answer', 47]] };
  } });
  await value(f, '(inspect (vector test-explicit-inspector))');
  const root = await inspected(f), parent = debugCtx(root.debugger, root.point + 1);
  assert.doesNotMatch((await f.open(root.buf)).text!, /x: run user code/i);
  assert.match(report(await f.call('inspector-run-explicit', [], parent, root.buf)), /warned user code/i);
  assert.equal((await f.call('inspector-enter', [], parent, root.buf)).value, true);
  const child = await inspected(f), current = debugCtx(child.debugger);
  assert.match((await f.open(child.buf)).text!, /x: run user code/i);
  assert.match(report(await f.call('inspector-run-explicit', [], parent, child.buf)), /stop receipt/i);
  assert.match(report(await f.form('(inspector-run-explicit)')), /Use x at the warning/i);
  assert.equal(effects, 0);
  assert.equal((await f.call('inspector-run-explicit', [], current, child.buf)).value, true);
  const output = await inspected(f);
  assert.match((await f.open(output.buf)).text!, /inspector callback result[\s\S]*answer +47/i);
  assert.match(report(await f.call('inspector-run-explicit', [], current, child.buf)), /stop receipt/i);
  assert.equal(effects, 1);
});
