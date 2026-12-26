// The directory and project inventory commands behind dired, find-file and the project picker.
// A rename is rename-file (buffers.mts). Every path goes through the authority (paths.mts) on its real
// form. A read is anything not in or on a refused path; a write is checkWrite, and never edwind's own
// directories, a write root itself or anything inside stateDir. Deletes are permanent; nothing is overwritten.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { MAX_LINE, ProtoError } from './proto.mts';
import { PathError, canonicalFilePath, checkPathName, decodePathName, expandHome, home, realPath, relativeFileId, under } from './paths.mts';
import { tryExclusiveRename } from './exclusive-rename.mts';
import { REFUSED_DST, lexicalPath, osMessage, realEntry } from './buffers.mts';
import { FileError, fsyncDir, listedStamp, pinListed, readText } from './files.mts';
import { ProtectedFileError, checkProtected } from './agent-files.mts';
import { lockdown } from './lockdown.mts';
import type { Server } from './main.mts';
import type { Authority } from './paths.mts';
import type { Client, EditorFrame } from './session.mts';
import type { FileHandle } from 'node:fs/promises';

/* The most entries one fs-list returns; a longer directory comes back cut, with truncated set. */
export const MAX_ENTRIES = 10000;
const PREVIEW_BYTES = 64 * 1024;
// The daemon's Node filesystem API has no openat; Linux exposes open directory handles as paths.
const anchoredDirectories = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
const directoryFlags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const anchorOf = (fd: number) => `/proc/self/fd/${fd}`;
const directoryId = (st: fs.BigIntStats) => `${st.dev}:${st.ino}`;
const fsp = fs.promises;
const regularFlags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;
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

/* Copy the directory SRC to DST, which must not exist. The copy is made under a name of its own and gets DST's
   when it is whole, so that one that fails can be removed again without a file somebody else put into DST. */
async function copyDirectory(src: string, dst: string, mode: number): Promise<void> {
  const tmp = await fs.promises.mkdtemp(path.join(path.dirname(dst), '.edwind-copy-')), fd = fs.openSync(tmp, directoryFlags);
  try {
    await fs.promises.cp(src, tmp, { recursive: true, force: false, verbatimSymlinks: true });
    await fs.promises.chmod(tmp, mode);
    if (!tryExclusiveRename(tmp, dst)) await fs.promises.rename(tmp, dst);
  } catch (e) {
    await emptyCopy(anchoredDirectories ? anchorOf(fd) : tmp).then(() => fs.promises.rmdir(tmp))
      .catch(left => { throw new ProtoError('bad_request', `${osMessage(e)}; part of the copy is still in ${tmp} (${osMessage(left)})`); });
    throw e;
  } finally { fs.closeSync(fd); }
}
async function emptyCopy(dir: string | Buffer): Promise<void> {
  await fs.promises.chmod(dir, 0o700); // The copy of a read-only directory is read-only.
  for (const item of await fs.promises.readdir(dir, { encoding: 'buffer', withFileTypes: true })) {
    const p = Buffer.concat([Buffer.from(dir), Buffer.from('/'), item.name]);
    if (item.isDirectory()) { await emptyCopy(p); await fs.promises.rmdir(p); } else await fs.promises.unlink(p);
  }
}

/* One name of a directory. kind is the entry's own (a symlink is 'link', with its target as written and dir set
   when it leads to a directory); mode is the permission bits; mtime is in milliseconds. */
export interface FsEntry { name: string; kind: 'dir' | 'file' | 'link' | 'other'; size: number; mtime: number; mode: number; target?: string; dir?: true; revision: string; referent?: string }

function entryMetadata(name: string, st: fs.BigIntStats): FsEntry {
  return { name, kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other',
    size: Number(st.size), mtime: Number(st.mtimeMs), mode: Number(st.mode & 0o7777n), revision: listedStamp(st) };
}
function entryOf(full: string, name: string): FsEntry | null {
  let st: fs.BigIntStats;
  try { st = fs.lstatSync(full, { bigint: true }); } catch (e) { return null; }
  const e = entryMetadata(name, st);
  if (e.kind === 'link') {
    try {
      const target = decodePathName(fs.readlinkSync(full, { encoding: 'buffer' }));
      if (target === null) throw new PathError('refused_path', `${full}: link target is a non-UTF-8 path edwind cannot address`);
      e.target = target;
      const referent = fs.statSync(canonicalFilePath(full), { bigint: true });
      e.referent = listedStamp(referent);
      if (referent.isDirectory()) e.dir = true;
    } catch (err) { if (err instanceof PathError) throw err; /* dangling or removed link */ }
  }
  return e;
}

type DirectoryIndex = Pick<FsEntry, 'name' | 'kind' | 'dir'>[];
interface DirectoryList { entries: FsEntry[]; index?: DirectoryIndex; truncated?: true; skippedNames?: number }
interface DirectoryWork { source: string; index: boolean }
// Dir.read's DT_UNKNOWN fallback and metadata on slow filesystems must not stall edwind.
// The parent keeps the verified directory fd open until the worker has exited.
function scanDirectory({ source, index }: DirectoryWork): DirectoryList {
  const result: DirectoryList = { entries: [] };
  if (index) result.index = [];
  const d = fs.opendirSync(source, { encoding: 'buffer' as BufferEncoding, bufferSize: 1 });
  let skipped = 0;
  try {
    for (let count = 0; ; count++) {
      const item = d.readSync(); if (!item) break;
      if (count === MAX_ENTRIES) { result.truncated = true; break; }
      const name = decodePathName(item.name); if (name === null) { skipped++; continue; }
      try {
        if (result.index && !item.isSymbolicLink()) {
          result.index.push({ name, kind: item.isDirectory() ? 'dir' : item.isFile() ? 'file' : 'other' });
        } else {
          const e = entryOf(path.join(source, name), name);
          if (e && result.index) result.index.push({ name, kind: e.kind, dir: e.dir });
          else if (e) result.entries.push(e);
        }
      } catch (e) { if (!(e instanceof PathError)) throw e; skipped++; }
    }
  } finally { d.closeSync(); }
  if (skipped) result.skippedNames = skipped;
  return result;
}

/** Only the rows requested by the client: no directory traversal, even on a deep seek. */
async function pageEntry(source: string, name: string): Promise<FsEntry> {
  const full = path.join(source, name), st = await fsp.lstat(full, { bigint: true });
  const e = entryMetadata(name, st);
  if (e.kind === 'link') {
    const target = decodePathName(await fsp.readlink(full, { encoding: 'buffer' }));
    if (target === null) throw staleListing();
    e.target = target;
    try {
      const referent = await fsp.stat(await asyncRealpath(full), { bigint: true });
      e.referent = listedStamp(referent);
      if (referent.isDirectory()) e.dir = true;
    } catch (err) { if (err instanceof PathError) throw err; /* dangling or removed link */ }
  }
  return e;
}

const bad = (e: unknown): ProtoError => (e instanceof ProtoError ? e : e instanceof PathError ? new ProtoError(e.code, e.message) : new ProtoError('bad_request', osMessage(e as NodeJS.ErrnoException)));
const arg = (args: unknown[]): Record<string, unknown> => (args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : {});

if (parentPort && workerData?.directoryList) {
  lockdown();
  try { parentPort.postMessage(scanDirectory(workerData.directoryList)); }
  catch (e) { const error = bad(e); parentPort.postMessage({ code: error.code, msg: error.message }); }
}

/* The place of ABS, there or not: the deepest ancestor that exists is resolved, what follows it is taken as written. */
function futurePath(abs: string): { real: string; exists: boolean } {
  const rest: string[] = [];
  for (let base = abs;;) {
    try { return { real: path.join(canonicalFilePath(base), ...rest), exists: !rest.length }; }
    catch (e) {
      const parent = path.dirname(base);
      if (e.code !== 'ENOENT' || parent === base) throw bad(e);
      rest.unshift(path.basename(base)); base = parent;
    }
  }
}
/* REAL may be written by a file operation: inside a write root and not refused (checkWrite), not one of
   edwind's directories or a write root or anything holding one, and not inside stateDir. */
function checkOperand(auth: Authority, real: string): void {
  try { auth.checkWrite(real); } catch (e) { throw bad(e); }
  for (const root of new Set([auth.notesDir, auth.stateDir, auth.configDir, ...auth.writeRootsForFlags()])) {
    let r = root; try { r = canonicalFilePath(root); } catch (e) { /* not made yet */ }
    if (under(root, real) || under(r, real)) throw new ProtoError('refused_path', `${real}: holds ${root}, a directory edwind is configured with`);
  }
  if (auth.inState(real)) throw new ProtoError('refused_path', `${real}: inside edwind's state directory`);
}

/* Use the native async realpath, preserving filename bytes. */
async function asyncRealpath(p: string): Promise<string> {
  const raw = await new Promise<Buffer>((resolve, reject) => fs.realpath.native(p, { encoding: 'buffer' }, (e, r) => e ? reject(e) : resolve(r)));
  const real = decodePathName(raw);
  if (real === null) throw new PathError('refused_path', `${p}: resolves to a non-UTF-8 path edwind cannot address`);
  return real;
}

async function asyncRealOrOriginal(p: string): Promise<string> {
  try { return await asyncRealpath(p); } catch { return p; }
}

type Refusals = Pick<Authority, 'refuse' | 'realRefuse'>;
async function refusalPaths({ refuse, realRefuse }: Refusals): Promise<string[]> {
  const paths = new Set([...refuse, ...realRefuse]);
  // Authority retains both original spellings and the startup resolution as well as today's target.
  for (const p of refuse) paths.add(await asyncRealOrOriginal(p));
  return [...paths];
}
const refusedBy = (paths: string[], real: string, above = false) =>
  paths.some(p => under(real, p) || (above && under(p, real)));
const refusedPath = (real: string) => new ProtoError('refused_path', `${real}: refused`);

async function protectedTargets(exclusions: readonly string[]): Promise<{ real: string; stat?: fs.BigIntStats }[]> {
  const targets: { real: string; stat?: fs.BigIntStats }[] = [];
  for (const file of exclusions) {
    let real: string;
    try { real = await asyncRealpath(file); } catch { continue; }
    let stat: fs.BigIntStats | undefined;
    try { stat = await fsp.stat(real, { bigint: true }); } catch { /* still compare the resolved name */ }
    targets.push({ real, stat });
  }
  return targets;
}
type ProtectedTargets = Awaited<ReturnType<typeof protectedTargets>>;
const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const isProtected = (targets: ProtectedTargets, real: string, stat: fs.BigIntStats) =>
  targets.some(p => p.real === real || (p.stat !== undefined && sameFile(p.stat, stat)));

/* Reads only a bounded amount from a verified regular file. Never open devices or block on a FIFO
   swapped into its place, and re-check the opened file's identity before reading. */
async function openRegular(real: string, source = real): Promise<{ fd: FileHandle; stat: fs.BigIntStats }> {
  const expected = await fsp.lstat(source, { bigint: true });
  if (!expected.isFile()) throw new ProtoError('bad_request', 'Not a regular file');
  const fd = await fsp.open(source, regularFlags);
  try {
    const stat = await fd.stat({ bigint: true });
    if (!stat.isFile() || !sameFile(stat, expected) || await asyncRealpath(anchoredDirectories ? anchorOf(fd.fd) : source) !== real)
      throw refusedPath(real);
    return { fd, stat };
  } catch (e) { await fd.close(); throw e; }
}

async function previewPath(id: unknown, notesDir: string): Promise<string> {
  if (typeof id !== 'string' || !id || id.includes('\0')) throw new PathError('bad_id', 'buffer id must be a non-empty path');
  if (id.startsWith('name:')) {
    if (id === 'name:') throw new PathError('bad_id', 'empty buffer name');
    throw new ProtoError('no_buffer', 'No file to preview');
  }
  checkPathName(id);
  const relative = !id.startsWith('/') && id !== '~' && !id.startsWith('~/');
  const segs = id.split('/');
  if (segs.some(s => s === '.' || s === '..' || (relative && s === ''))) throw new PathError('bad_id', `bad id ${JSON.stringify(id)}`);
  const abs = relative ? path.join(notesDir, id) : path.resolve(expandHome(id));
  let real: string;
  try { real = await asyncRealpath(abs); }
  catch (e) {
    if (e instanceof PathError) throw e;
    throw new PathError(e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'no_buffer' : 'refused_path', `${abs}: ${e.code}`);
  }
  if (relative && !under(real, await asyncRealOrOriginal(notesDir)))
    throw new PathError('bad_id', `${JSON.stringify(id)} escapes the notes directory`);
  return real;
}

interface ProjectPage { names: string[]; cursor?: string; truncated?: boolean; skippedNames?: number; skippedDirs?: number }
interface ProjectOptions extends Refusals { dir?: string; notesDir: string; exclusions: readonly string[] }
type ProjectReply = { page: ProjectPage; more: boolean } | { code: ProtoError['code']; msg: string };
const PROJECT_BATCH = 128, PROJECT_LIMIT = 5000, PROJECT_PULL_WORK = 512, PROJECT_WORK_LIMIT = 20000;
const PROJECT_DEPTH = 32, PROJECT_SCANS = 3, PROJECT_EXPIRY = 30_000;
const PROJECT_SKIP = new Set(['node_modules', 'target', 'result', '__pycache__', 'dist', 'build', 'vendor', 'venv']);
const IGNORE_BYTES = 16 * 1024, IGNORE_RULES = 256;
type IgnoreRule = { pattern: string; directories: boolean; path: boolean; allow: boolean };
type ProjectDir = { real: string; relative: string; dir: fs.Dir; fd?: FileHandle; rules: IgnoreRule[] };

function ignoreRule(line: string): IgnoreRule | null {
  line = line.trimEnd();
  if (!line || line.startsWith('#') || line.length > 256) return null;
  const allow = line.startsWith('!');
  if (allow) line = line.slice(1);
  const directories = line.endsWith('/');
  if (directories) line = line.slice(0, -1);
  const scoped = line.includes('/');
  if (line.startsWith('/')) line = line.slice(1);
  if (!line) return null;
  // Match the common gitignore grammar; braces and extglobs belong to shell globs, not gitignore.
  const pattern = line.replace(/[{}()]|\\([^/])/g, (s, escaped: string | undefined) => `[${escaped ?? s}]`);
  return { pattern, directories, path: scoped, allow };
}

class ProjectWalk {
  private readonly options: ProjectOptions;
  private readonly stack: ProjectDir[] = [];
  private refused: string[] = [];
  private excluded: ProtectedTargets = [];
  private notes: string | null = null;
  private count = 0;
  private work = 0;
  private rules = 0;
  private truncated = false;
  private skippedNames = 0;
  private skippedDirs = 0;
  constructor(options: ProjectOptions) { this.options = options; }

  private async root(): Promise<string | null> {
    const notesDir = this.options.notesDir;
    try { this.notes = await asyncRealpath(notesDir); }
    catch (e) {
      if (this.options.dir === undefined && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    }
    const realHome = await asyncRealOrOriginal(home());
    const safe = (p: string) => path.dirname(p) !== p &&
      !(under(p, realHome) && under(realHome, p));
    if (this.options.dir !== undefined) {
      const real = await asyncRealpath(this.options.dir);
      return safe(real) ? real : null;
    }
    if (this.notes !== null && safe(this.notes)) return this.notes;
    const cwd = await asyncRealpath(process.cwd());
    return safe(cwd) ? cwd : null;
  }

  /* The walk deliberately handles project-local ignore files, not user Git configuration.
     Apply parent rules first, then the closer directory's rules in file order. */
  private async ignoreFiles(real: string, source: string): Promise<IgnoreRule[]> {
    const rules: IgnoreRule[] = [];
    for (const name of ['.gitignore', '.ignore', '.rgignore']) {
      const file = path.join(real, name);
      if (refusedBy(this.refused, file, true)) continue;
      try {
        const { fd, stat } = await openRegular(file, path.join(source, name));
        try {
          if (isProtected(this.excluded, file, stat)) continue;
          const bytes = Buffer.allocUnsafe(IGNORE_BYTES + 1);
          let end = 0;
          while (end < bytes.length) {
            const { bytesRead } = await fd.read(bytes, end, bytes.length - end, end);
            if (!bytesRead) break;
            end += bytesRead;
          }
          const lines = bytes.toString('utf8', 0, end).split(/\r?\n/);
          if (end > IGNORE_BYTES) { this.truncated = true; lines.pop(); }
          for (const line of lines) {
            const rule = ignoreRule(line);
            if (rule === null) continue;
            if (this.rules === IGNORE_RULES) { this.truncated = true; break; }
            this.rules++;
            rules.push(rule);
          }
        } finally { await fd.close(); }
      } catch (e) { /* absent, inaccessible or not a regular ignore file */ }
    }
    return rules;
  }

  private ignored(relative: string, name: string, directory: boolean): boolean {
    let ignored = false;
    for (const parent of this.stack) {
      for (const rule of parent.rules) {
        if (rule.directories && !directory) continue;
        const subject = rule.path ? relative.slice(parent.relative.length + (parent.relative ? 1 : 0)) : name;
        if (path.posix.matchesGlob(subject, rule.pattern)) ignored = !rule.allow;
      }
    }
    return ignored;
  }

  private async openDir(real: string, relative: string, source: string): Promise<void> {
    if (refusedBy(this.refused, real)) throw refusedPath(real);
    let fd: FileHandle | undefined, dir: fs.Dir | undefined;
    try {
      if (anchoredDirectories) {
        // Pin both the parent and child. O_NOFOLLOW also rejects links replacing directory entries mid-scan.
        fd = await fsp.open(source, directoryFlags);
        source = anchorOf(fd.fd);
      } else if (!(await fsp.lstat(source)).isDirectory()) throw refusedPath(real);
      if (await asyncRealpath(source) !== real) throw refusedPath(real);
      // Node accepts the special 'buffer' encoding here, but its OpenDirOptions type omits it.
      dir = await fsp.opendir(source, { encoding: 'buffer' as BufferEncoding, bufferSize: 32 });
      if (await asyncRealpath(source) !== real) throw refusedPath(real);
      const rules = await this.ignoreFiles(real, source);
      this.stack.push({ real, relative, fd, dir, rules });
    } catch (e) {
      try { await dir?.close(); } finally { await fd?.close(); }
      throw e;
    }
  }

  private async closeDir() {
    const { fd, dir } = this.stack.pop()!;
    try { await dir.close(); } finally { await fd?.close(); }
  }

  private async visit(root: string, parent: ProjectDir, entry: fs.Dirent<string | Buffer>): Promise<string | null> {
    const name = decodePathName(entry.name);
    if (name === null) { this.skippedNames++; return null; }
    if (name.startsWith('.')) return null;
    const directory = entry.isDirectory();
    if (directory && PROJECT_SKIP.has(name.toLowerCase())) return null;
    const relative = parent.relative ? `${parent.relative}/${name}` : name;
    if (this.ignored(relative, name, directory)) return null;
    const real = path.join(parent.real, name);
    if (refusedBy(this.refused, real, !directory)) return null;
    const source = parent.fd ? path.join(anchorOf(parent.fd.fd), name) : real;
    if (directory) {
      if (this.stack.length === PROJECT_DEPTH) this.truncated = true;
      else try { await this.openDir(real, relative, source); } catch { this.skippedDirs++; }
      return null;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) return null;
    let target = real;
    try {
      if (entry.isSymbolicLink()) {
        target = await asyncRealpath(source);
        if (!under(target, root) || refusedBy(this.refused, target, true)) return null;
        const st = await fsp.stat(target, { bigint: true });
        if (!st.isFile() || isProtected(this.excluded, target, st)) return null;
      } else if (this.excluded.length) {
        const st = await fsp.lstat(source, { bigint: true });
        if (!st.isFile() || isProtected(this.excluded, real, st)) return null;
      }
    } catch (e) {
      if (e instanceof PathError) this.skippedNames++;
      return null;
    }
    const note = this.notes && path.dirname(this.notes) !== this.notes ? relativeFileId(real, this.notes) : null;
    return note && this.notes && under(target, this.notes) && !note.startsWith('name:') && !(note === '~' || note.startsWith('~/'))
      ? note : real;
  }

  async pull(): Promise<{ page: ProjectPage; more: boolean }> {
    this.refused = await refusalPaths(this.options);
    this.excluded = await protectedTargets(this.options.exclusions);
    if (!this.stack.length) {
      const root = await this.root();
      if (root !== null) await this.openDir(root, '', root);
    } else {
      // Do not keep reading an open directory that moved, or that became refused between pulls.
      for (let i = 0; i < this.stack.length; i++) {
        const { fd, real } = this.stack[i];
        if (!refusedBy(this.refused, real) && await asyncRealpath(fd ? anchorOf(fd.fd) : real).catch(() => null) === real) continue;
        if (i === 0) throw refusedPath(real);
        while (this.stack.length > i) await this.closeDir();
        this.skippedDirs++;
        break;
      }
    }
    const names: string[] = [];
    const root = this.stack[0]?.real;
    for (let steps = 0; root && this.stack.length && steps < PROJECT_PULL_WORK && names.length < PROJECT_BATCH; steps++) {
      const dir = this.stack[this.stack.length - 1];
      let entry: fs.Dirent<string | Buffer> | null;
      try { entry = await dir.dir.read(); }
      catch (e) {
        if (this.stack.length === 1) throw e;
        this.skippedDirs++;
        entry = null;
      }
      if (entry === null) { await this.closeDir(); continue; }
      if (++this.work > PROJECT_WORK_LIMIT) { this.truncated = true; break; }
      const id = await this.visit(root, dir, entry);
      if (id === null) continue;
      if (++this.count > PROJECT_LIMIT) { this.truncated = true; break; }
      names.push(id);
    }
    const more = this.stack.length > 0 && this.work <= PROJECT_WORK_LIMIT && this.count <= PROJECT_LIMIT;
    if (more) return { page: { names }, more };
    const page: ProjectPage = { names };
    if (this.truncated) page.truncated = true;
    if (this.skippedNames) page.skippedNames = this.skippedNames;
    if (this.skippedDirs) page.skippedDirs = this.skippedDirs;
    return { page, more };
  }

  async close() { while (this.stack.length) await this.closeDir(); }
}

/* Node's async Dir.read can itself lstat a DT_UNKNOWN entry synchronously. An isolated worker per
   active cursor keeps even that fallback off the daemon loop and can be retired without touching
   the FS on the daemon thread. No child processes are involved. */
function runProjectWorker(options: ProjectOptions) {
  lockdown();
  const port = parentPort!, walk = new ProjectWalk(options);
  port.on('message', async () => {
    let reply: ProjectReply;
    try { reply = await walk.pull(); }
    catch (e) { const error = bad(e); reply = { code: error.code, msg: error.message }; }
    const done = !('more' in reply) || !reply.more;
    if (done) await walk.close().catch(() => { /* Worker shutdown also closes its handles. */ });
    port.postMessage(reply);
    if (done) port.close();
  });
}
if (parentPort && workerData?.projectInventory) runProjectWorker(workerData.projectInventory as ProjectOptions);

interface ProjectCursor {
  client: Client; frame: EditorFrame | null; options: ProjectOptions; cursor: string;
  worker?: Worker; timer?: NodeJS.Timeout; detach?: () => void; stopped?: boolean;
  pending?: { resolve: (page: ProjectPage) => void; reject: (error: ProtoError) => void };
}
const projectExpired = () => new ProtoError('bad_request', 'Project inventory cursor is unavailable');

export class Fs {
  declare server: Server;
  declare auth: Authority;
  private readonly projects = new Map<string, ProjectCursor>();
  /* Inventory slots (projects) end with the last reply; worker threads are bounded apart, until they
     exit. A first pull waits for a thread here; each waiter holds a slot, so at most PROJECT_SCANS wait. */
  private projectWorkers = 0;
  private readonly projectQueue: ProjectCursor[] = [];
  private readonly listings = new Set<{ client: Client; frame: EditorFrame | null; request: unknown; cancel(): void }>();
  constructor(server: Server) { this.server = server; this.auth = server.buffers.auth; }

  private expireProject(scan: ProjectCursor, error = projectExpired(), terminate = true): void {
    if (scan.stopped) return;
    scan.stopped = true;
    clearTimeout(scan.timer);
    scan.detach?.();
    scan.pending?.reject(error);
    scan.pending = undefined;
    const queued = this.projectQueue.indexOf(scan);
    if (queued >= 0) this.projectQueue.splice(queued, 1);
    // Keep an occupied slot until exit, including when a stuck filesystem delays termination.
    if (!scan.worker) this.projects.delete(scan.cursor);
    else if (terminate) void scan.worker.terminate().catch(() => {});
  }

  private armProject(scan: ProjectCursor): void {
    clearTimeout(scan.timer);
    scan.timer = setTimeout(() => this.expireProject(scan), PROJECT_EXPIRY).unref();
  }

  private projectScan(client: Client, frame: EditorFrame | null, cursor: unknown): ProjectCursor | undefined {
    const scan = typeof cursor === 'string' ? this.projects.get(cursor) : undefined;
    return scan && !scan.stopped && scan.client === client && scan.frame === frame ? scan : undefined;
  }

  private projectFiles(client: Client, frame: EditorFrame | null, dir: unknown, cursor: unknown): ProjectPage | Promise<ProjectPage> {
    if (cursor === undefined) {
      if (this.projects.size >= PROJECT_SCANS) throw new ProtoError('bad_request', 'Too many active project inventories');
      const { notesDir, refuse, realRefuse, agent } = this.auth;
      const options = { dir: dir === undefined ? undefined : lexicalPath(this.auth, dir), notesDir, refuse, realRefuse, exclusions: agent?.exclusions ?? [] };
      const scan: ProjectCursor = { client, frame, options, cursor: randomUUID() };
      this.projects.set(scan.cursor, scan);
      this.armProject(scan);
      scan.detach = frame?.onClose(() => this.expireProject(scan));
      // Hand out the cancellation token before touching the filesystem, even if the first pull stalls.
      return { names: [], cursor: scan.cursor };
    }
    if (dir !== undefined) throw new ProtoError('bad_request', 'Expected a dir or a project inventory cursor, not both');
    const scan = this.projectScan(client, frame, cursor);
    if (!scan) throw projectExpired();
    if (scan.pending) throw new ProtoError('bad_request', 'Project inventory pull already in progress');
    this.armProject(scan);
    return new Promise((resolve, reject) => {
      scan.pending = { resolve, reject };
      if (scan.worker) this.pullProject(scan);
      else if (this.projectWorkers < PROJECT_SCANS) this.startProject(scan);
      else this.projectQueue.push(scan);
    });
  }

  private pullProject(scan: ProjectCursor): void {
    try { scan.worker!.postMessage(null); } catch (e) { this.expireProject(scan, bad(e)); }
  }

  private startProject(scan: ProjectCursor): void {
    let worker: Worker;
    try { worker = new Worker(new URL(import.meta.url), { workerData: { projectInventory: scan.options } }); }
    catch (e) { this.expireProject(scan, bad(e)); return; }
    this.projectWorkers++;
    scan.worker = worker;
    worker.on('message', (reply: ProjectReply) => {
      const pending = scan.pending;
      if (!pending) return;
      scan.pending = undefined;
      // A final reply comes after the worker has closed its handles, so its slot is free at once;
      // its thread counts against projectWorkers until it exits.
      if (!('page' in reply)) {
        pending.reject(new ProtoError(reply.code, reply.msg));
        this.expireProject(scan, undefined, false);
        this.projects.delete(scan.cursor);
      } else {
        if (reply.more) this.armProject(scan);
        else { this.expireProject(scan, undefined, false); this.projects.delete(scan.cursor); }
        pending.resolve(reply.more ? { ...reply.page, cursor: scan.cursor } : reply.page);
      }
    });
    worker.once('error', e => this.expireProject(scan, bad(e)));
    worker.once('exit', () => {
      this.projectWorkers--;
      this.expireProject(scan, undefined, false);
      this.projects.delete(scan.cursor);
      while (this.projectWorkers < PROJECT_SCANS && this.projectQueue.length) this.startProject(this.projectQueue.shift()!);
    });
    this.pullProject(scan);
  }

  private cancelProject(client: Client, frame: EditorFrame | null, cursor: unknown): { canceled: boolean } {
    const scan = this.projectScan(client, frame, cursor);
    if (scan) this.expireProject(scan);
    return { canceled: !!scan };
  }

  private listingRequest(client: Client, frame: EditorFrame | null, request: unknown) {
    for (const scan of this.listings) if (scan.client === client && scan.frame === frame && scan.request === request) return scan;
  }

  /* fs-list [{dir}]: the entries of DIR (the notes directory when absent), unsorted. DIR is resolved, so a
     symlink to a directory lists what it leads to and dir names where that is. */
  async list(client: Client, frame: EditorFrame | null, a: Record<string, unknown>) {
    const { dir, listed, names, index, request } = a;
    if (names !== undefined && (!Array.isArray(names) || names.length > 64 || typeof a.identity !== 'string' ||
        names.some(n => typeof n !== 'string' || !n || n === '.' || n === '..' || n.includes('\0') || path.basename(n) !== n)))
      throw new ProtoError('bad_request', 'Expected a directory identity and at most 64 single component names');
    if (request !== undefined && (!Number.isSafeInteger(request) || this.listingRequest(client, frame, request)))
      throw new ProtoError('bad_request', 'Invalid or duplicate directory request');
    const auth = this.auth;
    let real: string;
    try { real = canonicalFilePath(dir === undefined || dir === null ? auth.notesDir : lexicalPath(auth, dir)); } catch (e) { throw bad(e); }
    if (auth.inRefused(real)) throw new ProtoError('refused_path', `${real}: refused`);
    let identity: string;
    const pin = listed === undefined ? undefined : pinListed(realEntry(lexicalPath(auth, dir)), listed);
    let fd: number | undefined;
    try {
      let source = real;
      if (anchoredDirectories) {
        fd = fs.openSync(real, directoryFlags);
        pin?.check(fd);
        source = anchorOf(fd);
        if (canonicalFilePath(source) !== real) throw staleListing();
        identity = directoryStamp(fd);
      } else identity = listedStamp(fs.statSync(real, { bigint: true }));
      let result: DirectoryList;
      if (Array.isArray(names)) {
        if (identity !== a.identity) throw staleListing();
        for (const n of names) checkPathName(n);
        result = { entries: [] };
        // A rejected lookup must not release the pinned fd under another in-flight lookup.
        for (const n of names) result.entries.push(await pageEntry(source, n));
      } else {
        if (this.listings.size >= PROJECT_SCANS) throw new ProtoError('bad_request', 'Too many active directory scans');
        const worker = new Worker(new URL(import.meta.url), { workerData: { directoryList: { source, index: index === true } } });
        const scan = { client, frame, request, cancel() { void worker.terminate().catch(() => {}); } };
        this.listings.add(scan);
        const detach = frame?.onClose(scan.cancel), timer = setTimeout(scan.cancel, PROJECT_EXPIRY).unref();
        try {
          result = await new Promise<DirectoryList>((resolve, reject) => {
            let reply: DirectoryList | { code: ProtoError['code']; msg: string } | undefined, failure: Error | undefined;
            worker.once('message', data => reply = data);
            worker.once('error', error => failure = error);
            worker.once('exit', code => {
              if (!reply || failure || code) reject(failure ?? new ProtoError('bad_request', 'Directory scan cancelled'));
              else if ('code' in reply) reject(new ProtoError(reply.code, reply.msg));
              else resolve(reply);
            });
          });
        } finally { clearTimeout(timer); detach?.(); this.listings.delete(scan); }
      }
      if (fd !== undefined) pin?.check(fd);
      if (canonicalFilePath(source) !== real || listedStamp(fs.statSync(real, { bigint: true })) !== identity) throw staleListing();
      return { dir: real, home: home(), identity, canDelete: anchoredDirectories, ...result };
    } catch (e) { throw bad(e); }
    finally { if (fd !== undefined) fs.closeSync(fd); pin?.close(); }
  }

  /* fs-stat [{path}]: what PATH names. path is its real place, the last component left as written; entry is
     null when nothing is there; id is the buffer id a visit of it opens (a link and its target name one buffer,
     R6.1), also for a file yet to be made, and null for a directory and for a name in a directory that does not exist. */
  stat(p: unknown, parent = false): { path: string; id: string | null; entry: FsEntry | null; identity?: string } {
    const abs = lexicalPath(this.auth, p);
    let real: string;
    try { real = realEntry(abs); }
    catch (e) {
      const dir = futurePath(path.dirname(abs));
      if (dir.exists || parent) throw e;
      real = path.join(dir.real, path.basename(abs));
      if (!this.auth.inRefused(real)) return { path: real, id: null, entry: null };
    }
    if (this.auth.inRefused(real)) throw new ProtoError('refused_path', `${real}: refused`);
    let entry: FsEntry | null;
    try { entry = entryOf(real, path.basename(real)); } catch (e) { throw bad(e); }
    let id: string | null = null;
    if (!entry || !(entry.kind === 'dir' || entry.dir)) { try { id = this.auth.idOf(realPath(abs).real); } catch (e) { /* nothing a buffer could visit */ } }
    if (parent) {
      const st = fs.statSync(path.dirname(real), { bigint: true });
      return { path: real, id, entry, identity: `${directoryId(st)}:${st.ctimeNs}` };
    }
    return { path: real, id, entry };
  }

  /* A preview reads an excerpt, without creating a daemon buffer or subscribing the client. */
  async preview(id: unknown): Promise<{ text: string; binary?: true }> {
    try {
      const real = await previewPath(id, this.auth.notesDir);
      if (refusedBy(await refusalPaths(this.auth), real, true)) throw refusedPath(real);
      const { fd, stat } = await openRegular(real);
      try {
        const agent = this.auth.agent;
        if (agent && isProtected(await protectedTargets(agent.exclusions), real, stat)) throw new ProtectedFileError();
        const bytes = Buffer.allocUnsafe(PREVIEW_BYTES);
        let end = 0;
        while (end < bytes.length) {
          const { bytesRead } = await fd.read(bytes, end, bytes.length - end, end);
          if (!bytesRead) break;
          end += bytesRead;
        }
        const text = globalThis.EdFileCodec.preview(bytes.subarray(0, end), end === bytes.length && stat.size > end);
        return text === null ? { text: 'Binary file (read-only)', binary: true } : { text };
      } finally { await fd.close(); }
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
  async deleteListed(d: unknown, identity: unknown, name: unknown, recursive: boolean, listed?: unknown): Promise<{ deleted: boolean; path: string; identity: string; nonEmpty?: true }> {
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
      if (listed !== undefined && listedStamp(st) !== (listed as { entryRevision?: unknown } | null)?.entryRevision) throw staleListing();
      if (!await removeAt(entry, st, recursive)) return { deleted: false, path: real, identity, nonEmpty: true };
      try { fs.fsyncSync(fd); } catch { /* some filesystems cannot sync directories */ }
      this.server.log.info('fs-delete', { path: real, dir: st.isDirectory(), recursive: st.isDirectory() && recursive });
      return { deleted: true, path: real, identity: directoryStamp(fd) };
    } catch (e) { throw bad(e); }
    finally { fs.closeSync(fd); }
  }

  /* fs-copy [{src, dst}]: copy a file, a symlink (as a link) or a whole directory. A DST that is a directory
     takes the copy under the source's name; a DST that exists is never overwritten. */
  private copyOperands(src: unknown, dst: unknown, exact: boolean) {
    const auth = this.auth;
    const srcAbs = lexicalPath(auth, src);
    let dstAbs = lexicalPath(auth, dst);
    if (!exact && fs.statSync(dstAbs, { throwIfNoEntry: false })?.isDirectory()) dstAbs = path.join(dstAbs, path.basename(srcAbs));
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
    if (there || this.server.buffers.all().some(sb => sb.file && under(sb.file, dstReal))) throw new ProtoError('bad_request', 'destination exists');
    return { srcReal, dstReal, st, dir };
  }
  async copy(src: unknown, dst: unknown, listed?: unknown, exact = false): Promise<{ ok: true; src: string; dst: string; dir: boolean }> {
    const { srcReal, dstReal, st, dir } = this.copyOperands(src, dst, exact);
    const pin = listed === undefined ? undefined : pinListed(srcReal, listed);
    try {
      if (pin && st.isSymbolicLink()) {
        const link = fs.readlinkSync(pin.entry, { encoding: 'buffer' }); pin.recheck();
        await fs.promises.symlink(link, dstReal);
      } else if (pin) {
        const fd = fs.openSync(pin.entry, dir ? directoryFlags : regularFlags);
        try {
          pin.check(fd, false);
          const now = fs.fstatSync(fd);
          if (dir) await copyDirectory(anchorOf(fd) + '/.', dstReal, now.mode);
          else if (now.isFile()) await fs.promises.copyFile(anchorOf(fd), dstReal, fs.constants.COPYFILE_EXCL);
          else throw new ProtoError('refused_path', 'Not a regular file');
        } finally { fs.closeSync(fd); }
      } else if (dir) await copyDirectory(srcReal, dstReal, st.mode);
      else await fs.promises.cp(srcReal, dstReal, { force: false, errorOnExist: true, verbatimSymlinks: true });
    } catch (e) { throw bad(e); } finally { pin?.close(); }
    fsyncDir(path.dirname(dstReal));
    this.server.log.info('fs-copy', { src: srcReal, dst: dstReal, dir });
    return { ok: true, src: srcReal, dst: dstReal, dir };
  }

  /* Use the actual operation's authority rules, including unsaved destination
     buffers. Checking access is advisory; the eventual mutation is still checked. */
  preflight(op: unknown, src: unknown, dst: unknown, listed: unknown): true {
    const writeDir = fs.constants.W_OK | fs.constants.X_OK;
    const removable = (real: string, entry: fs.Stats) => {
      const parent = path.dirname(real);
      fs.accessSync(parent, writeDir);
      const dir = fs.statSync(parent), uid = process.geteuid?.();
      if (dir.mode & 0o1000 && uid !== undefined && uid !== 0 && uid !== dir.uid && uid !== entry.uid)
        throw new ProtoError('refused_path', `${real}: sticky directory`);
    };
    try {
      if (op === 'delete') {
        const real = realEntry(lexicalPath(this.auth, src));
        checkOperand(this.auth, real);
        pinListed(real, listed).close();
        removable(real, fs.lstatSync(real));
      } else {
        if (op !== 'rename' && op !== 'copy') throw new ProtoError('bad_request', 'Unknown batch operation');
        const { srcReal, dstReal, st, dir } = op === 'rename'
          ? this.server.buffers.renameOperands(src, dst, true) : this.copyOperands(src, dst, true);
        pinListed(srcReal, listed).close();
        const to = path.dirname(dstReal);
        fs.accessSync(to, writeDir);
        if (op === 'rename') {
          if (fs.lstatSync(dstReal, { throwIfNoEntry: false })) throw new ProtoError('bad_request', 'destination exists');
          removable(srcReal, st);
          if (st.dev !== fs.statSync(to).dev) throw new ProtoError('bad_request', 'Cannot rename to another file system; copy it (C), then delete it here (D)');
        } else if (!st.isSymbolicLink()) {
          if (!dir && !st.isFile()) throw new ProtoError('refused_path', 'Not a regular file');
          fs.accessSync(srcReal, fs.constants.R_OK | (dir ? fs.constants.X_OK : 0));
        }
      }
      return true;
    } catch (e) { throw bad(e); }
  }

  /* fs-mkdir [{path}]: make a directory and the parents it lacks. */
  mkdir(p: unknown): { ok: true; path: string } {
    const abs = lexicalPath(this.auth, p);
    const { real, exists } = futurePath(abs);
    if (exists) throw new ProtoError('bad_request', `${real} exists`);
    checkOperand(this.auth, real);
    try { fs.mkdirSync(real, { recursive: true }); } catch (e) { throw bad(e); }
    fsyncDir(path.dirname(real));
    this.server.log.info('fs-mkdir', { path: real });
    return { ok: true, path: real };
  }

  install(): void {
    const D = (name: string, fn: (a: Record<string, unknown>) => unknown) => this.server.defineCommand(name, async (_client, args) => ({ value: await fn(arg(args)) }));
    this.server.defineCommand('fs-list', async (client, args, ctx) => ({ value: await this.list(client, ctx.editorFrame ?? null, arg(args)) }));
    this.server.defineCommand('fs-list-cancel', (client, args, ctx) => {
      const { request } = arg(args);
      const scan = Number.isSafeInteger(request) && this.listingRequest(client, ctx.editorFrame ?? null, request);
      if (scan) scan.cancel();
      return { value: !!scan };
    });
    // Cursors belong to their logical frame (when present) and are never reusable by another connection.
    this.server.defineCommand('fs-project-files', async (client, args, ctx) => {
      const { dir, cursor } = arg(args);
      return { value: await this.projectFiles(client, ctx.editorFrame ?? null, dir, cursor) };
    });
    this.server.defineCommand('fs-project-files-cancel', (client, args, ctx) =>
      ({ value: this.cancelProject(client, ctx.editorFrame ?? null, arg(args).cursor) }));
    this.server.onDisconnect(client => {
      for (const scan of this.listings) if (scan.client === client) scan.cancel();
      for (const scan of this.projects.values()) if (scan.client === client) this.expireProject(scan);
    });
    D('fs-stat', a => this.stat(a.path, a.parent === true));
    this.server.defineCommand('fs-visit-listed', (client, args) => {
      const a = arg(args), real = realEntry(lexicalPath(this.auth, a.path));
      if (this.auth.inRefused(real)) throw new ProtoError('refused_path', `${real}: refused`);
      const pin = pinListed(real, a.listed, true);
      try {
        const id = this.auth.idOf(this.auth.checkRead(canonicalFilePath(pin.entry)));
        this.server.debugger?.checkViewAccess(client, id);
        const sb = this.server.buffers.listedBuffer(id, pin.check);
        return { value: { id: sb.id, incarnation: sb.incarnation } };
      } finally { pin.close(); }
    });
    D('fs-preview', a => this.preview(a.path));
    D('fs-diff-text', a => this.diffText(a.path));
    D('fs-delete', a => a.dir !== undefined || a.identity !== undefined || a.name !== undefined
      ? this.deleteListed(a.dir, a.identity, a.name, a.recursive === true, a.listed)
      : this.delete(a.path, a.recursive === true));
    D('fs-preflight', a => this.preflight(a.op, a.src, a.dst, a.listed));
    D('fs-copy', a => this.copy(a.src, a.dst, a.listed, a.exact === true));
    D('fs-mkdir', a => this.mkdir(a.path));
  }
}

export async function install(server: Server): Promise<void> { new Fs(server).install(); }
