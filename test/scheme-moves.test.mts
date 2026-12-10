import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.SCHEME_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
ev('(set! corfu-auto #f)');

function show(name: string, text: string) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b);
  b.text = text; b.pt = 0;
  Ed.clearUndo(b);
  ev('(evil-emacs-state)');
  return b;
}

for (const [command, result] of [
  ['upcase-region', "KEEP STRASSE ÉLAN O'NEILL!"],
  ['downcase-region', "keep straße élan o'neill!"],
  ['capitalize-region', "Keep Straße Élan O'Neill!"],
]) test(`${command} edits only the narrowed region, refuses read-only, and undoes in one step`, async () => {
  const source = "KEEP Straße éLAN O'NEILL!";
  const b = show(command, `head\n${source}\ntail`), first = 6, end = first + source.length;
  ev(`(narrow-to-region ${first} ${end}) (goto-char ${end}) (set-mark ${first}) (split-window-below)`);
  const other = Ed.windowList().find((w: { buffer: unknown }) => w !== E.sel);
  const sibling = end - 2; // The unchanged exclamation point, after the replacement.
  other.pt = sibling;
  ev('(set-buffer-read-only! #t)');
  await keys(`<cmd:${command}>`);
  assert.match(E.echo, /read.only/i);
  assert.equal(b.text, `head\n${source}\ntail`);
  assert.equal(other.pt, sibling);
  assert.equal(b.pt, end - 1);

  ev(`(set-buffer-read-only! #f) (set-mark ${first})`);
  await keys(`<cmd:${command}>`);
  assert.equal(b.text, `head\n${result}\ntail`);
  const mappedEnd = first + result.length;
  assert.deepEqual(ev('(vector (point) (point-min) (point-max))'), [mappedEnd, first, mappedEnd]);
  assert.equal(other.pt, sibling + result.length - source.length);
  await keys('<cmd:undo>');
  assert.equal(b.text, `head\n${source}\ntail`);
  assert.deepEqual(ev('(vector (point-min) (point-max))'), [first, end]);
  assert.equal(other.pt, sibling);
});

test('region case conversion preserves untouched anchors inside a wider marked range', async () => {
  const b = show('case anchors', 'AA b ZZ');
  ev('(goto-char 2) (split-window-below)');
  const other = Ed.windowList().find((w: { buffer: unknown }) => w !== E.sel);
  other.pt = 5;
  ev('(upcase-region (copy-marker (point-max)) (copy-marker (point-min)))');
  assert.equal(b.text, 'AA B ZZ');
  assert.equal(b.pt, 1);
  assert.equal(other.pt, 5);
});

test('fill-paragraph reflows a narrowed comment with one undo step and leaves the other view on its own line', async t => {
  const paragraph = '  // alpha beta gamma\n  // delta echo';
  const filled = '  // alpha beta\n  // gamma\n  // delta echo';
  const prefix = 'outside\n\n', suffix = '\n\nbelow\n\noutside again';
  const b = show('fill paragraph', prefix + paragraph + suffix);
  const otherLine = prefix.length + paragraph.length + 2;
  const width = ev('fill-column');
  t.after(() => ev(`(set! fill-column ${width})`));
  ev(`(set! fill-column 15) (narrow-to-region ${prefix.length + 1} ${otherLine + 6})
      (goto-char ${prefix.length + 11}) (split-window-below) (set-buffer-read-only! #t)`);
  const other = Ed.windowList().find((w: { buffer: unknown }) => w !== E.sel);
  other.pt = otherLine;
  await keys('<cmd:fill-paragraph>');
  assert.match(E.echo, /read.only/i);
  assert.equal(b.text, prefix + paragraph + suffix);
  assert.equal(other.pt, otherLine);

  ev('(set-buffer-read-only! #f)');
  await keys('<cmd:fill-paragraph>');
  assert.equal(b.text, prefix + filled + suffix);
  assert.equal(b.pt, prefix.length + 10);
  assert.equal(b.rope.slice(other.pt, other.pt + 5), 'below');
  assert.equal(ev('(point-min)'), prefix.length + 1);
  await keys('<cmd:undo>');
  assert.equal(b.text, prefix + paragraph + suffix);
  assert.equal(other.pt, otherLine);
});

test('fill-paragraph uses both edges of a narrowing as paragraph boundaries', async t => {
  const prefix = 'untouched ', suffix = ' untouched';
  const paragraph = 'one two three four';
  const b = show('fill boundary', prefix + paragraph + suffix);
  const width = ev('fill-column');
  t.after(() => ev(`(set! fill-column ${width})`));
  ev(`(set! fill-column 8) (narrow-to-region ${prefix.length + 1} ${prefix.length + paragraph.length + 1})`);
  await keys('<cmd:fill-paragraph>');
  assert.equal(b.text, prefix + 'one two\nthree\nfour' + suffix);
  assert.equal(ev('(buffer-string)'), 'one two\nthree\nfour');
});

test('J groups multiple line joins in one undo and leaves the sibling window on its line', async () => {
  const prefix = 'header\n', body = 'left\n  right\n   )\nlast', suffix = '\nhidden';
  const b = show('normal join', prefix + body + suffix);
  const first = prefix.length + 1, end = first + body.length;
  const last = first + body.indexOf('last') - 1;
  ev(`(evil-normal-state) (narrow-to-region ${first} ${end}) (goto-char ${first})
      (split-window-below) (set-buffer-read-only! #t)`);
  const other = Ed.windowList().find((w: { buffer: unknown }) => w !== E.sel);
  other.pt = last;
  await keys('3 J');
  assert.match(E.echo, /read.only/i);
  assert.equal(b.text, prefix + body + suffix);
  assert.equal(other.pt, last);

  ev('(set-buffer-read-only! #f)');
  await keys('3 J');
  assert.equal(b.text, prefix + 'left right)\nlast' + suffix);
  assert.equal(b.pt, prefix.length + 'left right'.length);
  assert.equal(b.rope.slice(other.pt, other.pt + 4), 'last');
  await keys('<cmd:undo>');
  assert.equal(b.text, prefix + body + suffix);
  assert.equal(other.pt, last);
  assert.deepEqual(ev('(vector (point-min) (point-max))'), [first, end]);
});

for (const trigger of ['gJ', ':join!']) test(`${trigger} keeps indentation and stops at the accessible text`, async () => {
  const prefix = 'header\n', body = 'left\n  right', suffix = '\n  hidden';
  const b = show(trigger, prefix + body + suffix);
  const first = prefix.length + 1, end = first + body.length + 1; // Include the newline but not the next line.
  ev(`(evil-normal-state) (narrow-to-region ${first} ${end})`);
  if (trigger === 'gJ') await keys('5 g J');
  else await type(':join!\n:join!\n');
  assert.equal(b.text, prefix + 'left  right' + suffix);
  assert.equal(ev('(buffer-string)'), 'left  right\n');
});

test('window cycling wraps signed counts and retains the points of narrowed read-only views', async () => {
  const b = show('window cycle', 'excluded in view');
  ev('(narrow-to-region 3 12) (goto-char 4) (split-window-right) (split-window-below) (set-buffer-read-only! #t)');
  const [first, second, third] = Ed.windowList();
  second.pt = 5; third.pt = 8;
  assert.equal(first.buffer, b);
  assert.equal(second.buffer, b);
  assert.equal(third.buffer, b);

  await keys('C-u C-x o');
  assert.equal(E.sel, second);
  assert.equal(ev('(point)'), 6);
  ev('(other-window -1)');
  assert.equal(E.sel, first);
  assert.equal(ev('(point)'), 4);
  ev('(evil-normal-state)');
  await keys('C-w W');
  assert.equal(E.sel, third);
  assert.equal(ev('(point)'), 9);
  ev('(evil-window-next 13)');
  assert.equal(E.sel, first);
  assert.deepEqual(ev('(vector (point) (point-min) (point-max) (buffer-read-only?))'), [4, 3, 12, true]);
  assert.equal(b.text, 'excluded in view');
});

test('C-w n creates a fresh buffer below the selected view and one winner undo restores the layout', async () => {
  const b = show('window new source', 'same buffer, independent points');
  ev('(narrow-to-region 6 20) (goto-char 8) (split-window-right) (set-buffer-read-only! #t) (evil-normal-state)');
  const existing = Ed.getBufferCreate('*new*');
  existing.text = 'not the new split';
  const [left, right] = Ed.windowList();
  right.pt = 11;
  await keys('C-w n');
  const [old, created, sibling] = Ed.windowList();
  assert.equal(old, left);
  assert.equal(sibling, right);
  assert.equal(E.sel, created);
  assert.equal(created.buffer.name, '*new*<2>');
  assert.equal(created.buffer.text, '');
  assert.equal(created.buffer.readOnly, false);
  assert.equal(existing.text, 'not the new split');

  await keys('<cmd:winner-undo>');
  assert.deepEqual(Ed.windowList().map((w: { buffer: unknown }) => w.buffer === b), [true, true]);
  assert.deepEqual(ev('(list->vector (map window-point (window-list)))'), [8, 12]);
  assert.deepEqual(ev('(vector (point-min) (point-max) (buffer-read-only?))'), [6, 20, true]);
});

for (const [command, arranged] of [
  [':2,6sort! iu', 'Z\ny\nx'],
  [':2,3m/target/', 'Z\ny\nx\n  target\nz\nY'],
  [':2,3t/target/', 'z\nY\nZ\ny\nx\n  target\nz\nY'],
]) test(`${command} edits and undoes only the accessible lines, keeping the sibling view on its own line`, async () => {
  const prefix = 'header\n', body = 'z\nY\nZ\ny\nx\n  target', sibling = '\n  untouched', suffix = '\nhidden';
  const b = show(command, prefix + body + sibling + suffix);
  const first = prefix.length + 1, end = first + body.length + sibling.length + 1; // trailing accessible newline
  const after = command.includes('sort') ? arranged + '\n  target' : arranged;
  ev(`(evil-normal-state) (narrow-to-region ${first} ${end}) (goto-char ${first})
      (split-window-below) (set-buffer-read-only! #t)`);
  const other = Ed.windowList().find((w: { buffer: unknown }) => w !== E.sel);
  const saved = prefix.length + body.length + 3;
  other.pt = saved;

  await type(command + '\n');
  assert.match(E.echo, /read.only/i);
  assert.equal(b.text, prefix + body + sibling + suffix);
  assert.equal(other.pt, saved);

  ev('(set-buffer-read-only! #f)');
  await type(command + '\n');
  assert.equal(b.text, prefix + after + sibling + suffix);
  assert.equal(b.rope.slice(other.pt, other.pt + 'untouched'.length), 'untouched');
  assert.equal(ev('(point-min)'), first);
  if (!command.includes('sort')) assert.equal(ev('(char=? (char-after) #\\Y)'), true);
  await keys('<cmd:undo>');
  assert.equal(b.text, prefix + body + sibling + suffix);
  assert.equal(other.pt, saved);
  assert.deepEqual(ev('(vector (point-min) (point-max))'), [first, end]);
});

test('numeric sort is stable for ties and preserves an absent final newline', async () => {
  const b = show('numeric line sort', 'b2\nx\n-3\nA2\nB2\n-8\nnone');
  ev('(evil-normal-state)');
  await type(':sort niu\n');
  assert.equal(b.text, 'x\nnone\n-8\n-3\nb2\nA2\nB2');
});

test('Ex move and copy preserve end-of-file line breaks and reject invalid targets', async () => {
  const b = show('Ex line moves', 'AA\nBB\n  CC');
  ev('(evil-normal-state)');
  await type(':3m0\n');
  assert.equal(b.text, '  CC\nAA\nBB');
  assert.equal(b.pt, 2);
  await type(':1t$\n');
  assert.equal(b.text, '  CC\nAA\nBB\n  CC');
  assert.equal(b.pt, b.text.length - 2);
  await type(':1,2m1\n');
  assert.match(E.echo, /E134/);
  await type(':1t99\n');
  assert.match(E.echo, /E16/);
  await type(':1m\n');
  assert.match(E.echo, /E14/);
  assert.equal(b.text, '  CC\nAA\nBB\n  CC');
});

test('Ex move and copy do not treat the virtual row after a final newline as a source line', async () => {
  const b = show('Ex virtual row', 'one\n');
  ev('(evil-normal-state)');
  for (const command of [':m0', ':t0', ':m$', ':t$']) {
    ev('(goto-char (point-max))');
    await type(command + '\n');
    assert.equal(b.text, 'one\n', command);
    assert.equal(b.pt, 0, command);
  }
});

test('Ex sort respects narrowing in the middle of the first and last lines', async () => {
  const b = show('partially visible sort', 'HIDDEN z\nb\na HIDDEN');
  ev('(evil-normal-state) (narrow-to-region 8 13) (goto-char 8)');
  await type(':sort\n');
  assert.equal(b.text, 'HIDDEN a\nb\nz HIDDEN');
  assert.equal(ev('(buffer-string)'), 'a\nb\nz');
});

test('calculator keeps its precedence, signed modulus, variadic calls and double arithmetic', () => {
  for (const [input, expected] of [
    [' -2**2 + 2^3^2 - 2^-2 ', 507.75],
    ['-10 % 3 + 10 % -3', 0],
    ['max(.5, sqrt(9,99), LOG(100,10), min(4,5,6))', 4],
    ['2. + 2e-2 + log2(1024) + log10(100)', 14.02],
    ['ln(e) + cos(pi) + round(2.5) + round(-1.5)', 2],
    ['9007199254740991+2-9007199254740991', 1],
    ['2^100000000', Infinity],
    ['1/round(-.5)', -Infinity],
  ] as const) assert.equal(ev(`(calc-eval ${JSON.stringify(input)})`), expected, input);
  for (const [input, message] of [
    ['', /nothing to evaluate/], ['2+', /expression ends early/], ['sqrt(4', /expected \)/],
    ['1 2', /unexpected 2/], ['1 @ 2', /cannot read/], ['missing', /unknown name/],
    ['constructor(1)', /unknown function/], ['0/0', /not a number/],
  ] as const) assert.throws(() => ev(`(calc-eval ${JSON.stringify(input)})`), message, input);
});

test('calculator recalls its own history and copies the result without editing a read-only narrowed view', async () => {
  const b = show('calculator source', 'head\nbody\ntail');
  ev(`(define-command (calculator-test-edit) (interactive "*") (insert "X") (insert "Y"))
      (narrow-to-region 6 10) (goto-char 8) (split-window-below)`);
  const origin = E.sel, other = Ed.windowList().find((w: { buffer: unknown }) => w !== origin);
  other.pt = 5;
  await keys('<cmd:calculator-test-edit>');
  ev('(set-buffer-read-only! #t)');
  const before = b.text, point = b.pt;
  await keys('<cmd:quick-calc>');
  assert.equal(E.mini?.prompt, 'Quick calc: ');
  await type('0.1+0.2\n');
  assert.equal(E.echo, '0.1+0.2 => 0.3');
  assert.equal(ev('(current-kill 0)'), '0.3');
  await keys('<cmd:calc> M-p');
  assert.equal(E.minibuf.text, '0.1+0.2');
  await keys('C-g');
  assert.equal(E.sel, origin);
  assert.equal(b.text, before);
  assert.equal(b.pt, point);
  assert.equal(other.pt, 5);
  assert.deepEqual(ev('(vector (point-min) (point-max) (buffer-read-only?))'), [6, 12, true]);
  ev('(set-buffer-read-only! #f)');
  await keys('<cmd:undo>');
  assert.equal(b.text, 'head\nbody\ntail');
  assert.equal(other.pt, 5);
});
