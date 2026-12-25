import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, ev, command, groups, openNote } = await excerptFixture();
const { keys, type } = ed;
let serial = 0;
function buffer(text: string, point = 0) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`fill-${++serial}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = point;
  ev('(text-mode) (evil-emacs-state) (setq-local fill-column 12)');
  return b;
}

test('fill-region keeps blank rows and prefix, leaves hidden text and moves a sibling anchor once', async () => {
  const region = '  // aa bb cc dd\r\n  \r\nxx yy zz ww zz', out = '  // aa bb\r\n  // cc dd\r\n  \r\nxx yy zz ww\r\nzz';
  const head = 'hidden\r\n', tail = '\r\nhidden';
  const b = buffer(head + region + tail, head.length), first = E.sel;
  ev('(split-window-right)');
  const sibling = Ed.windowList().find((w: Edwin) => w !== first);
  const anchor = (text: string) => text.indexOf('  \r\nxx') + 1;
  ev(`(narrow-to-region ${head.length + 1} ${head.length + region.length + 1}) (set-mark (point-max))`);
  sibling.pt = anchor(b.text);
  const before = groups(b);
  await command('fill-region');
  assert.equal(b.text, head + out + tail, E.echo);
  assert.equal(sibling.pt, anchor(b.text));
  assert.equal(groups(b), before + 1);
  await command('undo'); assert.equal(b.text, head + region + tail);
});

test('a protected late paragraph refuses earlier changes and preserves the region', async () => {
  const b = buffer('aa bb cc dd ee\n\nxx yy zz ww zz');
  ev("(set-mark (point-max)) (put-text-property 22 24 'read-only #t)");
  const before = [b.text, groups(b), b.pt, b.mark, b.markActive];
  await command('fill-region');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual([b.text, groups(b), b.pt, b.mark, b.markActive], before);
});

test('auto-fill refuses the space as well as a replacement in protected text', async () => {
  const b = buffer('alpha beta', 10);
  ev("(auto-fill-mode 1) (setq-local fill-column 10) (put-text-property 6 7 'read-only #t)");
  const before = groups(b);
  await type(' ');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual([b.text, b.pt, groups(b)], ['alpha beta', 10, before]);
});

test('auto-fill uses the line ending and is one undo step', async () => {
  const b = buffer('alpha beta\r\nnext', 10);
  ev('(auto-fill-mode 1) (setq-local fill-column "10")');
  const before = groups(b);
  await type(' ');
  assert.deepEqual([b.text, groups(b)], ['alpha\r\nbeta \r\nnext', before + 1]);
  await command('undo'); assert.equal(b.text, 'alpha beta\r\nnext');
});

test('auto-fill keeps all cursors and text when a later wrap is refused', async () => {
  const b = buffer('alpha beta\nalpha beta', 10);
  ev(`(auto-fill-mode 1) (setq-local fill-column 10) (add-cursor (point-max))
       (put-text-property 17 18 'read-only #t)`);
  const cursors = () => ed.L.arr(ev('(cursors)')).map((row: unknown) => ed.L.arr(row));
  const before = [b.text, groups(b), cursors()];
  await type(' ');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual([b.text, groups(b), cursors()], before);
});

test('gq formats a motion, dot repeats the format, and gw leaves point on the original line and column', async () => {
  const b = buffer('aa bb cc dd ee\nxx yy\n\naa bb cc dd ee\nxx yy\n', 3);
  ev('(evil-normal-state)');
  await keys('g q j');
  assert.equal(b.text, 'aa bb cc dd\nee xx yy\n\naa bb cc dd ee\nxx yy\n', E.echo);
  assert.equal(b.pt, 12);
  await keys('j j .');
  assert.equal(b.text, 'aa bb cc dd\nee xx yy\n\naa bb cc dd\nee xx yy\n', E.echo);
  b.text = 'aa bb cc dd ee\nxx yy'; b.pt = 3;
  await keys('g w G');
  assert.equal(b.text, 'aa bb cc dd\nee xx yy', E.echo);
  assert.equal(b.pt, 3);
});

for (const inline of [false, true]) {
  test(`fill-paragraph reflows only the logical quoted CRLF body (${inline ? 'inline' : 'focused'})`, async () => {
    const prefix = 'outside\r\n> ```scheme\r\n', suffix = '> ```\r\noutside\r\n';
    const text = prefix + '> aa bb cc dd ee\r\n> xx yy\r\n' + suffix;
    const { source, main } = await openNote(text, prefix.length + 2);
    if (inline) { Ed.selectWindow(main); source.pt = prefix.length + 2; }
    ev('(set! fill-column 12)');
    try {
      const before = groups(source);
      await command('fill-paragraph');
      assert.deepEqual([source.text, groups(source)], [prefix + '> aa bb cc dd\r\n> ee xx yy\r\n' + suffix, before + 1], E.echo);
      await command('undo'); assert.equal(source.text, text);
    } finally { ev('(set! fill-column 70)'); }
  });
}

test('fill-region refuses a cross-source list without applying either paragraph', async () => {
  const a = buffer('aa bb cc dd ee\n'), b = buffer('xx yy zz ww zz\n');
  const list = Ed.makeExcerptList('fill list', [a, b].map(source => ({ source, start: 0, end: source.rope.length })));
  Ed.setWindowBuffer(list); list.pt = 0;
  ev('(set-mark (point-max)) (setq-local fill-column 12)');
  const before = [a.text, b.text, list.text, groups(a), groups(b)];
  await command('fill-region');
  assert.match(E.echo, /source|excerpt|cross/i);
  assert.deepEqual([a.text, b.text, list.text, groups(a), groups(b)], before);
});

test('fill-region in one visible occurrence publishes one source undo group', async () => {
  const a = buffer('aa bb cc dd ee\nhidden\n');
  const list = Ed.makeExcerptList('one fill hit', [{ source: a, start: 0, end: 15 }]);
  Ed.setWindowBuffer(list); list.pt = 0;
  ev('(set-mark (point-max)) (set! fill-column 12)');
  const before = groups(a);
  try {
    await command('fill-region');
    assert.deepEqual([a.text, groups(a)], ['aa bb cc dd\nee\nhidden\n', before + 1], E.echo);
    await command('undo'); assert.equal(a.text, 'aa bb cc dd ee\nhidden\n');
  } finally { ev('(set! fill-column 70)'); }
});

test('gq leaves headings, rules and quoted tables of a Markdown buffer alone', async () => {
  const text = (end: string) => '# aa bb cc dd ee\n## ff gg\n## hh\naa bb cc dd' + end + '\n\naa bb cc dd ee\n===\naa bb\n***\ncc\n\n> ### aa bb cc dd\n> aa bb\n> cc\n\n> | a | b |\n> |---|---|\n> | c | dd ee ff |\n';
  const b = buffer(text(' ee')); b.name = 'fill.md';
  ev('(markdown-mode) (evil-normal-state) (setq-local fill-column 12)');
  await keys('g g g q G');
  assert.equal(b.text, text('\nee').replace('> aa bb\n> cc\n', '> aa bb cc\n'), E.echo);
  // An underlined title in a quote, and a line with a | of its own right before a table one quote deeper.
  const quoted = (end: string) => '> aa bb cc dd ee\n> ===\n\nleft | right cc' + end + '\n> | A | B |\n> |---|---|\n';
  b.text = quoted(' dd'); await keys('g g g q G');
  assert.equal(b.text, quoted('\ndd').replace('right cc', 'right\ncc').replace('cc\ndd', 'cc dd'), E.echo);
  b.text = '# aa bb cc'; b.pt = 10; ev('(evil-emacs-state) (auto-fill-mode 1)');
  await type(' dd ee'); assert.equal(b.text, '# aa bb cc dd ee');
});

test('gq leaves tables, fenced code and front matter of a Markdown buffer alone', async () => {
  const kept = {
    front: '---\ntitle: a b\ntags: c d\n---\n',
    code: '```js\nlet a = 1;\nlet b = 2; // a long comment\n\nf();\n```\n',
    table: 'a|b|c d e f g h i\n---|---|---\none|two|three and four\n',
    piped: '| a | b |\n| c | d |\n',
  };
  const prose = (s: string) => `${s} aa bb cc dd\n`, filled = (s: string) => `${s} aa bb cc\ndd\n`;
  // Prose touches the table and the code, and holds a | of its own.
  const text = (p: (s: string) => string) => kept.front + p('x') + kept.code + p('y') + '\n' + kept.table + '\n' + p('q|r') + '\n' + kept.piped;
  const b = buffer(text(prose)); b.name = 'fill.md';
  ev('(markdown-mode) (evil-normal-state) (setq-local fill-column 12)');
  await keys('g g g q G');
  assert.equal(b.text, text(filled), E.echo);
  for (const at of ['let a', '```js', 'title', 'one|two', '---|', '| c']) {
    b.pt = b.text.indexOf(at); await keys('g q a p'); assert.equal(b.text, text(filled), at);
    b.pt = b.text.indexOf(at); await command('fill-paragraph'); assert.equal(b.text, text(filled), at);
  }
  b.pt = b.text.indexOf('three and four') + 14; ev('(evil-emacs-state) (auto-fill-mode 1)');
  await type(' x'); assert.match(b.text, /one\|two\|three and four x\n/);
});
