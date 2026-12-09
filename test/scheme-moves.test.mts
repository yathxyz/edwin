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
  assert.deepEqual(ev('(vector (point) (point-min) (point-max))'), [end, first, first + result.length]);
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
