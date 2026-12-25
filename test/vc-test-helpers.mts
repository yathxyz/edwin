import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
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

/** The operation is over: every child ended, and the last message since MARK is not one of an operation under way (it
 * started, it waits on the remote, its trust was declined). The outcome is said a while after the last child, once the
 * views are read again. */
const UNDER_WAY = /… \(see \*vc-process\*\)$|: waiting on the remote, .* cancels it$|^Trust declined/;
export function operationOver(proc: { running(): unknown[] }, mark: number): boolean {
  const { Ed } = globalThis as unknown as { Ed: Edwin };
  const last = Ed.getBuffer('*Messages*').text.slice(mark).trimEnd().split('\n').at(-1);
  return !!last && !UNDER_WAY.test(last) && !proc.running().length;
}

/** Hold a background command before its dispatch checks, without replacing the real child. */
export function pauseVcRun(matches: (args: string[]) => boolean) {
  const { Vc } = globalThis as unknown as { Vc: Edwin };
  const { run, start } = Vc, gate = Promise.withResolvers<void>();
  let entered = false;
  const hold = (dispatch: Edwin) => async (repo: Edwin, args: string[], opts: Edwin) => {
    if (matches(args)) { entered = true; await gate.promise; }
    return dispatch(repo, args, opts);
  };
  Vc.run = hold(run);
  Vc.start = hold(start);
  return {
    get entered() { return entered; },
    resume() { Vc.run = run; Vc.start = start; gate.resolve(); },
  };
}

interface Listed { parentIdentity: string; entryRevision: string; referent?: string }
interface ListedRoot { path: string; revision: string }
const stats = { bigint: true, throwIfNoEntry: false } as const;
const id = (s: fs.BigIntStats) => `${s.dev}:${s.ino}`;
const revision = (s: fs.BigIntStats) => `${id(s)}:${s.ctimeNs}:${s.size}`;
const stale = (): never => { throw new Error('Listed file or directory changed'); };
const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;
const descriptor = (fd: number) => (process.platform === 'linux' ? '/proc/self/fd/' : '/dev/fd/') + fd;
function byteLimit(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid byte limit');
  return Math.min(n, 32 << 20);
}

async function boundedBytes(fd: FileHandle, st: fs.BigIntStats, limit: number, checkCancelled?: () => void) {
  checkCancelled?.();
  if (!st.isFile() || st.size > limit) throw new Error('Not a bounded regular file');
  const bytes = Buffer.alloc(Number(st.size));
  for (let pos = 0; pos < bytes.length;) {
    checkCancelled?.();
    const { bytesRead } = await fd.read(bytes, pos, Math.min(64 << 10, bytes.length - pos), null);
    if (!bytesRead) stale();
    pos += bytesRead;
  }
  if ((await fd.read(Buffer.alloc(1), 0, 1, null)).bytesRead ||
      revision(await fd.stat({ bigint: true })) !== revision(st)) stale();
  return bytes;
}

async function regularMetadata(name: string, limit: number) {
  limit = byteLimit(limit);
  let fd;
  try { fd = await fs.promises.open(name, flags); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
  try {
    const st = await fd.stat({ bigint: true });
    const bytes = await boundedBytes(fd, st, limit);
    if (revision(await fs.promises.lstat(name, { bigint: true })) !== revision(st)) stale();
    const file = globalThis.EdFileCodec.decode(bytes);
    return file.binary || file.encoding === 'utf-16be' || file.encoding === 'utf-16le' ? null : file.text;
  } finally { await fd.close(); }
}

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
  files.readRegularTextAsync ??= (name: string, limit: number) => regularMetadata(files.resolve(name), limit);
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
      const stream = fs.opendirSync(descriptor(fd));
      const names: string[] = [];
      try { for (let e; names.length < limit && (e = stream.readSync()); ) names.push(e.name); }
      finally { stream.closeSync(); }
      if (guard) check(name, guard, dir);
      return { names, identity: revision(dir) };
    });
  function snapshot(bytes: Buffer, s: fs.BigIntStats, location: string, coding?: EdFileCoding) {
    const ro = !(s.mode & 0o222n), content = createHash('sha256').update(bytes).digest('hex');
    const diskRevision: EdDiskFileRevision = { kind: 'file', identity: id(s), stamp: revision(s), content,
      parent: location, location, links: Number(s.nlink), permissions: `${s.mode}:${s.uid}:${s.gid}:${s.ctimeNs}:${ro}`, readOnly: ro || undefined };
    return { ...globalThis.EdFileCodec.decode(bytes, coding), revision: revision(s), diskRevision };
  }
  function read(name: string, coding?: EdFileCoding, limit = 16 << 20) {
    const max = Math.min(16 << 20, byteLimit(limit));
    const parentPath = path.dirname(name);
    return withDir(parentPath, (dir, parent) => {
      const location = `${fs.realpathSync(parentPath)}:${id(parent)}:${path.basename(name)}`;
      let fd: number;
      try { fd = fs.openSync(path.join(descriptor(dir), path.basename(name)), flags); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
          return { diskRevision: { kind: 'missing', parent: location } as const };
        throw e;
      }
      try {
        const s = fs.fstatSync(fd, { bigint: true });
        if (!s.isFile() || s.size > max) throw new Error('Not a bounded regular file');
        const bytes = Buffer.alloc(Number(s.size));
        for (let pos = 0; pos < bytes.length;) {
          const n = fs.readSync(fd, bytes, pos, bytes.length - pos, null); if (!n) stale();
          pos += n;
        }
        if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null)) stale();
        const after = fs.fstatSync(fd, { bigint: true });
        if (revision(s) !== revision(after)) stale();
        return { ...snapshot(bytes, s, location, coding), bytes: bytes.length };
      } finally { fs.closeSync(fd); }
    });
  }
  files.readWithRevision ??= (n: string, coding?: EdFileCoding) => read(files.truename(files.resolve(n)), coding);
  files.readForBoundedVisit ??= (n: string, limit: number, follow: boolean) => {
    const name = files.resolve(n), disk = read(follow ? files.truename(name) : name, undefined, limit);
    return 'text' in disk ? disk : null;
  };
  tree.checkedListedReads = true;
  tree.readListed = async (name: string, guard: Listed, register: (cancel: () => void) => void, limit = 16 << 20, root?: ListedRoot) => {
    let cancelled = false;
    register(() => { cancelled = true; });
    const alive = () => { if (cancelled) throw new Error('File I/O cancelled'); };
    const max = Math.min(16 << 20, byteLimit(limit)), base = root?.path ?? path.dirname(name);
    const rel = path.relative(base, name), parts = rel.split(path.sep);
    if (!rel || path.isAbsolute(rel) || parts.includes('..')) return stale();
    async function walk(dir: string, i: number): Promise<ReturnType<typeof snapshot>> {
      alive();
      const handle = await fs.promises.open(dir, flags | fs.constants.O_DIRECTORY);
      try {
        const st = await handle.stat({ bigint: true });
        if (!i && root && revision(st) !== root.revision) return stale();
        const child = path.join(descriptor(handle.fd), parts[i]);
        let result;
        if (i < parts.length - 1) result = await walk(child, i + 1);
        else {
          if (revision(st) !== guard.parentIdentity) return stale();
          const entry = await fs.promises.lstat(child, { bigint: true });
          if (revision(entry) !== guard.entryRevision) return stale();
          const fd = await fs.promises.open(child, !root && entry.isSymbolicLink() ? flags & ~fs.constants.O_NOFOLLOW : flags);
          try {
            const opened = await fd.stat({ bigint: true });
            check(name, guard, opened);
            const bytes = await boundedBytes(fd, opened, max, alive);
            check(name, guard, opened);
            const location = `${await fs.promises.realpath(path.dirname(name))}:${id(st)}:${path.basename(name)}`;
            result = snapshot(bytes, opened, location);
          } finally { await fd.close(); }
        }
        if (revision(await fs.promises.lstat(dir, { bigint: true })) !== revision(st)) return stale();
        return result;
      } finally { await handle.close(); }
    }
    const { text, revision: rev, diskRevision, ...format } = await walk(base, 0);
    alive();
    return { rope: new (Ed.E.current.rope.constructor)(text), format, revision: rev, diskRevision, diskStamp: diskRevision.stamp };
  };
}
