import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test, type TestContext } from 'node:test';
import { makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

let dir: ReturnType<typeof makeDir>, daemon: Awaited<ReturnType<typeof startEdwind>>;
before(async () => { dir = makeDir(); daemon = await startEdwind(dir); });
after(async () => { if (daemon) await stopEdwind(daemon); rmSync(dir.root, { recursive: true, force: true }); });

for (const mode of ['direct', 'gen'] as const) test(`temporary window configurations (${mode})`, async t => {
  const { Ed, L } = freshFrame(mode), E = Ed.E;
  await Ed.bootServed({ device: `temporary-${mode}`, transport: transport(dir.cfg.socket) });
  t.after(() => Ed.sync.shutdown());
  await Ed.whenIdle();
  const call = (name: string, ...args: unknown[]) => { L.resetOps(); return L.call(name, args); };
  const save = () => call('%window-configuration-save');
  const restore = (saved: Edwin) => call('%window-configuration-restore!', saved);
  function frame(t: TestContext, name: string) {
    const b = Ed.getBufferCreate(name); b.text = 'first\nsecond\nthird\nfourth\n';
    const f = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    Ed.selectFrame(f);
    t.after(() => f.destroy()); return f;
  }
  function state(current = E.current) {
    return [E.frame, E.frame.tabIndex, E.root, E.sel, current, current.pt,
      Ed.windowList().map((w: Edwin) => [w, w.buffer, w.pt, w.start, w.popup, w.dedicated, ...w.prev]),
      [...E.winHistory], [...E.winFuture], [...E.frame.tab.buffers]];
  }
  function refuses(fn: () => unknown, error: RegExp | { kind: string }) {
    const before = state(); assert.throws(fn, error); assert.deepEqual(state(), before);
  }

  await t.test('a configuration follows its tab across moves but never applies to a neighbour or another frame', t => {
    const f = frame(t, 'original'), left = E.sel, right = Ed.splitWindow(left, 'right');
    const b = E.current;
    left.start = 6; b.pt = 8; Ed.selectWindow(right); right.start = 13; right.popup = true; b.pt = 16;
    const saved = save();
    Ed.deleteOtherWindows(left); b.pt = 2; left.start = 0;
    call('tab-new');
    refuses(() => restore(saved), /another frame or tab/i);
    call('tab-select', 1); call('tab-move', 2);
    const other = frame(t, 'second frame');
    refuses(() => restore(saved), /another frame or tab/i);
    Ed.selectFrame(f); restore(saved);
    const panes = Ed.windowList(); assert.equal(panes.length, 2);
    assert.equal(panes[0], left); assert.notEqual(panes[1], right); // Deleted handles never become live again.
    assert.equal(E.sel, panes[1]); assert.equal(E.root.dir, 'h');
    assert.equal(left.buffer, b); assert.equal(left.pt, 8); assert.equal(left.start, 6);
    assert.equal(E.current, b); assert.equal(b.pt, 16); assert.equal(E.sel.start, 13); assert.equal(E.sel.popup, true);
    assert.equal(f.tabIndex, 1); assert.equal(other.sel.buffer.name, 'second frame');
  });

  await t.test('a buffer killed during a prompt is not replaced by a new buffer of the same name', async t => {
    frame(t, 'selected at save');
    const dead = E.current, saved = save();
    Ed.setWindowBuffer(Ed.getBufferCreate('surviving view'));
    L.set('internal-test-saved', saved);
    L.evalText(`(define internal-test-refusal #f)
      (define-command (internal-test-return answer)
        (interactive "sReturn to saved windows: ")
        (set! internal-test-refusal
          (guard (e ((condition? e) (symbol->string (error-kind e))))
            (%window-configuration-restore! internal-test-saved))))`);
    Ed.feedKey('<cmd:internal-test-return>', true); await Ed.whenIdle();
    assert.equal(E.mini?.prompt, 'Return to saved windows: ');
    await call('kill-buffer', dead);
    assert.notEqual(Ed.getBufferCreate(dead.name), dead);
    const before = state(E.sel.buffer); // The minibuffer itself will no longer be current after RET.
    Ed.feedKey('RET', true); await Ed.whenIdle();
    assert.equal(E.mini, null); assert.equal(L.get('internal-test-refusal'), 'invalid-layout');
    assert.deepEqual(state(), before);
  });

  await t.test('restore cannot rebind a dedicated pane or remove a dedicated temporary pane', t => {
    frame(t, 'dedicated restore');
    const kept = E.sel, saved = save(), extra = Ed.splitWindow(kept, 'below');
    extra.dedicated = true; refuses(() => restore(saved), { kind: 'dedicated-window' });
    extra.dedicated = false; Ed.setWindowBuffer(Ed.getBufferCreate('dedicated replacement'), kept);
    kept.dedicated = true; refuses(() => restore(saved), { kind: 'dedicated-window' });
  });

  await t.test('Brain capture keeps the editable draft on refusal and drops it only after returning to the owner', async t => {
    const f = frame(t, 'before writing'), w = E.sel, origin = E.current;
    origin.pt = 8;
    call('brain-task-capture');
    const draft = E.current; assert.equal(draft.name, '*Task*');
    const text = draft.text;
    frame(t, 'not the writer');
    refuses(() => call('brain-capture-kill'), /another frame or tab/i);
    assert.equal(Ed.getBuffer('*Task*'), draft); assert.equal(draft.text, text);
    Ed.selectFrame(f); await call('brain-capture-kill');
    assert.equal(Ed.getBuffer('*Task*'), null); assert.equal(E.current, origin);
    assert.equal(E.sel, w); assert.equal(E.root, w); assert.equal(origin.pt, 8);
  });
});
