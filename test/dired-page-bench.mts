// Node 24: node test/dired-page-bench.mts direct|gen. Report synchronous command work separately
// from the backend's asynchronous snapshot/read wait; the input and page size are the same in both modes.
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const { Ed, E, L, keys, type } = await startEdwin({ mode, workers: false });
const names = Array.from({ length: 10_000 }, (_, i) => `report-${i}.md`);
const dir = '/bench';
Ed.host.files = { cwd: dir, truename: (p: string) => p, resolve: (p: string) => p,
  tree: { list: () => ({ names: names.slice(), identity: 'fixture' }), names: () => names.slice(),
    entry: () => ({ kind: 'file', size: 2, mode: 0o644, mtime: 1 }) } };
let sourceMs = 0;
const factory = Ed.directoryView;
Ed.directoryView = (...args: unknown[]) => {
  const source = factory(...args), read = source.read.bind(source);
  source.read = async (...a: unknown[]) => { const t = performance.now(); try { return await read(...a); } finally { sourceMs += performance.now() - t; } };
  return source;
};
const samples = new Map<string, number[][]>();
let sample = -4;
async function time(label: string, run: () => Promise<unknown>) {
  sourceMs = 0;
  const t = performance.now(); await run(); const wall = performance.now() - t;
  if (sample >= 0) { const a = samples.get(label) ?? []; a.push([wall - sourceMs, sourceMs, wall]); samples.set(label, a); }
}
const call = (name: string, args: string[] = []) => Ed.callWithEditorIO(L.intern(name), args);
const assertPage = (index: number) => {
  const rows = E.current.text.split('\n').slice(1, -1);
  assert.equal(E.current.mode, 'dired-mode'); assert.equal(rows.length, 32);
  assert.ok(rows[0].endsWith(` ${sorted[index]}`)); assert.ok(rows[31].endsWith(` ${sorted[index + 31]}`));
};
const sorted = names.slice().sort();
for (; sample < 21; sample++) {
  await time('open', () => call('dired', [dir])); assertPage(0);
  await time('next-page', () => call('dired-next-page')); assertPage(32);
  await time('previous-page', () => call('dired-previous-page')); assertPage(0);
  await time('refresh', () => call('dired-revert')); assertPage(0);
  await keys('f'); await type('999');
  await time('filter-key', () => type('9'));
  await time('filter-accept', () => keys('RET'));
  assert.deepEqual(E.current.text.split('\n').slice(1, -1).map((s: string) => s.slice(38)), ['report-9999.md']);
}
for (const [name, a] of samples) {
  const p95 = (i: number) => a.map(row => row[i]).sort((a, b) => a - b)[Math.ceil(.95 * a.length) - 1];
  console.log(`${mode} ${name}: ${p95(0).toFixed(2)} ms command / ${p95(1).toFixed(2)} ms source / ${p95(2).toFixed(2)} ms total (p95)`);
  assert.ok(p95(0) < 16, `${name} command work >=16ms`);
}
