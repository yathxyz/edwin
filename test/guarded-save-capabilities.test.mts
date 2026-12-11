import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import * as files from '../server/files.mts';
import { exclusiveRename } from '../server/exclusive-rename.mts';

function fixture(t: TestContext, exists = true) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'edwind-capabilities-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'target');
  if (exists) {
    fs.writeFileSync(file, 'original\n');
    if (process.platform !== 'win32') fs.chmodSync(file, 0o644); // exercise the private directory regardless of umask
  }
  const disk = exists ? files.readText(file).disk : { ...files.newFileState().disk, revision: files.missingSaveRevision(file) };
  return { dir, file, disk };
}
function fault(code: string) { return Object.assign(new Error(code), { code }); }

test('first save publishes complete bytes when hard links are unsupported', t => {
  const { dir, file, disk } = fixture(t, false);
  t.mock.method(fs, 'linkSync', () => { throw fault('EOPNOTSUPP'); });
  const saved = files.saveAtomic(file, 'first', disk.format, disk);
  assert.equal(fs.readFileSync(file, 'utf8'), 'first\n');
  assert.deepEqual(files.readText(file).disk.revision, saved.revision);
  assert.deepEqual(fs.readdirSync(dir), ['target']);
});

for (const fallback of [false, true]) test(`first save keeps a last-moment occupant (${fallback ? 'hard-link fallback' : 'exclusive rename'})`, t => {
  const { dir, file, disk } = fixture(t, false);
  assert.ok(exclusiveRename, 'build the shipped rename binding');
  const rename = exclusiveRename.rename;
  t.mock.method(exclusiveRename, 'rename', (from: string, to: string) => {
    fs.writeFileSync(file, 'arrived\n', { flag: 'wx' });
    return fallback ? 'ENOTSUP' : rename(from, to);
  });
  assert.throws(() => files.saveAtomic(file, 'first', disk.format, disk), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'arrived\n');
  assert.deepEqual(fs.readdirSync(dir), ['target']);
});

test('unsupported exclusive rename falls back to publishing the staged inode by link', t => {
  const { dir, file, disk } = fixture(t, false);
  assert.ok(exclusiveRename, 'build the shipped rename binding');
  t.mock.method(exclusiveRename, 'rename', () => 'ENOSYS');
  const link = fs.linkSync;
  let staged: fs.BigIntStats | undefined;
  t.mock.method(fs, 'linkSync', (from: string, to: string) => {
    staged = fs.lstatSync(from, { bigint: true });
    link(from, to);
  });
  const saved = files.saveAtomic(file, 'first', disk.format, disk);
  const published = fs.lstatSync(file, { bigint: true });
  assert.ok(staged?.ino);
  assert.deepEqual([published.dev, published.ino, published.nlink], [staged.dev, staged.ino, 1n]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'first\n');
  assert.deepEqual(files.readText(file).disk.revision, saved.revision);
  assert.deepEqual(fs.readdirSync(dir), ['target']);
});

for (const which of ['destination', 'stage']) test(`${which} directory rejecting fsync refuses before publication`, { skip: process.platform === 'win32' }, t => {
  const { dir, file, disk } = fixture(t), sync = fs.fsyncSync, parent = fs.statSync(dir), original = fs.statSync(file);
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    const st = fs.fstatSync(fd);
    if (st.isDirectory() && ((parent.ino === st.ino && parent.dev === st.dev) === (which === 'destination'))) throw fault('EINVAL');
    sync(fd);
  });
  assert.throws(() => files.saveAtomic(file, 'edit', disk.format, disk), /sync|EINVAL/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
  assert.equal(fs.statSync(file).ino, original.ino);
  assert.deepEqual(fs.readdirSync(dir), ['target']);
});

for (const portalExists of [false, true]) test(`ordinary Linux save without a usable procfs portal (${portalExists ? 'unusable' : 'absent'}) creates and replaces, but cannot export or make a guarded save`, { skip: process.platform !== 'linux' }, async t => {
  const { dir, file, disk } = fixture(t, false), exists = fs.existsSync, open = fs.openSync, access = fs.accessSync;
  t.mock.method(fs, 'existsSync', (p: fs.PathLike) => String(p) === '/proc/self/fd' ? portalExists : exists(p));
  const refuseProc = (p: fs.PathLike) => { if (String(p).startsWith('/proc/self/fd')) throw fault(portalExists ? 'EACCES' : 'ENOENT'); };
  t.mock.method(fs, 'openSync', (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => { refuseProc(p); return open(p, flags, mode); });
  t.mock.method(fs, 'accessSync', (p: fs.PathLike, mode?: number) => { refuseProc(p); access(p, mode); });
  const portable: typeof files = await import(new URL(`../server/files.mts?without-proc=${portalExists}`, import.meta.url).href);
  portable.saveAtomic(file, 'first', disk.format, disk);
  fs.chmodSync(file, 0o640); // Broader final permissions require a private stage directory.
  const before = portable.readText(file).disk;
  for (const kind of ['guarded', 'export'] as const)
    assert.throws(() => portable.saveAtomic(file, 'denied', before.format, before, () => {}, kind), /authority/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'first\n');
  portable.saveAtomic(file, 'second', before.format, before);
  assert.equal(fs.readFileSync(file, 'utf8'), 'second\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(dir), ['target']);
});

test('an unsafe synthesized staging mode is rejected without leaking its empty directory', { skip: process.platform === 'win32' }, t => {
  const { dir, file, disk } = fixture(t), mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (p: string, mode: number) => { mkdir(p, mode); fs.chmodSync(p, mode | 0o010); });
  assert.throws(() => files.saveAtomic(file, 'edit', disk.format, disk), /stag/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
  assert.deepEqual(fs.readdirSync(dir), ['target']);
});

test('stage open failure cannot remove a different directory at the stage name', { skip: process.platform === 'win32' }, t => {
  const { dir, file, disk } = fixture(t), open = fs.openSync;
  let replacement = '';
  t.mock.method(fs, 'openSync', (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    const leaf = path.basename(String(p));
    if (!replacement && leaf.startsWith('.edwind-save-')) {
      replacement = path.join(dir, leaf);
      fs.renameSync(replacement, path.join(dir, 'moved-stage')); fs.mkdirSync(replacement, 0o700);
      throw fault('EACCES');
    }
    return open(p, flags, mode);
  });
  assert.throws(() => files.saveAtomic(file, 'edit', disk.format, disk), /staging directory moved/);
  assert.ok(fs.statSync(replacement).isDirectory());
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});
