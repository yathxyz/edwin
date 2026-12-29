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
  positions: (EdCursorPosition & { id?: number; kill?: CursorKillState })[];
}
interface EdSnap {
  cursors?: EdCursorSnapshot;
  cursorEdits?: EdLogEntry[];
  cursorUnits?: number;
}
interface EdHooks {
  finishCursorUndo?: (b: EdBuffer, before: EdSnap) => void;
  cursorPostPoint?: (def: SchemeValue, b: EdBuffer) => boolean;
}
interface EdApi {
  applyCursorEdits(b: EdBuffer, edits: EdCursorPatch[], finish: () => void, preflight?: () => void, pin?: EdBufferEditPin): void;
  applyBufferEdits(b: EdBuffer, edits: EdCursorPatch[], pin?: EdBufferEditPin, finish?: () => void): void;
}
interface EdCursorPatch { pos: number; del: number; ins: string; target: number }
interface EdListCursorDraft {
  edit(ops: EdEditOp[]): EdAppliedOp[];
  changedMarkers(): Iterable<EdMarker>;
  check(): void;
  reset(): void;
  commit(edits: EdCursorPatch[], positions: EdCursorPosition[], finish: (rebase: (p: number) => number | null) => void): void;
  close(): void;
}
type CursorKillState = Pick<EdState, 'killRing' | 'killIdx' | 'registers'>;
/* Map an original boundary through sorted disjoint patches. TARGET includes
   the length changes of all earlier patches. */
function cursorPatchPoint(edits: EdCursorPatch[], pos: number, after: boolean) {
  let l = 0, r = edits.length;
  while (l < r) {
    const mid = (l + r) >>> 1;
    if (edits[mid].pos <= pos) l = mid + 1; else r = mid;
  }
  if (!l) return pos;
  const e = edits[l - 1], end = e.pos + e.del;
  return e.target + (pos < end || (!e.del && pos === end) ? (after ? e.ins.length : 0) : e.ins.length + pos - end);
}
interface EdCursorApi {
  overlays(w: EdWindow): EdCursorPosition[];
  primaryRegion(w: EdWindow): EdCursorPosition | null | undefined;
  count(w: EdWindow): number;
  toggle(w: EdWindow, pos: number): void;
  discard(w: EdWindow): void;
  park(w: EdWindow | null): void;
  activate(w: EdWindow | null): void;
  pointMoved(w: EdWindow, pt: number): void;
  edited(b: EdBuffer): void;
  preview(b: EdBuffer, ops: EdEditOp[], origin?: string): EdAppliedOp[] | undefined;
  afterPublication?(b: EdBuffer, f: () => void): boolean;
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
  replaying(): boolean;
  editingCursorId(): number;
}
declare var EdCursors: EdCursorApi | undefined;
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const { intern, signal, D } = L;

type Local = Pick<EdState, 'killRing' | 'killIdx' | 'registers' | 'ins' | 'cursorGoal'> & {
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
  version: number;
}
const sets = new WeakMap<EdWindow, SetOfCursors>();
const owners = new WeakMap<EdBuffer, Set<EdWindow>>();
let cursorId = 0, cursorVersion = 0;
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
    s = { b: w.buffer, extras: [], version: ++cursorVersion }; sets.set(w, s);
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
}
function blockBounds(t: Rope, p: EdCursorPosition) {
  const a = p.mark!, q = p.pt, c = Ed.column(t, a), d = Ed.column(t, q);
  return { top: Ed.bol(t, Math.min(a, q)), bottom: Ed.bol(t, Math.max(a, q)), left: Math.min(c, d), right: Math.max(c, d) };
}
/* Merge overlapping blocks when their exact union is another rectangle.
   A nonrectangular union keeps both rectangles; the edit planner unions
   their individual line edits, never filling the holes between them. */
function normalizeBlocks(w: EdWindow, s: SetOfCursors, blocks: { c: Cursor | null; p: EdCursorPosition }[], removed: Set<Cursor>) {
  const t = s.b.rope, regions = blocks.map(x => ({ ...x, box: blockBounds(t, x.p) })).sort((a, b) => a.box.top - b.box.top);
  for (let i = 0; i < regions.length; i++) {
    let a = regions[i];
    if (a.c && removed.has(a.c)) continue;
    for (let j = i + 1; j < regions.length; j++) {
      const b = regions[j], A = a.box, B = b.box;
      if (B.top > A.bottom) break;
      if (b.c && removed.has(b.c)) continue;
      const left = Math.max(A.left, B.left), right = Math.min(A.right, B.right);
      if (left > right) continue;
      let overlap = false;
      for (let row = B.top, last = Math.min(A.bottom, B.bottom); row <= last; row = Ed.eol(t, row) + 1) {
        if (Ed.posAtColumn(t, row, left) < Ed.posAtColumn(t, row, right + 1)) { overlap = true; break; }
      }
      if (!overlap && a.p.pt !== b.p.pt) continue;
      const aContains = A.bottom >= B.bottom && A.left <= B.left && A.right >= B.right;
      const bContains = A.top === B.top && B.bottom >= A.bottom && B.left <= A.left && B.right >= A.right;
      if (!(aContains || bContains || A.left === B.left && A.right === B.right || A.top === B.top && A.bottom === B.bottom)) continue;
      const keep = b.c ? a : b, drop = b.c ?? a.c!;
      const box = { top: A.top, bottom: Math.max(A.bottom, B.bottom), left: Math.min(A.left, B.left), right: Math.max(A.right, B.right) };
      const lower = Ed.bol(t, keep.p.pt) >= Ed.bol(t, keep.p.mark!);
      const rightward = Ed.column(t, keep.p.pt) >= Ed.column(t, keep.p.mark!);
      const p = { ...keep.p, pt: Ed.posAtColumn(t, lower ? box.bottom : box.top, rightward ? box.right : box.left),
        mark: Ed.posAtColumn(t, lower ? box.top : box.bottom, rightward ? box.left : box.right) };
      const actual = blockBounds(t, p);
      if (actual.top !== box.top || actual.bottom !== box.bottom || actual.left !== box.left || actual.right !== box.right) continue;
      if (keep.c) store(keep.c, p); else setMain(w, s, p);
      removed.add(drop); a = regions[i] = { c: keep.c, p, box };
    }
  }
}
/* Merge intersections, not merely touching exclusive regions. A group containing
   the main cursor keeps it and its selection direction. */
function normalize(w: EdWindow, s = get(w)) {
  if (!s?.extras.length) return;
  const all = [null, ...s.extras].map(c => ({ c, p: c ? position(c) : main(w, s) }));
  const removed = new Set<Cursor>();
  const blocks = all.filter(({ p }) => p.visual === 'block' && p.markActive && p.mark !== null);
  if (blocks.length > 1) normalizeBlocks(w, s, blocks, removed);
  const points = all.filter(({ p }) => p.visual !== 'block' || !p.markActive || p.mark === null).map(({ c, p }) => {
    const [lo, hi] = bounds(s.b, p);
    return { c, p, lo, hi };
  }).sort((a, b) => a.lo - b.lo || b.hi - a.hi);
  let first = points[0], lo = first?.lo, hi = first?.hi, merged = false;
  const finish = () => {
    if (!merged || lo === hi) return;
    const p = first.p;
    const visual = p.visual, end = visual ? Math.max(lo, hi - 1) : hi;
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
  }
}
function edited(b: EdBuffer) {
  const ws = owners.get(b);
  if (!ws?.size) return;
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
  return { window: w.id, positions: [readPosition(b), ...(s?.extras.map(c => {
    const d = c.local;
    const kill = d && (d.killRing.length || Object.keys(d.registers).length)
      ? { killRing: d.killRing.slice(), killIdx: d.killIdx, registers: { ...d.registers } } : undefined;
    return { ...position(c), id: c.id, kill };
  }) ?? [])] };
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
  s.extras = rest.map(p => {
    const c = make(b, p, p.id);
    c.local = locals.get(c.id) ?? (p.kill && {
      ...p.kill, killRing: p.kill.killRing.slice(), registers: { ...p.kill.registers },
      ins: null, cursorGoal: null, lastVisual: undefined,
    });
    return c;
  });
  normalize(w, s);
  Ed.scheduleRender();
}

/* Read the user's motion/text-object keys once, but recompute interactive arguments
   at each point. Replayed keys never go through recording or the live input queue. */
interface Pass {
  w: EdWindow; keys: string[]; index: number; secondary: boolean; single: boolean;
  text: CursorDraft;
  publishing: boolean;
  cursor: Cursor | null;
  primary?: EdCursorPosition;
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
  const { killRing, killIdx, registers } = Ed.yankState(b);
  return { killRing, killIdx, registers, ins: E.ins,
    cursorGoal: E.cursorGoal, lastVisual: b.lastVisual };
}
function use(b: EdBuffer, d: Local) {
  const state = Ed.yankState(b);
  state.killRing = d.killRing; state.killIdx = d.killIdx; state.registers = d.registers; E.ins = d.ins;
  E.cursorGoal = d.cursorGoal; b.lastVisual = d.lastVisual;
}
function copyLocal(d: Local, newCursor = false): Local {
  return { ...d, killRing: d.killRing.slice(), registers: { ...d.registers },
    cursorGoal: newCursor ? null : d.cursorGoal,
    ins: d.ins && { ...d.ins, finish: newCursor ? null : d.ins.finish, replaced: d.ins.replaced.slice() } };
}
/* All visits start at the same text revision. Each command can read back its
   own edits, but those edits are private until the command has visited every
   cursor. The scratch rope is reused; only changed spans are rolled back. */
type MarkerLike = EdMarker | EdTempMarker;
type OwnPatch = { pos: number; del: number; ins: string; group?: EdCursorPatch; offset?: number };
type PositionAnchor = number | { edit: OwnPatch; offset: number };
type MarkerAnchor = { marker: MarkerLike; pos: PositionAnchor | null; outside?: EdBuffer | null };
type Visit = {
  cursor: Cursor | null; p: EdCursorPosition; pt: PositionAnchor; mark: PositionAnchor | null;
  markers?: MarkerAnchor[]; data?: Local; publications?: (() => void)[];
};
class CursorDraft {
  private readonly base: Rope;
  private readonly version: number;
  private readonly list?: EdListCursorDraft;
  private pin?: EdBufferEditPin;
  private scratch?: Rope;
  private ops: EdAppliedOp[] = [];
  private publications?: (() => void)[];
  private insertAnchors?: EdMarker[];
  private patches: OwnPatch[] = [];
  private markers?: Set<MarkerLike>;
  private listMarkers?: Set<MarkerLike>;
  private existing?: { marker: EdMarker; pos: number | null; dead: boolean | undefined }[];
  private modified: boolean;
  private lexVersion: number;
  private b: EdBuffer;
  private extras: Cursor[];
  constructor(b: EdBuffer, extras: Cursor[], primary: EdCursorPosition) {
    this.b = b; this.base = b.rope; this.version = b.ver;
    this.modified = b.modified; this.lexVersion = b._lv!;
    this.extras = extras;
    if (b.excerptList) this.list = Ed.openListCursorDraft(b, [primary, ...extras.map(position)]);
  }
  start() {
    // Leaving Insert clears E.ins before running its exit callback.
    this.insertAnchors = E.ins?.finish?.anchors;
  }
  edit(ops: EdEditOp[]) {
    const b = this.b;
    if (!this.markers) {
      if (b.ver !== this.version || b.rope !== this.base) return signal('user-error', 'Buffer changed during multiple-cursor command') as never;
      this.markers = b.markers;
      if (this.list) {
        // The private visit needs observable Scheme markers, not every parked
        // cursor. Collect that baseline once; rollback reuses the same set.
        if (!this.listMarkers) {
          this.listMarkers = new Set(b.markers);
          for (const c of this.extras) {
            this.listMarkers.delete(c.pt);
            if (c.mark) this.listMarkers.delete(c.mark);
          }
        }
        b.markers = b.temps = this.listMarkers;
      } else {
        this.pin ??= Ed.captureBufferEditTarget();
        b.rope = this.scratch ??= this.base.fork();
        b.markers = b.temps = new Set([b._mark!]);
      }
      const anchors = this.insertAnchors;
      if (anchors) {
        this.existing = anchors.filter(marker => this.markers!.has(marker))
          .map(marker => ({ marker, pos: marker.pos, dead: marker.dead }));
        for (const { marker } of this.existing) b.markers.add(marker);
      }
    }
    if (this.list) {
      const out = this.list.edit(ops);
      for (const op of out) this.ops.push(op);
      return out;
    }
    const out: EdAppliedOp[] = [];
    for (const [pos, del, ins] of ops) {
      const removed = b.rope.splice(pos, typeof del === 'number' ? del : del.length, ins);
      if (!removed && !ins) continue;
      const entry: EdAppliedOp = [pos, removed, ins];
      this.ops.push(entry); out.push(entry);
      b.pt = globalThis.EdOT.shiftMarker(b.pt, 'after', pos, removed.length, ins.length);
      for (const m of b.markers) if (m.pos !== null) {
        if (removed && m.pos >= pos && m.pos < pos + removed.length) m.dead = true;
        m.pos = globalThis.EdOT.shiftMarker(m.pos, (m as EdMarker).type ?? 'before', pos, removed.length, ins.length);
      }
    }
    return out;
  }
  afterPublication(f: () => void) { (this.publications ??= []).push(f); }
  save(cursor: Cursor | null, active: boolean, command: boolean, data?: Local): Visit {
    const b = this.b;
    if (command) {
      if (!E.keepMark && active && !b.visual && this.ops.length) b.markActive = false;
      // In Visual state point may stand on the line break, as after v $.
      if (!Ed.hooks.cursorPostPoint?.(E.thisCommand, b) && !b.visual) Ed.hooks.clampPoint?.(b);
    }
    const p = readPosition(b);
    const ops = this.ops;
    let patches: OwnPatch[] = [];
    if (ops.length === 1) {
      const [pos, del, ins] = ops[0];
      if (del !== ins) patches.push({ pos, del: del.length, ins });
    } else if (ops.length) {
      const ot = globalThis.EdOT;
      let shift = 0;
      for (const [pos, del, ins] of ot.toOps(ot.fromOps(ops, this.base.length), this.base)) {
        if (del !== ins) patches.push({ pos: pos - shift, del: del.length, ins });
        shift += ins.length - del.length;
      }
    }
    const anchor = (pos: number): PositionAnchor => {
      let shift = 0;
      for (const e of patches) {
        const start = e.pos + shift, end = start + e.ins.length;
        if (pos < start) break;
        if (pos <= end) return e.ins ? { edit: e, offset: pos - start } : e.pos;
        shift += e.ins.length - e.del;
      }
      return pos - shift;
    };
    let markers: MarkerAnchor[] | undefined;
    if (this.markers) {
      const capture = (marker: MarkerLike) => {
        if (marker === b._mark) return;
        const outside = 'buffer' in marker && marker.buffer !== b ? marker.buffer : undefined;
        (markers ??= []).push({ marker, outside, pos: marker.pos === null || outside !== undefined
          ? marker.pos : anchor(marker.pos) });
      };
      for (const marker of this.list ? this.list.changedMarkers() : b.markers) capture(marker);
      if (this.list) for (const { marker } of this.existing ?? []) capture(marker);
      else for (const { marker } of this.existing ?? []) if (!b.markers.has(marker)) capture(marker);
    }
    const result = { cursor, p, pt: anchor(p.pt), mark: p.mark === null ? null : anchor(p.mark), markers, data,
      publications: this.publications };
    for (const patch of patches) this.patches.push(patch);
    this.reset();
    return result;
  }
  reset() {
    this.publications = undefined;
    const b = this.b, markers = this.markers;
    if (!markers) return;
    if (this.list) this.list.reset();
    else for (let i = this.ops.length - 1; i >= 0; i--) {
      const [pos, del, ins] = this.ops[i];
      this.scratch!.splice(pos, ins.length, del);
    }
    if (!this.list) for (const { marker, pos, dead } of this.existing ?? []) {
      marker.buffer = b;
      marker.pos = pos; marker.dead = dead;
    }
    this.ops.length = 0; this.markers = this.existing = undefined;
    b.markers = b.temps = markers; b.modified = this.modified;
    if (!this.list) b.rope = this.base;
    // A command may have asked for syntax while the draft rope was installed.
    if (b._lv !== this.lexVersion) b._lv = -1;
  }
  close() {
    this.reset();
    this.list?.close();
  }
  commit(visits: Visit[], finish: (visit: Visit, p: EdCursorPosition) => void) {
    const b = this.b, patches = this.patches;
    if (patches.length && (b.ver !== this.version || b.rope !== this.base))
      return signal('user-error', 'Buffer changed during multiple-cursor command');
    patches.sort((a, z) => a.pos - z.pos || z.del - a.del);
    const edits: EdCursorPatch[] = [];
    let group: EdCursorPatch | undefined, shift = 0;
    let replacement: OwnPatch | undefined;
    for (const e of patches) {
      if (!group || (e.pos !== group.pos && e.pos >= group.pos + group.del)) {
        if (group) shift += group.ins.length - group.del;
        edits.push(group = { pos: e.pos, del: e.del, ins: '', target: e.pos + shift });
        replacement = undefined;
      }
      e.group = group;
      e.offset = group.ins.length;
      group.del = Math.max(group.del, e.pos + e.del - group.pos);
      if (!e.ins) continue;
      if (replacement && replacement.pos === e.pos && replacement.del === e.del && replacement.ins === e.ins) {
        e.offset = replacement.offset;
      } else if (replacement && replacement.del === replacement.ins.length && e.del === e.ins.length &&
                 e.pos < replacement.pos + replacement.del) {
        // Length-preserving edits (case changes, rotations) must not duplicate
        // the overlapping characters. The earlier replacement owns the overlap.
        const overlap = replacement.pos + replacement.del - e.pos;
        e.offset = replacement.offset! + e.pos - replacement.pos;
        if (overlap < e.ins.length) { group.ins += e.ins.slice(overlap); replacement = e; }
      } else { group.ins += e.ins; replacement = e; }
    }
    const map = (p: PositionAnchor, after: boolean) => typeof p === 'number' ? cursorPatchPoint(edits, p, after)
      : p.edit.group!.target + p.edit.offset! + p.offset;
    const point = (v: Visit) => ({ ...v.p, pt: map(v.pt, true), mark: v.mark === null ? null : map(v.mark, false) });
    const publish = (v: Visit, p: EdCursorPosition, rebase?: (p: number) => number | null) => {
      for (const { marker, pos, outside } of v.markers ?? []) {
        if (outside !== undefined) { (marker as EdMarker).set(outside, pos as number | null); continue; }
        let next = pos === null ? null : map(pos, (marker as EdMarker).type === 'after');
        if (next !== null && rebase && (next = rebase(next)) === null) continue;
        if ('buffer' in marker && marker.buffer !== b) marker.set(b, next);
        else { marker.pos = next; b.markers.add(marker); }
      }
      if (rebase) {
        const mark = p.mark === null ? null : rebase(p.mark) ?? (v.cursor ? v.cursor.mark?.pos ?? null : b.mark);
        p = { ...p, pt: rebase(p.pt)!, mark };
      }
      finish(v, p);
    };
    const notify = () => {
      for (const v of visits) for (const f of v.publications ?? []) f();
    };
    const save = () => { for (const v of visits) publish(v, point(v)); notify(); };
    if (this.list && edits.length) {
      const positions = visits.map(point);
      this.list.commit(edits, positions, rebase => {
        for (let i = 0; i < visits.length; i++) publish(visits[i], positions[i], rebase);
        notify();
      });
      return;
    }
    this.list?.check();
    if (edits.length) Ed.applyCursorEdits(b, edits, save, undefined, this.pin); else save();
  }
}
function preview(b: EdBuffer, ops: EdEditOp[], origin?: string) {
  if (pass && !pass.publishing && b === pass.w.buffer && b === E.current && (origin ?? E.editOrigin) === 'local')
    return pass.text.edit(ops);
}
function each(w: EdWindow, s: SetOfCursors, invoke: () => SchemeValue, command: boolean): SchemeValue {
  normalize(w, s);
  if (!s.extras.length) return invoke();
  const b = s.b, original = readPosition(b), version = b.ver, generation = Ed.inputGeneration();
  const text = new CursorDraft(b, s.extras, original);
  const batch: Pass = { w, text, cursor: null, keys: [], index: 0, secondary: false, single: false,
    publishing: false, prompts: [], promptIndex: 0 };
  const startState = b.evilState, startPrefix = E.prefixArg, startCommand = E.thisCommand;
  const startRegister = E.register, startOneShot = E.oneShot, startBlock = E.blockCols;
  const previousCommand = E.lastCommand;
  const old = local(b);
  const marks = [...b._marks!].map(([key, m]) => [key, m, m.pos, m.dead] as const);
  let committed = false;
  const valid = () => selected() === w && E.current === b && get(w) === s &&
    b.ver === version && Ed.inputGeneration() === generation;
  const clean = () => {
    text.close(); pass = null;
    if (!committed) {
      use(b, old); b.evilState = startState;
      E.register = startRegister; E.oneShot = startOneShot; E.blockCols = startBlock;
      E.thisCommand = command ? previousCommand : startCommand;
      if (b.ver === version) {
        if (get(w) === s) setMain(w, s, original);
        // A Visual exit or Insert finish may have overwritten an existing
        // named mark or created one before a later visit refused.
        for (const m of b._marks!.values()) b.markers.delete(m);
        b._marks!.clear();
        for (const [key, m, pos, dead] of marks) {
          b._marks!.set(key, m); m.pos = pos; m.dead = dead; b.markers.add(m);
        }
      }
    }
    if (get(w) === s && w.buffer === b) normalize(w, s);
  };
  const rest = (result: SchemeValue): SchemeValue => {
    const primary = text.save(null, original.markActive, command && valid()), data = local(b), state = b.evilState;
    batch.primary = primary.p;
    const visits = [primary];
    const echo = E.echo, cmd = E.thisCommand, prefix = E.prefixArg, keepPrefix = E.keepPrefix, keepMark = E.keepMark;
    const reg = E.register, oneShot = E.oneShot, block = E.blockCols, recenter = E.recenter;
    const order = s.extras.slice().sort((a, b) => b.pt.pos! - a.pt.pos!);
    let i = 0;
    const restoreMain = () => {
      setMain(w, s, original); use(b, old); b.evilState = startState;
      E.echo = echo; E.thisCommand = cmd; E.prefixArg = prefix; E.keepPrefix = keepPrefix; E.keepMark = keepMark;
      E.register = reg; E.oneShot = oneShot; E.blockCols = block; E.recenter = recenter;
      batch.publishing = true; batch.secondary = false; batch.cursor = null;
      text.commit(visits, (v, p) => {
        if (!v.cursor && get(w) === s) { setMain(w, s, p); use(b, data); b.evilState = state; }
        else if (v.cursor?.pt.buffer === b) { store(v.cursor, p); v.cursor.local = v.data; }
      });
      committed = true;
    };
    const visit = (): SchemeValue => {
      while (!batch.single && valid() && i < order.length) {
        const c = order[i++];
        batch.secondary = true; batch.cursor = c;
        place(b, position(c));
        b.evilState = startState; E.prefixArg = startPrefix; E.thisCommand = startCommand;
        E.register = startRegister; E.oneShot = startOneShot; E.blockCols = startBlock; E.keepMark = false;
        const own = copyLocal(c.local ?? old, !c.local);
        if (own.ins && old.ins) own.ins.keys = old.ins.keys;
        use(b, own);
        batch.index = batch.promptIndex = 0;
        text.start();
        const save = () => visits.push(text.save(c, c.active, command && valid(), local(b)));
        const value = invoke();
        if (value instanceof Promise) return value.then(() => { save(); return visit(); });
        save();
      }
      return result;
    };
    const finish = () => {
      if (valid()) restoreMain();
      return result;
    };
    const value = visit();
    return value instanceof Promise ? value.then(finish) : finish();
  };
  const finish = (value: SchemeValue) => {
    if (value instanceof Promise) return value.finally(clean);
    clean(); return value;
  };
  pass = batch;
  use(b, copyLocal(old));
  text.start();
  try {
    const value = invoke();
    return finish(value instanceof Promise ? value.then(rest) : rest(value));
  } catch (error) { clean(); throw error; }
}

/* Commands with one target per buffer, window, or editor. Keep point-relative motions and edits
   replayable (e.g. evil-window-top, markdown-cycle). A minibuffer read can also make a command run once. */
const once = new Set([
  'undo', 'undo-only', 'undo-redo', 'redo', 'evil-undo', 'evil-redo', 'undo-tree-visualize', 'buffer-history',
  'execute-extended-command', 'command-palette', 'evil-ex', 'isearch-forward', 'isearch-backward',
  'query-replace', 'replace-string', 'evil-ex-substitute', 'evil-ex-repeat-substitute',
  'evil-ex-global', 'evil-ex-vglobal',
  'evil-search-forward', 'evil-search-backward', 'evil-search-next', 'evil-search-previous',
  'evil-search-word-forward', 'evil-search-word-backward',
  'evil-search-unbounded-word-forward', 'evil-search-unbounded-word-backward', 'evil-ex-nohighlight',
  'occur', 'highlight-all',
  'evil-repeat', 'evil-record-macro', 'evil-execute-macro', 'universal-argument', 'keyboard-escape-quit',
  'save-buffer', 'save-source-at-point', 'save-some-buffers', 'save-buffers-kill-terminal', 'write-file', 'revert-buffer',
  'revert-buffer-with-coding-system', 'set-buffer-file-coding-system',
  'evil-write', 'evil-write-all', 'evil-save-as', 'evil-edit', 'evil-save-and-quit',
  'evil-save-modified-and-close', 'evil-save-and-quit-all', 'evil-quit', 'evil-quit-without-saving',
  'evil-quit-all', 'evil-quit-all-with-error-code', 'kill-emacs', 'suspend-frame', 'leave-frame',
  'switch-to-buffer', 'next-buffer', 'previous-buffer', 'evil-next-buffer', 'evil-prev-buffer',
  'kill-buffer', 'kill-current-buffer', 'evil-delete-buffer', 'rename-buffer', 'evil-buffer', 'evil-new-buffer',
  'find-file', 'dired-jump', 'list-buffers', 'view-messages', 'evil-help',
  'list-jobs', 'jobs-cancel-at-point', 'jobs-show-output', 'jobs-quit',
  'project-find-file', 'project-find-regexp', 'project-switch-project', 'consult-grep', 'babel-tangle',
  'babel-tangle-preview', 'tangle-preview-go-to-origin',
  'other-window', 'other-frame', 'split-window-below', 'split-window-right',
  'delete-window', 'delete-other-windows', 'quit-window', 'winner-undo', 'winner-redo',
  'windmove-left', 'windmove-right', 'windmove-up', 'windmove-down',
  'evil-window-prev', 'evil-window-new', 'evil-window-rotate-downwards', 'evil-window-exchange',
  'evil-window-move-far-left', 'evil-window-move-far-right', 'evil-window-move-very-top', 'evil-window-move-very-bottom',
  'evil-window-increase-height', 'evil-window-decrease-height', 'evil-window-increase-width', 'evil-window-decrease-width',
  'balance-windows',
  'evil-window-split-file', 'evil-window-vsplit-file', 'evil-window-close-others',
  'primary-yank',
  'recenter', 'evil-scroll-line-to-center', 'evil-scroll-line-to-top', 'evil-scroll-line-to-bottom',
  'evil-scroll-down', 'evil-scroll-up', 'evil-scroll-page-down', 'evil-scroll-page-up',
  'evil-scroll-line-down', 'evil-scroll-line-up', 'evil-jump-backward', 'evil-jump-forward',
  'text-scale-adjust', 'text-scale-increase', 'text-scale-decrease', 'cycle-line-numbers',
  'load-theme', 'disable-theme', 'modus-themes-select', 'modus-themes-toggle', 'reset-config',
  'evil-mode', 'read-only-mode', 'completion-at-point',
  'fundamental-mode', 'scheme-mode', 'scheme-interaction-mode', 'special-mode', 'text-mode',
  'markdown-mode', 'second-brain-mode',
  'markdown-global-cycle', 'markdown-overview', 'markdown-content', 'markdown-show-all', 'evil-close-folds', 'evil-open-folds',
  'eval-buffer', 'eval-expression', 'eval-in-frame', 'evil-source',
  'eval-last-sexp', 'eval-print-last-sexp', 'eval-defun', 'eval-region', 'scheme-step-form',
  'scheme-send-form', 'scheme-debug-last-error', 'scheme-help-at-point', 'scheme-find-definition-at-point',
  'scheme-breakpoint', 'scheme-clear-breakpoint', 'scheme-trace', 'scheme-untrace', 'scheme-repl',
  'delete-trailing-whitespace', 'recentf-cleanup',
  'gptel', 'gptel-send', 'gptel-abort', 'gptel-resume', 'gptel-edit-memory',
  'gptel-rewrite', 'ai-review-rewrite', 'gptel-chat', 'gptel-chat-open', 'second-brain-backlinks',
  'compile', 'recompile', 'kill-compilation', 'grep', 'compilation-mode', 'grep-mode',
  'shell-command', 'shell-command-on-region', 'async-shell-command', 'evil-shell-command', 'evil-ex-shell-command',
  'format-buffer', 'eglot', 'consult-eglot-symbols', 'consult-imenu', 'next-error', 'previous-error', 'first-error',
  'vc-status', 'project-trust', 'project-untrust',
]);
/* These commands act on a buffer, repository, or one location chosen by the primary cursor. */
const onceFamilies = /^(?:ai-|cursor-|tab-|layout-|evil-tab-|describe-|help-|corfu-|git-|jj-|vc-|grep-edit-|grep-change-|excerpt-list-|eglot-|xref-|flymake-|module-|scheme-repl-|debugger-)/;
const replacesSelection = /^(?:self-insert-command|clipboard-yank)$/;
async function run(def: SchemeValue, b: EdBuffer, invoke: () => Promise<SchemeValue>) {
  const w = selected(), s = w && get(w);
  if (!w || s?.b !== b || !s.extras.length || pass) return invoke();
  const f = L.toFn(def), name = L.cmdName(def), canonical = f.procName || name;
  if (name === 'evil-force-normal-state' || E.thisKeys === 'C-g' || name === 'keyboard-quit') {
    cancel(); return invoke();
  }
  if (f.where === 'server' || once.has(canonical) || onceFamilies.test(canonical) || Ed.minorModes.has(canonical) ||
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
  if (pass) return false;
  if (!w || E.current !== w.buffer || !s?.extras.length) return false;
  for (const c of s.extras) release(c);
  s.extras.length = 0; s.version = ++cursorVersion;
  E.lastCommand = false;
  Ed.scheduleRender(); return true;
}

function add(s: SetOfCursors, p: EdCursorPosition) { const c = make(s.b, p); s.extras.push(c); return c; }
function caret(pt: number): EdCursorPosition { return { pt, mark: null, markActive: false, visual: null }; }
function toggle(w: EdWindow, pos: number) {
  if (pass || !Number.isSafeInteger(pos) || pos < 0 || pos > w.buffer.rope.length) return;
  const s = ensure(w), hit = s.extras.find(c => c.pt.pos === pos);
  if (hit) remove(s, hit);
  else if (pos !== main(w, s).pt) add(s, caret(pos));
  else return;
  E.lastCommand = false;
  s.version = ++cursorVersion; normalize(w, s); Ed.scheduleRender();
}
function schemePos(x: SchemeValue, b: EdBuffer) {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1 || x > b.rope.length + 1)
    return signal('args-out-of-range', x) as never;
  return x - 1;
}
D('cursors', '', 'Return the window cursors as (POINT MARK ACTIVE MAIN), main first, positions one-based.', () => {
  const w = currentWindow(), s = sets.get(w), batch = pass?.w === w ? pass : null;
  const primary = batch?.primary ?? main(w, s);
  const extras = s?.extras.map(c => c === batch?.cursor ? readPosition(w.buffer) : position(c)).sort((a, b) => a.pt - b.pt) ?? [];
  return L.listOf([primary, ...extras].map((p, i) => L.list(p.pt + 1, p.mark === null ? false : p.mark + 1, p.markActive, i === 0)));
});
D('add-cursor', 'POINT &optional MARK', 'Add a cursor at POINT and optionally an active MARK.', ([p, m]: SchemeValue[]) => {
  if (pass) return signal('user-error', 'Cannot change the cursor set during replay');
  const w = currentWindow(), b = w.buffer, mark = L.absent(m) ? null : schemePos(m, b), pt = schemePos(p, b);
  const s = ensure(w);
  add(s, { ...caret(pt), mark, markActive: mark !== null });
  s.version = ++cursorVersion;
  E.lastCommand = false;
  normalize(w, s); Ed.scheduleRender(); return false;
});
D('remove-cursor', 'POINT', 'Remove a secondary cursor at POINT, leaving the main cursor alone.', ([p]: SchemeValue[]) => {
  if (pass) return signal('user-error', 'Cannot change the cursor set during replay');
  const w = currentWindow(), s = get(w), pt = schemePos(p, w.buffer), c = s?.extras.find(c => c.pt.pos === pt);
  if (!c || !s) return false;
  remove(s, c); E.lastCommand = false; Ed.scheduleRender(); return true;
});
D('for-each-cursor', 'THUNK', 'Call THUNK at each cursor of the selected window, main first.', ([f]: SchemeValue[]) => {
  if (pass) return signal('user-error', 'Cannot nest cursor replay');
  const w = currentWindow(), s = get(w), invoke = () => L.callProc(f, []);
  return s?.extras.length ? each(w, s, invoke, false) : invoke();
});
/* Validate the whole request before creating/releasing any markers. Never
   replay, normalize or publish an intermediate set. Existing secondaries
   not removed by the request retain their marker identity and local state. */
function cursorRow(x: SchemeValue, b: EdBuffer): EdCursorPosition {
  if (!Array.isArray(x) || x.length !== 4)
    return signal('wrong-type-argument', 'expected #(POINT MARK ACTIVE VISUAL)', x) as never;
  const [p, m, active, visual] = x;
  const bounded = (x: SchemeValue) => {
    const p = schemePos(x, b);
    if (p !== Ed.clampPoint(b, p)) return signal('args-out-of-range', x) as never;
    return p;
  };
  const mark = m === false ? null : bounded(m);
  if (active !== true && active !== false || mark === null && active)
    return signal('wrong-type-argument', 'expected a boolean ACTIVE with a mark when active', active) as never;
  const style = visual === false ? null : visual === intern('char') ? 'char' :
    visual === intern('line') ? 'line' : visual === intern('block') ? 'block' : undefined;
  if (style === undefined || style && !active)
    return signal('wrong-type-argument', 'expected #f or an active char, line or block selection', visual) as never;
  return { pt: bounded(p), mark, markActive: active === true, visual: style };
}
function cursorIds(x: SchemeValue) {
  if (!Array.isArray(x)) return signal('wrong-type-argument', 'expected a vector of cursor IDs', x) as never;
  const ids = new Set<number>();
  for (const id of x) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
      return signal('wrong-type-argument', 'expected a secondary cursor ID', id) as never;
    ids.add(id);
  }
  return ids;
}
D('cursor-set', '[OP [ROWS [REMOVE [PRIMARY]]]]',
  `Read the selected window's cursor set as #(VERSION ROWS). Each row is #(ID POINT MARK ACTIVE VISUAL BEG END);
the primary (ID 0) comes first. BEG and END are the half-open selection bounds.
For add or set, ROWS is a vector of #(POINT MARK ACTIVE VISUAL). Set replaces all secondary cursors; add
can also remove the secondary IDs in REMOVE. With remove, ROWS is a vector of IDs to remove and REMOVE is #f.
A non-#f PRIMARY updates the primary cursor using the same row format. Positions are one-based and accessible.
Writes return #(VERSION LAST-ADDED-ID), with #f when no cursor was added. A later snapshot will omit IDs
that did not survive normalization. Only one redisplay is scheduled.`,
  ([op, rows, rem, primary]: SchemeValue[]) => {
    const w = currentWindow(), b = w.buffer;
    if (op === undefined) {
      const s = get(w), batch = pass?.w === w ? pass : null, out: SchemeValue[] = [];
      const push = (id: number, p: EdCursorPosition) => {
        const [beg, end] = bounds(b, p);
        out.push([id, p.pt + 1, p.mark === null ? false : p.mark + 1, p.markActive,
          p.visual ? intern(p.visual) : false, beg + 1, end + 1]);
      };
      push(0, batch?.primary ?? main(w, s));
      for (const c of s?.extras ?? []) push(c.id, c === batch?.cursor ? readPosition(b) : position(c));
      return [s?.version ?? 0, out];
    }
    if (pass) return signal('user-error', 'Cannot change the cursor set during replay');
    const set = op === intern('set'), adding = op === intern('add'), removing = op === intern('remove');
    if (!set && !adding && !removing) return signal('wrong-type-argument', 'expected set, add or remove', op);
    if (!adding && !L.absent(rem)) return signal('wrong-type-argument', 'REMOVE is only supported with add', rem);
    const ids = removing ? cursorIds(rows) : L.absent(rem) ? null : cursorIds(rem);
    if (!Array.isArray(rows)) return signal('wrong-type-argument', 'expected a vector of cursor rows', rows);
    const plan = removing ? null : rows.map(row => cursorRow(row, b));
    const p = L.absent(primary) ? null : cursorRow(primary, b);
    const s = ensure(w);
    if (set) { for (const c of s.extras) release(c); s.extras.length = 0; }
    else if (ids?.size) s.extras = s.extras.filter(c => {
      if (!ids.has(c.id)) return true;
      release(c); return false;
    });
    let last: number | false = false;
    if (plan) for (const row of plan) last = add(s, row).id;
    if (p) {
      setMain(w, s, p);
      if (p.visual) b.evilState = 'visual';
      else if (b.evilState === 'visual') b.evilState = 'normal';
    }
    s.version = ++cursorVersion;
    // As with the single-cursor API, changing only the set separates typing undo groups.
    // A command replacing the primary also owns selection, not the current edit group.
    if (!p) E.lastCommand = false;
    normalize(w, s); Ed.scheduleRender();
    return [s.version, last];
  });
globalThis.EdCursors = { overlays: w => get(w)?.extras.map(position) ?? [], count: w => (get(w)?.extras.length ?? 0) + 1,
  primaryRegion(w) {
    const parked = get(w)?.parked;
    return parked ? position(parked) : w !== selected() && owners.get(w.buffer)?.size ? null : undefined;
  },
  toggle, discard, park, activate, pointMoved, edited, preview, snapshot, restore, run, cancel, secondary, record, read,
  replaying: () => !!pass && !pass.publishing,
  editingCursorId: () => pass?.cursor?.id ?? 0,
  afterPublication(b, f) {
    if (!pass || pass.publishing || pass.w.buffer !== b) return false;
    pass.text.afterPublication(f); return true;
  },
  recordPrompt(value) { if (pass && !pass.single) pass.prompts.push(value); },
  readPrompt() { return pass?.prompts[pass.promptIndex++] ?? Ed.quietQuit(); },
  single: () => { if (pass) pass.single = true; } };
})();
