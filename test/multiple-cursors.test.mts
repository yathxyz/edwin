import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const ed = await startEdwin();
let serial = 0;
function show(text: string, point = 1) {
  ed.eval(`(switch-to-buffer "cursor-test-${++serial}.txt") (evil-normal-state)`);
  ed.E.current.text = text;
  ed.eval(`(goto-char ${point})`);
}

type Cursor = [point: number, mark: number | false, active: boolean, main: boolean];
function cursors(): Cursor[] {
  return (ed.L.arr(ed.eval('(cursors)')) as unknown[])
    .map(value => ed.L.arr(value) as Cursor);
}
const points = () => cursors().map(([point]) => point);

test('live Scheme evaluation runs once at the primary cursor', async () => {
  const primary = '(set! cursor-eval-count (+ cursor-eval-count 1))';
  const secondary = '(set! cursor-eval-count (+ cursor-eval-count 100))';
  show(`${primary}\n${secondary}\n`, 2);
  ed.eval(`(scheme-mode) (evil-emacs-state) (define cursor-eval-count 0) (add-cursor ${primary.length + 3})`);
  await ed.keys('C-M-x');
  assert.equal(ed.eval('cursor-eval-count'), 1);
  assert.deepEqual(points(), [2, primary.length + 3]);
});

// A remote operation is not replayed at every cursor, but must shift their markers.
test('edits before, between, at, and beyond cursors shift their points', async t => {
  for (const [label, at, del, ins, want] of [
    ['insert before', 1, 0, 'XX', [5, 9, 12]],
    ['insert between', 5, 0, 'XX', [3, 9, 12]],
    ['insert exactly at the main point', 3, 0, 'XX', [5, 9, 12]],
    ['insert exactly at a secondary point', 7, 0, 'XX', [3, 9, 12]],
    ['insert after', 12, 0, 'XX', [3, 7, 10]],
    ['delete before', 1, 1, '', [2, 6, 9]],
    ['delete between', 5, 1, '', [3, 6, 9]],
    ['delete ending at a secondary point', 5, 2, '', [3, 5, 8]],
    ['delete across a secondary point', 6, 2, '', [3, 6, 8]],
    ['delete starting at a secondary point', 7, 1, '', [3, 7, 9]],
    ['delete after', 12, 1, '', [3, 7, 10]],
  ] as const) await t.test(label, () => {
    show('abcdefghijkl', 3);
    ed.eval('(add-cursor 7) (add-cursor 10)');
    assert.deepEqual(points(), [3, 7, 10]);
    ed.Ed.applyOps(ed.E.current, [[at - 1, del, ins]], 'remote');
    assert.deepEqual(points(), want);
  });
});

test('a secondary mark stays before an insertion and follows a deletion across it', () => {
  show('abcdefghijkl', 3);
  ed.eval('(set-mark 5) (add-cursor 10 8)');
  ed.Ed.applyOps(ed.E.current, [[7, 0, 'XX']], 'remote');
  assert.deepEqual(cursors(), [[3, 5, true, true], [12, 8, true, false]]);
  ed.Ed.applyOps(ed.E.current, [[5, 3, '']], 'remote');
  assert.deepEqual(cursors(), [[3, 5, true, true], [9, 6, true, false]]);
});

test('a deletion that collides with the main point leaves only one cursor there', async () => {
  show('abcdefghijkl', 3);
  ed.eval('(add-cursor 6) (add-cursor 10)');
  ed.Ed.applyOps(ed.E.current, [[2, 3, '']], 'remote');
  const merged = cursors();
  assert.deepEqual(merged.map(([point, , , main]) => [point, main]), [[3, true], [7, false]]);
  await ed.type('i!');
  await ed.keys('ESC');
  assert.equal(ed.text(), 'ab!fghi!jkl');
});

test('workspace edit observers see every buffer committed and the selected cursors reconciled', async () => {
  show('abcd');
  const other = ed.E.current;
  show('abcdefghijkl', 3);
  const own = ed.E.current;
  ed.eval('(add-cursor 6) (add-cursor 10)');
  const before = cursors();
  const { Ed, L } = ed, command = 'cursor-test-workspace-edit';
  L.CMD(command, '', '', '', () => {
    Ed.applyWorkspaceOps([{ b: other, ops: [[0, 1, 'XX']] }, { b: own, ops: [[2, 3, '']] }], own);
    return false;
  });
  const observe = Ed.hooks.edited, seen: unknown[] = [];
  Ed.hooks.edited = (b: unknown, entry: unknown) => {
    if (b === other || b === own) seen.push([b === other, entry, other.text, own.text, points()]);
    observe?.(b, entry);
  };
  try { await Ed.runCommand(L.intern(command)); } finally { Ed.hooks.edited = observe; }
  assert.deepEqual(seen, [
    [true, null, 'XXbcd', 'abfghijkl', [3, 7]],
    [false, null, 'XXbcd', 'abfghijkl', [3, 7]],
  ]);
  const after = cursors();
  await ed.keys('u');
  assert.equal(own.text, 'abcdefghijkl');
  assert.deepEqual(cursors(), before);
  await ed.keys('C-r');
  assert.equal(own.text, 'abfghijkl');
  assert.deepEqual(cursors(), after);
  Ed.setWindowBuffer(other);
  await ed.keys('u');
  assert.equal(other.text, 'abcd');
});

test('overlapping active selections are edited as a union, not twice', async () => {
  show('0123456789', 2);
  ed.eval('(evil-emacs-state) (set-mark 5) (add-cursor 4 7) (add-cursor 8 10)');
  await ed.keys('C-w');
  assert.equal(ed.text(), '069');
  assert.deepEqual(cursors().map(([point, , , main]) => [point, main]), [[2, true], [3, false]]);
});

test('one Vim insert group restores all cursor positions on undo and redo', async () => {
  show('abc\nabc\nabc\n', 2);
  ed.eval('(add-cursor 6) (add-cursor 10)');
  const before = cursors();
  assert.deepEqual(points(), [2, 6, 10]);
  await ed.type('iXYZ');
  await ed.keys('ESC');
  assert.equal(ed.text(), 'aXYZbc\naXYZbc\naXYZbc\n');
  const after = cursors();
  assert.deepEqual(points(), [4, 11, 18]);
  await ed.keys('l u');
  assert.equal(ed.text(), 'abc\nabc\nabc\n');
  assert.deepEqual(cursors(), before);
  await ed.keys('C-r');
  assert.equal(ed.text(), 'aXYZbc\naXYZbc\naXYZbc\n');
  assert.deepEqual(cursors(), after);
});

test('Emacs kills and yanks each cursor’s own text, and undo restores active marks', async () => {
  show('alpha: beta; gamma!\n');
  ed.eval('(evil-emacs-state) (set-mark 6) (add-cursor 12 8)');
  const selections = cursors();
  assert.deepEqual(selections, [[1, 6, true, true], [12, 8, true, false]]);
  await ed.keys('C-w');
  assert.equal(ed.text(), ': ; gamma!\n');
  const killed = cursors();
  assert.deepEqual(killed.map(([point, , active]) => [point, active]), [[1, false], [3, false]]);
  await ed.keys('C-y');
  assert.equal(ed.text(), 'alpha: beta; gamma!\n');
  await ed.keys('C-_');
  assert.equal(ed.text(), ': ; gamma!\n');
  assert.deepEqual(cursors(), killed);
  await ed.keys('C-_');
  assert.equal(ed.text(), 'alpha: beta; gamma!\n');
  assert.deepEqual(cursors(), selections);
});

test('M-x prompts once and runs the selected edit at each cursor', async () => {
  show('abc\ndef\n', 2);
  ed.eval('(evil-emacs-state) (add-cursor 6)');
  await ed.keys('M-x d e l e t e - c h a r RET');
  assert.equal(ed.text(), 'ac\ndf\n');
  await ed.keys('C-/');
  assert.equal(ed.text(), 'abc\ndef\n');
});

test('jobs can be inspected with multiple cursors, but cursor replay cannot launch duplicate jobs', async () => {
  show('abc\ndef\n', 2);
  const source = ed.E.current;
  ed.eval(`
    (add-cursor 6)
    (define-command (replay-job-probe)
      (interactive)
      (start-job "cursor replay job probe" (lambda () #t)))`);
  ed.Ed.feedKey('<cmd:replay-job-probe>');
  await ed.Ed.whenIdle();
  assert.match(ed.E.echo, /single cursor/);
  assert.equal(ed.Ed.jobs.list().some((j: { name: string }) => j.name === 'cursor replay job probe'), false);
  assert.deepEqual(points(), [2, 6]);
  ed.Ed.feedKey('<cmd:list-jobs>');
  await ed.Ed.whenIdle();
  assert.equal(ed.E.current.name, '*Jobs*');
  await ed.keys('q');
  assert.equal(ed.E.current, source);
  assert.equal(ed.point(), 1);
});

test('Vim operators use each cursor’s local motion and text object; dot repeats once at each', async () => {
  show('red green blue\ncyan white black\n');
  ed.eval('(add-cursor 16)');
  await ed.type('dw');
  assert.equal(ed.text(), 'green blue\nwhite black\n');

  const text = 'one two three\nalpha beta gamma\nhot cold warm\n';
  show(text, 2);
  ed.eval(`(add-cursor ${text.indexOf('alpha') + 2}) (add-cursor ${text.indexOf('hot') + 2})`);
  await ed.type('diw');
  assert.equal(ed.text(), ' two three\n beta gamma\n cold warm\n');
  await ed.type('w.');
  assert.equal(ed.text(), '  three\n  gamma\n  warm\n');
  assert.equal(cursors().length, 3);
});

test('Scheme can run an edit at each cursor and remove a shifted cursor by point', () => {
  show('ab\nab\nab\n', 5);
  ed.eval('(add-cursor 8) (add-cursor 2)');
  assert.deepEqual(points(), [5, 2, 8], 'main first, then secondary points in order');
  ed.eval('(for-each-cursor (lambda () (insert "!")))');
  assert.equal(ed.text(), 'a!b\na!b\na!b\n');
  assert.deepEqual(points(), [7, 3, 11]);
  ed.eval('(remove-cursor 3)');
  assert.deepEqual(cursors().map(([point, , , main]) => [point, main]), [[7, true], [11, false]]);
});

test('two windows on one buffer have independent cursors whose markers follow shared edits', async () => {
  show('abc\nabc\nabc\n', 2);
  ed.eval('(add-cursor 6) (split-window-below) (other-window 1)');
  try {
    assert.deepEqual(points(), [2], 'splitting does not copy secondary cursors');
    ed.eval('(goto-char 10) (add-cursor 1) (other-window 1)');
    assert.deepEqual(points(), [2, 6]);
    await ed.type('i!');
    await ed.keys('ESC');
    assert.equal(ed.text(), 'a!bc\na!bc\nabc\n');
    ed.eval('(other-window 1)');
    assert.deepEqual(points(), [12, 1], 'the other window follows edits without replaying them');
    await ed.keys('C-g');
    assert.deepEqual(points(), [12]);
    ed.eval('(other-window 1)');
    assert.deepEqual(points(), [2, 7], 'collapsing only changes the selected window');
  } finally {
    ed.eval('(delete-other-windows)');
  }
});

test('counted deletions union their original ranges and do not skip adjacent lines', async () => {
  show('abcdefgh', 3);
  ed.eval('(add-cursor 2)');
  await ed.type('3x');
  assert.equal(ed.text(), 'afgh');
  assert.deepEqual(points(), [2]);
  show('aa\nbb\ncc\n');
  ed.eval('(add-cursor 4)');
  const boundary = ed.E.current.marker(3);
  await ed.type('dd');
  assert.equal(ed.text(), 'cc\n');
  assert.deepEqual(points(), [1]);
  await ed.keys('u');
  assert.equal(boundary.pos, 3, 'undo restores a before marker at the boundary between adjacent deletions');
});

test('disjoint Visual blocks stay separate and overlapping line regions remain linewise', async () => {
  show('abcd\nabcd\n');
  ed.eval('(add-cursor 3)');
  await ed.keys('C-v j d');
  assert.equal(ed.text(), 'bd\nbd\n');
  show('abcd\nabcd\nabcd\n');
  ed.eval('(add-cursor 7)');
  await ed.keys('C-v j l d');
  assert.equal(ed.text(), 'cd\nd\nad\n', 'an L-shaped union must not fill the unselected corners');
  show('aa\nbb\ncc\ndd\n');
  ed.eval('(add-cursor 4)');
  await ed.keys('V j y');
  assert.equal(ed.eval('(evil-register-type #\\")').name, 'line');
  assert.equal(ed.eval('(evil-get-register #\\")'), 'aa\nbb\ncc\n');
});

test('one action larger than the redisplay log preserves the preceding undo edge', async () => {
  const text = 'xy\n'.repeat(5000);
  show(text);
  ed.eval('(evil-emacs-state)');
  await ed.type('A');
  ed.eval('(goto-char 1) (set-mark (point-max)) (cursor-add-region-lines)');
  await ed.type('Z');
  assert.equal(ed.text(), 'ZAxy\n' + 'Zxy\n'.repeat(4999));
  await ed.keys('C-/');
  assert.equal(ed.text(), 'A' + text);
  assert.equal(points().length, 5000);
  await ed.keys('C-/');
  assert.equal(ed.text(), text);
});

test('a multicursor edit over the undo budget does not change the buffer or discard history', async () => {
  show('a\nb\n');
  ed.eval('(evil-emacs-state)');
  await ed.type('A');
  ed.eval('(goto-char 1) (add-cursor 4)');
  await ed.keys('C-u 3 3 6 0 0 0 0 0 x');
  assert.equal(ed.text(), 'Aa\nb\n');
  assert.match(ed.E.echo, /exceeds the undo budget/);
  await ed.keys('C-/');
  assert.equal(ed.text(), 'a\nb\n');
});

test('typing with 20,000 cursors publishes one complete change to observers', async () => {
  const n = 20000, input = 'ab\n'.repeat(n), expected = 'xab\n'.repeat(n);
  show(input);
  ed.eval('(evil-emacs-state)');
  const b = ed.E.current, f = ed.Ed.makeFrame(null, { buffer: b,
    backend: { size: () => ({ cols: 80, rows: 24 }), draw: () => {} } });
  try {
    ed.eval('(goto-char 1) (set-mark (point-max)) (cursor-add-region-lines)');
    const samples: number[] = [];
    const unlisten = ed.Ed.onFrameEvent((event: { type: string; buffer: unknown }) => {
      if (event.type === 'edited' && event.buffer === b) samples.push(b.rope.length);
    });
    try { await ed.type('x'); } finally { unlisten(); }
    assert.equal(ed.text(), expected);
    assert.deepEqual(samples, [expected.length]);
    assert.equal(points().length, n);
  } finally { ed.Ed.deleteFrame(f); }
});

test('cursor queries in a thunk do not merge it with itself and a buffer switch stops replay', () => {
  show('abcdef', 7);
  const start = ed.E.current;
  ed.eval('(add-cursor 3) (add-cursor 5) (for-each-cursor (lambda () (cursors)))');
  assert.deepEqual(points(), [7, 3, 5]);
  const other = `cursor-target-${++serial}`;
  ed.eval(`(get-buffer-create "${other}")
    (for-each-cursor (lambda () (if (= (point) 5) (set-buffer "${other}") (insert "!"))))`);
  assert.equal(ed.text(), '', 'the remaining thunk must not run in the new current buffer');
  assert.equal(start.text, 'abcdef', 'losing the target discards every visit, including the primary');
});

test('Vim C-o $ returns every cursor to the end before Insert resumes', async () => {
  show('abc\ndef\n');
  ed.eval('(add-cursor 5)');
  await ed.keys('i C-o $ ! ESC');
  assert.equal(ed.text(), 'abc!\ndef!\n');
});

test('Vim C-o with a macro or a repeated change goes back to Insert at every cursor', async () => {
  for (const [macro, typed, expected] of [
    ['x', 'i C-o @ a ! ESC', '!bc\n!ef\n'], ['x', 'A C-o @ a ! ESC', 'ab!\nde!\n'], ['A k ESC', 'A C-o @ a ! ESC', 'abck!\ndefk!\n'],
    ['x', 'A C-o . ! ESC', 'ab!\nde!\n'], ['f z', 'A C-o @ a ! ESC', 'abc!\ndef!\n'], ['0', 'A C-o @ a ! ESC', '!abc\n!def\n'],
  ] as const) {
    show('abc\ndef\n');
    await ed.keys(`q a ${macro} q`);
    show('abc\ndef\n');
    ed.eval('(add-cursor 5)');
    await ed.keys(typed);
    assert.equal(ed.text(), expected, `${macro}: ${typed}`);
  }
});

test('an undo-recreated cursor retains its own last register', async () => {
  show('aa bb\ncc\n');
  ed.eval('(add-cursor 4)');
  await ed.type('yiwdd');
  assert.equal(ed.text(), 'cc\n');
  await ed.type('uP');
  // The main cursor has the linewise delete; the recreated cursor still has
  // its own characterwise yank, not the primary's linewise register.
  assert.equal(ed.text(), 'aa bb\naa bbbb\ncc\n');
});

test('removing the last secondary separates ordinary typing from multicursor undo', async () => {
  show('ab\ncd\n');
  ed.eval('(evil-emacs-state) (add-cursor 4)');
  await ed.type('X');
  ed.eval('(remove-cursor 6)');
  await ed.type('Y');
  assert.equal(ed.text(), 'XYab\nXcd\n');
  await ed.keys('C-/');
  assert.equal(ed.text(), 'Xab\nXcd\n');
  assert.equal(points().length, 1);
  await ed.keys('C-?');
  assert.equal(ed.text(), 'XYab\nXcd\n');
  assert.equal(points().length, 1);
});

test('v $ selects through the line break at every cursor', async () => {
  show('one two\nabcd efg\n', 5);
  ed.eval('(add-cursor 14)');
  await ed.keys('v $ h d');
  assert.equal(ed.text(), 'one \nabcd \n');
});
