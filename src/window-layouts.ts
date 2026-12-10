/* Versioned layout data, not a buffer backup. File content always comes from disk or edwind. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L, host = Ed.host;
const { CMD, signal, truthy } = L;
L.defvar('layout-restore-last-session', false, 'Save the layout on exit and restore it on the next start without a file argument.');

type FileRef = { kind: 'file'; name: string } | { kind: 'shared'; name: string; source: string | null };
type BufferRef = FileRef | { kind: 'buffer' | 'excerpt'; name: string };
type Node = { split: 'h' | 'v'; children: Node[] } | {
  buffer: BufferRef; point: number; start: number; hscroll: number; previous: BufferRef[];
};
interface Tab { name?: string; project?: string | null; selected: number; root: Node; history: BufferRef[] }
interface Layout { version: 1 | 2; source?: string; selected: number; tabs: Tab[] }
interface DecodedLayout { layout: Layout; refs: Map<string, FileRef> }
const missing = new WeakMap<EdBuffer, BufferRef>();
let session: { source?: string; key: string; ready: boolean } | undefined;
let startup: { decoded: DecodedLayout; resolve: (restored: boolean) => void; reject: (e: unknown) => void } | undefined;
const MAX_LAYOUT = 256 * 1024, MAX_FILE = 16 * 1024 * 1024, MAX_TOTAL = 64 * 1024 * 1024;
const MAX_TABS = 32, MAX_WINDOWS = 128, MAX_DEPTH = 16, MAX_HISTORY = 20, MAX_REFS = 256;
function connection() {
  return session?.source ?? (host.kind === 'browser' && Ed.sync.started && typeof location !== 'undefined' ? location.origin : undefined);
}
function byteLength(s: string, limit = Infinity) {
  let bytes = 0;
  for (let i = 0; i < s.length && bytes <= limit; i++) {
    const c = s.codePointAt(i)!;
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c <= 0xffff ? 3 : 4;
    if (c > 0xffff) i++;
  }
  return bytes;
}
function refKey(r: BufferRef) { return JSON.stringify([r.kind, r.name, r.kind === 'shared' ? r.source : null]); }
const browserStore = () => host.pageStorage || host.storage;
const dir = () => host.dirs && host.files?.tree ? host.dirs.state + '/layouts' : null;
const prefix = 'edwin:layout:';
const named = 'layout-';
function get(key: string) {
  const root = dir();
  return root ? host.files!.readRegular(`${root}/${key}.json`, MAX_LAYOUT) : browserStore().get(prefix + key);
}
function put(key: string, data: Layout) {
  const text = JSON.stringify(data, null, 2) + '\n', root = dir();
  decode(text);
  if (root) {
    const files = host.files!;
    const parent = root + (key.includes('/') ? '/' + key.slice(0, key.lastIndexOf('/')) : '');
    if (!files.exists(parent)) files.tree!.mkdir(parent);
    const file = `${root}/${key}.json`, entry = files.tree!.entry(file);
    if (entry && entry.kind !== 'file') signal('file-error', 'Layout state is not a regular file');
    files.write(file, text);
  } else if (!browserStore().set(prefix + key, text)) signal('file-error', 'Could not store the layout');
}
function names() {
  const root = dir();
  const keys = root
    ? (host.files!.exists(root) ? host.files!.tree!.names(root).flatMap(f => f.endsWith('.json') ? [f.slice(0, -5)] : []) : [])
    : browserStore().keys().flatMap(k => k.startsWith(prefix) ? [k.slice(prefix.length)] : []);
  const out: string[] = [];
  for (const key of keys) if (key.startsWith(named)) {
    try { out.push(decodeURIComponent(key.slice(named.length))); } catch { /* not a layout name */ }
  }
  return out.sort();
}
function nameKey(name: SchemeValue) {
  if (typeof name !== 'string' || !name.trim()) return signal('user-error', 'A layout needs a name') as never;
  const key = named + encodeURIComponent(name.trim());
  if (key.length > 240) return signal('user-error', 'Layout name is too long') as never;
  return key;
}
function ref(b: EdBuffer): BufferRef {
  if (b.excerpt || b.excerptList) return { kind: 'excerpt', name: b.name }; // Label only, not a restorable occurrence.
  if (b.shared) return { kind: 'shared', name: String(b.id), source: connection() ?? null };
  if (b.file) return { kind: 'file', name: b.file };
  return missing.get(b) ?? { kind: 'buffer', name: b.name };
}
function capture(): Layout {
  const f = E.frame || E.implicit;
  const preferred = Ed.tabs.persistentPredecessor(f.tab), tabs: Tab[] = [];
  const currentProject = L.get('project-root');
  let selectedTab = 0; // Fall back to the first normal tab if the predecessor was closed.
  for (const tab of f.tabs) {
    if (Ed.tabs.isTransient(tab)) continue;
    if (tab === preferred) selectedTab = tabs.length;
    let selected = 0, i = 0;
    const node = (n: EdWindowNode): Node => {
      if (!(n instanceof Ed.Window)) return { split: n.dir, children: n.children.map(node) };
      if (n === tab.sel) selected = i;
      i++;
      return { buffer: ref(n.buffer), point: n === f.sel ? n.buffer.pt : n.pt, start: n.start, hscroll: n._hs || 0, previous: n.prev.map(ref) };
    };
    const root = node(tab.wroot!);
    const project = tab === f.tab && truthy(L.get('project-switch-use-tabs'))
      ? (typeof currentProject === 'string' && currentProject ? currentProject : null) : tab.project;
    tabs.push({ name: tab.name, project, selected, root, history: tab.buffers.map(ref) });
  }
  return { version: 2, source: connection(), selected: selectedTab, tabs };
}

function decode(text: string): DecodedLayout {
  const bad = () => signal('file-error', 'Invalid or oversized saved layout') as never;
  if (text.length > MAX_LAYOUT || byteLength(text, MAX_LAYOUT) > MAX_LAYOUT) return bad();
  const shape = (v: unknown, keys: string[]): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k));
  const string = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096 &&
    !/[\x00-\x1f\x7f-\x9f]/.test(v) && v.isWellFormed();
  const offset = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0x40000000;
  let layout: unknown;
  try { layout = JSON.parse(text); } catch { return bad(); }
  if (!shape(layout, ['version', 'source', 'selected', 'tabs']) || (layout.version !== 1 && layout.version !== 2) ||
      (layout.source !== undefined && !string(layout.source)) || !Array.isArray(layout.tabs) || layout.tabs.length > MAX_TABS ||
      !offset(layout.selected) || layout.selected >= layout.tabs.length) return bad();
  const version = layout.version, source = layout.source;
  const refs = new Map<string, FileRef>();
  const buffer = (v: unknown) => {
    if (!shape(v, ['kind', 'name', 'source']) || !string(v.name)) return bad();
    if (v.kind === 'shared') {
      if (version === 1) {
        if ('source' in v) return bad();
        v.source = source ?? null;
      } else if (v.source !== null && !string(v.source)) return bad();
    } else if ((v.kind !== 'file' && v.kind !== 'buffer' && v.kind !== 'excerpt') || 'source' in v) return bad();
    const r = v as BufferRef;
    if (r.kind === 'file' || r.kind === 'shared') {
      refs.set(refKey(r), r);
      if (refs.size > MAX_REFS) return bad();
    }
  };
  const list = (v: unknown) => {
    if (!Array.isArray(v) || v.length > MAX_HISTORY) return bad();
    for (const r of v) buffer(r);
  };
  let windows = 0;
  for (const t of layout.tabs) {
    if (!shape(t, ['name', 'project', 'selected', 'root', 'history']) || (t.name !== undefined && !string(t.name)) ||
        (t.project != null && !string(t.project)) || !offset(t.selected)) return bad();
    const first = windows;
    const node = (v: unknown, depth: number) => {
      if (depth > MAX_DEPTH) return bad();
      if (shape(v, ['split', 'children']) && (v.split === 'h' || v.split === 'v')) {
        if (!Array.isArray(v.children) || v.children.length < 2 || v.children.length > MAX_WINDOWS) return bad();
        for (const child of v.children) node(child, depth + 1);
      } else {
        if (!shape(v, ['buffer', 'point', 'start', 'hscroll', 'previous']) ||
            !offset(v.point) || !offset(v.start) || !offset(v.hscroll) || ++windows > MAX_WINDOWS) return bad();
        buffer(v.buffer);
        list(v.previous);
      }
    };
    node(t.root, 0);
    if (t.selected >= windows - first) return bad();
    list(t.history);
  }
  return { layout: layout as unknown as Layout, refs };
}

type Target = { kind: 'local' | 'remote' | 'shared' | 'unavailable'; name: string; reason?: string };
function liveShared(id: string) {
  const b = Ed.sync.buffers.get(id);
  return b?.shared && (b.sver ?? -1) >= 0 ? b : null;
}
async function install({ layout, refs }: DecodedLayout) {
  const frame = E.frame || E.implicit, original = frame.tab, source = connection(), files = host.files;
  const checkFrame = () => {
    if ((E.frame || E.implicit) !== frame || frame.tab !== original) signal('user-error', 'Tab or frame changed during layout restore');
    Ed.tabs.requireIdle(frame);
  };
  checkFrame();
  const targets = new Map<string, Target>(), unexpected = new Set<string>();
  const cwd = files?.truename(files.cwd).replace(/\/$/, '');
  for (const [key, r] of refs) {
    if (r.kind === 'shared' && (r.source === null || r.source !== source)) {
      const reason = !Ed.sync.started
        ? 'Reopen this layout in a frame connected to the original owner of its shared buffers.'
        : 'Shared layout buffer belongs to an unknown or different edwind connection';
      targets.set(key, { kind: 'unavailable', name: r.name, reason });
      continue;
    }
    // SSH is not a local absolute path, even on a host without SSH support.
    if (r.kind === 'file' && r.name.startsWith('/ssh:')) {
      targets.set(key, { kind: 'remote', name: r.name });
      unexpected.add(JSON.stringify(r.name));
      continue;
    }
    const path = r.kind === 'file' && files ? files.truename(r.name) : r.name;
    const id = r.kind === 'shared' ? r.name : Ed.hooks.servedFileId?.(path) ?? null;
    if (id !== null) {
      targets.set(key, { kind: 'shared', name: id });
      if (!liveShared(id) && /^(?:[~/\\]|[a-z]:|name:)|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(id)) unexpected.add(`edwind buffer ${JSON.stringify(id)}`);
    } else {
      targets.set(key, { kind: 'local', name: path });
      if (files && !Ed.findLocalFile(path) && (!cwd || /^[a-z]:$/i.test(cwd) || !path.startsWith(cwd + '/') ||
          r.name.split(/[/\\]/).includes('..'))) unexpected.add(JSON.stringify(path));
    }
  }
  for (const name of unexpected) {
    const answer = await Ed.readMini(`Layout requests ${name}. Open it? (yes or no) `, '');
    checkFrame();
    if (answer.trim() !== 'yes') signal('user-error', 'Layout not restored');
  }

  const buffers = new Map<string, EdBuffer>(), placeholders = new Map<string, EdBuffer>(), warnings: string[] = [];
  for (const b of E.buffers) {
    const r = missing.get(b);
    if (r && !b.file) placeholders.set(refKey(r), b);
  }
  let budget = MAX_TOTAL;
  const reopen = async (r: BufferRef) => {
    const key = refKey(r), seen = buffers.get(key);
    if (seen) return seen;
    checkFrame();
    let b: EdBuffer | null = null;
    let why = 'file does not exist';
    const target = targets.get(key);
    const name = target?.kind === 'remote' ? r.name.split('/').pop() || r.name :
      r.kind === 'file' ? Ed.fileLabel(r.name) : r.name;
    const existing = r.kind === 'buffer' ? Ed.getBuffer(name) : null;
    const excerptUnavailable = r.kind === 'excerpt' || !!(existing?.excerpt || existing?.excerptList);
    try {
      if (excerptUnavailable) why = 'Excerpt is unavailable in saved layouts';
      else if (!target) {
        b = existing && !existing.file && !missing.has(existing) ? existing :
          Ed.hooks.startScreenBuffer?.(name) ?? Ed.tabs.newGenerated(name);
      } else if (target.kind === 'unavailable') why = target.reason!;
      else if (target.kind === 'shared') {
        b = liveShared(target.name);
        if (!b) {
          if (Ed.sync.state !== 'online') why = 'Shared layout buffer is offline. Reconnect to its owner.';
          else if (budget === 0) why = 'layout file read budget exhausted';
          else {
            b = await Ed.sync.open(target.name, { boundedBytes: Math.min(budget, MAX_FILE) });
            if (b) budget = Math.max(0, budget - byteLength(b.text, budget));
          }
        }
      } else if (target.kind === 'remote') {
        const remote = Ed.hooks.remoteFiles;
        if (!remote?.openForLayout) why = 'SSH files are not available on this host';
        else {
          const result = await remote.openForLayout(target.name, Math.min(budget, MAX_FILE));
          b = result.buffer;
          budget -= result.bytes;
        }
      } else if (host.asyncFiles) {
        b = Ed.findLocalFile(target.name);
        if (!b) {
          if (!budget) throw new Error('layout file read budget exhausted');
          const disk = await host.asyncFiles.read(target.name, Math.min(budget, MAX_FILE));
          checkFrame();
          if (disk) {
            budget -= disk.bytes.byteLength;
            b = Ed.openLocalFile(target.name, false, () => ({ ...EdFileCodec.decode(disk.bytes), revision: disk.revision }));
          }
        }
      } else {
        b = Ed.openLocalFile(target.name, false, path => {
          const limit = Math.min(budget, MAX_FILE);
          if (!limit) throw new Error('layout file read budget exhausted');
          if (files?.readForBoundedVisit || files?.readRegularDisk) {
            const disk = files.readForBoundedVisit ? files.readForBoundedVisit(path, limit, false) : files.readRegularDisk!(path, limit);
            if (disk) budget -= disk.bytes;
            return disk;
          }
          const text = files ? files.readRegular(path, limit) : Ed.Store.get(path);
          if (text !== null) {
            const size = byteLength(text, limit);
            if (size > limit) throw new Error('file exceeds the layout read limit');
            budget -= size;
          }
          return text;
        });
      }
    } catch (e) {
      if (L.isQuit(e)) throw e;
      why = e instanceof Error ? e.message : Ed.errorText(e);
    }
    if (!b) {
      b = placeholders.get(key) ?? Ed.tabs.newGenerated(`${name} [unavailable]`);
      missing.set(b, r);
      if (excerptUnavailable) b.readOnly = true;
      warnings.push(`${name}: ${why}; ${b.modified ? 'kept the unsaved buffer' : 'opened an empty buffer'}`);
    }
    buffers.set(key, b);
    return b;
  };
  const reopenList = async (refs: BufferRef[]) => {
    const result: EdBuffer[] = [];
    for (const r of refs) result.push(await reopen(r));
    return result;
  };
  const tabs: EdTab[] = [];
  for (const t of layout.tabs) {
    const windows: EdWindow[] = [];
    const build = async (n: Node): Promise<EdWindowNode> => {
      if ('split' in n) {
        const children: EdWindowNode[] = [];
        for (const child of n.children) children.push(await build(child));
        return new Ed.Split(n.split, children);
      }
      const b = await reopen(n.buffer), w = new Ed.Window(b);
      w.pt = Math.min(n.point, b.rope.length);
      w.start = Math.min(n.start, b.rope.length);
      w._hs = n.hscroll;
      w.prev = await reopenList(n.previous);
      windows.push(w);
      return w;
    };
    const wroot = await build(t.root);
    tabs.push({ wroot, sel: windows[t.selected], buffers: await reopenList(t.history), winHistory: [], winFuture: [], name: t.name, project: t.project });
  }
  if (frame !== E.implicit && !E.frames.includes(frame as EdFrame)) {
    Ed.tabs.collectGenerated();
    return false;
  }
  checkFrame();
  Ed.tabs.replace(frame, tabs, layout.selected);
  if (warnings.length) Ed.withFrame(frame, () => Ed.message(warnings.join('; ')));
  return true;
}

CMD('layout-save', 'sSave layout as: ', 'NAME', 'Save the frame’s tabs, splits and file positions as NAME.', ([name]: SchemeValue[]) => {
  put(nameKey(name), capture());
  Ed.message(`Saved layout ${String(name).trim()}`);
  return false;
});
CMD('layout-restore', async () => {
  const choices = names();
  if (!choices.length) signal('user-error', 'No saved layouts');
  return [await Ed.readMini('Restore layout: ', '', () => choices, { kind: 'layout', require: true })];
}, 'NAME', 'Restore a saved layout by name, replacing this frame’s tabs.', async ([name]: SchemeValue[]) => {
  Ed.tabs.requireIdle(E.frame || E.implicit);
  const text = get(nameKey(name));
  if (text === null) return signal('user-error', `No layout named ${name}`);
  await install(decode(text));
  return false;
});

CMD('%layout-restore-startup', '', '', 'Restore the queued startup layout.', async () => {
  const request = startup;
  startup = undefined;
  if (!request) return false;
  try { request.resolve(await install(request.decoded)); }
  catch (e) { request.reject(e); }
  return false;
});

/* Reversible, case-insensitive-filesystem-safe key. Chunks keep each path component short. */
function sessionKey(source?: string) {
  if (!source) return 'session-local';
  let hex = '';
  for (const byte of new TextEncoder().encode(source)) hex += byte.toString(16).padStart(2, '0');
  return `sessions/${hex.match(/.{1,96}/g)!.join('/')}/session`;
}
async function start(source?: string, restore = true) {
  const active = { source, key: sessionKey(source), ready: false };
  if (!session) host.onSuspend(() => {
    if (session?.ready && truthy(L.get('layout-restore-last-session')) && (E.frame || E.implicit).wroot) put(session.key, capture());
  });
  session = active;

  try {
    if (restore && truthy(L.get('layout-restore-last-session'))) {
      const text = get(active.key) ?? (source ? get('session-edwind') : null);
      if (text !== null) {
        const decoded = decode(text);
        if (decoded.layout.source === source) {
          const { promise, resolve, reject } = Promise.withResolvers<boolean>();
          startup = { decoded, resolve, reject };
          // Own the command queue while asking for paths, just as interactive restore does.
          Ed.unreadKeys(['<cmd:%layout-restore-startup>']);
          return await promise;
        }
      }
    }
  } catch (e) { Ed.message(`Cannot restore last session: ${Ed.errorText(e)}`); Ed.scheduleRender(); }
  finally { active.ready = true; }
  return false;
}
Ed.layouts = { start };
})();
