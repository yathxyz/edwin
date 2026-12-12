// The POSIX process fixture's real filesystem counterpart to worktree_index.rs.
import { createHash, randomBytes } from 'node:crypto';
import { constants as C } from 'node:fs';
import { lstat, open, mkdir, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
const MAX = 64 << 20;
const stale = () => new Error('Git status changed or could not be verified; nothing was written. Review the refreshed status and try again');
async function read(p: string) {
  const f = await open(p, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const st = await f.stat({ bigint: true });
    if (!st.isFile() || st.size > MAX) throw stale();
    const bytes = Buffer.alloc(Number(st.size));
    for (let at = 0; at < bytes.length;) { const { bytesRead } = await f.read(bytes, at, bytes.length - at, at); if (!bytesRead) throw stale(); at += bytesRead; }
    const current = await lstat(p, { bigint: true });
    if (st.ino !== current.ino || st.dev !== current.dev || st.ctimeNs !== current.ctimeNs) throw stale();
    const dir = await lstat(path.dirname(p), { bigint: true });
    return { bytes, mode: Number(st.mode & 0o777n), rev: `${dir.dev}:${dir.ino}:${st.dev}:${st.ino}:${st.ctimeNs}:${createHash('sha256').update(bytes).digest('hex')}` };
  } finally { await f.close(); }
}
async function version(index: string, base: string) {
  const file = await read(index);
  if (!base) return file;
  if (!/^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw stale();
  const shared = await read(path.join(path.dirname(index), base));
  file.rev += `|${base}|${createHash('sha256').update(shared.bytes).digest('hex')}`;
  return file;
}
export function gitIndexHost() {
  type Tx = { index: string; lock: FileHandle; rev: string; candidate: string };
  const held = new Map<string, Tx>();
  const locked = async (tx: Tx) => {
    const named = await lstat(tx.index + '.lock', { bigint: true }), fd = await tx.lock.stat({ bigint: true });
    return named.ino === fd.ino && named.dev === fd.dev;
  };
  const close = async (tx: Tx, installed: boolean) => {
    try { if (!installed && await locked(tx)) await unlink(tx.index + '.lock'); }
    finally {
      await tx.lock.close();
      for (const p of [tx.candidate, tx.candidate + '.lock']) await unlink(p).catch(e => { if (e.code !== 'ENOENT') throw e; });
      await rmdir(path.dirname(tx.candidate));
    }
  };
  return async (op: 'revision' | 'prepare' | 'install' | 'abort', p: string, rev: string): Promise<string | null> => {
    const index = path.join(p, 'index');
    if (op === 'revision') return version(index, rev).then(x => x.rev, e => { if (!rev && e.code === 'ENOENT') return 'absent'; throw e; });
    if (op === 'prepare') {
      const dir = path.join(p, '.edwin-index-' + randomBytes(8).toString('hex'));
      await mkdir(dir, { mode: 0o700 });
      let lock: FileHandle;
      try { lock = await open(index + '.lock', 'wx', 0o600); } catch (e) { await rmdir(dir); throw e; }
      const candidate = path.join(dir, 'index'), tx = { index, candidate, rev, lock };
      try {
        const now = await version(index, rev.split('|')[1] ?? ''); if (now.rev !== rev) throw stale();
        const f = await open(candidate, 'wx', 0o600); try { await f.writeFile(now.bytes); } finally { await f.close(); }
        await lock.chmod(now.mode); held.set(candidate, tx); return candidate;
      } catch (e) { await close(tx, false); throw e; }
    }
    const tx = held.get(p); if (!tx) throw stale(); held.delete(p);
    let installed = false;
    try {
      if (op === 'install') {
        const candidate = await read(tx.candidate);
        await tx.lock.writeFile(candidate.bytes); await tx.lock.sync();
        if ((await version(tx.index, tx.rev.split('|')[1] ?? '')).rev !== tx.rev || !await locked(tx)) throw stale();
        await rename(tx.index + '.lock', tx.index); installed = true;
        const dir = await lstat(path.dirname(tx.index), { bigint: true }), st = await tx.lock.stat({ bigint: true });
        return `${dir.dev}:${dir.ino}:${st.dev}:${st.ino}:${st.ctimeNs}:${candidate.rev.slice(candidate.rev.lastIndexOf(':') + 1)}`;
      }
      return null;
    } finally { await close(tx, installed); }
  };
}
