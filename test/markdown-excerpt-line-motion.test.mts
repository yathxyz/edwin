import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { syncProject } from './lsp-sync-project.mts';
import { type Edwin } from './headless.mts';

const { Ed, E, L, server, put, opened, command, close, sent } = await syncProject();
after(close);
const size = { cols: 16, rows: 8 };
Ed.makeFrame(null, { backend: { size: () => size, draw() {} } });
const history = (globalThis as typeof globalThis & { EdHistory: { nodes(b: unknown): unknown[] } }).EdHistory;
const ev = (text: string) => { L.resetOps(); return L.evalText(text); };
async function keys(sequence: string) { for (const k of Ed.kbd(sequence).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); }
let serial = 0;
function buffer(text: string, point = 0, cols = 16): Edwin {
  Ed.deleteOtherWindows(E.sel);
  size.cols = cols;
  const b = Ed.getBufferCreate(`vertical-${++serial}`); Ed.setWindowBuffer(b); b.text = text; b.pt = point;
  ev('(evil-emacs-state) (set! display-line-numbers #f) (set! truncate-lines #t)');
  Ed.render();
  return b;
}

test('C-a and C-e constrain to a prompt field, including its shared boundaries', async () => {
  const b = buffer('prompt: typing / report\r\nlast', 11);
  ev("(put-text-property 1 9 'field 'prompt) (put-text-property 15 24 'field 'report)");
  b.readOnly = true;
  const state = [b.text, b.ver, history.nodes(b).length];
  await keys('C-a'); assert.equal(b.pt, 8, E.echo);
  await keys('C-e'); assert.equal(b.pt, 14, E.echo);
  await keys('C-a'); assert.equal(b.pt, 8, E.echo);
  ev('(narrow-to-region 11 14)'); b.pt = 11;
  await keys('C-a'); assert.equal(b.pt, 10, E.echo);
  await keys('C-e'); assert.equal(b.pt, 13, E.echo);
  assert.deepEqual([b.text, b.ver, history.nodes(b).length], state);
});

test('line and field boundaries never land in CRLF, a surrogate or a combining sequence', async () => {
  const b = buffer('one\r\na😀e\u0301\r\nlast');
  await keys('C-e'); assert.equal(b.pt, 3, E.echo);
  b.pt = b.text.indexOf('😀');
  ev("(put-text-property 8 11 'field 'tag)"); // The field starts between the surrogate halves.
  await keys('C-e'); assert.equal(b.pt, 6); assert.match(E.echo, /grapheme/);
  ev("(remove-text-property 8 11 'field) (narrow-to-region 7 10)"); // Stop between e and its accent.
  await keys('C-n'); assert.equal(b.pt, 6); assert.match(E.echo, /grapheme/);
});

test('C-n and C-p retain a tab/wide-cell goal over a short row, independently per window', async () => {
  const t = '\t界x\nq\nabcdefghijk\nq\nabcdefghijk', b = buffer(t, 2, 60), first = E.sel;
  const other = Ed.splitWindow(first, 'right'); other.pt = t.indexOf('d');
  await keys('C-n'); assert.equal(b.pt, t.indexOf('q') + 1, E.echo);
  Ed.selectWindow(other);
  await keys('C-n'); assert.equal(b.pt, t.lastIndexOf('q') + 1, E.echo);
  Ed.selectWindow(first);
  await keys('C-n'); assert.equal(b.pt, t.indexOf('k'), E.echo);
  assert.equal(other.pt, t.lastIndexOf('q') + 1);
  await keys('C-p C-p'); assert.equal(b.pt, 2, E.echo);
});

test('screen keys cross offscreen wraps; j and k obey the setting, while gj and gk always use screen rows', async () => {
  const line = 'a'.repeat(1600), text = line + '\nzz', b = buffer(text, 3);
  ev('(visual-line-mode 1)');
  await keys('C-e'); assert.equal(b.pt, 15, E.echo);
  b.pt = 3; await keys('C-u 9 C-n'); assert.equal(b.pt, 147, E.echo);
  await keys('C-p'); assert.equal(b.pt, 131, E.echo);
  await keys('C-a'); assert.equal(b.pt, 128, E.echo);
  ev('(evil-normal-state)'); b.pt = 3;
  await keys('2 0 j'); assert.equal(b.pt, 323, E.echo);
  await keys('g k'); assert.equal(b.pt, 307, E.echo);
  ev('(set! evil-respect-visual-line-mode #f)');
  await keys('j'); assert.equal(b.pt, 1602, E.echo);
  await keys('g k'); assert.equal(b.pt, 1585, E.echo);
  ev('(set! evil-respect-visual-line-mode #t)');
});

test('a word wrap and a glyph wider than the goal agree with the grid and cannot split a cluster', async () => {
  const b = buffer('abc defghij\n界e\u0301\nx', 2, 8);
  ev('(visual-line-mode 1)');
  await keys('C-e'); assert.equal(b.pt, 3, E.echo);
  b.pt = 2; await keys('C-n'); assert.equal(b.pt, 6, E.echo);
  await keys('C-n'); assert.equal(b.pt, b.text.indexOf('e\u0301'), E.echo);
  await keys('C-n'); assert.equal(b.pt, b.text.length, E.echo);
});

test('window-text-row continues in small slices, and refuses a foreign marker, stale point or changed width', () => {
  const b = buffer('tab\tand words '.repeat(80) + '\nlast', 0);
  ev('(visual-line-mode 1) (define line-pin (capture-buffer-edit-target))');
  const row = "(window-text-row line-pin 1 8 'screen 1";
  ev(`(define line-cursor ${row}))`);
  assert.equal(ev('(vector? line-cursor)'), false);
  const result = ev(`(let loop ((cursor line-cursor)) (let ((next ${row} cursor))) (if (vector? next) next (loop next))))`);
  assert.ok(result[0] > 45 && result[5] === 0, L.pr(result));
  b.pt = 1;
  assert.throws(() => ev(`${row} line-cursor)`), /point changed/);
  b.pt = 0; size.cols = 25;
  assert.throws(() => ev(`${row} line-cursor)`), /layout or point changed/);
  ev(`(define other-marker (with-current-buffer (get-buffer-create "foreign-fields") (point-marker)))`);
  assert.throws(() => ev("(buffer-field-span line-pin other-marker 'left)"), /range|marker/i);
  assert.throws(() => ev("(window-text-row line-pin other-marker 0 'physical 64)"), /range|marker/i);
  ev('(narrow-to-region 3 12)'); assert.throws(() => ev(`${row})`), /target changed/);
});

test('a refused move keeps a remembered goal as well as point and viewport', async () => {
  const b = buffer('abcdef\nx', 4);
  await keys('C-n'); assert.equal(b.pt, 8, E.echo);
  const snapshot = () => [b.pt, b.ver, E.sel.start, history.nodes(b).length, ev("(window-goal-column 'visible)")];
  const before = snapshot(); assert.equal(before.at(-1), 4);
  await keys('C-n');
  assert.match(E.echo, /End of buffer/i);
  assert.deepEqual(snapshot(), before);
});

test('Vim vertical motion never uses the virtual insertion row after the last LF', async () => {
  const b = buffer('abc\né😀\n', 1);
  ev('(evil-normal-state)');
  await keys('$ j'); assert.equal(b.pt, b.text.indexOf('😀'), E.echo);
  const p = b.pt;
  await keys('j'); assert.match(E.echo, /End of buffer/i); assert.equal(b.pt, p);
});

test('consecutive vertical motions retain a separate display goal at every editing cursor', async () => {
  const b = buffer('abcdef\nx\nabcdef\nabcdef\ny\nabcdef', 4);
  ev('(add-cursor 19)');
  const before = history.nodes(b).length;
  await keys('C-n C-n');
  const cursors = ev('(vector-ref (cursor-set) 1)');
  assert.equal(b.pt, 13, E.echo);
  assert.equal(cursors[1][1], 28);
  assert.equal(history.nodes(b).length, before);
});

test('native Evil C-y scrolls for unchanged clipboard text and yanks only into its live destination', async () => {
  const b = buffer('top\nrow\nlast', 8);
  E.sel.start = 4;
  ev('(evil-normal-state)');
  const frame = E.frame, original = Ed.host.clipboard;
  let answer = async () => 'same', reads = 0;
  frame.backend.clipboard = { read: () => { reads++; return answer(); } };
  Ed.host.clipboard = 'same';
  try {
    await keys('C-y'); assert.deepEqual([reads, b.text, E.sel.start, b.pt], [1, 'top\nrow\nlast', 0, 8], E.echo);
    answer = async () => 'new';
    await keys('C-y'); assert.equal(b.text, 'top\nrow\nnewlast', E.echo);
    const { promise, resolve } = Promise.withResolvers<string>();
    const pending = Promise.withResolvers<void>();
    answer = () => { pending.resolve(); return promise; };
    const origin = E.sel, sibling = Ed.splitWindow(origin, 'right');
    Ed.feedKey('C-y'); await pending.promise;
    Ed.selectWindow(sibling); resolve('old target');
    await Ed.whenIdle();
    assert.equal(b.text, 'top\nrow\nnewlast');
    assert.equal(E.sel, sibling);
  } finally { delete frame.backend.clipboard; Ed.host.clipboard = original; }
});

test('C-y puts newer clipboard text into an indented code block as its own lines', async () => {
  const text = '- item\n\n  ~~~python\n  x = 1\n  y = 2\n  ~~~\n\nbelow', b = buffer(text, text.indexOf('y = 2'));
  ev('(markdown-mode) (evil-normal-state)');
  const frame = E.frame, last = Ed.host.clipboard;
  frame.backend.clipboard = { read: async () => 'one()\ntwo()\n' };
  Ed.host.clipboard = 'older';
  try {
    await keys('C-y'); assert.equal(b.text, text.replace('  y = 2', '  one()\n  two()\n  y = 2'), E.echo);
    await keys('u'); assert.equal(b.text, text, E.echo);
  } finally { delete frame.backend.clipboard; Ed.host.clipboard = last; }
});

test('counted motions and scrolling refuse atomically at bounds; folded rows are skipped', async () => {
  const text = 'outside\nstart\nhidden\nlast\noutside', b = buffer(text, 10);
  const start = text.indexOf('start'), last = text.indexOf('last');
  Ed.setBufferFolds(b, [{ s: text.indexOf('\n', start), e: text.indexOf('\n', text.indexOf('hidden')) }]);
  Ed.restrictBuffer(b, start, last + 4);
  b.readOnly = true; b.pt = start + 2; Ed.render();
  const first = E.sel, other = Ed.splitWindow(first, 'below'); other.pt = start;
  const snapshot = () => [b.pt, b.ver, b.mark, first.start, other.pt, history.nodes(b).length];
  const before = snapshot();
  await keys('C-u 4 C-n'); assert.match(E.echo, /End of buffer/i); assert.deepEqual(snapshot(), before);
  await keys('C-n'); assert.equal(b.pt, last + 2, E.echo);
  await keys('C-p'); assert.equal(b.pt, start + 2, E.echo);
  await keys('C-v'); assert.equal(b.pt, last, E.echo);
  await keys('C-v'); assert.equal(b.pt, last + 4, E.echo);
  const after = snapshot(); await keys('C-v'); assert.match(E.echo, /End of buffer/i); assert.deepEqual(snapshot(), after);
});

for (const focused of [false, true]) test(`field motions stay in the ${focused ? 'focused' : 'inline'} quoted fence with LSP, and line motions ${focused ? 'too' : 'leave it'}`, async () => {
  await Ed.lsp.shutdownAll(); Ed.deleteOtherWindows(E.sel); size.cols = 60;
  Ed.lsp.define('lines-python', ['python-mode'], [process.execPath, server]);
  const code = 'x = "界"\r\ny = "😀"', prefix = 'outside\r\n> ~~~python\r\n> ';
  const text = prefix + code.replace('\r\n', '\r\n> ') + '\r\n> ~~~\r\nlast\r\n';
  const source = L.call('find-file', [put(`lines-${focused}.md`, text)]);
  source.pt = prefix.length + 2;
  ev(`(put-text-property ${prefix.length + 1} ${prefix.length + 5} 'field 'label)`);
  if (focused) await command('markdown-edit-code-body');
  const b = E.current;
  await command('eglot'); const doc = await opened('python'); assert.equal(doc.text, code);
  ev('(evil-emacs-state)');
  const start = b.text.indexOf('x = ');
  b.pt = start + 2; source.readOnly = true;
  const state = [source.ver, history.nodes(source).length, sent('textDocument/didChange', doc.uri).length];
  await keys('C-e'); assert.equal(b.pt, start + 4, E.echo);
  await keys('C-a'); assert.equal(b.pt, start + 4, E.echo);
  b.pt = start + 5;
  await keys('C-n'); assert.equal(b.pt, b.text.indexOf('😀'), E.echo);
  const point = b.pt;
  await keys('C-n');
  if (focused) { assert.match(E.echo, /End of buffer/i); assert.equal(b.pt, point); }
  else assert.ok(b.pt > b.text.indexOf('\n', point) && b.pt < b.text.indexOf('last'), E.echo);
  assert.equal(source.text, text);
  assert.deepEqual([source.ver, history.nodes(source).length, sent('textDocument/didChange', doc.uri).length], state);
});

test('a line motion in an editable list goes from one displayed occurrence to its neighbor', async () => {
  const t = 'HEAD\n~~~scheme {tangle=out}\nfirst\n~~~\n~~~scheme {tangle=out}\nsecond\n~~~\n';
  const source = buffer(t), list = Ed.makeTanglePreview(source, 'note', 'out');
  Ed.setWindowBuffer(list); const start = list.pt = list.text.indexOf('first');
  ev('(evil-emacs-state)');
  await keys('C-n');
  assert.ok(list.pt > start && list.pt <= list.text.indexOf('second'), E.echo);
  assert.equal(source.text, t);
});
