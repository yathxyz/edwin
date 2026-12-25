import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FakeSocket, Msg } from './edit-client.mts';
import { startEdwin, type Edwin } from './headless.mts';

const cid = 'guard-replica-test';
type Op = [number, string, string];

// A wire driver rather than a second sync implementation: sequence, reply, and
// reconnect independently so the client must make decisions with incomplete info.
test('guarded source replica', { timeout: 5000 }, async t => {
  const { Ed, E, L, eval: evaluate } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
  const sent: Msg[] = [];
  let socket!: FakeSocket;
  const starting = Ed.sync.start({ cid: 'public-label', transport() {
    socket = {
      onopen: null, onmessage: null, onclose: null, onerror: null,
      close() { socket.onclose?.(); },
      send(raw) { sent.push(JSON.parse(raw)); },
    };
    return socket;
  } });
  t.after(() => Ed.sync.shutdown());
  const receive = (msg: Msg) => socket.onmessage!({ data: JSON.stringify(msg) });
  function welcome(guarded = true) {
    socket.onopen!();
    assert.equal(sent.at(-1)?.caps.guardedEdit, true);
    receive({ t: 'welcome', proto: 1, boot: 'same-daemon', imageEpoch: 'image', writer: cid, resume: 'private', caps: { guardedEdit: guarded } });
  }
  welcome();
  await starting;
  const last = (type: string, buf: string) => {
    const request = sent.findLast(m => m.t === type && m.buf === buf);
    assert.ok(request, `missing ${type} for ${buf}`);
    return request;
  };
  const count = (type: string) => sent.filter(m => m.t === type).length;
  const opened = (buf: string, ver: number, incarnation = 'inc-1') => {
    receive({ t: 'opened', rid: last('open', buf).rid, buf, ver, incarnation });
  };
  const snap = (buf: string, text: string, ver: number, incarnation = 'inc-1') => {
    receive({ t: 'snap', rid: last('open', buf).rid, buf, ver, text, meta: { incarnation, ver, file: null, mode: 'text-mode', anchors: [], locals: {} } });
    opened(buf, ver, incarnation);
  };
  async function source(name: string, text = 'abc') {
    const buf = `name:${name}`;
    const pending = Ed.sync.open(buf);
    snap(buf, text, 0);
    return await pending;
  }
  function basis(b: Edwin) {
    const valid = Ed.hooks.guardShared(b);
    assert.equal(typeof valid, 'function');
    return valid;
  }
  function guarded(b: Edwin, ops: Op[], history?: Edwin, delivery?: (group: string) => boolean) {
    const pending = Ed.hooks.commitGuarded(b, basis(b), ops, history, delivery) as Promise<void>;
    const request = last('guarded-edit', b.id);
    return { pending, request };
  }
  function sequenced(request: Msg) {
    receive({ t: 'edits', buf: request.buf, ver: request.base + 1, ops: request.ops, undo: request.undo, by: { kind: 'frame', cid }, guarded: true });
  }
  function result(request: Msg) {
    receive({ t: 'result', rid: request.rid, value: { ver: request.base + 1 } });
  }
  const history = (b: Edwin, undo: boolean, branch?: number) => Ed.hooks.planGuardedHistory(b, undo, branch);
  function reconnect(ctx: typeof t, guarded = true) {
    ctx.mock.timers.enable({ apis: ['setTimeout'] });
    try { socket.close(); ctx.mock.timers.tick(250); } finally { ctx.mock.timers.reset(); }
    welcome(guarded);
  }

  await t.test('a result does not install text; own sequenced delivery installs exactly once', async () => {
    const b = await source('both-proofs');
    const ops: Op[] = [[1, 'b', 'XX'], [3, 'c', 'Z']];
    const directBefore = count('edit');
    let deliveries = 0;
    const { pending, request } = guarded(b, ops, undefined, group => {
      deliveries++;
      assert.equal(group, request.undo.g);
      assert.equal(b.text, 'abc');
      assert.equal(E.inhibitModHooks, true);
      Ed.applyOps(b, ops, 'local');
      return true;
    });
    assert.equal(request.incarnation, 'inc-1');
    assert.equal(request.base, 0);
    assert.equal(b.text, 'abc');
    let resolved = false;
    void pending.then(() => { resolved = true; });
    result(request);
    await Promise.resolve();
    assert.equal(resolved, false);
    assert.equal(b.text, 'abc');
    assert.equal(b.sync.guardedPending, true);
    sequenced(request);
    await pending;
    sequenced(request); // an overlapping resume must not install it or record history twice
    assert.equal(b.text, 'aXXZ');
    assert.equal(deliveries, 1);
    assert.equal(count('edit'), directBefore, 'the accepted edit did not become a second ordinary submission');
    assert.equal(b.sync.guardedPending, false);
    assert.deepEqual(history(b, true).ops, [[3, 'Z', 'c'], [1, 'XX', 'b']]);
  });

  await t.test('optimistic direct OT can follow a guard without stealing its delivery or undo order', async () => {
    const b = await source('direct-follows');
    const valid = basis(b);
    let deliveries = 0;
    const { pending, request } = guarded(b, [[1, 'b', 'BB']], undefined, () => { deliveries++; return false; });
    Ed.applyOps(b, [[3, '', '!']], 'local');
    const direct = last('edit', b.id);
    assert.equal(b.text, 'abc!');
    assert.equal(Ed.hooks.guardShared(b), null);
    sequenced(request);
    assert.equal(b.text, 'aBBc!');
    assert.equal(b.sync.guardedPending, true, 'sequencing is not the correlated result');
    result(request);
    await pending;
    assert.equal(Ed.hooks.guardShared(b), null, 'the ordinary patch has not been acknowledged');
    receive({ t: 'ack', buf: b.id, seq: direct.seq, ver: 2 });
    assert.equal(deliveries, 0, 'transformed own delivery is not eligible for origin-specific UI');
    assert.equal(valid(), false);
    assert.deepEqual(history(b, true).ops, [[4, '!', '']], 'the direct group is after the guarded group');
    const n = count('guarded-edit');
    await assert.rejects(Ed.hooks.commitGuarded(b, valid, [[1, 'BB', 'B']]), /current acknowledged source/);
    assert.equal(count('guarded-edit'), n);
  });

  await t.test('guarded undo and redo move one tree edge only when sequenced', async () => {
    const b = await source('one-edge');
    const first = guarded(b, [[1, 'b', 'BB']]);
    sequenced(first.request); result(first.request); await first.pending;
    const undo = history(b, true);
    assert.equal(undo.g, first.request.undo.g);
    const inverse = guarded(b, undo.ops, undo);
    assert.equal(inverse.request.undo.of, first.request.undo.g);
    assert.equal(b.text, 'aBBc');
    sequenced(inverse.request); result(inverse.request); await inverse.pending;
    assert.equal(b.text, 'abc');
    assert.throws(() => history(b, true), /no recent exact undo edge/);
    const redo = history(b, false, 1);
    assert.equal(redo.g, inverse.request.undo.g);
    const forward = guarded(b, redo.ops, redo);
    sequenced(forward.request); result(forward.request); await forward.pending;
    assert.equal(b.text, 'aBBc');
    assert.equal(history(b, true).g, forward.request.undo.g);
    assert.throws(() => history(b, false), /no recent exact redo edge/);
    receive({ t: 'edits', buf: b.id, ver: 4, ops: [[0, '', '!']], by: { kind: 'frame', cid: 'peer' } });
    assert.throws(() => history(b, true), /intervening source edits/);
  });

  await t.test('a stale correlated failure leaves peer text and does not reload or retry', async () => {
    const b = await source('peer-wins');
    const { pending, request } = guarded(b, [[1, '', 'us']]);
    const openN = count('open'), sentN = count('guarded-edit');
    receive({ t: 'edits', buf: b.id, ver: 1, ops: [[1, '', 'peer']], by: { kind: 'frame', cid: 'peer' }, guarded: true, undo: { g: 'peer-1' } });
    receive({ t: 'error', rid: request.rid, buf: b.id, code: 'stale_base', msg: 'expected source version 0, found 1' });
    await assert.rejects(pending, /peer-wins: expected source version/);
    assert.equal(b.text, 'apeerbc');
    assert.equal(b.sync.guardedPending, false);
    assert.equal(count('open'), openN, 'the guarded refusal is not ordinary OT divergence');
    assert.equal(count('guarded-edit'), sentN);
  });

  await t.test('replicating a peer guard changes the source, not local modifying hooks', async () => {
    const b = await source('peer-hooks');
    Ed.setWindowBuffer(b); E.current = b;
    evaluate('(define guard-peer-hook-count 0)');
    L.call('%with-current-buffer', [b, evaluate(`(lambda ()
      (setq-local after-change-functions
        (list (lambda (beg end n) (set! guard-peer-hook-count (+ 1 guard-peer-hook-count))))))`)]);
    const peer = { kind: 'frame', cid: 'peer' };
    receive({ t: 'edits', buf: b.id, ver: 1, ops: [[1, 'b', 'XX']], by: peer, guarded: true, undo: { g: 'peer-guard' } });
    assert.equal(b.text, 'aXXc');
    assert.equal(Number(evaluate('guard-peer-hook-count')), 0);
    receive({ t: 'edits', buf: b.id, ver: 2, ops: [[3, 'c', 'Z']], by: peer });
    assert.equal(b.text, 'aXXZ');
    assert.equal(Number(evaluate('guard-peer-hook-count')), 1, 'ordinary sync still follows its existing hook policy');
  });

  await t.test('same-incarnation replay recovers missing delivery and result without resending', async ctx => {
    const b = await source('lost-both');
    let deliveries = 0;
    const valid = basis(b);
    const { pending, request } = guarded(b, [[1, 'b', 'confirmed']], undefined, () => { deliveries++; return false; });
    const sentN = count('guarded-edit');
    reconnect(ctx);
    assert.equal(valid(), false);
    const resume = last('open', b.id);
    assert.equal(resume.since, 0);
    assert.equal(resume.incarnation, 'inc-1');
    sequenced(request);
    assert.equal(b.sync.guardedPending, true);
    opened(b.id, 1);
    await pending;
    assert.equal(b.text, 'aconfirmedc');
    assert.equal(count('guarded-edit'), sentN);
    assert.equal(deliveries, 0, 'a reconnection never reuses a captured projection origin');
    assert.equal(history(b, true).g, request.undo.g);
  });

  await t.test('an already installed durable edit survives a lost result and replay without ops', async ctx => {
    const b = await source('lost-result');
    const { pending, request } = guarded(b, [[1, 'b', 'confirmed']]);
    sequenced(request);
    assert.equal(b.sync.guardedPending, true);
    const sentN = count('guarded-edit');
    reconnect(ctx);
    assert.equal(last('open', b.id).since, 1);
    opened(b.id, 1);
    await pending;
    assert.equal(b.text, 'aconfirmedc');
    assert.equal(count('guarded-edit'), sentN);
  });

  await t.test('a dropped reply on a live connection recovers only from the verified sequenced batch', async ctx => {
    const b = await source('dropped-reply');
    let deliveryAttempts = 0;
    ctx.mock.timers.enable({ apis: ['setTimeout'] });
    const { pending, request } = guarded(b, [[1, 'b', 'confirmed']], undefined, () => { deliveryAttempts++; return false; });
    const sentN = count('guarded-edit');
    try {
      sequenced(request);
      assert.equal(b.sync.guardedPending, true);
      ctx.mock.timers.tick(5000);
    } finally { ctx.mock.timers.reset(); }
    await pending;
    assert.equal(b.text, 'aconfirmedc', 'a declined special delivery falls back to ordinary application');
    assert.equal(deliveryAttempts, 1);
    assert.equal(count('guarded-edit'), sentN);
  });

  await t.test('a fresh incarnation with matching bytes never proves the old request', async ctx => {
    const b = await source('fresh-snapshot');
    const valid = basis(b);
    const { pending } = guarded(b, [[1, 'b', 'changed']]);
    const sentN = count('guarded-edit');
    reconnect(ctx);
    snap(b.id, 'achangedc', 1, 'inc-2');
    await assert.rejects(pending, /fresh-snapshot: guarded edit outcome is unknown/);
    assert.equal(valid(), false);
    assert.equal(b.text, 'achangedc', 'the fresh authoritative text is still installed');
    assert.equal(count('guarded-edit'), sentN);
    assert.throws(() => history(b, true), /no recent exact undo edge/);
    const next = guarded(b, [[1, 'changed', 'b']]);
    assert.equal(next.request.incarnation, 'inc-2');
    assert.equal(next.request.base, 1);
    sequenced(next.request); result(next.request); await next.pending;
  });

  await t.test('a guarded edit confirmed after its wait ended is undone in the order edwind gave it', async ctx => {
    const lose = (b: Edwin, request: Msg, pending: Promise<void>) => { // The answer is lost, the wait ends, then edwind replays.
      Ed.hooks.cancelGuarded(b);
      return assert.rejects(pending, /outcome is unknown/).then(() => assert.equal(b.sync.guardedPending, false, request.rid));
    };
    const type = (b: Edwin, text: string) => { E.cmdSeq++; Ed.applyOps(b, [[b.text.length, '', text]], 'local'); };
    const acks = (b: Edwin, ver: number) => { while (b.inflight) receive({ t: 'ack', buf: b.id, seq: b.inflight.seq, ver: ++ver }); return ver; };
    const undo = (b: Edwin) => { E.cmdSeq++; Ed.undoStep(b); return b.text; };

    await ctx.test('typed while it waited and after', async () => {
      const b = await source('late-typing');
      type(b, '0'); acks(b, 0);
      const { pending, request } = guarded(b, [[1, 'b', 'BB']]);
      type(b, '1');
      await lose(b, request, pending);
      type(b, '2');
      sequenced(request); opened(b.id, 2); assert.equal(acks(b, 2), 4);
      assert.equal(b.text, 'aBBc012');
      assert.deepEqual([undo(b), undo(b), undo(b), undo(b)], ['aBBc01', 'aBBc0', 'abc0', 'abc']);
      for (const text of ['abc0', 'aBBc0', 'aBBc01', 'aBBc012']) { E.cmdSeq++; Ed.redoStep(b); assert.equal(b.text, text); }
      acks(b, 4);
    });
    await ctx.test('edwind opens the source again before it makes the edit', async () => {
      const b = await source('late-held');
      const { pending, request } = guarded(b, [[1, 'b', 'BB']]);
      type(b, '1');
      await lose(b, request, pending);
      opened(b.id, 0); // The edit waits for a thread that holds the source; an open does not.
      type(b, '2');
      sequenced(request); acks(b, 1);
      assert.equal(b.text, 'aBBc12');
      assert.deepEqual([undo(b), undo(b), undo(b)], ['aBBc1', 'aBBc', 'abc']);
      acks(b, 3);
    });
    await ctx.test('another one is lost before it comes', async () => {
      const b = await source('late-second');
      const first = guarded(b, [[1, 'b', 'BB']]);
      await lose(b, first.request, first.pending);
      opened(b.id, 0);
      const second = guarded(b, [[0, 'a', 'A']]);
      type(b, '1');
      await lose(b, second.request, second.pending);
      sequenced(first.request); acks(b, 1);
      assert.equal(b.text, 'aBBc1');
      assert.deepEqual([undo(b), undo(b)], ['aBBc', 'abc']);
      acks(b, 2);
    });
    await ctx.test('edwind refuses it', async () => {
      const b = await source('late-refused');
      const { pending, request } = guarded(b, [[1, 'b', 'BB']]);
      await lose(b, request, pending);
      opened(b.id, 0);
      assert.equal(b.sync.late.length, 1);
      receive({ t: 'error', rid: request.rid, buf: b.id, code: 'stale_base', msg: 'refused' });
      assert.equal(b.sync.late.length, 0, 'nothing is kept of it');
      assert.equal(b.text, 'abc');
    });
    await ctx.test('what was typed is undone before it comes', async () => {
      const b = await source('late-undone');
      const { pending, request } = guarded(b, [[1, 'b', 'BB']]);
      type(b, '1');
      await lose(b, request, pending);
      assert.equal(undo(b), 'abc');
      sequenced(request); opened(b.id, 1); acks(b, 1);
      assert.equal(b.text, 'aBBc');
      assert.equal(undo(b), 'abc');
      acks(b, 3);
    });
    await ctx.test('an undo with nothing typed after it', async () => {
      const b = await source('late-undo');
      const first = guarded(b, [[1, 'b', 'BB']]);
      sequenced(first.request); result(first.request); await first.pending;
      const plan = history(b, true), { pending, request } = guarded(b, plan.ops, plan);
      await lose(b, request, pending);
      sequenced(request); opened(b.id, 2);
      assert.equal(b.text, 'abc');
      assert.equal(history(b, false).g, request.undo.g, 'it can be redone');
      assert.throws(() => history(b, true), /no recent exact undo edge/);
    });
  });

  await t.test('an older daemon cannot silently receive ordinary OT for a bounded operation', async ctx => {
    reconnect(ctx, false);
    const b = await source('old-daemon');
    const n = count('edit') + count('guarded-edit');
    assert.equal(Ed.hooks.guardShared(b), null);
    await assert.rejects(Ed.hooks.commitGuarded(b, () => true, [[1, 'b', 'B']]), /current acknowledged source/);
    assert.equal(count('edit') + count('guarded-edit'), n);
    assert.equal(b.text, 'abc');
  });
});
