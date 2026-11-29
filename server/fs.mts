// The directory commands behind dired and find-file's path reading: fs-list, fs-stat, fs-delete, fs-copy and
// fs-mkdir (a rename is rename-file, buffers.mts). Every path goes through the authority (paths.mts) on its real
// form. A read is anything not in or on a refused path; a write is checkWrite, and never edwind's own
// directories, a write root itself or anything inside stateDir. Deletes are permanent; nothing is overwritten.
import fs from 'node:fs';
import path from 'node:path';
import { MAX_LINE, ProtoError } from './proto.mts';
import { PathError, canonicalFilePath, checkPathName, decodePathName, directoryNames, home, pathToId, realPath, under, underConfigured } from './paths.mts';
import { REFUSED_DST, lexicalPath, osMessage, realEntry } from './buffers.mts';
import { FileError, fsyncDir, readText } from './files.mts';
import { checkProtected } from './agent-files.mts';
import type { Server } from './main.mts';
import type { Authority } from './paths.mts';

/* The most entries one fs-list returns; a longer directory comes back cut, with truncated set. */
export const MAX_ENTRIES = 10000;
const PREVIEW_BYTES = 64 * 1024;
// The daemon's Node filesystem API has no openat; Linux exposes open directory handles as paths.
const anchoredDirectories = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
const directoryFlags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const anchorOf = (fd: number) => `/proc/self/fd/${fd}`;
const directoryId = (st: fs.BigIntStats) => `${st.dev}:${st.ino}`;
const directoryStamp = (fd: number) => {
  const st = fs.fstatSync(fd, { bigint: true });
  return `${directoryId(st)}:${st.ctimeNs}`;
};
const staleListing = () => new ProtoError('refused_path', 'Listed directory changed; refresh Dired before deleting');

/* Descend only through verified directory handles. Raw descendant names must remain raw: a recursive
   delete can contain names a client could not address individually. */
async function removeAt(target: string | Buffer, st: fs.BigIntStats, recursive: boolean): Promise<boolean> {
  if (!st.isDirectory()) { await fs.promises.unlink(target); return true; }
  if (recursive) {
    const fd = fs.openSync(target, directoryFlags);
    try {
      if (directoryId(fs.fstatSync(fd, { bigint: true })) !== directoryId(st)) throw staleListing();
      const child = anchorOf(fd);
      for (const item of await fs.promises.readdir(child, { encoding: 'buffer' })) {
        const p = Buffer.concat([Buffer.from(child + '/'), item]);
        await removeAt(p, await fs.promises.lstat(p, { bigint: true }), true);
      }
      if (directoryId(await fs.promises.lstat(target, { bigint: true })) !== directoryId(st)) throw staleListing();
      await fs.promises.rmdir(target);
    } finally { fs.closeSync(fd); }
  } else {
    try { await fs.promises.rmdir(target); }
    catch (e) { if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') return false; throw e; }
  }
  return true;
}

/* One name of a directory. kind is the entry's own (a symlink is 'link', with its target as written and dir set
   when it leads to a directory); mode is the permission bits; mtime is in milliseconds. */
export interface FsEntry { name: string; kind: 'dir' | 'file' | 'link' | 'other'; size: number; mtime: number; mode: number; target?: string; dir?: true }

function entryOf(full: string, name: string): FsEntry | null {
  let st: fs.Stats;
  try { st = fs.lstatSync(full); } catch (e) { return null; }
  const e: FsEntry = { name, kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777 };
  if (e.kind === 'link') {
    try {
      const target = decodePathName(fs.readlinkSync(full, { encoding: 'buffer' }));
      if (target === null) throw new PathError('refused_path', `${full}: link target is a non-UTF-8 path edwind cannot address`);
      e.target = target;
      if (fs.statSync(canonicalFilePath(full)).isDirectory()) e.dir = true;
    } catch (err) { if (err instanceof PathError) throw err; /* dangling or removed link */ }
  }
  return e;
}

const bad = (e: unknown): ProtoError => (e instanceof ProtoError ? e : e instanceof PathError ? new ProtoError(e.code, e.message) : new ProtoError('bad_request', osMessage(e as NodeJS.ErrnoException)));
const arg = (args: unknown[]): Record<string, unknown> => (args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : {});

/* REAL may be written by a file operation: inside a write root and not refused (checkWrite), not one of
   edwind's directories or a write root or anything holding one, and not inside stateDir. */
function checkOperand(auth: Authority, real: string): void {
  try { auth.checkWrite(real); } catch (e) { throw bad(e); }
  for (const root of new Set([auth.notesDir, auth.stateDir, auth.configDir, ...auth.writeRootsForFlags()])) {
    let r = root; try { r = canonicalFilePath(root); } catch (e) { /* not made yet */ }
    if (underConfigured(root, real) || underConfigured(r, real)) throw new ProtoError('refused_path', `${real}: holds ${root}, a directory edwind is configured with`);
  }
  if (auth.inState(real)) throw new ProtoError('refused_path', `${real}: inside edwind's state directory`);
}

export class Fs {
  declare server: Server;
  declare auth: Authority;
  constructor(server: Server) { this.server = server; this.auth = server.buffers.auth; }

  /* fs-list [{dir}]: the entries of DIR (the notes directory when absent), unsorted. DIR is resolved, so a
     symlink to a directory lists what it leads to and dir names where that is. */
  list(dir: unknown): { dir: string; home: string; entries: FsEntry[]; identity?: string; truncated?: true; skippedNames?: number } {
    const auth = this.auth;
    let real: string;
    try { real = canonicalFilePath(dir === undefined || dir === null ? auth.notesDir : lexicalPath(auth, dir)); } catch (e) { throw bad(e); }
    if (auth.inRefused(real)) throw new ProtoError('refused_path', `${real}: refused`);
    const r: ReturnType<Fs['list']> = { dir: pathToId(real), home: pathToId(home()), entries: [] };
    let fd: number | undefined;
    try {
      let source = real;
      if (anchoredDirectories) {
        fd = fs.openSync(real, directoryFlags);
        source = anchorOf(fd);
        if (canonicalFilePath(source) !== real) throw staleListing();
        r.identity = directoryStamp(fd);
      }
      const names = directoryNames(source);
      if (names.length > MAX_ENTRIES) { names.length = MAX_ENTRIES; r.truncated = true; }
      let skippedNames = 0;
      for (const raw of names) {
        const name = decodePathName(raw);
        if (name === null) { skippedNames++; continue; }
        try { const e = entryOf(path.join(source, name), name); if (e) r.entries.push(e); }
        catch (e) { if (!(e instanceof PathError)) throw e; skippedNames++; }
      }
      if (skippedNames) r.skippedNames = skippedNames;
      return r;
    } catch (e) { throw bad(e); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  /* fs-stat [{path}]: what PATH names. path is its real place, the last component left as written; entry is
     null when nothing is there; id is the buffer id a visit of it opens (a link and its target name one buffer,
     R6.1), also for a file yet to be made, and null for a directory. */
  stat(p: unknown): { path: string; id: string | null; entry: FsEntry | null } {
    const abs = lexicalPath(this.auth, p), real = realEntry(abs);
    if (this.auth.inRefused(real)) throw new ProtoError('refused_path', `${real}: refused`);
    let entry: FsEntry | null;
    try { entry = entryOf(real, path.basename(real)); } catch (e) { throw bad(e); }
    let id: string | null = null;
    if (!entry || !(entry.kind === 'dir' || entry.dir)) { try { id = this.auth.idOf(realPath(abs).real); } catch (e) { /* nothing a buffer could visit */ } }
    return { path: real, id, entry };
  }

  /* A preview reads an excerpt, without creating a daemon buffer or subscribing the client. */
  preview(id: unknown): { text: string; binary?: true } {
    try {
      const file = this.auth.parseId(id);
      if (file.kind !== 'file' || !file.exists) throw new ProtoError('no_buffer', 'No file to preview');
      const real = this.auth.checkRead(file.real);
      if (!fs.statSync(real).isFile()) throw new ProtoError('bad_request', 'Not a regular file');
      const read = (fd: number) => {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw new ProtoError('bad_request', 'Not a regular file');
        const bytes = Buffer.allocUnsafe(PREVIEW_BYTES);
        let end = 0;
        while (end < bytes.length) {
          const n = fs.readSync(fd, bytes, end, bytes.length - end, null);
          if (!n) break;
          end += n;
        }
        const text = globalThis.EdFileCodec.preview(bytes.subarray(0, end), end === bytes.length && stat.size > end);
        return text === null ? { text: 'Binary file (read-only)', binary: true as const } : { text };
      };
      if (this.auth.agent) return this.auth.agent.withRead(real, read);
      const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      try { return read(fd); } finally { fs.closeSync(fd); }
    } catch (e) { throw bad(e); }
  }

  /* A complete, bounded snapshot for comparison, not a visit or a replacement of the live buffer. */
  diffText(id: unknown): string {
    try {
      const file = this.auth.parseId(id);
      if (file.kind !== 'file' || !file.exists) throw new ProtoError('no_buffer', 'File does not exist');
      const real = this.auth.checkRead(file.real), agent = this.auth.agent;
      const { text, disk } = readText(real, { limit: MAX_LINE, check: agent ? fd => checkProtected(agent.exclusions, real, fd) : undefined });
      if (disk.format.binary) throw new ProtoError('not_text', 'Binary files cannot be compared');
      if (text.length * 6 > MAX_LINE - 1024 && Buffer.byteLength(JSON.stringify(text)) > MAX_LINE - 1024)
        throw new ProtoError('too_large', 'File is too large for a disk comparison reply');
      return text;
    } catch (e) {
      if (e instanceof FileError) throw new ProtoError(e.code, e.message);
      throw bad(e);
    }
  }

  /* fs-delete [{path, recursive}]: remove a file, a symlink (never its target) or a directory, for good. A
     directory that is not empty goes only with recursive; without it the answer is {deleted: false, nonEmpty:
     true} and nothing is touched, so a client can ask first. */
  async delete(p: unknown, recursive: boolean): Promise<{ deleted: boolean; path: string; nonEmpty?: true }> {
    const real = realEntry(lexicalPath(this.auth, p));
    checkOperand(this.auth, real);
    let st: fs.Stats;
    try { st = fs.lstatSync(real); } catch (e) { throw bad(e); }
    try {
      if (!st.isDirectory()) fs.unlinkSync(real);
      else if (recursive) await fs.promises.rm(real, { recursive: true });
      else {
        try { fs.rmdirSync(real); } catch (e) { if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') return { deleted: false, path: real, nonEmpty: true }; throw e; }
      }
    } catch (e) { throw bad(e); }
    fsyncDir(path.dirname(real));
    this.server.log.info('fs-delete', { path: real, dir: st.isDirectory(), recursive: st.isDirectory() && recursive });
    return { deleted: true, path: real };
  }

  /* Dired gives the spelling and the identity its listing showed, and a single name in that directory.
     Never reopen the operand by its original path after verifying the directory and its authority. */
  async deleteListed(d: unknown, identity: unknown, name: unknown, recursive: boolean): Promise<{ deleted: boolean; path: string; identity: string; nonEmpty?: true }> {
    if (!anchoredDirectories) throw new ProtoError('refused_path', 'This filesystem backend cannot safely delete from a listing');
    if (typeof identity !== 'string' || !identity || typeof name !== 'string' || !name || name === '.' || name === '..' ||
        name.includes('\0') || path.basename(name) !== name) throw new ProtoError('bad_request', 'Expected a listed directory identity and one entry name');
    const dir = lexicalPath(this.auth, d);
    let fd: number;
    try { fd = fs.openSync(dir, directoryFlags); }
    catch (e) { throw e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'ELOOP' ? staleListing() : bad(e); }
    try {
      const anchor = anchorOf(fd);
      const realDir = canonicalFilePath(anchor);
      if (realDir !== dir || directoryStamp(fd) !== identity) throw staleListing();
      checkPathName(name);
      const real = path.join(realDir, name);
      checkOperand(this.auth, real);
      const entry = path.join(anchor, name), st = fs.lstatSync(entry, { bigint: true });
      if (!await removeAt(entry, st, recursive)) return { deleted: false, path: real, identity, nonEmpty: true };
      try { fs.fsyncSync(fd); } catch { /* some filesystems cannot sync directories */ }
      this.server.log.info('fs-delete', { path: real, dir: st.isDirectory(), recursive: st.isDirectory() && recursive });
      return { deleted: true, path: real, identity: directoryStamp(fd) };
    } catch (e) { throw bad(e); }
    finally { fs.closeSync(fd); }
  }

  /* fs-copy [{src, dst}]: copy a file, a symlink (as a link) or a whole directory. A DST that is a directory
     takes the copy under the source's name; a DST that exists is never overwritten. */
  async copy(src: unknown, dst: unknown): Promise<{ ok: true; src: string; dst: string; dir: boolean }> {
    const auth = this.auth;
    const srcAbs = lexicalPath(auth, src);
    let dstAbs = lexicalPath(auth, dst);
    try { if (fs.statSync(dstAbs).isDirectory()) dstAbs = path.join(dstAbs, path.basename(srcAbs)); } catch (e) { /* a new name */ }
    const srcReal = realEntry(srcAbs), dstReal = realEntry(dstAbs);
    let st: fs.Stats;
    try { st = fs.lstatSync(srcReal); } catch (e) { throw bad(e); }
    const dir = st.isDirectory();
    /* A directory above a refused path would carry it along; a file only has to be outside one. */
    if (dir ? auth.refused(srcReal) : auth.inRefused(srcReal)) throw new ProtoError('refused_path', `${srcReal}: refused`);
    if (auth.refused(dstReal)) throw new ProtoError('refused_path', REFUSED_DST);
    checkOperand(auth, dstReal);
    if (under(dstReal, srcReal)) throw new ProtoError('bad_request', dstReal === srcReal ? 'source and destination are the same' : 'cannot copy a directory into itself');
    let there = true;
    try { fs.lstatSync(dstReal); } catch (e) { if (e.code !== 'ENOENT') throw bad(e); there = false; }
    if (there || this.server.buffers.all().some(sb => sb.file && underConfigured(sb.file, dstReal))) throw new ProtoError('bad_request', 'destination exists');
    try { await fs.promises.cp(srcReal, dstReal, { recursive: dir, force: false, errorOnExist: true, verbatimSymlinks: true }); } catch (e) { throw bad(e); }
    fsyncDir(path.dirname(dstReal));
    this.server.log.info('fs-copy', { src: srcReal, dst: dstReal, dir });
    return { ok: true, src: srcReal, dst: dstReal, dir };
  }

  /* fs-mkdir [{path}]: make a directory and the parents it lacks. */
  mkdir(p: unknown): { ok: true; path: string } {
    const abs = lexicalPath(this.auth, p);
    /* The deepest ancestor that exists is resolved; what is to be made under it is taken as written. */
    let base = abs;
    const rest: string[] = [];
    for (;;) {
      try { base = canonicalFilePath(base); break; }
      catch (e) {
        const parent = path.dirname(base);
        if (e.code !== 'ENOENT' || parent === base) throw bad(e);
        rest.unshift(path.basename(base)); base = parent;
      }
    }
    if (!rest.length) throw new ProtoError('bad_request', `${base} exists`);
    const real = path.join(base, ...rest);
    checkOperand(this.auth, real);
    try { fs.mkdirSync(real, { recursive: true }); } catch (e) { throw bad(e); }
    fsyncDir(path.dirname(real));
    this.server.log.info('fs-mkdir', { path: real });
    return { ok: true, path: real };
  }

  install(): void {
    const D = (name: string, fn: (a: Record<string, unknown>) => unknown) => this.server.defineCommand(name, async (_client, args) => ({ value: await fn(arg(args)) }));
    D('fs-list', a => this.list(a.dir));
    D('fs-stat', a => this.stat(a.path));
    D('fs-preview', a => this.preview(a.path));
    D('fs-diff-text', a => this.diffText(a.path));
    D('fs-delete', a => a.dir !== undefined || a.identity !== undefined || a.name !== undefined
      ? this.deleteListed(a.dir, a.identity, a.name, a.recursive === true)
      : this.delete(a.path, a.recursive === true));
    D('fs-copy', a => this.copy(a.src, a.dst));
    D('fs-mkdir', a => this.mkdir(a.path));
  }
}

export async function install(server: Server): Promise<void> { new Fs(server).install(); }
