import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';
import type { Msg } from './edit-client.mts';

// Delay only delivery, not validation: every edit and reply here comes from the real daemon.
test('Scheme editing commands in a served excerpt list', async t => {
  const { author, peer, oracle, note, stop } = await sharedFrames({});
  t.after(stop);
  const { Ed, L } = author, host = Ed.host;
  const clipboard = t.mock.method(host, 'setClipboard');
  const ev = (form: string) => L.evalText(form);
  const state = () => ({
    ring: [...Ed.E.killRing], index: Ed.E.killIdx,
    unnamed: ev('(evil-get-register #\\")'), small: ev('(evil-get-register #\\-)'),
    numbered: ev('(evil-get-register #\\1)'), named: ev('(evil-get-register #\\a)'),
    clipboard: host.clipboard, writes: clipboard.mock.callCount(),
  });
  const head = 'prologue 😀\n', tail = 'epilogue\n', label = 'hit:\n';
  async function setup(id: string) {
    const body = 'abc\ndef\n';
    note(id, head + body + tail);
    const source = await author.sync.open(id), remote = await peer.sync.open(id);
    const list = author.list('Author ' + id, label, [source, head.length, head.length + body.length], 'end');
    const mirror = peer.list('Peer ' + id, [remote, head.length, head.length + body.length]);
    list.pt = label.length + 1;
    ev('(kill-new "keep") (evil-set-register #\\- "small") (evil-set-register #\\1 "numbered") (evil-set-register #\\a "named")');
    return { id, source, remote, list, mirror, body };
  }
  type Case = Awaited<ReturnType<typeof setup>>;
  const run = async (keys: string) => {
    for (const key of keys.split(' ')) author.Ed.feedKey(key);
    await author.Ed.whenIdle();
  };
  function expectWire<T>(event: Promise<T>, finished: Promise<void>, keys: string): Promise<T> {
    return Promise.race([event, finished.then(() => assert.fail(`${keys} finished without its guarded message: ${Ed.E.echo}`))]);
  }
  async function accept(c: Case, keys: string, before: string, after: string) {
    const { source, remote, list, mirror, id } = c;
    const base = source.sver, initial = state();
    const writes: Msg[] = [];
    const batch = Promise.withResolvers<() => void>(), reply = Promise.withResolvers<Msg>();
    author.wire.outgoing = (m, send) => {
      if (m.t === 'edit' || m.t === 'guarded-edit') writes.push(m);
      send();
    };
    author.wire.incoming = (m, deliver) => {
      if (m.t === 'edits' && m.buf === id) { batch.resolve(deliver); return; }
      deliver();
      if ((m.t === 'result' || m.t === 'error') && m.rid === writes[0]?.rid) reply.resolve(m);
    };
    const pending = run(keys);
    const release = await expectWire(batch.promise, pending, keys);
    try {
      assert.equal((await expectWire(reply.promise, pending, keys)).value?.ver, base + 1);
      await until(() => remote.sver === base + 1, 'peer to install the committed group');
      const snap = await oracle.open(id);
      assert.deepEqual([snap.ver, snap.text, remote.text, mirror.text], [base + 1, head + after + tail, head + after + tail, after]);
      // A receipt without the matching source publication must not expose the private draft or its effects.
      assert.deepEqual([source.text, list.text, source.hist.length], [head + before + tail, label + before + 'end', base]);
      assert.deepEqual(state(), initial, `${keys} published side effects before sequenced delivery`);
    } finally { release(); await pending; }
    assert.deepEqual(writes.map(m => [m.t, m.buf, m.base]), [['guarded-edit', id, base]], keys);
    const group = writes[0].undo.g;
    assert.ok(group);
    for (const replica of [source, remote]) {
      assert.equal(replica.text, head + after + tail, Ed.E.echo);
      assert.equal(replica.hist.length, base + 1);
      assert.equal(replica.hist.at(-1)?.undo?.g, group);
      assert.equal(replica.hist.at(-1)?.cid, author.sync.cid);
    }
    assert.equal(list.text, label + after + 'end');
    return writes[0];
  }

  await t.test('kill-region, yank and yank-pop each publish one checked group', async () => {
    const c = await setup('kill-yank.txt'), cut = 'ac\ndef\n';
    ev(`(set-mark ${label.length + 3})`); // point before b, mark after b (Scheme positions are one-based).
    const initial = state();
    await accept(c, 'C-w', c.body, cut);
    assert.deepEqual(state(), { ...initial, ring: ['b', ...initial.ring], unnamed: 'b', clipboard: 'b', writes: initial.writes + 1 });
    await accept(c, 'C-y', cut, c.body);
    // The following Scheme command uses the exact markers saved by the accepted yank.
    await accept(c, 'M-y', c.body, 'akeepc\ndef\n');
    assert.equal(state().index, 1);
  });

  await t.test('Visual block deletion publishes the rectangle once; one list undo restores both rows', async () => {
    const c = await setup('block.txt'), cut = 'ac\ndf\n';
    ev('(evil-normal-state)');
    await run('C-v j');
    const initial = state();
    const deletion = await accept(c, 'd', c.body, cut);
    assert.deepEqual(state(), { ...initial, ring: ['b\ne', ...initial.ring], unnamed: 'b\ne', numbered: 'b\ne',
      clipboard: 'b\ne', writes: initial.writes + 1 });
    const inverse = await accept(c, 'u', cut, c.body);
    assert.equal(inverse.undo.of, deletion.undo.g);
  });

  for (const kind of ['kill', 'yank', 'block']) await t.test(`a stale ${kind} leaves ring, registers and clipboard untouched`, async () => {
    const c = await setup('refuse-' + kind + '.txt'), { source, remote, list, mirror, id, body } = c;
    if (kind === 'kill') ev(`(set-mark ${label.length + 3})`);
    else if (kind === 'yank') ev('(set! kill-ring (list "chosen" "keep")) (set! kill-ring-index 1)');
    else { ev('(evil-normal-state)'); await run('C-v j'); }
    const keys = kind === 'kill' ? 'C-w' : kind === 'yank' ? 'C-y' : '" a d';
    const initial = state(), requests: Msg[] = [], replies: Msg[] = [];
    const held = Promise.withResolvers<() => void>();
    author.wire.outgoing = (m, send) => {
      if (m.t === 'guarded-edit' || m.t === 'edit') requests.push(m);
      if (m.t === 'guarded-edit' && requests.length === 1) held.resolve(send); else send();
    };
    author.wire.incoming = (m, deliver) => {
      if ((m.t === 'result' || m.t === 'error') && m.rid === requests[0]?.rid) replies.push(m);
      deliver();
    };
    const pending = run(keys);
    const send = await expectWire(held.promise, pending, keys);
    try {
      assert.deepEqual(state(), initial);
      // Advance the actual daemon base outside the projection; the user's selected bytes still match.
      peer.show(remote, remote.text.length);
      await peer.key('!');
      await until(() => source.sver === 1 && remote.sver === 1, 'the competing peer edit');
    } finally { send(); await pending; }
    assert.deepEqual(requests.map(m => [m.t, m.buf, m.base]), [['guarded-edit', id, 0]]);
    assert.deepEqual(replies.map(m => m.code ?? m.error?.condition), ['stale_base']);
    assert.deepEqual(state(), initial);
    const expected = head + body + tail + '!', snap = await oracle.open(id);
    assert.deepEqual([source.text, remote.text, snap.text, snap.ver], [expected, expected, expected, 1]);
    assert.deepEqual([list.text, mirror.text], [label + body + 'end', body]);
    for (const replica of [source, remote]) {
      assert.equal(replica.hist.length, 1);
      assert.equal(replica.hist[0].cid, peer.sync.cid);
    }
  });
});
