// Exercise the checked text transaction at its boundary with search-owned source receipts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`checked grep publication (${mode})`, async t => {
  const { Ed, EdHost, L, EdHistory } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const result = Ed.getBufferCreate('reviewed matches'); Ed.setWindowBuffer(result);
  const ctx = { origin: result, onCancel() {}, check() { assert.equal(Ed.E.current, result); } };
  function source(name: string, text = 'hit\n') {
    const b = Ed.newFileBuffer(name); b.file = `/work/${name}`; b.rope.reset(text); Ed.registerBuffer(b); Ed.markSaved(b);
    const version = b.ver;
    const check = (applied = 0) => { if (!Ed.bufferLive(b) || b.ver !== version + applied) throw new Error(`${name}: stale`); };
    const src = { file: b.file, identity: name, rope: b.rope, visitor: b, check, recheck: check };
    return { b, src, f: { file: b.file, proof: { prepare: () => src }, lines: [{ n: 1, text: 'hit', replacement: 'found' }] } };
  }
  const state = (b: Edwin) => [b.ver, b.text, b.modified, EdHistory.nodes(b).map((n: Edwin) => n.id).join(',')];
  const prepare = (files: unknown[]) => Ed.prepareGrepPublication(result, files, ctx, () => {});

  await t.test('stale second receipt after approval changes no text or undo node in either buffer', async () => {
    const a = source('first'), z = source('last');
    const plan = await prepare([a.f, z.f]);
    z.b.text = 'external edit\n';
    const before = [state(a.b), state(z.b)];
    await assert.rejects(async () => plan.commit(), /last.*stale/);
    assert.deepEqual([state(a.b), state(z.b)], before);
  });
  await t.test('a newly protected second row refuses both edits, including after a before-change hook', async () => {
    const a = source('before'), z = source('protected');
    const plan = await prepare([a.f, z.f]), before = [state(a.b), state(z.b)];
    L.set('grep-protect-me', z.b);
    L.evalText(`(define (grep-protect start end) (with-current-buffer grep-protect-me (put-text-property 1 4 'read-only #t)))
      (add-hook! 'before-change-functions grep-protect)`);
    try { await assert.rejects(async () => plan.commit(), /read.only|protected/i); }
    finally { L.evalText("(remove-hook! 'before-change-functions grep-protect)"); }
    assert.deepEqual([state(a.b), state(z.b)], before);
  });
  await t.test('a changed line cannot supply a second physical line, even through a decoded escape', async () => {
    const { f, b } = source('split'); const before = state(b);
    f.lines[0].replacement = 'first\nsecond';
    await assert.rejects(async () => (await prepare([f])).commit(), /split.*line|line.*split/);
    assert.deepEqual(state(b), before);
  });
  await t.test('a large unopened batch gets its question before any per-file I/O', async () => {
    let reads = 0;
    const files = Array.from({ length: 101 }, (_, i) => ({
      file: `/work/bulk-${i}`, lines: [{ n: 1, text: 'hit', replacement: 'found' }],
      proof: { prepare() { reads++; throw new Error('test backend unavailable for this file'); } },
    }));
    const plan = await prepare(files);
    assert.match(plan.question, /101 unopened/);
    assert.equal(reads, 0);
    await assert.rejects(async () => plan.commit(), /backend unavailable/);
    assert.equal(reads, 1);
  });
  await t.test('a failed last background visit retires only new clean visitors; no text or undo is published', async () => {
    const a = source('already-visiting'), before = state(a.b);
    let firstVisit: Edwin, visits = 0;
    function unopened(name: string, last = false) {
      const file = `/work/${name}`;
      const src = { file, identity: name, visitor: null, rope: a.b.rope.fork(), check() {}, recheck() {},
        visit(created: (retire: () => void) => void) {
          visits++;
          if (last) throw new Error(`${file}: cannot visit`);
          const entry = source(name); firstVisit = entry.b;
          created(() => Ed.closeServerBuffer(entry.b));
          return entry.src;
        },
      };
      return { file, proof: { prepare: () => src }, lines: a.f.lines };
    }
    const plan = await prepare([a.f, unopened('background'), unopened('last-unopened', true)]);
    assert.equal(visits, 0, 'consent must precede even a non-displaying visit');
    assert.match(plan.question, /2 unopened/);
    await assert.rejects(async () => plan.commit(), /last-unopened.*cannot visit/);
    assert.equal(visits, 2);
    assert.equal(Ed.bufferLive(firstVisit), false);
    assert.deepEqual(state(a.b), before);
    assert.equal(Ed.E.current, result);
  });
  await t.test('two verified targets are one unsaved undo step from the second target', async () => {
    const a = source('linked-a'), z = source('linked-z');
    const plan = await prepare([a.f, z.f]);
    assert.match(plan.question, /2.*(files|buffers)/); await plan.commit();
    assert.deepEqual([a.b.text, z.b.text, a.b.modified, z.b.modified], ['found\n', 'found\n', true, true]);
    Ed.setWindowBuffer(z.b); await Ed.runCommand(L.intern('undo')); await Ed.whenIdle();
    assert.deepEqual([a.b.text, z.b.text], ['hit\n', 'hit\n']); Ed.setWindowBuffer(result);
  });
});
