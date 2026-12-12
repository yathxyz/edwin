/* Buffer text: a chunked rope. The text is a list of string chunks of about 2K characters, with
   prefix sums of chunk lengths and newline counts kept lazily. An edit rewrites one or two chunks
   and marks the prefix sums dirty from there, so it costs O(chunk + chunks) instead of the O(n)
   copy that rebuilding one big JS string costs (V8 joins slice + insert + slice into a cons string
   and flattens it, copying every character, on the next index or search).
   The rope answers the reads that run on every key (characters, short slices, line starts, line
   numbers, newline searches) itself. Code that wants the whole text as one string calls
   toString(); the joined string is cached until the next edit, and the chunks are re-pointed into
   it so the text is kept in memory once. The read methods have the names and the semantics of
   the String methods, so helpers written for strings accept a rope too. */
(function () {
/* The module is a function so a worker can be built from its source (globalThis.ropeSource). */
function ropeModule(g: typeof globalThis) {
'use strict';
const TARGET = 2048, MAX = 4096, MIN = 256;

/* A copy of S that does not keep its parent alive. V8 makes a slice of 13 or more characters a view
   into the parent string, so a short piece of a 10MB text kept in the edit log or a register would
   keep all 10MB. Slicing a concatenation flattens it into a new string first. */
function own(s: string) { return s.length < 13 ? s : (s + ' ').slice(0, -1); }
function countNL(s: string) { let n = 0; for (let k = s.indexOf('\n'); k >= 0; k = s.indexOf('\n', k + 1)) n++; return n; }
// A chunk's trailing CR counts as a break here. Prefix sums join a CRLF split across chunks.
const endings = /\r\n?|\n/g;
function addChunk(s: string, chunks: string[], nls: number[], crs: number[]) {
  let lf = 0, cr = 0;
  endings.lastIndex = 0;
  while (endings.test(s)) { if (s.charCodeAt(endings.lastIndex - 1) === 10) lf++; else cr++; }
  chunks.push(s); nls.push(lf); crs.push(cr);
}
function isHigh(c: number) { return c >= 0xD800 && c <= 0xDBFF; }
/* Split S into chunks of about TARGET characters, never between the halves of a surrogate pair. */
function chunkify(s: string, out: string[], nls: number[], crs: number[]) {
  const n = s.length;
  if (n <= MAX) { if (n) addChunk(s, out, nls, crs); return; }
  let k = 0;
  while (k < n) {
    let e = Math.min(n, k + TARGET);
    if (n - e < MIN) e = n;
    if (e < n && isHigh(s.charCodeAt(e - 1))) e++;
    addChunk(s.slice(k, e), out, nls, crs);
    k = e;
  }
}

class Rope {
  declare ch: string[];
  declare nl: number[];
  declare cr: number[];
  declare universal: Int32Array;
  declare off: Int32Array;
  declare nlo: Int32Array;
  declare len: number;
  /* the first chunk whose prefix sums are stale, or -1 */
  declare dirty: number;
  declare flat: string | null;
  declare ci: number;
  declare static flattens: number;
  declare static diffLines: (a: string, b: string, limit?: number) => [number, number, string][];
  declare static view: (read: () => EdTextViewRange | null) => EdTextReader;
  declare static changedLines: (a: string, b: string, limit?: number) => [number, number][];
  declare static lineHunks: RopeConstructor['lineHunks'];
  constructor(s?: string) {
    this.off = new Int32Array(16); this.nlo = new Int32Array(16); this.universal = new Int32Array(16);
    this.reset(s || '');
  }
  static from(s: string) { return new Rope(s); }
  /* Copy the index, not the immutable text chunks. */
  fork() {
    const fork = new Rope();
    fork.ch = this.ch.slice(); fork.nl = this.nl.slice(); fork.cr = this.cr.slice();
    fork.len = this.len; fork.flat = this.flat;
    return fork;
  }
  /* Take only the chunks intersecting a private edit window. Whole chunks are immutable;
     only the two cut edges need new newline counts. */
  stage(start: number, end: number) {
    const local = new Rope();
    if (start < end) {
      const first = this.find(start), last = this.find(end - 1), { ch, nl, off } = this;
      for (let k = first; k <= last; k++) {
        const a = Math.max(start, off[k]), b = Math.min(end, off[k + 1]);
        if (a === off[k] && b === off[k + 1]) {
          local.ch.push(ch[k]); local.nl.push(nl[k]); local.cr.push(this.cr[k]);
        } else {
          addChunk(ch[k].slice(a - off[k], b - off[k]), local.ch, local.nl, local.cr);
        }
      }
      local.len = end - start; local.flat = null;
    }
    return new RopeWindow(local, start, this.len - end, this.lineOf(start) - 1);
  }
  /* Replace the whole text. */
  reset(s: string) {
    this.ch = []; this.nl = []; this.cr = [];
    chunkify(s, this.ch, this.nl, this.cr);
    this.len = s.length; this.flat = s; this.dirty = 0; this.ci = 0;
  }
  /* Append a prepared stream chunk without looking up or flattening the existing text. */
  append(s: string) {
    if (!s) return;
    const previous = Math.max(0, this.ch.length - 1);
    this.dirty = this.dirty < 0 ? previous : Math.min(this.dirty, previous);
    this.flat = null;
    chunkify(s, this.ch, this.nl, this.cr);
    this.len += s.length;
  }
  get length() { return this.len; }
  /* Bring the prefix sums up to date. */
  fix() {
    if (this.dirty < 0) return;
    const C = this.ch.length;
    if (this.off.length < C + 1) {
      const cap = Math.max(C + 1, this.off.length * 2);
      const o = new Int32Array(cap), n = new Int32Array(cap);
      o.set(this.off.subarray(0, Math.min(this.dirty + 1, this.off.length))); n.set(this.nlo.subarray(0, Math.min(this.dirty + 1, this.nlo.length)));
      const u = new Int32Array(cap);
      u.set(this.universal.subarray(0, this.dirty + 1)); this.universal = u;
      this.off = o; this.nlo = n;
    }
    const off = this.off, nlo = this.nlo, ch = this.ch, nl = this.nl;
    let k = this.dirty;
    if (k === 0) { off[0] = 0; nlo[0] = 0; }
    const universal = this.universal;
    for (; k < C; k++) {
      off[k + 1] = off[k] + ch[k].length; nlo[k + 1] = nlo[k] + nl[k];
      const split = this.cr[k] && ch[k].endsWith('\r') && ch[k + 1]?.startsWith('\n');
      universal[k + 1] = universal[k] + nl[k] + this.cr[k] - (split ? 1 : 0);
    }
    this.dirty = -1;
  }
  /* Index of the chunk holding position P (the last chunk for P = length). */
  find(p: number) {
    this.fix();
    const C = this.ch.length, off = this.off;
    let i = this.ci;
    if (i < C && off[i] <= p && (p < off[i + 1] || (i === C - 1 && p <= off[C]))) return i;
    let lo = 0, hi = C - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (off[m] <= p) lo = m; else hi = m - 1; }
    this.ci = lo;
    return lo;
  }
  toString() {
    if (this.flat !== null) return this.flat;
    const s = this.ch.length === 1 ? this.ch[0] : this.ch.join('');
    this.flat = s;
    /* Point the chunks into the joined string, so the text is held once. */
    if (this.ch.length > 1) {
      this.fix();
      const off = this.off;
      for (let k = 0; k < this.ch.length; k++) this.ch[k] = s.slice(off[k], off[k + 1]);
    }
    Rope.flattens++;
    return s;
  }
  valueOf() { return this.toString(); }
  charCodeAt(p: number) {
    if (this.flat !== null) return this.flat.charCodeAt(p);
    if (!(p >= 0 && p < this.len)) return NaN;
    const i = this.find(p);
    return this.ch[i].charCodeAt(p - this.off[i]);
  }
  charAt(p: number) {
    if (this.flat !== null) return this.flat.charAt(p);
    if (!(p >= 0 && p < this.len)) return '';
    const i = this.find(p);
    return this.ch[i][p - this.off[i]];
  }
  /* Like s[p]: the character, or undefined outside the text. */
  at(p: number) {
    if (this.flat !== null) return this.flat[p];
    if (!(p >= 0 && p < this.len)) return undefined;
    const i = this.find(p);
    return this.ch[i][p - this.off[i]];
  }
  codePointAt(p: number) {
    const c = this.charCodeAt(p);
    if (isHigh(c) && p + 1 < this.len) { const d = this.charCodeAt(p + 1); if (d >= 0xDC00 && d <= 0xDFFF) return (c - 0xD800) * 0x400 + d - 0xDC00 + 0x10000; }
    return c !== c ? undefined : c;
  }
  slice(a?: number, b?: number) {
    if (this.flat !== null) { const s = this.flat.slice(a, b); return s.length * 4 < this.len ? own(s) : s; }
    const n = this.len;
    a = a === undefined ? 0 : a < 0 ? Math.max(0, n + a) : Math.min(a, n);
    b = b === undefined ? n : b < 0 ? Math.max(0, n + b) : Math.min(b, n);
    if (b <= a) return '';
    const i = this.find(a), j = this.find(b - 1), off = this.off, ch = this.ch;
    if (i === j) return own(ch[i].slice(a - off[i], b - off[i]));
    let s = ch[i].slice(a - off[i]);
    for (let k = i + 1; k < j; k++) s += ch[k];
    s += ch[j].slice(0, b - off[j]);
    s.charCodeAt(0); /* flatten the concatenation, so it holds no views into the chunks */
    return s;
  }
  substring(a: number, b?: number) { return this.slice(Math.max(0, Math.min(a, b === undefined ? a : b)), b === undefined ? undefined : Math.max(a, b)); }
  indexOf(needle: string, from?: number) {
    if (this.flat !== null) return this.flat.indexOf(needle, from);
    from = from === undefined || from < 0 ? 0 : from | 0;
    if (from > this.len) return needle === '' ? this.len : -1;
    if (needle === '') return from;
    const ch = this.ch, C = ch.length, L = needle.length;
    let i = this.find(from), off = this.off;
    if (L === 1) {
      for (let k = i, rel = from - off[i]; k < C; k++, rel = 0) { const q = ch[k].indexOf(needle, rel); if (q >= 0) return off[k] + q; }
      return -1;
    }
    /* Avoid copying a many-chunk overlap for every chunk when the needle itself is long. */
    if (L > TARGET) return this.toString().indexOf(needle, from);
    /* A longer needle can straddle chunks: search each chunk with the tail of the one before. */
    for (let k = i; k < C; k++) {
      const base = Math.max(off[k] - (L - 1), from);
      const s = this.slice(base, Math.min(this.len, off[k + 1] + 0));
      const q = s.indexOf(needle);
      if (q >= 0) return base + q;
    }
    return -1;
  }
  lastIndexOf(needle: string, from?: number) {
    if (this.flat !== null) return this.flat.lastIndexOf(needle, from);
    const n = this.len, L = needle.length;
    let start = from === undefined || from !== from ? n : Math.max(0, Math.min(from | 0, n));
    if (L === 0) return Math.min(start, n);
    if (start > n - L) start = n - L;
    if (start < 0) return -1;
    /* find() may reallocate this.off (fix), so read the arrays after it. */
    let i = this.find(start);
    const ch = this.ch, off = this.off;
    if (L === 1) {
      for (let k = i, rel = start - off[i]; k >= 0; k--) { const q = ch[k].lastIndexOf(needle, rel); if (q >= 0) return off[k] + q; if (k > 0) rel = ch[k - 1].length - 1; }
      return -1;
    }
    if (L > TARGET) return this.toString().lastIndexOf(needle, start);
    for (let k = i; k >= 0; k--) {
      const end = Math.min(n, (k === i ? start : off[k + 1] - 1) + L);
      const base = off[k];
      const s = this.slice(base, end);
      const q = s.lastIndexOf(needle);
      if (q >= 0) return base + q;
    }
    return -1;
  }
  /* Newlines in the whole text. */
  newlines() { this.fix(); const C = this.ch.length; return C ? this.nlo[C] : 0; }
  /* 1-based line number of position P: one more than the newlines before P. */
  lineOf(p: number, universal = false) {
    if (p <= 0 || this.len === 0) return 1;
    if (p >= this.len) { this.fix(); return (universal ? this.universal : this.nlo)[this.ch.length] + 1; }
    const i = this.find(p - 1), s = this.ch[i], rel = p - this.off[i];
    const counts = universal ? this.universal : this.nlo;
    let n = counts[i];
    if (universal && counts[i + 1] - n !== this.nl[i]) {
      endings.lastIndex = 0;
      while (endings.test(s) && endings.lastIndex <= rel && n < counts[i + 1]) n++;
      return n + 1;
    }
    for (let k = s.indexOf('\n'); k >= 0 && k < rel; k = s.indexOf('\n', k + 1)) n++;
    return n + 1;
  }
  /* Start of line N (1-based); past the last line, the start of the last line. */
  lineStart(n: number, universal = false) {
    if (n <= 1 || this.len === 0) return 0;
    this.fix();
    const C = this.ch.length, nlo = universal ? this.universal : this.nlo;
    let target = n - 1;
    const total = nlo[C];
    if (target > total) target = total;
    if (target === 0) return 0;
    /* The chunk that holds the TARGETth newline: nlo[i] < target <= nlo[i + 1]. */
    let lo = 0, hi = C - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (nlo[m + 1] < target) lo = m + 1; else hi = m; }
    const s = this.ch[lo];
    let need = target - nlo[lo], k = -1;
    if (universal && nlo[lo + 1] - nlo[lo] !== this.nl[lo]) {
      endings.lastIndex = 0;
      while (need-- > 0) endings.test(s);
      return this.off[lo] + endings.lastIndex;
    }
    while (need-- > 0) k = s.indexOf('\n', k + 1);
    return this.off[lo] + k + 1;
  }
  /* Undo one attempted splice, even if it threw after changing a chunk
     table. Splice may coalesce either neighbour; everything outside those
     chunks stays put. Multiple checkpoints must be restored in reverse. */
  spliceCheckpoint(pos: number, del: number) {
    const n = this.ch.length, first = this.find(pos);
    const a = Math.max(0, first - 1), end = Math.min(n, (del ? this.find(pos + del - 1) : first) + 2);
    const ch = this.ch.slice(a, end), nl = this.nl.slice(a, end), cr = this.cr.slice(a, end);
    const keep = n - (end - a), { len, flat } = this;
    return () => {
      this.ch.splice(a, this.ch.length - keep, ...ch);
      this.nl.splice(a, this.nl.length - keep, ...nl);
      this.cr.splice(a, this.cr.length - keep, ...cr);
      this.len = len; this.flat = flat; this.ci = 0;
      const dirty = Math.max(0, a - 1);
      this.dirty = this.dirty < 0 ? dirty : Math.min(this.dirty, dirty);
    };
  }
  /* Replace DEL characters at POS with INS; return the removed text. */
  splice(pos: number, del: number, ins: string) {
    const n = this.len;
    if (pos < 0) pos = 0; if (pos > n) pos = n;
    if (pos + del > n) del = n - pos;
    if (!del && !ins) return '';
    const removed = del ? this.slice(pos, pos + del) : '';
    this.flat = null;
    const ch = this.ch, nl = this.nl;
    if (!ch.length) { chunkify(ins, ch, nl, this.cr); this.len = ins.length; this.dirty = 0; return removed; }
    const end = pos + del;
    const i = this.find(pos);
    const j = del ? this.find(end - 1) : i;
    const off = this.off;
    const left = ch[i].slice(0, pos - off[i]), right = ch[j].slice(end - off[j]);
    let mid = left + ins + right;
    mid.charCodeAt(0); /* flatten now, so the new chunk drops its references to the old pieces */
    let a = i, b = j;
    /* Keep chunks from getting tiny: fold a short result into a neighbour. */
    if (mid.length < MIN) {
      if (b + 1 < ch.length && ch[b + 1].length + mid.length <= MAX) { b++; mid += ch[b]; }
      else if (a > 0 && ch[a - 1].length + mid.length <= MAX) { a--; mid = ch[a] + mid; }
    }
    if (mid.length && mid.length <= MAX) {
      let lines = countNL(ins) - countNL(removed);
      let checkCR = left.endsWith('\r') || ins.includes('\r');
      for (let k = a; k <= b; k++) { lines += nl[k]; checkCR ||= this.cr[k] > 0; }
      let cr = 0;
      if (checkCR) for (let k = mid.indexOf('\r'); k >= 0; k = mid.indexOf('\r', k + 1)) if (mid.charCodeAt(k + 1) !== 10) cr++;
      if (a === b) { ch[a] = mid; nl[a] = lines; this.cr[a] = cr; }
      else { ch.splice(a, b - a + 1, mid); nl.splice(a, b - a + 1, lines); this.cr.splice(a, b - a + 1, cr); }
    } else {
      const pieces: string[] = [], pnl: number[] = [], pcr: number[] = [];
      chunkify(mid, pieces, pnl, pcr);
      ch.splice(a, b - a + 1, ...pieces);
      nl.splice(a, b - a + 1, ...pnl);
      this.cr.splice(a, b - a + 1, ...pcr);
    }
    this.len = n - del + ins.length;
    const previous = Math.max(0, a - 1);
    this.dirty = this.dirty < 0 ? previous : Math.min(this.dirty, previous);
    this.ci = Math.min(a, Math.max(0, ch.length - 1));
    return removed;
  }
}
Rope.flattens = 0;

/* A detached edit window. Only reads in the captured interval are supported; its
   coordinates (including the shifted source EOF) are those of the planned source. */
class RopeWindow implements EdRopeWindow {
  declare readonly local: Rope;
  declare readonly offset: number;
  declare private readonly tail: number;
  declare private readonly linesBefore: number;
  constructor(local: Rope, offset: number, tail: number, linesBefore: number) {
    this.local = local; this.offset = offset; this.tail = tail; this.linesBefore = linesBefore;
  }
  get length() { return this.offset + this.local.length + this.tail; }
  at(p: number) { return this.local.at(p - this.offset); }
  charCodeAt(p: number) { return this.local.charCodeAt(p - this.offset); }
  codePointAt(p: number) { return this.local.codePointAt(p - this.offset); }
  slice(a = this.offset, b = this.offset + this.local.length) {
    return this.local.slice(Math.max(0, a - this.offset), Math.max(0, b - this.offset));
  }
  indexOf(needle: string, from = this.offset) {
    const p = this.local.indexOf(needle, Math.max(0, from - this.offset));
    return p < 0 ? -1 : this.offset + p;
  }
  lastIndexOf(needle: string, from = this.offset + this.local.length) {
    if (from < this.offset) return -1;
    const p = this.local.lastIndexOf(needle, Math.min(from - this.offset, this.local.length));
    return p < 0 ? -1 : this.offset + p;
  }
  lineOf(p: number) { return this.linesBefore + this.local.lineOf(p - this.offset); }
  lineStart(n: number) { return this.offset + this.local.lineStart(n - this.linesBefore); }
  splice(pos: number, del: number, ins: string) { return this.local.splice(pos - this.offset, del, ins); }
}

const viewLength = (r: EdTextViewRange) => r.projection?.length ?? r.end - r.start;
function viewSourcePoint(r: EdTextViewRange, p: number) {
  if (!r.projection) return r.start + p;
  const l = r.projection.at(r.projection.lineAt(p));
  return r.start + l.source + p - l.logical;
}
function viewSlice(r: EdTextViewRange, a: number, b: number) {
  const m = r.projection;
  if (!m) return r.rope.slice(r.start + a, r.start + b);
  let i = m.lineAt(a), out = '';
  while (a < b) {
    const l = m.at(i++), e = Math.min(b, i < m.count ? m.at(i).logical : m.length);
    out += r.rope.slice(r.start + l.source + a - l.logical, r.start + l.source + e - l.logical);
    a = e;
  }
  return out;
}
function viewSearch(r: EdTextViewRange, needle: string, from: number, back: boolean) {
  const m = r.projection!, len = needle.length, nl = needle.indexOf('\n');
  for (let i = m.lineAt(from); i >= 0 && i < m.count; i += back ? -1 : 1) {
    const l = m.at(i), next = i + 1 < m.count ? m.at(i + 1) : null, end = next?.logical ?? m.length;
    if (nl >= 0) {
      // The first LF fixes the match's only possible alignment on this line.
      if (!next) continue;
      const p = end - 1 - nl;
      if (p >= l.logical && (back ? p <= from : p >= from) && p + len <= m.length &&
          (len === 1 || viewSlice(r, p, p + len) === needle)) return p;
    } else {
      const a = back ? l.logical : Math.max(l.logical, from), b = back ? Math.min(end, from + len) : end;
      if (b - a < len) continue;
      const s = r.rope.slice(r.start + l.source + a - l.logical, r.start + l.source + b - l.logical);
      const p = back ? s.lastIndexOf(needle) : s.indexOf(needle);
      if (p >= 0) return a + p;
    }
  }
  return -1;
}

/* A live, read-only rope interval, optionally with physical line prefixes removed. */
class RopeView {
  #read: () => EdTextViewRange | null;
  constructor(read: () => EdTextViewRange | null) { this.#read = read; }
  get flat() { return null; }
  get length() { const r = this.#read(); return r ? viewLength(r) : 0; }
  toString() {
    const r = this.#read();
    if (!r) return '';
    if (!r.projection) return r.rope.slice(r.start, r.end);
    const cached = r.materialized ??= { text: viewSlice(r, 0, viewLength(r)), changes: [] };
    if (cached.changes.length) {
      let out = '', p = 0;
      for (const { start, end, oldStart, oldEnd } of cached.changes) {
        out += cached.text.slice(p, oldStart) + viewSlice(r, start, end);
        p = oldEnd;
      }
      cached.text = out + cached.text.slice(p);
      cached.changes.length = 0;
    }
    return cached.text;
  }
  valueOf() { return this.toString(); }
  at(p: number) {
    const r = this.#read();
    return r && Number.isInteger(p) && p >= 0 && p < viewLength(r) ? r.rope.at(viewSourcePoint(r, p)) : undefined;
  }
  charAt(p: number) { return this.at(Math.trunc(p) || 0) ?? ''; }
  charCodeAt(p: number) {
    const r = this.#read();
    p = Math.trunc(p) || 0;
    return r && p >= 0 && p < viewLength(r) ? r.rope.charCodeAt(viewSourcePoint(r, p)) : NaN;
  }
  codePointAt(p: number) {
    const r = this.#read();
    p = Math.trunc(p) || 0;
    if (!r || p < 0 || p >= viewLength(r)) return undefined;
    const at = viewSourcePoint(r, p);
    return p + 1 < viewLength(r) ? r.rope.codePointAt(at) : r.rope.charCodeAt(at);
  }
  slice(a = 0, b = Infinity) {
    const r = this.#read();
    if (!r) return '';
    const n = viewLength(r);
    const index = (p: number) => { p = Math.trunc(p) || 0; return p < 0 ? Math.max(0, n + p) : Math.min(p, n); };
    a = index(a); b = index(b);
    return a < b ? viewSlice(r, a, b) : '';
  }
  substring(a: number, b = Infinity) {
    a = Math.max(0, Math.trunc(a) || 0); b = Math.max(0, Math.trunc(b) || 0);
    return a <= b ? this.slice(a, b) : this.slice(b, a);
  }
  indexOf(needle: string, from = 0) {
    const r = this.#read(), n = r ? viewLength(r) : 0;
    from = Math.max(0, Math.min(Math.trunc(from) || 0, n));
    const len = needle.length;
    if (!len) return from;
    if (!r || from + len > n) return -1;
    if (r.projection) return viewSearch(r, needle, from, false);
    const source = r.rope, offset = 'offset' in source ? source.offset : 0;
    const rope = 'local' in source ? source.local : source, start = r.start - offset, end = r.end - offset, at = start + from;
    if (len > TARGET) { const q = rope.slice(at, end).indexOf(needle); return q < 0 ? -1 : from + q; }
    // Search chunk-local strings, with enough overlap for a match straddling a chunk boundary.
    let k = rope.find(at);
    const { off, ch } = rope;
    for (let base = at; base + len <= end; base = off[++k]) {
      const endChunk = off[k + 1], stop = Math.min(end, endChunk + len - 1);
      if (stop <= endChunk) {
        const q = ch[k].indexOf(needle, base - off[k]);
        if (q >= 0) return off[k] + q + len <= end ? off[k] + q - start : -1;
      } else {
        const q = rope.slice(base, stop).indexOf(needle);
        if (q >= 0) return base + q - start;
      }
    }
    return -1;
  }
  lastIndexOf(needle: string, from = Infinity) {
    const r = this.#read(), n = r ? viewLength(r) : 0;
    from = Math.max(0, Math.min(Number.isNaN(from) ? n : Math.trunc(from), n));
    const len = needle.length;
    if (!len) return from;
    if (!r || len > n) return -1;
    if (r.projection) return viewSearch(r, needle, Math.min(from, n - len), true);
    const source = r.rope, offset = 'offset' in source ? source.offset : 0;
    const rope = 'local' in source ? source.local : source, start = r.start - offset, at = start + Math.min(from, n - len);
    if (len > TARGET) return rope.slice(start, at + len).lastIndexOf(needle);
    let k = rope.find(at);
    const { off, ch } = rope;
    for (let p = at; p >= start; p = off[k--] - 1) {
      if (p + len <= off[k + 1]) {
        const q = ch[k].lastIndexOf(needle, p - off[k]);
        if (q >= 0) return off[k] + q >= start ? off[k] + q - start : -1;
      } else {
        const base = Math.max(start, off[k]), q = rope.slice(base, p + len).lastIndexOf(needle);
        if (q >= 0) return base + q - start;
      }
    }
    return -1;
  }
  lineOf(p: number, universal = false) {
    const r = this.#read();
    p = Math.trunc(p) || 0;
    if (!r || p <= 0) return 1;
    if (universal) {
      const source = r.rope, base = 'local' in source ? source.offset : 0, rope = 'local' in source ? source.local : source;
      const end = Math.min(p, viewLength(r)), at = viewSourcePoint(r, end) - base;
      // The view may end between an owner's CR and LF, making its final CR a lone break.
      const split = end > 0 && at === r.end - base && rope.charCodeAt(at - 1) === 13 && rope.charCodeAt(at) === 10;
      return rope.lineOf(at, true) - rope.lineOf(r.start - base, true) + (split ? 2 : 1);
    }
    if (r.projection) return r.projection.lineAt(Math.min(p, r.projection.length)) + 1;
    const first = r.firstLine ??= r.rope.lineOf(r.start);
    const line = p >= r.end - r.start ? r.lastLine ??= r.rope.lineOf(r.end) : r.rope.lineOf(r.start + p);
    return line - first + 1;
  }
  newlines() { return this.lineOf(Infinity) - 1; }
  lineStart(n: number, universal = false) {
    const r = this.#read();
    if (!r || n <= 1) return 0;
    if (universal) {
      const source = r.rope, base = 'local' in source ? source.offset : 0, rope = 'local' in source ? source.local : source;
      const first = rope.lineOf(r.start - base, true), line = Math.min(n, this.lineOf(Infinity, true));
      if (line <= 1) return 0;
      const at = rope.lineStart(first + line - 1, true) + base - r.start;
      if (at >= r.end - r.start) return viewLength(r);
      const m = r.projection;
      if (!m) return at;
      const row = m.at(m.lineAt(at, 'start'));
      return row.logical + Math.max(0, at - row.source);
    }
    if (r.projection) return r.projection.at(Math.min(n, r.projection.count) - 1).logical;
    const first = r.firstLine ??= r.rope.lineOf(r.start), last = r.lastLine ??= r.rope.lineOf(r.end);
    return Math.max(0, r.rope.lineStart(Math.min(first + n - 1, last)) - r.start);
  }
}
Rope.view = read => new RopeView(read);

/* ---------- the line diff ----------
   The edits that turn text A into text B, changing only the lines that differ: a Myers diff of the lines
   (each with its newline), each hunk then shrunk by its common prefix and suffix of characters without
   splitting a surrogate pair. The result is [pos, del, ins] ops in sequential coordinates (each op's
   position counts the ops before it as applied), for applyOps. Myers costs O((N + M) D) time and O(D^2)
   space for D differing lines (lines compared as numbers, one per distinct line); past MAX_D differing lines
   or LIMIT units of work it gives up and returns the one span between the common prefix and
   suffix, the whole replace. The same algorithm as edwind's diffOps (disk-merge.mts). */
const LIMIT = 5000000, MAX_D = 1000;
function lines(s: string) {
  const out: string[] = [];
  for (let i = 0; ;) { const j = s.indexOf('\n', i); if (j < 0) { if (i < s.length) out.push(s.slice(i)); return out; } out.push(s.slice(i, j + 1)); i = j + 1; }
}
/* Hunks [a0, a1, b0, b1] (A[a0, a1) replaced by B[b0, b1)) of line arrays A and B, or null past the limits. */
function hunks(A: string[], B: string[], limit = LIMIT): EdLineHunk[] | null {
  let pre = 0; while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0; while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const N = A.length - pre - suf, M = B.length - pre - suf;
  if (!N && !M) return [];
  if (!N || !M) return [[pre, pre + N, pre, pre + M]];
  const ids = new Map<string, number>(), a = new Int32Array(N), b = new Int32Array(M);
  const id = (l: string) => { let k = ids.get(l); if (k === undefined) ids.set(l, k = ids.size); return k; };
  for (let i = 0; i < N; i++) a[i] = id(A[pre + i]);
  const distinct = ids.size;
  let shared = false;
  for (let i = 0; i < M; i++) if ((b[i] = id(B[pre + i])) < distinct) shared = true;
  if (!shared) return [[pre, pre + N, pre, pre + M]];
  const MAX = Math.min(N + M, MAX_D), off = MAX + 1, V = new Int32Array(2 * MAX + 3);
  /* trace[d]: V before step d, the band of diagonals -d-1 .. d+1 that step reads */
  const trace: Int32Array[] = [];
  let work = 0, done = false;
  for (let d = 0; d <= MAX && !done; d++) {
    trace.push(V.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && V[k - 1 + off] < V[k + 1 + off]) ? V[k + 1 + off] : V[k - 1 + off] + 1;
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) { x++; y++; work++; }
      V[k + off] = x;
      if (++work > limit) return null;
      if (x >= N && y >= M) { done = true; break; }
    }
  }
  if (!done) return null;
  /* Walk back from (N, M), one edit per step; consecutive edits join into one hunk. */
  const out: EdLineHunk[] = [];
  let x = N, y = M;
  for (let d = trace.length - 1; d > 0; d--) {
    const v = trace[d], at = (k: number) => v[k + d + 1], k = x - y;
    const pk = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = at(pk), py = px - pk;
    while (x > px && y > py) { x--; y--; }
    const h = out[out.length - 1];
    if (h && h[0] === x && h[2] === y) { h[0] = px; h[2] = py; }
    else out.push([px, x, py, y]);
    x = px; y = py;
  }
  out.reverse();
  for (const h of out) { h[0] += pre; h[1] += pre; h[2] += pre; h[3] += pre; }
  return out;
}
Rope.lineHunks = hunks;
const isLow = (c: number) => c >= 0xDC00 && c <= 0xDFFF;
function diffLines(a: string, b: string, limit = LIMIT) {
  const ops: [number, number, string][] = [];
  if (a === b) return ops;
  const A = lines(a), B = lines(b);
  const hs = hunks(A, B, limit);
  if (!hs) {
    let p = 0; const n = Math.min(a.length, b.length);
    while (p < n && a.charCodeAt(p) === b.charCodeAt(p)) p++;
    let s = 0; while (s < n - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
    if (p && isHigh(a.charCodeAt(p - 1))) p--;
    if (s && isLow(a.charCodeAt(a.length - s))) s--;
    return [[p, a.length - s - p, b.slice(p, b.length - s)]] as [number, number, string][];
  }
  const offA = [0]; for (const l of A) offA.push(offA[offA.length - 1] + l.length);
  const offB = [0]; for (const l of B) offB.push(offB[offB.length - 1] + l.length);
  let shift = 0;
  for (const [a0, a1, b0, b1] of hs) {
    const d = a.slice(offA[a0], offA[a1]), n = b.slice(offB[b0], offB[b1]), m = Math.min(d.length, n.length);
    let p = 0; while (p < m && d.charCodeAt(p) === n.charCodeAt(p)) p++;
    let s = 0; while (s < m - p && d.charCodeAt(d.length - 1 - s) === n.charCodeAt(n.length - 1 - s)) s++;
    if (p && isHigh(d.charCodeAt(p - 1))) p--;
    if (s && isLow(d.charCodeAt(d.length - s))) s--;
    const del = d.length - s - p, ins = n.slice(p, n.length - s);
    if (!del && !ins) continue;
    ops.push([offA[a0] + p + shift, del, ins]);
    shift += ins.length - del;
  }
  return ops;
}
Rope.diffLines = diffLines;
/* The lines of B that differ from A: [first, end) ranges of B's lines (from 0), ascending, from the hunks
   diffLines takes; a hunk that only deletes changes no line of B. Past the limits, the lines from the one at
   the common prefix of characters to the one at the common suffix. */
function changedLines(a: string, b: string, limit = LIMIT) {
  if (a === b) return [];
  const B = lines(b), hs = hunks(lines(a), B, limit);
  if (hs) return hs.filter(h => h[3] > h[2]).map(h => [h[2], h[3]] as [number, number]);
  const [[p, , ins]] = diffLines(a, b, 0);
  const nls = (e: number) => { let n = 0; for (let k = b.indexOf('\n'); k >= 0 && k < e; k = b.indexOf('\n', k + 1)) n++; return n; };
  const first = nls(p), end = Math.min(B.length, nls(p + ins.length) + 1);
  return first < end ? [[first, end] as [number, number]] : [];
}
Rope.changedLines = changedLines;
g.Rope = Rope;
}
ropeModule(globalThis);
globalThis.ropeSource = '(' + ropeModule.toString() + ')(self);';
})();
