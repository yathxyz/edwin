// Node 24: node --random-seed=1 --no-concurrent-recompilation test/tab-commands-bench.mts direct|gen
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const [mode] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'expected direct or gen');
const { Ed, E, L, eval: ev, keys, type } = await startEdwin({ mode, workers: false });
assert.equal(L.S.mode, mode);
const frame = E.implicit;
const first = frame.tab;
ev('(tab-new)');
const work = frame.tab;
Ed.splitWindow(E.sel, 'right');
ev('(tab-new) (tab-position 2)');
const last = frame.tabs[2];

async function measure(name: string, prepare: () => void | Promise<void>, key: string, check: () => void, reset: () => void) {
  const times: number[] = [];
  for (let i = -4; i < 21; i++) {
    await prepare();
    const start = performance.now();
    await keys(key);
    const elapsed = performance.now() - start;
    check();
    reset();
    if (i >= 0) times.push(elapsed);
  }
  times.sort((a, b) => a - b);
  console.log(`${mode} ${name}: median ${times[times.length >> 1].toFixed(3)} ms`);
}

const emacs = () => { ev('(evil-emacs-state)'); };
const prompt = (key: string, args: string) => async () => { emacs(); await keys(key); await type(args); };
const ex = (args: string) => async () => { ev('(evil-normal-state)'); await keys(':'); await type(args); };
const moved = () => {
  assert.equal(frame.tab, work);
  assert.deepEqual(frame.tabs, [work, first, last]);
};
const renamed = () => assert.equal(frame.tab.name, 'Renamed');
const resetMove = () => { ev('(tab-move 2)'); };
const resetRename = () => { ev('(tab-rename "")'); };
const reopen = () => { ev('(tab-undo) (tab-position 2)'); };

await measure('C-x t m (RET)', prompt('C-x t m', '1'), 'RET', moved, resetMove);
await measure('C-x t r (RET)', prompt('C-x t r', '  Renamed  '), 'RET', renamed, resetRename);
await measure('C-x t 0', emacs, 'C-x t 0', () => {
  assert.equal(frame.tab, last);
  assert.deepEqual(frame.tabs, [first, last]);
}, reopen);
await measure(':tabmove 0 (RET)', ex('tabmove 0'), 'RET', moved, resetMove);
await measure(':tabrename (RET)', ex('tabrename Renamed'), 'RET', renamed, resetRename);
await measure(':tabclose 1 (RET)', ex('tabclose 1'), 'RET', () => {
  assert.equal(frame.tab, work);
  assert.deepEqual(frame.tabs, [work, last]);
}, reopen);
