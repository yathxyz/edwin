import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Msg } from './edit-client.mts';
import { alpha, body, bravo, bravos, pair, prefix, sharedFrames, sshRoute, suffix, until, type SharedFrame } from './excerpt-list-shared-fixture.mts';
import type { Edwin } from './headless.mts';

const original = prefix + body + suffix;
function heldGuard(frame: SharedFrame) {
  let first: { msg: Msg; send: () => void } | undefined;
  const attempts: Msg[] = [], replies: Msg[] = [];
  frame.wire.outgoing = (msg, send) => {
    if (msg.t === 'guarded-edit') {
      attempts.push(msg);
      if (attempts.length === 1) { first = { msg, send }; return; }
    }
    send();
  };
  frame.wire.incoming = (msg, deliver) => {
    if (attempts.some(req => req.rid === msg.rid) && (msg.t === 'result' || msg.t === 'error')) replies.push(msg);
    deliver();
  };
  return { attempts, replies, async held() {
    try { await until(() => first, 'a guarded edit from the command'); }
    catch (e) { throw new Error(`${frame.Ed.E.echo || 'No command message'}`, { cause: e }); }
    return first!;
  } };
}

function replicasAt(version: number, left: Edwin, right: Edwin) {
  return until(() => [left, right].every(b => b.sver === version && !b.sync.opening && !b.inflight), `${left.id} at v${version} in both frames`);
}

for (const ssh of [false, true]) {
  test(`served shared excerpts via ${ssh ? sshRoute : 'the local socket'}`, { timeout: 20000 }, async t => {
    const { author, peer, oracle, note, stop } = await sharedFrames({ ssh });
    t.after(stop);
    note(alpha, original);
    note(bravo, bravos('bravo'));
    const a: Edwin = await author.sync.open(alpha), aPeer: Edwin = await peer.sync.open(alpha);
    const b: Edwin = await author.sync.open(bravo), bPeer: Edwin = await peer.sync.open(bravo);
    const list = pair(author, a, b), peerList = pair(peer, aPeer, bPeer, true);

    await t.test('same-gap inserts compare once; separate lists and paths stay live; list and source undo converge', async () => {
      assert.equal(list.text, 'A: abcdef / bravo / duplicate abcdef');
      assert.equal(peerList.text, 'B: bravo then abcdef');
      const { held, attempts, replies } = heldGuard(author);
      list.pt = list.text.lastIndexOf(body) + 2;
      const pending = author.key('X');
      const rejected = await held();
      assert.equal(rejected.msg.base, 0);
      assert.equal(rejected.msg.buf, alpha);
      assert.deepEqual(rejected.msg.ops, [[prefix.length + 2, '', 'X']], 'physical UTF-16 gap, not a list coordinate');
      assert.equal(a.text, original, 'no speculative source write in the author');
      assert.equal(list.text, 'A: abcdef / bravo / duplicate abcdef', 'no speculative publication to the list');
      peerList.pt = peerList.text.indexOf(body) + 2;
      await peer.key('Y');
      await replicasAt(1, a, aPeer);
      rejected.send();
      await pending;
      await until(() => replies.length, 'the stale compare result');
      assert.equal(replies[0].code ?? replies[0].error?.condition, 'stale_base');
      assert.equal(attempts.length, 1, 'a stale command did not retry on a new base');
      assert.match(author.Ed.E.echo, /version|changed|stale|retry/i);
      const inserted = prefix + 'abYcdef' + suffix;
      assert.equal(a.text, inserted);
      assert.equal(aPeer.text, inserted);
      assert.equal((await oracle.open(alpha)).text, inserted);
      assert.equal(list.text, 'A: abYcdef / bravo / duplicate abYcdef');
      assert.equal(peerList.text, 'B: bravo then abYcdef');

      const group = aPeer.hist.at(-1)?.undo?.g;
      assert.ok(group, 'the accepted peer command entered the physical source history');
      await peer.command('undo');
      await replicasAt(2, a, aPeer);
      assert.equal(aPeer.hist.at(-1)?.undo?.of, group);
      assert.equal(a.text, original);
      assert.equal(aPeer.text, original);
      assert.equal(list.text, 'A: abcdef / bravo / duplicate abcdef');
      assert.equal(peerList.text, 'B: bravo then abcdef');

      list.pt = list.text.indexOf('bravo') + 1;
      await author.key('Z');
      await replicasAt(1, b, bPeer);
      assert.equal(attempts[1].buf, bravo);
      assert.equal(b.text, bravos('bZravo'));
      assert.equal(bPeer.text, bravos('bZravo'));
      assert.equal(peerList.text, 'B: bZravo then abcdef');
      assert.equal((await oracle.open(bravo)).text, bravos('bZravo'));
      const own = b.hist.at(-1);
      assert.equal(own?.cid, author.sync.cid);
      assert.equal(own?.undo?.g, attempts[1].undo.g);
      author.show(b);
      await author.command('undo');
      await replicasAt(2, b, bPeer);
      assert.equal(b.hist.at(-1)?.undo?.of, own.undo.g);
      assert.equal((await oracle.open(bravo)).text, bravos('bravo'));
      assert.equal(list.text, 'A: abcdef / bravo / duplicate abcdef');
      assert.equal(peerList.text, 'B: bravo then abcdef');

      author.show(b);
      await author.key('!');
      await replicasAt(3, b, bPeer);
      author.show(list, list.text.indexOf('bravo') + 1);
      await author.command('undo');
      assert.equal(attempts.length, 2, 'list undo never submits an inverse that touches prose');
      assert.equal((await oracle.open(bravo)).text, '!' + bravos('bravo'));
      assert.equal(list.text, 'A: abcdef / bravo / duplicate abcdef');
      author.show(b);
      await author.command('undo');
      await replicasAt(4, b, bPeer);
      assert.equal((await oracle.open(bravo)).text, bravos('bravo'));
      assert.deepEqual([a.sver, aPeer.sver, (await oracle.open(alpha)).ver], [2, 2, 2], 'editing or undoing one path never wrote the other');
      author.wire.outgoing = author.wire.incoming = undefined;
    });

    await t.test('a delayed focused-fence key cannot write once the peer removes the closer', async () => {
      const id = 'projects/raced-fence.md'; note(id, original);
      const left = await author.sync.open(id), right = await peer.sync.open(id);
      author.show(left, prefix.length);
      await author.command('markdown-edit-code-body');
      const fence = author.Ed.E.current;
      assert.notEqual(fence, left);
      assert.equal(fence.text, body);
      author.L.evalText('(evil-emacs-state)');
      fence.pt = body.length;
      const { held, attempts, replies } = heldGuard(author);
      const pending = author.key('X');
      const delayed = await held();
      assert.deepEqual(delayed.msg.ops, [[prefix.length + body.length, '', 'X']]);
      assert.equal(left.text, original);
      peer.show(right, prefix.length + body.length + 1);
      // Evil's ordinary linewise delete removes the entire closing delimiter line.
      peer.L.evalText('(evil-normal-state)');
      await peer.key('d'); await peer.key('d');
      await replicasAt(1, left, right);
      const withoutCloser = prefix + body + suffix.replace('~~~~~\n', '');
      assert.equal(right.text, withoutCloser);
      assert.equal(left.text, withoutCloser);
      delayed.send();
      await pending;
      await until(() => replies.length, 'the rejected fence edit');
      assert.equal(replies[0].code ?? replies[0].error?.condition, 'stale_base');
      assert.equal(attempts.length, 1);
      const confirmed = await oracle.open(id);
      assert.equal(confirmed.ver, 1, 'only the direct deletion reached the source history');
      assert.equal(confirmed.text, withoutCloser, 'all prologue, body and epilogue bytes survived the refused key');
      assert.equal(left.text, withoutCloser);
      assert.equal(fence.text, '', 'a vanished fence no longer exposes the prose as a body');
      author.wire.outgoing = author.wire.incoming = undefined;

      await peer.command('undo');
      await replicasAt(2, left, right);
      assert.equal(left.text, original);
      author.show(left, prefix.length);
      await author.command('markdown-edit-code-body');
      const reopened = author.Ed.E.current;
      assert.notEqual(reopened, fence);
      author.L.evalText('(evil-emacs-state)');
      reopened.pt = body.length;
      await author.key('X');
      await replicasAt(3, left, right);
      assert.equal(reopened.text, body + 'X');
      assert.equal(right.text, prefix + body + 'X' + suffix);
      assert.equal((await oracle.open(id)).text, right.text);
    });

    await t.test('lost reply and edit delivery resnapshot and retire the list instead of retrying', async () => {
      const id = 'projects/lost-reply.md'; note(id, original);
      const left = await author.sync.open(id), right = await peer.sync.open(id);
      const list = pair(author, left, b), mirror = pair(peer, right, bPeer, true);
      let cut = false;
      const requests: Msg[] = [], batches: Msg[] = [];
      let snapshots = 0;
      author.wire.outgoing = (msg, send) => { if (msg.t === 'guarded-edit' && msg.buf === id) requests.push(msg); send(); };
      author.wire.incoming = (msg, deliver, socket) => {
        // Lose the author publication and its replay, so reconnect must fetch a full snapshot.
        if (msg.t === 'edits' && msg.buf === id && msg.ver === 1) return;
        if (msg.t === 'result' && msg.rid === requests[0]?.rid) {
          assert.equal(msg.value.ver, 1);
          assert.equal(left.text, original, 'no optimistic change even after the daemon committed');
          socket.close(); cut = true; return;
        }
        if (msg.t === 'snap' && msg.buf === id) snapshots++;
        deliver();
      };
      peer.wire.incoming = (msg, deliver) => { if (msg.t === 'edits' && msg.buf === id) batches.push(msg); deliver(); };
      list.pt = list.text.indexOf(body) + 2;
      const pending = author.key('Q');
      await until(() => cut, 'the lost reply and disconnected transport');
      await until(() => snapshots && author.sync.state === 'online', 'a real source snapshot on reconnection');
      await replicasAt(1, left, right);
      await pending;
      const accepted = prefix + 'abQcdef' + suffix;
      assert.equal(left.text, accepted);
      assert.equal(right.text, accepted);
      assert.equal(mirror.text, 'B: bravo then abQcdef');
      assert.equal(list.text, 'A: [unavailable] / bravo / duplicate [unavailable]');
      assert.equal(requests.length, 1);
      assert.equal(batches.length, 1);
      assert.equal(batches[0].undo.g, requests[0].undo.g);
      assert.equal(batches[0].by.cid, author.sync.cid);
      assert.equal(batches[0].seq, undefined);
      assert.equal((await oracle.open(id)).text, accepted);
      list.pt = list.text.indexOf('[unavailable]') + 1;
      await author.key('X');
      assert.equal(requests.length, 1, 'typing in a retired occurrence sends no guarded request');
      assert.equal(left.text, accepted);

      const start = accepted.indexOf('abQcdef');
      const rebuilt = author.list('Refreshed reading', 'Refreshed: ', [left, start, start + 'abQcdef'.length]);
      rebuilt.pt = rebuilt.text.indexOf('abQcdef') + 3;
      await author.key('R');
      await replicasAt(2, left, right);
      assert.equal(requests.length, 2);
      assert.notEqual(requests[1].rid, requests[0].rid);
      assert.notEqual(requests[1].undo.g, requests[0].undo.g);
      const final = prefix + 'abQRcdef' + suffix;
      assert.equal(left.text, final);
      assert.equal(right.text, final);
      assert.equal((await oracle.open(id)).text, final);
      assert.deepEqual(batches.map(m => m.undo.g), requests.map(m => m.undo.g), 'one authoritative group per accepted key');
    });
  });
}

test('a durable journal failure reaches both frames but publishes no projected text or group', { timeout: 10000 }, async t => {
  const { author, peer, oracle, note, dir, stop } = await sharedFrames({ fault: 'enospc-journal' });
  t.after(stop);
  note(alpha, original); note(bravo, bravos('bravo'));
  const a = await author.sync.open(alpha), aPeer = await peer.sync.open(alpha);
  const b = await author.sync.open(bravo), bPeer = await peer.sync.open(bravo);
  const list = pair(author, a, b), other = pair(peer, aPeer, bPeer, true);
  const { held, attempts, replies } = heldGuard(author);
  list.pt = list.text.indexOf(body) + 2;
  const pending = author.key('X');
  (await held()).send();
  await pending;
  await until(() => a.readOnly && aPeer.readOnly && replies.length, 'the journal refusal and read-only state');
  assert.equal(attempts.length, 1);
  assert.equal(replies[0].code ?? replies[0].error?.condition, 'read_only');
  assert.match(author.Ed.E.echo, /journal write failed|ENOSPC/i);
  assert.deepEqual([a.text, aPeer.text, a.sver, aPeer.sver, a.hist.length, aPeer.hist.length], [original, original, 0, 0, 0, 0]);
  assert.equal(list.text, 'A: abcdef / bravo / duplicate abcdef');
  assert.equal(other.text, 'B: bravo then abcdef');
  const confirmed = await oracle.open(alpha);
  assert.equal(confirmed.text, original);
  assert.equal(confirmed.ver, 0);
  assert.equal(readFileSync(join(dir.dirs.notes, alpha), 'utf8'), original);
});
