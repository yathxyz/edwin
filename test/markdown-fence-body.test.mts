import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
const babel = (globalThis as typeof globalThis & { EdBabelCore: Edwin }).EdBabelCore;
const query = ed.Ed.hooks.fenceBody;
let n = 0;
function buffer(text: string) {
  const b = ed.Ed.getBufferCreate(`fence-body-${++n}.md`);
  ed.Ed.setWindowBuffer(b);
  b.text = text;
  ed.eval('(markdown-mode) (evil-emacs-state)');
  return b;
}
async function select(b: Edwin, at: number) {
  b.pt = at;
  await ed.keys('C-c C-v s');
  return b.markActive ? [b.pt, b.mark] : null;
}

const cases = [
  { name: 'long backticks and plain language with attributes', before: '😀 prose\n',
    open: '````Scheme {#sample noweb in=cfg}', body: '```\n~~~\n`````not-a-close\n😀', close: '````` \t', lang: 'scheme' },
  { name: 'long tildes and a braced language after other attributes',
    open: '~~~~ {#sample .python dir="a b"}', body: '~~~\n```\n😀', close: '~~~~~', lang: 'python' },
  { name: 'data fence, front matter and CRLF', before: '---\r\nenv: demo\r\n```python\r\nhidden\r\n```\r\n---\r\n',
    open: '  ```json name=cfg', body: '  {"emoji": "😀"}\r\n  \r\n', close: '  ```', lang: 'json', sep: '\r\n', prefix: '  ' },
  { name: 'adjacent delimiters at EOF', open: '```scheme', body: '', close: '```', lang: 'scheme', adjacent: true },
  { name: 'one empty body line preserves its CRLF', open: '~~~csv', body: '', close: '~~~', lang: 'csv', sep: '\r\n' },
  { name: 'fence on a nested list item line', before: '# Heading\n- outer\n', open: '  1. ~~~scheme',
    body: '     (+ 1 2)\n     ; comment', close: '     ~~~', lang: 'scheme', prefix: '     ', minIndent: 5, logical: '(+ 1 2)\n; comment' },
  { name: 'fence in a nested list continuation', before: '# Heading\n- outer\n  - inner\n', open: '    ```sh',
    body: '    echo hi\n\n    \tprintf bye', close: '      ```', lang: 'sh', prefix: '    ', minIndent: 4, logical: 'echo hi\n\n\tprintf bye' },
  { name: 'quote containing a list and a quoted list item', open: '> - >~~~scheme',
    body: '>   > (define x 1)\r\n>   >\r\n>   >\tx', close: '>   > ~~~', lang: 'scheme', sep: '\r\n',
    prefix: '>   > ', quotePadding: [0, 0], logical: '(define x 1)\n\n\tx' },
  { name: 'optional quote padding varies independently of required list indent', before: '> - item\n', open: ' >    >~~~scheme',
    body: '>   > first\n   >     >second', close: '>   > ~~~', lang: 'scheme', prefix: ' >    > ',
    quotePadding: [1, 1], logical: 'first\nsecond' },
  { name: 'a plain indent is optional and does not eat a tab', open: '  ```sh',
    body: ' echo hi\n \techo more\n\tprintf bye', close: '```', lang: 'sh', prefix: '  ', logical: 'echo hi\n\techo more\n\tprintf bye' },
];
for (const { name, before = '', open, body, close, lang, sep = '\n', adjacent, prefix = '', minIndent = 0, quotePadding, logical } of cases) test(name, async () => {
  const terminator = adjacent ? '' : sep;
  const text = before + open + sep + body + terminator + close;
  const start = before.length + open.length + sep.length, end = start + body.length;
  const openRun = /[`~]+/.exec(open)!, closeRun = /[`~]+/.exec(close)!;
  const openToken = before.length + openRun.index, closeToken = end + terminator.length + closeRun.index;
  const bounds = { open: before.length, close: end + terminator.length, start, end, lang, prefix, minIndent, quotePadding, terminator,
    openToken, openTokenEnd: openToken + openRun[0].length, closeToken, closeTokenEnd: closeToken + closeRun[0].length };
  const b = buffer(text), parsed = babel.parse(text);
  assert.deepEqual(parsed.blocks.map((block: Edwin) => block.fence), [bounds]);
  if (logical !== undefined) assert.equal(parsed.blocks[0].body, logical);
  assert.deepEqual(query(b, bounds.open), bounds);
  assert.equal(query(b, bounds.close), null, 'the closer does not select a body');
  if (!adjacent) assert.deepEqual(query(b, start), bounds);
  if (sep === '\r\n') assert.equal(query(b, end + 1), null, 'no gap inside the final CRLF');
  assert.deepEqual(await select(b, bounds.open + 1), [start, end]);
  if (!adjacent) assert.deepEqual(await select(b, start), [start, end]);
  assert.equal(text.slice(b.pt, b.mark), body);
  assert.equal(b.text, text);
});

test('no selection for results, prose, unlabeled, unclosed, or structurally disputed fences', async () => {
  for (const [text, needle] of [
    ['```result {of=x}\n42\n```', '42'],
    ['```\nliteral\n```', 'literal'],
    ['```scheme\nunclosed', 'unclosed'],
    ['    ```scheme\nindent\n    ```', 'indent'],
    ['~~~sh\nnon-ASCII closer whitespace\n~~~\u00a0\n~~~', 'non-ASCII'],
    ['---\nenv: demo\n...\n```scheme\nfront-matter disagreement\n```', 'front-matter'],
    ['```scheme\nopens a Babel line\r```\nnot in Babel\n```', 'not in Babel'],
    ['plain prose', 'prose'],
  ]) {
    const b = buffer(text), p = text.indexOf(needle);
    assert.equal(query(b, p), null, needle);
    assert.equal(await select(b, p), null, needle);
    assert.match(ed.E.echo, /No accessible closed code body/);
    assert.equal(b.pt, p);
  }
});

test('container loss ends the code range at the first noncontinuation, even if a matching closer follows', () => {
  for (const [before, open, first, lost, close] of [
    ['', '> ```scheme', '> (define x 1)', '# Prose, not code', '> ```'],
    ['- outer\n  - inner\n', '    ```scheme', '    (define x 1)', '  - sibling', '    ```'],
    ['', '> > ```scheme', '> > (define x 1)', '> Only one quote', '> > ```'],
  ]) {
    const text = before + [open, first, lost, close].join('\n'), b = buffer(text);
    const [block] = babel.parse(text).blocks;
    assert.equal(block.closed, false);
    assert.equal(block.body, '(define x 1)');
    assert.equal(query(b, text.indexOf('define')), null);
    assert.equal(query(b, text.indexOf(lost)), null);
    const at = text.indexOf(lost), lex = ed.Ed.hooks.lexSeg(b, at, at + lost.length, lost);
    assert.notEqual(lex.names[lex.cls[0]], 'markdown-code-block');
  }
});

test('continuation prefixes require their quote markers and preserve tabs in the code', () => {
  const strip = babel.fenceLinePrefix;
  assert.equal(strip('> > code', '>   > '), null, 'the nested quote requires its list indent');
  assert.equal(strip('>   prose', '>   > '), null, 'the inner quote cannot be lazy');
  assert.equal(strip('  >   >\tcode', '>   > '), 7);
  assert.equal(strip('>   >\tcode', ' >    > ', 0, [1, 1]), 5);
  assert.equal(strip('>  > code', ' >    > ', 0, [1, 1]), null, 'optional padding cannot replace list indentation');
  assert.equal(strip(' \tcode', '   '), 1);
  assert.equal(strip('> code', '>   ', 2), null);
  assert.equal(strip('>', '>   ', 2), 1);
});

test('a non-delimiter edit invalidates a warm quote range when it drops the container', () => {
  const text = '> ```scheme\n> 1\n> 2\n> ```\n# After', b = buffer(text), at = text.indexOf('1');
  const before = query(b, at), prefix = text.indexOf('> 2');
  assert.equal(before.prefix, '> ');
  ed.Ed.replaceText(b, prefix, prefix + 2, '');
  assert.equal(query(b, at), null);
  ed.Ed.replaceText(b, prefix, prefix, '> ');
  assert.deepEqual(query(b, at), before);
});

test('staged pairing validates shifted delimiters, earlier closers in both readers, and quote continuity', () => {
  const text = 'prose\n> ~~~scheme\r\n> x\r\n> ~~~\r\nunrelated', b = buffer(text);
  const f = query(b, text.indexOf('x'));
  const staged = (replacement: string) => {
    const r = b.rope.fork(), cut = f.end - f.start;
    const removed = r.splice(f.start, cut, replacement);
    const rows = ed.Ed.changedRows(r, ed.Ed.textChanges([[f.start, removed, replacement]]));
    return ed.Ed.hooks.fenceDraftBody(b, f, r, f.close + replacement.length - cut, rows);
  };
  const valid = '> x\r\n>(+ 1 2)';
  assert.deepEqual(staged(valid), babel.parse(text.slice(0, f.start) + valid + text.slice(f.end)).blocks[0].fence);
  assert.equal(staged('> x\r\noutside\r\n> y'), null, 'the quote cannot reappear after prose');
  assert.equal(staged('> x\r\n> ~~~\u00a0\r\n> y'), null, 'Markdown-only closer');
  assert.equal(staged('> x\r> ~~~\r\n> y'), null, 'Babel-only closer');
  assert.equal(staged('> x\r> y'), null, 'prefixed logical rows cannot disagree about a bare CR');
});

test('a configured fence pattern still tests the original quoted CRLF row', () => {
  const text = '> ~~~scheme\r\n> (+ 1 2)\r\n> ~~~\r\nprose', b = buffer(text), at = text.indexOf('(+');
  const set = (pattern: string) => ed.eval(`(setq-local notes-fence-regexp ${JSON.stringify(pattern)})`);
  set('^~~~[^\\r]*\\r$');
  assert.equal(query(b, at), null, 'the custom anchor must not shift past the quote');
  set('^> ~~~[^\\r]*\\r$');
  assert.deepEqual(query(b, at), babel.parse(text).blocks[0].fence);
});

test('narrowing cannot disguise a partial opener or closer as a complete fence', async () => {
  const text = 'prose\r\n  ```scheme\r\n😀\r\n  ``` \t\r\nmore';
  const b = buffer(text), open = text.indexOf('  ```'), at = text.indexOf('😀');
  const end = text.indexOf('\r\nmore'), close = text.lastIndexOf('  ```');
  const bounds = query(b, open);
  for (const [lo, hi] of [[open + 1, end], [open, close + 2], [open, end - 1]]) {
    ed.Ed.restrictBuffer(b, lo, hi);
    assert.equal(await select(b, at), null);
    assert.deepEqual(query(b, open), bounds, 'host structural lookup is unmasked');
  }
  ed.Ed.restrictBuffer(b, open, end);
  assert.deepEqual(await select(b, at), [at, at + '😀'.length]);
});

test('an earlier opener re-pairs later candidates identically in a warm index and a fresh reader', async () => {
  const original = '````scheme\n```\n~~~python\nprint(1)\n~~~\n````';
  const warm = buffer(original), at = original.indexOf('print');
  const bodyBefore = query(warm, at);
  assert.equal(bodyBefore.lang, 'scheme');
  const staged = warm.rope.fork();
  staged.splice(0, 1, '');
  const updated = original.slice(1), after = at - 1;
  const expected = babel.parse(updated).blocks.find((block: Edwin) => block.lang === 'python').fence;
  assert.deepEqual(query(warm, after, staged), expected, 'query the planned edit without changing the source');
  assert.deepEqual(query(warm, at), bodyBefore);
  ed.Ed.replaceText(warm, 0, 1, '');
  assert.deepEqual(query(warm, after), expected);
  assert.deepEqual(await select(warm, after), [expected.start, expected.end]);
  const fresh = buffer(updated);
  assert.deepEqual(query(fresh, after), expected);
  assert.deepEqual(await select(fresh, after), [expected.start, expected.end]);
});

test('grammar faces use logical code and map a clipped viewport back around quote prefixes', () => {
  const previous = ed.Ed.host.syntax, body = 'print(1)\r\nprint(2)';
  ed.Ed.host.syntax = {
    parse: (grammar: string, input: string) => grammar === 'python' && input === body ? 1 : null,
    query: () => ({ names: ['keyword'], captures: [0, 0, 5, 0, 0, 10, 15, 0] }), free: () => {},
  };
  try {
    const text = 'prose\r\n> ~~~ {#sample .python}\r\n> print(1)\r\n>print(2)\r\n> ~~~\r\nend';
    const b = buffer(text), from = text.indexOf('print(1)') + 2, to = text.lastIndexOf('~~~') + 1;
    const lex = ed.Ed.hooks.lexSeg(b, from, to, b.rope.slice(from, to));
    const face = (needle: string) => lex.names[lex.cls[text.indexOf(needle, from) - from]];
    assert.equal(face('int(1)'), 'markdown-code-block kw');
    assert.equal(face('print(2)'), 'markdown-code-block kw');
    assert.equal(face('>print(2)'), 'markdown-markup');
    assert.notEqual(face('\r\n> ~~~'), 'markdown-code-block kw');
    assert.equal(face('~~~'), 'markdown-fence');
  } finally { ed.Ed.host.syntax = previous; }
});

test('Scheme and Emacs Lisp fences color their own dialect without a grammar host', () => {
  const text = '> ```scheme\n> (define (hi)\n>   "doc" ; comment\n>   42)\n> ```\n\n~~~elisp\n(defun hey () ?q)\n~~~';
  const b = buffer(text), lex = ed.Ed.hooks.lexSeg(b, 0, text.length, text);
  for (const [needle, face] of [['define', 'kw'], ['"doc"', 'dc'], [';', 'cm'], ['42', 'nu'], ['defun', 'kw'], ['?q', 'nu']])
    assert.equal(lex.names[lex.cls[text.indexOf(needle)]], 'markdown-code-block ' + face, needle);
});

test('Markdown resolves a rust,no_run fence to the Rust grammar without changing its Babel identifier', () => {
  const previous = ed.Ed.host.syntax;
  const body = 'fn main() {}', label = 'rust,no_run', text = '```' + label + '\n' + body + '\n```';
  ed.Ed.host.syntax = {
    parse: (grammar: string, input: string) => grammar === 'rust' && input === body ? 1 : null,
    query: () => ({ names: ['keyword'], captures: [0, 0, 2, 0] }), free: () => {},
  };
  try {
    const b = buffer(text), bounds = query(b, text.indexOf('fn'));
    assert.deepEqual(bounds, babel.parse(text).blocks[0].fence);
    assert.equal(bounds.lang, label);
    const lex = ed.Ed.hooks.lexSeg(b, bounds.start, bounds.end, body);
    assert.equal(lex.names[lex.cls[0]], 'markdown-code-block kw');
  } finally { ed.Ed.host.syntax = previous; }
});
