import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

const [mode, ...only] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'usage: scheme-cheap-bench.mts direct|gen [window|ex|calc]');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: (opts: { mode: typeof mode; workers: boolean }) => Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
ev('(set! corfu-auto #f)');
const b = Ed.getBufferCreate('scheme-cheap-bench');
Ed.setWindowBuffer(b);

async function measure(group: string, name: string, run: () => Promise<number[]>) {
  if (only.length && !only.includes(group)) return;
  const samples: number[][] = [];
  for (let i = -5; i < 21; i++) {
    const times = await run();
    if (i >= 0) samples.push(times);
  }
  console.log(`${mode} ${name}: ${samples[0].map((_, i) => samples.map(s => s[i]).sort((a, b) => a - b)[10].toFixed(3)).join(' / ')} ms median`);
}

b.text = 'window baseline\nsecond line';
for (const [name, prefix, key] of [['other-window', 'C-x', 'o'], ['evil-window-prev', 'C-w', 'W'], ['evil-window-new', 'C-w', 'n']]) {
  await measure('window', name, async () => {
    Ed.deleteOtherWindows(E.sel);
    const origin = E.sel;
    Ed.setWindowBuffer(b);
    ev(prefix === 'C-x' ? '(evil-emacs-state)' : '(evil-normal-state)');
    const sibling = Ed.splitWindow(origin, 'right');
    await keys(prefix);
    const start = performance.now();
    await keys(key);
    const elapsed = performance.now() - start;
    if (key === 'n') {
      const created = E.current;
      assert.equal(created.name, '*new*');
      assert.equal(created.text, '');
      assert.equal(Ed.windowList().length, 3);
      Ed.deleteOtherWindows(origin);
      L.call('kill-buffer', [created]);
    } else assert.equal(E.sel, sibling);
    return [elapsed];
  });
}
Ed.deleteOtherWindows(E.sel);
Ed.setWindowBuffer(b);

const n = 10_000;
const listing = Array.from({ length: n }, (_, i) => `Entry ${String(i).padStart(5, '0')}`);
const shuffled = listing.slice();
let seed = 9843;
for (let i = n - 1; i > 0; i--) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const j = seed % (i + 1);
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
}
const text = (xs: string[]) => xs.join('\n') + '\n';
const forNumeric = shuffled.map(s => `item ${Number(s.slice(6)) - 5000}`);
const forFold = shuffled.map(s => Number(s.slice(6)) % 2 ? s : s.toUpperCase());
const block = listing.slice(4998, 5001);
const exCases = [
  [':sort', text(shuffled), text(listing)],
  [':sort! iu', text(forFold), text(listing.slice().reverse().map(s => Number(s.slice(6)) % 2 ? s : s.toUpperCase()))],
  [':sort n', text(forNumeric), text(listing.map((_, i) => `item ${i - 5000}`))],
  [':4999,5001m5010', text(listing), text([...listing.slice(0, 4998), ...listing.slice(5001, 5010), ...block, ...listing.slice(5010)])],
  [':4999,5001t5010', text(listing), text([...listing.slice(0, 5010), ...block, ...listing.slice(5010)])],
];
for (const [command, before, after] of exCases) await measure('ex', command, async () => {
  b.text = before; b.pt = 0;
  Ed.clearUndo(b);
  ev('(evil-normal-state)');
  await type(command);
  const start = performance.now();
  await keys('RET');
  const elapsed = performance.now() - start;
  assert.equal(b.text, after, command);
  return [elapsed];
});

for (const [expr, expected] of [['sqrt(9)+2^3^2+-10%3', '517'], [Array(32).fill('sqrt(9)').join('+'), '96']]) {
  await measure('calc', expr.length > 50 ? 'quick-calc (32 calls; open / RET)' : 'quick-calc (open / RET)', async () => {
    ev('(evil-emacs-state)');
    const start = performance.now();
    await keys('<cmd:quick-calc>');
    const open = performance.now() - start;
    assert.equal(E.mini?.prompt, 'Quick calc: ');
    await type(expr);
    const accept = performance.now();
    await keys('RET');
    const elapsed = performance.now() - accept;
    assert.equal(E.echo, `${expr} => ${expected}`);
    return [open, elapsed];
  });
}
