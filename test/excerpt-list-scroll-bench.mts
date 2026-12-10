// Node 24+: for mode in direct gen; do node --random-seed=1 --no-concurrent-recompilation test/excerpt-list-scroll-bench.mts "$mode"; done
// WARMUP (20) and SAMPLES (100) can override the number of scrolls per arm.
// This measures scroll + Ed.render, not input delivery or browser layout/presentation. The page
// arm runs Edwin's actual DOM renderer in the frame tests' fixed-geometry DOM; the model arm
// runs the real grid renderer with the same viewport and a draw callback. Counts run separately.
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
import { counts, hits, rowUnits, scrollFixture, since, viewportRows } from './excerpt-list-scroll.mts';

const [mode, ...rest] = process.argv.slice(2);
assert.ok((mode === 'direct' || mode === 'gen') && rest.length === 0, 'expected direct or gen');
const warmup = Number(process.env.WARMUP ?? 20), samples = Number(process.env.SAMPLES ?? 100);
assert.ok(Number.isSafeInteger(warmup) && warmup >= 0 && Number.isSafeInteger(samples) && samples > 0, 'invalid WARMUP or SAMPLES');
const ed = await startEdwin({ mode, workers: false });
assert.equal(ed.L.S.mode, mode);
const candidates = 65_536;
const fixture = scrollFixture(ed, candidates);
console.log(JSON.stringify({ mode, sourceUnits: fixture.units, candidates, hits, viewportRows, rowUnits, compose: fixture.compose, warmup, samples }));

for (const renderer of ['page', 'model'] as const) {
  for (const projected of [false, true]) {
    fixture.assertUnjoined();
    const beforeMount = counts(), arm = fixture.mount(renderer, projected);
    try {
      const mount = since(beforeMount);
      assert.equal(arm.check(), viewportRows * rowUnits);
      const beforeScroll = counts(), taken: number[] = [];
      let first = 0;
      for (let i = -warmup - 1; i < samples; i++) {
        const start = performance.now();
        arm.step();
        const ms = performance.now() - start;
        assert.equal(arm.check(), viewportRows * rowUnits);
        if (i === -warmup - 1) first = ms;
        if (i >= 0) taken.push(ms);
      }
      const scroll = since(beforeScroll);
      taken.sort((a, b) => a - b);
      const ms = (p: number) => +taken[Math.ceil(p * taken.length) - 1].toFixed(3);
      const countingScrolls = 12;
      const work = arm.countScrolls(countingScrolls);
      console.log(JSON.stringify({ renderer, buffer: projected ? 'ordered list' : 'ordinary',
        ms: { first: +first.toFixed(3), p50: ms(0.5), p95: ms(0.95), max: ms(1) }, mount, scroll, countingScrolls, work }));
      fixture.assertUnjoined();
    } finally { arm.close(); }
  }
}
const anchorVisits = fixture.calibrateAnchorVisits();
assert.ok(anchorVisits > 0 && anchorVisits <= 2 * hits, 'only active occurrences have anchors to visit');
console.log(JSON.stringify({ ownerEditControl: { anchorVisits } }));
