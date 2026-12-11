// Argument: MODE. EDWIN_ROOT can point to another checkout with the same motion semantics.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { startEdwin as Start } from './headless.mts';

const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: typeof Start } = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, keys, eval: ev } = await startEdwin({ mode, workers: false });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 22 }), draw() {} } });
const b = Ed.getBufferCreate('line-motion-bench'); Ed.setWindowBuffer(b);
ev('(set! display-line-numbers #f) (set! truncate-lines #t)');
const line = 'a'.repeat(100), text = Array(10_000).fill(line).join('\n');
const long = 'a'.repeat(100_000) + '\n' + line;
type Case = [string, string, string, number, number, number?, string?, number?];
const paths: Case[] = [
  ['C-a', 'emacs', 'C-a', 20, 0], ['C-e', 'emacs', 'C-e', 20, 100],
  ['C-n', 'emacs', 'C-n', 20, 121], ['C-p', 'emacs', 'C-p', 121, 20],
  ['j', 'normal', 'j', 20, 121], ['k', 'normal', 'k', 121, 20],
  ['gj', 'normal', 'g j', 20, 121], ['gk', 'normal', 'g k', 121, 20],
  ['C-v', 'emacs', 'C-v', 20, 1818, 0, text, 1818],
  ['M-v', 'emacs', 'M-v', 3050, 2121, 2020, text, 202],
  ['C-d', 'normal', 'C-d', 20, 1010, 0, text, 1010],
  ['C-u', 'normal', 'C-u', 3050, 2020, 2020, text, 1010],
  ['C-f', 'normal', 'C-f', 20, 1818, 0, text, 1818],
  ['C-b', 'normal', 'C-b', 3050, 2121, 2020, text, 202],
  ['C-e (Evil)', 'normal', 'C-e', 20, 101, 0, text, 101],
  ['C-y (Evil)', 'normal', 'C-y', 323, 323, 101, text, 0],
  ['long C-a', 'emacs', 'C-a', 60020, 60000, 60000, long],
  ['long C-e', 'emacs', 'C-e', 60020, 60119, 60000, long],
  ['long C-n', 'emacs', 'C-n', 20, 140, 0, long],
  ['long C-p', 'emacs', 'C-p', 100021, 99980, 99960, long],
  ['long j', 'normal', 'j', 60020, 60140, 60000, long],
  ['long k', 'normal', 'k', 60140, 60020, 60000, long],
  ['long gj', 'normal', 'g j', 60020, 60140, 60000, long],
  ['long gk', 'normal', 'g k', 60140, 60020, 60000, long],
  ['long C-v', 'emacs', 'C-v', 20, 2160, 0, long, 2160],
  ['long M-v', 'emacs', 'M-v', 60020, 60020, 60000, long, 57840],
  ['long C-d', 'normal', 'C-d', 20, 1200, 0, long, 1200],
  ['long C-u', 'normal', 'C-u', 60020, 58800, 60000, long, 58800],
  ['long C-f', 'normal', 'C-f', 20, 2160, 0, long, 2160],
  ['long C-b', 'normal', 'C-b', 60020, 60120, 60000, long, 57840],
  ['long C-e (Evil)', 'normal', 'C-e', 60020, 60120, 60000, long, 60120],
  ['long C-y (Evil)', 'normal', 'C-y', 60020, 60020, 60000, long, 59880],
];
let fixture = '';
function showAt(point: number, anchor: number) {
  const w = E.sel, bol = Ed.bol(b.rope, anchor);
  b.pt = point;
  w.start = bol;
  w._wrapStart = anchor === bol ? undefined : { line: bol, gap: anchor, version: b.ver };
  // Reset the column chain through a non-vertical command, not last-command.
  Ed.render();
}
for (const [label, state, sequence, point, expected, start = 0, content = text, expectedStart] of paths) {
  if (fixture !== content) {
    b.text = fixture = content;
    if (content === long) ev('(visual-line-mode 1)');
  }
  const [prefix, key] = sequence.includes(' ') ? sequence.split(' ') : ['', sequence];
  const samples = [];
  for (let i = -4; i < 21; i++) {
    ev(`(evil-${state}-state)`);
    await keys('<cmd:beginning-of-line>');
    showAt(point, start);
    if (prefix) await keys(prefix);
    const begin = performance.now();
    await keys(key);
    const elapsed = performance.now() - begin;
    assert.equal(b.pt, expected, `${label}: ${E.echo}`);
    if (expectedStart !== undefined) assert.equal(E.sel._wrapStart?.gap ?? E.sel.start, expectedStart, `${label} viewport: ${E.echo}`);
    assert.equal(b.text, content);
    if (i >= 0) samples.push(elapsed);
  }
  samples.sort((a, z) => a - z);
  console.log(`${mode} ${label}: ${samples[10].toFixed(3)} / ${samples[19].toFixed(3)} ms`);
}

for (const [label, content, step] of [['10,000 lines', text, 101], ['long wrap', long, 120]] as const) {
  b.text = content;
  ev(`(evil-normal-state) (visual-line-mode ${content === long ? 1 : -1})`);
  showAt(20, 0);
  const samples = [];
  for (let i = 0; i < 128; i++) {
    const begin = performance.now();
    await keys('j');
    samples.push(performance.now() - begin);
  }
  assert.equal(b.pt, 20 + 128 * step, `${label} traversal: ${E.echo}`);
  assert.equal(b.text, content);
  samples.sort((a, z) => a - z);
  console.log(`${mode} ${label} consecutive j: ${samples[63].toFixed(3)} / ${samples[121].toFixed(3)} ms`);
}
