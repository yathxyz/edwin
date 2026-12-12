// Exercise the checked text transaction at its boundary with search-owned source receipts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`checked grep publication (${mode})`, async t => {
  const { Ed, EdHost, L, EdHistory } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const result = Ed.getBufferCreate('reviewed matches'); Ed.setWindowBuffer(result);
  const ctx = { origin: result, check() { assert.equal(Ed.E.current, result); } };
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
  await t.test('two verified targets are one unsaved undo step from the second target', async () => {
    const a = source('linked-a'), z = source('linked-z');
    const plan = await prepare([a.f, z.f]);
    assert.match(plan.question, /2.*(files|buffers)/); await plan.commit();
    assert.deepEqual([a.b.text, z.b.text, a.b.modified, z.b.modified], ['found\n', 'found\n', true, true]);
    Ed.setWindowBuffer(z.b); await Ed.runCommand(L.intern('undo')); await Ed.whenIdle();
    assert.deepEqual([a.b.text, z.b.text], ['hit\n', 'hit\n']); Ed.setWindowBuffer(result);
  });
});
