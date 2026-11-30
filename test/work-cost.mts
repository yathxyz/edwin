import assert from 'node:assert/strict';

// Compare synchronous work on the same thread. CPU time excludes time descheduled; warm both
// inputs and interleave samples so JIT compilation and garbage collection aren't the baseline.
export function assertCpuScaling(small: () => unknown, large: () => unknown, ratio: number, what: string, repetitions = 1) {
  const sample = (work: () => unknown, count: number, limit = Infinity) => {
    const start = process.threadCpuUsage();
    const elapsed = () => {
      const { user, system } = process.threadCpuUsage(start);
      return user + system;
    };
    for (let i = 0; i < count; i++) {
      work();
      // Stop an already-over-budget sample rather than repeating a quadratic regression.
      if (limit < Infinity && (i === 0 || i % 16 === 15)) {
        const used = elapsed();
        if (used > limit) return used;
      }
    }
    return elapsed();
  };
  // Linux CPU accounting can round brief samples down to zero. Calibrate the sample size
  // before comparing; this is a resolution floor, not a limit on the work under test.
  for (let i = 0; i < 3; i++) { sample(small, 1); sample(large, 1); }
  while (sample(small, repetitions) < 8000) repetitions *= 2;
  let base = Infinity, cost = Infinity;
  for (let i = 0; i < 7; i++) {
    base = Math.min(base, sample(small, repetitions));
    cost = Math.min(cost, sample(large, repetitions, ratio * base));
  }
  assert.ok(cost <= ratio * base, `${what}: ${cost} vs ${base} CPU µs (limit ${ratio}×)`);
}
