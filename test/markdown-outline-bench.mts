// Node 24: [EDWIN_ROOT=/path/to/other/tree] node test/markdown-outline-bench.mts direct|gen [--small]
// Run this same harness against the editor before and after the migration, not two copies of the commands.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [mode, size] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'expected direct or gen');
assert.ok(!size || size === '--small');
const root = process.env.EDWIN_ROOT || resolve(import.meta.dirname, '..');
const { startEdwin }: typeof import('./headless.mts') = await import(pathToFileURL(resolve(root, 'test/headless.mts')).href);
const h = await startEdwin({ mode, workers: false });
assert.equal(h.L.S.mode, mode);
const sections = size ? 10 : 1000, rows: string[] = [], at: number[] = [];
let offset = 0;
for (let i = 0; i < sections; i++) {
  at.push(offset);
  const block = [`${i % 2 ? '### Notes' : '## Project'} ${i}`, `Review the draft for project ${i}.`,
    'The notes link to the current plan.', '', '- [ ] Check the original file.', '- [x] Record the decision.',
    '  See the working example for details.', '', `Revision ${i + 1}.`, 'Next review: Friday.'];
  rows.push(...block); offset += block.reduce((n, s) => n + s.length + 1, 0);
}
const text = rows.join('\n'), k = Math.floor(sections / 4) * 2;
const promoted = text.slice(0, at[k]) + text.slice(at[k] + 1, at[k + 1]) + text.slice(at[k + 1] + 1);
const folds = at.map((s, i) => ({ s: s + rows[10 * i].length, e: i + 1 < sections ? at[i + 1] - 1 : text.length }));
const steps = Math.min(64, sections - k - 1);
for (const [command, count, check] of [
  ['markdown-next-visible-heading', steps, () => { assert.equal(h.point(), at[k + steps]); assert.ok(h.text() === text); }],
  ['markdown-promote-subtree', 1, () => { assert.ok(h.text() === promoted); assert.equal(h.point(), at[k]); }],
  ['markdown-content', 1, () => { assert.deepEqual(h.Ed.getBufferFolds(h.E.current), folds); assert.equal(h.point(), at[k]); }],
] as const) {
  const samples: number[] = [];
  for (let rep = -3; rep < 9; rep++) {
    const b = h.Ed.getBufferCreate('outline-timing.md'); h.Ed.setWindowBuffer(b); b.text = text;
    h.eval('(markdown-mode) (evil-emacs-state)'); b.pt = at[k];
    assert.equal(h.eval('(markdown-at-heading-p)'), true); // warm the lexer, keep command-specific work timed
    const key = `<cmd:${command}>`, t = performance.now();
    for (let n = 0; n < count; n++) { h.Ed.feedKey(key); await h.Ed.whenIdle(); }
    const us = (performance.now() - t) * 1000 / count;
    check(); h.eval('(kill-buffer "outline-timing.md")');
    if (rep >= 0) samples.push(us);
  }
  console.log(`${mode} ${rows.length} lines ${command}: ${samples.sort((a, b) => a - b)[4].toFixed(2)} us/command`);
}
