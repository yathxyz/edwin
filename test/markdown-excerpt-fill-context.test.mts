import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command } = await excerptFixture();
let serial = 0;
function buffer(text: string, width: number, major = 'text-mode') {
  const b = Ed.getBufferCreate(`fill-context-${++serial}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  ev(`(${major}) (evil-emacs-state) (setq-local fill-column ${width})`);
  return b;
}

for (const [label, before, expected, width] of [
  ['comment and code', '// note\nreturn x;', '// note\nreturn x;', 70],
  ['list items with hanging margins', '- one two three\n- four five', '- one two\n  three\n- four five', 11],
  ['comment-only separator', ';; first\n;;\n;; second', ';; first\n;;\n;; second', 70],
  ['sentence spacing', 'Done.  Next.   Good!', 'Done.  Next.  Good!', 70],
  ['wide glyphs', '界界 a', '界界\na', 5],
  ['tabbed leader', '\taa bb', '\taa\n\tbb', 12],
] as const) test(`fill-paragraph preserves ${label}`, async () => {
  const b = buffer(before, width, label === 'comment and code' ? 'js-mode' : 'text-mode');
  await command('fill-paragraph'); assert.equal(b.text, expected, E.echo);
});

test('fill-region preserves the unterminated blank row after a CRLF', () => {
  const b = buffer('aa  bb\r\n  ', 70);
  ev('(fill-region (point-min) (point-max))');
  assert.equal(b.text, 'aa bb\r\n  ');
});

test('fill-paragraph repeats an explicit fill-prefix', async () => {
  const b = buffer('| aa bb cc\n| dd ee', 7);
  ev('(setq-local fill-prefix "| ")');
  await command('fill-paragraph'); assert.equal(b.text, '| aa bb\n| cc dd\n| ee', E.echo);
});

test('fill-region uses the hanging fill-prefix without changing prefix-only separators', () => {
  const b = buffer('aa bb cc\n| dd ee\n|   \n|\n| ff gg', 7);
  ev('(setq-local fill-prefix "| ") (fill-region (point-min) (point-max))');
  assert.equal(b.text, 'aa bb\n| cc dd\n| ee\n|   \n|\n| ff gg');
});

test('a configured list marker does not join consecutive items', () => {
  const b = buffer('- one two\n- three four', 70);
  ev('(setq-local fill-prefix "- ") (fill-region (point-min) (point-max))');
  assert.equal(b.text, '- one two\n- three four');
});

test('fill-region honors single sentence spacing without joining comment and code', () => {
  const b = buffer('Done.  Next.\n// a  b\nreturn x; // note\nnext();', 70, 'js-mode');
  ev('(setq-local sentence-end-double-space #f) (fill-region (point-min) (point-max))');
  assert.equal(b.text, 'Done. Next.\n// a b\nreturn x; // note\nnext();');
});

test('a region starting mid-line counts the displayed cells before it', () => {
  const b = buffer('界: aa bb cc', 7);
  ev('(fill-region 4 (point-max))');
  assert.equal(b.text, '界: aa\nbb cc');
});

for (const [name, before, expected, mode, width] of [
  ['comment leader', '// alpha beta', '// alpha\n// beta ', 'js-mode', 10],
  ['code', 'return alpha + beta;', 'return alpha + beta; ', 'js-mode', 10],
  ['comment-like string content', 'const s = `\n// alpha beta', 'const s = `\n// alpha beta ', 'js-mode', 10],
  ['display width', '界界 a', '界界\na ', 'text-mode', 6],
  ['exact display margin', 'a e\u0301', 'a e\u0301 ', 'text-mode', 4],
] as const) test(`typed fill respects ${name}`, async () => {
  const b = buffer(before, width, mode); b.pt = before.length;
  ev('(auto-fill-mode 1)'); await ed.type(' '); assert.equal(b.text, expected, E.echo);
});

for (const method of ['fill-region', 'fill-paragraph', 'gww']) test(`${method} follows the original grapheme through reflow`, async () => {
  for (const word of ['😀x', 'e\u0301x', '👩‍🔬x']) {
    const b = buffer('a  ' + word, 70); b.pt = 3;
    if (method === 'fill-region') ev('(fill-region (point-min) (point-max))');
    else if (method === 'fill-paragraph') await command(method);
    else { ev('(evil-normal-state)'); await ed.keys('g w w'); }
    assert.deepEqual([b.text, b.pt], ['a ' + word, 2], E.echo);
  }
});
