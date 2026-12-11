import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`tab layout commands (${mode})`, async t => {
  const { Ed, L, EdHost } = freshFrame(mode), E = Ed.E;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const ev = (src: string) => { L.resetOps(); return L.evalText(src); };
  const call = (name: string, ...args: unknown[]) => { L.resetOps(); return L.call(name, args); };
  ev(`(define tab-test-changes 0)
      (add-hook! 'window-configuration-change-hook (lambda () (set! tab-test-changes (+ tab-test-changes 1))))`);
  const changes = () => L.get('tab-test-changes');
  const frame = (t: TestContext) => {
    const b = Ed.getBufferCreate(t.name); b.text = 'first\nsecond\nthird\nfourth\n';
    const f = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    t.after(() => f.destroy()); return f;
  };

  await t.test('new, middle-click close, and reopen publish once and preserve the hidden editing views', t => {
    const f = frame(t), original = f.tab, left = E.sel, right = Ed.splitWindow(left, 'right');
    ev('(goto-char 4) (add-cursor 6)'); left.start = 2;
    Ed.selectWindow(right); ev('(goto-char 13) (add-cursor 19)'); right.start = 7;
    const cursors = () => Array.from(L.arr(ev('(cursors)')), (v: Edwin) => L.arr(v)[0]);
    const history = original.winHistory.at(-1), before = changes();
    ev('(tab-new)'); const empty = f.tab;
    assert.equal(changes(), before + 1);
    Ed.tabs.click(original, 1);
    assert.equal(changes(), before + 2); assert.equal(f.tab, empty);
    ev('(tab-undo)'); assert.equal(changes(), before + 3);
    assert.deepEqual(Array.from(f.tabs), [original, empty]); assert.equal(E.sel, right);
    assert.equal(right.start, 7); assert.equal(left.start, 2);
    assert.deepEqual(cursors(), [13, 19]); Ed.selectWindow(left);
    assert.deepEqual(cursors(), [4, 6]); assert.equal(original.winHistory.at(-1), history);
    ev('(tab-close) (tab-undo)'); // Closing the active tab must park its selected point and cursors too.
    assert.equal(E.sel, left); assert.deepEqual(cursors(), [4, 6]);
    ev('(winner-undo)'); assert.equal(Ed.windowList().length, 1);
  });

  await t.test('refusing a dedicated background tab does not disturb the closed stack, views or winner branches', t => {
    const f = frame(t), original = f.tab, protectedWindow = E.sel;
    ev('(split-window-right) (split-window-below) (winner-undo) (tab-new)');
    const closed = f.tab;
    ev('(tab-close) (tab-new)'); const active = f.tab, current = E.current;
    current.text = 'unchanged'; current.pt = 3; protectedWindow.dedicated = true;
    const back = original.winHistory.at(-1), forward = original.winFuture.at(-1), before = changes();
    assert.throws(() => ev('(tab-close 1)'), { kind: 'dedicated-window' });
    assert.equal(changes(), before); assert.deepEqual(Array.from(f.tabs), [original, active]);
    assert.equal(E.current, current); assert.equal(current.pt, 3); assert.equal(original.sel, protectedWindow);
    assert.equal(original.winHistory.at(-1), back); assert.equal(original.winFuture.at(-1), forward);
    ev('(tab-undo)'); assert.equal(f.tab, closed);
  });

  await t.test('explicit file visits are detached and a layout edited by a visit hook is not overwritten', async t => {
    const f = frame(t), original = f.tab, originalWindow = f.sel;
    Ed.Store.set('explicit-tab.txt', 'explicit visit\n');
    Ed.Store.set('stale-tab.txt', 'open me but do not switch\n');
    ev(`(define tab-test-visit-window #f)
        (define (tab-test-visit-hook)
          (set! tab-test-visit-window (window-buffer (selected-window)))
          (when (equal? (buffer-name) "stale-tab.txt") (split-window-right)))
        (add-hook! 'find-file-hook tab-test-visit-hook)`);
    t.after(() => ev("(remove-hook! 'find-file-hook tab-test-visit-hook)"));
    const before = changes(), b = await call('tab-new', 'explicit-tab.txt');
    assert.equal(L.get('tab-test-visit-window'), originalWindow.buffer); assert.equal(E.current, b);
    assert.equal(b.text, 'explicit visit\n'); assert.equal(changes(), before + 1);
    ev('(tab-close)');
    await assert.rejects(async () => call('tab-new', 'stale-tab.txt'), { kind: 'stale-layout' });
    assert.deepEqual(Array.from(f.tabs), [original]); assert.equal(E.sel, originalWindow);
    assert.equal(E.current, originalWindow.buffer); assert.equal(Ed.windowList().length, 2);
    assert.equal(Ed.getBuffer('stale-tab.txt').text, 'open me but do not switch\n');
    ev('(tab-undo)'); assert.equal(E.current, b);
  });

  await t.test('parked views outside a narrowed region save and reopen at the accessible edge', t => {
    const f = frame(t), editing = f.tab, b = E.current;
    ev('(tab-new) (tab-position 1) (narrow-to-region 3 9)');
    f.setPoint(0); // External frame coordinates can still point before the narrowed view.
    ev('(tab-position 2) (layout-save "parked narrowing") (tab-close 1) (tab-undo)');
    assert.equal(f.tab, editing); assert.equal(E.current, b);
    assert.equal(ev('(point)'), 3); assert.equal(ev('(point-max)'), 9);
  });

  await t.test('minibuffer refusal allocates no empty buffer, consumes no closed tab and opens no file', async t => {
    const f = frame(t); ev('(tab-new)'); const closed = f.tab; ev('(tab-close)');
    Ed.feedKey('<cmd:tab-select>', true); await Ed.whenIdle(); assert.ok(f.mini);
    const buffers = Array.from(E.buffers), before = changes();
    for (const form of ['(tab-new)', '(tab-new "not-opened-during-prompt.txt")', '(tab-undo)'])
      assert.throws(() => ev(form), /minibuffer/i);
    assert.deepEqual(Array.from(E.buffers), buffers); assert.equal(changes(), before);
    const killed = closed.sel.buffer;
    await call('kill-buffer', killed); // Kill the selected buffer of the reopen target while the prompt owns input.
    Ed.feedKey('C-g', true); await Ed.whenIdle();
    ev('(tab-undo)'); assert.equal(f.tab, closed);
    assert.notEqual(E.current, killed); assert.ok(E.buffers.includes(E.current));
  });

  await t.test('a buffer-list hook can invalidate an empty tab without leaking its generated buffer', t => {
    const f = frame(t), original = f.tab, buffers = Array.from(E.buffers);
    ev(`(define (tab-test-during-allocation)
          (remove-hook! 'buffer-list-update-hook tab-test-during-allocation)
          (split-window-right))
        (add-hook! 'buffer-list-update-hook tab-test-during-allocation)`);
    assert.throws(() => ev('(tab-new)'), { kind: 'stale-layout' });
    assert.deepEqual(Array.from(f.tabs), [original]); assert.equal(Ed.windowList().length, 2);
    assert.deepEqual(Array.from(E.buffers), buffers);
  });

  await t.test('nested comparison close follows the repaired predecessor, not an adjacent tab or the closed stack', async t => {
    const f = frame(t), editing = f.tab, a = E.current, b = Ed.getBufferCreate('other comparison input');
    b.text = 'different\n';
    ev('(tab-new)'); const closed = f.tab; ev('(tab-close)');
    await call('diff-buffers', a, b); const middle = f.tab;
    await call('diff-buffers', a, b); const inner = f.tab;
    ev('(tab-new)'); const after = f.tab; ev('(tab-select 3)');
    const before = changes(); Ed.tabs.click(middle, 1);
    assert.equal(f.tab, inner); assert.equal(changes(), before + 1);
    await call('diff-close'); assert.equal(changes(), before + 2);
    assert.deepEqual(Array.from(f.tabs), [editing, after]); assert.equal(f.tab, editing);
    ev('(tab-undo)'); assert.equal(f.tab, closed);
  });
});
