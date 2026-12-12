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
  await keys('9 0 p'); assert.equal(p.text, 'x'.repeat(55));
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
