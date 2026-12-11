import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise the public gate, not a reconstruction of its statistic or its worker protocol.
function gate(probe: string, dir: string) {
  const r = spawnSync(process.execPath, ['--expose-gc', '--import', new URL('./scheme-bench-probe.mts', import.meta.url).href,
    join(import.meta.dirname, 'scheme-bench.mts'), '3', '--evaluators'], {
    env: { ...process.env, PATH: dir, BENCH_PROBE: probe, BENCH_RECORD: join(dir, 'records') }, encoding: 'utf8',
  }); // PATH omits git: this test is independent of the checkout's optional historical baseline.
  assert.ifError(r.error);
  assert.equal(r.signal, null);
  assert.match(r.stdout, /generator mode \/ direct mode \(geometric mean\)/, r.stderr);
  return r;
}

for (const equal of [true, false]) test(equal ? 'equal CPU totals pass despite uneven off samples and isolated GC'
  : 'the gate charges over-budget work even when concentrated in one repetition', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evaluator-gate-'));
  try {
    const r = gate(equal ? 'equal' : 'over', dir);
    if (equal) {
      type Reading = { isolate: string } & ({ variant: 'on'; size: number }
        | { variant: 'off'; before: number; after: number; us: number });
      const allocated = new Map<string, number>();
      let collections = 0;
      for (const line of readFileSync(join(dir, 'records'), 'utf8').trim().split('\n')) {
        const r: Reading = JSON.parse(line);
        if (r.variant === 'on') allocated.set(r.isolate, r.size);
        else {
          collections++;
          const size = allocated.get(r.isolate);
          // In the forward order, on discards a buffer bigger than the rest of the
          // ArrayBuffer heap. Can off's timed collection take that heap below its size?
          assert.ok(!size || r.before < size || r.after >= size,
            `off's timed GC freed ${r.before - r.after} bytes in ${r.us} µs after on discarded ${size}`);
        }
      }
      assert.ok(allocated.size && collections);
    }
    assert.match(r.stdout, equal ? /shadow stack overhead .*?: 0\.0%/ : /shadow stack overhead .*?: 11\.0%/);
    assert.match(r.stdout, equal ? /100\.00 ms\s+100\.00 ms\s+100\.00 ms\s+0\.0%\s+1\.00x/
      : /111\.00 ms\s+100\.00 ms\s+100\.00 ms\s+11\.0%\s+0\.90x/);
    assert.equal(r.status, equal ? 0 : 1, r.stdout + r.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
