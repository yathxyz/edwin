import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { makeDir, type Msg } from './edit-client.mts';
import { startEdwin } from './headless.mts';
import { Server, loadConfig, makeLog } from '../server/main.mts';
import { Buffers } from '../server/buffers.mts';
import { Client } from '../server/session.mts';
import type { GuardedEditMsg } from '../server/proto.mts';

// Real session, history and journal, but no listener, external service, or network transport.
const { Ed } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
async function fixture(t: TestContext, buf: string) {
  const dir = makeDir();
  fs.writeFileSync(path.join(dir.dirs.notes, buf), 'a');
  const server = new Server(loadConfig(dir.file), makeLog('error'));
  const buffers = server.buffers = new Buffers({ Ed, auth: server.auth, stateDir: dir.dirs.state, log: server.log });
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) { c.onClose(); c.socket.destroy(); }
    await buffers.shutdown(); fs.rmSync(dir.root, { recursive: true, force: true });
  });
  function session(proof: Msg = {}) {
    const c = new Client(server, new Socket()), messages: Msg[] = [];
    c.send = c.sendBulk = c.sendBulkish = m => { messages.push(m); };
    clients.push(c); server.clients.add(c);
    c.onHello({ t: 'hello', proto: 1, cid: 'abcd1234', device: 'same keyboard', kind: 'frame', caps: { writerIdentity: true, guardedEdit: true }, ...proof });
    return { c, welcome: messages[0], messages };
  }
  return { buf, server, buffers, session };
}

test('a shared hello label and device do not confer undo ownership or share an ordinary sequence', async t => {
  const { buf, server, buffers, session } = await fixture(t, 'ownership.md');
  const a = session(), b = session();
  for (const { c } of [a, b]) await c.onOpen({ t: 'open', buf });
  const sb = buffers.get(buf);
  await b.c.onEdit({ t: 'edit', buf, base: 0, seq: 1, ops: [[0, '', 'B']], undo: { g: 1 } });
  assert.equal((await server.command(a.c, 'undo', [], {}, buf))?.value, false, 'a label is not an undo grant');
  assert.equal(sb.text, 'Ba');
  await a.c.onEdit({ t: 'edit', buf, base: 1, seq: 1, ops: [[0, '', 'A']], undo: { g: 1 } });
  assert.equal(sb.text, 'ABa');
  assert.notEqual(a.c.by().cid, b.c.by().cid);
  assert.equal(b.messages.find(m => m.t === 'edits' && m.ver === 2)?.by.cid, a.welcome.writer);
  // The actual owner can resume even while the old socket has not yet noticed its disconnect.
  const reconnected = session({ writer: b.welcome.writer, resume: b.welcome.resume, device: 'replacement keyboard' });
  assert.equal(reconnected.c.by().cid, b.c.by().cid);
  assert.equal(b.c.closed, true);
  await b.c.dispatch({ t: 'edit', buf, base: 2, seq: 2, ops: [[0, '', 'closed']] });
  assert.equal(sb.text, 'ABa');
  await reconnected.c.onOpen({ t: 'open', buf });
  assert.deepEqual((await server.command(reconnected.c, 'undo', [], {}, buf))?.value, { buf, ver: 3, partial: false });
  assert.equal(sb.text, 'Aa');
});

test('writer continuity requires a credential issued by this daemon for this client kind', async t => {
  const first = await fixture(t, 'issuer.md'), other = await fixture(t, 'other-issuer.md');
  const { c, welcome } = first.session(), { writer, resume } = welcome;
  for (const attempt of [() => first.session({ writer }), () => first.session({ writer, resume: writer }),
    () => first.session({ writer, resume, kind: 'web' }), () => other.session({ writer, resume })])
    assert.throws(attempt, { code: 'bad_request' });
  assert.equal(c.closed, false);
  const legacy = first.session({ cid: writer, caps: { guardedEdit: true } });
  assert.notEqual(legacy.c.cid, writer, 'announcing the public writer ID creates a new writer');
  assert.equal(legacy.welcome.caps.guardedEdit, undefined);
  assert.throws(() => legacy.c.onOpen({ t: 'open', buf: first.buf, since: 0 }), { code: 'proto' });
});

test('guarded receipt eviction cannot reopen an accepted command ID at a newer base', async t => {
  const { buf, buffers, session } = await fixture(t, 'receipts.md'), a = session(), peer = session({ cid: 'defa4567' });
  for (const { c } of [a, peer]) await c.onOpen({ t: 'open', buf });
  const sb = buffers.get(buf), { incarnation } = sb;
  const change = (rid: number, base: number): GuardedEditMsg => ({ t: 'guarded-edit', buf, incarnation, base,
    rid: String(rid), ops: [[0, base % 2 ? 'b' : 'a', base % 2 ? 'a' : 'b']], undo: { g: 'guarded-' + rid } });
  assert.equal(await buffers.seq.guardedEdit(a.c, change(1, 0)), 1);
  assert.equal(await buffers.seq.guardedEdit(a.c, change(2, 1)), 2);
  // Another writer fills every slot, evicting both of a's recent receipts.
  for (let n = 1; n <= 1024; ++n) await buffers.seq.guardedEdit(peer.c, change(n, sb.ver));
  await assert.rejects(buffers.seq.guardedEdit(a.c, change(1, sb.ver)), { code: 'stale_base' });
  assert.equal(sb.ver, 1026); assert.equal(sb.text, 'a');
  const r = session({ writer: a.welcome.writer, resume: a.welcome.resume });
  await r.c.onOpen({ t: 'open', buf });
  assert.equal(await buffers.seq.guardedEdit(r.c, change(2, 1)), 2);
  assert.equal(sb.ver, 1026); assert.equal(sb.text, 'a');
});

test('a refused command consumes its number without creating a receipt or an undo group', async t => {
  const { buf, buffers, session } = await fixture(t, 'refused-number.md'), a = session();
  await a.c.onOpen({ t: 'open', buf });
  const sb = buffers.get(buf);
  const command = (n: number, base: number): GuardedEditMsg => ({ t: 'guarded-edit', buf, incarnation: sb.incarnation,
    rid: String(n), base, ops: [[0, 'a', 'b']], undo: { g: 'guarded-' + n } });
  await assert.rejects(buffers.seq.guardedEdit(a.c, command(3, 10)), { code: 'stale_base' });
  for (const n of [2, 3]) await assert.rejects(buffers.seq.guardedEdit(a.c, command(n, 0)), { code: 'stale_base' });
  assert.equal(sb.ver, 0); assert.equal(sb.text, 'a');
  assert.equal(await buffers.seq.guardedEdit(a.c, command(4, 0)), 1);
});

for (const race of ['reopened subscription', 'peer edit'] as const) {
  test(`queued save rechecks a ${race} before it publishes`, async t => {
    const { buf, buffers, session } = await fixture(t, 'overlapping-save.md'), a = session(), b = session();
    for (const { c } of [a, b]) await c.onOpen({ t: 'open', buf });
    await a.c.onEdit({ t: 'edit', buf, base: 0, seq: 1, ops: [[1, '', 'A']] });
    const sb = buffers.get(buf), owner = sb.file!, admit = buffers.checkSourceWrite.bind(buffers);
    // A second protocol command becomes runnable just after the first save was
    // admitted. In particular a reopen grants the *same* client a new subscription.
    let interleave: Promise<void> | undefined;
    buffers.checkSourceWrite = (...args) => {
      admit(...args);
      if (args[3] !== 'save' || interleave) return;
      interleave = Promise.resolve().then(async () => {
        if (race === 'peer edit') await b.c.onEdit({ t: 'edit', buf, base: 1, seq: 1, ops: [[2, '', 'B']] });
        else {
          a.c.dispatch({ t: 'close', buf });
          await a.c.onOpen({ t: 'open', buf });
        }
      });
    };
    const attempt = a.c.onFileOperation({ t: 'save', buf, rid: 'original' });
    await assert.rejects(attempt, /changed|stale|subscribed|unsequenced|advanced/i);
    await interleave;
    assert.equal(fs.readFileSync(owner, 'utf8'), 'a');
    assert.equal(sb.savedVer, 0);
    assert.equal(sb.modified, true);
    await a.c.onFileOperation({ t: 'save', buf, rid: 'retry' });
    assert.equal(fs.readFileSync(owner, 'utf8'), race === 'peer edit' ? 'aAB' : 'aA');
    assert.equal(sb.modified, false);
  });
}
