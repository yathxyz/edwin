import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const { Ed, E, L, keys, eval: ev } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
let id = 0;
function buffer(text: string) {
  const b = Ed.getBufferCreate(`jump-test-${++id}`);
  b.text = text; b.pt = 0; Ed.setWindowBuffer(b); ev('(evil-normal-state)'); return b;
}
function fresh(text: string) {
  const w = Ed.splitWindow(E.sel, 'below'); Ed.selectWindow(w); Ed.deleteOtherWindows(w);
  return buffer(text);
}

test('C-o in a sibling does not consume the first window’s G jump', async () => {
  const b = fresh('one\ntwo\nthree'), w = E.sel, sibling = Ed.splitWindow(w, 'right');
  b.pt = 1; await keys('G'); assert.equal(b.pt, 8);
  Ed.selectWindow(sibling); b.pt = 5; await keys('C-o'); assert.equal(b.pt, 5, E.echo);
  Ed.selectWindow(w); await keys('C-o'); assert.equal(b.pt, 1, E.echo);
});

test('walk across buffers on the same line, skipping dead owners without resolving their names', async () => {
  const a = fresh('abc\ndef'), w = E.sel; ev('(evil-set-jump 2)');
  const dead = buffer('123\n456'); ev('(evil-set-jump 3)');
  const b = buffer('ghi\njkl'); ev('(evil-set-jump 3) (goto-char 6)');
  L.call('kill-buffer', [dead]); Ed.getBufferCreate(dead.name).text = 'reborn';
  Ed.applyOps(a, [[0, 0, 'long ']], 'remote');
  await keys('2 C-o'); assert.equal(E.current.name, a.name, E.echo); assert.equal(a.pt, 6);
  await keys('C-i'); assert.equal(E.current.name, b.name); assert.equal(b.pt, 2);
  await keys('C-i'); assert.equal(b.pt, 5); assert.equal(E.sel, w);
});

test('a refused cross-buffer landing does not switch buffers or install the return address', () => {
  const a = fresh('first\nsecond'); ev('(evil-set-jump 3) (narrow-to-region 7 11)');
  const b = buffer('here\nthere'); ev('(goto-char 6)');
  assert.throws(() => ev('(evil-jump-backward)'), /accessible|range/i);
  assert.equal(E.current.name, b.name); assert.equal(b.pt, 5); assert.equal(ev('(evil-get-marker #\\`)'), false);
  L.call('%with-current-buffer', [a, ev('(lambda () (widen))')]);
  ev('(evil-jump-backward)'); assert.equal(E.current.name, a.name); assert.equal(a.pt, 2);
  ev('(evil-jump-forward)'); assert.equal(E.current.name, b.name); assert.equal(b.pt, 5);
});

test('invalid new jump offsets leave the previous address and jump list intact', () => {
  const b = fresh('😀a\nbb\ncc'); ev('(evil-set-jump 6)');
  assert.throws(() => ev('(evil-set-jump 2)'), /grapheme/);
  ev('(narrow-to-region 5 10)'); assert.throws(() => ev('(evil-set-jump 3)'), /accessible|range/i);
  assert.equal(ev('(evil-get-marker #\\`)'), 6); ev('(goto-char 9) (evil-jump-backward)'); assert.equal(b.pt, 5);
});

test('successive C-SPC toggles mark activation without another push', async () => {
  fresh('abc'); ev('(evil-emacs-state)'); await keys('C-SPC'); assert.equal(ev('(mark-active?)'), true);
  await keys('C-SPC'); assert.equal(ev('(mark-active?)'), false); assert.equal(ev('(mark)'), 1);
});

test('C-u C-SPC pops buffer-local tracked marks, including marks pushed by Scheme', async () => {
  const b = fresh('abcde'); ev('(evil-emacs-state) (push-mark 1 #t) (goto-char 3)');
  await keys('C-@'); ev('(goto-char 1) (insert "++") (goto-char 8)');
  const other = buffer('another'); ev('(push-mark 4 #t) (push-mark 6 #t)');
  Ed.setWindowBuffer(b); await keys('C-u C-@'); assert.equal(b.pt, 4, E.echo);
  await keys('C-u C-@'); assert.equal(b.pt, 0, E.echo); assert.equal(other.mark, 5);
});

test('a refused mark pop preserves the inaccessible mark for after widening', async () => {
  const b = fresh('abcdef'); ev('(evil-emacs-state) (push-mark 2 #t) (push-mark 5 #t) (narrow-to-region 4 7)');
  await keys('C-u C-@'); assert.equal(b.pt, 4, E.echo);
  await keys('C-u C-@'); assert.equal(b.pt, 4); assert.match(E.echo, /accessible|range/i);
  ev('(widen)'); await keys('C-u C-@'); assert.equal(b.pt, 1, E.echo);
});

test('a focused fence jump survives its source being narrowed then widened while away', () => {
  const source = fresh('intro\n> ```js\n> first\n> second\n> ```\n');
  source.mode = 'markdown-mode'; const view = Ed.makeFenceExcerpt(source, source.text.indexOf('second'), 'code body');
  Ed.setWindowBuffer(view); ev('(goto-char 8) (evil-set-jump)');
  const b = buffer('elsewhere'), w = E.sel;
  L.call('%with-current-buffer', [source, ev('(lambda () (narrow-to-region 1 4))')]);
  assert.throws(() => ev('(evil-jump-backward)'), /accessible|range/i);
  assert.equal(E.current.name, b.name); assert.equal(ev('(evil-get-marker #\\`)'), false);
  L.call('%with-current-buffer', [source, ev('(lambda () (widen))')]);
  Ed.applyOps(source, [[0, 0, 'longer introduction\n']], 'remote');
  ev('(evil-jump-backward)'); assert.equal(E.current.name, view.name); assert.equal(view.pt, 7); assert.equal(E.sel, w);
});

test('return to the recorded excerpt occurrence; never adopt its replacement', () => {
  const source = fresh('alpha\nbeta\nend'), piece = { source, start: 0, end: source.rope.length };
  const view = Ed.makeExcerptList('two copies', [piece, '\n--\n', piece]);
  Ed.setWindowBuffer(view); view.pt = view.text.lastIndexOf('beta') + 1; ev('(evil-set-jump)');
  const b = buffer('elsewhere'); Ed.applyOps(source, [[1, 0, ' longer ']], 'remote');
  ev('(evil-jump-backward)'); assert.equal(E.current.name, view.name);
  assert.equal(view.pt, view.text.lastIndexOf('beta') + 1);
  ev('(evil-jump-forward)'); assert.equal(E.current.name, b.name);
  Ed.applyOps(source, [[0, source.text, 'replacement']], 'remote');
  assert.throws(() => ev('(evil-jump-backward)'), /accessible|range/i); assert.equal(E.current.name, b.name);
});

test('deleting a window releases just its jump markers, including off-screen sources', () => {
  const a = fresh('abc\ndef'), keep = E.sel, dead = Ed.splitWindow(keep, 'right');
  const ordinary = ev('(copy-marker 2)'); ev('(evil-set-jump 3)');
  const baseline = a.markers.size;
  Ed.selectWindow(dead); ev('(evil-set-jump 6)'); buffer('elsewhere');
  Ed.deleteWindow(dead); assert.equal(a.markers.size, baseline);
  Ed.applyOps(a, [[0, 0, '++']], 'remote'); assert.equal(L.call('marker-position', [ordinary]), 4);
  ev('(goto-char (point-max)) (evil-jump-backward)'); assert.equal(a.pt, 4);
});

test('focused views of the same fence keep independent mark rings', () => {
  const source = fresh('```js\nabcdef\n```\n'); source.mode = 'markdown-mode';
  const left = Ed.makeFenceExcerpt(source, 7, 'left body'), right = Ed.makeFenceExcerpt(source, 7, 'right body');
  Ed.setWindowBuffer(left); ev('(push-mark 1 #t) (push-mark 2 #t)');
  Ed.setWindowBuffer(right); ev('(push-mark 3 #t) (push-mark 4 #t)');
  Ed.setWindowBuffer(left); ev('(set-mark-command #t) (set-mark-command #t)'); assert.equal(left.pt, 0);
  Ed.setWindowBuffer(right); ev('(set-mark-command #t) (set-mark-command #t)'); assert.equal(right.pt, 2);
});
