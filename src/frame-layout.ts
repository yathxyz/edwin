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
function arity(args: SchemeValue[], name: string) {
  if (args.length !== 2) L.signal('wrong-number-of-arguments', name, args.length);
}
type Leaf = [EdWindow | false, EdBuffer, number, number, boolean];
type Branch = ['h' | 'v', Tree[]];
type Tree = Leaf | Branch;
type Tab = [number | false, number, Tree];
const branch = (n: Tree): n is Branch => typeof n[0] === 'string';
class Token { __print() { return '#<frame-layout-token>'; } }
interface Capture {
  frame: EdFrameState; limit: number; available: number; generation: number;
  stamp: unknown[]; windows: Map<EdWindow, EdTab>;
}
const captures = new WeakMap<Token, Capture>();
function target(value: SchemeValue) {
  if (!(value instanceof Token)) return L.signal('wrong-type-argument', 'Expected a frame layout token');
  const pin = captures.get(value);
  if (!pin || pin.frame !== frame() || pin.generation !== Ed.inputGeneration()) return stale();
  Ed.tabs.requireIdle(pin.frame);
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
function visitState(f: EdFrameState, record: (v: unknown) => void) {
  const focus = f === frame() && f.sel;
  function walk(n: EdWindowNode) {
    record(n);
    if (n instanceof Ed.Window) {
      record(n.buffer); record(n.buffer.ver); record(n === focus ? n.buffer.pt : n.pt);
      record(n.start); record(Ed.viewStart(n)); record(n.popup); record(n.dedicated);
    } else {
      record(n.dir); record(n.children.length);
      for (const child of n.children) walk(child);
    }
  }
  record(f.tabs.length); record(f.tabIndex);
  for (const tab of f.tabs) { record(tab); record(tab.sel); walk(tab.wroot!); }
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
  const tabs: Tab[] = f.tabs.map((tab, origin) => {
    let i = 0, selected = -1;
    const encode = (n: EdWindowNode): Tree => {
      if (!(n instanceof Ed.Window)) return [n.dir, n.children.map(encode)];
      windows.set(n, tab);
      if (n === tab.sel) selected = i;
      i++;
      return [n, n.buffer, 1 + (n === focus ? n.buffer.pt : n.pt), 1 + Ed.viewStart(n), n.popup];
    };
    const root = encode(tab.wroot!);
    return [origin, selected, root];
  });
  visitState(f, v => stamp.push(v));
  captures.set(token, { frame: f, limit, available: remaining + activeSize, generation: Ed.inputGeneration(), stamp, windows });
  return [token, [1, f.tabIndex, tabs, false]];
}

function apply(args: SchemeValue[]) {
  arity(args, 'frame-layout-apply!');
  const [token, plan] = args, pin = target(token), f = pin.frame;
  let si = 0;
  visitState(f, v => { if (pin.stamp[si++] !== v) stale(); });
  if (!Array.isArray(plan) || plan.length !== 4 || plan[0] !== 1) return invalid('Expected a version 1 layout plan');
  const [, active, tabs, receipt] = plan;
  if (!Array.isArray(tabs) || !index(active, tabs.length)) return invalid('Invalid active tab');
  let remaining = pin.limit - tabs.length;
  if (remaining < tabs.length) return large(); // Each tab needs at least one leaf.
  const live = new Set(E.buffers), kept = new Set<EdWindow>(), origins = new Set<EdTab>();
  const seen = new Set<SchemeValue[]>();
  for (const spec of tabs) {
    if (!Array.isArray(spec) || spec.length !== 3) return invalid('Invalid tab');
    const [origin, selected, root] = spec;
    const tab = origin === false ? null : index(origin, f.tabs.length) ? f.tabs[origin] : invalid('Invalid tab origin');
    if (tab) {
      if (origins.has(tab)) return invalid('Repeated tab origin');
      origins.add(tab);
    }
    let leaves = 0;
    const check = (v: SchemeValue, old: EdWindowNode | null, depth: number) => {
      if (depth > MAX_DEPTH) return large();
      if (!Array.isArray(v) || seen.has(v)) return invalid('Expected a tree of distinct node vectors');
      seen.add(v);
      const fixed = tab && Ed.tabs.isTransient(tab); // A linked comparison owns its panes.
      if (v.length === 2) {
        const [dir, kids] = v;
        if ((dir !== 'h' && dir !== 'v') || !Array.isArray(kids) || kids.length < 2) return invalid('Invalid split');
        if (kids.length > remaining) return large();
        const split = old instanceof Ed.Split ? old : null;
        if (fixed && (!split || split.dir !== dir || split.children.length !== kids.length)) return invalid('Cannot rearrange linked panes');
        for (let k = 0; k < kids.length; k++) check(kids[k], split?.children[k] ?? null, depth + 1);
        return;
      }
      if (v.length !== 5) return invalid('Invalid window');
      if (--remaining < 0) return large();
      leaves++;
      const [w, b, point, start, popup] = v;
      if (!(b instanceof Ed.Buffer) || !live.has(b)) return invalid('Expected a live buffer handle');
      if (w !== false) {
        if (!(w instanceof Ed.Window) || pin.windows.get(w) !== tab || kept.has(w)) return invalid('Invalid or repeated window handle');
        if (w.dedicated && w.buffer !== b) return L.signal('dedicated-window', 'Cannot rebind a dedicated window');
        kept.add(w);
      }
      if (fixed && (old !== w || w === false || w.buffer !== b)) return invalid('Cannot replace linked panes');
      const gap = (p: SchemeValue) => typeof p === 'number' && Number.isSafeInteger(p) && p >= 1 && Ed.clampPoint(b, p - 1) === p - 1;
      if (!gap(point) || !gap(start) || typeof popup !== 'boolean') return invalid('Invalid window position or popup flag');
    };
    check(root, tab?.wroot ?? null, 0);
    if (!index(selected, leaves)) return invalid('Invalid selected window');
  }
  for (const w of pin.windows.keys()) if (w.dedicated && !kept.has(w)) return L.signal('dedicated-window', 'Cannot remove a dedicated window');
  for (const tab of f.tabs) if (!origins.has(tab) && Ed.tabs.isTransient(tab)) return invalid('Close linked panes with their owning command');
  if ((tabs as Tab[]).every(([i]) => i !== false && Ed.tabs.isTransient(f.tabs[i]))) return invalid('Cannot remove the last normal tab');
  const commitHistory = receipt === false ? null : Ed.tabs.historyCommit(receipt, token, tabs[active]);

  // All Scheme data and the history precondition have now been checked. Construct detached trees;
  // Split's constructor sets parent pointers, so give it no live children until the commit.
  const updates: [EdWindow, Leaf][] = [], parents: [EdWindowNode, EdSplit | null][] = [];
  const staged = (tabs as Tab[]).map(([origin, selected, root]) => {
    const tab: EdTab = origin === false ? { wroot: null, sel: null, buffers: [], winHistory: [], winFuture: [] } : f.tabs[origin];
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
    return { tab, tree, sel, oldBuffer: tab.sel?.buffer };
  });
  const next = staged[active], previous = f.tab, oldWindow = f.sel;
  const projects = previous !== next.tab && L.truthy(L.get('project-switch-use-tabs'));
  if (projects) { const root = L.get('project-root'); previous.project = typeof root === 'string' && root ? root : null; }
  if (oldWindow !== next.sel && oldWindow && kept.has(oldWindow)) globalThis.EdCursors?.park(oldWindow);
  for (const w of pin.windows.keys()) if (!kept.has(w)) Ed.discardWindowState(w);
  for (const [w, [, b, point, start, popup]] of updates) {
    if (w.buffer !== b) {
      Ed.discardWindowState(w);
      Ed.searchPaint.delete(w); Ed.searchPreviewPaint.delete(w);
      w.prev = [w.buffer, ...w.prev.filter(x => x !== w.buffer)].slice(0, 20);
      w.start = 0; w._wrapStart = undefined; w._hs = 0;
    }
    w.buffer = b; w.pt = point - 1; Ed.restoreViewStart(w, start - 1); w.popup = popup;
  }
  for (const [child, parent] of parents) child.parent = parent;
  for (const { tab, tree, sel, oldBuffer } of staged) {
    if (oldBuffer !== sel.buffer)
      tab.buffers = [sel.buffer, ...tab.buffers.filter(b => b !== sel.buffer)].slice(0, 20);
    tab.wroot = tree; tab.sel = sel;
  }
  f.tabs = staged.map(t => t.tab); f.tabIndex = active;
  E.current = next.sel.buffer; E.isearch = null; f.restoreScroll = true; f.recenter = null;
  if (projects) L.set('project-root', next.tab.project || false);
  globalThis.EdCursors?.activate(next.sel);
  next.sel.buffer.pt = next.sel.pt;
  commitHistory?.(); captures.delete(token as Token);
  Ed.invalidateInputTarget();
  if (E.frame) Ed.frameEvent('point', E.frame, next.sel.buffer);
  Ed.scheduleRender(); Ed.notifyLayoutChange();
  return false;
}
Ed.frameLayouts = { target };
L.D('frame-layout', 'FRAME LIMIT', 'Read a bounded frame as #(TOKEN PLAN). LIMIT counts tabs and leaf windows.', capture);
L.D('frame-layout-apply!', 'TOKEN PLAN', 'Validate and publish a live layout in the owning frame. Never visits files.', apply);
})();
