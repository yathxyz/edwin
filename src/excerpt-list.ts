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

class ExcerptList implements EdExcerptList {
  #pieces: Piece[] = [];
  #owners = new Set<Owner>();
  #width: Sums;
  #lines: Sums;
  #transient?: { at: number; index: Sums };
  #changed: ((edits: readonly EdExcerptListEdit[]) => void) | null;

  constructor(pieces: readonly EdExcerptPiece[], changed: (edits: readonly EdExcerptListEdit[]) => void) {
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
  get flat() { return null; }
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
  update(members: Set<Piece>, ops: EdAppliedOp[] | null, retired: boolean): EdExcerptListEdit[] {
    const edits: EdExcerptListEdit[] = [];
    this.#transient = undefined;
    // Reverse sets are in view order. The prefix already reflects changes to
    // earlier pieces, so the resulting logical splices are sequential as well.
    for (const p of members) {
      const pos = this.#width.before(p.index), from = edits.length;
      const oldWidth = p.width, oldLines = p.lines;
      if (retired || !advance(p, ops, pos, edits)) {
        if (retired) stats.anchorVisits += 2;
        this.#unlink(p);
        p.literal = unavailable;
        p.width = unavailable.length;
        p.lines = 0;
        edits.length = from;
        edits.push([pos, oldWidth, p.width, true]);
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
  slice(a = 0, b = Infinity) {
    let out = '';
    this.#runs(sliceGap(a, this.length), sliceGap(b, this.length), (p, source, local, _view, len) => {
      stats.visibleUnits += len; stats.spanVisits++;
      out += source ? source.rope.slice(local, local + len) : p.literal?.slice(local, local + len) ?? ' '.repeat(len);
    });
    return out;
  }
  substring(a: number, b = Infinity) {
    a = clamp(int(a), this.length); b = clamp(int(b), this.length);
    return a <= b ? this.slice(a, b) : this.slice(b, a);
  }
  toString() { return this.slice(); }
  valueOf() { return this.toString(); }
  charCodeAt(p: number) {
    p = int(p);
    if (p < 0 || p >= this.length) return NaN;
    const i = this.#width.find(p), piece = this.#pieces[i], at = p - this.#width.before(i);
    if (piece.literal !== undefined) return piece.literal.charCodeAt(at);
    const o = piece.owner!, q = piece.start + at;
    return q >= piece.lo && q < piece.hi && readable(o) ? o.rope.charCodeAt(q) : 32;
  }
  charAt(p: number) { return this.at(int(p)) ?? ''; }
  at(p: number) {
    if (!Number.isInteger(p) || p < 0 || p >= this.length) return undefined;
    return String.fromCharCode(this.charCodeAt(p));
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
      const at = this.slice(p, Math.min(n, p + step + len - 1)).indexOf(needle);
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
      const start = Math.max(0, p + 1 - step), at = this.slice(start, p + len).lastIndexOf(needle);
      if (at >= 0) return start + at;
    }
    return -1;
  }

  location(p: number, side?: 'left' | 'right') {
    if (!Number.isSafeInteger(p) || p < 0 || p > this.length || splitGap(this, p)) return null;
    const left = (side ?? (p === this.length ? 'left' : 'right')) === 'left';
    const at = left ? p - 1 : p;
    const i = at >= 0 && at < this.length ? this.#width.find(at) : left ? 0 : this.#pieces.length - 1;
    const piece = this.#pieces[i], o = piece?.owner;
    if (!o || !piece.mapped || !readable(o)) return null;
    const base = this.#width.before(i), pos = piece.start + p - base, ch = piece.start + at - base;
    if (piece.width ? ch < piece.lo || ch >= piece.hi : p !== base) return null;
    return splitGap(o.rope, pos) ? null : { source: o.source, pos, id: piece.id };
  }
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
function advance(p: Piece, ops: EdAppliedOp[] | null, base: number, edits: EdExcerptListEdit[]) {
  const o = p.owner!, r = o.rope, s = p.anchors![0].pos, e = p.anchors![1].pos;
  let start = p.start, end = p.end;
  const firstEdit = edits.length, oldLo = p.lo - start, oldHi = p.hi - start;
  if (!ops?.length) stats.anchorVisits += 2;
  for (const [at, removed, inserted] of ops ?? []) {
    stats.anchorVisits += 2;
    const del = removed.length, ins = inserted.length, stop = at + del, delta = ins - del;
    // Once an outside edit destroys the entire occurrence, later edits (even
    // undo) cannot prove that text at that position is the same occurrence.
    if (del && (start === end ? at < start && stop > end : at <= start && stop >= end)) return false;
    const a = start < at ? start : start > stop || del && start === stop ? start + delta : at;
    const b = end < at ? end : end >= stop ? end + delta : at + ins;
    const from = Math.max(start, at), gone = Math.max(0, Math.min(end, stop) - from);
    const added = b - a - (end - start) + gone;
    if (gone || added) edits.push([base + from - start, gone, added]);
    start = a; end = b;
  }
  if (s === null || e === null || s < 0 || s > e || e > o.length || splitGap(r, s) || splitGap(r, e)) return false;
  if (s !== start || e !== end) {
    if (s >= end || e <= start) edits.push([base, end - start, e - s]);
    else {
      if (s !== start) edits.push([base, Math.max(0, s - start), Math.max(0, start - s)]);
      if (e !== end) edits.push([base + Math.min(e, end) - s, Math.max(0, end - e), Math.max(0, e - end)]);
    }
  }
  p.start = s; p.end = e; p.width = e - s;
  clip(p);
  if (edits.length !== firstEdit || p.lo - s !== oldLo || p.hi - s !== oldHi) p.lines = countLines(p);
  return true;
}

function tell(o: Owner, ops: EdAppliedOp[] | null, retired: boolean) {
  const notices: [ExcerptList, EdExcerptListEdit[]][] = [];
  for (const [list, members] of o.lists) notices.push([list, list.update(members, ops, retired)]);
  // Every set of source spans is coherent before any observer can read them.
  for (const [list, edits] of notices) list.notify(edits);
}
function release(source: EdBuffer) {
  const o = owners.get(source);
  if (!o) return;
  done(o);
  tell(o, null, true);
}
function changed(source: EdBuffer, ops: EdAppliedOp[] | null) {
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
  tell(o, count ? ops : null, false);
}

globalThis.EdExcerptLists = {
  limits, stats, release, changed,
  create: (pieces, onChange) => new ExcerptList(pieces, onChange),
  has: source => owners.has(source),
  pending(source) {
    const o = owners.get(source);
    if (o && !pendingOwners.has(o)) { pendingOwners.add(o); pendingGeneration++; }
  },
};
})();
