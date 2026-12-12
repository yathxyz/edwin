// The POSIX process fixture's real filesystem counterpart to worktree_index.rs.
import { createHash, randomBytes } from 'node:crypto';
import { constants as C, type BigIntStats } from 'node:fs';
import { lstat, open, mkdir, rename, rmdir, unlink, realpath, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
const MAX = 64 << 20;
const stale = () => new Error('Git status changed or could not be verified; nothing was written. Review the refreshed status and try again');
async function read(p: string, limit = MAX) {
  const f = await open(p, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const st = await f.stat({ bigint: true });
    if (!st.isFile() || st.size > limit) throw stale();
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
interface Guard {
  root: string; common: string; paths: string[];
  directories: readonly { path: string; real: string }[];
  files: readonly { path: string; content: string | null }[];
}
async function witnesses(admin: string, guard: Guard) {
  const out: string[] = [];
  const absent = (e: NodeJS.ErrnoException): null => { if (e.code === 'ENOENT') return null; throw e; };
  const text = async (p: string) => {
    const real = await realpath(p).catch(absent);
    return real && (await read(real, 65536)).bytes.toString('utf8');
  };
  const stamp = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.mode}:${s.isDirectory() ? '' : `${s.ctimeNs}:${s.size}`}`;
  const observe = async (p: string) => {
    const s = await lstat(p, { bigint: true }).catch(absent);
    out.push(p, s ? stamp(s) : 'absent');
    if (s?.isSymbolicLink()) { const r = await stat(p, { bigint: true }).catch(absent); out.push(r ? stamp(r) : 'dangling'); }
    return s;
  };
  const refs = async (admin: string, common: string) => {
    for (const base of new Set([admin, common])) {
      const list = path.join(base, 'reftable/tables.list'); await observe(list);
      for (const n of (await text(list) ?? '').split('\n').filter(Boolean)) {
        if (!n.endsWith('.ref') || n.includes('/') || out.length > 4096) throw stale();
        await observe(path.join(path.dirname(list), n));
      }
    }
    let ref = path.join(admin, 'HEAD');
    for (let depth = 0; depth < 8; depth++) {
      await observe(ref); const line = await text(ref);
      if (line === null) {
        const packed = path.join(common, 'packed-refs');
        if (await observe(packed)) out.push((await read(packed)).rev);
        return;
      }
      out.push(line);
      if (!line.startsWith('ref: ')) return;
      const name = line.slice(5).trimEnd();
      if (!name.startsWith('refs/') || name.split('/').includes('..')) throw stale();
      ref = path.join(/^refs\/(?:bisect|worktree|rewritten)\//.test(name) ? admin : common, name);
    }
    throw stale();
  };
  for (const d of guard.directories) {
    if (await realpath(d.path) !== d.real) throw stale(); await observe(d.path); await observe(d.real);
  }
  for (const f of guard.files) {
    await observe(f.path); if (await text(f.path) !== f.content) throw stale();
  }
  await refs(admin, guard.common); await observe(guard.root);
  for (const p of guard.paths) {
    let at = guard.root, entry: BigIntStats | null = null;
    for (const c of p.split('/')) {
      if (!c || c === '..' || c === '.' || c === '.git') throw stale(); at = path.join(at, c); entry = await observe(at);
    }
    if (entry?.isDirectory()) {
      const marker = path.join(at, '.git'), s = await observe(marker);
      if (s) {
        const pointer = s.isDirectory() ? null : await text(marker);
        if (pointer !== null && !pointer.startsWith('gitdir: ')) throw stale();
        const nested = pointer === null ? marker : path.resolve(at, pointer.slice(8).trimEnd());
        const commondir = path.join(nested, 'commondir'); await observe(commondir);
        const common = path.resolve(nested, (await text(commondir))?.trimEnd() ?? '.');
        await observe(nested); await observe(common); await refs(nested, common);
      }
    }
  }
  return JSON.stringify(out);
}
export function gitIndexHost() {
  type Tx = { index: string; lock: FileHandle; rev: string; candidate: string; guard: Guard; witness: string; seal?: string };
  const held = new Map<string, Tx>();
  const locked = async (tx: Tx) => {
    const named = await lstat(tx.index + '.lock', { bigint: true }), fd = await tx.lock.stat({ bigint: true });
    return named.ino === fd.ino && named.dev === fd.dev;
  };
  const close = async (tx: Tx, installed: boolean) => {
    try { if (!installed && await locked(tx)) await unlink(tx.index + '.lock'); }
    finally {
      await tx.lock.close();
      for (const p of [tx.candidate, tx.candidate + '.lock', path.join(path.dirname(tx.candidate), 'proof')]) await unlink(p).catch(e => { if (e.code !== 'ENOENT') throw e; });
      await rmdir(path.dirname(tx.candidate));
    }
  };
  return async (op: 'revision' | 'prepare' | 'seal' | 'install' | 'abort', p: string, rev: string, guard?: Guard): Promise<string | null> => {
    const index = path.join(p, 'index');
    if (op === 'revision') return version(index, rev).then(x => x.rev, e => { if (!rev && e.code === 'ENOENT') return 'absent'; throw e; });
    if (op === 'prepare') {
      if (!guard) throw stale();
      const dir = path.join(p, '.edwin-index-' + randomBytes(8).toString('hex'));
      await mkdir(dir, { mode: 0o700 });
      let lock: FileHandle;
      try { lock = await open(index + '.lock', 'wx', 0o600); } catch (e) { await rmdir(dir); throw e; }
      const candidate = path.join(dir, 'index'), tx: Tx = { index, candidate, rev, lock, guard, witness: '' };
      try {
        tx.witness = await witnesses(p, guard);
        const now = await version(index, rev.split('|')[1] ?? ''); if (now.rev !== rev) throw stale();
        const f = await open(candidate, 'wx', 0o600); try { await f.writeFile(now.bytes); } finally { await f.close(); }
        await lock.chmod(now.mode); held.set(candidate, tx); return candidate;
      } catch (e) { await close(tx, false); throw e; }
    }
    const tx = held.get(p); if (!tx) throw stale();
    const proof = path.join(path.dirname(tx.candidate), 'proof');
    if (op === 'seal') {
      try {
        const sealed = await open(proof, 'wx', 0o400);
        try { await sealed.writeFile((await read(tx.candidate)).bytes); } finally { await sealed.close(); }
        await unlink(tx.candidate);
        tx.seal = (await read(proof)).rev;
        const base = await version(tx.index, tx.rev.split('|')[1] ?? ''); if (base.rev !== tx.rev) throw stale();
        const f = await open(tx.candidate, 'wx', 0o600); try { await f.writeFile(base.bytes); } finally { await f.close(); }
        return proof;
      } catch (e) { held.delete(p); await close(tx, false); throw e; }
    }
    held.delete(p);
    let installed = false;
    try {
      if (op === 'install') {
        const candidate = await read(proof); if (candidate.rev !== tx.seal) throw stale();
        if (!(await read(tx.candidate)).bytes.equals(candidate.bytes)) throw stale();
        await tx.lock.writeFile(candidate.bytes); await tx.lock.sync();
        if ((await version(tx.index, tx.rev.split('|')[1] ?? '')).rev !== tx.rev ||
            !(await read(tx.index + '.lock')).bytes.equals(candidate.bytes) ||
            await witnesses(path.dirname(tx.index), tx.guard) !== tx.witness || !await locked(tx)) throw stale();
        await rename(tx.index + '.lock', tx.index); installed = true;
        const dir = await lstat(path.dirname(tx.index), { bigint: true }), st = await tx.lock.stat({ bigint: true });
        return `${dir.dev}:${dir.ino}:${st.dev}:${st.ino}:${st.ctimeNs}:${candidate.rev.slice(candidate.rev.lastIndexOf(':') + 1)}`;
      }
      return null;
    } finally { await close(tx, installed); }
  };
}
