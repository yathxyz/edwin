// Arguments: MODE; EDWIN_ROOT can point to the checkout to measure.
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
const baseline = process.env.BASELINE === '1';
type Case = [string, string, string, number, number, number?, string?];
const paths: Case[] = [
  ['C-a', 'emacs', 'C-a', 20, 0], ['C-e', 'emacs', 'C-e', 20, 100],
  ['C-n', 'emacs', 'C-n', 20, 121], ['C-p', 'emacs', 'C-p', 121, 20],
  ['j', 'normal', 'j', 20, 121], ['k', 'normal', 'k', 121, 20],
  ['gj', 'normal', 'g j', 20, 121], ['gk', 'normal', 'g k', 121, 20],
  ['C-v', 'emacs', 'C-v', 20, 1818], ['M-v', 'emacs', 'M-v', 3030, 1212],
  ['C-d', 'normal', 'C-d', 20, 1010],
  ['C-u', 'normal', 'C-u', 3050, 2020],
  ['C-f', 'normal', 'C-f', 20, 1818], ['C-b', 'normal', 'C-b', 3030, 1212],
  ['C-e (Evil)', 'normal', 'C-e', 20, 101], ['C-y (Evil)', 'normal', 'C-y', 20, 20],
  ['long C-a', 'emacs', 'C-a', 60020, baseline ? 0 : 60000, undefined, long],
  ['long C-e', 'emacs', 'C-e', 60020, baseline ? 100000 : 60120, undefined, long],
  ['long C-n', 'emacs', 'C-n', 20, baseline ? 100021 : 140, undefined, long],
  ['long C-p', 'emacs', 'C-p', 100021, baseline ? 20 : 99980, undefined, long],
  ['long j', 'normal', 'j', 60020, baseline ? 100100 : 60140, undefined, long],
  ['long k', 'normal', 'k', 60140, baseline ? 60140 : 60020, undefined, long],
  ['long gj', 'normal', 'g j', 60020, baseline ? 100100 : 60140, undefined, long],
  ['long gk', 'normal', 'g k', 60140, baseline ? 60140 : 60020, undefined, long],
  ['long C-v', 'emacs', 'C-v', 20, baseline ? 100101 : 2160, undefined, long],
  ['long M-v', 'emacs', 'M-v', 60020, baseline ? 0 : 57840, undefined, long],
  ['long C-d', 'normal', 'C-d', 20, baseline ? 100001 : 1200, undefined, long],
  ['long C-u', 'normal', 'C-u', 60020, baseline ? 0 : 58800, undefined, long],
  ['long C-f', 'normal', 'C-f', 20, baseline ? 100001 : 2160, undefined, long],
  ['long C-b', 'normal', 'C-b', 60020, baseline ? 0 : 57840, undefined, long],
  ['long C-e (Evil)', 'normal', 'C-e', 60020, 100001, undefined, long],
  ['long C-y (Evil)', 'normal', 'C-y', 60020, 60020, undefined, long],
];
let fixture = '';
for (const [label, state, sequence, point, expected, start = 0, content = text] of paths) {
  if (fixture !== content) {
    b.text = fixture = content;
    if (content === long) ev('(visual-line-mode 1)');
  }
  const [prefix, key] = sequence.includes(' ') ? sequence.split(' ') : ['', sequence];
  const samples = [];
  for (let i = -4; i < 21; i++) {
    ev(`(evil-${state}-state)`);
    E.lastCommand = null; b.pt = point; E.sel.start = start; Ed.render();
    if (prefix) await keys(prefix);
    const begin = performance.now();
    await keys(key);
    const elapsed = performance.now() - begin;
    assert.equal(b.pt, expected, `${label}: ${E.echo}`);
    assert.equal(b.text, content);
    if (i >= 0) samples.push(elapsed);
  }
  samples.sort((a, z) => a - z);
  console.log(`${mode} ${label}: ${samples[10].toFixed(3)} / ${samples[19].toFixed(3)} ms`);
}
