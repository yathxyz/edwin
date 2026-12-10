// Node 24: node --random-seed=1 --no-concurrent-recompilation test/markdown-fence-language-bench.mts direct|gen
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, ...rest] = process.argv.slice(2);
assert.ok((mode === 'direct' || mode === 'gen') && !rest.length, 'expected direct or gen');
const root = process.env.EDWIN_ROOT ?? resolve(import.meta.dirname, '..');
const { startEdwin }: typeof import('./headless.mts') = await import(pathToFileURL(resolve(root, 'test/headless.mts')).href);
const { Ed, L, eval: ev, keys } = await startEdwin({ mode, workers: false });
assert.equal(L.S.mode, mode);

const rows: string[] = [], targets: number[] = [];
let offset = 0;
function row(text: string) { rows.push(text); offset += text.length + 1; }
for (let i = 0; i < 200; i++) {
  row(`## Section ${i + 1}`); row(''); row('  ```scheme'); row('  (begin');
  targets.push(offset);
  row('  (display 1))'); row('  ```'); row('');
  for (let j = 0; j < 18; j++) row(`Ordinary Markdown prose, paragraph ${j + 1} of section ${i + 1}.`);
}
assert.equal(rows.length, 5_000);
const b = Ed.getBufferCreate('fence-language-bench.md');
Ed.setWindowBuffer(b);
ev('(markdown-mode) (evil-insert-state)');
await Ed.whenIdle();
// Enter Insert on an empty buffer so the first measured key sees a cold fence index.
b.text = rows.join('\n');
console.log(`${mode} inline, ${rows.length} lines, ${targets.length} fences, 16 ms per key`);

async function measure(fence: number, key: string, operation: string) {
  const start = performance.now();
  await keys(key);
  const ms = performance.now() - start;
  const result = `fence ${fence + 1}: ${operation}: ${ms.toFixed(3)} ms`;
  console.log(result);
  // Include first-use commands and stop before sending another key on a breach.
  if (ms > 16) throw new Error(`16 ms budget exceeded: ${result}`);
}

// Touch different fences near the start, middle and end. The first TAB in each one must actually edit.
let shift = 0;
for (const fence of [0, 7, 23, 41, 58, 76, 97, 112, 134, 153, 177, 199]) {
  if (shift) {
    await keys('ESC');
    b.pt = 0; // Start outside any fence; the measured key must create its own language context.
    ev('(evil-insert-state)');
  }
  const at = targets[fence] + shift;
  b.pt = at + '  (display '.length;
  await measure(fence, 'x', 'self-insert');
  const inserted = '  (display x1))\n';
  assert.equal(b.rope.slice(at, at + inserted.length), inserted);
  await measure(fence, 'TAB', 'indent');
  const indented = '    (display x1))\n';
  assert.equal(b.rope.slice(at, at + indented.length), indented);
  shift += 3;
}
