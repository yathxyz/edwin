import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, ev, command, groups, openNote } = await excerptFixture();
const { keys } = ed;
let serial = 0;
function buffer(text: string, mode = 'scheme-mode') {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`indent-${++serial}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  ev(`(${mode}) (evil-normal-state)`);
  return b;
}
const selectAll = () => ev('(goto-char (point-min)) (set-mark (point-max))');

for (const trigger of ['<cmd:indent-region>', '= G', '2 < <', 'V j <']) {
  test(`${trigger}: a protected row refuses the entire indentation and leaves selection alone`, async () => {
    const b = buffer('  (begin\n     x\n     y)\n', trigger.includes('<') && !trigger.startsWith('<cmd:') ? 'fundamental-mode' : 'scheme-mode');
    const at = b.text.indexOf('     x') + 1;
    ev(`(put-text-property ${at} ${at + 2} 'read-only #t)`);
    const visual = trigger.startsWith('V ');
    if (visual) await keys('V j');
    if (trigger.startsWith('<cmd:')) selectAll();
    if (trigger === '= G') await keys('g g');
    const saved = [b.text, groups(b), b.pt, b.mark, b.markActive];
    await keys(visual ? '<' : trigger);
    assert.match(E.echo, /read.only/i);
    assert.deepEqual([b.text, groups(b), b.pt, b.mark, b.markActive], saved);
    if (visual) {
      assert.equal(b.visual, 'line');
      await keys('ESC');
    }
  });
}

test('indent-region respects narrowing, preserves a sibling point and undoes in one step', async () => {
  const orig = '(begin\nx\n  (list\ny))\noutside\n', expected = '(begin\n  x\n  (list\n   y))\noutside\n';
  const b = buffer(orig), first = E.sel;
  ev('(split-window-right)');
  const sibling = Ed.windowList().find((w: Edwin) => w !== first);
  sibling.pt = orig.indexOf('outside');
  ev(`(narrow-to-region 8 ${sibling.pt + 1})`); selectAll();
  const prior = groups(b);
  await command('indent-region');
  assert.equal(b.text, expected, E.echo);
  assert.equal(sibling.pt, expected.indexOf('outside'));
  assert.equal(groups(b), prior + 1);
  await command('undo'); assert.equal(b.text, orig);
});

test('one counted line shift, one motion shift and Visual dot repeat', async () => {
  const b = buffer('a\nb\nc\nd\ne\nf\n', 'fundamental-mode');
  ev('(setq-local evil-shift-width 2)');
  await keys('2 > >'); assert.equal(b.text, '  a\n  b\nc\nd\ne\nf\n');
  await keys('> j'); assert.equal(b.text, '    a\n    b\nc\nd\ne\nf\n');
  await keys('j j V j >'); assert.equal(b.text, '    a\n    b\n  c\n  d\ne\nf\n');
  await keys('j j .'); assert.equal(b.text, '    a\n    b\n  c\n  d\n  e\n  f\n');
  await keys('2 < <'); assert.equal(b.text, '    a\n    b\n  c\n  d\ne\nf\n');
});

test('a pending shift motion cannot consume a key in a different window', async () => {
  const b = buffer('first\nsecond\n', 'fundamental-mode'), first = E.sel;
  const other = Ed.getBufferCreate('indent-motion-peer');
  other.text = 'yes'; other.pt = 0;
  ev('(split-window-right)');
  const sibling = Ed.windowList().find((w: Edwin) => w !== first);
  Ed.setWindowBuffer(other, sibling);
  const prior = groups(b);
  await keys('> f');
  Ed.selectWindow(sibling); ev('(evil-normal-state)');
  await keys('x');
  assert.equal(b.text, 'first\nsecond\n');
  assert.equal(groups(b), prior);
  assert.equal(other.text, 'es', E.echo);
});

test('indent-rigidly shifts by columns, with a partial tab and narrow inaccessible prefix', async () => {
  const b = buffer('hidden A\r\n\tB\r\n\r\nC', 'fundamental-mode');
  ev('(narrow-to-region 8 (point-max))');
  ev('(indent-rigidly (point-min) (point-max) -3)');
  assert.equal(b.text, 'hidden A\r\n     B\r\n\r\nC');
  ev('(indent-rigidly (point-min) (point-max) 2)');
  assert.equal(b.text, 'hidden A\r\n       B\r\n\r\n  C');
});

for (const inline of [false, true]) {
  test(`language indentation in a quoted CRLF fence (${inline ? 'inline' : 'focused'})`, async () => {
    const prefix = 'outside\r\n> ```scheme\r\n', body = '> (begin\r\n> x\r\n> y)\r\n', suffix = '> ```\r\noutside\r\n';
    const { source, main, view } = await openNote(prefix + body + suffix, prefix.length + 2);
    if (inline) { Ed.selectWindow(main); source.pt = prefix.length + 2; }
    else view.pt = 0;
    ev('(evil-normal-state)');
    const prior = groups(source);
    await keys('= j');
    assert.equal(source.text, prefix + '> (begin\r\n>   x\r\n> y)\r\n' + suffix, E.echo);
    assert.equal(groups(source), prior + 1);
    await command('undo'); assert.equal(source.text, prefix + body + suffix);
  });
}

test('one visible list occurrence shifts and undoes without editing the next source', async () => {
  const a = buffer('first\nsecond\nhidden\n', 'fundamental-mode'), b = buffer('other\n', 'fundamental-mode');
  const list = Ed.makeExcerptList('indent list', [{ source: a, start: 0, end: 13 }, '|',
    { source: b, start: 0, end: b.rope.length }]);
  Ed.setWindowBuffer(list); list.pt = 0;
  ev('(evil-normal-state)');
  const before = [groups(a), groups(b)];
  await keys('> j');
  assert.equal(a.text, '  first\n  second\nhidden\n', E.echo);
  assert.equal(b.text, 'other\n');
  assert.deepEqual([groups(a), groups(b)], [before[0] + 1, before[1]]);
  await command('undo'); assert.equal(a.text, 'first\nsecond\nhidden\n');
});

test('a list region crossing a seam refuses both sources', async () => {
  const a = buffer('first\n', 'fundamental-mode'), b = buffer('second\n', 'fundamental-mode');
  const list = Ed.makeExcerptList('indent list', [a, b].map(source => ({ source, start: 0, end: source.rope.length })));
  Ed.setWindowBuffer(list); selectAll();
  const before = [a.text, b.text, list.text, groups(a), groups(b)];
  await command('indent-region');
  assert.match(E.echo, /source|excerpt|cross/i);
  assert.deepEqual([a.text, b.text, list.text, groups(a), groups(b)], before);
});
