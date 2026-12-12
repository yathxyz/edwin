import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import '../src/file-codec.ts';
import type { Edwin } from './headless.mts';
import { readRegular } from './checked-local-files.mts';
import { setTimeout } from 'node:timers/promises';

/* The replay gate stays up through its own turn and any microtasks it starts. Wait for its actual release
   before checking that no child escaped or running another command. The abort signal only guards a stuck gate. */
export async function afterReplay(proc: { replaying(): boolean }): Promise<void> {
  const signal = AbortSignal.timeout(20_000);
  while (proc.replaying()) await setTimeout(0, undefined, { signal });
}

interface Listed { parentIdentity: string; entryRevision: string; referent?: string }
const stats = { bigint: true, throwIfNoEntry: false } as const;
const id = (s: fs.BigIntStats) => `${s.dev}:${s.ino}`;
const revision = (s: fs.BigIntStats) => `${id(s)}:${s.ctimeNs}:${s.size}`;
const stale = (): never => { throw new Error('Listed file or directory changed'); };
const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;

/** Match VC and Dired's native identity contract on a real Node fixture. Existing entry
 * metadata (including link targets and modes) stays intact. A pathname stat alone is
 * never a receipt for bytes read later: compare the descriptor before and after the read. */
export function installVcPathIdentities(files: Edwin, Ed: Edwin, language?: Edwin) {
  const image = globalThis as unknown as { L: Edwin }; // loadEdwin installs the interpreter here; freshFrame passes its own.
  // Keep the real disk stamps, not a five-second background poll that can
  // rewrite a fixture buffer mid-command and hold the process open afterwards.
  (language ?? image.L).call('global-auto-revert-mode', [0]);
  const tree = files.tree, original = tree.entry.bind(tree);
  files.readRegular ??= (name: string, limit: number) => readRegular(files.resolve(name), limit);
  files.stamp = (name: string, directory = false) => {
    const s = fs.statSync(files.resolve(name), stats);
    return s && (directory ? s.isDirectory() : s.isFile()) ? revision(s) : null;
  };
  tree.entry = (p: string) => {
    const e = original(p); if (!e) return null;
    const s = fs.lstatSync(p, stats); if (!s) return null;
    if (!s.isSymbolicLink()) return { ...e, revision: revision(s) };
    const target = fs.statSync(p, stats);
    return { ...e, revision: revision(s), referent: target && revision(target) };
  };
  function withDir<T>(p: string, fn: (fd: number, dir: fs.BigIntStats) => T) {
    const fd = fs.openSync(p, flags | fs.constants.O_DIRECTORY);
    try {
      const dir = fs.fstatSync(fd, { bigint: true }), result = fn(fd, dir);
      if (revision(fs.fstatSync(fd, { bigint: true })) !== revision(dir) ||
          revision(fs.lstatSync(p, { bigint: true })) !== revision(dir)) stale();
      return result;
    } finally { fs.closeSync(fd); }
  }
  tree.probe = async (parent: string, leaf: string) => {
    if (!leaf || leaf === '.' || leaf === '..' || path.basename(leaf) !== leaf) stale();
    return withDir(parent, (_fd, dir) => {
      const e = tree.entry(path.join(parent, leaf));
      return { dir: fs.realpathSync(parent), identity: revision(dir), entry: e && { ...e, name: leaf } };
    });
  };
  function check(name: string, guard: Listed, opened: fs.BigIntStats) {
    const parent = fs.statSync(path.dirname(name), stats), entry = fs.lstatSync(name, stats);
    if (!parent || !entry || revision(parent) !== guard.parentIdentity ||
        revision(entry) !== guard.entryRevision || revision(opened) !== guard.referent) stale();
  }
  tree.list = (p: string, guard?: Listed, spelling = p, limit = 10_001) =>
    withDir(p, (fd, dir) => {
      const name = files.resolve(spelling);
      if (guard) check(name, guard, dir);
      // List the pinned descriptor, not the result of reopening a mutable pathname.
      const stream = fs.opendirSync((process.platform === 'linux' ? '/proc/self/fd/' : '/dev/fd/') + fd);
      const names: string[] = [];
      try { for (let e; names.length < limit && (e = stream.readSync()); ) names.push(e.name); }
      finally { stream.closeSync(); }
      if (guard) check(name, guard, dir);
      return { names, identity: revision(dir) };
    });
  function read(name: string, coding?: EdFileCoding, guard?: Listed) {
    const parentPath = path.dirname(name);
    return withDir(parentPath, (_fd, parent) => {
      const location = `${fs.realpathSync(parentPath)}:${id(parent)}:${path.basename(name)}`;
      let fd: number;
      try { fd = fs.openSync(name, flags); }
      catch (e) {
        if (!guard && (e as NodeJS.ErrnoException).code === 'ENOENT')
          return { diskRevision: { kind: 'missing', parent: location } as const };
        throw e;
      }
      try {
        const s = fs.fstatSync(fd, { bigint: true });
        if (guard) check(name, guard, s);
        if (!s.isFile() || s.size > 16n * 1024n * 1024n) throw new Error('Not a bounded regular file');
        const bytes = Buffer.alloc(Number(s.size));
        for (let pos = 0; pos < bytes.length;) {
          const n = fs.readSync(fd, bytes, pos, bytes.length - pos, null); if (!n) stale();
          pos += n;
        }
        const after = fs.fstatSync(fd, { bigint: true });
        if (revision(s) !== revision(after)) stale();
        if (guard) check(name, guard, after);
        const ro = !(s.mode & 0o222n), content = createHash('sha256').update(bytes).digest('hex');
        const diskRevision: EdDiskFileRevision = { kind: 'file', identity: id(s), stamp: revision(s), content,
          parent: location, location, links: Number(s.nlink), permissions: `${s.mode}:${s.uid}:${s.gid}:${s.ctimeNs}:${ro}`, readOnly: ro || undefined };
        return { ...globalThis.EdFileCodec.decode(bytes, coding), revision: revision(s), diskRevision };
      } finally { fs.closeSync(fd); }
    });
  }
  files.readWithRevision ??= (n: string, coding?: EdFileCoding) => read(files.truename(files.resolve(n)), coding);
  tree.readListed = async (p: string, guard: Listed) => {
    const disk = read(p, undefined, guard);
    if (!('text' in disk) || disk.text === undefined) return stale();
    const { text, revision, diskRevision, ...format } = disk;
    return { rope: new (Ed.E.current.rope.constructor)(text), format, revision, diskRevision, diskStamp: diskRevision.stamp };
  };
}
