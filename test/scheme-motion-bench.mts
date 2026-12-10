// Node 24, --random-seed=1 --no-concurrent-recompilation; EDWIN_ROOT can point to the baseline.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { startEdwin as Start } from './headless.mts';
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: typeof Start } = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, keys, eval: ev } = await startEdwin({ mode, workers: false });
const b = Ed.getBufferCreate('motion-bench'); Ed.setWindowBuffer(b);
const long = 'a'.repeat(100_001), targets = 'ab'.repeat(20_001);
const paths = [
  ['C-f', long, 0, 'evil-emacs-state', '', 'C-f', 1],
  ['C-b', long, 10, 'evil-emacs-state', '', 'C-b', 9],
  ['100,000 C-f', long, 0, 'evil-emacs-state', 'C-u 1 0 0 0 0 0', 'C-f', 100_000],
  ['1 C-f on a 100k mixed row', 'ae\u0301' + long, 1, 'evil-emacs-state', '', 'C-f', 3],
  ['1,024 C-f across CJK', '界'.repeat(2_049), 0, 'evil-emacs-state', 'C-u 1 0 2 4', 'C-f', 1024],
  ['C-a', long, 40_000, 'evil-emacs-state', '', 'C-a', 0],
  ['C-e', long, 5, 'evil-emacs-state', '', 'C-e', long.length],
  ['f', targets, 0, 'evil-normal-state', 'f', 'b', 1],
  ['F', targets, 4, 'evil-normal-state', 'F', 'b', 3],
  ['t', targets, 0, 'evil-normal-state', 't', 'b', 0],
  ['T', targets, 4, 'evil-normal-state', 'T', 'b', 4],
  ['1,024f', targets, 0, 'evil-normal-state', '1 0 2 4 f', 'b', 2047],
  ['10,000f', targets, 0, 'evil-normal-state', '1 0 0 0 0 f', 'b', 19999],
  ['10,000f with an interior line end', targets + '\nnext', 0, 'evil-normal-state', '1 0 0 0 0 f', 'b', 19999],
  [';', targets, 0, 'evil-normal-state', 't b', ';', 2],
  [',', targets, 4, 'evil-normal-state', 'f b', ',', 3],
] as const;
for (const [label, original, start, state, prefix, key, want] of paths) {
  const times = [];
  b.text = original;
  for (let i = -4; i < 21; i++) {
    let unchanged = original;
    if (label === '1 C-f on a 100k mixed row') {
      // Invalidate the grapheme cache before every sample without timing the edit.
      const tail = i % 2 ? 'b' : 'c';
      Ed.editText(b, original.length - 1, 1, tail);
      unchanged = original.slice(0, -1) + tail;
    }
    ev(`(${state})`); b.pt = start;
    if (prefix.endsWith('f') || prefix === 'F' || prefix === 't' || prefix === 'T') {
      const seq = Ed.kbd(prefix).split(' ');
      for (const k of seq) Ed.feedKey(k);
      // The char reader owns the next key; flush queued microtasks without awaiting its result.
      await new Promise<void>(resolve => setImmediate(resolve));
    } else if (prefix) await keys(prefix);
    const begin = performance.now();
    await keys(key);
    const ms = performance.now() - begin;
    assert.equal(b.pt, want, label);
    assert.equal(b.text, unchanged);
    if (i >= 0) times.push(ms);
  }
  times.sort((a, z) => a - z);
  console.log(`${mode} ${label}: ${times[10].toFixed(3)} / ${times[19].toFixed(3)} ms`);
}

b.text = 'abcd\npqrs';
for (const [key, point, mark] of [['o', 1, 8], ['O', 6, 3]] as const) {
  const times = [];
  for (let i = -4; i < 21; i++) {
    ev('(evil-normal-state)'); b.pt = 1;
    await keys('C-v'); b.pt = 8;
    const begin = performance.now();
    await keys(key);
    const ms = performance.now() - begin;
    assert.deepEqual([b.pt, b.mark], [point, mark], key);
    assert.equal(b.text, 'abcd\npqrs');
    if (i >= 0) times.push(ms);
  }
  times.sort((a, z) => a - z);
  console.log(`${mode} Visual ${key}: ${times[10].toFixed(3)} / ${times[19].toFixed(3)} ms`);
}
