// node --random-seed=1 --no-concurrent-recompilation test/path-picker-bench.mts direct|gen
import assert from 'node:assert/strict';
import { pathPicker } from './path-picker-fixture.mts';
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const names = Array.from({ length: 10_000 }, (_, i) => `report-${i.toString().padStart(4, '0')}`);
names[9999] = 'z-last-report';
const { Ed, L, key, ready, open } = await pathPicker(mode, names);
const times: number[][] = [[], [], [], [], [], [], []];
for (let i = -4; i < 21; i++) {
  const a = performance.now(); await open(); await ready(); const b = performance.now();
  await key('C-n'); const nav = performance.now(); assert.equal(Ed.E.mini.index, 0);
  while (Ed.E.mini.index < 59) await key('C-n');
  const atEdge = performance.now(); await key('C-n'); await ready(); const page = performance.now();
  assert.equal(Ed.miniCandidates()[64], names[64]);
  const typed = performance.now(); await key('z'); const dispatched = performance.now(); await ready(); const c = performance.now();
  assert.equal(Ed.miniCandidates()[0], names[9999]);
  await key('TAB'); await ready(); const tab = performance.now(); assert.equal(Ed.E.minibuf.text, '/work/z-last-report');
  await key('RET'); const d = performance.now(); assert.equal(L.get('path-result'), '/work/z-last-report');
  if (i >= 0) [b - a, nav - b, page - atEdge, dispatched - typed, c - typed, tab - c, d - tab].forEach((ms, j) => times[j].push(ms));
}
console.log(mode, '10k path picker open/move/next page/filter dispatch/filter visible/TAB/accept p95 ms:',
  times.map(a => a.sort((x, y) => x - y)[19].toFixed(2)).join(' / '));
