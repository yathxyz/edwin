// Node 24: node --random-seed=1 --no-concurrent-recompilation test/markdown-excerpt-cost-bench.mts direct|gen
// Optional EDWIN_ROOT=/path/to/other/tree runs exactly this workload against that editor.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { excerptCostFixture, fences, lines, measureExcerptWork, workloads } from './markdown-excerpt-cost.mts';

const [mode, ...rest] = process.argv.slice(2);
assert.ok((mode === 'direct' || mode === 'gen') && !rest.length, 'expected direct or gen');
const root = process.env.EDWIN_ROOT ?? resolve(import.meta.dirname, '..');
const { startEdwin }: typeof import('./headless.mts') = await import(pathToFileURL(resolve(root, 'test/headless.mts')).href);
const ed = await startEdwin({ mode, workers: false });
assert.equal(ed.L.S.mode, mode);
const fixture = await excerptCostFixture(ed);
console.log(`${mode}: ${lines} lines, ${fences} quoted fences, ${fixture.siblings.length} unrelated excerpts displayed`);

for (const workload of workloads) {
  const name = workload === 'prose' ? 'self-insert after the last fence' : 'comment-line on eight mapped rows';
  const samples: number[] = [];
  let first = 0;
  // First invocation, then four warmups and 21 samples. Restore and verify bytes outside timing.
  for (let i = -5; i < 21; i++) {
    fixture.prepare(workload);
    const version = fixture.source.ver, start = performance.now();
    await fixture.run(workload);
    const ms = performance.now() - start;
    fixture.checkEdit(workload, version);
    await fixture.undo();
    if (i === -5) first = ms;
    if (i >= 0) samples.push(ms);
  }
  samples.sort((a, b) => a - b);
  const ms = (p: number) => samples[Math.ceil(p * samples.length) - 1].toFixed(3);
  console.log(`${name}: first=${first.toFixed(3)}, p50=${ms(0.5)}, p95=${ms(0.95)}, max=${ms(1)} ms`);
  console.log(`${name} work: ${JSON.stringify(await measureExcerptWork(ed, fixture, workload))}`);
  await fixture.undo();
}
