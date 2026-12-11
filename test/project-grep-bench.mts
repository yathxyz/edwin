// node test/project-grep-bench.mts direct|gen — headless command loop; actual 100k-line source.
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
const mode = process.argv[2]; assert.ok(mode === 'direct' || mode === 'gen');
const { Ed, E, L, keys, type } = await startEdwin({ mode, workers: false });
const origin = Ed.getBufferCreate('build origin'), log = Ed.getBufferCreate('build.log');
log.file = 'project/build.log'; L.set('project-root', 'project');
Ed.Store.set(log.file, 'before live edits');
log.text = Array.from({ length: 100000 }, (_, i) => `unit-${i}.cc:22: error: missing definition`).join('\n');
const samples: number[][] = [];
for (let i = -4; i < 21; i++) {
  Ed.setWindowBuffer(origin);
  const t0 = performance.now(); await keys('<cmd:project-find-regexp>'); const t1 = performance.now();
  await type('error'); const t2 = performance.now(); await keys('RET'); const t3 = performance.now();
  assert.ok(Ed.miniCandidates()[0].includes('unit-0.cc'));
  await type('Mor'); const f = performance.now(); await type('e'); const t4 = performance.now();
  await keys('RET'); const t5 = performance.now();
  assert.ok(!Ed.miniCandidates()[0].includes('unit-0.cc'));
  await keys('C-n'); const t6 = performance.now(); await keys('TAB'); const t7 = performance.now();
  await keys('RET'); const t8 = performance.now();
  assert.equal(E.current, log); assert.ok(log.pt > 80);
  if (i >= 0) samples.push([t1-t0, t3-t2, t4-f, t5-t4, t6-t5, t7-t6, t8-t7]);
}
const p95s = samples[0].map((_, j) => samples.map(s => s[j]).sort((a,b) => a-b)[19]);
console.log(`${mode} project-find-regexp p95 (open / first page / filter / more / preview / TAB / accept): ${p95s.map(n => n.toFixed(2)).join(' / ')} ms`);
assert.ok(p95s.every(n => n < 16), 'p95 per-key budget');
