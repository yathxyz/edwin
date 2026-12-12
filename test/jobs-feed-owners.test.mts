import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Buffers } from '../server/buffers.mts';
import { Authority } from '../server/paths.mts';
import type { Server } from '../server/main.mts';
import type { Client } from '../server/session.mts';
import { install, shutdown } from '../server/editor-jobs.mts';
import { makeDir } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';
import { startEdwin } from './headless.mts';

const { Ed } = await startEdwin({ workers: false });

test('jobs feed checks only its actual owner and placeholder; a reused id is not their buffer', async t => {
  const dir = makeDir();
  const buffers = new Buffers({ Ed, auth: new Authority(dir.cfg), stateDir: dir.dirs.state, log: console });
  t.after(async () => { await buffers.shutdown(); rmSync(dir.root, { recursive: true, force: true }); });
  const create = (name: string, jid = name) => buffers.create({ id: `name:${name}`, name, file: null, text: '', jid });
  for (let i = 0; i < 80; i++) create(`unrelated-${i}`);
  const old = create('same', 'old'); buffers.forget(old);
  const current = create('same', 'new'); current.ver = 3;
  const gate = Promise.withResolvers<void>(); t.after(() => gate.resolve());
  Ed.jobs.start({ name: 'live owner', owner: current.ed, placeholder: { buffer: current.ed, position: () => 0 } }, () => gate.promise);
  Ed.jobs.start({ name: 'retired owner', owner: old.ed, placeholder: { buffer: old.ed, position: () => assert.fail('read a retired placeholder') } }, () => gate.promise);
  let subscribe!: (c: Client) => void;
  const server = { Ed, buffers, defineCommand() {}, onDisconnect() {},
    onMessage(_event: string, fn: typeof subscribe) { subscribe = fn; } } as unknown as Server;
  await install(server); t.after(() => shutdown(server));
  const rows: EdJobWire[] = [];
  const client = { kind: 'frame', caps: { editorJobs: true }, sendBulkish(m: { rows: EdJobWire[] }) { rows.push(...m.rows); } } as unknown as Client;
  // Neither id nor journal index may be walked as a reverse lookup.
  const blocked = [buffers.byId, buffers.byJid].map(index => t.mock.method(index, 'values', () => assert.fail('enumerated unrelated buffers')));
  try { subscribe(client); } finally { for (const m of blocked) m.mock.restore(); }
  assert.deepEqual(rows[0].owner, { buffer: current.id, name: current.name, incarnation: current.incarnation });
  assert.deepEqual(rows[0].placeholder, { buffer: current.id, ver: 3, pos: 0 });
  assert.equal(rows[1].owner, null); assert.equal(rows[1].placeholder, undefined);
});

for (const mode of ['direct', 'gen'] as const) test(`renamed owner keeps a daemon job wait (${mode})`, { timeout: 5000 }, async t => {
  const dir = makeDir(), buffers = new Buffers({ Ed, auth: new Authority(dir.cfg), stateDir: dir.dirs.state, log: console });
  t.after(async () => { await buffers.shutdown(); rmSync(dir.root, { recursive: true, force: true }); });
  const from = `before-${mode}.txt`, to = `after-${mode}.txt`, last = `final-${mode}.txt`;
  writeFileSync(join(dir.dirs.notes, from), 'notes');
  const owner = buffers.resolve(from);
  assert.ok(!('moved' in owner));
  const hold = Promise.withResolvers<string>(), started = Promise.withResolvers<EdJobContext>();
  const name = `Index ${mode} notes`;
  const job = Ed.jobs.start({ name, owner: owner.ed }, (ctx: EdJobContext) => { started.resolve(ctx); return hold.promise; });
  t.after(() => hold.resolve('finished'));
  const ctx = await started.promise;
  const { Ed: view, EdHost, L } = freshFrame(mode);
  view.boot({ host: EdHost }); await view.whenIdle();
  const peer = { buffer: () => undefined, request: async () => assert.fail('unexpected job action') };
  t.after(() => view.jobs.disconnectPeer(peer));
  let subscribe!: (c: Client) => void;
  const server = { Ed, buffers, defineCommand() {}, onDisconnect() {},
    onMessage(_event: string, fn: typeof subscribe) { subscribe = fn; } } as unknown as Server;
  await install(server); t.after(() => shutdown(server));
  let received = Promise.withResolvers<EdJobWire[]>();
  subscribe({ kind: 'frame', caps: { editorJobs: true }, sendBulkish(m: { rows: EdJobWire[]; retired?: EdJobWire[] }) {
    view.jobs.syncPeer(m.rows, peer, m.retired); received.resolve(m.rows);
  } } as unknown as Client);
  const mirror = () => (view.jobs.list() as EdJob<unknown>[]).find(j => j.name === name);
  const original = mirror(); assert.ok(original);
  const waited = L.call('job-wait', [original]); void waited.catch(() => {});
  received = Promise.withResolvers<EdJobWire[]>();
  await buffers.rename(from, to);
  ctx.progress({ count: 1 });
  const changed = (await received.promise).find(row => row.id === job.id)!;
  assert.equal(typeof changed.owner === 'object' && changed.owner?.buffer, to);
  assert.equal(original.state, 'running', 'receiving the new owner id must not settle the wait');
  assert.equal(mirror(), original);

  // Renaming alone should deliver the new label, even between progress updates.
  received = Promise.withResolvers<EdJobWire[]>();
  await buffers.rename(to, last); await received.promise;
  const report = await view.callWithEditorIO(L.intern('list-jobs'), []);
  assert.ok(report.text.includes(`[buffer ${last} on edwind]`));
  L.call('jobs-quit', []);
  hold.resolve('finished'); await job.promise; await waited;
  assert.equal(original.state, 'done');
});
