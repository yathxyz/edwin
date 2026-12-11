import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import { exclusiveRename } from '../server/exclusive-rename.mts';

// Exercise the real named-path implementation on Linux too. Make just the
// descriptor portal unavailable at discovery; all file I/O and metadata are real.
const access = fs.accessSync;
const portal = mock.method(fs, 'accessSync', (p: fs.PathLike, mode?: number) => {
  if (String(p).startsWith('/proc/self/fd/')) throw Object.assign(new Error('no procfs'), { code: 'ENOENT' });
  access(p, mode);
});
const files: typeof import('../server/files.mts') = await import(new URL('../server/files.mts?portable', import.meta.url).href)
  .finally(() => portal.mock.restore());
function fixture(t: TestContext, exists = true) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'edwind-portable-'))), file = path.join(dir, 'note');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (exists) fs.writeFileSync(file, 'original\n');
  const disk = exists ? files.readText(file).disk : { ...files.newFileState().disk, revision: files.missingSaveRevision(file) };
  return { dir, file, disk, save: () => files.saveAtomic(file, 'edited', disk.format, disk) };
}

for (const change of ['same-size write', 'identical replacement', 'link added', 'missing baseline', 'different digest', 'occupied new name'] as const)
  test(`portable ordinary save refuses ${change}`, t => {
    const { file, disk, save } = fixture(t, change !== 'occupied new name');
    switch (change) {
      case 'same-size write': fs.writeFileSync(file, 'external\n'); break;
      case 'identical replacement': fs.writeFileSync(file + '.new', 'original\n'); fs.renameSync(file + '.new', file); break;
      case 'link added': fs.linkSync(file, file + '.link'); break;
      case 'missing baseline': delete disk.revision; break;
      case 'different digest': disk.revision = { ...disk.revision!, content: files.sha256('older bytes') }; break;
      case 'occupied new name': fs.writeFileSync(file, 'arrived\n'); break;
    }
    const before = fs.lstatSync(file, { bigint: true }), bytes = fs.readFileSync(file);
    assert.throws(save, /disk|baseline|verif|changed/);
    assert.deepEqual(fs.readFileSync(file), bytes); assert.equal(fs.lstatSync(file, { bigint: true }).ino, before.ino);
  });

test('portable Unix save keeps final mode private until commit', { skip: process.platform === 'win32' }, t => {
  const { dir, file } = fixture(t); fs.chmodSync(file, 0o775);
  const disk = files.readText(file).disk, sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isFile()) for (const leaf of fs.readdirSync(dir)) {
      if (leaf !== 'note') assert.equal(fs.statSync(path.join(dir, leaf)).mode & 0o077, 0, 'stage is publicly accessible');
    }
    sync(fd);
  });
  files.saveAtomic(file, 'edited', disk.format, disk);
  assert.equal(fs.statSync(file).mode & 0o777, 0o775);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
});

for (const exists of [false, true]) test(`portable ${exists ? 'replacement' : 'creation'} returns a verified revision usable by the next save`, t => {
  const { file, disk, save } = fixture(t, exists), first = save();
  assert.ok(first.revision?.entry && first.revision.content);
  assert.deepEqual(first.revision, files.readText(file).disk.revision);
  files.saveAtomic(file, 'again', disk.format, { ...disk, revision: first.revision, trailing: first.trailing });
  assert.equal(fs.readFileSync(file, 'utf8'), 'again\n');
});

test('portable Unix save detects parent substitution during staging and leaves the new directory alone', { skip: process.platform === 'win32' }, t => {
  const { dir, file } = fixture(t, false), parent = path.join(dir, 'parent'), moved = path.join(dir, 'moved');
  fs.mkdirSync(parent); const target = path.join(parent, path.basename(file)); fs.writeFileSync(target, 'seed\n');
  const disk = files.readText(target).disk, sync = fs.fsyncSync;
  let substituted = false;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    sync(fd);
    if (!substituted && fs.fstatSync(fd).isFile()) {
      fs.renameSync(parent, moved); fs.mkdirSync(parent); fs.writeFileSync(target, 'other\n'); substituted = true;
    }
  });
  assert.throws(() => files.saveAtomic(target, 'edited', disk.format, disk), /directory changed/);
  assert.equal(fs.readFileSync(path.join(moved, 'note'), 'utf8'), 'seed\n'); assert.equal(fs.readFileSync(target, 'utf8'), 'other\n');
});

test('portable writer does not return the identity of a different path after the commit', t => {
  const { file, save } = fixture(t), rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to === file) { rename(to, to + '.saved'); fs.writeFileSync(to, 'other\n'); }
  });
  assert.throws(save, /written.*reconcil/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'other\n'); assert.equal(fs.readFileSync(file + '.saved', 'utf8'), 'edited\n');
});

test('portable save rejects corrupted staged bytes before changing the target', t => {
  const { file, save } = fixture(t), sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => { if (fs.fstatSync(fd).isFile()) fs.writeSync(fd, 'staled\n', 0); sync(fd); });
  assert.throws(save, /stag/i); assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

test('readable portable files do not acquire checked export authority', t => {
  const { file, disk } = fixture(t);
  assert.throws(() => files.saveAtomic(file, 'export', disk.format, disk, () => {}, 'export'), /cannot verify save authority/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

test('portable save does not acknowledge other bytes written to the committed inode', t => {
  const { file, save } = fixture(t), sync = fs.fsyncSync, rename = fs.renameSync;
  const seconds = 1_700_000_000;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isFile()) fs.futimesSync(fd, seconds, seconds);
    sync(fd);
  });
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    fs.writeFileSync(to, 'other!\n'); fs.utimesSync(to, seconds, seconds);
  });
  assert.throws(save, files.SaveCommittedError);
  assert.equal(fs.readFileSync(file, 'utf8'), 'other!\n');
});

test('portable creation does not unlink a replacement at its former stage name', t => {
  const { file, save } = fixture(t, false), link = fs.linkSync;
  if (exclusiveRename) t.mock.method(exclusiveRename, 'rename', () => 'ENOSYS');
  let replacement = '';
  t.mock.method(fs, 'linkSync', (from: string, to: string) => {
    link(from, to); fs.unlinkSync(from); fs.writeFileSync(from, 'unrelated\n'); replacement = from;
  });
  assert.throws(save, files.SaveCommittedError);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
  assert.equal(fs.readFileSync(replacement, 'utf8'), 'unrelated\n');
});

test('portable stage is retired when the same parent changes permissions immediately after mkdir', { skip: process.platform === 'win32' }, t => {
  const { dir, file } = fixture(t);
  fs.chmodSync(file, 0o644);
  const disk = files.readText(file).disk, mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (p: string, mode: number) => { mkdir(p, mode); fs.chmodSync(dir, 0o750); });
  assert.throws(() => files.saveAtomic(file, 'edited', disk.format, disk), /save directory changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
  assert.deepEqual(fs.readdirSync(dir), ['note']);
});

test('portable Unix creates a new file under an owner-restricting umask', { skip: process.platform === 'win32' }, t => {
  const { file, save } = fixture(t, false);
  const old = process.umask(0o400);
  try { save(); } finally { process.umask(old); }
  assert.equal(fs.statSync(file).mode & 0o777, 0o200);
  fs.chmodSync(file, 0o600); assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
});
