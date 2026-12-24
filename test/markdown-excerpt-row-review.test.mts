import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, keys, eval: ev } = await startEdwin({ mode, workers: false });
let cols = 8, serial = 0;
Ed.makeFrame(null, { backend: { size: () => ({ cols, rows: 22 }), draw() {} } });
const hostRows = !!L.get('window-text-row');
function open(text: string, point = 0, width = 8, wrap = false, evil = false) {
  Ed.deleteOtherWindows(E.sel);
  cols = width;
  const b = Ed.getBufferCreate(`row-review-${++serial}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = point;
  ev(`(evil-${evil ? 'normal' : 'emacs'}-state) (set! display-line-numbers #f) (set! truncate-lines #t) (visual-line-mode ${wrap ? 1 : -1})`);
  Ed.render();
  return b;
}
function start() { return hostRows ? ev('(window-text-start (capture-buffer-edit-target))') - 1 : E.sel.start; }

const block = 'abcdefghijklm\nsecond\nthird\nfourth\nfifth\nsixth\n';
test('1: wrapped dj, counted yk and delete-repeat use logical lines', async () => {
  const b = open(block, 3, 8, true, true);
  await keys('d j'); assert.equal(b.text, 'third\nfourth\nfifth\nsixth\n');
  await keys('.'); assert.equal(b.text, 'fifth\nsixth\n');
  b.text = block; b.pt = block.indexOf('fifth') + 1;
  await keys('3 y k');
  assert.equal(ev('(evil-get-register #\\")'), 'second\nthird\nfourth\nfifth\n');
});

test('2: a fold headed outside narrowing is not a reachable row', async () => {
  const b = open('h\nhidden\ntail', 9);
  Ed.setBufferFolds(b, [{ s: 1, e: 8 }]);
  Ed.restrictBuffer(b, 2, b.text.length);
  await keys('C-p');
  assert.equal(b.pt, 9); assert.match(E.echo, /Beginning of buffer/i);
});

test('3: failure at a secondary cursor preserves both remembered columns', async () => {
  const b = open('abcdef\nx\nabcdef\nabcdef\nx', 4, 20);
  const secondary = b.text.lastIndexOf('abcdef') + 4;
  ev(`(add-cursor ${secondary + 1})`);
  await keys('C-n'); assert.equal(b.pt, 8, E.echo);
  const before = ev('(vector-ref (cursor-set) 1)');
  await keys('C-n'); assert.match(E.echo, /End of buffer/i);
  assert.deepEqual(ev('(vector-ref (cursor-set) 1)'), before);
  await keys('C-p'); assert.equal(b.pt, 4, E.echo);
  assert.equal(ev('(vector-ref (cursor-set) 1)')[1][1], secondary + 1, E.echo);
});

test('4: Evil C-e scrolls one wrap and keeps any already visible point', async () => {
  const b = open('a'.repeat(48) + '\nnext\nlast', 11, 8, true, true);
  await keys('C-e');
  assert.deepEqual([start(), b.pt], [8, 11], E.echo);
  assert.equal(Ed.visibleTextRows(E.sel)[0][0].start, 8);
});

test('5: cold long rows and long indentation do not refuse a one-row command', async () => {
  const b = open('a'.repeat(131073) + '\nx', 0);
  await keys('C-n'); assert.equal(b.pt, 131074, E.echo);
  const text = 'top\n' + ' '.repeat(5000) + 'x\nlast';
  const c = open(text, 0, 60, false, true);
  await keys('1 C-d'); assert.equal(c.pt, 5004, E.echo);
});

test('6: a short wrapped row keeps the landing; an exact-width EOL has a caret row', async () => {
  const b = open('abcdefgh\nab cdefghij', 7, 8, true);
  await keys('C-n'); assert.equal(b.pt, 11, E.echo); // Last character of the row `ab `, not the next row.
  const c = open('abcdefgh\nx', 8, 8, true);
  await keys('C-p'); assert.equal(c.pt, 0, E.echo);
});

test('7: a tab rendered as one space is the same wrap break in motion and paint', async () => {
  const b = open('1234567\tabcdef', 0, 10, true, true);
  const rows = Ed.visibleTextRows(E.sel);
  assert.equal(rows[1][0].start, 8);
  await keys('g j'); assert.equal(b.pt, rows[1][0].start, E.echo);
});

test('model paint and gj wrap a multi-cell grapheme as one unit', async () => {
  const b = open('abcdef👩‍💻fgh', 0, 8, true, true);
  const rows = Ed.visibleTextRows(E.sel);
  assert.equal(rows[1][0].start, 'abcdef'.length);
  await keys('g j');
  assert.equal(b.pt, rows[1][0].start, E.echo);
});

const numbered = Array.from({ length: 60 }, () => 'abcdef\n').join('');
test('9a: a counted page changes only the viewport while point stays in view', async () => {
  const b = open(numbered, 9 * 7 + 4, 20);
  await keys('C-u 1 C-v'); assert.deepEqual([start(), b.pt], [7, 67], E.echo);
});
test('9b: the last partial row still has an end gap; minus reverses a whole page', async () => {
  const b = open('abc', 1);
  await keys('C-v'); assert.equal(b.pt, 3, E.echo);
  await keys('M-v'); assert.equal(b.pt, 0, E.echo);
  const c = open(numbered, 25 * 7, 20);
  E.sel.start = 25 * 7;
  await keys('C-u - C-v');
  assert.equal(start(), (25 - Math.max(1, E.sel.rows - 2)) * 7, E.echo);
  assert.ok(c.pt >= start());
});

test('10a: an explicit half-page count is remembered in just that window', async () => {
  const b = open(numbered, 0, 20, false, true), w = E.sel;
  const other = Ed.splitWindow(w, 'right');
  await keys('3 C-d C-d'); assert.equal(b.pt, 6 * 7, E.echo);
  Ed.selectWindow(other);
  await keys('C-d'); assert.equal(b.pt, Math.max(1, Math.floor(other.rows / 2)) * 7, E.echo);
});
test('10b: full-page Vim scrolling places point at the leading edge of the page', async () => {
  const b = open(numbered, 9 * 7 + 3, 20, false, true);
  await keys('C-f'); assert.ok(start() > 0);
  assert.equal(b.pt, start(), E.echo);
});

test('10c: C-u goes on to the first line where the text cannot scroll further', async () => {
  const b = open(numbered, 0, 20, false, true), step = Math.max(1, Math.floor(E.sel.rows / 2));
  b.pt = (step + 2) * 7; Ed.render(); assert.equal(start(), 0);
  await keys('C-u'); assert.equal(b.pt, 2 * 7, E.echo); assert.equal(start(), 0);
  await keys('C-u'); assert.equal(b.pt, 0, E.echo);
});

test('11: repeated C-a escapes the prompt field', async () => {
  const b = open('prompt: typing', 12, 20);
  ev("(put-text-property 1 9 'field 'prompt)");
  await keys('C-a'); assert.equal(b.pt, 8, E.echo);
  await keys('C-a'); assert.equal(b.pt, 0, E.echo);
  const wrapped = open('p'.repeat(20) + 'typing', 22, 8, true);
  ev("(put-text-property 1 21 'field 'prompt)");
  await keys('C-a'); assert.equal(wrapped.pt, 20, E.echo);
  await keys('C-a'); assert.equal(wrapped.pt, 0, E.echo);
});

test('12a: no goal comes back after a horizontal round trip and a refusal', async () => {
  const b = open('abcdef\nx', 4, 20);
  await keys('C-n C-b C-f C-n C-p'); assert.equal(b.pt, 1, E.echo);
});
test('12b: $ in one window never changes the goal in another', async () => {
  const b = open('abcd\nxyzzy', 0, 20, false, true), w = E.sel;
  const other = Ed.splitWindow(w, 'right'); other.pt = 0;
  await keys('$'); Ed.selectWindow(other); await keys('j'); assert.equal(b.pt, 5, E.echo);
});
test('12c: a refused horizontal motion does not break the vertical goal', async () => {
  const b = open('abcdef\nx\nabcdef', 4, 20, false, true);
  await keys('j l'); assert.match(E.echo, /End of line/i);
  await keys('k'); assert.equal(b.pt, 4, E.echo);
});

test('13: a single-step row query never traverses an entire new fold index', { skip: !hostRows }, () => {
  const b = open('h\nhide\n'.repeat(3000) + 'tail');
  Ed.setBufferFolds(b, Array.from({ length: 3000 }, (_, i) => ({ s: 7 * i + 1, e: 7 * i + 6 })));
  const rope = b.rope, lineOf = rope.lineOf;
  let calls = 0;
  rope.lineOf = (p: number) => { calls++; return lineOf.call(rope, p); };
  try { ev("(window-text-row (capture-buffer-edit-target) 1 1 'visible 1 #f 'edge)"); }
  finally { rope.lineOf = lineOf; }
  assert.ok(calls < 64, `${calls} line-number lookups in a one-step motion`);
});

test('14: killing a buffer drops its remembered goal even when Scheme retained the object', { skip: !hostRows }, async () => {
  const b = open('abcdef\nx\nabcdef', 4, 20);
  await keys('C-n');
  assert.equal(ev("(window-goal-column 'visible)"), 4);
  assert.equal(ev("(let ((saved (current-buffer))) (kill-buffer saved) (with-current-buffer saved (window-goal-column 'visible)))"), false);
  assert.notEqual(E.sel.buffer, b);
});

test('15: a completed row continuation is idempotent', { skip: !hostRows }, () => {
  open('ab\tcd ef '.repeat(60), 0, 20, true);
  const [first, repeated] = ev(`(let* ((pin (capture-buffer-edit-target))
                                      (scan (lambda (c) (window-text-row pin 1 8 'screen 1 c)))
                                      (cursor (scan #f)))
                                 (let ((result (let loop ((c cursor)) (if (vector? c) c (loop (scan c))))))
                                   (vector result (scan cursor))))`);
  assert.deepEqual(first, repeated);
});

test('16: positions carried by markers are checked as integers', { skip: !hostRows }, () => {
  open('');
  assert.throws(() => ev("(buffer-field-span (capture-buffer-edit-target) (copy-marker +nan.0) 'right)"), /range|position/i);
  ev('(define malformed-position (point-marker))');
  ev('malformed-position').pos = NaN;
  assert.throws(() => ev("(buffer-field-span (capture-buffer-edit-target) malformed-position 'right)"), /range|position/i);
});
