import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

const [mode, group] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'usage: scheme-medium-bench.mts direct|gen group');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: (opts: { mode: typeof mode; workers: boolean }) => Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L, host, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
ev('(set! corfu-auto #f)');
const b = Ed.getBufferCreate('scheme-medium-bench.scm');
Ed.setWindowBuffer(b);

async function measure(name: string, run: (delta: (f: () => Promise<void>) => Promise<number>) => Promise<number[]>) {
  const samples: number[][] = [];
  const delta = async (f: () => Promise<void>) => { const t = performance.now(); await f(); return performance.now() - t; };
  for (let i = -5; i < 21; i++) {
    const times = await run(delta);
    if (i >= 0) samples.push(times);
  }
  console.log(`${mode} ${name}: ${samples[0].map((_, i) => samples.map(s => s[i]).sort((a, b) => a - b)[10].toFixed(3)).join(' / ')} ms median`);
}
const command = (name: string) => keys(`<cmd:${name}>`);

if (group === 'appearance') {
  b.text = '(one)\n(two)';
  let px = 14;
  const f = Ed.makeFrame(null, { buffer: b, backend: { gui: true, theme: 'light', size: () => ({ cols: 80, rows: 24 }), draw() {},
    fontScale: { get current() { return px; }, baseline: 14, set(n: number) { px = n; } } } });
  Ed.selectFrame(f);
  ev('(evil-emacs-state)');
  for (const [name, prompt] of [['load-theme', 'Load custom theme: '], ['modus-themes-select', 'Select Modus theme: ']]) {
    await measure(`${name} (open / RET)`, async delta => {
      ev('(disable-theme)');
      const open = await delta(() => command(name));
      assert.equal(E.mini?.prompt, prompt);
      await type('modus-vivendi');
      const accept = await delta(() => keys('RET'));
      assert.equal(host.page.getAttr('theme'), 'dark');
      return [open, accept];
    });
  }
  for (const [name, prepare, check] of [
    ['modus-themes-toggle', '(disable-theme)', () => assert.equal(host.page.getAttr('theme'), 'dark')],
    ['disable-theme', "(load-theme 'modus-vivendi-tinted)", () => assert.equal(host.page.getAttr('theme'), undefined)],
    ['centered-view-mode', '(centered-view-mode -1)', () => assert.equal(ev('(minor-mode-active-p \'centered-view-mode)'), true)],
    ['visual-line-mode', '(visual-line-mode -1)', () => assert.equal(ev('(minor-mode-active-p \'visual-line-mode)'), true)],
    ['toggle-ligatures', '(set-ligatures! #f)', () => assert.equal(host.page.getVar('ligatures'), 'normal')],
    ['text-scale-increase', '#f', () => assert.equal(px, 15)],
    ['text-scale-decrease', '#f', () => assert.equal(px, 13)],
  ] as const) await measure(name, async delta => {
    px = 14; ev(prepare);
    const t = await delta(() => command(name));
    check(); return [t];
  });
  await measure('text-scale-adjust (reset)', async delta => {
    px = 18;
    await keys('C-x');
    const t = await delta(() => keys('C-0'));
    assert.equal(px, 14); return [t];
  });
  Ed.deleteFrame(f);
}
