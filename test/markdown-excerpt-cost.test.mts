// Run with EDWIN_TEST_MODE=direct and EDWIN_TEST_MODE=gen. These are counts, not timing gates.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';
import { coldRows, excerptCostFixture, measureExcerptWork, workloads } from './markdown-excerpt-cost.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const ed = await startEdwin({ mode, workers: false });
assert.equal(ed.L.S.mode, mode);
const fixture = await excerptCostFixture(ed);

for (const workload of workloads) {
  const title = workload === 'prose' ? 'type outside all 200 quoted fences' : 'comment eight rows in a mapped fence';
  test(`${mode}: ${title}`, async t => {
    const work = await measureExcerptWork(ed, fixture, workload);
    await fixture.undo();
    await t.test('does not rescan or replay the unchanged fence index', () => {
      assert.deepEqual({
        fullScan: work.fullFenceScans,
        excessCandidateVisits: Math.max(0, work.unrelatedCandidateVisits - 8),
        excessContainerReads: Math.max(0, work.unrelatedContainerReads - 16),
      }, { fullScan: 0, excessCandidateVisits: 0, excessContainerReads: 0 }, JSON.stringify(work));
    });
    await t.test('does not reread row prefixes in untouched projected views', () => {
      const prefixes = work.siblingPrefixReads + (workload === 'prose' ? work.activePrefixReads : 0);
      assert.equal(prefixes, 0, JSON.stringify(work));
    });
    await t.test('does not invalidate the logical generations of untouched views', () => {
      assert.equal(work.untouchedGenerationBumps, 0, JSON.stringify(work));
    });
    if (workload === 'mapped') {
      await t.test('does not copy the source-sized Rope index to stage a local mapped edit', () => {
        assert.equal(work.sourceForkChunks, 0, JSON.stringify(work));
      });
      await t.test('does not rebuild the whole active row projection for each splice', () => {
        // Final structural validation/publication can still visit the active body.
        assert.ok(work.coldPrefixReads <= 2 * coldRows, JSON.stringify(work));
      });
    }
  });
}
