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

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export interface DiskFormat { format: EdFileFormat; coding?: EdFileCoding; trailing: boolean; identity: DiskState | null }
export interface FileState { disk: DiskFormat; writeCoding?: EdFileCoding }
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
export function readText(real: string, { limit, coding, known, check, followSymlink }: TextReadOptions = {}): TextFile {
  const cap = limit ?? BIG;
  const exceeded = () => new FileError('refused_path', `${real}: file exceeds the ${limit === undefined ? `${BIG >> 20} MiB` : 'layout'} read limit`);
  try {
    return withRegularRead(real, (fd, stat) => {
      check?.(fd);
      if (stat.size > cap) throw exceeded();
      const identity = diskState(stat);
      const selected = coding ?? (known && sameDisk(identity, known.identity) ? known.coding : undefined);
      const bytes = readAtMost(fd, stat.size, cap, exceeded);
      const { text, ...format } = globalThis.EdFileCodec.decode(bytes, selected);
      return { text, disk: { format, coding: selected, trailing: !bytes.length || text.endsWith('\n'), identity }, bytes: bytes.length };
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

/* Write TEXT to REAL atomically (R8.7): fsync a temp file in the same directory, then rename.
   Preserve Unix mode bits (new files 0600) and fsync the directory on Unix; on Windows the
   temp file inherits the directory's ACL. Returns bytes written and a hash of the buffer text.
   Throws the fs error (ENOSPC among them) with nothing half-written. */
export interface Saved { bytes: number; stat: fs.Stats; hash: string; trailing: boolean }
export function saveAtomic(real: string, text: string, format: EdFileFormat, before: DiskFormat): Saved {
  const dir = path.dirname(real);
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
  try {
    let off = 0;
    /* Test hook (R16.7): EDWIND_FAULT=enospc-save makes the disk fill half way through the write. */
    if (process.env.EDWIND_FAULT === 'enospc-save') { fs.writeSync(fd, buf, 0, buf.length >> 1); throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); }
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
    if (existing && !windows) fs.fchmodSync(fd, existing.mode & 0o7777);
  } catch (e) {
    try { fs.closeSync(fd); } catch (x) { /* already closed */ }
    try { fs.unlinkSync(tmp); } catch (x) { /* nothing to remove */ }
    throw e;
  }
  fs.closeSync(fd);
  try { fs.renameSync(tmp, real); } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* gone */ } throw e; }
  fsyncDir(dir);
  const stat = fs.statSync(real);
  return { bytes: buf.length, stat, hash: sha256(text), trailing: !buf.length || appendNewline || text.endsWith('\n') };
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
