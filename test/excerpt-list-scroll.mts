import assert from 'node:assert/strict';
import { makeDocument, type FakeElement } from './frame-input.mts';
import type { Edwin, HeadlessEdwin } from './headless.mts';

export const hits = 128, viewportRows = 19;
const cols = 75, cellHeight = 21;
const sourceLeft = '<left!!>', sourceRight = '<right!>';
const listLeft = '[ hit > ', listRight = ' < end ]';
const bodyUnits = 48;
export const rowUnits = sourceLeft.length + bodyUnits + sourceRight.length;
const stride = rowUnits + 1;
export const viewportReadUnits = (viewportRows + 1) * stride; // one overscan row
const fill = ' sample content across a clipped line'.padEnd(bodyUnits - 10, '.');
const body = (row: number) => `hit ${String(row).padStart(6, '0')}${fill}`;
const sourceRow = (row: number) => sourceLeft + body(row) + sourceRight;

type Stats = { anchorVisits: number; visibleUnits: number; spanVisits: number };
const globals = () => globalThis as typeof globalThis & { Rope: Edwin; EdExcerptLists: { stats: Stats } };
export function counts() {
  const { Rope, EdExcerptLists } = globals();
  return { flattens: Rope.flattens as number, ...EdExcerptLists.stats };
}
export function since(before: ReturnType<typeof counts>) {
  const now = counts();
  return { flattens: now.flattens - before.flattens, anchorVisits: now.anchorVisits - before.anchorVisits,
    visibleUnits: now.visibleUnits - before.visibleUnits, spanVisits: now.spanVisits - before.spanVisits };
}

type Reader = { slice(a?: number, b?: number): string };
function countSlice(reader: Reader) {
  let units = 0;
  const original = reader.slice;
  const own = Object.getOwnPropertyDescriptor(reader, 'slice');
  reader.slice = function (a, b) { const result = original.call(this, a, b); units += result.length; return result; };
  return { units: () => units, restore() {
    if (own) Object.defineProperty(reader, 'slice', own);
    else delete (reader as Partial<Reader>).slice;
  } };
}

export function scrollFixture(ed: HeadlessEdwin, candidates: number) {
  const { Ed } = ed, { Rope } = globals();
  ed.eval('(set! display-line-numbers #f) (set! tab-bar-show-always #f)');
  const source = Ed.getBufferCreate('scroll source');
  const rope = new Rope();
  // Every row contains a hit. Only the chosen page becomes occurrences, with source columns 8–56
  // retained and an equal-width pair of literals taking the place of the clipped columns.
  for (let from = 0; from < candidates; from += 256) {
    const chunk = [];
    for (let row = from; row < Math.min(candidates, from + 256); row++) chunk.push(sourceRow(row) + '\n');
    rope.append(chunk.join(''));
  }
  Ed.resetLocalText(source, rope);
  assert.equal(rope.length, candidates * stride);
  assert.ok(rope.flat === null, 'initialize an unjoined source, not a string-backed Rope');
  const first = Math.floor(candidates / 4), spacing = Math.floor(candidates / (2 * hits));
  const hit = (i: number) => first + (i === 3 ? 1 : i) * spacing;
  const pieces = [];
  for (let i = 0; i < hits; i++) {
    const start = hit(i) * stride + sourceLeft.length;
    pieces.push(listLeft, { source, start, end: start + bodyUnits }, listRight + '\n');
  }
  const before = counts();
  const view = Ed.makeExcerptList('scroll hits', pieces);
  const compose = since(before);
  assert.equal(view.rope.length, hits * stride);
  assert.equal(compose.flattens, 0, 'composition must start redisplay with the source still unjoined');
  assert.ok(rope.flat === null);

  function mount(renderer: 'page' | 'model', projected: boolean) {
    const b = projected ? view : source;
    let model: { lines: { text: string }[][]; windows: { y: number; h: number }[] } | undefined;
    let frame: Edwin;
    if (renderer === 'page') {
      const doc = makeDocument(), create = doc.createElement;
      // Make the last row fully visible rather than the 1px remainder of the standard test DOM.
      doc.createElement = tag => {
        const el = create(tag);
        if (tag === 'div') {
          const box = el.getBoundingClientRect;
          const height = () => el.classList.contains('text') ? viewportRows * cellHeight : el.classList.contains('ln') ? cellHeight : 400;
          Object.defineProperties(el, { clientHeight: { get: height }, offsetHeight: { get: height } });
          el.getBoundingClientRect = () => {
            const rect = box.call(el);
            return el.classList.contains('text') ? { ...rect, height: height(), bottom: rect.top + height() } : rect;
          };
        }
        return el;
      };
      const root = doc.createElement('div'); doc.body.appendChild(root);
      frame = Ed.makeFrame(root, { buffer: b, kind: 'card' });
    } else {
      frame = Ed.makeFrame(null, { buffer: b, kind: 'card', backend: {
        gui: true, size: () => ({ cols, rows: viewportRows + 2 }), draw: (m: NonNullable<typeof model>) => { model = m; },
      } });
    }
    Ed.selectFrame(frame);
    frame.focused = true;
    const w = frame.sel, firstRow = projected ? 0 : first;
    let top = 0, direction = 1;
    w.start = firstRow * stride;
    b.pt = w.pt = w.start + sourceLeft.length;
    Ed.render();
    function step() {
      if (top === hits - viewportRows - 1) direction = -1;
      else if (top === 0) direction = 1;
      top += direction;
      Ed.scrollWindow(w, direction);
      b.pt = w.pt = w.start + sourceLeft.length;
      Ed.render();
    }
    function check() {
      assert.equal(w.start, (firstRow + top) * stride, 'the viewport actually scrolled');
      let rows: string[];
      if (renderer === 'page') {
        rows = (w.view as FakeElement).children.map(row => row.textContent);
      } else {
        assert.ok(model);
        const win = model.windows[0];
        rows = model.lines.slice(win.y, win.y + win.h - 1).map(segments => segments.map(seg => seg.text).join('').trimEnd());
      }
      assert.equal(rows.length, viewportRows);
      for (let i = 0; i < rows.length; i++) {
        const line = top + i;
        assert.equal(rows[i], projected ? listLeft + body(hit(line)) + listRight : sourceRow(first + line));
      }
      return rows.reduce((sum, row) => sum + row.length, 0);
    }
    function countScrolls(n: number) {
      const before = counts(), displayed = countSlice(b.rope), owner = projected ? countSlice(rope) : null;
      let visibleUnits = 0;
      try {
        for (let i = 0; i < n; i++) { step(); visibleUnits += check(); }
        return { visibleUnits, viewportSliceUnits: displayed.units(), ownerSliceUnits: owner?.units() ?? 0, map: since(before) };
      } finally { owner?.restore(); displayed.restore(); }
    }
    return { step, check, countScrolls, close: () => frame.destroy() };
  }
  function calibrateAnchorVisits() {
    const p = listLeft.length, old = view.excerptList.location(p);
    assert.equal(old?.source, source);
    const before = counts();
    Ed.editText(source, 0, 0, '_'); // a real published owner edit before every active occurrence
    const work = since(before), next = view.excerptList.location(p);
    assert.equal(next?.pos, old.pos + 1, 'the owner edit advanced a displayed anchor');
    return work.anchorVisits;
  }
  return { units: rope.length as number, assertUnjoined: () => assert.ok(rope.flat === null, 'source Rope must still be unjoined'),
    compose, mount, calibrateAnchorVisits };
}
