import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) {
  const { Ed, L, EdHost } = freshFrame(mode), E = Ed.E;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const call = (name: string, ...args: unknown[]) => { L.resetOps(); return L.call(name, args); };
  const raw = (key: string, tabs: unknown[], selected = 0) => EdHost.storage.set('edwin:layout:layout-' + key,
    JSON.stringify({ version: 1, selected, tabs }));
  const leaf = (name: string, kind = 'buffer') => ({ buffer: { kind, name }, point: 99, start: 1, hscroll: 2, previous: [] });
  const tab = (root: unknown, selected = 0, name = 'restored') => ({ selected, root, name, history: [] });
  function setup(t: TestContext, cols = 80, rows = 24) {
    const b = Ed.getBufferCreate(t.name); b.text = 'abcde';
    const f = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols, rows }), draw() {} } });
    t.after(() => f.destroy()); return { b, f };
  }
  test(`${mode}: restore prunes unresolved identities and empty tabs, collapses splits and keeps the selected live leaf`, t => {
    const { b, f } = setup(t), other = Ed.getBufferCreate('other-' + mode), oldPath = '/ssh:example:/former';
    const moved = Ed.getBufferCreate(oldPath); moved.file = '/different';
    Ed.Store.set(oldPath, 'disk contents alone are not a live buffer');
    const missing = 'killed-' + mode, excluded = 'unrestorable excerpt'; Ed.getBufferCreate(excluded);
    raw('mixed', [tab(leaf(missing)), tab({ split: 'h', children: [leaf(oldPath, 'file'), leaf(other.name),
      { split: 'v', children: [leaf(excluded, 'excerpt'), leaf(b.name)] }] }, 3)], 1);
    const before = new Set(E.buffers);
    call('layout-restore', 'mixed');
    assert.equal(f.tabs.length, 1); assert.equal(f.tab.name, 'restored'); assert.equal(E.current, b);
    assert.equal(f.sel, Ed.windowList()[1]); assert.equal(b.pt, 5); assert.equal(Ed.viewStart(f.sel), 1); assert.equal(f.sel._hs, 2);
    assert.deepEqual(Array.from(Ed.windowList(), (w: Edwin) => w.buffer), [other, b]);
    assert.equal(f.wroot.dir, 'h'); assert.equal(f.wroot.children[1], f.sel);
    for (const name of [missing, oldPath, excluded]) assert.ok(E.echo.includes(name), E.echo);
    assert.deepEqual(new Set(E.buffers), before);
  });
  test(`${mode}: restore at a narrow width keeps a drawable split and reports every dropped pane`, t => {
    const { f } = setup(t, 3, 10), names = ['small-a', 'small-b', 'small-c', 'small-d']; names.forEach(n => Ed.getBufferCreate(n));
    raw('crowded', [tab({ split: 'h', children: names.map(n => leaf(n)) }, 3)]);
    call('layout-restore', 'crowded');
    const kept = Array.from(Ed.windowList(), (w: Edwin) => w.buffer.name);
    assert.equal(kept.length, 2); assert.equal(f.sel.buffer.name, 'small-d');
    for (const n of names) if (!kept.includes(n)) assert.ok(E.echo.includes(n), E.echo);
  });
  test(`${mode}: restoring no live leaves refuses without changing selection, points, or history`, t => {
    const { f, b } = setup(t); Ed.splitWindow(f.sel, 'below'); b.pt = 3;
    const root = f.wroot, selected = f.sel, tabs = f.tabs, history = f.tab.winHistory.slice(), buffers = Array.from(E.buffers);
    raw('absent', [tab(leaf('/gone/file', 'file')), tab(leaf('dead draft'))]);
    assert.throws(() => call('layout-restore', 'absent'), (e: Edwin) => e.kind === 'user-error' &&
      String(e.message).includes('/gone/file') && String(e.message).includes('dead draft'));
    assert.equal(f.tabs, tabs); assert.equal(f.wroot, root); assert.equal(f.sel, selected); assert.equal(b.pt, 3);
    assert.equal(E.current, b); assert.deepEqual(f.tab.winHistory, history); assert.deepEqual(Array.from(E.buffers), buffers);
  });
  test(`${mode}: a named save restores duplicate live file views, previous buffers, project, name, and point per pane`, t => {
    const { f, b } = setup(t); b.file = '/not-on-disk/' + mode; f.tab.project = '/work'; f.tab.name = 'writing';
    const prior = Ed.getBufferCreate('previous-' + mode), left = f.sel, right = Ed.splitWindow(left, 'right');
    left.prev = [prior]; left._hs = 3; left.start = 1; b.pt = 2; Ed.selectWindow(right); b.pt = 4;
    right.popup = true; f.tab.buffers = [b, prior];
    call('layout-save', 'metadata'); Ed.deleteOtherWindows(right); b.pt = 0; f.tab.name = 'replacement';
    call('layout-restore', 'metadata');
    assert.equal(f.tab.name, 'writing'); assert.equal(f.tab.project, '/work');
    const [a, z] = Ed.windowList(); assert.equal(f.sel, z); assert.equal(z.buffer, b); assert.equal(a.buffer, b);
    assert.equal(a.pt, 2); assert.equal(Ed.viewStart(a), 1); assert.equal(a._hs, 3); assert.equal(b.pt, 4); assert.equal(z.popup, true);
    assert.deepEqual(Array.from(a.prev), [prior]); assert.deepEqual(Array.from(f.tab.buffers), [b, prior]);
  });
  test(`${mode}: restore accepts bounded legacy data with 200 panes`, t => {
    const { b } = setup(t, 500, 20);
    raw('large', [tab({ split: 'h', children: Array.from({ length: 200 }, () => leaf(b.name)) }, 169)]);
    call('layout-restore', 'large'); assert.equal(Ed.windowList().length, 200); assert.equal(E.sel, Ed.windowList()[169]);
  });
  test(`${mode}: storage primitives refuse forged capture data before replacing an existing save`, t => {
    const { f, b } = setup(t); call('layout-save', 'intact');
    const key = 'edwin:layout:layout-intact', before = EdHost.storage.get(key), [token, plan] = call('frame-layout', f, 8);
    for (const [prim, args] of [['%saved-layout-names', [1]], ['%saved-layout-read', ['intact']],
      ['%saved-layout-write!', ['intact', token, 0]], ['%saved-layout-read', ['intact', {}]],
      ['%saved-layout-write!', ['intact', token, 0, [[0, 0, [false, b, 1, 1, false]]]]],
      ['%saved-layout-write!', ['intact', token, -1, plan[2]]],
      ['%saved-layout-write!', [String.fromCharCode(0xd800), token, 0, plan[2]]]] as const) {
      assert.throws(() => call(prim, ...args)); assert.equal(EdHost.storage.get(key), before);
    }
  });
  test(`${mode}: saving refuses oversized and reordered caller snapshots without walking their trees`, async t => {
    const { f, b } = setup(t), other = Ed.getBufferCreate('comparison target'); other.text = 'compare';
    await call('diff-buffers', b, other);
    const [token, p] = call('frame-layout', f, 8);
    const huge = Array(1025).fill(p[2][0]);
    Object.defineProperty(huge, 1, { get() { assert.fail('visited oversized caller vector'); } });
    for (const tabs of [huge, [...p[2]].reverse()]) {
      assert.throws(() => call('layout-save', 'forged', [token, [1, 0, tabs, false]]),
        (e: Edwin) => ['invalid-layout', 'wrong-type-argument', 'layout-limit'].includes(e.kind));
      assert.equal(EdHost.storage.get('edwin:layout:layout-forged'), null);
    }
  });
  test(`${mode}: revisiting the original frame does not authorize an earlier layout picker`, async t => {
    const { f, b } = setup(t), other = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 40, rows: 20 }), draw() {} } });
    t.after(() => other.destroy()); Ed.selectFrame(f);
    raw('picker', [tab(leaf(b.name))]); const root = f.wroot;
    const key = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };
    await key('<cmd:layout-restore>'); assert.match(E.mini.prompt, /Restore layout/);
    Ed.selectFrame(other); Ed.selectFrame(f);
    for (const k of 'picker') await key(k);
    await key('RET'); assert.equal(E.mini, null); assert.equal(f.wroot, root);
    assert.match(E.echo, /changed|stale/i);
  });
  for (const existing of [false, true]) test(`${mode}: a selected legacy target replaced during the picker (${existing ? 'renamed' : 'created'}) cannot be installed`, async t => {
    const { f, b } = setup(t), gone = Ed.getBufferCreate('picker-doomed-' + mode), root = f.wroot;
    const alternate = existing && Ed.getBufferCreate('alternate');
    raw('doomed', [tab(leaf(gone.name))]); b.pt = 3;
    const key = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };
    await key('<cmd:layout-restore>'); assert.match(E.mini.prompt, /Restore layout/);
    for (const k of 'doomed') await key(k);
    call('kill-buffer', gone);
    if (alternate) L.evalText(`(with-current-buffer "alternate" (rename-buffer ${JSON.stringify(gone.name)}))`);
    const impostor = alternate || Ed.getBufferCreate(gone.name);
    assert.equal(Ed.getBuffer(gone.name), impostor); await key('RET');
    assert.ok(f.wroot === root, 'picker installed the replacement buffer'); assert.equal(E.current, b); assert.equal(b.pt, 3);
    assert.notEqual(f.sel.buffer, impostor);
    assert.ok(!E.buffers.includes(gone)); assert.ok(E.echo.includes(gone.name), E.echo);
  });
  test(`${mode}: a different runtime cannot resolve a private draft even with identical name and numeric ID`, async () => {
    const [a, b] = [freshFrame(mode), freshFrame(mode)], key = 'edwin:layout:layout-foreign';
    const drafts = [];
    for (const ctx of [a, b]) {
      ctx.Ed.boot({ host: ctx.EdHost }); await ctx.Ed.whenIdle();
      const draft = ctx.Ed.getBufferCreate('foreign draft'); drafts.push(draft);
      ctx.Ed.setWindowBuffer(draft); ctx.L.call('layout-save', ['foreign']);
    }
    assert.equal(drafts[0].id, drafts[1].id);
    b.EdHost.storage.set(key, a.EdHost.storage.get(key)); const scratch = b.Ed.getBuffer('*scratch*'); b.Ed.setWindowBuffer(scratch);
    assert.throws(() => b.L.call('layout-restore', ['foreign']), /foreign draft/);
    assert.equal(b.Ed.E.current, scratch);
  });
  for (const where of ['pane', 'previous', 'history']) test(`${mode}: restore refuses a retargeted file in ${where} before publication`, t => {
    const { f, b } = setup(t), file = Ed.getBufferCreate('retarget-' + where + mode), path = '/original/' + file.name;
    Ed.retargetLocalFile(file, path);
    const ref = { kind: 'file', name: path }, root = where === 'pane' ? leaf(path, 'file') : leaf(b.name);
    raw('retarget', [{ ...tab({ ...root, previous: where === 'previous' ? [ref] : [] }), history: where === 'history' ? [ref] : [] }]);
    const [token] = call('saved-layout--capture'), data = call('%saved-layout-read', 'retarget', token), tree = f.wroot;
    Ed.retargetLocalFile(file, '/changed');
    assert.throws(() => call('saved-layout--install', token, data), /original\//);
    assert.equal(f.wroot, tree); assert.equal(E.current, b);
  });
  test(`${mode}: a current-process save keeps the identity of a private draft, not its reused name`, t => {
    const { f, b } = setup(t), gone = Ed.getBufferCreate('reused private name-' + mode), name = gone.name;
    Ed.setWindowBuffer(gone); call('layout-save', 'saved-draft');
    Ed.setWindowBuffer(b); call('kill-buffer', gone);
    const next = Ed.getBufferCreate(name); next.text = 'not the saved draft';
    const selected = f.sel;
    assert.throws(() => call('layout-restore', 'saved-draft'), /reused private name/);
    assert.equal(f.sel, selected); assert.equal(E.current, b);
  });
  for (const action of ['split', 'select', 'save']) test(`${mode}: refused session survives idle suspend until a user ${action}`, async t => {
    const { f } = setup(t), side = action === 'select' && Ed.splitWindow(f.sel, 'right');
    const key = 'edwin:layout:session-local', original = JSON.stringify({ version: 1, selected: 0, tabs: [tab(leaf('/missing', 'file'))] });
    L.set('layout-restore-last-session', true); t.after(() => L.set('layout-restore-last-session', false));
    EdHost.storage.set(key, original); assert.equal(await Ed.layouts.start(), false);
    Ed.feedKey('<cmd:forward-char>', true); await Ed.whenIdle();
    EdHost.suspend(); assert.equal(EdHost.storage.get(key), original);
    if (action === 'save') call('layout-save', 'keep-this');
    else if (side) Ed.selectWindow(side); // A model pointer selection, outside command dispatch.
    else call('split-window-right');
    EdHost.suspend();
    const saved = JSON.parse(EdHost.storage.get(key));
    assert.equal(saved.tabs[0].root.split ?? null, action === 'save' ? null : 'h');
    assert.equal(saved.tabs[0].selected, action === 'select' ? 1 : 0);
    assert.equal(saved.version, 2);
  });
  test(`${mode}: a primary session labeled for a different source isn't overwritten on exit`, async t => {
    setup(t); const key = 'edwin:layout:session-local';
    const text = JSON.stringify({ version: 1, source: 'other', selected: 0, tabs: [tab(leaf('*scratch*'))] });
    EdHost.storage.set(key, text); L.set('layout-restore-last-session', true);
    t.after(() => L.set('layout-restore-last-session', false));
    assert.equal(await Ed.layouts.start(), false); EdHost.suspend(); assert.equal(EdHost.storage.get(key), text);
  });
  test(`${mode}: suspend and synchronous session restore isolate owners and prune unavailable buffers`, async t => {
    const { f, b } = setup(t), vanished = Ed.getBufferCreate('lost session-' + mode), right = Ed.splitWindow(f.sel, 'right');
    Ed.setWindowBuffer(vanished, right); f.tab.name = 'from owner A';
    L.set('layout-restore-last-session', true); t.after(() => L.set('layout-restore-last-session', false));
    await Ed.layouts.start('owner-a', false); EdHost.suspend(); call('kill-buffer', vanished);
    const old = f.wroot; f.tab.name = 'current';
    assert.equal(await Ed.layouts.start('owner-b'), false); assert.equal(f.wroot, old);
    assert.equal(await Ed.layouts.start('owner-a'), true); assert.equal(f.wroot, f.sel); assert.equal(f.sel.buffer, b);
    assert.equal(f.tab.name, 'from owner A'); assert.ok(E.echo.includes(vanished.name));
  });
}
