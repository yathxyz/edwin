import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

// Files on the real filesystem, with native-like path/byte checks and descriptor-based write receipts.
// This models the editor interface; native tests cover interleaving and OS-specific enforcement.
export function checkedLocalFiles(cwd: string, codec: typeof EdFileCodec) {
  const path = (name: string) => resolve(cwd, name);
  const id = (s: BigIntStats) => `${s.dev}:${s.ino}`;
  const stamp = (s: BigIntStats) => `${id(s)}:${s.mtimeNs}:${s.size}`;
  const readOnly = (name: string, s: BigIntStats) => {
    if ((s.mode & 0o222n) === 0n) return true;
    try { accessSync(name, constants.W_OK); return false; } catch { return true; }
  };
  const revision = (s: BigIntStats, bytes: Uint8Array, parent: string, location: string, ro: boolean): EdDiskFileRevision => ({
    kind: 'file', parent, location, identity: id(s), stamp: stamp(s), content: createHash('sha256').update(bytes).digest('hex'),
    permissions: `${s.mode}:${s.uid}:${s.gid}:${s.ctimeNs}:${ro}`, readOnly: ro || undefined,
    mode: Number(s.mode & 0o7777n), links: Number(s.nlink),
  });
  function canonicalParent(name: string) {
    if (realpathSync(dirname(name)) !== dirname(name)) throw new Error('target directory spelling changed');
  }
  function parentIdentity(name: string) {
    const dir = dirname(name), parentIdentity = id(statSync(dir, { bigint: true }));
    return { parent: `${parentIdentity}:${basename(name)}`, parentIdentity };
  }
  function snapshot(name: string, materialize = false) {
    const dir = dirname(name);
    if (materialize) canonicalParent(name);
    const { parent } = parentIdentity(name);
    const entry = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!entry) return { diskRevision: { kind: 'missing', parent } as const };
    if (materialize && !readdirSync(dir).includes(basename(name))) throw new Error('target spelling changed');
    if (materialize && !entry.isFile()) throw new Error('not a regular file (link or other entry)');
    const s = materialize ? entry : statSync(name, { bigint: true, throwIfNoEntry: false });
    if (!s?.isFile()) return { diskRevision: { kind: 'other' } as const };
    const location = entry.isSymbolicLink() ? `${parent}:${realpathSync(name)}` : parent;
    const fd = openSync(name, constants.O_RDONLY | constants.O_NONBLOCK | (materialize ? constants.O_NOFOLLOW : 0));
    try {
      const st = fstatSync(fd, { bigint: true }), ro = readOnly(name, st);
      if (materialize) {
        if (st.nlink !== 1n) throw new Error('hard-linked target');
        if (st.mode & 0o6002n) throw new Error('unsafe target mode');
        if (ro) throw new Error('target is read-only');
      }
      const bytes = readFileSync(fd);
      return { bytes, diskRevision: revision(st, bytes, parent, location, ro), mode: st.mode, links: st.nlink };
    } finally { closeSync(fd); }
  }
  function readSnapshot(name: string, coding?: EdFileCoding, materialize = false) {
    const s = snapshot(path(name), materialize);
    if (s.diskRevision.kind === 'other') throw new Error('Not a regular file');
    if (s.diskRevision.kind === 'missing') return { diskRevision: s.diskRevision };
    return { ...codec.decode(s.bytes!, coding), revision: s.diskRevision.content, diskRevision: s.diskRevision };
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
    diskState: (name: string) => snapshot(path(name)).diskRevision,
    materializationEntry(name: string): EdMaterializationEntry {
      name = path(name); canonicalParent(name);
      const entry = lstatSync(name, { throwIfNoEntry: false });
      if (entry && !readdirSync(dirname(name)).includes(basename(name))) throw new Error('target spelling changed');
      return { kind: !entry ? 'missing' : entry.isFile() ? 'file' : 'other', ...parentIdentity(name) };
    },
    readMaterialization: (name: string, coding?: EdFileCoding) => readSnapshot(name, coding, true),
    readWithRevision: (name: string, coding?: EdFileCoding) => readSnapshot(name, coding),
    replaceCheckedEntry(name: string, text: string, format: EdFileFormat | undefined, expected: EdWritableDiskRevision): EdDiskFileRevision {
      return files.writeChecked(name, text, format, expected, false, true);
    },
    writeChecked(name: string, text: string, format: EdFileFormat | undefined, expected: EdWritableDiskRevision, allowReadOnly = false, materialize = false) {
      name = path(name);
      const s = snapshot(name, materialize), now = s.diskRevision;
      if (now.kind === 'other' || now.parent !== expected.parent || now.kind !== expected.kind || (now.kind === 'file' &&
          (expected.kind !== 'file' || now.location !== expected.location || now.identity !== expected.identity || now.content !== expected.content ||
            ((materialize || allowReadOnly) && now.permissions !== expected.permissions)))) throw new Error('changed on disk before writing');
      if (now.kind === 'file' && now.readOnly && !allowReadOnly) throw new Error('Permission denied: target is read-only');
      const bytes = codec.encode(text, format ?? { encoding: 'utf-8', bom: false, eol: 'lf', binary: false });
      const inPlace = now.kind === 'file' && (now.parent !== now.location || s.links! > 1n);
      const temp = now.kind === 'file' && !inPlace ? name + '.replacement' : name;
      const fd = openSync(temp, inPlace ? 'r+' : 'wx', materialize ? (now.kind === 'missing' ? 0o644 : 0o600) :
        s.mode === undefined ? undefined : Number(s.mode & 0o7777n));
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
