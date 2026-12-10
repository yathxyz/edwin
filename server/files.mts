// Files (spec §8.3): bounded, byte-preserving reads, atomic encoded saves, hashes.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { canonicalFilePath, PathError } from './paths.mts';
import '../src/file-codec.ts';

const windows = process.platform === 'win32';

export const BIG = 32 * 1024 * 1024;

/* The codes a FileError carries; each is an error code of the protocol (§7.8). */
export type FileErrorCode = 'no_buffer' | 'refused_path' | 'bad_request';

export class FileError extends Error {
  declare code: FileErrorCode;
  constructor(code: FileErrorCode, msg: string) { super(msg); this.code = code; }
}
export class FileReadLimit extends FileError {}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

export interface SaveRevision { parent: string; entry: string | null; content?: string }
export interface DiskFormat { format: EdFileFormat; coding?: EdFileCoding; trailing: boolean; identity: DiskState | null; revision?: SaveRevision; fileIdentity?: string | null }
export interface FileState { disk: DiskFormat; writeCoding?: EdFileCoding; explicitSaveThrough?: number }
export const newFileState = (): FileState => ({ disk: { format: { encoding: 'utf-8', bom: false, eol: 'lf', binary: false }, trailing: true, identity: null } });
export const sameFormat = (a: EdFileFormat, b: EdFileFormat): boolean => a.encoding === b.encoding && a.bom === b.bom && a.eol === b.eol && a.binary === b.binary;
export function fileCoding(coding: unknown): EdFileCoding | undefined {
  if (coding === undefined) return undefined;
  if (typeof coding !== 'string') throw new FileError('bad_request', 'A file coding system must be a string');
  switch (coding) {
    case 'utf-8': case 'utf-8-bom': case 'utf-16le': case 'utf-16be': case 'latin-1': return coding;
    default: throw new FileError('bad_request', 'Unknown file coding system');
  }
}

/* Reject devices and directories before opening, and validate the same descriptor we will read.
   O_NONBLOCK prevents a pathname replacement with a FIFO from stalling the opener. */
export function withRegularRead<T>(real: string, use: (fd: number, stat: fs.Stats) => T, followSymlink = false): T {
  const check = (stat: fs.Stats) => {
    if (!stat.isFile()) throw new FileError('refused_path', `${real}: ${stat.isDirectory() ? 'EISDIR' : 'not a regular file'}`);
    return stat;
  };
  check(followSymlink ? fs.statSync(real) : fs.lstatSync(real));
  const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) |
    (followSymlink ? 0 : (fs.constants.O_NOFOLLOW ?? 0)));
  try { return use(fd, check(fs.fstatSync(fd))); } finally { fs.closeSync(fd); }
}

/* Use the stat size for the common case, but always test for EOF at that size. If the file
   grew or reports a synthetic size, never read more than one byte past the cap. */
const probeByte = Buffer.allocUnsafe(1);
function readAtMost(fd: number, initial: number, limit: number, exceeded: () => FileError): Buffer {
  const bytes = Buffer.allocUnsafe(initial);
  let size = 0;
  while (size < initial) {
    const n = fs.readSync(fd, bytes, size, initial - size, null);
    if (!n) return bytes.subarray(0, size);
    size += n;
  }
  if (!fs.readSync(fd, probeByte, 0, 1, null)) return bytes;
  if (size === limit) throw exceeded();
  const chunks = [bytes, Buffer.from(probeByte)];
  size++;
  while (size <= limit) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - size));
    const n = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (!n) return Buffer.concat(chunks, size);
    size += n;
    chunks.push(chunk.subarray(0, n));
  }
  throw exceeded();
}

export interface TextFile { text: string; disk: DiskFormat; bytes: number }
export interface TextReadOptions { limit?: number; coding?: EdFileCoding; known?: DiskFormat; check?: (fd: number) => void; followSymlink?: boolean }

export const checkedSaves = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
const permissions = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}`;
const entryRevision = (s: fs.BigIntStats) => `${permissions(s)}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
// A frame may compare these receipts without performing I/O. Old journals or
// hosts returning no precise inode have no identity, rather than a guessed one.
export function diskObjectKey(st: Pick<fs.BigIntStats | fs.Stats, 'dev' | 'ino'>): string | null {
  if (!st.ino || typeof st.ino === 'number' && (!Number.isSafeInteger(st.ino) || !Number.isSafeInteger(st.dev))) return null;
  return `file:${st.dev}:${st.ino}`;
}
export function tangleEntryKey(real: string, missingOnly = false): string | null {
  const entry = fs.lstatSync(real, { bigint: true, throwIfNoEntry: false });
  if (entry) return !missingOnly && entry.isFile() ? diskObjectKey(entry) : null;
  const parent = diskObjectKey(fs.statSync(path.dirname(real), { bigint: true }));
  return parent && globalThis.EdBabelCore.missingTangleKey(`${parent}/${path.basename(real)}`);
}
// Both receipt strings begin with the decimal device and inode followed by a colon.
const inodeOf = (receipt: string) => receipt.slice(0, receipt.indexOf(':', receipt.indexOf(':') + 1));
export const foldMaterializationName = (s: string) => s.normalize('NFD').toUpperCase();
export function sameVisitedEntry(a: SaveRevision, b: SaveRevision, leafA: string, leafB: string): boolean {
  if (a.entry !== null && b.entry !== null) return inodeOf(a.entry) === inodeOf(b.entry);
  return inodeOf(a.parent) === inodeOf(b.parent) && foldMaterializationName(leafA) === foldMaterializationName(leafB);
}
export function missingSaveRevision(real: string): SaveRevision | undefined {
  if (checkedSaves) return { parent: permissions(fs.statSync(path.dirname(real), { bigint: true })), entry: null };
}
export function readText(real: string, { limit, coding, known, check, followSymlink }: TextReadOptions = {}): TextFile {
  const cap = limit ?? BIG;
  const exceeded = () => new FileReadLimit('refused_path', `${real}: file exceeds the ${limit === undefined ? `${BIG >> 20} MiB` : 'layout'} read limit`);
  try {
    return withRegularRead(real, (fd, stat) => {
      check?.(fd);
      if (stat.size > cap) throw exceeded();
      const identity = diskState(stat);
      const parent = missingSaveRevision(real)?.parent;
      const object = fs.fstatSync(fd, { bigint: true }), entry = entryRevision(object);
      const selected = coding ?? (known && sameDisk(identity, known.identity) ? known.coding : undefined);
      const bytes = readAtMost(fd, stat.size, cap, exceeded);
      const { text, ...format } = globalThis.EdFileCodec.decode(bytes, selected);
      const stable = entry === entryRevision(fs.fstatSync(fd, { bigint: true }));
      const revision = parent && stable ? { parent, entry, content: sha256(bytes) } : undefined;
      return { text, disk: { format, coding: selected, trailing: !bytes.length || text.endsWith('\n'),
        identity, revision, fileIdentity: stable ? diskObjectKey(object) : null }, bytes: bytes.length };
    }, followSymlink);
  } catch (e) {
    if (e instanceof FileError || e instanceof PathError || !e.code) throw e;
    throw new FileError(e.code === 'ENOENT' ? 'no_buffer' : 'refused_path', `${real}: ${e.code}`);
  }
}

/* Before format metadata, the daemon stripped a second leading UTF-8 BOM and normalized every CRLF.
   Only mixed UTF-8 files need an offset-preserving migration; uniform CRLF still decodes as LF. */
export function legacyMixedText(disk: TextFile): string | undefined {
  const { encoding, binary, eol } = disk.disk.format;
  if (!binary && encoding === 'utf-8' && eol === 'lf' && disk.text.includes('\r\n')) {
    return disk.text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  }
}

/* Pin each component so neither staging, publishing nor cleanup follows a directory replacement.
   The final check is optimistic for an existing file; external writers hold no common lock. */
function withPinnedDirectory<T>(real: string, access: 'inspect' | 'write', use: (anchor: string, parent: string, check: () => void) => T): T {
  if (!checkedSaves) throw new FileError('refused_path', `${real}: cannot verify save authority on this host`);
  const dir = path.dirname(real);
  const flags = 0o10000000 /* Linux O_PATH */ | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let fd = fs.openSync('/', flags);
  try {
    for (const part of dir.split('/')) {
      if (!part) continue;
      const child = fs.openSync(`/proc/self/fd/${fd}/${part}`, flags);
      fs.closeSync(fd); fd = child;
    }
    const anchor = `/proc/self/fd/${fd}`, stat = fs.fstatSync(fd, { bigint: true }), parent = permissions(stat);
    if (access === 'write') {
      if (!(stat.mode & 0o222n)) throw new FileError('refused_path', `${real}: save directory is read-only`);
      fs.accessSync(anchor, fs.constants.W_OK | fs.constants.X_OK);
    }
    const check = () => {
      if (canonicalFilePath(anchor) !== dir || permissions(fs.statSync(dir, { bigint: true })) !== parent)
        throw new FileError('refused_path', `${real}: save directory changed`);
    };
    check();
    return use(anchor, parent, check);
  } finally { fs.closeSync(fd); }
}

/* For an already visited pathname only. A symlink (even dangling) is a possible
   competing visitor; never open it, read its target, or use this test to grant access. */
export function visitCouldAlias(real: string): boolean {
  return withPinnedDirectory(real, 'inspect', (anchor, _parent, checkDir) => {
    const leaf = fs.lstatSync(path.join(anchor, path.basename(real)), { throwIfNoEntry: false });
    checkDir();
    return leaf?.isSymbolicLink() === true;
  });
}

function materializable(real: string, st: fs.BigIntStats) {
  if (!st.isFile() || st.nlink !== 1n)
    throw new FileError('refused_path', `${real}: target must be a single-link regular file`);
  if (st.mode & 0o6002n)
    throw new FileError('refused_path', `${real}: unsafe target mode (set-ID or world-writable)`);
  if (!(st.mode & 0o222n)) throw new FileError('refused_path', `${real}: target is read-only`);
}

// Lookup may fold case (or normalize Unicode); the reviewed name must be an actual
// directory entry, not merely a spelling that the filesystem resolves to one.
function requireExactLeaf(anchor: string, real: string) {
  const expected = Buffer.from(path.basename(real)).toString('latin1');
  const dir = fs.opendirSync(anchor, { encoding: 'latin1' }); // byte-preserving, even with non-UTF-8 neighbours
  try {
    for (let item; (item = dir.readSync());) if (item.name === expected) return;
  } finally { dir.closeSync(); }
  throw new FileError('refused_path', `${real}: target spelling does not match the stored directory entry`);
}

/* The caller binds an authorized canonical parent and a literal leaf (not its realpath).
   Inspect and decode only a no-follow descriptor for that entry under the pinned parent. */
export function readMaterialization(real: string, options: Omit<TextReadOptions, 'followSymlink'> = {}): TextFile & { mode: number | null } {
  return withPinnedDirectory(real, 'write', (anchor, parent, checkDir) => {
    const target = path.join(anchor, path.basename(real));
    const st = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      checkDir();
      const { disk } = newFileState(); disk.revision = { parent, entry: null };
      return { disk, text: '', bytes: 0, mode: null };
    }
    requireExactLeaf(anchor, real);
    materializable(real, st);
    const entry = entryRevision(st);
    const result = readText(target, { ...options, followSymlink: false, check(fd) {
      if (entryRevision(fs.fstatSync(fd, { bigint: true })) !== entry)
        throw new FileError('refused_path', `${real}: changed before review`);
      options.check?.(fd);
    } });
    requireExactLeaf(anchor, real);
    checkDir();
    checkedEntry(real, target, parent, result.disk.revision, false, true);
    if (result.disk.revision?.entry !== entry) throw new FileError('refused_path', `${real}: changed during review`);
    return { ...result, mode: Number(st.mode & 0o7777n) };
  });
}

function checkedEntry(real: string, target: string, parent: string, expected: SaveRevision | undefined, content: boolean, materialize = false) {
  const fail = (reason: string): never => { throw new FileError('refused_path', `${real}: ${reason}; disk contents kept`); };
  if (!expected || expected.parent !== parent) return fail('save directory or accepted disk baseline could not be verified');
  let st: fs.BigIntStats | undefined;
  try { st = fs.lstatSync(target, { bigint: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!st) {
    if (expected.entry !== null) return fail('deleted on disk');
    return undefined;
  }
  if (!st.isFile()) return fail('a link or non-regular file occupies the save target');
  if (st.nlink !== 1n) return fail('ambiguous writers for the same file (hard-linked target)');
  if (!(st.mode & 0o222n)) return fail('file is read-only on disk');
  if (materialize) {
    materializable(real, st);
    // Permission to rename the directory entry is not permission to write its old inode.
    // access(2) would follow a substituted final symlink; open without truncating instead.
    const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW | fs.constants.O_NOCTTY);
    try { if (entryRevision(fs.fstatSync(fd, { bigint: true })) !== expected.entry) return fail('changed on disk since it was read'); }
    finally { fs.closeSync(fd); }
  } else fs.accessSync(target, fs.constants.W_OK);
  if (entryRevision(st) !== expected.entry) return fail('changed on disk since it was read');
  if (content) withRegularRead(target, (fd, stat) => {
    const current = () => entryRevision(fs.fstatSync(fd, { bigint: true }));
    // BIG bounds visiting/decoding, not streaming verification of a previously saved revision.
    if (current() !== expected.entry || !expected.content) return fail('cannot verify disk content');
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(stat.size + 1, 64 * 1024));
    for (let count = 0, n; (n = fs.readSync(fd, buf, 0, buf.length, null)) !== 0;) {
      count += n;
      if (count > stat.size) return fail('changed on disk since it was read');
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    if (hash.digest('hex') !== expected.content || current() !== expected.entry ||
        entryRevision(fs.lstatSync(target, { bigint: true })) !== expected.entry)
      return fail('changed on disk since it was read');
  });
  return st;
}

export function checkSaveRevision(real: string, revision: SaveRevision | undefined, materialize = false): void {
  withPinnedDirectory(real, 'write', (anchor, parent, checkDir) => {
    const existing = checkedEntry(real, path.join(anchor, path.basename(real)), parent, revision, true, materialize);
    if (materialize) {
      if (existing) requireExactLeaf(anchor, real);
      checkDir();
    }
  });
}

/* Write TEXT to REAL atomically (R8.7): fsync a temp file in the same directory, then rename.
   Preserve Unix mode bits (new files 0600) and fsync the directory on Unix; on Windows the
   temp file inherits the directory's ACL. Returns bytes written and a hash of the buffer text.
   Throws the fs error (ENOSPC among them) with nothing half-written. */
export interface Saved { bytes: number; stat: fs.Stats; hash: string; trailing: boolean; revision?: SaveRevision }
export function savedObjectKey(s: Saved): string | null {
  return s.revision?.entry ? 'file:' + inodeOf(s.revision.entry) : diskObjectKey(s.stat);
}
export class MaterializationCommittedError extends Error {}

export function saveMaterialization(real: string, text: string, format: EdFileFormat, before: DiskFormat, checkAuthority: () => void): Saved {
  return checkedSave(real, text, format, before, checkAuthority, true);
}
function checkedSave(real: string, text: string, format: EdFileFormat, before: DiskFormat, checkAuthority: () => void, materialize: boolean): Saved {
  let published = false;
  try { return withPinnedDirectory(real, 'write', (anchor, parent, checkDir) => {
    const target = path.join(anchor, path.basename(real));
    const expected = before.revision;
    const existing = checkedEntry(real, target, parent, expected, false, materialize);
    if (materialize && existing) requireExactLeaf(anchor, real);
    const stage = path.join(anchor, `.edwind-save-${randomBytes(16).toString('hex')}`);
    const append = !materialize && (existing?.size ? before.trailing : true) && text.length > 0 && !text.endsWith('\n');
    const bytes = globalThis.EdFileCodec.encode(append ? text + '\n' : text, format);
    const fd = fs.openSync(stage, materialize ? 'wx+' : 'wx', !existing && materialize ? 0o644 : 0o600);
    const inStage = (current: fs.BigIntStats) => {
      const st = fs.lstatSync(stage, { bigint: true, throwIfNoEntry: false });
      return st !== undefined && st.dev === current.dev && st.ino === current.ino;
    };
    try {
      writeSaveBytes(fd, bytes);
      const restoreMetadata = () => {
        if (!existing) return;
        const owner = fs.fstatSync(fd);
        const uid = Number(existing.uid), gid = Number(existing.gid);
        if (owner.uid !== uid || owner.gid !== gid) fs.fchownSync(fd, uid, gid);
        fs.fchmodSync(fd, Number(existing.mode & 0o7777n));
      };
      if (!materialize) restoreMetadata();
      if (!materialize || !existing) fs.fsyncSync(fd);
      const beforeAuthority = materialize ? undefined : fs.fstatSync(fd, { bigint: true });
      checkedEntry(real, target, parent, expected, true, materialize);
      checkAuthority();
      if (materialize && existing) {
        // Keep the stage private throughout the possibly blocking verification above.
        restoreMetadata();
        fs.fsyncSync(fd);
      }
      const staged = beforeAuthority ?? fs.fstatSync(fd, { bigint: true });
      if (materialize && existing && ((staged.mode & 0o7777n) !== (existing.mode & 0o7777n) ||
          staged.uid !== existing.uid || staged.gid !== existing.gid)) {
        throw new FileError('refused_path', `${real}: could not preserve reviewed permissions`);
      }
      if (materialize) {
        // Verify the actual inode, not just the intended bytes. Someone with the
        // reviewed owner/group rights can now write it; its stamp must also remain unchanged.
        if (staged.size !== BigInt(bytes.length)) throw new FileError('refused_path', `${real}: staging file changed`);
        const chunk = Buffer.allocUnsafe(Math.min(bytes.length, 64 * 1024));
        for (let pos = 0; pos < bytes.length;) {
          const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, bytes.length - pos), pos);
          if (!n || chunk.compare(bytes, pos, pos + n, 0, n) !== 0) throw new FileError('refused_path', `${real}: staging file changed`);
          pos += n;
        }
        if (existing) requireExactLeaf(anchor, real);
      }
      checkDir();
      // Check other pathnames (e.g. a source and target's spelling) after the potentially
      // long content hash, then cheaply test the same entry again before publication.
      checkedEntry(real, target, parent, expected, false, materialize);
      if ((materialize && staged.nlink !== 1n) || entryRevision(fs.lstatSync(stage, { bigint: true })) !== entryRevision(staged))
        throw new FileError('refused_path', `${real}: staging file changed`);
      // POSIX rename has no expected-entry predicate. A mutation after these last metadata
      // comparisons (including moving the pinned directory) is not excluded by the kernel.
      if (existing) fs.renameSync(stage, target);
      else fs.linkSync(stage, target); // no replace, including dangling links
      published = true;
      if (!existing && inStage(staged)) fs.unlinkSync(stage);
      fsyncDir(anchor);
      const stat = fs.fstatSync(fd);
      const revision = { parent, entry: entryRevision(fs.fstatSync(fd, { bigint: true })), content: sha256(bytes) };
      return { bytes: bytes.length, stat, hash: sha256(text), trailing: !bytes.length || append || text.endsWith('\n'), revision };
    } finally {
      try { if (inStage(fs.fstatSync(fd, { bigint: true }))) fs.unlinkSync(stage); }
      finally { fs.closeSync(fd); }
    }
  }); } catch (e) {
    if (materialize && published) throw new MaterializationCommittedError(`${real}: output published; could not finish recording it: ${e.message}`, { cause: e });
    throw e;
  }
}

export function saveAtomic(real: string, text: string, format: EdFileFormat, before: DiskFormat, checkAuthority?: () => void): Saved {
  if (checkAuthority) return checkedSave(real, text, format, before, checkAuthority, false);
  const dir = path.dirname(real);
  const parent = missingSaveRevision(real)?.parent;
  let existing: fs.Stats | null = null;
  try { existing = fs.statSync(real); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (existing && !existing.isFile()) throw new FileError('refused_path', `${real}: not a regular file`);
  let trailing = true;
  if (existing?.size) {
    trailing = before.trailing;
    if (!sameDisk(diskState(existing), before.identity)) {
      // An external write can land before the watcher. Keep its trailing-newline policy just
      // as for an unchanged file; UTF-16's final newline is a code unit, not its last byte.
      withRegularRead(real, (fd, { size }) => {
        const bytes = Buffer.alloc(2);
        const head = fs.readSync(fd, bytes, 0, 2, 0);
        const le = head === 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
        const be = head === 2 && bytes[0] === 0xfe && bytes[1] === 0xff;
        const n = le || be ? 2 : 1;
        trailing = size === 0 || (fs.readSync(fd, bytes, 0, n, Math.max(0, size - n)) === n &&
          (le ? bytes[0] === 10 && bytes[1] === 0 : be ? bytes[0] === 0 && bytes[1] === 10 : bytes[0] === 10));
      });
    }
  }
  const appendNewline = trailing && text.length > 0 && !text.endsWith('\n');
  const buf = globalThis.EdFileCodec.encode(appendNewline ? text + '\n' : text, format);
  const tmp = path.join(dir, `.${path.basename(real)}.edwind-${process.pid}-${randomBytes(4).toString('hex')}~`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let closed = false;
  try {
    writeSaveBytes(fd, buf);
    if (existing && !windows) fs.fchmodSync(fd, existing.mode & 0o7777);
    fs.fsyncSync(fd);
    // On Linux keep the staging descriptor until publication and record its inode,
    // not whatever an outside writer put at the pathname after the rename.
    if (!parent) { fs.closeSync(fd); closed = true; }
    fs.renameSync(tmp, real);
    fsyncDir(dir);
    const stat = parent ? fs.fstatSync(fd) : fs.statSync(real);
    const revision = parent ? { parent, entry: entryRevision(fs.fstatSync(fd, { bigint: true })), content: sha256(buf) } : undefined;
    return { bytes: buf.length, stat, hash: sha256(text), trailing: !buf.length || appendNewline || text.endsWith('\n'), revision };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (x) { /* nothing to remove */ }
    throw e;
  } finally { if (!closed) fs.closeSync(fd); }
}

function writeSaveBytes(fd: number, buf: Uint8Array): void {
  let off = 0;
  /* Test hook (R16.7): simulate a full disk after a partial staging write. */
  if (process.env.EDWIND_FAULT === 'enospc-save') {
    fs.writeSync(fd, buf, 0, buf.length >> 1);
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  }
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

/* REAL is an authorised, canonical destination. Pin its directory one component at a
   time: no subsequent create, link or cleanup looks up the original ancestors. */
export async function writeNewFile(real: string, chunks: Buffer[], beforePublish: () => void): Promise<void> {
  if (process.platform !== 'linux' || !fs.existsSync('/proc/self/fd'))
    throw new FileError('refused_path', 'Saving process output requires Linux directory handles in /proc/self/fd');
  const dir = path.dirname(real);
  const flags = 0o10000000 /* Linux O_PATH */ | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let parent = fs.openSync('/', flags);
  try {
    for (const part of dir.split('/')) {
      if (!part) continue;
      const child = fs.openSync(`/proc/self/fd/${parent}/${part}`, flags);
      fs.closeSync(parent); parent = child;
    }
    const anchor = `/proc/self/fd/${parent}`;
    const checkDir = () => {
      if (canonicalFilePath(anchor) !== dir) throw new FileError('refused_path', 'Process output directory changed');
    };
    checkDir();
    const tmp = `${anchor}/.edwind-pipe-${randomBytes(16).toString('hex')}`;
    const fd = await fs.promises.open(tmp, 'wx', 0o600);
    try {
      try { await fs.promises.writeFile(fd, chunks); await fd.sync(); } finally { await fd.close(); }
      beforePublish();
      checkDir();
      fs.linkSync(tmp, path.join(anchor, path.basename(real)));
    } finally { fs.unlinkSync(tmp); }
  } finally { fs.closeSync(parent); }
}

export function fsyncDir(dir: string): void {
  if (windows) return; // Node cannot open a Windows directory for fsync.
  let fd: number;
  try { fd = fs.openSync(dir, 'r'); } catch (e) { return; }
  try { fs.fsyncSync(fd); } catch (e) { /* some filesystems refuse; the rename is still durable enough */ } finally { fs.closeSync(fd); }
}

/* Write a whole state file atomically (Unix mode 0600; inherited access rules on Windows). */
export function writeAtomic(real: string, data: string | Buffer, durableDir = false): void {
  const dir = path.dirname(real);
  const tmp = path.join(dir, `.${path.basename(real)}.${process.pid}-${randomBytes(4).toString('hex')}~`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    let off = 0; while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
  } catch (e) { try { fs.closeSync(fd); } catch (x) { /* closed */ } try { fs.unlinkSync(tmp); } catch (x) { /* gone */ } throw e; }
  fs.closeSync(fd);
  try { fs.renameSync(tmp, real); } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* gone */ } throw e; }
  if (!durableDir) fsyncDir(dir);
  else {
    const dirFd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  }
}

/* The disk state edwind remembers per file (R8.15, the stat sweep). */
export interface DiskState { mtimeMs: number; size: number; ino: number }
export const diskState = (stat: fs.Stats | null | undefined): DiskState | null => (stat ? { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino } : null);
export const sameDisk = (a: DiskState | null | undefined, b: DiskState | null | undefined): boolean => !!a && !!b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
