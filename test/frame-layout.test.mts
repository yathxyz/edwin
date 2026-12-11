import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`frame layout transactions (${mode})`, async t => {
  const { Ed, L, EdHost } = freshFrame(mode), E = Ed.E;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  assert.equal(L.S.mode, mode);
  L.evalText(`(define layout-test-changes 0)
    (define layout-test-visits 0)
    (add-hook! 'window-configuration-change-hook (lambda () (set! layout-test-changes (+ layout-test-changes 1))))
    (add-hook! 'find-file-hook (lambda () (set! layout-test-visits (+ layout-test-visits 1))))
    (define (layout-test-refusal proc . args)
      (guard (e ((condition? e) (symbol->string (error-kind e)))) (apply proc args) #f))`);
  const call = (name: string, ...args: Edwin[]) => { L.resetOps(); return L.call(name, args); };
  const capture = (f: Edwin, limit = 32) => call('frame-layout', f, limit);
  const apply = (token: Edwin, plan: Edwin) => call('frame-layout-apply!', token, plan);
  const leaf = (win: Edwin, buf: Edwin, point = 1, start = 1, popup = false) => [win, buf, point, start, popup];
  const plan = (root: Edwin, selected = 0) => [1, 0, [[0, selected, root]], false];
  const names = new Map<object, number>();
  const id = (obj: Edwin) => { if (!obj) return null; if (!names.has(obj)) names.set(obj, names.size + 1); return names.get(obj); };
  const node = (n: Edwin): unknown => n.children ? [id(n), n.dir, n.children.map(node)] :
    [id(n), id(n.parent), id(n.buffer), n.pt, n.start, n.popup, n.dedicated, n.prev.map(id)];
  const state = () => ({
    selected: [id(E.frame), id(E.sel), id(E.current)],
    buffers: E.buffers.map((b: Edwin) => [id(b), b.name, b.pt, b.ver, b.modified]),
    frames: [E.implicit, ...E.frames].map(f => [id(f), f.tabIndex,
      f.closedTabs.map((x: Edwin) => [id(x.tab), x.index]), f.tabs.map((tab: Edwin) =>
        [id(tab), id(tab.sel), tab.wroot && node(tab.wroot), tab.name, tab.project, tab.buffers.map(id), tab.winHistory.map(id), tab.winFuture.map(id)])]),
    changes: L.get('layout-test-changes'), visits: L.get('layout-test-visits'),
  });
  function refuse(proc: string, args: Edwin[], kinds: string[], why: string) {
    const before = state(), got = call('layout-test-refusal', L.get(proc), ...args);
    assert.ok(kinds.includes(got), `${why}: expected ${kinds.join(' or ')}, got ${got}`);
    assert.deepEqual(state(), before, `${why}: refusal changed editor state`);
  }
  const frame = (t: TestContext, name: string) => {
    const b = Ed.getBufferCreate(name); b.text = 'first line\nsecond line\nthird line\n';
    const f = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    t.after(() => f.destroy()); return f;
  };
  const invalid = ['invalid-layout', 'wrong-type-argument'];
  const bounded = ['layout-limit', 'invalid-layout'];

  await t.test('arity, limit, frame and token authority', t => {
    const [implicit, implicitPlan] = capture(false, 2);
    assert.equal(implicitPlan[2][0][2][0], E.sel);
    const f = frame(t, 'frame authority'), [token, p] = capture(f, 2);
    for (const [proc, args] of [['frame-layout', []], ['frame-layout', [f]], ['frame-layout', [f, 2, 0]],
      ['frame-layout-apply!', []], ['frame-layout-apply!', [token]], ['frame-layout-apply!', [token, p, 0]]] as const)
      refuse(proc, [...args], ['wrong-number-of-arguments'], proc + ' ' + args.length);
    for (const limit of [0, -1, 1, 1025, 2.5, '2', false])
      refuse('frame-layout', [f, limit], ['layout-limit', 'wrong-type-argument', 'range-error'], `limit ${limit}`);
    for (const arg of [false, f.sel, [f.id]])
      refuse('frame-layout', [arg, 2], ['wrong-type-argument', 'stale-layout'], 'not a live frame');
    for (const forged of [f, [token], p, false])
      refuse('frame-layout-apply!', [forged, p], ['wrong-type-argument', 'invalid-layout'], 'not a capture token');
    refuse('frame-layout-apply!', [implicit, implicitPlan], ['stale-layout'], 'implicit token with explicit frame');
    f.destroy();
    refuse('frame-layout', [f, 2], ['stale-layout', 'wrong-type-argument'], 'destroyed frame');
    refuse('frame-layout-apply!', [token, p], ['stale-layout'], 'destroyed token owner');
  });

  await t.test('plan syntax, liveness and limits; even late failures leave both winner branches and all views alone', async t => {
    const f = frame(t, 'validating plans'), b = E.current;
    Ed.splitWindow(null, 'right'); Ed.splitWindow(null, 'below');
    await call('winner-undo'); // Nonempty past AND future. A failed operation may advance neither.
    assert.ok(f.tab.winHistory.length && f.tab.winFuture.length);
    const [left, right] = Ed.windowList(), other = Ed.getBufferCreate('other destination'); other.text = 'other\nbuffer\n';
    const gone = Ed.getBufferCreate('doomed destination');
    await call('kill-buffer', gone);
    const sameName = Ed.getBufferCreate('doomed destination');
    assert.notEqual(sameName, gone);
    const [token] = capture(f, 5), x = leaf(left, other, 5, 2, true), y = leaf(right, b);
    const split = (last: Edwin) => ['v', [x, last]], good = plan(split(y), 1);
    const bad = (value: Edwin, why: string, kinds = invalid) => refuse('frame-layout-apply!', [token, value], kinds, why);
    for (const [value, why] of [[false, 'not a vector'], [[2, ...good.slice(1)], 'unknown version'],
      [good.slice(0, 3), 'short plan'], [[...good, 9], 'long plan'], [[1, 1, good[2], false], 'active tab out of range'],
      [[1, 0.5, good[2], false], 'fractional active tab'], [[1, 0, [], false], 'no tabs'],
      [[1, 0, [[2, 0, x]], false], 'tab origin out of range'], [[1, 0, [[0, 0, x], [0, 0, y]], false], 'duplicate origin'],
      [plan(split(y), 2), 'selected leaf out of range'], [plan(split(y), -1), 'negative selection'],
      [plan(['x', [x, y]]), 'unknown split direction'], [plan(['h', [x]]), 'unary split'],
      [plan(split(x)), 'duplicate window'], [[1, 0, [[0, 0, x], [false, 0, x]], false], 'window in two tabs'],
      [plan(split(leaf([right.id], b))), 'forged window'], [plan(split(leaf(right, [b.name]))), 'forged buffer'],
      [plan(split(leaf(right, gone))), 'dead buffer even when a live one has its name'],
      [plan(split([...y.slice(0, 4), 1])), 'non-boolean popup'], [[...good.slice(0, 3), ['history']], 'forged receipt']] as const)
      bad(value, why);
    const deadWindow = Ed.splitWindow(right, 'below'); Ed.deleteWindow(deadWindow);
    const [now] = capture(f, 5);
    refuse('frame-layout-apply!', [now, plan(split(leaf(deadWindow, b)))], invalid, 'deleted window');
    const [current] = capture(f, 5);
    for (const at of [0, b.text.length + 2, 1.5, '1']) for (const field of [2, 3]) {
      const target = y.slice(); target[field] = at;
      refuse('frame-layout-apply!', [current, plan(split(target))], [...invalid, 'range-error'], `leaf field ${field}: ${at}`);
    }
    const path = 'do-not-visit-layout.txt'; Ed.Store.set(path, 'exists on disk');
    refuse('frame-layout-apply!', [current, plan(split(leaf(right, path)))], invalid, 'path is not a buffer handle');
    assert.equal(Ed.getBuffer(path), null);
    const fresh = () => leaf(false, b);
    const cyclic: Edwin = ['h', [x, false]]; cyclic[1][1] = cyclic;
    refuse('frame-layout-apply!', [current, plan(cyclic)], bounded, 'cyclic tree');
    refuse('frame-layout-apply!', [current, plan(['h', [x, y, fresh(), fresh(), fresh()]])], bounded, 'token limit includes tab');
    const [max] = capture(f, 1024);
    let deep = x; for (let i = 0; i < 66; i++) deep = ['v', [deep, fresh()]];
    refuse('frame-layout-apply!', [max, plan(deep)], bounded, 'tree too deep but within leaf budget');
    refuse('frame-layout-apply!', [max, plan(['h', Array.from({ length: 1024 }, fresh)])], bounded, '1024 leaves plus tab');
  });

  await t.test('tokens detect hidden rebinding, selection, split identity and an identical looking replacement window', async t => {
    const f = frame(t, 'stale layouts'), left = E.sel, right = Ed.splitWindow(left, 'right');
    await call('tab-new');
    const stale = (snap: Edwin, why: string) => refuse('frame-layout-apply!', snap, ['stale-layout'], why);
    const hidden = f.tabs[0]; let snap = capture(f);
    Ed.setWindowBuffer(Ed.getBufferCreate('rebound in background'), right); stale(snap, 'hidden buffer changed');
    snap = capture(f); hidden.sel = right; stale(snap, 'hidden selected leaf changed');
    snap = capture(f); await call('tab-select', 1); stale(snap, 'selected tab changed');
    snap = capture(f); Ed.selectWindow(left); stale(snap, 'visible selected leaf changed');
    snap = capture(f); hidden.wroot = new Ed.Split('h', [left, right]); stale(snap, 'identical replacement split');
    snap = capture(f); const identical = new Ed.Window(right.buffer); identical.parent = hidden.wroot;
    hidden.wroot.children[1] = identical; stale(snap, 'identical replacement leaf');
    snap = capture(f); hidden.wroot.dir = 'v'; stale(snap, 'same leaves but other split axis');
  });

  await t.test('cannot remove or rebind a dedicated leaf even in a hidden tab', async t => {
    const f = frame(t, 'dedication'), protectedWindow = E.sel;
    protectedWindow.dedicated = true; await call('tab-new');
    const [token, p] = capture(f), tab = p[2][1];
    refuse('frame-layout-apply!', [token, [1, 0, [tab], false]], ['dedicated-window'], 'drop dedicated tab');
    refuse('frame-layout-apply!', [token, [1, 1, [[0, 0, leaf(protectedWindow, E.current)], tab], false]],
      ['dedicated-window'], 'rebind hidden dedicated window');
  });

  await t.test('layout metadata and stack operations validate before dropping the old tree', async t => {
    const f = frame(t, 'metadata'), b = E.current;
    await call('tab-new'); await call('tab-close');
    const [token, p] = capture(f);
    for (const [tabInfo, info] of [
      [[42, false, []], [0, []]], [[false, true, []], [0, []]], [[false, false, [b.name]], [0, []]],
      [[false, false, []], [-1, []]], [[false, false, []], [0, Array(21).fill(b)]],
    ]) refuse('frame-layout-apply!', [token, [1, 0, [[false, 0, [...leaf(false, b), info], tabInfo]], L.intern('replace')]], invalid, 'bad metadata');
    for (const intent of ['close', 'replace']) refuse('frame-layout-apply!', [token, [...p.slice(0, 3), L.intern(intent)]], invalid, 'no tabs removed');
    const [, closedSpec] = call('%layout-closed-tab', token), [fresh] = capture(f);
    refuse('frame-layout-apply!', [fresh, [1, 1, [...p[2], closedSpec], false]], invalid, 'closed tab not pinned on new token');
    const old = f.closedTabs.at(-1).tab.sel;
    old.pt++;
    refuse('frame-layout-apply!', [token, [1, 1, [...p[2], closedSpec], false]], ['stale-layout'], 'closed point changed');
    const [now] = capture(f), tabInfo = ['Work', '/project', [b]], info = [13, [b]];
    apply(now, [1, 0, [[false, 0, [...leaf(false, b), info], tabInfo]], L.intern('replace')]);
    assert.equal(f.tab.name, 'Work'); assert.equal(f.tab.project, '/project'); assert.equal(f.tab.buffers[0], b);
    assert.equal(E.sel._hs, 13); assert.equal(E.sel.prev[0], b); assert.equal(f.closedTabs.length, 0);
  });

  await t.test('a resize between planning and restore refuses the stale dimensions', t => {
    const f = frame(t, 'resize'), [token, p] = capture(f);
    assert.deepEqual(Array.from(call('%layout-room', token, 1)), [80, 23]);
    f.backend.size = () => ({ cols: 4, rows: 4 });
    refuse('frame-layout-apply!', [token, p], ['stale-layout'], 'changed frame dimensions');
  });

  await t.test('one swap reorders tabs, selects a new leaf, preserves other identities and notifies once before returning', async t => {
    const f = frame(t, 'first arrangement'), first = E.sel, b = E.current;
    await call('tab-rename', 'First'); b.pt = 3; first.start = 2;
    const sibling = Ed.splitWindow(first, 'right'); sibling.pt = 5; sibling.start = 4;
    await call('tab-new'); await call('tab-rename', 'Second');
    const second = E.sel, secondBuffer = E.current; secondBuffer.text = 'second\n';
    refuse('frame-layout', [f, 4], ['layout-limit'], 'two tabs plus three leaves');
    const [token, p] = capture(f, 8);
    assert.equal(p[0], 1); assert.equal(p[1], 1); assert.equal(p[3], false);
    const [a, z] = p[2]; assert.equal(a[0], 0); assert.equal(a[1], 0); assert.equal(a[2][0], 'h');
    assert.equal(a[2][1][0][0], first); assert.equal(a[2][1][0][1], b);
    assert.deepEqual(Array.from(a[2][1][1].slice(2)), [6, 5, false]); assert.equal(z[2][0], second);
    const next = [1, 2, [z, a, [false, 1, ['v', [leaf(false, secondBuffer, 3), leaf(false, b, 13, 12, true)]]]], false];
    const changes = () => L.get('layout-test-changes'), before = changes(), visits = L.get('layout-test-visits');
    apply(token, next);
    assert.equal(changes(), before + 1); assert.equal(f.tabIndex, 2);
    assert.equal(f.tabs[0].name, 'Second'); assert.equal(f.tabs[0].sel, second);
    assert.equal(f.tabs[1].name, 'First'); assert.equal(f.tabs[1].sel, first);
    assert.equal(f.tabs[1].wroot.children[1], sibling);
    const [other, selected] = Ed.windowList(); assert.equal(f.wroot.dir, 'v');
    assert.notEqual(other, second); assert.notEqual(selected, first); assert.notEqual(selected, sibling);
    assert.equal(E.sel, selected); assert.equal(E.current, b); assert.equal(b.pt, 12);
    assert.equal(selected.start, 11); assert.equal(selected.popup, true); assert.equal(other.pt, 2);
    const [again, after] = capture(f), count = changes();
    after[2][2][2][0] = 'h'; after[2][2][1] = 0;
    L.set('layout-test-token', again); L.set('layout-test-plan', after);
    L.evalText('(define-command (layout-test-swap) (interactive) (frame-layout-apply! layout-test-token layout-test-plan))');
    Ed.feedKey('<cmd:layout-test-swap>', true); await Ed.whenIdle();
    assert.equal(E.sel, other); assert.equal(f.wroot.dir, 'h'); assert.equal(changes(), count + 1, 'not once in apply and again in dispatch');
    assert.equal(L.get('layout-test-visits'), visits);
  });

  await t.test('winner preserves the displayed subrow, not just its logical line', async t => {
    const f = frame(t, 'wrapped layout'), b = E.current;
    b.text = 'x'.repeat(8000);
    L.evalText('(set! display-line-numbers #f) (visual-line-mode 1)');
    b.pt = 6000; Ed.render();
    const top = E.sel._wrapStart.gap;
    assert.ok(top > 0);
    assert.equal(capture(f)[1][2][0][2][3], top + 1);
    Ed.splitWindow(E.sel, 'below');
    b.pt = 0; Ed.render();
    await call('winner-undo');
    assert.equal(call('window-text-start', call('capture-buffer-edit-target')), top + 1);
    Ed.render();
    assert.equal(E.sel._wrapStart.gap, top);
  });
});
