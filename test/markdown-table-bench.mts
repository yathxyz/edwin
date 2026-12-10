// Node 24: node --random-seed=1 --no-concurrent-recompilation test/markdown-table-bench.mts direct|gen [--distinct] [rows ...]
// Set EDWIN_ROOT to a baseline checkout to measure the same fixture there.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { startEdwin as StartEdwin } from './headless.mts';

const [mode, ...sizes] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'expected direct or gen');
const distinct = sizes[0] === '--distinct';
if (distinct) sizes.shift();
const counts = sizes.length ? sizes.map(Number) : [200, 2000];
assert.ok(counts.every(n => Number.isSafeInteger(n) && n >= 3), 'row counts must be integers ≥ 3');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: typeof StartEdwin } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, keys, eval: ev } = await startEdwin({ mode, workers: false });
ev('(markdown-mode) (evil-normal-state) (set! corfu-auto #f)');
const b = E.current;

for (const count of counts) {
  const body = Array.from({ length: count - 2 }, (_, i) =>
    distinct ? [`${['Open', 'Review', 'Closed'][i % 3]} ticket ${i + 1}`, String(129 + (i * 37) % 10987)] : ['long cell', 'x']);
  const width = Math.max(...body.map(([cell]) => cell.length));
  const sourceRows = body.map(([name, value]) => `| ${name} | ${value} |\n`);
  const sourceHead = '| a | b |\n| --- | :---: |\n';
  const expectedHead = `| ${'a'.padEnd(width)} |   b   |\n| ${'-'.repeat(width)} | :---: |\n`;
  const expectedRows = body.map(([name, value]) => `| ${name.padEnd(width)} | ${value.padStart(value.length + ((5 - value.length) >> 1)).padEnd(5)} |\n`);
  const source = sourceHead + sourceRows.join('');
  const expected = expectedHead + expectedRows.join('');
  const offset = Math.floor((count - 2) / 2);
  const sourcePoint = sourceHead.length + sourceRows.slice(0, offset).join('').length + 2;
  const expectedPoint = expectedHead.length + expectedRows[0].length * offset + 2;
  const times: number[] = [];
  let first = 0;
  for (let i = -20; i < 31; i++) {
    b.text = source;
    b.pt = sourcePoint;
    await Ed.whenIdle();
    const start = performance.now();
    await keys('TAB');
    const elapsed = performance.now() - start;
    if (i === -20) first = elapsed;
    if (i >= 0) times.push(elapsed);
    assert.equal(b.text, expected);
    assert.equal(b.pt, expectedPoint);
  }
  times.sort((a, b) => a - b);
  const at = (p: number) => times[Math.ceil(times.length * p) - 1].toFixed(3);
  console.log(`${mode} ${count} rows (${distinct ? 'distinct' : 'repeated'}): first=${first.toFixed(3)} p50=${at(0.5)} p95=${at(0.95)} max=${at(1)} ms`);
}
