// --import fixture for scheme-bench.test.mts. Run tiny Scheme forms in the real benchmark
// evaluators. Supply known CPU observations; use the real V8 collector for the ownership probe.
import { appendFileSync } from 'node:fs';
import { threadId } from 'node:worker_threads';
import type { Scheme } from './scheme-load.mts';

const equal = process.env.BENCH_PROBE === 'equal';
const cpu = process.threadCpuUsage.bind(process);
let timing = false, ms = 100;
process.threadCpuUsage = start => {
  timing = !start;
  return { user: start ? 1000 * ms : 0, system: 0 };
};

let current: Scheme;
Object.defineProperty(globalThis, 'Scheme', {
  get: () => current,
  set(S: Scheme) {
    current = S;
    const variant = S.mode === 'gen' ? 'gen' : S.shadowStack === true ? 'on' : S.shadowStack === false ? 'off' : 'original';
    const record = (fields: object) => appendFileSync(process.env.BENCH_RECORD!,
      JSON.stringify({ variant, isolate: `${process.pid}:${threadId}`, ...fields }) + '\n');
    let n = 0;
    S.def('%sample', () => {
      if (!timing) return 7;
      if (equal && n === 0 && variant === 'on') {
        global.gc!();
        const garbage = new ArrayBuffer(16 * 1024 * 1024);
        new Uint8Array(garbage)[0] = 77;
        record({ size: garbage.byteLength });
      } else if (equal && n === 0 && variant === 'off') {
        const before = process.memoryUsage().arrayBuffers, start = cpu();
        global.gc!();
        const spent = cpu(start);
        record({ before, after: process.memoryUsage().arrayBuffers, us: spent.user + spent.system });
      }
      // Any six consecutive observations have the same total, regardless of warmup.
      ms = equal && variant === 'off' ? [50, 150][n % 2]
        : !equal && variant === 'on' ? [100, 100, 100, 100, 90, 176][n % 6] : 100;
      n++;
      return 7;
    });
    const sample = S.read('(%sample)'), evalForm = S.evalForm;
    S.evalForm = () => evalForm(sample);
  },
});
