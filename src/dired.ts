/* Dired for Edwin: a directory as a buffer, and find-file reading a path. A listing is a read-only buffer in
   Motion state, one line per name with its mode, size and time; RET visits a file or enters a directory, - or ^
   goes up, f filters the names by typing, and the marks (m, d) choose what D, R and C act on.
   The files are those of a backend: edwind's commands fs-list, fs-stat, fs-delete, fs-copy, fs-mkdir and
   rename-file in served mode (server/fs.mts, with its refusals), and the desktop program's own directories
   (host.files.tree). Attached to edwind (edwinclient), the desktop program has both: the notes directory is
   edwind's, every other one its own, and a rename or copy stays within the backend of the listing it starts
   from. SSH listings and file operations go to their own authority (native/js/remote-files.ts);
   browser listings use the origin's private store or a folder explicitly granted by the user. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { intern, signal, CMD } = L;
const cur = () => E.current;
const { lineNoB, lineStartB } = Ed;

/* One name of a directory, as fs-list gives it: dir is set on a link that leads to a directory. */
interface DiredEntry extends EdFileEntry { name: string }
/* identity binds deletion to the listing; version tracks its names for auto-revert. */
interface DiredListing { dir: string; home: string; entries: DiredEntry[]; identity?: string | null; truncated?: boolean; version?: string; skippedNames?: number }
/* Each backend resolves directory operands and visits its own files. removeAt reports deleted false for a
   directory that is not empty and was left alone; rename and copy put the source inside DST when DST is a
   directory. Only a backend whose listings follow their directories supplies version (the names) and
   mtime (milliseconds, null if gone). */
interface DiredPlace { dir: boolean; name: string }
interface DiredFs {
  list(dir: string | null, background?: boolean, register?: (cancel: () => void) => void): Promise<DiredListing>;
  version?(dir: string): string;
  mtime?(dir: string): number | null;
  resolve(path: string): DiredPlace | Promise<DiredPlace>;
  visit(name: string, display?: boolean, background?: boolean): EdBuffer | null | Promise<EdBuffer | false | null>;
  removeAt(dir: string, identity: string, name: string, recursive: boolean): Promise<EdDiredDeletion>;
  rename(src: string, dst: string): Promise<unknown>;
  copy(src: string, dst: string): Promise<unknown>;
  mkdir(path: string): Promise<unknown>;
}
/* b.dired: the directory a listing shows, its complete and filtered entries, and the marks by raw name
   ('*' marked, 'D' flagged for deletion). version, mtime and quiet describe the last look (follow). */
interface Dired {
  fs: DiredFs; dir: string; home: string; all: DiredEntry[]; entries: DiredEntry[]; filter: string;
  served: boolean;
  identity?: string | null; marks: Map<string, string>; truncated: boolean; skippedNames: number;
  version?: string; mtime?: number; quiet?: boolean;
}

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
const SERVED: DiredFs = {
  list: dir => rpc('fs-list', dir === null ? {} : { dir }) as Promise<DiredListing>,
  resolve: p => (rpc('fs-stat', { path: p }) as Promise<{ id: string | null; entry: DiredEntry | null }>).then(r => ({ dir: !!r.entry && isDirEntry(r.entry), name: r.id ?? p })),
  visit: (id, display, background) => Ed.sync.visit(id, display, background),
  removeAt: (dir, identity, name, recursive) => rpc('fs-delete', { dir, identity, name, recursive }) as Promise<EdDiredDeletion>,
  rename: (src, dst) => rpc('rename-file', { src, dst }),
  copy: (src, dst) => rpc('fs-copy', { src, dst }),
  mkdir: p => rpc('fs-mkdir', { path: p }),
};
/* The most names one listing shows, as edwind's fs-list (server/fs.mts MAX_ENTRIES). */
const MAX_ENTRIES = 10000;
/* The desktop program's own directories, through host.files F and its tree T. */
function localFs(f: EdHostFiles, t: EdHostTree): DiredFs {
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
  const version = (names: string[]) => names.slice().sort().join('\0');
  return {
    async list(dir) {
      const d = f.truename(dir === null ? f.cwd : dir);
      const { names, identity } = io(() => t.list(d)), truncated = names.length > MAX_ENTRIES;
      const entries: DiredEntry[] = [];
      for (const name of truncated ? names.slice(0, MAX_ENTRIES) : names) { const e = t.entry(join(d, name)); if (e) entries.push({ name, ...e }); }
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
      /* The buffers that visit SRC or a file under it follow it: found by true name before the move. */
      const open = E.buffers.filter(b => b.file && !b.shared && !H.remoteFiles?.isPath(b.file))
        .map(b => [b, f.truename(b.file!)] as const).filter(([, n]) => n === at || n.startsWith(at + '/'));
      io(() => t.rename(src, to));
      for (const [b, n] of open) {
        const old = b.file!, file = to + n.slice(at.length);
        b.file = file;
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
let localOf: EdHostFiles | null = null, LOCAL: DiredFs | null = null;
function local() {
  const f = Ed.host.files;
  if (!f || !f.tree) return null;
  if (localOf !== f) { localOf = f; LOCAL = localFs(f, f.tree); }
  return LOCAL;
}
/* Browser operations resolve only after the host has finished its filesystem operation. */
const browser = Ed.host.asyncFiles;
const BROWSER: DiredFs | undefined = browser && {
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
H.browserDirectory = b => {
  const d = b.dired as Dired | undefined;
  return d && d.fs === BROWSER ? d.dir : undefined;
};
/* The backend that holds PATH (null: no path, the place a buffer without a directory starts from), or null
   where there are no directories. The desktop program's own unless it is attached and PATH is edwind's. */
function fsFor(path: string | null): DiredFs | null {
  if (H.remoteFiles?.isPath(path)) return H.remoteFiles;
  if (BROWSER) return Ed.browserFilePath(path ?? '.') !== null ? BROWSER : SERVED;
  const here = local();
  if (!(Ed.sync && Ed.sync.started)) return here;
  return !here || (path !== null && H.servedPath && H.servedPath(path)) ? SERVED : here;
}
const needFs = (path: string | null) => fsFor(path) || signal('user-error', 'No directories here: this host has no directory backend') as never;
/* A listing owns ordinary paths, even where the same name exists on another machine. An explicitly
   spelled SSH path always picks SSH; replacing an SSH path with a local one leaves its connection. */
function pathBackend(path: string, origin?: DiredFs) {
  if (BROWSER && /^\/(?:browser|device)(?:\/|$)/.test(path)) return BROWSER;
  if (H.remoteFiles?.isPath(path)) return H.remoteFiles;
  return origin && origin !== H.remoteFiles ? origin : fsFor(path);
}
const beneath = (path: string, dir: string) => path === dir || path.startsWith(join(dir, ''));

/* ---------- the listing ---------- */
const NAME_COL = 38;
function modeString(e: DiredEntry) {
  let s = e.kind === 'dir' ? 'd' : e.kind === 'link' ? 'l' : e.kind === 'file' ? '-' : '?';
  for (let i = 8; i >= 0; i--) s += (e.mode >> i) & 1 ? 'rwx'[(8 - i) % 3] : '-';
  return s;
}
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
const lineOf = (d: Dired, e: DiredEntry) =>
  `${d.marks.get(e.name) || ' '} ${modeString(e)} ${human(e.size).padStart(7)} ${stamp(e.mtime)} ${shown(e.name)}${e.kind === 'link' && e.target !== undefined ? ' -> ' + shown(e.target) : ''}`;
/* Directories first, then by name without regard to case. */
function byName(a: DiredEntry, b: DiredEntry) {
  const da = isDirEntry(a) ? 0 : 1, db = isDirEntry(b) ? 0 : 1;
  if (da !== db) return da - db;
  const x = a.name.toLowerCase(), y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
const diredOf = (b: EdBuffer) => (b.dired as Dired | undefined) || signal('user-error', 'Not a Dired buffer') as never;
const entryAt = (b: EdBuffer): DiredEntry | undefined => (b.dired as Dired).entries[lineNoB(b, b.pt) - 2];
const needEntry = (b: EdBuffer) => entryAt(b) || signal('user-error', 'No file on this line') as never;
/* Point on the name of entry line LINE (2 is the first), kept among the entries. */
function goLine(b: EdBuffer, line: number) { const n = (b.dired as Dired).entries.length; b.pt = n ? lineStartB(b, Math.max(2, Math.min(line, n + 1))) + NAME_COL : 0; }
/* Write the lines again. Point goes to the entry named AT, else stays on its line. */
function draw(b: EdBuffer, at?: string | null) {
  const d = b.dired as Dired, line = lineNoB(b, b.pt);
  if (at === undefined) { const e = entryAt(b); at = e ? e.name : null; }
  const store = Ed.fileStoreLabel(b);
  const lines = ['  ' + shown(abbr(d.dir, d.home)) + ':' + (d.filter ? '  (filter: ' + shown(d.filter) + ')' : '')
    + (store ? `  [${store}]` : '')
    + (d.skippedNames ? '  (' + skipped(d.skippedNames) + ')' : '')];
  for (const e of d.entries) lines.push(lineOf(d, e));
  if (d.truncated) lines.push(`  (the first ${d.all.length} names; the directory has more)`);
  b.text = lines.join('\n') + '\n';
  b.modified = false; Ed.clearUndo(b);
  const i = at === null ? -1 : d.entries.findIndex(e => e.name === at);
  goLine(b, i >= 0 ? i + 2 : line);
}
const skipped = (n: number) => `Skipped ${n} ${n === 1 ? 'name' : 'names'} that edwind cannot address as UTF-8`;
function filterEntries(d: Dired) {
  const q = d.filter.toLowerCase(), escaped = q.includes('\\');
  d.entries = q ? d.all.filter(e => e.name.toLowerCase().includes(q) || (escaped && shown(e.name).toLowerCase().includes(q))) : d.all;
}
/* Keep marks by raw name, and tell file watchers which names came and went, independent of the filter.
   A truncated listing cannot distinguish an added or deleted name from one moving across the cut. */
function fill(b: EdBuffer, l: DiredListing) {
  const d = b.dired as Dired;
  const told = Ed.hooks.filesChanged, was = told && b.autoRevert && !d.truncated && !l.truncated ? new Set(d.all.map(e => e.name)) : null;
  d.dir = l.dir; d.home = l.home; d.all = l.entries.slice().sort(byName);
  d.identity = l.identity; d.truncated = !!l.truncated; d.skippedNames = l.skippedNames ?? 0; d.version = l.version;
  filterEntries(d);
  const names = new Set(d.all.map(e => e.name));
  for (const n of [...d.marks.keys()]) if (!names.has(n)) d.marks.delete(n);
  if (was) {
    const changes: { path: string; type: 1 | 3 }[] = [];
    for (const n of names) if (!was.has(n)) changes.push({ path: join(d.dir, n), type: 1 });
    for (const n of was) if (!names.has(n)) changes.push({ path: join(d.dir, n), type: 3 });
    if (changes.length) told!(changes);
  }
}
/* Show the directory PATH (null: the backend's own, the notes) in the selected window, point on AT. One buffer
   per directory, named by its path. */
async function show(path: string | null, at: string | null = null, fs = needFs(path)): Promise<EdBuffer> {
  const l = await fs.list(path);
  let b = E.buffers.find(x => x.dired && (x.dired as Dired).fs === fs && (x.dired as Dired).dir === l.dir);
  if (!b) {
    const name = shown(abbr(l.dir, l.home)) + (l.dir.endsWith('/') ? '' : '/');
    b = Ed.getBufferCreate(Ed.getBuffer(name) ? L.call('generate-new-buffer-name', [name]) as string : name);
    b.mode = 'dired-mode'; b.readOnly = true; b.evilState = 'motion';
    b.dired = { fs, served: fs === SERVED, dir: l.dir, home: l.home, all: [], entries: [], filter: '', marks: new Map(), truncated: false, skippedNames: 0 } as Dired;
  }
  (b.dired as Dired).filter = '';
  fill(b, l); b.pt = 0; draw(b, at);
  if (fs.version && l.version !== undefined && Ed.looksAt(l.dir)) { b.autoRevert = follow; Ed.armPoll(); }
  Ed.setWindowBuffer(b); Ed.scheduleRender();
  if (l.skippedNames) Ed.message(skipped(l.skippedNames));
  return b;
}
async function refresh(b: EdBuffer, at?: string | null) {
  const d = diredOf(b), listing = await d.fs.list(d.dir);
  const here = at === undefined ? entryAt(b)?.name ?? null : at;
  fill(b, listing); draw(b, here);
}
/* global-auto-revert-mode's look at listing B (editor-prims.ts): when the directory's names are no longer the
   listing's, it is read again; the marks of the names still there stay, and point stays on its entry. Only the
   desktop program's own directories, and not under a --private session or the temporary directory. A listing cut
   at MAX_ENTRIES is not followed. The names are read only when the directory's time moved since the last look,
   or while it is within QUIET_MS of the look that read them: the time moves in the kernel's coarse ticks, so a
   name made in the tick of that read would leave it as it was. A quiet directory costs one lstat a look. */
const QUIET_MS = 2000;
function follow(b: EdBuffer) {
  const d = b.dired as Dired;
  if (d.truncated) return false;
  let now: string, m: number | null;
  try {
    m = d.fs.mtime!(d.dir);
    if (m === null || (m === d.mtime && d.quiet)) return false;
    const at = Date.now();
    now = d.fs.version!(d.dir);
    d.mtime = m; d.quiet = at - m > QUIET_MS;
  } catch (e) { return false; }
  if (now === d.version) return false;
  d.version = now;
  refresh(b).then(() => Ed.scheduleRender(), () => {});
  return true;
}
/* From listing B to the directory PATH: B goes away unless another window shows it, so walking a tree leaves
   one buffer behind, not one per step. */
async function enter(b: EdBuffer, path: string, at?: string | null) {
  const nb = await show(path, at, diredOf(b).fs);
  if (nb !== b && E.buffers.includes(b) && !Ed.windowFor(b)) L.call('kill-buffer', [b]);
}
/* The directory of buffer B: of its listing or its file; null when it has none. A served buffer's file is its
   path once edwind has told it; before that, and after a rename, it is the id, for a note its path under the
   notes directory. */
function directoryOf(b: EdBuffer): string | null {
  if (b.dired) return (b.dired as Dired).dir;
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
async function readPath(prompt: string, base: string | null, fs: DiredFs, origin?: DiredFs, originDir?: string): Promise<string> {
  const fromRemote = fs === H.remoteFiles;
  const first = fromRemote ? undefined : await fs.list(fs === BROWSER && base === null ? Ed.browserFilePath('.') : base);
  if (fs === BROWSER) prompt = `[${first?.dir.startsWith('/device') ? 'Device' : 'Browser files'}] ${prompt}`;
  else if (fs === SERVED && BROWSER) prompt = `[Server] ${prompt}`;
  if (first?.skippedNames) prompt = `[${skipped(first.skippedNames)}] ${prompt}`;
  const home = first?.home ?? '', root = first?.dir ?? base!;
  const windows = !fromRemote && (!!Ed.host.files?.tree?.windows || !!volumeRoot(root));
  const absolute = (s: string) => absolutePath(s) ? s : s === '~' || s.startsWith('~/') ? expand(s, home) : join(root, s);
  const dirOfInput = (input: string) => { const full = absolute(effective(input, windows)); return full.slice(0, full.lastIndexOf('/') + 1); };
  type Names = { names: string[]; by: Map<string, DiredEntry> };
  const cache = new Map<string, Names | null>();
  const store = (dir: string, l: DiredListing | null) => {
    const es = l ? l.entries.slice().sort((a, b) => (a.name.startsWith('.') ? 1 : 0) - (b.name.startsWith('.') ? 1 : 0) || byName(a, b)) : [];
    const by = new Map<string, DiredEntry>();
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
      const finish = (l: DiredListing | null) => {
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
H.readFileName = (prompt, start) => {
  const d = cur().dired as Dired | undefined;
  const base = start ?? directoryOf(cur()), origin = start === undefined ? d?.fs : undefined;
  const fs = origin || fsFor(base);
  return fs ? readPath(prompt, base, fs, origin) : null;
};
/* Outside Dired a local file falls through to the normal visit hook. From Dired a file, like a
   directory, is opened by the same backend that supplied its completion candidates. */
H.findDirectory = (name, localOnly, background) => {
  const origin = localOnly === undefined ? (cur().dired as Dired | undefined)?.fs : undefined;
  const fs = localOnly && !H.remoteFiles?.isPath(name) ? BROWSER || local() : pathBackend(name, origin);
  if (!fs) return null;
  const path = fs === BROWSER ? Ed.browserFilePath(name) ?? browser!.resolve(name) : name;
  if (name.endsWith('/')) return show(stripSlash(path), null, fs);
  if (!origin && E.buffers.some(b => b.file === path || b.shared && b.id === path)) return null;
  const finish = (r: DiredPlace) => {
    if (r.dir) return show(fs === BROWSER ? r.name : name, null, fs);
    if (!origin && fs !== SERVED && fs !== BROWSER) return null;
    // A detached local visit returns null immediately; this path has already been handled.
    return fs.visit(r.name, true, background) ?? false;
  };
  const r = fs.resolve(path);
  return r instanceof Promise ? r.then(finish) : finish(r);
};

/* ---------- commands ---------- */
CMD('dired', async () => {
  const b = cur(), base = directoryOf(b), d = b.dired as Dired | undefined;
  return [await readPath('Dired (directory): ', base, d?.fs || needFs(base), d?.fs, d?.dir)];
}, 'DIRNAME',
  'List DIRNAME: RET opens the file at point or enters a directory, - and ^ go up, f filters names, m and d mark.',
  async ([n]: SchemeValue[]) => {
    if (typeof n !== 'string' || !n) return signal('user-error', 'No directory given');
    // Starting a new listing by an explicit path can leave the current tree. RET, up and
    // find-file still act on the listing's backend, including where local and served paths overlap.
    const p = stripSlash(n), d = cur().dired as Dired | undefined;
    const fs = pathBackend(p, d && beneath(p, d.dir) ? d.fs : undefined) || needFs(p);
    await show(fs === BROWSER ? Ed.browserFilePath(p) ?? browser!.resolve(p) : p, null, fs); return false;
  });
CMD('dired-jump', '', '', 'List the directory of the current buffer, with point on its file.', async () => {
  const b = cur();
  if (b.dired) { await up(b); return false; }
  const dir = directoryOf(b);
  const fs = b.shared ? SERVED : dir !== null && !H.remoteFiles?.isPath(dir) ? BROWSER || local() : null;
  await show(dir, b.file ? baseOf(b.file) : null, fs || needFs(dir)); return false;
});
CMD('dired-find-file', '', '', 'Visit the file at point, or enter the directory (RET).', async () => {
  const b = cur(), d = diredOf(b), e = needEntry(b), p = join(d.dir, e.name);
  if (!isDirEntry(e)) return d.fs.visit((await d.fs.resolve(p)).name, true, true);
  await enter(b, p); return false;
});
async function up(b: EdBuffer) {
  const d = diredOf(b), parent = parentOf(d.dir);
  if (parent === d.dir || (d.fs === BROWSER && (d.dir === '/browser' || d.dir === '/device')))
    signal('user-error', `Already at ${shown(d.dir)}`);
  await enter(b, parent, baseOf(d.dir));
}
CMD('dired-up-directory', '', '', 'List the parent directory, with point on the directory left (- or ^).', async () => { await up(cur()); return false; });
CMD('dired-revert', '', '', 'Read the directory again (g r).', async () => { await refresh(cur()); return false; });
CMD('dired-filter', '', '', 'Filter file names as you type (f). Empty input clears the filter; C-g restores it.', async () => {
  const b = cur(), d = diredOf(b), previous = d.filter, at = entryAt(b)?.name ?? null;
  const apply = (text: string, selected: string | null) => {
    if (d.filter === text) return;
    d.filter = text; filterEntries(d); b.pt = 0; draw(b, selected); Ed.scheduleRender();
  };
  try {
    await Ed.readMini('Filter file names: ', previous, null, { kind: 'dired-filter', onChange: text => apply(text, null) });
  } catch (e) {
    apply(previous, at);
    throw e;
  }
  return false;
});

function mark(b: EdBuffer, m: string | null) {
  const d = diredOf(b), e = needEntry(b), line = lineNoB(b, b.pt);
  if (m) d.marks.set(e.name, m); else d.marks.delete(e.name);
  draw(b); goLine(b, line + 1);
  return false;
}
CMD('dired-mark', '', '', 'Mark the file at point and move down (m).', () => mark(cur(), '*'));
CMD('dired-flag-file-deletion', '', '', 'Flag the file at point for deletion and move down (d); x deletes the flagged files.', () => mark(cur(), 'D'));
CMD('dired-unmark', '', '', 'Take the mark or flag off the file at point and move down (u).', () => mark(cur(), null));
CMD('dired-unmark-all-marks', '', '', 'Take every mark and flag off (U).', () => { const b = cur(); diredOf(b).marks.clear(); draw(b); return false; });
CMD('dired-toggle-marks', '', '', 'Mark the unmarked files and unmark the marked ones; flags stay (t).', () => {
  const b = cur(), d = diredOf(b);
  for (const e of d.entries) { const m = d.marks.get(e.name); if (m === '*') d.marks.delete(e.name); else if (!m) d.marks.set(e.name, '*'); }
  draw(b); return false;
});
/* What a command acts on: the marked files, else the one at point. */
function targets(b: EdBuffer) { const d = diredOf(b), marked = d.entries.filter(e => d.marks.get(e.name) === '*'); return marked.length ? marked : [needEntry(b)]; }
const yesOrNo = Ed.yesOrNo;
/* Delete ES for good, after one question; a directory that is not empty takes a typed yes of its own. */
async function deleteEntries(b: EdBuffer, es: DiredEntry[]) {
  const { fs, dir, identity } = diredOf(b);
  if (!identity) return signal('user-error', 'This listing cannot safely delete files');
  if (!await yesOrNo(es.length === 1 ? `Delete ${shown(es[0].name)}?` : `Delete ${es.length} files?`)) { Ed.message('Nothing deleted'); return false; }
  let done = 0;
  let stamp = identity;
  try {
    for (const e of es) {
      let result = await fs.removeAt(dir, stamp, e.name, false);
      if (!result.deleted && (await Ed.readMini(`${shown(e.name)} is not empty. Delete it and everything in it? (yes or no) `, '')).trim() === 'yes')
        result = await fs.removeAt(dir, stamp, e.name, true);
      if (result.deleted) { stamp = result.identity; done++; }
    }
  } catch (e) {
    if (done) { try { await refresh(b); } catch { /* keep the error from the deletion */ } }
    throw e;
  }
  await refresh(b);
  Ed.message(`Deleted ${done} of ${es.length}`);
  return false;
}
CMD('dired-do-delete', '', '', 'Delete the marked files, or the file at point, for good (D).', () => deleteEntries(cur(), targets(cur())));
CMD('dired-do-flagged-delete', '', '', 'Delete the files flagged with d, for good (x).', () => {
  const b = cur(), d = diredOf(b), es = d.entries.filter(e => d.marks.get(e.name) === 'D');
  if (!es.length) signal('user-error', 'No files flagged for deletion');
  return deleteEntries(b, es);
});
/* Rename or copy the targets to a path read in the minibuffer. Several go into a directory; one takes the
   new name, or goes into the directory named. Nothing is overwritten. */
async function transfer(b: EdBuffer, verb: string, op: (fs: DiredFs, src: string, dst: string) => Promise<unknown>) {
  const d = diredOf(b), es = targets(b);
  const dst = stripSlash(await readPath(es.length === 1 ? `${verb} ${shown(es[0].name)} to: ` : `${verb} ${es.length} files to directory: `, d.dir, d.fs, d.fs));
  if (!!H.remoteFiles?.isPath(dst) !== !!H.remoteFiles?.isPath(d.dir)) signal('user-error', 'Cannot transfer between local and SSH directories');
  if (es.length > 1 && !(await d.fs.resolve(dst)).dir) signal('user-error', `${abbr(dst, d.home)} is not a directory`);
  try { for (const e of es) await op(d.fs, join(d.dir, e.name), dst); }
  finally { await refresh(b, parentOf(dst) === d.dir ? baseOf(dst) : undefined); }
  Ed.message(`${verb === 'Copy' ? 'Copied' : 'Renamed'} ${es.length === 1 ? shown(es[0].name) : es.length + ' files'} to ${abbr(dst, d.home)}`);
  return false;
}
CMD('dired-do-rename', '', '', 'Rename the file at point, or move the marked files into a directory (R). Buffers visiting them follow.', () => transfer(cur(), 'Rename', (fs, s, t) => fs.rename(s, t)));
CMD('dired-do-copy', '', '', 'Copy the file at point, or the marked files into a directory (C). A directory is copied whole.', () => transfer(cur(), 'Copy', (fs, s, t) => fs.copy(s, t)));
CMD('dired-create-directory', '', '', 'Make a directory, with the parents it lacks (+).', async () => {
  const b = cur(), d = diredOf(b), p = stripSlash(await readPath('Create directory: ', d.dir, d.fs, d.fs));
  if (!!H.remoteFiles?.isPath(p) !== !!H.remoteFiles?.isPath(d.dir)) signal('user-error', 'Cannot switch between local and SSH directories');
  await d.fs.mkdir(p);
  const under = p.startsWith(join(d.dir, '')) ? p.slice(join(d.dir, '').length).split('/')[0] : undefined;
  await refresh(b, under);
  return false;
});
CMD('dired-copy-filename-as-kill', '', '', 'Copy the paths of the marked files, or of the file at point (Y).', () => {
  const b = cur(), d = diredOf(b), ps = targets(b).map(e => join(d.dir, e.name));
  L.call('kill-new', [ps.join('\n')]);
  Ed.message(ps.length === 1 ? ps[0] : `Copied ${ps.length} paths`);
  return false;
});
for (const n of ['dired', 'dired-jump', 'dired-find-file', 'dired-up-directory', 'dired-revert', 'dired-mark', 'dired-flag-file-deletion', 'dired-unmark', 'dired-unmark-all-marks',
  'dired-filter', 'dired-toggle-marks', 'dired-do-delete', 'dired-do-flagged-delete', 'dired-do-rename', 'dired-do-copy', 'dired-create-directory', 'dired-copy-filename-as-kill']) L.put(intern(n), 'evil-repeat', intern('abort'));
Ed.MODE_NAMES['dired-mode'] = 'Dired';

/* ---------- faces ---------- */
const FACES = ['', 'dired-header', 'dired-dim', 'dired-dir', 'dired-link', 'dired-mark', 'dired-marked', 'dired-flag', 'dired-flagged'];
const F = { HEADER: 1, DIM: 2, DIR: 3, LINK: 4, MARK: 5, MARKED: 6, FLAG: 7, FLAGGED: 8 };
interface DiredLex { ver: number; from: number; to: number; cls: Uint8Array; names: string[] }
const prevLexSeg = H.lexSeg;
H.lexSeg = (b, from, to, seg) => {
  if (b.mode !== 'dired-mode' || !b.dired) return prevLexSeg ? prevLexSeg(b, from, to, seg) : null;
  const c = b._dlx as DiredLex | undefined;
  if (c && c.ver === b.ver && c.from === from && c.to === to) return c;
  const d = b.dired as Dired, text = seg as string, cls = new Uint8Array(text.length);
  let line = lineNoB(b, from);
  for (let ls = 0; ls < text.length; line++) {
    let le = text.indexOf('\n', ls); if (le < 0) le = text.length;
    const e = d.entries[line - 2];
    if (!e) cls.fill(line === 1 ? F.HEADER : F.DIM, ls, le);
    else {
      const m = d.marks.get(e.name), name = Math.min(le, ls + NAME_COL), end = Math.min(le, name + shown(e.name).length);
      if (m) cls.fill(m === 'D' ? F.FLAG : F.MARK, ls, Math.min(le, ls + 1));
      cls.fill(F.DIM, Math.min(le, ls + 1), name);
      const face = m === 'D' ? F.FLAGGED : m ? F.MARKED : isDirEntry(e) ? F.DIR : e.kind === 'link' ? F.LINK : 0;
      if (face) cls.fill(face, name, end);
      cls.fill(F.DIM, end, le);
    }
    ls = le + 1;
  }
  return b._dlx = { ver: b.ver, from, to, cls, names: FACES };
};
const CSS = `
.text .dired-header { font-weight: 700; color: var(--fg); }
.text .dired-dim { color: var(--dim); }
.text .dired-dir { color: var(--fn); font-weight: 600; }
.text .dired-link { color: var(--st); }
.text .dired-mark { color: var(--co); font-weight: 700; }
.text .dired-marked { color: var(--co); font-weight: 600; }
.text .dired-flag { color: var(--rb1); font-weight: 700; }
.text .dired-flagged { color: var(--rb1); font-weight: 600; }
`;
Ed.host.page.addStyle('dired-css', CSS);
})();
