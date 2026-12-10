import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { startEdwin } from './headless.mts';

const { Ed, E, keys, eval: ev } = await startEdwin({ workers: false, mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const size = { cols: 16, rows: 5 };
let lines: string[] = [];
Ed.makeFrame(null, { backend: { size: () => size, draw: (m: { lines: { text: string }[][] }) => { lines = m.lines.map(r => r.map(s => s.text).join('')); } } });
function show(name: string, text: string, pt = 0) {
  const b = Ed.getBufferCreate(name); Ed.setWindowBuffer(b); b.text = text; b.pt = pt;
  size.cols = 16; size.rows = 5;
  ev('(evil-emacs-state) (set! display-line-numbers #f) (set! truncate-lines #t)'); Ed.render();
  return b;
}
afterEach(async () => { await keys('ESC'); });

test('folding a labeled row cancels the overlay and releases its key', async () => {
  const b = show('avy-fold-origin', 'x\nx\nend');
  await keys('<cmd:avy-goto-char> x'); assert.equal(lines[1].trimEnd(), 's');
  Ed.setBufferFolds(b, [{ s: 1, e: 3 }]); Ed.render();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(E.avy, null); assert.equal(lines[0].startsWith('x'), true);
  await keys('s');
  assert.equal(b.text, 'sx\nx\nend'); assert.equal(E.avy, null);
});
test('a smaller viewport drops the old label reader without consuming its next key', async () => {
  const b = show('avy-resize', '.\nx\nx');
  await keys('<cmd:avy-goto-char> x'); assert.equal(lines[2].trimEnd(), 's');
  size.rows = 3; Ed.render(); await keys('s'); assert.equal(b.text, 's.\nx\nx');
});
test('a direct cooperative read-position-label owns its origin', async () => {
  const b = show('avy-direct', '.x.x');
  ev(`(define-command (avy-test-read) (interactive) (goto-char (read-position-label '(2 4) "as")))
      (set-command-cooperative! 'avy-test-read)`);
  await keys('<cmd:avy-test-read>'); assert.equal(lines[0].trimEnd(), '.a.s');
  ev('(goto-char 2)'); await keys('s'); assert.equal(b.text, '.sx.x');
});
test('horizontal truncation excludes offscreen matches and follows the scrolled grid', async () => {
  const b = show('avy-truncated', '.z' + '.'.repeat(198) + 'z.');
  assert.equal(lines[0], '.z' + '.'.repeat(14)); await keys('<cmd:avy-goto-char> z'); assert.equal(b.pt, 1);
  b.pt = 201; Ed.render(); assert.match(lines[0], /z/); await keys('<cmd:avy-goto-char> z'); assert.equal(b.pt, 200);
});
test('a partially displayed wrap supplies only the rows actually drawn', async () => {
  const b = show('avy-wrapped', '.w' + '.'.repeat(64) + 'w'); ev('(set! truncate-lines #f)'); Ed.render();
  await keys('<cmd:avy-goto-char> w'); assert.equal(b.pt, 1);
});
test('the bounded literal scan counts displayed cells, not offscreen text', async () => {
  const b = show('avy-long', '.z' + '.'.repeat(18000)); await keys('<cmd:avy-goto-char> z'); assert.equal(b.pt, 1);
});
test('pairs cannot borrow the second character from behind a fold', async () => {
  const b = show('avy-seam', 'aa\nx\nbb'); Ed.setBufferFolds(b, [{ s: 2, e: 4 }]); Ed.render();
  assert.equal(lines[1].trimEnd(), 'bb'); await keys('<cmd:avy-goto-char-2> RET x'); assert.equal(b.pt, 0);
});
test('adjacent multi-key labels paint their next key on every glyph, retaining wide cells', async () => {
  const b = show('avy-adjacent', '😀😀😀😀!'); ev('(set! avy-keys "as")');
  try {
    await keys('<cmd:avy-goto-char> 😀'); assert.equal(lines[0].trimEnd(), 'a a s s !');
    await keys('s'); assert.equal(lines[0].trimEnd(), '😀😀a s !'); await keys('a'); assert.equal(b.pt, 4);
  } finally { ev('(set! avy-keys "asdfghjklqwertyuiopzxcvbnm")'); }
});
test('word and symbol starts differ at slash', async () => {
  const b = show('avy-word', 'foo/bar'); await keys('<cmd:avy-goto-symbol-1> b'); assert.equal(b.pt, 0);
  await keys('<cmd:avy-goto-word-1> b'); assert.equal(b.pt, 4);
});
test('a one-character Avy literal is accepted', async () => {
  const b = show('avy-constructor', '.x'); await keys('<cmd:avy-goto-char> x'); assert.equal(b.pt, 1);
});
test('a no-op Avy line jump leaves the previous backtick destination intact', async () => {
  const b = show('avy-no-op', 'alpha'); ev('(evil-normal-state) (evil-set-marker #\\` 4)');
  await keys('SPC l'); assert.equal(b.pt, 0); await keys('` `'); assert.equal(b.pt, 3);
});
test('one-key labels occupy a complete wide glyph, with no dangling surrogate', async () => {
  const b = show('avy-single-wide', '.😀😀😀!');
  await keys('<cmd:avy-goto-char-2> 😀 😀');
  assert.equal(lines[0].trimEnd(), '.a s 😀!'); await keys('s'); assert.equal(b.pt, 3);
  b.text = '.界界!'; b.pt = 0;
  await keys('<cmd:avy-goto-char> 界');
  assert.equal(lines[0].trimEnd(), '.a s !'); await keys('s'); assert.equal(b.pt, 2);
});
test('a partially clipped wide glyph is not searchable, and a clipped blank line lands on a drawn cell', async () => {
  const b = show('avy-cut-cell', '.'.repeat(15) + '界');
  await keys('<cmd:avy-goto-char> 界'); assert.equal(b.pt, 0);
  b.text = ' '.repeat(24); b.pt = 0;
  await keys('<cmd:avy-goto-line>'); assert.equal(b.pt, 15);
});
test('vertical scrolling while labels are up releases the pending key at the original point', async () => {
  const b = show('avy-scroll', 'x\n.\nx\n.', 2);
  await keys('<cmd:avy-goto-char> x'); assert.equal(lines[0].trimEnd(), 'a');
  Ed.scrollWindow(E.sel, 1); Ed.render(); await keys('a'); assert.equal(b.text, 'x\na.\nx\n.');
});
test('one interactive landing publishes one backtick origin', async () => {
  const b = show('avy-once', 'alpha\nbeta');
  const writes: number[] = [];
  const marks = new Proxy(b.marks, { set(table, key, value) {
    if (key === '`') writes.push(value);
    return Reflect.set(table, key, value);
  } });
  Object.defineProperty(b, 'marks', { configurable: true, get: () => marks });
  try { await keys('<cmd:avy-goto-char> b'); assert.equal(b.pt, 6); assert.deepEqual(writes, [0]); }
  finally { delete b.marks; }
});
