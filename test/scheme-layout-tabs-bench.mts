// Node 24: node --random-seed=1 --no-concurrent-recompilation test/scheme-layout-tabs-bench.mts direct  (or gen)
import assert from 'node:assert/strict';
import { startEdwin, type Edwin } from './headless.mts';
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const { Ed, E, L, host, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
ev(`(set! display-line-numbers #f) (set! truncate-lines #t) (set! layout-restore-last-session #t)
  (define bench-config #f)
  (define-command (bench-config-save) "Snapshot the active window configuration." (set! bench-config (%window-configuration-save)))
  (define-command (bench-config-restore) "Restore the measured window configuration." (%window-configuration-restore! bench-config))`);
const command = async (name: string) => { Ed.feedKey(`<cmd:${name}>`, true); await Ed.whenIdle(); };
const call = (name: string, ...args: unknown[]) => { L.resetOps(); return L.call(name, args); };
for (const n of [2, 20, 200]) {
  const buffers = Array.from({ length: n }, (_, i) => { const b = Ed.getBufferCreate(`bench-${i}`); b.text = 'abcde\n'.repeat(12); return b; });
  const f = Ed.makeFrame(null, { buffer: buffers[0], backend: { size: () => ({ cols: 120, rows: 40 }), draw() {} } });
  f.focused = true;
  try {
    let i = 0;
    function build(w: Edwin, count: number, horizontal: boolean) {
      if (count === 1) { Ed.setWindowBuffer(buffers[i], w); w.pt = i++ % 15; if (E.sel === w) w.buffer.pt = w.pt; return; }
      const half = count >> 1, other = Ed.splitWindow(w, horizontal ? 'right' : 'below');
      build(w, half, !horizontal); build(other, count - half, !horizontal);
    }
    build(f.sel, n, true); Ed.selectWindow(Ed.windowList()[n - 1]); Ed.render();
    let expectedPoint = (n - 1) % 15;
    const point = (p: number) => { E.current.pt = p; Ed.render(); }; // Settle scrolling before opening a picker.
    const markSave = () => {
      if (E.current.text[++expectedPoint] === '\n') ++expectedPoint; // Normal state cannot stay on a newline.
      point(expectedPoint);
    };
    const check = () => {
      const leaves = Ed.windowList(); assert.deepEqual(leaves.map((w: Edwin) => w.buffer.name), buffers.map(b => b.name));
      assert.equal(E.current, buffers[n - 1]); assert.equal(E.current.pt, expectedPoint);
      assert.deepEqual(f.lastModel.windows.map((w: Edwin) => w.id), leaves.map((w: Edwin) => w.id));
    };
    check(); await Ed.layouts.start(undefined, false); call('layout-save', 'bench');
    const timings = new Map<string, number[]>();
    for (let j = -4; j < 21; j++) {
      async function time(name: string, fn: () => unknown) {
        const start = performance.now(); await fn(); await Ed.whenIdle(); const dt = performance.now() - start;
        if (j >= 0) { if (!timings.has(name)) timings.set(name, []); timings.get(name)!.push(dt); }
      }
      await time('tab-new', () => command('tab-new')); assert.equal(f.tabs.length, 2); assert.equal(f.tabIndex, 1);
      call('tab-select', 1); await Ed.whenIdle();
      await time('tab-close', () => command('tab-close')); assert.equal(f.tabs.length, 1); assert.notEqual(E.current, buffers[n - 1]);
      await time('tab-undo', () => command('tab-undo')); assert.equal(f.tabs.length, 2); check();
      call('tab-close', 2); await Ed.whenIdle();
      markSave();
      await command('layout-save'); await type('bench');
      await time('layout-save', () => keys('RET')); assert.match(E.echo, /Saved layout/);
      point(0);
      await time('layout-select', () => command('layout-restore')); assert.match(E.mini.prompt, /Restore layout/); await type('bench');
      const old = f.tab; await time('layout-restore', () => keys('RET')); assert.notEqual(f.tab, old); check();
      markSave();
      await time('session-save', () => host.suspend()); const before = f.tab;
      point(0);
      await time('session-restore', async () => { assert.equal(await Ed.layouts.start(), true); }); assert.notEqual(f.tab, before); check();
      await time('configuration-save', () => command('bench-config-save')); point(0);
      await time('configuration-restore', () => command('bench-config-restore')); check();
    }
    for (const [command, xs] of timings) console.log(`${mode} ${n} ${command} ${xs.sort((a, b) => a - b)[19].toFixed(3)}`);
  } finally { f.destroy(); }
}
