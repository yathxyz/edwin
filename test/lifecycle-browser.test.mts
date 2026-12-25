import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserStoreFixture } from './browser-file-fixture.mts';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

const options = { timeout: 15000, skip: !process.env.EDWIN_WEB_ROOT };
const setup = `const files = EdHost.asyncFiles, ctx = { interactive: false, check() {}, checkBinding() {}, onCancel() {} };
  const path = '/browser/work/file', before = Uint8Array.of(17), overwrite = Uint8Array.of(42);
  const inspect = read => files.inspectLifecycle(path, read, ctx);
  const refused = promise => promise.then(() => null, e => e.message);`;

for (const store of ['IndexedDB', 'OPFS']) test(`checked ${store} receipts reject changed bytes, a replaced parent and a rebound host`, options, async t => {
  const evaluate = await browserStoreFixture(t);
  const result = await evaluate(`(async () => {
    ${setup}
    ${store === 'IndexedDB' ? "Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined });" : ''}
    await files.mkdir('/browser/work'); await files.write(path, before);
    const save = await inspect(false), revert = await inspect(true);
    await files.write(path, overwrite);
    const changed = await refused(save.write(before, ctx.check)), staleRead = await refused(revert.verify());
    const empty = await files.inspectLifecycle('/browser/work/new', false, ctx);
    const sameBytes = await inspect(true);
    await files.rename(path, path + '.old'); await files.copy(path + '.old', path);
    const incarnation = await refused(sameBytes.verify());
    await files.rename('/browser/work', '/browser/previous'); await files.mkdir('/browser/work');
    const staleParent = await refused(empty.write(before, ctx.check));
    const grant = await inspect(false);
    const host = EdHost; window.EdHost = { asyncFiles: files };
    const staleHost = await refused(grant.write(before, ctx.check)); window.EdHost = host;
    return { changed, staleRead, incarnation, staleParent, staleHost, original:(await files.read('/browser/previous/file')).bytes[0],
      file:await files.read(path), unexpected:await files.read('/browser/work/new'), reviewed:revert.bytes[0] };
  })()`);
  for (const reason of [result.changed, result.staleRead, result.incarnation, result.staleParent, result.staleHost]) assert.match(reason, /changed/i);
  assert.deepEqual([result.original, result.file, result.unexpected, result.reviewed], [42, null, null, 17]);
});

for (const mode of ['direct', 'gen'] as const) test(`a saved-store filename is not a browser file grant (${mode})`, async () => {
  const { Ed, EdHost, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  Object.assign(EdHost, { private: true, allowPrivateBrowserWrites: true });
  let probes = 0;
  Ed.host.asyncFiles = { resolve: (p: string) => p, inspectLifecycle() { probes++; throw new Error('probed device by name'); } };
  const b = Ed.getBufferCreate('legacy local draft'); b.file = '/device/fixture/name'; b.text = 'private text';
  Ed.setWindowBuffer(b); b.modified = true;
  for (const op of ['save', 'revert', 'close']) {
    await assert.rejects(async () => Ed.callWithEditorIO(L.intern('buffer-lifecycle-prepare'), [b, L.intern(op), false]), /verify|authority|visit|binding|receipt/i);
    assert.equal(probes, 0); assert.equal(b.text, 'private text'); assert.equal(b.modified, true);
  }
});

for (const mode of ['direct', 'gen'] as const) test(`a browser file that changes twice cannot be closed with either old answer (${mode})`, async () => {
  const { Ed, EdHost, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } });
  const path = '/browser/close.txt';
  let revision: string | null = 'opened';
  EdHost.asyncFiles = {
    resolve: (p: string) => p,
    label: (p: string) => p.slice('/browser/'.length),
    async read() { return { bytes: new TextEncoder().encode('saved'), revision }; },
    async inspectLifecycle() { return { revision, binding: 'parent' }; },
  };
  const asked = [Promise.withResolvers<string>(), Promise.withResolvers<string>()], yesOrNo = Ed.yesOrNo;
  let prompts = 0;
  Ed.yesOrNo = (question: string, ...args: unknown[]) => {
    const answer = yesOrNo(question, ...args);
    asked[prompts++]?.resolve(question);
    return answer;
  };
  try {
    const b = await Ed.visit(path); Ed.setWindowBuffer(b); Ed.insertText(b, 'mine');
    // From the command loop, which owns the keys: a question asked from outside it is refused.
    const done = new Promise<Awaited<ReturnType<typeof Ed.runCommand>>>((resolve, reject) => Ed.deferCommand(async () => { try { resolve(await Ed.runCommand(L.intern('kill-current-buffer'))); } catch (e) { reject(e); } }));
    assert.match(await Promise.race([asked[0].promise, done]), /discard its unsaved changes/);
    revision = null;
    Ed.feedKey('y', true);
    assert.match(await Promise.race([asked[1].promise, done]), /close\.txt.*missing/);
    revision = 'new incarnation';
    Ed.feedKey('y', true); await done;
    assert.equal(prompts, 2);
    assert.match(Ed.E.echo ?? '', /changed again/);
    assert.ok(Ed.bufferLive(b));
    assert.equal(b.text, 'minesaved');
  } finally { frame.destroy(); }
});

for (const mode of ['direct', 'gen'] as const) test(`a revert of a browser or a stored file is one undo step (${mode})`, async () => {
  const { Ed, EdHost, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } });
  const lifecycle = async (b: Edwin) => {
    const p = await L.call('buffer-lifecycle-prepare', [b, L.intern('revert'), false]);
    await L.call('buffer-lifecycle-commit!', [p, L.intern('apply')]);
  };
  const steps = (b: Edwin) => {
    assert.equal(b.text, 'theirs\n'); assert.equal(b.modified, false);
    Ed.undoStep(b); assert.equal(b.text, 'mine saved\n'); assert.equal(b.modified, true);
    Ed.redoStep(b); assert.equal(b.text, 'theirs\n'); assert.equal(b.modified, false);
  };
  try {
    Ed.Store.set('stored.txt', 'saved\n');
    const stored = L.call('find-file', ['stored.txt']); Ed.setWindowBuffer(stored); Ed.insertText(stored, 'mine ');
    Ed.markSaved(stored); Ed.Store.set('stored.txt', 'theirs\n');
    await lifecycle(stored); steps(stored);
    let bytes = 'saved\n', revision = 'one';
    EdHost.asyncFiles = {
      resolve: (p: string) => p, label: (p: string) => p.slice('/browser/'.length),
      async read() { return { bytes: new TextEncoder().encode(bytes), revision }; },
      async inspectLifecycle() { return { bytes: new TextEncoder().encode(bytes), revision, binding: 'parent', async verify() {} }; },
    };
    const b = await Ed.visit('/browser/revert.txt'); Ed.setWindowBuffer(b); Ed.insertText(b, 'mine ');
    Ed.markSaved(b); bytes = 'theirs\n'; revision = 'two';
    await lifecycle(b); steps(b);
    assert.equal(b.browserRevision, 'two');
  } finally { frame.destroy(); }
});

test('a listed OPFS snapshot does not inherit a later incarnation at the same locator', options, async t => {
  const evaluate = await browserStoreFixture(t);
  const [before, sibling, current, reopened] = await evaluate(`(async () => {
    ${setup}
    await files.mkdir('/browser/work');
    const saved = await files.write(path, before);
    const { entries, parentHandle } = await files.list('/browser/work', undefined, true);
    const guard = { ...entries[0], parentHandle };
    await files.write(path + '.neighbor', overwrite);
    const sibling = (await files.read(path, undefined, guard)).revision;
    await files.rename(path, path + '.away'); await files.rename(path + '.away', path);
    const current = (await inspect(false)).revision;
    // A platform may invalidate a File on move. If still readable, these are
    // the original immutable bytes and their original authority, not the new one.
    const reopened = await files.read(path, undefined, guard).then(r => r.revision, () => null);
    return [saved, sibling, current, reopened];
  })()`);
  assert.equal(sibling, before); assert.notEqual(current, before);
  assert.ok(reopened === null || reopened === before);
});

test('IndexedDB aborts both revision and bytes when the owner retires during staging', options, async t => {
  const evaluate = await browserStoreFixture(t);
  const result = await evaluate(`(async () => {
    ${setup}
    Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined });
    await files.mkdir('/browser/work'); const revision = await files.write(path, before), receipt = await inspect(false);
    let live = true;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const req = put.apply(this,args);
      if (this.name === 'bytes') req.addEventListener('success', () => { live = false; });
      return req;
    };
    try {
      const error = await refused(receipt.write(overwrite, () => { if (!live) throw Error('retired'); }));
      const snapshot = await files.read(path);
      return [error, snapshot.bytes[0], snapshot.revision === revision];
    } finally { IDBObjectStore.prototype.put = put; }
  })()`);
  assert.deepEqual(result, ['retired', 17, true]);
});

test('OPFS reports an unacknowledged close without repeating or undoing the write', options, async t => {
  const evaluate = await browserStoreFixture(t);
  const [error, calls, saved] = await evaluate(`(async () => {
    ${setup}
    await files.mkdir('/browser/work'); const receipt = await inspect(false);
    let calls = 0;
    const proto = FileSystemWritableFileStream.prototype, close = proto.close;
    proto.close = async function () { calls++; await close.call(this); throw Error('lost acknowledgement'); };
    try {
      const error = await refused(receipt.write(overwrite, ctx.check));
      return [error, calls, (await files.read(path)).bytes[0]];
    } finally { proto.close = close; }
  })()`);
  assert.match(error, /unknown after dispatch/i); assert.equal(calls, 1); assert.equal(saved, 42);
});

test('private frames, unbound names and device receipts never obtain a picker write grant', options, async t => {
  const evaluate = await browserStoreFixture(t);
  const result = await evaluate(`(async () => {
    ${setup}
    const dir = await navigator.storage.getDirectory(), handle = await dir.getFileHandle('picked', {create:true});
    let requests = 0;
    handle.requestPermission = () => { requests++; return Promise.resolve('granted'); };
    window.showOpenFilePicker = async () => [handle];
    const picked = await files.pick('file');
    EdHost.private = true;
    const forbidden = await refused(files.inspectLifecycle(picked, false, ctx)); EdHost.private = false;
    Object.assign(EdHost, { kind: 'browser', private: true, allowPrivateBrowserWrites: true });
    await files.mkdir('/browser/work');
    const privateSave = { ...ctx, checkPrivateBrowserSave() {} };
    const close = await refused(files.inspectLifecycle(path, false, ctx));
    const privateRevert = await refused(files.inspectLifecycle(path, true, privateSave));
    const privateDevice = await refused(files.inspectLifecycle(picked, false, privateSave));
    const receipt = await files.inspectLifecycle(path, false, privateSave);
    EdHost.allowPrivateBrowserWrites = false;
    const revoked = await refused(receipt.write(overwrite, ctx.check));
    const untouched = await files.read(path);
    EdHost.private = false;
    const guessed = await refused(files.inspectLifecycle('picked', false, ctx));
    const save = await refused(files.inspectLifecycle(picked, false, ctx));
    const revert = await refused(files.inspectLifecycle(picked, true, ctx));
    return { forbidden, guessed, save, revert, requests, deviceBytes: (await handle.getFile()).size,
      close, privateRevert, privateDevice, revoked, untouched };
  })()`);
  for (const reason of [result.forbidden, result.close, result.privateRevert, result.privateDevice, result.revoked])
    assert.match(reason, /host|permission/i);
  assert.match(result.guessed, /resolved/i);
  assert.match(result.save, /device picker cannot verify.*save/i);
  assert.match(result.revert, /device picker cannot verify.*revert/i);
  assert.deepEqual([result.requests, result.deviceBytes, result.untouched], [0, 0, null]);
});
