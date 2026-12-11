// Node 24: for m in direct gen; do node --random-seed=1 --no-concurrent-recompilation test/scheme-frame-layout-bench.mts "$m"; done
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { startEdwin as Start, Edwin } from './headless.mts';

const [mode, ...rest] = process.argv.slice(2);
assert.ok((mode === 'direct' || mode === 'gen') && !rest.length, 'expected direct or gen');
// Point EDWIN_ROOT at an earlier checkout to measure the old winner commands on the same fixtures.
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: typeof Start } = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L, eval: ev } = await startEdwin({ mode, workers: false });
assert.equal(L.S.mode, mode);
ev('(set! display-line-numbers #f) (set! truncate-lines #t)');

// The model is built by the production renderer before the input loop goes idle. Time it
// in place (including the backend handoff) rather than estimating paint from a second run.
let paint = 0;
const render = Ed.hooks.renderModel;
Ed.hooks.renderModel = (f: Edwin) => {
  const begin = performance.now();
  try { return render(f); } finally { paint += performance.now() - begin; }
};
const size = { cols: 120, rows: 40 };
const warmup = 4, samples = 21;
const p95 = (xs: number[]) => xs.sort((a, b) => a - b)[Math.ceil(xs.length * .95) - 1].toFixed(3);

// The oracle reads the live tree, not the history format or the new Scheme primitive.
function shape(node: Edwin): unknown {
  if (node instanceof Ed.Window) return [node.buffer.name, node === E.sel, node === E.sel ? node.buffer.pt : node.pt, node.start];
  return [node.dir, node.children.map(shape)];
}

try {
  for (const n of [2, 20, 200]) {
    const buffers = Array.from({ length: n }, (_, i) => {
      const b = Ed.getBufferCreate(`pane-${i}`);
      b.text = 'ab\n'.repeat(12);
      return b;
    });
    const f = Ed.makeFrame(null, { buffer: buffers[0], backend: { size: () => size, draw() {} } });
    f.focused = true;
    try {
      // Exact N leaves in both directions. Alternate split axes down the balanced tree;
      // the second configuration transposes every split and reverses the order of buffers.
      function build(transpose: boolean) {
        Ed.deleteOtherWindows(E.sel);
        let i = 0;
        function split(w: Edwin, count: number, right: boolean) {
          if (count > 1) {
            const other = Ed.splitWindow(w, right ? 'right' : 'below'), half = Math.floor(count / 2);
            split(w, half, !right); split(other, count - half, !right);
            return;
          }
          const b = buffers[transpose ? n - 1 - i : i];
          Ed.setWindowBuffer(b, w);
          w.start = ((i + Number(transpose)) % 10) * 3;
          w.pt = w.start + 1;
          if (E.sel === w) b.pt = w.pt;
          i++;
        }
        split(E.sel, n, transpose);
        const leaves = Ed.windowList();
        assert.equal(leaves.length, n);
        Ed.selectWindow(leaves[transpose ? n - 1 : 0]);
        Ed.render();
        assert.equal(f.lastModel.windows.length, n, 'grid fell back to the selected pane');
        return shape(f.wroot);
      }
      const after = build(true), savedAfter = Ed.winConfig();
      const before = build(false);
      assert.notDeepEqual(before, after);
      // Seed via the editor's normal history checkpoint, not a crafted history entry.
      Ed.deleteOtherWindows(E.sel); // records the entire before configuration
      Ed.restoreWinConfig(savedAfter);
      Ed.render();
      assert.deepEqual(shape(f.wroot), after);
      const arms = [
        { command: 'winner-undo', expected: before, total: [] as number[], model: [] as number[], other: [] as number[] },
        { command: 'winner-redo', expected: after, total: [] as number[], model: [] as number[], other: [] as number[] },
      ];
      for (let i = -warmup; i < samples; i++) {
        for (const arm of arms) {
          const key = `<cmd:${arm.command}>`;
          paint = 0;
          const begin = performance.now();
          Ed.feedKey(key, true);
          await Ed.whenIdle();
          const elapsed = performance.now() - begin;
          const model = paint;
          assert.ok(model > 0);
          assert.deepEqual(shape(f.wroot), arm.expected, `${arm.command}: ${E.echo}`);
          const leaves = Ed.windowList();
          assert.equal(f.lastModel.windows.length, n);
          for (let j = 0; j < n; j++) assert.equal(f.lastModel.windows[j].id, leaves[j].id);
          if (i >= 0) { arm.total.push(elapsed); arm.model.push(model); arm.other.push(elapsed - model); }
        }
      }
      for (const arm of arms) console.log(`${mode} ${n} ${arm.command} p95 ms (dispatch-to-idle / model draw / remainder): ${p95(arm.total)} / ${p95(arm.model)} / ${p95(arm.other)}`);
    } finally { f.destroy(); }
  }
} finally { Ed.hooks.renderModel = render; }
