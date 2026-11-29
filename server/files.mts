// Files (spec §8.3): byte-preserving reads with a 32 MiB edit limit, atomic encoded saves, hashes.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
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

/* Every regular file has a decoding; binary and files over 32 MiB can only open read-only. */
export interface TextFile { text: string; disk: DiskFormat; big: boolean; stat: fs.Stats; bytes: number }
export function readText(real: string, fd?: number, coding?: EdFileCoding, known?: DiskFormat): TextFile {
  try {
    const stat = fd === undefined ? fs.statSync(real) : fs.fstatSync(fd);
    const bytes = fs.readFileSync(fd ?? real);
    return decodeText(bytes, stat, coding ?? (known && sameDisk(diskState(stat), known.identity) ? known.coding : undefined));
  } catch (e) {
    if (e instanceof FileError || !e.code) throw e;
    throw new FileError(e.code === 'ENOENT' ? 'no_buffer' : 'refused_path', `${real}: ${e.code}`);
  }
}

/* Layout opens never read devices or FIFOs, even if the entry changed after path authorization. */
export function readRegularText(real: string, limit: number, check?: (fd: number) => void): TextFile {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(real).isFile()) throw new FileError('refused_path', `${real}: not a regular file`);
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new FileError('refused_path', `${real}: not a regular file`);
    if (stat.size > limit) throw new FileError('refused_path', `${real}: file exceeds the layout read limit`);
    check?.(fd);
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= limit) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - size));
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) return decodeText(Buffer.concat(chunks, size), stat);
      size += n;
      chunks.push(chunk.subarray(0, n));
    }
    throw new FileError('refused_path', `${real}: file exceeds the layout read limit`);
  } catch (e) {
    if (e instanceof FileError || !e.code) throw e;
    throw new FileError(e.code === 'ENOENT' ? 'no_buffer' : 'refused_path', `${real}: ${e.code}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function decodeText(bytes: Buffer, stat: fs.Stats, coding?: EdFileCoding): TextFile {
  const { text, ...format } = globalThis.EdFileCodec.decode(bytes, coding);
  const disk = { format, coding, trailing: !bytes.length || text.endsWith('\n'), identity: diskState(stat) };
  return { text, disk, big: bytes.length > BIG, stat, bytes: bytes.length };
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
  let trailing = true;
  if (existing?.size) {
    trailing = before.trailing;
    if (!sameDisk(diskState(existing), before.identity)) {
      // An external write can land before the watcher. Keep its trailing-newline policy just
      // as for an unchanged file; UTF-16's final newline is a code unit, not its last byte.
      const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      try {
        const bytes = Buffer.alloc(2);
        const size = fs.fstatSync(fd).size, head = fs.readSync(fd, bytes, 0, 2, 0);
        const le = head === 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
        const be = head === 2 && bytes[0] === 0xfe && bytes[1] === 0xff;
        const n = le || be ? 2 : 1;
        trailing = size === 0 || (fs.readSync(fd, bytes, 0, n, Math.max(0, size - n)) === n &&
          (le ? bytes[0] === 10 && bytes[1] === 0 : be ? bytes[0] === 0 && bytes[1] === 10 : bytes[0] === 10));
      } finally { fs.closeSync(fd); }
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
