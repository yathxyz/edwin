/* File-tree backends and path completion. The desktop, edwind, SSH and the browser
   each own their paths. A listing keeps its backend, even when two stores have
   a directory with the very same name. The listing's presentation is Scheme. */
interface EdFileTreeListing {
  dir: string; home: string; entries: EdRemoteEntry[]; identity?: string | null;
  parentHandle?: FileSystemHandle; canDelete?: boolean;
  truncated?: boolean; version?: string; skippedNames?: number;
  page?: EdHostDirectoryPage;
  index?: EdFileTreeIndexEntry[];
  materialize?(names: string[], register?: EdRegisterCancel): Promise<EdRemoteEntry[]>;
}
interface EdFileTreePlace { dir: boolean; name: string }
interface EdFileTree {
  list(dir: string | null, background?: boolean, register?: EdRegisterCancel, listed?: EdListedFile, query?: EdHostDirectoryQuery, frame?: EdFrame | null): Promise<EdFileTreeListing>;
  probe?(dir: string, name: string, parent: boolean, register?: EdRegisterCancel): Promise<{ dir: string; entry?: EdFileEntry | null; identity?: string | null; parentHandle?: FileSystemHandle }>;
  version?(dir: string, register?: EdRegisterCancel): string | undefined | Promise<string | undefined>;
  mtime?(dir: string, register?: EdRegisterCancel): number | null | Promise<number | null>;
  resolve(path: string, from?: string): EdFileTreePlace | Promise<EdFileTreePlace>;
  preflight(op: EdDiredOperation, src: string, dst: string | null, listed: EdListedFile, register: EdRegisterCancel): Promise<void>;
  visit(name: string, display?: boolean, background?: boolean): EdBuffer | null | Promise<EdBuffer | false | null>;
  visitListed?(path: string, expected: EdListedFile, register: EdRegisterCancel, check: () => void, lifecycle?: boolean): Promise<EdBuffer | false | null>;
  removeAt(dir: string, identity: string, name: string, recursive: boolean, listed?: EdListedFile, register?: EdRegisterCancel): Promise<EdFileDeletion>;
  rename(src: string, dst: string, listed?: EdListedFile, register?: EdRegisterCancel): Promise<unknown>;
  copy(src: string, dst: string, listed?: EdListedFile, register?: EdRegisterCancel): Promise<unknown>;
  mkdir(path: string): Promise<unknown>;
}
interface EdDirectoryContext {
  fs: EdFileTree; scope?: string; version?: string; mtime?: number; quiet?: boolean; cancelFollow?: () => void;
  refresh: SchemeValue;
}

(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { intern, signal, D } = L;
const cur = () => E.current;

const isDirEntry = (e: Pick<EdFileEntry, 'kind' | 'dir'>) => e.kind === 'dir' || !!e.dir;
const join = (dir: string, name: string) => (dir.endsWith('/') ? dir : dir + '/') + name;
const parentOf = (p: string) => {
  if (H.remoteFiles?.isPath(p)) return H.remoteFiles.parent(p);
  const i = p.lastIndexOf('/');
  return i <= 0 ? (p.startsWith('/') ? '/' : p) : p.slice(0, i);
};
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const stripSlash = (p: string) => {
  const s = p.replace(/\/+$/, '') || '/';
  return /^\/ssh:[^/]+:\/+$/.test(p) ? join(s, '') : s;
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
async function rpc(cmd: string, a: Record<string, unknown>, frame = E.frame): Promise<unknown> {
  const r = await Ed.sync.call({ cmd, args: [a], frame });
  if (r.error?.condition === 'disconnected' && a.listed && (cmd === 'fs-delete' || cmd === 'rename-file' || cmd === 'fs-copy'))
    signal('file-outcome-unknown', 'edwind disconnected without confirming the operation');
  if (r.error) signal('user-error', r.error.condition === 'offline'
    ? 'Server files are unavailable while the connection is offline.'
    : r.error.report || r.error.condition);
  return r.value;
}
const SERVED: EdFileTree = {
  async list(dir, _background, register, listed, query, frame = E.frame) {
    const request = ++directoryRequest;
    register?.(() => { void rpc('fs-list-cancel', { request }, frame).catch(() => {}); });
    const snap = await rpc('fs-list', { dir: dir ?? undefined, listed, request, index: !!query }, frame) as EdFileTreeListing;
    if (snap.index) {
      const { identity } = snap;
      snap.materialize = async names => {
        const page = await rpc('fs-list', { dir: dir ?? snap.dir, listed, names, identity }, frame) as EdFileTreeListing;
        if (page.dir !== snap.dir) return staleEntry();
        return page.entries;
      };
    }
    return snap;
  },
  async probe(dir, name, parent) {
    const r = await rpc('fs-stat', { path: join(dir, name), parent }) as { path: string; entry: EdFileEntry | null; identity?: string };
    return { dir: parentOf(r.path), entry: r.entry, identity: r.identity };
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
  async preflight(op, src, dst, listed) { await rpc('fs-preflight', { op, src, dst, listed }); },
  removeAt: (dir, identity, name, recursive, listed) => rpc('fs-delete', { dir, identity, name, recursive, listed }) as Promise<EdFileDeletion>,
  rename: (src, dst, listed) => rpc('rename-file', { src, dst, exact: !!listed, listed }),
  copy: (src, dst, listed) => rpc('fs-copy', { src, dst, exact: !!listed, listed }),
  mkdir: p => rpc('fs-mkdir', { path: p }),
};
/* The most names one listing shows, as edwind's fs-list (server/fs.mts MAX_ENTRIES). */
const MAX_ENTRIES = 10000;
let directoryRequest = 0;
const directoryTurn = () => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, 0); return promise; };
/* The desktop program's own directories, through host.files F and its tree T. */
function localFs(f: EdHostFiles, t: EdHostTree): EdFileTree {
  const home = Ed.host.dirs ? Ed.host.dirs.home : '';
  /* The host's errors are the system's messages. */
  const io = <T>(fn: () => T): T => { try { return fn(); } catch (e) { return signal('file-error', e && (e as Error).message ? (e as Error).message : String(e)) as never; } };
  const need = (p: string) => t.entry(p) || signal('file-error', `${p}: No such file or directory`) as never;
  /* Where SRC lands for the destination DST: inside it when it is a directory, and never on a name in use. */
  const landing = (src: string, dst: string, exact: boolean) => {
    const d = !exact && t.entry(dst), to = d && isDirEntry(d) ? join(dst, baseOf(src)) : dst;
    if (t.entry(to)) signal('file-error', `${to}: destination exists`);
    return to;
  };
  /* A path with its directory's links resolved and its last name as written. */
  const real = (p: string) => join(f.truename(parentOf(p)), baseOf(p));
  /* The true name of a file, also of one that is not there yet. */
  const trueName = (p: string) => { const n = f.truename(p); return n === p ? real(p) : n; };
  const checkTarget = (src: string, e: EdFileEntry, to: string) => {
    const parent = t.entry(parentOf(to));
    if (!parent || !isDirEntry(parent)) signal('file-error', `${parentOf(to)} is not a directory`);
    if (e.kind === 'dir' && beneath(real(to), f.truename(src))) signal('file-error', 'Cannot transfer a directory into itself');
  };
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
      if (t.scan) {
        const scan = await t.scan(f.resolve(dir ?? f.cwd), listed, dir ?? undefined, register);
        if (listed && (!listed.referent || scan.identity !== listed.referent)) return staleEntry();
        return { ...scan, home, entries: [] };
      }
      const d = f.truename(dir === null ? f.cwd : dir);
      const { names, identity } = io(() => t.list!(d, listed, dir ?? undefined, MAX_ENTRIES + 1)), truncated = names.length > MAX_ENTRIES;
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
    async probe(dir, name, parent, register) {
      if (t.probe) return t.probe(dir, name, register);
      await directoryTurn();
      const at = parent ? t.entry(dir) : null;
      return { dir: f.truename(dir), entry: entry(dir, name), identity: parent ? at?.revision ?? t.list?.(dir, undefined, undefined, 0).identity : undefined };
    },
    version: t.version ? (dir, register) => t.version!(dir, register) : dir => {
      const names = t.names!(dir, MAX_ENTRIES + 1);
      return names.length > MAX_ENTRIES ? undefined : version(names);
    },
    mtime: t.mtime ? (dir, register) => t.mtime!(dir, register) : dir => { const e = t.entry(dir); return e ? e.mtime : null; },
    resolve(p) { const e = t.entry(f.resolve(p)); return { dir: !!e && isDirEntry(e), name: p }; },
    visit: (name, display = true, background) => Ed.openLocalFile(name, display, undefined, background),
    async visitListed(path, listed, register, check, lifecycle) {
      if (!listed.referent) return staleEntry();
      const snap = await t.readListed?.(path, listed, register);
      check();
      if (!snap || !('rope' in snap)) return staleEntry();
      const existing = Ed.findLocalFile(path, true), disk = existing?.disk?.revision;
      if (lifecycle) {
        const expected = snap.diskRevision;
        if (!expected || !t.checkedListedReads) return staleEntry();
        const now = f.diskStateAsync ? await f.diskStateAsync(path, expected, register) : f.diskState?.(path) ?? f.readWithRevision?.(path).diskRevision;
        check();
        const same = (r?: EdDiskRevision) => r?.kind === 'file' && r.identity === expected.identity &&
          r.parent === expected.parent && r.location === expected.location && r.stamp === expected.stamp &&
          r.content === expected.content && r.permissions === expected.permissions && r.links === expected.links;
        if (!same(now) || existing && !same(disk)) return staleEntry();
      }
      if (existing && (snap.diskRevision || disk) && (disk?.kind !== 'file' || disk.identity !== snap.diskRevision?.identity)) return staleEntry();
      return Ed.openLocalFile(path, true, () => snap, false, undefined, true);
    },
    async preflight(op, from, dst, listed) {
      const src = f.resolve(from), e = need(src), to = dst === null ? null : landing(src, f.resolve(dst), true);
      if (to !== null) checkTarget(src, e, to);
      io(() => t.preflight(op, src, to, listed));
    },
    async removeAt(dir, identity, name, recursive, listed) { return io(() => t.removeAt(dir, identity, name, recursive, listed)); },
    async rename(from, dst, listed) {
      const src = f.resolve(from), e = need(src);
      const to = landing(src, f.resolve(dst), !!listed), at = real(src), landed = real(to);
      checkTarget(src, e, to);
      /* Retain the visited spelling when it moves, otherwise follow its referent. A relative link that moves leads to
         another file: its buffer stays with the one it had. */
      const open: [b: EdBuffer, file: string, now: string][] = [];
      for (const b of E.buffers) {
        const file = b.file;
        if (!file || b.shared || H.remoteFiles?.isPath(file)) continue;
        const n = trueName(file), leaf = real(file), moved = beneath(n, at), now = moved ? landed + n.slice(at.length) : n;
        if (beneath(file, src)) open.push([b, to + file.slice(src.length), now]);
        else if (beneath(leaf, at)) open.push([b, to + leaf.slice(at.length), now]);
        else if (moved) open.push([b, to + n.slice(at.length), now]);
      }
      try { t.rename(src, to, listed); }
      catch (e) {
        const why = (e as Error).message; // the system's words, Unix or Windows
        signal('file-error', /cross-device link|different disk drive/i.test(why) ? 'Cannot rename to another file system; copy it, then delete it' : why);
      }
      for (const [b, spelled, now] of open) {
        const old = b.file!, file = trueName(spelled) === now ? spelled : now;
        Ed.retargetLocalFile(b, file);
        if ((b.name === old || b.name === Ed.fileLabel(old)) && !Ed.getBuffer(Ed.fileLabel(file))) b.name = Ed.fileLabel(file);
        try { H.localFileRenamed?.(b, f.truename(file), b.disk?.stamp ?? null); }
        catch (e) { Ed.message(`File moved, but edit recovery could not be updated: ${Ed.errorText(e)}`); }
      }
    },
    async copy(from, dst, listed) {
      const src = f.resolve(from), e = need(src), to = landing(src, f.resolve(dst), !!listed);
      checkTarget(src, e, to);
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
  list: (dir, _background, register, listed, query) => browser.list(dir, listed, true, query, register),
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
  preflight: (op, src, dst) => browser.preflight(op, src, dst),
  removeAt: (dir, identity, name, recursive, listed) => browser.removeAt(dir, identity, name, recursive, listed),
  async rename(src, dst, listed) {
    const to = listed ? dst : await browserLanding(src, dst);
    await browser.rename(src, to, listed);
    for (const b of E.buffers) if (!b.shared && b.file && beneath(b.file, src)) {
      const old = b.file;
      b.file = to + old.slice(src.length);
      if ((b.name === old || b.name === Ed.fileLabel(old)) && !Ed.getBuffer(Ed.fileLabel(b.file))) b.name = Ed.fileLabel(b.file);
      H.wrote?.(b, b.file);
    }
  },
  async copy(src, dst, listed) { await browser.copy(src, listed ? dst : await browserLanding(src, dst), listed); },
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
function byName(a: EdFileTreeIndexEntry, b: EdFileTreeIndexEntry) {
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

/* Readers of one authorized route share its ordered directory inventory, not
   a position or cancellation handle. Only requested metadata crosses into Scheme. */
let servedEpoch = 0, observing = false;
interface DirectoryFlight { result: Promise<EdFileTreeListing>; waiters: number; cancel: Set<() => void> }
const countOf = (s: EdFileTreeListing) => s.page?.count ?? s.index?.length ?? s.entries.length;
class DirectoryRoute implements SchemeForeign {
  snapshot?: EdFileTreeListing;
  seed?: EdFileTreeListing;
  private flight?: DirectoryFlight;
  readonly rpcFrame = E.frame;
  listed?: EdListedFile;
  checkOrigin?: () => void;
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
  load(picker: boolean, limit: number, register: EdRegisterCancel): Promise<EdFileTreeListing> {
    if (this.snapshot) return Promise.resolve(this.snapshot);
    let flight = this.flight;
    if (!flight) {
      const reply = Promise.withResolvers<EdFileTreeListing>();
      const f = this.flight = flight = { result: reply.promise, waiters: 0, cancel: new Set() };
      const current = () => this.flight === f && this.valid();
      const seed = this.seed; this.seed = undefined;
      const prepare = async () => {
        const s = seed ?? await this.fs.list(this.path, this.background, cancel => {
          if (current()) f.cancel.add(cancel); else cancel();
        }, this.listed, { order: picker ? 'picker' : 'dired', limit }, this.rpcFrame);
        if (!current()) return staleEntry();
        if (!s.page) {
          const compare = picker ? (a: EdFileTreeIndexEntry, b: EdFileTreeIndexEntry) =>
            +a.name.startsWith('.') - +b.name.startsWith('.') || byName(a, b) : byName;
          const sort = async <T extends EdFileTreeIndexEntry>(rows: T[]) => {
            const steps = EdFuzzy.sortedSteps(rows, compare);
            for (;;) {
              const step = steps.next(); if (step.done) return step.value;
              await directoryTurn(); if (!current()) return staleEntry();
            }
          };
          if (s.index) s.index = await sort(s.index); else s.entries = await sort(s.entries);
        }
        if (!current()) return staleEntry();
        return this.snapshot = s;
      };
      void prepare().then(reply.resolve, reply.reject).finally(() => { if (this.flight === f) this.flight = undefined; });
    }
    const f = flight;
    f.waiters++;
    register(() => {
      if (--f.waiters || this.flight !== f || this.snapshot) return;
      this.flight = undefined;
      for (const cancel of f.cancel) cancel();
    });
    return f.result;
  }
  valid() {
    this.checkOrigin?.();
    return (!this.remoteValid || this.remoteValid()) && (this.fs === SERVED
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
Ed.worktreeDirectory = (path, listed, check) => {
  const fs = local();
  if (!fs || !listed.referent) return signal('user-error', 'Cannot verify this working directory');
  check();
  const r = directoryRoute(Ed.viewStreams.owner(E.frame || false), fs, path);
  r.listed = listed; r.checkOrigin = check; return [r, path, false];
};
const staleEntry = () => signal('stale-view', 'Listed directory changed; refresh Dired and try again');
const receipts = new WeakMap<SchemeValue[], { entry: EdRemoteEntry; revision: string; fs: EdFileTree; dir: string }>();
const rowRevision = (e: EdRemoteEntry, identity?: string | null) =>
  `${e.name}\0${e.revision ?? identity ?? ''}\0${e.referent ?? ''}\0${e.kind}:${e.size}:${e.mtime}:${e.mode}`;
class DirectorySource implements EdViewSource {
  private closed = false;
  private count = 0;
  private readonly operations = new Set<() => void>();
  async track<T>(fn: (register: EdRegisterCancel) => Promise<T>) {
    if (!this.valid()) return staleEntry();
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
  close() { this.closed = true; for (const cancel of this.operations) cancel(); this.operations.clear(); }
  valid() { return !this.closed && this.route.valid(); }
  private async prepare(limit: number) {
    const r = this.route, s = await this.track(register => r.load(this.picker, limit, register));
    if (!this.valid()) return staleEntry();
    const es = s.index ?? s.entries, n = this.count = countOf(s);
    if (this.picker) {
      if (!this.query && (s.page || r.prefix !== undefined)) this.prefix = s.page?.prefix ?? r.prefix!;
      else {
        const first = this.query.trim()[0]?.toLowerCase();
        const filter = n > 256 && first && /^[a-z0-9]$/.test(first) ? first : '';
        const keys: string[] = [], labels: string[] = [], indices: number[] = [];
        let deadline = performance.now() + 4, matches = 0;
        const addPrefix = (key: string) => {
          if (!matches++) this.prefix = key;
          else if (this.prefix && !key.startsWith(this.prefix)) {
            let j = 0; while (this.prefix.charCodeAt(j) === key.charCodeAt(j)) j++;
            if (j && /[\uD800-\uDBFF]/.test(key[j - 1])) j--;
            this.prefix = this.prefix.slice(0, j);
          }
        };
        for (let start = 0; start < n; start += 64) {
          const page = s.page ? await this.track(register => s.page!.names(start, Math.min(64, n - start), register)) : undefined;
          if (!this.valid()) return staleEntry();
          for (let i = start; i < Math.min(start + 64, n); i++) {
            const name = page ? page[i - start].name : es[i].name, dir = page ? page[i - start].dir : isDirEntry(es[i]);
            if (!this.query) { addPrefix(dir ? name + '/' : name); if (!this.prefix) break; continue; }
            const label = shown(name);
            if (filter && !label.toLowerCase().includes(filter)) continue;
            keys.push(dir ? name + '/' : name); labels.push(dir ? label + '/' : label); indices.push(i);
          }
          if (!this.query && !this.prefix) break;
          if (performance.now() >= deadline) { await directoryTurn(); deadline = performance.now() + 4; }
        }
        if (this.query) {
          const result = await EdFuzzy.rankIncremental({ labels, keys }, { query: this.query, exact: this.query, sourceOrder: true }, () => this.valid());
          if (!result) return staleEntry();
          this.ranks = result.indices;
          for (let i = 0; i < this.ranks.length; i++) {
            const k = this.ranks[i]; addPrefix(keys[k]); this.ranks[i] = indices[k];
            if (!(i & 63) && performance.now() >= deadline) {
              await directoryTurn(); if (!this.valid()) return staleEntry(); deadline = performance.now() + 4;
            }
          }
        } else r.prefix = this.prefix;
      }
    }
    if (this.anchor) {
      const name = this.anchor, pos = s.page ? await s.page.offset(name) : directoryOffset(es, name, undefined, this.picker);
      const i = this.ranks ? this.ranks.indexOf(pos) : pos;
      if (i >= 0) this.cursor = this.exact ? i : Math.max(0, i - limit + 1);
    }
    this.ready = true;
  }
  async read(limit: number, ms: number) {
    if (!this.ready) await this.prepare(limit);
    const s = this.route.snapshot!, es = s.index ?? s.entries, n = this.ranks?.length ?? this.count;
    if (this.cursor >= n) return { rows: [], done: true };
    const offsets: number[] = [], rows: EdViewRow[] = [];
    const filtering = !this.picker && this.query, start = this.cursor;
    const names = s.page && filtering ? await this.track(register => s.page!.names(start, Math.min(limit, n - start), register)) : undefined;
    const deadline = performance.now() + ms;
    while (this.cursor < n && offsets.length < limit) {
      const i = this.cursor++, at = this.ranks ? this.ranks[i] : i;
      const name = filtering ? (names ? names[i - start].name : es[at].name) : '';
      if (!filtering || name.toLowerCase().includes(this.query) || this.query.includes('\\') && shown(name).toLowerCase().includes(this.query)) offsets.push(at);
      if (names && this.cursor - start === names.length || performance.now() >= deadline) break;
    }
    const entries = await this.track(register => directoryRows(s, offsets, register));
    if (!this.valid()) return staleEntry();
    for (const fresh of entries) {
      const name = fresh.name, saved = this.route.issued.get(name), e = saved?.entry ?? fresh;
      const rev = saved?.revision ?? rowRevision(e, s.identity), data = [name, intern(e.kind), isDirEntry(e), e.size, e.mode, e.mtime, e.target ?? false];
      if (!saved) this.route.issued.set(name, { revision: rev, entry: e });
      if (!this.picker) receipts.set(data, { entry: e, revision: rev, fs: this.route.fs, dir: s.dir });
      rows.push([name, rev, data]);
    }
    return { rows, done: this.cursor >= n };
  }
}
async function directoryRows(s: EdFileTreeListing, offsets: number[], register: EdRegisterCancel): Promise<EdRemoteEntry[]> {
  if (!offsets.length) return [];
  if (s.page) {
    const out: EdRemoteEntry[] = [];
    for (let lo = 0, hi; lo < offsets.length; lo = hi) {
      hi = lo + 1; while (hi < offsets.length && offsets[hi] === offsets[hi - 1] + 1) hi++;
      const batch = await s.page.read(offsets[lo], hi - lo, register);
      if (batch.length !== hi - lo) return staleEntry();
      if (hi === offsets.length && !lo) return batch;
      out.push(...batch);
    }
    return out;
  }
  if (!s.materialize) return offsets.map(i => s.entries[i]);
  const index = s.index!, entries = await s.materialize(offsets.map(i => index[i].name), register);
  if (entries.length !== offsets.length || entries.some((e, i) => {
    const key = index[offsets[i]]; return e.name !== key.name || e.kind !== key.kind || isDirEntry(e) !== isDirEntry(key);
  })) return staleEntry();
  return entries;
}

// Both orders compare directory status and then (folded, raw) name. The picker
// also groups hidden names last, before comparing the other fields.
function directoryOffset(entries: EdFileTreeIndexEntry[], name: string, directory?: boolean, picker = false) {
  const folded = name.toLowerCase(), hidden = name.startsWith('.');
  for (let dir = directory ?? true; ; dir = false) {
    let lo = 0, hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1, e = entries[mid], d = isDirEntry(e), key = e.name.toLowerCase();
      const before = picker && e.name.startsWith('.') !== hidden ? hidden : d !== dir ? d : key < folded || key === folded && e.name < name;
      if (before) lo = mid + 1; else hi = mid;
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
  if (route.frame !== (E.frame ?? E.implicit) || !route.valid()) return staleEntry();
  const picker = kind === intern('picker');
  if (route.order !== undefined && route.order !== picker) return signal('user-error', 'Directory route already has another ordering');
  route.order = picker;
  return new DirectorySource(route, picker, picker ? query : query.toLowerCase(), typeof anchor === 'string' ? anchor : undefined, exact === true);
};
function directorySource(stream: SchemeValue) {
  const source = Ed.viewStreams.check(stream);
  return source instanceof DirectorySource && source.route.snapshot ? source : signal('user-error', 'Expected a read directory stream');
}
const pickerPrefix = (stream: SchemeValue) => directorySource(stream).prefix;
function directoryInfo(stream: SchemeValue): SchemeValue[] {
  const { route } = directorySource(stream), l = route.snapshot!;
  const info = [l.dir, l.home, countOf(l), l.canDelete !== false && !!l.identity, !!l.truncated, l.skippedNames ?? 0, handle(route.fs)];
  snapshots.set(info, { fs: route.fs, dir: l.dir, scope: route.scope, version: l.version, truncated: !!l.truncated });
  return info;
}
class Selection implements SchemeForeign {
  readonly route: DirectoryRoute; readonly path: string; readonly directory: boolean; readonly listed: EdListedFile;
  readonly buffer: EdBuffer; readonly window = E.sel; readonly binding = E.sel?.displayBinding;
  constructor(route: DirectoryRoute, path: string, directory: boolean, listed: EdListedFile, source: EdBuffer) {
    this.buffer = source;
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
    const snap = await fs.list(path, true, register, listed, { order: 'dired', limit: 1 }, r.rpcFrame);
    check();
    if (listed.handle ? !snap.parentHandle || !await listed.handle.isSameEntry(snap.parentHandle)
        : !listed.referent || snap.identity !== listed.referent) return staleEntry();
    check();
    const child = directoryRoute(r.owner, fs, path);
    child.seed = snap; child.listed = listed; child.order = false;
    return [child, path, false];
  }
}
// Only a row validated by its listing (or accepted by the file picker) can
// authorize an unopened file. A path, backend label or Scheme opener cannot.
Ed.lifecycleOps.visit = (origin, selection, ctx) => {
  if (!(selection instanceof Selection) || selection.directory)
    return signal('wrong-type-argument', 'Expected a resolved file selection');
  const { route, path, listed } = selection, { fs } = route;
  const opened = Ed.bufferAtFile(path, fs === SERVED);
  const token = opened && Ed.excerptSourceToken(opened), dirty = opened?.dirtyGeneration, disk = opened?.disk;
  const check = () => {
    ctx.check();
    if (fs !== SERVED && Ed.bufferAtFile(path, false) !== opened) staleEntry();
    if (origin !== E.current || origin !== selection.buffer || E.sel !== selection.window || E.sel?.displayBinding !== selection.binding ||
        route.frame !== (E.frame ?? E.implicit) || route.owner !== route.frame && route.owner !== origin || !route.valid() ||
        fs === BROWSER && browser !== Ed.host.asyncFiles || opened && (!Ed.bufferLive(opened) || opened.file !== path ||
          Ed.excerptSourceToken(opened) !== token || opened.dirtyGeneration !== dirty || opened.disk !== disk)) staleEntry();
  };
  check();
  if (!fs.visitListed || !listed.referent && !listed.handle) return staleEntry();
  if (fs === BROWSER && browser) {
    const files = browser;
    return (async (): Promise<EdLifecycleAction> => {
      if (!files.inspectLifecycle || listed.handle && !listed.snapshot) return staleEntry();
      const permit = await files.inspectLifecycle(path, false, ctx);
      check();
      const snap = await files.read(path, undefined, { ...listed, revision: listed.entryRevision || undefined });
      check();
      if (!snap || snap.revision !== permit.revision || opened && opened.browserRevision !== snap.revision) return staleEntry();
      const file = opened ? null : { ...(snap.bytes.length < 256 * 1024 ? EdFileCodec.decode(snap.bytes) :
        await Ed.decodeDiskBytes(snap.bytes, undefined, ctx.onCancel)), revision: snap.revision };
      check();
      return { async commit() {
        await permit.verify(); check();
        if (opened && opened.browserRevision !== snap.revision) return staleEntry();
        return Ed.openLocalFile(path, true, () => file, false, undefined, true);
      } };
    })();
  }
  return { commit: () => { check(); return fs.visitListed!(path, listed, ctx.onCancel, check, true); } };
};

// The compare reader may retain a listed-file instead of reinterpreting its
// printed path. Its caller also confines the file to the opened worktree.
Ed.compareListedFile = value => {
  if (!(value instanceof Selection) || value.directory || value.route.frame !== Ed.frameContext() ||
      value.route.fs !== local() || !value.route.valid() || !value.listed.referent) return staleEntry();
  return { path: value.path, listed: value.listed };
};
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
async function directoryCheckRow(stream: SchemeValue, id: SchemeValue, revision: SchemeValue, original?: EdRemoteEntry, source = cur()): Promise<Selection> {
  const s = directorySource(stream), r = s.route, l = r.snapshot!, saved = r.issued.get(str(id));
  if (!saved || saved.revision !== revision) return staleEntry();
  const e = original ?? saved.entry, weak = !e.revision && !e.handle;
  const parent = !!l.identity && !(r.fs === BROWSER && l.dir === '/device');
  const current = r.fs.probe ? await s.track(register => r.fs.probe!(l.dir, e.name, parent, register)) : await s.track(register => r.fs.list(l.dir, true, register)).then(fresh =>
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
    handle: e.handle, parentHandle: l.parentHandle, snapshot: e.snapshot, size: e.size, mtime: e.mtime }, source);
}
/* Directory polling needs only the backend's snapshot, never Scheme's displayed,
   sorted or filtered rows. Keep it tied to the listing that produced it. */
interface Snapshot { fs: EdFileTree; dir: string; scope?: string; version?: string; truncated: boolean }
const snapshots = new WeakMap<SchemeValue[], Snapshot>();
const readDirectory = async (fs: EdFileTree, path: string | null) => {
  const l = await fs.list(fs === BROWSER && path !== null ? Ed.browserFilePath(path) ?? browser!.resolve(path) : path);
  const entries: SchemeValue[][] = [];
  for (let start = 0; start < countOf(l); start += 64) {
    const rows = l.index || l.page ? await directoryRows(l, Array.from({ length: Math.min(64, countOf(l) - start) }, (_, i) => start + i), () => {}) : l.entries.slice(start, start + 64);
    for (const e of rows) entries.push([e.name, intern(e.kind), isDirEntry(e), e.size, e.mode, e.mtime, e.target ?? false]);
  }
  const listing = [l.dir, l.home, entries, l.canDelete === false ? false : l.identity ?? false, !!l.truncated, l.skippedNames ?? 0, l.version ?? false];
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
  old?.cancelFollow?.();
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
const priorKilled = H.bufferKilled;
H.bufferKilled = b => { b.directory?.cancelFollow?.(); priorKilled?.(b); };
/* A quiet directory costs one lstat per look. Near the last write, read the
   names too: another write can land in the kernel tick of the previous read. */
const QUIET_MS = 2000;
function follow(b: EdBuffer) {
  const d = b.directory!;
  if (d.cancelFollow) return false;
  let cancel: (() => void) | undefined;
  const finish = () => { if (d.cancelFollow === stop) delete d.cancelFollow; return false; };
  const stop = d.cancelFollow = () => { finish(); cancel?.(); };
  const live = () => d.cancelFollow === stop && b.directory === d && b.autoRevert === follow;
  const register: EdRegisterCancel = fn => { if (live()) cancel = fn; else fn(); };
  const failed = () => { if (live()) d.quiet = false; return finish(); };
  try {
    const compare = (m: number | null): boolean | Promise<boolean> => {
      if (!live() || m === null || m === d.mtime && d.quiet) return false;
      const current = d.fs.version!(d.dir, register);
      const changed = (version: string | undefined) => {
        if (!live()) return false;
        d.mtime = m; d.quiet = Date.now() - m > QUIET_MS;
        return d.version !== version;
      };
      return typeof current === 'object' ? current.then(changed) : changed(current);
    };
    const m = d.fs.mtime!(d.dir, register);
    const check = m !== null && typeof m === 'object' ? m.then(compare) : compare(m);
    const publish = (changed: boolean) => {
      cancel = undefined;
      if (!changed || !live()) return finish();
      Ed.deferCommand(async () => {
        try {
          if (!live()) return;
          await Ed.callWithEditorIO(d.refresh, [b]);
          Ed.scheduleRender();
        } catch { failed(); } finally { finish(); }
      });
      return true;
    };
    // Queue only an actual refresh. A stalled worker must never occupy the command loop.
    if (typeof check === 'object') { void check.then(publish, failed); return false; }
    return publish(check);
  } catch { return failed(); }
}
/* The directory of buffer B: of its listing or its file; null when it has none. A served buffer's file is its
   path once edwind has told it; before that, and after a rename, it is the id, for a note its path under the
   notes directory. */
function directoryOf(b: EdBuffer): string | null {
  if (b.directory) return b.directory.dir;
  const f = b.file;
  if (!f) return null;
  if (f.startsWith('/') || f.startsWith('~/')) return parentOf(f);
  const notes = b.shared ? String(L.get('notes-directory') || '') : '';
  return notes ? parentOf(join(notes, f)) : null;
}

/* ---------- reading a path ---------- */
/* What the input names, as Emacs reads it: after // the path starts again at /, after /~ at ~. */
function effective(input: string) {
  if (H.remoteFiles?.isPath(input)) return input;
  const ssh = input.indexOf('//ssh:'); if (ssh >= 0 && H.remoteFiles) return input.slice(ssh + 1);
  let s = input;
  const i = s.lastIndexOf('//'); if (i >= 0) s = s.slice(i + 1);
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
  const names = L.fnOrNull(intern('picker--path-names')),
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
    const stream = views.open(owner, [intern('directory'), route, intern('picker'), query]);
    views.tie(stream, source);
    return { stream, query, keys: [], by: new Map(), more: true, small: false };
  }
  let table: PathTable | null = null, accepted: Selection | undefined;
  const release = () => { if (table) views.release(table.stream); table = null; };
  const close = () => { closed = true; release(); };
  async function page(t: PathTable) {
    const [rows, more] = await views.next(t.stream, 64, 4);
    if (t !== table) return;
    const keys = rows.map(([id, , data]) => (data as SchemeValue[])[2] ? str(id) + '/' : str(id));
    if (names) {
      // Keep the received rows private; Scheme may retain and mutate any vector
      // we give it. In particular a displayed escape is never another raw key.
      const presentation = rows.map(([id, revision, data]) => [id, revision, (data as SchemeValue[]).slice()]);
      const offered = L.apply(names, [presentation]);
      if (!Array.isArray(offered) || offered.length !== keys.length || keys.some((key, i) => offered[i] !== key))
        return signal('user-error', 'Path picker names do not match the listed entries');
    }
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
    const start = join(abbr(root, home), '');
    const full = (text: string) => {
      // What is left of the directory the prompt offers is a path, not typed: a folder in it named ~ is no way home.
      const same = H.remoteFiles?.isPath(text) ? '' : samePrefix(text, start);
      const kept = same === text && start[same.length] === '/' ? text : same.slice(0, same.lastIndexOf('/') + 1);
      const s = effective(text.slice(kept.length));
      return s.startsWith('/') ? s : s === '~' || s.startsWith('~/') ? expand(s, home)
        : !kept ? join(root, s) : s ? join(expand(kept, home), s) : expand(kept, home);
    };
    const boundary = (s: string) => s.lastIndexOf('/') + 1;
    const field = (s: string) => s.slice(boundary(s));
    let checked: { row: EdViewRow; selection: Selection } | undefined, checking: Promise<void> | undefined;
    const wait = (t: PathTable, task: Promise<void>, missing = false) => {
      const m = frame.mini!;
      const work = task.catch(error => {
        if (m.pending !== work || t !== table || m.done || frame.mini !== m) return;
        if (missing && !route.snapshot && !(error instanceof L.SchemeError && error.kind.startsWith('stale-'))) {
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
      }), !route.listed);
    }
    const backendFor = (d: string) => pathBackend(d, originDir === undefined || beneath(d, originDir) ? origin : undefined, source) || fs;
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
        const backend = backendFor(d);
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
        return !e || e[2] ? '' : note ? str(L.apply(note, [e.slice()])) : human(num(e[3])).padStart(7) + '  ' + stamp(num(e[5]));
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
        if (action === 'complete' || action === 'insert' && selected === undefined) {
          const prefix = t.small ? choices.reduce(samePrefix) : pickerPrefix(t.stream);
          const sole = !t.more && choices.length === 1;
          next = tab ? L.apply(tab, [part, prefix, sole, selected ?? false]) :
            sole || prefix.startsWith(part) && prefix.length > part.length ? prefix : selected;
          if (next !== selected && next !== prefix) {
            checked = undefined;
            if (next !== false) frame.miniFlash = ' [Not an offered path completion]';
            return true;
          }
        }
        let insertion: string | undefined;
        if (action !== 'accept') {
          if (typeof next !== 'string') return true;
          insertion = text.slice(0, boundary(text)) + next;
          // A listed name can itself spell a shortcut (e.g. "~/") or the
          // entrance to another backend. Only typed input may switch that way.
          const path = dir + next;
          if (full(insertion) !== path || route.fs !== H.remoteFiles && H.remoteFiles?.isPath(path)
              || next.endsWith('/') && backendFor(path) !== route.fs) {
            checked = undefined; frame.miniFlash = ' [Completion would change the directory route]'; return true;
          }
        }
        const row = typeof next === 'string' ? t.by.get(next) : undefined;
        if (row && checked?.row !== row) {
          // Check before accepting, recording history, or walking a selected directory.
          checking = wait(t, Promise.resolve().then(async () => {
            const selection = await directoryCheckRow(t.stream, row[0], row[1], undefined, source);
            if (t === table && frame.minibuf.text === text) checked = { row, selection };
          }));
          return;
        }
        if (action === 'accept') {
          if (row && checked) accepted = checked.selection;
          checked = undefined; return;
        }
        if (row && checked?.row === row && checked.selection.directory) enteredDirectory = checked.selection;
        checked = undefined;
        frame.minibuf.text = insertion!;
        frame.minibuf.pt = frame.minibuf.rope.length; m.cache = null;
        if (action === 'complete' && choices.length === 1) frame.miniFlash = ' [Sole completion]';
        return true;
      },
    };
    if (fs === BROWSER) prompt = `[${root.startsWith('/device') ? 'Device' : 'Browser files'}] ${prompt}`;
    else if (fs === SERVED && BROWSER) prompt = `[Server] ${prompt}`;
    if (skip) prompt = `[${skipped(skip)}] ${prompt}`;
    const text = await Ed.readMini(prompt, start, () => table?.keys ?? [], opts);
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
    Ed.viewStreams.tie(s, buf); source.buffer = buf;
    source.route.checkOrigin = undefined; // The listing now owns the checked directory.
    return false;
  });
block('directory-keep-entry?', 'STREAM ENTRY', 'Whether a marked entry is still in the refreshed snapshot with its original revision.', async ([s, row]) => {
  const source = directorySource(s), { route } = source, l = route.snapshot!, old = Array.isArray(row) && receipts.get(row);
  if (!old || old.fs !== route.fs || old.dir !== l.dir) return false;
  const issued = route.issued.get(old.entry.name);
  const i = issued ? -1 : l.page ? await l.page.offset(old.entry.name, isDirEntry(old.entry)) : directoryOffset(l.index ?? l.entries, old.entry.name, isDirEntry(old.entry));
  const e = issued?.entry ?? (i < 0 ? undefined : (await source.track(register => directoryRows(l, [i], register)))[0]);
  Ed.viewStreams.check(s);
  if (!e || (issued?.revision ?? rowRevision(e, l.identity)) !== old.revision) return false;
  if (old.entry.handle) {
    const same = e.handle && await old.entry.handle.isSameEntry(e.handle);
    Ed.viewStreams.check(s);
    if (!same) return false;
  }
  if (!issued) route.issued.set(e.name, old);
  return true;
});
async function selectedRow(stream: SchemeValue, row: SchemeValue) {
  const { route } = directorySource(stream), l = route.snapshot!, saved = Array.isArray(row) && receipts.get(row);
  if (!saved || saved.fs !== route.fs || saved.dir !== l.dir || saved.entry.name !== (row as SchemeValue[])[0]) return staleEntry();
  return directoryCheckRow(stream, saved.entry.name, saved.revision, saved.entry);
}
// Quitting a Scheme wait does not roll back an operation sent to the host.
// Seal the batch on unwind and await that one acknowledgement.
class DiredBatch implements SchemeForeign {
  readonly stream: SchemeValue; readonly op: EdDiredOperation;
  completed = 0;
  private sealed = false;
  private pending?: Promise<boolean>;
  constructor(stream: SchemeValue, op: EdDiredOperation) { this.stream = stream; this.op = op; }
  __print() { return '#<dired-batch>'; }
  private uncertain = false;
  destination(to: string) {
    const source = directorySource(this.stream), { fs, snapshot } = source.route;
    if (!source.buffer || pathBackend(to, fs, source.buffer) !== fs) return signal('user-error', 'Destination belongs to a different file store');
    if (fs === BROWSER) browser!.checkTransferStore(snapshot!.dir, browser!.resolve(to));
    return source.route;
  }
  async apply(row: SchemeValue, arg: SchemeValue) {
    if (this.sealed || this.pending) return signal('user-error', 'Batch is no longer ready');
    const { op, stream } = this;
    if (op === 'delete' ? typeof arg !== 'boolean' : typeof arg !== 'string')
      return signal('wrong-type-argument', 'Invalid batch operand');
    const run = async () => {
      const { path, listed, route } = await selectedRow(stream, row);
      if (this.sealed) return false; // quit during the final, read-only recheck
      if (op !== 'delete') this.destination(str(arg));
      return directorySource(stream).track(async register => {
        const fs = route.fs, l = route.snapshot!;
        if (op === 'delete') {
          if (!l.identity) return signal('user-error', 'This listing cannot safely delete files');
          const r = await fs.removeAt(l.dir, listed.parentIdentity, baseOf(path), arg === true, listed, register);
          if (!r.deleted) return false;
          l.identity = r.identity;
        } else await fs[op](path, str(arg), listed, register);
        this.completed++;
        return true;
      }).catch(error => {
        this.uncertain = error instanceof L.SchemeError && (error.kind === 'file-outcome-unknown' ||
          route.fs === H.remoteFiles && (error.kind === 'job-cancelled' || L.isQuit(error)));
        throw error;
      });
    };
    try { return await (this.pending = run()); } finally { this.pending = undefined; }
  }
  async finish() {
    this.sealed = true;
    // apply propagates any refusal. A quit may have unwound its Scheme waiter.
    if (this.pending) await this.pending.catch(() => {});
    return [this.completed, this.uncertain];
  }
}
const batch = (b: SchemeValue) => b instanceof DiredBatch ? b : signal('wrong-type-argument', 'Expected a Dired batch');
D('directory-batch-start', 'STREAM OP', 'Open an acknowledgement ledger for a checked Dired operation.',
  ([stream, op]: SchemeValue[]) => {
    if (directorySource(stream).buffer !== cur()) return signal('stale-view', 'Not the current Dired listing');
    const operation = op === intern('copy') ? 'copy' : op === intern('rename') ? 'rename' : op === intern('delete') ? 'delete' : null;
    return operation ? new DiredBatch(stream, operation) : signal('wrong-type-argument', 'Invalid batch operation');
  });
block('directory-batch-into?', 'BATCH PATH', 'Check the destination store before asking whether PATH receives entries under their names.',
  async ([b, path]) => {
    const p = str(path), { fs, snapshot } = batch(b).destination(p);
    return (await fs.resolve(p, snapshot!.dir)).dir;
  });
block('directory-batch-apply!', 'BATCH ENTRY ARG', 'Apply one checked operand. ARG is an exact destination or a recursive deletion flag.',
  async ([b, row, arg]) => batch(b).apply(row, arg));
block('directory-batch-finish!', 'BATCH', 'Stop this batch, wait for an outstanding commit and return #(confirmed-count next-outcome-unknown?).',
  async ([b]) => batch(b).finish());
block('directory-entry-preflight', 'BATCH ENTRY DEST', 'Check this listed operand and its exact destination without changing either. Return the target key for duplicate detection.',
  async ([b, row, dst]) => {
    const ledger = batch(b), { stream, op } = ledger;
    if (op === 'delete' ? dst !== false : typeof dst !== 'string') return signal('wrong-type-argument', 'Invalid batch destination');
    const { route, path, listed } = await selectedRow(stream, row), to = nullablePath(dst);
    if (to !== null) ledger.destination(to);
    await directorySource(stream).track(register => route.fs.preflight(op, path, to, listed, register));
    Ed.viewStreams.check(stream);
    return to ?? path;
  });
block('directory-entry-action!', 'STREAM ENTRY OP', 'Check a listed entry before visiting it, returning its raw path, or issuing a resolved selection for buffer-lifecycle-prepare.',
  async args => {
    const [stream, row, op] = args;
    if (args.length !== 3 || op !== intern('visit') && op !== intern('path') && op !== intern('selection'))
      return signal('wrong-type-argument', 'Invalid directory entry operation');
    const selection = await selectedRow(stream, row);
    if (op === intern('selection')) return selection;
    if (op === intern('path')) return selection.path;
    return directorySource(stream).track(async register => {
      const target = await selection.target(register, () => { Ed.viewStreams.check(stream); });
      return typeof target === 'function' ? await target() || false : target;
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
