import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: typeof import('./headless.mts') = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, keys, eval: ev } = await startEdwin({ mode, workers: false });
const b = Ed.getBufferCreate('rectangle-bench.txt');
Ed.setWindowBuffer(b);

for (const n of [12, 200]) {
  const select = `C-v ${String(n - 1).split('').join(' ')} j l`;
  const original = 'abcde data\n'.repeat(n), changed = 'aZde data\n'.repeat(n), added = 'abcZde data\n'.repeat(n);
  const put = JSON.stringify(Array.from({ length: n }, () => 'Z').join('\n'));
  ev(`(evil-set-register #\\a ${put} 'block)`);
  for (const [command, expected, visual] of [['c Z ESC', changed, true], ['A Z ESC', added, true],
    ['" a p', 'abZcde data\n'.repeat(n), false]] as const) {
    const times: number[] = [];
    for (let i = -12; i < 21; i++) {
      b.text = original; b.pt = 1;
      ev('(evil-normal-state)');
      if (visual) await keys(select);
      const start = performance.now();
      await keys(command);
      const elapsed = performance.now() - start;
      assert.equal(b.text, expected);
      if (i >= 0) times.push(elapsed);
    }
    times.sort((a, b) => a - b);
    console.log(`${mode} ${n} rows ${command}: median ${times[10].toFixed(3)} ms; p95 ${times[19].toFixed(3)} ms`);
  }
}
