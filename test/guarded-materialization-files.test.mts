import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkedSaves, missingSaveRevision, readText as readBaseline, readMaterialization as inspect, sameVisitedEntry, saveMaterialization as publish, visitCouldAlias } from '../server/files.mts';

const checked = { skip: !checkedSaves };
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edwind-materialize-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'output');
}
// Simulate the permission bits for this inode: sandboxes may forbid setting set-ID bits,
// and no stage in the test needs to be privileged.
function unsafeMode(t: TestContext, file: string, mode: number) {
  fs.writeFileSync(file, 'original', { mode: 0o600 });
  if (!(mode & 0o6000)) { fs.chmodSync(file, mode); return; }
  const ino = fs.statSync(file, { bigint: true }).ino;
  const observe = (st: fs.BigIntStats) => {
    if (st?.ino === ino) st.mode |= BigInt(mode);
    return st;
  };
  const lstat = fs.lstatSync, fstat = fs.fstatSync;
  t.mock.method(fs, 'lstatSync', (p: string, options: { bigint: true }) => observe(lstat(p, options)));
  t.mock.method(fs, 'fstatSync', (fd: number, options: { bigint: true }) => observe(fstat(fd, options)));
  const chmod = fs.fchmodSync;
  t.mock.method(fs, 'fchmodSync', (fd: number, m: number) => chmod(fd, m & ~0o6000));
}
for (const mode of [0o4600, 0o2600, 0o602]) {
  test(`tangle review refuses mode ${mode.toString(8)}`, checked, t => {
    const file = fixture(t);
    unsafeMode(t, file, mode);
    assert.throws(() => inspect(file), /mode|unsafe/i);
  });
  test(`checked tangle write independently refuses mode ${mode.toString(8)}`, checked, t => {
    const file = fixture(t);
    unsafeMode(t, file, mode);
    const { disk } = readBaseline(file);
    assert.throws(() => publish(file, 'new', disk.format, disk, () => {}), /mode|unsafe/i);
    assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  });
}

test('checked tangle create requests 0644 narrowed by the umask, without replacing an occupied leaf', checked, t => {
  const file = fixture(t), { disk, mode } = inspect(file);
  assert.equal(mode, null);
  const prev = process.umask(0o027);
  try { publish(file, 'new\n', disk.format, disk, () => {}); } finally { process.umask(prev); }
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert.throws(() => publish(file, 'second\n', disk.format, disk, () => {}));
  assert.equal(fs.readFileSync(file, 'utf8'), 'new\n');
});

test('group-writable executable stays private through the authority check and keeps its reviewed mode', checked, t => {
  const file = fixture(t), dir = path.dirname(file);
  fs.writeFileSync(file, 'original\n'); fs.chmodSync(file, 0o775);
  const { disk, mode } = inspect(file);
  assert.equal(mode, 0o775);
  publish(file, 'new\n', disk.format, disk, () => {
    const stage = fs.readdirSync(dir).find(n => n !== 'output')!;
    assert.equal(fs.statSync(path.join(dir, stage)).mode & 0o077, 0, 'private until verification completes');
  });
  assert.equal(fs.statSync(file).mode & 0o7777, 0o775);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new\n');
});

test('the entry stamp is compared after the final permission change', checked, t => {
  const file = fixture(t);
  fs.writeFileSync(file, 'original\n'); fs.chmodSync(file, 0o755);
  const { disk } = inspect(file);
  let validated = false, permitted = false;
  const chmod = fs.fchmodSync, stat = fs.lstatSync;
  t.mock.method(fs, 'fchmodSync', (fd: number, mode: number) => {
    chmod(fd, mode); permitted = validated;
  });
  // Synthetic stale metadata, not a second filesystem writer.
  t.mock.method(fs, 'lstatSync', (p: string, opts: {bigint: true}) => {
    const s = stat(p, opts);
    if (permitted && path.basename(p) === 'output') s.mtimeNs++;
    return s;
  });
  assert.throws(() => publish(file, 'new\n', disk.format, disk, () => { validated = true; }), /changed on disk/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

for (const operation of ['review', 'publish'] as const) {
  test(`tangle ${operation} refuses an existing leaf reached with different case`, checked, t => {
    const file = fixture(t), alias = path.join(path.dirname(file), 'OUTPUT');
    fs.writeFileSync(file, 'original');
    const { disk } = readBaseline(file);
    // Model a case-folding lookup. The real directory listing retains its stored spelling.
    const lookup = (p: string) => path.basename(p) === 'OUTPUT' ? path.join(path.dirname(p), 'output') : p;
    const open = fs.openSync, stat = fs.lstatSync;
    t.mock.method(fs, 'openSync', (p: string, flags: number | string, mode?: number) => open(lookup(p), flags, mode));
    t.mock.method(fs, 'lstatSync', (p: string, options: { bigint: true }) => stat(lookup(p), options));
    assert.throws(() => operation === 'review' ? inspect(alias) : publish(alias, 'new', disk.format, disk, () => {}), /spelling|case/i);
    assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  });
}

test('a visited dangling alias is distinguishable from a missing leaf in a non-writable directory', checked, t => {
  const file = fixture(t), alias = file + '-alias', dir = path.dirname(file);
  fs.symlinkSync(path.basename(file), alias);
  fs.chmodSync(dir, 0o555);
  try {
    assert.equal(visitCouldAlias(alias), true);
    assert.equal(visitCouldAlias(file), false);
  } finally { fs.chmodSync(dir, 0o700); }
});

test('visitor aliases compare existing inodes or missing names under the same parent identity', checked, t => {
  const file = fixture(t), alias = fixture(t), missing = missingSaveRevision(file)!;
  assert.equal(sameVisitedEntry(missing, missingSaveRevision(alias)!, 'Output', 'OUTPUT'), false);
  fs.writeFileSync(file, 'original');
  const first = readBaseline(file).disk.revision!;
  fs.linkSync(file, alias);
  const second = readBaseline(alias).disk.revision!;
  assert.equal(sameVisitedEntry(first, second, 'output', 'another-name'), true);
  assert.equal(sameVisitedEntry(missing, first, 'Output', 'OUTPUT'), true);
  assert.equal(sameVisitedEntry(missing, first, 'one', 'another'), false);
});
