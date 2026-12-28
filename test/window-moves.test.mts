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
  assert.ok(modes.includes('special-mode') && modes.includes('second-brain-agenda-mode') && modes.includes('dired-mode'), modes.join(' '));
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

/* The windows of LAYOUT, by the buffer they show: '-' stacks and '|' sets side by side, as in ['-', 'a', ['|', 'b', 'c']].
   SIZES are the shares of the outermost row or column. */
type Layout = string | ['-' | '|', ...Layout[]];
function build(layout: Layout, sizes?: number[]) {
  const node = (l: Layout): Edwin => {
    if (typeof l === 'string') return new Ed.Window(Ed.getBufferCreate(l));
    const [dir, ...kids] = l;
    return new Ed.Split(dir === '|' ? 'h' : 'v', kids.map(node));
  };
  E.root = node(layout); E.root.sizes = sizes;
  E.sel = Ed.windowList()[0];
}
// Where C-h, C-j, C-k and C-l go from each window; '.' for nowhere.
const MOVES: { name: string; layout: Layout; sizes?: number[]; to: Record<string, string> }[] = [
  { name: 'three rows, the middle one in two', layout: ['-', 'a', ['|', 'b', 'c'], 'd'], to: { a: '.b..', b: '.dac', c: 'bda.', d: '..b.' } },
  { name: 'three columns, the middle one in two', layout: ['|', 'a', ['-', 'b', 'c'], 'd'], to: { a: '...b', b: 'ac.d', c: 'a.bd', d: 'b...' } },
  { name: 'four rows', layout: ['-', 'a', 'b', 'c', 'd'], to: { a: '.b..', b: '.ca.', c: '.db.', d: '..c.' } },
  { name: 'four columns', layout: ['|', 'a', 'b', 'c', 'd'], to: { a: '...b', b: 'a..c', c: 'b..d', d: 'c...' } },
  { name: 'a low row between two tall ones', layout: ['-', 'a', ['|', 'b', 'c'], 'd'], sizes: [9, 2, 9], to: { a: '.b..', b: '.dac', c: 'bda.', d: '..b.' } },
  { name: 'a narrow column between two wide ones', layout: ['|', 'a', ['-', 'b', 'c'], 'd'], sizes: [49, 1, 49], to: { a: '...b', b: 'ac.d', c: 'a.bd', d: 'b...' } },
  { name: 'a tall window beside a stack', layout: ['-', ['|', 'a', ['-', 'b', 'c']], 'd'], to: { a: '.d.b', b: 'ac..', c: 'adb.', d: '..a.' } },
  { name: 'a stack beside a tall window', layout: ['-', ['|', ['-', 'a', 'b'], 'c'], 'd'], to: { a: '.b.c', b: '.dac', c: 'ad..', d: '..b.' } },
  { name: 'three over two', layout: ['-', ['|', 'a', 'b', 'c'], ['|', 'd', 'e']], to: { a: '.d.b', b: 'ad.c', c: 'be..', d: '..ae', e: 'd.c.' } },
  { name: 'three beside two', layout: ['|', ['-', 'a', 'b', 'c'], ['-', 'd', 'e']], to: { a: '.b.d', b: '.cad', c: '..be', d: 'ae..', e: 'c.d.' } },
  { name: 'a stack over three', layout: ['-', ['|', 'a', ['-', 'b', 'c']], ['|', 'd', 'e', 'f']], sizes: [15, 5],
    to: { a: '.d.b', b: 'ac..', c: 'afb.', d: '..ae', e: 'd.af', f: 'e.c.' } },
];
async function moves(to: Record<string, string>, note: string) {
  for (const from of Object.keys(to)) for (const [i, key] of ['C-h', 'C-j', 'C-k', 'C-l'].entries()) {
    Ed.selectWindow(Ed.windowList().find((w: Edwin) => w.buffer.name === from));
    await keys(key);
    assert.equal(E.sel.buffer.name, to[from][i] === '.' ? from : to[from][i], `${note}: ${key} from ${from}`);
  }
}

for (const { name, layout, sizes, to } of MOVES) {
  test(`the four keys stop at the window next to this one, in cells: ${name}`, async t => {
    const { size } = await grid(t);
    for (const [cols, rows] of [[101, 21], [100, 22], [80, 24], [211, 58], [79, 25]]) {
      size.cols = cols; size.rows = rows;
      build(layout, sizes);
      await moves(to, `${cols} by ${rows}`);
    }
  });
  test(`the four keys stop at the window next to this one, in pixels: ${name}`, async t => {
    await grid(t);
    const cells = L.get('window-geometry');
    t.after(() => L.set('window-geometry', cells));
    for (const scale of [1, 0.8, 1.5]) {
      build(layout, sizes);
      // As a page places them: at fractions of a pixel, and without a column between them.
      const place = (node: Edwin, x: number, y: number, w: number, h: number): Edwin[] => {
        if (node instanceof Ed.Window) return [[node, x, y, x + w, y + h]];
        const across = node.dir === 'h', all = node.children.reduce((sum: number, _: Edwin, i: number) => sum + (node.sizes?.[i] ?? 1), 0);
        return node.children.flatMap((kid: Edwin, i: number) => {
          const part = (node.sizes?.[i] ?? 1) / all, [kw, kh] = across ? [w * part, h] : [w, h * part], placed = place(kid, x, y, kw, kh);
          if (across) x += kw; else y += kh;
          return placed;
        });
      };
      const rows = place(E.root, 0.3, 31.6, 1349.7 * scale, 881.3 * scale);
      L.set('window-geometry', () => L.list(...rows));
      await moves(to, `scale ${scale}`);
    }
  });
}

test('undoing the arrangement brings back windows that fit only as they are drawn', async t => {
  const { size } = await grid(t);
  await keys('C-w o');
  size.rows = 13;
  await keys('C-w s C-w j C-w v C-w s C-w s');
  Ed.selectWindow(Ed.windowList()[0]);
  await keys('4 C-w -');
  size.rows = 9;
  const heights = () => { const rects = Ed.display.windowRects() as Edwin[]; return rects.map(r => r.bottom - r.top); };
  const before = heights();
  assert.deepEqual(before, [2, 2, 2, 2, 6]);
  await keys('C-w L');
  await keys('C-w u');
  assert.deepEqual(heights(), before, E.echo);
  size.rows = 8; // One row fewer than they need.
  await keys('C-w L');
  await keys('C-w u');
  assert.match(E.echo, /Not enough room/);
});

test('a resize and an equalizing are steps of their own to undo; the same key again is the same step', async t => {
  const { at } = await grid(t), steps = [at()];
  for (const change of ['5 C-w >', 'C-w + C-w + C-w +', 'C-w -', 'C-w =', 'C-w <', 'C-w v']) { await keys(change); steps.push(at()); }
  const last = steps.pop()!;
  for (const step of steps.reverse()) { await keys('C-w u'); assert.deepEqual(at(), step); }
  for (let i = 0; i < 6; i++) await keys('C-w C-r');
  assert.deepEqual(at(), last);
});

test('a resize or an equalizing that changes nothing leaves no step to undo', async t => {
  const { at } = await grid(t), depth = () => E.winHistory.length, before = depth();
  await keys('C-w =');
  assert.equal(depth(), before);
  await keys('9 9 9 C-w > 9 9 9 C-w +');
  const sized = at();
  assert.equal(depth(), before + 2);
  await keys('C-w > C-w +');
  assert.equal(depth(), before + 2);
  await keys('C-w l C-w h');
  ev('(resize-window (selected-window) -3 -3)');
  assert.equal(depth(), before + 3, 'both directions are one step');
  await keys('C-w u');
  assert.deepEqual(at(), sized);
});

test('a temporary window configuration keeps the sizes', async t => {
  const { at } = await grid(t);
  const save = () => { L.resetOps(); return L.call('%window-configuration-save', []); };
  const restore = (saved: unknown) => { L.resetOps(); L.call('%window-configuration-restore!', [saved]); };
  const equal = at(), first = save();
  await keys('5 C-w > 3 C-w +');
  const sized = at(), second = save();
  await keys('C-w o');
  restore(second);
  assert.deepEqual(at(), sized);
  restore(first);
  assert.deepEqual(at(), equal);
});

test('a temporary window configuration is restored whole before a hook changes the windows again', async t => {
  const { draw } = await grid(t);
  await keys('C-w o C-w s 4 C-w +');
  L.resetOps();
  const sized = draw().map(w => w.h), saved = L.call('%window-configuration-save', []);
  await keys('C-w o');
  let seen: number[] | undefined;
  const once = () => { L.removeHook('window-configuration-change-hook', once); seen = draw().map(w => w.h); Ed.splitWindow(null, 'below'); };
  L.addHook('window-configuration-change-hook', once);
  L.resetOps();
  L.call('%window-configuration-restore!', [saved]);
  await keys('ESC');
  assert.deepEqual(seen, sized);
  const heights = draw().map(w => w.h);
  assert.equal(heights.length, 3);
  assert.ok(heights.every(h => Number.isInteger(h) && h >= 2), JSON.stringify(heights));
  const split = E.root as Edwin;
  assert.ok(!split.sizes || split.sizes.length === split.children.length);
});

test('resizes that no key repeats are steps of their own to undo', async t => {
  const { at } = await grid(t), steps = [at()];
  // As two evaluations at M-:, both within the command eval-expression.
  E.thisCommand = E.lastCommand = L.intern('eval-expression');
  for (const by of ['1 0', '0 1', '0 1']) { ev(`(resize-window (selected-window) ${by})`); steps.push(at()); }
  steps.pop();
  for (const step of steps.reverse()) { await keys('C-w u'); assert.deepEqual(at(), step); }
});

test('closing a window selects the neighbour which takes its room', async t => {
  const { selected } = await grid(t);
  for (const [at, to] of [['d', 'c'], ['b', 'a']]) {
    Ed.selectWindow(Ed.windowList().find((w: Edwin) => w.buffer.name === at));
    await keys('C-w c');
    assert.equal(selected(), to, `${at} closed`);
    await keys('C-w u');
  }
  Ed.selectWindow(Ed.windowList().find((w: Edwin) => w.buffer.name === 'c'));
  await keys('C-w c');
  assert.equal(selected(), 'd', 'the next one before the one before it, as in Vim');
});
