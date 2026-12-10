import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';
import type { FakeSocket, Msg } from './edit-client.mts';

test('guarded undo matches the authenticated author, not the label sent in hello', async t => {
  const { Ed } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
  const buf = 'name:writer-identity', label = 'abcd1234', incarnation = 'inc';
  const sent: Msg[] = [], socket: FakeSocket = { onopen: null, onmessage: null, onclose: null, onerror: null,
    close() { socket.onclose?.(); }, send(line) { sent.push(JSON.parse(line)); } };
  const receive = (msg: Msg) => socket.onmessage!({ data: JSON.stringify(msg) });
  const start = Ed.sync.start({ cid: label, transport: () => socket });
  t.after(() => Ed.sync.shutdown());
  socket.onopen!();
  receive({ t: 'welcome', writer: 'local-writer', resume: 'private', proto: 1, imageEpoch: 'image', boot: 'boot', caps: { guardedEdit: true } });
  await start;
  const opened = Ed.sync.open(buf), rid = sent.at(-1)!.rid;
  receive({ t: 'snap', buf, rid, ver: 0, text: 'abc', meta: { file: null, incarnation, ver: 0, anchors: [], locals: {} } });
  receive({ t: 'opened', buf, rid, ver: 0, incarnation });
  const b = await opened;
  // Its bytes and undo group are valid; only ownership excludes this edge.
  receive({ t: 'edits', buf, ver: 1, ops: [[1, '', 'P']], undo: { g: 'guarded-1' }, guarded: true, by: { kind: 'frame', cid: label } });
  assert.equal(b.text, 'aPbc');
  assert.throws(() => Ed.hooks.planGuardedHistory(b, true), /no recent exact undo edge/);
});
