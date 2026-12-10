import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';
import type { Msg } from './edit-client.mts';

test('a served gc is refused as a whole or publishes one undoable edit to both replicas', async t => {
  const { author, peer, oracle, note, stop } = await sharedFrames();
  t.after(stop);
  const body = ';; one\n;;; two\n', head = 'hidden\n', tail = 'outside\n', id = 'comments.scm';
  note(id, head + body + tail);
  const src = await author.sync.open(id), remote = await peer.sync.open(id);
  await oracle.open(id);
  const list = author.list('comment hit', 'hit:\n', [src, head.length, head.length + body.length], 'end');
  const mirror = peer.list('other frame', [remote, head.length, head.length + body.length]);
  const protect = async (on: boolean) => {
    const p = head.length + body.indexOf(';;;') + 1;
    const reply = await oracle.request({ t: 'call', buf: id, form: `(put-text-property ${p} ${p + 3} 'read-only ${on ? '#t' : '#f'})` });
    assert.equal(reply.t, 'result'); assert.ok(!reply.error);
  };
  const writes: Msg[] = [], replies: Msg[] = [];
  author.wire.outgoing = (m, send) => { if (m.t === 'edit' || m.t === 'guarded-edit') writes.push(m); send(); };
  author.wire.incoming = (m, deliver) => { if (writes.some(w => w.rid === m.rid) && (m.t === 'result' || m.t === 'error')) replies.push(m); deliver(); };
  const gc = async () => {
    list.pt = 'hit:\n'.length + 1;
    author.L.evalText('(evil-normal-state)');
    for (const k of ['2', 'g', 'c', 'c']) author.Ed.feedKey(k);
    await author.Ed.whenIdle();
  };
  const check = (v: number, rows: string) => {
    assert.deepEqual([src.sver, remote.sver, src.hist.length, remote.hist.length], [v, v, v, v]);
    assert.deepEqual([src.text, remote.text, list.text, mirror.text], [head + rows + tail, head + rows + tail, 'hit:\n' + rows + 'end', rows]);
  };
  await protect(true); await gc();
  assert.equal(replies.at(-1)?.code, 'read_only', author.Ed.E.echo);
  check(0, body);
  await protect(false); await gc();
  await until(() => remote.sver === 1, 'accepted comment'); check(1, 'one\ntwo\n');
  list.pt = 'hit:\n'.length + 1; await author.command('undo');
  await until(() => remote.sver === 2, 'comment undo'); check(2, body);
  assert.deepEqual(writes.map(m => [m.t, m.buf, m.base]), [0, 0, 1].map(v => ['guarded-edit', id, v]));
  assert.equal(writes[2].undo.of, writes[1].undo.g);
});
