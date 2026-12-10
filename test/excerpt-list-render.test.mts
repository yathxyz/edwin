import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin, type Edwin } from './headless.mts';
import { inStandalonePage } from './standalone.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
const { Ed, L } = ed;

// Also evaluated in the real standalone page. Establish faces from the two source modes,
// including tokens whose opener, closer or start is outside the projected span.
function fixture(Ed: Edwin, L: Edwin, frame: Edwin) {
  const open = (name: string, mode: string, text: string) => {
    const b = Ed.getBufferCreate(name);
    frame.showBuffer(b);
    L.call(mode, []);
    L.call('evil-emacs-state', []);
    b.text = text;
    return b;
  };
  const scheme = '(define (f) "lead\n日💧本x &tail" rest)';
  const markdown = 'above\nbefore **bold & tone** after';
  const a = open('excerpt-source.scm', 'scheme-mode', scheme);
  const b = open('excerpt-source.md', 'markdown-mode', markdown);
  const start = scheme.indexOf('define') + 2, end = scheme.indexOf('lead') + 2;
  const next = scheme.indexOf('日'), stop = scheme.indexOf('tail') + 2;
  const bold = markdown.indexOf('bold'), boldEnd = markdown.indexOf('** after');
  const head = scheme.slice(start, end), tail = scheme.slice(next, stop), strong = markdown.slice(bold, boldEnd);
  const headLen = head.length, first = headLen + 3, repeat = first + tail.length + 3, md = repeat + tail.length + 3;
  const amp = scheme.indexOf('&');
  a.serverFaces = [{ s: amp, e: amp + 3, value: 'ty' }];
  L.call('put-text-property', [amp + 2, amp + 3, L.intern('face'), 'pr', a]);
  L.call('put-text-property', [amp + 1, amp + 3, L.intern('origin-note'), 'carried twice', a]);
  L.call('put-text-property', [next + 2, next + 4, L.intern('glyph-note'), 'wide character', a]);
  const pick = (source: Edwin, start: number, end: number) => ({ source, start, end });
  const view = Ed.makeExcerptList('excerpt display', [pick(a, start, end), ' / ', pick(a, next, stop), '\n> ',
    pick(a, next, stop), ' | ', pick(b, bold, boldEnd)]);
  const text = head + ' / ' + tail + '\n> ' + tail + ' | ' + strong;
  const spans = [[a, start, 0, head.length], [a, next, first, tail.length], [a, next, repeat, tail.length], [b, bold, md, strong.length]];
  return { a, b, view, text, spans, first, repeat, md, next, headLen, amp };
}

test('model rows preserve source faces and UTF-16 hit positions on clipped and repeated text', async () => {
  ed.eval('(set! display-line-numbers #f)');
  let model: Edwin;
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 76, rows: 14 }), draw: (m: Edwin) => { model = m; } } });
  frame.focused = true;
  const { a, b, view, text, spans, first, repeat, next, md, headLen, amp } = fixture(Ed, L, frame);
  const draw = (b: Edwin) => { frame.showBuffer(b); L.call('evil-emacs-state', []); frame.setPoint(b.rope.length); Ed.render(); };
  const cells = (b: Edwin) => {
    const positions = new Map<number, [number, number, unknown]>();
    for (let y = 0; y < 2; y++) for (let x = 0; x < model.cols; x++) {
      const hit = Ed.display.posAt(frame, x, y);
      if (hit.area !== 'text' || hit.pos >= b.rope.length || positions.has(hit.pos)) continue;
      const { fg, italic, weight, underline } = model.faces[model.lines[y].find((s: Edwin) => x >= s.x && x < s.x + s.w).f];
      positions.set(hit.pos, [x, y, { fg, italic, weight, underline }]);
    }
    return positions;
  };
  // Draw the projection first: the Markdown lexer must fetch real row context even if neither owner is warm.
  draw(view);
  assert.deepEqual(model.lines.slice(0, 2).map((r: Edwin[]) => r.map(s => s.text).join('').trimEnd()), text.split('\n'));
  const projected = cells(view);
  draw(a); const aCells = cells(a);
  draw(b); const bCells = cells(b);
  for (const [source, start, offset, length] of spans) for (let i = 0; i < length; i++) {
    const unit = text.charCodeAt(offset + i);
    if (unit >= 0xdc00 && unit <= 0xdfff) continue; // a second surrogate is not a glyph/hit target
    const ordinary = (source === a ? aCells : bCells).get(start + i);
    assert.ok(ordinary, `missing source cell at ${start + i}`);
    assert.deepEqual(projected.get(offset + i)?.[2], ordinary[2], `face at view offset ${offset + i}`);
  }
  draw(view);
  const fakeClick = (p: number) => {
    const [x, y] = projected.get(p)!;
    Ed.display.input(frame, { type: 'mouse', action: 'down', x, y, button: 0 });
    Ed.display.input(frame, { type: 'mouse', action: 'up', x, y, button: 0 });
    assert.equal(view.pt, p);
    return L.call('projection-location', [view, p + 1]);
  };
  assert.equal(fakeClick(headLen + 1), false, 'a click on the separator has no owner');
  for (const p of [first, repeat]) {
    const [x, y] = projected.get(p)!;
    assert.equal(Ed.display.posAt(frame, x + 1, y).pos, p, 'both cells of the wide glyph hit the same UTF-16 position');
    const location = fakeClick(p + 1);
    assert.equal(location.car, a); assert.equal(location.cdr, next + 2);
    for (const [offset, expected] of [[amp - next, 'ty'], [amp - next + 1, 'pr']] as const)
      assert.equal(L.call('get-text-property', [p + offset + 1, L.intern('face'), view]), expected);
    assert.equal(L.call('get-text-property', [p + amp - next + 2, L.intern('origin-note'), view]), 'carried twice');
    for (const q of [p + 2, p + 3])
      assert.equal(L.call('get-text-property', [q, L.intern('glyph-note'), view]), 'wide character');
  }
  assert.equal(L.call('get-text-property', [headLen + 2, L.intern('face'), view]), false);

  const from = 1, to = md + 4;
  L.call('narrow-to-region', [from + 1, to + 1]);
  assert.equal(L.call('buffer-string', []), text.slice(from, to));
  L.call('set-mark', [from + 1]); frame.setPoint(to);
  await ed.keys('M-w');
  assert.equal(L.call('current-kill', [0]), text.slice(from, to));
  L.call('widen', []);
  assert.equal(L.call('buffer-string', []), text);

  // A parked frame still has to re-read source faces when the mapping and its text are unchanged.
  const selected = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 76, rows: 14 }), draw() {} } });
  try {
    Ed.selectFrame(selected);
    L.call('put-text-property', [amp + 2, amp + 3, L.intern('face'), 'cm', a]);
    Ed.render();
    for (const p of [first, repeat]) {
      const [x, y] = projected.get(p + amp - next + 1)!;
      const f = model.lines[y].find((s: Edwin) => x >= s.x && x < s.x + s.w).f;
      assert.equal(model.faces[f].fg, Ed.display.PALETTE[model.theme].cm);
    }
  } finally { Ed.deleteFrame(selected); }

  draw(view);
  const [x, y] = projected.get(repeat + 4)!;
  Ed.applyOps(a, [[spans[0][1], '', 'Z']]);
  Ed.render();
  assert.equal(Ed.display.posAt(frame, x, y).pos, repeat + 5, 'the unchanged repeated row moved by one view unit');
  Ed.display.input(frame, { type: 'mouse', action: 'down', x, y, button: 0 });
  Ed.display.input(frame, { type: 'mouse', action: 'up', x, y, button: 0 });
  const shifted = L.call('projection-location', [view, view.pt + 1]);
  assert.equal(shifted.car, a); assert.equal(shifted.cdr, next + 6);
});

test('clicking the separator clears left-end edit affinity; the modeline names dirty owners', async () => {
  let model: Edwin;
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 8 }), draw: (m: Edwin) => { model = m; } } });
  try {
    Ed.selectFrame(frame); frame.focused = true;
    const a = Ed.getBufferCreate('left.txt'), b = Ed.getBufferCreate('right.txt');
    a.text = 'aa'; b.text = 'bb';
    const view = Ed.makeExcerptList('hits', [{ source: a, start: 0, end: 2 }, '|', { source: b, start: 0, end: 2 }]);
    frame.showBuffer(view); ed.eval('(evil-emacs-state) (set! display-line-numbers #f)');
    frame.setPoint(1); await ed.keys('C-f'); await ed.type('x'); Ed.render();
    assert.equal(view.text, 'aax|bb');
    assert.ok(model.lines.some((s: Edwin[]) => s.map(c => c.text).join('').includes('left.txt: modified')));
    const separator = model.lines[0].map((s: Edwin) => s.text).join('').indexOf('|');
    Ed.display.input(frame, { type: 'mouse', action: 'down', x: separator, y: 0, button: 0 });
    Ed.display.input(frame, { type: 'mouse', action: 'up', x: separator, y: 0, button: 0 });
    await ed.type('y');
    assert.match(Ed.E.echo, /excerpt|separator/i);
    assert.equal(a.text, 'aax'); assert.equal(b.text, 'bb');
  } finally { Ed.deleteFrame(frame); }
});

test('a cold multi-MiB owner and an exceptional projected line have bounded redisplay work', () => {
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 76, rows: 14 }), draw() {} } });
  const b = Ed.getBufferCreate('excerpt long source.scm');
  const middle = 1 << 20, str = 'x'.repeat(middle) + 'target' + 'y'.repeat(middle);
  b.mode = 'scheme-mode';
  b.text = '(display "lead\n' + str + '")\nafter';
  const at = b.rope.lineStart(2) + middle;
  Ed.setTextProperty(b, at, at + 6, 'face', 'kw', false);
  const view = Ed.makeExcerptList('excerpt long row', [{ source: b, start: b.rope.lineStart(2), end: at + middle + 6 }]);
  const rope = (globalThis as typeof globalThis & { Rope: Edwin }).Rope;
  const flat = rope.flattens, oldSlice = b.rope.slice;
  let total = 0;
  b.rope.slice = (from = 0, to = b.rope.length) => { total += to - from; return oldSlice.call(b.rope, from, to); };
  try {
    frame.showBuffer(view); L.call('evil-emacs-state', []);
    for (const p of [0, middle, middle + 3]) { frame.setPoint(p); Ed.render(); }
    assert.equal(rope.flattens, flat);
    assert.ok(total < 64 * 1024, `redraw read ${total} source units`);
    const [row] = Ed.renderBuffer(view, { runs: true, pt: middle, count: 1 });
    assert.equal(row.text.slice(middle - row.o, middle - row.o + 6), 'target');
    assert.ok(row.runs.some((run: Edwin) => run.cls.includes('kw') && row.o + run.s === middle));
    assert.equal(row.runs[0].t, '…'); assert.equal(row.runs.at(-1).t, '…');
    assert.equal(view.rope.slice(middle - 2, middle + 8), 'xxtargetyy');
  } finally { b.rope.slice = oldSlice; Ed.deleteFrame(frame); }
});

test('the standalone page paints clipped faces and clicks the repeated occurrence in view coordinates', { skip: !process.env.CHROMIUM }, async t => {
  const result = await inStandalonePage(t, `
    const L = win.L, frame = Ed.E.frame;
    win.Scheme.setMode(${JSON.stringify(process.env.EDWIN_TEST_MODE === 'direct' ? 'direct' : 'gen')});
    L.set('display-line-numbers', false);
    const { a, b, view, text, spans, next, repeat, md, headLen } = (${fixture.toString()})(Ed, L, frame);
    const draw = buf => { frame.showBuffer(buf); L.call('evil-emacs-state', []); frame.setPoint(buf.rope.length); Ed.render(); };
    const rows = () => [...Ed.E.sel.view.querySelectorAll('.ln')];
    const at = (p, fn) => {
      for (const line of rows()) for (const span of line.querySelectorAll(':scope > [data-o]')) {
        const start = +line.dataset.o + +span.dataset.o;
        if (span.dataset.len === '0' || p < start || p >= start + span.textContent.length) continue;
        return fn(span, p - start);
      }
      throw Error('No DOM text at ' + p);
    };
    const faceAt = p => at(p, span => {
      const cs = win.getComputedStyle(span);
      return [cs.color, cs.fontWeight, cs.fontStyle, cs.textDecorationLine];
    });
    const click = p => at(p, (span, offset) => {
      const range = doc.createRange(); range.setStart(span.firstChild, offset); range.setEnd(span.firstChild, offset + 1);
      const rect = range.getBoundingClientRect();
      const point = { clientX: rect.left + rect.width * 0.2, clientY: rect.top + rect.height / 2 };
      span.dispatchEvent(new win.MouseEvent('mousedown', { ...point, bubbles: true, button: 0, buttons: 1 }));
      span.dispatchEvent(new win.MouseEvent('mouseup', { ...point, bubbles: true, button: 0 }));
      return view.pt;
    });
    draw(view);
    const actualText = rows().map(row => [...row.children].filter(span => span.dataset.len !== '0').map(span => span.textContent).join('')).join('\\n');
    const mapped = spans.map(([, , offset, len]) => Array.from({length: len}, (_, i) => faceAt(offset + i)));
    const original = [];
    for (const [source, offset, , len] of spans) {
      draw(source); original.push(Array.from({length: len}, (_, i) => faceAt(offset + i)));
    }
    draw(view);
    const separator = click(headLen + 1), synthetic = L.call('projection-location', [view, separator + 1]) === false;
    const clicked = click(repeat + 4), loc = L.call('projection-location', [view, clicked + 1]);
    frame.setPoint(repeat + 1); Ed.render();
    const emoji = Ed.E.sel.view.querySelector('.cur').textContent;
    const from = 1, to = md + 4;
    L.call('narrow-to-region', [from + 1, to + 1]); frame.setPoint(to); Ed.render();
    const narrowed = rows().map(row => [...row.children].filter(span => span.dataset.len !== '0').map(span => span.textContent).join('')).join('\\n');
    L.call('copy-region-as-kill', [from + 1, to + 1]);
    const copied = L.call('current-kill', [0]);
    L.call('widen', []); draw(view);
    Ed.applyOps(a, [[spans[0][1], '', 'Z']]); Ed.render();
    const moved = click(repeat + 5), shifted = L.call('projection-location', [view, moved + 1]);
    return JSON.stringify({ mapped, original, actualText, text, synthetic, emoji,
      correctPick: clicked === repeat + 4 && loc.car === a && loc.cdr === next + 5,
      moved: moved === repeat + 5 && shifted.car === a && shifted.cdr === next + 6,
      narrowed, copied, expected: text.slice(from, to) });
  `);
  const value = JSON.parse(result);
  assert.equal(value.actualText, value.text);
  assert.deepEqual(value.mapped, value.original);
  assert.equal(value.synthetic, true);
  assert.equal(value.correctPick, true);
  assert.equal(value.moved, true);
  assert.equal(value.emoji, '💧');
  assert.equal(value.narrowed, value.expected);
  assert.equal(value.copied, value.expected);
});
