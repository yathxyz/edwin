import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`checked history report keys (${mode})`, async t => {
  const { Ed, L, EdHistory: history, EdSideDiffAlgorithm: algorithm, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const { E } = Ed, source = Ed.getBufferCreate('checked-history'); Ed.setWindowBuffer(source);
  const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k, true); await Ed.whenIdle(); };
  const add = L.CMD('report-test-edit', '', '', '', () => { Ed.insertText(source, 'x'); return false; });
  for (let i = 0; i < 145; ++i) await Ed.runCommand(add);
  const meta = t.mock.method(history, 'nodes');
  let scanned = 0;
  const entries = history.entries.bind(history);
  t.mock.method(history, 'entries', (buf: Edwin) => {
    const cursor = entries(buf);
    for (const method of ['next', 'at']) {
      const read = cursor[method].bind(cursor);
      cursor[method] = (...args: Edwin[]) => { ++scanned; return read(...args); };
    }
    return cursor;
  });
  await keys('g H');
  const side = E.current, p = Ed.windowList().find((w: Edwin) => w.buffer.mode === 'history-preview-mode')?.buffer;
  const loaded = async () => {
    const end = Date.now() + 5000;
    while (/^Loading node/m.test(side.text)) {
      assert.ok(Date.now() < end, 'the preview never finished loading');
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  };
  assert.ok(p && side !== source); assert.equal(p.text, source.text);
  assert.equal(meta.mock.callCount(), 0, 'opening near the tail never materializes the full undo tree');
  assert.match(side.text, /of 146/);
  assert.ok(scanned <= 64, `opening at row 146 read ${scanned} nodes`);
  const orig = Ed.historyView.bind(Ed);
  const forged = t.mock.method(Ed, 'historyView', (...args: Edwin[]) => {
    const stream = orig(...args), read = stream.read.bind(stream);
    stream.read = async (...budget: Edwin[]) => {
      const page = await read(...budget);
      if (page.rows.length) page.rows[0][0] = history.current(source);
      return page;
    };
    return stream;
  });
  const page = side.text, openingPoint = side.pt;
  await keys('9 0 p'); forged.mock.restore();
  assert.equal(side.text, page); assert.equal(side.pt, openingPoint); assert.equal(p.text, source.text);
  const sideWin = E.sel, duplicate = Ed.splitWindow(sideWin, 'below');
  Ed.setWindowBuffer(side, duplicate); Ed.selectWindow(duplicate); await keys('q');
  assert.ok(E.buffers.includes(p)); Ed.deleteWindow(duplicate); Ed.selectWindow(sideWin);
  // The node's text is replayed in 4 ms slices, so the editor goes idle while the row says "Loading node".
  await keys('9 0 p'); await loaded();
  assert.match(side.text, /^Node #56 ·/m); assert.equal(p.text, 'x'.repeat(55));
  await keys('d'); assert.match(p.text, /--- opening state/); await keys('d');
  const started = Promise.withResolvers<void>(), delayed = Promise.withResolvers<string>();
  const replay = t.mock.method(history, 'text', () => { started.resolve(); return delayed.promise; });
  side.pt = Ed.lineStartB(side, 5);
  Ed.feedKey('D', true); await started.promise; Ed.feedKey('C-g', true);
  delayed.resolve('cancelled comparison'); await Ed.whenIdle(); await nextTurn();
  replay.mock.restore();
  assert.equal(E.current.name, side.name, 'a cancelled comparison never opens a tab');
  await keys('RET');
  const originalJob = algorithm.job.bind(algorithm);
  const routeChange = t.mock.method(algorithm, 'job', (...args: Edwin[]) => {
    const result = originalJob(...args); source.file = '/changed-while-diffing'; return result;
  });
  await keys('D'); routeChange.mock.restore();
  assert.equal(E.current.name, side.name, 'comparison rechecks the route after alignment, before opening a tab');
  const prior = source.text;
  // Changing the route without changing a single character invalidates checkout.
  source.file = '/different-route';
  await keys('R'); assert.equal(source.text, prior); assert.equal(E.current, side);
  await keys('q'); assert.equal(E.current, source);
  await keys('g z');
  const held = Promise.withResolvers<string>();
  const late = t.mock.method(history, 'text', () => held.promise);
  const connectedPreview = Ed.windowList().find((w: Edwin) => w.buffer.mode === 'history-preview-mode').buffer;
  await keys('['); assert.equal(late.mock.callCount(), 1);
  Ed.sync.emit('state', 'online'); Ed.sync.emit('state', 'offline');
  held.resolve('reply from a lost session'); await nextTurn(); late.mock.restore();
  assert.equal(connectedPreview.text, prior, 'an established transport loss retires pending report work');
  await keys('q');
  await keys('g z'); await keys('[');
  const livePreview = Ed.windowList().find((w: Edwin) => w.buffer.mode === 'history-preview-mode').buffer;
  const before = E.current.text, shown = livePreview.text;
  Ed.clearUndo(source);
  await keys('R'); assert.equal(source.text, prior); assert.equal(E.current.text, before);
  assert.equal(livePreview.text, shown); await keys('q');
  await Ed.runCommand(add); await keys('u'); // restore a selectable redo edge
  await keys('g z'); await keys(']');
  // A modified report is not a map to a live node, even when point still lands on that line.
  Ed.editText(E.current, 0, 0, 'forged\n'); await keys('R');
  assert.equal(source.text, prior); await keys('q');
  // A widened source is required even if its undo metadata was already cached.
  L.call('narrow-to-region', [2, 4]); await keys('g z');
  assert.equal(E.current, source); assert.equal(Ed.windowList().length, 1);
});

for (const mode of ['direct', 'gen'] as const) test(`cancel local checkout before applying the preview (${mode})`, async () => {
  const { Ed, L, EdHost, EdHistory } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const b = Ed.getBufferCreate('local-checkout'); Ed.setWindowBuffer(b);
  const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k, true); await Ed.whenIdle(); };
  await keys('i x ESC'); const node = EdHistory.current(b);
  await keys('g z'); await keys('['); await nextTurn();
  const side = Ed.E.current, prior = side.text;
  assert.match(prior, /Node #/);
  let quit = false;
  L.D('cancel-local-checkout', 'BEGIN END', '', () => {
    if (Ed.E.current === b && !quit) { quit = true; Ed.feedKey('C-g', true); }
    return false;
  });
  L.evalText("(add-hook! 'before-change-functions cancel-local-checkout)");
  await keys('R'); await nextTurn();
  assert.equal(quit, true);
  assert.equal(side.text, prior, 'the cancelled checkout restores the displayed preview status');
  assert.ok(Ed.E.current === side); assert.equal(b.text, 'x'); assert.equal(EdHistory.current(b), node);
  await keys('R'); assert.equal(b.text, ''); assert.ok(Ed.E.current === b, 'checkout can be retried');
});

for (const mode of ['direct', 'gen'] as const) test(`journal requests, cancellation and scoped writer actions (${mode})`, async () => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const { E } = Ed, source = Ed.getBufferCreate('retained-file'); Ed.setWindowBuffer(source); source.text = 'live';
  const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k, true); await Ed.whenIdle(); };
  const requests: { request: Edwin; done: (value: Edwin) => void; deny: (err: Error) => void; cancel: Edwin }[] = [];
  const hit = (n: number) => ({ version: n, oldest: 0, latest: 8, at: 12345, by: 'local', text: `version-${n}`, incarnation: 'fixture' });
  let applied: Edwin;
  Ed.hooks.retainedHistory = (b: Edwin) => b !== source ? null : {
    title: 'Local History', writers: () => ['local'], writerLabel: (s: string) => s,
    inspect: (request: Edwin, cancel: Edwin) => new Promise((resolve, reject) => requests.push({ request, done: resolve, deny: reject, cancel })),
    undoWriter: (_: string, preview: Edwin) => { applied = preview; return { version: 9, partial: false }; },
  };
  async function until(f: () => boolean) {
    const deadline = performance.now() + 2000;
    while (!f()) { assert.ok(performance.now() < deadline, 'journal did not settle'); await new Promise(resolve => setTimeout(resolve, 1)); }
  }
  // Admission must succeed before a window or preview is replaced.
  const streams = Array.from({ length: 128 }, () => L.call('view-stream-open', [source, [L.intern('jobs')]]));
  try { await keys('g H'); assert.equal(E.current.name, source.name); assert.equal(Ed.windowList().length, 1); }
  finally { for (const stream of streams) L.call('view-stream-close!', [stream]); }
  const denied = async (command: string) => {
    const before = E.current, windows = Ed.windowList(), buffers = Array.from(E.buffers);
    const opening = keys(command);
    await until(() => requests.length === 1);
    requests.shift()!.deny(new Error('permission denied')); await opening; await nextTurn();
    assert.equal(E.current.name, before.name, 'a refused initial inspection preserves the old selection');
    assert.deepEqual(Ed.windowList(), windows); assert.deepEqual(Array.from(E.buffers), buffers);
  };
  await denied('g H');
  await keys('g z'); await denied('H'); await keys('q');
  const first = keys('g H'); await until(() => requests.length === 1);
  Ed.sync.emit('state', 'online'); Ed.sync.emit('state', 'offline'); await first;
  const cancelled = requests.shift()!; assert.equal(cancelled.cancel.cancelled, true); cancelled.done(hit(8));
  await nextTurn(); assert.equal(E.current.name, source.name); assert.equal(Ed.windowList().length, 1);
  const open = keys('g H'); await until(() => requests.length === 1); requests.shift()!.done(hit(8)); await open;
  const side = E.current, p = Ed.windowList().find((w: Edwin) => w.buffer.mode === 'history-preview-mode').buffer;
  await keys('G');
  await until(() => requests.length === 1); await keys('3 n'); requests[0].done(hit(8));
  await until(() => requests.length === 2);
  assert.equal(requests[1].request.version, 8); assert.equal(requests[1].request.offset, -3);
  const privateHit = hit(5); requests[1].done(privateHit); await until(() => p.text === 'version-5');
  await keys('G'); await until(() => requests.length === 3);
  await keys('C-g'); requests[2].done(hit(8)); await nextTurn();
  assert.equal(requests[2].cancel?.cancelled, true, 'C-g cancels the exact owner inspection');
  assert.equal(p.text, 'version-5', 'cancelled replies never replace the preview');
  await keys('U'); assert.equal(applied, privateHit); assert.equal(E.current, source);
  assert.ok(!E.buffers.includes(side));
  const reopen = keys('g H'); await until(() => requests.length === 4); requests.pop()!.done(hit(8)); await reopen;
  const otherSide = E.current; await keys('G');
  await until(() => requests.length === 4); await keys('q'); requests[3].done(hit(8));
  await nextTurn();
  assert.equal(E.current, source); assert.equal(otherSide.text, '');
  const makeFrame = () => Ed.makeFrame(null, { buffer: source, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const survivor = makeFrame(), dying = makeFrame(); Ed.selectFrame(dying);
  try {
    const pending = keys('g H'); await until(() => requests.length === 5); dying.destroy();
    requests[4].done(hit(8)); await pending; await nextTurn();
    assert.ok(requests[4].cancel.cancelled); assert.equal(survivor.sel.buffer, source);
    assert.ok(!E.buffers.some((b: Edwin) => b.mode.startsWith('history-')));
  } finally { if (Ed.frameLive(dying)) dying.destroy(); survivor.destroy(); }
});

for (const mode of ['direct', 'gen'] as const) {
  async function report() {
    const { Ed, L, EdHistory, EdHost } = freshFrame(mode);
    Ed.boot({ host: EdHost }); await Ed.whenIdle();
    const { E } = Ed, source = Ed.getBufferCreate('review-history');
    Ed.setWindowBuffer(source);
    const add = L.CMD('review-history-edit', '', '', '', () => { Ed.insertText(source, 'saved history'); return false; });
    await Ed.runCommand(add);
    const cmd = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(L.intern(name), args);
    const buffers = () => Array.from<Edwin>(E.buffers);
    const windows = () => Array.from<Edwin>(Ed.windowList());
    const preview = () => windows().find(w => w.buffer.mode === 'history-preview-mode')?.buffer;
    return { Ed, L, EdHistory, E, source, cmd, buffers, windows, preview };
  }
  test(`history refuses a name colliding with an unsaved buffer (${mode})`, async () => {
    const { Ed, L, EdHistory, source, cmd, buffers, windows } = await report();
    const victim = Ed.getBufferCreate('unsaved draft');
    Ed.setWindowBuffer(victim);
    await Ed.runCommand(L.CMD('write-draft', '', '', '', () => { Ed.insertText(victim, 'my draft'); return false; }));
    Ed.setWindowBuffer(source);
    const before = buffers(), layout = windows(), undo = EdHistory.current(victim), ver = victim.ver;
    L.set('generate-new-buffer-name', () => victim.name);
    const refusal = await cmd('undo-tree-visualize').then(() => null, (err: Error) => err);
    assert.equal(victim.text, 'my draft'); assert.equal(victim.ver, ver); assert.equal(EdHistory.current(victim), undo);
    assert.ok(victim.modified && !victim.readOnly); assert.equal(source.text, 'saved history');
    assert.deepEqual(buffers(), before); assert.deepEqual(windows(), layout); assert.equal(layout[0].buffer, source);
    assert.match(refusal?.message ?? '', /fresh|in use|collision/i);
  });
  test(`history releases only buffers it still owns (${mode})`, async () => {
    const { E, source, cmd, buffers, preview } = await report();
    await cmd('undo-tree-visualize');
    const side = E.current, p = preview(), oldSide = side.text;
    p.mode = 'text-mode'; p.readOnly = false; p.file = '/my-file'; p.text = 'my unsaved file'; p.modified = true;
    side.name = 'my renamed controls';
    await assert.rejects(cmd('history-view-diff'), /changed|report/i);
    await cmd('history-view-quit');
    assert.ok(buffers().includes(side) && buffers().includes(p), 'quit must not kill repurposed buffers');
    assert.equal(side.text, oldSide); assert.equal(p.text, 'my unsaved file'); assert.ok(p.modified);
    assert.equal(source.text, 'saved history');
  });
  test(`failed second history allocation preserves the published tree (${mode})`, async () => {
    const { Ed, E, L, source, cmd, buffers, windows, preview } = await report();
    let inspected = 0;
    Ed.hooks.retainedHistory = () => ({ title: 'Journal', writerLabel: String, inspect: async () => {
      inspected++;
      return { version: 3, oldest: 0, latest: 3, at: null, by: null, text: 'journal', incarnation: 'fixture' };
    } });
    await cmd('undo-tree-visualize'); await cmd('history-view-parent'); await nextTurn();
    const before = buffers(), layout = windows(), side = E.current, p = preview();
    const shown = p.text, text = side.text, pt = side.pt;
    const gen = L.get('generate-new-buffer-name');
    L.set('generate-new-buffer-name', ([name]: [string]) => {
      if (name.includes('Preview')) throw new Error('preview allocation refused');
      return L.callProc(gen, [name]);
    });
    await assert.rejects(cmd('buffer-history'), /preview allocation refused/i);
    assert.equal(inspected, 1); assert.equal(E.current.name, side.name);
    assert.deepEqual(windows(), layout); assert.deepEqual(buffers(), before);
    assert.equal(side.text, text); assert.equal(side.pt, pt); assert.equal(preview(), p); assert.equal(p.text, shown);
    assert.equal(source.text, 'saved history');
    L.set('generate-new-buffer-name', gen);
    await cmd('buffer-history');
    assert.deepEqual(windows(), layout); assert.match(E.current.text, /Version 3 ·/); assert.equal(preview().text, 'journal');
    assert.ok(!buffers().includes(side) && !buffers().includes(p));
    await cmd('history-view-quit'); assert.equal(E.current, source); assert.equal(source.text, 'saved history');
  });
  test(`dedicated history destination refuses before changing windows or buffers (${mode})`, async () => {
    const { E, source, cmd, windows, buffers } = await report();
    const layout = windows(), before = buffers();
    E.sel.dedicated = true;
    await assert.rejects(cmd('undo-tree-visualize'), /dedicated/i);
    assert.equal(source.text, 'saved history'); assert.equal(E.current.name, source.name);
    assert.deepEqual(windows(), layout); assert.deepEqual(buffers(), before);
  });
  for (const command of ['undo-tree-visualize', 'buffer-history', "call-interactively 'buffer-history"]) {
    test(`deferred ${command} refuses a changed source (${mode})`, async () => {
      const { Ed, E, L, source, buffers, windows } = await report();
      const other = Ed.getBufferCreate('another project'), layout = windows(), before = buffers();
      L.evalText(`(begin (${command}) (switch-to-buffer "another project"))`);
      await Ed.whenIdle();
      assert.equal(E.current.name, other.name); assert.deepEqual(windows(), layout); assert.equal(layout[0].buffer, other);
      assert.deepEqual(new Set(buffers()), new Set(before));
      assert.equal(source.text, 'saved history'); assert.equal(other.text, '');
    });
  }
  for (const action of ['history-view-restore', 'history-view-compare']) {
    test(`${action} refuses a non-node line (${mode})`, async () => {
      const { E, source, cmd, windows, buffers, preview } = await report();
      await cmd('undo-tree-visualize'); await cmd('history-view-parent'); await nextTurn();
      const side = E.current, p = preview(), layout = windows(), before = buffers(), text = side.text;
      assert.equal(p.text, ''); assert.equal(source.text, 'saved history');
      for (const pos of [0, side.text.length]) {
        side.pt = pos;
        await assert.rejects(cmd(action), /row|node/i);
        assert.equal(side.pt, pos); assert.equal(side.text, text); assert.equal(p.text, '');
        assert.equal(source.text, 'saved history'); assert.equal(E.current, side);
        assert.deepEqual(windows(), layout); assert.deepEqual(buffers(), before);
      }
    });
  }
  test(`history refuses a tree page missing its range line (${mode})`, async () => {
    const { E, L, source, cmd, windows, buffers } = await report();
    const layout = windows(), before = buffers(), publish = L.get('%history-publish!');
    L.set('%history-publish!', (args: Edwin[]) => { args[4] = ''; return L.callProc(publish, args); });
    await assert.rejects(cmd('undo-tree-visualize'), /range|layout|page/i);
    assert.equal(source.text, 'saved history'); assert.equal(E.current, source);
    assert.deepEqual(windows(), layout); assert.deepEqual(buffers(), before);
  });
  test(`journal comparison cannot use a header as a version row (${mode})`, async () => {
    const { Ed, E, source, cmd, windows, buffers, preview } = await report();
    Ed.hooks.retainedHistory = () => ({ title: 'Journal', writerLabel: String,
      inspect: async () => ({ version: 3, oldest: 0, latest: 3, at: null, by: null, text: 'journal', incarnation: 'fixture' }) });
    await cmd('buffer-history');
    const layout = windows(), before = buffers(), side = E.current, p = preview(), text = side.text;
    side.pt = 0;
    await assert.rejects(cmd('history-view-compare'), /row|version/i);
    assert.equal(side.text, text); assert.equal(p.text, 'journal'); assert.equal(source.text, 'saved history');
    assert.deepEqual(windows(), layout); assert.deepEqual(buffers(), before);
  });
  test(`history rolls back a refused preview placement (${mode})`, async () => {
    const { Ed, E, source, cmd, windows, buffers, preview } = await report();
    Ed.hooks.retainedHistory = () => ({ title: 'Journal', writerLabel: String,
      inspect: async () => ({ version: 3, oldest: 0, latest: 3, at: null, by: null, text: 'journal', incarnation: 'fixture' }) });
    await cmd('undo-tree-visualize'); await cmd('history-view-parent'); await nextTurn();
    const before = buffers(), layout = windows(), side = E.current, p = preview(), pt = side.pt;
    const prepare = Ed.hooks.prepareBuffer;
    Ed.hooks.prepareBuffer = (b: Edwin) => {
      if (b.mode === 'history-preview-mode' && b !== p) throw new Error('placement refused');
      prepare(b);
    };
    await assert.rejects(cmd('buffer-history'), /placement refused/);
    assert.equal(E.current.name, side.name); assert.equal(preview(), p); assert.equal(side.pt, pt);
    assert.deepEqual(windows(), layout); assert.deepEqual(buffers(), before);
    assert.equal(p.text, ''); assert.equal(source.text, 'saved history');
    await cmd('history-view-restore'); await nextTurn(); assert.equal(source.text, '');
  });
  test(`history refuses a preview repurposed during placement (${mode})`, async () => {
    const { Ed, E, source, cmd, windows, buffers } = await report();
    const layout = windows(), before = buffers(), prepare = Ed.hooks.prepareBuffer;
    let repurposed: Edwin;
    Ed.hooks.prepareBuffer = (b: Edwin) => {
      if (b.mode === 'history-preview-mode') { repurposed = b; b.text = 'local draft'; b.modified = true; }
      prepare(b);
    };
    const refusal = await cmd('undo-tree-visualize').then(() => null, (err: Error) => err);
    assert.equal(repurposed.text, 'local draft'); assert.ok(repurposed.modified);
    assert.equal(E.current.name, source.name); assert.equal(source.text, 'saved history');
    assert.deepEqual(windows(), layout); assert.deepEqual(new Set(buffers()), new Set([...before, repurposed]));
    assert.match(refusal?.message ?? '', /changed|repurposed/i);
  });
  for (const seek of ['absolute', 'counted time']) test(`failed journal seek yields to the newer ${seek} request (${mode})`, async () => {
    const { Ed, E, source, cmd, preview } = await report();
    const denied = Promise.withResolvers<never>(), started = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    Ed.hooks.retainedHistory = () => ({ title: 'Journal', writerLabel: String, inspect: async (req: Edwin) => {
      calls.push({ ...req });
      if (calls.length === 2) { started.resolve(); return denied.promise; }
      const version = (req.version ?? 3) + (req.offset ?? 0);
      return { version, oldest: 0, latest: 3, at: null, by: null, text: `v${version}`, incarnation: 'fixture' };
    } });
    await cmd('buffer-history');
    const side = E.current, p = preview();
    const absolute = seek === 'absolute', first = absolute ? { version: 1 } : { time: 123 };
    if (absolute) await cmd('history-view-goto', 1); else await cmd('history-view-time', '123');
    await started.promise;
    if (absolute) await cmd('history-view-goto', 2); else await cmd('history-view-next', 1);
    assert.deepEqual(calls, [{}, first]); assert.equal(p.text, 'v3');
    denied.reject(new Error('previous seek failed'));
    const end = performance.now() + 2000;
    while (p.text !== 'v2' && !side.text.includes('previous seek failed') && performance.now() < end)
      await new Promise(resolve => setTimeout(resolve, 2));
    assert.deepEqual(calls, absolute ? [{}, first, { version: 2 }] : [{}, first, first, { version: 3, offset: -1 }]);
    assert.match(side.text, /Version 2 ·/);
    assert.equal(p.text, 'v2'); assert.equal(E.current, side); assert.equal(source.text, 'saved history');
  });
}
