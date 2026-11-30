import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const ed = await startEdwin({ workers: false });
const { Ed, E } = ed, D = Ed.display;
const size = { cols: 60, rows: 18 };
const backend = { gui: true, size: () => size, draw() {} };
const frame = Ed.makeFrame(null, { backend });
frame.focused = true;

type Segment = { text: string; x: number; w: number; f: number };
type Picture = { width: number; height: number; commands: unknown[] };
type Model = {
  lines: Segment[][];
  faces: { bg: string }[];
  windows: { y: number; h: number }[];
  drawings?: { picture: Picture; x: number; y: number; w: number; h: number }[];
};

function show(name: string, text: string, cols = 60, gui = true) {
  size.cols = cols;
  backend.gui = gui;
  Ed.selectFrame(frame);
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b);
  E.current = b;
  ed.eval(name.endsWith('.scm') ? '(scheme-mode)' : '(markdown-mode)');
  ed.eval('(set! display-line-numbers #f) (set! truncate-lines #f)');
  b.text = text;
  b.pt = E.sel.start = 0;
  return b;
}
function draw(): Model {
  Ed.renderFrame(frame);
  return frame.lastModel;
}
function segment(m: Model, match: RegExp) {
  for (const [y, row] of m.lines.entries()) {
    const hit = row.find(s => match.test(s.text));
    if (hit) return { ...hit, y };
  }
  assert.fail(`Missing cell segment ${match}`);
}
function pointer(action: 'down' | 'drag' | 'up', x: number, y: number, cellX = x + 0.5, cancel = false) {
  D.input(frame, { type: 'mouse', action, x, y, cellX, cancel, button: 0 });
}
// Pointer edits are in the top-level command queue, not the key queue.
const afterPointer = () => new Promise<void>(resolve => Ed.deferCommand(async () => resolve()));

test('a wrapped CJK inlay occupies two grid cells for its label but no buffer positions', async () => {
  const call = `(pick "界" '("界" "b"))`;
  const b = show('widget-wrap.scm', call + ' tail\n', D.strWidth(call) + 2);
  const m = draw(), hit = segment(m, /^\[界\]$/);
  assert.ok(hit.y > m.windows[0].y, 'the control wrapped with the end of the call');
  assert.equal(hit.w, 4);
  assert.notEqual(m.faces[hit.f].bg, m.faces[0].bg);
  assert.equal(D.posAt(frame, hit.x + 1, hit.y), null);
  assert.equal(D.posAt(frame, hit.x + 2, hit.y), null);
  assert.equal(D.posAt(frame, hit.x + 4, hit.y)?.pos, call.length, 'the editable suffix retains its UTF-16 offset');
  pointer('down', hit.x + 2, hit.y);
  pointer('up', hit.x + 2, hit.y);
  await afterPointer();
  assert.equal(b.text, `(pick "b" '("界" "b")) tail\n`);
});

test('a native slider previews while dragging and commits only the fractional release as one undo', async () => {
  const source = '(slider 0 0 100 1)\n';
  const b = show('widget-drag.scm', source);
  const hit = segment(draw(), /[━●─]/), track = hit.x + 1;
  pointer('down', track, hit.y);
  pointer('drag', track + 2, hit.y);
  pointer('drag', track + 4, hit.y);
  const preview = segment(draw(), /[━●─]/);
  assert.match(preview.text, /━{4}●/);
  assert.equal(b.text, source);
  pointer('up', track + 4, hit.y, track + 4.9);
  await afterPointer();
  assert.equal(b.text, '(slider 49 0 100 1)\n');
  Ed.undoStep(b);
  assert.equal(b.text, source);
});

test('fold or cancelled capture prevents a stale widget action', async () => {
  const source = '; heading\n(toggle #f)\n; trailing\n';
  const b = show('widget-fold.scm', source);
  let hit = segment(draw(), /^\[off\]$/);
  pointer('down', hit.x, hit.y);
  Ed.setBufferFolds(b, [{ s: source.indexOf('\n'), e: source.lastIndexOf('\n', source.length - 2) }]);
  pointer('up', hit.x, hit.y);
  await afterPointer();
  assert.equal(b.text, source);
  assert.ok(!draw().lines.some(row => row.some(s => s.text.includes('[off]'))));
  Ed.setBufferFolds(b, []);
  hit = segment(draw(), /^\[off\]$/);
  pointer('down', hit.x, hit.y);
  pointer('up', hit.x, hit.y, hit.x + 0.5, true);
  await afterPointer();
  assert.equal(b.text, source);
  pointer('down', hit.x, hit.y);
  pointer('up', hit.x, hit.y);
  await afterPointer();
  assert.equal(b.text, source.replace('#f', '#t'));
});

test('picture payload occupies one terminal row and native drawing rows, not source glyphs', () => {
  const payload = '[1,120,80,[["r",2,3,100,60,"#ff0000"]]]';
  const source = 'title\n```result image\n' + payload + '\n```\nending\n';
  const b = show('widget-picture.md', source, 30, false);
  const term = draw(), line = term.windows[0].y + 2;
  assert.equal(segment(term, /\[Picture 120×80\]/).y, line);
  assert.equal(segment(term, /ending/).y, line + 2);
  assert.equal(term.drawings, undefined);
  backend.gui = true;
  const native = draw(), [image] = native.drawings!;
  assert.equal(image.y, line);
  assert.ok(image.h > 1 && image.y + image.h <= native.windows[0].y + native.windows[0].h - 1);
  assert.equal(segment(native, /ending/).y, line + image.h + 1);
  assert.deepEqual([image.picture.width, image.picture.height], [120, 80]);
  assert.ok(!native.lines.some(row => row.some(s => s.text.includes('#ff0000'))));
  assert.equal(b.text, source);
});
