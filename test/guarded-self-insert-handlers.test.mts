import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';
import type { Msg } from './edit-client.mts';

test('a handled letter never joins its previous or next queued guarded command', async t => {
  const { author, peer, note, stop } = await sharedFrames({}); t.after(stop);
  const id = 'handled.txt'; note(id, '[ab]');
  const src = await author.sync.open(id), remote = await peer.sync.open(id);
  const view = author.list('Hit', [src, 1, 3]); view.pt = 1;
  author.L.evalText('(hash-table-set! self-insert-handlers "x" (lambda (s) (insert "!") #t))');
  const writes: Msg[] = [];
  author.wire.outgoing = (m, send) => { if (m.t === 'edit' || m.t === 'guarded-edit') writes.push(m); send(); };
  for (const key of 'xxyx') author.Ed.feedKey(key);
  await author.Ed.whenIdle();
  await until(() => remote.sver === src.sver, 'settled peer');
  assert.deepEqual([src.text, remote.text, view.text], ['[a!!y!b]', '[a!!y!b]', 'a!!y!b']);
  assert.deepEqual(writes.map(m => [m.t, m.buf, m.base]), [0, 1, 2, 3].map(base => ['guarded-edit', id, base]));
});

test('guarded handler fallthrough publishes only the default key; a throw publishes nothing', async t => {
  const { author, peer, note, stop } = await sharedFrames({}); t.after(stop);
  const id = 'declined.txt'; note(id, '[ab]');
  const src = await author.sync.open(id), remote = await peer.sync.open(id);
  const view = author.list('Hit', [src, 1, 3]); view.pt = 1;
  author.L.evalText(`(hash-table-set! self-insert-handlers "x" (lambda (s) (insert "!") #f))
    (hash-table-set! self-insert-handlers "y" (lambda (s) (insert "?") (error "stop typing")))`);
  const writes: Msg[] = [];
  author.wire.outgoing = (m, send) => { if (m.t === 'edit' || m.t === 'guarded-edit') writes.push(m); send(); };
  await author.key('x'); await author.key('y');
  assert.match(author.Ed.E.echo, /stop typing/);
  await until(() => remote.sver === src.sver, 'settled peer');
  assert.deepEqual([src.text, remote.text, view.text, view.pt], ['[axb]', '[axb]', 'axb', 2]);
  assert.deepEqual(writes.map(m => [m.t, m.base, m.ops]), [['guarded-edit', 0, [[2, '', 'x']]]]);
});

test('refusing the second registered key leaves the first acknowledged by the daemon', async t => {
  const { author, peer, oracle, note, stop } = await sharedFrames({}); t.after(stop);
  const id = 'separate.txt'; note(id, '[ab]');
  const src = await author.sync.open(id), remote = await peer.sync.open(id);
  await oracle.open(id);
  const protect = await oracle.request({ t: 'call', buf: id, form: "(put-text-property 3 4 'read-only #t)" });
  assert.equal(protect.t, 'result'); assert.ok(!protect.error);
  const view = author.list('Hit', [src, 1, 3]); view.pt = 1;
  author.L.evalText(`(hash-table-set! self-insert-handlers "x"
    (lambda (s) (if (= (point) 2) (insert "!") (delete-char 1)) #t))`);
  const writes: Msg[] = [], replies: Msg[] = [];
  author.wire.outgoing = (m, send) => { if (m.t === 'edit' || m.t === 'guarded-edit') writes.push(m); send(); };
  author.wire.incoming = (m, deliver) => {
    if (writes.some(w => w.rid === m.rid) && (m.t === 'result' || m.t === 'error')) replies.push(m);
    deliver();
  };
  author.Ed.feedKey('x'); author.Ed.feedKey('x'); await author.Ed.whenIdle();
  await until(() => src.sver === remote.sver, 'settled peer');
  assert.deepEqual(writes.map(m => [m.t, m.base]), [['guarded-edit', 0], ['guarded-edit', 1]]);
  assert.equal(replies.at(-1)?.code, 'read_only');
  assert.deepEqual([src.sver, remote.sver, src.text, remote.text, view.text, view.pt], [1, 1, '[a!b]', '[a!b]', 'a!b', 2]);
});
