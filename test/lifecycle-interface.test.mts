import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';

for (const mode of ['direct', 'gen'] as const) {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const ev = (s: string) => { L.resetOps(); return L.evalText(s); };
  const call = (name: string, ...args: unknown[]) => L.call(name, args);
  const select = (name: string) => { const b = Ed.getBufferCreate(name); Ed.setWindowBuffer(b); return b; };
  const plan = (b: unknown, label: string) => call('buffer-lifecycle-prepare', b, L.intern('rename'), label);
  const apply = (p: unknown, decision: unknown = L.intern('apply')) => call('buffer-lifecycle-commit!', p, decision);

  test(`${mode}: a rename receipt is single-use; a forged receipt or affirmative value grants nothing`, () => {
    const b = select('single-use origin');
    const p = plan(b, 'approved label');
    assert.throws(() => apply([p, 'other label']), /issued|plan/i);
    assert.throws(() => apply(p, true), /decision|consent/i);
    assert.throws(() => apply(p), /used|retired|issued/i);
    assert.equal(b.name, 'single-use origin');
    const valid = plan(b, 'approved label');
    assert.equal(apply(valid), 'approved label');
    assert.throws(() => apply(valid), /used|retired|issued/i);
    assert.equal(Ed.getBuffer('approved label'), b);
  });

  test(`${mode}: a dirty-generation round trip or changed window binding invalidates a prepared lifecycle`, () => {
    const b = select('generation origin'), p = plan(b, 'must not publish');
    ev('(set-buffer-modified-p #t) (set-buffer-modified-p #f)');
    assert.throws(() => apply(p), /changed|stale/i);
    const p2 = plan(b, 'still must not publish');
    select('intervening window binding'); Ed.setWindowBuffer(b);
    assert.throws(() => apply(p2), /changed|stale/i);
    assert.equal(b.name, 'generation origin');
  });

  test(`${mode}: cancelling a task retires a plan held across an unrelated suspension`, async () => {
    const b = select('cancelled origin'), parked = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<false>();
    Ed.blockingEditorPrimitive('park-lifecycle-test', '', '', () => { parked.resolve(); return resume.promise; });
    ev(`(define held-lifecycle-plan #f)
        (define (hold-lifecycle-plan)
          (set! held-lifecycle-plan (buffer-lifecycle-prepare (current-buffer) 'rename "unwanted label"))
          (park-lifecycle-test))`);
    const job = Ed.callWithEditorIO(L.intern('hold-lifecycle-plan'), []);
    // Also surface preparation failure rather than waiting forever for a broken primitive.
    await Promise.race([parked.promise, job]);
    Ed.feedKey('C-g', true);
    try { await assert.rejects(job, /interrupt|quit/i); }
    finally { resume.resolve(false); }
    assert.throws(() => apply(ev('held-lifecycle-plan')), /retired|cancelled/i);
    assert.equal(b.name, 'cancelled origin');
  });

  test(`${mode}: a caller outside the issuing command cannot consume its plan while it waits`, async () => {
    const b = select('suspended owner'), parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<false>();
    Ed.blockingEditorPrimitive('pause-issued-plan', '', '', () => { parked.resolve(); return resume.promise; });
    ev(`(define private-command-plan #f)
        (define-command (rename-buffer)
          (interactive)
          (set! private-command-plan (buffer-lifecycle-prepare (current-buffer) 'rename "owned label"))
          (pause-issued-plan)
          (buffer-lifecycle-commit! private-command-plan 'apply))
        (set-command-cooperative! 'rename-buffer)`);
    const done = Ed.runCommand(L.intern('rename-buffer'));
    try {
      await Promise.race([parked.promise, done]);
      assert.throws(() => apply(ev('private-command-plan')), /different request/);
      assert.equal(b.name, 'suspended owner');
    } finally { resume.resolve(false); await done; }
    assert.equal(b.name, 'owned label');
  });

  test(`${mode}: a named command cannot apply an unrelated request or substitute a different operation`, async () => {
    const b = select('issued request origin');
    ev(`(define retained (buffer-lifecycle-prepare (current-buffer) 'rename "stolen label"))
        (define-command (rename-buffer)
          (interactive)
          (buffer-lifecycle-commit! retained 'apply))`);
    await Ed.runCommand(L.intern('rename-buffer'));
    assert.equal(b.name, 'issued request origin');
    assert.match(Ed.E.echo, /different request/);
    ev(`(define-command (rename-buffer)
          (interactive)
          (buffer-lifecycle--run (current-buffer) 'close #f))`);
    await Ed.runCommand(L.intern('rename-buffer'));
    assert.equal(Ed.getBuffer(b.name), b);
    assert.match(Ed.E.echo, /differs from the issued command/);
  });
}
