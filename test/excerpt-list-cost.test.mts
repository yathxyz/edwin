// EDWIN_TEST_MODE=direct or gen. Assert work, never latency.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';
import { counts, hits, rowUnits, scrollFixture, since, viewportReadUnits, viewportRows } from './excerpt-list-scroll.mts';

test('scrolling partial-line hits reads the viewport, without flattening or rebasing anchors', async () => {
  const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
  const ed = await startEdwin({ mode, workers: false });
  assert.equal(ed.L.S.mode, mode);
  const fixture = scrollFixture(ed, 4096);
  const draws = 3;
  for (const renderer of ['page', 'model'] as const) {
    const before = counts(), ordinary = fixture.mount(renderer, false);
    let baseline;
    try { baseline = ordinary.countScrolls(draws); } finally { ordinary.close(); }
    const ordered = fixture.mount(renderer, true);
    try {
      const work = ordered.countScrolls(draws), label = `${renderer}: ${JSON.stringify(work)}`;
      assert.equal(work.visibleUnits, viewportRows * rowUnits * draws, label);
      assert.equal(work.visibleUnits, baseline.visibleUnits, label);
      const { flattens, anchorVisits } = since(before);
      assert.equal(flattens, 0, label);
      assert.equal(anchorVisits, 0, label);
      assert.ok(work.viewportSliceUnits <= 2 * viewportReadUnits * draws, label);
      assert.ok(work.ownerSliceUnits <= 2 * viewportReadUnits * draws, label);
      // Each visible row traverses three runs; allow another pass for faces/metadata, not a
      // traversal of the page per scroll. Public map counts include both slice and span work.
      assert.ok(work.map.visibleUnits > 0 && work.map.visibleUnits <= 3 * viewportReadUnits * draws, label);
      assert.ok(work.map.spanVisits > 0 && work.map.spanVisits <= 3 * 3 * (viewportRows + 1) * draws, label);
      fixture.assertUnjoined();
    } finally { ordered.close(); }
  }
  const anchorVisits = fixture.calibrateAnchorVisits();
  assert.ok(anchorVisits > 0 && anchorVisits <= 2 * hits, `published owner edit visited ${anchorVisits} anchors for ${hits} active hits`);
});
