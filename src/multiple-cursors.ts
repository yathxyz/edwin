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
interface EdApi { applyCursorEdits(b: EdBuffer, edits: EdCursorPatch[], finish: () => void): void }
interface EdCursorPatch { pos: number; del: number; ins: string; target: number }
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
    if (s.match?.last && removed.has(s.match.last)) s.match.last = null;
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
      ins: null, goalCol: null, goalX: null, lastVisual: undefined,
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
/* All visits start at the same text revision. Each command can read back its
   own edits, but those edits are private until the command has visited every
   cursor. The scratch rope is reused; only changed spans are rolled back. */
type MarkerLike = EdMarker | EdTempMarker;
type OwnPatch = { pos: number; del: number; ins: string; group?: EdCursorPatch; offset?: number };
type PositionAnchor = number | { edit: OwnPatch; offset: number };
type MarkerAnchor = { marker: MarkerLike; pos: PositionAnchor | null };
type Visit = { cursor: Cursor | null; p: EdCursorPosition; pt: PositionAnchor; mark: PositionAnchor | null; markers?: MarkerAnchor[]; data?: Local };
class CursorDraft {
  private readonly base: Rope;
  private readonly version: number;
  private scratch?: Rope;
  private ops: EdAppliedOp[] = [];
  private block?: { lines: EdTempMarker[]; start: EdTempMarker };
  private patches: OwnPatch[] = [];
  private markers?: Set<MarkerLike>;
  private existing?: { marker: MarkerLike; pos: number | null; dead: boolean | undefined }[];
  private modified: boolean;
  private lexVersion: number;
  private b: EdBuffer;
  constructor(b: EdBuffer) {
    this.b = b; this.base = b.rope; this.version = b.ver;
    this.modified = b.modified; this.lexVersion = b._lv!;
  }
  start() {
    // Leaving Insert clears E.ins before the first write of a block insert.
    this.block = E.ins?.block as typeof this.block;
  }
  edit(ops: EdEditOp[]) {
    const b = this.b;
    if (!this.markers) {
      if (b.ver !== this.version || b.rope !== this.base) return signal('user-error', 'Buffer changed during multiple-cursor command') as never;
      b.rope = this.scratch ??= this.base.fork();
      this.markers = b.markers;
      b.markers = b.temps = new Set([b._mark!]);
      const block = this.block;
      if (block) {
        this.existing = [...block.lines, block.start].filter(marker => this.markers!.has(marker))
          .map(marker => ({ marker, pos: marker.pos, dead: marker.dead }));
        for (const { marker } of this.existing) b.markers.add(marker);
      }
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
  save(cursor: Cursor | null, active: boolean, command: boolean, data?: Local): Visit {
    const b = this.b;
    if (command) {
      if (!E.keepMark && active && !b.visual && this.ops.length) b.markActive = false;
      if (!Ed.hooks.cursorPostPoint?.(E.thisCommand, b)) Ed.hooks.clampPoint?.(b);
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
      for (const marker of b.markers) if (marker !== b._mark) {
        (markers ??= []).push({ marker, pos: marker.pos === null ? null : anchor(marker.pos) });
      }
    }
    const result = { cursor, p, pt: anchor(p.pt), mark: p.mark === null ? null : anchor(p.mark), markers, data };
    for (const patch of patches) this.patches.push(patch);
    this.reset();
    return result;
  }
  reset() {
    const b = this.b, markers = this.markers;
    if (!markers) return;
    for (let i = this.ops.length - 1; i >= 0; i--) {
      const [pos, del, ins] = this.ops[i];
      this.scratch!.splice(pos, ins.length, del);
    }
    for (const { marker, pos, dead } of this.existing ?? []) {
      if (!b.markers.has(marker)) markers.delete(marker);
      marker.pos = pos; marker.dead = dead;
    }
    this.ops.length = 0; this.markers = this.existing = undefined;
    b.markers = b.temps = markers; b.rope = this.base; b.modified = this.modified;
    // A command may have asked for syntax while the draft rope was installed.
    if (b._lv !== this.lexVersion) b._lv = -1;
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
    const save = () => {
      for (const v of visits) {
        for (const { marker, pos } of v.markers ?? []) {
          marker.pos = pos === null ? null : map(pos, (marker as EdMarker).type === 'after');
          b.markers.add(marker);
        }
        finish(v, { ...v.p, pt: map(v.pt, true), mark: v.mark === null ? null : map(v.mark, false) });
      }
    };
    if (edits.length) Ed.applyCursorEdits(b, edits, save); else save();
  }
}
function preview(b: EdBuffer, ops: EdEditOp[], origin?: string) {
  if (pass && !pass.publishing && b === pass.w.buffer && b === E.current && (origin ?? E.editOrigin) === 'local')
    return pass.text.edit(ops);
}
function each(w: EdWindow, s: SetOfCursors, invoke: () => SchemeValue, command: boolean): SchemeValue {
  normalize(w, s);
  if (!s.extras.length) return invoke();
  const b = s.b, text = new CursorDraft(b), original = readPosition(b);
  const batch: Pass = { w, text, cursor: null, keys: [], index: 0, secondary: false, single: false,
    publishing: false, prompts: [], promptIndex: 0 };
  const startState = b.evilState, startPrefix = E.prefixArg, startCommand = E.thisCommand;
  const startRegister = E.register, startOneShot = E.oneShot, startBlock = E.blockCols;
  const old = local(b), seed = copyLocal(old);
  let failure: { error: unknown } | undefined;
  let committed = false;
  const valid = () => selected() === w && E.current === b && get(w) === s;
  const clean = () => {
    text.reset(); pass = null;
    if (!committed && valid()) { place(b, original); use(b, old); b.evilState = startState; }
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
      setMain(w, s, original); use(b, data); b.evilState = state;
      E.echo = echo; E.thisCommand = cmd; E.prefixArg = prefix; E.keepPrefix = keepPrefix; E.keepMark = keepMark;
      E.register = reg; E.oneShot = oneShot; E.blockCols = block; E.recenter = recenter;
      batch.publishing = true;
      text.commit(visits, (v, p) => {
        if (!v.cursor && get(w) === s) setMain(w, s, p);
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
        const own = c.local ?? copyLocal(seed);
        if (own.ins && seed.ins) own.ins.keys = seed.ins.keys;
        use(b, own);
        batch.index = batch.promptIndex = 0;
        text.start();
        const save = () => visits.push(text.save(c, c.active, command && valid(), local(b)));
        try {
          const value = invoke();
          if (value instanceof Promise) return value.catch(error => { failure ??= { error }; }).then(() => { save(); return visit(); });
        } catch (error) { failure ??= { error }; }
        save();
      }
      return result;
    };
    const finish = () => { restoreMain(); if (failure) throw failure.error; return result; };
    const value = visit();
    return value instanceof Promise ? value.then(finish) : finish();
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
  text.start();
  try {
    let value: SchemeValue;
    try { value = invoke(); } catch (error) { return finish(primaryFailed(error)); }
    return finish(value instanceof Promise ? value.then(rest, primaryFailed) : rest(value));
  } catch (error) { clean(); throw error; }
}

/* Commands with one target per buffer, window, or editor. Keep point-relative motions and edits
   replayable (e.g. evil-window-top, markdown-cycle). A minibuffer read can also make a command run once. */
const once = new Set([
  'undo', 'undo-only', 'undo-redo', 'redo', 'evil-undo', 'evil-redo', 'undo-tree-visualize', 'buffer-history',
  'execute-extended-command', 'command-palette', 'evil-ex', 'isearch-forward', 'isearch-backward',
  'evil-repeat', 'evil-record-macro', 'evil-execute-macro', 'universal-argument', 'keyboard-escape-quit',
  'save-buffer', 'save-some-buffers', 'save-buffers-kill-terminal', 'write-file', 'revert-buffer',
  'revert-buffer-with-coding-system', 'set-buffer-file-coding-system',
  'evil-write', 'evil-write-all', 'evil-save-as', 'evil-edit', 'evil-save-and-quit',
  'evil-save-modified-and-close', 'evil-save-and-quit-all', 'evil-quit', 'evil-quit-without-saving',
  'evil-quit-all', 'evil-quit-all-with-error-code', 'kill-emacs', 'suspend-frame', 'leave-frame',
  'switch-to-buffer', 'next-buffer', 'previous-buffer', 'evil-next-buffer', 'evil-prev-buffer',
  'kill-buffer', 'kill-current-buffer', 'evil-delete-buffer', 'rename-buffer', 'evil-buffer', 'evil-new-buffer',
  'find-file', 'dired-jump', 'list-buffers', 'view-messages', 'evil-help',
  'list-jobs', 'jobs-cancel-at-point', 'jobs-show-output', 'jobs-quit',
  'project-find-file', 'project-find-regexp', 'project-switch-project', 'consult-grep', 'babel-tangle',
  'other-window', 'other-frame', 'split-window-below', 'split-window-right',
  'delete-window', 'delete-other-windows', 'quit-window', 'winner-undo', 'winner-redo',
  'windmove-left', 'windmove-right', 'windmove-up', 'windmove-down',
  'evil-window-prev', 'evil-window-new', 'evil-window-rotate-downwards',
  'evil-window-split-file', 'evil-window-vsplit-file', 'evil-window-close-others',
  'primary-yank',
  'recenter', 'evil-scroll-line-to-center', 'evil-scroll-line-to-top', 'evil-scroll-line-to-bottom',
  'evil-scroll-down', 'evil-scroll-up', 'evil-scroll-page-down', 'evil-scroll-page-up',
  'evil-scroll-line-down', 'evil-scroll-line-up', 'evil-jump-backward', 'evil-jump-forward',
  'text-scale-adjust', 'text-scale-increase', 'text-scale-decrease', 'cycle-line-numbers',
  'load-theme', 'disable-theme', 'modus-themes-select', 'modus-themes-toggle', 'reset-config',
  'evil-mode', 'read-only-mode', 'completion-at-point',
  'fundamental-mode', 'scheme-mode', 'scheme-interaction-mode', 'special-mode', 'text-mode',
  'markdown-mode', 'brain-mode',
  'markdown-global-cycle', 'markdown-overview', 'markdown-content', 'markdown-show-all', 'evil-close-folds', 'evil-open-folds',
  'eval-buffer', 'eval-expression', 'eval-in-frame', 'evil-source',
  'eval-last-sexp', 'eval-print-last-sexp', 'eval-defun', 'eval-region', 'scheme-step-form',
  'scheme-send-form', 'scheme-debug-last-error', 'scheme-help-at-point', 'scheme-find-definition-at-point',
  'scheme-breakpoint', 'scheme-clear-breakpoint', 'scheme-trace', 'scheme-untrace', 'scheme-repl',
  'delete-trailing-whitespace', 'recentf-cleanup',
  'gptel', 'gptel-send', 'gptel-abort', 'gptel-resume', 'gptel-edit-memory',
  'gptel-rewrite', 'ai-review-rewrite', 'gptel-chat', 'gptel-chat-open', 'brain-backlinks',
  'compile', 'recompile', 'kill-compilation', 'grep', 'compilation-mode', 'grep-mode',
  'shell-command', 'shell-command-on-region', 'async-shell-command', 'evil-shell-command', 'evil-ex-shell-command',
  'format-buffer', 'eglot', 'consult-eglot-symbols', 'consult-imenu', 'next-error', 'previous-error', 'first-error',
  'vc-status', 'project-trust', 'project-untrust',
]);
/* These commands act on a buffer, repository, or one location chosen by the primary cursor. */
const onceFamilies = /^(?:ai-|cursor-|tab-|layout-|evil-tab-|describe-|help-|corfu-|git-|jj-|vc-|grep-edit-|grep-change-|eglot-|xref-|flymake-|module-|scheme-repl-|debugger-)/;
const replacesSelection = /^(?:self-insert-command|clipboard-yank|system-clipboard-yank|yank)$/;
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
  s.extras.length = 0; s.match = undefined;
  E.lastCommand = false;
  Ed.scheduleRender(); return true;
}

function add(w: EdWindow, p: EdCursorPosition) { const s = ensure(w), c = make(s.b, p); s.extras.push(c); return c; }
function caret(pt: number): EdCursorPosition { return { pt, mark: null, markActive: false, visual: null }; }
function toggle(w: EdWindow, pos: number) {
  if (pass || !Number.isSafeInteger(pos) || pos < 0 || pos > w.buffer.rope.length) return;
  const s = ensure(w), hit = s.extras.find(c => c.pt.pos === pos);
  if (hit) remove(s, hit);
  else if (pos !== main(w, s).pt) add(w, caret(pos));
  else return;
  E.lastCommand = false;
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
  const w = currentWindow(), s = sets.get(w), batch = pass?.w === w ? pass : null;
  const primary = batch?.primary ?? main(w, s);
  const extras = s?.extras.map(c => c === batch?.cursor ? readPosition(w.buffer) : position(c)).sort((a, b) => a.pt - b.pt) ?? [];
  return L.listOf([primary, ...extras].map((p, i) => L.list(p.pt + 1, p.mark === null ? false : p.mark + 1, p.markActive, i === 0)));
});
D('add-cursor', 'POINT &optional MARK', 'Add a cursor at POINT and optionally an active MARK.', ([p, m]: SchemeValue[]) => {
  if (pass) return signal('user-error', 'Cannot change the cursor set during replay');
  const w = currentWindow(), b = w.buffer, mark = L.absent(m) ? null : schemePos(m, b);
  add(w, { ...caret(schemePos(p, b)), mark, markActive: mark !== null });
  E.lastCommand = false;
  normalize(w); Ed.scheduleRender(); return false;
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
for (const [name, doc, fn] of [
  ['add-next-line', 'Add a cursor on the next line at the same column.', () => line(1)],
  ['add-previous-line', 'Add a cursor on the previous line at the same column.', () => line(-1)],
  ['add-next-match', 'Select the next occurrence of the word or active region.', () => matches(1)],
  ['add-previous-match', 'Select the previous occurrence of the word or active region.', () => matches(-1)],
  ['add-all-matches', 'Select all occurrences of the word or active region.', () => matches(0)],
  ['add-region-lines', 'Add one cursor per line of the active region.', regionLines],
  ['skip-match', 'Drop the current occurrence and select the next one instead.', () => matches(1, true)],
] as const) {
  CMD(`cursor-${name}`, '', '', doc, () => pass ? signal('user-error', 'Cannot change the cursor set during replay') : fn());
}
globalThis.EdCursors = { overlays: w => get(w)?.extras.map(position) ?? [], count: w => (get(w)?.extras.length ?? 0) + 1,
  primaryRegion(w) {
    const parked = get(w)?.parked;
    return parked ? position(parked) : w !== selected() && owners.get(w.buffer)?.size ? null : undefined;
  },
  toggle, discard, park, activate, pointMoved, edited, preview, snapshot, restore, run, cancel, secondary, record, read,
  replaying: () => !!pass && !pass.publishing,
  recordPrompt(value) { if (pass && !pass.single) pass.prompts.push(value); },
  readPrompt() { return pass?.prompts[pass.promptIndex++] ?? Ed.quietQuit(); },
  single: () => { if (pass) pass.single = true; } };
})();
