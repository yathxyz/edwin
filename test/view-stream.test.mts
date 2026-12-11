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
