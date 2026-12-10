import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { Buffers, type SBuf } from '../server/buffers.mts';
import { Client } from '../server/session.mts';
import { Authority } from '../server/paths.mts';
import { Scheduler, type Thread } from '../server/threads.mts';
import type { Server } from '../server/main.mts';
import type { EditRequest } from '../server/sequencer.mts';
import { makeDir, type Msg } from './edit-client.mts';
import { startEdwin } from './headless.mts';

const { Ed, L } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
function fixture(t: TestContext, id: string) {
  const dir = makeDir();
  const buffers = new Buffers({ Ed, auth: new Authority(dir.cfg), stateDir: dir.dirs.state, log: console });
  const server = { Ed, buffers, log: console } as unknown as Server;
  // An unconnected client: test admission and delivery at the buffer boundary without a listener.
  const client = new Client(server, new Socket());
  clearInterval(client.pinger); clearTimeout(client.helloTimer);
  client.cid = 'writer-1'; client.kind = 'frame'; client.caps = { guardedEdit: true, writerIdentity: true };
  const messages: Msg[] = [];
  client.send = client.sendBulk = client.sendBulkish = m => { messages.push(m); };
  const sb = buffers.resolve(id, true) as SBuf;
  t.after(async () => { await buffers.shutdown(); rmSync(dir.root, { recursive: true, force: true }); });
  return { client, sb, buffers, server, messages };
}

test('lost ordinary ACK can be recovered, but reusing its seq for a different edit cannot acknowledge it', async t => {
  const { client, sb, buffers, messages } = fixture(t, 'name:sequence');
  await buffers.open(client, { buf: sb.id }, { rid: 'open' });
  const first: EditRequest = { seq: 1, base: 0, ops: [[0, '', 'abc']], undo: { g: 1 } };
  await buffers.seq.edit(client, sb, first);
  await buffers.seq.edit(client, sb, first);
  assert.deepEqual(messages.filter(m => m.t === 'ack').map(m => [m.seq, m.ver]), [[1, 1], [1, 1]]);
  await assert.rejects(buffers.seq.edit(client, sb, { ...first, ops: [[0, '', 'other']] }), /sequence|seq|different edit/i);
  await assert.rejects(buffers.seq.edit(client, sb, { ...first, base: 1, ops: [[0, '', 'other']] }), /sequence|seq|different edit/i);
  assert.equal(sb.ver, 1); assert.equal(sb.text, 'abc');
  // The next write starts before a concurrent insertion. Either its original packet or its
  // rebased canonical packet is a legitimate resend at the original commit boundary.
  const second: EditRequest = { seq: 2, base: 0, ops: [[0, '', 'Z']], undo: { g: 2 } };
  await buffers.seq.edit(client, sb, second);
  await buffers.seq.edit(client, sb, second);
  await buffers.seq.edit(client, sb, { ...second, base: 1, ops: [[3, '', 'Z']] });
  assert.equal(sb.ver, 2); assert.equal(sb.text, 'abcZ');
  assert.deepEqual(messages.filter(m => m.t === 'ack' && m.seq === 2).map(m => m.ver), [2, 2, 2]);
});

test('open captures only committed text during a dirty thread hold', async t => {
  const { client, sb, buffers, server, messages } = fixture(t, 'name:dirty-hold');
  const scheduler = Object.assign(Object.create(Scheduler.prototype), { server, log: console }) as Scheduler;
  const thread = { held: new Set(), by: { kind: 'server' } } as unknown as Thread;
  const hold = scheduler.hold(thread, sb);
  Ed.editText(sb.ed, 0, 0, 'held'); hold.ops.push([0, '', 'held']);
  buffers.seq.flushHold = b => { scheduler.flush(b); };
  const opening = buffers.open(client, { buf: sb.id }, { rid: 'during-hold' });
  scheduler.release(thread);
  await opening; await Promise.all(thread.flushes ?? []);
  const snap = messages.find(m => m.t === 'snap'); assert.ok(snap);
  const states = ['', 'held'];
  assert.equal(snap.text, states[snap.ver], 'snapshot bytes must describe exactly the announced version');
  let replica = snap.text;
  for (const edit of messages.filter(m => m.t === 'edits')) for (const [pos, del, ins] of edit.ops)
    replica = replica.slice(0, pos) + ins + replica.slice(pos + del.length);
  assert.equal(replica, sb.text, 'sequenced delivery must not repeat text already in the snapshot');
});

test('ordinary ACK and replay describe the daemon rope even with a modifying change hook', async t => {
  const { client, sb, buffers } = fixture(t, 'name:ordinary-hook');
  await buffers.open(client, { buf: sb.id }, { rid: 'hook-open' });
  const old = Ed.E.current;
  Ed.E.current = sb.ed;
  try {
    L.evalText(`(setq-local after-change-functions
      (list (lambda (beg end n) (goto-char 1) (delete-char 1) (insert "!"))))`);
    await buffers.seq.edit(client, sb, { seq: 1, base: 0, ops: [[0, '', 'abc']], undo: { g: 1 } });
    assert.equal(sb.text, 'abc', 'a replay of the acknowledged insertion must reproduce the authoritative version');
  } finally { Ed.E.current = old; }
});
