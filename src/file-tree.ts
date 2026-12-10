/* File-tree backends and path completion. The desktop, edwind, SSH and the browser
   each own their paths. A listing keeps its backend, even when two stores have
   a directory with the very same name. The listing's presentation is Scheme. */
interface EdFileTreeListing {
  dir: string; home: string; entries: EdRemoteEntry[]; identity?: string | null;
  truncated?: boolean; version?: string; skippedNames?: number;
}
interface EdFileTreePlace { dir: boolean; name: string }
interface EdFileTree {
  list(dir: string | null, background?: boolean, register?: EdRegisterCancel): Promise<EdFileTreeListing>;
  version?(dir: string): string;
  mtime?(dir: string): number | null;
  resolve(path: string): EdFileTreePlace | Promise<EdFileTreePlace>;
  visit(name: string, display?: boolean, background?: boolean): EdBuffer | null | Promise<EdBuffer | false | null>;
  removeAt(dir: string, identity: string, name: string, recursive: boolean): Promise<EdFileDeletion>;
  rename(src: string, dst: string): Promise<unknown>;
  copy(src: string, dst: string): Promise<unknown>;
  mkdir(path: string): Promise<unknown>;
}
interface EdDirectoryContext {
  fs: EdFileTree; version?: string; mtime?: number; quiet?: boolean; refreshing?: boolean;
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
  list: dir => rpc('fs-list', dir === null ? {} : { dir }) as Promise<EdFileTreeListing>,
  resolve: p => (rpc('fs-stat', { path: p }) as Promise<{ id: string | null; entry: EdFileEntry | null }>).then(r => ({ dir: !!r.entry && isDirEntry(r.entry), name: r.id ?? p })),
  visit: (id, display, background) => Ed.sync.visit(id, display, background),
  removeAt: (dir, identity, name, recursive) => rpc('fs-delete', { dir, identity, name, recursive }) as Promise<EdFileDeletion>,
  rename: (src, dst) => rpc('rename-file', { src, dst }),
  copy: (src, dst) => rpc('fs-copy', { src, dst }),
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
  return {
    async list(dir, _background, register) {
      const d = f.truename(dir === null ? f.cwd : dir);
      const { names, identity } = io(() => t.list(d)), truncated = names.length > MAX_ENTRIES;
      const entries: EdRemoteEntry[] = [], count = Math.min(names.length, MAX_ENTRIES);
      let cancelled = false;
      register?.(() => { cancelled = true; });
      let deadline = count > 128 ? performance.now() + 4 : 0;
      for (let i = 0; i < count; i++) {
        // Avoid a clock read per lstat. Only a slow metadata scan needs another event-loop turn.
        if (i !== 0 && (i & 127) === 0 && performance.now() >= deadline) {
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, 0);
          await promise;
          if (cancelled) throw new Error('Directory scan cancelled');
          deadline = performance.now() + 4;
        }
        const name = names[i], e = t.entry(join(d, name));
        if (e) entries.push({ name, ...e });
      }
      return { dir: d, home, entries, identity, truncated, version: version(names) };
    },
    version: dir => version(t.names(dir)),
    mtime: dir => { const e = t.entry(dir); return e ? e.mtime : null; },
    resolve(p) { const e = t.entry(f.resolve(p)); return { dir: !!e && isDirEntry(e), name: p }; },
    visit: (name, display = true, background) => Ed.openLocalFile(name, display, undefined, background),
    async removeAt(dir, identity, name, recursive) { return io(() => t.removeAt(dir, identity, name, recursive)); },
    async rename(from, dst) {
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
      io(() => t.rename(src, to));
      for (const [b, file] of open) {
        const old = b.file!;
        Ed.retargetLocalFile(b, file);
        if ((b.name === old || b.name === Ed.fileLabel(old)) && !Ed.getBuffer(Ed.fileLabel(file))) b.name = Ed.fileLabel(file);
      }
    },
    async copy(from, dst) {
      const src = f.resolve(from), e = need(src), to = landing(src, f.resolve(dst));
      if (e.kind === 'dir' && (real(to) + '/').startsWith(f.truename(src) + '/')) signal('file-error', 'Cannot copy a directory into itself');
      io(() => t.copy(src, to));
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
  list: dir => browser.list(dir),
  async resolve(p) {
    const name = browser.resolve(p), e = await browser.entry(name);
    return { dir: !!e && isDirEntry(e), name };
  },
  visit: (name, display = true, background) => Ed.openLocalFile(name, display, undefined, background),
  removeAt: (dir, identity, name, recursive) => browser.removeAt(dir, identity, name, recursive),
  async rename(src, dst) {
    const to = await browserLanding(src, dst);
    await browser.rename(src, to);
    for (const b of E.buffers) if (!b.shared && b.file && beneath(b.file, src)) {
      const old = b.file;
      b.file = to + old.slice(src.length);
      if ((b.name === old || b.name === Ed.fileLabel(old)) && !Ed.getBuffer(Ed.fileLabel(b.file))) b.name = Ed.fileLabel(b.file);
      H.wrote?.(b, b.file);
    }
  },
  async copy(src, dst) { await browser.copy(src, await browserLanding(src, dst)); },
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
  return !here || (path !== null && H.servedPath && H.servedPath(path)) ? SERVED : here;
}
/* A listing owns ordinary paths, even where the same name exists on another machine. An explicitly
   spelled SSH path always picks SSH; replacing an SSH path with a local one leaves its connection. */
function pathBackend(path: string, origin?: EdFileTree) {
  if (BROWSER && /^\/(?:browser|device)(?:\/|$)/.test(path)) return BROWSER;
  if (H.remoteFiles?.isPath(path)) return H.remoteFiles;
  return origin && origin !== H.remoteFiles ? origin : fsFor(path);
}
const beneath = (path: string, dir: string) => path === dir || path.startsWith(join(dir, ''));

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

/* Directory polling needs only the backend's snapshot, never Scheme's displayed,
   sorted or filtered rows. Keep it tied to the listing that produced it. */
interface Snapshot { fs: EdFileTree; dir: string; version?: string; truncated: boolean }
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
/* Read a path in the minibuffer, starting in the directory BASE (null: the backend's own). The candidates are
   the names of the directory typed so far (directories end in /); TAB takes one, so a tree is walked a name at
   a time, and RET on a directory answers the directory. The answer is absolute; a directory may end in /. */
const pathStart = (base: string | null, fs: EdFileTree) => fs !== H.remoteFiles
  ? fs.list(fs === BROWSER && base === null ? Ed.browserFilePath('.') : base) : undefined;
async function readPath(prompt: string, base: string | null, fs: EdFileTree, origin?: EdFileTree, originDir?: string) {
  return readPathFrom(prompt, base, fs, origin, originDir, await pathStart(base, fs));
}
async function readPathFrom(prompt: string, base: string | null, fs: EdFileTree, origin: EdFileTree | undefined,
                            originDir: string | undefined, first: EdFileTreeListing | undefined): Promise<string> {
  const fromRemote = fs === H.remoteFiles;
  if (fs === BROWSER) prompt = `[${first?.dir.startsWith('/device') ? 'Device' : 'Browser files'}] ${prompt}`;
  else if (fs === SERVED && BROWSER) prompt = `[Server] ${prompt}`;
  if (first?.skippedNames) prompt = `[${skipped(first.skippedNames)}] ${prompt}`;
  const home = first?.home ?? '', root = first?.dir ?? base!;
  const windows = !fromRemote && (!!Ed.host.files?.tree?.windows || !!volumeRoot(root));
  const absolute = (s: string) => absolutePath(s) ? s : s === '~' || s.startsWith('~/') ? expand(s, home) : join(root, s);
  const dirOfInput = (input: string) => { const full = absolute(effective(input, windows)); return full.slice(0, full.lastIndexOf('/') + 1); };
  type Names = { names: string[]; by: Map<string, EdRemoteEntry> };
  const cache = new Map<string, Names | null>();
  const store = (dir: string, l: EdFileTreeListing | null) => {
    const es = l ? l.entries.sort((a, b) => (a.name.startsWith('.') ? 1 : 0) - (b.name.startsWith('.') ? 1 : 0) || byName(a, b)) : [];
    const by = new Map<string, EdRemoteEntry>();
    for (const e of es) by.set(isDirEntry(e) ? e.name + '/' : e.name, e);
    cache.set(dir, { names: [...by.keys()], by });
  };
  if (first) store(join(root, ''), first);
  let shownDir: Names | null = null;
  let pending: { dir: string; cancel?: () => void } | null = null;
  const NONE: string[] = [];
  const completer = (input: string) => {
    const dir = dirOfInput(input), m = E.mini;
    if (pending && pending.dir !== dir) { pending.cancel?.(); cache.delete(pending.dir); pending = null; }
    if (!cache.has(dir)) {
      cache.set(dir, null);
      // While the authority is being typed there may not be a path component yet.
      if (H.remoteFiles?.isPath(dir) && !/^\/ssh:[^/]+:\//.test(dir)) return NONE;
      const backend = pathBackend(dir, originDir === undefined || beneath(dir, originDir) ? origin : undefined) || fs;
      const task: { dir: string; cancel?: () => void } = pending = { dir };
      const finish = (l: EdFileTreeListing | null) => {
        if (pending !== task) return;
        pending = null; store(dir, l);
        if (E.mini === m && m) {
          if (l?.skippedNames) E.miniFlash = ` [${skipped(l.skippedNames)}]`;
          m.cache = null; Ed.scheduleRender();
        }
      };
      backend.list(stripSlash(dir), true, cancel => { task.cancel = cancel; }).then(finish, () => finish(null));
    }
    shownDir = cache.get(dir) || null;
    return shownDir ? shownDir.names : NONE;
  };
  const annotate = (c: string) => { const e = shownDir && shownDir.by.get(c); return e && !isDirEntry(e) ? human(e.size).padStart(7) + '  ' + stamp(e.mtime) : ''; };
  let text: string;
  try {
    text = await Ed.readMini(prompt, join(abbr(root, home), ''), completer, {
      kind: 'path', boundary: s => Math.max(s.lastIndexOf('/'),
        windows && !H.remoteFiles?.isPath(s) && !(H.remoteFiles && s.includes('//ssh:')) ? s.lastIndexOf('\\') : -1) + 1,
      listOrder: true, label: shown, annotate,
    });
  } finally { (pending as { cancel?: () => void } | null)?.cancel?.(); pending = null; }
  const path = absolute(effective(text, windows));
  return fs === BROWSER ? browser!.resolve(path) + (path.endsWith('/') ? '/' : '') : path;
}
function prepareFileName(prompt: string, start?: string) {
  const d = cur().directory;
  const base = start ?? directoryOf(cur()), origin = start === undefined ? d?.fs : undefined;
  const fs = origin || fsFor(base);
  return fs ? { initial: pathStart(base, fs), read: (first?: EdFileTreeListing) => readPathFrom(prompt, base, fs, origin, undefined, first) } : null;
}
H.readFileName = Object.assign((prompt: string, start?: string) => {
  const plan = prepareFileName(prompt, start);
  return plan ? plan.initial ? plan.initial.then(plan.read) : plan.read() : null;
}, { prepare: prepareFileName });
/* Outside Dired a local file falls through to the normal visit hook. From Dired a file, like a
   directory, is opened by the same backend that supplied its completion candidates. */
H.findDirectory = (name, localOnly, background) => {
  const origin = localOnly === undefined ? cur().directory?.fs : undefined;
  const fs = localOnly && !H.remoteFiles?.isPath(name) ? BROWSER || local() : pathBackend(name, origin);
  if (!fs) return null;
  const path = fs === BROWSER ? Ed.browserFilePath(name) ?? browser!.resolve(name) : name;
  const show = (name: string): EdDirectoryArgs => [handle(fs), name, false];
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
D('file-backend', 'PATH [ORIGIN]', 'Return the backend for PATH (#f for the default). Ordinary paths stay on ORIGIN; explicit SSH and browser paths choose their own backend.',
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
block('file-list-directory', 'FS PATH', 'List PATH (#f for the backend default). Return #(directory home entries identity truncated? skipped version); each entry is #(name kind directory? size mode mtime target).',
  ([fs, path]) => readDirectory(backend(fs), nullablePath(path)));
D('set-buffer-directory!', 'BUFFER FS LISTING REFRESH', 'Associate BUFFER with LISTING from FS. Where polling is supported, call (REFRESH BUFFER) when its names change.',
  ([b, fs, listing, refresh]: SchemeValue[]) => setDirectory(buffer(b), backend(fs), listing, refresh));
const directoryPath = block('read-directory-path', 'PROMPT BASE FS ORIGIN [ORIGIN-DIR]',
  'Read a path with per-directory completion. Use #f for the backend default BASE or for no ORIGIN.',
  ([prompt, base, fs, origin, dir]) => readPath(str(prompt), nullablePath(base), backend(fs), optBackend(origin),
    L.absent(dir) ? undefined : str(dir)));
directoryPath.gen = function* ([prompt, base, fs, origin, dir]) {
  if (!L.S.canSuspendHere()) return directoryPath([]) as SchemeValue;
  const start = nullablePath(base), f = backend(fs), pending = pathStart(start, f);
  const first = pending ? (yield new L.S.Block(pending, 'read-directory-path')) as EdFileTreeListing : undefined;
  return (yield new L.S.Block(readPathFrom(str(prompt), start, f, optBackend(origin),
    L.absent(dir) ? undefined : str(dir), first), 'read-directory-path')) as SchemeValue;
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
