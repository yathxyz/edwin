/* Live layouts, not session files. A Scheme vector is a proposal, never a lease on a window. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const MAX_SIZE = 1024, MAX_DEPTH = 64;
const frame = () => E.frame ?? E.implicit;
const invalid = (message: string): never => L.signal('invalid-layout', message);
const large = (): never => L.signal('layout-limit', 'Too many tabs or windows, or too many nested splits');
const stale = (): never => L.signal('stale-layout', 'Frame layout changed before publication');
const index = (x: SchemeValue, length: number): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x < length;
function arity(args: SchemeValue[], name: string, n = 2) {
  if (args.length !== n) L.signal('wrong-number-of-arguments', name, args.length);
}
type Leaf = [EdWindow | false, EdBuffer, number, number, boolean, ...([] | [[number, EdBuffer[]]])];
type Branch = ['h' | 'v', Tree[]];
type Tree = Leaf | Branch;
type Tab = [number | false | SchemeSym, number, Tree, ...([] | [[string | false, string | false, EdBuffer[]]])];
const CLOSED = L.intern('closed'), CLOSE = L.intern('close'), REPLACE = L.intern('replace');
const branch = (n: Tree): n is Branch => typeof n[0] === 'string';
class Token { __print() { return '#<frame-layout-token>'; } }
interface Capture {
  frame: EdFrameState; limit: number; available: number; generation: number;
  stamp: unknown[]; windows: Map<EdWindow, EdTab>;
  remaining: number; closed?: { entry: EdFrameState['closedTabs'][number]; stamp: unknown[] };
  room?: { tabs: number; cols: number; rows: number };
}
const captures = new WeakMap<Token, Capture>();
function target(value: SchemeValue, allowMini = false) {
  if (!(value instanceof Token)) return L.signal('wrong-type-argument', 'Expected a frame layout token');
  const pin = captures.get(value);
  if (!pin || pin.frame !== frame() || pin.frame !== Ed.frameContext() || pin.generation !== Ed.inputGeneration()) return stale();
  if (!allowMini) Ed.tabs.requireIdle(pin.frame);
  return pin;
}
// Do not allocate a single result node (or flatten the tree) to decide an oversized capture.
function count(n: EdWindowNode, remaining: number, depth: number): number {
  if (remaining < 1 || depth > MAX_DEPTH) return large();
  if (n instanceof Ed.Window) return remaining - 1;
  if (n.children.length > remaining) return large();
  for (const child of n.children) remaining = count(child, remaining, depth + 1);
  return remaining;
}
// The private preorder stamp includes native identity AND shape (split children can change in place).
// Never validate against a vector previously returned to Scheme; even its nested leaves are writable.
function visitTab(tab: EdTab, focus: EdWindow | null | false, record: (v: unknown) => void) {
  function walk(n: EdWindowNode) {
    record(n);
    if (n instanceof Ed.Window) {
      record(n.buffer); record(n.buffer.ver); record(n === focus ? n.buffer.pt : n.pt);
      record(Ed.viewStart(n)); record(n.popup); record(n.dedicated);
    } else {
      record(n.dir); record(n.children.length);
      for (const child of n.children) walk(child);
    }
  }
  record(tab); record(tab.sel); walk(tab.wroot!);
}
function visitState(f: EdFrameState, record: (v: unknown) => void) {
  record(f.tabs.length); record(f.tabIndex);
  for (const tab of f.tabs) visitTab(tab, f === frame() && f.sel, record);
}
function checked(token: SchemeValue, allowMini = false) {
  const pin = target(token, allowMini);
  let i = 0;
  visitState(pin.frame, v => { if (pin.stamp[i++] !== v) stale(); });
  return pin;
}
function encodeTab(tab: EdTab, origin: Tab[0], focus: EdWindow | null | false, windows?: Map<EdWindow, EdTab>): Tab {
  let i = 0, selected = -1;
  const encode = (n: EdWindowNode): Tree => {
    if (!(n instanceof Ed.Window)) return [n.dir, n.children.map(encode)];
    windows?.set(n, tab);
    if (n === tab.sel) selected = i;
    i++;
    return [n, n.buffer, 1 + Ed.clampPoint(n.buffer, n === focus ? n.buffer.pt : n.pt), 1 + Ed.viewStart(n), n.popup];
  };
  const root = encode(tab.wroot!);
  return [origin, selected, root];
}
function capture(args: SchemeValue[]) {
  arity(args, 'frame-layout');
  const [arg, limit] = args;
  const f = arg === false && !E.frame ? E.implicit : arg instanceof Ed.Frame ? arg :
    L.signal('wrong-type-argument', 'Expected a live frame (#f only in a frameless editor)');
  if (f !== E.implicit && !Ed.frameLive(arg)) return stale();
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit)) return L.signal('wrong-type-argument', 'Expected an integer layout limit');
  if (limit < 1 || limit > MAX_SIZE) return large();
  let remaining = limit - f.tabs.length, activeSize = 0;
  for (const tab of f.tabs) {
    if (!tab.wroot) return invalid('Frame has no window tree');
    const after = count(tab.wroot, remaining, 0);
    if (tab === f.tab) activeSize = remaining - after;
    remaining = after;
  }
  const token = new Token(), stamp: unknown[] = [], windows = new Map<EdWindow, EdTab>();
  const focus = f === frame() && f.sel;
  const tabs = f.tabs.map((tab, origin) => encodeTab(tab, origin, focus, windows));
  visitState(f, v => stamp.push(v));
  captures.set(token, { frame: f, limit, remaining, available: remaining + activeSize, generation: Ed.inputGeneration(), stamp, windows });
  return [token, [1, f.tabIndex, tabs, false]];
}

L.D('%layout-closed-tab', 'TOKEN', 'Read the most recently closed tab and its original insertion index, or #f.', (args: SchemeValue[]) => {
  arity(args, '%layout-closed-tab', 1);
  const pin = checked(args[0]), entry = pin.frame.closedTabs.at(-1);
  if (!entry) return false;
  count(entry.tab.wroot!, pin.remaining - 1, 0);
  const stamp: unknown[] = [];
  visitTab(entry.tab, null, v => stamp.push(v));
  pin.closed = { entry, stamp };
  return [entry.index, encodeTab(entry.tab, CLOSED, null)];
});
class TabId { __print() { return '#<tab>'; } }
const tabIds = new WeakMap<EdTab, TabId>();
L.D('%layout-tab-id', 'TOKEN ORIGIN', 'Opaque identity of a tab, stable across moves.', (args: SchemeValue[]) => {
  arity(args, '%layout-tab-id');
  const pin = checked(args[0]), i = args[1];
  if (!index(i, pin.frame.tabs.length)) return invalid('Invalid tab index');
  const tab = pin.frame.tabs[i];
  let id = tabIds.get(tab);
  if (!id) tabIds.set(tab, id = new TabId());
  return id;
});
// The tab ID identifies its frame too. A temporary view owns neither the window
// (and its DOM) nor its buffer after kill; resolving it never searches by name.
class SavedView {
  readonly window: WeakRef<EdWindow>; readonly buffer: EdBufferHandle;
  readonly point: number; readonly start: number; readonly popup: boolean;
  constructor(w: EdWindow, selected: boolean) {
    this.window = new WeakRef(w); this.buffer = Ed.bufferHandle(w.buffer);
    this.point = Ed.clampPoint(w.buffer, selected ? w.buffer.pt : w.pt); this.start = Ed.viewStart(w); this.popup = w.popup;
  }
  __print() { return '#<saved-window-view>'; }
}
L.D('%layout-save-view', 'TOKEN WINDOW', 'Remember a window in the active tab without owning its lifetime.', (args: SchemeValue[]) => {
  arity(args, '%layout-save-view');
  const { frame: f, windows } = target(args[0]), w = args[1];
  if (!(w instanceof Ed.Window) || windows.get(w) !== f.tab || !Ed.bufferLive(w.buffer)) return invalid('Expected a live view');
  return new SavedView(w, w === f.sel);
});
L.D('%layout-resolve-view', 'TOKEN VIEW', 'Resolve a saved view against the active tab and current buffer bounds.', (args: SchemeValue[]) => {
  arity(args, '%layout-resolve-view');
  const { frame: f, windows } = target(args[0]), view = args[1];
  if (!(view instanceof SavedView)) return invalid('Expected a saved view');
  const w = view.window.deref(), b = view.buffer.source;
  if (!b || !Ed.bufferLive(b)) return invalid('Saved buffer is no longer live');
  return [w && windows.get(w) === f.tab ? w : false, b, 1 + Ed.clampPoint(b, view.point), 1 + Ed.clampPoint(b, view.start), view.popup];
});
function room(f: EdFrameState, tabs: number): [number, number] | false {
  if (!(f instanceof Ed.Frame)) return false;
  const bar = tabs > 1 || L.truthy(L.get('tab-bar-show-always'));
  if (f.backend) {
    const size = f.backend.size();
    return size && [size.cols, Math.max(0, size.rows - 1 - Number(size.rows >= 4 && bar))] || false;
  }
  const el = f.el('windows'), w = f.sel;
  if (!el) return false;
  if (!el.clientWidth || !el.clientHeight) return [0, 0];
  if (!w?.view) return false;
  const m = Ed.metrics(w), shown = f.tabs.length > 1 || L.truthy(L.get('tab-bar-show-always'));
  return [Math.floor(el.clientWidth / m.ch), Math.max(0, Math.floor(el.clientHeight / m.lh) + Number(shown) - Number(bar))];
}
// Match the integer divider edges used by redisplay. Only authenticated restores
// need this all-or-nothing check; ordinary tab edits need not measure the frame.
function fits(n: Tree, cols: number, rows: number): boolean {
  if (cols < 1 || rows < 2) return false;
  if (n.length !== 2) return true; // Decoder leaves can still have a diagnostic name in slot zero.
  const horizontal = n[0] === 'h', kids = n[1], len = kids.length, space = horizontal ? cols - len + 1 : rows;
  if (space < len * (horizontal ? 1 : 2)) return false;
  return kids.every((kid, i) => {
    const span = Math.floor(space * (i + 1) / len) - Math.floor(space * i / len);
    return fits(kid, horizontal ? span : cols, horizontal ? rows : span);
  });
}
function measureRoom(pin: Capture, tabs: number) {
  const size = room(pin.frame, tabs);
  if (size) pin.room = { tabs, cols: size[0], rows: size[1] };
  return size;
}
L.D('%layout-room', 'TOKEN TAB-COUNT', 'Room for panes in cells, or #f without a measured surface.', (args: SchemeValue[]) => {
  arity(args, '%layout-room');
  const pin = target(args[0]), tabs = args[1];
  if (!index(tabs, pin.limit + 1) || !tabs) return invalid('Invalid tab count');
  return measureRoom(pin, tabs);
});

function apply(args: SchemeValue[]) {
  arity(args, 'frame-layout-apply!');
  const [token, plan] = args, pin = checked(token), f = pin.frame;
  if (pin.room) {
    const size = room(f, pin.room.tabs);
    if (!size || size[0] !== pin.room.cols || size[1] !== pin.room.rows) return stale();
  }
  if (!Array.isArray(plan) || plan.length !== 4 || plan[0] !== 1) return invalid('Expected a version 1 layout plan');
  const [, active, tabs, receipt] = plan;
  if (!Array.isArray(tabs) || !index(active, tabs.length)) return invalid('Invalid active tab');
  let remaining = pin.limit - tabs.length;
  if (remaining < tabs.length) return large(); // Each tab needs at least one leaf.
  const kept = new Set<EdWindow>(), origins = new Set<EdTab>();
  const verify = Ed.layouts?.verifier(receipt, token); // Embedded frames omit persistent layouts.
  const liveSlot = (slots: SchemeValue[], i: number, b: SchemeValue): b is EdBuffer => {
    const live = b instanceof Ed.Buffer && Ed.bufferLive(b);
    verify?.(slots, i, b, live);
    return live;
  };
  const bufferList = (v: SchemeValue) => {
    if (!Array.isArray(v) || v.length > 20) return false;
    for (let i = 0; i < v.length; i++) if (!liveSlot(v, i, v[i])) return false;
    return true;
  };
  const label = (v: SchemeValue) => v === false || typeof v === 'string' && v.length <= 4096 && v.isWellFormed() && !/[\x00-\x1f\x7f-\x9f]/.test(v);
  const originTab = (v: SchemeValue) => v === false ? null : index(v, f.tabs.length) ? f.tabs[v] :
    v === CLOSED && pin.closed ? pin.closed.entry.tab : invalid('Invalid tab origin');
  let reopened = false;
  const seen = new Set<SchemeValue[]>();
  for (const spec of tabs) {
    if (!Array.isArray(spec) || (spec.length !== 3 && spec.length !== 4)) return invalid('Invalid tab');
    const [origin, selected, root, meta] = spec, tab = originTab(origin);
    if (spec.length === 4 && (origin !== false || !Array.isArray(meta) || meta.length !== 3 ||
        !label(meta[0]) || !label(meta[1]) || !bufferList(meta[2]))) return invalid('Invalid new tab metadata');
    if (origin === CLOSED) {
      const { entry, stamp } = pin.closed!;
      if (f.closedTabs.at(-1) !== entry || receipt !== false) return stale();
      let i = 0;
      visitTab(entry.tab, null, v => { if (stamp[i++] !== v) stale(); });
      reopened = true;
    }
    if (tab) {
      if (origins.has(tab)) return invalid('Repeated tab origin');
      origins.add(tab);
    }
    let leaves = 0;
    const check = (v: SchemeValue, old: EdWindowNode | null, depth: number) => {
      if (depth > MAX_DEPTH) return large();
      if (!Array.isArray(v) || seen.has(v)) return invalid('Expected a tree of distinct node vectors');
      seen.add(v);
      const fixed = origin === CLOSED || tab && Ed.tabs.isTransient(tab);
      if (v.length === 2) {
        const [dir, kids] = v;
        if ((dir !== 'h' && dir !== 'v') || !Array.isArray(kids) || kids.length < 2) return invalid('Invalid split');
        if (kids.length > remaining) return large();
        const split = old instanceof Ed.Split ? old : null;
        if (fixed && (!split || split.dir !== dir || split.children.length !== kids.length)) return invalid('Cannot rearrange linked panes');
        for (let k = 0; k < kids.length; k++) check(kids[k], split?.children[k] ?? null, depth + 1);
        return;
      }
      if (v.length !== 5 && v.length !== 6) return invalid('Invalid window');
      if (--remaining < 0) return large();
      leaves++;
      const [w, b, point, start, popup, view] = v;
      if (v.length === 6 && (w !== false || !Array.isArray(view) || view.length !== 2 ||
          !index(view[0], 0x40000001) || !bufferList(view[1]))) return invalid('Invalid new window metadata');
      if (!liveSlot(v, 0, b)) return invalid('Expected a live buffer handle');
      if (w !== false) {
        if (!(w instanceof Ed.Window) || (origin === CLOSED ? w !== old : pin.windows.get(w) !== tab) || kept.has(w)) return invalid('Invalid or repeated window handle');
        if (w.dedicated && w.buffer !== b) return L.signal('dedicated-window', 'Cannot rebind a dedicated window');
        kept.add(w);
      }
      if (fixed && (old !== w || w === false || w.buffer !== b)) return invalid('Cannot replace linked panes');
      if (origin === CLOSED && w instanceof Ed.Window && (point !== Ed.clampPoint(b, w.pt) + 1 || start !== Ed.viewStart(w) + 1 ||
          popup !== w.popup || (leaves - 1 === selected) !== (w === tab!.sel))) return invalid('Closed window changed');
      const gap = (p: SchemeValue): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p >= 1 && Ed.clampPoint(b, p - 1) === p - 1;
      if (!gap(point) || !gap(start) || typeof popup !== 'boolean') return invalid('Invalid window position or popup flag');
      Ed.wholeGap(b, start - 1);
    };
    check(root, tab?.wroot ?? null, 0);
    if (!index(selected, leaves)) return invalid('Invalid selected window');
    if (origin === CLOSED || spec === tabs[active] && Array.isArray(receipt)) {
      const size = room(f, tabs.length);
      if (size && !fits(root as Tree, ...size)) return L.signal('user-error', 'Not enough room to restore all panes');
    }
  }
  for (const w of pin.windows.keys()) if (w.dedicated && !kept.has(w)) return L.signal('dedicated-window', 'Cannot remove a dedicated window');
  const removed = f.tabs.filter(t => !origins.has(t)), closing = receipt === CLOSE, replacing = receipt === REPLACE || !!verify;
  if (closing && (removed.length !== 1 || origins.size !== tabs.length) || replacing && origins.size)
    return invalid('Invalid tab history operation');
  if (!closing && !replacing && removed.some(t => Ed.tabs.isTransient(t))) return invalid('Close linked panes with their owning command');
  if ((tabs as Tab[]).every(([i]) => i !== false && Ed.tabs.isTransient(originTab(i)!))) return invalid('Cannot remove the last normal tab');
  const parked = closing && !Ed.tabs.isTransient(removed[0]) ? removed[0] : null;
  const closeIndex = closing ? f.tabs.indexOf(removed[0]) : null;
  const commitHistory = receipt === false || closing || replacing ? null : Ed.tabs.historyCommit(receipt, token, f, tabs[active]);

  // All Scheme data and the history precondition have now been checked. Construct detached trees;
  // Split's constructor sets parent pointers, so give it no live children until the commit.
  const updates: [EdWindow, Leaf][] = [], parents: [EdWindowNode, EdSplit | null][] = [];
  const staged = (tabs as Tab[]).map(([origin, selected, root, meta]) => {
    const tab: EdTab = originTab(origin) ?? { wroot: null, sel: null, buffers: meta ? meta[2].slice() : [], winHistory: [], winFuture: [],
      name: meta?.[0] || undefined, project: meta?.[1] || undefined };
    let i = 0, sel!: EdWindow;
    function build(v: Tree, old: EdWindowNode | null): EdWindowNode {
      if (!branch(v)) {
        const w = v[0] || new Ed.Window(v[1]);
        if (i++ === selected) sel = w;
        updates.push([w, v]);
        return w;
      }
      const prior = old instanceof Ed.Split ? old : null;
      const kids = v[1].map((c, i) => build(c, prior?.children[i] ?? null));
      if (prior?.dir === v[0] && kids.length === prior.children.length && kids.every((c, i) => c === prior.children[i])) return prior;
      const split = new Ed.Split(v[0], []); split.children = kids;
      for (const c of kids) parents.push([c, split]);
      return split;
    }
    const tree = build(root, tab.wroot);
    parents.push([tree, null]);
    return { tab, tree, sel, oldBuffer: tab.sel?.buffer, meta };
  });
  const next = staged[active], previous = f.tab, oldWindow = f.sel;
  const projects = previous !== next.tab && L.truthy(L.get('project-switch-use-tabs'));
  if (projects) { const root = L.get('project-root'); previous.project = typeof root === 'string' && root ? root : null; }
  if (parked === previous && oldWindow) oldWindow.pt = oldWindow.buffer.pt;
  if (oldWindow !== next.sel && oldWindow && (kept.has(oldWindow) || parked === previous)) globalThis.EdCursors?.park(oldWindow);
  for (const [w, owner] of pin.windows) if (!kept.has(w) && origins.has(owner)) Ed.discardWindowState(w);
  for (const [w, [, b, point, start, popup, view]] of updates) {
    if (w.buffer !== b) {
      Ed.discardWindowState(w);
      Ed.searchPaint.delete(w); Ed.searchPreviewPaint.delete(w);
      w.prev = [w.buffer, ...w.prev.filter(x => x !== w.buffer)].slice(0, 20);
      w.start = 0; w._wrapStart = undefined; w._hs = 0;
    }
    w.buffer = b; w.pt = point - 1; Ed.restoreViewStart(w, start - 1); w.popup = popup;
    if (view) { w._hs = view[0]; w.prev = view[1].slice(); }
  }
  for (const [child, parent] of parents) child.parent = parent;
  for (const { tab, tree, sel, oldBuffer, meta } of staged) {
    if (!meta && oldBuffer !== sel.buffer)
      tab.buffers = [sel.buffer, ...tab.buffers.filter(b => b !== sel.buffer)].slice(0, 20);
    tab.wroot = tree; tab.sel = sel;
  }
  f.tabs = staged.map(t => t.tab); f.tabIndex = active;
  E.current = next.sel.buffer; E.isearch = null; f.restoreScroll = true; f.recenter = null;
  if (projects) L.set('project-root', next.tab.project || false);
  globalThis.EdCursors?.activate(next.sel);
  next.sel.buffer.pt = next.sel.pt;
  commitHistory?.(); captures.delete(token as Token);
  if (reopened) f.closedTabs.pop();
  if (removed.length) Ed.tabs.finishRemoval(f, removed, closeIndex, replacing);
  Ed.invalidateInputTarget();
  if (E.frame) Ed.frameEvent('point', E.frame, next.sel.buffer);
  Ed.notifySelectedBufferChange(f);
  Ed.scheduleRender(); Ed.notifyLayoutChange();
  return false;
}
Ed.frameLayouts = { target, checked, allFit(token, tabs) {
  const size = measureRoom(target(token), tabs.length);
  return !size || tabs.every(tab => fits(tab[2] as Tree, ...size));
} };
L.D('frame-layout', 'FRAME LIMIT', 'Read a bounded frame as #(TOKEN PLAN). LIMIT counts tabs and leaf windows.', capture);
L.D('frame-layout-apply!', 'TOKEN PLAN', 'Validate and publish a live layout in the owning frame. Never visits files.', apply);
})();
