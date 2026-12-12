import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { checkedLocalFiles } from './checked-local-files.mts';
import { freshFrame } from './frame-runtime.mts';
import { coreSource } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`native edit journal follows the exact pending save (${mode})`, async t => {
  const image = freshFrame(mode), { Ed, EdHost, L, EdFileCodec } = image;
  const inImage = vm.runInContext('p => Promise.resolve(p)', image);
  Ed.boot({ host: EdHost }); await Ed.whenIdle(); L.call('global-auto-revert-mode', [0]);
  const root = mkdtempSync(path.join(os.tmpdir(), 'edwin-recovery-save-')), dir = path.join(root, 'recovery');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = checkedLocalFiles(root, EdFileCodec), file = files.resolve('note.txt');
  let gate = Promise.withResolvers<void>();
  Ed.host.files = { ...files, writeCheckedAsync(name: string, rope: { toString(): string }, format: EdFileFormat | undefined,
    expected: EdWritableDiskRevision, allowReadOnly: boolean, check: () => void) {
    check(); return inImage(gate.promise).then(() => files.writeChecked(name, rope.toString(), format, expected, allowReadOnly));
  } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const recovery = vm.createContext({ Ed, L, setTimeout, clearTimeout, crypto: { randomUUID },
    EdNativeHost: { STATE_DIR: root, join: path.join, truename: files.truename, label: path.basename },
    __n: { mkdirs: (p: string, mode: number) => mkdirSync(p, { recursive: true, mode }),
      lstat: (p: string) => ({ kind: lstatSync(p).isDirectory() ? 'dir' : 'file' }),
      tryStateLock: (p: string) => openSync(p, 'wx', 0o600), releaseStateLock: closeSync,
      aiSha256: (s: string) => createHash('sha256').update(s).digest('hex'), writeFile: writeFileSync,
      remove: (p: string) => rmSync(p, { force: true }), fileStamp: files.stamp },
  });
  vm.runInContext(coreSource('recovery', fileURLToPath(new URL('../native/js', import.meta.url))).text, recovery);
  const journal = () => {
    const names = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.json')) : [];
    if (!names.length) return null;
    assert.equal(names.length, 1); return JSON.parse(readFileSync(path.join(dir, names[0]), 'utf8'));
  };
  writeFileSync(file, 'original'); const b = L.call('find-file', [file]);
  const edit = (text: string) => Ed.replaceText(b, 0, b.rope.length, text);
  const saving = () => { gate = Promise.withResolvers<void>(); return Ed.saveLocalFile(b, false); };
  const tick = (ms: number) => t.mock.timers.tick(ms);

  edit('first'); tick(200); assert.equal(journal().text, 'first');
  edit('sending'); const sent = saving(); tick(200);
  assert.equal(journal().text, 'first', 'the old durable draft stays while a checked publication is pending');
  edit('later'); gate.resolve(); await sent;
  assert.equal(files.read(file), 'sending'); assert.equal(b.modified, true);
  assert.equal(journal().text, 'later'); assert.equal(journal().stamp, files.stamp(file));

  edit('retry'); const failed = saving(); tick(200); assert.equal(journal().text, 'later');
  edit('during failure'); gate.reject(new Error('disk full')); await assert.rejects(failed, /disk full/);
  assert.equal(journal().text, 'during failure'); assert.equal(files.read(file), 'sending');
  edit('submitted'); const old = saving(); edit('newer'); tick(200);
  assert.equal(journal().text, 'newer', 'the due timer never defers a newer unsaved revision');
  gate.reject(new Error('replaced')); await assert.rejects(old, /replaced/);

  edit('hung'); const hung = saving(); tick(200); assert.equal(journal().text, 'newer');
  tick(200); assert.equal(journal().text, 'hung', 'a stuck write cannot indefinitely postpone the journal');
  gate.resolve(); await hung; assert.equal(journal(), null);

  edit('quick'); tick(150); const quick = saving(); gate.resolve(); await quick;
  edit('independent'); tick(50); assert.equal(journal(), null, 'the completed save left no early timer for a new edit');
  tick(150); assert.equal(journal().text, 'independent');

  edit('shutting down'); const stopped = saving(), stalled = gate;
  const competing = saving(); gate.reject(new Error('refused')); await assert.rejects(competing, /refused/);
  tick(200); recovery.EdNativeRecovery.flush();
  assert.equal(journal().text, 'shutting down', 'forced flush does not wait for a save');
  recovery.EdNativeRecovery.close(); assert.equal(journal().text, 'shutting down');
  stalled.reject(new Error('interrupted')); await assert.rejects(stopped, /interrupted/);
});
