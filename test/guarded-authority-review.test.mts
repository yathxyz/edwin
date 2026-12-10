import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { Buffers } from '../server/buffers.mts';
import { Authority } from '../server/paths.mts';
import { Client } from '../server/session.mts';
import { ProtoError, type Op } from '../server/proto.mts';
import type { Server } from '../server/main.mts';
import type { Hold } from '../server/threads.mts';
import { makeDir } from './edit-client.mts';
import { startEdwin } from './headless.mts';

// Exercise daemon methods on isolated local fixtures. There is no listener or wire transport.
const dir = makeDir();
const log = { error() {}, warn() {}, info() {}, debug() {} };
let buffers: Buffers, next = 0;
before(async () => {
  const { Ed } = await startEdwin({ workers: false, mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
  buffers = new Buffers({ Ed, auth: new Authority(dir.cfg), stateDir: dir.dirs.state, log });
});
after(async () => { try { await buffers?.shutdown(); } finally { rmSync(dir.root, { recursive: true, force: true }); } });

async function source(t: TestContext) {
  const id = `authority-${++next}.txt`, file = join(dir.dirs.notes, id);
  writeFileSync(file, 'abcd');
  let visible = true;
  const server = { buffers, log, debugger: { checkViewAccess() { if (!visible) throw new ProtoError('no_buffer', 'private view'); } } };
  const c = new Client(server as unknown as Server, new Socket());
  c.kind = 'frame'; c.hello = true; c.cid = 'acacacac'; c.caps = { guardedEdit: true, writerIdentity: true };
  c.send = c.sendBulk = c.sendBulkish = () => {};
  t.after(() => { clearTimeout(c.helloTimer); clearInterval(c.pinger); });
  const open = () => buffers.open(c, { buf: id }, {});
  await open();
  const sb = buffers.get(id);
  const close = () => buffers.close(c, sb);
  const guard = (ops: Op[]) => buffers.seq.guardedEdit(c, { t: 'guarded-edit', buf: id, incarnation: sb.incarnation,
    rid: '1', base: sb.ver, ops, undo: { g: 'guarded-1' } });
  const ordinary = (ops: Op[]) => c.onEdit({ t: 'edit', buf: id, seq: 1, base: sb.ver, ops });
  const save = () => c.onFileOperation({ t: 'save', buf: id });
  const projection = { client: c, buf: id, file, base: sb.ver, incarnation: sb.incarnation };
  return { c, id, sb, open, close, guard, ordinary, save, projection, file, hide: () => { visible = false; } };
}

for (const kind of ['frame', 'cli'] as const) test(`ordinary edit requires an open source (${kind})`, async t => {
  const { c, close, ordinary } = await source(t);
  c.kind = kind; close();
  t.mock.method(buffers.seq, 'applyBatch', () => assert.fail('an ungranted request reached batch application'));
  await assert.rejects(() => ordinary([]), { code: 'no_buffer' });
});

for (const revoked of ['source read-only', 'editor read-only', 'reopened', 'view withdrawn', 'write roots'] as const)
  test(`held ordinary edit rechecks ${revoked}`, async t => {
    const { sb, close, open, ordinary, hide } = await source(t);
    sb.hold = { ops: [] } as unknown as Hold;
    t.mock.method(buffers.seq, 'applyBatch', () => assert.fail('a revoked request reached batch application'));
    const waiting = ordinary([]);
    if (revoked === 'source read-only') sb.readOnly = 'Policy changed';
    if (revoked === 'editor read-only') sb.ed.readOnly = true;
    if (revoked === 'reopened') { close(); await open(); }
    if (revoked === 'view withdrawn') hide();
    if (revoked === 'write roots') t.mock.method(buffers.auth, 'checkWrite', () => { throw new Error('policy changed'); });
    sb.hold = null; buffers.seq.drainHeld(sb);
    await assert.rejects(waiting, { code: revoked.endsWith('read-only') ? 'read_only' : revoked === 'write roots' ? 'refused_path' : 'no_buffer' });
  });

for (const method of ['ordinary', 'guard'] as const) test(`${method} checks later splices against shifted authoritative read-only text`, async t => {
  const s = await source(t);
  s.sb.ed.textProperties = new Map([['read-only', [{ s: 1, e: 3, value: true }]]]);
  const checked = method === 'guard' ? t.mock.method(s.sb.journal!, 'appendSynced', () => { throw new Error('unexpected append'); })
    : t.mock.method(buffers.seq, 'applyBatch', () => assert.fail('unexpected apply'));
  await assert.rejects(s[method]([[0, '', 'XX'], [4, 'c', 'C']]), { code: 'read_only' });
  assert.equal(checked.mock.callCount(), 0);
  assert.equal(s.sb.text, 'abcd');
  assert.equal(s.sb.ver, 0);
});

test('guard allows inserting at a protected boundary then editing that insertion', async t => {
  const s = await source(t);
  s.sb.ed.textProperties = new Map([['read-only', [{ s: 1, e: 3, value: true }]]]);
  await s.guard([[1, '', 'XY'], [2, 'Y', 'Z']]);
  assert.equal(s.sb.text, 'aXZbcd');
  assert.deepEqual(s.sb.ed.textProperties.get('read-only')?.map(({ s, e }: { s: number; e: number }) => [s, e]), [[3, 5]]);
});

for (const revoked of ['reopened', 'editor read-only', 'view withdrawn'] as const) test(`projected save approval cannot outlive ${revoked}`, async t => {
  const { sb, projection, close, open, hide, file } = await source(t);
  sb.ed.text = 'draft';
  const permit = (await buffers.prepareProjectionSave(sb, projection)).permit;
  if (revoked === 'reopened') { close(); await open(); }
  if (revoked === 'editor read-only') sb.ed.readOnly = true;
  if (revoked === 'view withdrawn') hide();
  await assert.rejects(() => buffers.save(sb, undefined, { projection: { ...projection, permit } }),
    { code: revoked === 'editor read-only' ? 'read_only' : revoked === 'reopened' ? 'stale_base' : 'no_buffer' });
  assert.equal(readFileSync(file, 'utf8'), 'abcd');
});

for (const revoked of ['reopened', 'editor read-only', 'view withdrawn'] as const) test(`queued ordinary save rechecks ${revoked}`, async t => {
  const { sb, save, close, open, hide, file } = await source(t);
  sb.ed.text = 'draft';
  const barrier = Promise.withResolvers<void>();
  const queued = sb.runFileOp(() => barrier.promise);
  const saving = save();
  if (revoked === 'reopened') { close(); await open(); }
  if (revoked === 'editor read-only') sb.ed.readOnly = true;
  if (revoked === 'view withdrawn') hide();
  barrier.resolve(); await queued;
  await assert.rejects(saving, { code: revoked === 'editor read-only' ? 'read_only' : 'no_buffer' });
  assert.equal(readFileSync(file, 'utf8'), 'abcd');
});

test('close cancels an earlier open waiting for durability', async t => {
  const { c, open, close, sb } = await source(t);
  const entry = buffers.seq.applyBatch(sb, [[0, '', '.']], { kind: 'server' });
  const barrier = Promise.withResolvers<void>();
  entry.pending = barrier.promise;
  const opening = open(); close();
  delete entry.pending; barrier.resolve();
  await opening.catch(e => { assert.equal(e.code, 'no_buffer'); });
  assert.equal(c.buffers.has(sb), false);
  assert.equal(sb.clients.has(c), false);
});
