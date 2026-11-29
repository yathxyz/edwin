// node test/fuzzy-bench.mts — real Node worker, 100,000 path candidates, one persistent snapshot.
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

await startEdwin({ workers: true });
const P = Reflect.get(globalThis, 'EdPool');
P.setSize(1);
const dirs = ['modules', 'packages', 'plugins', 'libraries', 'examples', 'tools'];
const names = ['BufferManager', 'DisplayModel', 'FilePicker', 'StartScreen', 'WorkerPool', 'ProjectSearch'];
const list = { labels: Array.from({ length: 100_000 }, (_, i) => `${dirs[i % 6]}/component-${i >>> 4}/src/${names[(i >>> 2) % 6]}-${i}.ts`) };
const queries = ['s', 'src', 'bm', 'wp ts', 'ps cmp', 'fpk', 'ss 42', 'xyzq'];
async function sample(query: string) {
  const t0 = performance.now(), pending = P.rankAsync(list, { query, highlight: true });
  const submitted = performance.now();
  assert.ok(pending, 'worker pool unavailable');
  const { indices: rank }: FuzzyRanks = await pending;
  // Same result materialization the minibuffer does, before it draws only the visible rows.
  const rows = new Array<string>(rank.length);
  for (let i = 0; i < rank.length; i++) rows[i] = list.labels[rank[i]];
  return { ms: performance.now() - t0, submit: submitted - t0, matches: rows.length };
}
const percentile = (values: number[], p: number) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1].toFixed(2);
const cold = await sample('s');
console.log(`cold s: ${cold.ms.toFixed(2)} ms end-to-end; ${cold.submit.toFixed(2)} ms owner submission`);
for (const q of queries) {
  for (let i = 0; i < 3; i++) await sample(q);
  const samples = [];
  for (let i = 0; i < 15; i++) samples.push(await sample(q));
  const wall = samples.map(s => s.ms), submit = samples.map(s => s.submit);
  console.log(`${JSON.stringify(q)}: ${samples[0].matches} matches; ${percentile(wall, .5)}/${percentile(wall, .95)} ms p50/p95; ${percentile(submit, .95)} ms owner submit p95`);
}
P.unlist(list);
P.setSize(0);
