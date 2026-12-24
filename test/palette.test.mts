import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { afterEach, test } from 'node:test';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

type BrainRow = { id: string; kind: string; title: string; annotation: string };
type Brain = { search(query?: string): Promise<readonly BrainRow[]>; preview(id: string): Promise<string>; prepareOpen(id: string): Promise<(() => Edwin) | false>; today(): Promise<[]> };
const globals = globalThis as typeof globalThis & { EdBrainPicker?: Brain };
const { Ed, E, L, host, keys, type, eval: scheme } = await startEdwin({ workers: false });
const { Rope } = globalThis as typeof globalThis & { Rope: new (text: string) => { toString(): string } };
type GrepSnapshot = { rope: InstanceType<typeof Rope>; format: EdFileFormat; revision: string };
type RegisterCancel = (cancel: () => void) => void;
type ProjectPublish = (names: string[], count: number, revisions?: string[]) => void;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const candidates = () => Ed.miniCandidates() as string[];
afterEach(async () => { if (E.mini) await keys('C-g'); });
const other = () => (E.frame || E.implicit).preview ?? undefined;
function show(name: string, text: string, point = 0) {
  const b = Ed.getBufferCreate(name);
  b.text = text; b.pt = point;
  Ed.setWindowBuffer(b);
  E.sel.start = 0;
  scheme('(evil-normal-state)');
  return b;
}
async function input(query: string) { await keys('C-u'); await type(query); }
async function withBrain(overrides: Partial<Brain>, use: () => Promise<void>) {
  const before = globals.EdBrainPicker;
  globals.EdBrainPicker = { search: async () => [], preview: async () => '', prepareOpen: async () => false, today: async () => [], ...overrides };
  try { await use(); } finally { globals.EdBrainPicker = before; }
}

const note = { id: 'fixture-note', kind: 'note', title: 'Palette fixture needle', annotation: 'notes/needle.md' };
const task = { id: 'fixture-task', kind: 'task', title: 'Palette fixture needle', annotation: 'open' };

test('both keymaps open one palette with six grouped sources and active command bindings', async () => {
  const terminal = createRequire(import.meta.url)('../native/js/term.ts');
  const [ctrlBracket] = terminal.decoder().feed('\x1d');
  assert.deepEqual(ctrlBracket, { type: 'key', key: 'C-]' });
  const live = show('Palette fixture needle buffer', 'live text');
  const path = 'palette-fixture/needle.txt';
  Ed.Store.set(path, 'recent and project content');
  Ed.Store.set('palette-fixture/never-visited.txt', 'project only');
  Ed.hooks.visited(live, path, false);
  scheme(`(define palette-fixture-runs 0)
    (define-command (palette-fixture-needle-command)
      "Record that the palette command ran."
      (interactive)
      (set! palette-fixture-runs (+ palette-fixture-runs 1)))
    (global-set-key "C-c P" 'palette-fixture-needle-command)`);
  await withBrain({ search: async () => [note, task] }, async () => {
    await keys('SPC SPC');
    assert.equal(E.mini.opts.kind, 'command-palette');
    await type('needle');
    const items = candidates();
    assert.deepEqual([...new Set(items.map(key => key[0]))], ['b', 'r', 'f', 'n', 't', 'c']);
    assert.deepEqual([...new Set(Ed.miniView().items.map((it: Edwin) => it.ann.split('  ')[0]))], ['Buffer', 'Recent file', 'Project file', 'Note', 'Task', 'Command']);
    for (const prefix of ['b:', 'r:', 'f:', 'n:', 't:', 'c:']) {
      await input(prefix + 'needle');
      assert.ok(candidates().length && candidates().every(key => key.startsWith(prefix)));
    }
    await input('r:');
    assert.deepEqual(candidates(), [`r:${path}`], 'arbitrary saved files are not recent');
    await input('c:command needle');
    assert.match(Ed.miniView().items[0].ann, /Command\s+C-c P/);
    assert.match(other().buffer.text, /Keys: C-c P\n\nRecord that the palette command ran/);
    assert.equal(L.get('palette-fixture-runs'), 0);
    await keys('RET');
    assert.equal(E.mini, null);
    assert.equal(Ed.windowList().length, 1);
    assert.equal(L.get('palette-fixture-runs'), 1);
  });
  const before = globals.EdBrainPicker;
  try {
    delete globals.EdBrainPicker;
    scheme('(evil-emacs-state)');
    await keys(ctrlBracket.key);
    assert.equal(E.mini.opts.kind, 'command-palette');
    await type('n:');
    assert.deepEqual(candidates(), []);
    await keys('C-g');
  } finally { globals.EdBrainPicker = before; }
});

test('buffer preview reuses another window without moving point, MRU, or window history', async () => {
  const main = show('palette-main', 'main\nline\nthree\nfour', 7);
  const original = E.sel;
  const oldBuffer = Ed.getBufferCreate('palette-other-window');
  oldBuffer.text = 'old\none\ntwo'; oldBuffer.pt = 8; oldBuffer.lastStart = 2;
  const live = Ed.getBufferCreate('palette-unsaved.txt');
  live.text = 'live unsaved content\nnot a visit'; live.pt = 5; live.lastStart = 1;
  const w = Ed.splitWindow(original, 'below');
  Ed.setWindowBuffer(oldBuffer, w);
  w.pt = 6; w.start = 4; original.start = 5;
  const root = E.root, history = E.winHistory, future = E.winFuture;
  const order = E.buffers.slice(), prev = w.prev;
  await keys('SPC SPC');
  await type('b:unsaved');
  assert.equal(E.sel, original);
  assert.equal(E.root, root);
  assert.equal(w.buffer, oldBuffer, 'preview does not repurpose the real window object');
  assert.equal(other().buffer, live);
  assert.equal(other().pt, 5);
  assert.deepEqual(E.buffers, order);
  await keys('C-g');
  assert.equal(E.root, root);
  assert.deepEqual(Ed.windowList(), [original, w]);
  assert.equal(E.sel, original);
  assert.equal(E.win, main);
  assert.equal(main.pt, 7);
  assert.equal(original.start, 5);
  assert.equal(w.buffer, oldBuffer);
  assert.deepEqual([w.pt, w.start, oldBuffer.pt, oldBuffer.lastStart, live.pt, live.lastStart], [6, 4, 8, 2, 5, 1]);
  assert.equal(w.prev, prev);
  assert.equal(E.winHistory, history);
  assert.equal(E.winFuture, future);
  assert.deepEqual(E.buffers, order);
  await keys('SPC SPC');
  await type('b:unsaved');
  await keys('RET');
  assert.equal(E.root, root);
  assert.equal(E.sel, original);
  assert.equal(E.win, live);
  assert.equal(w.buffer, oldBuffer);
  assert.deepEqual([w.pt, w.start, oldBuffer.pt, live.pt], [6, 4, 8, 5]);
  Ed.deleteOtherWindows();
});

test('an unopened project file previews its text without visiting, then uses normal visit on RET', async () => {
  const main = show('palette-file-origin', 'first\nsecond\nlast', 8);
  const origin = E.sel, history = E.winHistory, future = E.winFuture;
  const path = 'palette-root/body.txt';
  Ed.Store.set(path, 'actual file contents\nnot a hint');
  Ed.Store.set('palette-root-neighbor/body.txt', 'outside');
  scheme(`(set! project-root "palette-root")
    (define palette-fixture-visits 0)
    (define (palette-fixture-visited) (set! palette-fixture-visits (+ palette-fixture-visits 1)))
    (add-hook! 'find-file-hook palette-fixture-visited)`);
  const order = E.buffers.slice();
  try {
    await keys('SPC SPC');
    await type('f:');
    assert.deepEqual(candidates(), [`f:${path}`]);
    const p = other();
    assert.ok(p);
    assert.equal(p.buffer.text, 'actual file contents\nnot a hint');
    assert.equal(p.buffer.readOnly, true);
    assert.equal(Ed.getBuffer(path), null);
    assert.deepEqual(E.buffers, order);
    assert.equal(L.get('palette-fixture-visits'), 0);
    await keys('C-g');
    assert.deepEqual(Ed.windowList(), [origin]);
    assert.equal(E.win, main);
    assert.equal(main.pt, 8);
    assert.equal(E.winHistory, history);
    assert.equal(E.winFuture, future);
    assert.deepEqual(E.buffers, order);
    await keys('SPC SPC');
    await type('f:body');
    await keys('TAB');
    assert.equal(E.minibuf.text, `f:${path}`);
    await keys('RET');
    assert.equal(L.get('palette-fixture-visits'), 1);
    assert.deepEqual(Ed.windowList(), [origin]);
    assert.equal(E.win.file, path);
    assert.equal(E.win.text, 'actual file contents\nnot a hint');
    assert.equal(E.win.readOnly, false);
    assert.equal(E.winHistory, history);
    assert.equal(E.winFuture, future);
    await keys('SPC SPC M-p');
    assert.equal(E.minibuf.text, `f:${path}`);
    assert.deepEqual(candidates(), [`f:${path}`]);
    await keys('C-g');
    assert.equal(L.get('palette-fixture-visits'), 1);
  } finally {
    scheme("(remove-hook! 'find-file-hook palette-fixture-visited) (set! project-root #f)");
  }
});

test('a model frame draws the detached preview beside the selected window', async () => {
  const origin = show('palette-render-origin', 'origin side text');
  const path = 'palette-render-body.txt';
  Ed.Store.set(path, 'rendered preview body');
  let screen = '';
  const frame = Ed.makeFrame(null, { buffer: origin, backend: {
    size: () => ({ cols: 100, rows: 24 }),
    draw: (model: Edwin) => {
      screen = model.lines.map((line: Edwin[]) => line.map(segment => segment.text).join('')).join('\n');
    },
  } });
  try {
    await keys('SPC SPC');
    await type('f:palette-render-body');
    Ed.render();
    assert.match(screen, /origin side text.*rendered preview body/);
    assert.match(screen, /Project file/);
    const real = frame.sel, before = E.winHistory.slice();
    const previewRect = frame.lastModel.windows.find((w: Edwin) => !w.selected);
    assert.ok(previewRect, 'the preview is drawn despite not being a real window');
    assert.equal(Ed.display.posAt(frame, previewRect.x, previewRect.y), null);
    await keys('C-x o');
    assert.equal(frame.sel, real, 'other-window cannot select the preview');
    await keys('C-x 0');
    assert.match(Ed.getBuffer('*Messages*').text, /Attempt to delete the sole window/);
    assert.deepEqual(Ed.windowList(), [real]);
    assert.deepEqual(E.winHistory, before, 'the preview never enters layout history');
    await keys('C-g');
    Ed.render();
    assert.doesNotMatch(screen, /rendered preview body/);
    assert.deepEqual(Ed.windowList(), [frame.sel]);
  } finally { frame.destroy(); }
});

test('palette preview stays out of split tabs, saved layouts and reopened tabs', async () => {
  const buffer = (name: string, text: string) => Object.assign(Ed.getBufferCreate(name), { text });
  const origin = buffer('palette-tab-origin', 'selected pane body');
  const sibling = buffer('palette-tab-sibling', 'real sibling body');
  const neighbor = buffer('palette-tab-neighbor', 'other tab body');
  const path = 'palette-tab-detached.txt', storageKey = 'edwin:layout:layout-palette-tab-preview';
  Ed.Store.set(path, 'detached preview body');
  const frame = Ed.makeFrame(null, { buffer: origin, backend: {
    size: () => ({ cols: 100, rows: 24 }), draw: () => {},
  } });
  const call = (name: string, ...args: unknown[]) => { L.resetOps(); return L.call(name, args); };
  const draw = () => { Ed.render(); return frame.lastModel; };
  const mouse = (x: number, y: number) => Ed.display.input(frame, { type: 'mouse', action: 'down', x, y, button: 0 });
  try {
    scheme('(evil-normal-state)');
    const first = frame.tab, selected = frame.sel, right = Ed.splitWindow(selected, 'right');
    Ed.setWindowBuffer(sibling, right);
    const root = first.wroot, history = first.winHistory.slice(), mru = first.buffers.slice();
    await call('tab-new');
    const second = frame.tab, secondWindow = frame.sel;
    Ed.setWindowBuffer(neighbor);
    await call('tab-select', 1);

    await keys('SPC SPC');
    await type('f:palette-tab-detached');
    const preview = frame.preview;
    assert.ok(preview, 'the palette draws a detached preview for the unopened file');
    assert.equal(preview.buffer.text, 'detached preview body');
    assert.equal(preview.parent, null);
    assert.deepEqual(Ed.windowList(), [selected, right]);
    assert.deepEqual(Ed.leaves(second.wroot), [secondWindow]);
    assert.ok(!Ed.allWindows().includes(preview));
    const model = draw(), [originRect, previewRect] = model.windows;
    assert.deepEqual(model.windows.map((w: Edwin) => [w.id, w.y]), [[selected.id, 1], [preview.id, 1]]);
    assert.equal(Ed.display.posAt(frame, originRect.x, originRect.y)?.window, selected);
    assert.equal(Ed.display.posAt(frame, previewRect.x, previewRect.y), null);
    const tabX = model.lines[0].map((s: Edwin) => s.text).join('').indexOf('2:');
    assert.ok(tabX >= 0);
    assert.equal(Ed.display.posAt(frame, tabX, 0)?.tab, second);
    mouse(previewRect.x, previewRect.y);
    mouse(tabX, 0);
    assert.throws(() => call('tab-next'), /Finish or cancel the minibuffer/);
    assert.equal(frame.tab, first);
    assert.equal(frame.sel, selected);
    assert.equal(frame.preview, preview);
    assert.equal(E.current, E.minibuf);

    await call('layout-save', 'palette-tab-preview');
    const saved = host.storage.get(storageKey);
    assert.ok(saved);
    assert.ok(!saved.includes(path), 'even a layout saved during the prompt omits its preview');
    const layout = JSON.parse(saved);
    assert.equal(layout.selected, 0);
    assert.equal(layout.tabs[0].root.split, 'h');
    assert.deepEqual(layout.tabs[0].root.children.map((n: Edwin) => n.buffer.name), [origin.name, sibling.name]);
    assert.equal(layout.tabs[1].root.buffer.name, neighbor.name);
    assert.equal(first.wroot, root);
    assert.deepEqual(first.winHistory, history);
    assert.deepEqual(first.buffers, mru);

    await keys('C-g');
    assert.equal(frame.preview, null);
    assert.deepEqual(draw().windows.map((w: Edwin) => w.id), [selected.id, right.id]);
    call('tab-next');
    assert.equal(Ed.display.posAt(frame, originRect.x, originRect.y), null, 'old cells must not hit an inactive tab');
    assert.deepEqual(draw().windows.map((w: Edwin) => w.id), [secondWindow.id]);
    await call('tab-previous');
    await call('tab-close');
    assert.equal(frame.closedTabs[0].tab, first);
    assert.deepEqual(Ed.leaves(frame.closedTabs[0].tab.wroot), [selected, right]);
    assert.equal(frame.tab, second);
    await call('tab-undo');
    assert.equal(frame.tab, first);
    assert.equal(frame.sel, selected);
    assert.equal(frame.wroot, root);
    assert.equal(frame.preview, null);
    assert.deepEqual(draw().windows.map((w: Edwin) => w.id), [selected.id, right.id]);
    assert.equal(Ed.getBuffer(path), null);
  } finally {
    if (frame.mini) await keys('C-g');
    frame.destroy();
    Ed.Store.del(path);
    host.storage.remove(storageKey);
  }
});

test('a configured native project can be outside the host working directory', async () => {
  const before = Ed.host.files;
  const table = new Map([['/work/proj', ['/work/proj/sub/body.txt']]]);
  const resolve = (p: string) => posix.resolve('/cwd', p);
  const path = '/work/proj/sub/body.txt';
  Ed.host.files = {
    cwd: '/cwd', resolve, truename: resolve, exists: (p: string) => resolve(p) === path,
    label: (p: string) => p.startsWith('/cwd/') ? p.slice(5) : p,
    list: () => ['outside.txt'], read: (p: string) => resolve(p) === path ? 'native contents' : null,
    preview: async (p: string) => resolve(p) === path ? 'native contents' : null,
    async projectFiles(dir: string, publish: ProjectPublish) {
      for (const name of table.get(dir) ?? []) publish([name], 1);
    },
  };
  scheme('(set! project-root "/work/proj")');
  try {
    await keys('SPC SPC');
    await type('f:');
    assert.deepEqual(candidates(), [`f:${path}`]);
    assert.equal(other().buffer.text, 'native contents');
    await keys('RET');
    assert.equal(E.win.file, path);
    assert.equal(E.win.text, 'native contents');
  } finally { Ed.host.files = before; scheme('(set! project-root #f)'); }
});

test('Brain previews are actual content and late previews cannot follow selection or exit', async () => {
  const n = Promise.withResolvers<string>(), t = Promise.withResolvers<string>();
  const requested: string[] = [], opened: string[] = [];
  const main = show('palette-brain-origin', 'origin', 3), origin = E.sel;
  const order = E.buffers.slice();
  await withBrain({ search: async () => [note, task], preview: id => {
    requested.push(id);
    return id === note.id ? n.promise : t.promise;
  }, prepareOpen: async id => { opened.push(id); return false; } }, async () => {
    await keys('SPC SPC');
    await type('n:needle');
    await input('t:needle');
    assert.deepEqual(requested, [note.id, task.id]);
    n.resolve('stale note body');
    await flush();
    assert.equal(other(), undefined);
    t.resolve('* Task\nLive task body');
    await flush();
    assert.equal(other().buffer.text, '* Task\nLive task body');
    assert.deepEqual(E.buffers, order);
    await keys('C-g');
    assert.deepEqual(opened, []);
    assert.deepEqual(Ed.windowList(), [origin]);
    assert.equal(E.win, main);
    assert.equal(main.pt, 3);
  });
  const late = Promise.withResolvers<string>();
  await withBrain({ search: async () => [note], preview: () => late.promise }, async () => {
    await keys('SPC SPC');
    await type('n:needle');
    await keys('C-g');
    late.resolve('late body after exit');
    await flush();
    assert.deepEqual(Ed.windowList(), [origin]);
    assert.deepEqual(E.buffers, order);
  });
});

test('late Brain search cannot replace a newer match, and TAB keeps the supplemental choice', { timeout: 5000 }, async () => {
  const old = Promise.withResolvers<BrainRow[]>(), fresh = Promise.withResolvers<BrainRow[]>();
  const askedOld = Promise.withResolvers<void>(), askedFresh = Promise.withResolvers<void>();
  const main = show('palette-supplemental-origin', 'origin'), origin = E.sel, opened: string[] = [];
  await withBrain({ search: async q => {
    if (q === 'older query') { askedOld.resolve(); return old.promise; }
    if (q === 'fresh query') { askedFresh.resolve(); return fresh.promise; }
    return [];
  }, preview: async () => 'supplemental preview', prepareOpen: async id => () => {
    assert.deepEqual(Ed.windowList(), [origin], 'preview split was removed before Brain open');
    assert.equal(E.win, main);
    opened.push(id);
    return Ed.getBufferCreate('opened Brain result');
  } }, async () => {
    await keys('SPC SPC');
    await type('n:older query');
    await askedOld.promise;
    await input('n:fresh query');
    await askedFresh.promise;
    fresh.resolve([{ id: 'fresh', kind: 'note', title: 'Fresh query result', annotation: 'latest' }]);
    await flush();
    const chosen = candidates()[0];
    assert.match(chosen, /Fresh query result/);
    assert.equal(other().buffer.text, 'supplemental preview');
    await keys('TAB');
    assert.equal(E.minibuf.text, chosen);
    old.resolve([{ id: 'stale', kind: 'note', title: 'Older query result', annotation: 'stale' }]);
    await flush();
    assert.deepEqual(candidates(), [chosen]);
    await keys('RET');
    assert.deepEqual(opened, ['fresh']);
    assert.equal(E.win.name, 'opened Brain result');
    assert.deepEqual(Ed.windowList(), [origin]);
  });
});

test('an attached browser lists daemon project files and previews them without visiting', async () => {
  const main = show('Remote fixture origin', 'unchanged');
  const sync = Ed.sync, root = L.get('project-root'), visit = Ed.visit;
  const visited: string[] = [];
  const before = Ed.windowList(), buffers = E.buffers.slice();
  try {
    L.set('project-root', 'remote');
    Ed.sync = {
      started: true,
      async call({ cmd, args: [arg] }: { cmd: string; args: [{ dir?: string; path?: string }] }) {
        if (cmd === 'fs-project-files') {
          assert.equal(arg.dir, 'remote');
          return { value: { names: ['remote/quick-start.txt'] } };
        }
        assert.equal(cmd, 'fs-preview');
        assert.equal(arg.path, 'remote/quick-start.txt');
        return { value: { text: 'A daemon-side preview that never visits the file.' } };
      },
    };
    Ed.visit = (name: string) => { visited.push(name); return false; };
    await withBrain({}, async () => {
      await keys('SPC SPC');
      await type('f:qkst');
      await flush();
      assert.deepEqual(candidates(), ['f:remote/quick-start.txt']);
      assert.match(other().buffer.text, /daemon-side preview/);
      assert.deepEqual(visited, []);
      assert.deepEqual(E.buffers, buffers);
      await keys('RET');
      assert.deepEqual(visited, ['remote/quick-start.txt']);
      assert.deepEqual(Ed.windowList(), before);
      assert.equal(E.win, main);
    });
  } finally { Ed.sync = sync; L.set('project-root', root); Ed.visit = visit; }
});

test('a large project reaches the picker in a few growing batches, since each one ranks the whole list again', async () => {
  const names = Array.from({ length: 5000 }, (_, i) => `batch-fixture/${i}.txt`);
  for (const name of names) Ed.Store.set(name, '');
  try {
    const sizes: number[] = [], seen: string[] = [], done = Promise.withResolvers<void>();
    const start = scheme('(vector-ref (%project-inventory #t) 2)');
    L.apply(start, ['Batches',
      ([files]: [string[]]) => { sizes.push(files.length); seen.push(...files); return false; },
      () => { done.resolve(); return false; }]);
    await done.promise;
    assert.equal(seen.length, 5000);
    assert.equal(new Set(seen).size, 5000);
    assert.equal(sizes[0], 128, 'the first page does not wait');
    assert.ok(Math.max(...sizes) <= 1024, `bounded calls: ${sizes}`);
    assert.ok(sizes.length <= 10, `${sizes.length} batches: ${sizes}`);
  } finally { for (const name of names) Ed.Store.del(name); }
});

test('names that trickle in reach the picker after a fixed wait, however often more arrive', async () => {
  const before = Ed.sync, late: number[] = [], done = Promise.withResolvers<void>();
  let pages = 0;
  Ed.sync = {
    started: true,
    async call({ cmd }: { cmd: string }) {
      assert.equal(cmd, 'fs-project-files');
      const first = !pages++;
      if (!first) await new Promise(resolve => setTimeout(resolve, 20));
      const names = Array.from({ length: first ? 1128 : 10 }, (_, i) => `trickle/${pages}-${i}.txt`);
      return { value: { names, cursor: late.length || pages > 200 ? undefined : 'more' } };
    },
  };
  try {
    let shown = 0;
    const start = scheme('(vector-ref (%project-inventory #t) 2)');
    L.apply(start, ['Trickle',
      ([files]: [string[]]) => { if (shown >= 1128) late.push(files.length); shown += files.length; return false; },
      () => { done.resolve(); return false; }]);
    await done.promise;
    assert.equal(shown, 1128 + 10 * (pages - 1));
    assert.ok(late[0] < 500, `${late[0]} names had gathered before the first of them was shown`);
  } finally { Ed.sync = before; }
});

for (const failing of ['scan', 'reader'])
  test(`a failed ${failing} ${failing === 'scan' ? 'still shows the names that wait' : 'gets no more names'}`, async () => {
    const before = Ed.sync, sizes: number[] = [];
    let pages = 0, finished = false;
    Ed.sync = {
      started: true,
      async call({ cmd }: { cmd: string }) {
        if (cmd === 'fs-project-files-cancel') return {};
        assert.equal(cmd, 'fs-project-files');
        const page = pages++;
        if (page === 2) return { error: { report: 'the disk went away' } };
        return { value: { names: Array.from({ length: page ? 1 : 128 }, (_, i) => `failing/${page}-${i}.txt`), cursor: 'more' } };
      },
    };
    try {
      const start = scheme('(vector-ref (%project-inventory #t) 2)');
      L.apply(start, [`Failing ${failing}`,
        ([files]: [string[]]) => { sizes.push(files.length); if (failing === 'reader') throw new Error('the reader failed'); return false; },
        () => { finished = true; return false; }]);
      const job = Ed.jobs.list().find((j: { name: string }) => j.name === `Failing ${failing}`);
      await assert.rejects(job.promise, failing === 'scan' ? /the disk went away/ : /the reader failed/);
      assert.deepEqual(sizes, failing === 'scan' ? [128, 1] : [128]);
      assert.equal(finished, false);
    } finally { Ed.sync = before; }
  });

test('attached project picker releases a paged inventory while the next page is stalled', async () => {
  const main = show('shared-project-origin', 'unchanged'), before = Ed.sync;
  const page = Promise.withResolvers<{ value: { names: string[]; cursor: string } }>(),
    reading = Promise.withResolvers<void>();
  const cancelled: string[] = [];
  Ed.sync = {
    started: true,
    async call({ cmd, args: [arg] }: { cmd: string; args: [{ cursor?: string }] }) {
      if (cmd === 'fs-project-files-cancel') { cancelled.push(arg.cursor!); return {}; }
      if (cmd === 'fs-preview') return {};
      assert.equal(cmd, 'fs-project-files');
      if (!arg.cursor) return { value: { cursor: 'inventory', names: ['alpha.txt'] } };
      reading.resolve();
      return page.promise;
    },
  };
  try {
    await keys('SPC p f');
    await reading.promise;
    await type('alp');
    assert.deepEqual(candidates(), ['alpha.txt']);
    await keys('C-g');
    assert.deepEqual(cancelled, ['inventory']);
    assert.equal(E.current, main);
    page.resolve({ value: { cursor: 'inventory', names: ['late.txt'] } });
    await flush();
    assert.equal(E.mini, null);
    assert.deepEqual(cancelled, ['inventory']);
  } finally { Ed.sync = before; }
});

test('switching project opens the new tab’s file picker once and reuses that tab', async () => {
  const dir = 'picker-switch-fixture/', path = `${dir}nested/entry.txt`;
  const before = L.get('project-switch-use-tabs'), root = L.get('project-root');
  const origin = Ed.getBufferCreate('project switch origin');
  const frame = Ed.makeFrame(null, { buffer: origin, backend: { size: () => ({ cols: 80, rows: 24 }), draw: () => {} } });
  Ed.Store.set(path, 'project entry');
  L.set('project-root', false);
  L.set('project-switch-use-tabs', true);
  const inventory = (name: string) => Ed.jobs.list().find((job: { name: string }) => job.name === name).promise;
  try {
    const workspace = frame.tab;
    await keys('<cmd:project-switch-project>');
    assert.equal(E.mini.prompt, 'Switch to project: ');
    assert.equal(Ed.miniView().items[0].ann, 'default project');
    await inventory('Project folders');
    await type(dir);
    await keys('RET');
    const project = frame.tab;
    assert.notEqual(project, workspace);
    assert.equal(E.mini.prompt, `Find file in ${dir}: `);
    await inventory('Project files');
    await keys('RET');
    assert.equal(E.current.file, path);

    await keys('<cmd:tab-first>');
    assert.equal(frame.tab, workspace);
    await keys('<cmd:project-switch-project>');
    await inventory('Project folders');
    await keys('M-p');
    assert.equal(E.minibuf.text, dir, 'project history is independent of file history');
    await keys('RET');
    assert.equal(E.mini, null);
    assert.equal(frame.tab, project);
    assert.equal(E.current.file, path);
  } finally {
    if (frame.mini) await keys('C-g');
    L.set('project-switch-use-tabs', before);
    L.set('project-root', root);
    frame.destroy();
    Ed.Store.del(path);
  }
});

test('a worker-ranked Brain refresh keeps the highlighted command on RET', { timeout: 5000 }, async () => {
  show('palette-rank-origin', '');
  const brain = Promise.withResolvers<BrainRow[]>(), refreshStarted = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  const pool = Reflect.get(globalThis, 'EdPool') as { rankAsync(list: FuzzyList, opts: FuzzyQuery): Promise<FuzzyRanks> | null };
  const original = pool.rankAsync, commandNames = Ed.commandNames;
  const commands = ['review-refresh-alpha', 'review-refresh-beta'];
  const matches = 'review-refresh';
  let action = '';
  for (const command of commands) L.CMD(command, '', '', 'Review fixture', () => { action = command; return false; });
  Ed.commandNames = () => [...commands, ...Array.from({ length: 5000 }, (_, i) => `dummy-${i}`)];
  pool.rankAsync = async (list, opts) => {
    if (opts.query === matches && list.labels.includes('review-refresh new note')) {
      refreshStarted.resolve();
      await ready.promise;
    }
    return EdFuzzy.rankWithMarks(list, opts);
  };
  try {
    await withBrain({ search: async q => q ? [] : brain.promise, prepareOpen: async () => { action = 'note'; return false; } }, async () => {
      await keys('SPC SPC');
      await type(matches);
      await flush();
      assert.deepEqual(candidates(), commands.map(c => `c:${c}`));
      await keys('C-n');
      assert.equal(candidates()[E.mini.index], `c:${commands[1]}`);
      brain.resolve([{ ...note, title: 'review-refresh new note' }]);
      await refreshStarted.promise;
      ready.resolve();
      await flush();
      assert.equal(candidates()[0][0], 'n', 'the new note displaced both command rows');
      assert.equal(Ed.miniView().items.find((row: Edwin) => row.sel)?.label, commands[1]);
      await keys('RET');
      assert.equal(action, commands[1]);
    });
  } finally { ready.resolve(); pool.rankAsync = original; Ed.commandNames = commandNames; }
});

test('SSH candidates keep their paths, bypass local files, and drop a superseded preview', async () => {
  const origin = show('palette-ssh-origin', 'untouched'), w = E.sel;
  const { files } = Ed.host, remote = Ed.hooks.remoteFiles, root = L.get('project-root');
  const dir = '/ssh:user@fixture#2222:/project', recent = `${dir}/slow.txt`, project = `${dir}/nested/fresh.txt `;
  const listing = Promise.withResolvers<string[]>(), late = Promise.withResolvers<string>();
  const localCalls: string[] = [], listed: string[] = [], cancelled: string[] = [], visited: string[] = [];
  const local = (name: string) => { localCalls.push(name); return name; };
  Ed.host.files = { resolve: local, label: local, truename: local, exists: (name: string) => { local(name); return false; },
    list: () => { localCalls.push('inventory'); return []; } };
  Ed.hooks.remoteFiles = {
    isPath: (name: string | null) => name?.startsWith('/ssh:') ?? false,
    async projectFiles(name: string, publish: ProjectPublish) {
      listed.push(name);
      const batch = await listing.promise;
      publish(batch, batch.length);
      return {};
    },
    preview: (name: string, register: (cancel: () => void) => void) => {
      register(() => cancelled.push(name));
      return name === recent ? late.promise : Promise.resolve('a bounded SSH excerpt');
    },
    visit: async (name: string) => { visited.push(name); return origin; },
  };
  L.set('project-root', dir);
  Ed.hooks.visited(origin, recent, false);
  try {
    await keys('SPC SPC');
    await type('r:slow');
    assert.deepEqual(candidates(), [`r:${recent}`]);
    assert.deepEqual(listed, [dir]);
    assert.equal(other(), undefined, 'an outstanding preview does not block typing');
    listing.resolve([project]);
    await input('f:fresh');
    await flush();
    assert.deepEqual(candidates(), [`f:${project}`]);
    assert.equal(other().buffer.text, 'a bounded SSH excerpt');
    assert.ok(cancelled.includes(recent));
    late.resolve('stale SSH excerpt');
    await flush();
    assert.equal(other().buffer.text, 'a bounded SSH excerpt');
    assert.deepEqual(visited, []);
    await keys('RET');
    assert.deepEqual(visited, [project]);
    assert.deepEqual(Ed.windowList(), [w]);
    assert.equal(other(), undefined);
    assert.deepEqual(localCalls.filter(name => name.startsWith('/ssh:') || name === 'inventory'), []);
  } finally {
    listing.resolve([]); late.resolve('');
    Ed.host.files = files; Ed.hooks.remoteFiles = remote; L.set('project-root', root);
  }
});

test('native project grep takes async inventory batches and cancels only its bounded read queue', { timeout: 5000 }, async () => {
  const origin = show('async grep origin', 'unchanged'), { files } = Ed.host, root = L.get('project-root');
  const dir = '/outside/async-grep', names = Array.from({ length: 12 }, (_, i) => `${dir}/file-${i}.txt`);
  const inventoryStarted = Promise.withResolvers<string | null>(), inventoryDone = Promise.withResolvers<void>();
  const firstRead = Promise.withResolvers<void>(), cancelled: string[] = [];
  const reads = new Map<string, ReturnType<typeof Promise.withResolvers<GrepSnapshot | null>>>();
  const unexpected = () => assert.fail('grep must not use synchronous native traversal or reads');
  let job: EdJob<unknown> | undefined;
  Ed.host.files = {
    resolve: (name: string) => name,
    list: unexpected, read: unexpected, readDisk: unexpected, truename: unexpected, tree: { names: unexpected },
    async projectFiles(path: string | null, publish: ProjectPublish) {
      inventoryStarted.resolve(path);
      await inventoryDone.promise;
      publish(names.slice(0, 5), 5, names.slice(0, 5)); publish(names.slice(5), names.length, names.slice(5));
      return { root: dir, rootIdentity: 'directory' };
    },
    readForVisit(name: string, register: RegisterCancel) {
      const pending = Promise.withResolvers<GrepSnapshot | null>();
      reads.set(name, pending);
      register(() => { cancelled.push(name); pending.resolve(null); });
      firstRead.resolve();
      return pending.promise;
    },
  };
  L.set('project-root', dir);
  try {
    await keys('SPC p g'); await type('async grep term'); Ed.feedKey('RET');
    assert.equal(await inventoryStarted.promise, dir);
    job = Ed.jobs.list().find((j: EdJob<unknown>) => j.name === 'Project search' && j.state === 'running');
    assert.ok(job);
    assert.equal(reads.size, 0);
    inventoryDone.resolve();
    await firstRead.promise; await flush();
    assert.ok(reads.size <= 4);
    assert.deepEqual([...reads.keys()], names.slice(0, reads.size));
    await keys('C-g');
    await assert.rejects(job.promise, { kind: 'job-cancelled' });
    assert.equal(E.win, origin);
    await flush();
    assert.deepEqual(cancelled, [...reads.keys()].reverse(), 'queued reads cancel before the active lane');
    assert.ok(reads.size <= 4, 'no reads started after cancellation');
    assert.equal(E.mini, null, 'detached work never opens a result picker');
  } finally {
    inventoryDone.resolve(); job?.cancel();
    for (const p of reads.values()) p.resolve(null);
    Ed.host.files = files; L.set('project-root', root);
  }
});

test('native project grep previews decoded snapshots, drops old previews, and rejects a changed disk hit', { timeout: 5000 }, async () => {
  const origin = show('async grep preview origin', 'origin text', 3), { files } = Ed.host, root = L.get('project-root');
  const dir = '/outside/async-preview', first = `${dir}/first.txt`, second = `${dir}/second.txt`;
  const slow = Promise.withResolvers<GrepSnapshot | null>(), slowStarted = Promise.withResolvers<void>();
  const counts = new Map<string, number>(), visits: string[] = [];
  const format = { encoding: 'utf-16le', bom: true, eol: 'crlf', binary: false } as const;
  const snapshot = (name: string, revision = 'old'): GrepSnapshot => ({
    rope: new Rope(`${name === first ? 'First' : 'Second'}\n${revision === 'old' ? '' : 'Inserted line\n'}café grep sample\n`), format, revision,
  });
  const visited = Ed.hooks.visited;
  let cancelled = false;
  const unexpected = () => assert.fail('native grep preview must not synchronously read or visit');
  Ed.hooks.visited = (_b: Edwin, name: string) => { visits.push(name); };
  Ed.host.files = {
    resolve: (name: string) => name, list: unexpected, read: unexpected, readDisk: unexpected, truename: unexpected,
    async projectFiles(_path: string | null, publish: ProjectPublish) {
      publish([first, second], 2, [first, second].map(name => (counts.get(name) ?? 0) > 1 ? 'new' : 'old'));
      return { root: dir, rootIdentity: 'directory' };
    },
    async readForVisit(name: string, register: RegisterCancel) {
      const count = (counts.get(name) ?? 0) + 1; counts.set(name, count);
      if (name === first && count === 2) {
        register(() => { cancelled = true; });
        slowStarted.resolve();
        return slow.promise;
      }
      return snapshot(name, count > 2 ? 'new' : 'old');
    },
  };
  L.set('project-root', dir);
  try {
    await keys('SPC p g'); await type('café grep'); await keys('RET'); await slowStarted.promise;
    assert.match(E.mini.prompt, /^Match:/);
    assert.deepEqual(candidates().map(c => c.split(':')[0]), [JSON.stringify(first), JSON.stringify(second)]);
    assert.equal(E.win, origin, 'the pending async preview does not block the picker');
    await keys('C-n'); await flush();
    assert.equal(E.win.name, second);
    assert.equal(E.win.pt, 'Second\n'.length);
    assert.deepEqual(E.win.fileFormat, format);
    assert.equal(cancelled, true);
    slow.resolve(snapshot(first)); await flush();
    assert.equal(E.win.name, second, 'a superseded read cannot install its preview');
    await keys('RET');
    assert.match(E.echo, /Project match is stale/);
    assert.equal(E.win, origin);
    assert.equal(origin.pt, 3);
    assert.equal(Ed.getBuffer(first), null);
    assert.equal(Ed.getBuffer(second), null);
    assert.deepEqual(visits, []);
    await keys('SPC p g'); await type('café grep'); await keys('RET');
    await type('second.txt'); await keys('RET');
    assert.equal(E.win.file, second, 'a new search can visit the new revision');
    assert.equal(E.win.pt, 'Second\nInserted line\n'.length);
    assert.deepEqual(E.win.fileFormat, format);
    assert.deepEqual(visits, [second]);
  } finally {
    slow.resolve(null);
    if (E.mini) await keys('C-g');
    const b = Ed.getBuffer(second);
    if (b) Ed.closeServerBuffer(b); // The preview fixture has no file lifecycle backend.
    Ed.hooks.visited = visited; Ed.host.files = files; L.set('project-root', root);
  }
});
