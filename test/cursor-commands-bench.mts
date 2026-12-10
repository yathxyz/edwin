// Node 24: node --random-seed=1 --no-concurrent-recompilation test/cursor-commands-bench.mts direct|gen [placement|sets]
// Set EDWIN_ROOT to use a comparison tree.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Edwin } from './headless.mts';

const [mode, group = 'placement'] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'expected direct or gen');
assert.ok(group === 'placement' || group === 'sets', 'expected placement or sets');
const root = process.env.EDWIN_ROOT ?? resolve(import.meta.dirname, '..');
const { startEdwin }: typeof import('./headless.mts') = await import(pathToFileURL(resolve(root, 'test/headless.mts')).href);
const { Ed, E, L, eval: ev, keys } = await startEdwin({ mode, workers: false });
assert.equal(L.S.mode, mode);
const cursorApi = (globalThis as typeof globalThis & { EdCursors: Edwin }).EdCursors;
const b = Ed.getBufferCreate('cursor-commands-bench.txt');
Ed.setWindowBuffer(b);
ev('(evil-emacs-state)');
const command = (name: string) => keys(`<cmd:${name}>`);
const row = 'target   remaining text\n', stride = row.length;
const point = (line: number) => line * stride + 1;
function reset() {
  cursorApi.discard(E.sel);
  b.pt = 0;
  b.mark = null;
  b.markActive = false;
}
async function measure(name: string, setup: () => void | Promise<void>, run: () => void | Promise<void>, check: () => void,
                       samples = 21) {
  const times: number[] = [];
  for (let i = -4; i < samples; i++) {
    reset();
    await setup();
    const start = performance.now();
    await run();
    const elapsed = performance.now() - start;
    check();
    if (i >= 0) times.push(elapsed);
  }
  times.sort((a, b) => a - b);
  console.log(`${mode} ${name}: median ${times[times.length >> 1].toFixed(3)} ms; p95 ${times[Math.ceil(times.length * 0.95) - 1].toFixed(3)} ms`);
}

if (group === 'placement') {
  b.text = row.repeat(6000);
  for (const n of [32, 5000]) {
    const seedLastLine = 500 + n - 1;
    const seed = () => {
      ev(`(goto-char ${point(500)}) (set-mark ${point(seedLastLine) + 1}) (cursor-add-region-lines)`);
      assert.equal(cursorApi.count(E.sel), n);
    };
    for (const [direction, extraLine] of [['next', seedLastLine + 1], ['previous', 499]] as const) {
      await measure(`add-${direction}-line (${n} existing)`, seed, () => command(`cursor-add-${direction}-line`), () => {
        assert.equal(cursorApi.count(E.sel), n + 1);
        assert.ok(cursorApi.overlays(E.sel).some(({ pt }: { pt: number }) => pt === point(extraLine) - 1));
      });
    }
  }
} else {
  // Measure scanning and bulk publication separately. The per-cursor timing is only a lower bound:
  // positions are already known, and no Scheme search or match-session work is included.
  const rows = 1024;
  b.text = row.repeat(rows);
  const nearEnd = () => { b.pt = point(rows - 3) - 1; };
  const oneExtra = () => assert.equal(cursorApi.count(E.sel), 2);
  const fullSet = () => assert.equal(cursorApi.count(E.sel), rows);
  await measure('add-next-match near end', nearEnd, () => command('cursor-add-next-match'), oneExtra);
  await measure('skip-match near end', async () => { nearEnd(); await command('cursor-add-next-match'); },
    () => command('cursor-skip-match'), () => {
      oneExtra();
      assert.equal(cursorApi.overlays(E.sel)[0].mark, point(rows - 1) - 1);
    });
  await measure(`add-all-matches (${rows})`, () => {}, () => command('cursor-add-all-matches'), fullSet);
  await measure(`add-region-lines (${rows})`, () => ev('(set-mark (point-max))'), () => command('cursor-add-region-lines'), fullSet);
  const oneByOne = L.evalText(`(lambda () (do ((i 1 (+ i 1)) (p ${point(1)} (+ p ${stride}))) ((= i ${rows}))
                                              (add-cursor (+ p 6) p)))`);
  await measure(`${rows} known placements through individual add-cursor calls`, () => {}, () => {
    L.resetOps(); L.callProc(oneByOne, []);
  }, fullSet, 7);
  if (L.fnOrNull(L.intern('cursor-set'))) {
    const known = Array.from({ length: rows - 1 }, (_, i) => [point(i + 1) + 6, point(i + 1), true, false]);
    const bulk = L.evalText("(lambda (placements) (cursor-set 'set placements))");
    await measure(`${rows} carets in one set (primary plus ${rows - 1} supplied)`, () => {}, () => {
      L.resetOps(); L.callProc(bulk, [known]);
    }, fullSet);
    const addBulk = L.evalText("(lambda (placements) (cursor-set 'add placements))");
    const many = [...known, [point(rows - 1) + 10, false, false, false]];
    await measure(`${rows} placements in one add (in addition to primary)`, () => {}, () => {
      L.resetOps(); L.callProc(addBulk, [many]);
    }, () => assert.equal(cursorApi.count(E.sel), rows + 1));
  }
}
