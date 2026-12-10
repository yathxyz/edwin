// Run with Node: test/lispy-bench.mts direct (or gen).
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen', 'usage: lispy-bench.mts direct|gen');
const { Ed, keys, eval: ev } = await startEdwin({ mode, workers: false });
const b = Ed.getBufferCreate('lispy-bench.scm');
Ed.setWindowBuffer(b);
ev('(scheme-mode) (set! corfu-auto #f)');
const filler = '(define (f x) (g x))\n'.repeat(1500);
const items = Array.from({ length: 24 }, (_, i) => `(g ${i})`);
const outside = items.join('\n'), inside = items.join('\n  ');
const cases = [
  ['wrap', 'M-(', '(f ‸(g x\n      y))', '(f (‸ (g x\n        y)))'],
  ['clone', '<cmd:lispy-clone>', '(f ‸(g x\n      y))', '(f ‸(g x\n      y)\n   (g x\n      y))'],
  ['raise twice', '2 M-r', '(f (g (h ab‸cd)))', '(f ab‸cd)'],
  ['raise-list', 'M-R', '(f (g (h ‸x)))', '(f (h ‸x))'],
  ['splice', 'M-s', '(f ‸(g x\n      y))', '(f ‸g x\n   y)'],
  ['convolute', 'M-v', '(a (b ‸(s) c) d)', '(b ‸(a (s) d) c)'],
  ['split', 'M-S', '(f (g x ‸y))', '(f (g x)\n   ‸(y))'],
  ['join', 'M-J', '(f (g x‸) (h y))', '(f (g x h y‸))'],
  ['slurp twice', '2 >', '(a b‸) (c d) (e f)', '(a b (c d) (e f)‸)'],
  ['barf twice', '2 <', '(a b (c d) (e f)‸)', '(a b‸) (c d) (e f)'],
  ['slurp 24 lines', '2 4 >', `(begin‸)\n${outside}`, `(begin\n  ${inside}‸)`],
  ['barf 24 lines', '2 4 <', `(begin\n  ${inside}‸)`, `(begin‸)\n${outside}`],
] as const;

for (const [name, binding, before, after] of cases) {
  const [left, right] = before.split('‸');
  const [resultBeforePoint, resultAfterPoint] = after.split('‸');
  const expected = resultBeforePoint + resultAfterPoint;
  const samples: number[] = [];
  for (let i = -5; i < 21; i++) {
    ev('(evil-normal-state)');
    b.text = filler + left + right + '\n' + filler;
    b.pt = filler.length + left.length;
    Ed.lexOf(b);
    // Set prefix keys outside the timed invocation; count the final command and its edits.
    const split = binding.lastIndexOf(' ');
    const prefix = split < 0 ? '' : binding.slice(0, split), key = binding.slice(split + 1);
    if (prefix) await keys(prefix);
    const start = performance.now();
    await keys(key);
    const elapsed = performance.now() - start;
    assert.equal(b.rope.slice(filler.length, b.rope.length - filler.length), expected + '\n', name);
    assert.equal(b.pt, filler.length + resultBeforePoint.length, name);
    if (i >= 0) samples.push(elapsed);
  }
  console.log(`${mode} ${name}: ${samples.sort((a, b) => a - b)[10].toFixed(3)} ms median`);
}
