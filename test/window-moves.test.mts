/* Moving between, exchanging, moving and resizing windows by key, in a frame without a page. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

const { Ed, E, L, keys, eval: ev } = await startEdwin({ workers: false, mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const scratch = Ed.getBuffer('*scratch*');

/* Four windows on buffers a, b, c, d: a | b above, c | d below, a selected. */
async function grid(t: TestContext, cols = 81, rows = 21) {
  const size = { cols, rows };
  let model: Edwin;
  const frame = Ed.makeFrame(null, { buffer: scratch, backend: { size: () => size, draw: (m: Edwin) => { model = m; } } });
  frame.focused = true;
  t.after(() => frame.destroy());
  const a = E.sel, c = Ed.splitWindow(a, 'below'), b = Ed.splitWindow(a, 'right'), d = Ed.splitWindow(c, 'right');
  for (const [w, name] of [[b, 'b'], [c, 'c'], [d, 'd'], [a, 'a']]) { Ed.selectWindow(w); Ed.setWindowBuffer(Ed.getBufferCreate(name)); }
  await keys('ESC');
  const draw = () => { Ed.render(); return model.windows as Edwin[]; };
  /* [columns, rows] of each window as drawn, and the buffers row by row */
  const at = () => Object.fromEntries(draw().map(w => [w.buffer, [w.x, w.y, w.w, w.h]])) as Record<string, number[]>;
  return { size, draw, at, selected: () => draw().find(w => w.selected)!.buffer as string };
}

test('C-h, C-j, C-k and C-l go to the window on that side, and say so when there is none', async t => {
  const { selected, draw } = await grid(t);
  for (const [key, to] of [['C-l', 'b'], ['C-j', 'd'], ['C-h', 'c'], ['C-k', 'a'], ['C-w l', 'b'], ['C-w j', 'd'], ['C-w h', 'c'], ['C-w k', 'a']]) {
    await keys(key);
    assert.equal(selected(), to, key);
  }
  await keys('C-h');
  assert.equal(selected(), 'a');
  assert.match(E.echo, /No window left/);
  await keys('v C-l');
  assert.equal(selected(), 'b', 'from Visual state');
  assert.equal(draw().length, 4);
});

test('from a window as wide as two others, C-k goes to the left one at any width', async t => {
  const { size, selected } = await grid(t);
  await keys('C-w j C-w l C-w c');
  for (const cols of [80, 81]) {
    size.cols = cols;
    await keys('C-j');
    assert.equal(selected(), 'c');
    await keys('C-k');
    assert.equal(selected(), 'a', `${cols} columns`);
  }
});

test('the four keys mean the same in every kind of buffer', () => {
  const own: Record<string, RegExp> = {
    'git-status-mode': /^git-/, 'git-revision-mode': /^git-/, 'jj-change-mode': /^(git|jj)-/, 'git-timemachine-mode': /^git-timemachine-/,
  };
  const want: Record<string, string> = { 'C-h': 'windmove-left', 'C-j': 'windmove-down', 'C-k': 'windmove-up', 'C-l': 'windmove-right' };
  const modes = Object.keys(Ed.MODE_NAMES).filter(m => m !== 'minibuffer-mode');
  assert.ok(modes.includes('special-mode') && modes.includes('brain-agenda-mode') && modes.includes('dired-mode'), modes.join(' '));
  const b = Ed.getBufferCreate('kinds');
  Ed.setWindowBuffer(b);
  for (const mode of modes) for (const state of ['normal', 'visual', 'motion']) {
    b.mode = mode; b.evilState = state;
    for (const key of Object.keys(want)) {
      const got = String(Ed.lookupKey(key)?.name ?? Ed.lookupKey(key));
      if (own[mode] && (key === 'C-j' || key === 'C-k')) assert.match(got, own[mode], `${mode} ${state} ${key}`);
      else assert.equal(got, want[key], `${mode} ${state} ${key}`);
    }
  }
  b.mode = 'fundamental-mode'; b.evilState = 'normal';
});

test('C-w x exchanges two windows and leaves the cursor where it is on the screen', async t => {
  const { at, selected } = await grid(t), before = at();
  await keys('C-w x');
  assert.deepEqual(at(), { ...before, a: before.b, b: before.a });
  assert.equal(selected(), 'b');
  await keys('C-w j C-w l C-w x');
  assert.deepEqual([at().d, at().c], [before.c, before.d], 'the last window goes with the one before it');
  assert.equal(selected(), 'c');
});

test('C-w H J K L give the window a whole edge, and winner-undo takes it back', async t => {
  const { at, selected } = await grid(t), before = at(), height = before.a[3] + before.c[3];
  await keys('C-w l C-w H');
  assert.equal(selected(), 'b');
  assert.deepEqual(at().b, [0, 0, 40, height]);
  await keys('C-w L');
  assert.deepEqual(at().b, [41, 0, 40, height]);
  await keys('C-w K');
  assert.deepEqual(at().b.slice(0, 3), [0, 0, 81]);
  await keys('C-w J');
  assert.deepEqual([at().b[0], at().b[2], at().b[1] + at().b[3]], [0, 81, height]);
  for (let i = 0; i < 4; i++) await keys('C-w u');
  assert.deepEqual(at(), before);
});

test('C-w + - > < resize by a count, stop at what the others need, and C-w = shares again', async t => {
  const { at, size, draw } = await grid(t), before = at();
  await keys('3 C-w +');
  assert.deepEqual([at().a[3], at().b[3], at().c[3]], [before.a[3] + 3, before.b[3] + 3, before.c[3] - 3]);
  await keys('C-w -');
  assert.equal(at().a[3], before.a[3] + 2);
  await keys('5 C-w >');
  assert.deepEqual([at().a[2], at().b[2], at().c[2]], [45, 35, 40], 'only the row of the window changes');
  await keys('C-w <');
  assert.equal(at().a[2], 44);
  await keys('9 9 9 C-w > 9 9 9 C-w +');
  assert.deepEqual([at().b[2], at().c[3]], [1, 2]);
  await keys('9 9 9 C-w <');
  assert.equal(at().a[2], 1);
  size.cols = 41; size.rows = 11;
  assert.equal(draw().length, 4, 'a smaller frame still shows every window');
  size.cols = 81; size.rows = 21;
  await keys('C-w =');
  assert.deepEqual(at(), before);
});

test('opening or closing a window shares its row or column again', async t => {
  const { at } = await grid(t);
  await keys('5 C-w > C-w v');
  const row = Object.values(at()).filter(r => r[1] === 0);
  assert.ok(row.every(r => Math.abs(r[2] - 26) <= 1), JSON.stringify(row));
  await keys('5 C-w > C-w c');
  assert.equal(at().b[2], 40);
});

test('undoing a move or a split brings the sizes back', async t => {
  const { at } = await grid(t);
  await keys('4 C-w > 2 C-w +');
  const sized = at();
  for (const change of ['C-w L', 'C-w v']) {
    await keys(change);
    assert.notDeepEqual(at(), sized, change);
    await keys('C-w u');
    assert.deepEqual(at(), sized, change);
  }
  await keys('C-w = C-w C-r');
  assert.equal(Object.keys(at()).length, 4);
});

test('equal shares still leave a nested stack the rows it needs', async t => {
  const { size, draw } = await grid(t);
  await keys('C-w o C-w s C-w j C-w v C-w s C-w s');
  size.rows = 9;
  assert.equal(draw().length, 5);
  await keys('C-w =');
  assert.equal(draw().length, 5);
});

test('one window has no other to exchange with or to take room from', async t => {
  const { draw } = await grid(t);
  await keys('C-w o');
  for (const [key, said] of [['C-w x', /No other window/], ['C-w H', /No other window/], ['C-w +', /No window above or below/], ['C-w >', /No window beside/], ['C-w =', /^/]] as const) {
    E.echo = '';
    await keys(key);
    assert.match(E.echo, said, key);
  }
  assert.equal(draw().length, 1);
});

test('without a frame, and in one too small for its windows, the keys still find them', async t => {
  assert.equal(E.frame, null);
  const right = Ed.splitWindow(null, 'right');
  await keys('ESC');
  await keys('C-l');
  assert.equal(E.sel, right);
  Ed.deleteOtherWindows(right);
  const { size, draw } = await grid(t);
  size.cols = 2; size.rows = 5;
  assert.equal(draw().length, 1);
  await keys('C-l C-j');
  assert.equal(E.current.name, 'd');
  assert.throws(() => { L.resetOps(); ev(`(resize-window 'x 1 1)`); }, /expected a window/);
});
