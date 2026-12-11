// Node 24: node --random-seed=1 --no-concurrent-recompilation test/compile-view-bench.mts direct|gen
import assert from 'node:assert/strict';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc } from './fake-proc.mts';

const mode = process.argv[2]; assert.ok(mode === 'direct' || mode === 'gen');
const { Ed, EdHost: host, L } = freshFrame(mode), proc = fakeProc(); host.proc = proc;
const ended = Promise.withResolvers<void>(), spawn = proc.spawn;
proc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
  on(kind, data); if (kind === 'exit' && argv[0] === 'sh') ended.resolve();
});
Ed.boot({ host }); await Ed.whenIdle();
const count = 100_000, warmup = 10, samples = 100, pageRows = 64;
const stream = await Ed.callWithEditorIO(L.intern('view-stream-open'), [Ed.E.current, [L.intern('compile'), `seq 1 ${count}`]]);
const page = () => Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, pageRows, 4]);
try {
  let lines = (await page())[0].length; await ended.promise; // settled producer: excludes shell startup and pipe waits
  const times: number[] = [];
  for (let i = -warmup; i < samples; i++) {
    const begin = performance.now(), [rows, more] = await page(), ms = performance.now() - begin;
    assert.ok(rows.length && rows.length <= pageRows && more);
    for (const [, , data] of rows) assert.equal(data[1], String(++lines));
    if (i >= 0) times.push(ms);
  }
  times.sort((a, b) => a - b);
  console.log(JSON.stringify({ mode, event: 'view-stream-next (compile)', lines: count, pageRows, warmup, samples, p95ms: +times[Math.ceil(samples * 0.95) - 1].toFixed(3) }));
} finally { L.call('view-stream-close!', [stream]); }
