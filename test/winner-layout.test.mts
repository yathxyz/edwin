import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Edwin } from './headless.mts';
import { freshFrame } from './frame-runtime.mts';

function fixture(mode: 'direct' | 'gen') {
  const { Ed, L, EdHost } = freshFrame(mode), E = Ed.E;
  Ed.boot({ host: EdHost });
  const call = (name: string, ...args: unknown[]) => { L.resetOps(); return L.call(name, args); };
  const ev = (src: string) => { L.resetOps(); return L.evalText(src); };
  const key = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };
  return { Ed, E, L, call, ev, key };
}

for (const mode of ['direct', 'gen'] as const) {
  const { Ed, E, L, call, ev, key } = fixture(mode);
  await Ed.whenIdle();
  function setup(t: TestContext) {
    const b = Ed.getBufferCreate(t.name);
    b.text = 'first\nsecond\nthird\nfourth\nfifth\n';
    const f = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    t.after(() => f.destroy());
    return b;
  }
  function stage() {
    const [token, plan] = call('frame-layout', E.frame, 1024);
    const [selected, root, receipt] = call('%layout-history-entry', token, L.intern('undo'));
    const tab = plan[2][plan[1]];
    tab[1] = selected; tab[2] = root; plan[3] = receipt;
    return { token, plan, tab };
  }
  function views() {
    return Ed.windowList().map((w: Edwin) => [w.buffer.name, w === E.sel, w === E.sel ? w.buffer.pt : w.pt, w.start, w.popup]);
  }
  function unchanged() {
    const { root, sel, current } = E, before = views(), back = [...E.winHistory], forward = [...E.winFuture];
    return () => {
      assert.equal(E.root, root); assert.equal(E.sel, sel); assert.equal(E.current, current);
      assert.deepEqual(views(), before);
      assert.equal(E.winHistory.length, back.length); assert.equal(E.winFuture.length, forward.length);
      back.forEach((v, i) => assert.equal(E.winHistory[i], v)); forward.forEach((v, i) => assert.equal(E.winFuture[i], v));
    };
  }
  function unchangedBy(action: () => unknown, kind?: string) {
    const check = unchanged();
    if (kind) assert.throws(action, { kind }); else assert.throws(action);
    check();
  }

  test(`${mode}: winner round-trips the selected leaf, independent points, starts and popup`, t => {
    const b = setup(t);
    const left = E.sel, right = Ed.splitWindow(left, 'right');
    b.pt = 8; left.start = 6; Ed.selectWindow(right);
    right.popup = true; right.start = 13; b.pt = 19;
    const two = views();
    Ed.deleteOtherWindows(left);
    b.pt = 29; E.sel.start = 26;
    const one = views();
    ev('(winner-undo)');
    assert.deepEqual(views(), two);
    ev('(winner-redo)');
    assert.deepEqual(views(), one);
  });

  test(`${mode}: winner keeps surviving dedicated panes but cannot remove or rebind one`, t => {
    const b = setup(t), left = E.sel;
    Ed.splitWindow(left, 'right'); left.dedicated = true;
    ev('(winner-undo)');
    assert.equal(E.sel, left); assert.equal(E.sel.buffer, b); assert.equal(E.sel.dedicated, true);
    ev('(winner-redo)');
    const [survivor, right] = Ed.windowList();
    assert.equal(survivor, left); assert.equal(survivor.dedicated, true);
    right.dedicated = true;
    unchangedBy(() => ev('(winner-undo)'), 'dedicated-window'); // Would remove right.
    right.dedicated = left.dedicated = false;
    Ed.setWindowBuffer(Ed.getBufferCreate('replacement on left'), left); left.dedicated = true;
    unchangedBy(() => ev('(winner-undo)'), 'dedicated-window'); // Would switch left back to b.
  });

  test(`${mode}: new tabs have neither direction of history; navigation retains both stacks per tab`, t => {
    setup(t);
    ev('(split-window-right) (split-window-below) (winner-undo)');
    assert.equal(Ed.windowList().length, 2);
    ev('(tab-new)');
    assert.throws(() => ev('(winner-undo)'), /No earlier window configuration/);
    assert.throws(() => ev('(winner-redo)'), /No later window configuration/);
    ev('(split-window-below) (winner-undo) (tab-previous) (winner-redo)');
    assert.equal(Ed.windowList().length, 3);
    ev('(winner-undo) (winner-undo)');
    assert.equal(Ed.windowList().length, 1);
    ev('(tab-next) (winner-redo)');
    assert.equal(Ed.windowList().length, 2);
  });

  test(`${mode}: an authentic history receipt cannot move the stacks for another layout or token`, t => {
    setup(t);
    ev('(split-window-right) (split-window-below) (split-window-right) (winner-undo)');
    for (const tamper of ['point', 'selection', 'replace survivor', 'different token', 'forged receipt']) {
      const { token, plan, tab } = stage();
      let dest = token;
      if (tamper === 'point') tab[2][1][0][2] = 4;
      if (tamper === 'selection') tab[1] = 1 - tab[1];
      if (tamper === 'replace survivor') tab[2][1][0][0] = false;
      if (tamper === 'different token') [dest] = call('frame-layout', E.frame, 1024);
      if (tamper === 'forged receipt') plan[3] = [];
      unchangedBy(() => call('frame-layout-apply!', dest, plan));
    }
    ev('(winner-redo)'); assert.equal(Ed.windowList().length, 4);
    ev('(winner-undo) (winner-undo)'); assert.equal(Ed.windowList().length, 2);
    const { token, plan } = stage();
    Ed.saveWinConfig(); // Different top entry, identical live tree.
    unchangedBy(() => call('frame-layout-apply!', token, plan));
  });

  test(`${mode}: history lookup checks token, direction, exact arity, and the proposed layout's bound`, t => {
    setup(t);
    ev('(split-window-right) (delete-other-windows)');
    const [small] = call('frame-layout', E.frame, 2), [token] = call('frame-layout', E.frame, 3), undo = L.intern('undo');
    for (const args of [[small, undo], [false, undo], [token, 'undo'], [token], [token, undo, 1]])
      unchangedBy(() => call('%layout-history-entry', ...args));
    ev('(winner-undo)'); assert.equal(Ed.windowList().length, 2);
  });

  test(`${mode}: winner clamps historical positions after narrowing and bounds deep history trees`, t => {
    const b = setup(t);
    b.pt = 29; E.sel.start = 26;
    ev('(split-window-right) (narrow-to-region 5 10) (winner-undo)');
    assert.equal(b.pt, 9); assert.equal(Ed.viewStart(E.sel), 9);
    let w = E.sel;
    for (let i = 0; i < 66; i++) w = Ed.splitWindow(w, i % 2 ? 'right' : 'below');
    Ed.deleteOtherWindows(E.sel);
    unchangedBy(() => ev('(winner-undo)'));
  });

  for (const command of ['set-window-buffer', 'display-buffer', 'pop-to-buffer']) {
    test(`${mode}: ${command} refuses a killed snapshot buffer without changing the layout`, t => {
      setup(t);
      const [, plan] = call('frame-layout', E.frame, 1024), dead = plan[2][0][2][1];
      call('kill-buffer', dead); Ed.getBufferCreate(dead.name); // The name is live again, not the handle.
      unchangedBy(() => call(command, ...(command === 'set-window-buffer' ? [E.sel, dead] : [dead])));
    });
  }
  test(`${mode}: set-window-buffer requires its window`, t => {
    setup(t); const other = Ed.getBufferCreate(`invalid window target ${mode}`);
    unchangedBy(() => call('set-window-buffer', false, other), 'wrong-type-argument');
  });
  test(`${mode}: display respects dedication without breaking kill of a dedicated buffer`, t => {
    const b = setup(t), other = Ed.getBufferCreate(`dedication target ${mode}`);
    E.sel.dedicated = true;
    unchangedBy(() => call('set-window-buffer', E.sel, other), 'dedicated-window');
    const w = Ed.splitWindow(E.sel, 'right'); w.dedicated = true;
    call('display-buffer', other); assert.equal(w.buffer, b);
    call('kill-buffer', b);
    assert.ok(E.buffers.includes(E.sel.buffer)); // Killing the dedicated view still replaces it.
  });
  test(`${mode}: a killed initial buffer cannot create a frame`, t => {
    const b = setup(t), frames = E.frames.slice(); call('kill-buffer', b);
    unchangedBy(() => Ed.makeFrame(null, { buffer: b, backend: E.frame.backend }));
    assert.deepEqual(E.frames, frames);
  });
  test(`${mode}: popup kill leaves Winner undo usable and reports the skipped buffer`, t => {
    const b = setup(t), doomed = Ed.getBufferCreate(`doomed popup ${mode}`);
    call('pop-to-buffer', doomed);
    call('kill-buffer', doomed); Ed.getBufferCreate(doomed.name);
    assert.equal(Ed.windowList().length, 1);
    ev('(winner-undo)');
    assert.equal(Ed.windowList().length, 2);
    assert.ok(Ed.windowList().every((w: Edwin) => w.buffer === b));
    assert.ok(E.echo.includes(doomed.name), E.echo);
    ev('(winner-redo)'); assert.equal(Ed.windowList().length, 1);
  });
  test(`${mode}: Winner reads and verifies a startup history handle against current membership`, async t => {
    const { Ed, L, EdHost } = freshFrame(mode), stale = Ed.getBufferCreate('early frame');
    const f = Ed.makeFrame(null, { buffer: stale, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    t.after(() => f.destroy());
    Ed.splitWindow(f.sel, 'right'); Ed.boot({ host: EdHost }); await Ed.whenIdle();
    assert.equal(Ed.getBuffer(stale.name), null); // Boot replaced the list without killing this object.
    const live = f.sel.buffer;
    L.resetOps(); L.evalText('(winner-undo)');
    assert.equal(f.sel.buffer, live); assert.ok(f.echo.includes(stale.name));
  });

  test(`${mode}: killing the history target's selected buffer during a minibuffer prompt cannot install it or consume history`, async t => {
    const doomed = setup(t);
    const other = Ed.getBufferCreate(`surviving ${mode}`); other.text = 'unaffected';
    const right = Ed.splitWindow(E.sel, 'right');
    Ed.setWindowBuffer(other, right); Ed.setWindowBuffer(other, E.sel);
    ev('(split-window-below) (winner-undo)'); // Undo target: one window on doomed. Redo target: three on other.
    const { token, plan } = stage();
    L.set('winner-test-captured', [token, plan]);
    ev(`(define-command (winner-test-restore answer)
          (interactive "sRestore captured layout: ")
          (frame-layout-apply! (vector-ref winner-test-captured 0) (vector-ref winner-test-captured 1)))`);
    const check = unchanged();
    await key('<cmd:winner-test-restore>'); assert.equal(E.mini?.prompt, 'Restore captured layout: ');
    await call('kill-buffer', doomed);
    assert.equal(Ed.getBuffer(doomed.name), null);
    await key('RET'); assert.equal(E.mini, null);
    assert.match(E.echo, /layout|buffer/i);
    check();
    ev('(winner-redo)');
    assert.equal(Ed.windowList().length, 3);
    assert.ok(Ed.windowList().every((w: Edwin) => w.buffer === other));
    ev('(winner-undo) (winner-undo)'); // Fresh lookup substitutes the surviving buffer in the dead slot.
    assert.equal(Ed.windowList().length, 1); assert.equal(E.current, other);
  });
}
