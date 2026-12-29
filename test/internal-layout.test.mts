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

  await t.test('saved gaps are clamped after shortening and narrowing the original buffer', t => {
    frame(t, 'edited during temporary view');
    const w = E.sel, b = w.buffer, temp = Ed.getBufferCreate('temporary view');
    b.pt = 21; w.start = 13;
    const saved = save();
    Ed.setWindowBuffer(temp); b.text = 'abcdef';
    restore(saved);
    assert.equal(b.pt, 6); assert.equal(Ed.viewStart(w), 6);
    Ed.restoreViewStart(w, 0);
    const beforeNarrow = save();
    Ed.setWindowBuffer(temp); Ed.restrictBuffer(b, 2, 4);
    restore(beforeNarrow);
    assert.equal(b.pt, 4); assert.equal(Ed.viewStart(w), 2);
  });

  await t.test('holding a saved configuration does not own discarded frames, windows or buffers', async t => {
    const f = frame(t, 'discarded saved view'), w = f.sel, b = w.buffer, saved = save();
    frame(t, 'remaining frame'); f.destroy(); await call('kill-buffer', b);
    // Inspect the retained value after disposal, without relying on GC scheduling.
    const value = call('hash-table-ref/default', L.get('window--configurations'), saved, false);
    const seen = new Set<object>();
    function inspect(x: Edwin) {
      if (!x || typeof x !== 'object' || seen.has(x)) return;
      assert.ok(x !== f && x !== w && x !== b, 'configuration retains a discarded object');
      seen.add(x); Object.values(x).forEach(inspect);
    }
    assert.ok(value); inspect(value);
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

  const agenda = () => Ed.callWithEditorIO(L.intern('second-brain-agenda'), ['a']), quit = () => call('second-brain-agenda-quit');
  const finish = () => Ed.callWithEditorIO(L.intern('second-brain-capture-finalize'), []);
  function brain(t: TestContext, delay?: Promise<void>, reading?: () => void) {
    let writes = 0;
    t.mock.method(Ed.sync, 'call', async ({ cmd, args: [{ method, path, body }] }: { cmd: string; args: [{ method: string; path: string; body?: { id: string } }] }) => {
      assert.equal(cmd, 'brain-request');
      const said = (answer: unknown) => ({ value: { code: 200, answer } });
      if (method === 'POST') { writes++; await delay; return said({ id: body!.id, change: 1 }); }
      if (path === '/v1/whoami') return said({ key: { name: 'edwind', sees: [] }, hiding: {}, does_not_see: [] });
      if (path.startsWith('/v1/changes')) return said({ upto: 1, changes: [] });
      reading?.(); await delay;
      return said({ found: [] });
    });
    t.after(() => { const b = Ed.getBuffer('*Task*'); if (b) call('kill-buffer', b); });
    return () => writes;
  }
  function draft() { call('second-brain-task-capture'); E.current.text = '---\ntitle: Once\n---\n'; return E.current; }

  await t.test('a successful task is not added twice when its saved view is dead', async t => {
    frame(t, 'dead return'); const writes = brain(t), dead = E.current;
    draft(); await call('kill-buffer', dead);
    const errors = [];
    for (let i = 0; i < 2 && Ed.getBuffer('*Task*'); i++) try { await finish(); } catch (e) { errors.push(String(e)); }
    assert.equal(writes(), 1); assert.deepEqual(errors, []);
    assert.match(Ed.getBuffer('*Messages*').text, /Task \S+ added/);
  });
  await t.test('a task cannot be submitted from a different frame', async t => {
    frame(t, 'capture owner'); const writes = brain(t);
    draft(); frame(t, 'not owner');
    await assert.rejects(finish(), /frame or tab/i); assert.equal(writes(), 0);
  });
  await t.test('a late successful write waits for a new finalize to leave the draft', async t => {
    const gate = Promise.withResolvers<void>(), writes = brain(t, gate.promise);
    const owner = frame(t, 'write in flight'), b = draft(), pending = finish();
    frame(t, 'visited during write'); Ed.selectFrame(owner);
    gate.resolve(); await pending;
    assert.ok(E.current === b, 'returning to the owner did not revive the stale completion');
    await finish(); assert.equal(writes(), 1); assert.equal(E.current.name, 'write in flight');
  });
  await t.test('a late agenda does not select a different pane', async t => {
    frame(t, 'agenda request'); const other = Ed.splitWindow(E.sel, 'right');
    const gate = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>(); brain(t, gate.promise, reading.resolve);
    const pending = agenda(); await reading.promise; Ed.selectWindow(other); gate.resolve(); await pending;
    assert.ok(E.sel === other); assert.equal(E.current.name, 'agenda request');
  });
  await t.test('quitting an owned agenda popup preserves subsequent splits and point', async t => {
    frame(t, 'edited'); brain(t); const editor = E.sel;
    await agenda(); const popup = E.sel;
    Ed.selectWindow(editor); const split = Ed.splitWindow(editor, 'right'); E.current.pt = 7;
    Ed.selectWindow(popup); quit();
    assert.ok(Ed.windowList().includes(split)); assert.ok(E.sel === editor); assert.equal(E.current.pt, 7);
  });
  await t.test('a manually dismissed agenda does not lend a reopened view its return entry', async t => {
    frame(t, 'displaced'); brain(t); const editor = E.sel, side = Ed.splitWindow(editor, 'right');
    await agenda(); const b = E.current;
    Ed.setWindowBuffer(b, editor); Ed.selectWindow(editor); quit();
    assert.ok(side.buffer === b && editor.buffer !== b, 'a manual agenda quits independently');
    Ed.selectWindow(side);
    Ed.setWindowBuffer(Ed.getBufferCreate('replacement'), side);
    Ed.setWindowBuffer(b, side); quit();
    assert.ok(E.sel === side); assert.equal(E.current.name, 'replacement');
  });

  await t.test('second-brain capture keeps the editable draft on refusal and drops it only after returning to the owner', async t => {
    const f = frame(t, 'before writing'), w = E.sel, origin = E.current;
    origin.pt = 8;
    call('second-brain-task-capture');
    const draft = E.current; assert.equal(draft.name, '*Task*');
    const text = draft.text;
    frame(t, 'not the writer');
    const elsewhere = state();
    await assert.rejects(Ed.callWithEditorIO(L.intern('second-brain-capture-kill'), []), /another frame or tab/i);
    assert.deepEqual(state(), elsewhere);
    assert.equal(Ed.getBuffer('*Task*'), draft); assert.equal(draft.text, text);
    Ed.selectFrame(f);
    Ed.feedKey('<cmd:second-brain-capture-kill>', true, f); await Ed.whenIdle();
    assert.match(E.prompt, /discard.*task draft/i);
    assert.equal(E.current, draft);
    Ed.feedKey('y', true, f); await Ed.whenIdle();
    assert.equal(Ed.getBuffer('*Task*'), null); assert.equal(E.current, origin);
    assert.equal(E.sel, w); assert.equal(E.root, w); assert.equal(origin.pt, 8);
  });
});
