/* A bounded, ordered view of live source slices. No occurrence owns text: the index
   stores widths and line counts, and reverse links only while its anchors are live. */
(function () {
'use strict';

const limits = Object.freeze({ occurrences: 256, pieces: 1024, literalUnits: 64 * 1024 });
const stats = { anchorVisits: 0, visibleUnits: 0, spanVisits: 0 };
const unavailable = '[unavailable]';
let nextId = 0;

interface Owner {
  source: EdBuffer;
  rope: Rope;
  version: number;
  length: number;
  lists: Map<ExcerptList, Set<Piece>>;
}
interface Piece {
  index: number;
  id: number;
  width: number;
  lines: number;
  // Literal newlines as positions after LF, as returned by Rope.lineStart.
  breaks?: number[];
  literal?: string;
  owner?: Owner;
  anchors?: [EdMarker, EdMarker];
  // Published raw bounds, and the accessible subrange in source coordinates.
  start: number;
  end: number;
  lo: number;
  hi: number;
  mapped: boolean;
}
const owners = new WeakMap<EdBuffer, Owner>();
// Grants are consumed by the exact published batch, never by a surrounding
// source-edit scope that a hook could reenter.
const authorized = new WeakMap<EdAppliedOp[], number>();
const pendingOwners = new Set<Owner>();
let pendingGeneration = 0;
function readable(o: Owner) { return o.version === o.source.ver && o.rope === o.source.rope; }
function done(o: Owner) { if (pendingOwners.delete(o)) pendingGeneration++; }

const clamp = (p: number, n: number) => Math.min(Math.max(p, 0), n);
const int = (p: number) => Math.trunc(p) || 0;
const sliceGap = (p: number, n: number) => { p = int(p); return clamp(p < 0 ? n + p : p, n); };
const high = (c: number) => c >= 0xd800 && c <= 0xdbff;
const low = (c: number) => c >= 0xdc00 && c <= 0xdfff;
function splitGap(r: Pick<Rope, 'length' | 'charCodeAt'>, p: number) {
  if (p <= 0 || p >= r.length) return false;
  const a = r.charCodeAt(p - 1), b = r.charCodeAt(p);
  return a === 13 && b === 10 || high(a) && low(b);
}

/* Cumulative width and newline indexes. `find` skips zero-sized entries and
   returns the piece containing the unit numbered p (or size for the end gap). */
class Sums {
  #tree: Float64Array;
  #step = 1;
  total = 0;
  constructor(size: number) {
    this.#tree = new Float64Array(size + 1);
    while (this.#step * 2 <= size) this.#step *= 2;
  }
  copy() {
    const sums = new Sums(this.#tree.length - 1);
    sums.#tree.set(this.#tree);
    sums.total = this.total;
    return sums;
  }
  add(i: number, delta: number) {
    this.total += delta;
    const a = this.#tree;
    for (i++; i < a.length; i += i & -i) a[i] += delta;
  }
  before(i: number) {
    let n = 0;
    for (; i > 0; i -= i & -i) n += this.#tree[i];
    return n;
  }
  find(p: number) {
    const a = this.#tree;
    let i = 0;
    for (let step = this.#step; step; step >>= 1) {
      const next = i + step;
      if (next < a.length && a[next] <= p) { i = next; p -= a[next]; }
    }
    return i;
  }
}

function check(pieces: readonly EdExcerptPiece[]) {
  if (pieces.length > limits.pieces) L.signal('user-error', 'Too many excerpt list pieces');
  const seen = new Set<EdBuffer>();
  let occurrences = 0, literalUnits = 0;
  for (const piece of pieces) {
    if (typeof piece === 'string') {
      literalUnits += piece.length;
      if (literalUnits > limits.literalUnits) L.signal('user-error', 'Too much excerpt list literal text');
      continue;
    }
    if (++occurrences > limits.occurrences) L.signal('user-error', 'Too many excerpt list occurrences');
    const { source, start, end } = piece;
    if (!seen.has(source)) {
      if (!Ed.E.buffers.includes(source) || source.excerpt || source.excerptList)
        L.signal('user-error', 'An excerpt must name an ordinary live source buffer');
      const o = owners.get(source);
      if (o && !readable(o)) L.signal('user-error', 'Cannot compose excerpts during an unpublished source edit');
      seen.add(source);
    }
    const r = source.rope;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > r.length ||
        splitGap(r, start) || splitGap(r, end)) L.signal('args-out-of-range', 'Invalid excerpt bounds');
  }
}

function clip(p: Piece) {
  const o = p.owner!, q = o.source.restriction;
  let lo = Math.max(p.start, q?.s ?? 0), hi = Math.min(p.end, q?.e ?? o.length);
  // A narrowing edge may split CRLF or a surrogate even if our own anchors don't.
  if (q) {
    if (lo === q.s && splitGap(o.rope, lo)) lo++;
    if (hi === q.e && splitGap(o.rope, hi)) hi--;
  }
  p.mapped = lo < hi || lo === hi && p.start === p.end;
  p.lo = p.mapped ? lo : p.end;
  p.hi = p.mapped ? hi : p.end;
}
function countLines(p: Piece) {
  const r = p.owner!.rope;
  return p.lo < p.hi ? r.lineOf(p.hi) - r.lineOf(p.lo) : 0;
}

type Side = 'left' | 'right';
function describe(p: Piece, base: number): EdListOccurrence {
  const { id, start, end, lo, hi } = p;
  return { source: p.owner!.source, id, start, end, base, lo, hi };
}
function locate(p: Piece, base: number, at: number) {
  return { source: p.owner!.source, pos: p.start + at - base, id: p.id };
}
function accessibleEmpty(p: Piece) {
  return p.start === p.end && p.mapped && readable(p.owner!);
}

// Both readers search in bounded overlapping slices, so matches and code
// points may cross any piece seam without materializing the list.
abstract class ListReader implements EdTextReader {
  abstract get length(): number;
  protected abstract read(from: number, to: number): string;
  protected abstract codeUnitAt(p: number): number;
  abstract newlines(): number;
  abstract lineOf(p: number): number;
  abstract lineStart(n: number): number;

  get flat() { return null; }
  slice(a = 0, b = Infinity) {
    const n = this.length;
    return this.read(sliceGap(a, n), sliceGap(b, n));
  }
  substring(a: number, b = Infinity) {
    const n = this.length;
    a = clamp(int(a), n); b = clamp(int(b), n);
    return a <= b ? this.read(a, b) : this.read(b, a);
  }
  toString() { return this.read(0, this.length); }
  valueOf() { return this.toString(); }
  charCodeAt(p: number) {
    p = int(p);
    return p >= 0 && p < this.length ? this.codeUnitAt(p) : NaN;
  }
  charAt(p: number) { return this.at(int(p)) ?? ''; }
  at(p: number) {
    if (!Number.isInteger(p) || p < 0 || p >= this.length) return undefined;
    return String.fromCharCode(this.codeUnitAt(p));
  }
  codePointAt(p: number) {
    p = int(p);
    const a = this.charCodeAt(p);
    if (Number.isNaN(a)) return undefined;
    if (high(a)) { const b = this.charCodeAt(p + 1); if (low(b)) return (a - 0xd800) * 1024 + b - 0xdc00 + 0x10000; }
    return a;
  }
  indexOf(needle: string, from = 0) {
    const n = this.length, len = needle.length;
    from = clamp(int(from), n);
    if (!len) return from;
    if (needle === '\n') {
      const line = this.lineOf(from);
      return line <= this.newlines() ? this.lineStart(line + 1) - 1 : -1;
    }
    const step = Math.max(2048, len);
    for (let p = from; p + len <= n; p += step) {
      const at = this.read(p, Math.min(n, p + step + len - 1)).indexOf(needle);
      if (at >= 0) return p + at;
    }
    return -1;
  }
  lastIndexOf(needle: string, from = Infinity) {
    const n = this.length, len = needle.length;
    from = clamp(Number.isNaN(from) ? n : int(from), n);
    if (!len) return from;
    if (needle === '\n') return this.lineStart(this.lineOf(from + 1)) - 1;
    const step = Math.max(2048, len);
    for (let p = Math.min(from, n - len); p >= 0; p -= step) {
      const start = Math.max(0, p + 1 - step), at = this.read(start, p + len).lastIndexOf(needle);
      if (at >= 0) return start + at;
    }
    return -1;
  }
}

// Replace just one range in list coordinates. The leading/trailing masks in
// the staged body retain their widths as edits change the accessible middle.
class DraftReader extends ListReader {
  #list: ExcerptList;
  #body: Rope;
  #base: number;
  #end: number;
  #head: number;
  #tail: number;
  constructor(list: ExcerptList, occ: EdListOccurrence, body: Rope) {
    super();
    this.#list = list;
    this.#body = body;
    this.#base = occ.base;
    this.#end = occ.base + occ.end - occ.start;
    this.#head = occ.lo - occ.start;
    this.#tail = occ.end - occ.hi;
  }
  get length() { return this.#list.length - this.#end + this.#base + this.#body.length; }
  protected read(from: number, to: number) {
    if (from >= to) return '';
    const base = this.#base, len = this.#body.length, end = base + len;
    let out = '';
    if (from < base) out = this.#list.slice(from, Math.min(to, base));
    if (from < end && to > base) {
      const a = Math.max(0, from - base), b = Math.min(len, to - base);
      const lo = this.#head, hi = len - this.#tail;
      if (a < lo) out += ' '.repeat(Math.min(b, lo) - a);
      if (a < hi && b > lo) out += this.#body.slice(Math.max(a, lo), Math.min(b, hi));
      if (b > hi) out += ' '.repeat(b - Math.max(a, hi));
    }
    if (to > end) {
      const delta = this.#end - end;
      out += this.#list.slice(Math.max(from, end) + delta, to + delta);
    }
    return out;
  }
  protected codeUnitAt(p: number) {
    const rel = p - this.#base, len = this.#body.length;
    if (rel < 0) return this.#list.charCodeAt(p);
    if (rel >= len) return this.#list.charCodeAt(this.#end + rel - len);
    return rel < this.#head || rel >= len - this.#tail ? 32 : this.#body.charCodeAt(rel);
  }
  newlines() { return this.lineOf(Infinity) - 1; }
  lineOf(p: number) {
    p = int(p);
    if (p <= this.#base) return this.#list.lineOf(p);
    const rel = p - this.#base, len = this.#body.length;
    let n = this.#list.lineOf(this.#base);
    if (rel > this.#head) n += this.#body.lineOf(Math.min(len - this.#tail, rel)) - this.#body.lineOf(this.#head);
    if (rel > len) n += this.#list.lineOf(this.#end + rel - len) - this.#list.lineOf(this.#end);
    return n;
  }
  lineStart(n: number) {
    n = int(n);
    if (n <= 1) return 0;
    const prefix = this.#list.lineOf(this.#base);
    if (n <= prefix) return this.#list.lineStart(n);
    const first = this.#body.lineOf(this.#head), len = this.#body.length;
    const active = this.#body.lineOf(len - this.#tail) - first;
    let ordinal = n - prefix;
    if (ordinal > active) {
      const last = this.#list.lineOf(this.#end);
      const suffix = Math.min(ordinal - active, this.#list.newlines() + 1 - last);
      if (suffix) return this.#base + len + this.#list.lineStart(last + suffix) - this.#end;
      ordinal = active;
    }
    return ordinal ? this.#base + this.#body.lineStart(first + ordinal) : this.#list.lineStart(prefix);
  }
}

class ExcerptList extends ListReader implements EdExcerptList {
  #pieces: Piece[] = [];
  #ids = new Map<number, Piece>();
  #owners = new Set<Owner>();
  #sources?: readonly EdBuffer[];
  #width: Sums;
  #lines: Sums;
  #transient?: { at: number; index: Sums };
  #changed: ((edits: readonly EdExcerptListEdit[]) => void) | null;

  constructor(pieces: readonly EdExcerptPiece[], changed: (edits: readonly EdExcerptListEdit[]) => void) {
    super();
    check(pieces);
    this.#changed = changed;
    this.#width = new Sums(pieces.length);
    this.#lines = new Sums(pieces.length);
    for (const input of pieces) {
      const p: Piece = { index: this.#pieces.length, id: 0, start: 0, end: 0, lo: 0, hi: 0, width: 0, lines: 0, mapped: false };
      if (typeof input === 'string') {
        if (!input.length) continue;
        p.literal = input;
        p.width = input.length;
        for (let i = input.indexOf('\n'); i >= 0; i = input.indexOf('\n', i + 1)) (p.breaks ??= []).push(i + 1);
        p.lines = p.breaks?.length ?? 0;
      } else {
        const { source, start, end } = input;
        let o = owners.get(source);
        if (!o) {
          o = { source, rope: source.rope, version: source.ver, length: source.rope.length, lists: new Map() };
          owners.set(source, o);
        }
        let members = o.lists.get(this);
        if (!members) { o.lists.set(this, members = new Set()); this.#owners.add(o); }
        members.add(p);
        p.owner = o;
        p.id = ++nextId;
        this.#ids.set(p.id, p);
        p.anchors = [source.marker(start, 'before'), source.marker(end, 'after')];
        p.start = start; p.end = end; p.width = end - start;
        clip(p);
        p.lines = countLines(p);
      }
      this.#pieces.push(p);
      if (p.width) this.#width.add(p.index, p.width);
      if (p.lines) this.#lines.add(p.index, p.lines);
    }
  }
  get length() { return this.#width.total; }
  get modified() {
    for (const o of this.#owners) if (o.source.modified) return true;
    return false;
  }
  #unlink(p: Piece) {
    for (const m of p.anchors!) m.release();
    p.anchors = undefined; p.mapped = false;
    const o = p.owner!, members = o.lists.get(this)!;
    p.owner = undefined;
    this.#sources = undefined;
    this.#ids.delete(p.id);
    members.delete(p);
    if (!members.size) { o.lists.delete(this); this.#owners.delete(o); }
    if (!o.lists.size) { owners.delete(o.source); done(o); }
  }
  dispose() {
    if (!this.#changed) return;
    for (const o of this.#owners) for (const p of o.lists.get(this)!) this.#unlink(p);
    this.#changed = null;
    this.#pieces = [];
    this.#width = new Sums(0); this.#lines = new Sums(0); this.#transient = undefined;
  }
  notify(edits: readonly EdExcerptListEdit[]) { this.#changed?.(edits); }
  update(members: Set<Piece>, ops: EdAppliedOp[] | null, retirement?: string, keep?: readonly [number, number]): EdExcerptListEdit[] {
    const edits: EdExcerptListEdit[] = [];
    // Reverse sets are in view order. The prefix already reflects changes to
    // earlier pieces, so the resulting logical splices are sequential as well.
    for (const p of members) {
      const pos = this.#width.before(p.index), from = edits.length;
      const oldWidth = p.width, oldLines = p.lines;
      const intentional = keep !== undefined && p.start === keep[0] && p.end === keep[1];
      if (retirement || !advance(p, ops, pos, edits, intentional)) {
        if (retirement) stats.anchorVisits += 2;
        this.#unlink(p);
        p.literal = retirement ?? unavailable;
        p.width = p.literal.length;
        p.lines = 0;
        edits.length = from;
        edits.push([pos, oldWidth, p.width, p.id, true]);
      }
      if (p.width !== oldWidth) this.#width.add(p.index, p.width - oldWidth);
      if (p.lines !== oldLines) this.#lines.add(p.index, p.lines - oldLines);
    }
    return edits;
  }

  // During an early editing hook only the pending owners become synthetic.
  // Their widths remain stable, but their unavailable units contain no LF.
  #lineIndex() {
    if (!pendingOwners.size) return this.#lines;
    if (this.#transient?.at === pendingGeneration) return this.#transient.index;
    let sums = this.#lines;
    for (const o of pendingOwners) {
      const members = o.lists.get(this);
      if (!members || readable(o)) continue;
      for (const p of members) if (p.lines) {
        if (sums === this.#lines) sums = sums.copy();
        sums.add(p.index, -p.lines);
      }
    }
    this.#transient = { at: pendingGeneration, index: sums };
    return sums;
  }
  newlines() { return this.#lineIndex().total; }
  lineOf(p: number) {
    p = int(p);
    if (p <= 0) return 1;
    const sums = this.#lineIndex();
    if (p >= this.length) return sums.total + 1;
    const i = this.#width.find(p), base = this.#width.before(i), piece = this.#pieces[i], rel = p - base;
    let n = sums.before(i) + 1;
    if (!rel) return n;
    if (piece.breaks) {
      const a = piece.breaks;
      let lo = 0, hi = a.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] <= rel) lo = mid + 1; else hi = mid; }
      n += lo;
    } else if (piece.owner && piece.lines && readable(piece.owner)) {
      const r = piece.owner.rope, stop = Math.min(piece.hi, piece.start + rel);
      if (stop > piece.lo) n += r.lineOf(stop) - r.lineOf(piece.lo);
    }
    return n;
  }
  lineStart(n: number) {
    const sums = this.#lineIndex(), target = clamp(int(n) - 1, sums.total);
    if (!target) return 0;
    const i = sums.find(target - 1), p = this.#pieces[i], ordinal = target - sums.before(i);
    const rel = p.breaks ? p.breaks[ordinal - 1] : p.owner!.rope.lineStart(p.owner!.rope.lineOf(p.lo) + ordinal) - p.start;
    return this.#width.before(i) + rel;
  }

  #runs(from: number, to: number, visit: (piece: Piece, source: EdBuffer | null, local: number, view: number, length: number) => void) {
    if (from >= to) return;
    let i = this.#width.find(from), base = this.#width.before(i);
    for (; base < to; i++) {
      const p = this.#pieces[i], end = Math.min(to, base + p.width);
      let start = Math.max(from, base);
      if (start < end) {
        const o = p.owner;
        if (o && p.lo < p.hi && readable(o)) {
          const lo = base + p.lo - p.start, hi = base + p.hi - p.start;
          if (start < lo) {
            const stop = Math.min(end, lo);
            visit(p, null, start - base, start, stop - start);
            start = stop;
          }
          if (start < end && start < hi) {
            const stop = Math.min(end, hi);
            visit(p, o.source, p.start + start - base, start, stop - start);
            start = stop;
          }
        }
        if (start < end) visit(p, null, start - base, start, end - start);
      }
      base += p.width;
    }
  }
  spans(from: number, to: number, visit: Parameters<EdExcerptList['spans']>[2]) {
    this.#runs(clamp(int(from), this.length), clamp(int(to), this.length), (_p, source, local, view, len) => {
      stats.visibleUnits += len; stats.spanVisits++;
      visit(source, source ? local : 0, view, len);
    });
  }
  protected read(from: number, to: number) {
    let out = '';
    this.#runs(from, to, (p, source, local, _view, len) => {
      stats.visibleUnits += len; stats.spanVisits++;
      out += source ? source.rope.slice(local, local + len) : p.literal?.slice(local, local + len) ?? ' '.repeat(len);
    });
    return out;
  }
  protected codeUnitAt(p: number) {
    const i = this.#width.find(p), piece = this.#pieces[i], at = p - this.#width.before(i);
    if (piece.literal !== undefined) return piece.literal.charCodeAt(at);
    const o = piece.owner!, q = piece.start + at;
    return q >= piece.lo && q < piece.hi && readable(o) ? o.rope.charCodeAt(q) : 32;
  }

  #validGap(p: number) {
    return Number.isSafeInteger(p) && p >= 0 && p <= this.length && !splitGap(this, p);
  }
  #atGap<T>(p: number, side: Side | undefined, read: (piece: Piece, base: number, p: number) => T, emptyId?: number) {
    if (!this.#validGap(p)) return null;
    if (emptyId !== undefined) {
      const piece = this.#ids.get(emptyId);
      if (piece && accessibleEmpty(piece) && this.#width.before(piece.index) === p) return read(piece, p, p);
    }
    const left = (side ?? (p === this.length ? 'left' : 'right')) === 'left';
    const at = left ? p - 1 : p;
    const i = at >= 0 && at < this.length ? this.#width.find(at) : left ? 0 : this.#pieces.length - 1;
    const piece = this.#pieces[i], o = piece?.owner;
    if (!o || !piece.mapped || !readable(o)) return null;
    const base = this.#width.before(i), pos = piece.start + p - base, ch = piece.start + at - base;
    if (piece.width ? ch < piece.lo || ch >= piece.hi : p !== base) return null;
    return splitGap(o.rope, pos) ? null : read(piece, base, p);
  }
  location(p: number, side?: Side) { return this.#atGap(p, side, locate); }
  occurrenceAt(p: number, side?: Side, emptyId?: number) { return this.#atGap(p, side, describe, emptyId); }
  occurrence(id: number) {
    const piece = this.#ids.get(id);
    return piece?.mapped && readable(piece.owner!)
      ? describe(piece, this.#width.before(piece.index)) : null;
  }
  anchors(id: number): readonly [EdMarker, EdMarker] { return this.#ids.get(id)!.anchors!; }
  emptyOccurrenceAt(p: number, side: Side = 'right') {
    if (!this.#validGap(p)) return null;
    let i = p ? this.#width.find(p - 1) + 1 : 0;
    if (this.#width.before(i) !== p) return null;
    let last: Piece | undefined;
    for (; i < this.#pieces.length && !this.#pieces[i].width; i++) {
      const piece = this.#pieces[i];
      if (!accessibleEmpty(piece)) continue;
      if (side === 'right') return describe(piece, p);
      last = piece;
    }
    return last ? describe(last, p) : null;
  }
  sources() {
    if (this.#sources) return this.#sources;
    const seen = new Set<EdBuffer>();
    for (const piece of this.#pieces) if (piece.owner) seen.add(piece.owner.source);
    return this.#sources = Object.freeze([...seen]);
  }
  draftReader(occ: EdListOccurrence, body: Rope): EdTextReader { return new DraftReader(this, occ, body); }
  positions(source: EdBuffer, p: number) {
    const o = owners.get(source), members = o?.lists.get(this), out: number[] = [];
    if (!o || !members || !readable(o) || !Number.isSafeInteger(p) || p < 0 || p > o.length || splitGap(o.rope, p)) return out;
    for (const piece of members) if (piece.mapped && p >= piece.lo && p <= piece.hi) {
      const pos = this.#width.before(piece.index) + p - piece.start;
      if (!splitGap(this, pos)) out.push(pos);
    }
    return out;
  }
}

// Keep published bounds distinct from the ordinary markers: the latter can have
// moved before publication, and undo can restore their exact pre-splice gaps.
function advance(p: Piece, ops: EdAppliedOp[] | null, base: number, edits: EdExcerptListEdit[], intentional: boolean) {
  const o = p.owner!, r = o.rope, s = p.anchors![0].pos, e = p.anchors![1].pos;
  let start = p.start, end = p.end;
  const firstEdit = edits.length, oldLo = p.lo - start, oldHi = p.hi - start;
  if (!ops?.length) stats.anchorVisits += 2;
  for (const [at, removed, inserted] of ops ?? []) {
    stats.anchorVisits += 2;
    const del = removed.length, ins = inserted.length, stop = at + del, delta = ins - del;
    // Once an outside edit destroys the entire occurrence, later edits (even
    // undo) cannot prove that text at that position is the same occurrence.
    if (del && (start === end ? at < start && stop > end : at <= start && stop >= end) &&
        !(intentional && at === start && stop === end)) return false;
    const a = start < at ? start : start > stop || del && start === stop ? start + delta : at;
    const b = end < at ? end : end >= stop ? end + delta : at + ins;
    const from = Math.max(start, at), gone = Math.max(0, Math.min(end, stop) - from);
    const added = b - a - (end - start) + gone;
    if (gone || added) edits.push([base + from - start, gone, added, p.id]);
    start = a; end = b;
  }
  if (s === null || e === null || s < 0 || s > e || e > o.length || splitGap(r, s) || splitGap(r, e)) return false;
  if (s !== start || e !== end) {
    if (s >= end || e <= start) edits.push([base, end - start, e - s, p.id]);
    else {
      if (s !== start) edits.push([base, Math.max(0, s - start), Math.max(0, start - s), p.id]);
      if (e !== end) edits.push([base + Math.min(e, end) - s, Math.max(0, end - e), Math.max(0, e - end), p.id]);
    }
  }
  p.start = s; p.end = e; p.width = e - s;
  clip(p);
  if (edits.length !== firstEdit || p.lo - s !== oldLo || p.hi - s !== oldHi) p.lines = countLines(p);
  return true;
}

function tell(o: Owner, ops: EdAppliedOp[] | null, retirement?: string, id?: number) {
  let keep: readonly [number, number] | undefined;
  if (id !== undefined) outer: for (const members of o.lists.values()) for (const p of members) {
    // Capture the bounds before any occurrence (in this or another list) moves.
    if (p.id === id) { keep = [p.start, p.end]; break outer; }
  }
  const notices: [ExcerptList, EdExcerptListEdit[]][] = [];
  for (const [list, members] of o.lists) notices.push([list, list.update(members, ops, retirement, keep)]);
  // Every set of source spans is coherent before any observer can read them.
  for (const [list, edits] of notices) list.notify(edits);
}
function release(source: EdBuffer, merged = false) {
  const o = owners.get(source);
  if (!o) return;
  done(o);
  tell(o, null, merged ? `[unavailable: ${source.name.replace(/[\r\n]+/g, ' ')} merged on disk; refresh]` : unavailable);
}
function changed(source: EdBuffer, ops: EdAppliedOp[] | null) {
  const id = ops ? authorized.get(ops) : undefined;
  if (id !== undefined) authorized.delete(ops!);
  const o = owners.get(source);
  if (!o) return;
  if (source.rope !== o.rope) { release(source); return; }
  if (!ops && pendingOwners.has(o) && o.version !== source.ver) return; // restriction changed inside an early hook
  const count = source.ver - o.version;
  if (count && count !== ops?.length) { release(source); return; }
  let length = o.length;
  if (count) for (const [at, del, ins] of ops!) {
    if (!Number.isSafeInteger(at) || at < 0 || at + del.length > length) { release(source); return; }
    length += ins.length - del.length;
  }
  if (length !== source.rope.length) { release(source); return; }
  o.version = source.ver; o.length = length;
  done(o);
  tell(o, count ? ops : null, undefined, count ? id : undefined);
}

globalThis.EdExcerptLists = {
  limits, stats, release, changed,
  authorize: (ops, id) => { authorized.set(ops, id); },
  create: (pieces, onChange) => new ExcerptList(pieces, onChange),
  has: source => owners.has(source),
  pending(source) {
    const o = owners.get(source);
    if (o && !pendingOwners.has(o)) { pendingOwners.add(o); pendingGeneration++; }
  },
};
})();
