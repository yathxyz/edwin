/* The standalone page's file tree. Origin storage and explicitly granted device handles are separate
   authorities; neither the in-memory settings store nor a refused OPFS write can become a file save. */
(function () {
'use strict';
const BROWSER = '/browser', DEVICE = '/device', LIMIT = 10000;
const LEGACY = 'lmacs:file:';
type Entry = EdFileEntry & { revision?: string };
type Listing = { entries: (EdFileEntry & { name: string })[]; identity: string; truncated?: boolean; parentHandle?: FileSystemHandle };
type Read = { bytes: Uint8Array; revision: string };
interface Backend {
  read(path: string, maxBytes?: number, expected?: EdListedRead): Promise<Read | null>;
  write(path: string, bytes: Uint8Array, onlyNew?: boolean): Promise<string>;
  entry(path: string, snapshots?: boolean): Promise<Entry | null>;
  list(path: string, listed?: EdListedFile, snapshots?: boolean): Promise<Listing>;
  remove(path: string): Promise<void>;
  removeAt(path: string, identity: string, name: string, recursive: boolean, listed?: EdListedFile): Promise<EdFileDeletion>;
  transfer(from: string, to: string, move: boolean, listed?: EdListedFile): Promise<void>;
  mkdir(path: string): Promise<void>;
}
const parent = (p: string) => p.slice(0, p.lastIndexOf('/'));
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const join = (p: string, n: string) => `${p}/${n}`;
const beneath = (p: string, dir: string) => p.startsWith(dir + '/');
const named = (e: unknown, name: string) => (e as { name?: string } | null)?.name === name;
const missing = (e: unknown) => named(e, 'NotFoundError');
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const absent = (p: string) => new Error(`${p} does not exist`);
const occupied = (p: string) => new Error(`${p} already exists`);
const notDir = (p: string) => new Error(`${p} is not a directory`);
const notFile = (p: string) => new Error(`${p} is a directory`);
const stale = () => new Error('The directory changed since it was listed; refresh Dired and try again');
const protectedRoot = () => new Error('A file-store root or picker grant cannot be removed, moved, or replaced');
const dirEntry = (mtime = 0): EdFileEntry => ({ kind: 'dir', size: 0, mtime, mode: 0o755 });
const fileEntry = (size: number, mtime: number): EdFileEntry => ({ kind: 'file', size, mtime, mode: 0o644 });
function checkSize(size: number, maxBytes: number | undefined) {
  if (maxBytes !== undefined && size > maxBytes) throw new Error(`The file is larger than ${maxBytes} bytes`);
}
const token = () => Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join('-');
const badName = /[\\\0\uD800-\uDFFF]/u;
const component = (name: string) => !!name && name !== '.' && name !== '..' && !name.includes('/') && !badName.test(name);

function resolve(name: string) {
  if (badName.test(name)) throw new Error('A browser file path cannot contain backslashes, NUL, or unpaired surrogates');
  if (name === '~' || name.startsWith('~/')) name = BROWSER + name.slice(1);
  const parts = name.split('/').filter(Boolean);
  let root = BROWSER;
  if (name.startsWith('/') && (parts[0] === 'browser' || parts[0] === 'device')) root = '/' + parts.shift();
  const at: string[] = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      if (at.length > (root === DEVICE ? 1 : 0)) at.pop();
    } else at.push(part);
  }
  return at.length ? join(root, at.join('/')) : root;
}

/* IDB has separate metadata and byte stores: Dired, stat, and recursive deletion never load file contents.
   All edits (including moving a subtree) are one strict transaction, acknowledged only on oncomplete. */
interface Row {
  path: string; parent: string; id: string; mtime: number; size: number; kind: 'dir' | 'file';
}
const row = (path: string, kind: Row['kind'], size = 0): Row => ({ path, parent: parent(path), id: token(), mtime: Date.now(), size, kind });
function rowEntry(r: Row): Entry {
  return { ...(r.kind === 'dir' ? dirEntry(r.mtime) : fileEntry(r.size, r.mtime)), revision: r.id };
}
function request<T>(req: IDBRequest<T>): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
  return promise;
}
function openDB(): Promise<IDBDatabase> {
  if (!globalThis.indexedDB) throw new Error('This browser does not provide OPFS or IndexedDB');
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const req = indexedDB.open('edwin-browser-files', 1);
  let blocked = false;
  req.onupgradeneeded = () => {
    const nodes = req.result.createObjectStore('nodes', { keyPath: 'path' });
    nodes.createIndex('parent', 'parent');
    nodes.add(row(BROWSER, 'dir'));
    req.result.createObjectStore('bytes');
  };
  req.onsuccess = () => {
    const db = req.result;
    if (blocked) { db.close(); return; }
    db.onversionchange = () => { db.close(); local = undefined; };
    resolve(db);
  };
  req.onerror = () => reject(req.error);
  req.onblocked = () => { blocked = true; reject(new Error('IndexedDB is blocked; close other Edwin tabs and try again')); };
  return promise;
}
async function transaction<T>(db: IDBDatabase, writable: boolean, run: (nodes: IDBObjectStore, bytes: IDBObjectStore) => Promise<T>): Promise<T> {
  const names = ['nodes', 'bytes'];
  const tx = writable ? db.transaction(names, 'readwrite', { durability: 'strict' }) : db.transaction(names, 'readonly');
  const { promise: done, resolve, reject } = Promise.withResolvers<void>();
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error('The file transaction was aborted'));
  // The request and transaction can fail in separate events; always observe both.
  void done.catch(() => {});
  try {
    const value = await run(tx.objectStore('nodes'), tx.objectStore('bytes'));
    await done;
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* already finished */ }
    await done.catch(() => {});
    throw named(error, 'AbortError') && tx.error ? tx.error : error;
  }
}
function indexedFiles(db: IDBDatabase): Backend {
  const run = <T>(write: boolean, f: (nodes: IDBObjectStore, bytes: IDBObjectStore) => Promise<T>) => transaction(db, write, f);
  const get = (s: IDBObjectStore, p: string) => request<Row | undefined>(s.get(p));
  const children = (s: IDBObjectStore, p: string, count: number) => request<Row[]>(s.index('parent').getAll(p, count));
  const descendants = (s: IDBObjectStore, p: string) => request<Row[]>(s.getAll(IDBKeyRange.bound(p + '/', p + '0', false, true)));
  async function dir(s: IDBObjectStore, path: string) {
    const found = await get(s, path);
    if (!found) throw absent(path);
    if (found.kind !== 'dir') throw notDir(path);
    return found;
  }
  async function remove(s: IDBObjectStore, bytes: IDBObjectStore, path: string, recursive: boolean) {
    const found = await get(s, path);
    if (!found) return true;
    if (found.kind === 'dir') {
      if (recursive) {
        for (const child of await descendants(s, path)) {
          if (child.kind === 'file') await request(bytes.delete(child.path));
          await request(s.delete(child.path));
        }
      } else if ((await children(s, path, 1)).length) return false;
    } else await request(bytes.delete(path));
    await request(s.delete(path));
    return true;
  }
  return {
    read: (path, maxBytes, expected) => run(false, async (s, bytes) => {
      const found = await get(s, path);
      if (!found) return null;
      if (found.kind !== 'file') throw notFile(path);
      if (expected && (expected.revision !== found.id
          || expected.parentIdentity && (await get(s, parent(path)))?.id !== expected.parentIdentity
          || expected.root && (await get(s, expected.root.path))?.id !== expected.root.identity)) throw stale();
      checkSize(found.size, maxBytes);
      const data = await request<Uint8Array | undefined>(bytes.get(path));
      if (!data) throw new Error('IndexedDB has metadata but no contents for this file');
      return { bytes: data, revision: found.id };
    }),
    write: (path, data, onlyNew) => run(true, async (s, bytes) => {
      await dir(s, parent(path));
      const old = await get(s, path);
      if (old && onlyNew) throw occupied(path);
      if (old?.kind === 'dir') throw notFile(path);
      const value = row(path, 'file', data.byteLength);
      await request(bytes.put(data, path));
      await request(s.put(value));
      return value.id;
    }),
    entry: path => run(false, async s => { const r = await get(s, path); return r ? rowEntry(r) : null; }),
    list: (path, listed) => run(false, async s => {
      const found = await dir(s, path);
      if (listed && (found.id !== listed.entryRevision || (await get(s, parent(path)))?.id !== listed.parentIdentity)) throw stale();
      const rows = await children(s, path, LIMIT + 1), truncated = rows.length > LIMIT;
      if (truncated) rows.length = LIMIT;
      return { entries: rows.map(r => ({ name: basename(r.path), ...rowEntry(r) })), identity: found.id, truncated };
    }),
    remove: path => run(true, async (s, bytes) => {
      if (!await remove(s, bytes, path, false)) throw new Error('The directory is not empty');
    }),
    removeAt: (path, identity, name, recursive, listed) => run(true, async (s, bytes) => {
      const found = await get(s, path);
      if (found?.kind !== 'dir' || found.id !== identity) throw stale();
      if (listed && (await get(s, join(path, name)))?.id !== listed.entryRevision) throw stale();
      return { deleted: await remove(s, bytes, join(path, name), recursive), identity };
    }),
    transfer: (from, to, move, listed) => run(true, async (s, bytes) => {
      const found = await get(s, from);
      if (listed && (found?.id !== listed.entryRevision || (await get(s, parent(from)))?.id !== listed.parentIdentity)) throw stale();
      if (!found) throw absent(from);
      await dir(s, parent(to));
      if (await get(s, to)) throw occupied(to);
      const moving = found.kind === 'dir' ? [found, ...await descendants(s, from)] : [found];
      for (const item of moving) {
        const path = to + item.path.slice(from.length);
        if (item.kind === 'file') {
          const data = await request<Uint8Array | undefined>(bytes.get(item.path));
          if (!data) throw new Error(`${item.path} has metadata but no contents`);
          await request(bytes.add(data, path));
          if (move) await request(bytes.delete(item.path));
        }
        await request(s.add({ ...item, path, parent: parent(path), id: move && item.kind === 'file' ? item.id : token() }));
        if (move) await request(s.delete(item.path));
      }
    }),
    mkdir: path => run(true, async s => {
      await dir(s, parent(path));
      if (await get(s, path)) throw occupied(path);
      await request(s.add(row(path, 'dir')));
    }),
  };
}

/* The on-disk API is common to OPFS and device grants. Only close() commits a writable stream.
   Read revisions use content, not modification times that some browsers/filesystems round. */
type Handle = FileSystemDirectoryHandle | FileSystemFileHandle;
const isDir = (h: Handle): h is FileSystemDirectoryHandle => h.kind === 'directory';
const directoryEntries = (dir: FileSystemDirectoryHandle) =>
  (dir as FileSystemDirectoryHandle & { entries(): AsyncIterableIterator<[string, Handle]> }).entries();
const view = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => bytes.buffer instanceof ArrayBuffer
  ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
async function digest(bytes: Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');
}
async function child(dir: FileSystemDirectoryHandle, name: string): Promise<Handle | null> {
  try { return await dir.getFileHandle(name); }
  catch (e) {
    if (missing(e)) return null;
    if (!named(e, 'TypeMismatchError')) throw e;
  }
  try { return await dir.getDirectoryHandle(name); }
  catch (e) { if (missing(e)) return null; throw e; }
}
async function commitFile(handle: FileSystemFileHandle, data: Blob | Uint8Array<ArrayBuffer>) {
  if (typeof handle.createWritable !== 'function') throw new Error('This browser does not support writing through file handles');
  const options = { keepExistingData: false, mode: 'exclusive' } as const;
  const stream = await handle.createWritable(options);
  try { await stream.write(data); await stream.close(); }
  catch (e) { try { await stream.abort(); } catch { /* failed or already closed */ } throw e; }
}
const sameFile = (a: File, b: File) => a.lastModified === b.lastModified && a.size === b.size;
interface Created { dir: FileSystemDirectoryHandle; handle: Handle; state?: File }
type Copied = { handle: FileSystemFileHandle; file: File } | { handle: FileSystemDirectoryHandle; children: Map<string, Copied> };
async function newFile(dir: FileSystemDirectoryHandle, name: string, made: Created[]) {
  const handle = await dir.getFileHandle(name, { create: true });
  const receipt: Created = { dir, handle };
  made.push(receipt);
  receipt.state = await handle.getFile();
  if (receipt.state.size) { made.pop(); throw occupied(name); }
  return { handle, receipt };
}
async function stillCreated(item: Created, now: Handle) {
  return await item.handle.isSameEntry(now) && (isDir(now) || !!item.state && sameFile(item.state, await now.getFile()));
}
/* Roll back only entries we made, leaf first. Never recursively delete a partial copy: something outside
   the page may have added a file there. If cleanup is refused, preserve the source and say so. */
async function rollback(made: Created[]) {
  let complete = true;
  for (let i = made.length - 1; i >= 0; i--) {
    const item = made[i], name = item.handle.name;
    try {
      const now = await child(item.dir, name);
      if (!now) continue;
      if (!await stillCreated(item, now)) {
        complete = false;
        continue;
      }
      await item.dir.removeEntry(name);
    } catch (e) { if (!missing(e)) complete = false; }
  }
  return complete;
}
async function copyTree(source: Handle, dir: FileSystemDirectoryHandle, name: string, made: Created[], remember: boolean, listed?: EdListedFile): Promise<Copied | null> {
  if (await child(dir, name)) throw occupied(name);
  if (!isDir(source)) {
    const file = listed?.snapshot ?? await source.getFile();
    if (listed && (file.lastModified !== listed.mtime || file.size !== listed.size)) throw stale();
    const { handle, receipt } = await newFile(dir, name, made);
    await commitFile(handle, file);
    receipt.state = await handle.getFile();
    return remember ? { handle: source, file } : null;
  }
  const target = await dir.getDirectoryHandle(name, { create: true });
  made.push({ dir, handle: target });
  const children = remember ? new Map<string, Copied>() : null;
  for await (const [n, h] of directoryEntries(source)) {
    const copied = await copyTree(h, target, n, made, remember);
    if (copied) children!.set(n, copied);
  }
  return children ? { handle: source, children } : null;
}
async function unchanged(snapshot: Copied, handle: Handle): Promise<boolean> {
  if (!await snapshot.handle.isSameEntry(handle)) return false;
  if ('file' in snapshot) return !isDir(handle) && sameFile(snapshot.file, await handle.getFile());
  if (!isDir(handle)) return false;
  let count = 0;
  for await (const [name, h] of directoryEntries(handle)) {
    const before = snapshot.children.get(name);
    if (!before || !await unchanged(before, h)) return false;
    count++;
  }
  return count === snapshot.children.size;
}
function handleFiles(root: Handle, base: string, opfs: boolean): Backend {
  const dirs = new Map<string, { handle: FileSystemDirectoryHandle; id: string }>();
  function forget(path: string) {
    for (const p of dirs.keys()) if (p === path || beneath(p, path)) dirs.delete(p);
  }
  async function locate(path: string): Promise<Handle | null> {
    if (path === base) return root;
    if (!isDir(root)) throw notDir(base);
    const parts = path.slice(base.length + 1).split('/'), name = parts.pop()!;
    let at = root;
    for (const part of parts) {
      try { at = await at.getDirectoryHandle(part); }
      catch (e) { if (missing(e) || named(e, 'TypeMismatchError')) return null; throw e; }
    }
    return child(at, name);
  }
  async function dir(path: string) {
    const h = await locate(path);
    if (!h) throw absent(path);
    if (!isDir(h)) throw notDir(path);
    return h;
  }
  // File System Access compares locators, not inode incarnations. For name
  // commits a same-metadata replacement may be indistinguishable; reads use the listed File.
  async function listedChild(path: string, expected: { parentHandle?: FileSystemHandle; handle?: FileSystemHandle; size?: number; mtime?: number }, at?: FileSystemDirectoryHandle) {
    const d = at ?? await dir(parent(path));
    if (!expected.parentHandle || !await expected.parentHandle.isSameEntry(d)) throw stale();
    const h = await child(d, basename(path));
    if (!h || !expected.handle || !await expected.handle.isSameEntry(h)) throw stale();
    if (!isDir(h) && expected.mtime !== undefined) {
      const file = await h.getFile();
      if (file.lastModified !== expected.mtime || file.size !== expected.size) throw stale();
    }
    return h;
  }
  async function remove(path: string, at: FileSystemDirectoryHandle, recursive: boolean) {
    const name = basename(path), handle = await child(at, name);
    if (!handle) return true;
    try { await at.removeEntry(name, { recursive }); }
    catch (e) {
      if (!recursive && isDir(handle) && named(e, 'InvalidModificationError')) return false;
      if (!missing(e)) throw e;
    }
    forget(path);
    return true;
  }
  return {
    async read(path, maxBytes, expected) {
      const handle = expected?.parentHandle ? await listedChild(path, expected) : await locate(path);
      if (!handle) return null;
      if (isDir(handle)) throw notFile(path);
      if (expected && !await expected.handle?.isSameEntry(handle)) throw stale();
      if (expected?.root?.handle) {
        const { handle: root, path: base } = expected.root;
        const relative = await root.resolve(handle);
        if (!relative || join(base, relative.join('/')) !== path || !await root.isSameEntry(await dir(base))) throw stale();
      }
      if (expected && !expected.snapshot) throw stale();
      const file = expected?.snapshot ?? await handle.getFile();
      if (expected && (expected.size !== undefined && expected.size !== file.size ||
          expected.mtime !== undefined && expected.mtime !== file.lastModified)) throw stale();
      checkSize(file.size, maxBytes);
      const bytes = new Uint8Array(await file.arrayBuffer());
      return { bytes, revision: await digest(bytes) };
    },
    async write(path, data, onlyNew) {
      const handle = await locate(path);
      const bytes = view(data), revision = await digest(bytes);
      if (handle) {
        if (onlyNew) throw occupied(path);
        if (isDir(handle)) throw notFile(path);
        await commitFile(handle, bytes);
        return revision;
      }
      const at = await dir(parent(path)), name = basename(path), made: Created[] = [];
      if (await child(at, name)) throw occupied(path);
      try { await commitFile((await newFile(at, name, made)).handle, bytes); }
      catch (e) {
        if (!await rollback(made)) throw new Error(`${describe(e)}; could not remove a partial new file`, { cause: e });
        throw e;
      }
      return revision;
    },
    async entry(path, snapshots) {
      const h = await locate(path);
      if (!h) return null;
      if (isDir(h)) return { ...dirEntry(), handle: h };
      const f = await h.getFile();
      return { ...fileEntry(f.size, f.lastModified), handle: h, snapshot: snapshots ? f : undefined };
    },
    async list(path, listed, snapshots) {
      const handle = listed?.parentHandle ? await listedChild(path, listed) : await dir(path), old = dirs.get(path);
      if (!isDir(handle) || listed && (!listed.handle || !await listed.handle.isSameEntry(handle))) throw stale();
      const identity = old && await old.handle.isSameEntry(handle) ? old.id : token();
      dirs.set(path, { handle, id: identity });
      const entries: Listing['entries'] = [];
      let truncated = false;
      for await (const [name, h] of directoryEntries(handle)) {
        if (!component(name)) continue;
        if (entries.length >= LIMIT) { truncated = true; break; }
        if (isDir(h)) entries.push({ name, ...dirEntry(), handle: h });
        else try { const f = await h.getFile(); entries.push({ name, ...fileEntry(f.size, f.lastModified), handle: h, snapshot: snapshots ? f : undefined }); }
        catch (e) { if (!missing(e)) throw e; }
      }
      return { entries, identity, truncated, parentHandle: handle };
    },
    async remove(path) {
      const at = await locate(parent(path));
      if (!at) return;
      if (!isDir(at)) throw notDir(parent(path));
      if (!await remove(path, at, false)) throw new Error('The directory is not empty');
    },
    async removeAt(path, identity, name, recursive, listed) {
      const at = await locate(path), old = dirs.get(path);
      if (!at || !isDir(at) || !old || old.id !== identity || !await old.handle.isSameEntry(at)) throw stale();
      if (listed) {
        const h = await listedChild(join(path, name), listed, at) as Handle & { remove?: (opts: { recursive: boolean }) => Promise<void> };
        try { if (h.remove) await h.remove({ recursive }); else await at.removeEntry(name, { recursive }); }
        catch (e) { if (!recursive && isDir(h) && named(e, 'InvalidModificationError')) return { deleted: false, identity }; throw e; }
        forget(join(path, name)); return { deleted: true, identity };
      }
      return { deleted: await remove(join(path, name), at, recursive), identity };
    },
    async transfer(from, to, move, listed) {
      const fromDir = await dir(parent(from)), toDir = await dir(parent(to));
      const source = listed ? await listedChild(from, listed, fromDir) : await child(fromDir, basename(from)), name = basename(to);
      if (!source) throw absent(from);
      if (await child(toDir, name)) throw occupied(to);
      // Prefer a move on the verified source handle wherever the implementation supports it.
      if (move && (listed || opfs && !isDir(source))) {
        const native = (source as FileSystemFileHandle & { move?: (parent: FileSystemDirectoryHandle, name: string) => Promise<void> }).move;
        if (typeof native === 'function') {
          try { await native.call(source, toDir, name); return; }
          catch (e) { if (!named(e, 'NotSupportedError')) throw e; }
        }
      }
      const made: Created[] = [];
      let snapshot: Copied | null;
      try { snapshot = await copyTree(source, toDir, name, made, move, listed); }
      catch (e) {
        if (!await rollback(made)) throw new Error(`${describe(e)}; a partial copy may remain at ${to}; the source was not removed`, { cause: e });
        throw e;
      }
      if (!snapshot) return;
      let now: Handle | null;
      try {
        now = await child(fromDir, basename(from));
        if (now && !await unchanged(snapshot, now)) throw new Error('The source changed during the copy');
        if (!opfs) {
          for (const item of made) {
            const copy = await child(item.dir, item.handle.name);
            if (!copy || !await stillCreated(item, copy)) throw new Error('The destination changed during the copy');
          }
        }
      } catch (e) {
        forget(from);
        throw new Error(`The source was not removed; a copy may remain at ${to}: ${describe(e)}`, { cause: e });
      }
      try {
        if (now) {
          // Prefer the checked handle. The name fallback has POSIX's final name-commit gap.
          const h = now as Handle & { remove?: (opts: { recursive: boolean }) => Promise<void> };
          if (listed && h.remove) await h.remove({ recursive: isDir(source) });
          else {
            if (listed) await listedChild(from, listed, fromDir);
            await fromDir.removeEntry(basename(from), { recursive: isDir(source) });
          }
        }
        forget(from);
      } catch (e) {
        // Destination already contains the complete copy, even if a recursive source removal fails partway.
        forget(from);
        throw new Error(`The copy at ${to} was committed, but the original could not be fully removed: ${describe(e)}`, { cause: e });
      }
    },
    async mkdir(path) {
      const at = await dir(parent(path)), name = basename(path);
      if (await child(at, name)) throw occupied(path);
      await at.getDirectoryHandle(name, { create: true });
    },
  };
}

/* Serialize the page's writes/listed deletions and use an origin-wide lock when available for other tabs.
   Device files can also change outside the browser, which does not provide a lock against other programs. */
let tail: Promise<unknown> = Promise.resolve();
function serial<T>(run: () => Promise<T>): Promise<T> {
  const next = tail.then(() => navigator.locks?.request ? navigator.locks.request('edwin-browser-files', run) : run());
  tail = next.catch(() => {});
  return next;
}
let local: Promise<Backend> | undefined;
async function openLocal(): Promise<Backend> {
  const storage = navigator.storage;
  if (typeof storage?.getDirectory === 'function' && typeof globalThis.FileSystemFileHandle?.prototype.createWritable === 'function') {
    let root;
    try { root = await storage.getDirectory(); }
    catch (e) {
      if (!named(e, 'NotSupportedError')) throw e;
      return indexedFiles(await openDB());
    }
    return handleFiles(await root.getDirectoryHandle('edwin-files', { create: true }), BROWSER, true);
  }
  return indexedFiles(await openDB());
}
async function migrate(store: Backend) {
  let old: Storage, keys: string[];
  try {
    old = localStorage;
    keys = [];
    for (let i = 0; i < old.length; i++) {
      const key = old.key(i);
      if (key?.startsWith(LEGACY)) keys.push(key);
    }
  } catch { return; }
  if (!keys.length) return;
  const encode = new TextEncoder();
  for (const key of keys.sort()) {
    try {
      const contents = old.getItem(key);
      if (contents === null) continue;
      if (/[\uD800-\uDFFF]/u.test(contents)) throw new Error('The old text contains unpaired surrogates that UTF-8 would replace');
      const name = key.slice(LEGACY.length), resolved = resolve(name);
      // Old file names never carried device authority, even when they started with /device.
      const path = resolved === DEVICE || beneath(resolved, DEVICE) || resolved === BROWSER
        ? resolve(`${BROWSER}/${name}`) : resolved;
      if (path === BROWSER) continue;
      const parents = [];
      for (let at = parent(path); at !== BROWSER; at = parent(at)) parents.push(at);
      for (const at of parents.reverse()) if (!await store.entry(at)) await store.mkdir(at);
      await store.write(path, encode.encode(contents), true);
      if (old.getItem(key) === contents) old.removeItem(key);
    } catch (e) {
      console.warn(`Edwin kept the legacy browser file ${key.slice(LEGACY.length)}: ${describe(e)}`);
    }
  }
}
function browserStore() {
  if (!local) local = openLocal().then(async store => { await migrate(store); return store; })
    .catch(e => { local = undefined; throw e; });
  return local;
}

/* Picker grants are session-scoped. A fresh grant gets a fresh path, so reopening a different file of
   the same name cannot accidentally attach a recovery draft or a restored buffer to it. */
type Kind = 'file' | 'directory';
const pickers = globalThis as typeof globalThis & {
  showOpenFilePicker?: (options: { multiple: boolean }) => Promise<FileSystemFileHandle[]>;
  showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
};
const mounts = new Map<string, { handle: Handle; store: Backend }>();
const deviceIdentity = token();
function mountPath(path: string) {
  const end = path.indexOf('/', DEVICE.length + 1);
  return end < 0 ? path : path.slice(0, end);
}
function mount(path: string) {
  const m = mounts.get(mountPath(path));
  if (!m) throw new Error('This device grant is not available in this tab; use the browser’s device picker to grant access again');
  return m;
}
const device = (p: string) => p === DEVICE || beneath(p, DEVICE);
function writable(path: string, keepGrant = false) {
  if (path === BROWSER || path === DEVICE || (device(path) && mountPath(path) === path && !keepGrant)) throw protectedRoot();
}
async function allowWrite(path: string) {
  if (!device(path)) return;
  type Permission = { mode: 'readwrite' };
  const handle = mount(path).handle as Handle & {
    queryPermission?: (mode: Permission) => Promise<PermissionState>;
    requestPermission?: (mode: Permission) => Promise<PermissionState>;
  };
  const mode = { mode: 'readwrite' } as const;
  if (!handle.queryPermission || await handle.queryPermission(mode) === 'granted') return;
  if (!handle.requestPermission || navigator.userActivation?.isActive === false)
    throw new Error('Write access is not granted; try saving from a direct click so the browser can ask for device permission');
  if (await handle.requestPermission(mode) !== 'granted') throw new Error('The browser did not grant write access to this device file or directory');
}
const describe = (e: unknown) => {
  const name = (e as { name?: string } | null)?.name;
  if (name === 'QuotaExceededError') return 'Browser storage quota exceeded; free some storage and try again';
  if (name === 'NotAllowedError' || name === 'SecurityError') return `The browser refused access${message(e) ? ': ' + message(e) : ''}`;
  if (name === 'NoModificationAllowedError') return 'The file is locked or read-only';
  return message(e);
};
async function operation<T>(action: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (e) { throw new Error(`${action}: ${describe(e)}`, { cause: e }); }
}
function store(path: string) { return device(path) ? mount(path).store : browserStore(); }
async function use<T>(action: string, p: string, fn: (s: Backend, path: string) => Promise<T>, write: false | 'update' | 'edit' = false) {
  const path = resolve(p);
  return operation(`${action} ${path}`, async () => {
    if (write) { writable(path, write === 'update'); await allowWrite(path); }
    return serial(async () => fn(await store(path), path));
  });
}
async function transfer(from: string, to: string, move: boolean, listed?: EdListedFile) {
  const src = resolve(from), dst = resolve(to);
  return operation(`${move ? 'Move' : 'Copy'} ${src} to ${dst}`, async () => {
    writable(src); writable(dst);
    if (device(src) !== device(dst) || (device(src) && mountPath(src) !== mountPath(dst)))
      throw new Error('Moves and copies must stay within Browser files or one granted device directory');
    if (src === dst) throw occupied(dst);
    if (beneath(dst, src)) throw new Error('Cannot place an entry inside itself');
    await allowWrite(dst);
    return serial(async () => (await store(src)).transfer(src, dst, move, listed));
  });
}
function supportsPicker(kind: Kind) {
  return typeof (kind === 'file' ? pickers.showOpenFilePicker : pickers.showDirectoryPicker) === 'function';
}
async function pick(kind: Kind) {
  if (!supportsPicker(kind)) throw new Error(`This browser does not provide a device ${kind} picker with file-system access`);
  let handle: Handle | undefined;
  try {
    // The browser call itself must be in the user gesture, before any await, storage probe or queue.
    handle = kind === 'file' ? (await pickers.showOpenFilePicker!({ multiple: false }))[0]
      : await pickers.showDirectoryPicker!({ mode: 'readwrite' });
  } catch (e) {
    if (named(e, 'AbortError')) return null;
    throw new Error(`Device ${kind} picker: ${describe(e)}`, { cause: e });
  }
  if (!handle) return null;
  const chosen = handle;
  return serial(async () => {
    for (const [path, old] of mounts) {
      if (old.handle.name === chosen.name && old.handle.kind === chosen.kind && await chosen.isSameEntry(old.handle)) {
        // Reopening may have granted permissions the old handle no longer had.
        old.handle = chosen;
        old.store = handleFiles(chosen, path, false);
        return path;
      }
    }
    const name = component(chosen.name) ? chosen.name : kind;
    const ext = kind === 'file' ? name.lastIndexOf('.') : -1;
    const suffix = `~${token()}`;
    const id = ext > 0 ? name.slice(0, ext) + suffix + name.slice(ext) : name + suffix;
    const path = join(DEVICE, id);
    mounts.set(path, { handle: chosen, store: handleFiles(chosen, path, false) });
    return path;
  });
}

const files: EdHostAsyncFiles = {
  resolve,
  label(path) {
    const p = resolve(path);
    if (p === BROWSER) return 'Browser files';
    if (p === DEVICE) return 'Device';
    return mounts.get(p)?.handle.name ?? basename(p);
  },
  async read(p, maxBytes, expected) {
    if (resolve(p) === DEVICE) throw notFile(DEVICE);
    return use('Read', p, (s, path) => s.read(path, maxBytes, expected));
  },
  write: (p, bytes) => use('Write', p, (s, path) => s.write(path, bytes), 'update'),
  entry(p) {
    if (resolve(p) === DEVICE) return Promise.resolve(dirEntry());
    return use('Inspect', p, (s, path) => s.entry(path));
  },
  async list(p, listed, snapshots) {
    const dir = p === null ? BROWSER : resolve(p), home = device(dir) ? DEVICE : BROWSER;
    if (dir === DEVICE) {
      return operation('List device grants', () => serial(async () => {
        const entries: Listing['entries'] = [];
        for (const [path, m] of mounts) {
          if (entries.length >= LIMIT) break;
          let e: EdFileEntry | null;
          try { e = await m.store.entry(path, snapshots); }
          catch (error) {
            if (!missing(error) && !named(error, 'NotAllowedError') && !named(error, 'SecurityError')) throw error;
            e = isDir(m.handle) ? dirEntry() : fileEntry(0, 0);
          }
          if (e) entries.push({ name: basename(path), ...e });
        }
        return { dir, home, entries, identity: deviceIdentity, truncated: mounts.size > LIMIT };
      }));
    }
    return use('List', dir, async (s, path) => ({ dir, home, ...await s.list(path, listed, snapshots) }));
  },
  remove: p => use('Remove', p, (s, path) => s.remove(path), 'edit'),
  async removeAt(p, identity, name, recursive, listed) {
    if (!component(name)) throw new Error('Expected one valid name from the directory listing');
    const path = resolve(p);
    if (path === DEVICE) throw protectedRoot();
    return operation(`Remove ${join(path, name)}`, async () => {
      await allowWrite(path);
      return serial(async () => (await store(path)).removeAt(path, identity, name, recursive, listed));
    });
  },
  rename: (from, to, listed) => transfer(from, to, true, listed),
  copy: (from, to, listed) => transfer(from, to, false, listed),
  mkdir: p => use('Create directory', p, (s, path) => s.mkdir(path), 'edit'),
  pick,
  supportsPicker,
};
globalThis.EdHost.asyncFiles = files;
})();
