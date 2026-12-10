import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, groups, command, openNote } = await excerptFixture();
ev(`(set-comment-syntax! 'c-mode #f "/*" "*/")`);
let id = 0;
function buffer(text: string, mode = 'c-mode') {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`safe-comment-${++id}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  ev(`(${mode}) (evil-emacs-state)`);
  return b;
}
const state = (b: ReturnType<typeof buffer>, owner = b) => [b.text, b.pt, b.mark, b.markActive, groups(owner)];

for (const original of ['/* old */\nnew', '/* a */ /* b */', 'new\nx = "*/";', '/*/']) {
  test(`M-; refuses ambiguous block delimiters in ${JSON.stringify(original)} before editing`, async () => {
    const b = buffer(original); ev('(set-mark (point-max))');
    const before = state(b);
    await ed.keys('M-;');
    assert.deepEqual(state(b), before);
    assert.match(E.echo, /block comment/i);
  });
}

test('M-; does not wrap the interior of a multiline block comment', async () => {
  const b = buffer('/*\nbody\n*/'), first = b.text.indexOf('body');
  b.pt = first; const before = state(b);
  await ed.keys('M-;');
  assert.deepEqual(state(b), before);
  assert.match(E.echo, /block comment/i);
});

test('narrowing cannot hide the surrounding Markdown block comment', async () => {
  const b = buffer('<!--\nwords\n-->', 'markdown-mode');
  ev('(narrow-to-region 6 11) (goto-char 8)'); const before = state(b);
  await ed.keys('M-;');
  assert.deepEqual(state(b), before);
  assert.match(E.echo, /block comment/i);
});

test('a complete occurrence can still be inside a source block whose delimiters are not in the hit', async () => {
  const source = buffer('/*\nwords\n*/');
  const list = Ed.makeExcerptList('inside block', [{ source, start: 3, end: 9 }]);
  Ed.setWindowBuffer(list); list.pt = 2; ev('(evil-emacs-state)');
  const before = state(list, source), text = source.text;
  await ed.keys('M-;');
  assert.equal(source.text, text);
  assert.deepEqual(state(list, source), before);
  assert.match(E.echo, /block comment/i);
});

test('a literal opener in a previous C string is not an enclosing block', async () => {
  const b = buffer('s = "/*";\ncode'); b.pt = b.text.indexOf('code');
  await ed.keys('M-;');
  assert.equal(b.text, 's = "/*";\n/* code */', E.echo);
});

test('a region of single block comments unwraps exactly one pair per row in one undo', async () => {
  const original = '  /* x */\r\n\t/**/\r\n /* */', b = buffer(original);
  ev('(set-mark (point-max))'); const history = groups(b);
  await ed.keys('M-;');
  assert.equal(b.text, '  x\r\n\t\r\n ', E.echo);
  assert.equal(groups(b), history + 1);
  await command('undo'); assert.equal(b.text, original);
});

test('mixed line comments still add an opener to every nonblank row', async () => {
  const original = '; old\n \nnew', b = buffer(original, 'scheme-mode');
  ev('(set-mark (point-max))'); await ed.keys('M-;');
  assert.equal(b.text, ';; ; old\n \n;; new', E.echo);
  await command('undo'); assert.equal(b.text, original);
});

for (const inline of [false, true]) test(`ambiguous block toggle leaves the ${inline ? 'inline' : 'focused'} fence, selection and source history intact`, async () => {
  const body = 'plain\n/* old */', note = 'prose\n> ```c\n> plain\n> /* old */\n> ```\n';
  const { source, view, main } = await openNote(note, note.indexOf('plain'));
  const b = inline ? source : view;
  if (inline) { Ed.selectWindow(main); ev('(evil-emacs-state)'); }
  b.pt = b.text.indexOf('plain'); ev(`(set-mark ${b.text.indexOf('*/') + 3})`);
  const before = state(b, source);
  await ed.keys('M-;');
  assert.deepEqual([source.text, view.text], [note, body]);
  assert.deepEqual(state(b, source), before);
  assert.match(E.echo, /block comment/i);
});

test('a refused block toggle leaves an editable hit and its source alone; undo still undoes the preceding edit', async () => {
  const body = 'plain\n/* old */\n', source = buffer('head\n' + body + 'end');
  const list = Ed.makeExcerptList('safe block hit', ['match:\n', { source, start: 5, end: 5 + body.length }]);
  Ed.setWindowBuffer(list); list.pt = list.text.indexOf('plain'); ev('(evil-emacs-state)');
  await ed.type('x');
  ev(`(set-mark ${list.text.indexOf('*/') + 3})`);
  const before = state(list, source), text = source.text;
  await ed.keys('M-;');
  assert.equal(source.text, text);
  assert.deepEqual(state(list, source), before);
  assert.match(E.echo, /block comment/i);
  await command('undo');
  assert.deepEqual([source.text, list.text], ['head\n' + body + 'end', 'match:\n' + body]);
});

test('comment-toggle-lines rejects a nonexistent start instead of commenting the last line', () => {
  const b = buffer('abc'); ev('(goto-char 2) (set-mark 3)'); const before = state(b);
  assert.throws(() => ev('(comment-toggle-lines 999 1)'), /range|position/i);
  assert.deepEqual(state(b), before);
});

test('comment-toggle-lines validates the original marker and narrowing before rounding to its row', () => {
  buffer('other'); const foreign = ev('(copy-marker 3)');
  const b = buffer('x\nfirst\nlast'); ev('(narrow-to-region 3 (point-max))'); const before = state(b);
  for (const start of [foreign, ev('(make-marker)'), 2, 3.5]) {
    assert.throws(() => L.call('comment-toggle-lines', [start, 1]));
    assert.deepEqual(state(b), before);
  }
  ev('(comment-toggle-lines (copy-marker 4) 1)');
  assert.equal(b.text, 'x\n/* first */\nlast');
});
