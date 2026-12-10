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
const b = Ed.getBufferCreate('screen-motion-bench'); Ed.setWindowBuffer(b);
ev('(set! display-line-numbers #f) (set! truncate-lines #t)');
const text = Array.from({ length: 10_000 }, (_, i) => String(i).padStart(6, '0') + ' ' + 'a'.repeat(100)).join('\n');
b.text = text;
const paths = [
  ['s', 0, 's a', 'a', 7], ['S', 106, 'S a', 'a', 105],
  ['1000s, overlapping pair', 0, '1 0 0 0 s a', 'a', 10 * 108 + 16],
  ['screen f', 0, 'f', 'a', 7], ['screen F', 106, 'F', 'a', 105],
  ['screen t', 0, 't', 'a', 6], ['screen T', 106, 'T', 'a', 106],
  [';', 0, 's a a', ';', 8], [',', 105, 'S a a', ',', 105],
  ['H', 3 * 108, '', 'H', 0], ['M', 0, '', 'M', 9 * 108], ['L', 0, '', 'L', 19 * 108],
] as const;
for (const [label, point, prefix, key, expected] of paths) {
  const samples = [];
  for (let i = -4; i < 21; i++) {
    ev(`(evil-normal-state) (evil-snipe-override-mode ${label.startsWith('screen ') ? 1 : -1})`);
    b.pt = point; E.sel.start = 0; Ed.render();
    if (prefix) await keys(prefix);
    const start = performance.now();
    await keys(key);
    const ms = performance.now() - start;
    assert.equal(b.pt, expected, `${label}: ${E.echo}`);
    assert.equal(b.text, text);
    if (i >= 0) samples.push(ms);
  }
  samples.sort((a, z) => a - z);
  console.log(`${mode} ${label}: ${samples[10].toFixed(3)} / ${samples[19].toFixed(3)} ms`);
}
