import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, type, eval: ev } = await startEdwin({ mode });
const { EdPool: pool } = globalThis as typeof globalThis & { EdPool: { ready: Promise<boolean> } };
assert.equal(await pool.ready, true);
const call = (name: string, ...args: unknown[]) => L.call(name, args);
function buffer(name: string, text: string, point = 0) {
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b, E.sel);
  b.text = text;
  b.pt = point;
  ev('(evil-normal-state)');
  return b;
}

test('Ex end anchors see a single gap before a CRLF separator', async () => {
  const source = 'a\r\nb\r\n';
  const b = buffer('CRLF anchors', source);
  await type(':%s/$/X/gn\n');
  assert.match(E.echo, /2 matches on 2 lines/);
  assert.equal(b.text, source);
  await type(':%s/$/X/g\n');
  assert.equal(b.text, 'aX\r\nbX\r\n', E.echo);
  assert.equal(b.pt, 4);
});

test('Ex zero-width regexp substitutions never insert inside CRLF', async () => {
  const b = buffer('empty CRLF matches', 'a\r\nb');
  await type(':%s/\\(\\)/X/g\n');
  assert.equal(b.text, 'XaX\r\nXbX', E.echo);
});

test('Ex backreferences cannot consume only the CR of a CRLF separator', async () => {
  const source = 'a\rb\n\r\n';
  const b = buffer('CRLF backreference', source);
  await type(':%s/\\(\\r\\).\\n\\1/X/gne\n');
  assert.match(E.echo, /0 matches on 0 lines/);
  await type(':%s/\\(\\r\\).\\n\\1/X/ge\n');
  assert.equal(b.text, source, E.echo);
});

test('Ex global tests the text before CRLF, not a trailing carriage return', async () => {
  const b = buffer('CRLF global', 'foo\r\nfood\r\nfoo\n');
  await type(':g/foo$/s/foo/seen/\n');
  assert.equal(b.text, 'seen\r\nfood\r\nseen\n', E.echo);
});

for (const [pattern, source, expected] of [
  ['[^a]', 'a\nb\n', 'a\n_\n'],
  ['\\D', '1\r\nx\r\n', '1\r\n_\r\n'],
  ['[[:space:]]', 'a \r\nb\t\n', 'a_\r\nb_\n'],
] as const) test(`Ex ordinary class ${pattern} cannot consume line separators`, async () => {
  const b = buffer('single-line classes', source);
  await type(`:%s/${pattern}/_/g\n`);
  assert.equal(b.text, expected, E.echo);
});

for (const [pattern, source, expected] of [
  ['a\\_.b', 'a\r\nb', 'X'],
  ['\\v\\_.', 'a\r\nb', 'XXX'],
  ['\\_[ab]', 'a\r\nb', 'XXX'],
  ['\\_[^ab]', 'a\r\nb\nc', 'aXbXX'],
  ['\\_D', '1\r\nx', '1XX'],
  ['\\_d', '1\r\nx', 'XXx'],
  ['\\_s', 'a \r\nb', 'aXXb'],
  ['\\n', 'a\r\nb', 'aXb'],
  ['\\_$', 'a\r\nb', 'aX\r\nbX'],
] as const) test(`Ex explicit multiline atom ${pattern} preserves the CRLF match span`, async () => {
  const b = buffer('multiline atoms', source);
  await type(`:%s/${pattern}/X/g\n`);
  assert.equal(b.text, expected, E.echo);
});

for (const pattern of ['^', '^\\ze.']) test(`Backward Ex address ${pattern} advances past an astral empty match`, async () => {
  const b = buffer('backward Ex address', '😀x\nx', 4);
  // Interrupt a deterministic regression rather than let a synchronous loop wedge the runner.
  const exec = RegExp.prototype.exec;
  RegExp.prototype.exec = function (text) {
    assert.ok(!this.unicode || this.lastIndex !== 1 || !text.startsWith('😀'), 'regexp resumed inside the surrogate pair');
    return exec.call(this, text);
  };
  try { await type(`:?${pattern}?s/x/y/\n`); }
  finally { RegExp.prototype.exec = exec; }
  assert.equal(b.text, '😀y\nx', E.echo);
});

test('Ex copy and move resolve regexp destination addresses as line numbers', async () => {
  const b = buffer('regexp destination', 'one\nanchor\ntail\n');
  await type(':1t/anchor/\n');
  assert.equal(b.text, 'one\nanchor\none\ntail\n', E.echo);
  await type(':1m/anchor/\n');
  assert.equal(b.text, 'anchor\none\none\ntail\n', E.echo);
});

test('Backward Vim regexp motion finds a nearer overlapping start without changing forward substitution', async () => {
  const b = buffer('overlapping Vim matches', 'aaaa', 3);
  await type('?a.a\n');
  assert.equal(b.pt, 1, E.echo);
  await type(':%s/a.a/X/g\n');
  assert.equal(b.text, 'Xa', E.echo);
});

test('Backward Vim worker regexp considers overlapping starts', async () => {
  const b = buffer('overlapping worker regexp', 'aaaaa', 4);
  await type('?a.a\\ze.\n');
  assert.equal(b.pt, 1, E.echo);
});

for (const [dir, gap] of [[1, 3], [-1, 1]]) test(`Empty literal source scan normalizes a split UTF-16 start (${dir})`, () => {
  const source = Ed.getBufferCreate('empty astral scan source');
  source.text = '😀';
  const pattern = call('search-compile', '', L.intern('literal'), L.intern('sensitive'));
  const iter = call('search-open', pattern, 1, 3, 2, dir, source);
  try { assert.deepEqual(call('search-next', iter, 2, 1000)[1], [[gap, gap, ['']]]); }
  finally { call('search-close!', iter); }
});

for (const [word, starts] of [['é', [0, 9]], ['𐐀', [11, 18]]] as const) test(`Vim keyword matching handles ${word} keyword edges`, () => {
  const b = buffer('Unicode keyword boundary', 'é xé é𐐀 é 𐐀 x𐐀 𐐀');
  const pattern = call('search-compile', `\\<${word}\\>`, L.intern('vim'), L.intern('sensitive'));
  const iter = call('search-open', pattern, 1, b.text.length + 1, 1, 1);
  try {
    assert.deepEqual(call('search-next', iter, 8, 1000)[1], starts.map(s => [s + 1, s + word.length + 1, [word]]));
  } finally { call('search-close!', iter); }
});
