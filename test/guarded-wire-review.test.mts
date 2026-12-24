import assert from 'node:assert/strict';
import { before, test, type TestContext } from 'node:test';
import { readFileSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { startEdwin, type Edwin } from './headless.mts';
import { freshFrame } from './frame-runtime.mts';
import { makeDir, type FakeSocket, type Msg } from './edit-client.mts';
import { Server, loadConfig, makeLog } from '../server/main.mts';
import { Buffers, type SBuf } from '../server/buffers.mts';
import { Client } from '../server/session.mts';
import { CLIENT_QUEUE_CAP, encode, type GuardedEditMsg, type Op } from '../server/proto.mts';
import { RetainedHistory, type HistoryBatch } from '../src/retained-history.mts';

const OT = createRequire(import.meta.url)('../src/ot.ts');
let Ed: Edwin;
before(async () => { ({ Ed } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false })); });

// Real sequencer, journal and session lifecycle, without opening a listening socket.
function local(t: TestContext, version = 0, text = '') {
  const dir = makeDir(), server = new Server(loadConfig(dir.file), makeLog('error'));
  server.Ed = Ed;
  const buffers = server.buffers = new Buffers({ Ed, auth: server.auth, stateDir: dir.dirs.state, log: server.log });
  const sb = buffers.create({ id: 'name:wire', jid: 'wire', name: 'wire', file: null, text });
  sb.ver = version; buffers.startJournal(sb);
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) if (!c.closed) c.onClose();
    sb.hold = null; buffers.seq.drainHeld(sb);
    await buffers.shutdown(); rmSync(dir.root, { recursive: true, force: true });
  });
  function client(receive?: (msg: Msg) => void, handshake = true) {
    const socket = new Socket(); t.mock.method(socket, 'write', (raw: string | Buffer) => { if (receive) receive(JSON.parse(String(raw))); return true; });
    const c = new Client(server, socket); clients.push(c);
    if (handshake) c.onHello({ t: 'hello', proto: 1, cid: 'abcd1234', device: 'büro 🎵', kind: 'frame', caps: { guardedEdit: true, writerIdentity: true } });
    return c;
  }
  return { sb, buffers, client, journal: () => readFileSync(join(dir.dirs.state, 'buffers', 'wire.jsonl')) };
}
function guard(sb: SBuf, rid: number, ops: Op[]): GuardedEditMsg {
  return { t: 'guarded-edit', rid: String(rid), buf: sb.id, incarnation: sb.incarnation, base: sb.ver, ops, undo: { g: 'guarded-' + rid } };
}
function watch(p: Promise<unknown>) {
  let value = 'waiting';
  void p.then(() => { value = 'success'; }, (e: Error & { code?: string }) => { value = e.code || e.message; });
  return () => value;
}
function hold(sb: SBuf) {
  sb.hold = { ops: [], get thread(): never { throw new Error('request admission must not run the holder'); } };
}

for (const kind of ['ordinary', 'guarded'] as const) test(`12: ${kind} held edit is released on close, before hold release`, async t => {
  const { sb, buffers, client } = local(t), c = client();
  await buffers.open(c, { buf: sb.id }, {}); hold(sb);
  const ops: Op[] = [[0, '', 'not sequenced']];
  const outcome = watch(kind === 'ordinary' ? buffers.seq.edit(c, sb, { ops, base: 0, seq: 1, undo: undefined }) : buffers.seq.guardedEdit(c, guard(sb, 1, ops)));
  if (kind === 'ordinary') c.onClose(); else buffers.close(c, sb);
  await turn();
  assert.equal(outcome(), 'no_buffer');
  sb.hold = null; buffers.seq.drainHeld(sb); await turn();
  assert.equal(sb.ver, 0); assert.equal(sb.text, '');
});

test('a frame of an older incarnation: what the same journal proves is replayed, all else is a snapshot', async t => {
  const { sb, buffers, client } = local(t), got: Msg[] = [], writer = client();
  await buffers.open(writer, { buf: sb.id }, {});
  for (const [i, s] of ['a', 'b', 'c'].entries()) await buffers.seq.edit(writer, sb, { ops: [[i, '', s]], base: i, seq: i + 1, undo: { g: i + 1 } });
  const text = sb.history.text;
  const reopen = async (h = OT.hash('a'), incarnation = 'wire.before') => {
    got.length = 0;
    const c = client(m => got.push(m)); got.length = 0;
    await buffers.open(c, { buf: sb.id }, { rid: 'r', since: 1, incarnation, h });
    return got.map(m => m.t).join(' ');
  };
  assert.equal(await reopen(), 'edits edits meta opened', 'with the metadata, which a restart may have changed');
  assert.equal(got.at(-1)!.continues, 'wire.before'); assert.equal(got.at(-1)!.incarnation, sb.incarnation);
  assert.equal(await reopen(OT.hash('x')), 'snap opened', 'another text at that version');
  assert.equal(await reopen(OT.hash('a'), 'recreated.before'), 'snap opened', 'the same text in the journal of another buffer');
  assert.equal(got.at(-1)!.continues, undefined);

  let walks = 0;
  const during = (what: () => void) => t.mock.method(sb.history, 'text', async (...args: Parameters<typeof text>) => {
    if (!walks++) { what(); throw new Error('lost'); }
    return text.apply(sb.history, args);
  });
  let walk = during(() => sb.history.drop(sb.history.entries.get(1)!));
  assert.equal(await reopen(), 'edits edits meta opened', 'trimmed under the walk, but not what is replayed'); assert.equal(walks, 2);
  walk.mock.restore(); walks = 0; walk = during(() => {});
  assert.equal(await reopen(), 'snap opened', 'a walk that fails by itself is not repeated'); assert.equal(walks, 1);
  walk.mock.restore();

  walk = t.mock.method(sb.history, 'text', async (...args: Parameters<typeof text>) => {
    buffers.byId.delete(sb.id); sb.id = 'name:renamed'; buffers.byId.set(sb.id, sb);
    return text.apply(sb.history, args);
  });
  assert.equal(await reopen(), 'moved'); assert.deepEqual([got[0].rid, got[0].buf, got[0].to], ['r', 'name:wire', 'name:renamed']);
});

test('cancelling while reconstructing one large journal batch discards the preview', async t => {
  const { sb } = local(t), batch = Array.from({ length: 1024 }, (_, i): Op => [i, '', 'x']);
  let closed = false;
  const log = new RetainedHistory<string, HistoryBatch<string>>(() => new Error('lost'), async () => { closed = true; });
  log.start(0, '', { at: 0, by: null });
  sb.ed.text = 'next' + 'x'.repeat(batch.length);
  log.push({ ops: batch, ver: 1, bytes: 32 * batch.length, at: 1, by: 'me' }, sb.ed.rope);
  log.push({ ops: [[0, '', 'next']], ver: 2, bytes: 36, at: 2, by: 'me' }, sb.ed.rope);
  await assert.rejects(log.text(1, 2, sb.ed.rope, () => { if (closed) throw new Error('closed'); }), /closed/);
  assert.equal(sb.text, 'next' + 'x'.repeat(batch.length));
});

test('cancelling a journal inspection releases its held read, not another frame or connection', async t => {
  const { sb, buffers, client } = local(t), left: Msg[] = [], right: Msg[] = [];
  const a = client(m => left.push(m)), b = client(m => right.push(m));
  for (const c of [a, b]) await buffers.open(c, { buf: sb.id }, {});
  hold(sb);
  const read = { t: 'call', rid: 'read-page', frame: 1, cmd: 'buffer-history', buf: sb.id, args: [{ action: 'inspect' }] };
  a.onLine(JSON.stringify(read), 128); b.onLine(JSON.stringify(read), 128);
  const result = (messages: Msg[]) => messages.find(m => m.rid === read.rid);
  a.dispatch({ t: 'interrupt', rid: read.rid, frame: 2 }); await turn();
  assert.equal(result(left), undefined);
  a.dispatch({ t: 'interrupt', rid: read.rid, frame: 1 }); await turn();
  assert.match(result(left)?.error?.report ?? '', /cancelled/i, 'read ended before the source was released');
  assert.equal(result(right), undefined, 'the same rid on the other connection still waits');
  sb.hold = null; buffers.seq.drainHeld(sb); await turn();
  assert.equal(result(right)?.value?.version, 0); assert.equal(sb.ver, 0);
});

for (const mode of ['direct', 'gen'] as const) for (const timing of ['held', 'committed', 'failed', 'old daemon'] as const)
  test(`journal restore outcome: ${timing} (${mode})`, { timeout: 5000 }, async t => {
    const { sb, buffers, client, journal } = local(t, 0, 'old');
    await buffers.seq.commit(sb, buffers.seq.applyBatch(sb, [[0, 'old', 'new']], { kind: 'server' }), null);
    const before = journal(), { Ed: editor, EdHost } = freshFrame(mode);
    editor.boot({ host: EdHost, served: true });
    const keys = async (s: string) => { for (const k of editor.kbd(s).split(' ')) editor.feedKey(k, true); await editor.whenIdle(); };
    let restore: Msg | undefined, delivered = false;
    const received = Promise.withResolvers<Msg>();
    const c = client(m => queueMicrotask(() => {
      if (m.t === 'welcome' && timing === 'old daemon') delete m.caps.historyRestoreCancel;
      if (restore && m.rid === restore.rid && (m.t === 'result' || m.t === 'error')) {
        delivered = true;
        if (timing === 'committed') editor.feedKey('C-g', true); // Durable, but not yet delivered.
        received.resolve(m);
      }
      socket.onmessage!({ data: JSON.stringify(m) });
    }), false);
    const socket: FakeSocket = {
      onopen: null, onmessage: null, onclose: null, onerror: null,
      close() { c.onClose(); },
      send(raw) {
        const m = JSON.parse(raw);
        if (m.cmd === 'buffer-history' && m.args[0].action === 'restore') restore = m;
        c.onLine(raw, Buffer.byteLength(raw) + 1);
      },
    };
    const start = editor.sync.start({ transport: () => socket }); socket.onopen!(); await start;
    t.after(() => editor.sync.shutdown());
    const b = await editor.sync.open(sb.id); editor.setWindowBuffer(b);
    await keys('g H'); const side = editor.E.current;
    await keys('n');
    while (side.text.includes('Loading journal…') && !t.signal.aborted) await new Promise(resolve => setTimeout(resolve, 1));
    assert.match(side.text, /Version 0 ·/);
    const shown = side.text;
    if (timing === 'held') hold(sb);
    const writing = Promise.withResolvers<void>(), flush = Promise.withResolvers<void>();
    if (timing === 'failed') t.mock.method(sb.journal!, 'append', () => { writing.resolve(); return flush.promise; });
    await keys('R');
    if (timing === 'old daemon') {
      assert.equal(restore, undefined, 'do not dispatch an uncancellable restore');
      assert.match(side.text, /update.*edwind/i); assert.equal(sb.ver, 1); return;
    }
    assert.ok(restore);
    if (timing === 'held') {
      c.dispatch({ t: 'interrupt', rid: restore.rid, frame: restore.frame + 1 });
      client().dispatch({ t: 'interrupt', rid: restore.rid, frame: restore.frame });
      await turn(); assert.equal(delivered, false, 'only the calling frame may cancel this restore');
      await keys('C-g'); await turn();
      assert.equal(delivered, true, 'cancellation releases the wait before the holder finishes');
      sb.hold = null; buffers.seq.drainHeld(sb);
    } else if (timing === 'failed') {
      await writing.promise; await keys('C-g'); flush.reject(new Error('disk sync failure'));
    }
    const reply = await received.promise; await turn();
    if (timing === 'committed') {
      assert.equal(sb.text, 'old'); assert.equal(b.text, 'old'); assert.equal(sb.ver, 2);
      assert.ok(editor.E.current === b, 'a successful restore returns to its source despite the late quit');
      assert.match(editor.E.echo, /Restored journal version 0/);
    } else {
      assert.equal(sb.text, 'new'); assert.equal(b.text, 'new'); assert.equal(sb.ver, 1);
      assert.ok(journal().equals(before)); assert.equal(editor.E.current, side);
      if (timing === 'held') { assert.equal(reply.error?.condition, 'quit'); assert.equal(side.text, shown); }
      else assert.match(side.text, /disk sync failure/);
    }
  });

test('12: held ordinary and guarded requests share a bounded retained-byte budget', async t => {
  const { sb, buffers, client } = local(t), a = client(), b = client();
  for (const c of [a, b]) await buffers.open(c, { buf: sb.id }, {});
  hold(sb);
  const ops: Op[] = [[0, '', '\u0001'.repeat(Math.ceil(CLIENT_QUEUE_CAP / 12))]];
  const first = watch(buffers.seq.edit(a, sb, { base: 0, seq: 1, ops, undo: undefined }));
  const second = watch(buffers.seq.guardedEdit(b, guard(sb, 1, ops)));
  await turn(); assert.equal(first(), 'waiting'); assert.equal(second(), 'too_large');
  buffers.close(a, sb); await turn(); assert.equal(first(), 'no_buffer');
  const next = watch(buffers.seq.guardedEdit(b, guard(sb, 2, ops)));
  await turn(); assert.equal(next(), 'waiting', 'closing the first grant returns its byte allowance');
  buffers.close(b, sb); await turn(); assert.equal(next(), 'no_buffer'); assert.equal(sb.ver, 0);
});

test('12: held ordinary admission charges the framed length, not a reconstruction', async t => {
  const { sb, buffers, client } = local(t), c = client();
  await buffers.open(c, { buf: sb.id }, {}); hold(sb);
  const outcome = watch(c.onEdit({ t: 'edit', buf: sb.id, base: 0, seq: 1, ops: [[0, '', '!']] }, CLIENT_QUEUE_CAP + 1));
  await turn(); assert.equal(outcome(), 'too_large'); assert.equal(sb.ver, 0);
});

test('12: a tentative head does not retain unbounded guarded requests outside hold accounting', async t => {
  const { sb, buffers, client } = local(t), c = client();
  await buffers.open(c, { buf: sb.id }, {});
  const entry = buffers.seq.applyBatch(sb, [[0, '', 'pending']], { kind: 'server' });
  const sync = Promise.withResolvers<void>(); entry.pending = sync.promise;
  const outcome = watch(buffers.seq.guardedEdit(c, guard(sb, 1, [[7, '', '!']])));
  try { await turn(); assert.equal(outcome(), 'stale_base'); }
  finally { buffers.close(c, sb); delete entry.pending; sync.resolve(); }
  assert.equal(sb.ver, 1); assert.equal(sb.text, 'pending');
});

test('12: tiny ordinary held requests are limited by count and expire without a hold release', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sb, buffers, client } = local(t), c = client();
  await buffers.open(c, { buf: sb.id }, {}); hold(sb);
  const waiters = Array.from({ length: 65 }, (_, i) => watch(buffers.seq.edit(c, sb, { base: 0, seq: i + 1, ops: [[0, '', 'a']], undo: undefined })));
  await turn();
  assert.equal(waiters[0](), 'waiting'); assert.equal(waiters.at(-1)!(), 'too_large');
  t.mock.timers.tick(10000); await turn();
  assert.notEqual(waiters[0](), 'waiting'); assert.equal(sb.ver, 0);
});

// Fill a genuine encoded envelope up to a known boundary. The last bytes depend
// on attribution, undo, version, framing and (when due) the decimal text hash.
for (const over of [true, false]) test(`13: hash-due guarded publication ${over ? 'one byte over' : 'at'} the wire budget`, async t => {
  const old = '🎵\u0001'.repeat(32), { sb, buffers, client, journal } = local(t, 49, old), c = client();
  await buffers.open(c, { buf: sb.id }, {});
  const ops: Op[] = [[0, old, '!']], msg = guard(sb, 1, ops);
  msg.undo.of = 'previous';
  const h = Math.imul(0x811c9dc5 ^ '!'.charCodeAt(0), 0x01000193) >>> 0; // FNV-1a, a nine-digit hash
  const packet = { t: 'edits', buf: sb.id, ver: 50, by: c.by(), ops, guarded: true, undo: msg.undo, h };
  const pad = CLIENT_QUEUE_CAP - Buffer.byteLength(encode(packet)) + Number(over);
  // The text ops are small in this fixture; the device metadata is also part of fan-out.
  c.device += 'x'.repeat(pad);
  const before = journal();
  const outcome = await buffers.seq.guardedEdit(c, msg).then(() => 'success', e => e.code);
  assert.equal(outcome, over ? 'too_large' : 'success');
  assert.equal(sb.ver, over ? 49 : 50); assert.equal(sb.text, over ? old : '!');
  if (over) assert.ok(journal().equals(before), 'refuse before journal append');
});

test('13: legacy oversized replay falls back to one complete snapshot', async t => {
  const old = '\u0001'.repeat(Math.ceil(CLIENT_QUEUE_CAP / 6)), { sb, buffers, client } = local(t, 0, old);
  const entry = buffers.seq.applyBatch(sb, [[0, old, 'now']], { kind: 'server' });
  await buffers.seq.commit(sb, entry, null);
  const frames: Msg[] = [], c = client(m => frames.push(m));
  await buffers.open(c, { buf: sb.id }, { since: 0 });
  assert.equal(c.closed, false);
  assert.deepEqual(frames.filter(m => m.t === 'snap' || m.t === 'edits').map(m => [m.t, m.ver, m.text]), [['snap', 1, 'now']]);
});

test('guard submission and receipt deadlines', async t => {
  let socket!: FakeSocket;
  const sent: Msg[] = [], writer = 'abcd1234';
  const starting = Ed.sync.start({ cid: writer, transport() {
    return socket = { onopen: null, onmessage: null, onclose: null, onerror: null,
      close() { socket.onclose?.(); }, send(raw) { sent.push(JSON.parse(raw)); } };
  } });
  t.after(() => Ed.sync.shutdown());
  const receive = (msg: Msg) => socket.onmessage!({ data: JSON.stringify(msg) });
  socket.onopen!(); receive({ t: 'welcome', proto: 1, boot: 'same', imageEpoch: 'image', writer, resume: 'private', caps: { guardedEdit: true } }); await starting;
  async function source(buf: string) {
    const p = Ed.sync.open(buf), { rid } = sent.at(-1)!;
    receive({ t: 'snap', buf, rid, ver: 0, text: 'a', meta: { incarnation: 'test', ver: 0, mode: 'text-mode', anchors: [], locals: {} } });
    receive({ t: 'opened', buf, rid, ver: 0, incarnation: 'test' }); return await p;
  }
  const count = () => sent.filter(m => m.t === 'guarded-edit').length;
  await t.test('13: escaped paste is refused before sending a packet', async () => {
    const b = await source('name:wire-paste'), n = count();
    const p = Ed.hooks.commitGuarded(b, Ed.hooks.guardShared(b), [[1, '', '\u0002'.repeat(Math.ceil(CLIENT_QUEUE_CAP / 6))]]);
    const outcome = watch(p); await turn();
    assert.equal(count(), n); assert.equal(outcome(), 'too_large'); assert.equal(b.text, 'a');
  });
  await t.test('a guarded edit that a restarted edwind replays is confirmed', async () => {
    const buf = 'name:wire-restart', b = await source(buf);
    const outcome = watch(Ed.hooks.commitGuarded(b, Ed.hooks.guardShared(b), [[1, '', 'draft']])), { undo } = sent.at(-1)!;
    const edits = (ver: number) => receive({ t: 'edits', buf, ver, ops: [[1, '', 'draft']], by: { cid: writer, kind: 'frame' }, undo, guarded: true });
    edits(2); // One is missing: the frame opens the buffer again.
    const { rid, since, incarnation } = sent.at(-1)!; assert.deepEqual([since, incarnation], [0, 'test']);
    edits(1); receive({ t: 'opened', buf, rid, ver: 1, incarnation: 'restarted', continues: 'test' });
    await turn();
    assert.equal(outcome(), 'success'); assert.equal(b.text, 'adraft'); assert.equal(b.sync.incarnation, 'restarted');
  });
  for (const action of ['silent', 'cancel', 'result-only', 'disconnect']) await t.test(`12: ${action} guard wait ends explicitly without retry`, async ctx => {
    const b = await source(`name:wire-${action}`), n = count();
    ctx.mock.timers.enable({ apis: ['setTimeout'] });
    let deliveries = 0;
    const p = Ed.hooks.commitGuarded(b, Ed.hooks.guardShared(b), [[1, '', 'draft']], undefined, () => { deliveries++; return false; });
    const request = sent.at(-1)!;
    let error = ''; void p.catch((e: Error) => { error = e.message; });
    if (action === 'result-only') receive({ t: 'result', rid: request.rid, value: { ver: 1 } });
    if (action === 'cancel') Ed.hooks.cancelGuarded?.(b);
    if (action === 'disconnect') socket.close();
    if (action !== 'cancel') ctx.mock.timers.tick(5000);
    await turn();
    assert.match(error, action === 'result-only' ? /accepted.*not confirm.*inspect/i : /outcome is unknown.*inspect/i);
    assert.equal(b.sync.guardedPending, false);
    assert.equal(b.text, 'a'); assert.equal(count(), n + 1);
    if (action === 'silent' || action === 'result-only') {
      const late = { t: 'edits', buf: b.id, ver: 1, ops: request.ops, undo: request.undo, by: { kind: 'frame', cid: writer }, guarded: true };
      receive(late); receive(late);
      assert.equal(b.text, 'adraft'); assert.equal(deliveries, 0);
    } else if (action === 'cancel') {
      const sentBefore = sent.length;
      receive({ t: 'error', rid: request.rid, buf: b.id, code: 'stale_base', msg: 'late refusal' });
      assert.equal(sent.length, sentBefore, 'a late refusal is not ordinary OT divergence');
    }
  });
});
