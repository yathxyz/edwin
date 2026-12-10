// EDWIN_ROOT can point to an archived checkout for same-driver comparisons.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: typeof import('./headless.mts') = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L, keys, eval: ev } = await startEdwin({ mode, workers: false });
const count = 200, text = 'ab\n'.repeat(count), want = 'b\n'.repeat(count);
const placements = Array.from({ length: count - 1 }, (_, i) => [4 + 3 * i, 5 + 3 * i, true, false]);
const times: number[] = [];
for (let i = -4; i < 21; i++) {
  const source = Ed.getBufferCreate(`bench-source-${i}`); source.text = text;
  const view = Ed.makeExcerptList('Bench', [{ source, start: 0, end: text.length }]);
  Ed.setWindowBuffer(view);
  ev('(evil-emacs-state) (goto-char 1) (set-mark 2)');
  L.call('cursor-set', [L.intern('set'), placements]);
  const start = performance.now();
  await keys('C-w');
  const ms = performance.now() - start;
  assert.equal(source.text, want, E.echo);
  if (i >= 0) times.push(ms);
}
times.sort((a, b) => a - b);
console.log(`${mode} C-w, ${count} disjoint list regions: median ${times[10].toFixed(3)} ms; p95 ${times[19].toFixed(3)} ms`);
