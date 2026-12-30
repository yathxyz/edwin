// The display seam (DT0): model frames drawn on a cell grid for a backend that is not a page (src/display.ts).
// A fake backend records each model; the faces and the palette are checked against the stylesheets they mirror.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

type Globals = typeof globalThis & { L: Edwin; EdSchemeDev: Edwin };
/* The model a model frame hands its backend (src/display.ts). */
interface Face { fg?: string; bg?: string; weight?: number; bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; box?: boolean }
interface Segment { x: number; w: number; text: string; f: number }
interface Model {
  cols: number; rows: number; theme: 'light' | 'dark'; focused: boolean; title: string;
  faces: Face[]; lines: Segment[][];
  cursor: { x: number; y: number; shape: 'box' | 'bar' | 'hbar' | 'half' | 'hollow'; color: string; fg: string } | null;
  ghosts: { x: number; y: number }[];
  presence: { x: number; y: number; label: string; color: string }[];
  windows: { id: number; x: number; y: number; w: number; h: number; selected: boolean; buffer: string; start: number; lastLine: number }[];
}
/* A rule's declarations as the face tables spell them. */
type Spec = { fg?: string[]; mix?: number; bg?: string[]; w?: number; i?: number; u?: number | string; s?: number; box?: number; hide?: number; a?: number };

/* Boot with a host that keeps the stylesheets the modes register, for the face checks. */
const host = createHost({ workers: false });
const sheets: Record<string, string> = {};
host.page.addStyle = (id, css) => { sheets[id] = css; };
const Ed = loadEdwin(host);
Ed.boot({ host });
await Ed.whenIdle();
const E = Ed.E, L = (globalThis as Globals).L, D = Ed.display;
const feed = async (keys: string[]) => { for (const k of keys) Ed.feedKey(k); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch === '\t' ? 'TAB' : ch)));
const ev = (src: string) => { L.resetOps(); return L.evalText(src); };
ev('(set! display-line-numbers #f)');   // init.scm turns them on; the test of the gutter turns them on again

let size = { cols: 60, rows: 16 }, model: Model | null = null, bells = 0, repaints = 0, selectedDraws = 0;
const backend = { size: () => size, draw: (m: Model) => { model = m; selectedDraws++; }, bell: () => { bells++; }, repaint: () => { repaints++; } };
const frame = Ed.makeFrame(null, { backend });
frame.focused = true;
const draw = () => { Ed.render(); return model!; };
const row = (m: Model, y: number) => m.lines[y].map(s => s.text).join('');
const rows = (m: Model) => m.lines.map((_, y) => row(m, y));
/* The face of the cell at X, Y. */
const faceAt = (m: Model, x: number, y: number) => { const s = m.lines[y].find(s => x >= s.x && x < s.x + s.w)!; return m.faces[s.f]; };
/* A fresh buffer NAME in MODE holding TEXT, shown in a single window, point at POS. */
async function show(name: string, mode: string, text: string, pos = 0) {
  await keys('ESC');
  if (E.mini) Ed.abortMini();
  Ed.deleteOtherWindows();
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b); E.current = b;
  ev(`(${mode})`);
  b.text = text; b.pt = pos; E.sel.start = 0;
  return b;
}

test('a model frame needs a backend with size and draw, and draws through it', () => {
  assert.throws(() => Ed.makeFrame(null, { backend: {} }), /backend/);
  assert.ok(E.frames.includes(frame) && E.frame === frame);
  assert.equal(frame.root, null);
  assert.equal(frame.el('echo'), null, 'a model frame has no page parts');
  const m = draw();
  assert.equal(m.cols, 60); assert.equal(m.rows, 16); assert.equal(m.lines.length, 16);
  for (const r of m.lines) {
    assert.equal(r[0].x, 0);
    assert.equal(r.reduce((n, s) => n + s.w, 0), 60, 'segments cover the row');
    for (let i = 1; i < r.length; i++) assert.equal(r[i].x, r[i - 1].x + r[i - 1].w);
  }
  assert.deepEqual(m.faces[0], D.resolveFace('default', m.theme));
});

test('text, the modeline and the echo area land on their rows; the cursor is reported, not painted', async () => {
  await show('d1.scm', 'scheme-mode', '(define (f x) "doc" x)\n; note\n', 3);
  ev('(evil-normal-state)');
  const m = draw();
  assert.equal(row(m, 0).trimEnd(), '(define (f x) "doc" x)');
  assert.equal(row(m, 1).trimEnd(), '; note');
  const ml = row(m, m.rows - 2);
  assert.match(ml, /NORMAL .*d1\.scm.*L1 C3.*\(Scheme\)/);
  assert.deepEqual([m.cursor!.x, m.cursor!.y, m.cursor!.shape], [3, 0, 'box']);
  const pal = D.PALETTE[m.theme];
  assert.equal(faceAt(m, 1, 0).fg, pal.kw, '"define" is a keyword');
  assert.equal(faceAt(m, 1, 0).weight, 500);
  assert.equal(faceAt(m, 15, 0).fg, pal.dc, 'a docstring');
  assert.equal(faceAt(m, 0, 1).fg, pal.cm); assert.ok(faceAt(m, 0, 1).italic, 'comments are italic');
  assert.equal(faceAt(m, 3, 0).bg, pal.hl, 'the cursor cell keeps the current line background (the backend draws the cursor)');
  assert.equal(faceAt(m, 40, 0).bg, pal.hl, 'the current line is highlighted across the window');
  assert.equal(faceAt(m, 40, 1).bg, pal.bg);
  assert.equal(faceAt(m, 40, m.rows - 2).bg, pal['ml-bg']);
  assert.deepEqual(m.windows.map(w => [w.x, w.y, w.w, w.h, w.selected, w.buffer]), [[0, 0, 60, 15, true, 'd1.scm']]);
  assert.equal(m.title, 'd1.scm');
  ev('(evil-insert-state)'); assert.equal(draw().cursor!.shape, 'bar');
  assert.equal(model!.cursor!.color, pal['cursor-insert']);
  frame.focused = false; assert.equal(draw().cursor!.shape, 'hollow'); frame.focused = true;
  ev('(evil-normal-state)');
});

test('a three-row frame hides the tab strip to give text, modeline, and echo a row each', async t => {
  await ev('(tab-new)');
  t.after(async () => { size.rows = 16; await ev('(tab-close)'); });
  await show('tiny-grid.txt', 'fundamental-mode', 'editable text');
  Ed.message('tiny echo');
  size.rows = 4;
  assert.equal(draw().windows[0].y, 1);
  assert.equal(D.posAt(frame, 1, 0).area, 'tab');

  size.rows = 3;
  const m = draw();
  assert.equal(row(m, 0).trimEnd(), 'editable text');
  assert.match(row(m, 1), /tiny-grid\.txt/);
  assert.equal(row(m, 2).trimEnd(), 'tiny echo');
  assert.deepEqual([m.windows[0].y, m.windows[0].h, m.cursor?.y], [0, 2, 0]);
  assert.deepEqual([0, 1, 2].map(y => D.posAt(frame, 1, y).area), ['text', 'modeline', 'echo']);
});

test('narrow tab labels clip whole emoji and keep painted tab cells aligned with mouse hits', async t => {
  const buf = await show('tab-label.txt', 'fundamental-mode', '');
  const first = frame.tab, emoji = '👩‍💻';
  buf.modified = true;
  await ev(`(tab-rename "x${emoji}tail")`);
  await ev('(tab-new)');
  t.after(async () => {
    size.cols = 60;
    await ev('(tab-close 2)');
    await ev('(tab-rename "")');
    buf.modified = false;
  });
  await ev('(tab-rename "next")');
  const second = frame.tab;
  const tabAt = (x: number) => D.posAt(frame, x, 0).tab;

  size.cols = 20;
  assert.equal(row(draw(), 0).trimEnd(), ' 1: x  *   2: next');
  assert.equal(tabAt(7), first, 'the modified marker belongs to the first tab');
  assert.equal(D.posAt(frame, 9, 0).area, 'tab-bar');
  assert.equal(tabAt(11), second);

  size.cols = 24;
  assert.equal(row(draw(), 0).trimEnd(), ` 1: x${emoji}*   2: next`);
  for (let x = 5; x < 10; x++) assert.equal(tabAt(x), first, 'all emoji and marker cells hit the first tab');
  assert.equal(D.posAt(frame, 11, 0).area, 'tab-bar');
  assert.equal(tabAt(13), second);
});

test('long lines wrap after the last space that fits; truncate-lines keeps one row and scrolls to the cursor', async () => {
  const words = Array.from({ length: 20 }, (_, i) => 'word' + i).join(' ');
  const b = await show('d2.txt', 'fundamental-mode', words + '\nnext\n', 0);   // text-mode turns on visual-line-mode, which wraps truncated lines
  let m = draw();
  const r0 = row(m, 0), r1 = row(m, 1);
  assert.ok(r0.trimEnd().endsWith('word9'), r0);
  assert.ok(r1.startsWith('word10 '), r1);
  b.pt = words.length - 1;
  m = draw(); assert.equal(m.cursor!.y, 2);
  assert.equal(row(m, 3).trimEnd(), 'next');
  ev('(set! truncate-lines #t)');
  m = draw();
  assert.ok(m.cursor!.x < 60 && row(m, 0).includes('word19'), 'the window scrolled sideways to the cursor');
  assert.equal(row(m, 1).trim(), '', 'the whole window scrolls, as the page\'s view does');
  b.pt = 0; m = draw();
  assert.equal(row(m, 0), words.slice(0, 60)); assert.equal(row(m, 1).trimEnd(), 'next');
  ev('(set! truncate-lines #f)');
});

test('a viewport deep in a long uniform wrap retains faces, hit mapping and the final cursor gap', async () => {
  const start = 60_000, text = 'a'.repeat(start) + 'XYZ' + 'x'.repeat(57);
  const b = await show('long-wrap.txt', 'fundamental-mode', text, start + 1);
  ev(`(evil-emacs-state) (put-text-property ${start + 1} ${start + 4} 'face 'kw)`);
  const m = draw(), { x, y } = m.cursor!;
  assert.equal(x, 1);
  assert.equal(row(m, y).slice(0, 3), 'XYZ');
  assert.equal(D.posAt(frame, x, y).pos, start + 1);
  assert.notDeepEqual(faceAt(m, x, y), faceAt(m, x + 3, y));
  b.pt = text.length;
  const end = draw().cursor!;
  assert.equal(end.x, 0);
  assert.equal(D.posAt(frame, end.x, end.y).pos, text.length);
});

test('a long line with spaces breaks where a short one does and makes glyphs only for the rows it shows', async () => {
  let seed = 7;
  const random = (n: number) => (seed = seed * 48271 % 2147483647) % n;
  let text = '';
  while (text.length < 90_000) text += 'w'.repeat(random(20) ? random(12) : 130) + ' '.repeat(random(30) ? 1 : 1 + random(70));
  const b = await show('long-words.txt', 'fundamental-mode', text, 0);
  ev(`(evil-emacs-state) (do ((i 1 (+ i 100))) ((> i 50000)) (put-text-property i (+ i 7) 'face 'kw))`);
  const fromCodePoint = String.fromCodePoint;
  for (const pt of [0, 3, 45_000, 45_003, 80_123, text.length - 1, text.length]) {
    b.pt = pt;
    const line = Ed.renderBuffer(b, { ...Ed.windowState(E.sel).opts, runs: true, html: false, from: 0, count: 1 })[0];
    const expected: { t: string; p: number; k: string }[][] = D.wrap(D.glyphsOf(line), 60);
    let made = 0, m: Model;
    String.fromCodePoint = (...cp) => { made++; return fromCodePoint(...cp); };
    try { m = draw(); } finally { String.fromCodePoint = fromCodePoint; }
    assert.ok(made < 2000, `${made} characters laid out one by one`);
    assert.equal(D.posAt(frame, m.cursor!.x, m.cursor!.y).pos, pt);
    const top = D.posAt(frame, 0, 0).pos, first = expected.findIndex(r => r[0].p === top);
    for (let y = 0; y < 14 && first + y < expected.length; y++) {
      const want = expected[first + y];
      assert.equal(row(m, y).trimEnd(), want.map(g => g.t).join('').trimEnd());
      want.forEach((g, x) => assert.equal(faceAt(m, x, y).fg === D.PALETTE[m.theme].kw, g.k === 'kw', `the face at ${g.p}`));
    }
  }
});

test('a picture below a long line does not repeat its line number', async () => {
  const text = 'word '.repeat(900);
  const b = await show('long-picture.txt', 'fundamental-mode', text, 0);
  const { inlineImages } = Ed, usual = size;
  size = { cols: 200, rows: 40 };
  let shown: Model | null = null;
  const win = Ed.makeFrame(null, { backend: { gui: true, size: () => size, draw: (m: Model) => { shown = m; } } });
  Ed.inlineImages = { active: () => true, at: () => [{ replace: false, note: '[picture]' }] };
  ev('(set! display-line-numbers #t)');
  try {
    Ed.selectFrame(win); Ed.setWindowBuffer(b); draw();
    const all = rows(shown!), at = all.findIndex(r => r.includes('[picture]'));
    assert.ok(at > 20, 'the picture is below the text');
    assert.match(all[0], /^ *1 word/);
    assert.match(all[at], /^ +\[picture\]/);
  } finally {
    ev('(set! display-line-numbers #f)'); Ed.inlineImages = inlineImages; size = usual;
    Ed.selectFrame(frame); Ed.deleteFrame(win);
  }
});

test('gj and gk step through wrapped text around a fold without exposing the selected hidden rows', async () => {
  const head = 'h'.repeat(70), hidden = 'private'.repeat(11), tail = 'z'.repeat(70);
  const b = await show('*wrapped selection*', 'fundamental-mode', [head, hidden, tail].join('\n'), head.length + 1 + 62);
  const mark = b.pt, pt = mark + 2, fold = { s: head.length, e: head.length + 1 + hidden.length };
  const expectSelection = (p: number) => {
    assert.equal(b.pt, p); assert.equal(b.mark, mark);
    assert.equal(b.markActive, true); assert.equal(b.visual, 'char');
    assert.deepEqual(Ed.getBufferFolds(b), [fold]);
  };
  try {
    await type('vll');
    Ed.setBufferFolds(b, [fold]);
    const m = draw();
    expectSelection(pt);
    assert.deepEqual(rows(m).slice(0, 4).map(s => s.trimEnd()), [
      head.slice(0, 60), head.slice(60) + ev('fold-ellipsis'), tail.slice(0, 60), tail.slice(60),
    ], 'the hidden selection has not exposed a body row');
    // Keep the hidden anchor and move the caret through actual visible rows.
    b.pt = fold.e + 1 + 64;
    for (const [motion, dest, y] of [
      ['gk', fold.e + 1 + 4, 2], ['gk', 64, 1],
      ['gj', fold.e + 1 + 4, 2], ['gj', fold.e + 1 + 64, 3],
    ] as const) {
      await type(motion);
      const cursor = draw().cursor!;
      expectSelection(dest);
      assert.equal(cursor.y, y); assert.equal(cursor.x, 4);
      assert.equal(D.posAt(frame, cursor.x, cursor.y).pos, dest);
    }
  } finally { await keys('ESC'); }
});

test('tabs reach the next stop of 8, wide characters take two cells, control characters show as ^X', async () => {
  await show('d3.txt', 'text-mode', 'a\tb\n日本x\n\u0001z\n', 0);
  const m = draw();
  assert.equal(row(m, 0).slice(0, 10), 'a       b ');
  const r1 = m.lines[1];
  const cells = r1.reduce((n, s) => n + s.w, 0);
  assert.equal(cells, 60);
  assert.ok(row(m, 1).startsWith('日本x'));
  assert.equal(D.strWidth('日本'), 4);
  assert.equal(D.charWidth('́'.codePointAt(0)), 0);
  assert.deepEqual([['字字字', 6], ['字字字', 5], ['字字字', 4], ['a🙂b', 3], ['e\u0301e\u0301', 1], ['', 0]].map(([s, n]) => D.clip(s, n)), ['字字字', '字字…', '字…', 'a…', '…', '']);
  assert.equal(row(m, 2).slice(0, 3), '^Az');
  const p = D.posAt(frame, 4, 1);
  assert.deepEqual([p.area, p.pos], ['text', 6], 'the cell after the two wide characters is x');
});

test('a character that turns the text around it is drawn as a mark, in the text, a name and a message, on the grid and in a page', async () => {
  const turning = [0x61c, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map(c => String.fromCharCode(c));
  const text = 'a' + turning.join('b') + 'c', shown = 'a' + turning.map(() => '\ufffd').join('b') + 'c';
  const b = await show('odd\u202ename', 'text-mode', text, 1);
  Ed.message('said\u2066so');
  const m = draw(), all = rows(m).join('\n');
  assert.equal(row(m, 0).trimEnd(), shown);
  assert.match(all, /odd\ufffdname/); assert.match(all, /said\ufffdso/); assert.equal(m.title, 'odd\ufffdname');
  assert.doesNotMatch(all, /[\u061c\u2028-\u202e\u2066-\u2069]/);
  const html = Ed.renderBuffer(b, { active: true })[0].html;
  assert.equal(html.replace(/<[^>]*>/g, '').trimEnd(), shown);
  assert.equal(b.text, text, 'the text itself is as it was');
});

test('line numbers take a gutter; the current number is set apart', async () => {
  const b = await show('d4.scm', 'scheme-mode', 'a\nb\nc\n', 2);
  ev("(set! display-line-numbers #t)");
  const m = draw();
  assert.equal(row(m, 0).slice(0, 4), ' 1 a');
  assert.equal(row(m, 1).slice(0, 4), ' 2 b');
  assert.equal(m.cursor!.x, 3);
  assert.equal(faceAt(m, 1, 1).fg, D.PALETTE[m.theme].fg, 'the current line number');
  assert.equal(faceAt(m, 1, 0).fg, D.PALETTE[m.theme].gutter);
  ev("(set! display-line-numbers 'relative)");
  assert.equal(row(draw(), 0).slice(0, 4), ' 1 a');
  ev('(set! display-line-numbers #f)');
  void b;
});

test('a long Scheme annotation stays on its projected diff row', async () => {
  const form = '(make-string 80 #\\x)';
  const left = await show('projection-left.scm', 'scheme-mode', `${form}\n; shared\n; tail\n`);
  const right = Ed.getBufferCreate('projection-right.scm');
  right.text = `${form.replace('#\\x', '#\\y')}\n; shared\n; extra\n; tail\n`;
  ev('(eval-defun)');
  await Ed.whenIdle();
  const oldTab = frame.tab;
  ev('(set! display-line-numbers #t)');
  try {
    await L.call('diff-start', [left, right]);
    const m = draw(), [a, b] = m.windows, y = a.y, resultX = a.x + 3 + form.length + 2;
    assert.ok(row(m, y).startsWith(` 1 ${form}  ⇒`));
    assert.deepEqual(faceAt(m, resultX, y), D.resolveFace('default diff-change scheme-result', m.theme));
    assert.equal(D.posAt(frame, resultX, y).pos, form.length);
    assert.equal(faceAt(m, a.x + 1, y).bg, D.PALETTE[m.theme].hl, 'the selected line number keeps its own face');
    assert.equal(row(m, y + 2).slice(a.x, a.x + a.w).trimEnd(), '   ·');
    assert.equal(row(m, y + 2).slice(b.x, b.x + b.w).trimEnd(), ' 3 ; extra');
    assert.equal(row(m, y + 3).slice(a.x, a.x + a.w).trimEnd(), ' 3 ; tail');
    assert.equal(row(m, y + 3).slice(b.x, b.x + b.w).trimEnd(), ' 4 ; tail');
  } finally {
    if (frame.tab !== oldTab) ev('(diff-close)');
    ev('(set! display-line-numbers #f)');
  }
});

test('a window taller than its buffer view scrolls to keep point; lastLine and rows follow', async () => {
  const text = Array.from({ length: 100 }, (_, i) => 'line ' + (i + 1)).join('\n');
  const b = await show('d5.txt', 'text-mode', text, 0);
  let m = draw();
  assert.equal(E.sel.rows, 14); assert.equal(Ed.windowRows(E.sel), 14);
  assert.equal(E.sel.lastLine, 14);
  b.pt = text.indexOf('line 50');
  m = draw();
  assert.ok(m.cursor!.y >= 0 && m.cursor!.y < 14, 'the cursor is on a text row');
  assert.equal(row(m, m.cursor!.y).trimEnd(), 'line 50');
  assert.ok(E.sel.start > 0);
  await keys('C-l');
  m = draw();
  assert.equal(m.cursor!.y, 7, 'recentered');
  assert.match(row(m, 14), /L50 C0 +\d+%/);
});

test('C-l repaints the screen; its argument is the line of the window for point', async () => {
  const text = Array.from({ length: 100 }, (_, i) => 'line ' + (i + 1)).join('\n');
  const b = await show('d5.txt', 'text-mode', text, 0);
  b.pt = text.indexOf('line 50');
  draw();
  const y = async (k: string) => { repaints = 0; await keys(k); return draw().cursor!.y; };
  ev('(evil-emacs-state)');
  assert.equal(await y('C-l'), 7); assert.equal(repaints, 1, 'the screen is drawn anew');
  assert.equal(await y('C-u 3 C-l'), 3); assert.equal(repaints, 0, 'with an argument it only scrolls');
  assert.equal(await y('C-u 0 C-l'), 0);
  assert.equal(await y('C-u - 2 C-l'), 12, 'a negative one counts from the bottom');
  assert.equal(await y('C-u C-l'), 7); assert.equal(repaints, 0, 'C-u alone only scrolls');
  ev('(recenter 90)');
  assert.equal(draw().cursor!.y, 13, 'a line past the window is its last');
  ev('(recenter)');
  assert.equal(repaints, 0, 'a command that recenters does not repaint');
  b.text = 'x'.repeat(150) + '\nlast'; b.pt = 151;
  assert.equal(await y('C-u 1 C-l'), 1, 'a wrapped line above takes its rows');
  ev('(evil-normal-state)');
});

test('splits: side by side windows have a divider, stacked ones share the height; each has a modeline', async () => {
  await show('d6.txt', 'text-mode', 'left\n', 0);
  Ed.splitWindow(E.sel, 'right');
  let m = draw();
  assert.equal(m.windows.length, 2);
  const [a, c] = m.windows;
  assert.deepEqual([a.x, a.w, c.x, c.w], [0, 29, 30, 30]);
  assert.equal(row(m, 0)[29], '│');
  assert.ok(a.selected && !c.selected);
  assert.equal(m.ghosts.length, 1, 'the other window shows a ghost cursor');
  assert.notEqual(faceAt(m, 27, 14).bg, faceAt(m, 57, 14).bg, 'the selected modeline stands out');
  Ed.deleteOtherWindows(); Ed.splitWindow(E.sel, 'below');
  m = draw();
  assert.deepEqual(m.windows.map(w => [w.y, w.h]), [[0, 7], [7, 8]]);
  assert.match(row(m, 6), /d6\.txt/); assert.match(row(m, 14), /d6\.txt/);
  Ed.deleteOtherWindows();
});

test('header-line-format puts a line above the text of the windows of its buffer', async () => {
  const text = Array.from({ length: 40 }, (_, i) => 'line' + i).join('\n');
  const b = await show('head.txt', 'text-mode', text);
  try {
    ev('(evil-normal-state) (define (head-text) (string-append "Line " (number->string (line-number-at-pos)) " of " (buffer-name))) (set! header-line-format \'head-text)');
    let m = draw();
    assert.equal(row(m, 0).trimEnd(), ' Line 1 of head.txt');
    assert.equal(row(m, 1).trimEnd(), 'line0');
    assert.equal(faceAt(m, 40, 0).bg, D.PALETTE[m.theme]['ml-inactive']);
    assert.deepEqual([m.windows[0].y, m.windows[0].h, m.cursor!.y], [1, 14, 1], 'the window handed out is its text and mode line');
    assert.deepEqual(D.textRoom(E.sel), { cols: 60, rows: 13 });
    assert.deepEqual([0, 1, 13, 14, 15].map(y => D.posAt(frame, 3, y).area), ['header-line', 'text', 'text', 'modeline', 'echo']);
    assert.equal(D.posAt(frame, 2, 1).pos, 2);

    b.pt = b.text.indexOf('line12');
    m = draw();
    assert.deepEqual([row(m, 0).trimEnd(), row(m, 13).trimEnd(), m.cursor!.y, E.sel.start], [' Line 13 of head.txt', 'line12', 13, 0], 'point on the last row of text');
    b.pt = b.text.indexOf('line13');
    m = draw();
    assert.deepEqual([row(m, 13).trimEnd(), m.cursor!.y], ['line13', 13], 'point below it scrolls by one line');
    D.input(frame, { type: 'mouse', action: 'wheel', x: 3, y: 0, dy: 1 });
    m = draw();
    assert.equal(row(m, 1).trimEnd(), 'line4', 'the wheel turns over the header line too');
    D.input(frame, { type: 'mouse', action: 'down', x: 4, y: 1, button: 0 });
    assert.equal(b.pt, b.text.indexOf('line4') + 4);

    ev('(split-window-below)');
    const other = Ed.windowList()[1];
    other.pt = 0; other.start = 0;
    m = draw();
    assert.deepEqual(m.windows.map(w => [w.y, w.h]), [[1, 6], [8, 7]]);
    assert.equal(row(m, 7).trimEnd(), ' Line 1 of head.txt', 'each window has its own, read at its own point');
    assert.equal(row(m, 8).trimEnd(), 'line0');
    D.input(frame, { type: 'mouse', action: 'down', x: 4, y: 7, button: 0 });
    assert.equal(E.sel, other, 'a click there selects the window');
    Ed.setWindowBuffer(Ed.getBufferCreate('plain.txt'));
    assert.deepEqual(draw().windows.map(w => [w.y, w.h]), [[1, 6], [7, 8]], 'another buffer has none');
    Ed.deleteOtherWindows(); Ed.setWindowBuffer(b); E.current = b;

    size = { cols: 60, rows: 3 };
    m = draw();
    assert.equal(row(m, 0).trimEnd(), 'line0', 'a window of two rows keeps them for the text and the mode line');
    size = { cols: 60, rows: 16 };

    ev('(set! head-text (lambda () (car 5)))');
    assert.match(row(draw(), 0), /^ header-line-format: .*car/, 'an error is shown in the line');
    ev('(set! header-line-format "a\\nb\\x1b;c")');
    assert.equal(row(draw(), 0).trimEnd(), ' a b c');
    ev('(set! header-line-format #f)');
    assert.equal(row(draw(), 0).trimEnd(), 'line0');
    ev('(set-default \'header-line-format "for all") (kill-local-variable \'header-line-format)');
    assert.equal(row(draw(), 0).trimEnd(), ' for all');
  } finally { size = { cols: 60, rows: 16 }; ev('(set-default \'header-line-format #f)'); Ed.deleteOtherWindows(); }
});

test('a frame that is not selected is drawn again when its header line changes', async () => {
  await show('head2.txt', 'text-mode', 'text');
  let drawn: Model | null = null, draws = 0;
  const second = Ed.makeFrame(null, { backend: { size: () => size, draw: (m: Model) => { drawn = m; draws++; }, bell() {}, repaint() {} } });
  try {
    Ed.selectFrame(second);
    const b = await show('head3.txt', 'text-mode', 'other');
    ev('(define head-count 1) (set! header-line-format (lambda () (number->string head-count)))');
    Ed.selectFrame(frame);
    draw(); draw();
    assert.equal(row(drawn!, 0).trimEnd(), ' 1');
    const n = draws;
    draw();
    assert.equal(draws, n);
    ev('(set! head-count 2)');
    draw();
    assert.deepEqual([draws, row(drawn!, 0).trimEnd()], [n + 1, ' 2']);
    assert.equal(b.text, 'other');
  } finally { Ed.deleteFrame(second); }
});

test('a hidden Markdown comment keeps its row and takes no cells; a click in it puts point on its line', async () => {
  const b = await show('hidden.md', 'markdown-mode', 'top\n<!-- ai:user -->\ntext\n<!-- ai:end -->\nlast');
  ev('(evil-normal-state) (set! markdown-comment-regexp "^<!-- ai:(?:end|(user)) -->$")');
  const shown = () => rows(draw()).slice(0, 5).map(s => s.trimEnd());
  assert.deepEqual(shown(), ['top', 'user', 'text', '', 'last']);
  await keys('j');
  assert.deepEqual(shown(), ['top', '<!-- ai:user -->', 'text', '', 'last']);
  await keys('j');
  assert.deepEqual(shown(), ['top', 'user', 'text', '', 'last']);
  assert.equal(D.posAt(frame, 1, 1).pos, b.text.indexOf('user') + 1);
  D.input(frame, { type: 'mouse', action: 'down', x: 5, y: 3, button: 0 });
  assert.equal(b.text.slice(0, b.pt).split('\n').length, 4);
  assert.deepEqual(shown(), ['top', 'user', 'text', '<!-- ai:end -->', 'last']);
});

test('Scheme folds and the outline keys operate on the same display ranges', async () => {
  const b = await show('*Scheme folds*', 'fundamental-mode', 'H1\none\nH2\ntwo\nend', 0);
  const visible = () => rows(draw()).slice(0, 3).map(s => s.trimEnd());
  ev('(define f2 (make-fold 10 14)) (define f1 (make-fold 3 7))');
  const ell = ev('fold-ellipsis');
  assert.deepEqual(visible(), ['H1' + ell, 'H2' + ell, 'end']);
  assert.equal(ev('(fold-hidden-p 3)'), false);
  assert.equal(ev('(fold-hidden-p 7)'), true);
  assert.equal(ev('(fold-hidden-p 8)'), false);
  assert.throws(() => ev('(make-fold 3 10)'), /disjoint/);
  assert.throws(() => ev('(make-fold 1 7)'), /newlines/);
  ev('(fold-open f1)');
  assert.deepEqual(visible(), ['H1', 'one', 'H2' + ell]);
  await type('za');
  assert.equal(ev('(fold-hidden-p 4)'), true);
  ev('(fold-toggle f1) (fold-close f1) (delete-fold f2)');
  assert.deepEqual(visible(), ['H1' + ell, 'H2', 'two']);
  assert.throws(() => ev('(fold-close f2)'), /no longer live/);
  ev('(goto-char 1) (insert "!")');
  assert.throws(() => ev('(fold-close f1)'), /no longer live/);
  assert.equal(ev('(fold-hidden-p 5)'), false);
  assert.equal(b.text, '!H1\none\nH2\ntwo\nend');
});

test('setting and clearing folds redisplays every window, including a cached frame, on the next draw', async () => {
  const lines = ['call', 'secret', 'thought', 'private', 'last'];
  const b = await show('*transcript*', 'fundamental-mode', lines.join('\n'));
  Ed.splitWindow(E.sel, 'below');
  const selected = E.sel;
  let passive!: Model, draws = 0;
  const other = Ed.makeFrame(null, { buffer: b, backend: { size: backend.size, draw(m: Model) { passive = m; draws++; } } });
  const nextFrame = () => new Promise<void>(resolve => host.nextFrame(resolve));
  const expectRows = (expected: string[]) => {
    assert.equal(model!.windows.length, 2); assert.equal(passive.windows.length, 1);
    for (const m of [model!, passive]) for (const w of m.windows) {
      assert.equal(w.buffer, b.name);
      assert.deepEqual(expected.map((_, i) => row(m, w.y + i).trimEnd()), expected);
    }
  };
  try {
    await nextFrame(); // Finish setup's queued draw so it cannot mask a missing redisplay.
    expectRows(lines);
    const before = draws, ellipsis = ev('fold-ellipsis');
    Ed.setBufferFolds(b, [{ s: 4, e: 11 }, { s: 19, e: 27 }]);
    await nextFrame(); // No keys, explicit render or focus change.
    expectRows(['call' + ellipsis, 'thought' + ellipsis, 'last']);
    assert.equal(draws, before + 1);
    Ed.setBufferFolds(b, []);
    await nextFrame();
    expectRows(lines);
    assert.equal(draws, before + 2);
    assert.equal(E.frame, frame); assert.equal(E.sel, selected); assert.equal(frame.focused, true);
  } finally {
    Ed.deleteFrame(other); Ed.deleteOtherWindows();
  }
});

test('empty-to-empty replacement preserves the Markdown visibility cycle and schedules no draw', async () => {
  const b = await show('*empty outline*', 'markdown-mode', '# A\n# B\n');
  await keys('S-TAB');
  assert.equal(E.echo, 'OVERVIEW');
  assert.deepEqual(Ed.getBufferFolds(b), []);
  const draws = await drawsDuring(() => Ed.setBufferFolds(b, []));
  await keys('S-TAB');
  assert.deepEqual({ echo: E.echo, draws }, { echo: 'CONTENTS', draws: 0 });
});

test('native show-all with nothing folded does not redraw an unchanged passive frame', async () => {
  const b = await show('*native passive*', 'markdown-mode', '# H\nbody');
  let draws = 0;
  const other = Ed.makeFrame(null, { buffer: b, backend: { size: backend.size, draw() { draws++; } } });
  try {
    await nextDraw();
    const before = draws;
    await type('zR');
    await nextDraw();
    assert.equal(draws, before);
  } finally { Ed.deleteFrame(other); }
});

const nextDraw = () => new Promise<void>(resolve => host.nextFrame(resolve));
/* Count the input loop's draw and any queued draw that follows it, never setup's pending draw. */
async function drawsDuring(action: () => void | Promise<void>) {
  await nextDraw();
  const before = selectedDraws;
  await action();
  await nextDraw();
  return selectedDraws - before;
}

test('keyboard undo, redo and zR draw once each without owner folds', async () => {
  const b = await show('*native keyboard draws*', 'markdown-mode', '# heading\nbody\n# next');
  await type('A!'); await keys('ESC');
  const undo = await drawsDuring(() => keys('u'));
  assert.equal(b.text, '# heading\nbody\n# next');
  const redo = await drawsDuring(() => keys('C-r'));
  assert.equal(b.text, '# heading!\nbody\n# next');
  await type('zM');
  assert.notEqual(row(model!, 1).trimEnd(), 'body');
  const open = await drawsDuring(() => type('zR'));
  assert.equal(row(model!, 1).trimEnd(), 'body');
  assert.deepEqual({ undo, redo, open }, { undo: 1, redo: 1, open: 1 });
});

test('a native fold command outside the key loop redraws once without another key', async () => {
  const b = await show('*native idle draws*', 'markdown-mode', '# heading\nbody\n# next');
  await type('A!'); await keys('ESC');
  const fold = await drawsDuring(() => Ed.runCommand(L.intern('evil-close-fold')));
  assert.equal(row(model!, 1).trimEnd(), '# next');
  const undo = await drawsDuring(() => { Ed.undoStep(b); });
  assert.equal(b.text, '# heading\nbody\n# next');
  assert.deepEqual({ fold, undo }, { fold: 1, undo: 0 });
});

test('a cached frame follows native fold changes from the keyboard and idle Scheme', async () => {
  const b = await show('*native mirror*', 'markdown-mode', '# H\nbody\n# Next');
  let passive!: Model;
  const other = Ed.makeFrame(null, { buffer: b, backend: { size: backend.size, draw(m: Model) { passive = m; } } });
  const secondRows = () => [model!, passive].map(m => row(m, 1).trimEnd());
  try {
    await nextDraw();
    assert.deepEqual(secondRows(), ['body', 'body']);
    await type('zc');
    assert.deepEqual(secondRows(), ['# Next', '# Next'], 'both frames reflect the command-loop draw');
    ev("(set-fold-ranges! '() #f)");
    await nextDraw();
    assert.deepEqual(secondRows(), ['body', 'body'], 'both frames reflect the queued draw');
  } finally { Ed.deleteFrame(other); }
});

test('keyboard owner fold toggling and undo redisplay the buffer', async () => {
  const b = await show('*owner keyboard draws*', 'fundamental-mode', 'heading\nbody\nnext');
  await type('A!'); await keys('ESC');
  Ed.setBufferFolds(b, [{ s: 8, e: 13 }]);
  await nextDraw();
  assert.equal(row(model!, 1).trimEnd(), 'next');
  await type('za');
  assert.equal(row(model!, 1).trimEnd(), 'body');
  await keys('u');
  assert.equal(row(model!, 0).trimEnd(), 'heading');
});

test('a cursor on a folded empty heading leaves its ellipsis in both HTML and model runs', async () => {
  const b = await show('*empty heading*', 'fundamental-mode', '\nbody\nnext');
  Ed.setBufferFolds(b, [{ s: 0, e: 5 }]);
  const lines = Ed.renderBuffer(b, { active: true, runs: true });
  assert.deepEqual(lines.map((l: Edwin) => l.text), ['', 'next']);
  assert.deepEqual([lines[0].html.includes(`<span class="fold-ellipsis">${ev('fold-ellipsis')}</span>`),
    lines[0].runs.find((r: Edwin) => r.k === 'ell')?.t], [true, ev('fold-ellipsis')]);
  assert.equal(draw().cursor!.x, 0);
});

test('native fold display at the heading newline keeps the pre-owner cursor behavior', async () => {
  const b = await show('*native heading newline*', 'markdown-mode', '# H\nbody\n# Next');
  await type('zc');
  b.pt = 3;
  const lines = Ed.renderBuffer(b, { active: true, runs: true });
  assert.deepEqual(lines.map((l: Edwin) => l.text), ['# H', '# Next']);
  assert.deepEqual([lines[0].html.includes('class="fold-ellipsis"'), lines[0].runs.some((r: Edwin) => r.k === 'ell')], [false, false]);
});

test('Avy labels on heading newlines retain only owner fold indicators', async () => {
  const b = await show('*Avy outlines*', 'markdown-mode', '# A\none\n# B\ntwo\n# C');
  Ed.setBufferFolds(b, [{ s: 3, e: 7 }]);
  b.pt = 8;
  await type('zc');
  const lines = Ed.renderBuffer(b, { active: true, runs: true, avy: new Map([[3, 'a'], [11, 'b']]) });
  assert.deepEqual(lines.map((l: Edwin) => l.text), ['# A', '# B', '# C']);
  for (const [i, label] of ['a', 'b'].entries()) {
    assert.ok(lines[i].html.includes(`>${label}</span>`));
    assert.equal(lines[i].html.includes('class="fold-ellipsis"'), i === 0);
    assert.deepEqual(lines[i].runs.filter((r: Edwin) => r.k === 'ell').map((r: Edwin) => r.t),
      i === 0 ? [ev('fold-ellipsis')] : []);
  }
});

test('a fold toggled from Scheme while idle redraws without another key', async () => {
  const b = await show('*direct toggle*', 'fundamental-mode', 'heading\nbody\nnext');
  Ed.setBufferFolds(b, [{ s: 7, e: 12 }]);
  await nextDraw();
  assert.equal(row(model!, 1).trimEnd(), 'next');
  ev('(evil-toggle-fold)');
  assert.deepEqual(Ed.getBufferFolds(b), []);
  await nextDraw();
  assert.equal(row(model!, 1).trimEnd(), 'body');
});

test('direct undo discards owner folds and redraws the restored text while idle', async () => {
  const b = await show('*direct undo*', 'fundamental-mode', 'heading\nbody\nnext');
  await type('A!'); await keys('ESC');
  Ed.setBufferFolds(b, [{ s: 8, e: 13 }]);
  await nextDraw();
  assert.equal(row(model!, 1).trimEnd(), 'next');
  Ed.undoStep(b);
  assert.equal(b.text, 'heading\nbody\nnext');
  assert.deepEqual(Ed.getBufferFolds(b), []);
  await nextDraw();
  assert.deepEqual([row(model!, 0).trimEnd(), row(model!, 1).trimEnd()], ['heading', 'body']);
});

for (const action of ['toggle', 'undo']) {
  test(`direct owner fold ${action} redraws while a Scheme evaluation is pending`, async () => {
    const b = await show(`*pending ${action}*`, 'scheme-mode', 'heading\nbody\nnext');
    await type('A!'); await keys('ESC');
    Ed.setBufferFolds(b, [{ s: 8, e: 13 }]);
    await nextDraw();
    assert.equal(row(model!, 1).trimEnd(), 'next');

    const dev = (globalThis as Globals).EdSchemeDev;
    const started = Promise.withResolvers<void>();
    let finish: (r: { printed: string }) => void = () => {};
    const original = dev.remoteEvaluate;
    dev.remoteEvaluate = (request: Edwin) => { finish = request.onResult; started.resolve(); return true; };
    const command = keys('C-c C-b');
    try {
      await started.promise;
      if (action === 'toggle') ev('(evil-toggle-fold)');
      else Ed.undoStep(b);
      assert.deepEqual(Ed.getBufferFolds(b), []);
      await nextDraw();
      assert.deepEqual([row(model!, 0).trimEnd(), row(model!, 1).trimEnd()],
        [action === 'toggle' ? 'heading!' : 'heading', 'body']);
    } finally {
      finish({ printed: '42' }); await command;
      dev.remoteEvaluate = original;
    }
  });
}

test('a paused Scheme call shows each frame’s own locals', async () => {
  const b = await show('debug-frames.scm', 'scheme-mode', [
    '(define (debug-leaf y) (break) (+ y 1))',
    '(define (debug-parent x) (+ 10 (debug-leaf (* x 2))))',
    '(debug-parent 5)',
  ].join('\n'));
  await keys('SPC m e d');
  b.pt = Ed.lineStartB(b, 2); await keys('SPC m e d');
  b.pt = Ed.lineStartB(b, 3); await keys('SPC m e d');
  try {
    assert.match(E.current.text, /1:  \(debug-leaf y=10\).*\n  2:  \(debug-parent x=5\)/);
    await keys('j RET'); assert.equal(E.echo, 'y = 10');
    await keys('j RET'); assert.equal(E.echo, 'x = 5');
  } finally {
    await keys('q'); await nextDraw();
  }
});

test('appending and reinstalling owner folds in one task draws only the folded result', async () => {
  const b = await show('*streaming transcript*', 'fundamental-mode', 'call\nout\n');
  const first = { s: 4, e: 8 }, both = [first, { s: 13, e: 17 }];
  Ed.setBufferFolds(b, [first]);
  await nextDraw();
  const draws: string[][] = [], original = backend.draw;
  backend.draw = m => { original(m); draws.push([row(m, 0).trimEnd(), row(m, 1).trimEnd()]); };
  try {
    Ed.applyOps(b, [[b.text.length, '', 'call\nout\n']]);
    assert.deepEqual(Ed.getBufferFolds(b), []);
    Ed.setBufferFolds(b, both);
    assert.deepEqual(Ed.getBufferFolds(b), both);
    await nextDraw();
    const header = 'call' + ev('fold-ellipsis');
    assert.deepEqual(draws, [[header, header]]);
  } finally { backend.draw = original; }
});

test('the minibuffer: prompt, input, candidates with every matching term marked, and the cursor in the echo area', async () => {
  await show('d7.txt', 'text-mode', '', 0);
  await keys('M-x'); await type('find fle');
  const m = draw();
  const first = m.rows - (m.rows - m.windows[0].h);
  assert.match(row(m, first), /^\d+\/\d+ +M-x find fle/);
  assert.equal(m.cursor!.y, first); assert.equal(m.cursor!.shape, 'bar');
  const cands = rows(m).slice(first + 1).map(s => s.trim()).filter(Boolean);
  assert.ok(cands.some(s => s.startsWith('find-file')), cands.join('\n'));
  const v = Ed.miniView();
  const ff = v.items.find((it: Edwin) => it.label === 'find-file');
  assert.deepEqual(ff.marks, [[0, 4], [5, 6], [7, 9]], 'both terms are marked, including the noncontiguous match');
  const y = first + 1 + v.items.indexOf(ff), pal = D.PALETTE[m.theme];
  assert.equal(faceAt(m, 1, y).fg, ff.sel ? pal.fg : pal.co, 'a matched part');
  assert.equal(faceAt(m, 1, y).bold, true);
  await keys('C-g');
});

test('a pending prefix shows its bindings in the echo area', async () => {
  await show('d8.txt', 'text-mode', 'x', 0);
  ev('(evil-normal-state)'); ev('(set! which-key-idle-delay 0)');
  Ed.feedKey('g'); await Ed.whenIdle();
  const m = draw();
  const echo = rows(m).slice(m.windows[0].h).join('\n');
  assert.match(echo, /^g- /);
  assert.match(echo, /g evil-goto-first-line|gg|g +\S/);
  await keys('ESC');
});

test('the completion popup sits under the cursor', async () => {
  const b = await show('d9.txt', 'text-mode', 'al', 2);
  E.corfu = { start: 0, prefix: 'al', cands: [{ text: 'alpha', ann: 'w' }, { text: 'alps', ann: '' }], index: 1, scroll: 0 };
  const m = draw();
  assert.match(row(m, 1), /^ alpha +w /);
  assert.match(row(m, 2), /^ alps /);
  assert.equal(faceAt(m, 1, 2).bg, D.PALETTE[m.theme].region, 'the selected candidate');
  assert.equal(faceAt(m, 1, 1).bg, D.PALETTE[m.theme]['menu-bg']);
  E.corfu = null; void b;
});

test('posAt maps cells to buffer positions, the modeline and the echo area', async () => {
  await show('d10.txt', 'text-mode', 'hello\n\nworld', 0);
  draw();
  assert.deepEqual(D.posAt(frame, 1, 0).pos, 1);
  assert.equal(D.posAt(frame, 30, 0).pos, 5, 'past the text is the end of the line');
  assert.equal(D.posAt(frame, 3, 1).pos, 6, 'an empty line');
  assert.equal(D.posAt(frame, 2, 2).pos, 9);
  assert.equal(D.posAt(frame, 0, 14).area, 'modeline');
  assert.equal(D.posAt(frame, 0, 15).area, 'echo');
  assert.equal(D.posAt(frame, 99, 0), null);
});

test('native model input ignores cells drawn before a remote edit', async () => {
  const b = await show('stale-remote-hit.txt', 'fundamental-mode', 'abcdefghi\nuvwxyz');
  const before = draw(), x = before.windows[0].x + 3, y = before.windows[0].y + 1;
  const click = (meta: boolean) => D.input(frame, { type: 'mouse', action: 'down', x, y, button: 0, meta });
  const points = () => L.arr(ev('(cursors)')).map((c: Edwin) => L.arr(c)[0]);
  assert.equal(D.posAt(frame, x, y).pos, 13);

  Ed.applyOps(b, [[2, 1, '\n']], 'remote');
  assert.equal(frame.lastModel, before, 'the next frame has not drawn the remote edit yet');
  click(true); // The old offset is still in bounds, but belongs to the old text layout.
  assert.deepEqual(points(), [1]);
  click(false);
  assert.equal(b.pt, 0);

  draw();
  assert.equal(D.posAt(frame, x, y).pos, 6);
  click(true);
  assert.deepEqual(points(), [1, 7]);
  click(true);
  assert.deepEqual(points(), [1]);
});

test('model hit maps expire on a buffer switch, scroll, fold or resize before redraw', async () => {
  const b = await show('stale-view-hit.txt', 'fundamental-mode', 'one\ntwo\nthree');
  const replacement = Ed.getBufferCreate('stale-view-replacement.txt');
  replacement.text = b.text;
  assert.equal(replacement.ver, b.ver, 'the revision alone does not identify the buffer');
  const hit = () => {
    const { x, y } = model!.windows[0];
    return D.posAt(frame, x + 1, y + 1);
  };
  draw();
  assert.equal(hit().pos, 5);
  Ed.setWindowBuffer(replacement);
  assert.equal(hit(), null);
  draw();
  assert.equal(hit().pos, 5);
  Ed.scrollWindow(frame.sel, 1);
  assert.equal(hit(), null);
  draw();
  Ed.setBufferFolds(replacement, [{ s: 3, e: 7 }]);
  assert.equal(hit(), null);
  draw();
  assert.equal(hit().pos, 9);

  const oldCols = size.cols;
  try {
    size.cols = 40;
    D.input(frame, { type: 'resize' });
    assert.equal(hit(), null);
    draw();
    assert.equal(hit().pos, 9);
  } finally { size.cols = oldCols; }
});

test('model hit maps expire when a live split changes its geometry in place', async () => {
  await show('stale-split-hit.txt', 'fundamental-mode', 'window text');
  const left = frame.sel, right = Ed.splitWindow(left, 'right'), root = frame.wroot;
  try {
    const rect = draw().windows[1], x = rect.x + 3, y = rect.y;
    assert.equal(D.posAt(frame, x, y).window, right);
    const middle = Ed.splitWindow(left, 'right');
    assert.equal(frame.wroot, root);
    D.input(frame, { type: 'mouse', action: 'down', x, y, button: 0 });
    assert.equal(frame.sel, left);
    draw();
    assert.equal(D.posAt(frame, x, y).window, middle);
  } finally { Ed.deleteOtherWindows(left); }
});

test('a Scheme face overrides syntax on the page, grid and terminal; removing it reveals syntax', async () => {
  const b = await show('property-draw.scm', 'scheme-mode', '(define x 1)', 11);
  const html = () => Ed.renderBuffer(b, { count: 1 })[0].html;
  assert.equal(faceAt(draw(), 4, 0).fg, D.PALETTE.light.kw);
  ev(`(put-text-property 3 6 'face 'git-section)`);
  assert.match(html(), /class="git-section" data-o="2">efi</);
  const m = draw(), face = faceAt(m, 4, 0);
  assert.equal(face.fg, D.PALETTE.light.fn);
  assert.equal(face.weight, 700);
  const T = createRequire(import.meta.url)('../native/js/term.ts') as { encoder(o: { color: string }): { draw(m: Model): string } };
  assert.match(T.encoder({ color: 'truecolor' }).draw(m), /\x1b\[0;1;38;2;[\d;]+mefi/);
  ev(`(remove-text-property 3 6 'face)`);
  assert.doesNotMatch(html(), /git-section/);
  assert.equal(faceAt(draw(), 4, 0).fg, D.PALETTE.light.kw);
});

test('themes, set-face-color! and Markdown faces resolve to colours', async () => {
  await show('d11.md', 'markdown-mode', '# Title\n\nsome *it* text\n', 12);
  let m = draw();
  assert.equal(faceAt(m, 2, 0).weight, 700);
  assert.equal(faceAt(m, 2, 0).fg, D.PALETTE.light.kw, 'a heading falls back to the keyword colour');
  D.setTheme(frame, 'dark');
  m = draw();
  assert.equal(m.theme, 'dark'); assert.equal(m.faces[0].bg, D.PALETTE.dark.bg);
  assert.equal(faceAt(m, 2, 0).fg, D.PALETTE.dark.kw);
  ev('(set-face-color! \'kw "#123456")');
  assert.equal(faceAt(draw(), 2, 0).fg, '#123456', 'a set-face-color! token wins, as on the page');
  host.page.setVar('md-heading', 'rgb(12 34 56)');
  assert.equal(faceAt(draw(), 2, 0).fg, '#0c2238', 'a new first-choice token overrides the prior fallback');
  host.page.setVar('md-heading', '');
  assert.equal(faceAt(draw(), 2, 0).fg, '#123456', 'removing the override restores the current fallback');
  host.page.setVar('kw', '');
  D.setTheme(frame, 'light');
  const f = D.resolveFace('default markdown-code', 'light');
  assert.equal(f.bg, '#ece9e2', 'rgb(127 127 127 / 0.12) over the background');
  assert.ok(faceAt(draw(), 6, 2).italic, 'Markdown emphasis uses the italic face');
});

test('one theme setting reaches every frame: the terminal\'s, the window\'s and the page\'s', async () => {
  await show('d14.scm', 'scheme-mode', '(define (f x) "doc" ; note\n  (+ x 1))\n', 3);
  /* native/js/term.ts, the terminal renderer, untyped here as in term.test.mts */
  const T = createRequire(import.meta.url)('../native/js/term.ts') as { encoder(o: { color: string }): { draw(m: Model): string } };
  const sgr = (hex: string) => { const n = parseInt(hex.slice(1), 16); return `48;2;${n >> 16};${(n >> 8) & 255};${n & 255}`; };
  let wm: Model | null = null;
  const win = Ed.makeFrame(null, { backend: { gui: true, theme: 'light', size: () => size, draw: (m: Model) => { wm = m; } } });
  const both = () => { win._rkey = null; const m = draw(); return [m, wm!] as const; };
  const dark = () => L.call('theme-dark?', []) === true;
  /* the faces a frame that found out dark by itself draws: what the setting must give every frame */
  D.setTheme(frame, 'dark');
  const own = both()[0];
  assert.equal(own.theme, 'dark');
  assert.ok(own.faces.length > 4, 'the buffer shows several faces');
  D.setTheme(frame, 'light');   // the terminal said light, the window says light
  assert.equal(both()[0].theme, 'light');
  assert.equal(host.page.getAttr('theme'), undefined, 'no setting yet');

  ev("(load-theme 'modus-vivendi-tinted)");
  let [tm, gm] = both();
  assert.equal(tm.theme, 'dark'); assert.equal(gm.theme, 'dark');
  assert.deepEqual(tm.faces, own.faces, 'every face of the terminal frame is the dark one');
  assert.deepEqual(gm.faces[0], D.resolveFace('default', 'dark'), 'the window frame\'s too');
  assert.equal(host.page.getAttr('theme'), 'dark', 'the page\'s stylesheet (data-theme) follows the same setting');
  assert.equal(dark(), true);
  let out = T.encoder({ color: 'truecolor' }).draw(tm);
  assert.ok(out.includes(sgr(D.PALETTE.dark.bg)) && !out.includes(sgr(D.PALETTE.light.bg)), 'the terminal draws the dark background');

  ev('(modus-themes-toggle)');
  [tm, gm] = both();
  assert.equal(tm.theme, 'light'); assert.equal(gm.theme, 'light');
  assert.equal(host.page.getAttr('theme'), 'light'); assert.equal(dark(), false);
  out = T.encoder({ color: 'truecolor' }).draw(tm);
  assert.ok(out.includes(sgr(D.PALETTE.light.bg)) && !out.includes(sgr(D.PALETTE.dark.bg)), 'the terminal draws the light background');
  assert.notDeepEqual(tm.faces, own.faces);

  /* auto: each frame shows what it found out again */
  D.setTheme(frame, 'dark');
  ev('(disable-theme)');
  [tm, gm] = both();
  assert.equal(tm.theme, 'dark'); assert.deepEqual(tm.faces, own.faces);
  assert.equal(gm.theme, 'light', 'the window\'s backend says light');
  assert.equal(dark(), true, 'theme-dark? is the selected frame\'s');
  Ed.selectFrame(win);
  assert.equal(dark(), false);
  Ed.selectFrame(frame);
  Ed.deleteFrame(win);
  D.setTheme(frame, null);
});

test('a jump pulses its line in the terminal\'s and the window\'s frames, then the pulse clears', async t => {
  await show('d15.scm', 'scheme-mode', 'one\ntwo\n(define x "s")\nfour\n', 0);
  ev('(set! display-line-numbers #t)');
  let wm: Model | null = null;
  const win = Ed.makeFrame(null, { backend: { gui: true, theme: 'light', size: () => size, draw: (m: Model) => { wm = m; } } });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  try {
    for (const [f, last] of [[frame, () => model!], [win, () => wm!]] as const) {
      Ed.selectFrame(f);
      Ed.deleteOtherWindows();
      Ed.setWindowBuffer(Ed.getBufferCreate('d15.scm'));
      E.current.pt = 0;
      await feed(['3', 'G']);   // evil-goto-line is on post-command-pulse
      const m = last(), pulse = D.PALETTE[m.theme].pulse;
      assert.ok(E.pulse, 'the jump set the pulse');
      assert.equal(row(m, 2).slice(0, 17), ' 3 (define x "s")');
      /* fontified cells (keyword, name, string) and plain ones (the space after the text); the parens show
         the show-paren match face, which outranks the pulse, as on the page */
      for (const x of [5, 11, 14, 20, size.cols - 1]) assert.equal(faceAt(m, x, 2).bg, pulse, `cell ${x} of the jumped-to line has the pulse face`);
      assert.equal(faceAt(m, 1, 2).bg, D.PALETTE[m.theme].hl, 'the line number keeps its own face, as on the page');
      assert.equal(faceAt(m, 5, 2).fg, D.PALETTE[m.theme].kw, 'the keyword keeps its own colour');
      assert.equal(faceAt(m, 14, 2).fg, D.PALETTE[m.theme].st, 'the string keeps its own colour');
      assert.equal(faceAt(m, 11, 2).fg, D.PALETTE[m.theme].fn, 'the defined name keeps its own colour');
      assert.notEqual(faceAt(m, 3, 1).bg, pulse, 'the other lines do not pulse');
      assert.notEqual(faceAt(m, 3, 3).bg, pulse);
      t.mock.timers.tick(399);
      assert.ok(E.pulse, 'the jump still pulses before the clear timer');
      t.mock.timers.tick(1);
      const after = last();
      assert.notEqual(after, m, 'the clearing redrew the frame');
      assert.equal(E.pulse, null);
      for (const x of [5, 11, 14]) assert.equal(faceAt(after, x, 2).bg, D.PALETTE[after.theme].hl, `cell ${x} is back to the current-line face`);
      assert.equal(faceAt(after, 5, 2).fg, D.PALETTE[after.theme].kw, 'the keyword keeps its colour');
    }
  } finally {
    Ed.selectFrame(frame);
    Ed.deleteFrame(win);
    ev('(set! display-line-numbers #f)');
  }
});

test('a window that starts on a later row stays there in text narrowed from the middle of a line', async () => {
  const words = Array.from({ length: 80 }, (_, i) => `w${100 + i}`).join(' ');
  await show('narrowed-wrap.txt', 'fundamental-mode', words + '\nnext\n', 200);
  ev('(narrow-to-region 3 390)');
  const top = () => row(draw(), 0).trim();
  assert.match(top(), /^00 w101 /);
  Ed.restoreViewStart(E.sel, 120);
  const later = top();
  assert.match(later, /^w124 /);
  assert.equal(top(), later, 'the next drawing starts on the same row');
  ev('(widen)');
});

test('a wrapped line taller than the window keeps the cursor row in view', async () => {
  const long = 'x'.repeat(1500);
  const b = await show('d13.txt', 'fundamental-mode', long + '\nend', 1490);
  const m = draw();
  assert.ok(m.cursor, 'the cursor is shown');
  assert.ok(m.cursor!.y < 14);
  assert.equal(D.posAt(frame, m.cursor!.x, m.cursor!.y).pos, 1490);
  b.pt = 0; assert.equal(draw().cursor!.y, 0);
});

test('other writers keep their colours (sync.js gives hsl)', async () => {
  assert.deepEqual(D.parseColor('hsl(120 100% 25%)').map(Math.round), [0, 128, 0, 1]);
  const b = await show('d14.txt', 'text-mode', 'hello world', 0);
  b.presence = [{ label: 'ann', color: 'hsl(200 65% 45%)', ranges: [[6, 6]] }, { label: 'bob', color: 'hsl(20 65% 45%)', ranges: [[0, 4]] }];
  const m = draw();
  assert.deepEqual(m.presence.map(p => [p.x, p.y, p.label]), [[6, 0, 'ann']]);
  assert.equal(m.presence[0].color, '#288cbd');
  assert.equal(faceAt(m, 6, 0).bg, '#288cbd');
  assert.notEqual(faceAt(m, 1, 0).bg, faceAt(m, 8, 0).bg, 'a selection is tinted with its writer colour');
  b.presence = null;
});

test('ding rings the backend', () => { const n = bells; Ed.ding(); assert.equal(bells, n + 1); });

test('runs reproduce the html renderer: same text, same classes, and the html is unchanged by asking for runs', async () => {
  const b = await show('d12.scm', 'scheme-mode', '(define (g a) "s" ; c\n  (list a 1 #t #\\x "<&>"))\n\tz', 9);
  b.mark = 2; b.markActive = true;
  const o = { from: 0, count: 10, active: true, cursorClass: '', onChar: true };
  const plain = Ed.renderBuffer(b, o), both = Ed.renderBuffer(b, { ...o, runs: true });
  assert.deepEqual(both.map((l: Edwin) => l.html), plain.map((l: Edwin) => l.html));
  const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  for (const l of both) {
    const fromHtml = [...l.html.matchAll(/<span class="([^"]*)"[^>]*>([^<]*)<\/span>/g)].map(x => [x[1], unesc(x[2])]);
    const fromRuns = l.runs.map((r: Edwin) => [r.cls, r.t !== undefined ? r.t : r.k === 'cur' && r.e === r.s ? ' ' : l.text.slice(r.s, r.e)]);
    assert.deepEqual(fromRuns, fromHtml);
  }
  b.markActive = false;
});

test('a warm row cache preserves spans and runs across cursor moves, folds and highlighting', async () => {
  const long = 'x'.repeat(12000), text = '\n<&>"\t😀\0\n' + long + '\nhidden\nend\n';
  const b = await show('plain.txt', 'fundamental-mode', text);
  const eol = text.indexOf('\n', 1);
  b.folds = [{ s: text.indexOf('\nhidden'), e: text.indexOf('\nend') }];
  type Rendered = unknown[] & { seg: unknown; cache: Map<string, unknown> };
  L.call('search-highlights!', [[]]);
  const empty = Ed.windowState(E.sel).opts.search;
  for (const format of [{}, { runs: true }, { runs: true, html: false }]) {
    let cache: Map<string, unknown> | null = null;
    for (const pt of [0, 1, 2.5, 7, eol, eol + 124, b.folds[0].s, text.length]) {
      b.pt = pt;
      const o = { active: pt % 2 === 0, numbers: 'relative', count: 12, cursorClass: 'bar', ...format };
      const rows: Rendered = Ed.renderBuffer(b, { ...o, cache });
      // A fresh render with a highlight that matches nothing must draw exactly the same rows.
      const classified: Rendered = Ed.renderBuffer(b, { ...o, search: empty });
      assert.deepEqual([...rows], [...classified]);
      assert.equal(rows.seg, classified.seg);
      cache = rows.cache;
    }
  }
  assert.equal(Ed.renderBuffer(b, { lines: false }), Ed.renderBuffer(b, { lines: false, search: empty }));
  // Cached rows must not mask later search highlighting or a selection past end-of-line.
  const before = Ed.renderBuffer(b, { count: 2 });
  b.mark = 1; b.pt = eol + 1; b.markActive = true;
  L.call('search-highlights!', [[[2, 3]]]);
  const marked = Ed.renderBuffer(b, { count: 2, search: Ed.windowState(E.sel).opts.search, cache: before.cache });
  assert.match(marked[1].html, /class="rg lz"/);
  assert.match(marked[1].html, /class="rg eolsel"/);
  b.markActive = false;
  L.call('search-highlights!', [false]);
});

for (const change of ['rename', 'fill used hole', 'wide cursor ID']) {
  test(`cached lexer faces on the grid: ${change}`, async () => {
    await show('lexer-faces.txt', 'fundamental-mode', 'xy');
    const lex = Ed.hooks.lexSeg, names = ['fn', 'kw'];
    const wide = change === 'wide cursor ID', cls = wide ? Uint16Array.of(1, 1) : Uint8Array.of(1, 1);
    const sparse = change === 'fill used hole';
    if (sparse) { names.length = 3; cls[0] = 2; }
    if (wide) names[257] = 'fn';
    Ed.hooks.lexSeg = () => ({ cls, names });
    try {
      const colors = () => { const m = draw(); return [faceAt(m, 0, 0).fg, faceAt(m, 1, 0).fg]; };
      const { kw, fn, fg } = D.PALETTE.light;
      assert.deepEqual(colors(), [sparse ? fg : kw, kw]);
      if (change === 'rename') names[1] = 'fn';
      else if (sparse) names[2] = 'fn';
      else cls[0] = 257; // Same low byte as 1, but the cursor uses the full ID.
      assert.deepEqual(colors(), [fn, change === 'rename' ? fn : kw]);
    } finally { Ed.hooks.lexSeg = lex; }
  });
}

for (const Bytes of [Uint8Array, Uint8ClampedArray]) {
  test(`${Bytes.name} lexer rows are reused without consulting unreachable names`, async () => {
    const b = await show('byte-cache.txt', 'fundamental-mode', 'xy');
    const lex = Ed.hooks.lexSeg, cls = Bytes.of(1, 1), names = ['', 'kw'];
    let highName = 'fn', reads = 0;
    Object.defineProperty(names, 65536, { configurable: true, get() { reads++; return highName; } });
    Ed.hooks.lexSeg = () => ({ cls, names });
    try {
      const opts = { runs: true };
      const first = Ed.renderBuffer(b, opts);
      let cache = first.cache;
      const expectHit = (message: string) => {
        const warm = Ed.renderBuffer(b, { ...opts, cache });
        assert.strictEqual(warm[0].runs, first[0].runs, message);
        cache = warm.cache;
      };
      expectHit('an unchanged row reuses its runs');
      highName = 'cm';
      expectHit('renaming an unreachable ID cannot invalidate a byte row');
      names.length = 2;
      expectHit('truncating unreachable IDs cannot invalidate a byte row');
      names[65536] = 'cm';
      expectHit('extending the table beyond the reachable IDs cannot invalidate a byte row');
      assert.equal(reads, 0, 'the snapshot and comparison stop at the byte boundary');
    } finally { Ed.hooks.lexSeg = lex; }
  });
}

test('a cached folded row uses the current cursor class and ellipsis', async () => {
  const b = await show('class-cache.txt', 'fundamental-mode', 'a\0|b\nhidden\nend');
  b.folds = [{ s: 4, e: 11 }];
  const { ellipsis, lexSeg } = Ed.hooks;
  const cls = new Uint8Array(b.text.length), names = [''];
  try {
    Ed.hooks.lexSeg = () => ({ cls, names });
    for (const [cursor, ell, nextCursor, nextEll] of [
      ['', 'first\0|', '', '\0|<&>'],
      ['a', 'b|x|c', 'a|x|b', 'c'],
    ]) {
      Ed.hooks.ellipsis = () => ell;
      const opts = { pt: 0, runs: true, cursorClass: cursor };
      const before = Ed.renderBuffer(b, opts);
      opts.cursorClass = nextCursor;
      Ed.hooks.ellipsis = () => nextEll;
      const reused = Ed.renderBuffer(b, { ...opts, cache: before.cache });
      assert.deepEqual([...reused], [...Ed.renderBuffer(b, opts)]);
      assert.equal(reused[0].runs.at(-1).t, nextEll);
    }
  } finally {
    Ed.hooks.ellipsis = ellipsis;
    Ed.hooks.lexSeg = lexSeg;
  }
});

test('a cursor class containing row metadata cannot consume the start of the row', async () => {
  // With separator-only fields, moving this header from text to the cursor class left the same
  // key: the shorter row's NULs looked just like the longer row's extra zero class/flag bytes.
  const header = '|||RH|0|0|';
  const b = await show('cursor-class.txt', 'fundamental-mode', header);
  const opts = { pt: 0, runs: true, cursorClass: 'a' };
  const before = Ed.renderBuffer(b, opts);
  b.text = '\0'.repeat(5);
  opts.cursorClass += header;
  const warm = Ed.renderBuffer(b, { ...opts, cache: before.cache });
  assert.deepEqual(warm[0], Ed.renderBuffer(b, opts)[0]);
});

test('job activity reveals slowly, preserves buffer state and stops its clock', async t => {
  const b = await show('job-activity.txt', 'fundamental-mode', 'ab\n', 0);
  // Drain any redisplay already queued by show before counting draws from these jobs.
  await new Promise<void>(resolve => host.nextFrame(resolve));
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = (ms = 0) => {
    now += ms;
    t.mock.timers.tick(ms);
    t.mock.timers.tick(0);   // the activity timer can itself queue redisplay
  };
  const jobActivity = Ed.jobActivity, at = () => jobActivity.forWindow(frame, frame.sel);
  const modeline = () => model && row(model, model.windows[0].y + model.windows[0].h - 1);
  const originalRoot = L.get('project-root');
  const held = Promise.withResolvers<void>();
  t.after(() => {
    held.resolve();
    L.set('project-root', originalRoot);
    ev("(set! job-spinner-style 'ascii)");
    ev('(set-animations! #t)');
    delete frame.backend.gui;
    jobActivity.setNativeReduced(false);
  });
  const base = draw().cursor!;
  const idle = selectedDraws;
  assert.equal(jobActivity.timerPending, false);
  assert.equal(await Ed.jobs.start({ name: 'quick', owner: b }, () => 42).promise, 42);
  assert.equal(jobActivity.timerPending, false);
  tick(300);
  assert.equal(selectedDraws, idle, 'quick jobs neither flash nor redraw');

  ev("(define-spinner-frames! 'fixture \"xyz\")");
  ev("(set! job-spinner-style 'fixture)");
  const before = { text: b.text, ver: b.ver, modified: b.modified, undo: b.pendingUndo, mark: b.mark };
  const started = Promise.withResolvers<{ progress(value: { fraction: number }): void }>();
  const job = Ed.jobs.start({ name: 'owned work', owner: b, foreground: true, placeholder: { buffer: b, position: () => b.rope.length } },
    (ctx: Parameters<typeof started.resolve>[0]) => { started.resolve(ctx); return held.promise; });
  const context = await started.promise;
  assert.equal(jobActivity.timerPending, true);
  assert.equal(at().global, null);
  assert.doesNotMatch(modeline()!, /Jobs/);
  tick(299);
  assert.doesNotMatch(modeline()!, /Jobs/);
  tick(1);
  assert.match(modeline()!, /Jobs /);
  const first = at().global.text;
  assert.match(first, /^[xyz]$/);
  const marked = () => row(model!, model!.windows[0].y + 1).charAt(0);
  assert.match(marked(), /^[xyz]$/, 'a trailing empty line can hold a placeholder off point');
  assert.equal(at().owner.text, first, 'the owner and the global indicator use the same clock');
  tick(125);
  assert.notEqual(at().global.text, first, 'the spinner advances');
  assert.deepEqual(model!.cursor, base, 'the terminal cursor is unchanged');

  L.set('project-root', '/edwin/project/');
  const project = Ed.jobs.start({ name: 'project work', owner: '/edwin/project', kind: 'network' }, () => held.promise);
  tick(300);
  assert.match(modeline()!, /Jobs 2 [xyz]/);
  assert.match(at().owner.text, /^[xyz]\+1$/, 'the selected modeline counts matching project ownership');
  L.set('project-root', '/other/');
  draw();
  assert.match(at().owner.text, /^[xyz]$/);
  assert.equal(at().global.count, 2, 'the unrelated project is still counted globally');

  ev('(set-animations! #f)');
  context.progress({ fraction: 0.6 });
  tick(125);
  assert.match(modeline()!, /Jobs 2 \[===--\]/);
  assert.equal(marked(), 'x', 'reduced animation keeps a text placeholder');
  assert.equal(jobActivity.timerPending, false);
  frame.backend.gui = true;
  const enhanced = draw().cursor!;
  assert.deepEqual([enhanced.x, enhanced.y, enhanced.shape], [base.x, base.y, base.shape]);
  assert.notEqual(enhanced.color, base.color, 'the native GUI only changes cursor colour');
  jobActivity.setNativeReduced(true);
  ev('(set-animations! #t)');
  assert.equal(jobActivity.timerPending, false, 'the desktop preference takes precedence');

  held.resolve();
  await Promise.all([job.promise, project.promise]);
  tick();
  assert.doesNotMatch(modeline()!, /Jobs /);
  assert.equal(marked(), ' ');
  assert.deepEqual(draw().cursor, base, 'settlement restores the native cursor colour');
  assert.deepEqual({ text: b.text, ver: b.ver, modified: b.modified, undo: b.pendingUndo, mark: b.mark }, before);
  assert.equal(jobActivity.timerPending, false);
});

/* ---------- the face tables mirror the stylesheets ---------- */
/* var(--a, var(--b, #c)) -> ['a', 'b', '#c']; a plain colour -> [it]. */
function chain(v: string) {
  const out: string[] = [];
  v = v.trim();
  for (;;) {
    const m = /^var\(--([\w-]+)\s*(?:,\s*([\s\S]*))?\)$/.exec(v);
    if (!m) { if (v) out.push(v); return out; }
    out.push(m[1]);
    if (m[2] === undefined) return out;
    v = m[2].trim();
  }
}
function specOf(body: string) {
  const s: Spec = {};
  for (const decl of body.split(';')) {
    const i = decl.indexOf(':'); if (i < 0) continue;
    const k = decl.slice(0, i).trim(), v = decl.slice(i + 1).replace('!important', '').trim();
    const mixed = /^color-mix\(in srgb, (.*) (\d+)%, var\(--ed-bg, var\(--bg\)\)\)$/.exec(v);
    if (k === 'color' && mixed) { s.fg = chain(mixed[1]); s.mix = Number(mixed[2]) / 100; }
    else if (k === 'color' && v !== 'inherit') s.fg = chain(v);
    else if (k === 'background' && /^(var|#|rgb|transparent)/.test(v)) s.bg = chain(v);
    else if (k === 'font-weight') s.w = Number(v);
    else if (k === 'font-style' && v === 'italic') s.i = 1;
    else if (k === 'text-decoration' && v.includes('underline')) s.u = /var\(--([\w-]+)\)/.exec(v)?.[1] ?? 1;
    else if (k === 'text-decoration' && v.includes('line-through')) s.s = 1;
    else if (k === 'box-shadow' && /inset/.test(v) && /currentColor/.test(v)) s.box = 1;
    else if (k === 'display' && v === 'none') s.hide = 1;
    else if (k === 'opacity') s.a = Number(v);
  }
  return s;
}
/* The rules of CSS as [selector, spec] for each selector of each rule. */
function rules(css: string) {
  const out: [string, Spec][] = [];
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]*\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, '');
  for (const m of flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)) for (const sel of m[1].split(',')) out.push([sel.trim(), specOf(m[2])]);
  return out;
}
const norm = (sp: Record<string, unknown>) => { const o: Record<string, unknown> = {}; for (const k of ['fg', 'mix', 'bg', 'w', 'i', 'u', 's', 'box', 'hide', 'a']) if (sp[k] !== undefined) o[k] = k === 'fg' || k === 'bg' ? ([] as unknown[]).concat(sp[k]) : sp[k]; return o; };

test('PALETTE is index.html\'s palette, light and dark', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const tokens = (start: string) => { const i = html.indexOf(start), body = html.slice(i, html.indexOf('}', i)); return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{3,6});/g)].map(m => [m[1], m[2]])); };
  assert.deepEqual(D.PALETTE.light, tokens(':root {'));
  assert.deepEqual(D.PALETTE.dark, tokens(':root[data-theme="dark"] {'));
  assert.deepEqual(D.PALETTE.dark, tokens(':root:not([data-theme="light"]) {'), 'the dark scheme of prefers-color-scheme');
});

/* ---------- contrast (WCAG 2: 4.5 to 1 for text) ---------- */
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string) { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); }

test('every text colour can be read on every background it is drawn on, in both themes', () => {
  /* Where text stands, with the least contrast there. The current line is the Modus themes' own colour, which leaves
     their quiet and red text at 3.6; the diff backgrounds are as faint. */
  const AREAS: [string, number][] = [
    ...['', 'rg', 'lz', 'im', 'pm', 'px', 'snipe', 'cursor-secondary', 'cl rg', 'cl lz', 'cl im', 'cl pm', 'diff-word rg'].map(a => [a, 4.5] as [string, number]),
    ...['cl', 'diff-add', 'diff-remove', 'diff-change', 'diff-gap'].map(a => [a, 3] as [string, number]),
  ];
  /* Not text of the buffer, or drawn for less than half a second. motion-HUE-1 and -2 are the water and what a sign fades
     into: a light going out, never the only thing that says something. */
  const PARTS = /^(motion-\w+-[12]$|default|cl|pulse|ln|rule|rg|lz|im|pm|px|snipe|cursor-secondary|avy|header-line|modeline|ml-|job-mark|echo|prompt|cc|flash|cand|ca\b|wk|corfu|diff-|markdown-hr)/;
  const text = Object.keys(D.FACES).filter(k => !PARTS.test(k)).map(k => k.replace('.', ' '));
  const PAIRS: [string, number][] = [
    ...['', ' inactive'].flatMap(i => ['modeline', ...['state', 'name', 'pos', 'mode', 'extra', 'sync', 'cmd', 'job', 'job-label'].map(p => 'modeline ml-' + p)].map(k => [k + i, 4.5] as [string, number])),
    ...['', ' insert', ' visual', ' replace', ' operator', ' motion', ' emacs'].map(s => ['modeline ml-tag' + s, 4.5] as [string, number]),
    ...['prompt', 'cc', 'flash', 'cand', 'cand cand-m', 'cand ca', 'cand sel', 'cand cand-m sel', 'cand ca sel', 'wkp', 'wk-key'].map(p => ['echo ' + p, 4.5] as [string, number]),
    ...['', ' cand-m', ' ca', ' sel', ' cand-m sel', ' ca sel'].map(p => ['corfu cand' + p, 4.5] as [string, number]),
    ['header-line', 4.5], ['avy', 4.5], ['ln', 3], ['ln cl', 4.5],
  ];
  const weak: string[] = [];
  for (const theme of ['light', 'dark'] as const) {
    const look = (key: string, least: number) => {
      const f = D.resolveFace(key, theme), c = contrast(f.fg, f.bg);
      if (c < least) weak.push(`${theme}: ${key} ${f.fg} on ${f.bg} is ${c.toFixed(1)}, not ${least}`);
    };
    for (const [area, least] of AREAS) for (const t of text) look(`default ${t} ${area}`, least);
    for (const [key, least] of PAIRS) look('default ' + key, least);
    const pal = D.PALETTE[theme];
    for (const k of Object.keys(pal)) if (/^cursor(-(?!fg|secondary)|$)|^bell$/.test(k)) {
      const c = contrast(pal['cursor-fg'], pal[k]);
      if (c < 4.5) weak.push(`${theme}: the letter on ${k} is ${c.toFixed(1)}`);
    }
  }
  assert.deepEqual(weak, []);
});

test('the letter under the cursor has the theme\'s own colour in every state', async () => {
  await show('d-cursor.txt', 'text-mode', 'word', 1);
  try {
    for (const theme of ['light', 'dark'] as const) {
      ev(`(load-theme '${theme === 'dark' ? 'modus-vivendi-tinted' : 'modus-operandi-tinted'})`);
      for (const [state, command] of [['normal', 'evil-normal-state'], ['emacs', 'evil-emacs-state'], ['insert', 'evil-insert-state'], ['replace', 'evil-replace-state']]) {
        ev(`(${command})`);
        const c = draw().cursor!;
        assert.equal(c.color, D.PALETTE[theme]['cursor-' + state], state);
        assert.equal(c.fg, D.PALETTE[theme]['cursor-fg'], `${theme}, ${state}`);
      }
    }
  } finally { ev('(evil-normal-state)'); ev('(disable-theme)'); }
});

test('FACES mirror the page and mode stylesheets, including unified and side-by-side diffs', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const at = html.indexOf('\n<style>'), style = html.slice(at, html.indexOf('</style>', at));   // the page's own sheet, after the skeleton's
  /* index.html selectors and the face each one is */
  const SEL: Record<string, string> = {
    '.kw': 'kw', '.fn': 'fn', '.st': 'st', '.dc': 'dc', '.cm': 'cm', '.co': 'co', '.nu': 'nu', '.qu': 'qu', '.pa': 'pa', '.ty': 'ty', '.bi': 'bi', '.pr': 'pr',
    '.scheme-result': 'scheme-result', '.scheme-error': 'scheme-error',
    '.pa.d0': 'pa.d0', '.pa.d1': 'pa.d1', '.pa.d2': 'pa.d2', '.pa.d3': 'pa.d3', '.pa.d4': 'pa.d4', '.pa.d5': 'pa.d5',
    '.rg': 'rg', '.lz': 'lz', '.im': 'im', '.pm': 'pm', '.px': 'px',
    '#frame .rg': 'rg', '#frame .lz': 'lz', '#frame .im': 'im', '#frame .pm': 'pm', '#frame .px': 'px', '#frame .cursor-secondary': 'cursor-secondary', '.avy': 'avy',
    '#frame .inline-image-note': 'inline-image-note', '#frame .writing-mark': 'writing-mark',
    '.cursor-secondary': 'cursor-secondary',
    '.win.selected .ln.cl': 'cl', '.ln.pulse': 'pulse', '.text.numbers .ln::before': 'ln', '.text.numbers .ln.cl::before': 'ln.cl',
    '.header-line': 'header-line', '.modeline': 'modeline', '.win:not(.selected) .modeline': 'modeline.inactive', '.ml-tag': 'ml-tag',
    '.ml-tag[data-state="insert"]': 'ml-tag.insert', '.ml-tag[data-state="visual"]': 'ml-tag.visual', '.ml-tag[data-state="replace"]': 'ml-tag.replace',
    '.ml-tag[data-state="operator"]': 'ml-tag.operator', '.ml-tag[data-state="motion"]': 'ml-tag.motion', '.ml-tag[data-state="emacs"]': 'ml-tag.emacs',
    '.ml-state': 'ml-state', '.ml-name': 'ml-name', '.win:not(.selected) .ml-name': 'ml-name.inactive', '.ml-pos': 'ml-pos', '.ml-mode': 'ml-mode',
    '.ml-extra': 'ml-extra', '.ml-cmd': 'ml-cmd', '#echo .prompt': 'prompt', '#echo .cc': 'cc', '#echo .flash': 'flash',
    '#echo .cand.sel': 'cand.sel', '#echo .cand .cl b': 'cand-m', '#echo .cand .ca': 'ca', '#echo .cand.sel .ca': 'ca.sel', '#echo .cand.sel .cl b': 'cand-m.sel',
    '#echo .wkp': 'wkp', '#echo .wk kbd': 'wk-key',
  };
  const fromCss: Record<string, Spec> = {};
  const add = (k: string, sp: Spec) => { fromCss[k] = Object.assign(fromCss[k] || {}, sp); };
  for (const [sel, sp] of rules(style)) if (SEL[sel]) add(SEL[sel], sp);
  for (const id of ['markdown-css', 'dired-css', 'brain-css', 'vc-css', 'vc-git-css', 'session-css', 'motion-css']) {
    assert.ok(sheets[id], id + ' was registered');
    for (const [sel, sp] of rules(sheets[id])) { const m = /^(?:\.text|\.text \.ln|:where\(\.text\)) \.([\w-]+)$/.exec(sel); if (m) add(m[1], sp); }
  }
  assert.ok(sheets['edwin-side-diff'], 'diff stylesheet was registered');
  for (const [sel, sp] of rules(sheets['edwin-side-diff'])) {
    const m = /\.text\.diff-pane .*?\.(diff-[\w-]+)/.exec(sel);
    if (m) add(m[1], sp);
  }
  /* The default and area faces, the popup's background, and the sync, job and inline ghost
     faces (in frame styles outside the sheets parsed above); the page draws a snipe match as a box over the text. */
  const CELL_ONLY = new Set(['default', 'echo', 'corfu', 'rule', 'ml-sync', 'ml-job', 'ml-job-label', 'job-mark', 'inline-ghost', 'snipe']);
  for (const [k, spec] of Object.entries(D.FACES)) {
    if (CELL_ONLY.has(k)) continue;
    assert.ok(fromCss[k], `FACES.${k} has a rule in the stylesheets`);
    const css = norm(fromCss[k]), mine = norm(spec as Record<string, unknown>);
    assert.deepEqual(mine, css, `FACES.${k}`);
  }
  for (const k of Object.keys(fromCss)) assert.ok(D.FACES[k], `the class ${k} has a face`);
});

/* Six words to a line of 40 columns: each line but the last takes WRAPS rows. */
const wrapping = (count: number, words: number) =>
  Array.from({ length: count }, (_, i) => `line${i} ` + Array.from({ length: words }, (_, j) => `word${j}`).join(' ')).join('\n') + '\n';

test('scrolling to a line which wraps past the window stops at that line', async () => {
  const old = size;
  try {
    size = { cols: 20, rows: 4 };
    const b = await show('tall-line.txt', 'text-mode', '\na b\n' + 'long words '.repeat(12) + '\nafter\nthe end\n');
    draw();
    b.pt = b.text.indexOf('after') - 40;
    const m = draw();
    assert.equal(E.sel.start, b.text.indexOf('long'), 'the line with point is the first one, not one after it');
    assert.ok(m.cursor, 'the cursor is on the screen');
  } finally { size = old; }
});

test('zz puts a point among wrapped lines in the middle of the window', async () => {
  const old = size;
  try {
    size = { cols: 40, rows: 14 };
    const b = await show('wrapped-center.txt', 'text-mode', wrapping(30, 22));
    b.pt = Ed.lineStartB(b, 15);
    draw();
    await keys('z z');
    const y = draw().cursor!.y;
    assert.ok(y >= 3 && y <= 6, `row ${y} of 12`);
    await keys('z b');
    assert.ok(draw().cursor!.y >= 8, 'zb still puts it at the bottom');
  } finally { size = old; }
});

test('the wheel moves by rows of the screen through wrapped lines and takes point along', async () => {
  const old = size;
  const wheel = (dy: number) => { D.input(frame, { type: 'mouse', action: 'wheel', x: 3, y: 3, dy }); return rows(draw()).slice(0, size.rows - 2).map(r => r.trim()); };
  try {
    size = { cols: 24, rows: 8 };
    // One line of 60 rows, and one far too long for the plain way of wrapping.
    for (const count of [60, 900]) {
      const words = Array.from({ length: count }, (_, i) => `row ${String(i).padStart(4, '0')} wide words.`);
      const b = await show(`one-line-${count}.txt`, 'text-mode', words.join(' '), 0);
      b.pt = b.text.indexOf('0030'); draw();
      const first = Number(rows(draw())[0].slice(4, 8)), shown = (n: number) => words.slice(n, n + 6);
      assert.deepEqual(wheel(-1), shown(first - 3));
      assert.ok(model!.cursor, 'point is on the screen');
      const p = b.pt;
      assert.deepEqual(wheel(1), shown(first));
      assert.equal(b.pt, p, 'a point still shown stays');
      assert.deepEqual(wheel(1), shown(first + 3));
      assert.ok(model!.cursor && b.pt > p, 'a point left above goes to the first row');
      assert.deepEqual(rows(draw()).slice(0, 6).map(r => r.trim()), shown(first + 3), 'the next draw stays there');
      wheel(-100); assert.equal(E.sel.start, 0); assert.deepEqual(rows(draw())[0].trim(), words[0]);
    }
    const b = await show('wrapped-wheel.txt', 'text-mode', wrapping(40, 22), 0);
    draw(); const line = () => Ed.lineNoB(b, E.sel.start);
    for (let i = 0; i < 150; i++) wheel(1);
    assert.equal(line(), Ed.vLineCount(b));
    for (let i = 0; i < 150; i++) { const n = line(); wheel(-1); assert.ok(line() <= n && model!.cursor); }
    assert.equal(line(), 1);
  } finally { size = old; }
});

test('the wheel scrolls a window that is not selected, and takes its own point along', async () => {
  const old = size;
  try {
    size = { cols: 24, rows: 18 };
    for (const text of [Array.from({ length: 60 }, (_, i) => `row ${i}`).join('\n'), Array.from({ length: 60 }, (_, i) => `row ${String(i).padStart(4, '0')} wide words.`).join(' ')]) {
      const b = await show('unselected.txt', 'text-mode', text, 0);
      await keys('C-w s'); draw();
      const w = Ed.windowList().find((x: unknown) => x !== E.sel)!, r = frame._layout.rects.find((r: { win: unknown }) => r.win === w), p = b.pt;
      const top = () => rows(draw())[r.y].trim(), first = top();
      const wheel = (dy: number) => D.input(frame, { type: 'mouse', action: 'wheel', x: 3, y: r.y + 2, dy });
      const seen = [first];
      for (let i = 0; i < 5; i++) { wheel(1); seen.push(top()); assert.equal(top(), seen.at(-1), 'the next draw stays there'); }
      assert.equal(new Set(seen).size, 6, seen.join(' | '));
      assert.ok(w.pt > 0); assert.equal(b.pt, p, 'the selected window keeps its point');
      for (let i = 0; i < 5; i++) wheel(-1);
      assert.equal(top(), first);
      await keys('C-w o');
    }
  } finally { size = old; }
});

test('the wheel leaves a point which stays on the screen beside folded text alone', async () => {
  const b = await show('fold-wheel.md', 'markdown-mode', Array.from({ length: 30 }, (_, i) => `# H${i}\n` + 'body\n'.repeat(20)).join(''));
  await keys('z M');
  b.pt = b.text.indexOf('# H9\n'); draw();
  D.input(frame, { type: 'mouse', action: 'wheel', x: 3, y: 3, dy: 1 }); draw();
  assert.equal(E.sel.start, b.text.indexOf('# H3\n'));
  assert.equal(b.pt, b.text.indexOf('# H9\n'));
});

test('the completion popup never covers the line it completes', async () => {
  for (const pos of [0, 5, 7, 9, 14]) {
    await show('popup-room.txt', 'text-mode', '\n'.repeat(pos) + 'al\n' + '\n'.repeat(20), pos + 2);
    E.corfu = { start: pos, prefix: 'al', cands: Array.from({ length: 12 }, (_, i) => ({ text: 'alpha' + i, ann: '' })), index: 11, scroll: 0 };
    const m = draw();
    assert.match(row(m, m.cursor!.y), /^al +$/, `on row ${m.cursor!.y}`);
    assert.match(rows(m).join('\n'), / alpha11 /, 'the selected candidate is shown');
    E.corfu = null;
  }
});

test('the completion popup keeps its place over tabs and wide characters', async () => {
  const popup = async (name: string, below: string) => {
    await show(name, 'text-mode', 'xxxx al\n' + below, 7);
    E.corfu = { start: 5, prefix: 'al', cands: [{ text: 'alpha', ann: '' }], index: 0, scroll: 0 };
    const m = draw(); E.corfu = null;
    return row(m, 1);
  };
  const box = ' alpha' + ' '.repeat(14);
  assert.equal(await popup('popup-tabs.txt', '\t\t\t\tcode'), ' '.repeat(5) + box + ' '.repeat(7) + 'code' + ' '.repeat(24));
  // A cluster of four cells cut on either side leaves blanks; the ones beside it stay.
  assert.equal(await popup('popup-wide.txt', 'ab' + '👩‍💻'.repeat(8) + 'z'), 'ab   ' + box + ' ' + '👩‍💻'.repeat(2) + 'z' + ' '.repeat(25));
});

test('a segment ends after a character terminals draw at different widths', async () => {
  await show('clusters.txt', 'text-mode', 'ab 👩‍💻 cd 日本 éf 🇩🇪x');
  const m = draw();
  assert.deepEqual(m.lines[0].map(s => [s.x, s.text.trimEnd()]).slice(0, 3), [[0, 'ab 👩‍💻'], [7, ' cd 日本 éf 🇩🇪'], [23, 'x']]);
});

test('a tab in a candidate or a message shows as a blank', async () => {
  await show('tabbed-list.txt', 'text-mode', 'all:\n\tcc one\n\tcc two\n');
  await keys('M-x'); await type('consult-line\n'); await type('cc');
  const m = draw();
  assert.match(rows(m).join('\n'), /\n 3  cc two +$/);
  await keys('C-g');
  Ed.message('a\tb');
  assert.match(row(draw(), 15), /^a b +$/);
});

test('the mode line measures the text which can be shown', async () => {
  const at = () => / (All|Top|Bot|\d+%) /.exec(row(draw(), 14))![1];
  const b = await show('percent.md', 'markdown-mode', Array.from({ length: 9 }, (_, i) => `# H${i}\n` + 'body\n'.repeat(20)).join(''));
  assert.equal(at(), 'Top');
  await keys('z M');
  assert.equal(at(), 'All', 'every headline is on the screen');
  await keys('z R');
  ev('(narrow-to-region 400 430)');
  assert.equal(at(), 'All', 'all of the narrowed text is on the screen');
  ev('(widen)');
  for (const [lines, place] of [[14, 'All'], [40, 'Bot']] as const) {
    ev(`(narrow-to-region 1 ${Ed.lineStartB(b, lines + 1) + 1})`);
    E.sel.start = Ed.lineStartB(b, lines - 13); b.pt = Ed.lineStartB(b, lines);
    assert.equal(at(), place, `the last of ${lines} whole lines is on the last row`);
    ev('(widen)');
  }
  b.pt = b.rope.length;
  assert.equal(at(), 'Bot');
});

test('saving a buffer clears its mark in a frame which is not selected', async () => {
  const b = await show('two-frames', 'text-mode', 'text\n');
  let passive!: Model;
  const other = Ed.makeFrame(null, { buffer: b, backend: { size: backend.size, draw(m: Model) { passive = m; } } });
  try {
    Ed.selectFrame(frame);
    for (const [modified, readOnly, mark] of [[true, false, '**'], [false, false, '--'], [false, true, '%%']] as const) {
      b.modified = modified; b.readOnly = readOnly;
      draw();
      for (const m of [model!, passive]) assert.ok(row(m, 14).includes(`${mark}  two-frames`), row(m, 14));
    }
  } finally {
    b.readOnly = false;
    Ed.deleteFrame(other);
  }
});
