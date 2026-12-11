// node --random-seed=1 --no-concurrent-recompilation test/path-picker-bench.mts direct|gen
import assert from 'node:assert/strict';
import { directoryBench } from './directory-bench-fixture.mts';
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const names = Array.from({ length: 10_000 }, (_, i) => `report-${i.toString().padStart(4, '0')}`);
names[9999] = 'z-last-report';
const { Ed, L, dir, key, time, close } = await directoryBench(mode, names);
L.evalText(`(define path-result #f)
  (define-command (path-bench-read) (set! path-result (read-file-name "Pick: ")))
  (set-command-cooperative! 'path-bench-read)`);
async function ready() {
  Ed.miniCandidates();
  while (Ed.E.mini?.pending) { await Ed.E.mini.pending; Ed.miniCandidates(); }
}
try {
  for (let i = -4; i < 21; i++) {
    await time(i, 'open', async () => { await key('<cmd:path-bench-read>'); await ready(); });
    await time(i, 'move', () => key('C-n')); assert.equal(Ed.E.mini.index, 0);
    while (Ed.E.mini.index < 59) await key('C-n');
    await time(i, 'next-page', async () => { await key('C-n'); await ready(); });
    assert.equal(Ed.miniCandidates()[64], names[64]);
    await time(i, 'filter-visible', async () => { await time(i, 'filter-dispatch', () => key('z')); await ready(); });
    assert.equal(Ed.miniCandidates()[0], names[9999]);
    await time(i, 'TAB', async () => { await key('TAB'); await ready(); });
    assert.ok(Ed.E.minibuf.text.endsWith('/z-last-report'));
    await time(i, 'RET', () => key('RET')); assert.equal(L.get('path-result'), `${dir}/z-last-report`);
  }
} finally { await close(); }
