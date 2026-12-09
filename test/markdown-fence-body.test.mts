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
    open: '  ```json name=cfg', body: '  {"emoji": "😀"}\r\n  \r\n', close: '  ```', lang: 'json', sep: '\r\n' },
  { name: 'adjacent delimiters at EOF', open: '```scheme', body: '', close: '```', lang: 'scheme', adjacent: true },
  { name: 'one empty body line preserves its CRLF', open: '~~~csv', body: '', close: '~~~', lang: 'csv', sep: '\r\n' },
];
for (const { name, before = '', open, body, close, lang, sep = '\n', adjacent } of cases) test(name, async () => {
  const terminator = adjacent ? '' : sep;
  const text = before + open + sep + body + terminator + close;
  const start = before.length + open.length + sep.length, end = start + body.length;
  const openRun = /[`~]+/.exec(open)!, closeRun = /[`~]+/.exec(close)!;
  const openToken = before.length + openRun.index, closeToken = end + terminator.length + closeRun.index;
  const bounds = { open: before.length, close: end + terminator.length, start, end, lang, terminator,
    openToken, openTokenEnd: openToken + openRun[0].length, closeToken, closeTokenEnd: closeToken + closeRun[0].length };
  const b = buffer(text), parsed = babel.parse(text);
  assert.deepEqual(parsed.blocks.map((block: Edwin) => block.fence), [bounds]);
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

test('grammar faces use the agreed language and raw body without the final separator', () => {
  const syntax = ed.Ed.syntax, blockClasses = syntax.blockClasses;
  syntax.blockClasses = (b: Edwin, lang: string, start: number, end: number, from: number, to: number) => {
    if (lang !== 'python' || b.rope.slice(start, end) !== '  print(1)\r\n  print(2)') return null;
    return { names: ['', 'kw'], cls: new Uint8Array(Math.min(end, to) - Math.max(start, from)).fill(1) };
  };
  try {
    const text = 'prose\r\n  ~~~ {#sample .python}\r\n  print(1)\r\n  print(2)\r\n  ~~~\r\nend';
    const b = buffer(text), from = text.indexOf('print(1)'), to = text.lastIndexOf('~~~') + 1;
    const lex = ed.Ed.hooks.lexSeg(b, from, to, b.rope.slice(from, to));
    const face = (needle: string) => lex.names[lex.cls[text.indexOf(needle, from) - from]];
    assert.equal(face('print(1)'), 'markdown-code-block kw');
    assert.equal(face('print(2)'), 'markdown-code-block kw');
    assert.notEqual(face('\r\n  ~~~'), 'markdown-code-block kw');
    assert.equal(face('~~~'), 'markdown-fence');
  } finally {
    syntax.blockClasses = blockClasses;
  }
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
