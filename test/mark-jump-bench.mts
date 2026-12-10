import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin } = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, keys, eval: ev }: HeadlessEdwin = await startEdwin({ mode, workers: false });
const b = Ed.getBufferCreate('mark-jump-bench');
Ed.setWindowBuffer(b);
b.text = 'ordinary line of text\n'.repeat(10_000);
const width = 22, at = 5_000 * width;
const samples = new Map<string, number[]>();
let recording = false;
async function step(name: string, key: string, expected: number) {
  const start = performance.now();
  await keys(key);
  const elapsed = performance.now() - start;
  assert.equal(b.pt, expected, `${name}: ${Ed.E.echo}`);
  if (!samples.has(name)) samples.set(name, []);
  if (recording) samples.get(name)!.push(elapsed);
}
for (let i = -5; i < 21; i++) {
  recording = i >= 0;
  ev('(evil-emacs-state)'); b.pt = at;
  await step('C-@', 'C-@', at);
  assert.equal(b.mark, at);
  b.pt += width;
  await step('C-x (prefix)', 'C-x', at + width);
  await step('C-x C-x (second key)', 'C-x', at);
  assert.equal(b.mark, at + width);
  await step('C-u (prefix)', 'C-u', at);
  await step('C-u C-@ (second key)', 'C-@', at + width);
  ev('(evil-normal-state)'); b.pt = at;
  // Fill the persisted history through the editor, not by inserting untracked integers.
  for (let j = 0; j < 100; j++) ev(`(evil-set-jump ${1 + (100 + j) * width})`);
  await step('G (record origin)', 'G', b.rope.length - width);
  await step('C-o', 'C-o', at);
  await step('C-i', 'C-i', b.rope.length - width);
}
for (const [name, times] of samples) {
  times.sort((a, b) => a - b);
  console.log(`${mode} ${name}: ${times[10].toFixed(3)} / ${times[19].toFixed(3)} ms p50 / p95`);
}
