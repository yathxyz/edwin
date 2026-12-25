// The wheel over a window of a page, in a real browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inStandalonePage } from './standalone.mts';

test('the wheel over a fold keeps the point of a window that is not selected on a line that shows', async t => {
  const result = await inStandalonePage(t, `
    const { E } = Ed, b = Ed.getBufferCreate('fold.txt');
    b.text = Array.from({ length: 200 }, (_, i) => 'row ' + i).join('\\n'); b.pt = 0;
    Ed.setWindowBuffer(b); E.current = b;
    for (const k of ['C-w', 's']) { Ed.feedKey(k); await Ed.whenIdle(); }
    Ed.setBufferFolds(b, [{ s: Ed.eol(b.rope, 0), e: Ed.eol(b.rope, Ed.lineStartB(b, 100)) }]);
    const other = Ed.windowList().find(w => w !== E.sel), frame = () => new Promise(done => win.requestAnimationFrame(() => win.requestAnimationFrame(done)));
    other.start = other.pt = Ed.lineStartB(b, 101); Ed.render(); await frame();
    other.view.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -Ed.metrics(other).lh, bubbles: true, cancelable: true }));
    await frame(); Ed.render(); await frame();
    return JSON.stringify({ top: Ed.lineNoB(b, other.start), point: Ed.lineNoB(b, other.pt) });
  `);
  assert.deepEqual(JSON.parse(result), { top: 1, point: 101 });
});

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
    // Every height of the window, so also one whose last row is cut.
    const up = [];
    for (let cut = 0; cut < lh; cut += 3) {
      other.view.style.flex = 'none'; other.view.style.height = 8 * lh + cut + 'px'; Ed.E.sizeGen++;
      other.start = Ed.lineStartB(b, 61); other.pt = Ed.lineStartB(b, 62); Ed.render(); await frame();
      up.push(await lines(other, -20 * lh));
      const bottom = other.view.getBoundingClientRect().bottom;
      const whole = [...other.view.children].filter(line => line.getBoundingClientRect().bottom <= bottom).length;
      if (other.rows !== whole) up.push([other.rows, whole]);
    }
    other.view.style.flex = other.view.style.height = ''; Ed.E.sizeGen++;
    await lines(other, 0);
    const kept = b.pt, point = Ed.lineNoB(b, other.pt), last = other.lastLine;
    return JSON.stringify({ seen, up, kept, point, last, selected: await lines(E.sel, 5 * lh), moved: b.pt > 0 });
  `);
  const { seen, up, kept, point, last, selected, moved } = JSON.parse(result);
  assert.deepEqual(seen, [31, 61, 41], result);
  assert.ok(up.length > 3 && up.every((line: number) => line === 41), result);
  assert.equal(kept, 0, 'the selected window keeps its point');
  assert.ok(point >= 41 && point <= last, result);
  assert.equal(selected, 6); assert.ok(moved);
});
