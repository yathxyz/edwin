// Node 24: node --random-seed=1 --no-concurrent-recompilation test/search-bench.mts direct|gen [isearch|replace|evil|reports|ex|ex-2k|ex-worker-2k]
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const [mode, group = 'isearch'] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: typeof import('./headless.mts') = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, keys, eval: ev } = await startEdwin({ mode, workers: group === 'ex-worker-2k' });
const b = E.current;

async function measure(name: string, prepare: () => void | Promise<void>, step: () => Promise<void>, check: () => void, finish?: () => Promise<void>) {
  const times: number[] = [];
  for (let i = -4; i < 21; i++) {
    await prepare();
    const begin = performance.now();
    await step();
    const elapsed = performance.now() - begin;
    check();
    if (i >= 0) times.push(elapsed);
    await finish?.();
  }
  times.sort((a, b) => a - b);
  console.log(`${mode} ${name}: p50 ${times[10].toFixed(3)}, p95 ${times[19].toFixed(3)} ms`);
}

if (group === 'isearch') {
  const small = 'one other one again\n';
  const huge = 'x'.repeat(4 * 1024 * 1024) + '\n';
  ev('(evil-emacs-state)');
  const prepare = async (text: string, opened = true) => { b.text = text; b.pt = 0; if (opened) await keys('C-s'); };
  const accept = () => keys('RET');
  await measure('start', () => prepare(small, false), () => keys('C-s'), () => assert.ok(E.isearch), accept);
  await measure('near hit', () => prepare(small), () => keys('o'), () => assert.deepEqual(E.isearch.match, [0, 1]), accept);
  await measure('repeat', async () => { await prepare(small); await keys('o n e'); }, () => keys('C-s'), () => assert.equal(b.pt, 13), accept);
  await measure('miss (4 MiB)', () => prepare(huge), () => keys('z'),
    () => assert.deepEqual([E.isearch.str, E.isearch.failing, b.pt], ['z', true, 0]), accept);
  await measure('accept', async () => { await prepare(small); await keys('o'); }, accept, () => assert.equal(b.pt, 1));
} else if (group === 'replace') {
  const rows = 200, text = 'before one one after\n'.repeat(rows);
  await measure('Ex substitute (200 lines, 400 changes)', async () => {
    b.text = text; b.pt = 0; ev('(evil-normal-state)');
    await keys(': % s / o n e / t w o / g');
  }, () => keys('RET'), () => assert.equal(b.text, text.replaceAll('one', 'two')));
  await measure('query-replace (400 accepted changes)', async () => {
    b.text = text; b.pt = 0; ev('(evil-emacs-state)');
    await keys('<cmd:query-replace> o n e RET t w o RET');
  }, () => keys('!'), () => assert.equal(b.text, text.replaceAll('one', 'two')));
  const prompt = async () => {
    b.text = text; b.pt = 0; ev('(evil-normal-state)');
    await keys(': % s / o n e / t w o / g c RET');
  };
  await measure('Ex confirm-next', prompt, () => keys('y'), () => {
    assert.equal(b.text, text);
    assert.deepEqual(Ed.searchPreviewPaint.get(E.sel)?.current, [11, 14]);
  }, () => keys('C-g'));
  await measure('Ex confirm-all (400 changes)', prompt, () => keys('a'), () => assert.equal(b.text, text.replaceAll('one', 'two')));
} else if (group === 'evil') {
  for (const [command, pos] of [['*', 12], ['#', 12]] as const) {
    await measure(command, () => { b.text = 'one two two one\n'; b.pt = 0; ev('(evil-normal-state)'); }, () => keys(command), () => assert.equal(b.pt, pos));
  }
  for (const [command, pos] of [['n', 12], ['N', 0]] as const) {
    await measure(command, async () => { b.text = 'one two two one\n'; b.pt = 0; ev('(evil-normal-state)'); await keys('*'); b.pt = command === 'n' ? 0 : 12; }, () => keys(command), () => assert.equal(b.pt, pos));
  }
  const ready = () => { b.text = 'one two two one\n'; b.pt = 0; ev('(evil-normal-state)'); };
  await measure('/ preview key', async () => { ready(); await keys('/ o n'); }, () => keys('e'), () => {
    assert.equal(b.pt, 0);
    assert.deepEqual(Ed.searchPreviewPaint.get(E.sel)?.current, [12, 15]);
  }, () => keys('C-g'));
  await measure('/ accept', async () => { ready(); await keys('/ o n e'); }, () => keys('RET'), () => assert.equal(b.pt, 12));
  await measure('? accept', async () => { ready(); b.pt = 12; await keys('? o n e'); }, () => keys('RET'), () => assert.equal(b.pt, 0));
} else if (group === 'reports') {
  const rows = 200, text = 'before one one after\n'.repeat(rows);
  const ready = async (command: string) => {
    b.text = text; b.pt = 0; ev('(evil-emacs-state)');
    await keys(`<cmd:${command}> o n e`);
  };
  await measure('occur (200 distinct lines by number)', () => ready('occur'), () => keys('RET'),
    () => assert.equal(Ed.miniCandidates().length, rows), () => keys('C-g'));
  await measure('highlight-all (400 spans)', () => ready('highlight-all'), () => keys('RET'),
    () => assert.equal(Ed.searchPaint.get(E.sel)?.spans.length, 2 * rows));
} else if (group === 'ex' || group === 'ex-2k' || group === 'ex-worker-2k') {
  const rows = group === 'ex' ? 200 : 2000, hits = rows / 2, text = 'drop this\nkeep this\n'.repeat(hits);
  const prepare = async (command: string) => {
    b.text = text; b.pt = 0; ev('(evil-normal-state)');
    await keys(`: ${[...command].join(' ')}`);
  };
  const checkPrint = () => assert.equal(E.echo, Array(hits).fill('drop this').join('\n'));
  if (group === 'ex-worker-2k') {
    await measure(`Ex global print (worker, ${rows} lines, ${hits} matches)`, () => prepare(String.raw`g/dr\zsop/p`), () => keys('RET'), checkPrint);
  } else {
    await measure(`Ex regexp address (${rows} lines)`, () => prepare('/keep/'), () => keys('RET'),
      () => assert.equal(b.pt, text.indexOf('keep')));
    await measure(`Ex global print (${rows} lines, ${hits} matches)`, () => prepare('g/^drop/p'), () => keys('RET'), checkPrint);
    await measure(`Ex global delete (${rows} lines, ${hits} matches)`, () => prepare('g/^drop/d'), () => keys('RET'),
      () => assert.equal(b.text, 'keep this\n'.repeat(hits)));
  }
} else assert.fail(`unknown group ${group}`);
