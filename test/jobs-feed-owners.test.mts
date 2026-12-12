import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { Buffers } from '../server/buffers.mts';
import { Authority } from '../server/paths.mts';
import type { Server } from '../server/main.mts';
import type { Client } from '../server/session.mts';
import { install, shutdown } from '../server/editor-jobs.mts';
import { makeDir } from './edit-client.mts';
import { startEdwin } from './headless.mts';

test('jobs feed checks only its actual owner and placeholder; a reused id is not their buffer', async t => {
  const { Ed } = await startEdwin({ workers: false }), dir = makeDir();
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
  assert.deepEqual(rows[0].owner, { buffer: current.id, name: current.name });
  assert.deepEqual(rows[0].placeholder, { buffer: current.id, ver: 3, pos: 0 });
  assert.equal(rows[1].owner, null); assert.equal(rows[1].placeholder, undefined);
});
