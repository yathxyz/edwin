// Files (spec §8.3): bounded, byte-preserving reads, atomic encoded saves, hashes.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { canonicalFilePath, decodePathName, directoryNames, PathError } from './paths.mts';
import { tryExclusiveRename } from './exclusive-rename.mts';
import { textBlocks } from './save-blocks.mts';
import { runSaveAsync, runSaveSync, type SaveSteps } from './save-io.mts';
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
export class SaveRevisionChanged extends FileError {}

export const listedStamp = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.ctimeNs}`;
export function pinListed(real: string, value: unknown, visit = false) {
  const guard = value as { parentIdentity?: unknown; entryRevision?: unknown; referent?: unknown } | null;
  const stale = () => new FileError('refused_path', 'Listed directory changed; refresh Dired');
  if (!guard || typeof guard.parentIdentity !== 'string' || typeof guard.entryRevision !== 'string') throw stale();
  const dir = path.dirname(real), anchored = process.platform === 'linux';
  if (!anchored && !visit) throw new FileError('refused_path', 'This server cannot operate relative to an open directory on this platform');
  const parent = fs.openSync(dir, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const anchor = `/proc/self/fd/${parent}`, entry = anchored ? path.join(anchor, path.basename(real)) : real;
    if (anchored && canonicalFilePath(anchor) !== dir || listedStamp(fs.fstatSync(parent, { bigint: true })) !== guard.parentIdentity) throw stale();
    const recheck = () => {
      if (!anchored && listedStamp(fs.statSync(dir, { bigint: true })) !== guard.parentIdentity ||
          listedStamp(fs.lstatSync(entry, { bigint: true })) !== guard.entryRevision) throw stale();
    };
    recheck();
    const check = (fd: number, follow = true) => {
      recheck();
      if (listedStamp(fs.fstatSync(fd, { bigint: true })) !== (follow ? guard.referent : guard.entryRevision)) throw stale();
    };
    return { entry, recheck, check, close: () => fs.closeSync(parent) };
  } catch (e) { fs.closeSync(parent); throw e; }
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

export interface SaveRevision { parent: string; entry: string | null; content?: string }
export interface DiskFormat { format: EdFileFormat; coding?: EdFileCoding; trailing: boolean; identity: DiskState | null; revision?: SaveRevision; fileIdentity?: string | null }
export interface FileState { disk: DiskFormat; writeCoding?: EdFileCoding; explicitSaveThrough?: number; savedCopy?: { ver: number; hash: string } }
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

const pathHandle = 0o10000000; // Linux O_PATH
function hasDescriptorPaths(): boolean {
  if (process.platform !== 'linux') return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync('/', pathHandle | fs.constants.O_DIRECTORY);
    fs.accessSync(`/proc/self/fd/${fd}/.`, fs.constants.X_OK);
    return fs.statfsSync('/proc/self/fd').type === 0x9fa0; // PROC_SUPER_MAGIC, not a named stand-in
  } catch (e) {
    if (['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM', 'ELOOP', 'EINVAL', 'ENOSYS', 'ENOTSUP'].includes(e.code)) return false;
    throw e;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
export const checkedSaves = hasDescriptorPaths();
const permissions = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}`;
const entryRevision = (s: fs.BigIntStats) => `${permissions(s)}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const emptyDigest = sha256('');
const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY;
const parentKey = (parent: string) => parent.slice(0, parent.indexOf(':', parent.indexOf(':') + 1));

// An empty file may later become write-only in a write/search-only directory.
// Keep a bounded set of read-directory descriptors solely for fsync, not path access.
export class SaveDirectoryHandles {
  // The cache itself holds one reference. A killed buffer's in-flight operation
  // may still be unwinding when shutdown releases the registry.
  private readonly dirs = new Map<string, { fd: number; refs: number }>();
  remember(real: string, revision: SaveRevision | undefined): void {
    if (windows || revision?.content !== emptyDigest) return;
    const key = parentKey(revision.parent);
    if (this.dirs.has(key)) return;
    let fd: number;
    try { fd = fs.openSync(path.dirname(real), dirFlags | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch { return; } // Optional at visit; a save still has to obtain a verified fsync handle.
    try {
      if (permissions(fs.fstatSync(fd, { bigint: true })) !== revision.parent) return;
      if (this.dirs.size === 8) {
        const oldest = [...this.dirs].find(([, dir]) => dir.refs === 1);
        if (!oldest) return; // all eight are pinned by in-flight saves
        fs.closeSync(oldest[1].fd); this.dirs.delete(oldest[0]);
      }
      this.dirs.set(key, { fd, refs: 1 });
    } finally { if (!this.dirs.has(key)) fs.closeSync(fd); }
  }
  acquire(parent: string) {
    const dir = this.dirs.get(parentKey(parent));
    if (dir) dir.refs++;
    return dir;
  }
  close(): void { for (const dir of this.dirs.values()) releaseDirectory(dir); this.dirs.clear(); }
}
function releaseDirectory(dir: { fd: number; refs: number }): void { if (!--dir.refs) fs.closeSync(dir.fd); }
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
export function missingSaveRevision(real: string): SaveRevision | undefined {
  const st = fs.statSync(path.dirname(real), { bigint: true });
  if (st.isDirectory() && st.ino) return { parent: permissions(st), entry: null };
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
      const current = (followSymlink ? fs.statSync : fs.lstatSync)(real, { bigint: true, throwIfNoEntry: false });
      const stable = !!object.ino && object.nlink > 0n && entry === entryRevision(fs.fstatSync(fd, { bigint: true })) &&
        !!current && entry === entryRevision(current);
      const revision = parent && stable && parent === missingSaveRevision(real)?.parent ? { parent, entry, content: sha256(bytes) } : undefined;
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
type DirectoryCheck = (cleanup?: boolean) => void;
type DirectoryUse<T> = (anchor: string, parent: string, check: DirectoryCheck, syncFd?: number) => T;
function withSaveDirectory<T>(real: string, use: DirectoryUse<T>, writable = true): T {
  return runSaveSync(saveDirectory(real, function*(...args) { return use(...args); }, writable));
}
function* saveDirectory<T>(real: string, use: DirectoryUse<SaveSteps<T>>, writable = true, portable = false, sync?: SaveDirectoryHandles | true): SaveSteps<T> {
  const dir = path.dirname(real);
  const visit = function*(anchor: string, stat: fs.BigIntStats): SaveSteps<T> {
    if (!stat.isDirectory() || !stat.ino) throw new FileError('refused_path', `${real}: cannot verify save directory identity`);
    const parent = permissions(stat);
    if (writable && !windows && !(stat.mode & 0o222n)) throw new FileError('refused_path', `${real}: save directory is read-only`);
    const check = (cleanup = false) => {
      const current = fs.statSync(dir, { bigint: true });
      if (canonicalFilePath(anchor) !== dir ||
          (cleanup ? current.dev !== stat.dev || current.ino !== stat.ino : permissions(current) !== parent))
        throw new FileError('refused_path', `${real}: save directory changed`);
      if (writable && !cleanup) fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    };
    check();
    if (!sync || windows) return yield* use(anchor, parent, check);
    const cached = sync === true ? undefined : sync.acquire(parent);
    let fd: number;
    try { fd = cached?.fd ?? fs.openSync(anchor, dirFlags); }
    catch (e) { throw new FileError('refused_path', `${real}: cannot open save directory for sync (${e.code})`); }
    try {
      if (permissions(fs.fstatSync(fd, { bigint: true })) !== parent)
        throw new FileError('refused_path', `${real}: save directory changed before sync`);
      yield { op: 'sync', fd }; // Refuse an unsupported directory sync before publishing.
      check();
      return yield* use(anchor, parent, check, fd);
    } finally { if (cached) releaseDirectory(cached); else fs.closeSync(fd); }
  };
  // Without descriptor paths ordinary saves compare the canonical named parent
  // at each boundary; guarded saves still require pinned operations.
  if (portable) return yield* visit(dir, fs.lstatSync(dir, { bigint: true }));
  if (!checkedSaves) throw new FileError('refused_path', `${real}: cannot verify save authority on this host`);
  const flags = pathHandle | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let fd = fs.openSync('/', flags);
  try {
    for (const part of dir.split('/')) {
      if (!part) continue;
      const child = fs.openSync(`/proc/self/fd/${fd}/${part}`, flags);
      fs.closeSync(fd); fd = child;
    }
    return yield* visit(`/proc/self/fd/${fd}`, fs.fstatSync(fd, { bigint: true }));
  } finally { fs.closeSync(fd); }
}

/* Watcher merges can legitimately incorporate an editor's atomic replacement.
   Never interpret that as consent to changed access rights or link topology. */
export function compatibleSaveAccess(old: SaveRevision | undefined, next: SaveRevision | undefined): boolean {
  if (!old || !next || !old.entry || !next.entry || old.parent !== next.parent) return false;
  const a = old.entry.split(':'), b = next.entry.split(':');
  // dev:ino:mode:uid:gid:nlink:size:mtime:ctime
  return a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && a[5] === b[5] && a[5] === '1';
}

/* A rename by this daemon may change only the name, parent and ctime of an
   accepted file. Its saved byte digest must still pass the next checked save. */
export function movingSaveRevision(from: string, before: SaveRevision | undefined): ((to: string) => SaveRevision | undefined) | undefined {
  if (!before?.entry || missingSaveRevision(from)?.parent !== before.parent) return;
  const st = fs.lstatSync(from, { bigint: true, throwIfNoEntry: false });
  if (!st || entryRevision(st) !== before.entry) return;
  return to => {
    const now = fs.lstatSync(to, { bigint: true, throwIfNoEntry: false });
    if (now && permissions(now) === permissions(st) && now.size === st.size && now.nlink === st.nlink && now.mtimeNs === st.mtimeNs)
      return { parent: missingSaveRevision(to)!.parent, entry: entryRevision(now), content: before.content };
  };
}

export function visitedEntryKey(real: string): string | null {
  return withSaveDirectory(real, (anchor, _parent, check) => {
    const key = tangleEntryKey(path.join(anchor, path.basename(real)));
    check();
    return key;
  }, false);
}

function exactExportLeaf(real: string, anchor: string, exists: boolean): void {
  const leaf = path.basename(real), fold = globalThis.EdBabelCore.missingTangleKey;
  const wanted = fold(leaf);
  let exact = false;
  for (const raw of directoryNames(anchor)) {
    const name = decodePathName(raw);
    if (name === leaf) exact = true;
    else if (name !== null && fold(name) === wanted)
      throw new FileError('refused_path', `${real}: ambiguous case or spelling of export target`);
  }
  if (exists && !exact) throw new FileError('refused_path', `${real}: cannot verify exact export target spelling`);
}

function exportPermissions(real: string, st: fs.BigIntStats): void {
  if (!st.isFile() || st.nlink !== 1n || !(st.mode & 0o222n) || (st.mode & 0o6002n))
    throw new FileError('refused_path', `${real}: export target is linked, read-only or has unsafe permissions`);
}

/* A requested output has write authority before it is opened as a buffer. Check
   permissions and exclusions on the no-follow descriptor before reading any bytes. */
export function readExportTarget(real: string, options: TextReadOptions): TextFile {
  return withSaveDirectory(real, (anchor, parent, checkDir) => {
    const target = path.join(anchor, path.basename(real));
    exactExportLeaf(real, anchor, true);
    const r = readText(target, { ...options, check(fd) {
      exportPermissions(real, fs.fstatSync(fd, { bigint: true }));
      fs.accessSync(`/proc/self/fd/${fd}`, fs.constants.W_OK);
      checkDir();
      options.check?.(fd);
    } });
    checkedEntry(real, target, parent, r.disk.revision, 'export');
    exactExportLeaf(real, anchor, true);
    checkDir();
    return r;
  });
}

type SaveKind = 'ordinary' | 'automatic' | 'guarded' | 'export' | 'save-as' | 'guarded-save-as';
const portableSave = (kind: SaveKind) => !checkedSaves && (kind === 'ordinary' || kind === 'automatic' || kind === 'save-as');
const ownerWriteOnlyEmpty = (st: fs.BigIntStats) => !windows && st.isFile() && st.size === 0n && st.nlink === 1n &&
  (st.mode & 0o7777n) === 0o200n && st.uid === BigInt(process.geteuid!());
// Explicit ordinary save only: the sole possible bytes of this unchanged empty
// inode are known without opening it for read. Only a narrowing to owner-write
// (and possibly a narrowing on the same parent) can change the accepted metadata.
function writeOnlyEmpty(target: string, parent: string, before: SaveRevision | undefined): SaveRevision | undefined {
  if (windows || !before?.entry || before.content !== emptyDigest) return before;
  const st = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!st || !ownerWriteOnlyEmpty(st)) return before;
  const entry = entryRevision(st);
  if (entry === before.entry && parent === before.parent) return before;
  const old = before.entry.split(':'), next = entry.split(':');
  const narrowed = (a: string[], b: string[]) => {
    const from = Number(a[2]), to = Number(b[2]);
    return a[0] === b[0] && a[1] === b[1] && a[3] === b[3] && a[4] === b[4] &&
      ((from ^ to) & ~0o777) === 0 && (from & to) === to;
  };
  if (narrowed(old, next) && old[5] === '1' && old[6] === '0' && old[7] === next[7] &&
      narrowed(before.parent.split(':'), parent.split(':')))
    return { parent, entry, content: emptyDigest };
  return before;
}
function checkedEntry(real: string, target: string, parent: string, expected: SaveRevision | undefined, kind: SaveKind) {
  const fail = (reason: string): never => { throw new FileError('refused_path', `${real}: ${reason}; disk contents kept`); };
  const changed = (reason = 'changed on disk since it was read'): never => {
    throw new SaveRevisionChanged('refused_path', `${real}: ${reason}; disk contents kept`);
  };
  if (!expected || expected.parent !== parent) return fail('save directory or accepted disk baseline could not be verified');
  let st: fs.BigIntStats | undefined;
  try { st = fs.lstatSync(target, { bigint: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!st) {
    if (expected.entry !== null) return changed('deleted on disk');
    return undefined;
  }
  if (!st.isFile()) return fail('a link or non-regular file occupies the save target');
  if (!st.ino || st.nlink < 1n) return fail('cannot verify file identity or link count');
  if (kind !== 'ordinary' && kind !== 'save-as' && st.nlink !== 1n) return fail('ambiguous writers for the same file (hard-linked target)');
  if (!(st.mode & 0o222n)) return fail('file is read-only on disk');
  if (kind === 'export') exportPermissions(real, st);
  if (entryRevision(st) !== expected.entry) return changed();
  // A non-truncating writable open checks the actual file's access (including
  // Windows ACL enforcement), not merely permission to rename its directory entry.
  const flags = checkedSaves ? pathHandle | fs.constants.O_NOFOLLOW : fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOCTTY ?? 0);
  const handle = fs.openSync(target, flags);
  try {
    if (entryRevision(fs.fstatSync(handle, { bigint: true })) !== expected.entry) return changed();
    if (checkedSaves) fs.accessSync(`/proc/self/fd/${handle}`, fs.constants.W_OK);
  } finally { fs.closeSync(handle); }
  return st;
}

// Bound each read (including the EOF probe) and each hash update. Both the
// descriptor and its accepted entry remain pinned across asynchronous reads.
function* matchesBytes(fd: number, size: number, expected: string): SaveSteps<boolean> {
  const hash = createHash('sha256'), buf = Buffer.allocUnsafe(Math.min(size + 1, 256 * 1024));
  for (let pos = 0;;) {
    const n = yield { op: 'read', fd, buf, off: 0, len: Math.min(buf.length, size - pos + 1), pos };
    if (!n) return pos === size && hash.digest('hex') === expected;
    pos += n;
    if (pos > size) return false;
    hash.update(n === buf.length ? buf : buf.subarray(0, n));
  }
}
function* verifyContent(real: string, target: string, st: fs.BigIntStats | undefined, expected: SaveRevision | undefined, kind: SaveKind): SaveSteps<void> {
  if (!st || (kind === 'ordinary' && expected?.content === emptyDigest && ownerWriteOnlyEmpty(st))) return;
  if (!expected?.content) throw new FileError('refused_path', `${real}: cannot verify disk content; disk contents kept`);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const current = () => entryRevision(fs.fstatSync(fd, { bigint: true }));
    if (current() !== expected.entry || !(yield* matchesBytes(fd, Number(st.size), expected.content)) ||
        current() !== expected.entry || entryRevision(fs.lstatSync(target, { bigint: true })) !== expected.entry)
      throw new SaveRevisionChanged('refused_path', `${real}: changed on disk since it was read; disk contents kept`);
  } finally { fs.closeSync(fd); }
}

function* verifyRevision(real: string, revision: SaveRevision | undefined, kind: SaveKind): SaveSteps<void> {
  yield* saveDirectory(real, function*(anchor, parent, checkDir) {
    const target = path.join(anchor, path.basename(real));
    yield* verifyContent(real, target, checkedEntry(real, target, parent, revision, kind), revision, kind);
    if (kind === 'export') exactExportLeaf(real, anchor, !!revision?.entry);
    checkDir();
  }, true, portableSave(kind));
}
export function checkOrdinarySaveRevision(real: string, revision: SaveRevision | undefined): void {
  runSaveSync(verifyRevision(real, revision, 'ordinary'));
}
export function checkSaveRevision(real: string, revision: SaveRevision | undefined, exactLeaf = false): void {
  runSaveSync(verifyRevision(real, revision, exactLeaf ? 'export' : 'guarded'));
}
export function checkSaveRevisionAsync(real: string, revision: SaveRevision | undefined, kind: SaveKind): Promise<void> {
  return runSaveAsync(verifyRevision(real, revision, kind));
}

/* Write TEXT to REAL atomically (R8.7): fsync a temp file in the same directory, then rename.
   Preserve Unix mode bits (new files 0600) and fsync the directory on Unix; on Windows the
   temp file inherits the directory's ACL. Returns bytes written and a hash of the buffer text.
   Throws the fs error (ENOSPC among them) with nothing half-written. */
export interface Saved { bytes: number; stat: fs.Stats; hash: string; trailing: boolean; revision: SaveRevision & { entry: string; content: string } }
export class SaveCommittedError extends Error {}

/* Use a private Unix directory whenever restoring the final mode or uid would
   expose the staged bytes. Windows sibling files inherit the containing directory's ACL. */
function* withSaveStage<T>(real: string, anchor: string, checkParent: DirectoryCheck, direct: boolean, use: (stage: string, check: DirectoryCheck, group: bigint | undefined, fd: number, syncFd?: number) => SaveSteps<T>): SaveSteps<T> {
  let name: string;
  const destinationLeaf = path.basename(real).toLowerCase();
  if (!checkedSaves) checkParent();
  for (;;) {
    const leaf = `.edwind-save-${randomBytes(16).toString('hex')}`;
    if (leaf === destinationLeaf) continue;
    name = path.join(anchor, leaf);
    if (direct) {
      let fd: number;
      try { fd = fs.openSync(name, 'wx+', 0o600); } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
      return yield* use(name, checkParent, undefined, fd);
    }
    try { fs.mkdirSync(name, 0o700); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const st = fs.lstatSync(name, { bigint: true });
  // Capture identity immediately after mkdir, before inspecting mode or opening
  // the directory. Never remove an entry without a usable owned identity.
  if (!st.isDirectory() || !st.ino || st.uid !== BigInt(process.geteuid!()))
    throw new FileError('refused_path', `${real}: cannot verify staging directory`);
  let fd: number | undefined;
  const binding = (cleanup = false) => {
    if (!checkedSaves) checkParent(cleanup);
    const named = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!named || named.ino !== st.ino || named.dev !== st.dev || (fd === undefined && named.ctimeNs !== st.ctimeNs))
      throw new FileError('refused_path', `${real}: staging directory moved`);
    return named;
  };
  try {
    if (!checkedSaves) checkParent();
    fd = fs.openSync(name, (checkedSaves ? pathHandle : fs.constants.O_RDONLY) | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const dir = checkedSaves ? `/proc/self/fd/${fd}` : name;
    if (permissions(fs.fstatSync(fd, { bigint: true })) !== permissions(st))
      throw new FileError('refused_path', `${real}: staging directory changed`);
    if (st.mode & 0o077n) throw new FileError('refused_path', `${real}: cannot verify staging directory privacy`);
    if ((st.mode & 0o700n) !== 0o700n) {
      const mode = Number(st.mode & 0o2000n) | 0o700;
      if (checkedSaves) fs.chmodSync(dir, mode); else fs.fchmodSync(fd, mode);
    }
    const check = (cleanup = false) => {
      const current = binding(cleanup);
      if (!cleanup && (current.uid !== st.uid || (current.mode & 0o777n) !== 0o700n))
        throw new FileError('refused_path', `${real}: staging directory is not private`);
    };
    check();
    const stage = path.join(dir, 'data');
    // O_PATH cannot fsync. Open and test the read handle before publication;
    // with named portable paths fd is already the verified read handle.
    const syncFd = checkedSaves ? fs.openSync(dir, dirFlags) : fd;
    try {
      yield { op: 'sync', fd: syncFd };
      check(); checkParent();
      return yield* use(stage, check, st.gid, fs.openSync(stage, 'wx+', 0o600), syncFd);
    } finally { if (syncFd !== fd) fs.closeSync(syncFd); }
  } finally {
    // Keep an opened directory pinned through the identity check and removal.
    try { binding(true); fs.rmdirSync(name); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
}

type SaveText = string | readonly string[];
function* stageText(fd: number, text: SaveText, format: EdFileFormat, append: boolean): SaveSteps<{ bytes: number; hash: string; content: string }> {
  const content = createHash('sha256');
  // With unadorned UTF-8 the disk bytes already are the text hash input.
  const hash = format.encoding === 'utf-8' && !format.bom && format.eol === 'lf' ? null : createHash('sha256');
  const bodyFormat = format.bom ? { ...format, bom: false } : format;
  let bytes = 0, first = true;
  function* write(block: string): SaveSteps<void> {
    const buf = globalThis.EdFileCodec.encode(block, first ? format : bodyFormat);
    first = false;
    if (process.env.EDWIND_FAULT === 'enospc-save') {
      yield { op: 'write', fd, buf, off: 0, len: buf.length >> 1, pos: bytes };
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    }
    for (let off = 0; off < buf.length;) {
      const n = yield { op: 'write', fd, buf, off, len: buf.length - off, pos: bytes + off };
      if (!n) throw new Error('incomplete staging write');
      off += n;
    }
    bytes += buf.length;
    content.update(buf);
  }
  for (const block of textBlocks(typeof text === 'string' ? [text] : text)) { hash?.update(block); yield* write(block); }
  const textHash = hash?.digest('hex') ?? (append ? content.copy().digest('hex') : undefined);
  if (append || first) yield* write(append ? '\n' : ''); // even an empty file may carry a BOM
  const digest = content.digest('hex');
  return { bytes, hash: textHash ?? digest, content: digest };
}

function* atomicSave(real: string, text: SaveText, format: EdFileFormat, before: DiskFormat, checkAuthority?: () => void, kind: SaveKind = checkAuthority ? 'guarded' : 'ordinary', sync?: SaveDirectoryHandles, published?: (stat: fs.Stats) => void): SaveSteps<Saved> {
  let committed = false;
  // Save-as also commits a buffer version. Its publication tail must not
  // yield to another daemon writer after the final authority check.
  const saveAs = kind === 'save-as' || kind === 'guarded-save-as';
  try { return yield* saveDirectory(real, function*(anchor, parent, checkDir, syncFd) {
    const target = path.join(anchor, path.basename(real));
    const expected = kind === 'ordinary' ? writeOnlyEmpty(target, parent, before.revision) : before.revision;
    const check = () => {
      if (!checkedSaves) checkDir();
      return checkedEntry(real, target, parent, expected, kind);
    };
    if (kind === 'export') exactExportLeaf(real, anchor, !!expected?.entry);
    const existing = check(), mode = existing ? Number(existing.mode & 0o7777n) : 0o600 & ~process.umask();
    const last = typeof text === 'string' ? text : text.at(-1) ?? '';
    const append = (existing?.size ? before.trailing : true) && !!last.length && !last.endsWith('\n');
    // Without O_PATH an owner-restricting umask can prevent opening a new directory.
    // A portable Unix stage can remain a private sibling if even its final uid/mode are private.
    const direct = windows || (!checkedSaves && !(mode & 0o077) && (!existing || existing.uid === BigInt(process.geteuid!())));
    const saved = yield* withSaveStage(real, anchor, checkDir, direct, function*(stage, checkStageDir, group, fd, stageSyncFd) {
      try {
        const owner = fs.fstatSync(fd, { bigint: true });
        const uid = existing?.uid ?? (windows ? owner.uid : BigInt(process.geteuid!())), gid = existing?.gid ?? group ?? owner.gid;
        try {
          if (!checkedSaves) {
            if (direct && !windows && (owner.uid !== uid || (owner.mode & 0o077n)))
              throw new FileError('refused_path', `${real}: staging file is not private`);
            checkStageDir();
            if (!existing) check(); // the stage must not itself occupy a filesystem alias of the new name
            if (!owner.ino || owner.nlink !== 1n || entryRevision(owner) !== entryRevision(fs.lstatSync(stage, { bigint: true })))
              throw new FileError('refused_path', `${real}: cannot verify staging entry`);
          }
          const encoded = yield* stageText(fd, text, format, append);
          checkStageDir();
          if (!windows) {
            if (owner.uid !== uid || owner.gid !== gid) fs.fchownSync(fd, Number(uid), Number(gid));
            fs.fchmodSync(fd, mode);
          }
          yield { op: 'sync', fd };
          if (windows) {
            // Windows can finalize the write timestamp when its writable handle
            // closes. Keep a verified read handle to the same inode through rename.
            checkStageDir();
            const reader = fs.openSync(stage, 'r');
            const writer = fd; fd = reader;
            try {
              const s = fs.fstatSync(reader, { bigint: true });
              if (!s.isFile() || s.dev !== owner.dev || s.ino !== owner.ino)
                throw new FileError('refused_path', `${real}: staging file changed`);
            } finally { fs.closeSync(writer); }
          }
          const staged = fs.fstatSync(fd, { bigint: true });
          const intendedMode = windows && !existing ? Number(owner.mode & 0o7777n) : mode;
          if (staged.uid !== uid || staged.gid !== gid || Number(staged.mode & 0o7777n) !== intendedMode)
            throw new FileError('refused_path', `${real}: could not establish staging permissions`);
          const verify = function*(s: fs.BigIntStats): SaveSteps<void> {
            if (s.nlink !== 1n || s.size !== BigInt(encoded.bytes) || !(yield* matchesBytes(fd, encoded.bytes, encoded.content)))
              throw new FileError('refused_path', `${real}: staging file changed`);
          };
          yield* verify(staged);
          yield* verifyContent(real, target, check(), expected, kind);
          checkAuthority?.();
          checkDir();
          checkStageDir();
          if (kind === 'export') exactExportLeaf(real, anchor, !!existing);
          check();
          if (entryRevision(fs.lstatSync(stage, { bigint: true })) !== entryRevision(staged))
            throw new FileError('refused_path', `${real}: staging file changed`);
          // POSIX rename has no expected-inode predicate. Another process can still
          // change an existing entry between the final comparison and rename.
          let linked = false;
          if (existing) fs.renameSync(stage, target);
          else if (!tryExclusiveRename(stage, target)) { fs.linkSync(stage, target); linked = true; }
          committed = true;
          if (windows && linked) {
            // NTFS can finish updating link metadata when the handle opened by
            // the removed name closes. Pin the published name before retiring
            // the stage handle, so nlink/ctime below describe the surviving link.
            const stageFd = fd;
            fd = fs.openSync(target, 'r');
            try {
              const s = fs.fstatSync(fd, { bigint: true });
              if (!s.isFile() || s.dev !== owner.dev || s.ino !== owner.ino)
                throw new Error('published hard link is not the staging file');
            } finally { fs.closeSync(stageFd); }
          }
          if (linked) {
            if (!checkedSaves) checkStageDir();
            const link = fs.lstatSync(stage, { bigint: true });
            if (link.dev !== owner.dev || link.ino !== owner.ino) throw new Error('staging entry changed after linking');
            fs.unlinkSync(stage);
          }
          if (!saveAs) published?.(fs.fstatSync(fd));
          if (stageSyncFd !== undefined) {
            if (saveAs) fs.fsyncSync(stageSyncFd);
            else yield { op: 'sync', fd: stageSyncFd };
          }
          const result = fs.fstatSync(fd, { bigint: true }), entry = entryRevision(result);
          if (result.nlink !== 1n || result.size !== staged.size || result.mtimeNs !== staged.mtimeNs ||
              permissions(staged) !== permissions(result))
            throw new Error(`could not verify the written entry (staged ${entryRevision(staged)}, published handle ${entry})`);
          // Rename/link necessarily changes ctime. Verify the bytes before accepting that
          // new metadata, rather than pairing another writer's content with our digest.
          if (saveAs) runSaveSync(verify(result));
          else yield* verify(result);
          return { bytes: encoded.bytes, stat: fs.fstatSync(fd), hash: encoded.hash, trailing: !encoded.bytes || append || last.endsWith('\n'),
            revision: { parent, entry, content: encoded.content } };
        } finally {
          if (!checkedSaves) checkStageDir(true);
          const current = fs.lstatSync(stage, { bigint: true, throwIfNoEntry: false });
          if (current && current.ino === owner.ino && current.dev === owner.dev) fs.unlinkSync(stage);
        }
      } finally { fs.closeSync(fd); }
    });
    checkDir();
    if (!windows) {
      if (saveAs) fs.fsyncSync(syncFd!);
      else yield { op: 'sync', fd: syncFd! };
    }
    checkDir();
    const named = entryRevision(fs.lstatSync(target, { bigint: true }));
    if (named !== saved.revision.entry)
      throw new Error(`could not verify the written entry (published handle ${saved.revision.entry}, final name ${named})`);
    if (saveAs) published?.(saved.stat);
    return saved;
  }, true, portableSave(kind), sync ?? true); } catch (e) {
    if (committed) throw new SaveCommittedError(`${real}: file written; durability or final state unconfirmed (${e.message}); revert to reconcile`, { cause: e });
    throw e;
  }
}

export function saveAtomic(...args: Parameters<typeof atomicSave>): Saved { return runSaveSync(atomicSave(...args)); }
export function saveAtomicAsync(...args: Parameters<typeof atomicSave>): Promise<Saved> { return runSaveAsync(atomicSave(...args)); }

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
