import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { checkedLocalFiles } from './checked-local-files.mts';
import { freshFrame } from './frame-runtime.mts';
import { coreSource } from './headless.mts';

async function localEditor(mode: 'direct' | 'gen', root: string, beforeRecovery?: () => void) {
  const image = freshFrame(mode), { Ed, EdHost, L, EdFileCodec } = image;
  Ed.boot({ host: EdHost }); await Ed.whenIdle(); L.call('global-auto-revert-mode', [0]);
  const files = checkedLocalFiles(root, EdFileCodec);
  Ed.host.files = { ...files, readRegularDisk(name: string, limit: number) {
    const text = files.readRegular(name, limit);
    return text === null ? null : { text, bytes: Buffer.byteLength(text) };
  } };
  const native = {
    mkdirs: (p: string, mode: number) => mkdirSync(p, { recursive: true, mode }),
    lstat: (p: string) => {
      const st = lstatSync(p, { throwIfNoEntry: false });
      return st && { kind: st.isDirectory() ? 'dir' : 'file' };
    },
    readDir: (p: string) => readdirSync(p).map(name => [name]),
    tryStateLock: (p: string, fresh: boolean) => openSync(p, fresh ? 'wx' : 'a', 0o600),
    releaseStateLock: closeSync,
    aiSha256: (s: string) => createHash('sha256').update(s).digest('hex'),
    writePrivateState: writeFileSync,
    remove: (p: string) => rmSync(p, { force: true }), fileStamp: files.stamp,
  };
  beforeRecovery?.();
  const recovery = vm.createContext({ Ed, L, setTimeout, clearTimeout, crypto: { randomUUID },
    EdNativeHost: { STATE_DIR: root, join: path.join, truename: files.truename, label: path.basename, resolve: files.resolve },
    __n: native,
  });
  vm.runInContext(coreSource('recovery', fileURLToPath(new URL('../native/js', import.meta.url))).text, recovery);
  return { Ed, L, files, native, recovery: recovery.EdNativeRecovery, image };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'edwin-recovery-save-')), dir = path.join(root, 'recovery');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journal = () => {
    const names = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.json')) : [];
    if (!names.length) return null;
    assert.equal(names.length, 1);
    return JSON.parse(readFileSync(path.join(dir, names[0]), 'utf8'));
  };
  return { root, journal };
}

function gatedSave({ Ed, files, image }: Awaited<ReturnType<typeof localEditor>>) {
  const inImage = vm.runInContext('p => Promise.resolve(p)', image);
  let gate = Promise.withResolvers<void>(), submitted = Promise.withResolvers<void>();
  Ed.host.files = { ...Ed.host.files, writeCheckedAsync(name: string, rope: { toString(): string }, format: EdFileFormat | undefined,
    expected: EdWritableDiskRevision, allowReadOnly: boolean, check: () => void) {
    check(); submitted.resolve();
    return inImage(gate.promise).then(() => files.writeChecked(name, rope.toString(), format, expected, allowReadOnly));
  } };
  return { get gate() { return gate; }, get submitted() { return submitted.promise; },
    start(write: () => Promise<unknown>) {
      gate = Promise.withResolvers<void>();
      submitted = Promise.withResolvers<void>();
      return write();
    },
  };
}

for (const mode of ['direct', 'gen'] as const) test(`native edit journal follows the exact pending save (${mode})`, async t => {
  const { root, journal } = fixture(t), local = await localEditor(mode, root, () => t.mock.timers.enable({ apis: ['setTimeout'] }));
  const { Ed, L, files, recovery } = local;
  const file = files.resolve('note.txt'), write = gatedSave(local);
  writeFileSync(file, 'original'); const b = L.call('find-file', [file]);
  const edit = (text: string) => Ed.replaceText(b, 0, b.rope.length, text);
  const saving = () => write.start(() => Ed.saveLocalFile(b, false));
  const tick = (ms: number) => t.mock.timers.tick(ms);

  edit('first'); tick(200); assert.equal(journal().text, 'first');
  edit('sending'); const sent = saving(); tick(200);
  assert.equal(journal().text, 'first', 'the old durable draft stays while a checked publication is pending');
  edit('later'); write.gate.resolve(); await sent;
  assert.equal(files.read(file), 'sending'); assert.equal(b.modified, true);
  assert.equal(journal().text, 'later'); assert.equal(journal().stamp, files.stamp(file));

  edit('retry'); const failed = saving(); tick(200); assert.equal(journal().text, 'later');
  edit('during failure'); write.gate.reject(new Error('disk full')); await assert.rejects(failed, /disk full/);
  assert.equal(journal().text, 'during failure'); assert.equal(files.read(file), 'sending');
  edit('submitted'); const old = saving(); edit('newer'); tick(200);
  assert.equal(journal().text, 'newer', 'the due timer never defers a newer unsaved revision');
  write.gate.reject(new Error('replaced')); await assert.rejects(old, /replaced/);

  edit('hung'); const hung = saving(); tick(200); assert.equal(journal().text, 'newer');
  tick(200); assert.equal(journal().text, 'hung', 'a stuck write cannot indefinitely postpone the journal');
  write.gate.resolve(); await hung; assert.equal(journal(), null);

  edit('quick'); tick(150); const quick = saving(); write.gate.resolve(); await quick;
  edit('independent'); tick(50); assert.equal(journal(), null, 'the completed save left no early timer for a new edit');
  tick(150); assert.equal(journal().text, 'independent');

  edit('shutting down'); const stopped = saving(), stalled = write.gate;
  const competing = saving(); write.gate.reject(new Error('refused')); await assert.rejects(competing, /refused/);
  tick(200); recovery.flush();
  assert.equal(journal().text, 'shutting down', 'forced flush does not wait for a save');
  recovery.close(); assert.equal(journal().text, 'shutting down');
  stalled.reject(new Error('interrupted')); await assert.rejects(stopped, /interrupted/);
});

for (const mode of ['direct', 'gen'] as const) test(`undo during a native save follows the submitted revision (${mode})`, async t => {
  const { root, journal } = fixture(t), local = await localEditor(mode, root), { Ed, L, files, recovery } = local;
  const write = gatedSave(local), file = files.resolve('note.txt');
  writeFileSync(file, 'A');
  const frameOptions = { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } };
  const saveFrame = Ed.makeFrame(null, frameOptions), undoFrame = Ed.makeFrame(null, frameOptions);
  t.after(() => { undoFrame.destroy(); saveFrame.destroy(); recovery.close(); });
  const b = L.call('find-file', [file]);
  saveFrame.showBuffer(b); undoFrame.showBuffer(b);
  const edit = (text: string) => {
    const before = Ed.snap(b);
    Ed.replaceText(b, 0, b.rope.length, text);
    Ed.recordUndo(b, before, false);
  };
  const undo = () => Ed.withFrame(undoFrame, () => Ed.undoStep(undoFrame.sel.buffer));
  const redo = () => Ed.withFrame(undoFrame, () => Ed.redoStep(undoFrame.sel.buffer));
  const saving = () => write.start(() => L.call('save-buffer', []));
  const dispatched = (save: Promise<unknown>) => Promise.race([
    write.submitted, save.then(() => assert.fail('save completed without submitting a write')),
  ]);
  edit('B'); recovery.flush();
  const sent = saving(); await dispatched(sent);
  undo(); assert.equal(b.text, 'A'); assert.equal(b.modified, false);
  recovery.flush();
  assert.equal(journal()?.text, 'A', 'a checkpoint keeps the current revision recoverable while publication is pending');
  write.gate.resolve(); await sent;
  assert.equal(files.read(file), 'B');
  assert.equal(b.modified, true, 'undoing to the previous disk revision no longer leaves the buffer clean');
  recovery.flush();
  assert.deepEqual(journal(), { file, stamp: files.stamp(file), v: 1, text: 'A' });

  redo(); assert.equal(b.text, 'B'); assert.equal(b.modified, false);
  recovery.flush(); assert.equal(journal(), null);
  edit('C'); assert.equal(b.modified, true); undo();
  assert.equal(b.text, 'B'); assert.equal(b.modified, false);
  undo(); assert.equal(b.text, 'A'); assert.equal(b.modified, true);
  const next = saving(); await dispatched(next); write.gate.resolve(); await next;
  assert.equal(files.read(file), 'A'); assert.equal(b.modified, false); assert.equal(journal(), null);

  edit('B again'); const roundTrip = saving(); await dispatched(roundTrip);
  undo(); redo(); write.gate.resolve(); await roundTrip;
  assert.equal(files.read(file), 'B again'); assert.equal(b.modified, false);

  edit('D'); const detached = saving(); await dispatched(detached);
  undo(); Ed.clearUndo(b); write.gate.resolve(); await detached;
  assert.equal(files.read(file), 'D'); assert.equal(b.text, 'B again'); assert.equal(b.modified, true);
  recovery.flush();
  assert.deepEqual(journal(), { file, stamp: files.stamp(file), v: 1, text: 'B again' });

  const restarted = await localEditor(mode, root), restored = restarted.Ed.makeFrame(null, frameOptions);
  t.after(() => { restarted.recovery.close(); restored.destroy(); });
  restarted.Ed.yesOrNo = async () => true;
  assert.equal(await restarted.recovery.offer(), 1);
  assert.equal(restored.sel.buffer.file, file); assert.equal(restored.sel.buffer.text, 'B again');
  await restarted.L.call('save-buffer', []);
  assert.equal(files.read(file), 'B again'); assert.equal(journal(), null);
});

for (const mode of ['direct', 'gen'] as const) {
  for (const outcome of ['confirmed', 'unconfirmed', 'journal failure'] as const) {
    test(`checked rename preserves crash recovery (${outcome}, ${mode})`, async t => {
      const { root, journal } = fixture(t), { Ed, L, files, recovery, native, image } = await localEditor(mode, root);
      const frameOptions = { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } };
      Ed.yesOrNo = async (prompt: string, validate: () => void) => {
        assert.match(prompt, /Move visited file/); validate(); return true;
      };
      const frame = Ed.makeFrame(null, frameOptions);
      t.after(() => { recovery.close(); frame.destroy(); });
      const file = files.resolve('old.txt'), dst = files.resolve('sub/new.txt');
      mkdirSync(path.dirname(dst)); writeFileSync(file, 'disk');
      let actual: EdDiskFileRevision | undefined;
      const warning = 'File moved, durability unconfirmed: test directory sync failed';
      const absent = (name: string) => {
        const state = files.diskState(name);
        assert.equal(state.kind, 'missing'); return state.parent;
      };
      Ed.host.files = { ...Ed.host.files, diskStateAsync: async (name: string) => files.diskState(name),
        renameDestination: absent, renameChecked(src: string, dst: string, disk: EdDiskFileRevision, parent: string) {
          assert.deepEqual(files.diskState(src), disk); assert.equal(absent(dst), parent);
          renameSync(src, dst);
          const revision = files.diskState(dst);
          assert.equal(revision.kind, 'file');
          actual = revision;
          return outcome === 'unconfirmed' ? { revision, durabilityWarning: warning } : { revision };
        } };
      const b = L.call('find-file', [file]);
      frame.showBuffer(b);
      Ed.replaceText(b, 0, b.rope.length, 'old draft'); recovery.flush();
      Ed.replaceText(b, 0, b.rope.length, 'latest draft');
      const write = native.writePrivateState;
      if (outcome === 'journal failure') {
        const error = vm.runInContext('new Error("test journal write failed")', image);
        native.writePrivateState = () => { throw error; };
      }

      assert.equal(await L.call('rename-visited-file', [dst]), dst);
      assert.equal(b.file, dst);
      assert.equal(existsSync(file), false); assert.equal(files.read(dst), 'disk');
      if (outcome === 'unconfirmed') assert.match(Ed.E.echo ?? '', /durability unconfirmed.*test directory sync failed/);
      if (outcome === 'journal failure') {
        assert.match(Ed.E.echo ?? '', /moved.*recovery.*test journal write failed/i);
        assert.deepEqual(journal(), { file, stamp: actual!.stamp, v: 1, text: 'old draft' });
        native.writePrivateState = write;
        recovery.flush();
      }
      assert.deepEqual(journal(), { file: dst, stamp: actual!.stamp, v: 1, text: 'latest draft' },
        'a durable journal for the latest draft is already bound to the checked destination');
      assert.deepEqual(b.disk.revision, actual);

      const restarted = await localEditor(mode, root), next = restarted.Ed.makeFrame(null, frameOptions);
      t.after(() => { restarted.recovery.close(); next.destroy(); });
      restarted.Ed.yesOrNo = async () => true;
      assert.equal(await restarted.recovery.offer(), 1);
      assert.equal(next.sel.buffer?.file, dst); assert.equal(next.sel.buffer?.text, 'latest draft');
      await restarted.L.call('save-buffer', []);
      assert.equal(files.read(dst), 'latest draft'); assert.equal(journal(), null);
    });
  }
}
