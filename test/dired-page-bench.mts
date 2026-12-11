// Node 24: node test/dired-page-bench.mts direct|gen.
import assert from 'node:assert/strict';
import { directoryBench } from './directory-bench-fixture.mts';
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const names = Array.from({ length: 10_000 }, (_, i) => `report-${i}.md`);
const { Ed, L, dir, key, time, close } = await directoryBench(mode, names), E = Ed.E;
const call = (name: string, args: string[] = []) => Ed.callWithEditorIO(L.intern(name), args);
const assertPage = (index: number) => {
  const rows = E.current.text.split('\n').slice(1, -1);
  assert.equal(E.current.mode, 'dired-mode'); assert.equal(rows.length, 32);
  assert.ok(rows[0].endsWith(` ${sorted[index]}`)); assert.ok(rows[31].endsWith(` ${sorted[index + 31]}`));
};
const sorted = names.slice().sort();
try {
  for (let i = -4; i < 21; i++) {
    await time(i, 'open', () => call('dired', [dir])); assertPage(0);
    await time(i, 'next-page', () => call('dired-next-page')); assertPage(32);
    await time(i, 'previous-page', () => call('dired-previous-page')); assertPage(0);
    await time(i, 'refresh', () => call('dired-revert')); assertPage(0);
    await key('f'); for (const ch of '999') await key(ch);
    await time(i, 'filter-key', () => key('9'));
    await time(i, 'filter-accept', () => key('RET'));
    assert.deepEqual(E.current.text.split('\n').slice(1, -1).map((s: string) => s.slice(38)), ['report-9999.md']);
  }
} finally { await close(); }
