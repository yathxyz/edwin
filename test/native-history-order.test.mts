import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHost, loadEdwin, type Edwin } from './headless.mts';
import { historyRecordIO } from './history-record-io.mts';

test('native history: what changes during a write goes with the next one, and reopening a file waits for its record', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-history-order-')), dir = path.join(root, 'file-history');
  const host = createHost({ workers: false }), Ed = loadEdwin(host), published: string[] = [], N = historyRecordIO(root, p => published.push(p));
  t.after(() => { host.suspend(); fs.rmSync(root, { force: true, recursive: true }); });
  Object.assign(globalThis, { __n: N, EdNativeHost: { STATE_DIR: root, join: path.join, truename: fs.realpathSync.native } });
  fs.mkdirSync(dir); Ed.boot({ host }); await Ed.whenIdle();
  (await import(new URL('../native/js/history-runtime.mts', import.meta.url).href)).installStandaloneHistory(() => false);
  const file = path.join(root, 'notes'), sidecar = path.join(dir, N.aiSha256(JSON.stringify(file)) + '.json');
  const visit = (name: string) => {
    const b = Ed.getBufferCreate(name); b.file = file; b.text = fs.readFileSync(file, 'utf8');
    Ed.setWindowBuffer(b); Ed.hooks.visited(b, file, true); return b;
  };
  const write = (b: Edwin, str: string) => {
    Ed.applyOps(b, [[b.rope.length, 0, str]], 'local'); fs.writeFileSync(file, b.text); Ed.hooks.wrote(b, file);
  };
  const batches = () => JSON.parse(fs.readFileSync(sidecar, 'utf8')).batches.length;
  fs.writeFileSync(file, 'a'); const b = visit('notes'); host.suspend(); published.length = 0;
  for (const str of 'bcdef') write(b, str); // All within one write.
  assert.equal(published.length, 0);
  host.suspend();
  assert.deepEqual(published, [sidecar, sidecar], 'the five saves took more than the write under way and one after it');
  assert.equal(batches(), 5);
  write(b, 'g'); Ed.hooks.bufferKilled(b);
  const again = visit('notes again'), history = Ed.hooks.retainedHistory(again);
  assert.equal(history.title, 'Local History'); assert.equal((await history.inspect({})).version, 6);
  write(again, 'h'); host.suspend();
  assert.equal(batches(), 7); assert.equal(history.title, 'Local History', 'the record was taken for another editor\'s');
});
