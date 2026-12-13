/* Codec and storage for layout metadata. A reference describes a live buffer, never a request to visit a path. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L, host = Ed.host;
const { D, signal, truthy } = L;
L.defvar('layout-restore-last-session', false, 'Save the layout on exit and restore it on the next start without a file argument.');

type FileRef = { kind: 'file'; name: string } | { kind: 'shared'; name: string; source: string | null };
type BufferRef = FileRef | { kind: 'buffer'; name: string; id?: number } | { kind: 'excerpt'; name: string };
type Node = { split: 'h' | 'v'; children: Node[] } | {
  buffer: BufferRef; point: number; start: number; hscroll: number; previous: BufferRef[]; popup?: boolean;
};
interface Tab { name?: string; project?: string | null; selected: number; root: Node; history: BufferRef[] }
interface Layout { version: 1 | 2; source?: string; runtime?: string; selected: number; tabs: Tab[] }
let runtime: string | undefined; // Initialized at first save, never in the native startup snapshot.
let session: { source?: string; key: string; ready: boolean } | undefined;
const MAX_LAYOUT = 256 * 1024, MAX_TABS = 32, MAX_WINDOWS = 512, MAX_DEPTH = 16, MAX_HISTORY = 20;
function connection() {
  return session?.source ?? (host.kind === 'browser' && Ed.sync.started && typeof location !== 'undefined'
    ? host.browserConsoleOwner ?? location.origin : undefined);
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
const bad = (): never => signal('file-error', 'Invalid or oversized saved layout');
const invalid = (): never => signal('invalid-layout', 'Expected tabs and windows from this layout capture');
const index = (x: SchemeValue, length: number): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x < length;
function arity(args: SchemeValue[], n: number, who: string) {
  if (args.length !== n) signal('wrong-number-of-arguments', who, args.length);
}
const browserStore = () => host.pageStorage || host.storage;
const dir = () => host.dirs && host.files?.tree ? host.dirs.state + '/layouts' : null;
const prefix = 'edwin:layout:';
const named = 'layout-';
function get(key: string) {
  const root = dir();
  return root ? host.files!.readRegular(`${root}/${key}.json`, MAX_LAYOUT) : browserStore().get(prefix + key);
}
function put(key: string, data: Layout) {
  const text = JSON.stringify(data), root = dir();
  if (text.length > MAX_LAYOUT || byteLength(text, MAX_LAYOUT) > MAX_LAYOUT) bad();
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
  if (name === false && session) return session.key;
  if (typeof name !== 'string') return signal('user-error', 'A layout needs a name') as never;
  if (name.length > 240 || !name.isWellFormed()) return signal('user-error', 'Invalid layout name') as never;
  const label = name.trim();
  if (!label) return signal('user-error', 'A layout needs a name') as never;
  const key = named + encodeURIComponent(label);
  if (key.length > 240) return signal('user-error', 'Layout name is too long') as never;
  return key;
}
function save(args: SchemeValue[]) {
  arity(args, 4, '%saved-layout-write!');
  const [name, token, active, specs] = args, key = nameKey(name), { frame: f } = Ed.frameLayouts.checked(token, true);
  if (!Array.isArray(specs) || specs.length > MAX_TABS || !index(active, specs.length)) return invalid();
  const source = connection(), seen = new Set<EdTab>();
  let windows = 0, chars = 0;
  const ref = (b: EdBuffer): BufferRef => {
    const r: BufferRef = b.excerpt || b.excerptList ? { kind: 'excerpt', name: b.name } :
      b.shared ? { kind: 'shared', name: String(b.id), source: b.sync?.owner ?? null } :
      b.file ? { kind: 'file', name: b.file } : { kind: 'buffer', name: b.name, ...(typeof b.id === 'number' ? { id: b.id } : {}) };
    chars += r.name.length + (r.kind === 'shared' ? r.source?.length ?? 0 : 0);
    if (chars > MAX_LAYOUT) bad();
    return r;
  };
  const tabs = specs.map(spec => {
    if (!Array.isArray(spec) || spec.length !== 3 || !index(spec[0], f.tabs.length)) return invalid();
    const t = f.tabs[spec[0]];
    if (seen.has(t) || Ed.tabs.isTransient(t)) return invalid();
    seen.add(t);
    let leaves = 0;
    function encode(v: SchemeValue, n: EdWindowNode, depth: number): Node {
      if (!Array.isArray(v) || depth > MAX_DEPTH) return invalid();
      if (!(n instanceof Ed.Window)) {
        const [dir, kids] = v;
        if (v.length !== 2 || dir !== n.dir || !Array.isArray(kids) || kids.length !== n.children.length) return invalid();
        return { split: n.dir, children: kids.map((c, i) => encode(c, n.children[i], depth + 1)) };
      }
      if (++windows > MAX_WINDOWS) return bad();
      const [w, b, point, start, popup] = v;
      if (v.length !== 5 || w !== n || b !== n.buffer || typeof point !== 'number' || typeof start !== 'number' ||
          point !== 1 + Ed.clampPoint(n.buffer, n === f.sel ? n.buffer.pt : n.pt) || start !== 1 + Ed.viewStart(n) || popup !== n.popup) return invalid();
      leaves++;
      return { buffer: ref(n.buffer), point: point - 1, start: start - 1, hscroll: n._hs || 0,
        previous: n.prev.map(ref), ...(popup ? { popup: true } : {}) };
    }
    const root = encode(spec[2], t.wroot!, 0);
    if (!index(spec[1], leaves)) return invalid();
    const project = t === f.tab && truthy(L.get('project-switch-use-tabs')) ? L.get('project-root') : t.project;
    return { selected: spec[1], root, name: t.name, project: typeof project === 'string' && project || null, history: t.buffers.map(ref) };
  });
  runtime ??= typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  const layout: Layout = { version: 2, source, runtime, selected: active, tabs };
  validate(layout);
  put(key, layout);
  if (name !== false) layoutChanged();
  return false;
}

function validate(layout: unknown): Layout {
  const shape = (v: unknown, keys: string[]): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k));
  const string = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096 &&
    !/[\x00-\x1f\x7f-\x9f]/.test(v) && v.isWellFormed();
  const offset = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0x40000000;
  if (!shape(layout, ['version', 'source', 'runtime', 'selected', 'tabs']) || (layout.version !== 1 && layout.version !== 2) ||
      (layout.runtime !== undefined && (layout.version !== 2 || !string(layout.runtime))) ||
      (layout.source !== undefined && !string(layout.source)) || !Array.isArray(layout.tabs) || layout.tabs.length > MAX_TABS ||
      !offset(layout.selected) || layout.selected >= layout.tabs.length) return bad();
  const version = layout.version, source = layout.source;
  const buffer = (v: unknown) => {
    if (!shape(v, ['kind', 'name', 'source', 'id']) || !string(v.name) ||
        ('id' in v && (v.kind !== 'buffer' || !layout.runtime || typeof v.id !== 'number' || !Number.isSafeInteger(v.id) || v.id < 1))) return bad();
    if (v.kind === 'shared') {
      if (version === 1) {
        if ('source' in v) return bad();
        v.source = source ?? null;
      } else if (v.source !== null && !string(v.source)) return bad();
    } else if ((v.kind !== 'file' && v.kind !== 'buffer' && v.kind !== 'excerpt') || 'source' in v) return bad();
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
        if (!shape(v, ['buffer', 'point', 'start', 'hscroll', 'previous', 'popup']) ||
            (v.popup !== undefined && typeof v.popup !== 'boolean') ||
            !offset(v.point) || !offset(v.start) || !offset(v.hscroll) || ++windows > MAX_WINDOWS) return bad();
        buffer(v.buffer);
        list(v.previous);
      }
    };
    node(t.root, 0);
    if (t.selected >= windows - first) return bad();
    list(t.history);
  }
  return layout as unknown as Layout;
}

// Legacy names have no durable identity. Pin associations only for the lifetime of a restore picker.
const picked = new WeakMap<EdLayoutTarget, WeakMap<EdBuffer, string>>();
D('%saved-layout-pin-names!', 'TOKEN', 'Remember live private names before asking which layout to restore.', (args: SchemeValue[]) => {
  arity(args, 1, '%saved-layout-pin-names!');
  const pin = Ed.frameLayouts.target(args[0]);
  if (!picked.has(pin)) {
    const names = new WeakMap<EdBuffer, string>();
    for (const b of E.buffers) if (!b.shared && !b.file && !b.excerpt && !b.excerptList) names.set(b, b.name);
    picked.set(pin, names);
  }
  return false;
});

function identifies(r: BufferRef, b: EdBuffer) {
  if (b.excerpt || b.excerptList) return false;
  if (r.kind === 'shared') return b.shared && r.source !== null && b.sync?.owner === r.source &&
    b.id === r.name && (b.sver ?? -1) >= 0 && Ed.sync.buffers.get(r.name) === b;
  return !b.shared && (r.kind === 'file' ? b.file === r.name :
    r.kind === 'buffer' && !b.file && (r.id !== undefined ? b.id === r.id : b.name === r.name));
}
class SavedRefs {
  __print() { return '#<saved-layout-references>'; }
  token: SchemeValue;
  constructor(token: SchemeValue) { this.token = token; }
  slots = new WeakMap<SchemeValue[], [EdBuffer, BufferRef][]>();
  check: EdSavedRefCheck = (slots, i, b, live) => {
    const fact = this.slots.get(slots)?.[i];
    if (!fact || fact[0] !== b) return invalid();
    if (!live || !identifies(fact[1], fact[0])) signal('stale-layout', `Saved buffer identity changed: ${fact[1].name}`);
  };
}
function verifier(receipt: SchemeValue, token: SchemeValue) {
  if (!(receipt instanceof SavedRefs)) return undefined;
  if (receipt.token !== token) return invalid();
  return receipt.check;
}

// Return candidate facts, not a plan to install. Index the live editor once. In particular,
// basename equality, a disk entry, or a stale/disconnected owner's id is not a buffer identity.
function load(args: SchemeValue[]) {
  arity(args, 2, '%saved-layout-read');
  const [name, token] = args, key = nameKey(name);
  const pin = Ed.frameLayouts.target(token);
  const primary = get(key), text = primary ?? (name === false && session?.source ? get('session-edwind') : null);
  if (text === null) return name === false ? false : signal('user-error', `No layout named ${name}`);
  if (text.length > MAX_LAYOUT || byteLength(text, MAX_LAYOUT) > MAX_LAYOUT) return bad();
  let json: unknown;
  try { json = JSON.parse(text); } catch { return bad(); }
  const layout = validate(json), source = connection();
  if (name === false && layout.source !== source) return primary === null ? false : signal('file-error', 'Saved session belongs to a different owner');
  const sameRuntime = runtime !== undefined && layout.runtime === runtime;
  const privateBuffers = new Map<number | string, EdBuffer>(), files = new Map<string, EdBuffer>(), names = picked.get(pin);
  for (const b of E.buffers) {
    if (b.excerpt || b.excerptList || b.shared) continue;
    if (b.file) files.set(b.file, b);
    else {
      if (!names || names.get(b) === b.name) privateBuffers.set(b.name, b);
      if (sameRuntime && typeof b.id === 'number') privateBuffers.set(b.id, b);
    }
  }
  const receipt = new SavedRefs(token);
  const resolve = (r: BufferRef) => {
    if (r.kind === 'buffer') return privateBuffers.get(r.id ?? r.name);
    if (r.kind === 'file') return files.get(r.name);
    const b = r.kind === 'shared' && Ed.sync.buffers.get(r.name);
    return b && Ed.bufferLive(b) && identifies(r, b) ? b : undefined;
  };
  const missingHistory = new Set<string>();
  const history = (refs: BufferRef[]) => {
    if (!refs.length) return [];
    const buffers: EdBuffer[] = [], facts: [EdBuffer, BufferRef][] = [];
    for (const ref of refs) {
      const b = resolve(ref);
      if (b) { buffers.push(b); facts.push([b, ref]); } else missingHistory.add(ref.name);
    }
    if (facts.length) receipt.slots.set(buffers, facts);
    return buffers;
  };
  let missingLeaves = false;
  const leaves: SchemeValue[][] = [];
  const tabs = layout.tabs.map((t): SchemeValue[] => {
    let i = 0, selected: SchemeValue = false;
    function node(n: Node): SchemeValue[] {
      if ('split' in n) return [n.split, n.children.map(node)];
      const b = resolve(n.buffer);
      if (!b) missingLeaves = true;
      const leaf = [n.buffer.name, b || false, b ? 1 + Ed.clampPoint(b, n.point) : 1,
        b ? 1 + Ed.clampPoint(b, n.start) : 1, n.popup ?? false, [n.hscroll, history(n.previous)]];
      leaves.push(leaf);
      if (b) receipt.slots.set(leaf, [[b, n.buffer]]);
      if (i++ === t.selected) selected = leaf;
      return leaf;
    }
    const root = node(t.root);
    return [false, selected, root, [t.name || false, t.project || false, history(t.history)]];
  });
  // The checked decoder already holds the entire candidate. When every pane
  // resolves and fits, Scheme can publish it without walking it a second time.
  const intact = !missingLeaves && Ed.frameLayouts.allFit(token, tabs);
  if (intact) {
    for (const leaf of leaves) leaf[0] = false;
    tabs.forEach((tab, i) => { tab[1] = layout.tabs[i].selected; });
  }
  return [layout.selected, tabs, Array.from(missingHistory), missingLeaves, receipt, intact];
}
D('%saved-layout-names', '', 'Names of stored layouts.', (args: SchemeValue[]) => { arity(args, 0, '%saved-layout-names'); return names(); });
D('%saved-layout-read', 'NAME TOKEN', 'Decode metadata and resolve live buffer identities in bulk. #f requests the current session.', load);
D('%saved-layout-write!', 'NAME TOKEN ACTIVE TABS', 'Store captured normal tabs. #f denotes the current session.', save);

/* Reversible, case-insensitive-filesystem-safe key. Chunks keep each path component short. */
function sessionKey(source?: string) {
  if (!source) return 'session-local';
  let hex = '';
  for (const byte of new TextEncoder().encode(source)) hex += byte.toString(16).padStart(2, '0');
  return `sessions/${hex.match(/.{1,96}/g)!.join('/')}/session`;
}
function layoutChanged() { if (session) session.ready = true; }
async function start(source?: string, restore = true) {
  const active = { source, key: sessionKey(source), ready: false };
  if (!session) host.onSuspend(() => {
    if (session?.ready && truthy(L.get('layout-restore-last-session')) && (E.frame || E.implicit).wroot) {
      try { L.resetOps(); L.call('saved-layout--save', [false]); }
      catch (e) { Ed.message(`Cannot save last session: ${Ed.errorText(e)}`); }
    }
  });
  session = active;

  try {
    if (restore && truthy(L.get('layout-restore-last-session'))) {
      L.resetOps();
      const restored = truthy(L.call('saved-layout--restore', [false]));
      active.ready = true; // Includes "no saved session".
      return restored;
    }
    active.ready = true;
  } catch (e) {
    // Keep existing state until a user layout change or an explicit save supersedes it.
    active.ready = false;
    Ed.message(`Cannot restore last session: ${Ed.errorText(e)}`); Ed.scheduleRender();
  }
  return false;
}
Ed.layouts = { start, changed: layoutChanged, verifier };
})();
