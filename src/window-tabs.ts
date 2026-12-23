/* Tabs own window trees, points, winner stacks and buffer MRU; buffers themselves stay shared. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const { signal, truthy } = L;
const frame = () => E.frame || E.implicit;
const useProjects = () => truthy(L.get('project-switch-use-tabs'));
function projectRoot() { const p = L.get('project-root'); return typeof p === 'string' && p ? p : null; }
function rememberProject(tab: EdTab) { if (useProjects()) tab.project = projectRoot(); }
function setProject(tab: EdTab) { L.set('project-root', tab.project || false); }
L.defvar('tab-bar-show-always', false, 'Show the tab bar even when the frame has only one tab.');
L.defvar('project-switch-use-tabs', false, 'Switch projects in their own tabs, preserving each project’s windows.');

type Generated = { name: string; ver: number; held: boolean; snapshot: boolean };
const generated = new WeakMap<EdBuffer, Generated>();
function generatedIntact(b: EdBuffer, stamp: Generated) {
  return b.name === stamp.name && b.ver === stamp.ver && !b.modified && !b.file &&
    (!stamp.snapshot || b.readOnly && !b.shared && !b.excerpt && !b.excerptList && !b.restriction);
}
function snapshotIntact(b: EdBuffer) {
  const stamp = generated.get(b);
  return !!stamp?.snapshot && Ed.bufferLive(b) && generatedIntact(b, stamp);
}
function updateGenerated(b: EdBuffer, text: string) {
  const stamp = generated.get(b);
  const pristine = stamp && generatedIntact(b, stamp);
  if (stamp?.snapshot && (!pristine || !Ed.bufferLive(b))) signal('stale-view-stream', 'Comparison snapshot pane changed');
  b.text = text;
  Ed.clearEditLog(b);
  Ed.clearUndo(b);
  if (pristine) stamp.ver = b.ver;
}
function newGenerated(name: string, text?: string, snapshot = false) {
  let unique = name;
  for (let k = 2; Ed.getBuffer(unique); k++) unique = `${name}<${k}>`;
  const b = new Ed.Buffer(unique), stamp = { name: unique, ver: b.ver, held: true, snapshot: false };
  generated.set(b, stamp);
  if (text !== undefined) { updateGenerated(b, text); b.pt = 0; }
  if (snapshot) { stamp.snapshot = true; b.readOnly = true; }
  Ed.registerBuffer(b);
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  return { buffer: b, release(failed = false) { stamp.held = false; if (failed) collectGenerated(b); } };
}
function generatedOrphans(only?: EdBuffer) {
  const candidates = new Set<EdBuffer>();
  for (const b of only ? [only] : E.buffers) {
    const stamp = generated.get(b);
    if (stamp && !stamp.held && Ed.bufferLive(b) && b !== E.current && generatedIntact(b, stamp)) candidates.add(b);
  }
  if (!candidates.size) return candidates;
  const keepConfig = (config: EdWinConfig) => {
    if (config.dir) for (const child of config.children) keepConfig(child);
    else if (config.ref.source) candidates.delete(config.ref.source);
  };
  const keepTab = (tab: EdTab) => {
    for (const w of Ed.leaves(tab.wroot)) {
      candidates.delete(w.buffer);
      for (const b of w.prev) candidates.delete(b);
    }
    for (const b of tab.buffers) candidates.delete(b);
    for (const c of tab.winHistory) keepConfig(c);
    for (const c of tab.winFuture) keepConfig(c);
  };
  for (const f of [E.implicit, ...E.frames]) {
    for (const tab of f.tabs) keepTab(tab);
    for (const { tab } of f.closedTabs) keepTab(tab);
  }
  return candidates;
}
function collectGenerated(only?: EdBuffer) {
  for (const b of generatedOrphans(only)) {
    // A hook can adopt this buffer or a later candidate, in any frame or Winner tree.
    try { Ed.retireOwnedBuffer(b, () => generatedOrphans(b).has(b)); } catch (e) { Ed.reportError(e); }
  }
}

const transient = new WeakMap<EdTab, { previous: EdTab; dispose: () => void }>();
const isTransient = (tab: EdTab) => transient.has(tab);
const tabIndices = new WeakMap<object, Map<EdTab, number>>();
L.D('%layout-tab-predecessor', 'TOKEN ORIGIN', 'Read a comparison tab’s direct predecessor index (-1 if gone), or #f for a normal tab.', (args: SchemeValue[]) => {
  if (args.length !== 2) return signal('wrong-number-of-arguments', '%layout-tab-predecessor', args.length);
  const [token, origin] = args, { frame: f } = Ed.frameLayouts.target(token, true);
  if (typeof origin !== 'number' || !Number.isSafeInteger(origin) || origin < 0 || origin >= f.tabs.length)
    return signal('invalid-layout', 'Invalid tab origin');
  const link = transient.get(f.tabs[origin]);
  if (!link) return false;
  // A saved layout may ask about all tabs; index the bounded frame at most once per token.
  let indices = tabIndices.get(token as object);
  if (!indices) {
    indices = new Map();
    for (let i = 0; i < f.tabs.length; i++) indices.set(f.tabs[i], i);
    tabIndices.set(token as object, indices);
  }
  return indices.get(link.previous) ?? -1;
});

function openTransient(windows: EdWindow[], selected: number, name: string, dispose: () => void) {
  const f = frame(), previous = f.tab;
  requireIdle(f);
  const tab: EdTab = {
    wroot: new Ed.Split('h', windows), sel: windows[selected], buffers: windows.map(w => w.buffer),
    name, project: useProjects() ? projectRoot() : undefined, winHistory: [], winFuture: [],
  };
  transient.set(tab, { previous, dispose });
  f.tabs.splice(f.tabIndex + 1, 0, tab);
  select(f.tabIndex + 1, f);
  return tab;
}

function requireIdle(f: EdFrameState) {
  if (f.mini) signal('user-error', 'Finish or cancel the minibuffer before changing tabs or layouts');
}
function cancelClosedProject(project: string | null | undefined) {
  if (project && ![E.implicit, ...E.frames].some(f => f.tabs.some(tab => tab.project === project))) Ed.jobs.cancelOwner(project);
}


function label(tab: EdTab, project?: string | null) {
  const root = tab.project === undefined ? project : tab.project;
  return (tab.name || root?.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || tab.sel?.buffer.name || 'Tab')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}
function items(f: EdFrameState): EdTabItem[] {
  if (f.tabs.length === 1 && !truthy(L.get('tab-bar-show-always'))) return [];
  return f.tabs.map(tab => {
    const selected = tab === f.tab;
    return {
      tab, selected, label: label(tab, selected && f === frame() ? projectRoot() : null),
      modified: tab.buffers.some(b => b.modified) || Ed.leaves(tab.wroot).some(w => w.buffer.modified || w.prev.some(b => b.modified)),
    };
  });
}
function activate(f: EdFrameState, index: number) {
  f.tabIndex = index;
  f.restoreScroll = true;
  f.recenter = null;
  if (f === frame() && f.sel) {
    Ed.invalidateInputTarget();
    const w = f.sel, b = w.buffer;
    b.pt = Math.min(w.pt, b.rope.length);
    E.current = f.mini ? f.minibuf : b;
    globalThis.EdCursors?.activate(w);
    E.isearch = null;
    if (useProjects()) setProject(f.tab);
    if (E.frame) Ed.frameEvent('point', E.frame, b);
  }
  Ed.layouts?.changed();
  Ed.notifySelectedBufferChange(f);
  Ed.scheduleRender();
}
function select(index: number, f = frame()) {
  if (index === f.tabIndex) return;
  requireIdle(f);
  if (f.sel) { f.sel.pt = f.sel.buffer.pt; if (f === frame()) globalThis.EdCursors?.park(f.sel); }
  rememberProject(f.tab);
  activate(f, index);
}
let sweepQueued = false;
// The layout primitive has already published the new tree. Never discard parked editing state
// for a normal close: those exact windows may be reopened, with their cursors and jumps.
function finishRemoval(f: EdFrameState, removed: EdTab[], closeIndex: number | null, replacing: boolean) {
  const discard = (tab: EdTab) => { for (const w of Ed.leaves(tab.wroot)) Ed.discardWindowState(w); };
  let collect = closeIndex === null;
  if (replacing) {
    for (const { tab } of f.closedTabs) discard(tab);
    f.closedTabs.length = 0;
  }
  for (const tab of removed) {
    const temporary = transient.get(tab);
    if (temporary) {
      transient.delete(tab);
      if (closeIndex !== null) for (const other of f.tabs) {
        const link = transient.get(other);
        if (link?.previous === tab) link.previous = temporary.previous;
      }
      discard(tab);
      try { temporary.dispose(); } catch (e) { Ed.reportError(e); }
      collect = true;
    } else if (closeIndex === null) discard(tab);
    else {
      f.closedTabs.push({ tab, index: closeIndex });
      if (f.closedTabs.length > 20) { discard(f.closedTabs.shift()!.tab); collect = true; }
    }
    const project = tab.project;
    if (project) queueMicrotask(() => cancelClosedProject(project));
  }
  if (collect && !sweepQueued) {
    sweepQueued = true;
    queueMicrotask(() => { sweepQueued = false; collectGenerated(); });
  }
}
function switchProject(root: string | null) {
  const f = frame();
  requireIdle(f);
  if (!useProjects()) {
    const previous = projectRoot();
    f.tab.project = root;
    L.set('project-root', root || false);
    if (previous !== root) cancelClosedProject(previous);
    return false;
  }
  const active = f.tab, current = projectRoot();
  const index = f.tabs.findIndex(tab => (tab === active ? current : tab.project ?? null) === root);
  if (index < 0) { L.call('tab--new', [false, root || false]); return false; }
  if (index === f.tabIndex) active.project = current;
  else select(index, f);
  return true;
}
function frameSelected(old: EdFrameState, next: EdFrameState) {
  if (!useProjects()) return;
  rememberProject(old.tab);
  if (old === E.implicit && next.tab.project === undefined) next.tab.project = old.tab.project;
  setProject(next.tab);
}
function close(index: number) { L.call('tab-close', [index + 1]); }
function move(index: number) {
  const f = frame(), from = f.tabIndex;
  requireIdle(f);
  if (index === from) return;
  f.tabs.splice(index, 0, f.tabs.splice(from, 1)[0]);
  f.tabIndex = index;
  Ed.layouts?.changed();
  Ed.scheduleRender();
}
function tabIndex(n: SchemeValue): number {
  const count = frame().tabs.length;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > count)
    return signal('user-error', `Tab number must be an integer from 1 to ${count}`);
  return n - 1;
}
L.D('tab-count', '', 'Number of tabs in the current frame.', () => frame().tabs.length);
L.D('tab-position', '[NUMBER]', 'Current tab number, starting at 1. With NUMBER, select that tab and return its number.', ([n]: SchemeValue[]) => {
  if (n !== undefined) select(tabIndex(typeof n === 'string' && /^[+-]?\d+$/.test(n.trim()) ? Number(n) : n));
  return frame().tabIndex + 1;
});
L.D('%move-selected-tab!', 'POSITION', 'Place the selected tab at POSITION in the current frame.', ([n]: SchemeValue[]) => {
  move(tabIndex(n));
  return false;
});
L.D('%set-selected-tab-name!', 'NAME', 'Set the selected tab label to NAME, or clear it with #f.', ([name]: SchemeValue[]) => {
  if (typeof name !== 'string' && name !== false) return signal('wrong-type-argument', 'expected a string or #f', name);
  const f = frame();
  requireIdle(f);
  const label = typeof name === 'string' ? name : undefined;
  if (f.tab.name !== label) Ed.layouts?.changed();
  f.tab.name = label;
  Ed.scheduleRender();
  return false;
});
L.D('%call-with-tab-buffer', 'TOKEN FILE THEN', 'Call THEN with a generated buffer or the result of an explicit, non-displaying file visit.', (args: SchemeValue[]) => {
  if (args.length !== 3) return signal('wrong-number-of-arguments', '%call-with-tab-buffer', args.length);
  const [token, file, proc] = args, { frame: f, limit, windows } = Ed.frameLayouts.checked(token);
  if (f.tabs.length + windows.size + 2 > limit) return signal('layout-limit', 'No room for another tab');
  const then = L.toFn(proc);
  if (file === false) {
    const { buffer, release } = newGenerated('*untitled*');
    const failed = (e: unknown): never => { release(true); throw e; };
    try {
      const result = L.apply(then, [buffer]);
      if (result instanceof Promise) return result.then(v => { release(); return v; }, failed);
      release(); return result;
    } catch (e) { return failed(e); }
  }
  if (typeof file !== 'string') return signal('wrong-type-argument', 'Expected a file name or #f', file);
  const opened = Ed.visit(file, false);
  const show = (b: EdBuffer | null | false) => b ? L.apply(then, [b]) : false;
  return opened && 'then' in opened ? opened.then(b => { L.resetOps(); return show(b); }) : show(opened);
});

function click(tab: EdTab, button: number) {
  const f = frame(), index = f.tabs.indexOf(tab);
  if (f.mini || index < 0) return;
  if (button === 0) select(index, f);
  else if (button === 1) { try { L.resetOps(); close(index); } catch (e) { Ed.reportError(e); } }
  Ed.render();
}
const domKeys = new WeakMap<HTMLElement, string>();
function dom(f: EdFrame) {
  const entries = items(f);
  let bar = f.parts.tabs;
  if (!bar && !entries.length) return false;
  const windows = f.el('windows')!, doc = windows.ownerDocument;
  if (!bar) {
    Ed.host.page.addStyle('edwin-tab-bar-style', `
.ed-tab-bar { flex: none; display: flex; overflow-x: auto; align-items: stretch; background: var(--ed-ml-inactive, var(--panel)); color: var(--ed-fg, var(--fg)); }
.ed-tab-bar[hidden] { display: none; }
.ed-tab-bar button { flex: 0 0 auto; max-width: 28ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: inherit; color: inherit; background: transparent; border: 0; padding: 2px 1ch; }
.ed-tab-bar button[aria-selected=true] { background: var(--ed-ml-bg, var(--ml-bg, var(--panel))); font-weight: 700; box-shadow: inset 0 -2px var(--accent); }
`);
    bar = f.parts.tabs = doc.createElement('div');
    bar.className = 'ed-tab-bar'; bar.setAttribute('role', 'tablist'); bar.setAttribute('aria-label', 'Editor tabs');
    windows.before(bar);
    const down = (e: MouseEvent) => { if (e.button <= 1) e.preventDefault(); };
    const action = (e: MouseEvent) => {
      if (e.button > 1 || E.mini || f.mini) return;
      const button = (e.target as Element).closest('button');
      const tab = button && f.tabs[Number(button.dataset.tab)];
      if (!tab) return;
      e.preventDefault(); f.focus(); click(tab, e.button);
    };
    for (const [name, fn] of [['mousedown', down], ['click', action], ['auxclick', action]] as const) {
      bar.addEventListener(name, fn); f.listeners.push([bar, name, fn]);
    }
  }
  const changed = bar.hidden !== !entries.length;
  bar.hidden = !entries.length;
  const key = JSON.stringify(entries.map(({ label, selected, modified }) => [label, selected, modified]));
  if (domKeys.get(bar) === key) return changed;
  domKeys.set(bar, key);
  const buttons = entries.map(({ label, selected, modified }, i) => {
    const b = doc.createElement('button'); b.type = 'button'; b.dataset.tab = String(i);
    b.textContent = `${i + 1}${modified ? '*' : ''}: ${label}`;
    b.title = label; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(selected));
    return b;
  });
  bar.replaceChildren(...buttons);
  const selected = buttons[f.tabIndex];
  if (selected && (selected.offsetLeft < bar.scrollLeft || selected.offsetLeft + selected.offsetWidth > bar.scrollLeft + bar.clientWidth))
    bar.scrollLeft = selected.offsetLeft;
  return true;
}

/* The window stacks are private: looking at a branch only issues a receipt. The
   apply primitive stages its inverse and advances the stacks with the tree swap. */
interface HistoryReceipt {
  token: SchemeValue; tab: EdTab; entry: EdWinConfig; undo: boolean; selected: number; survivors: Map<number, EdWindow>;
}
const historyReceipts = new WeakMap<SchemeValue[], HistoryReceipt>();
function historyBuffer(n: Extract<EdWinConfig, { windowId: number }>, w: EdWindow | undefined, tab: EdTab) {
  const saved = n.ref.source;
  if (saved && Ed.bufferLive(saved)) return saved;
  if (w && Ed.bufferLive(w.buffer)) return w.buffer;
  const fallback = tab.sel!.buffer;
  return Ed.bufferLive(fallback) ? fallback : signal('invalid-layout', `Cannot restore killed buffer ${n.name}`);
}
function historyEntry(token: SchemeValue, direction: SchemeValue) {
  const { frame: f, available, windows } = Ed.frameLayouts.target(token);
  if (f !== frame()) return signal('stale-layout', 'Window history belongs to the active frame');
  const undo = direction === L.intern('undo');
  if (!undo && direction !== L.intern('redo')) return signal('wrong-type-argument', 'Expected undo or redo');
  const tab = f.tab, entry = (undo ? tab.winHistory : tab.winFuture).at(-1);
  if (!entry) return false;
  // The target may be larger or deeper than the captured tree. Count before
  // building even a children vector; AVAILABLE already excludes the other tabs.
  let leaves = 0, selected = 0;
  function measure(n: EdWinConfig, depth: number) {
    if (depth > 64) return signal('layout-limit', 'Window history tree is too deep');
    if (n.dir) {
      if (n.children.length > available - leaves) return signal('layout-limit', 'Too many windows in history');
      for (const child of n.children) measure(child, depth + 1);
    } else {
      if (n.sel) selected = leaves;
      if (++leaves > available) return signal('layout-limit', 'Too many windows in history');
    }
  }
  measure(entry, 0);
  // Resolve numeric identities against the bounded capture only. History itself
  // must not keep deleted windows (and their buffers, jumps and DOM) alive.
  const survivors = new Map<number, EdWindow>();
  for (const [w, owner] of windows) if (owner === tab) survivors.set(w.id, w);
  function encode(n: EdWinConfig): SchemeValue[] {
    if (n.dir) return [n.dir, n.children.map(encode)];
    const w = survivors.get(n.windowId);
    const b = historyBuffer(n, w, tab);
    return [w ?? false, b, Ed.clampPoint(b, n.pt) + 1, Ed.clampPoint(b, n.start) + 1, n.popup];
  }
  const root = encode(entry), receipt: SchemeValue[] = [];
  historyReceipts.set(receipt, { token, tab, entry, undo, selected, survivors });
  return [selected, root, receipt];
}
L.D('%layout-history-entry', 'TOKEN DIRECTION', 'Peek at the active tab’s undo or redo branch: #(SELECTED ROOT RECEIPT) or #f.', (args: SchemeValue[]) => {
  if (args.length !== 2) return signal('wrong-number-of-arguments', '%layout-history-entry expects TOKEN and DIRECTION');
  return historyEntry(args[0], args[1]);
});
/* The sizes of a window tree, apart from its windows, and a tree of the same shape given them. */
type Sizes = { dir?: undefined } | { dir: 'h' | 'v'; sizes?: number[]; children: Sizes[] };
class SavedSizes {
  readonly root: Sizes;
  constructor(root: Sizes) { this.root = root; }
  __print() { return '#<window-sizes>'; }
}
const sizesOf = (n: EdWindowNode): Sizes => n instanceof Ed.Window ? {} : { dir: n.dir, sizes: n.sizes, children: n.children.map(sizesOf) };
function setSizes(n: Sizes, node: EdWindowNode) {
  if (!n.dir || node instanceof Ed.Window) return;
  node.sizes = n.sizes;
  n.children.forEach((child, i) => setSizes(child, node.children[i]));
}
L.D('%window-sizes', '', 'The sizes of the windows of the active tab, for %set-window-sizes!.', () => new SavedSizes(sizesOf(frame().tab.wroot!)) as unknown as SchemeValue);
L.D('%set-window-sizes!', 'SIZES', 'Give the active tab, arranged as it was then, the sizes from %window-sizes.', ([saved]: SchemeValue[]) => {
  if (!((saved as unknown) instanceof SavedSizes)) return signal('wrong-type-argument', 'Expected window sizes, got', saved);
  setSizes((saved as unknown as SavedSizes).root, frame().tab.wroot!);
  Ed.scheduleRender();
  return false;
});
function historyCommit(receipt: SchemeValue, token: SchemeValue, f: EdFrameState, activeTabPlan: SchemeValue) {
  const r = Array.isArray(receipt) && historyReceipts.get(receipt);
  if (!r || r.token !== token) return signal('invalid-layout', 'Invalid window history receipt');
  const { survivors } = r;
  const tab = r.tab, from = r.undo ? tab.winHistory : tab.winFuture, into = r.undo ? tab.winFuture : tab.winHistory;
  if (tab !== f.tab || from.at(-1) !== r.entry) return signal('stale-layout', 'Window history changed');
  // The caller has validated the plan's shape and bounds. Compare its *values*
  // against the private entry, not against the mutable vector handed to Scheme.
  let skipped: Set<string> | undefined;
  function matches(n: EdWinConfig, node: SchemeValue): boolean {
    if (!Array.isArray(node)) return false;
    if (n.dir) {
      const kids = node[1];
      return node.length === 2 && node[0] === n.dir && Array.isArray(kids) && kids.length === n.children.length &&
        n.children.every((child, i) => matches(child, kids[i]));
    }
    const w = survivors.get(n.windowId), b = historyBuffer(n, w, tab);
    if (b !== n.ref.source) (skipped ??= new Set()).add(n.name);
    return node.length === 5 && node[0] === (w ?? false) && node[1] === b && node[2] === Ed.clampPoint(b, n.pt) + 1 &&
      node[3] === Ed.clampPoint(b, n.start) + 1 && node[4] === n.popup;
  }
  if (!Array.isArray(activeTabPlan) || activeTabPlan.length !== 3 || activeTabPlan[0] !== f.tabIndex || activeTabPlan[1] !== r.selected ||
      !matches(r.entry, activeTabPlan[2])) return signal('invalid-layout', 'Plan does not restore the specified window history entry');
  const inverse = Ed.winConfig(f);
  const notice = skipped && `Skipped killed buffer(s): ${[...skipped].join(', ')}`;
  return () => { setSizes(r.entry, tab.wroot!); into.push(inverse); from.pop(); if (notice) f.echo = notice; };
}

Ed.tabs = { items, dom, click, switchProject, frameSelected, finishRemoval, requireIdle, newGenerated, updateGenerated, collectGenerated,
  openTransient, isTransient, close, historyCommit, snapshotIntact };
})();
