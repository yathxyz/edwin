/* A cursor set belongs to a window. Its inactive points and marks use the same
   markers as the rest of the editor, including when a replica receives edits. */
interface EdCursorPosition {
  pt: number;
  mark: number | null;
  markActive: boolean;
  visual: EdBuffer['visual'];
}
interface EdCursorSnapshot {
  window: number;
  positions: (EdCursorPosition & { id?: number })[];
}
interface EdSnap { cursors?: EdCursorSnapshot }
interface EdHooks { finishCursorUndo?: (b: EdBuffer, before: EdSnap) => void }
interface EdCursorApi {
  overlays(w: EdWindow): EdCursorPosition[];
  primaryRegion(w: EdWindow): EdCursorPosition | null | undefined;
  count(w: EdWindow): number;
  toggle(w: EdWindow, pos: number): void;
  discard(w: EdWindow): void;
  park(w: EdWindow | null): void;
  activate(w: EdWindow | null): void;
  pointMoved(w: EdWindow, pt: number): void;
  edited(b: EdBuffer, ops?: EdAppliedOp[]): void;
  snapshot(b: EdBuffer, window?: number): EdCursorSnapshot | undefined;
  restore(b: EdBuffer, snap: EdCursorSnapshot): void;
  run(def: SchemeValue, b: EdBuffer, invoke: () => Promise<SchemeValue>): Promise<SchemeValue>;
  cancel(): boolean;
  single(): void;
  recordPrompt(value: string): void;
  readPrompt(): string;
  record(key: string): void;
  read(): string | undefined;
  secondary(): boolean;
}
declare var EdCursors: EdCursorApi | undefined;
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const { intern, signal, CMD, D } = L;

type Local = Pick<EdState, 'killRing' | 'killIdx' | 'registers' | 'ins' | 'goalCol' | 'goalX'> & {
  lastVisual: EdBuffer['lastVisual'];
};
interface Cursor {
  id: number;
  pt: EdMarker;
  mark: EdMarker | null;
  active: boolean;
  visual: EdBuffer['visual'];
  local?: Local;
}
interface SetOfCursors {
  b: EdBuffer;
  extras: Cursor[];
  parked?: Cursor;
  match?: { needle: string; word: boolean; last: Cursor | null };
}
const sets = new WeakMap<EdWindow, SetOfCursors>();
const owners = new WeakMap<EdBuffer, Set<EdWindow>>();
let cursorId = 0;
const selected = () => (E.frame ?? E.implicit).sel;
function currentWindow() {
  const w = selected();
  if (!w || w.buffer !== E.current || E.mini) signal('user-error', 'No editing window for the current buffer');
  return w!;
}
function get(w: EdWindow) {
  const s = sets.get(w);
  if (s && s.b !== w.buffer) { discard(w); return undefined; }
  return s;
}
function ensure(w: EdWindow) {
  let s = get(w);
  if (!s) {
    s = { b: w.buffer, extras: [] }; sets.set(w, s);
    let ws = owners.get(w.buffer);
    if (!ws) owners.set(w.buffer, ws = new Set());
    ws.add(w);
  }
  return s;
}
function make(b: EdBuffer, p: EdCursorPosition, id = ++cursorId): Cursor {
  return { id, pt: b.marker(p.pt, 'after'), mark: p.mark === null ? null : b.marker(p.mark),
    active: p.markActive, visual: p.visual };
}
function release(c: Cursor) { c.pt.release(); c.mark?.release(); }
function discard(w: EdWindow) {
  const s = sets.get(w);
  if (!s) return;
  for (const c of s.extras) release(c);
  if (s.parked) release(s.parked);
  sets.delete(w); owners.get(s.b)?.delete(w);
}
function readPosition(b: EdBuffer): EdCursorPosition {
  return { pt: b.pt, mark: b.mark, markActive: b.markActive, visual: b.visual };
}
function position(c: Cursor): EdCursorPosition {
  return { pt: c.pt.pos!, mark: c.mark?.pos ?? null, markActive: c.active, visual: c.visual };
}
function main(w: EdWindow, s = get(w)): EdCursorPosition {
  return s?.parked ? position(s.parked) : w === selected() ? readPosition(w.buffer)
    : { pt: w.pt, mark: null, markActive: false, visual: null };
}
function place(b: EdBuffer, p: EdCursorPosition) {
  b.pt = p.pt; b.mark = p.mark; b.markActive = p.markActive; b.visual = p.visual;
}
function park(w: EdWindow | null) {
  if (!w) return;
  const s = get(w) ?? (owners.get(w.buffer)?.size ? ensure(w) : undefined);
  if (s && !s.parked) s.parked = make(s.b, readPosition(s.b));
}
function activate(w: EdWindow | null) {
  if (!w || w !== selected()) return;
  const s = get(w);
  if (s?.parked) {
    place(s.b, position(s.parked)); release(s.parked); s.parked = undefined;
    if (s.b.evilState === 'visual' && !s.b.visual) s.b.evilState = 'normal';
    else if (s.b.visual) s.b.evilState = 'visual';
  } else if (owners.get(w.buffer)?.size && !s) {
    // The buffer's current mark may have belonged to a different window.
    w.buffer.mark = null; w.buffer.markActive = false; w.buffer.visual = null;
    if (w.buffer.evilState === 'visual') w.buffer.evilState = 'normal';
  }
}
function pointMoved(w: EdWindow, pt: number) {
  const s = get(w);
  if (s?.parked) s.parked.pt.pos = pt;
  if (s && pass?.w !== w) normalize(w, s);
}
function store(c: Cursor, p: EdCursorPosition) {
  c.pt.pos = p.pt;
  if (p.mark === null) { c.mark?.release(); c.mark = null; }
  else if (c.mark) c.mark.pos = p.mark;
  else c.mark = c.pt.buffer!.marker(p.mark);
  c.active = p.markActive; c.visual = p.visual;
}
function setMain(w: EdWindow, s: SetOfCursors, p: EdCursorPosition) {
  if (s.parked) { store(s.parked, p); w.pt = p.pt; }
  else place(s.b, p);
}
function bounds(b: EdBuffer, p: EdCursorPosition): [number, number] {
  if (p.mark === null || !p.markActive) return [p.pt, p.pt];
  const lo = Math.min(p.pt, p.mark), hi = Math.max(p.pt, p.mark);
  if (p.visual === 'line') return [Ed.bol(b.rope, lo), Math.min(b.rope.length, Ed.eol(b.rope, hi) + 1)];
  return [lo, p.visual ? Math.min(b.rope.length, hi + 1) : hi];
}
function remove(s: SetOfCursors, c: Cursor) {
  s.extras.splice(s.extras.indexOf(c), 1); release(c);
  if (s.match?.last === c) s.match.last = null;
}
/* Merge intersections, not merely touching exclusive regions. A group containing
   the main cursor keeps it and its selection direction. */
function normalize(w: EdWindow, s = get(w)) {
  if (!s?.extras.length) return;
  const points = [null, ...s.extras].map(c => {
    const p = c ? position(c) : main(w, s), [lo, hi] = bounds(s.b, p);
    return { c, p, lo, hi };
  }).sort((a, b) => a.lo - b.lo || b.hi - a.hi);
  const removed = new Set<Cursor>();
  let first = points[0], lo = first.lo, hi = first.hi, merged = false;
  const finish = () => {
    if (!merged || lo === hi) return;
    const p = first.p;
    // A merged block/line selection is represented by its characterwise union.
    const visual = p.visual ? 'char' : null, end = visual ? Math.max(lo, hi - 1) : hi;
    const backward = p.mark !== null && p.pt < p.mark;
    const next = { pt: backward ? lo : end, mark: backward ? end : lo, markActive: true, visual } satisfies EdCursorPosition;
    if (first.c) store(first.c, next); else setMain(w, s, next);
  };
  for (let i = 1; i < points.length; i++) {
    const next = points[i];
    if (next.lo < hi || next.p.pt === first.p.pt) {
      if (next.c) removed.add(next.c);
      else { removed.add(first.c!); first = next; }
      hi = Math.max(hi, next.hi); merged = true;
    } else {
      finish(); first = next; lo = next.lo; hi = next.hi; merged = false;
    }
  }
  finish();
  if (removed.size) {
    for (const c of removed) release(c);
    s.extras = s.extras.filter(c => !removed.has(c));
    if (s.match?.last && removed.has(s.match.last)) s.match.last = null;
  }
}
function edited(b: EdBuffer, ops?: EdAppliedOp[]) {
  const ws = owners.get(b);
  if (!ws?.size) return;
  if (pass?.w.buffer === b && !pass.deleted && ops?.some(op => op[1].length)) pass.deleted = true;
  if (ws.size === 1 && pass && ws.has(pass.w)) return;
  const live = new Set(Ed.allWindows());
  for (const w of ws) {
    if (!live.has(w) || w.buffer !== b) discard(w);
    else if (pass?.w !== w) normalize(w);
  }
}
function snapshot(b: EdBuffer, window?: number) {
  const w = selected(), s = w && get(w);
  if (!w || w.buffer !== b || (window === undefined ? !s?.extras.length : w.id !== window)) return undefined;
  return { window: w.id, positions: [readPosition(b), ...(s?.extras.map(c => ({ ...position(c), id: c.id })) ?? [])] };
}
function restore(b: EdBuffer, snap: EdCursorSnapshot) {
  const w = Ed.allWindows().find(w => w.id === snap.window && w.buffer === b);
  if (!w) return;
  const locals = new Map(get(w)?.extras.map(c => [c.id, c.local]));
  discard(w);
  const s = ensure(w), clamp = (p: number) => Math.min(Math.max(p, 0), b.rope.length);
  const [p, ...rest] = snap.positions.map(p => ({ ...p, pt: clamp(p.pt), mark: p.mark === null ? null : clamp(p.mark) }));
  // Undo in Normal state must not re-enter Insert or a pending operator.
  if (w === selected()) {
    place(b, p);
    if (p.visual && !Ed.hooks.inSession?.(b)) b.evilState = 'visual';
    else if (b.evilState === 'visual' && !p.visual) b.evilState = 'normal';
  } else { s.parked = make(b, p); w.pt = p.pt; }
  s.extras = rest.map(p => { const c = make(b, p, p.id); c.local = locals.get(c.id); return c; });
  normalize(w, s);
  Ed.scheduleRender();
}

/* Read the user's motion/text-object keys once, but recompute interactive arguments
   at each point. Replayed keys never go through recording or the live input queue. */
interface Pass {
  w: EdWindow; keys: string[]; index: number; secondary: boolean; single: boolean;
  deleted: boolean;
  prompts: string[]; promptIndex: number;
}
let pass: Pass | null = null;
const secondary = () => pass?.secondary === true;
function record(k: string) { if (pass && !pass.secondary && !pass.single && !E.mini) pass.keys.push(k); }
function read() {
  if (!pass?.secondary) return undefined;
  if (pass.index === pass.keys.length) return Ed.quietQuit();
  return pass.keys[pass.index++];
}
function local(b: EdBuffer): Local {
  return { killRing: E.killRing, killIdx: E.killIdx, registers: E.registers, ins: E.ins,
    goalCol: E.goalCol, goalX: E.goalX, lastVisual: b.lastVisual };
}
function use(b: EdBuffer, d: Local) {
  E.killRing = d.killRing; E.killIdx = d.killIdx; E.registers = d.registers; E.ins = d.ins;
  E.goalCol = d.goalCol; E.goalX = d.goalX; b.lastVisual = d.lastVisual;
}
function copyLocal(d: Local): Local {
  return { ...d, killRing: d.killRing.slice(), registers: { ...d.registers }, goalCol: null, goalX: null,
    ins: d.ins && { ...d.ins, block: null, replaced: d.ins.replaced.slice() } };
}
function invokeResult(b: EdBuffer, wasActive: boolean, ver: number) {
  if (!E.keepMark && wasActive && !b.visual && Ed.changedSince(b, ver)) b.markActive = false;
}
function each(w: EdWindow, s: SetOfCursors, invoke: () => SchemeValue, command: boolean): SchemeValue {
  normalize(w, s);
  if (!s.extras.length || pass) return invoke();
  const b = s.b, batch: Pass = { w, keys: [], index: 0, secondary: false, single: false, deleted: false, prompts: [], promptIndex: 0 };
  const startState = b.evilState, startPrefix = E.prefixArg, startCommand = E.thisCommand;
  const startRegister = E.register, startOneShot = E.oneShot, startBlock = E.blockCols;
  const seed = copyLocal(local(b)), ver = b.ver, active = b.markActive;
  let failure: { error: unknown } | undefined;
  const clean = () => {
    pass = null;
    if (get(w) === s && E.current === b && selected() === w) normalize(w, s);
  };
  const rest = (result: SchemeValue): SchemeValue => {
    if (command) invokeResult(b, active, ver);
    if (batch.single || selected() !== w || E.current !== b || get(w) !== s) {
      if (failure) throw failure.error;
      return result;
    }
    if (command) Ed.hooks.clampPoint?.(b);
    const primary = make(b, readPosition(b)), data = local(b), state = b.evilState;
    const echo = E.echo, cmd = E.thisCommand, prefix = E.prefixArg, keepPrefix = E.keepPrefix, keepMark = E.keepMark;
    const reg = E.register, oneShot = E.oneShot, block = E.blockCols, recenter = E.recenter;
    const order = s.extras.slice().sort((a, b) => b.pt.pos! - a.pt.pos!);
    const done = [primary];
    batch.secondary = true;
    let i = 0;
    const restoreMain = () => {
      place(b, position(primary)); release(primary); use(b, data); b.evilState = state;
      E.echo = echo; E.thisCommand = cmd; E.prefixArg = prefix; E.keepPrefix = keepPrefix; E.keepMark = keepMark;
      E.register = reg; E.oneShot = oneShot; E.blockCols = block; E.recenter = recenter;
    };
    const visit = (): SchemeValue => {
      while (i < order.length) {
        const c = order[i++];
        if (!c.pt.buffer) continue;
        // A deletion can swallow another point. Do not run the command twice there.
        if (batch.deleted && !c.active && done.some(d => d.pt.pos === c.pt.pos)) { remove(s, c); continue; }
        place(b, position(c));
        b.evilState = startState; E.prefixArg = startPrefix; E.thisCommand = startCommand;
        E.register = startRegister; E.oneShot = startOneShot; E.blockCols = startBlock; E.keepMark = false;
        const own = c.local ?? copyLocal(seed);
        if (own.ins && seed.ins) own.ins.keys = seed.ins.keys;
        use(b, own);
        batch.index = batch.promptIndex = 0;
        const at = b.ver, active = b.markActive;
        const save = () => {
          if (command) { invokeResult(b, active, at); Ed.hooks.clampPoint?.(b); }
          store(c, readPosition(b)); c.local = local(b); done.push(c);
        };
        try {
          const value = invoke();
          if (value instanceof Promise) return value.catch(error => { failure ??= { error }; }).then(() => { save(); return visit(); });
        } catch (error) { failure ??= { error }; }
        save();
      }
      if (failure) throw failure.error;
      return result;
    };
    let value: SchemeValue;
    try { value = visit(); } catch (error) { restoreMain(); throw error; }
    if (value instanceof Promise) return value.finally(restoreMain);
    restoreMain(); return value;
  };
  const primaryFailed = (error: unknown) => {
    if (L.isQuit(error)) throw error;
    failure = { error };
    return rest(false);
  };
  const finish = (value: SchemeValue) => {
    if (value instanceof Promise) return value.finally(clean);
    clean(); return value;
  };
  pass = batch;
  try {
    let value: SchemeValue;
    try { value = invoke(); } catch (error) { return finish(primaryFailed(error)); }
    return finish(value instanceof Promise ? value.then(rest, primaryFailed) : rest(value));
  } catch (error) { clean(); throw error; }
}

/* Commands affecting the editor rather than a text position. Other commands are
   replayable by default. A minibuffer read also marks its enclosing command once. */
const once = [
  'undo', 'undo-only', 'undo-redo', 'redo', 'evil-undo', 'evil-redo', 'undo-tree-visualize', 'buffer-history',
  'execute-extended-command', 'command-palette', 'evil-ex', 'isearch-forward', 'isearch-backward',
  'evil-repeat', 'evil-record-macro', 'evil-execute-macro', 'universal-argument',
  'save-buffer', 'save-some-buffers', 'save-buffers-kill-terminal', 'write-file', 'revert-buffer', 'kill-buffer',
  'switch-to-buffer', 'other-window', 'next-buffer', 'previous-buffer', 'evil-next-buffer', 'evil-prev-buffer',
  'split-window-below', 'split-window-right', 'delete-window', 'delete-other-windows', 'quit-window',
  'winner-undo', 'winner-redo', 'recenter', 'suspend-frame', 'leave-frame', 'keyboard-escape-quit',
  'evil-mode', 'read-only-mode', 'completion-at-point',
];
const onceFamilies = /^(?:cursor-|tab-|layout-|evil-tab-|describe-|help-|corfu-)/;
const replacesSelection = /^(?:self-insert-command|clipboard-yank|yank)$/;
async function run(def: SchemeValue, b: EdBuffer, invoke: () => Promise<SchemeValue>) {
  const w = selected(), s = w && get(w);
  if (!w || s?.b !== b || !s.extras.length || pass) return invoke();
  const f = L.toFn(def), name = L.cmdName(def);
  if (name === 'evil-force-normal-state' || E.thisKeys === 'C-g' || name === 'keyboard-quit') {
    cancel(); return invoke();
  }
  if (f.where === 'server' || once.includes(name) || onceFamilies.test(name) || Ed.minorModes.has(name) ||
      f.props?.get(intern('multiple-cursors')) === intern('once')) return invoke();
  if (replacesSelection.test(name)) {
    const call = invoke;
    invoke = () => {
      if (b.markActive && b.mark !== null && !b.visual && b.pt !== b.mark) {
        Ed.checkRO(b); Ed.deleteText(b, Math.min(b.pt, b.mark), Math.max(b.pt, b.mark));
        b.markActive = false;
      }
      return call();
    };
  }
  return each(w, s, invoke, true);
}
function cancel() {
  const w = selected(), s = w && get(w);
  if (!w || E.current !== w.buffer || !s?.extras.length) return false;
  for (const c of s.extras) release(c);
  s.extras.length = 0; s.match = undefined;
  Ed.scheduleRender(); return true;
}

function add(w: EdWindow, p: EdCursorPosition) { const s = ensure(w), c = make(s.b, p); s.extras.push(c); return c; }
function caret(pt: number): EdCursorPosition { return { pt, mark: null, markActive: false, visual: null }; }
function toggle(w: EdWindow, pos: number) {
  const s = ensure(w), hit = s.extras.find(c => c.pt.pos === pos);
  if (hit) remove(s, hit);
  else if (pos !== main(w, s).pt) add(w, caret(pos));
  s.match = undefined; normalize(w, s); Ed.scheduleRender();
}
function line(dir: number) {
  const w = currentWindow(), s = ensure(w), b = s.b, t = b.rope;
  const primary = main(w, s);
  let extreme = primary.pt;
  for (const c of s.extras) if ((c.pt.pos! - extreme) * dir > 0) extreme = c.pt.pos!;
  const here = Ed.bol(t, extreme), end = Ed.eol(t, here);
  if (dir < 0 ? here === 0 : end >= t.length) return false;
  const start = dir < 0 ? Ed.bol(t, here - 1) : end + 1;
  let pt = Ed.posAtColumn(t, start, Ed.column(t, primary.pt));
  if (E.evil && (b.evilState === 'normal' || b.evilState === 'motion') && pt > start && (pt === t.length || t.at(pt) === '\n')) pt--;
  add(w, caret(pt)); s.match = undefined; normalize(w, s); Ed.scheduleRender(); return false;
}
const word = (c: string) => /^[\p{L}\p{N}\p{M}_]$/u.test(c);
function wordAt(text: string, pt: number): [number, number] {
  let lo = pt, hi = pt;
  while (lo > 0 && word(text.charAt(lo - 1))) lo--;
  while (hi < text.length && word(text.charAt(hi))) hi++;
  return [lo, hi];
}
function matches(dir: -1 | 0 | 1, skip = false) {
  const w = currentWindow(), s = ensure(w), b = s.b, text = b.text;
  const current = main(w, s);
  let [lo, hi] = bounds(b, current);
  const fromWord = lo === hi;
  if (fromWord) [lo, hi] = wordAt(text, b.pt);
  const needle = text.slice(lo, hi);
  if (!needle) return signal('user-error', 'No word or active selection at point');
  const m = s.match?.needle === needle ? s.match : { needle, word: fromWord, last: null };
  s.match = m;
  const visual = E.evil && (b.evilState === 'normal' || b.evilState === 'visual') ? 'char' : null;
  const selection = (p: number): EdCursorPosition => ({ pt: p + needle.length - (visual ? 1 : 0), mark: p, markActive: true, visual });
  const occupied = new Set([lo]);
  for (const c of s.extras) occupied.add(bounds(b, position(c))[0]);
  const from = m.last ? bounds(b, position(m.last))[0] : lo;
  let target: number | undefined;
  for (let p = text.indexOf(needle); p !== -1; p = text.indexOf(needle, p + needle.length)) {
    if (occupied.has(p) || (m.word && (word(text.charAt(p - 1)) || word(text.charAt(p + needle.length))))) continue;
    if (!dir) m.last = add(w, selection(p));
    else if (dir > 0 ? p > from : p < from) { target = p; if (dir > 0) break; }
  }
  if (dir && target === undefined) return signal('user-error', dir > 0 ? 'No next match' : 'No previous match');
  if (target !== undefined) {
    if (skip && m.last) remove(s, m.last);
    if (skip && from === lo) { setMain(w, s, selection(target)); m.last = null; }
    else m.last = add(w, selection(target));
  }
  if (!(skip && from === lo && target !== undefined)) setMain(w, s, selection(lo));
  if (visual) b.evilState = 'visual';
  normalize(w, s); Ed.scheduleRender(); return false;
}
function regionLines() {
  const w = currentWindow(), s = ensure(w), b = s.b, t = b.rope, p = main(w, s);
  const [lo, hi] = bounds(b, p);
  if (lo === hi) return signal('user-error', 'No active region');
  const first = Ed.bol(t, lo), last = Ed.bol(t, hi - 1), primary = Math.min(last, Math.max(first, Ed.bol(t, p.pt)));
  const col = Ed.column(t, p.pt);
  for (let start = first; start <= last; start = Ed.eol(t, start) + 1) {
    const next = caret(Ed.posAtColumn(t, start, col));
    if (start === primary) setMain(w, s, next); else add(w, next);
  }
  if (b.evilState === 'visual') b.evilState = 'normal';
  s.match = undefined; normalize(w, s); Ed.scheduleRender(); return false;
}
function schemePos(x: SchemeValue, b: EdBuffer) {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1 || x > b.rope.length + 1)
    return signal('args-out-of-range', x) as never;
  return x - 1;
}
D('cursors', '', 'Return the window cursors as (POINT MARK ACTIVE MAIN), main first, positions one-based.', () => {
  const w = currentWindow(), s = get(w);
  normalize(w, s);
  const extras = s?.extras.map(position).sort((a, b) => a.pt - b.pt) ?? [];
  return L.listOf([main(w, s), ...extras].map((p, i) => L.list(p.pt + 1, p.mark === null ? false : p.mark + 1, p.markActive, i === 0)));
});
D('add-cursor', 'POINT &optional MARK', 'Add a cursor at POINT and optionally an active MARK.', ([p, m]: SchemeValue[]) => {
  const w = currentWindow(), b = w.buffer, mark = L.absent(m) ? null : schemePos(m, b);
  add(w, { ...caret(schemePos(p, b)), mark, markActive: mark !== null });
  normalize(w); Ed.scheduleRender(); return false;
});
D('remove-cursor', 'POINT', 'Remove a secondary cursor at POINT, leaving the main cursor alone.', ([p]: SchemeValue[]) => {
  const w = currentWindow(), s = get(w), pt = schemePos(p, w.buffer), c = s?.extras.find(c => c.pt.pos === pt);
  if (!c || !s) return false;
  remove(s, c); Ed.scheduleRender(); return true;
});
D('for-each-cursor', 'THUNK', 'Call THUNK at each cursor of the selected window, main first.', ([f]: SchemeValue[]) => {
  const w = currentWindow(), s = get(w), invoke = () => L.callProc(f, []);
  return s?.extras.length ? each(w, s, invoke, false) : invoke();
});
for (const [name, doc, fn] of [
  ['add-next-line', 'Add a cursor on the next line at the same column.', () => line(1)],
  ['add-previous-line', 'Add a cursor on the previous line at the same column.', () => line(-1)],
  ['add-next-match', 'Select the next occurrence of the word or active region.', () => matches(1)],
  ['add-previous-match', 'Select the previous occurrence of the word or active region.', () => matches(-1)],
  ['add-all-matches', 'Select all occurrences of the word or active region.', () => matches(0)],
  ['add-region-lines', 'Add one cursor per line of the active region.', regionLines],
  ['skip-match', 'Drop the current occurrence and select the next one instead.', () => matches(1, true)],
] as const) {
  CMD(`cursor-${name}`, '', '', doc, fn);
}
globalThis.EdCursors = { overlays: w => get(w)?.extras.map(position) ?? [], count: w => (get(w)?.extras.length ?? 0) + 1,
  primaryRegion(w) {
    const parked = get(w)?.parked;
    return parked ? position(parked) : w !== selected() && owners.get(w.buffer)?.size ? null : undefined;
  },
  toggle, discard, park, activate, pointMoved, edited, snapshot, restore, run, cancel, secondary, record, read,
  recordPrompt(value) { if (pass && !pass.single) pass.prompts.push(value); },
  readPrompt() { return pass?.prompts[pass.promptIndex++] ?? Ed.quietQuit(); },
  single: () => { if (pass) pass.single = true; } };
})();
