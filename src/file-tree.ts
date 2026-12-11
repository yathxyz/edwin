/* File-tree backends and path completion. The desktop, edwind, SSH and the browser
   each own their paths. A listing keeps its backend, even when two stores have
   a directory with the very same name. The listing's presentation is Scheme. */
interface EdFileEntry { revision?: string; referent?: string; handle?: FileSystemHandle }
interface EdFileTreeListing {
  dir: string; home: string; entries: EdRemoteEntry[]; identity?: string | null;
  parentHandle?: FileSystemHandle;
  truncated?: boolean; version?: string; skippedNames?: number;
}
interface EdFileTreePlace { dir: boolean; name: string }
interface EdFileTree {
  list(dir: string | null, background?: boolean, register?: EdRegisterCancel, listed?: EdListedFile): Promise<EdFileTreeListing>;
  probe?(dir: string, name: string, parent: boolean): Promise<{ dir: string; entry?: EdFileEntry | null; identity?: string | null; parentHandle?: FileSystemHandle }>;
  version?(dir: string): string;
  mtime?(dir: string): number | null;
  resolve(path: string): EdFileTreePlace | Promise<EdFileTreePlace>;
  visit(name: string, display?: boolean, background?: boolean): EdBuffer | null | Promise<EdBuffer | false | null>;
  visitListed?(path: string, expected: EdListedFile, register: EdRegisterCancel, check: () => void): Promise<EdBuffer | false | null>;
  removeAt(dir: string, identity: string, name: string, recursive: boolean, listed?: EdListedFile, register?: EdRegisterCancel): Promise<EdFileDeletion>;
  rename(src: string, dst: string, listed?: EdListedFile, register?: EdRegisterCancel): Promise<unknown>;
  copy(src: string, dst: string, listed?: EdListedFile, register?: EdRegisterCancel): Promise<unknown>;
  mkdir(path: string): Promise<unknown>;
}
interface EdDirectoryContext {
  fs: EdFileTree; scope?: string; version?: string; mtime?: number; quiet?: boolean; refreshing?: boolean;
  refresh: SchemeValue;
}

(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { intern, signal, D } = L;
const cur = () => E.current;

const isDirEntry = (e: EdFileEntry) => e.kind === 'dir' || !!e.dir;
const join = (dir: string, name: string) => (dir.endsWith('/') ? dir : dir + '/') + name;
const volumeRoot = (p: string) => /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+(?:\/|$))/i.exec(p)?.[0];
const absolutePath = (p: string) => p.startsWith('/') || !!volumeRoot(p);
const parentOf = (p: string) => {
  if (H.remoteFiles?.isPath(p)) return H.remoteFiles.parent(p);
  const volume = volumeRoot(p), i = p.lastIndexOf('/');
  if (volume && i < volume.length) return join(volume, '');
  return i <= 0 ? (p.startsWith('/') ? '/' : p) : p.slice(0, i);
};
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const stripSlash = (p: string) => {
  const s = p.replace(/\/+$/, '') || '/', volume = volumeRoot(p);
  return volume && s.length <= volume.length || /^\/ssh:[^/]+:\/+$/.test(p) ? join(s, '') : s;
};
const abbr = (p: string, home: string) => {
  if (!home) return p;
  if (p === home) return '~';
  const prefix = join(home, '');
  return p.startsWith(prefix) ? '~/' + p.slice(prefix.length) : p;
};
const expand = (p: string, home: string) => home ? p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p : p;
const shown = globalThis.Stack.displayPath;

/* ---------- the backends ---------- */
async function rpc(cmd: string, a: Record<string, unknown>): Promise<unknown> {
  const r = await Ed.sync.call({ cmd, args: [a] });
  if (r.error) signal('user-error', r.error.condition === 'offline'
    ? 'Server files are unavailable while the connection is offline.'
    : r.error.report || r.error.condition);
  return r.value;
}
const SERVED: EdFileTree = {
  list: (dir, _background, _register, listed) => rpc('fs-list', dir === null ? {} : { dir, listed }) as Promise<EdFileTreeListing>,
  async probe(dir, name, parent) {
    const r = await rpc('fs-stat', { path: join(dir, name), parent }) as { path: string; entry: EdFileEntry | null; identity?: string };
    return { dir: parentOf(/^(?:[a-z]:\\|\\\\)/i.test(r.path) ? r.path.replace(/\\/g, '/') : r.path), entry: r.entry, identity: r.identity };
  },
  resolve: p => (rpc('fs-stat', { path: p }) as Promise<{ id: string | null; entry: EdFileEntry | null }>).then(r => ({ dir: !!r.entry && isDirEntry(r.entry), name: r.id ?? p })),
  visit: (id, display, background) => Ed.sync.visit(id, display, background),
  async visitListed(path, listed, register, check) {
    const r = await rpc('fs-visit-listed', { path, listed }) as { id: string; incarnation: string };
    check();
    const existing = Ed.sync.buffers.get(r.id);
    const b = await Ed.sync.open(r.id, { incarnation: r.incarnation, register });
    check();
    if (!b) return staleEntry();
    Ed.setWindowBuffer(b); H.visited?.(b, r.id, !existing);
    if (!existing) Ed.runFileVisitHooks(b);
    return b;
  },
  removeAt: (dir, identity, name, recursive, listed) => rpc('fs-delete', { dir, identity, name, recursive, listed }) as Promise<EdFileDeletion>,
  rename: (src, dst, listed) => rpc('rename-file', { src, dst, listed }),
  copy: (src, dst, listed) => rpc('fs-copy', { src, dst, listed }),
  mkdir: p => rpc('fs-mkdir', { path: p }),
};
/* The most names one listing shows, as edwind's fs-list (server/fs.mts MAX_ENTRIES). */
const MAX_ENTRIES = 10000;
/* The desktop program's own directories, through host.files F and its tree T. */
function localFs(f: EdHostFiles, t: EdHostTree): EdFileTree {
  const home = Ed.host.dirs ? Ed.host.dirs.home : '';
  /* The host's errors are the system's messages. */
  const io = <T>(fn: () => T): T => { try { return fn(); } catch (e) { return signal('file-error', e && (e as Error).message ? (e as Error).message : String(e)) as never; } };
  const need = (p: string) => t.entry(p) || signal('file-error', `${p}: No such file or directory`) as never;
  /* Where SRC lands for the destination DST: inside it when it is a directory, and never on a name in use. */
  const landing = (src: string, dst: string) => {
    const d = t.entry(dst), to = d && isDirEntry(d) ? join(dst, baseOf(src)) : dst;
    if (t.entry(to)) signal('file-error', `${to}: destination exists`);
    return to;
  };
  /* A path with its directory's links resolved and its last name as written. */
  const real = (p: string) => join(f.truename(parentOf(p)), baseOf(p));
  /* The names alone: a directory's time moves in the kernel's coarse ticks, so a name made in the tick of the
     listing would leave it as it was. */
  const version = (names: string[]) => names.sort().join('\0');
  const entry = (d: string, name: string): EdRemoteEntry | null => {
    const p = join(d, name), e = t.entry(p);
    return e && { name, kind: e.kind, size: e.size, mtime: e.mtime, mode: e.mode, target: e.target, dir: e.dir, referent: e.referent,
      revision: e.revision ?? (e.kind === 'file' && f.stamp ? f.stamp(p) ?? undefined : undefined) };
  };
  return {
    async list(dir, _background, register, listed) {
      const d = f.truename(dir === null ? f.cwd : dir);
      const { names, identity } = io(() => t.list(d, listed, dir ?? undefined)), truncated = names.length > MAX_ENTRIES;
      if (listed && (!listed.referent || identity !== listed.referent)) return staleEntry();
      const entries: EdRemoteEntry[] = [], count = Math.min(names.length, MAX_ENTRIES);
      let cancelled = false;
      register?.(() => { cancelled = true; });
      let deadline = performance.now() + 4;
      for (let i = 0; i < count; i++) {
        if (i !== 0 && (i & 15) === 0 && performance.now() >= deadline) {
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, 0);
          await promise;
          if (cancelled) throw new Error('Directory scan cancelled');
          deadline = performance.now() + 4;
        }
        const e = entry(d, names[i]); if (e) entries.push(e);
      }
      return { dir: d, home, entries, identity, truncated, version: truncated ? undefined : version(names) };
    },
    async probe(dir, name, parent) {
      const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, 0); await promise;
      return { dir: f.truename(dir), entry: entry(dir, name), identity: parent ? t.entry(dir)?.revision ?? t.list(dir).identity : undefined };
    },
    version: dir => version(t.names(dir)),
    mtime: dir => { const e = t.entry(dir); return e ? e.mtime : null; },
    resolve(p) { const e = t.entry(f.resolve(p)); return { dir: !!e && isDirEntry(e), name: p }; },
    visit: (name, display = true, background) => Ed.openLocalFile(name, display, undefined, background),
    async visitListed(path, listed, register, check) {
      if (!listed.referent) return staleEntry();
      const snap = await t.readListed?.(path, listed, register);
      check();
      if (!snap || !('rope' in snap)) return staleEntry();
      const existing = Ed.findLocalFile(path, true), disk = existing?.disk?.revision;
      if (existing && (snap.diskRevision || disk) && (disk?.kind !== 'file' || disk.identity !== snap.diskRevision?.identity)) return staleEntry();
      return Ed.openLocalFile(path, true, () => snap, false, undefined, true);
    },
    async removeAt(dir, identity, name, recursive, listed) { return io(() => t.removeAt(dir, identity, name, recursive, listed)); },
    async rename(from, dst, listed) {
      const src = f.resolve(from); need(src);
      const to = landing(src, f.resolve(dst)), at = real(src);
      /* Retain the visited spelling when it moves, otherwise follow its referent. */
      const open: [EdBuffer, string][] = [];
      for (const b of E.buffers) {
        const file = b.file;
        if (!file || b.shared || H.remoteFiles?.isPath(file)) continue;
        if (beneath(file, src)) open.push([b, to + file.slice(src.length)]);
        else {
          const n = f.truename(file);
          if (beneath(n, at)) open.push([b, to + n.slice(at.length)]);
        }
      }
      io(() => t.rename(src, to, listed));
      for (const [b, file] of open) {
        const old = b.file!;
        Ed.retargetLocalFile(b, file);
        if ((b.name === old || b.name === Ed.fileLabel(old)) && !Ed.getBuffer(Ed.fileLabel(file))) b.name = Ed.fileLabel(file);
      }
    },
    async copy(from, dst, listed) {
      const src = f.resolve(from), e = need(src), to = landing(src, f.resolve(dst));
      if (e.kind === 'dir' && (real(to) + '/').startsWith(f.truename(src) + '/')) signal('file-error', 'Cannot copy a directory into itself');
      io(() => t.copy(src, to, listed));
    },
    async mkdir(path) { const p = f.resolve(path); if (t.entry(p)) signal('file-error', `${p} exists`); io(() => t.mkdir(p)); },
  };
}
let localOf: EdHostFiles | null = null, LOCAL: EdFileTree | null = null;
function local() {
  const f = Ed.host.files;
  if (!f || !f.tree) return null;
  if (localOf !== f) { localOf = f; LOCAL = localFs(f, f.tree); }
  return LOCAL;
}
/* Browser operations resolve only after the host has finished its filesystem operation. */
const browser = Ed.host.asyncFiles;
const BROWSER: EdFileTree | undefined = browser && {
  list: (dir, _background, _register, listed) => browser.list(dir, listed, true),
  async probe(dir, name, parent) {
    const at = parent ? await browser.entry(dir) : null;
    return { dir, entry: await browser.entry(join(dir, name)), identity: at?.revision, parentHandle: at?.handle };
  },
  async resolve(p) {
    const name = browser.resolve(p), e = await browser.entry(name);
    return { dir: !!e && isDirEntry(e), name };
  },
  visit: (name, display = true, background) => Ed.openLocalFile(name, display, undefined, background),
  async visitListed(path, listed, _register, check) {
    if (listed.handle && !listed.snapshot) return staleEntry();
    const snap = await browser.read(path, undefined, { ...listed, revision: listed.entryRevision || undefined });
    check();
    if (!snap) return staleEntry();
    const existing = Ed.findLocalFile(path, true);
    if (existing && existing.browserRevision !== snap.revision) return staleEntry();
    return Ed.openLocalFile(path, true, () => ({ ...EdFileCodec.decode(snap.bytes), revision: snap.revision }), false, undefined, true);
  },
  removeAt: (dir, identity, name, recursive, listed) => browser.removeAt(dir, identity, name, recursive, listed),
  async rename(src, dst, listed) {
    const to = await browserLanding(src, dst);
    await browser.rename(src, to, listed);
    for (const b of E.buffers) if (!b.shared && b.file && beneath(b.file, src)) {
      const old = b.file;
      b.file = to + old.slice(src.length);
      if ((b.name === old || b.name === Ed.fileLabel(old)) && !Ed.getBuffer(Ed.fileLabel(b.file))) b.name = Ed.fileLabel(b.file);
      H.wrote?.(b, b.file);
    }
  },
  async copy(src, dst, listed) { await browser.copy(src, await browserLanding(src, dst), listed); },
  mkdir: path => browser.mkdir(path),
};
async function browserLanding(src: string, dst: string) {
  const p = browser!.resolve(dst), d = await browser!.entry(p);
  return d && isDirEntry(d) ? join(p, baseOf(src)) : p;
}
H.browserDirectory = b => b.directory && b.directory.fs === BROWSER ? b.directory.dir : undefined;
/* The backend that holds PATH (null: no path, the place a buffer without a directory starts from), or null
   where there are no directories. The desktop program's own unless it is attached and PATH is edwind's. */
function fsFor(path: string | null): EdFileTree | null {
  if (H.remoteFiles?.isPath(path)) return H.remoteFiles;
  if (BROWSER) return Ed.browserFilePath(path ?? '.') !== null ? BROWSER : SERVED;
  const here = local();
  if (!(Ed.sync && Ed.sync.started)) return here;
  if (here && path !== null && /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) path = Ed.host.files!.resolve(path);
  return !here || (path !== null && H.servedPath && H.servedPath(path)) ? SERVED : here;
}
/* An origin explains a collision under an actual listing/visit; it does not select
   the store for unrelated paths. Only the host's listing can carry the scope onward. */
const beneath = (path: string, dir: string) => !/(?:^|\/)\.\.(?:\/|$)/.test(path) && (path === dir || path.startsWith(join(dir, '')));
function originScope(fs: EdFileTree, path: string, b = cur()) {
  const d = b.directory, current = directoryOf(b), root = d?.scope ?? current;
  if (!root || !current || !beneath(path, root) || fs !== (d?.fs ?? (b.shared ? SERVED :
      b.file && (H.remoteFiles?.isPath(b.file) ? H.remoteFiles : BROWSER || local())))) return;
  const up = d && stripSlash(path) === parentOf(current);
  if (!up && !beneath(path, current)) return;
  if (fs === LOCAL && !beneath(Ed.host.files!.truename(path), Ed.host.files!.truename(up ? root : current))) return;
  return root;
}
function pathBackend(path: string, origin?: EdFileTree, source = cur()) {
  const normal = fsFor(path);
  if (!origin || origin === normal || H.remoteFiles?.isPath(path) || origin === H.remoteFiles ||
      BROWSER && /^\/(?:browser|device)(?:\/|$)/.test(path)) return normal;
  return originScope(origin, path, source) ? origin : normal;
}

/* These scalar formats are shared by path completion and Scheme data displays. */
function human(n: number) {
  if (n < 1024) return String(n);
  const units = 'kMGTP'; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return (n < 10 ? n.toFixed(1) : String(Math.round(n))) + units[i];
}
function stamp(ms: number) {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const PERMISSIONS = ['---', '--x', '-w-', '-wx', 'r--', 'r-x', 'rw-', 'rwx'];
/* Completion puts directories first, then compares names without regard to case. */
function byName(a: EdRemoteEntry, b: EdRemoteEntry) {
  const da = isDirEntry(a) ? 0 : 1, db = isDirEntry(b) ? 0 : 1;
  if (da !== db) return da - db;
  const x = a.name.toLowerCase(), y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
/* File backends cross the language boundary as stable, opaque handles. */
class Backend implements SchemeForeign {
  readonly fs: EdFileTree;
  constructor(fs: EdFileTree) { this.fs = fs; }
  __print() { return '#<file-backend>'; }
}
const handles = new WeakMap<EdFileTree, Backend>();
function handle(fs: EdFileTree) {
  let h = handles.get(fs);
  if (!h) { h = new Backend(fs); handles.set(fs, h); }
  return h;
}
const backend = (x: SchemeValue) => x instanceof Backend ? x.fs : signal('wrong-type-argument', 'expected a file backend', x);
const buffer = (x: SchemeValue) => x instanceof Ed.Buffer ? x : signal('wrong-type-argument', 'expected a buffer', x);
const str = (x: SchemeValue) => typeof x === 'string' ? x : signal('wrong-type-argument', 'expected a string', x);
const num = (x: SchemeValue) => typeof x === 'number' ? x : signal('wrong-type-argument', 'expected a number', x);
const nullablePath = (x: SchemeValue) => x === false ? null : str(x);
const optBackend = (x: SchemeValue) => L.absent(x) ? undefined : backend(x);
const skipped = (n: number) => `Skipped ${n} ${n === 1 ? 'name' : 'names'} that edwind cannot address as UTF-8`;

/* Resolve authority once. A route is bound to an owner, never reconstructed from
   a display string. Most backends return one bounded snapshot, not a cursor.
   Keep that snapshot native; only the requested page crosses into Scheme. */
let servedEpoch = 0, observing = false;
class DirectoryRoute implements SchemeForeign {
  snapshot?: EdFileTreeListing;
  listed?: EdListedFile;
  order?: boolean;
  readonly frame = E.frame ?? E.implicit;
  readonly epoch = servedEpoch;
  readonly remoteValid?: () => boolean;
  readonly scope?: string;
  prefix?: string;
  readonly issued = new Map<string, { revision: string; entry: EdRemoteEntry }>();
  readonly owner: EdViewOwner; readonly fs: EdFileTree; readonly path: string | null; readonly background: boolean;
  constructor(owner: EdViewOwner, fs: EdFileTree, path: string | null, background: boolean) {
    this.owner = owner; this.fs = fs; this.path = path; this.background = background;
    if (path !== null && fs === H.remoteFiles) this.remoteValid = H.remoteFiles.pinDirectory(path);
    if (path !== null && cur().directory?.fs === fs) this.scope = originScope(fs, path);
  }
  valid() {
    return (!this.remoteValid || this.remoteValid()) && this.frame === (E.frame ?? E.implicit) && (this.fs === SERVED
      ? this.epoch === servedEpoch && Ed.sync.state === 'online' : this.fs === BROWSER || this.fs === H.remoteFiles || this.fs === local());
  }
  __print() { return '#<directory-route>'; }
}
function directoryRoute(owner: EdViewOwner, fs: EdFileTree, path: string | null, background = false) {
  if (path !== null && (path.length > 32768 || path.includes('\0'))) signal('user-error', 'Invalid directory path');
  if (fs === BROWSER) path = Ed.browserFilePath(path ?? '.') ?? (path === null ? null : browser!.resolve(path));
  else if (fs === LOCAL) path = Ed.host.files!.resolve(path ?? Ed.host.files!.cwd);
  if (fs === SERVED && !observing) {
    Ed.sync.on('state', state => { if (state === 'offline') servedEpoch++; });
    observing = true;
  }
  return new DirectoryRoute(owner, fs, path, background);
}
const staleEntry = () => signal('stale-view', 'Listed directory changed; refresh Dired and try again');
const receipts = new WeakMap<SchemeValue[], { entry: EdRemoteEntry; revision: string; fs: EdFileTree; dir: string }>();
const rowRevision = (e: EdRemoteEntry, identity?: string | null) =>
  `${e.name}\0${e.revision ?? identity ?? ''}\0${e.referent ?? ''}\0${e.kind}:${e.size}:${e.mtime}:${e.mode}`;
class DirectorySource implements EdViewSource {
  private closed = false;
  private cancel?: () => void;
  private readonly operations = new Set<() => void>();
  async track<T>(fn: (register: EdRegisterCancel) => Promise<T>) {
    const active: (() => void)[] = [];
    try { return await fn(cancel => { if (this.closed) cancel(); else { active.push(cancel); this.operations.add(cancel); } }); }
    finally { for (const cancel of active) this.operations.delete(cancel); }
  }
  private cursor = 0;
  private ready = false;
  private ranks?: Int32Array;
  prefix = '';
  buffer?: EdBuffer;
  readonly route: DirectoryRoute; readonly picker: boolean; readonly query: string; readonly anchor?: string; readonly exact?: boolean;
  constructor(route: DirectoryRoute, picker: boolean, query: string, anchor?: string, exact?: boolean) {
    this.route = route; this.picker = picker; this.query = query; this.anchor = anchor; this.exact = exact;
  }
  close() { this.closed = true; this.cancel?.(); this.cancel = undefined; for (const cancel of this.operations) cancel(); this.operations.clear(); }
  valid() { return !this.closed && this.route.valid(); }
  private async prepare(limit: number) {
    const r = this.route;
    if (!r.snapshot) {
      if (!this.valid()) return staleEntry();
      const snap = await r.fs.list(r.path, r.background, cancel => { this.cancel = cancel; }, r.listed);
      this.cancel = undefined;
      if (!this.valid()) return staleEntry();
      r.snapshot = snap;
    }
    const es = r.snapshot.entries;
    if (r.order !== this.picker) {
      // Separate routes for distinct policies: never reorder another reader's live cursor.
      if (r.order !== undefined) return signal('user-error', 'Directory route already has another ordering');
      es.sort(this.picker ? (a, b) => +a.name.startsWith('.') - +b.name.startsWith('.') || byName(a, b) : byName);
      r.order = this.picker;
    }
    if (this.picker && this.query) {
      const first = this.query.trim()[0]?.toLowerCase();
      const filter = es.length > 256 && first && /^[a-z0-9]$/.test(first) ? first : '';
      // Narrow before constructing the ranker's tables. Display escapes can
      // introduce letters/digits not present in the raw name; filter the label.
      const keys: string[] = [], labels: string[] = [], indices: number[] = [];
      for (let i = 0; i < es.length; i++) {
        const e = es[i], name = e.name, label = shown(name);
        if (filter && !label.includes(filter) && (!/[A-Z\u0080-\uffff]/.test(label) || !label.toLowerCase().includes(filter))) continue;
        const dir = isDirEntry(e);
        keys.push(dir ? name + '/' : name); labels.push(dir ? label + '/' : label); indices.push(i);
      }
      const result = await EdFuzzy.rankIncremental({ labels, keys },
        { query: this.query, exact: this.query, sourceOrder: true }, () => this.valid());
      if (!result) return staleEntry();
      this.ranks = result.indices.map(i => indices[i]);
    }
    if (this.picker) {
      if (!this.query && r.prefix !== undefined) this.prefix = r.prefix;
      else {
        const n = this.ranks?.length ?? es.length;
        for (let i = 0; i < n; i++) {
          const e = es[this.ranks ? this.ranks[i] : i], key = isDirEntry(e) ? e.name + '/' : e.name;
          if (!i) this.prefix = key;
          else if (!key.startsWith(this.prefix)) {
            let j = 0; while (this.prefix.charCodeAt(j) === key.charCodeAt(j)) j++;
            if (j && /[\uD800-\uDBFF]/.test(key[j - 1])) j--;
            this.prefix = this.prefix.slice(0, j);
            if (!j) break;
          }
        }
        if (!this.query) r.prefix = this.prefix;
      }
    }
    if (this.anchor) {
      const name = this.anchor, i = this.picker ? es.findIndex(e => e.name === name)
        : diredOffset(es, name);
      if (i >= 0) this.cursor = this.exact ? i : Math.max(0, i - limit + 1);
    }
    this.ready = true;
  }
  async read(limit: number, ms: number) {
    if (!this.ready) await this.prepare(limit);
    const { entries, identity } = this.route.snapshot!, n = this.ranks?.length ?? entries.length;
    const rows: EdViewRow[] = [], deadline = performance.now() + ms;
    do {
      if (this.cursor >= n) break;
      const i = this.cursor++, e = entries[this.ranks ? this.ranks[i] : i], name = e.name;
      if (!this.picker && this.query && !name.toLowerCase().includes(this.query)
          && !(this.query.includes('\\') && shown(name).toLowerCase().includes(this.query))) continue;
      const rev = rowRevision(e, identity), data = [name, intern(e.kind), isDirEntry(e), e.size, e.mode, e.mtime, e.target ?? false];
      this.route.issued.set(name, { revision: rev, entry: e });
      if (!this.picker) receipts.set(data, { entry: e, revision: rev, fs: this.route.fs, dir: this.route.snapshot!.dir });
      rows.push([name, rev, data]);
    } while (rows.length < limit && performance.now() < deadline);
    return { rows, done: this.cursor >= n };
  }
}
// The Dired snapshot is sorted by directory status and then by (folded, raw) name.
function diredOffset(entries: EdRemoteEntry[], name: string, directory?: boolean) {
  const folded = name.toLowerCase();
  for (let dir = directory ?? true; ; dir = false) {
    let lo = 0, hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1, e = entries[mid], d = isDirEntry(e), key = e.name.toLowerCase();
      if (d !== dir ? d : key < folded || key === folded && e.name < name) lo = mid + 1; else hi = mid;
    }
    if (entries[lo]?.name === name) return lo;
    if (!dir || directory !== undefined) return -1;
  }
}
Ed.directoryView = (spec, owner) => {
  const [, route, kind, query, anchor, exact] = spec;
  if (!(route instanceof DirectoryRoute) || route.owner !== owner || (kind !== intern('picker') && kind !== intern('dired'))
      || typeof query !== 'string' || query.length > 4096 || spec.length < 4 || spec.length > 6
      || spec.length > 4 && anchor !== false && typeof anchor !== 'string' || spec.length > 5 && typeof exact !== 'boolean')
    return signal('wrong-type-argument', 'Expected a pinned directory query for this owner');
  if (!route.valid()) return staleEntry();
  const picker = kind === intern('picker');
  if (route.order !== undefined && route.order !== picker) return signal('user-error', 'Directory route already has another ordering');
  return new DirectorySource(route, picker, picker ? query : query.toLowerCase(), typeof anchor === 'string' ? anchor : undefined, exact === true);
};
function directorySource(stream: SchemeValue) {
  const source = Ed.viewStreams.check(stream);
  return source instanceof DirectorySource && source.route.snapshot ? source : signal('user-error', 'Expected a read directory stream');
}
const pickerPrefix = (stream: SchemeValue) => directorySource(stream).prefix;
function directoryInfo(stream: SchemeValue): SchemeValue[] {
  const { route } = directorySource(stream), l = route.snapshot!;
  const info = [l.dir, l.home, l.entries.length, !!l.identity, !!l.truncated, l.skippedNames ?? 0, handle(route.fs)];
  snapshots.set(info, { fs: route.fs, dir: l.dir, scope: route.scope, version: l.version, truncated: !!l.truncated });
  return info;
}
class Selection implements SchemeForeign {
  readonly route: DirectoryRoute; readonly path: string; readonly directory: boolean; readonly listed: EdListedFile;
  constructor(route: DirectoryRoute, path: string, directory: boolean, listed: EdListedFile) {
    this.route = route; this.path = path; this.directory = directory; this.listed = listed;
  }
  __print() { return '#<listed-file>'; }
  async target(register: EdRegisterCancel, check: () => void): Promise<NonNullable<EdFileTarget>> {
    const { route: r, path, listed } = this, fs = r.fs;
    check();
    if (!this.directory) return () => {
      check();
      if (!fs.visitListed || !listed.referent && !listed.handle) return staleEntry();
      return fs.visitListed(path, listed, register, check);
    };
    const snap = await fs.list(path, true, register, listed);
    check();
    if (listed.handle ? !snap.parentHandle || !await listed.handle.isSameEntry(snap.parentHandle)
        : !listed.referent || snap.identity !== listed.referent) return staleEntry();
    check();
    const child = directoryRoute(r.owner, fs, path);
    child.snapshot = snap;
    return [child, path, false];
  }
}
H.selectedFileTarget = selection => {
  if (!(selection instanceof Selection)) return signal('wrong-type-argument', 'Expected a file selection');
  const window = E.sel, origin = window?.buffer;
  const check = () => { if (!selection.route.valid() || E.sel !== window || window?.buffer !== origin) staleEntry(); };
  const run = async () => {
    const job = Ed.jobs.start({ name: `Visit ${Ed.fileLabel(selection.path)}`, owner: origin, foreground: true, quiet: true }, async ctx => {
      const target = await selection.target(ctx.onCancel, () => { ctx.throwIfCancelled(); check(); });
      return typeof target === 'function' ? await target() : target;
    });
    return Ed.jobs.wait(job);
  };
  return selection.directory ? run() as Promise<EdDirectoryArgs> : () => run() as Promise<EdBuffer>;
};
async function directoryCheckRow(stream: SchemeValue, id: SchemeValue, revision: SchemeValue, original?: EdRemoteEntry): Promise<Selection> {
  const s = directorySource(stream), r = s.route, l = r.snapshot!, saved = r.issued.get(str(id));
  if (!saved || saved.revision !== revision) return staleEntry();
  const e = original ?? saved.entry, weak = !e.revision && !e.handle;
  const parent = !!l.identity && !(r.fs === BROWSER && l.dir === '/device');
  const current = r.fs.probe ? await r.fs.probe(l.dir, e.name, parent) : await s.track(register => r.fs.list(l.dir, true, register)).then(fresh =>
    ({ dir: fresh.dir, entry: fresh.entries.find(x => x.name === e.name), identity: fresh.identity, parentHandle: fresh.parentHandle }));
  const next = current.entry;
  // POSIX native, SSH and edwind directory stamps are dev:ino:change-time. With a
  // strong entry revision, our own preceding rename may have changed just that time.
  const object = parent && !weak && r.fs !== BROWSER && /^\d+:\d+:/.exec(l.identity!)?.[0];
  if (!next || current.dir !== l.dir || weak && !parent
      || (l.parentHandle ? !current.parentHandle || !await l.parentHandle.isSameEntry(current.parentHandle)
          : parent && l.identity !== current.identity && !(object && current.identity?.startsWith(object)))
      || e.revision !== next.revision || e.referent !== next.referent || e.kind !== next.kind || e.mtime !== next.mtime || e.size !== next.size
      || e.mode !== next.mode || e.target !== next.target || isDirEntry(e) !== isDirEntry(next)
      || e.handle && !(next.handle && await e.handle.isSameEntry(next.handle))) return staleEntry();
  Ed.viewStreams.check(stream); // A frame or owner may have gone away during the identity check.
  return new Selection(r, join(l.dir, e.name), isDirEntry(e), { parentIdentity: current.identity ?? l.identity ?? '',
    entryRevision: e.revision ?? '', referent: e.referent ?? (e.kind === 'link' ? undefined : e.revision),
    handle: e.handle, parentHandle: l.parentHandle, snapshot: e.snapshot, size: e.size, mtime: e.mtime });
}
/* Directory polling needs only the backend's snapshot, never Scheme's displayed,
   sorted or filtered rows. Keep it tied to the listing that produced it. */
interface Snapshot { fs: EdFileTree; dir: string; scope?: string; version?: string; truncated: boolean }
const snapshots = new WeakMap<SchemeValue[], Snapshot>();
const readDirectory = async (fs: EdFileTree, path: string | null) => {
  const l = await fs.list(fs === BROWSER && path !== null ? Ed.browserFilePath(path) ?? browser!.resolve(path) : path);
  const entries = l.entries.map(e => [e.name, intern(e.kind), isDirEntry(e), e.size, e.mode, e.mtime, e.target ?? false]);
  const listing = [l.dir, l.home, entries, l.identity ?? false, !!l.truncated, l.skippedNames ?? 0, l.version ?? false];
  snapshots.set(listing, { fs, dir: l.dir, version: l.version, truncated: !!l.truncated });
  return listing;
};
/* A version is the backend's sorted, NUL-separated names. Watchers only hear
   changes between two complete listings of the same, followed directory. */
function tellChanges(dir: string, was: string, now: string) {
  const told = H.filesChanged;
  if (!told || was === now) return;
  const old = was ? was.split('\0') : [], next = now ? now.split('\0') : [];
  const changes: { path: string; type: 1 | 3 }[] = [];
  for (let i = 0, j = 0; i < old.length || j < next.length;) {
    if (i === old.length || j < next.length && next[j] < old[i]) changes.push({ path: join(dir, next[j++]), type: 1 });
    else if (j === next.length || old[i] < next[j]) changes.push({ path: join(dir, old[i++]), type: 3 });
    else { i++; j++; }
  }
  if (changes.length) told(changes);
}
function setDirectory(b: EdBuffer, fs: EdFileTree, listing: SchemeValue, refresh: SchemeValue) {
  const snap = Array.isArray(listing) ? snapshots.get(listing) : undefined;
  if (!snap || snap.fs !== fs) return signal('wrong-type-argument', 'expected a listing from this file backend');
  L.toFn(refresh);
  const { dir, version, truncated } = snap, old = b.directory;
  const d: EdDirectoryContext = old?.fs === fs && old.dir === dir ? old : { dir, fs, served: fs === SERVED, refresh };
  d.scope = snap.scope;
  if (b.autoRevert === follow && d === old && !truncated && d.version !== undefined && version !== undefined)
    tellChanges(dir, d.version, version);
  d.version = version; d.refresh = L.liveCallback(refresh); b.directory = d;
  if (!truncated && version !== undefined && fs.version && fs.mtime && Ed.looksAt(dir)) {
    b.autoRevert = follow; Ed.armPoll();
  } else if (b.autoRevert === follow) delete b.autoRevert;
  return false;
}
/* A quiet directory costs one lstat per look. Near the last write, read the
   names too: another write can land in the kernel tick of the previous read. */
const QUIET_MS = 2000;
function follow(b: EdBuffer) {
  const d = b.directory!;
  if (d.refreshing) return false;
  try {
    const m = d.fs.mtime!(d.dir);
    if (m === null || (m === d.mtime && d.quiet)) return false;
    const now = d.fs.version!(d.dir);
    d.mtime = m; d.quiet = Date.now() - m > QUIET_MS;
    if (now === d.version) return false;
    d.refreshing = true;
    Ed.deferCommand(async () => {
      try {
        if (b.directory !== d || b.autoRevert !== follow || d.version === now || !E.buffers.includes(b)) return;
        await Ed.callWithEditorIO(d.refresh, [b]);
        Ed.scheduleRender();
      } catch { d.quiet = false; } // the directory can disappear between the look and the read
      finally { d.refreshing = false; }
    });
  } catch { return false; }
  return true;
}
/* The directory of buffer B: of its listing or its file; null when it has none. A served buffer's file is its
   path once edwind has told it; before that, and after a rename, it is the id, for a note its path under the
   notes directory. */
function directoryOf(b: EdBuffer): string | null {
  if (b.directory) return b.directory.dir;
  const f = b.file;
  if (!f) return null;
  if (absolutePath(f) || f.startsWith('~/')) return parentOf(f);
  const notes = b.shared ? String(L.get('notes-directory') || '') : '';
  return notes ? parentOf(join(notes, f)) : null;
}

/* ---------- reading a path ---------- */
/* What the input names, as Emacs reads it: after // the path starts again at /, after /~ at ~. */
function effective(input: string, windows: boolean) {
  if (H.remoteFiles?.isPath(input)) return input;
  const ssh = input.indexOf('//ssh:'); if (ssh >= 0 && H.remoteFiles) return input.slice(ssh + 1);
  let s = windows ? input.replace(/\\/g, '/') : input;
  const i = s.lastIndexOf('//'); if (i > 0 || i === 0 && !windows) s = s.slice(i + 1);
  if (windows) s = s.replace(/^.*\/(?=[a-z]:\/)/is, '');
  for (let j = s.lastIndexOf('/~'); j >= 0;) {
    if (j + 2 === s.length || s[j + 2] === '/') { s = s.slice(j + 1); break; }
    j = j ? s.lastIndexOf('/~', j - 1) : -1;
  }
  return s;
}
/* A recursive prompt is not a second Scheme I/O thread. It calls synchronous
   Scheme policy and pulls pages itself, only while this prompt owns the result. */
interface PathTable {
  stream: SchemeValue; query: string; keys: string[]; by: Map<string, EdViewRow>; more: boolean; small: boolean;
}
function pathPlan(prompt: string, base: string | null, fs: EdFileTree, origin?: EdFileTree, originDir?: string) {
  const views = Ed.viewStreams, owner = E.frame ?? false, frame = E.frame ?? E.implicit, source = cur();
  const open = L.fnOrNull(intern('picker--path-open')), names = L.fnOrNull(intern('picker--path-names')),
    note = L.fnOrNull(intern('picker--path-annotation')), tab = L.fnOrNull(intern('picker--path-tab'));
  let route = resolvedDirectoryRoute(owner, base ?? false, handle(fs));
  if (route.fs !== fs || origin && origin !== fs && origin !== source.directory?.fs)
    return signal('user-error', 'Path reader backend does not own this directory');
  let home = '', root = base ?? '/', dir = '', closed = false, skip = 0;
  const samePrefix = (a: string, b: string) => {
    let i = 0; while (i < a.length && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    if (i && i !== a.length && a.charCodeAt(i - 1) >= 0xd800 && a.charCodeAt(i - 1) <= 0xdbff) i--;
    return i === a.length ? a : a.slice(0, i);
  };
  function cursor(query: string): PathTable {
    const stream = open ? L.apply(open, [owner, route, query]) : views.open(owner, [intern('directory'), route, intern('picker'), query]);
    views.tie(stream, source);
    return { stream, query, keys: [], by: new Map(), more: true, small: false };
  }
  let table: PathTable | null = null, accepted: Selection | undefined;
  const release = () => { if (table) views.release(table.stream); table = null; };
  const close = () => { closed = true; release(); };
  async function page(t: PathTable) {
    const [rows, more] = await views.next(t.stream, 64, 4);
    if (t !== table) return;
    // Hooks also run in images without the picker Scheme library (e.g. during startup).
    const keys = names ? L.apply(names, [rows]) as string[] : rows.map(r => String(r[0]) + ((r[2] as SchemeValue[])[2] ? '/' : ''));
    t.small = !more && !t.keys.length;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      t.keys.push(key); t.by.set(key, rows[i]);
    }
    t.more = !!more;
  }
  const initial = fs !== H.remoteFiles ? (async () => {
    const t = table = cursor('');
    await page(t);
    if (closed) return;
    const info = directoryInfo(t.stream);
    root = str(info[0]); home = str(info[1]); skip = num(info[5]); dir = join(root, '');
  })() : undefined;
  const read = async () => {
    if (closed || (E.frame ?? false) !== owner || !E.buffers.includes(source)) return L.quit(true);
    if (table) views.check(table.stream);
    const windows = fs !== H.remoteFiles && (!!Ed.host.files?.tree?.windows || !!volumeRoot(root));
    const full = (text: string) => {
      const s = effective(text, windows);
      return absolutePath(s) ? s : s === '~' || s.startsWith('~/') ? expand(s, home) : join(root, s);
    };
    const boundary = (s: string) => Math.max(s.lastIndexOf('/'),
      windows && !H.remoteFiles?.isPath(s) && !(H.remoteFiles && s.includes('//ssh:')) ? s.lastIndexOf('\\') : -1) + 1;
    const field = (s: string) => s.slice(boundary(s));
    let checked: { row: EdViewRow; selection: Selection } | undefined, checking: Promise<void> | undefined;
    const wait = (t: PathTable, task: Promise<void>, missing = false) => {
      const m = frame.mini!;
      const work = task.catch(error => {
        if (m.pending !== work || t !== table || m.done || frame.mini !== m) return;
        if (missing && !(error instanceof L.SchemeError && error.kind.startsWith('stale-'))) {
          t.query = ''; t.small = true; t.more = false; return;
        }
        m.done = { error };
      }).finally(() => {
        if (m.pending !== work || t !== table || frame.mini !== m) return;
        m.pending = null; m.cache = null;
        Ed.scheduleRender(); Ed.wakeInput();
      });
      return m.pending = work;
    };
    function fetch(t: PathTable, newDir = false) {
      wait(t, page(t).then(() => {
        if (newDir && t === table) {
          const n = num(directoryInfo(t.stream)[5]);
          if (n) frame.miniFlash = ` [${skipped(n)}]`;
        }
      }), !route.snapshot && !route.listed);
    }
    let enteredDirectory: Selection | undefined, currentDirectory: Selection | undefined;
    const changed = (text: string) => {
      checked = undefined;
      if (checking && frame.mini!.pending === checking) frame.mini!.pending = null;
      checking = undefined;
      const p = full(text), d = p.slice(0, p.lastIndexOf('/') + 1), query = field(text);
      const entered = enteredDirectory; enteredDirectory = undefined;
      const newDir = d !== dir;
      if (!newDir && table && (table.query === query || table.small && query.startsWith(table.query))) return;
      release(); frame.mini!.pending = null;
      if (H.remoteFiles?.isPath(p) && !/^\/ssh:[^/]+:\//.test(p)) { dir = ''; return; }
      if (newDir) {
        dir = d;
        const backend = pathBackend(d, originDir === undefined || beneath(d, originDir) ? origin : undefined, source) || fs;
        route = directoryRoute(views.owner(owner), backend, stripSlash(d), true);
        currentDirectory = entered && stripSlash(d) === entered.path && backend === entered.route.fs ? entered : undefined;
        if (currentDirectory) route.listed = currentDirectory.listed;
      }
      fetch(table = cursor(query), newDir);
    };
    const opts: EdMiniOpts = { kind: 'path', boundary, keepOrder: true, incrementalRank: true, label: shown,
      query: text => table?.small ? field(text) : '', onChange: changed,
      annotate: key => {
        const e = table?.by.get(key)?.[2] as SchemeValue[] | undefined;
        return !e || e[2] ? '' : note ? str(L.apply(note, [e])) : human(num(e[3])).padStart(7) + '  ' + stamp(num(e[5]));
      },
      onSelect: () => {
        const m = frame.mini;
        if (m && table?.more && !m.pending && m.index >= table.keys.length - 4 && table.keys.length) fetch(table);
      },
      beforeAction: (action, choices) => {
        const t = table, m = frame.mini!;
        if (action === 'literal' || action === 'accept' && m.index < 0) {
          if (action === 'accept' && currentDirectory && stripSlash(full(frame.minibuf.text)) === currentDirectory.path) accepted = currentDirectory;
          m.pending = null; return;
        }
        if (!t || m.pending || !choices.length) return;
        const selected = choices[m.index], text = frame.minibuf.text, part = field(text);
        let next: SchemeValue = selected;
        if (action === 'complete') {
          const prefix = t.small ? choices.reduce(samePrefix) : pickerPrefix(t.stream);
          const sole = !t.more && choices.length === 1;
          next = tab ? L.apply(tab, [part, prefix, sole, selected ?? false]) :
            sole || prefix.startsWith(part) && prefix.length > part.length ? prefix : selected;
        }
        const row = typeof next === 'string' ? t.by.get(next) : undefined;
        if (row && checked?.row !== row) {
          // Check before accepting, recording history, or walking a selected directory.
          checking = wait(t, Promise.resolve().then(async () => {
            const selection = await directoryCheckRow(t.stream, row[0], row[1]);
            if (t === table && frame.minibuf.text === text) checked = { row, selection };
          }));
          return;
        }
        if (action !== 'complete') {
          if (action === 'accept' && row && checked) accepted = checked.selection;
          checked = undefined; return;
        }
        if (checked?.selection.directory) enteredDirectory = checked.selection;
        checked = undefined;
        if (typeof next === 'string') {
          frame.minibuf.text = text.slice(0, boundary(text)) + next;
          frame.minibuf.pt = frame.minibuf.rope.length; m.cache = null;
          if (choices.length === 1) frame.miniFlash = ' [Sole completion]';
        }
        return true;
      },
    };
    if (fs === BROWSER) prompt = `[${root.startsWith('/device') ? 'Device' : 'Browser files'}] ${prompt}`;
    else if (fs === SERVED && BROWSER) prompt = `[Server] ${prompt}`;
    if (skip) prompt = `[${skipped(skip)}] ${prompt}`;
    const text = await Ed.readMini(prompt, join(abbr(root, home), ''), () => table?.keys ?? [], opts);
    const path = accepted ? accepted.path + (accepted.directory ? '/' : '') : full(text);
    return fs === BROWSER ? browser!.resolve(path) + (path.endsWith('/') ? '/' : '') : path;
  };
  return { initial, read, close, selection: () => accepted };
}
function prepareFileName(prompt: string, start?: string) {
  const b = cur(), origin = start === undefined ? b.directory?.fs : undefined;
  const base = start ?? directoryOf(b), fs = origin || fsFor(base);
  return fs ? pathPlan(prompt, base, fs, origin) : null;
}
// Native callers may return this promise to a separate cooperative waiter.
// Its interruption must revoke the first page before it can install readMini.
const startingPaths = new WeakMap<EdFrameState, () => boolean>();
H.cancelFileNameStart = frame => startingPaths.get(frame)?.() ?? false;
H.readFileName = Object.assign((prompt: string, start?: string) => {
  const frame = E.frame ?? E.implicit;
  if (startingPaths.has(frame)) return signal('user-error', 'A path reader is already starting');
  const plan = prepareFileName(prompt, start);
  if (!plan) return null;
  return (async () => {
    let cancelled = false;
    try {
      if (plan.initial) {
        startingPaths.set(frame, () => { cancelled = true; plan.close(); return true; });
        try { await plan.initial; } finally { startingPaths.delete(frame); }
      }
      return await plan.read();
    } catch (error) { if (cancelled) return L.quit(false); throw error; }
    finally { plan.close(); }
  })();
}, { prepare: prepareFileName });
/* Outside Dired a local file falls through to the normal visit hook. From Dired a file, like a
   directory, is opened by the same backend that supplied its completion candidates. */
H.findDirectory = (name, localOnly, background) => {
  const origin = localOnly === undefined ? cur().directory?.fs : undefined;
  const fs = localOnly && !H.remoteFiles?.isPath(name) ? BROWSER || local() : pathBackend(name, origin);
  if (!fs) return null;
  const path = fs === BROWSER ? Ed.browserFilePath(name) ?? browser!.resolve(name) : name;
  const show = (name: string): EdDirectoryArgs => {
    const r = directoryRoute(Ed.viewStreams.owner(E.frame || false), fs, name);
    return [r, r.path!, false];
  };
  if (name.endsWith('/')) return show(stripSlash(path));
  if (!origin && E.buffers.some(b => b.file === path || b.shared && b.id === path)) return null;
  const finish = (r: EdFileTreePlace) => {
    if (r.dir) return show(fs === BROWSER ? r.name : name);
    if (!origin && fs !== SERVED && fs !== BROWSER) return null;
    return () => fs.visit(r.name, true, background);
  };
  const r = fs.resolve(path);
  return r instanceof Promise ? r.then(finish) : finish(r);
};

/* Scheme's file-tree interface. Names and link targets are raw strings: display
   escaping never changes which file an operation addresses. */
const block = Ed.blockingEditorPrimitive;
D('file-backend', 'PATH [ORIGIN]', 'Return the backend for PATH (#f for the default). A listing origin disambiguates descendants only.',
  ([path, origin]: SchemeValue[]) => {
    const p = nullablePath(path), from = optBackend(origin);
    const fs = p === null ? from ?? fsFor(null) : pathBackend(p, from);
    return fs ? handle(fs) : signal('user-error', 'No directories here: this host has no directory backend');
  });
D('buffer-file-backend', 'BUFFER', 'Return the backend owning BUFFER’s listing or visited file, or #f.',
  ([b]: SchemeValue[]) => {
    const buf = buffer(b), fs = buf.directory?.fs ?? (buf.shared ? SERVED
      : buf.file ? H.remoteFiles?.isPath(buf.file) ? H.remoteFiles : BROWSER || local() : null);
    return fs ? handle(fs) : false;
  });
D('buffer-directory', 'BUFFER', 'Return the directory of BUFFER’s listing or visited file, or #f.',
  ([b]: SchemeValue[]) => directoryOf(buffer(b)) ?? false);
function resolvedDirectoryRoute(owner: SchemeValue, path: SchemeValue, origin: SchemeValue = false) {
  const scope = Ed.viewStreams.owner(owner), p = nullablePath(path);
  if (origin instanceof DirectoryRoute) {
    if (origin.owner !== scope || origin.path !== p && origin.snapshot?.dir !== p) return signal('user-error', 'Directory route does not match');
    return origin;
  }
  const from = optBackend(origin), b = cur(), ordinary = fsFor(p);
  const owned = b.directory?.fs ?? (b.shared ? SERVED : b.file ? H.remoteFiles?.isPath(b.file) ? H.remoteFiles : BROWSER || local() : null);
  if (from && from !== ordinary && from !== owned) return signal('user-error', 'Directory backend does not own this route');
  const fs = p === null ? ordinary : pathBackend(p, from);
  return fs ? directoryRoute(scope, fs, p) : signal('user-error', 'No directory backend');
}
D('resolve-directory-route', 'OWNER PATH [ORIGIN]', 'Pin the already authorized directory route for OWNER without reading it.',
  ([owner, path, origin]: SchemeValue[]) => resolvedDirectoryRoute(owner, path, origin));
D('directory-view-info', 'STREAM', 'Directory, home, count, deletion support, truncation, skipped names and backend of a read directory stream.',
  ([s]: SchemeValue[]) => directoryInfo(s));
D('directory-view-tie!', 'STREAM BUFFER', 'Keep the directory stream only while its listing buffer lives.',
  ([s, b]: SchemeValue[]) => {
    const source = Ed.viewStreams.check(s), buf = buffer(b);
    if (!(source instanceof DirectorySource) || source.picker || buf !== cur() || !E.buffers.includes(buf)
        || source.buffer && source.buffer !== buf) return signal('user-error', 'Not the current directory view');
    Ed.viewStreams.tie(s, buf); source.buffer = buf; return false;
  });
block('directory-keep-entry?', 'STREAM ENTRY', 'Whether a marked entry is still in the refreshed snapshot with its original revision.', async ([s, row]) => {
  const { route } = directorySource(s), l = route.snapshot!, old = Array.isArray(row) && receipts.get(row);
  if (!old || old.fs !== route.fs || old.dir !== l.dir) return false;
  const issued = route.issued.get(old.entry.name), e = issued?.entry ??
    l.entries[diredOffset(l.entries, old.entry.name, isDirEntry(old.entry))];
  if (!e || (issued?.revision ?? rowRevision(e, l.identity)) !== old.revision) return false;
  if (old.entry.handle) {
    const same = e.handle && await old.entry.handle.isSameEntry(e.handle);
    Ed.viewStreams.check(s);
    if (!same) return false;
  }
  if (!issued) route.issued.set(e.name, old);
  return true;
});
block('directory-entry-action!', 'STREAM ENTRY OP [ARG]', 'Check the listed entry before opening, copying, renaming or deleting it on its original backend.',
  async args => {
    const [stream, row, op, arg] = args;
    if (op === intern('visit') || op === intern('path')) {
      if (args.length !== 3) return signal('wrong-number-of-arguments', 'Expected stream, entry and operation');
    } else if (args.length !== 4 || (op === intern('delete') ? typeof arg !== 'boolean'
               : !(op === intern('copy') || op === intern('rename')) || typeof arg !== 'string'))
      return signal('wrong-type-argument', 'Invalid directory entry operation or argument');
    const { route } = directorySource(stream), l = route.snapshot!, fs = route.fs;
    const saved = Array.isArray(row) && receipts.get(row);
    if (!saved || saved.fs !== fs || saved.dir !== l.dir || saved.entry.name !== (row as SchemeValue[])[0]) return staleEntry();
    const id = saved.entry.name, selection = await directoryCheckRow(stream, id, saved.revision, saved.entry);
    const { path, listed } = selection;
    if (op === intern('path')) return path;
    return directorySource(stream).track(async register => {
      Ed.viewStreams.check(stream);
      if (op === intern('visit')) {
        const target = await selection.target(register, () => { Ed.viewStreams.check(stream); });
        return typeof target === 'function' ? await target() || false : target;
      }
      if (op === intern('copy')) await fs.copy(path, str(arg), listed, register);
      else if (op === intern('rename')) await fs.rename(path, str(arg), listed, register);
      else {
        if (!l.identity) return signal('user-error', 'This listing cannot safely delete files');
        const r = await fs.removeAt(l.dir, listed.parentIdentity, str(id), arg === true, listed, register);
        if (r.deleted) l.identity = r.identity;
        return r.deleted;
      }
      return false;
    });
  });
block('file-list-directory', 'FS PATH', 'List PATH (#f for the backend default). Return #(directory home entries identity truncated? skipped version); each entry is #(name kind directory? size mode mtime target).',
  ([fs, path]) => readDirectory(backend(fs), nullablePath(path)));
D('set-buffer-directory!', 'BUFFER FS LISTING REFRESH', 'Associate BUFFER with LISTING from FS. Where polling is supported, call (REFRESH BUFFER) when its names change.',
  ([b, fs, listing, refresh]: SchemeValue[]) => setDirectory(buffer(b), backend(fs), listing, refresh));
const directoryPath = D<SchemeProcedure>('read-directory-path', 'PROMPT BASE FS ORIGIN [ORIGIN-DIR FOR-DIRECTORY?]',
  'Read a path with per-directory completion. Use #f for the backend default BASE or for no ORIGIN.',
  () => signal('cannot-block', 'read-directory-path requires a suspending caller'));
directoryPath.gen = function* ([prompt, base, fs, origin, dir, forDirectory]) {
  if (!L.S.canSuspendHere()) return directoryPath([]) as SchemeValue;
  const plan = pathPlan(str(prompt), nullablePath(base), backend(fs), optBackend(origin), L.absent(dir) ? undefined : str(dir));
  try {
    if (plan.initial) yield new L.S.Block(plan.initial, 'read-directory-path');
    const path = (yield new L.S.Block(plan.read(), 'read-directory-path')) as string, selected = plan.selection();
    if (forDirectory !== true || !selected) return path;
    if (!selected.directory) return signal('file-error', 'Not a directory');
    return (yield new L.S.Block(H.selectedFileTarget!(selected) as Promise<EdDirectoryArgs>, 'read-directory-path')) as EdDirectoryArgs;
  } finally { plan.close(); }
};
block('file-visit', 'FS PATH', 'Visit PATH on FS and wait for its buffer.',
  async ([fs, path]) => {
    const f = backend(fs);
    return await f.visit((await f.resolve(str(path))).name, true) || false;
  });
block('file-directory?', 'FS PATH', 'Whether PATH on FS names a directory, following a final symlink.',
  async ([fs, path]) => (await backend(fs).resolve(str(path))).dir);
block('file-remove-at!', 'FS DIR IDENTITY NAME RECURSIVE?', 'Remove NAME in the directory identified by DIR and IDENTITY. Return #(deleted? new-identity).',
  async ([fs, dir, identity, name, recursive]) => {
    const r = await backend(fs).removeAt(str(dir), str(identity), str(name), L.truthy(recursive));
    return [r.deleted, r.identity];
  });
block('file-rename!', 'FS SOURCE DEST', 'Rename SOURCE to DEST on FS. A directory destination receives the source; nothing is overwritten.',
  async ([fs, src, dst]) => { await backend(fs).rename(str(src), str(dst)); return false; });
block('file-copy!', 'FS SOURCE DEST', 'Copy SOURCE to DEST on FS without overwriting an existing file.',
  async ([fs, src, dst]) => { await backend(fs).copy(str(src), str(dst)); return false; });
block('file-mkdir!', 'FS PATH', 'Create the directory PATH on FS, with missing parents.',
  async ([fs, path]) => { await backend(fs).mkdir(str(path)); return false; });
D('file-path-join', 'DIR NAME', 'Join a directory and a file name with a slash.', ([dir, name]: SchemeValue[]) => join(str(dir), str(name)));
D('file-path-parent', 'PATH', 'The parent directory of PATH, preserving volume and remote roots.', ([p]: SchemeValue[]) => parentOf(str(p)));
D('file-path-base', 'PATH', 'The final name in PATH.', ([p]: SchemeValue[]) => baseOf(str(p)));
D('file-path-strip-slash', 'PATH', 'Remove trailing slashes except at a root.', ([p]: SchemeValue[]) => stripSlash(str(p)));
D('file-path-abbreviate', 'PATH HOME', 'Abbreviate HOME to ~ in PATH.', ([p, home]: SchemeValue[]) => abbr(str(p), str(home)));
D('file-path-display', 'PATH', 'Escape a raw path for unambiguous single-line display.', ([p]: SchemeValue[]) => shown(str(p)));
D('file-path-beneath?', 'PATH DIR', 'Whether PATH is DIR or beneath it.', ([p, dir]: SchemeValue[]) => beneath(str(p), str(dir)));
D('file-path-remote?', 'PATH', 'Whether PATH belongs to an SSH authority.', ([p]: SchemeValue[]) => !!H.remoteFiles?.isPath(str(p)));
D('file-backend-root?', 'FS PATH', 'Whether PATH is a root directory on FS.', ([fs, path]: SchemeValue[]) => {
  const f = backend(fs), p = str(path);
  return parentOf(p) === p || f === BROWSER && (p === '/browser' || p === '/device');
});
D('buffer-file-store-label', 'BUFFER', 'The store label shown for BUFFER, or the empty string.', ([b]: SchemeValue[]) => Ed.fileStoreLabel(buffer(b)));
D('file-size-display', 'BYTES', 'Display a size in bytes using compact binary units.', ([n]: SchemeValue[]) => human(num(n)));
D('file-mtime-display', 'MILLISECONDS', 'Display a file timestamp in local time to the minute.', ([n]: SchemeValue[]) => stamp(num(n)));
D('file-mode-permissions', 'MODE', 'Display the nine POSIX permission bits of MODE in rwx notation.', ([mode]: SchemeValue[]) => {
  const n = num(mode);
  return PERMISSIONS[n >> 6 & 7] + PERMISSIONS[n >> 3 & 7] + PERMISSIONS[n & 7];
});
})();
