/* The standalone page's file tree. Origin storage and explicitly granted device handles are separate
   authorities; neither the in-memory settings store nor a refused OPFS write can become a file save. */
(function () {
'use strict';
const BROWSER = '/browser', DEVICE = '/device', LIMIT = 10000;
const storagePrefix = globalThis.EdHost.browserStoragePrefix ?? '';
const SCOPED_FILES = storagePrefix + 'edwin-browser-files';
const LEGACY = storagePrefix + 'lmacs:file:';
type Entry = EdFileEntry & { revision?: string };
type Listing = Pick<EdHostDirectoryListing, 'entries' | 'identity' | 'truncated' | 'page'> & { parentHandle?: FileSystemHandle };
type Read = { bytes: Uint8Array; revision: string };
interface Backend {
  read(path: string, maxBytes?: number, expected?: EdListedRead): Promise<Read | null>;
  inspect(path: string, read: boolean): Promise<EdBrowserLifecycleReceipt>;
  write(path: string, bytes: Uint8Array, onlyNew?: boolean): Promise<string>;
  entry(path: string, snapshots?: boolean): Promise<Entry | null>;
  list(path: string, listed?: EdListedFile, snapshots?: boolean, query?: EdHostDirectoryQuery, register?: EdRegisterCancel): Promise<Listing>;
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
const targetChanged = (path: string) => new Error(`${path}: file or directory changed since the lifecycle request`);
const protectedRoot = () => new Error('A file-store root or picker grant cannot be removed, moved, or replaced');
const dirEntry = (mtime = 0): EdFileEntry => ({ kind: 'dir', size: 0, mtime, mode: 0o755 });
const fileEntry = (size: number, mtime: number): EdFileEntry => ({ kind: 'file', size, mtime, mode: 0o644 });
function checkSize(size: number, maxBytes: number | undefined) {
  if (maxBytes !== undefined && size > maxBytes) throw new Error(`The file is larger than ${maxBytes} bytes`);
}
const token = () => Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join('-');
const badName = /[\\\0\uD800-\uDFFF]/u;
const component = (name: string) => !!name && name !== '.' && name !== '..' && !name.includes('/') && !badName.test(name);
type Name = { name: string; dir: boolean };
const completionKey = (name: string, dir: boolean) => dir ? name + '/' : name;
function commonPrefix(a: string, b: string) {
  if (b.startsWith(a)) return a;
  let i = 0;
  while (a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return a.slice(0, i && /[\uD800-\uDBFF]/.test(a[i - 1]) ? i - 1 : i);
}
function cancellation(register?: EdRegisterCancel) {
  let cancelled = false;
  register?.(() => { cancelled = true; });
  return () => { if (cancelled) throw new DOMException('Directory listing cancelled', 'AbortError'); };
}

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
  folded: string; hidden: number; completion: string; slot: number;
  total?: number; retained?: number[]; generation?: number;
}
// The four counted buckets are exactly picker order; Dired combines the two visibility groups.
const bucket = (r: Row) => 2 * r.hidden + +(r.kind === 'file');
function indexFields(path: string, kind: Row['kind']) {
  const name = basename(path);
  return { folded: name.toLowerCase(), hidden: +name.startsWith('.'), completion: completionKey(name, kind === 'dir') };
}
const row = (path: string, kind: Row['kind'], size = 0): Row =>
  ({ path, parent: parent(path), id: token(), mtime: Date.now(), size, kind, slot: 0, ...indexFields(path, kind) });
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
  const req = indexedDB.open(SCOPED_FILES, 2);
  let blocked = false;
  req.onupgradeneeded = e => {
    const nodes = e.oldVersion ? req.transaction!.objectStore('nodes') : req.result.createObjectStore('nodes', { keyPath: 'path' });
    if (!e.oldVersion) {
      nodes.createIndex('parent', 'parent');
      nodes.add(row(BROWSER, 'dir'));
      req.result.createObjectStore('bytes');
    } else {
      // The old parent index yields the v1 inventory (raw primary-key order).
      // Backfill display keys and counts without touching bytes or replacing identities.
      const scan = nodes.index('parent').openCursor();
      let group: IDBValidKey | undefined, total = 0, retained = [0, 0, 0, 0];
      scan.onsuccess = () => {
        const c = scan.result;
        if (group !== c?.key) {
          if (group) {
            const count = total, kept = retained, get = nodes.get(group);
            get.onsuccess = () => { const r = get.result as Row; r.total = count; r.retained = kept; nodes.put(r); };
          }
          group = c?.key; total = 0; retained = [0, 0, 0, 0];
        }
        if (c) {
          const r = c.value as Row;
          Object.assign(r, indexFields(r.path, r.kind), { slot: +(total++ >= LIMIT) });
          if (!r.slot) retained[bucket(r)]++;
          c.update(r);
          c.continue();
        }
      };
    }
    // The full path breaks folded-name ties in the same UTF-16 order as the basename.
    nodes.createIndex('members', ['parent', 'slot']);
    nodes.createIndex('dired', ['slot', 'parent', 'kind', 'folded', 'path']);
    nodes.createIndex('picker', ['slot', 'parent', 'hidden', 'kind', 'folded', 'path']);
    nodes.createIndex('completion', ['slot', 'parent', 'completion']);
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
  return complete(tx, () => run(tx.objectStore('nodes'), tx.objectStore('bytes')));
}
async function complete<T>(tx: IDBTransaction, run: () => Promise<T>) {
  const { promise: done, resolve, reject } = Promise.withResolvers<void>();
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error('The file transaction was aborted'));
  // The request and transaction can fail in separate events; always observe both.
  void done.catch(() => {});
  try {
    const value = await run();
    await done;
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* already finished */ }
    await done.catch(() => {});
    throw named(error, 'AbortError') && tx.error ? tx.error : error;
  }
}
function indexedFiles(db: IDBDatabase): Backend {
  // A page is a new short transaction, not a cursor held open between user gestures.
  // Native key seeks/advance and bounded getAll avoid cloning earlier or later rows.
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
  function touch(s: IDBObjectStore, directory: Row) {
    directory.generation = (directory.generation ?? 0) + 1;
    return request(s.put(directory));
  }
  // Slot 0 is exactly the first LIMIT raw keys. An insertion/deletion can change
  // the membership of only one other node. The display and completion indexes
  // therefore answer even a truncated picker's page/prefix without a key scan.
  async function admit(s: IDBObjectStore, directory: Row, added: Row) {
    const total = directory.total ?? 0;
    directory.total = total + 1;
    added.slot = 0;
    const kept = directory.retained ??= [0, 0, 0, 0];
    if (total >= LIMIT) {
      const tail = (await request(s.index('members').openKeyCursor([directory.path, 0], 'prev')))!.primaryKey as string;
      if (tail < added.path) { added.slot = 1; return; }
      const evicted = (await get(s, tail))!;
      evicted.slot = 1; await request(s.put(evicted)); kept[bucket(evicted)]--;
    }
    kept[bucket(added)]++;
  }
  async function depart(s: IDBObjectStore, removed: Row) {
    const directory = await dir(s, removed.parent);
    directory.total = directory.total! - 1;
    if (!removed.slot) {
      const kept = directory.retained!;
      kept[bucket(removed)]--;
      if (directory.total >= LIMIT) {
        const promoted: Row = await request(s.index('members').get([directory.path, 1]));
        promoted.slot = 0; await request(s.put(promoted)); kept[bucket(promoted)]++;
      }
    }
    await touch(s, directory);
  }
  async function indexedPage(s: IDBObjectStore, found: Row, order: EdHostDirectoryQuery['order'], check: () => void) {
    check();
    const path = found.path, picker = order === 'picker';
    const groups = (picker ? [[0,'dir'],[0,'file'],[1,'dir'],[1,'file']] : [['dir'],['file']]).map(parts => {
      const lo = [0, path, ...parts], hi = [...lo, []], range = IDBKeyRange.bound(lo, hi);
      return { lo, hi, range, dir: parts.at(-1) === 'dir', start: 0, size: 0, next: 0, last: undefined as IDBValidKey | undefined };
    });
    const kept = found.retained ?? [0, 0, 0, 0], sizes = picker ? kept : [kept[0] + kept[2], kept[1] + kept[3]];
    let count = 0;
    for (let i = 0; i < sizes.length; i++) {
      groups[i].start = count;
      groups[i].size = sizes[i]; count += sizes[i];
    }
    const truncated = (found.total ?? 0) > count;
    const checked = <T>(fn: (s: IDBObjectStore) => Promise<T>) => run(false, async s => {
      const now = await get(s, path);
      if (now?.id !== found.id || now.generation !== found.generation) throw stale();
      return fn(s);
    });
    async function slice<T>(s: IDBObjectStore, offset: number, limit: number, names: boolean, check: () => void,
      make: (r: string | Row, dir: boolean) => T) {
      const index = s.index(order), out: T[] = [];
      for (const g of groups) {
        check();
        const skip = Math.max(0, offset - g.start), n = Math.min(limit - out.length, g.size - skip);
        if (n <= 0) continue;
        let range = g.range;
        if (skip && skip === g.next && g.last) range = IDBKeyRange.bound(g.last, g.hi, true);
        else if (skip) {
          const req = index.openKeyCursor(range), cursor = (await request(req))!;
          cursor.advance(skip);
          range = IDBKeyRange.bound((await request(req))!.key, g.hi);
        }
        const rows: (Row | string)[] = names ? await request(index.getAllKeys(range, n)) as string[] : await request(index.getAll(range, n));
        for (const r of rows) out.push(make(r, g.dir));
        const last = rows.at(-1)!, tail = typeof last === 'string' ? last : last.path;
        g.next = skip + rows.length;
        g.last = [...g.lo, basename(tail).toLowerCase(), tail];
        if (out.length === limit) break;
      }
      check();
      return out;
    }
    const asName = (path: string | Row, dir: boolean) => ({ name: basename(path as string), dir });
    const asEntry = (r: string | Row) => ({ name: basename((r as Row).path), ...rowEntry(r as Row) });
    let prefix = '';
    if (picker && count) {
      const index = s.index('completion'), range = IDBKeyRange.bound([0, path], [0, path, []]);
      const ends = await Promise.all((['next','prev'] as const).map(d => request(index.openKeyCursor(range, d))));
      prefix = commonPrefix((ends[0]!.key as IDBValidKey[])[2] as string, (ends[1]!.key as IDBValidKey[])[2] as string);
    }
    check();
    const page: EdHostDirectoryPage = {
      count, prefix,
      names: (offset, limit, reg) => { const check = cancellation(reg); return checked(s => slice(s, offset, limit, true, check, asName)); },
      read: (offset, limit, reg) => { const check = cancellation(reg); return checked(s => slice(s, offset, limit, false, check, asEntry)); },
      offset: (name, dir) => checked(async s => {
        const folded = name.toLowerCase(), full = join(path, name);
        for (const g of groups) {
          if (!g.size || dir !== undefined && dir !== g.dir || picker && g.lo[2] !== +name.startsWith('.')) continue;
          const key = [...g.lo, folded, full], index = s.index(order);
          if (await request(index.getKey(key)) === undefined) continue;
          const n = await request(index.count(IDBKeyRange.bound(g.lo, key, false, true)));
          return g.start + n;
        }
        return -1;
      }),
    };
    return { entries: [], page, identity: found.id, truncated };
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
    await depart(s, found);
    return true;
  }
  function write(path: string, data: Uint8Array, onlyNew?: boolean, guard?: { parent: string; revision: string | null; check(): void }) {
    return run(true, async (s, bytes) => {
      const directory = await dir(s, parent(path)), old = await get(s, path);
      if (guard && (directory.id !== guard.parent || (old?.id ?? null) !== guard.revision)) throw targetChanged(path);
      if (old && onlyNew) throw occupied(path);
      if (old?.kind === 'dir') throw notFile(path);
      const value = row(path, 'file', data.byteLength);
      if (old) value.slot = old.slot; else await admit(s, directory, value);
      guard?.check();
      await request(bytes.put(data, path));
      await request(s.put(value));
      await touch(s, directory);
      // Requests are still in the active transaction. A quit or changed
      // generation here aborts both stores before the auto-commit.
      guard?.check();
      if (guard) s.transaction.commit?.();
      return value.id;
    });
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
    write,
    inspect: (path, read) => run(false, async (s, bytes) => {
      const directory = await dir(s, parent(path)), file = await get(s, path);
      if (file && file.kind !== 'file') throw notFile(path);
      const revision = file?.id ?? null, id = directory.id;
      const data = read && file ? await request<Uint8Array | undefined>(bytes.get(path)) : undefined;
      if (read && file && !data) throw new Error('IndexedDB has metadata but no contents for this file');
      return {
        revision, binding: id, bytes: data,
        verify: () => run(false, async s => {
          if ((await get(s, parent(path)))?.id !== id || ((await get(s, path))?.id ?? null) !== revision) throw targetChanged(path);
        }),
        write: (data, check) => write(path, data, false, { parent: id, revision, check }),
      };
    }),
    entry: path => run(false, async s => { const r = await get(s, path); return r ? rowEntry(r) : null; }),
    list: (path, listed, _snapshots, query, register) => run(false, async s => {
      const found = await dir(s, path);
      if (listed && (found.id !== listed.entryRevision || (await get(s, parent(path)))?.id !== listed.parentIdentity)) throw stale();
      if (query) return indexedPage(s, found, query.order, cancellation(register));
      const truncated = (found.total ?? 0) > LIMIT, rows = await children(s, path, LIMIT);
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
      if (await get(s, to)) throw occupied(to);
      const moving = found.kind === 'dir' ? [found, ...await descendants(s, from)] : [found];
      if (move) { await request(s.delete(from)); await depart(s, found); }
      const dest = await dir(s, parent(to));
      for (const item of moving) {
        const path = to + item.path.slice(from.length);
        if (item.kind === 'file') {
          const data = await request<Uint8Array | undefined>(bytes.get(item.path));
          if (!data) throw new Error(`${item.path} has metadata but no contents`);
          await request(bytes.add(data, path));
          if (move) await request(bytes.delete(item.path));
        }
        const copy = { ...item, ...indexFields(path, item.kind), path, parent: parent(path), id: move && item.kind === 'file' ? item.id : token() };
        if (item === found) await admit(s, dest, copy);
        await request(s.add(copy));
        if (move && item !== found) await request(s.delete(item.path));
      }
      await touch(s, dest);
    }),
    mkdir: path => run(true, async s => {
      const directory = await dir(s, parent(path));
      if (await get(s, path)) throw occupied(path);
      const added = row(path, 'dir');
      await admit(s, directory, added);
      await request(s.add(added));
      await touch(s, directory);
    }),
  };
}

/* The on-disk API is common to OPFS and device grants. Only close() commits a writable stream.
   Read revisions use content, not modification times that some browsers/filesystems round. */
type Handle = FileSystemDirectoryHandle | FileSystemFileHandle;
const isDir = (h: Handle): h is FileSystemDirectoryHandle => h.kind === 'directory';
const directoryEntries = (dir: FileSystemDirectoryHandle) =>
  (dir as FileSystemDirectoryHandle & { entries(): AsyncIterableIterator<[string, Handle]> }).entries();
interface HandleName extends Name { folded: string; handle: Handle }
async function handleEntry(h: Handle, snapshots?: boolean): Promise<Entry> {
  if (isDir(h)) return { ...dirEntry(), handle: h };
  const f = await h.getFile();
  return { ...fileEntry(f.size, f.lastModified), handle: h, snapshot: snapshots ? f : undefined };
}
function lowerBound(n: number, before: (i: number) => boolean) {
  let lo = 0, hi = n;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (before(mid)) lo = mid + 1; else hi = mid; }
  return lo;
}
// FileSystemDirectoryHandle has no ordered cursor. Index names and handles as they
// arrive (never a whole-directory sort on the editor frame). Capped leaf arrays
// also keep a reverse-ordered directory from shifting quadratic numbers of names.
class HandleIndex {
  readonly leaves: HandleName[][] = [[]];
  count = 0;
  prefix = '';
  readonly picker: boolean;
  constructor(picker: boolean) { this.picker = picker; }
  private position(name: string, dir: boolean, folded: string) {
    const hidden = name.startsWith('.');
    const before = (e: HandleName) => {
      if (this.picker && e.name.startsWith('.') !== hidden) return hidden;
      return e.dir !== dir ? e.dir : e.folded < folded || e.folded === folded && e.name < name;
    };
    const b = lowerBound(this.leaves.length - 1, i => before(this.leaves[i].at(-1)!)), leaf = this.leaves[b];
    return { b, leaf, i: lowerBound(leaf.length, j => before(leaf[j])) };
  }
  add(e: HandleName) {
    const { b, leaf, i } = this.position(e.name, e.dir, e.folded);
    leaf.splice(i, 0, e);
    if (leaf.length > 128) this.leaves.splice(b + 1, 0, leaf.splice(64));
    if (this.picker && (!this.count || this.prefix)) {
      const k = completionKey(e.name, e.dir);
      this.prefix = this.count ? commonPrefix(this.prefix, k) : k;
    }
    this.count++;
  }
  private *range(offset: number, limit: number) {
    for (const leaf of this.leaves) {
      if (offset >= leaf.length) { offset -= leaf.length; continue; }
      for (let i = offset; i < leaf.length; i++) { if (limit-- <= 0) return; yield leaf[i]; }
      offset = 0;
    }
  }
  page(path: string, materialize: (entry: HandleName) => Promise<Entry>, valid?: () => void,
    pin?: (entries: EdRemoteEntry[]) => Promise<void>): EdHostDirectoryPage {
    const cache = new Map<HandleName, EdRemoteEntry>();
    return {
      count: this.count, prefix: this.prefix,
      names: async (offset, limit, reg) => {
        cancellation(reg)(); valid?.();
        return Array.from(this.range(offset, limit), ({ name, dir }) => ({ name, dir }));
      },
      read: (offset, limit, reg) => {
        const check = cancellation(reg);
        return serial(path, async () => {
          valid?.(); check();
          const out: EdRemoteEntry[] = [];
          for (const e of this.range(offset, limit)) {
            let entry = cache.get(e);
            if (!entry) {
              entry = { name: e.name, ...await materialize(e) };
              check(); cache.set(e, entry);
            }
            out.push(entry);
          }
          if (pin) { await pin(out); check(); }
          return out;
        });
      },
      offset: async (name, dir) => {
        valid?.();
        const folded = name.toLowerCase();
        for (let d = dir ?? true; ; d = false) {
          const { b, leaf, i } = this.position(name, d, folded);
          if (leaf[i]?.name === name && leaf[i].dir === d) {
            let offset = i;
            for (let j = 0; j < b; j++) offset += this.leaves[j].length;
            return offset;
          }
          if (!d || dir !== undefined) return -1;
        }
      },
    };
  }
}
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
/* OPFS handles identify locators. A delete/recreate of an identical file (or
   an ancestor) cannot be detected by isSameEntry, mtime or content. Tag Edwin
   mutations under the same lock used for its file I/O. Only incarnation
   tags live here, never bytes; losing the ledger must not authorize a write. */
let ledger: Promise<IDBDatabase> | undefined;
function opfsLedger() {
  if (ledger) return ledger;
  const req = indexedDB.open(storagePrefix + 'edwin-opfs-incarnations', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('paths');
  return ledger = request(req).then(db => {
    db.onversionchange = () => { db.close(); ledger = undefined; };
    return db;
  }, e => { ledger = undefined; throw e; });
}
async function opfsGeneration(path: string | null, changed?: string[]) {
  const db = await opfsLedger(), tx = changed ? db.transaction('paths', 'readwrite', { durability: 'strict' }) : db.transaction('paths');
  return complete(tx, async () => {
    const s = tx.objectStore('paths');
    for (const p of changed ?? []) {
      s.delete(IDBKeyRange.bound(p + '/', p + '0', false, true));
      s.put(token(), p);
    }
    const chain = [];
    for (let p = path; p && p !== BROWSER; p = parent(p)) chain.push(request<string | undefined>(s.get(p)));
    return (await Promise.all(chain)).filter(Boolean).join('.');
  });
}
// isSameEntry and a retained File can both survive replacement at the same
// locator. Qualify the File's bytes with the incarnation at display, never
// with the incarnation found later when a visited row is opened.
const listedEpochs = new WeakMap<File, { path: string; epoch: string; table: Promise<IDBDatabase> }>();
async function pinSnapshots(dir: string, entries: EdRemoteEntry[]) {
  const rows = entries.filter(e => e.snapshot && !listedEpochs.has(e.snapshot));
  if (!rows.length) return;
  const table = opfsLedger(), db = await table, ancestors = dir === BROWSER ? '' : await opfsGeneration(dir);
  for (let i = 0; i < rows.length; i += 128) {
    const tx = db.transaction('paths'), tags = await complete(tx, () => {
      const s = tx.objectStore('paths'), requests = [];
      for (let j = i; j < Math.min(rows.length, i + 128); j++)
        requests.push(request<string | undefined>(s.get(join(dir, rows[j].name))));
      return Promise.all(requests);
    });
    for (let j = 0; j < tags.length; j++) {
      const e = rows[i + j], tag = tags[j];
      listedEpochs.set(e.snapshot!, { path: join(dir, e.name), table, epoch: tag && ancestors ? `${tag}.${ancestors}` : tag || ancestors });
    }
  }
}
const qualifiedRevision = (epoch: string, hash: string) => epoch ? `${epoch}:${hash}` : hash;
async function commitFile(handle: FileSystemFileHandle, data: Blob | Uint8Array<ArrayBuffer>, beforeClose?: () => Promise<void>, dispatch?: () => void) {
  if (typeof handle.createWritable !== 'function') throw new Error('This browser does not support writing through file handles');
  const options = { keepExistingData: false, mode: 'exclusive' } as const;
  const stream = await handle.createWritable(options);
  try { await stream.write(data); if (beforeClose) await beforeClose(); dispatch?.(); }
  catch (e) { try { await stream.abort(); } catch { /* staging already failed */ } throw e; }
  await stream.close();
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
  const change = (...paths: string[]) => opfs ? opfsGeneration(null, paths) : Promise.resolve('');
  async function inspect(path: string, read: boolean): Promise<EdBrowserLifecycleReceipt> {
    if (!opfs) throw new Error(read
      ? 'This device picker cannot verify the same file for revert. Keep the edits or use Download to export them.'
      : 'This device picker cannot verify a conditional save against other applications. Use Download or save a copy in Browser files.');
    if (!navigator.locks?.request) throw new Error('This browser cannot lock Browser files for checked file operations');
    const directory = await dir(parent(path)), h = await child(directory, basename(path));
    if (h && isDir(h)) throw notFile(path);
    const file = h ? await h.getFile() : null, bytes = file && new Uint8Array(await file.arrayBuffer());
    const table = opfsLedger(), epoch = await opfsGeneration(path), hash = bytes && await digest(bytes);
    const revision = hash === null ? null : qualifiedRevision(epoch, hash);
    async function checkedDirectory() {
      if (table !== ledger || await opfsGeneration(path) !== epoch) throw targetChanged(path);
      const at = await dir(parent(path));
      if (!await directory.isSameEntry(at)) throw targetChanged(path);
      return at;
    }
    async function verify() {
      const now = await child(await checkedDirectory(), basename(path));
      if (!h || !now) { if (now !== h) throw targetChanged(path); return; }
      if (isDir(now) || !await h.isSameEntry(now)) throw targetChanged(path);
      const latest = await now.getFile();
      if (!sameFile(file!, latest) || await digest(new Uint8Array(await latest.arrayBuffer())) !== hash) throw targetChanged(path);
    }
    return {
      bytes: read ? bytes ?? undefined : undefined, revision, binding: epoch, verify,
      async write(data, check) {
        // A missing file needs verification before even creating its empty
        // entry. An existing file gets staged, then verified before close.
        const out = view(data), result = await digest(out);
        if (!h) await verify();
        check();
        const made: Created[] = [];
        let closeSent = false, next = '';
        try {
          const target = h ?? (await newFile(directory, basename(path), made)).handle;
          check();
          await commitFile(target, out, async () => {
            // Staged bytes are not visible until close. Recheck under the Browser
            // files lock and actual writable stream, immediately before publication.
            if (h) await verify();
            else {
              const now = await child(await checkedDirectory(), basename(path));
              if (!now || !await stillCreated(made[0], now)) throw targetChanged(path);
            }
            check(); next = await opfsGeneration(path, [path]);
          }, () => {
            if (table !== ledger) throw targetChanged(path);
            check(); closeSent = true;
          });
        } catch (e) {
          if (closeSent) throw new Error(`${path}: write outcome unknown after dispatch; inspect the file before saving again: ${describe(e)}`, { cause: e });
          if (made.length && !await rollback(made)) throw new Error(`${path}: a partial new file may remain; inspect it before saving again`, { cause: e });
          throw e;
        }
        return qualifiedRevision(next, result);
      },
    };
  }
  return {
    inspect,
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
      const pinned = opfs && expected?.snapshot ? listedEpochs.get(file) : undefined;
      if (opfs && expected?.snapshot && (!pinned || pinned.path !== path || pinned.table !== ledger)) throw stale();
      const bytes = new Uint8Array(await file.arrayBuffer());
      return { bytes, revision: qualifiedRevision(opfs ? pinned?.epoch ?? await opfsGeneration(path) : '', await digest(bytes)) };
    },
    async write(path, data, onlyNew) {
      const handle = await locate(path);
      const bytes = view(data), hash = await digest(bytes);
      let gen = '';
      const publish = opfs ? async () => { gen = await opfsGeneration(path, [path]); } : undefined;
      if (handle) {
        if (onlyNew) throw occupied(path);
        if (isDir(handle)) throw notFile(path);
        await commitFile(handle, bytes, publish);
        return qualifiedRevision(gen, hash);
      }
      const at = await dir(parent(path)), name = basename(path), made: Created[] = [];
      if (await child(at, name)) throw occupied(path);
      try { await commitFile((await newFile(at, name, made)).handle, bytes, publish); }
      catch (e) {
        if (!await rollback(made)) throw new Error(`${describe(e)}; could not remove a partial new file`, { cause: e });
        throw e;
      }
      return qualifiedRevision(gen, hash);
    },
    async entry(path, snapshots) {
      const h = await locate(path);
      return h && handleEntry(h, snapshots);
    },
    async list(path, listed, snapshots, query, register) {
      const check = cancellation(register);
      check();
      const handle = listed?.parentHandle ? await listedChild(path, listed) : await dir(path), old = dirs.get(path);
      if (!isDir(handle) || listed && (!listed.handle || !await listed.handle.isSameEntry(handle))) throw stale();
      const identity = old && await old.handle.isSameEntry(handle) ? old.id : token();
      dirs.set(path, { handle, id: identity });
      const entries: Listing['entries'] = [];
      const index = query && new HandleIndex(query.order === 'picker');
      let raw = 0, truncated = false, deadline = performance.now() + 4;
      for await (const [name, h] of directoryEntries(handle)) {
        if (raw++ === LIMIT) { truncated = true; break; }
        if (!(raw & 31) && performance.now() >= deadline) {
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, 0); await promise;
          deadline = performance.now() + 4;
        }
        check();
        if (!component(name)) continue;
        if (index) { index.add({ name, folded: name.toLowerCase(), dir: isDir(h), handle: h }); continue; }
        try { entries.push({ name, ...await handleEntry(h, snapshots) }); }
        catch (e) { if (!missing(e)) throw e; }
      }
      check();
      const pin = opfs && snapshots ? (rows: EdRemoteEntry[]) => pinSnapshots(path, rows) : undefined;
      if (pin && !index) { await pin(entries); check(); }
      const page = index?.page(path, async e => {
        try { return await handleEntry(e.handle, snapshots); }
        catch (error) { if (missing(error)) throw stale(); throw error; }
      }, undefined, pin);
      return { entries, identity, truncated, page, parentHandle: handle };
    },
    async remove(path) {
      const at = await locate(parent(path));
      if (!at) return;
      if (!isDir(at)) throw notDir(parent(path));
      await change(path);
      if (!await remove(path, at, false)) throw new Error('The directory is not empty');
    },
    async removeAt(path, identity, name, recursive, listed) {
      const at = await locate(path), old = dirs.get(path);
      if (!at || !isDir(at) || !old || old.id !== identity || !await old.handle.isSameEntry(at)) throw stale();
      await change(join(path, name));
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
      await change(...(move ? [from, to] : [to]));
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
      await change(path);
      await at.getDirectoryHandle(name, { create: true });
    },
  };
}

/* Transfers stay within one store. Device grants can name the same external file
   across mounts, but neither their lock nor their local queue covers Browser files. */
const queues = {
  browser: { lock: SCOPED_FILES, tail: Promise.resolve<unknown>(undefined) },
  device: { lock: 'edwin-device-files', tail: Promise.resolve<unknown>(undefined) },
};
function serial<T>(path: string, run: () => Promise<T>): Promise<T> {
  const q = device(path) ? queues.device : queues.browser;
  const next = q.tail.then(() => navigator.locks?.request ? navigator.locks.request(q.lock, run) : run());
  q.tail = next.catch(() => {});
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
    const name = storagePrefix ? 'edwin-files-' + await digest(view(new TextEncoder().encode(storagePrefix))) : 'edwin-files';
    return handleFiles(await root.getDirectoryHandle(name, { create: true }), BROWSER, true);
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
const mounts = new Map<string, HandleName & { store: Backend }>();
const mountIndexes = { dired: new HandleIndex(false), picker: new HandleIndex(true) };
const deviceIdentity = token();
async function grantEntry(e: HandleName, snapshots?: boolean) {
  try { return await handleEntry(e.handle, snapshots); }
  catch (error) {
    if (!missing(error) && !named(error, 'NotAllowedError') && !named(error, 'SecurityError')) throw error;
    return e.dir ? dirEntry() : fileEntry(0, 0);
  }
}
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
    return serial(path, async () => fn(await store(path), path));
  });
}
function checkTransferStore(src: string, dst: string) {
  if (device(src) !== device(dst) || (device(src) && mountPath(src) !== mountPath(dst)))
    throw new Error('Moves and copies must stay within Browser files or one granted device directory');
}
async function checkTransfer(src: string, dst: string) {
  checkTransferStore(src, dst);
  writable(src); writable(dst);
  if (src === dst) throw occupied(dst);
  if (beneath(dst, src)) throw new Error('Cannot place an entry inside itself');
  await allowWrite(dst);
}
async function transfer(from: string, to: string, move: boolean, listed?: EdListedFile) {
  const src = resolve(from), dst = resolve(to);
  return operation(`${move ? 'Move' : 'Copy'} ${src} to ${dst}`, async () => {
    await checkTransfer(src, dst);
    return serial(src, async () => (await store(src)).transfer(src, dst, move, listed));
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
  return serial(DEVICE, async () => {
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
    const m = { name: id, dir: isDir(chosen), folded: id.toLowerCase(), handle: chosen, store: handleFiles(chosen, path, false) };
    mounts.set(path, m);
    if (mounts.size <= LIMIT) { mountIndexes.dired.add(m); mountIndexes.picker.add(m); }
    return path;
  });
}

async function inspectLifecycle(path: string, read: boolean,
  ctx: Pick<EdLifecycleContext, 'check' | 'checkBinding' | 'checkPrivateBrowserSave'>): Promise<EdBrowserLifecycleReceipt> {
  const host = globalThis.EdHost;
  const privateSession = host.private, privateSave = ctx.checkPrivateBrowserSave;
  const checkHost = () => {
    if (host !== globalThis.EdHost || host.asyncFiles !== files || host.private !== privateSession ||
        globalThis.Ed?.host && globalThis.Ed.host !== host ||
        privateSession && (host.kind !== 'browser' || host.allowPrivateBrowserWrites !== true || !privateSave || read || !beneath(path, BROWSER)))
      throw new Error('Browser file host or permission changed');
    if (privateSession) privateSave?.();
  };
  checkHost(); ctx.check();
  if ((!beneath(path, BROWSER) && !beneath(path, DEVICE)) || resolve(path) !== path) throw new Error('Expected a resolved Browser or Device file, not a name');
  const grant = device(path) ? mount(path).store : undefined;
  return serial(path, async () => {
    checkHost(); ctx.check();
    const route = grant ?? browserStore();
    const checkRoute = () => {
      checkHost();
      if ((grant ? mount(path).store : local) !== route) throw new Error(`${path}: file store or device grant changed`);
    };
    checkRoute();
    const s = await route;
    checkRoute(); ctx.check();
    const captured = await s.inspect(path, read);
    checkRoute(); ctx.check();
    return {
      revision: captured.revision, binding: captured.binding, bytes: captured.bytes,
      verify: () => serial(path, async () => {
        checkRoute(); ctx.check(); await captured.verify(); checkRoute(); ctx.check();
      }),
      write: (bytes, validate) => serial(path, async () => {
        if (read) throw new Error('A read receipt cannot authorize a write');
        const check = () => { checkRoute(); ctx.checkBinding(); validate(); };
        check();
        let revision: string;
        try { revision = await captured.write(bytes, check); }
        catch (e) { if (describe(e) !== message(e)) throw new Error(describe(e), { cause: e }); throw e; }
        try { checkRoute(); ctx.checkBinding(); }
        catch (e) { throw Object.assign(new Error(`${path}: bytes were written but the request changed after dispatch; buffer not marked saved`, { cause: e }), { published: true }); }
        return revision;
      }),
    };
  });
}

const files: EdHostAsyncFiles = {
  resolve, checkTransferStore, inspectLifecycle,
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
  async list(p, listed, snapshots, query, register) {
    const dir = p === null ? BROWSER : resolve(p), home = device(dir) ? DEVICE : BROWSER;
    if (dir === DEVICE) {
      return operation('List device grants', () => serial(DEVICE, async () => {
        const entries: Listing['entries'] = [];
        const size = mounts.size, truncated = size > LIMIT;
        if (query) {
          cancellation(register)();
          const page = mountIndexes[query.order].page(DEVICE, e => grantEntry(e, snapshots), () => { if (mounts.size !== size) throw stale(); });
          return { dir, home, entries, identity: deviceIdentity, truncated, page };
        }
        for (const m of mounts.values()) {
          entries.push({ name: m.name, ...await grantEntry(m, snapshots) });
          if (entries.length === LIMIT) break;
        }
        return { dir, home, entries, identity: deviceIdentity, truncated };
      }));
    }
    return use('List', dir, async (s, path) => ({ dir, home, ...await s.list(path, listed, snapshots, query, register) }));
  },
  remove: p => use('Remove', p, (s, path) => s.remove(path), 'edit'),
  async preflight(op, from, to) {
    const src = resolve(from);
    if (op === 'delete') { writable(src); await allowWrite(src); return; }
    const dst = resolve(to!);
    await operation(`Check ${src} to ${dst}`, async () => {
      await checkTransfer(src, dst);
      await serial(dst, async () => {
        const s = await store(dst);
        if ((await s.entry(parent(dst)))?.kind !== 'dir') throw notDir(parent(dst));
        if (await s.entry(dst)) throw occupied(dst);
      });
    });
  },
  async removeAt(p, identity, name, recursive, listed) {
    if (!component(name)) throw new Error('Expected one valid name from the directory listing');
    const path = resolve(p);
    if (path === DEVICE) throw protectedRoot();
    return operation(`Remove ${join(path, name)}`, async () => {
      await allowWrite(path);
      return serial(path, async () => (await store(path)).removeAt(path, identity, name, recursive, listed));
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
