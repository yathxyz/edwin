import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { Buffers, RETRY_MS, type SBuf } from '../server/buffers.mts';
import type { Client, EditorFrame } from '../server/session.mts';
import { checkSaveRevision, missingSaveRevision, newFileState, readText, saveAtomic } from '../server/files.mts';
import { exclusiveRename } from '../server/exclusive-rename.mts';
import { Authority } from '../server/paths.mts';
import { Scheduler, type Thread } from '../server/threads.mts';
import { makeDir } from './edit-client.mts';
import { startEdwin } from './headless.mts';

const checked = { skip: process.platform !== 'linux' || !fs.existsSync('/proc/self/fd') };
const { Ed } = await startEdwin({ workers: false, mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
function fixture(t: TestContext, exists = true, initial = 'original\n') {
  const dir = makeDir(), file = path.join(dir.dirs.notes, 'note');
  if (exists) { fs.writeFileSync(file, initial); fs.chmodSync(file, 0o640); }
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const registry = () => new Buffers({ Ed, auth: new Authority(dir.cfg), stateDir: dir.dirs.state, log });
  let B = registry();
  const sb = B.resolve(file, true) as SBuf;
  // Control the order of observation, not the clock.
  B.watcher.close();
  t.after(async () => { await B.shutdown(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  return { B, sb, file, edit: (text = 'edited\n') => B.replaceText(sb, text, { kind: 'server' }),
    async restart(change?: () => void) {
      await B.shutdown(); change?.(); B = registry(); await B.reload(); B.watcher.close();
      return B.get(sb.id);
    } };
}

/* What a frame does after a refused save: ask for a review of the file as it is, and approve the overwrite. */
async function overwrite(sb: SBuf) {
  const B = sb.owner, client = { buffers: new Set([sb]), server: {}, send() {} } as unknown as Client;
  const frame = { client } as EditorFrame, grant = { client, generation: 'test' };
  sb.clients.add(client); sb.grants.set(client, grant);
  const { permit } = await B.prepareSaveReview(sb, frame, grant, sb.ver);
  return B.save(sb, undefined, { grant, review: B.consumeSaveReview(sb, frame, permit) });
}

for (const place of ['file', 'directory'] as const) {
  const change = (file: string) => fs.chmodSync(place === 'file' ? file : path.dirname(file), 0o750);
  test(`a chmod of the ${place} under a saved buffer does not stop its next save`, checked, async t => {
    const { B, sb, file, edit } = fixture(t);
    change(file); B.watcher.check(sb); await sb.drainFileOps();
    await edit(); await B.save(sb);
    assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
    assert.equal(fs.statSync(file).mode & 0o777, place === 'file' ? 0o750 : 0o640);
  });
  test(`a chmod of the ${place} under unsaved text leaves a save that can be approved`, checked, async t => {
    const { B, sb, file, edit } = fixture(t); await edit();
    change(file);
    await assert.rejects(B.save(sb), /changed.*invoke Save/); await sb.drainFileOps();
    assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
    await overwrite(sb);
    assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n'); assert.equal(sb.modified, false);
  });
}

/* The waits before another try, run by hand. */
function retries(t: TestContext) {
  const due: (() => void)[] = [], real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number) => {
    const h = real(fn, ms); if (ms === RETRY_MS) due.push(() => { clearTimeout(h); fn(); });
    return h;
  }) as typeof setTimeout);
  return due;
}
const fault = (t: TestContext, name: string) => { process.env.EDWIND_FAULT = name; t.after(() => { delete process.env.EDWIND_FAULT; }); };
const until = async (what: string, ok: () => unknown) => { for (const end = Date.now() + 10_000; !ok(); await turn()) assert.ok(Date.now() < end, what); };

test('a buffer without a file takes edits again once the disk has space', checked, async t => {
  const { B, restart } = fixture(t), due = retries(t), sb = B.resolve('name:plain', true) as SBuf;
  const type = (text: string) => B.replaceText(sb, text, { kind: 'server' });
  await type('kept');
  fault(t, 'enospc-journal'); await assert.rejects(type('kept, refused'), /ENOSPC/);
  assert.match(String(sb.readOnly), /journal write failed/); assert.equal(sb.text, 'kept'); assert.equal(due.length, 1);
  const full = t.mock.method(fs.promises, 'writeFile', async () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
  due.shift()!(); await until('another try is due', () => due.length);
  assert.match(String(sb.readOnly), /journal write failed/, 'the disk is still full');
  full.mock.restore(); delete process.env.EDWIND_FAULT;
  due.shift()!(); await until('it is writable', () => !sb.readOnly);
  assert.equal(sb.text, 'kept'); assert.equal(due.length, 0);
  await type('kept, then more');
  assert.equal((await restart()).owner.get('name:plain').text, 'kept, then more');
});

test('a buffer without a file whose journal write may have landed is not written again', checked, async t => {
  const { B } = fixture(t), due = retries(t), sb = B.resolve('name:plain', true) as SBuf;
  t.mock.method(fs, 'ftruncateSync', () => { throw Object.assign(new Error('input/output error'), { code: 'EIO' }); });
  fault(t, 'enospc-journal-partial');
  await assert.rejects(B.replaceText(sb, 'unknown', { kind: 'server' }), /Recovery required/);
  assert.equal(due.length, 0); assert.match(String(sb.readOnly), /Recovery required/);
});

test('a failed autosave is tried again without another edit', checked, async t => {
  const { sb, file, edit } = fixture(t), due = retries(t);
  fault(t, 'enospc-save'); await edit();
  await until('the autosave failed', () => due.length); assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
  due.shift()!(); await until('it failed again', () => due.length); assert.equal(sb.modified, true);
  delete process.env.EDWIND_FAULT;
  due.shift()!(); await until('it is saved', () => !sb.modified);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n'); assert.equal(due.length, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['note']);
});

test('an autosave whose file was written but not recorded is not tried again', checked, async t => {
  const { sb, file, edit } = fixture(t), due = retries(t), open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    if (args[1] === 'wx') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    return open(...args);
  });
  await edit(); await until('the file was written', () => sb.saveCheckpoint); await sb.drainFileOps(); await turn();
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n'); assert.equal(sb.modified, true); assert.equal(due.length, 0);
});

test('a new file whose directory was replaced can be created after a review', checked, async t => {
  const { B, sb, file, edit } = fixture(t, false); await edit();
  const dir = path.dirname(file); fs.renameSync(dir, dir + '.old');
  await assert.rejects(B.save(sb)); await sb.drainFileOps();
  fs.mkdirSync(dir);
  await assert.rejects(B.save(sb)); await sb.drainFileOps();
  await overwrite(sb);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
});

test('a buffer whose path a symlink leads elsewhere is read-only while it does', checked, async t => {
  const { B, sb, file, edit } = fixture(t), real = file + '.real';
  fs.renameSync(file, real); fs.symlinkSync(real, file);
  B.watcher.check(sb); await sb.drainFileOps();
  assert.match(String(sb.readOnly), /visit the file again/); assert.equal(sb.ed.readOnly, true);
  // With the whole directory away, text may be typed, as before the link was there.
  const parent = path.dirname(file); fs.renameSync(parent, parent + '.away');
  B.watcher.check(sb); assert.equal(sb.readOnly, false);
  fs.renameSync(parent + '.away', parent);
  B.watcher.check(sb); assert.match(String(sb.readOnly), /visit the file again/);
  fs.unlinkSync(file); fs.renameSync(real, file);
  B.watcher.check(sb); await sb.drainFileOps();
  assert.equal(sb.readOnly, false);
  await edit(); await B.save(sb);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
});

test('a file deleted while edwind was down is reported, and a review recreates it', checked, async t => {
  const { sb: { owner }, sb, file, edit, restart } = fixture(t); await edit(); await owner.save(sb);
  const back = await restart(() => fs.unlinkSync(file));
  assert.equal(back.diskChanged, 'deleted'); assert.equal(back.text, 'edited\n');
  await back.owner.replaceText(back, 'again\n', { kind: 'server' });
  await overwrite(back);
  assert.equal(fs.readFileSync(file, 'utf8'), 'again\n');
});

test('unsaved text over a file changed while edwind was down can be saved after a review', checked, async t => {
  const { file, edit, restart } = fixture(t); await edit();
  const sb = await restart(() => fs.writeFileSync(file, 'outside\n'));
  await assert.rejects(sb.owner.save(sb), /conflict/);
  await overwrite(sb);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
});

test('ordinary save refuses unsequenced held text', async t => {
  const { B, sb, file } = fixture(t);
  const scheduler = Object.assign(Object.create(Scheduler.prototype), { server: { buffers: B }, log: B.log }) as Scheduler;
  const thread = { held: new Set(), by: { kind: 'server' } } as unknown as Thread;
  const hold = scheduler.hold(thread, sb);
  Ed.editText(sb.ed, 0, 0, 'tentative'); hold.ops.push([0, '', 'tentative']);
  try { await assert.rejects(B.save(sb), /held|unsequenced|pending/); }
  finally { scheduler.release(thread); await Promise.all(thread.flushes ?? []); }
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

for (const rollback of [false, true]) test(`ordinary save waits for the journal and ${rollback ? 'refuses a rolled-back version' : 'writes the durable version'}`, async t => {
  const { B, sb, file, edit } = fixture(t), gate = Promise.withResolvers<void>();
  const journal = sb.journal!, append = journal.append.bind(journal);
  journal.append = async line => {
    if (line.t === 'b') {
      await gate.promise;
      if (rollback) throw journal.failed = new Error('injected batch failure');
    }
    return append(line);
  };
  const changed = edit(), saving = B.save(sb);
  const saved: number[] = []; B.on('saved', b => saved.push(b.savedVer));
  await turn(); assert.deepEqual(saved, []); assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
  gate.resolve();
  if (rollback) {
    await Promise.all([assert.rejects(changed, /batch failure/), assert.rejects(saving, /rolled back|batch failure/)]);
    assert.deepEqual(saved, []); assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
  } else {
    await changed; await saving;
    assert.deepEqual(saved, [1]); assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
  }
});

for (const transition of ['content', 'identity', 'permission', 'link count', 'new occupant'] as const) test(`ordinary save refuses unobserved ${transition} change`, checked, async t => {
  const { B, sb, file, edit } = fixture(t, transition !== 'new occupant'); await edit();
  if (transition === 'identity') { fs.writeFileSync(file + '.new', 'original\n', { mode: 0o640 }); fs.renameSync(file + '.new', file); }
  if (transition === 'content' || transition === 'new occupant') fs.writeFileSync(file, 'external\n');
  if (transition === 'permission') fs.chmodSync(file, 0o660);
  if (transition === 'link count') fs.linkSync(file, file + '.link');
  const st = fs.statSync(file), contents = fs.readFileSync(file);
  await assert.rejects(B.save(sb), /disk|changed|occupied|ambiguous/);
  assert.equal(sb.modified, true); assert.equal(sb.savedVer, 0);
  assert.deepEqual(fs.readFileSync(file), contents); assert.equal(fs.statSync(file).ino, st.ino);
});

test('pinned ordinary save refuses a wrong expected digest with matching entry and parent metadata', checked, async t => {
  const { B, sb, file, edit } = fixture(t); await edit();
  const disk = sb.fileState!.disk, actual = readText(file).disk.revision!;
  assert.deepEqual(disk.revision, actual);
  disk.revision = { ...actual, content: '0'.repeat(64) };
  await assert.rejects(B.save(sb), /changed on disk/);
  assert.deepEqual(readText(file).disk.revision, actual);
  assert.equal(sb.modified, true);
});

for (const request of ['ordinary', 'automatic', 'export', 'coding'] as const) test(`missing baseline cannot fall back to unchecked ${request} save`, checked, async t => {
  const { B, sb, file, edit } = fixture(t); await edit();
  if (request === 'coding') await B.setFileCoding(sb, 'utf-16le');
  delete sb.fileState!.disk.revision;
  await assert.rejects(B.save(sb, request === 'export' ? { file, ver: sb.ver, format: sb.ed.fileFormat! } : undefined,
    request === 'automatic' ? { automatic: true } : {}), /baseline|verif/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n'); assert.equal(sb.modified, true);
});

test('a watcher conflict never authorizes an ordinary, automatic, or export save', checked, async t => {
  const { B, sb, file, edit } = fixture(t); await edit();
  fs.writeFileSync(file, 'outside\n'); B.watcher.check(sb); await sb.drainFileOps();
  assert.equal(sb.diskChanged, 'conflict');
  await assert.rejects(B.save(sb, undefined, { automatic: true }), /conflict/);
  await assert.rejects(B.save(sb, { file, ver: sb.ver, format: sb.ed.fileFormat! }), /disk|conflict/);
  await assert.rejects(B.save(sb), /conflict.*revert.*diff.*overwrite/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'outside\n'); assert.equal(sb.modified, true);
});

test('a reported deletion does not authorize replacing a later occupant', checked, async t => {
  const { B, sb, file } = fixture(t); fs.unlinkSync(file); B.watcher.check(sb);
  assert.equal(sb.diskChanged, 'deleted'); fs.writeFileSync(file, 'returned\n');
  await assert.rejects(B.save(sb), /disk|changed|occup/); assert.equal(fs.readFileSync(file, 'utf8'), 'returned\n');
});

for (const exists of [true, false]) test(`export preflight and final check reject folded sibling for ${exists ? 'existing' : 'absent'} exact leaf`, checked, t => {
  const { file } = fixture(t, exists), other = path.join(path.dirname(file), 'NOTE');
  const disk = exists ? readText(file).disk : { ...newFileState().disk, revision: missingSaveRevision(file) };
  fs.writeFileSync(other, 'separate');
  assert.throws(() => checkSaveRevision(file, disk.revision, true), /case|spelling/i); fs.unlinkSync(other);
  assert.throws(() => saveAtomic(file, 'new', disk.format, disk, () => { fs.writeFileSync(other, 'separate'); }, 'export'), /case|spelling/i);
  assert.equal(fs.existsSync(file) && fs.readFileSync(file, 'utf8'), exists && 'original\n');
});

for (const exists of [true, false]) test(`staging permissions cannot become the accepted baseline (${exists ? 'replacement' : 'new'})`, checked, t => {
  const { file, sb } = fixture(t, exists), disk = sb.fileState!.disk, sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isFile()) fs.fchmodSync(fd, 0o666); // change before the metadata sample
    sync(fd);
  });
  assert.throws(() => saveAtomic(file, 'new bytes', disk.format, disk, () => {}), /permission|mode|stage/i);
  assert.equal(fs.existsSync(file) && fs.readFileSync(file, 'utf8'), exists && 'original\n');
});

test('shared-mode replacement remains inaccessible to other users throughout staging', checked, t => {
  const { file } = fixture(t), dir = path.dirname(file), disk = readText(file).disk;
  saveAtomic(file, 'new', disk.format, disk, () => {
    for (const n of fs.readdirSync(dir)) if (n !== 'note') {
      const st = fs.lstatSync(path.join(dir, n));
      assert.equal(st.mode & 0o077, 0, 'public permission bits on exposed stage');
    }
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

test('a replaced file keeps its access list, and gets none from its directory', { skip: !exclusiveRename || process.platform !== 'linux' }, t => {
  const { file } = fixture(t), disk = () => readText(file).disk;
  const tool = (name: string, ...args: string[]) => execFileSync(name, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try { tool('setfacl', '-m', 'u:12345:r,g::---', file); }
  catch { return t.skip('no setfacl, or no access lists on this file system'); }
  const list = tool('getfacl', '-cn', file);
  assert.match(list, /user:12345:r--/);
  saveAtomic(file, 'new', disk().format, disk());
  assert.equal(tool('getfacl', '-cn', file), list);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new\n');
  tool('setfacl', '-b', file);
  fs.chmodSync(file, 0o640);
  tool('setfacl', '-dm', 'u:12345:rw', path.dirname(file));
  saveAtomic(file, 'newer', disk().format, disk());
  assert.doesNotMatch(tool('getfacl', '-cn', file), /12345/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

for (const mask of [0, 0o027, 0o400]) test(`new ordinary file uses 0600 narrowed by umask ${mask.toString(8)}`, checked, t => {
  const { file, sb } = fixture(t, false), disk = sb.fileState!.disk, old = process.umask(mask);
  try { saveAtomic(file, 'new', disk.format, disk, () => {}); } finally { process.umask(old); }
  assert.equal(fs.statSync(file).mode & 0o777, 0o600 & ~mask);
});

test('directory-sync failure after replacement is reported as written, never a successful save', checked, async t => {
  const { B, sb, file, edit } = fixture(t); await edit();
  let saved = 0; B.on('saved', () => { saved++; });
  const sync = fs.fsync, targetDir = fs.statSync(path.dirname(file));
  t.mock.method(fs, 'fsync', (fd: number, done: (e: NodeJS.ErrnoException | null) => void) => {
    const st = fs.fstatSync(fd);
    if (st.ino === targetDir.ino && st.dev === targetDir.dev && fs.readFileSync(file, 'utf8') === 'edited\n')
      return done(Object.assign(new Error('directory sync fault'), { code: 'EIO' }));
    sync(fd, done);
  });
  await assert.rejects(B.save(sb), { extra: { written: true }, message: /written.*durability|durability.*unconfirmed/i });
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n'); assert.equal(sb.modified, true); assert.equal(saved, 0);
  await assert.rejects(B.save(sb), /revert|reconcil/i);
});

function blockSavedCopy(sb: SBuf) {
  const copy = sb.journal!.file.replace(/\.jsonl$/, '.saved');
  fs.renameSync(copy, copy + '.old'); fs.mkdirSync(copy);
  return () => { fs.rmdirSync(copy); fs.renameSync(copy + '.old', copy); };
}

for (const part of ['saved text', 'journal receipt'] as const) test(`failed ${part} checkpoint reports written and retries without rewriting the owner`, async t => {
  const { B, sb, file, edit } = fixture(t); await edit();
  const saved: number[] = []; B.on('saved', b => saved.push(b.savedVer));
  const fault = process.env.EDWIND_FAULT;
  const restore = part === 'saved text' ? blockSavedCopy(sb) : () => {
    if (fault === undefined) delete process.env.EDWIND_FAULT; else process.env.EDWIND_FAULT = fault;
  };
  if (part === 'journal receipt') process.env.EDWIND_FAULT = 'enospc-journal';
  try { await assert.rejects(B.save(sb), { extra: { written: true }, message: /written.*reconcil/i }); }
  finally { restore(); }
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
  const published = readText(file).disk.revision;
  B.watcher.check(sb); await sb.drainFileOps();
  assert.deepEqual(saved, []); assert.equal(sb.meta().modified, true); assert.equal(sb.savedVer, 0);
  B.auth.refuse.push(file);
  try { await assert.rejects(B.save(sb), /refused/); } finally { B.auth.refuse.pop(); }
  assert.deepEqual(saved, []); assert.equal(sb.modified, true);
  assert.deepEqual(await B.save(sb), { buf: sb.id, ver: 1, saved: true });
  assert.deepEqual(readText(file).disk.revision, published);
  assert.deepEqual(saved, [1]); assert.equal(sb.modified, false);
});

test('checkpoint retry preserves newer edits as unsaved, including after reload', async t => {
  const { B, sb, file, edit, restart } = fixture(t); await edit();
  const restore = blockSavedCopy(sb);
  try { await assert.rejects(B.save(sb), { extra: { written: true } }); } finally { restore(); }
  const published = readText(file).disk.revision;
  await edit('newer\n');
  await assert.rejects(B.save(sb), /newer edits.*not saved/i);
  assert.deepEqual(readText(file).disk.revision, published);
  assert.equal(sb.savedVer, 1); assert.equal(sb.modified, true);
  const recovered = await restart();
  assert.equal(recovered.text, 'newer\n'); assert.equal(recovered.modified, true);
  assert.equal(recovered.savedText, 'edited\n');
  assert.equal(recovered.savedVer, 1);
  await recovered.owner.save(recovered); assert.equal(fs.readFileSync(file, 'utf8'), 'newer\n');
});

test('checkpoint retry never adopts an externally replaced written entry', async t => {
  const { B, sb, file, edit } = fixture(t); await edit();
  const restore = blockSavedCopy(sb);
  try { await assert.rejects(B.save(sb), { extra: { written: true } }); } finally { restore(); }
  fs.writeFileSync(file + '.other', 'outside\n'); fs.renameSync(file + '.other', file);
  B.watcher.check(sb); await sb.drainFileOps();
  await assert.rejects(B.save(sb), /revert|reconcil/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'outside\n'); assert.equal(sb.text, 'edited\n');
  assert.equal(sb.modified, true);
  await B.revert(sb);
  assert.equal(sb.text, 'outside\n'); assert.equal(sb.modified, false);
});

test('reverting a failed checkpoint decodes the published coding, not the previous coding', async t => {
  const { B, sb, file, edit } = fixture(t);
  await B.setFileCoding(sb, 'latin-1');
  await edit('\u00c3\u00a9\n'); // These Latin-1 bytes also form valid UTF-8 for a different string.
  const restore = blockSavedCopy(sb);
  try { await assert.rejects(B.save(sb), { extra: { written: true } }); } finally { restore(); }
  assert.deepEqual(fs.readFileSync(file), Buffer.from([0xc3, 0xa9, 0x0a]));
  await B.revert(sb);
  assert.equal(sb.text, '\u00c3\u00a9\n'); assert.equal(sb.ed.fileFormat!.encoding, 'latin-1');
});

for (const part of ['saved text', 'journal receipt'] as const) test(`restart after a failed ${part} checkpoint uses only a durable matching receipt`, async t => {
  const { B, sb, file, edit, restart } = fixture(t); await edit();
  if (part === 'saved text') {
    const restore = blockSavedCopy(sb);
    try { await assert.rejects(B.save(sb), { extra: { written: true } }); } finally { restore(); }
  } else {
    const journal = sb.journal!, append = journal.append.bind(journal);
    journal.append = line => line.t === 'file-format' ? Promise.reject(new Error('disk full')) : append(line);
    await assert.rejects(B.save(sb), { extra: { written: true } });
  }
  const published = readText(file).disk.revision, recovered = await restart();
  assert.equal(recovered.text, 'edited\n'); assert.equal(recovered.modified, true);
  if (part === 'saved text') await recovered.owner.save(recovered);
  else await assert.rejects(recovered.owner.save(recovered), /revert|reconcil|conflict/);
  assert.deepEqual(readText(file).disk.revision, published);
});

test('checked creation does not acknowledge a committed inode with extra links', checked, t => {
  const { file, sb } = fixture(t, false), disk = sb.fileState!.disk, sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.existsSync(file) && !fs.existsSync(file + '.extra')) fs.linkSync(file, file + '.extra');
    sync(fd);
  });
  assert.throws(() => saveAtomic(file, 'complete', disk.format, disk, () => {}), /written.*reconcil/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'complete\n');
});

test('checked stage verifies bytes even if an equal-length write reports success', checked, t => {
  const { file, sb } = fixture(t), disk = sb.fileState!.disk, sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isFile()) fs.writeSync(fd, 'wrong\n', 0);
    sync(fd);
  });
  assert.throws(() => saveAtomic(file, 'right', disk.format, disk, () => {}), /stag/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

test('a failed export version is not saved by a later autosave', checked, async t => {
  const { B, sb, file } = fixture(t);
  const entry = await B.replaceText(sb, 'output\n', { kind: 'server' }, { sourceWrite: true });
  await assert.rejects(B.save(sb, { file, ver: entry!.ver - 1, format: sb.ed.fileFormat! }), /changed/);
  await assert.rejects(B.save(sb, undefined, { automatic: true }), /autosave/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

test('observing a permission transition does not accept it on behalf of dirty text', checked, async t => {
  const { B, sb, file, edit } = fixture(t); await edit();
  fs.chmodSync(file, 0o660); fs.writeFileSync(file, 'original\n');
  B.watcher.check(sb); await sb.drainFileOps();
  await assert.rejects(B.save(sb), /disk|permission|revert/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

test('restart refuses an unchecked external revision under replayed local edits', checked, async t => {
  const { restart, file, edit } = fixture(t); await edit();
  const sb = await restart(() => fs.writeFileSync(file, 'outside\n'));
  await assert.rejects(sb.owner.save(sb), /disk|conflict/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'outside\n'); assert.equal(sb.text, 'edited\n');
});

test('restart keeps the explicit-save requirement of an unsaved export edit', checked, async t => {
  const { B, sb, file, restart } = fixture(t); await B.replaceText(sb, 'output\n', { kind: 'server' }, { sourceWrite: true });
  const recovered = await restart();
  await assert.rejects(recovered.owner.save(recovered, undefined, { automatic: true }), /autosave/);
  assert.equal(recovered.text, 'output\n'); assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

test('an identical replacement does not silently authorize autosave of dirty text onto its new inode', checked, async t => {
  const { B, sb, file, edit } = fixture(t); await edit();
  fs.writeFileSync(file + '.other', 'original\n'); fs.chmodSync(file + '.other', 0o640); fs.renameSync(file + '.other', file);
  B.watcher.check(sb); await sb.drainFileOps();
  await assert.rejects(B.save(sb, undefined, { automatic: true }), /disk|conflict/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
});

test('ordinary save detaches an unchanged multiply-linked visit without modifying its sibling', checked, async t => {
  const { B, file } = fixture(t); fs.linkSync(file, file + '.link');
  const sb = B.resolve(file + '.link') as SBuf;
  await B.replaceText(sb, 'my file\n', { kind: 'server' }); await B.save(sb);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n'); assert.equal(fs.readFileSync(file + '.link', 'utf8'), 'my file\n');
  assert.notEqual(fs.statSync(file).ino, fs.statSync(file + '.link').ino);
});

test('an empty export to an accepted absent file creates it before reporting success', checked, async t => {
  const { B, sb, file } = fixture(t, false);
  await B.save(sb, { file, ver: sb.ver, format: sb.ed.fileFormat! });
  assert.equal(fs.readFileSync(file, 'utf8'), '');
});

test('failure to unlink a new file stage is a committed error, not a pre-write refusal', checked, t => {
  const { file, sb } = fixture(t, false), disk = sb.fileState!.disk, unlink = fs.unlinkSync;
  if (exclusiveRename) t.mock.method(exclusiveRename, 'rename', () => 'ENOSYS');
  let fault = true;
  t.mock.method(fs, 'unlinkSync', (p: string) => {
    if (fault && fs.existsSync(file)) { fault = false; throw new Error('injected unlink failure'); }
    unlink(p);
  });
  assert.throws(() => saveAtomic(file, 'complete', disk.format, disk, () => {}), /written.*reconcil/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'complete\n');
});

test('a legacy dirty journal without an accepted file state cannot adopt a new startup baseline', checked, async t => {
  const { sb, restart, file, edit } = fixture(t); await edit();
  const journal = sb.journal!.file;
  const recovered = await restart(() => {
    const lines = fs.readFileSync(journal, 'utf8').split('\n'), header = JSON.parse(lines[0]);
    delete header.fileState; lines[0] = JSON.stringify(header);
    fs.writeFileSync(journal, lines.join('\n')); fs.writeFileSync(file, 'outside\n');
  });
  await assert.rejects(recovered.owner.save(recovered), /disk|baseline/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'outside\n'); assert.equal(recovered.text, 'edited\n');
});

for (const replaced of [false, true]) test(`lost rename journal line ${replaced ? 'does not adopt a same-byte replacement' : 'retains the accepted moved revision across restarts'}`, checked, async t => {
  const { B, sb, file, edit, restart } = fixture(t), dest = file + '-moved';
  await edit();
  const journal = sb.journal!, append = journal.append.bind(journal);
  journal.append = line => line.t === 'mv' || line.t === 'file-format' ? Promise.reject(new Error('disk full')) : append(line);
  await B.rename(file, dest);
  await restart(() => {
    if (replaced) { fs.writeFileSync(file + '.other', 'original\n', { mode: 0o640 }); fs.renameSync(file + '.other', dest); }
  });
  const recovered = await restart();
  assert.equal(recovered.text, 'edited\n');
  if (replaced) {
    const ino = fs.lstatSync(dest, { bigint: true }).ino;
    await assert.rejects(recovered.owner.save(recovered));
    assert.equal(fs.readFileSync(dest, 'utf8'), 'original\n'); assert.equal(fs.lstatSync(dest, { bigint: true }).ino, ino);
  } else {
    await recovered.owner.save(recovered);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'edited\n');
  }
});

for (const change of ['narrowed', 'widened', 'replacement', 'hardlink', 'automatic'] as const) test(`empty write-only save: ${change}`, checked, async t => {
  const { B, sb, file, edit } = fixture(t, true, '');
  if (change === 'replacement') { fs.writeFileSync(file + '.new', ''); fs.renameSync(file + '.new', file); }
  if (change === 'hardlink') fs.linkSync(file, file + '.link');
  fs.chmodSync(file, change === 'widened' ? 0o220 : 0o200);
  await edit();
  if (change === 'narrowed') {
    await B.save(sb); assert.equal(fs.statSync(file).mode & 0o777, 0o200);
    fs.chmodSync(file, 0o600); assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
  } else {
    const ino = fs.lstatSync(file, { bigint: true }).ino;
    await assert.rejects(B.save(sb, undefined, change === 'automatic' ? { automatic: true } : {}));
    assert.equal(fs.statSync(file).size, 0); assert.equal(fs.lstatSync(file, { bigint: true }).ino, ino);
  }
});

test('unreadable parent without a sync handle refuses before changing the destination', { skip: checked.skip || process.getuid?.() === 0 }, t => {
  const { file, sb } = fixture(t, true, ''), dir = path.dirname(file), mode = fs.statSync(dir).mode;
  fs.chmodSync(file, 0o200); fs.chmodSync(dir, 0o300);
  try {
    const disk = sb.fileState!.disk;
    assert.throws(() => saveAtomic(file, 'local', disk.format, disk), /sync.*directory|directory.*sync/);
    assert.equal(fs.statSync(file).size, 0);
  } finally { fs.chmodSync(dir, mode); }
});

test('narrowing an empty file cannot authorize removal of its parent sticky bit', checked, t => {
  const { file } = fixture(t, true, ''), dir = path.dirname(file);
  fs.chmodSync(dir, 0o1700);
  const disk = readText(file).disk;
  fs.chmodSync(dir, 0o700); fs.chmodSync(file, 0o200);
  assert.throws(() => saveAtomic(file, 'local', disk.format, disk), /baseline|changed/);
  assert.equal(fs.statSync(file).size, 0);
});

for (const waits of [false, true]) test(`a revert ${waits ? 'of an edit that waits for an explicit save is no undo step, which would save it by itself' : 'is an undo step of the one who asked'}`, checked, async t => {
  const { B, sb, edit } = fixture(t); await edit();
  if (waits) sb.lastGuardedSaveVersion = sb.ver;
  const client = { cid: 'C', buffers: new Set([sb]), server: {}, send() {}, sendBulkish() {} } as unknown as Client;
  const frame = { client } as EditorFrame, grant = { client, generation: 'test' };
  sb.clients.add(client); sb.grants.set(client, grant);
  const { permit } = await B.prepareRevert(sb, frame, grant, { buf: sb.id, file: sb.file!, incarnation: sb.incarnation, base: sb.ver });
  await B.commitRevert(sb, frame, grant, permit);
  assert.equal(sb.text, 'original\n');
  assert.equal([...sb.history.entries.values()].at(-1)!.by.cid, waits ? undefined : 'C');
});
