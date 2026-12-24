import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHost, loadEdwin, type Edwin } from './headless.mts';
import { historyRecordIO } from './history-record-io.mts';

// Exercise the actual standalone loader, editor hooks, retention, writer undo and serializer.
test('native history emits the original journal bytes across cached flushes, file switches, compaction and reload', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-history-record-')), dir = path.join(root, 'file-history');
  const host = createHost({ workers: false }), Ed = loadEdwin(host), N = historyRecordIO(root);
  t.after(() => { host.suspend(); fs.rmSync(root, { force: true, recursive: true }); });
  fs.mkdirSync(dir); Ed.boot({ host }); await Ed.whenIdle();
  Object.assign(globalThis, { __n: N, EdNativeHost: { STATE_DIR: root, join: path.join, truename: fs.realpathSync.native } });
  const module = new URL('../native/js/history-runtime.mts', import.meta.url);
  (await import(module.href)).installStandaloneHistory((p: string) => p.startsWith(dir + path.sep));
  const now = 123456789; t.mock.timers.enable({ apis: ['Date'], now });
  const file = path.join(root, 'notes «two»'), incarnation = randomUUID(), initial = 'é"❄\\\r\n';
  const sidecar = path.join(dir, N.aiSha256(JSON.stringify(file)) + '.json');
  let base = { ver: 0, at: 0, by: null as string | null, text: initial };
  const batches = Array.from({ length: 1022 }, (_, i) => ({ at: 100 + i, by: 'seed', ops: [[initial.length + i, '', 'x']] }));
  const legacy = () => Buffer.from(JSON.stringify({ format: 1, file, incarnation, base, batches }));
  fs.writeFileSync(sidecar, legacy());
  const visit = (name: string, pathname: string, text: string) => {
    fs.writeFileSync(pathname, text);
    const b = Ed.getBufferCreate(name); b.file = pathname; b.text = text; Ed.setWindowBuffer(b); Ed.hooks.visited(b, pathname, true);
    return b;
  };
  const b = visit('notes', file, initial + 'x'.repeat(1022));
  const append = (dest: Edwin, by: string, str: string) => Ed.applyOps(dest, [[dest.rope.length, 0, str]], by);
  for (const [i, str] of ['Á', '👩‍🔬', '"\\', 'γ'].entries()) {
    if (i === 2) {
      const other = visit('other notes', path.join(root, 'other'), 'Other file');
      append(other, 'local', '!'); Ed.hooks.wrote(other, other.file); host.suspend(); Ed.setWindowBuffer(b);
    }
    batches.push({ at: now, by: 'alice', ops: [[b.rope.length, '', str]] });
    append(b, 'alice', str);
    if (batches.length > 1024) {
      const dropped = batches.shift()!;
      base = { ver: base.ver + 1, at: dropped.at, by: dropped.by, text: base.text + 'x' };
    }
    Ed.hooks.wrote(b, file); host.suspend();
    assert.ok(fs.readFileSync(sidecar).equals(legacy()), `flush ${i + 1}: journal bytes differ from the original format`);
  }
  const saved = b.text;
  Ed.hooks.bufferKilled(b);
  const reopened = visit('notes reopened', file, saved), history = Ed.hooks.retainedHistory(reopened);
  const oldest = await history.inspect({ version: 0 }); assert.equal(oldest.version, 2); assert.equal(oldest.text, initial + 'xx');
  assert.equal((await history.inspect({})).text, saved); assert.equal(history.undoWriter('alice').partial, false);
  assert.equal(reopened.text, saved.slice(0, -1)); host.suspend();
  const durable = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
  assert.equal(durable.base.ver, 3); assert.equal(durable.base.text, initial + 'xxx');
  assert.deepEqual(durable.batches.at(-1).of, ['alice', 1026]);
  Ed.hooks.bufferKilled(reopened);
  const again = visit('notes after undo', file, reopened.text);
  assert.equal((await Ed.hooks.retainedHistory(again).inspect({ version: 1026 })).text, saved);
});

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
