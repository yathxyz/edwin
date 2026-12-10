// Files (spec §8.3): bounded, byte-preserving reads, atomic encoded saves, hashes.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { canonicalFilePath, decodePathName, directoryNames, PathError } from './paths.mts';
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

const linux = process.platform === 'linux';
export const checkedSaves = linux && fs.existsSync('/proc/self/fd');
const permissions = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}`;
const entryRevision = (s: fs.BigIntStats) => `${permissions(s)}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const emptyDigest = sha256('');
const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY;
const parentKey = (parent: string) => parent.slice(0, parent.indexOf(':', parent.indexOf(':') + 1));

// An empty file may later become write-only in a write/search-only directory.
// Keep a bounded set of read-directory descriptors solely for fsync, not path access.
export class SaveDirectoryHandles {
  private readonly dirs = new Map<string, number>();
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
        const oldest = this.dirs.keys().next().value!;
        fs.closeSync(this.dirs.get(oldest)!); this.dirs.delete(oldest);
      }
      this.dirs.set(key, fd);
    } finally { if (!this.dirs.has(key)) fs.closeSync(fd); }
  }
  get(parent: string): number | undefined { return this.dirs.get(parentKey(parent)); }
  close(): void { for (const fd of this.dirs.values()) fs.closeSync(fd); this.dirs.clear(); }
}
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
const pathHandle = 0o10000000; // Linux O_PATH
function withSaveDirectory<T>(real: string, use: (anchor: string, parent: string, check: () => void, syncFd?: number) => T, writable = true, portable = false, sync?: SaveDirectoryHandles | true): T {
  const dir = path.dirname(real);
  const visit = (anchor: string, stat: fs.BigIntStats) => {
    if (!stat.isDirectory() || !stat.ino) throw new FileError('refused_path', `${real}: cannot verify save directory identity`);
    const parent = permissions(stat);
    if (writable && !windows && !(stat.mode & 0o222n)) throw new FileError('refused_path', `${real}: save directory is read-only`);
    const check = () => {
      if (canonicalFilePath(anchor) !== dir || permissions(fs.statSync(dir, { bigint: true })) !== parent)
        throw new FileError('refused_path', `${real}: save directory changed`);
      if (writable) fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    };
    check();
    if (!sync || windows) return use(anchor, parent, check);
    const cached = sync === true ? undefined : sync.get(parent);
    let fd: number;
    try { fd = cached ?? fs.openSync(anchor, dirFlags); }
    catch (e) { throw new FileError('refused_path', `${real}: cannot open save directory for sync (${e.code})`); }
    try {
      if (permissions(fs.fstatSync(fd, { bigint: true })) !== parent)
        throw new FileError('refused_path', `${real}: save directory changed before sync`);
      return use(anchor, parent, check, fd);
    } finally { if (cached === undefined) fs.closeSync(fd); }
  };
  // Ordinary saves on non-Linux hosts compare the canonical named parent at
  // each boundary; unlike the Linux branch this cannot pin operations to it.
  if (portable) return visit(dir, fs.lstatSync(dir, { bigint: true }));
  if (!checkedSaves) throw new FileError('refused_path', `${real}: cannot verify save authority on this host`);
  const flags = pathHandle | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let fd = fs.openSync('/', flags);
  try {
    for (const part of dir.split('/')) {
      if (!part) continue;
      const child = fs.openSync(`/proc/self/fd/${fd}/${part}`, flags);
      fs.closeSync(fd); fd = child;
    }
    return visit(`/proc/self/fd/${fd}`, fs.fstatSync(fd, { bigint: true }));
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
    checkedEntry(real, target, parent, r.disk.revision, false, 'export');
    exactExportLeaf(real, anchor, true);
    checkDir();
    return r;
  });
}

type SaveKind = 'ordinary' | 'automatic' | 'guarded' | 'export';
const portableSave = (kind: SaveKind) => !linux && (kind === 'ordinary' || kind === 'automatic');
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
function checkedEntry(real: string, target: string, parent: string, expected: SaveRevision | undefined, content: boolean, kind: SaveKind) {
  const fail = (reason: string): never => { throw new FileError('refused_path', `${real}: ${reason}; disk contents kept`); };
  if (!expected || expected.parent !== parent) return fail('save directory or accepted disk baseline could not be verified');
  let st: fs.BigIntStats | undefined;
  try { st = fs.lstatSync(target, { bigint: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!st) {
    if (expected.entry !== null) return fail('deleted on disk');
    return undefined;
  }
  if (!st.isFile()) return fail('a link or non-regular file occupies the save target');
  if (!st.ino || st.nlink < 1n) return fail('cannot verify file identity or link count');
  if (kind !== 'ordinary' && st.nlink !== 1n) return fail('ambiguous writers for the same file (hard-linked target)');
  if (!(st.mode & 0o222n)) return fail('file is read-only on disk');
  if (kind === 'export') exportPermissions(real, st);
  if (entryRevision(st) !== expected.entry) return fail('changed on disk since it was read');
  // A non-truncating writable open checks the actual file's access (including
  // Windows ACL enforcement), not merely permission to rename its directory entry.
  const flags = linux ? pathHandle | fs.constants.O_NOFOLLOW : fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOCTTY ?? 0);
  const handle = fs.openSync(target, flags);
  try {
    if (entryRevision(fs.fstatSync(handle, { bigint: true })) !== expected.entry) return fail('changed on disk since it was read');
    if (linux) fs.accessSync(`/proc/self/fd/${handle}`, fs.constants.W_OK);
  } finally { fs.closeSync(handle); }
  if (kind === 'ordinary' && expected.content === emptyDigest && ownerWriteOnlyEmpty(st)) return st;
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

function verifyRevision(real: string, revision: SaveRevision | undefined, kind: SaveKind): void {
  withSaveDirectory(real, (anchor, parent, checkDir) => {
    checkedEntry(real, path.join(anchor, path.basename(real)), parent, revision, true, kind);
    if (kind === 'export') exactExportLeaf(real, anchor, !!revision?.entry);
    checkDir();
  }, true, portableSave(kind));
}
export function checkOrdinarySaveRevision(real: string, revision: SaveRevision | undefined): void {
  verifyRevision(real, revision, 'ordinary');
}
export function checkSaveRevision(real: string, revision: SaveRevision | undefined, exactLeaf = false): void {
  verifyRevision(real, revision, exactLeaf ? 'export' : 'guarded');
}

/* Write TEXT to REAL atomically (R8.7): fsync a temp file in the same directory, then rename.
   Preserve Unix mode bits (new files 0600) and fsync the directory on Unix; on Windows the
   temp file inherits the directory's ACL. Returns bytes written and a hash of the buffer text.
   Throws the fs error (ENOSPC among them) with nothing half-written. */
export interface Saved { bytes: number; stat: fs.Stats; hash: string; trailing: boolean; revision: SaveRevision & { entry: string; content: string } }
export class SaveCommittedError extends Error {}

function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/* Use a private Unix directory whenever restoring the final mode or uid would
   expose the staged bytes. Windows sibling files inherit the containing directory's ACL. */
function withSaveStage<T>(real: string, anchor: string, checkParent: () => void, direct: boolean, use: (stage: string, dir: string, check: () => void, group: bigint | undefined, fd: number) => T): T {
  let name: string;
  const destinationLeaf = path.basename(real).toLowerCase();
  if (!linux) checkParent();
  for (;;) {
    const leaf = `.edwind-save-${randomBytes(16).toString('hex')}`;
    if (leaf === destinationLeaf) continue;
    name = path.join(anchor, leaf);
    if (direct) {
      let fd: number;
      try { fd = fs.openSync(name, 'wx+', 0o600); } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
      return use(name, anchor, checkParent, undefined, fd);
    }
    try { fs.mkdirSync(name, 0o700); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!linux) checkParent();
  const st = fs.lstatSync(name, { bigint: true });
  if (!st.isDirectory() || !st.ino || st.uid !== BigInt(process.geteuid!()) || (st.mode & 0o077n))
    throw new FileError('refused_path', `${real}: cannot verify staging directory`);
  const binding = () => {
    if (!linux) checkParent();
    const named = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!named || named.ino !== st.ino || named.dev !== st.dev)
      throw new FileError('refused_path', `${real}: staging directory moved`);
    return named;
  };
  try {
    const fd = fs.openSync(name, (linux ? pathHandle : fs.constants.O_RDONLY) | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const dir = linux ? `/proc/self/fd/${fd}` : name;
      if (permissions(fs.fstatSync(fd, { bigint: true })) !== permissions(st))
        throw new FileError('refused_path', `${real}: staging directory changed`);
      if ((st.mode & 0o700n) !== 0o700n) {
        const mode = Number(st.mode & 0o2000n) | 0o700;
        if (linux) fs.chmodSync(dir, mode); else fs.fchmodSync(fd, mode);
      }
      const check = () => {
        const current = binding();
        if (current.uid !== st.uid || (current.mode & 0o777n) !== 0o700n)
          throw new FileError('refused_path', `${real}: staging directory is not private`);
      };
      check();
      const stage = path.join(dir, 'data');
      return use(stage, dir, check, st.gid, fs.openSync(stage, 'wx+', 0o600));
    } finally { fs.closeSync(fd); }
  } finally { binding(); fs.rmdirSync(name); }
}

function verifyBytes(fd: number, bytes: Uint8Array, staged: fs.BigIntStats, chunk: Buffer): void {
  if (staged.size !== BigInt(bytes.length) || staged.nlink !== 1n)
    throw new FileError('refused_path', 'staging file changed');
  for (let pos = 0; pos < bytes.length;) {
    const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, bytes.length - pos), pos);
    if (!n || chunk.compare(bytes, pos, pos + n, 0, n) !== 0) throw new FileError('refused_path', 'staging file changed');
    pos += n;
  }
}

export function saveAtomic(real: string, text: string, format: EdFileFormat, before: DiskFormat, checkAuthority?: () => void, kind: SaveKind = checkAuthority ? 'guarded' : 'ordinary', sync?: SaveDirectoryHandles): Saved {
  let committed = false;
  try { return withSaveDirectory(real, (anchor, parent, checkDir, syncFd) => {
    const target = path.join(anchor, path.basename(real));
    const expected = kind === 'ordinary' ? writeOnlyEmpty(target, parent, before.revision) : before.revision;
    const check = (content: boolean) => {
      if (!linux) checkDir();
      return checkedEntry(real, target, parent, expected, content, kind);
    };
    if (kind === 'export') exactExportLeaf(real, anchor, !!expected?.entry);
    const existing = check(false), mode = existing ? Number(existing.mode & 0o7777n) : 0o600 & ~process.umask();
    const append = (existing?.size ? before.trailing : true) && text.length > 0 && !text.endsWith('\n');
    const bytes = globalThis.EdFileCodec.encode(append ? text + '\n' : text, format);
    // Without O_PATH an owner-restricting umask can prevent opening a new directory.
    // A portable Unix stage can remain a private sibling if even its final uid/mode are private.
    const direct = windows || (!linux && !(mode & 0o077) && (!existing || existing.uid === BigInt(process.geteuid!())));
    const saved = withSaveStage(real, anchor, checkDir, direct, (stage, dir, checkStageDir, group, fd) => {
      try {
        const owner = fs.fstatSync(fd, { bigint: true });
        const uid = existing?.uid ?? (windows ? owner.uid : BigInt(process.geteuid!())), gid = existing?.gid ?? group ?? owner.gid;
        try {
          if (!linux) {
            if (direct && !windows && (owner.uid !== uid || (owner.mode & 0o077n)))
              throw new FileError('refused_path', `${real}: staging file is not private`);
            checkStageDir();
            if (!existing) check(false); // the stage must not itself occupy a filesystem alias of the new name
            if (!owner.ino || owner.nlink !== 1n || entryRevision(owner) !== entryRevision(fs.lstatSync(stage, { bigint: true })))
              throw new FileError('refused_path', `${real}: cannot verify staging entry`);
          }
          writeSaveBytes(fd, bytes);
          checkStageDir();
          if (!windows) {
            if (owner.uid !== uid || owner.gid !== gid) fs.fchownSync(fd, Number(uid), Number(gid));
            fs.fchmodSync(fd, mode);
          }
          fs.fsyncSync(fd);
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
          const chunk = Buffer.allocUnsafe(Math.min(bytes.length, 64 * 1024));
          verifyBytes(fd, bytes, staged, chunk);
          check(true);
          checkAuthority?.();
          checkDir();
          checkStageDir();
          if (kind === 'export') exactExportLeaf(real, anchor, !!existing);
          check(false);
          if (entryRevision(fs.lstatSync(stage, { bigint: true })) !== entryRevision(staged))
            throw new FileError('refused_path', `${real}: staging file changed`);
          // POSIX rename has no expected-inode predicate. Another process can still
          // change an existing entry between the final comparison and rename.
          if (existing) fs.renameSync(stage, target); else fs.linkSync(stage, target);
          committed = true;
          if (!existing) {
            if (!linux) checkStageDir();
            const link = fs.lstatSync(stage, { bigint: true });
            if (link.dev !== owner.dev || link.ino !== owner.ino) throw new Error('staging entry changed after linking');
            fs.unlinkSync(stage);
          }
          if (!windows && !direct) syncDirectory(dir);
          const result = fs.fstatSync(fd, { bigint: true }), entry = entryRevision(result);
          if (result.nlink !== 1n || result.size !== staged.size || result.mtimeNs !== staged.mtimeNs ||
              permissions(staged) !== permissions(result))
            throw new Error('could not verify the written entry');
          // Rename/link necessarily changes ctime. Verify the bytes before accepting that
          // new metadata, rather than pairing another writer's content with our digest.
          verifyBytes(fd, bytes, result, chunk);
          return { bytes: bytes.length, stat: fs.fstatSync(fd), hash: sha256(text), trailing: !bytes.length || append || text.endsWith('\n'),
            revision: { parent, entry, content: sha256(bytes) } };
        } finally {
          if (!linux) checkStageDir();
          const current = fs.lstatSync(stage, { bigint: true, throwIfNoEntry: false });
          if (current && current.ino === owner.ino && current.dev === owner.dev) fs.unlinkSync(stage);
        }
      } finally { fs.closeSync(fd); }
    });
    checkDir();
    if (!windows) fs.fsyncSync(syncFd!);
    checkDir();
    if (entryRevision(fs.lstatSync(target, { bigint: true })) !== saved.revision.entry)
      throw new Error('could not verify the written entry');
    return saved;
  }, true, portableSave(kind), sync ?? true); } catch (e) {
    if (committed) throw new SaveCommittedError(`${real}: file written; durability or final state unconfirmed (${e.message}); revert to reconcile`, { cause: e });
    throw e;
  }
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
