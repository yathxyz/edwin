import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  Ed.host.files = { ...files, readRegularBytes(name: string, limit: number) {
    const bytes = readFileSync(name);
    assert.ok(Number.isSafeInteger(limit) && bytes.length <= limit);
    return new Uint8Array(bytes);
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
    writePrivateState: (p: string, s: string) => writeFileSync(p, s), appendPrivateState: (p: string, s: string) => appendFileSync(p, s),
    remove: (p: string) => rmSync(p, { force: true }), fileStamp: files.stamp,
  };
  beforeRecovery?.();
  const recovery = vm.createContext({ Ed, L, EdFileCodec, Rope: image.Rope, setTimeout, clearTimeout, crypto: { randomUUID },
    EdNativeHost: { STATE_DIR: root, join: path.join, dirname: path.dirname, truename: files.truename, label: path.basename, resolve: files.resolve },
    __n: native,
  });
  vm.runInContext(coreSource('recovery', fileURLToPath(new URL('../native/js', import.meta.url))).text, recovery);
  return { Ed, L, files, native, recovery: recovery.EdNativeRecovery, image };
}

const plain = { encoding: 'utf-8', bom: false, eol: 'lf', binary: false };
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

for (const mode of ['direct', 'gen'] as const) test(`a text is in its recovery record before its file is written in place (${mode})`, async t => {
  const { root, journal } = fixture(t), local = await localEditor(mode, root), { Ed, L, files, recovery } = local;
  t.after(() => recovery.close());
  const file = files.resolve('linked.txt'), other = files.resolve('other.txt');
  writeFileSync(file, 'original'); writeFileSync(other, 'other');
  const b = L.call('find-file', [file]), inImage = vm.runInContext('p => Promise.resolve(p())', local.image);
  let fail = true;
  Ed.host.files = { ...Ed.host.files, writeCheckedAsync: (name: string, rope: { toString(): string }, format: EdFileFormat | undefined,
    expected: EdWritableDiskRevision, allowReadOnly: boolean, check: () => void, beforeInPlace: () => void) => inImage(async () => {
    const stamp = files.stamp(name);
    check(); beforeInPlace();
    assert.deepEqual(journal(), { file: name, stamp, v: 1, text: rope.toString(), format: plain });
    if (fail) throw new Error('no space');
    return files.writeChecked(name, rope.toString(), format, expected, allowReadOnly);
  }) };
  Ed.replaceText(b, 0, b.rope.length, 'the whole text');
  await assert.rejects(Ed.saveLocalFile(b, false), /no space/);
  assert.equal(journal().text, 'the whole text', 'a failed write leaves the record');
  fail = false;
  Ed.yesOrNo = async () => true;
  await Ed.saveLocalFile(b, false);
  assert.equal(files.read(file), 'the whole text'); assert.equal(journal(), null);
  await L.call('write-file', [other]);
  assert.equal(files.read(other), 'the whole text'); assert.equal(journal(), null);
});

test('a checkpoint of a big text writes the edits, not the text', async t => {
  const { root } = fixture(t), local = await localEditor('direct', root, () => t.mock.timers.enable({ apis: ['setTimeout'] }));
  const { Ed, L, files, native, recovery } = local, file = files.resolve('big.txt');
  t.after(() => recovery.close());
  writeFileSync(file, 'zeile für zeile\n'.repeat(20_000));
  const b = L.call('find-file', [file]), dir = path.join(root, 'recovery');
  const record = () => path.join(dir, readdirSync(dir).find(n => n.endsWith('.json'))!);
  const written: [string, number][] = [];
  const { writePrivateState: write, appendPrivateState: append } = native;
  native.writePrivateState = (p: string, s: string) => { written.push(['copy', s.length]); write(p, s); };
  native.appendPrivateState = (p: string, s: string) => { written.push(['edits', s.length]); append(p, s); };
  const type = (pos: number, del: number, ins: string) => { Ed.replaceText(b, pos, pos + del, ins); t.mock.timers.tick(200); };
  const kinds = () => written.splice(0).map(w => w[0]);
  /* What an Edwin started after a crash at this point offers. */
  const recovered = async () => {
    const lost = mkdtempSync(path.join(root, 'crash-'));
    mkdirSync(path.join(lost, 'recovery'));
    writeFileSync(path.join(lost, 'recovery', path.basename(record())), readFileSync(record()));
    writeFileSync(path.join(lost, 'recovery', path.basename(record()).slice(0, 36) + '.lock'), '');
    const next = await localEditor('direct', lost), frame = next.Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    next.Ed.yesOrNo = async () => true;
    const n = await next.recovery.offer(), text = frame.sel.buffer.text;
    next.recovery.close(); frame.destroy();
    return n ? text : null;
  };

  type(0, 0, 'x');
  assert.deepEqual(kinds(), ['copy']);
  for (let k = 0; k < 1000; k++) type(150_000 + k, 0, 'äb'[k % 2]);
  type(5, 10, '\n😀\n'); type(6, 1, ''); type(b.rope.length - 3, 3, 'end');
  assert.ok(written.every(([kind, n]) => kind === 'edits' && n < 100), 'a key must not cost a copy of the text');
  written.length = 0;
  assert.equal(await recovered(), b.text);

  const before = b.text;
  type(20, 0, 'über'); // Cut in the middle of a character, as a crash can leave it.
  const whole = readFileSync(record());
  writeFileSync(record(), whole.subarray(0, whole.lastIndexOf('ü') + 1));
  assert.equal(await recovered(), before, 'a line cut short does not hide the ones before it');
  writeFileSync(record(), whole);

  native.appendPrivateState = (p: string, s: string) => { append(p, s.slice(0, 5)); throw new Error('disk full'); };
  type(0, 0, 'after a failure ');
  assert.equal(await recovered(), b.text, 'an append that failed is followed by a new copy');
  native.appendPrivateState = (p: string, s: string) => { written.push(['edits', s.length]); append(p, s); };
  kinds();
  for (const part of [4, 12, 8]) type(0, 0, 'long '.repeat(b.rope.length / part));
  assert.deepEqual(kinds(), ['copy', 'edits', 'copy'], 'edits as long as the text are not kept beside it');
  assert.equal(await recovered(), b.text);
});

test('a copy that fails after it was published is not appended to', async t => {
  const { root } = fixture(t), local = await localEditor('direct', root, () => t.mock.timers.enable({ apis: ['setTimeout'] }));
  const { Ed, L, files, native, recovery } = local, file = files.resolve('grows.txt'), dir = path.join(root, 'recovery');
  t.after(() => recovery.close());
  writeFileSync(file, 'x'.repeat(64 * 1024 - 3)); // Edits are appended from 64 Ki characters on.
  const b = L.call('find-file', [file]), { writePrivateState: write } = native;
  const type = () => { Ed.insertText(b, 'a'); t.mock.timers.tick(200); };
  type();
  native.writePrivateState = (p: string, s: string) => { write(p, s); throw new Error('directory sync failed'); };
  type();
  native.writePrivateState = write;
  type();
  const [name] = readdirSync(dir).filter(n => n.endsWith('.json')), lines = readFileSync(path.join(dir, name), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).text, b.text);
});

test('files whose names differ in an invalid byte have a record each', async t => {
  const { root } = fixture(t), local = await localEditor('direct', root), { Ed, L, files, recovery } = local;
  t.after(() => recovery.close());
  for (const byte of ['\udc80', '\udc81']) { // How an Edwin path holds the bytes 80 and 81.
    Ed.insertText(L.call('find-file', [files.resolve(`note-${byte}.txt`)]), byte === '\udc80' ? 'one' : 'two');
    recovery.flush();
  }
  const dir = path.join(root, 'recovery'), records = readdirSync(dir).filter(n => n.endsWith('.json'));
  assert.deepEqual(records.map(n => JSON.parse(readFileSync(path.join(dir, n), 'utf8')).text).sort(), ['one', 'two']);
});

test('two buffers of one file, by its name and a link, have a record each', async t => {
  const { root } = fixture(t), { Ed, L, files, recovery } = await localEditor('direct', root);
  t.after(() => recovery.close());
  const text = 'x'.repeat(70_000), file = files.resolve('big.txt'), link = files.resolve('link.txt');
  writeFileSync(file, text); symlinkSync(file, link);
  const a = L.call('find-file', [file]), b = await Ed.openLocalFile(link, true, () => files.readWithRevision(link), false, undefined, true);
  assert.notEqual(a, b);
  for (const [at, ins] of [[a, 'A'], [b, 'B'], [a, 'a']] as const) { Ed.replaceText(at, 0, 1, ins); recovery.flush(); }
  const dir = path.join(root, 'recovery'), records = readdirSync(dir).filter(n => n.endsWith('.json'));
  assert.deepEqual(records.map(n => readFileSync(path.join(dir, n), 'utf8').split('\n').slice(0, -1)).map(([first, ...rest]) =>
    [JSON.parse(first).text[0], ...rest.flatMap(l => JSON.parse(l).edits.map((e: [number, number, string]) => e[2]))].join('')).sort(), ['Aa', 'B']);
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
  assert.deepEqual(journal(), { file, stamp: files.stamp(file), v: 1, text: 'A', format: plain });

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
  assert.deepEqual(journal(), { file, stamp: files.stamp(file), v: 1, text: 'B again', format: plain });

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
        assert.deepEqual(journal(), { file, stamp: actual!.stamp, v: 1, text: 'old draft', format: plain });
        native.writePrivateState = write;
        recovery.flush();
      }
      assert.deepEqual(journal(), { file: dst, stamp: actual!.stamp, v: 1, text: 'latest draft', format: plain },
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

for (const mode of ['direct', 'gen'] as const) test(`the unsaved edits of files that Dired renames move with them (${mode})`, async t => {
  const { root } = fixture(t), { Ed, L, files, recovery } = await localEditor(mode, root);
  t.after(() => recovery.close());
  Ed.host.files = { ...Ed.host.files, tree: {
    entry(p: string) {
      const st = lstatSync(p, { throwIfNoEntry: false });
      return st ? { kind: st.isDirectory() ? 'dir' : 'file', size: st.size, mtime: 0, mode: 0o644, revision: '' } : null;
    },
    rename: renameSync,
  } };
  const left = () => readdirSync(path.join(root, 'recovery')).filter(n => n.endsWith('.json'))
    .map(n => JSON.parse(readFileSync(path.join(root, 'recovery', n), 'utf8'))).map(j => [j.file, j.stamp, j.text]).sort();
  mkdirSync(path.join(root, 'old')); writeFileSync(path.join(root, 'old/note.txt'), 'disk');
  for (const name of ['old/fresh.txt', 'old/note.txt']) {
    const b = L.call('find-file', [path.join(root, name)]);
    Ed.replaceText(b, 0, b.rope.length, 'draft of ' + name);
  }
  recovery.flush();
  await Ed.callWithEditorIO(L.intern('file-rename!'), [L.call('file-backend', [root]), path.join(root, 'old'), path.join(root, 'new')]);
  const note = path.join(root, 'new/note.txt');
  assert.deepEqual(left(), [[path.join(root, 'new/fresh.txt'), null, 'draft of old/fresh.txt'], [note, files.stamp(note), 'draft of old/note.txt']]);
});

for (const [mode, alias] of [['direct', false], ['gen', false], ['direct', true]] as const) test(`a buffer and its unsaved edits stay with their file when Dired moves a relative link to it (${mode}${alias ? ', visited through a linked folder' : ''})`, async t => {
  const { root, journal } = fixture(t), { Ed, L, files, recovery } = await localEditor(mode, root);
  t.after(() => recovery.close());
  Ed.host.files = { ...Ed.host.files, tree: {
    entry(p: string) {
      const st = lstatSync(p, { throwIfNoEntry: false });
      return st ? { kind: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file', size: st.size, mtime: 0, mode: 0o644, revision: '' } : null;
    },
    rename: renameSync,
  } };
  const at = (name: string) => path.join(root, name);
  mkdirSync(at('sub')); symlinkSync('.', at('alias')); writeFileSync(at('note.txt'), 'disk'); writeFileSync(at('sub/note.txt'), 'another'); symlinkSync('note.txt', at('link.txt'));
  const b = L.call('find-file', [at(alias ? 'alias/link.txt' : 'link.txt')]);
  Ed.replaceText(b, 0, b.rope.length, 'draft');
  recovery.flush();
  await Ed.callWithEditorIO(L.intern('file-rename!'), [L.call('file-backend', [root]), at('link.txt'), at('sub/link.txt')]);
  assert.deepEqual(journal(), { file: at('note.txt'), stamp: files.stamp(at('note.txt')), v: 1, text: 'draft', format: plain });
  assert.equal(b.file, at('note.txt'));
  Ed.yesOrNo = async () => assert.fail('the file did not change');
  await Ed.saveLocalFile(b, false);
  assert.equal(files.read(at('note.txt')), 'draft'); assert.equal(files.read(at('sub/note.txt')), 'another');
});

for (const mode of ['direct', 'gen'] as const) test(`unsaved edits are offered for the files given at the start, for others when they are visited, once (${mode})`, async t => {
  const { root } = fixture(t);
  const names = ['a.txt', 'b.txt', 'c.txt'].map(n => path.join(root, n)), [a, b, c] = names;
  mkdirSync(path.join(root, 'recovery'));
  const { Ed, L, recovery, files } = await localEditor(mode, root), frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => { recovery.close(); frame.destroy(); });
  for (const file of names) {
    writeFileSync(file, 'saved\n');
    const id = randomUUID();
    writeFileSync(path.join(root, 'recovery', id + '.lock'), '');
    writeFileSync(path.join(root, 'recovery', `${id}-${'0'.repeat(64)}.json`), JSON.stringify({ v: 1, file, stamp: files.stamp(file), text: 'unsaved ' + path.basename(file) }) + '\n');
  }
  const asked: string[] = [];
  Ed.yesOrNo = async (q: string) => { asked.push(q); return false; };
  const visit = async (file: string) => { Ed.setWindowBuffer(L.call('find-file', [file])); await Ed.whenIdle(); };
  await visit(a);
  await recovery.start([a]); await Ed.whenIdle();
  assert.deepEqual(asked, ['Recover unsaved edits for a.txt?']);
  assert.match(Ed.getBuffer('*Messages*').text, /unsaved edits to other files: M-x recover-unsaved-edits/);
  writeFileSync(path.join(root, 'other.txt'), '');
  await visit(path.join(root, 'other.txt')); assert.equal(asked.length, 1, 'another file asks nothing');
  Ed.yesOrNo = async (q: string) => { asked.push(q); return true; };
  await visit(b);
  assert.deepEqual(asked.slice(1), ['Recover unsaved edits for b.txt?']);
  assert.equal(Ed.E.current.file, b); assert.equal(Ed.E.current.text, 'unsaved b.txt');
  Ed.yesOrNo = async (q: string) => { asked.push(q); return false; };
  L.call('kill-buffer', [Ed.E.buffers.find((x: { file: string }) => x.file === a)]); await visit(a);
  assert.equal(asked.length, 2, 'a question answered once is not asked at every visit');
  await recovery.offer();
  assert.deepEqual(asked.slice(2).sort(), ['Recover unsaved edits for a.txt?', 'Recover unsaved edits for c.txt?'], 'the command always asks');
  assert.equal(readFileSync(c, 'utf8'), 'saved\n');
});

for (const answer of ['C-g', 'n']) test(`${answer} at the question that offers unsaved edits says how to be asked again`, async t => {
  const { root } = fixture(t), file = path.join(root, 'a.txt'), id = randomUUID(), record = path.join(root, 'recovery', `${id}-${'0'.repeat(64)}.json`);
  mkdirSync(path.join(root, 'recovery'));
  const { Ed, recovery } = await localEditor('direct', root), frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => { recovery.close(); frame.destroy(); });
  writeFileSync(file, ''); writeFileSync(path.join(root, 'recovery', id + '.lock'), '');
  writeFileSync(record, JSON.stringify({ v: 1, file, stamp: 'older', text: 'unsaved' }) + '\n');
  Ed.deferCommand(() => recovery.start([file]));
  for (let i = 0; i < 200 && !/Recover unsaved/.test(Ed.E.prompt); i++) await new Promise(r => setTimeout(r, 5));
  Ed.feedKey(answer, true); await Ed.whenIdle();
  assert.match(Ed.E.echo, /a\.txt.*kept.*M-x recover-unsaved-edits/); assert.ok(existsSync(record));
});

test('a draft that the visited file no longer holds is recovered beside it', async t => {
  const { root, journal } = fixture(t), file = path.join(root, 'a.txt');
  mkdirSync(path.join(root, 'recovery'));
  const { Ed, L, recovery, files } = await localEditor('direct', root);
  t.after(() => recovery.close());
  const left = () => {
    const id = randomUUID();
    writeFileSync(path.join(root, 'recovery', id + '.lock'), '');
    writeFileSync(path.join(root, 'recovery', `${id}-${'0'.repeat(64)}.json`), JSON.stringify({ v: 1, file, stamp: 'older', text: 'draft' }) + '\n');
  };
  writeFileSync(file, 'draft'); Ed.setWindowBuffer(L.call('find-file', [file]));
  Ed.yesOrNo = async () => true;
  left(); await recovery.offer();
  assert.equal(journal(), null, 'the file holds the draft'); assert.equal(Ed.getBuffer('*Recovered a.txt*'), null);
  Ed.yesOrNo = async () => { writeFileSync(file, 'newer text'); return true; };
  left(); await recovery.offer();
  assert.equal(Ed.getBuffer('*Recovered a.txt*')?.text, 'draft');
  assert.equal(journal().text, 'draft'); assert.equal(files.read(file), 'newer text');
});

for (const mode of ['direct', 'gen'] as const) test(`recovered edits are saved in the encoding and with the line ends of their file (${mode})`, async t => {
  const { root, journal } = fixture(t), file = path.join(root, 'old.txt'), latin = (s: string) => Buffer.from(s, 'latin1');
  writeFileSync(file, latin('caf\xe9\r\n'));
  const crashed = await localEditor(mode, root);
  crashed.Ed.insertText(crashed.L.call('find-file', [file]), 'my '); crashed.recovery.flush();
  assert.equal(journal().text, 'my café\n');
  const { Ed, L, recovery } = await localEditor(mode, root);
  t.after(() => { recovery.close(); crashed.recovery.close(); });
  Ed.yesOrNo = async () => true;
  writeFileSync(file, 'theirs'); await recovery.offer();
  const b = Ed.getBuffer('*Recovered old.txt*'), copy = path.join(root, 'copy.txt');
  Ed.setWindowBuffer(b); await L.call('write-file', [copy]);
  assert.deepEqual(readFileSync(copy), latin('my caf\xe9\r\n')); assert.equal(readFileSync(file, 'utf8'), 'theirs');
  // A new encoding is part of the unsaved work.
  L.call('set-buffer-file-coding-system', [L.intern('utf-8')]); Ed.insertText(b, 'again '); recovery.flush();
  assert.deepEqual(journal().format, { encoding: 'utf-8', bom: false, eol: 'crlf', binary: false });
});

test('a recovered choice of encoding is not lost when the text is what the file holds', async t => {
  const { root, journal } = fixture(t), file = path.join(root, 'choice.txt'); writeFileSync(file, 'same\n');
  const crashed = await localEditor('direct', root), b = crashed.L.call('find-file', [file]);
  crashed.L.call('set-buffer-file-coding-system', [crashed.L.intern('utf-16le')]);
  crashed.Ed.insertText(b, 'x'); crashed.Ed.deleteText(b, 0, 1); crashed.recovery.flush();
  assert.equal(journal().format.encoding, 'utf-16le');
  const { Ed, recovery } = await localEditor('direct', root);
  t.after(() => { recovery.close(); crashed.recovery.close(); });
  Ed.yesOrNo = async () => true; await recovery.offer();
  const again = Ed.findLocalFile(file);
  assert.equal(again.fileFormat.encoding, 'utf-16le'); assert.equal(again.modified, true);
});

test('unsaved edits are offered when a buffer opened unseen is shown, for a deleted file through a link, and stay in its window', async t => {
  const { root } = fixture(t), at = (n: string) => path.join(root, n);
  mkdirSync(at('recovery')); mkdirSync(at('dir'));
  const { Ed, L, recovery, files } = await localEditor('direct', root), frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => { recovery.close(); frame.destroy(); });
  symlinkSync(at('dir'), at('link'));
  writeFileSync(at('unseen.txt'), 'saved\n'); writeFileSync(at('list.txt'), 'list\n');
  for (const file of [at('unseen.txt'), at('dir/gone.txt')]) {
    const id = randomUUID();
    writeFileSync(at(`recovery/${id}.lock`), '');
    writeFileSync(at(`recovery/${id}-${'0'.repeat(64)}.json`), JSON.stringify({ v: 1, file, stamp: files.stamp(file), text: 'unsaved' }) + '\n');
  }
  const asked: string[] = [];
  let answer = false;
  Ed.yesOrNo = async (q: string) => { asked.push(q); return answer; };
  await recovery.start([]);
  Ed.visit(at('link/gone.txt')); await Ed.whenIdle();
  assert.deepEqual(asked.splice(0), ['Recover unsaved edits for gone.txt?']);

  Ed.visit(at('unseen.txt'), false); Ed.visit(at('list.txt')); await Ed.whenIdle();
  assert.deepEqual(asked, []);
  answer = true;
  L.evalText(`(let ((w (selected-window))) (split-window-below) (other-window 1) (find-file "${at('unseen.txt')}") (select-window w))`);
  await Ed.whenIdle();
  assert.deepEqual(asked, ['Recover unsaved edits for unseen.txt?']);
  assert.deepEqual([...Ed.windowList()].map((w: { buffer: { text: string } }) => w.buffer.text), ['list\n', 'unsaved']);
});

test('unsaved edits are offered when a buffer opened unseen is first switched to', async t => {
  const { root } = fixture(t), at = (n: string) => path.join(root, n), id = randomUUID();
  const { Ed, L, recovery, files } = await localEditor('direct', root), frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => { recovery.close(); frame.destroy(); });
  mkdirSync(at('recovery')); writeFileSync(at('unseen.txt'), 'saved\n');
  writeFileSync(at(`recovery/${id}.lock`), '');
  writeFileSync(at(`recovery/${id}-${'0'.repeat(64)}.json`), JSON.stringify({ v: 1, file: at('unseen.txt'), stamp: files.stamp(at('unseen.txt')), text: 'unsaved' }) + '\n');
  const asked: string[] = [];
  Ed.yesOrNo = async (q: string) => { asked.push(q); return false; };
  await recovery.start([]);
  const b = Ed.visit(at('unseen.txt'), false); await Ed.whenIdle();
  assert.deepEqual(asked, []);
  for (let i = 0; i < 2; i++) {
    L.evalText(`(define-command (show-unseen) (interactive) (switch-to-buffer "${b.name}"))`);
    await Ed.runCommand(L.intern('show-unseen')); await Ed.whenIdle();
    assert.deepEqual(asked, ['Recover unsaved edits for unseen.txt?']);
  }
});
