// The wheel over a window of a page, in a real browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inStandalonePage } from './standalone.mts';

test('the wheel scrolls a window that is not selected, and takes its own point along', async t => {
  const result = await inStandalonePage(t, `
    const { E } = Ed, b = Ed.getBufferCreate('wheel.txt');
    b.text = Array.from({ length: 200 }, (_, i) => 'row ' + i).join('\\n'); b.pt = 0;
    Ed.setWindowBuffer(b); E.current = b;
    for (const k of ['C-w', 's']) { Ed.feedKey(k); await Ed.whenIdle(); }
    const other = Ed.windowList().find(w => w !== E.sel);
    const frame = () => new Promise(done => win.requestAnimationFrame(() => win.requestAnimationFrame(done)));
    const lines = async (w, deltaY) => {
      w.view.dispatchEvent(new win.WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
      await frame(); Ed.render(); await frame();
      return Ed.lineNoB(b, w.start);
    };
    const lh = Ed.metrics(other).lh, seen = [];
    for (const by of [30, 30, -20]) seen.push(await lines(other, by * lh));
    const kept = b.pt, point = Ed.lineNoB(b, other.pt), last = other.lastLine;
    return JSON.stringify({ seen, kept, point, last, selected: await lines(E.sel, 5 * lh), moved: b.pt > 0 });
  `);
  const { seen, kept, point, last, selected, moved } = JSON.parse(result);
  assert.deepEqual(seen, [31, 61, 41], result);
  assert.equal(kept, 0, 'the selected window keeps its point');
  assert.ok(point >= 41 && point <= last, result);
  assert.equal(selected, 6); assert.ok(moved);
});
