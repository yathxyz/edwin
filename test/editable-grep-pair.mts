// taskset -c CPU node --random-seed=1 --no-concurrent-recompilation test/editable-grep-pair.mts direct|gen BASELINE [CANDIDATE]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const [mode, baseline, candidate = '.'] = process.argv.slice(2);
assert.ok((mode === 'direct' || mode === 'gen') && baseline);
const warmup = Number(process.env.GREP_BENCH_WARMUP ?? 12);
const samples = Number(process.env.GREP_BENCH_SAMPLES ?? 61);
assert.ok(Number.isInteger(warmup) && warmup >= 0 && Number.isInteger(samples) && samples > 0);
const driver = fileURLToPath(new URL('./editable-grep-bench.mts', import.meta.url));
function start(root: string) {
  const child = spawn(process.execPath, [...process.execArgv, driver, mode, 'surface', root], {
    env: { ...process.env, GREP_BENCH_STEP: '1', GREP_BENCH_WARMUP: String(warmup), GREP_BENCH_SAMPLES: String(samples) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return { child, closed, lines, root };
}
const a = start(baseline), b = start(candidate);
const q = (a: number[], p: number) => a.slice().sort((x, y) => x - y)[Math.ceil(a.length * p) - 1];
const pct = (a: number, b: number) => 100 * (b / a - 1);
async function ready(run: typeof a) { assert.equal((await run.lines.next()).value, 'ready', run.root); }
try {
  await Promise.all([ready(a), ready(b)]);
  for (let i = 0; i < warmup + samples; i++) {
    // Alternate AB and BA to balance the order effect, including during warmup.
    for (const run of i % 2 === 0 ? [a, b] : [b, a]) {
      run.child.stdin.write('sample\n');
      // Waiting for the next frontier read also guarantees the other image is parked.
      if (i + 1 < warmup + samples) await ready(run);
      else {
        run.child.stdin.end();
        assert.equal(await run.closed, 0, run.root);
      }
    }
  }
  async function collect(run: typeof a) {
    const rows = new Map<string, number[]>();
    for (let line = await run.lines.next(); !line.done; line = await run.lines.next()) {
      const { label, raw } = JSON.parse(line.value) as { label: string; raw: number[] };
      assert.equal(raw.length, samples, label);
      rows.set(label, raw);
    }
    return rows;
  }
  const [before, after] = await Promise.all([collect(a), collect(b)]);
  assert.ok(before.size && before.size === after.size);
  const round = (n: number) => +n.toFixed(3);
  for (const [label, left] of before) {
    const right = after.get(label);
    assert.ok(right, label);
    const ratios = left.map((v, i) => pct(v, right[i]));
    console.log(JSON.stringify({ mode, label, warmup, n: samples,
      baseMedian: round(q(left, .5)), nextMedian: round(q(right, .5)), medianChangePct: round(pct(q(left, .5), q(right, .5))),
      baseP95: round(q(left, .95)), nextP95: round(q(right, .95)), p95ChangePct: round(pct(q(left, .95), q(right, .95))),
      pairedMedianChangePct: round(q(ratios, .5)), pairedP25ChangePct: round(q(ratios, .25)), pairedP75ChangePct: round(q(ratios, .75)),
      baselineMs: left, candidateMs: right,
    }));
  }
} finally {
  for (const run of [a, b]) if (run.child.exitCode === null) run.child.kill();
}
