// Node 24+: for mode in direct gen; do EDWIN_TEST_MODE=$mode node --random-seed=1 --no-concurrent-recompilation test/excerpt-list-type-bench.mts; done
// WARMUP, SAMPLES and CANDIDATES can scale the run. Measures one actual key through the
// command loop in a headless window, excluding caret placement and checks, not display latency.
import assert from 'node:assert/strict';
import { counts, hits, since } from './excerpt-list-scroll.mts';
import { startEdwin, type Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE ?? 'direct';
assert.ok(mode === 'direct' || mode === 'gen', 'expected EDWIN_TEST_MODE=direct or gen');
const warmup = Number(process.env.WARMUP ?? 16), samples = Number(process.env.SAMPLES ?? hits);
const candidates = Number(process.env.CANDIDATES ?? 65_536);
assert.ok(Number.isSafeInteger(warmup) && warmup >= 0, 'invalid WARMUP');
assert.ok(Number.isSafeInteger(samples) && samples > 0, 'invalid SAMPLES');
assert.ok(Number.isSafeInteger(candidates) && candidates >= 4 * hits, 'invalid CANDIDATES');

const ed = await startEdwin({ mode, workers: false });
const { Ed } = ed, { Rope } = globalThis as unknown as { Rope: Edwin };
assert.equal(ed.L.S.mode, mode);
ed.eval('(set! corfu-auto #f)');

const left = 'outside[', right = ']outside';
const label = '<hit> ', trailer = '\n', body = 'search hit with clipped context'.padEnd(64, '.');
const row = left + body + right + '\n', shownRow = label + body + trailer;
const column = body.indexOf('hit') + 1;
const spacing = Math.floor(candidates / (2 * hits)), firstRow = Math.floor(candidates / 4);
const sourceGap = (i: number) => (firstRow + i * spacing) * row.length + left.length;
const total = 1 + warmup + samples;
console.log(JSON.stringify({ mode, sourceBytes: candidates * row.length, hits, candidates, warmup, samples }));

type Splice = [position: number, removed: string, inserted: string];
async function measure(projected: boolean) {
  const name = projected ? 'ordered list' : 'ordinary source';
  const owner = Ed.getBufferCreate(`typing ${name}`), rope = new Rope();
  const chunkRows = 256, chunk = row.repeat(chunkRows);
  for (let n = 0; n < Math.floor(candidates / chunkRows); n++) rope.append(chunk);
  if (candidates % chunkRows) rope.append(row.repeat(candidates % chunkRows));
  Ed.resetLocalText(owner, rope);
  assert.equal(rope.length, candidates * row.length);
  assert.equal(rope.flat, null, 'begin with an unjoined source');
  const pieces = projected ? Array.from({ length: hits }, (_, i) => {
    const start = sourceGap(i);
    return [label, { source: owner, start, end: start + body.length }, trailer];
  }).flat() : [];
  const shown = projected ? Ed.makeExcerptList('typing hits', pieces) : owner;
  Ed.setWindowBuffer(shown);
  ed.eval('(evil-emacs-state)');
  await Ed.whenIdle();

  const publish = Ed.hooks.applied;
  const published: Splice[] = [];
  Ed.hooks.applied = (b: Edwin, ops: Splice[], origin: string) => {
    publish?.(b, ops, origin);
    if (b === owner) published.push(...ops);
  };
  const before = counts(), taken: number[] = [];
  let first = 0, bytesModified = 0;
  try {
    // Visit hits in display order. On pass P all earlier hits have P+1 insertions,
    // and this hit and later ones still have P, in both coordinate spaces.
    for (let n = 0; n < total; n++) {
      const hit = n % hits, pass = Math.floor(n / hits), shift = hit * (pass + 1);
      const base = sourceGap(hit) + shift;
      const position = base + column + pass;
      shown.pt = projected ? hit * shownRow.length + shift + label.length + column + pass : position;
      published.length = 0;
      const start = performance.now();
      Ed.feedKey('x');
      await Ed.whenIdle();
      const elapsed = performance.now() - start;
      if (!n) first = elapsed;
      else if (n > warmup) taken.push(elapsed);
      assert.deepEqual(published, [[position, '', 'x']], `${name}, hit ${hit}: ${ed.E.echo}`);
      const [, removed, inserted] = published[0];
      bytesModified += Buffer.byteLength(removed) + Buffer.byteLength(inserted);
    }
  } finally { Ed.hooks.applied = publish; }
  const { anchorVisits, flattens } = since(before);
  assert.equal(bytesModified, total);
  assert.equal(owner.rope.length, candidates * row.length + bytesModified);
  if (projected) assert.equal(shown.rope.length, hits * shownRow.length + bytesModified);
  // Check visible and owner bytes without flattening either rope.
  for (let i = 0, shift = 0; i < hits; i++) {
    const added = Math.floor((total + hits - 1 - i) / hits);
    const expected = body.slice(0, column) + 'x'.repeat(added) + body.slice(column);
    const base = sourceGap(i) + shift;
    assert.equal(owner.rope.slice(base - left.length, base + expected.length + right.length), left + expected + right);
    if (projected) {
      const at = i * shownRow.length + shift;
      assert.equal(shown.rope.slice(at, at + shownRow.length + added), label + expected + trailer);
    }
    shift += added;
  }
  assert.equal(flattens, 0, `${name}: typing must not flatten a multi-MiB owner`);
  if (projected) assert.ok(anchorVisits > 0 && anchorVisits <= total * 2 * hits, 'work is bounded by the active anchors');
  else assert.equal(anchorVisits, 0);
  taken.sort((a, b) => a - b);
  const ms = (p: number) => +taken[Math.ceil(p * taken.length) - 1].toFixed(3);
  console.log(JSON.stringify({ buffer: name, ms: { first: +first.toFixed(3), p50: ms(0.5), p95: ms(0.95), max: ms(1) },
    keys: total, bytesModified, anchorVisits, flattens }));
}

await measure(false);
await measure(true);
