import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInContext } from 'node:vm';
import { freshFrame } from './frame-runtime.mts';

for (const mode of ['direct', 'gen'] as const) {
  const image = freshFrame(mode), { Ed, L, EdHost } = image;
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

  for (const owner of ['waiting', 'returned', 'failed']) test(`${mode}: a ${owner} anonymous task cannot lend its reviewed discard to another task`, async t => {
    const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } });
    t.after(() => frame.destroy());
    const file = `task-owned-${owner}.txt`; Ed.Store.set(file, 'original');
    const b = call('find-file', file); Ed.setWindowBuffer(b); Ed.insertText(b, 'draft ');
    const ready = Promise.withResolvers<void>(), finish = Promise.withResolvers<false>();
    Ed.blockingEditorPrimitive('pause-after-consent', '', '', () => { ready.resolve(); return finish.promise; });
    ev(`(define approved-close #f) (define discard-answer #f)
        (define (borrow-discard) (buffer-lifecycle-commit! approved-close discard-answer))
        (define-command (approve-close) (interactive)
          (set! approved-close (buffer-lifecycle-prepare (current-buffer) 'close #f))
          (set! discard-answer (%buffer-lifecycle-answer approved-close (%buffer-lifecycle-question approved-close)))
          (pause-after-consent)
          ${owner === 'failed' ? '(error "owner failed")' : '#f'})
        (set-command-cooperative! 'approve-close)`);
    Ed.feedKey('<cmd:approve-close>', true); await Ed.whenIdle();
    assert.match(Ed.E.prompt ?? '', /discard/i); Ed.feedKey('y', true);
    await ready.promise;
    try {
      if (owner !== 'waiting') { finish.resolve(false); await Ed.whenIdle(); }
      await assert.rejects(Ed.callWithEditorIO(L.intern('borrow-discard'), []),
        owner === 'waiting' ? /different task/ : /retired/);
      assert.equal(Ed.getBuffer(b.name), b); assert.equal(b.text, 'draft original');
    } finally { finish.resolve(false); await Ed.whenIdle(); }
  });

  test(`${mode}: returning from a noncooperative command retires an unused plan`, async () => {
    const b = select('ordinary command owner');
    ev(`(define unused-dispatch-plan #f)
        (define-command (leave-unused-plan) (interactive)
          (set! unused-dispatch-plan (buffer-lifecycle-prepare (current-buffer) 'rename "too late")) #f)`);
    await Ed.runCommand(L.intern('leave-unused-plan'));
    assert.throws(() => apply(ev('unused-dispatch-plan')), /retired/);
    assert.equal(b.name, 'ordinary command owner');
  });

  test(`${mode}: a direct lifecycle continuation keeps its own plan across asynchronous work`, async () => {
    const b = select('asynchronous owner'), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<boolean>();
    const vmPromise = runInContext('Promise', image) as PromiseConstructor;
    L.D('async-lifecycle-input', '', '', () => { started.resolve(); return vmPromise.resolve(finish.promise); });
    ev(`(define-command (continue-plan) (interactive)
          (let ((p (buffer-lifecycle-prepare (current-buffer) 'rename "resumed owner")))
            (%buffer-lifecycle-then (async-lifecycle-input) (lambda (ok) (buffer-lifecycle-commit! p 'apply)))))`);
    const done = Ed.runCommand(L.intern('continue-plan'));
    await Promise.race([done, started.promise]); assert.equal(b.name, 'asynchronous owner');
    finish.resolve(true); await done;
    assert.equal(b.name, 'resumed owner');
  });

  test(`${mode}: a synchronous command hook cannot leave a plan on the permanent evaluator`, async t => {
    const b = select('hook task');
    ev(`(define late-hook-plan #f)
        (define-command (do-nothing-for-hook) (interactive) #f)
        (define (keep-hook-plan)
          (set! late-hook-plan (buffer-lifecycle-prepare (current-buffer) 'rename "later hook")))
        (add-hook! 'post-command-hook keep-hook-plan)`);
    t.after(() => ev("(remove-hook! 'post-command-hook keep-hook-plan)"));
    await Ed.runCommand(L.intern('do-nothing-for-hook'));
    assert.throws(() => apply(ev('late-hook-plan')), /retired/);
    assert.equal(b.name, 'hook task');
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
