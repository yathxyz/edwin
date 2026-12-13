import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Debugger } from '../server/debug.mts';
import { Scheduler } from '../server/threads.mts';
import { freshFrame } from './frame-runtime.mts';

const opaque = 'Unable to report the Scheme condition';

for (const mode of ['direct', 'gen'] as const) test(`native source reader reports are opaque or genuine (${mode})`, () => {
  const { L } = freshFrame(mode);
  let calls = 0;
  const trap = () => { ++calls; throw new Error('source report touched foreign input'); };
  assert.equal(L.call('%scheme-source-read-error!', [new Proxy({}, { get: trap, getPrototypeOf: trap })]), opaque);
  const error = L.S.readInput(')').error;
  const report = L.call('%scheme-source-read-error!', [error]);
  assert.match(report, /unexpected/i);
  assert.equal(calls, 0);
});

test('daemon live evaluation and debugger reports use owned condition data', async context => {
  const { L, Ed } = freshFrame('gen');
  const S = L.S;
  const log = { info() {} };
  const dbg = new Debugger({ L, Ed, log, buffers: { on() {} } } as any);
  const scheduler = new Scheduler(dbg.server);
  context.after(() => { scheduler.lag.disable(); });
  let header: unknown[] | undefined;
  dbg.showSession = async s => { header = s.header(); return undefined as any; };
  const t = { id: 1, name: 'eval', evaluation: {}, kind: 'command', ts: {}, client: { kind: 'frame', cid: 'test' }, done: new Promise(() => {}) } as any;
  let calls = 0;
  const trap = () => { ++calls; throw new Error('daemon report touched foreign input'); };
  const error = new S.SchemeError('user-error', 'Original');
  for (const key of ['kind', 'message', 'shadow']) Object.defineProperty(error, key, { get: trap });
  for (const [object, kind, report] of [
    [new Proxy(error, { get: trap, getPrototypeOf: trap }), 'error', opaque],
    [error, 'user-error', 'Original'],
    [new S.Raise(23, false), 'raise', 'Uncaught exception: 23'],
  ]) {
    await dbg.onSuspend(t, new S.Suspend(object, false));
    assert.deepEqual(header?.slice(1, 3), [kind, report]);
    const result = scheduler.errorResult(object, t, null, '', t.client);
    assert.equal(result.error?.condition, kind);
    assert.equal(result.error?.report, report);
  }
  assert.equal(calls, 0);
});
