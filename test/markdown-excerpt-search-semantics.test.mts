import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, keys, type, eval: ev } = await startEdwin({ mode, workers: false });

function buffer(name: string, text: string, emacs = false) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b, E.sel);
  b.text = text;
  b.pt = 0;
  ev(emacs ? '(evil-emacs-state)' : '(evil-normal-state)');
  return b;
}

const ex = (command: string) => type(`:${command}\n`);
const query = async (from: string, to: string) => {
  await keys('<cmd:query-replace>');
  await type(`${from}\n${to}\n`);
};

test('Vim global substitute skips a trailing empty match after a consuming match', async () => {
  const b = buffer('empty after consume', 'abc');
  await ex('s/.*/X/g');
  assert.equal(b.text, 'X', E.echo);
  await keys('u');
  assert.equal(b.text, 'abc');
  await ex('s/$/X/g');
  assert.equal(b.text, 'abcX', E.echo);
  await ex('s/./Y/g');
  assert.equal(b.text, 'YYYY', E.echo);
});

test('a 4 MiB isearch miss yields an input turn before publishing its failure', async () => {
  const b = buffer('cooperative isearch', 'x'.repeat(4 * 1024 * 1024), true);
  await keys('C-s');
  const nearTurn = new Promise(resolve => setTimeout(() => resolve(E.isearch?.match), 0));
  await keys('x');
  assert.deepEqual(await nearTurn, [0, 1], 'a near hit is found without waiting for an input turn');
  await keys('DEL');
  const inputTurn = new Promise(resolve => setTimeout(() => resolve(E.isearch?.str), 0));
  await keys('z');
  assert.deepEqual([E.isearch?.str, E.isearch?.failing, b.pt], ['z', true, 0]);
  assert.equal(await inputTurn, '');
  await keys('RET');
});

test('large Vim count-only substitution streams without entering undo history', async () => {
  const text = 'x'.repeat(65537);
  const b = buffer('streaming Ex count', text);
  await keys('a ! ESC');
  const before = b.text;
  await ex('%s/x//gn');
  assert.match(E.echo, /65537 matches on 1 line/);
  assert.equal(b.text, before);
  await keys('u');
  assert.equal(b.text, text);
});

test('large replacement plans reject aggregate captures without editing or losing undo', async () => {
  const token = 'x'.repeat(512);
  const text = token.repeat(4094);
  const b = buffer('aggregate replacement captures', text);
  await keys('a ! ESC');
  const before = b.text;
  await ex(`%s/${token}/\\U&/g`);
  assert.match(E.echo, /plan is too large/i);
  assert.equal(b.text, before);
  await keys('u');
  assert.equal(b.text, text);
});

test('M-% confirms in the active region and replace-string honors that region too', async () => {
  const b = buffer('interactive replacement region', 'x x x', true);
  ev('(set-mark 2)');
  await keys('M-% x RET y RET');
  assert.match(E.prompt, /Replace/);
  assert.equal(b.text, 'x x x');
  await keys('!');
  assert.equal(b.text, 'y x x');
  b.pt = 2;
  ev('(set-mark 4)');
  await keys('<cmd:replace-string> x RET z RET');
  assert.equal(b.text, 'y z x');
});

test('Vim confirm has a and l and q stays at the declined candidate', async () => {
  const b = buffer('Vim confirm protocol', 'x x x');
  await ex('%s/x/YES/gc');
  assert.match(E.prompt, /Replace/);
  await keys('y n q');
  assert.equal(b.text, 'YES x x', E.echo);
  assert.equal(b.pt, 6);
  await keys('u');
  await ex('%s/x/y/gc');
  await keys('n l');
  assert.equal(b.text, 'x y x', E.echo);
  await keys('u');
  await ex('%s/x/y/gc');
  await keys('a');
  assert.equal(b.text, 'y y y', E.echo);
});

test('Emacs query-replace can revisit a decision and stays at q', async () => {
  const b = buffer('Emacs confirm protocol', 'x x x', true);
  await query('x', 'YES');
  for (const key of [',', 'C-r', 'E', 'u', 'U']) {
    await keys(key);
    assert.match(E.prompt, /not supported/i);
    assert.equal(b.text, 'x x x');
  }
  await keys('y n q');
  assert.equal(b.text, 'YES x x', E.echo);
  assert.equal(b.pt, 6);
  await keys('<cmd:undo>');
  await query('x', 'y');
  await keys('y ^ n .');
  assert.equal(b.text, 'x y x', E.echo);
});

test('query-replace respects case-fold-search and case-replace', async () => {
  const b = buffer('replacement case', 'foo Foo FOO', true);
  try {
    ev('(define case-fold-search #f) (define case-replace #t)');
    await query('foo', 'bar');
    await keys('!');
    assert.equal(b.text, 'bar Foo FOO', E.echo);
    b.text = 'foo Foo FOO'; b.pt = 0;
    ev('(set! case-fold-search #t)');
    await query('foo', 'bar');
    await keys('!');
    assert.equal(b.text, 'bar Bar BAR', E.echo);
    b.text = 'foo Foo FOO'; b.pt = 0;
    ev('(set! case-replace #f)');
    await query('foo', 'bar');
    await keys('!');
    assert.equal(b.text, 'bar bar bar', E.echo);
  } finally { ev('(set! case-fold-search #t) (set! case-replace #t)'); }
});

test('Ex validates substitution suffixes before committing or changing repeat state', async () => {
  const b = buffer('substitute flags', 'a a\nx x\nx x\n');
  await ex('s/a/b/g');
  await ex('2s/x/y/z');
  assert.match(E.echo, /trailing|flags/i);
  assert.equal(b.text, 'b b\nx x\nx x\n');
  b.pt = 0;
  await ex('2&&');
  assert.match(E.echo, /Pattern not found: a/);
  assert.equal(b.text, 'b b\nx x\nx x\n');
  await ex('2s/x/y/&');
  assert.equal(b.text, 'b b\ny y\nx x\n', E.echo);
  await ex('2s/y/z/g 0');
  assert.match(E.echo, /count|range/i);
  assert.equal(b.text, 'b b\ny y\nx x\n');
  await ex('2s/y\\|x/z/g 2');
  assert.equal(b.text, 'b b\nz z\nz z\n', E.echo);
});

test('Vim previous replacement is reusable as a template and :~ uses the last search', async () => {
  const b = buffer('previous replacement', 'x y z\nz z\nw\n');
  await ex('s/x/[&]/');
  await ex('s/y/~!\\~/g');
  assert.equal(b.text, '[x] [y]!~ z\nz z\nw\n', E.echo);
  await keys('/ z RET');
  await ex('2~&');
  assert.equal(b.text, '[x] [y]!~ z\n[z]!~ [z]!~\nw\n', E.echo);
  await ex('3s/w/~?/');
  assert.equal(b.text, '[x] [y]!~ z\n[z]!~ [z]!~\n[w]!~?\n', E.echo);
});

test('initial backward isearch only accepts hits ending at or before point', async () => {
  const b = buffer('backward isearch bound', 'xx xx', true);
  await keys('C-r x x');
  assert.equal(E.isearch.failing, true);
  assert.equal(b.pt, 0);
  await keys('C-g C-g');
  b.pt = 4;
  await keys('C-r x x');
  assert.deepEqual(E.isearch.match, [0, 2]);
  assert.equal(b.pt, 0);
  await keys('RET');
  b.text = 'a trailing'; b.pt = 1;
  await keys('C-r M-r a $');
  assert.equal(E.isearch.failing, true, 'the backward end bound is not a regexp line boundary');
  assert.equal(b.pt, 0, 'the previous successful prefix is still selected');
  await keys('RET');
});

test('isearch C-y and C-w append search text, not buffer edits', async () => {
  const b = buffer('isearch yanks', 'x beta x beta', true);
  ev('(set! kill-ring (list " beta"))');
  try {
    await keys('C-s x C-y');
    assert.deepEqual([E.isearch?.str, E.isearch?.match, b.text], ['x beta', [0, 6], 'x beta x beta']);
    await keys('DEL C-w');
    assert.deepEqual([E.isearch?.str, E.isearch?.match, b.text], ['x beta', [0, 6], 'x beta x beta']);
    await keys('RET');
  } finally { ev("(set! kill-ring '())"); }
});

test('isearch restores regexp and case options with DEL and navigates option-aware history', async () => {
  const b = buffer('isearch toggle history', 'ABC axc alpha', true);
  await keys('C-s a .');
  assert.equal(E.isearch.failing, true);
  await keys('M-r');
  assert.deepEqual(E.isearch.match, [0, 2]);
  await keys('M-c');
  assert.deepEqual(E.isearch.match, [4, 6]);
  await keys('DEL');
  assert.deepEqual(E.isearch.match, [0, 2]);
  await keys('DEL');
  assert.equal(E.isearch.failing, true);
  await keys('M-r RET');
  assert.equal(b.text, 'ABC axc alpha');
  b.pt = 0;
  await keys('C-s a l p h a RET');
  b.pt = 0;
  await keys('C-s M-p M-p');
  assert.deepEqual([E.isearch.str, E.isearch.match], ['a.', [0, 2]]);
  await keys('M-n');
  assert.deepEqual([E.isearch.str, E.isearch.match], ['alpha', [8, 13]]);
  await keys('C-g');
});

test('isearch paint honors literal case and never treats regexp syntax as a lazy literal', async () => {
  const b = buffer('isearch paint options', 'A. a. AX ax', true);
  const paint = (className: string) => {
    const html = Ed.renderBuffer(b, Ed.windowState(E.sel).opts).map((row: { html: string }) => row.html).join('');
    return Array.from(html.matchAll(new RegExp(`<span class="[^"]*\\b${className}\\b[^"]*"[^>]*>([^<]+)</span>`, 'g')),
      ([, text]) => text).join('');
  };
  await keys('C-s a .');
  assert.equal(paint('lz'), 'A.a.');
  await keys('M-c');
  assert.equal(paint('lz'), 'a.');
  await keys('M-r');
  assert.equal(paint('lz'), '');
  assert.equal(paint('im'), 'a.');
  await keys('C-g');
});

test('isearch quit restores the starting viewport as well as point', async () => {
  const b = buffer('isearch viewport', 'row\n'.repeat(60) + 'target\n', true);
  const w = E.sel, start = 25 * 4, point = 30 * 4;
  w.start = start; b.pt = point;
  await keys('C-s t a r g e t');
  assert.equal(b.pt, b.text.indexOf('target') + 6);
  w.start = Ed.vLineStart(b, Ed.scrollStart(w, b, Ed.vLineNo(b, b.pt), 15, true));
  assert.notEqual(w.start, start);
  await keys('C-g');
  assert.deepEqual([b.pt, w.start], [point, start]);
});

test('Vim word collection and boundaries agree on accented and astral keywords', async () => {
  const b = buffer('Unicode Vim word', 'é élan é\n𐐷𐐷 𐐷𐐷X 𐐷𐐷\n');
  await keys('*');
  assert.equal(b.pt, b.text.indexOf('é\n'), E.echo);
  b.pt = b.text.indexOf('𐐷');
  await keys('*');
  assert.equal(b.pt, b.text.indexOf('𐐷𐐷\n'), E.echo);
  await keys('#');
  assert.equal(b.pt, b.text.indexOf('𐐷'), E.echo);
});

test('Vim preview obeys wrap and never treats an unfinished scan as exhaustion', async () => {
  const b = buffer('Vim preview wrap', 'hit elsewhere\nbottom end');
  try {
    ev('(set! evil-search-wrap #f)');
    b.pt = b.text.indexOf('bottom');
    await keys('/ h i t');
    assert.equal(Ed.searchPreviewPaint.get(E.sel)?.current ?? null, null);
    await keys('RET');
    assert.match(E.echo, /Pattern not found/);
    ev('(set! evil-search-wrap #t)');
    await keys('/ h i t');
    assert.deepEqual(Ed.searchPreviewPaint.get(E.sel)?.current, [0, 3]);
    await keys('C-g');

    b.text = 'hit here\n' + 'x'.repeat(300 * 1024) + '\nnext hit';
    b.pt = 4;
    await keys('/ h i t');
    assert.equal(Ed.searchPreviewPaint.get(E.sel)?.current ?? null, null);
    await keys('RET');
    assert.equal(b.pt, b.text.lastIndexOf('hit'), E.echo);
  } finally { ev('(set! evil-search-wrap #t)'); }
});

test('Vim acceptance highlights its match beyond the background sample', async () => {
  const b = buffer('Vim accepted current match', 'hit '.repeat(300) + 'hit');
  b.pt = 299 * 4;
  await keys('/ h i t RET');
  const paint = Ed.searchPaint.get(E.sel);
  assert.equal(b.pt, 300 * 4);
  assert.ok(paint.spans.every(([start]: [number, number]) => start < b.pt));
  assert.deepEqual(paint.current, [b.pt, b.pt + 3]);
});
