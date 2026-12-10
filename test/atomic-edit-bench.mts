import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: typeof import('./headless.mts') = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, keys, eval: ev } = await startEdwin({ mode, workers: false });
const b = Ed.getBufferCreate('atomic-edit-bench.txt');
Ed.setWindowBuffer(b);

async function measure(label: string, prepare: () => void | Promise<void>, run: () => void | Promise<void>, expected: string) {
  const times: number[] = [];
  for (let i = -4; i < 21; i++) {
    await prepare();
    const start = performance.now();
    await run();
    const elapsed = performance.now() - start;
    assert.equal(b.text, expected);
    if (i >= 0) times.push(elapsed);
  }
  times.sort((a, b) => a - b);
  console.log(`${mode} ${label}: median ${times[10].toFixed(3)} ms; p95 ${times[19].toFixed(3)} ms`);
}

const rows = 200;
const dirty = 'code  \t\n'.repeat(rows);
await measure('trim 200 lines', () => { b.text = dirty; },
  () => { ev('(delete-trailing-blanks (list (cons 1 200)))'); }, 'code\n'.repeat(rows));
await measure('change a 200-row block', async () => {
  b.text = 'abcde\n'.repeat(rows); b.pt = 1;
  ev('(evil-normal-state)'); await keys('C-v 1 9 9 j l');
}, () => keys('c'), 'ade\n'.repeat(rows));
