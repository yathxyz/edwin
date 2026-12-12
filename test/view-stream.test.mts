import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`view stream page transactions (${mode})`, async () => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const buf = Ed.E.current, old = buf.text;
  const frame = () => Ed.makeFrame(null, { buffer: buf, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const a = frame(), b = frame(); Ed.selectFrame(a);
  const open = (owner: Edwin = a, spec: Edwin = [L.intern('jobs')]) => L.call('view-stream-open', [owner, spec]);
  const next = (s: Edwin, n = 64, ms = 4) => Ed.callWithEditorIO(L.get('view-stream-next'), [s, n, ms]);
  const close = (s: Edwin) => L.call('view-stream-close!', [s]);
  assert.throws(() => open(b)); assert.throws(() => open(false)); assert.throws(() => open(a, ['jobs']));
  assert.throws(() => open(a, [L.intern('shell'), 'exit']));
  assert.throws(() => open(Ed.getBufferCreate('not-current')));
  let closed = 0, pulls = 0;
  // Deterministic producer with multibyte payloads and a slow final reply. Test the
  // shared byte budget independently of the shape/size of real diagnostic rows.
  const gate = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>();
  Ed.jobsView = () => {
    let i = 0;
    return { async read(limit: number, ms: number) {
      assert.ok(limit <= 64 && ms <= 4); pulls++;
      if (i === 100) { waiting.resolve(); await gate.promise; return { rows: [[100, 8, 'late']], done: true }; }
      const rows = [];
      while (i < 100 && rows.length < limit) rows.push([i++, 7, '界'.repeat(500)]);
      return { rows, done: false };
    }, close() { closed++; } };
  };
  const s = open();
  try {
    Ed.proc.replay(() => assert.throws(() => close(s)));
    await new Promise<void>(resolve => setTimeout(resolve, 0)); // replay covers this turn's microtasks
    for (const [n, ms] of [[0, 1], [1.25, 1], [1, -1], [NaN, 1]]) await assert.rejects(next(s, n, ms));
    assert.equal(pulls, 0);
    Ed.viewStreams.tie(s, Ed.E.current);
    const spare = Ed.getBufferCreate('replacement owner');
    assert.throws(() => Ed.viewStreams.tie(s, spare));
    let cancelled = false;
    const reading = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    Ed.compileView = () => ({
      async read() { reading.resolve(); await finish.promise; return { rows: [], done: true }; },
      close() { cancelled = true; finish.resolve(); },
    });
    const child = open(a, [L.intern('compile'), 'fixture']);
    const blocked = next(child);
    await reading.promise;
    Ed.feedKey('C-g', true);
    await assert.rejects(blocked);
    assert.ok(cancelled, 'interrupting the Scheme wait closes its producer even without Scheme cleanup');
    Ed.selectFrame(b);
    await assert.rejects(next(s)); assert.throws(() => close(s)); assert.equal(closed, 0);
    Ed.selectFrame(a);
    let count = 0;
    while (count < 100) {
      const [rows, cont] = await next(s, 100000, 100000);
      assert.ok(rows.length && rows.length <= 64); assert.equal(cont, s);
      assert.ok(Buffer.byteLength(JSON.stringify(rows)) <= 32768);
      for (const [id, rev] of rows) { assert.equal(id, count++); assert.equal(rev, 7); }
    }
    const pending = next(s); await waiting.promise;
    await assert.rejects(next(s), /pending|busy/i);
    a.destroy(); await assert.rejects(pending); assert.equal(closed, 1);
    gate.resolve(); await Promise.resolve();
    assert.equal(buf.text, old);
    const owned = open(buf); L.call('kill-buffer', [buf]); assert.equal(closed, 2);
    await assert.rejects(next(owned));
    const local = open(b);
    Ed.sync.emit('state', 'connecting'); Ed.sync.emit('state', 'offline');
    assert.equal((await next(local, 1))[0][0][0], 0, 'a failed daemon probe does not end a local view');
    Ed.sync.emit('state', 'online'); Ed.sync.emit('state', 'offline');
    await assert.rejects(next(local), /closed|current/i, 'losing an established session cancels its views');
  } finally { gate.resolve(); b.destroy(); if (Ed.frameLive(a)) a.destroy(); }
});

for (const mode of ['direct', 'gen'] as const) {
  test(`exact page budgets clamp before conversion (${mode})`, async () => {
    const { Ed, L, EdHost } = freshFrame(mode);
    Ed.boot({ host: EdHost }); await Ed.whenIdle();
    const calls: unknown[] = [];
    Ed.jobsView = () => ({ async read(n: number, ms: number) {
      calls.push([n, ms]); return { rows: [[1, 1, 'ok']], done: true };
    }, close() {} });
    const stream = L.call('view-stream-open', [Ed.E.current, [L.intern('jobs')]]);
    const next = (n: unknown, ms: unknown) => Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, n, ms]);
    try {
      for (const bad of [0n, -(1n << 100n), 1.25, Infinity]) await assert.rejects(next(1, bad));
      const [[row]] = await next(1n << 100n, 1n << 200n);
      assert.equal(row[2], 'ok'); assert.deepEqual(calls, [[64, 4]]);
    } finally { L.call('view-stream-close!', [stream]); }
  });

  test(`buffered rows do not starve a queued close between byte-limited pages (${mode})`, async () => {
    const { Ed, L, EdHost } = freshFrame(mode);
    Ed.boot({ host: EdHost }); await Ed.whenIdle();
    const f = Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    Ed.selectFrame(f);
    Ed.jobsView = () => ({ async read() {
      return { rows: Array.from({ length: 10 }, (_, i) => [i, 1, '界'.repeat(2048)]), done: true };
    }, close() {} });
    const stream = L.call('view-stream-open', [f, [L.intern('jobs')]]);
    const next = () => Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, 10, 4]);
    try {
      const [rows, more] = await next(); assert.equal(more, stream); assert.ok(rows.length < 10);
      setTimeout(() => f.destroy(), 0);
      await assert.rejects(next(), /closed|live|current/i);
    } finally { if (Ed.frameLive(f)) f.destroy(); }
  });

  test(`a suspended page finishes in its frame without selecting it (${mode})`, async () => {
    const { Ed, L, EdHost } = freshFrame(mode);
    Ed.boot({ host: EdHost }); await Ed.whenIdle();
    const make = (name: string) => Ed.makeFrame(null, { buffer: Ed.getBufferCreate(name),
      backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    const a = make('frame A page'), b = make('frame B page');
    const read = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let closed = 0;
    Ed.jobsView = () => ({ valid: () => Ed.E.frame === a, async read() { read.resolve(); await finish.promise;
      return { rows: [[1, 1, 'A']], done: true }; }, close() { closed++; } });
    L.evalText('(define (read-in-owner s) (let ((p (view-stream-next s 1 4))) (message "Page A") (vector (selected-frame) (current-buffer) p)))');
    try {
      Ed.selectFrame(a);
      const stream = L.call('view-stream-open', [a, [L.intern('jobs')]]);
      const result = Ed.callWithEditorIO(L.intern('read-in-owner'), [stream]);
      await read.promise; Ed.selectFrame(b);
      assert.throws(() => Ed.viewStreams.next(stream, 1, 4));
      finish.resolve();
      const [owner, buffer, [[row]]] = await result;
      assert.equal(owner, a); assert.equal(buffer, a.sel.buffer); assert.equal(row[2], 'A');
      assert.equal(Ed.E.frame, b); assert.equal(Ed.E.current, b.sel.buffer);
      assert.equal(a.echo, 'Page A'); assert.notEqual(b.echo, 'Page A'); assert.equal(closed, 0);
    } finally { finish.resolve(); b.destroy(); a.destroy(); }
  });

  test(`C-g only interrupts the addressed foreground wait (${mode})`, async () => {
    const { Ed, EdHost } = freshFrame(mode);
    Ed.boot({ host: EdHost }); await Ed.whenIdle();
    const make = () => Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    const a = make(), b = make(), held = Promise.withResolvers<number>(), cancelled: string[] = [];
    const wait = (who: string) => Ed.jobs.waitFor(held.promise, () => cancelled.push(who)).catch(() => -1);
    try {
      Ed.selectFrame(a); const first = wait('A');
      Ed.selectFrame(b); const earlier = wait('earlier B'), last = wait('B');
      Ed.feedKey('C-g', true, b); assert.equal(await last, -1);
      held.resolve(42); assert.equal(await earlier, 42); assert.equal(await first, 42);
      assert.deepEqual(cancelled, ['B']);
    } finally { held.resolve(42); b.destroy(); a.destroy(); }
  });

  test(`an earlier job wait cannot take C-g from a later page command (${mode})`, async () => {
    const { Ed, EdHost, L } = freshFrame(mode);
    Ed.boot({ host: EdHost }); await Ed.whenIdle();
    const held = Promise.withResolvers<string>(), reading = Promise.withResolvers<void>();
    let aborted = false;
    const older = Ed.jobs.waitFor(held.promise, () => { aborted = true; }).catch(() => 'quit');
    Ed.jobsView = () => ({ async read() { reading.resolve(); await held.promise; return { rows: [], done: true }; }, close() {} });
    const s = L.call('view-stream-open', [Ed.E.current, [L.intern('jobs')]]);
    try {
      const read = Ed.callWithEditorIO(L.intern('view-stream-next'), [s, 1, 1]).then(() => 'done', () => 'quit');
      await reading.promise; Ed.feedKey('C-g', true); held.resolve('kept');
      assert.equal(await read, 'quit'); assert.equal(await older, 'kept'); assert.equal(aborted, false);
    } finally { held.resolve('kept'); L.call('view-stream-close!', [s]); }
  });
}
