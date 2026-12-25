/* What completion reads before point: the same words and paths as ever up to a bound, nothing in longer text without a
   break, and nothing at all for keys that are typed again while more of them wait. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin, type Edwin } from './headless.mts';

const { Ed, E, keys, eval: ev } = await startEdwin({ workers: false });
const Complete = (globalThis as Edwin).Complete, MAX = 1024;
let n = 0;
function open(text: string, mode = 'fundamental-mode') {
  const b = Ed.getBufferCreate(`prefix-${++n}`);
  b.mode = mode; b.text = text; Ed.clearUndo(b); Ed.setWindowBuffer(b); E.current = b; b.pt = 0; ev('(evil-normal-state)');
  return b;
}
/* The prefix as it was found before there was a bound. */
function unbounded(b: Edwin) {
  const before: string = b.text.slice(b.restriction?.s ?? 0, b.pt), next: string = b.text.slice(b.pt);
  let path = /[^\s"'()\[\]{}<>`]*$/.exec(before)![0];
  path = path.slice(Math.max(path.lastIndexOf(':'), path.lastIndexOf('=')) + 1);
  if (/\/|^[~.]/.test(path) && !/^\.{1,2}$/.test(path)) return { start: b.pt - path.length, text: path, file: true };
  if (/[\ud800-\udbff]$/.test(before) && /^[\udc00-\udfff]/.test(next)) return null;
  const word = (Ed.isLisp(b) ? /[\p{L}\p{N}_\-!?*<>=+\/.:]*$/u : /[\p{L}\p{N}_]*$/u).exec(before)![0];
  return word ? { start: b.pt - word.length, text: word } : null;
}

test('up to the bound the prefix is what it was', () => {
  let a = 7; const int = (k: number) => { a = Math.imul(a ^ (a >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0; return ((a ^ (a >>> 12)) >>> 0) % k; };
  const parts = ['a', 'Z', '9', '_', 'é', '漢', '𝒳', '𐐀', '-', '!', ':', '=', '/', '.', '~', ' ', '\n', '(', '"', '😀', 'word', 'path/to', '~/x'];
  for (const mode of ['fundamental-mode', 'scheme-mode']) {
    for (let i = 0; i < 400; i++) {
      const b = open(Array.from({ length: 1 + int(30) }, () => parts[int(parts.length)]).join(''), mode);
      if (int(4) === 0) b.restriction = { s: int(3), e: b.text.length };
      for (let p = b.restriction?.s ?? 0; p <= b.text.length; p++) {
        b.pt = p; assert.deepEqual({ ...Complete.prefixAt(b) }, { ...unbounded(b) }, `${mode} ${JSON.stringify(b.text)} at ${p}`);
      }
    }
    for (const unit of ['a', '漢', '𝒳']) {
      const b = open('x ' + unit.repeat(MAX / unit.length) + unit, mode);
      b.pt = 2 + MAX; assert.equal(Complete.prefixAt(b).text, unit.repeat(MAX / unit.length));
      b.pt += unit.length; assert.equal(Complete.prefixAt(b), null, 'no cut prefix');
    }
    const b = open('x /' + 'a'.repeat(MAX), mode);
    b.pt = 3 + MAX - 1; assert.equal(Complete.prefixAt(b).file, true);
    b.pt++; assert.ok(!Complete.prefixAt(b)?.file);
  }
});

/* The letters that prefixAt and what it calls ask the text for while RUN goes on. */
async function read(b: Edwin, run: () => Promise<void>) {
  const { rope } = b, { at, slice } = rope; let count = 0;
  const asked = () => /complete\.ts/.test(new Error().stack!.split('\n')[3] ?? '');
  rope.at = function (this: unknown, ...a: unknown[]) { if (asked()) count++; return at.apply(this, a); };
  rope.slice = function (this: unknown, ...a: unknown[]) { const t = slice.apply(this, a); if (asked()) count += t.length; return t; };
  try { await run(); } finally { delete rope.at; delete rope.slice; }
  return count;
}
test('a key typed at the end of a very long word reads no more than the bound, one typed again nothing', async () => {
  const b = open('a'.repeat(20_000)); await keys('A');
  const typed = await read(b, () => keys('b'));
  assert.ok(typed > MAX && typed < 5 * MAX, `${typed}`);
  await keys('ESC');
  const c = open('');
  const short = await read(c, () => keys('2 0 0 i a b ESC'));
  assert.equal(c.text.length, 400);
  const again = await read(c, () => keys('.'));
  assert.equal(c.text.length, 800);
  assert.ok(short < 50 && again < 50, `${short} and ${again}, for 800 letters`);
});

test('a macro that takes a completion does so again, and one that ends in a word shows the popup', async () => {
  const b = open('wonderful\n\n\n\n\n'); b.pt = 10;
  await keys('q a i w o n RET ESC j 0 q'); assert.equal(b.text, 'wonderful\nwonderful\n\n\n\n');
  await keys('@ a'); assert.equal(b.text, 'wonderful\nwonderful\nwonderful\n\n\n');
  await keys('i w o n TAB ESC j 0 .'); assert.equal(b.text, 'wonderful\n'.repeat(5));
  const c = open('wonderful\n\n'); c.pt = 10;
  Ed.unreadKeys(['i', 'w', 'o', 'n']); await Ed.whenIdle();
  assert.deepEqual([E.corfu?.prefix, E.corfu?.cands[0].text], ['won', 'wonderful']); await keys('ESC');
});
