import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, lstatSync, openSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { BigIntStats, PathLike } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

export type CheckedProjectFile = { root: string; rootIdentity: string; revision: string };

const id = (s: BigIntStats) => `${s.dev}:${s.ino}`;
// Match the test backend's polling and opened-file stamps without synchronous path lookups.
export function diagnosticProbe(stamp: (s: BigIntStats) => string, revision = stamp) {
  return async (name: string, register: (cancel: () => void) => void) => {
    let cancelled = false; register(() => { cancelled = true; });
    const [real, entry, referent] = await Promise.all([realpath(name), lstat(name, { bigint: true }), stat(name, { bigint: true })]);
    return cancelled || !referent.isFile() ? null : { real, entry: revision(entry), referent: revision(referent), stamp: stamp(referent) };
  };
}
function directEntry(name: PathLike) {
  const entry = lstatSync(name, { bigint: true, throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error('Linked or non-regular file');
  return entry;
}
export function directFileIdentity(name: PathLike) {
  const st = directEntry(name);
  return st ? id(st) : null;
}

// Match the native bounded, no-follow regular-file read even if the name changes before open.
export function readRegular(name: string, limit: number): string | null {
  let fd: number;
  try { fd = openSync(name, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit) throw new Error('Not a bounded regular file');
    const bytes = Buffer.alloc(st.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const got = readSync(fd, bytes, n, bytes.length - n, null);
      if (!got) break;
      n += got;
    }
    if (n !== st.size) throw new Error('File size changed during bounded read');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, n));
  } finally { closeSync(fd); }
}

// Files on the real filesystem, with native-like path/byte checks and descriptor-based write receipts.
// This models the editor interface; native tests cover interleaving and OS-specific enforcement.
export function checkedLocalFiles(cwd: string, codec: typeof EdFileCodec) {
  const path = (name: string) => resolve(cwd, name);
  const stamp = (s: BigIntStats) => `${id(s)}:${s.mtimeNs}:${s.size}`;
  const readOnly = (name: string, s: BigIntStats) => {
    if ((s.mode & 0o222n) === 0n) return true;
    try { accessSync(name, constants.W_OK); return false; } catch { return true; }
  };
  const revision = (s: BigIntStats, bytes: Uint8Array, parent: string, location: string, ro: boolean): EdDiskFileRevision => ({
    kind: 'file', parent, location, identity: id(s), stamp: stamp(s), content: createHash('sha256').update(bytes).digest('hex'),
    links: Number(s.nlink),
    permissions: `${s.mode}:${s.uid}:${s.gid}:${s.ctimeNs}:${ro}`, readOnly: ro || undefined,
  });
  function snapshot(name: string, forExport = false, hint?: EdDiskFileRevision, limit?: number) {
    if (forExport) {
      const entry = directEntry(name), leaf = basename(name), folded = leaf.toUpperCase();
      if (entry && entry.nlink !== 1n) throw new Error('Ambiguous hard-linked target');
      if (entry && entry.mode & 0o6002n) throw new Error('Unsafe export target permissions');
      if (readdirSync(dirname(name)).some(n => n !== leaf && n.toUpperCase() === folded)) throw new Error('Ambiguous case variant');
    }
    const dir = dirname(name), parent = `${realpathSync(dir)}:${id(statSync(dir, { bigint: true }))}:${basename(name)}`;
    const entry = lstatSync(name, { throwIfNoEntry: false });
    if (!entry) return { diskRevision: { kind: 'missing', parent } as const };
    const s = statSync(name, { bigint: true, throwIfNoEntry: false });
    if (!s?.isFile()) return { diskRevision: { kind: 'other' } as const };
    const resolved = entry.isSymbolicLink() ? realpathSync(name) : null;
    const location = resolved ? `${parent}:${id(statSync(dirname(resolved), { bigint: true }))}:${resolved}` : parent;
    const fd = openSync(name, 'r');
    try {
      const st = fstatSync(fd, { bigint: true }), ro = readOnly(name, st);
      if (limit !== undefined && st.size > limit) throw new Error('Not a bounded regular file');
      if (!forExport && hint && hint.parent === parent && hint.location === location && hint.identity === id(st) &&
          hint.stamp === stamp(st) && hint.links === Number(st.nlink) && hint.permissions === `${st.mode}:${st.uid}:${st.gid}:${st.ctimeNs}:${ro}`)
        return { diskRevision: hint, mode: st.mode, links: st.nlink };
      const bytes = readFileSync(fd);
      return { bytes, diskRevision: revision(st, bytes, parent, location, ro), mode: st.mode, links: st.nlink };
    } finally { closeSync(fd); }
  }
  const files = {
    cwd, resolve: path, label: basename, exists: (name: string) => existsSync(path(name)), list: () => [] as string[],
    truename(name: string) { const p = path(name); return existsSync(p) ? realpathSync(p) : p; },
    sameFile(a: string, b: string) {
      const x = statSync(path(a), { bigint: true, throwIfNoEntry: false }), y = statSync(path(b), { bigint: true, throwIfNoEntry: false });
      return !!x && !!y && x.dev === y.dev && x.ino === y.ino;
    },
    stamp(name: string, directory = false) {
      const s = statSync(path(name), { bigint: true, throwIfNoEntry: false });
      return (directory ? s?.isDirectory() : s?.isFile()) ? stamp(s!) : null;
    },
    read: (name: string) => existsSync(path(name)) ? readFileSync(path(name), 'utf8') : null,
    readRegular: (name: string, limit: number) => readRegular(path(name), limit),
    readDisk: (name: string, coding?: EdFileCoding) => existsSync(path(name)) ? codec.decode(readFileSync(path(name)), coding) : null,
    afterWrite: undefined as ((name: string) => void) | undefined,
    write(name: string, text: string, format?: EdFileFormat) {
      name = path(name);
      const bytes = format ? codec.encode(text, format) : text;
      const entry = lstatSync(name, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink() || entry && entry.nlink > 1) writeFileSync(name, bytes);
      else {
        writeFileSync(name + '.replacement', bytes, { mode: entry?.mode });
        renameSync(name + '.replacement', name);
      }
      files.afterWrite?.(name);
    },
    boundedVisit(name: string, limit: number, follow: boolean) {
      name = path(name); if (!follow) directEntry(name);
      const s = snapshot(name, false, undefined, limit);
      return s.diskRevision.kind === 'file' && s.bytes ? { ...codec.decode(s.bytes), bytes: s.bytes.length,
        revision: s.diskRevision.content, diskRevision: s.diskRevision } : null;
    },
    entryIdentity(name: string) { return directFileIdentity(path(name)); },
    diskState: (name: string, forExport = false, hint?: EdDiskFileRevision) => snapshot(path(name), forExport, hint).diskRevision,
    readWithRevision(name: string, coding?: EdFileCoding, _known?: unknown, forExport = false) {
      const s = snapshot(path(name), forExport);
      if (s.diskRevision.kind === 'other') throw new Error('Not a regular file');
      if (s.diskRevision.kind === 'missing') return { diskRevision: s.diskRevision };
      return { ...codec.decode(s.bytes!, coding), revision: s.diskRevision.content, diskRevision: s.diskRevision };
    },
    writeChecked(name: string, text: string, format: EdFileFormat | undefined, expected: EdWritableDiskRevision, allowReadOnly = false, forExport = false) {
      name = path(name);
      const s = snapshot(name, forExport), now = s.diskRevision;
      if (now.kind === 'other' || now.parent !== expected.parent || now.kind !== expected.kind || (now.kind === 'file' &&
          (expected.kind !== 'file' || now.location !== expected.location || now.identity !== expected.identity || now.content !== expected.content || now.links !== expected.links ||
            now.permissions !== expected.permissions))) throw new Error('changed on disk before writing');
      if (now.kind === 'file' && now.readOnly && !allowReadOnly) throw new Error('Permission denied: target is read-only');
      const bytes = codec.encode(text, format ?? { encoding: 'utf-8', bom: false, eol: 'lf', binary: false });
      const inPlace = now.kind === 'file' && (now.parent !== now.location || s.links! > 1n);
      const temp = now.kind === 'file' && !inPlace ? name + '.replacement' : name;
      const fd = openSync(temp, inPlace ? 'r+' : 'wx', s.mode === undefined ? (forExport ? 0o644 : undefined) : Number(s.mode & 0o7777n));
      let installed = false;
      try {
        writeFileSync(fd, bytes);
        if (inPlace) {
          // File-descriptor writes start at the beginning, but don't truncate inherited trailing bytes.
          ftruncateSync(fd, bytes.length);
        } else if (now.kind === 'file') {
          fchmodSync(fd, Number(s.mode! & 0o7777n));
          renameSync(temp, name);
        }
        installed = true;
        const st = fstatSync(fd, { bigint: true });
        const receipt = revision(st, bytes, now.parent, now.kind === 'file' ? now.location : now.parent, readOnly(name, st));
        files.afterWrite?.(name);
        return receipt;
      } finally {
        closeSync(fd);
        if (!installed && temp !== name) rmSync(temp, { force: true });
      }
    },
  };
  return files;
}
