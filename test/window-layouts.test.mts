/// <reference path="../src/project-grep.d.ts" />
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

const { Ed, E, L, host, keys, type, eval: ev } = await startEdwin({ workers: false, mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const scratch = Ed.getBuffer('*scratch*');
function modelFrame(cols = 80, rows = 20) {
  const size = { cols, rows };
  let model: Edwin;
  const frame = Ed.makeFrame(null, { buffer: scratch, backend: { size: () => size, draw: (m: Edwin) => { model = m; } } });
  frame.focused = true;
  return { frame, size, draw: () => { Ed.render(); return model; } };
}
const row = (m: Edwin, y: number) => m.lines[y].map((s: { text: string }) => s.text).join('');
const call = (name: string, ...args: unknown[]) => { L.resetOps(); return L.call(name, args); };
const ex = async (command: string) => { await keys(':'); await type(command); await keys('RET'); };

test('the Evil and Emacs key families act on whole tabs, including reopen and order', async t => {
  const { frame } = modelFrame();
  t.after(() => frame.destroy());
  Ed.Store.set('keys-tab.txt', 'file opened by :tabnew\n');
  const original = Ed.getBufferCreate('first-tab'); original.text = 'abcdef';
  Ed.setWindowBuffer(original); original.pt = 3;
  const split = Ed.splitWindow(null, 'right'); Ed.selectWindow(split);
  original.pt = 5;
  await keys('ESC');
  await ex('tabnew keys-tab.txt');
  assert.equal(E.current.text, 'file opened by :tabnew\n');
  const file = E.current;
  assert.equal(Ed.windowList().length, 1);
  await keys('g T');
  assert.equal(E.sel, split);
  assert.equal(original.pt, 5);
  assert.equal(Ed.windowList().length, 2);
  await keys('g t');
  assert.equal(E.current, file);
  assert.throws(() => call('winner-undo'), /No earlier window configuration/, 'winner history belongs to the tab');
  await ex('tabmove 0');
  await keys('2 g t');
  assert.equal(E.sel, split, 'counted gt selects an absolute tab');
  await call('winner-undo');
  assert.equal(Ed.windowList().length, 1);

  ev('(evil-emacs-state)');
  await keys('C-x t 2');
  const empty = E.current;
  assert.equal(empty.text, '');
  await keys('C-x t r'); await type('review'); await keys('RET');
  assert.equal(Ed.tabs.items(frame).find((i: Edwin) => i.selected).label, 'review');
  await keys('C-x t m'); await type('1'); await keys('RET');
  await keys('C-x t o');
  assert.equal(E.current, file);
  await keys('C-x t O');
  assert.equal(E.current, empty);
  await keys('C-x t 0');
  assert.equal(E.current, file);
  await keys('C-x t u');
  assert.equal(E.current, empty);
  await keys('C-x t RET'); await type('2'); await keys('RET');
  assert.equal(E.current, file);
});

test('mouse selects and closes tabs, and hidden tab histories do not bleed across', async t => {
  const { frame, size, draw } = modelFrame();
  t.after(() => { frame.destroy(); ev('(set! tab-bar-show-always #f)'); });
  const a = Ed.getBufferCreate('history-A'), b = Ed.getBufferCreate('history-B');
  Ed.setWindowBuffer(a); Ed.setWindowBuffer(b);
  assert.equal(draw().windows[0].y, 0);
  ev('(set! tab-bar-show-always #t)');
  assert.match(row(draw(), 0), /history-B/);
  ev('(set! tab-bar-show-always #f)');
  await call('tab-new');
  const c = Ed.getBufferCreate('history-C'); Ed.setWindowBuffer(c);
  Ed.setWindowBuffer(b);
  assert.equal(Ed.otherBuffer(), c);
  a.modified = true;
  assert.match(row(draw(), 0), /1: history-B\*/);
  Ed.display.input(frame, { type: 'mouse', action: 'down', button: 0, x: 1, y: 0 });
  assert.equal(Ed.otherBuffer(), a);
  Ed.display.input(frame, { type: 'mouse', action: 'down', button: 1, x: 1, y: 0 });
  assert.equal(Ed.otherBuffer(), c);
  a.modified = false;
  await call('kill-buffer', a);
  await call('tab-undo');
  assert.notEqual(Ed.otherBuffer(), a, 'killed buffers must not reappear in reopened tabs');
  const long = 'long name '.repeat(10);
  await call('tab-rename', long);
  await call('tab-next');
  size.cols = 9;
  assert.match(row(draw(), 0), /2/);
});

test('project switch visits each project once and restores its selection and root', async t => {
  const { frame } = modelFrame();
  t.after(() => { frame.destroy(); ev('(set! project-switch-use-tabs #f) (set! project-root #f)'); });
  Ed.Store.set('project-a/a.txt', 'A'); Ed.Store.set('project-b/b.txt', 'B');
  ev('(set! project-switch-use-tabs #t) (evil-normal-state)');
  const pickProject = async (project: string) => { await keys('SPC p p'); await type(project); await keys('RET'); };
  await pickProject('project-a/');
  await type('a.txt'); await keys('RET');
  assert.equal(E.current.text, 'A');
  const w = Ed.splitWindow(null, 'below'); Ed.selectWindow(w);
  await pickProject('project-b/');
  await type('b.txt'); await keys('RET');
  assert.equal(E.current.text, 'B');
  await pickProject('project-a/');
  assert.equal(E.mini, null, 'switching back does not reopen the file picker');
  assert.equal(E.sel, w);
  assert.equal(L.get('project-root'), 'project-a/');
  assert.equal(Ed.tabs.items(frame).filter((i: Edwin) => i.label === 'project-a').length, 1);
  await call('tab-next');
  assert.equal(L.get('project-root'), 'project-b/');
});

test('named restore keeps live leaves, points, scroll and selection, pruning missing or unrenderable panes', async t => {
  const { frame, size, draw } = modelFrame();
  t.after(() => frame.destroy());
  const path = 'layout-local.txt', gone = 'layout-gone.txt', content = 'line here\n'.repeat(40);
  Ed.Store.set(path, content); Ed.Store.set(gone, 'soon removed');
  const file = await Ed.visit(path);
  file.pt = 110; E.sel.start = 90;
  const right = Ed.splitWindow(null, 'right'); Ed.selectWindow(right);
  await Ed.visit(gone);
  const below = Ed.splitWindow(null, 'below'); Ed.selectWindow(below);
  const tail = Ed.getBufferCreate('layout-tail'); Ed.setWindowBuffer(tail);
  Ed.selectWindow(right);
  await call('tab-rename', 'Files');
  await call('tab-new');
  await Ed.visit(path); file.pt = 40; E.sel.start = 20;
  await call('tab-rename', 'Selected');
  await call('layout-save', 'work / notes');
  Ed.Store.del(gone);
  await call('kill-buffer', Ed.getBuffer(gone));
  await call('tab-close');
  ev('(evil-emacs-state)');
  await keys('M-x'); await type('layout-restore'); await keys('RET');
  assert.match(E.mini.prompt, /Restore layout/);
  await type('work / notes'); await keys('RET');
  assert.equal(E.current, file);
  assert.equal(E.current.pt, 40);
  assert.equal(E.sel.start, 20);
  assert.match(E.echo, /layout-gone\.txt/);
  assert.equal(Ed.getBuffer(gone), null);
  await call('tab-select', 1);
  const original = Ed.windowList();
  assert.deepEqual(original.map((w: Edwin) => w.buffer), [file, tail]);
  assert.equal(E.sel, original[0], 'the selected leaf was missing; use the first survivor');
  assert.equal(file.pt, 110);
  assert.equal(E.sel.start, 90);
  size.cols = 2; size.rows = 3;
  const tiny = draw();
  assert.equal(tiny.windows.length, 1);
  assert.equal(tiny.windows[0].id, E.sel.id);
  assert.deepEqual([tiny.windows[0].y, tiny.windows[0].h], [0, 2]);
  size.cols = 80; size.rows = 20;
  assert.deepEqual(draw().windows.map((w: { id: number }) => w.id), original.map((w: { id: number }) => w.id));
  size.cols = 2; size.rows = 3; draw();
  await call('layout-restore', 'work / notes');
  assert.match(E.echo, /layout-tail/);
  await call('tab-first');
  size.cols = 80; size.rows = 20;
  assert.equal(draw().windows.length, 1, 'a pane omitted during restore does not return on resize');
  assert.equal(E.current, file);
});

test('a saved layout omits the selected disk diff and restores its previous editing tab', async t => {
  const { frame } = modelFrame();
  t.after(() => frame.destroy());
  const name = 'layout-disk-diff.txt';
  Ed.Store.set(name, 'live file contents\n');
  await call('tab-rename', 'First');
  await call('tab-new', name);
  await call('tab-rename', 'Before diff');
  const file = E.current;
  file.pt = 5;
  await call('tab-new');
  await call('tab-rename', 'Last');
  await call('tab-select', 2);
  Ed.Store.set(name, 'disk file contents\n');
  await call('diff-buffer-with-file');
  assert.equal(frame.tab.name, 'Diff');
  const snapshotWindow = Ed.windowList()[0], snapshot = snapshotWindow.buffer;
  assert.equal(snapshot.readOnly, true);
  assert.equal(snapshot.text, 'disk file contents\n');
  Ed.selectWindow(snapshotWindow);

  await call('layout-save', 'disk-diff');
  await call('diff-close');
  assert.equal(Ed.getBuffer(snapshot.name), null, 'the closed comparison releases its snapshot');
  await call('tab-last');
  await call('layout-restore', 'disk-diff');

  assert.deepEqual(frame.tabs.map((tab: Edwin) => tab.name), ['First', 'Before diff', 'Last']);
  assert.equal(frame.tab.name, 'Before diff');
  assert.equal(Ed.windowList().length, 1);
  assert.equal(E.current, file);
  assert.equal(file.pt, 5);
  assert.equal(Ed.getBuffer(snapshot.name), null, 'restoring does not recreate an empty snapshot');
});

test('layout selection follows nested comparison predecessors and falls back if the editing tab was closed', async t => {
  const { frame } = modelFrame();
  t.after(() => frame.destroy());
  const left = Ed.getBufferCreate('nested-layout-left'), right = Ed.getBufferCreate('nested-layout-right');
  left.text = 'left\n'; right.text = 'right\n';
  await call('tab-rename', 'Fallback');
  await call('tab-new');
  Ed.setWindowBuffer(left); // The editing tab must still resolve after its pristine generated buffer is collected.
  await call('tab-rename', 'Editing');
  await call('diff-buffers', left, right);
  await call('diff-buffers', left, right);
  const inner = frame.tab;
  await call('layout-save', 'nested-diff');
  await call('tab-close', 3);
  assert.equal(frame.tab, inner);
  await call('layout-save', 'nested-diff-after-intermediate-close');
  await call('tab-close', 2);
  assert.equal(frame.tab, inner);
  assert.throws(() => call('tab-close', 1), /Cannot close the last normal tab/);
  await call('layout-save', 'nested-diff-after-editing-close');

  await call('layout-restore', 'nested-diff-after-editing-close');
  assert.deepEqual(frame.tabs.map((tab: Edwin) => tab.name), ['Fallback']);
  assert.equal(frame.tab.name, 'Fallback');
  for (const layout of ['nested-diff', 'nested-diff-after-intermediate-close']) {
    await call('layout-restore', layout);
    assert.deepEqual(frame.tabs.map((tab: Edwin) => tab.name), ['Fallback', 'Editing']);
    assert.equal(frame.tab.name, 'Editing');
  }
});

test('last session is opt-in and restores on an empty start', async t => {
  const { frame } = modelFrame();
  t.after(() => { frame.destroy(); ev('(set! layout-restore-last-session #f)'); });
  await Ed.layouts.start();
  host.suspend();
  assert.equal(host.storage.get('edwin:layout:session-local'), null);
  ev('(set! layout-restore-last-session #t)');
  await call('tab-new'); await call('tab-rename', 'Previous session');
  host.suspend();
  await call('tab-close');
  await Ed.layouts.start(undefined, false);
  assert.equal(Ed.tabs.items(frame).length, 0, 'an explicit file launch does not replace its frame');
  await Ed.layouts.start();
  assert.equal(Ed.tabs.items(frame).find((i: Edwin) => i.selected).label, 'Previous session');
});

test('normal Evil and Emacs quit protect a draft in a closed tab', async t => {
  const { frame } = modelFrame();
  const prev = Ed.hooks.killEmacs, exits: number[] = [];
  Ed.hooks.killEmacs = (code: number) => exits.push(code);
  await call('tab-new');
  const draft = E.current;
  t.after(() => { Ed.hooks.killEmacs = prev; call('kill-buffer', draft); frame.destroy(); });
  ev('(evil-insert-state)');
  await type('unwritten draft'); await keys('ESC');
  await call('tab-close');
  assert.equal(draft.file, null);
  assert.equal(draft.text, 'unwritten draft');
  ev('(evil-normal-state)');
  await ex('q');
  assert.match(E.echo, /No write since last change for buffer/);
  assert.deepEqual(exits, []);

  ev('(evil-emacs-state)');
  await keys('C-x C-c');
  assert.match(E.mini.prompt, /Modified buffers exist; exit anyway/);
  await type('no'); await keys('RET');
  assert.deepEqual(exits, []);
  await keys('C-x C-c'); await type('yes'); await keys('RET');
  assert.deepEqual(exits, [0]);
});

test('a file or grep minibuffer cannot switch tabs or replace its window tree', async t => {
  const { frame } = modelFrame();
  const a = Ed.getBufferCreate('prompt-tab-a'), b = Ed.getBufferCreate('prompt-tab-b');
  a.text = 'A'; b.text = 'B';
  t.after(() => { frame.destroy(); call('kill-buffer', a); call('kill-buffer', b); });
  Ed.setWindowBuffer(a);
  await call('tab-new');
  Ed.setWindowBuffer(b);
  await call('layout-save', 'prompt-tabs');
  await call('tab-select', 1);
  const win = E.sel;
  ev('(evil-emacs-state)');
  await keys('C-x C-f');
  await keys('C-x t o');
  await assert.rejects(async () => call('layout-restore', 'prompt-tabs'), /minibuffer/i);
  assert.equal(E.sel, win);
  assert.equal(E.current, E.minibuf);
  await keys('C-g'); await type('x');
  assert.equal(E.win, a);
  assert.equal(a.text, 'Ax');
  assert.equal(b.text, 'B');

  Ed.Store.set('prompt-grep-target.txt', 'layout-grep-unique\n');
  await keys('M-x'); await type('project-find-regexp'); await keys('RET');
  await type('layout-grep-unique'); await keys('RET');
  assert.match(E.mini.prompt, /^Match:/);
  await keys('C-x t o');
  await keys('RET');
  assert.equal(E.sel, win);
  assert.equal(E.current.name, 'prompt-grep-target.txt');
  await call('tab-next');
  assert.equal(E.current, b);
});

test('grep preview and jump use the actual buffer mirror version scanned by the worker', { timeout: 5000 }, async t => {
  const { frame } = modelFrame();
  const origin = Ed.getBufferCreate('grep mirror origin'), fresh = Ed.getBufferCreate('grep-fresh.txt'), stale = Ed.getBufferCreate('grep-stale.txt');
  const project = '/grep-mirror-fixture', root = L.get('project-root');
  fresh.file = `${project}/${fresh.name}`; stale.file = `${project}/${stale.name}`;
  Ed.Store.set(fresh.file, 'saved'); Ed.Store.set(stale.file, 'saved');
  fresh.text = stale.text = 'Text before the worker takes its mirror\n';
  origin.text = 'original point'; origin.pt = 4;
  Ed.setWindowBuffer(origin);
  ev('(evil-normal-state)');
  L.set('project-root', project);

  const pool = Reflect.get(globalThis, 'EdPool') as { run(name: string, item?: unknown, opts?: { buffers?: Edwin[] }): Promise<unknown> };
  const originalRun = pool.run;
  const ok = Object.getOwnPropertyDescriptor(pool, 'ok')!;
  const bothQueued = Promise.withResolvers<void>();
  const scans = new Map<string | number, {
    item: EdProjectGrepItem; result: ReturnType<typeof Promise.withResolvers<EdProjectGrepBatch>>;
  }>();
  Object.defineProperty(pool, 'ok', { configurable: true, get: () => true });
  pool.run = (name, item, opts) => {
    if (name !== 'project-grep') return originalRun(name, item, opts);
    const args = item as EdProjectGrepItem;
    assert.equal(args.id, opts?.buffers?.[0].id);
    const result = Promise.withResolvers<EdProjectGrepBatch>();
    scans.set(args.id!, { item: args, result });
    if (scans.size === 2) bothQueued.resolve();
    return result.promise;
  };
  t.after(async () => {
    for (const { result } of scans.values()) result.resolve({ hits: [] });
    if (E.mini) await keys('C-g');
    pool.run = originalRun; Object.defineProperty(pool, 'ok', ok);
    L.set('project-root', root);
    Ed.Store.del(fresh.file); Ed.Store.del(stale.file);
    frame.destroy();
    for (const b of [origin, fresh, stale]) call('kill-buffer', b);
  });

  await keys('SPC p g'); await type('mirror needle'); Ed.feedKey('RET');
  await bothQueued.promise;
  fresh.text = stale.text = 'line one\n  mirror needle\n';
  for (const b of [fresh, stale]) {
    const { item, result } = scans.get(b.id)!;
    const text = b.text, version = b.ver;
    const matches = EdProjectGrep.projectGrepJob(item, { buffer: () => text, version: () => version });
    if (b === stale) b.text = 'shifted after the worker scan\n' + text;
    result.resolve(matches);
  }
  await Ed.whenIdle();
  assert.match(E.mini.prompt, /^Match:/);
  await type('grep-stale');
  assert.equal(E.win, origin, 'a result from an older mirror cannot preview');
  await keys('C-u'); await type('grep-fresh');
  assert.equal(E.win, fresh, 'the mirror may be newer than the buffer was at dispatch');
  assert.equal(fresh.pt, 'line one\n  '.length);
  fresh.text = 'shifted while the match picker was open\n' + fresh.text;
  await keys('RET');
  assert.match(E.echo, /Project match is stale/);
  assert.equal(E.win, origin, 'accepting a stale result cannot jump');
  assert.equal(origin.pt, 4);
  Ed.setWindowBuffer(fresh);
  await keys('C-o');
  assert.equal(E.win, fresh, 'no origin was recorded for the refused jump');
});

test('a layout prefers the dirty live local file after it was removed from disk', async t => {
  const { frame } = modelFrame();
  const file = 'unlinked-live.txt';
  Ed.Store.set(file, 'disk version');
  const b = await Ed.visit(file);
  t.after(() => { frame.destroy(); call('kill-buffer', b); });
  await call('layout-save', 'dirty-unlinked');
  b.pt = 0; Ed.insertText(b, 'unsaved ');
  Ed.Store.del(file);
  Ed.setWindowBuffer(scratch);
  await call('layout-restore', 'dirty-unlinked');
  assert.equal(E.current, b);
  assert.equal(E.current.text, 'unsaved disk version');
  assert.equal(E.current.modified, true);
});

const fileRef = (name: string) => ({ kind: 'file', name });
const leaf = (name: string) => ({ buffer: fileRef(name), point: 0, start: 0, hscroll: 0, previous: [] });
const tab = (root: object, history: object[] = []) => ({ selected: 0, history, root });
const saved = (name: string, tabs: object[]) => {
  host.storage.set(`edwin:layout:layout-${name}`, JSON.stringify({ version: 2, selected: 0, tabs }));
};
test('hidden histories cannot prompt, visit an external path or introduce a placeholder', async t => {
  const { frame } = modelFrame(); t.after(() => frame.destroy());
  const live = 'layout-keep.txt', external = '/outside/not-a-layout-buffer.txt';
  Ed.Store.set(live, 'live'); Ed.Store.set(external, 'not visited');
  const b = await Ed.visit(live), dead = fileRef(external);
  saved('hidden-path', [tab({ ...leaf(live), previous: [dead] }, [dead])]);
  Ed.setWindowBuffer(scratch);
  const before = new Set(E.buffers);
  await call('layout-restore', 'hidden-path');
  assert.equal(E.current, b);
  assert.equal(E.mini, null);
  assert.match(E.echo, /not-a-layout-buffer\.txt/);
  assert.deepEqual(new Set(E.buffers), before);
  assert.deepEqual(E.sel.prev, []);
  assert.ok(frame.tab.buffers.every((p: Edwin) => p === b));
});

test('invalid node shapes, indices and resource limits fail before opening any buffer', async t => {
  const { frame } = modelFrame(), original = E.sel;
  t.after(() => frame.destroy());
  const first = 'validate-before-opening.txt';
  Ed.Store.set(first, 'must never open');
  const root = leaf('validate-invalid.txt');
  let nested: object = root;
  for (let i = 0; i < 17; i++) nested = { split: 'h', children: [root, nested] };
  const bad = [
    tab({ ...root, split: 'diagonal' }),
    tab({ ...root, split: 'v', children: [root, root] }),
    { ...tab(root), selected: 1 },
    tab(nested),
    tab({ split: 'v', children: Array(512).fill(root) }), // Legal split; the first tab adds the 513th leaf.
    tab(root, Array(21).fill(fileRef('too-many-history.txt'))),
  ];
  for (const invalid of bad) {
    saved('bad-layout', [tab(leaf(first)), invalid]);
    await assert.rejects(async () => call('layout-restore', 'bad-layout'), /Invalid or oversized/);
  }
  const body = JSON.stringify({ version: 2, selected: 0, tabs: [tab(leaf(first))] });
  host.storage.set('edwin:layout:layout-bad-layout', body + ' '.repeat(256 * 1024));
  await assert.rejects(async () => call('layout-restore', 'bad-layout'), /Invalid or oversized/);
  assert.equal(Ed.getBuffer(first), null);
  assert.equal(E.sel, original);
});

test('foreign window handles cannot select, split, delete or replace the active tree', async t => {
  const { frame } = modelFrame(), foreignFrame = modelFrame().frame;
  t.after(() => { foreignFrame.destroy(); frame.destroy(); });
  const foreignTab = Ed.splitWindow(null, 'below');
  await call('tab-new');
  const active = E.sel, b = E.win;
  for (const w of [foreignTab, foreignFrame.sel]) {
    assert.throws(() => call('select-window', w), /not in the active tab/);
    assert.throws(() => call('set-window-buffer', w, b), /not in the active tab/);
    assert.throws(() => Ed.splitWindow(w, 'right'), /not in the active tab/);
    assert.throws(() => Ed.deleteWindow(w), /not in the active tab/);
    assert.throws(() => Ed.deleteOtherWindows(w), /not in the active tab/);
    assert.deepEqual(Ed.windowList(), [active]);
    assert.equal(E.current, b);
  }
  await call('tab-previous');
  assert.equal(Ed.windowList().length, 2);
});

test('each daemon keeps its own last session, even when another client exits later', async t => {
  const { frame } = modelFrame();
  t.after(async () => { frame.destroy(); ev('(set! layout-restore-last-session #f)'); await Ed.layouts.start(undefined, false); });
  ev('(set! layout-restore-last-session #t)');
  await Ed.layouts.start('/tmp/test-A.sock', false);
  await call('tab-new'); await call('tab-rename', 'Daemon A');
  host.suspend();
  await Ed.layouts.start('/tmp/test-B.sock', false);
  await call('tab-rename', 'Daemon B');
  host.suspend();
  await Ed.layouts.start('/tmp/test-A.sock');
  assert.equal(Ed.tabs.items(frame).find((item: Edwin) => item.selected).label, 'Daemon A');
  await Ed.layouts.start('/tmp/test-B.sock');
  assert.equal(Ed.tabs.items(frame).find((item: Edwin) => item.selected).label, 'Daemon B');
});

test('evicting empty tabs collects only their generated buffers; an all-missing restore preserves state', async t => {
  const { frame } = modelFrame();
  t.after(() => frame.destroy());
  const file = 'churn-open.txt';
  Ed.Store.set(file, 'existing');
  const before = new Set(E.buffers);
  for (let i = 0; i < 22; i++) { await call('tab-new', file); await call('tab-close'); }
  assert.deepEqual(E.buffers.filter((b: Edwin) => !before.has(b)).map((b: Edwin) => b.file), [file]);
  await call('tab-new');
  const dirty = E.current;
  t.after(() => call('kill-buffer', dirty));
  Ed.insertText(dirty, 'draft kept after eviction');
  await call('tab-close');
  let evicted: Edwin;
  for (let i = 0; i < 21; i++) {
    await call('tab-new'); if (!i) evicted = E.current;
    await call('tab-close');
  }
  assert.equal(E.buffers.includes(evicted), false);
  assert.equal(E.buffers.includes(dirty), true);
  saved('churn-missing', [tab(leaf('churn-does-not-exist.txt'))]);
  const split = Ed.splitWindow(null, 'right'); Ed.selectWindow(split);
  const live = E.buffers.slice(), current = E.current, point = current.pt;
  await assert.rejects(async () => call('layout-restore', 'churn-missing'), /churn-does-not-exist\.txt/);
  assert.equal(E.sel, split); assert.equal(E.current, current); assert.equal(current.pt, point);
  assert.deepEqual(E.buffers, live);
  await call('winner-undo'); assert.equal(Ed.windowList().length, 1);
  await call('tab-undo'); assert.equal(frame.tabs.length, 2, 'the closed-tab history survived refusal');
});
