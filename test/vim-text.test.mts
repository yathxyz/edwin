// Vim's keys and Ex commands against what Vim 9.2 does with the same text, position and keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E, L } = ed, EC = (globalThis as typeof globalThis & { EvilCore: Edwin }).EvilCore;
await (globalThis as unknown as { EdPool: { ready: Promise<boolean> } }).EdPool.ready;

interface Outcome { text?: string; at?: [number, number]; reg?: string }
let buffers = 0;
/* KEYS typed on TEXT with point at [line, column]; a KEYS that starts with : is one Ex line. */
async function check(text: string, at: readonly [number, number], keys: string, want: Outcome) {
  const b = Ed.getBufferCreate(`vim-${++buffers}`);
  Ed.setWindowBuffer(b);
  Ed.insertText(b, text);
  ed.eval('(evil-normal-state)');
  Ed.clearUndo(b);
  E.registers = { '"': { text: 'before', type: 'char' } };
  E.dotLast = null;
  b.pt = Ed.lineStartOf(b.rope, at[0]) + at[1];
  if (keys[0] === ':') { await ed.type(keys); await ed.keys('RET'); } else await ed.keys(keys);
  const line = b.text.slice(0, b.pt).split('\n');
  const got: Outcome = {};
  if (want.text !== undefined) got.text = b.text;
  if (want.at) got.at = [line.length, line.at(-1)!.length];
  if (want.reg !== undefined) got.reg = E.registers['"'].text;
  assert.deepEqual(got, want, `${JSON.stringify(text)} at ${at}: ${keys}`);
  return b;
}

test(':m leaves the marks and the :g targets of the lines it passes', async () => {
  await check('a1\nb\na2\nc\na3\nd\n', [1, 0], ':g/a/m$', { text: 'b\nc\nd\na1\na2\na3\n', at: [6, 0] });
  await check('a1\nb\na2\nc', [1, 0], ':g/a/m$', { text: 'b\nc\na1\na2', at: [4, 0] });
  await check('a1\na2\na3\na4\n', [1, 0], ':g/a/m2', { text: 'a1\na2\na4\na3\n', at: [3, 0] });
  await check('\nb', [2, 0], ':m0', { text: 'b\n', at: [1, 0] });
  await check('one\ntwo\nthree\n', [2, 1], "m a : 1 m $ RET ' a", { text: 'two\nthree\none\n', at: [1, 0] });
});

test(':m takes the marks along with the lines it moves', async () => {
  const text = 'a\nb\nc\nd\n';
  await check(text, [1, 0], "V j : m SPC ' > + 1 RET g v d", { text: 'c\nd\n', reg: 'a\nb\n' });
  await check(text, [2, 0], "V j : m SPC ' < - 2 RET g v d", { text: 'a\nd\n', reg: 'b\nc\n' });
  await check('a\nb\nc', [1, 0], 'V j : m $ RET g v d', { text: 'c', reg: 'a\nb\n' });
  await check('a\nb\nc', [2, 0], 'V j : m 0 RET g v d', { text: 'a', reg: 'b\nc\n' });
  await check('xa\nxb\nxc\n', [2, 1], "m a : m 0 RET G ` a x", { text: 'x\nxa\nxc\n', reg: 'b' });
  await check('xa\nxb\nxc', [2, 0], "m a : m $ RET g g ' a x", { text: 'xa\nxc\nb', reg: 'x' });
  // The line that the moved one comes before keeps its mark.
  await check(text, [1, 0], "m a : 3 m 0 RET ' a d d", { text: 'c\nb\nd\n', reg: 'a\n' });
  await check('a1\nb\na2\nc\n', [3, 0], "m a : g / a / m $ RET g g ' a d d", { text: 'b\nc\na1\n', reg: 'a2\n' });
});

test('C-v takes the next key as the character it is, in Insert and Replace state and after : and /', async () => {
  await check('ab\n', [1, 0], 'i C-v ESC C-v C-o C-v TAB C-v RET C-v ( ESC', { text: '\x1b\x0f\t\r(ab\n' });
  await check('ab\n', [1, 0], 'i C-v ESC ESC l .', { text: '\x1b\x1bab\n' });
  await check('abc\n', [1, 0], 'R C-v C-a DEL C-v C-b ESC', { text: '\x02bc\n' });
  await check('ab\nab\n', [1, 0], '0 : % n o r m SPC i x C-v ESC l x RET', { text: 'xb\nxb\n' });
  await check('ab\n', [1, 0], '0 : n o r m SPC i C-v C-v C-v C-o RET', { text: '\x0fab\n' });
  await check('a\x01b\n', [1, 0], '/ C-v C-a RET x', { text: 'ab\n' });
  await check('ab\n', [1, 0], 'i C-v <down>', { text: 'ab\n' }); assert.match(E.echo, /<down> is not a character/);
  await check('abc\nabc\n', [1, 0], 'C-q j d', { text: 'bc\nbc\n' });
});

test('C-g ends a macro that has no end, also within :norm and Insert C-o, and nothing of it stays', { timeout: 20_000 }, async () => {
  for (const [macro, keys, state] of [['l h @ a', '@ a', 'normal'], ['l h @ a', '9 9 9 9 9 9 9 @ a', 'normal'], ['l h @ a', ': n o r m SPC @ a RET', 'normal'],
    ['l h @ a', 'i C-o @ a', 'insert'], [': n o r m SPC @ a RET', '@ a', 'normal']] as const) {
    const b = Ed.getBufferCreate(`vim-${++buffers}`);
    Ed.setWindowBuffer(b); Ed.insertText(b, 'abcd\n'); b.pt = 0;
    ed.eval('(evil-normal-state)');
    E.registers = { a: { text: EC.keysToText(macro.split(' ')), type: 'char' } };
    const quit = setTimeout(() => Ed.feedKey('C-g'), 30);
    await ed.keys(keys);
    clearTimeout(quit);
    assert.deepEqual([b.text, b.evilState], ['abcd\n', state], `${macro}: ${keys}`);
    await ed.keys('ESC 0 x .');
    assert.deepEqual([b.text, b.evilState], ['cd\n', 'normal'], `after ${macro}: ${keys}`);
  }
});

/* A macro in register a, KEYS typed in A, and what happens while the keys of the macro go on. */
async function during(macro: string, keys: string, meanwhile: (b: Edwin) => void, text = 'abcd\n') {
  const b = Ed.getBufferCreate(`vim-${++buffers}`);
  Ed.setWindowBuffer(b); Ed.insertText(b, text); b.pt = 0;
  ed.eval('(evil-normal-state)'); Ed.clearUndo(b); E.dotLast = null;
  E.registers = { a: { text: EC.keysToText(macro.split(' ')), type: 'char' } };
  setTimeout(() => meanwhile(b), 20);
  await ed.keys(keys);
  return b;
}
test('an insertion that is to call back when it ends does so in its own buffer, and is not gone back to from another window', { timeout: 20_000 }, async () => {
  ed.eval(`(define test-ends '())
    (define (test-ended what) (set! test-ends (cons (list what (buffer-name)) test-ends)) #f)
    (define (test-exit) (test-ended 'exit))
    (define-command (test-insert) (interactive) (evil-insert-state 1 #f test-ended (vector)))
    (add-hook! 'evil-insert-state-exit-hook test-exit)`);
  const c = other();
  let b: Edwin;
  const long = ['<cmd:test-insert>', ...Array(99_999).fill('Z')];
  const start = async (keys: string, macro: string[], meanwhile: () => void) => {
    ed.eval("(set! test-ends '())"); E.registers = { a: { text: '', type: 'char', keys: macro } };
    b = Ed.getBufferCreate(`vim-${++buffers}`); Ed.setWindowBuffer(b); b.text = 'abcd\n'; b.pt = 0; b.evilState = 'normal';
    setTimeout(meanwhile, 20);
    await ed.keys(keys);
    return ed.eval('test-ends');
  };
  let ends = L.pr(await start(': n o r m SPC @ a RET', long, () => { Ed.setWindowBuffer(c); }));
  assert.equal(ends, `((exit ${b.name}) (#f ${b.name}))`); assert.equal(E.current, c);
  ends = L.pr(await start('<cmd:test-insert> C-o @ a', ['l', 'h', '@', 'a'], () => { ed.eval('(split-window-below)'); ed.eval('(other-window 1)'); Ed.feedKey('C-g'); }));
  assert.equal(ends, `((#f ${b.name}))`); assert.deepEqual([b.evilState, E.ins, b.text], ['normal', null, 'abcd\n']);
  ed.eval("(remove-hook! 'evil-insert-state-exit-hook test-exit) (delete-other-windows)");
});
test('the copies of a counted insertion go on past a key that found nothing, and end at one that was refused or broke', async () => {
  ed.eval(`(define test-runs 0) (define test-then #f)
    (define-command (test-second-time) (interactive) (set! test-runs (+ test-runs 1)) (when (> test-runs 1) (test-then)))`);
  const c = other();
  for (const [then, text] of [
    ["(user-error "+'"Nothing here")', 'ababab'], ["(signal 'end-of-buffer)", 'ababab'],
    ["(signal 'buffer-read-only (current-buffer))", 'aba'], ["(signal 'text-read-only)", 'aba'], ['(car 1)', 'aba'], ["(signal 'quit)", 'aba'],
    [`(begin (switch-to-buffer "${c.name}") (car 1))`, 'aba']]) {
    ed.eval(`(set! test-runs 0) (set! test-then (lambda () ${then}))`);
    const b = Ed.getBufferCreate(`vim-${++buffers}`); Ed.setWindowBuffer(b); b.text = '\n'; b.pt = 0; b.evilState = 'normal';
    await ed.keys('3 i a <cmd:test-second-time> b ESC');
    assert.deepEqual([b.text, b.evilState, c.text, c.evilState, E.ins], [text + '\n', 'normal', 'bbb\n', 'normal', null], then);
  }
});
const other = (text = 'bbb\n') => { const b = Ed.getBufferCreate(`vim-${++buffers}`); b.text = text; b.pt = 0; b.evilState = 'normal'; return b; };

test('what comes while a macro runs: C-g in the draft of :g, typed keys, another window, a timer', { timeout: 20_000 }, async () => {
  const quit = () => Ed.feedKey('C-g');
  let b = await during('l h @ a', ': g / a / n o r m SPC @ a RET', quit);
  assert.deepEqual([b.text, E.current === b, b.evilState], ['abcd\n', true, 'normal']);
  // C-g takes the keys typed before it along.
  b = await during('l h @ a', 'i C-o @ a', () => { Ed.feedKey('x'); quit(); });
  assert.deepEqual([b.text, b.evilState], ['abcd\n', 'insert']);
  await ed.keys('Z ESC'); assert.match(b.text, /Z/);
  for (const start of ['@ a', 'i C-o @ a', ': n o r m SPC @ a RET']) {
    const c = other();
    b = await during('r Z @ a', start, () => { Ed.setWindowBuffer(c); });
    assert.deepEqual([b.text, c.text, E.current === c, c.evilState], ['Zbcd\n', 'bbb\n', true, 'normal'], start);
    await ed.keys('x i q ESC'); assert.equal(c.text, 'qbb\n', start);
    Ed.setWindowBuffer(b); await ed.keys('0 x'); assert.equal(b.text, 'bcd\n', start);
  }
  // :norm stops at the line it is on, also from within another one.
  b = await during('l h @ a', ': % n o r m SPC : n o r m SPC @ a C-v RET RET', quit, 'ab\ncd\n');
  assert.deepEqual([b.text, b.pt < 3, b.evilState], ['ab\ncd\n', true, 'normal']);
  // Keys typed before the user went to another frame and came back wait for the end of :norm.
  const frames = [1, 2].map(() => Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } }));
  b = await during('l h @ a', ': n o r m SPC @ a RET', () => {
    Ed.feedKey('x'); quit(); Ed.selectFrame(frames[1]); Ed.selectFrame(frames[0]);
  });
  assert.equal(b.text, 'abcd\n');
  frames.reverse().forEach(Ed.deleteFrame); E.headless = true;
  // C-g leaves a selection that the macro made, though C-o was to go back to inserting.
  b = await during(['v', ...Array(200_000).fill('l h').join(' ').split(' ')].join(' '), 'i C-o @ a', quit);
  assert.deepEqual([b.evilState, E.ins], ['normal', null]);
  // An insertion cut short is over, in its own buffer.
  for (const start of [': n o r m SPC @ a RET', '9 9 9 9 9 i Z ESC']) for (const leave of [true, false]) {
    const c = other(), long = ['i', ...Array(99_999).fill('Z')].join(' ');
    b = await during(long, start, () => { if (leave) Ed.setWindowBuffer(c); else quit(); });
    assert.deepEqual([b.evilState, c.evilState, E.ins, c.text], ['normal', 'normal', null, 'bbb\n'], start);
    assert.match(b.text, /^Z+abcd\n$/); assert.ok(b.text.length < 90_000);
  }
  const c = other(); Ed.clearUndo(c);
  b = await during('l h @ a', ': n o r m SPC @ a RET', () => { Ed.runTimer(() => Ed.insertText(c, '!')); quit(); });
  assert.equal(c.text, '!bbb\n'); Ed.undoStep(c); assert.equal(c.text, 'bbb\n');
  b = await during('l h @ a', ': n o r m SPC x @ a RET', b => { Ed.runTimer(() => { b.pt = 0; Ed.insertText(b, '!'); }); quit(); });
  assert.equal(b.text, '!bcd\n');
  while (b.text !== 'abcd\n') { const { text } = b; Ed.undoStep(b); assert.notEqual(b.text, text); }
});

test('C-o goes back to the insertion it left, whatever its command typed or where it went', async () => {
  const nothing = () => {};
  let b = await during('$', 'i C-o @ a Z ESC', nothing); assert.equal(b.text, 'abcdZ\n');
  b = await during('x', 'i C-o : n o r m SPC i Z RET x ESC', nothing); assert.equal(b.text, 'xZabcd\n');
  b = await during('f z', ': n o r m SPC i Z C-v C-o @ a RET x', nothing); assert.deepEqual([b.text, b.evilState, E.ins], ['Zbcd\n', 'normal', null]);
  const c = other(), side = Ed.getBufferCreate('side');
  for (const start of ['i C-o @ a', 'i C-o C-w w']) {
    side.text = 'side\n'; side.pt = 0; side.evilState = 'normal';
    Ed.setWindowBuffer(c); c.text = 'bbb\n';
    ed.eval('(delete-other-windows)'); ed.eval('(split-window-below)'); ed.eval('(other-window 1)'); Ed.setWindowBuffer(side); ed.eval('(other-window 1)');
    b = await during('C-w w', start, nothing);
    assert.deepEqual([E.current.name, E.ins, side.evilState], ['side', null, 'normal'], start);
    await ed.keys('i q ESC'); assert.equal(side.text, 'qside\n');
    ed.eval('(delete-other-windows)');
  }
  // C-v waits for a key of the buffer it was typed in.
  const d = other();
  b = await during('x', 'i C-v', nothing); Ed.setWindowBuffer(d); await ed.keys('x'); assert.deepEqual([b.text, d.text], ['abcd\n', 'bb\n']);
});

test(']p and [p paste lines with the indentation of the line at point', async () => {
  const text = 'a\n  b\n    c\n\n    d\n';
  await check(text, [2, 0], 'y j G ] p', { text: text + '    b\n      c\n', at: [6, 4] });
  await check(text, [2, 0], 'y j G [ p', { text: 'a\n  b\n    c\n\n    b\n      c\n    d\n', at: [5, 4] });
  await check(text, [2, 0], 'y j G ] P', { text: 'a\n  b\n    c\n\n    b\n      c\n    d\n' });
  await check(text, [3, 0], 'y 2 j g g 2 ] p', { text: 'a\nc\n\nd\nc\n\nd\n  b\n    c\n\n    d\n', at: [2, 0] });
  await check(text, [2, 0], 'y j g g ] p u', { text });
  await check(text, [2, 0], 'y y G ] p .', { text: text + '    b\n    b\n' });
  await check('\tb\r\n  c', [1, 0], 'y y j ] p', { text: '\tb\r\n  c\r\n  b' });
  await check('a\rb\n  c\n', [1, 0], 'y y j ] p', { text: 'a\rb\n  c\n  a\rb\n' });
  await check('ab  c\n', [1, 0], 'y w $ ] p', { text: 'ab  cab  \n' });
  await check(text, [2, 0], 'y y 3 G V ] p', { text: 'a\n  b\n    b\n\n    d\n', reg: '    c\n' });
});

test(':k and :mark set a mark at the text of a line, :left sets the indentation', async () => {
  const text = 'a\n  b\n    c\n   \n\td\n';
  await check(text, [1, 0], '0 : 3 k x RET ` x', { at: [3, 4] });
  await check(text, [3, 1], '0 : k SPC x RET g g ` x', { at: [3, 4] });
  await check(text, [1, 0], "0 : 2 m a r k SPC x RET : ' x d RET", { text: 'a\n    c\n   \n\td\n' });
  await check(text, [1, 0], '0 : 1 , 3 m a SPC x RET ` x', { at: [3, 4] });
  for (const [line, error] of [['k', /^E471/], ['k xy', /^E488/], ['mark 1', /Invalid mark/], ['left x', /^E474/], ['left -1', /^E474/]] as const) {
    await check(text, [1, 0], `:${line}`, { text }); assert.match(E.echo, error, line);
  }
  await check(text, [3, 2], ':left', { text: 'a\n  b\nc\n   \n\td\n', at: [3, 0] });
  await check(text, [1, 0], ':%left 2', { text: '  a\n  b\n  c\n  \n  d\n' });
  await check(text, [1, 0], ':g/[bd]/le', { text: 'a\nb\n    c\n   \nd\n' });
});

test(':sort /pattern/ compares what follows the match, and with r the match itself', async () => {
  const text = 'b2 x10\na3 x9\nc1 x2\nzz\nyy\n';
  await check(text, [1, 0], ':%sort /x/', { text: 'zz\nyy\nb2 x10\nc1 x2\na3 x9\n', at: [1, 0] });
  await check(text, [1, 0], ':%sort /x/ n', { text: 'zz\nyy\nc1 x2\na3 x9\nb2 x10\n' });
  await check(text, [1, 0], ':%sort n /x/', { text: 'zz\nyy\nc1 x2\na3 x9\nb2 x10\n' });
  await check(text, [1, 0], ':%sort /[a-z][0-9]/ r', { text: 'zz\nyy\na3 x9\nb2 x10\nc1 x2\n' });
  await check(text, [1, 0], ':%sort! /x\\d*/ r', { text: 'a3 x9\nc1 x2\nb2 x10\nyy\nzz\n' });
  await check('a/2\nb/1\n', [1, 0], ':%sort/\\//', { text: 'b/1\na/2\n' });
  await check('1 b\n2 A\n3 b\n', [1, 0], ':%sort i #\\d #', { text: '2 A\n1 b\n3 b\n' });
  await check('b x1\na x1\nc x0\n', [1, 0], ':%sort /x/ u', { text: 'c x0\nb x1\na x1\n' });
  await check('b3\nb1\na2\n', [1, 0], '/ b RET : % s o r t SPC / / RET', { text: 'a2\nb1\nb3\n' });
  await check('b\na\n', [1, 0], ':%sort z', { text: 'b\na\n' });
  assert.match(E.echo, /E475: Invalid argument: z/);
  await check('b\na\n', [1, 0], ':%sort /a/ z', { text: 'b\na\n' });
  assert.match(E.echo, /E475: Invalid argument/);
});

test(':sort compares lines without their CR and keeps each line break', async () => {
  await check('b\r\na\r\n', [1, 0], ':%sort', { text: 'a\r\nb\r\n' });
  await check('b\r\na\r\nc', [1, 0], ':%sort!', { text: 'c\r\nb\r\na' });
  await check('ab\r\na\tb\r\na\r\n', [1, 0], ':%sort', { text: 'a\r\na\tb\r\nab\r\n' });
  await check('a\r\nb\r\na', [1, 0], ':%sort u', { text: 'a\r\nb' });
  await check('b\na\r\na\n', [1, 0], ':%sort u', { text: 'a\r\nb\n' });
  await check('1x\r\n2\r\n', [1, 0], ':%sort /\\d/', { text: '2\r\n1x\r\n' });
  await check('b\ra\n', [1, 0], ':%sort', { text: 'b\ra\n' });
});

test(':m and :t keep each line break where the last line has none', async () => {
  await check('A\nB\r\nC', [3, 0], ':3m0', { text: 'C\r\nA\nB' });
  await check('A\r\nB\r\nC', [1, 0], ':1m$', { text: 'B\r\nC\r\nA' });
  await check('A\r\nB\r\nC', [2, 0], ':2m$', { text: 'A\r\nC\r\nB' });
  await check('A\r\nB\r\nC', [1, 0], ':1t$', { text: 'A\r\nB\r\nC\r\nA' });
  await check('A\r\nB\r\nC', [3, 0], ':3t0', { text: 'C\r\nA\r\nB\r\nC' });
});

test('a Vim pattern takes ^ $ * ] as themselves where Vim does', async () => {
  await check('ax^2 $HOME b\n', [1, 0], ':s/x^2/-/', { text: 'a- $HOME b\n' });
  await check('ax^2 $HOME b\n', [1, 0], ':s/$HOME/-/', { text: 'ax^2 - b\n' });
  await check('ax^2 $HOME b\n', [1, 0], '/ $ H O RET', { at: [1, 5] });
  await check('a *p\n* q\n', [1, 0], ':%s/*/-/', { text: 'a -p\n- q\n' });
  await check('a *p\n* q\n', [1, 0], ':%s/^*/-/', { text: 'a *p\n- q\n' });
  await check('a *p b\n', [1, 0], ':s/b\\|*p/-/g', { text: 'a - -\n' });
  await check('a[1] = b\n', [1, 0], ':s/]/)/', { text: 'a[1) = b\n' });
  // As anchors and repeats they stay what they were.
  await check('ab\nbb\n', [1, 0], ':%s/\\(^a\\|b$\\)/-/g', { text: '--\nb-\n' });
  await check('ab\ncd\n', [1, 0], ':%s/b$\\n^c/-/', { text: 'a-d\n' });
  await check('aab\n', [1, 0], ':s/\\v^a*(b$)/-/', { text: '-\n' });
  await check('a\n\n\nb\n', [1, 0], ':%s/a\\n*/-/', { text: '-b\n' });
  await check('ab\n*c\n', [1, 0], ':%s/\\n*c/-/', { text: 'ab\n*-\n' });
});

test('\\c and \\C count anywhere in a Vim pattern but inside [ ], and \\c before \\C', async () => {
  await check('A a\n', [1, 0], ':s/\\c[a\\C]/X/', { text: 'X a\n' });
  await check('A a\n', [1, 0], ':s/\\C[a\\c]/X/', { text: 'A X\n' });
  await check('A a\n', [1, 0], ':s/\\c\\Ca/X/', { text: 'X a\n' });
  await check('A a\n', [1, 0], ':s/a\\C/X/', { text: 'A X\n' });
});

test('\\V and \\M in a Vim pattern make . * [ plain', async () => {
  const text = 'axb a.b\nc[0]* d\n';
  await check(text, [1, 0], ':%s/\\Va.b/-/g', { text: 'axb -\nc[0]* d\n' });
  await check(text, [1, 0], ':%s/\\Va\\.b/-/g', { text: '- -\nc[0]* d\n' });
  await check(text, [1, 0], ':%s/\\V[0]*/-/', { text: 'axb a.b\nc- d\n' });
  await check(text, [1, 0], ':%s/\\Ma.b$/-/', { text: 'axb -\nc[0]* d\n' });
  await check('a^b$c\n', [1, 0], ':s/\\V^b$/-/', { text: 'a-c\n' });
  await check('ab ab\n', [1, 0], ':s/\\Vab\\$/-/', { text: 'ab -\n' });
});

test('\\u \\l and [[:upper:]] look at the case of the text in a search that ignores case', async () => {
  await check('one Two\nthree\n', [1, 0], ':%s/\\u/-/g', { text: 'one -wo\nthree\n' });
  await check('one Two\n', [1, 0], ':s/\\L/-/g', { text: 'one--wo\n' });
  await check('ONe Two\n', [1, 0], ':s/\\l/-/g', { text: 'ON- T--\n' });
  await check('one Two\n', [1, 0], ':s/[[:upper:]]/-/', { text: 'one -wo\n' });
  await check('one oNE\n', [1, 0], ':s/n\\u/-/', { text: 'one o-\n' });
  await check('one\n Two\n', [1, 0], '/ \\ u RET', { at: [2, 1] });
  // The S of \_S is no capital of the pattern.
  await check('xFoo\n', [1, 0], ':s/\\_Sfo/-/', { text: '-o\n' });
});

test('a search for \\u \\l or [[:upper:]] needs no worker', () => {
  Ed.setWindowBuffer(Ed.getBufferCreate(`vim-${++buffers}`));
  ed.eval('(insert "ab\nCd\n")');
  for (const [pattern, at] of [['\\u', 4], ['\\l', 1], ['[[:upper:]]', 4], ['\\L', 4], ['\\_u', 3]] as const) {
    const [, rows] = ed.eval(`(search-next (search-open (search-compile ${JSON.stringify(pattern)} 'vim 'smart) 1 (point-max) 1 1) 1 1000)`);
    assert.equal(rows[0][0], at, pattern);
  }
});

test('\\v takes {-} and {,2}, and \\v} is a brace', async () => {
  await check('aabab\n', [1, 0], ':s/\\v.{-}b/-/', { text: '-ab\n' });
  await check('aaab\n', [1, 0], ':s/\\va{,2}/-/', { text: '-ab\n' });
  await check('{a}\n', [1, 0], ':s/\\v\\{a}/-/', { text: '-\n' });
});

test('x X r R p take a whole character: an emoji, or a letter with its combining accents', async () => {
  await check('a😀b\n', [1, 1], 'x', { text: 'ab\n', reg: '😀' });
  await check('a😀b\n', [1, 0], '2 x', { text: 'b\n', reg: 'a😀' });
  await check('a😀b\n', [1, 3], 'X', { text: 'ab\n', reg: '😀' });
  await check('éé\n', [1, 2], 'x', { text: 'é\n', reg: 'é' });
  await check('a😀b\n', [1, 1], 'x p', { text: 'ab😀\n' });
  await check('a😀b\n', [1, 0], 'x p', { text: '😀ab\n' });
  await check('a😀b\n', [1, 1], 'r Z', { text: 'aZb\n', at: [1, 1] });
  await check('a😀b\n', [1, 1], '2 r Z', { text: 'aZZ\n' });
  await check('a😀\nb\n', [1, 1], '2 r Z', { text: 'a😀\nb\n' });
  await check('é!\n', [1, 0], 'r Z', { text: 'Z!\n' });
  await check('a😀b\n', [1, 1], 'R Z Y ESC', { text: 'aZY\n' });
  await check('a😀b\n', [1, 1], 'R Z Y DEL DEL ESC', { text: 'a😀b\n', at: [1, 0] });
  await check('ab\n', [1, 0], 'R 😀 DEL ESC', { text: 'ab\n' });
  await check('e\u0301e\u0301\n', [1, 0], 'v l r Z', { text: 'ZZ\n' });
  await check('e\u0301e\u0301\nab\n', [1, 0], 'C-v j r Z', { text: 'Ze\u0301\nZb\n' });
  await check('ab\r\nc\r\n', [1, 0], 'V j r Z', { text: 'ZZ\r\nZ\r\n' });
});

test('a deletion of nothing keeps the registers, a yank of nothing does not', async () => {
  for (const [text, at, keys] of [
    ['foo bar\n', [1, 0], 'd 0'], ['  foo\n', [1, 2], 'd ^'], ['a\n\nb\n', [2, 0], 'D'], ['a\n\nb\n', [2, 0], 'd $'],
    ['f() x\n', [1, 1], 'd i ('], ['foo\n', [1, 0], 'c 0 ESC'], ['foo\n', [1, 1], 'm a d ` a'], ['a\n\nb\n', [2, 0], 'C-v d'],
  ] as const) await check(text, at, 'y y ' + keys, { text, reg: text.split('\n')[at[0] - 1] + '\n' });
  await check('foo bar\n', [1, 0], 'y w y 0', { reg: '' });
});

test('word motions at an empty line and at the last line', async () => {
  await check('a\nfoo\n', [2, 1], 'w', { at: [2, 2] });
  await check('a\nfoo\n', [2, 0], 'v w d', { text: 'a\n\n', reg: 'foo' });
  await check('a\nfoo\n', [2, 0], '2 d w', { text: 'a\n\n', reg: 'foo' });
  await check('foo\n\nbar\n', [2, 0], 'g e', { at: [1, 2] });
  await check('foo\n\nbar\n', [3, 0], '2 g e', { at: [1, 2] });
  // An operator from an empty line takes the line, not the next line's indentation.
  await check('a\n\n  foo\n', [2, 0], 'd w', { text: 'a\n  foo\n', at: [2, 2], reg: '\n' });
  await check('a\r\n\r\n  foo\r\n', [2, 0], 'd w', { text: 'a\r\n  foo\r\n' });
  await check('foo\r\nbar\r\n', [1, 0], 'd w', { text: '\r\nbar\r\n', reg: 'foo' });
});

test('e stops on the last character of a word of emoji', async () => {
  await check('a 😀😀 b\n', [1, 0], 'e', { at: [1, 4] });
  await check('a 😀 b\n', [1, 1], 'd e', { text: 'a b\n', reg: ' 😀' });
  await check('a 😀 b\n', [1, 2], 'c w Z ESC', { text: 'a Z b\n' });
  await check('😀', [1, 0], 'd e', { text: '', reg: '😀' });
});

test('iw and aw on an empty line', async () => {
  await check('a\n\nfoo bar\n', [2, 0], 'c i w Z ESC', { text: 'a\nZ\nfoo bar\n' });
  await check('a\r\n\r\nfoo\r\n', [2, 0], 'c i w Z ESC', { text: 'a\r\nZ\r\nfoo\r\n' });
  await check('a\n\nfoo bar\n', [2, 0], 'd i w', { text: 'a\n\nfoo bar\n' });
  await check('a\n\nfoo bar\n', [2, 0], 'c a w Z ESC', { text: 'a\nZ bar\n', reg: '\nfoo' });
  await check('a\n\n\n  foo bar\n', [2, 0], '2 d a w', { text: 'a\n bar\n', reg: '\n\n  foo' });
  await check('a\n\n', [2, 0], 'd a w', { text: 'a\n\n' });
});

test('d takes whole lines when only blanks are left around several lines', async () => {
  await check('  foo\n  bar\nx\n', [1, 2], 'd 2 e', { text: 'x\n', reg: '  foo\n  bar\n' });
  await check('a\n\nfoo\nx\n', [2, 0], 'd e', { text: 'a\nx\n' });
  await check('  foo\n  bar\nx\n', [1, 2], 'c 2 e Z ESC', { text: '  Z\nx\n' });
  await check('  foo\n  bar\nx\n', [1, 2], 'v 2 e d', { text: '  \nx\n' });
  await check('  foo\n  bar baz\nx\n', [1, 2], 'd 2 e', { text: '   baz\nx\n' });
});

test('v$ on the last line leaves the final newline', async () => {
  await check('a\nfoo\n', [2, 1], 'v $ d', { text: 'a\nf\n', reg: 'oo' });
  await check('a\nfoo\n', [2, 1], 'v $ y', { reg: 'oo' });
  await check('a\r\nfoo\r\n', [2, 1], 'v $ c Z ESC', { text: 'a\r\nfZ\r\n', reg: 'oo' });
  await check('a\nfoo\nb\n', [2, 1], 'v $ d', { text: 'a\nfb\n', reg: 'oo\n' });
});

test('. after a Visual change takes as much of the selection as the lines there hold', async () => {
  await check('a\nb\nc\n', [1, 0], 'V j d .', { text: '' });
  await check('abcdef\nabc\n', [1, 0], 'v l d j .', { text: 'cdef\nc\n' });
  await check('abcdef\nabc\n', [1, 0], 'v l d j l .', { text: 'cdef\na\n' });
  await check('ab\ncd\nef\n', [1, 0], 'v $ d .', { text: 'ef\n' });
  await check('abcdef\nabcdef\nabcdef\nab\n', [2, 3], 'C-v j l d k k .', { text: 'abcf\nabc\nabcf\nab\n' });
  // The last line ends before the block: its columns are not touched.
  await check('abcdef\nabcdef\nabcdef\nab\n', [2, 4], 'C-v j c Z ESC j .', { text: 'abcdef\nabcdZf\nabcdZf\nab\n' });
  await check('漢字ab\nabcdef\n', [1, 0], 'C-v l d j .', { text: 'ab\nef\n' });
});

test('. after a Visual change that ended on an empty line takes no whole line', async () => {
  const text = 'ab cd\n\nef gh\nij kl\n\nmn op\nq\n';
  await check(text, [2, 0], 'v d j 0 .', { text: 'ab cd\nef gh\nj kl\n\nmn op\nq\n', reg: 'i' });
  await check(text, [1, 2], 'v j d j j 0 .', { text: 'abef gh\nij kl\nn op\nq\n', reg: '\nm' });
  await check(text, [2, 0], 'v $ d g g .', { text: 'ef gh\nij kl\n\nmn op\nq\n' });
});

test('entering Visual state keeps the column that j and k aim at', async () => {
  await check('abc\n\nabc\n', [1, 2], 'j v j d', { text: 'abc\n\n', reg: '\nabc' });
  await check('abc\n\nabc\n', [1, 2], 'j V j k k ESC', { at: [1, 2] });
});

test('RET within the indentation does not double it', async () => {
  await check('  foo\n', [1, 0], 'i RET Z ESC', { text: '\nZ  foo\n' });
  await check('    foo\n', [1, 2], 'i RET ESC', { text: '  \n    foo\n' });
  await check('  foo bar\n', [1, 5], 'a RET ESC', { text: '  foo \n  bar\n' });
});

test('C-t in Insert state indents an empty line', async () => {
  await check('x\n\ny\n', [2, 0], 'i C-t Z ESC', { text: 'x\n  Z\ny\n', at: [2, 2] });
  await check('x\r\n\r\ny\r\n', [2, 0], 'i C-t Z ESC', { text: 'x\r\n  Z\r\ny\r\n' });
});

test('typing goes on after the text put by C-o p in Insert state', async () => {
  await check('foo bar\n', [1, 0], 'd w i C-o p Z ESC', { text: 'bfoo Zar\n' });
  await check('foo bar\n', [1, 4], 'y w i C-o P Z ESC', { text: 'foo barZbar\n' });
  await check('foo bar\n', [1, 6], 'y l A C-o p Z ESC', { text: 'foo barrZ\n' });
  await check('foo\nx\n', [1, 0], 'y y i C-o p Z ESC', { text: 'foo\nZfoo\nx\n' });
});

test('a count after :d :y :> :j takes that many lines from the last line of the range', async () => {
  await check('a\nb\nc\nd\ne\n', [1, 0], ':d 3', { text: 'd\ne\n', reg: 'a\nb\nc\n' });
  await check('a\nb\nc\nd\ne\n', [1, 0], ':2,3d2', { text: 'a\nb\ne\n', reg: 'c\nd\n' });
  await check('a\nb\nc\nd\ne\n', [4, 0], ':d 9', { text: 'a\nb\nc\n' });
  await check('a\nb\nc\nd\ne\n', [1, 0], ':y 2', { text: 'a\nb\nc\nd\ne\n', reg: 'a\nb\n' });
  await check('a\nb\nc\nd\ne\n', [1, 0], ':j3', { text: 'a b c\nd\ne\n' });
  await check('a\nb\nc\nd\ne\n', [1, 0], ':g/b/d 2', { text: 'a\nd\ne\n' });
  await check('a\nb\nc\nd\ne\n', [1, 0], ':1,3>2', { text: 'a\nb\n  c\n  d\ne\n' });
  await check('a\nb\nc\nd\ne\n', [1, 0], ':2>>', { text: 'a\n    b\nc\nd\ne\n' });
  await check('a\nb\nc\nd\ne\n', [1, 0], ':d a 2', { text: 'c\nd\ne\n', reg: 'a\nb\n' });
});

test('an Ex range without a first line starts at the current line', async () => {
  await check('a\nb\nc\nd\n', [2, 0], ':,3d', { text: 'a\nd\n' });
  await check('a\nb\n\nc\nd\n\n', [1, 0], ':g/./,/^$/-1j', { text: 'a b\n\nc d\n\n' });
});

test(':g leaves out a line that an earlier :j joined to another', async () => {
  await check('a\nb\nc\nd\ne\n', [1, 0], ':g/^/j', { text: 'a b\nc d\ne\n' });
  await check('a\nb\nc\nd\n', [1, 0], ':g/[ab]/j!', { text: 'ab\nc\nd\n' });
  await check('a\nb\nc\n', [1, 0], ':g/[ab]/+1s/^/-/', { text: 'a\n-b\n-c\n' });
  await check('a\nb\nc\n', [1, 0], ':g/[bc]/-1d', { text: 'c\n' });
});

test('J leaves no carriage return inside the joined line', async () => {
  await check('a\r\n  b\r\n\r\n  c\r\nd\r\n', [1, 0], 'J', { text: 'a b\r\n\r\n  c\r\nd\r\n', at: [1, 1] });
  await check('a\r\n  b\r\n\r\n  c\r\nd\r\n', [1, 0], '4 J', { text: 'a b c\r\nd\r\n' });
  await check('a\r\n  b\r\n', [1, 0], 'g J', { text: 'a  b\r\n' });
  await check('a\r\n)\r\n', [1, 0], 'J', { text: 'a)\r\n' });
});

test(':pu puts the register at the addressed line', async () => {
  await check('a\nb\nc\n', [1, 0], ':$pu', { text: 'a\nb\nc\nbefore\n', at: [4, 0] });
  await check('a\nb\nc\n', [2, 0], ':0pu', { text: 'before\na\nb\nc\n', at: [1, 0] });
  await check('a\nb\nc\n', [1, 0], ':2pu!', { text: 'a\nbefore\nb\nc\n', at: [2, 0] });
  await check('a\nb\nc', [1, 0], ':1,3pu', { text: 'a\nb\nc\nbefore', at: [4, 0] });
});

test('cl and ch change nothing but start to insert where l and h cannot move', async () => {
  await check('a\n\nb\n', [2, 0], 'c l Z ESC', { text: 'a\nZ\nb\n' });
  await check('a\nb\n', [2, 0], 'c h Z ESC', { text: 'a\nZb\n' });
  await check('a\n\nb\n', [2, 0], 'd l', { text: 'a\n\nb\n', at: [2, 0], reg: 'before' });
});

test('an empty line that ends with a carriage return and a newline is an empty line', async () => {
  // A buffer holds a carriage return only where the file's line ends are mixed.
  const text = 'a\nb c\r\n\r\nd\r\n';
  await check(text, [2, 2], 'w', { at: [3, 0] });
  await check(text, [4, 0], 'b', { at: [3, 0] });
  await check(text, [4, 0], 'g e', { at: [3, 0] });
  await check(text, [2, 0], '}', { at: [3, 0] });
  await check(text, [4, 0], '{', { at: [3, 0] });
  await check(text, [2, 0], 'd }', { text: 'a\n\r\nd\r\n' });
  await check(text, [3, 0], 'a Z ESC', { text: 'a\nb c\r\nZ\r\nd\r\n' });
});

test('cc, D, Visual p and surround keep the carriage return at the end of the line', async () => {
  const text = 'a\nb c\r\nd\r\n';
  await check(text, [2, 0], 'c c Z ESC', { text: 'a\nZ\r\nd\r\n' });
  await check(text, [2, 0], 'D', { text: 'a\n\r\nd\r\n', reg: 'b c' });
  await check(text, [2, 0], 'V p', { text: 'a\nbefore\r\nd\r\n' });
  await check(text, [2, 0], 'y s s )', { text: 'a\n(b c)\r\nd\r\n' });
  await check(text, [2, 0], 'V S )', { text: 'a\n(\r\nb c\r\n)\r\nd\r\n' });
});

test('undo and redo go to the changed place among equal characters and lines', async () => {
  await check('}\n}\n}\nx\n', [1, 0], 'd d u', { text: '}\n}\n}\nx\n', at: [1, 0] });
  await check('}\n}\n}\nx\n', [2, 0], 'd d u C-r', { text: '}\n}\nx\n', at: [2, 0] });
  await check('aaab\n', [1, 1], 'x u', { text: 'aaab\n', at: [1, 1] });
  await check('aaab\n', [1, 0], '2 x u C-r', { text: 'ab\n', at: [1, 0] });
});

test('undo and redo leave point before a changed emoji, not inside it', async () => {
  const b = await check('a😀b\n', [1, 1], 'r 😁', { text: 'a😁b\n' });
  ed.eval("(evil-emacs-state) (call-interactively 'undo)");
  assert.deepEqual([b.text, b.pt], ['a😀b\n', 1]);
  ed.eval("(call-interactively 'undo-redo)");
  assert.deepEqual([b.text, b.pt], ['a😁b\n', 1]);
});

test('C-a keeps leading zeros, counts in hexadecimal and binary, and takes no number behind the cursor', async () => {
  await check('IMG_007\n', [1, 0], 'C-a', { text: 'IMG_008\n', at: [1, 6] });
  await check('099 -01\n', [1, 1], 'C-a', { text: '100 -01\n' });
  await check('099 -01\n', [1, 5], '3 C-a', { text: '099 02\n' });
  await check('0x0f 0xFF 0b011\n', [1, 0], 'C-a', { text: '0x10 0xFF 0b011\n' });
  await check('0x0f 0xFF 0b011\n', [1, 8], 'C-a', { text: '0x0f 0x100 0b011\n' });
  await check('0x0f 0xFE 0b011\n', [1, 6], 'C-a', { text: '0x0f 0xFF 0b011\n' });
  await check('0x0f 0xFF 0b011\n', [1, 9], 'C-a', { text: '0x0f 0xFF 0b100\n' });
  await check('007\n', [1, 0], '8 g -', { text: '-001\n' });
  await check('5 a 7\n', [1, 1], 'C-a', { text: '5 a 8\n', at: [1, 4] });
  await check('a -0x0f\n', [1, 0], 'C-a', { text: 'a -0x10\n', at: [1, 6] });
  await check('a -0b1\n', [1, 2], 'C-a', { text: 'a -0b10\n' });
});

test('` . goes to the first change of a buffer', async () => {
  await check('one\ntwo\nsix\n', [1, 1], 'x G ` . x', { text: 'o\ntwo\nsix\n' });
});

test('ap takes the blank lines before the last paragraph', async () => {
  await check('a\n\n\nb\nc\n', [4, 0], 'd a p', { text: 'a\n', at: [1, 0] });
  await check('a\n\nb\n', [1, 0], 'd a p', { text: 'b\n', at: [1, 0] });
  await check('\nb\n\n', [2, 0], 'd a p', { text: '\n' });
  await check('a\n\nb', [3, 0], 'd a p', { text: 'a' });
});

/* KEYS typed where only SHOWN of BEFORE + SHOWN + AFTER is accessible, with point at its start. */
async function narrowed(before: string, shown: string, after: string, keys: string, want: string) {
  const b = Ed.getBufferCreate(`vim-${++buffers}`);
  Ed.setWindowBuffer(b);
  Ed.insertText(b, before + shown + after);
  ed.eval(`(narrow-to-region ${before.length + 1} ${(before + shown).length + 1}) (evil-normal-state)`);
  E.registers = { '"': { text: 'before', type: 'char' } };
  b.pt = before.length;
  await ed.keys(keys);
  assert.equal(b.text, before + want + after, `${JSON.stringify(shown)} narrowed: ${keys}`);
}

test('line commands work where the narrowed text begins and ends within a line', async () => {
  const on = (keys: string, want: string) => narrowed('pre ', 'a b\nc d', ' post\n', keys, want);
  await on('d d', 'c d');
  await on('V d', 'c d');
  await on('V G d', '');
  await on('V J', 'a b c d');
  await on('c c Z ESC', 'Z\nc d');
  await on('y y P', 'a b\na b\nc d');
  await on('Y P', 'a b\na b\nc d');
  await on('G D', 'a b\n');
  await on('G C Z ESC', 'a b\nZ');
  await on('G o Z ESC', 'a b\nc d\nZ');
  await on('v G $ d', '');
});

test('a narrowed text that ends in a newline has no line after it', async () => {
  const on = (keys: string, want: string) => narrowed('pre\n', 'a\nb\n', 'post\n', keys, want);
  await on('G x', 'a\n\n');
  await on('V G d', '');
  await on('v } d', '\n');
  // An empty line may follow what is shown: point can be there.
  await narrowed('pre\n', 'a\n', '\npost\n', 'G i Z ESC', 'a\nZ');
});

test('a line whose start or end narrowing hides is not trimmed, transposed or indented', () => {
  const page = (text: string, start: number, end: number) => {
    const b = Ed.getBufferCreate(`vim-${++buffers}`);
    Ed.setWindowBuffer(b);
    Ed.insertText(b, text);
    ed.eval(`(narrow-to-region ${start} ${end})`);
    return b;
  };
  const b = page('one  two\nthree  \n', 1, 6);
  ed.eval("(delete-trailing-blanks '((1 . 1)))");
  assert.equal(b.text, 'one  two\nthree  \n');
  const c = page('one two\nthree four\n', 5, 14);
  ed.eval('(goto-char 10)');
  assert.throws(() => ed.eval('(transpose-lines 1)'), /crosses the accessible range/);
  assert.equal(c.text, 'one two\nthree four\n');
  const d = page('one two\nthree\n', 5, 14);
  ed.eval('(indent-rigidly (point-min) (point-max) 2)');
  assert.equal(d.text, 'one two\n  three\n');
});

test('comment-line leaves a line alone whose start narrowing hides', () => {
  const b = Ed.getBufferCreate(`vim-${++buffers}`);
  Ed.setWindowBuffer(b);
  Ed.insertText(b, '(display "a ;; b")\n');
  ed.eval('(scheme-mode) (narrow-to-region 13 20) (goto-char 13)');
  assert.throws(() => ed.eval('(comment-line 1)'), /Args out of range/i);
  assert.equal(b.text, '(display "a ;; b")\n');
});

test('line-end-position, line-beginning-position, bolp and eolp stay in the narrowed text', () => {
  ed.eval('(switch-to-buffer "narrow positions") (insert "abcdef\nghi") (narrow-to-region 3 5) (goto-char 4)');
  assert.deepEqual(ed.L.arr(ed.eval('(list (line-beginning-position) (line-end-position) (bolp) (eolp))')), [3, 5, false, false]);
  assert.deepEqual(ed.L.arr(ed.eval('(goto-char 3) (list (bolp) (eolp) (begin (goto-char 5) (bolp)) (eolp))')), [true, false, false, true]);
});

test('gv selects the same lines again after they were changed or moved', async () => {
  await check('a\nb\nc\n', [1, 0], 'V j > g v >', { text: '    a\n    b\nc\n' });
  await check('a\nb\nc\n', [1, 0], 'V j ~ g v ~', { text: 'a\nb\nc\n' });
  await check('abc\ndef ghi\nx\n', [2, 4], 'v e ESC g g O n ESC g v d', { text: 'n\nabc\ndef \nx\n', reg: 'ghi' });
  await check('abc\ndef ghi\nx\n', [2, 0], 'V ESC g g d d g v d', { text: 'x\n', reg: 'def ghi\n' });
  await check('abc\ndef\n', [2, 2], 'v h ESC g g x g v d', { text: 'bc\nd\n', reg: 'ef' });
});

test('gv after a Visual change that added or took lines selects what is left of them', async () => {
  const text = 'ab cd\n\nef gh\nij kl\n\nmn op\nq\n';
  await check(text, [1, 0], 'V j d g v d', { text: 'ij kl\n\nmn op\nq\n', reg: 'ef gh\n' });
  await check(text, [3, 0], 'V j J g v d', { text: 'ab cd\n\n\nmn op\nq\n' });
});

test('gv after the undo of a Visual change selects the same text again', async () => {
  const text = 'a1\nb22\nc333\nd44\ne5\n';
  await check(text, [2, 1], 'V j d u g v d', { text: 'a1\nd44\ne5\n', reg: 'b22\nc333\n' });
  await check(text, [2, 0], 'V j J u g v d', { text: 'a1\nd44\ne5\n' });
  await check(text, [2, 0], 'v l d u g v d', { text: 'a1\n2\nc333\nd44\ne5\n', reg: 'b2' });
});

test('gv in Visual state swaps the selection with the one before it', async () => {
  const text = 'abcdef\nuvwxyz\n';
  await check(text, [1, 0], 'v l ESC j 0 v l l g v d', { text: 'cdef\nuvwxyz\n', reg: 'ab' });
  await check(text, [1, 0], 'v l ESC j 0 v l l g v g v d', { text: 'abcdef\nxyz\n', reg: 'uvw' });
});

test('gv selects a block to the ends of its lines again', async () => {
  await check('abcdefgh\nabcd\n', [1, 1], 'C-v j $ y v g v d', { text: 'a\na\n' });
  await check('abcdefgh\nabcd\n', [1, 1], 'C-v j $ ESC g v d', { text: 'a\na\n' });
  await check('abcdefgh\nabcd\n', [1, 1], 'C-v j l ESC g v d', { text: 'adefgh\nad\n' });
});

test('lines put over a block that ends at an empty, unterminated end', async () => {
  await check('register\nabc\nq', [1, 0], 'y y j l C-v $ j p', { text: 'register\na\nq\nregister' });
});

test('J and gJ on a block take its empty last line along', async () => {
  await check('a\nb\n\nc\n', [1, 0], 'C-v 2 j g J', { text: 'ab\nc\n' });
  await check('a\nb\n\nc\n', [1, 0], 'C-v 2 j J', { text: 'a b\nc\n' });
  await check('a\nb\n\nc\n', [1, 0], 'C-v j J', { text: 'a b\n\nc\n' });
});

test('SPC v up to the last line takes its line break along, as on any other line', async () => {
  await check('one\ntwo\n', [2, 0], 'SPC v SPC v d', { text: 'one\n' });
  await check('one\ntwo\n', [1, 0], 'SPC v SPC v d', { text: 'two\n' });
  await check('one\ntwo\n', [2, 0], 'SPC v SPC v ESC v $ d', { text: 'one\ntw\n' });
});

test('V p over every line puts no empty line above and keeps the final newline', async () => {
  await check('one\n', [1, 0], 'V p', { text: 'before\n', at: [1, 0], reg: 'one\n' });
  await check('one\ntwo\n', [2, 0], 'y y V k p', { text: 'two\n', at: [1, 0] });
  await check('one', [1, 0], 'V p', { text: 'before' });
});

test('a word or a string leaves a Visual block a block, and an empty pair leaves it alone', async () => {
  const visual = async (text: string, at: [number, number], keys: string, end: [number, number]) => {
    const b = await check(text, at, keys, { text, at: end });
    const got = [b.visual, b.mark];
    await ed.keys('ESC');
    return got;
  };
  assert.deepEqual(await visual('aa bb\ncc dd\n', [1, 1], 'C-v i w', [1, 1]), ['block', 0]);
  assert.deepEqual(await visual('aa bb\ncc dd\n', [1, 1], 'C-v j i w', [2, 2]), ['block', 1]);
  assert.deepEqual(await visual('aa bb\ncc dd\n', [1, 0], 'C-v j a w', [2, 2]), ['block', 0]);
  assert.deepEqual(await visual('"ab" c\n', [1, 2], 'C-v i "', [1, 2]), ['block', 1]);
  assert.deepEqual(await visual('()\n', [1, 0], 'C-v i (', [1, 0]), ['block', 0]);
  assert.deepEqual(await visual('()\n', [1, 0], 'V i (', [1, 0]), ['line', 0]);
});

test('undo of a change far from the cursor goes to the change', async () => {
  await check('a\nb\nc\nd\nx\n', [1, 0], 'g g : 5 d RET u', { text: 'a\nb\nc\nd\nx\n', at: [5, 0] });
  await check('a\nb\nc\nd\n', [1, 0], 'g g : 2 d RET u', { text: 'a\nb\nc\nd\n', at: [1, 0] });
});

test('ESC ends a counted o once when the buffer turned read-only meanwhile', async () => {
  const b = Ed.getBufferCreate(`vim-${++buffers}`);
  Ed.setWindowBuffer(b); Ed.insertText(b, '  one\n'); b.pt = 2;
  await ed.keys('2 o');
  b.readOnly = true;
  let keys = 0;
  const { beforeKey } = Ed.hooks;
  Ed.hooks.beforeKey = (k: string) => { if (++keys > 20) throw new Error('ESC is typed for ever'); return beforeKey(k); };
  try { await ed.keys('ESC'); } finally { Ed.hooks.beforeKey = beforeKey; b.readOnly = false; }
  assert.ok(keys <= 4, `${keys} keys`);
  assert.equal(E.ins, null);
  assert.equal(b.text, '  one\n  \n');
  await ed.keys('x');
  assert.equal(b.text, '  one\n \n', 'Normal state again');
});

test('DEL in Replace state takes a CR LF back as one', async () => {
  await check('ab\r\ncd', [1, 1], 'R RET DEL ESC', { text: 'ab\r\ncd', at: [1, 0] });
  await check('ab\r\ncd', [1, 1], 'R x RET y DEL DEL DEL ESC', { text: 'ab\r\ncd', at: [1, 0] });
});
