/* Versioned layout data, not a buffer backup. File content always comes from disk or edwind. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L, host = Ed.host;
const { CMD, signal, truthy } = L;
L.defvar('layout-restore-last-session', false, 'Save the layout on exit and restore it on the next start without a file argument.');

type BufferRef = { kind: 'file' | 'shared' | 'buffer'; name: string };
type Node = { split: 'h' | 'v'; children: Node[] } | {
  buffer: BufferRef; point: number; start: number; hscroll: number; previous: BufferRef[];
};
interface Tab { name?: string; project?: string | null; selected: number; root: Node; history: BufferRef[] }
interface Layout { version: 1; source?: string; selected: number; tabs: Tab[] }
const missing = new WeakMap<EdBuffer, BufferRef>();
let source: string | undefined;
const browserStore = () => host.pageStorage || host.storage;
const dir = () => host.dirs && host.files?.tree ? host.dirs.state + '/layouts' : null;
const prefix = 'edwin:layout:';
const named = 'layout-';
function get(key: string) {
  const root = dir();
  return root ? host.files!.read(`${root}/${key}.json`) : browserStore().get(prefix + key);
}
function put(key: string, data: Layout) {
  const text = JSON.stringify(data, null, 2) + '\n', root = dir();
  if (root) {
    const files = host.files!;
    if (!files.exists(root)) files.tree!.mkdir(root);
    files.write(`${root}/${key}.json`, text);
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
  return missing.get(b) || (b.shared ? { kind: 'shared', name: String(b.id) } : b.file ? { kind: 'file', name: b.file } : { kind: 'buffer', name: b.name });
}
function capture(): Layout {
  const f = E.frame || E.implicit;
  const tabs = f.tabs.map((tab): Tab => {
    let selected = 0, i = 0;
    const node = (n: EdWindowNode): Node => {
      if (!(n instanceof Ed.Window)) return { split: n.dir, children: n.children.map(node) };
      if (n === tab.sel) selected = i;
      i++;
      return { buffer: ref(n.buffer), point: n === f.sel ? n.buffer.pt : n.pt, start: n.start, hscroll: n._hs || 0, previous: n.prev.map(ref) };
    };
    const root = node(tab.wroot!);
    const currentProject = L.get('project-root');
    const project = tab === f.tab && truthy(L.get('project-switch-use-tabs'))
      ? (typeof currentProject === 'string' && currentProject ? currentProject : null) : tab.project;
    return { name: tab.name, project, selected, root, history: tab.buffers.map(ref) };
  });
  return { version: 1, source, selected: f.tabIndex, tabs };
}

function decode(text: string): Layout {
  const bad = () => signal('file-error', 'Invalid saved layout') as never;
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const offset = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const buffer = (v: unknown): v is BufferRef => object(v) && (v.kind === 'file' || v.kind === 'shared' || v.kind === 'buffer') && typeof v.name === 'string' && v.name.length > 0;
  const list = (v: unknown): v is BufferRef[] => Array.isArray(v) && v.every(buffer);
  const layout: unknown = JSON.parse(text);
  if (!object(layout) || layout.version !== 1 || (layout.source !== undefined && typeof layout.source !== 'string') ||
      !Array.isArray(layout.tabs) || !offset(layout.selected) || layout.selected >= layout.tabs.length) return bad();
  for (const t of layout.tabs) {
    if (!object(t) || (t.name !== undefined && typeof t.name !== 'string') ||
        (t.project != null && typeof t.project !== 'string') || !offset(t.selected) || !list(t.history)) return bad();
    let leaves = 0;
    const node = (v: unknown) => {
      if (!object(v)) return bad();
      if (v.split === 'h' || v.split === 'v') {
        if (!Array.isArray(v.children) || v.children.length < 2) return bad();
        for (const child of v.children) node(child);
      } else {
        if (!buffer(v.buffer) || !offset(v.point) || !offset(v.start) || !offset(v.hscroll) || !list(v.previous)) return bad();
        leaves++;
      }
    };
    node(t.root);
    if (t.selected >= leaves) return bad();
  }
  return layout as unknown as Layout;
}

async function install(layout: Layout) {
  const frame = E.frame || E.implicit, buffers = new Map<string, EdBuffer>(), warnings: string[] = [];
  const empty = (name: string) => Ed.getBufferCreate(L.call('generate-new-buffer-name', [name]) as string);
  const reopen = async (r: BufferRef) => {
    const key = JSON.stringify([r.kind, r.name]), seen = buffers.get(key);
    if (seen) return seen;
    let b: EdBuffer | null = null;
    let why = 'file does not exist';
    const name = r.kind === 'file' ? Ed.fileLabel(r.name) : r.name;
    try {
      if (r.kind === 'shared') {
        if (layout.source && layout.source !== source) why = 'different edwind connection';
        else if (Ed.sync.state !== 'online') why = 'edwind is not connected';
        else b = await Ed.sync.open(r.name, { create: false });
      } else if (r.kind === 'file') {
        if (!host.files || host.files.exists(r.name)) b = Ed.openLocalFile(name);
      } else {
        const existing = Ed.getBuffer(name);
        b = existing && !existing.file && !missing.has(existing) ? existing : empty(name);
      }
    } catch (e) { why = Ed.errorText(e); }
    if (!b) {
      b = empty(`${name} [unavailable]`);
      missing.set(b, r);
      warnings.push(`${name}: ${why}; opened an empty buffer`);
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
  if (frame !== E.implicit && !E.frames.includes(frame as EdFrame)) return;
  Ed.tabs.replace(frame, tabs, layout.selected);
  if (warnings.length) Ed.withFrame(frame, () => Ed.message(warnings.join('; ')));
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
  const text = get(nameKey(name));
  if (text === null) return signal('user-error', `No layout named ${name}`);
  await install(decode(text));
  return false;
});

async function start(connection?: string, restore = true) {
  source = connection;
  const key = connection ? 'session-edwind' : 'session-local';
  let ready = false;
  host.onSuspend(() => {
    if (ready && truthy(L.get('layout-restore-last-session')) && (E.frame || E.implicit).wroot) put(key, capture());
  });
  try {
    if (restore && truthy(L.get('layout-restore-last-session'))) {
      const text = get(key);
      if (text !== null) {
        const layout = decode(text);
        if (layout.source === source) await install(layout);
      }
    }
  } catch (e) { Ed.message(`Cannot restore last session: ${Ed.errorText(e)}`); Ed.scheduleRender(); }
  finally { ready = true; }
}
Ed.layouts = { start };
})();
