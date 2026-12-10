/* Typed, buffer-owned search. Only the worker gets unrestricted regexp execution. */
interface EdApi {
  searchLiteralSpans(text: EdPhysicalText, source: string, beg: number, end: number, limit: number,
    casing?: 'sensitive' | 'insensitive' | 'smart'): [number, number][];
  vimSearchRegex(source: string, casing: 'sensitive' | 'insensitive' | 'smart'): RegExp;
  searchEditPin(iterator: SchemeValue): EdBufferEditPin;
}

type EdSearchRow = [number, number, (string | false)[]];
type EdSearchScanResult = { at: number; rows: EdSearchRow[] } | 'timeout' | 'budget';
interface EdSearchRegexScan {
  text: string;
  source: string;
  flags: string;
  from: number;
  direction: 1 | -1;
  vim: boolean;
  limit: number;
}
interface EdSearchLineJob { lines: string[]; source: string; flags: string; vim: boolean }
declare var EdSearchMatchJob: (job: EdSearchRegexScan | EdSearchLineJob) => EdSearchScanResult | boolean[];

(function () {
'use strict';

type Case = 'sensitive' | 'insensitive' | 'smart';
type Direction = 1 | -1;
type Span = [number, number];
type Row = EdSearchRow;
type ScanResult = EdSearchScanResult;
type RegexScan = EdSearchRegexScan;

/* In Unicode regexps an explicit lastIndex in the middle of a surrogate pair
   can rewind to its beginning. Advance past the pair rather than emit a hit
   before the inclusive start. Likewise, an empty hit advances a code point. */
function splitsPair(text: Pick<EdPhysicalText, 'charCodeAt'>, at: number) {
  return (text.charCodeAt(at - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(at) & 0xfc00) === 0xdc00;
}
function splitsCRLF(text: Pick<EdPhysicalText, 'charCodeAt'>, at: number) {
  return text.charCodeAt(at) === 10 && text.charCodeAt(at - 1) === 13;
}
function advance(text: Pick<EdPhysicalText, 'charCodeAt'>, at: number) {
  return at + (splitsPair(text, at + 1) ? 2 : 1);
}
function retreat(text: Pick<EdPhysicalText, 'charCodeAt'>, at: number) {
  return at - (splitsPair(text, at - 1) ? 2 : 1);
}

function scanRegexp(source: string, flags: string, vim: boolean, sticky: boolean) {
  // Keep even empty hits and backreferences at real Vim text gaps.
  const gap = '(?!(?<=\\r)\\n)';
  return new RegExp(vim ? `${gap}(?:${source})${gap}` : source, flags + (sticky ? 'y' : 'g'));
}

/* Regexps are global in the worker. On the editor thread this same loop is
   only called with a proven simple regexp, and uses sticky probes so even a
   polynomial miss in the unanchored engine cannot monopolize the thread. */
function scanRegex(job: RegexScan, deadline: number, sticky: boolean, compiled?: RegExp): ScanResult {
  const { text, source, flags, from, direction, limit, vim } = job, reverse = direction < 0;
  const re = compiled ?? scanRegexp(source, flags, vim, sticky);
  const retained: RegExpExecArray[] = [];
  let at = reverse ? 0 : from, count = 0, units = 0;
  const stop = reverse ? from : text.length;
  if (splitsPair(text, at)) ++at;
  while (at <= stop) {
    if (performance.now() >= deadline) return 'timeout';
    re.lastIndex = at;
    const match = re.exec(text);
    if (!match) {
      if (!sticky) { at = text.length + 1; break; }
      at = advance(text, at);
      continue;
    }
    if (match.index > stop) break;
    // Vim's backward motions choose the closest start, even if the previous
    // forward match overlaps it. Forward substitution remains nonoverlapping.
    at = !(vim && reverse) && match[0].length ? re.lastIndex : advance(text, match.index);
    let cost = match.length;
    for (const capture of match) cost += capture?.length ?? 0;
    const old = reverse && count >= limit ? retained[count % limit] : undefined;
    if (old) { units -= old.length; for (const capture of old) units -= capture?.length ?? 0; }
    units += cost;
    if (reverse) retained[count % limit] = match;
    else retained.push(match);
    ++count;
    // The limit counts capture slots as well as text, so optional groups
    // cannot make the answer unbounded without contributing any characters.
    if (units > 1 << 20) return 'budget';
    if (!reverse && count === limit) break;
  }
  if (performance.now() >= deadline) return 'timeout';
  const rows: Row[] = [];
  for (let i = 0; i < retained.length; i++) {
    const m = retained[reverse ? (count - i - 1) % limit : i];
    rows.push([m.index, m.index + m[0].length, m.map(c => c ?? false)]);
  }
  // Earlier reverse batches are prefixes of the same left-to-right scan.
  return { at: reverse ? count > limit ? rows[rows.length - 1][0] - 1 : -1 : at, rows };
}

function searchMatchJob(job: RegexScan | EdSearchLineJob): ScanResult | boolean[] {
  if (globalThis.Ed) throw new Error('Search regexp jobs require a worker');
  if ('lines' in job) {
    const re = scanRegexp(job.source, job.flags, job.vim, false);
    return job.lines.map(line => { re.lastIndex = 0; return re.test(line); });
  }
  return scanRegex(job, Infinity, false);
}
if (!globalThis.Ed) { globalThis.EdSearchMatchJob = searchMatchJob; return; }

const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L, S = L.S;
const JOB = 'search-matches';
const MAX_SOURCE = 16384, MAX_SNAPSHOT = 2 << 20, LOCAL_SNAPSHOT = 16384;
const MAX_ROWS = 1024, NEAR_PROBE = 2048, FORWARD_PROBE = 65536;
const FORWARD_BUDGET = 262144, SMALL_BUDGET = 32768;
const more = L.intern('more'), done = L.intern('done');
type Batch = [typeof more, Row[]];
const workers = globalThis.EdPool;
if (workers && (Ed.host.kind !== 'node' || workers.ok)) workers.define(JOB, searchMatchJob, [splitsPair, advance, scanRegexp, scanRegex]);
S.defineConditionType('search-timeout', 'timeout');
S.defineConditionType('search-stale', 'error');
S.defineConditionType('search-budget', 'error');

/* Safe local subset: a sequence of code-point (or Vim separator) atoms, bounded
   assertions and non-repeated groups, with at most one repeated atom and a
   fixed bound on branching. No general lookaround, backreferences or
   quantified subexpressions. Only classify already compiled JS source. */
function simpleRegex(source: string, vim: boolean) {
  if (source.length > 256) return false;
  let branches = 0, repeat = false, charClass = false, atom = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      const escaped = source[++i];
      if (!charClass && (/[1-9]/.test(escaped) || escaped === 'k')) return false;
      if (escaped === 'p' || escaped === 'P') i = source.indexOf('}', i);
      else if (escaped === 'u') i = source[i + 1] === '{' ? source.indexOf('}', i) : i + 4;
      else if (escaped === 'x') i += 2;
      else if (escaped === 'c') i += 1;
      if (!charClass) atom = escaped !== 'b' && escaped !== 'B';
      continue;
    }
    if (charClass) { if (ch === ']') { charClass = false; atom = true; } continue; }
    if (vim && ch === '(') {
      const length = EdVimRegexAtoms.simpleLength(source, i);
      if (length) { i += Math.abs(length) - 1; atom = length > 0; continue; }
    }
    if (ch === '[') { charClass = true; continue; }
    if (ch === '(') {
      if (source[i + 1] === '?') {
        if (source[i + 2] !== ':') return false;
        i += 2;
      }
      atom = false;
    } else if (ch === '{') return false;
    else if (ch === '|' || ch === '?') {
      if (++branches > 3) return false;
      atom = false;
    } else if (ch === '*' || ch === '+') {
      if (!atom || repeat) return false;
      repeat = true; atom = false;
    } else atom = ch !== ')' && ch !== '^' && ch !== '$';
  }
  return true;
}

function foldCase(source: string, casing: Case) {
  return casing === 'insensitive' || casing === 'smart' && source === source.toLowerCase();
}
function literalRegex(source: string, fold: boolean, unicode = false) {
  // Preserve isearch's non-Unicode canonicalization without changing Vim/Emacs folding.
  return fold && source ? new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), unicode ? 'giu' : 'gi') : null;
}

/* A fixed regexp without captures can use the rope path. Only admit complete
   Unicode characters so an artificial chunk boundary can't make a lone
   surrogate match. Keep the original regexp's Unicode case folding. */
function fixedSource(source: string) {
  if (source === '(?:)') return '';
  let text = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      const d = source[++i];
      if ('.*+?^${}()|[]\\/'.includes(d)) text += d;
      else if (d === 'n') text += '\n';
      else if (d === 'r') text += '\r';
      else if (d === 't') text += '\t';
      else return null;
    } else {
      if ('.*+?^${}()|[]'.includes(c)) return null;
      text += c;
    }
  }
  return text.isWellFormed() ? text : null;
}
class Pattern {
  readonly source: string;
  readonly literal: boolean;
  readonly flags: string;
  readonly fold: boolean;
  readonly simple: boolean;
  readonly boundary: boolean;
  readonly vim: boolean;
  readonly probe: RegExp | undefined;
  constructor(source: string, literal: boolean, flags: string, fold: boolean, simple: boolean, boundary = false, vim = false) {
    this.source = source; this.literal = literal; this.flags = flags; this.fold = fold; this.simple = simple; this.boundary = boundary; this.vim = vim;
    this.probe = simple && !literal ? scanRegexp(source, flags, vim, true) : undefined;
  }
  __print() { return '#<search-pattern>'; }
  get __type() { return 'search-pattern'; }
}
class Scan {
  readonly beg: number;
  readonly end: number;
  readonly dir: Direction;
  readonly vim: boolean;
  at: number;
  started = false;
  exhausted: boolean;
  constructor(beg: number, end: number, start: number, dir: Direction, vim = false) {
    this.beg = beg; this.end = end; this.at = start; this.dir = dir; this.vim = vim;
    this.exhausted = beg > end;
  }
}
class Search {
  readonly pattern: Pattern;
  readonly buffer: WeakRef<EdBuffer>;
  readonly window: WeakRef<EdWindow> | null;
  readonly display: WeakRef<EdBuffer> | null;
  readonly frame: WeakRef<EdFrame> | null;
  readonly generation = Ed.inputGeneration();
  readonly version: number;
  readonly restriction: EdBuffer['restriction'];
  readonly low: number;
  readonly high: number;
  readonly rangeEnd: number;
  readonly sourceToken: number | null;
  readonly sourceRope: WeakRef<EdPhysicalText> | null;
  readonly projection: EdFenceBody | null;
  readonly source: WeakRef<EdBuffer> | null;
  readonly sourceVersion: number | undefined;
  readonly sourceRestriction: EdBuffer['restriction'];
  readonly re: RegExp | null;
  readonly scan: Scan;
  readonly legacyShift: number;
  readonly legacyAfter: number;
  snapshot: string | null = null;
  pending: EdPoolPromise<unknown> | null = null;
  closed = false;
  constructor(pattern: Pattern, b: EdBuffer, beg: number, end: number, start: number, dir: Direction, legacy: boolean, sourceOnly: boolean) {
    this.pattern = pattern;
    this.rangeEnd = end;
    const window = sourceOnly ? null : E.sel, source = b.excerpt?.source;
    this.buffer = new WeakRef(b);
    this.window = window && new WeakRef(window);
    this.display = window && new WeakRef(window.buffer);
    this.frame = !sourceOnly && E.frame ? new WeakRef(E.frame) : null;
    this.version = b.ver;
    this.restriction = b.restriction;
    this.low = b.restriction?.s ?? 0; this.high = b.restriction?.e ?? b.rope.length;
    this.sourceToken = sourceOnly ? Ed.excerptSourceToken(b) : null;
    this.sourceRope = sourceOnly ? new WeakRef(b.rope) : null;
    this.projection = b.excerpt ? Ed.excerptBounds(b) : null;
    this.source = source ? new WeakRef(source) : null;
    this.sourceVersion = source?.ver;
    this.sourceRestriction = source?.restriction;
    const indexed = Math.trunc(start);
    // A clipped snapshot must not turn either half of CRLF into an atom.
    if (pattern.vim && splitsCRLF(b.rope, beg)) ++beg;
    if (pattern.vim && splitsCRLF(b.rope, end)) --end;
    this.scan = new Scan(beg, end, dir > 0 ? Math.max(beg, indexed) : indexed, dir, pattern.vim);
    this.re = pattern.literal ? literalRegex(pattern.source, pattern.fold, !!pattern.flags) : null;
    // Old case-folded reverse isearch coerced the window slice start to an
    // integer, then added the uncoerced 64 Ki window origin to the match.
    this.legacyShift = legacy && dir < 0 && this.re && indexed >= 65535 ? start - indexed : 0;
    this.legacyAfter = (indexed + 1) % 65536;
  }
  __print() { return '#<search-iterator>'; }
  get __type() { return 'search-iterator'; }
  valid(staged = false) {
    const b = this.buffer.deref();
    if ((!staged && this.closed) || !b || b.ver !== this.version ||
        (!staged && (b.restriction !== this.restriction ||
          (b.restriction?.s ?? 0) !== this.low || (b.restriction?.e ?? b.rope.length) !== this.high)))
      return false;
    if (this.sourceToken !== null) return b.rope === this.sourceRope?.deref() && E.buffers.includes(b) &&
      Ed.excerptSourceToken(b) === this.sourceToken;
    const window = this.window?.deref() ?? null, frame = this.frame?.deref() ?? null;
    if (b !== E.current || Ed.inputGeneration() !== this.generation ||
        E.sel !== window || E.frame !== frame || window && window.buffer !== this.display?.deref()) return false;
    if (!b.excerpt) return E.buffers.includes(b) || Ed.inBufferEditPlan(b);
    const source = this.source?.deref();
    return !!source && b.excerpt.source === source && source.ver === this.sourceVersion && source.restriction === this.sourceRestriction &&
      this.projection !== null && Ed.excerptBounds(b) === this.projection && !!Ed.captureFenceTarget()?.();
  }
  close() {
    this.closed = true;
    this.snapshot = null;
    this.pending?.cancel?.({ hard: true });
    this.pending = null;
  }
}

/* Candidate windows overlap by needle.length - 1 units. A miss consumes
   only the starts examined in this window; no join or lowercasing of the rope. */
function literalBatch<T>(text: EdPhysicalText, scan: Scan, needle: string, re: RegExp | null, limit: number,
  deadline: number, row: (beg: number, end: number, part: string, origin: number) => T,
  budget = scan.dir > 0 ? FORWARD_BUDGET : SMALL_BUDGET, accept?: (s: number, e: number) => boolean): T[] {
  const out: T[] = [];
  const { beg, end, dir } = scan, len = needle.length;
  const last = end - len;
  if (dir < 0) scan.at = Math.min(scan.at, last);
  if (!len && (splitsPair(text, scan.at) || scan.vim && splitsCRLF(text, scan.at))) scan.at += dir;
  let remaining = budget;
  while (scan.at >= beg && scan.at <= last && out.length < limit && remaining >= len) {
    if (performance.now() >= deadline) L.signal('search-timeout', 'Search timed out');
    if (!len) {
      const at = scan.at;
      out.push(row(at, at, '', at));
      scan.at = dir > 0 ? advance(text, at) : retreat(text, at);
      if (scan.vim && splitsCRLF(text, scan.at)) scan.at += dir;
      continue;
    }
    const width = Math.min(remaining - len + 1, dir > 0 && scan.started ? FORWARD_PROBE : NEAR_PROBE);
    const lo = dir > 0 ? scan.at : Math.max(beg, scan.at - width + 1);
    const hi = dir > 0 ? Math.min(last, scan.at + width - 1) : scan.at;
    scan.started = true;
    const part = text.slice(lo, hi + len);
    remaining -= part.length;
    if (dir > 0) {
      for (let i = 0; i <= hi - lo;) {
        let hit: number;
        if (re) { re.lastIndex = i; hit = re.exec(part)?.index ?? -1; }
        else hit = part.indexOf(needle, i);
        if (hit < 0) break;
        if (accept && !accept(lo + hit, lo + hit + len)) { i = advance(part, hit); continue; }
        out.push(row(lo + hit, lo + hit + len, part, lo));
        i = hit + len;
        if (out.length === limit || i > hi - lo) { scan.at = lo + i; break; }
      }
      scan.at = out.length === limit ? scan.at : Math.max(scan.at, hi + 1);
    } else if (!re) {
      scan.at = lo - 1;
      for (let i = hi - lo; i >= 0;) {
        const hit = part.lastIndexOf(needle, i);
        if (hit < 0) break;
        if (accept && !accept(lo + hit, lo + hit + len)) { i = hit - 1; continue; }
        out.push(row(lo + hit, lo + hit + len, part, lo));
        i = hit - 1;
        if (out.length === limit) { scan.at = lo + i; break; }
      }
    } else {
      // On a single-row probe prefer the inclusive start and avoid enumerating
      // all of this window if it's already a match.
      re.lastIndex = hi - lo;
      if (out.length + 1 === limit && re.exec(part)?.index === hi - lo && (!accept || accept(hi, hi + len))) {
        out.push(row(hi, hi + len, part, lo));
        scan.at = hi - 1;
        break;
      }
      const keep = limit - out.length, hits = keep > 1 ? [] as number[] : null;
      let n = 0, match: RegExpExecArray | null, hit = -1;
      re.lastIndex = 0;
      while ((match = re.exec(part))) {
        if (accept && !accept(lo + match.index, lo + match.index + len)) {
          re.lastIndex = re.unicode ? advance(part, match.index) : match.index + 1;
          continue;
        }
        hit = match.index;
        if (hits) hits[n++ % keep] = hit;
        re.lastIndex = re.unicode ? advance(part, hit) : hit + 1;
      }
      scan.at = lo - 1;
      if (hits) {
        for (let i = 0; i < hits.length; i++) {
          hit = hits[(n - i - 1) % keep];
          out.push(row(lo + hit, lo + hit + len, part, lo));
        }
        if (n >= keep) scan.at = lo + hit - 1;
      } else if (hit >= 0) {
        out.push(row(lo + hit, lo + hit + len, part, lo));
        scan.at = lo + hit - 1;
      }
    }
  }
  scan.exhausted = scan.at < beg || scan.at > last;
  if (performance.now() >= deadline) L.signal('search-timeout', 'Search timed out');
  return out;
}

function compile(source: SchemeValue, syntax: SchemeValue, mode: SchemeValue) {
  if (typeof source !== 'string') return L.signal('wrong-type-argument', 'expected a search string', source);
  if (mode !== L.intern('sensitive') && mode !== L.intern('insensitive') && mode !== L.intern('smart'))
    return L.signal('wrong-type-argument', 'expected a search case: sensitive, insensitive or smart', mode);
  if (source.length > MAX_SOURCE) return L.signal('search-budget', 'Search pattern is too large');
  const casing = (mode as SchemeSym).name as Case;
  const fold = foldCase(source, casing);
  if (syntax === L.intern('literal')) return new Pattern(source, true, '', fold, true);
  let re: RegExp;
  const vim = syntax === L.intern('vim');
  if (vim) re = Ed.vimSearchRegex(source, casing);
  else if (syntax === L.intern('emacs')) re = new RegExp(Ed.emacsSearchSource(source), 'mu' + (fold ? 'i' : ''));
  else return L.signal('wrong-type-argument', 'expected a search syntax: literal, emacs or vim', syntax);
  const raw = re.source, before = vim ? EdVimRegexAtoms.wordStart : '\\b', after = vim ? EdVimRegexAtoms.wordEnd : '\\b';
  const boundary = raw.length > before.length + after.length && raw.startsWith(before) && raw.endsWith(after);
  const fixed = fixedSource(boundary ? raw.slice(before.length, -after.length) : raw), flags = re.flags.replace('g', '');
  return fixed === null || (boundary && !fixed) ? new Pattern(raw, false, flags, re.ignoreCase, simpleRegex(raw, vim), false, vim)
    : new Pattern(fixed, true, flags, re.ignoreCase, true, boundary, vim);
}
function patternOf(value: SchemeValue): Pattern {
  return value instanceof Pattern ? value : L.signal('wrong-type-argument', 'expected a search pattern', value);
}
function iteratorOf(value: SchemeValue): Search {
  return value instanceof Search ? value : L.signal('wrong-type-argument', 'expected a search iterator', value);
}
function range(b: EdBuffer, beg: SchemeValue, end: SchemeValue): Span {
  const lo = S.int(beg) - 1, hi = S.int(end) - 1;
  if (lo > hi || lo < (b.restriction?.s ?? 0) || hi > (b.restriction?.e ?? b.rope.length))
    return L.signal('args-out-of-range', beg, end);
  return [lo, hi];
}
function open(pattern: Pattern, beg: SchemeValue, end: SchemeValue, start: SchemeValue, dir: SchemeValue, source: SchemeValue) {
  const sourceOnly = !L.absent(source);
  if (sourceOnly && (!(source instanceof Ed.Buffer) || source.excerpt || source.excerptList || !E.buffers.includes(source)))
    return L.signal('wrong-type-argument', 'expected a live source buffer, not a projection', source);
  if (sourceOnly && (typeof start !== 'number' || !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(beg) || !Number.isSafeInteger(end) || start < 1 || start > source.rope.length + 1))
    return L.signal('args-out-of-range', beg, end, start);
  const b: EdBuffer = sourceOnly ? source : E.current, [lo, hi] = range(b, beg, end);
  if (typeof dir !== 'number' || (dir !== 1 && dir !== -1)) return L.signal('wrong-type-argument', 'expected a search direction: -1 or +1', dir);
  const legacy = !sourceOnly && pattern.literal && !pattern.flags && !b.restriction && lo === 0 && hi === b.rope.length && start === b.pt + 1;
  const at = (legacy ? b.pt : S.int(start) - 1);
  if (!Number.isFinite(at)) return L.signal('args-out-of-range', start);
  const iterator = new Search(pattern, b, lo, hi, at, dir, legacy, sourceOnly);
  checkOwner(iterator);
  return iterator;
}
function rowLimit(limit: SchemeValue) {
  const n = S.int(limit);
  return n > 0 ? Math.min(n, MAX_ROWS) : L.signal('args-out-of-range', limit);
}
function deadline(ms: SchemeValue) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return L.signal('args-out-of-range', ms);
  return performance.now() + Math.min(ms, workers?.JOB_LIMIT ?? 30000);
}
function checkOwner(iterator: Search) {
  if (!iterator.valid()) {
    iterator.close();
    if (iterator.source) return L.signal('search-stale', 'Fence command cancelled: its source or window changed');
    return L.signal('search-stale', 'Search target changed');
  }
  return iterator.buffer.deref()!;
}
const vimKeyword = new RegExp(EdVimRegexAtoms.keyword, 'u');
const asciiWord = (c: number) => c === 95 || c >= 48 && c <= 57 || (c | 32) >= 97 && (c | 32) <= 122;
function keywordAt(text: EdPhysicalText, at: number, lo: number, hi: number) {
  if (at < lo || at >= hi) return false;
  const c = text.charCodeAt(at);
  if (c < 128) return asciiWord(c);
  const end = advance(text, at);
  return end <= hi && vimKeyword.test(text.slice(at, end));
}
L.D('vim-keyword-bounds', 'POINT BEG END', 'Return the bounds of the Vim keyword at POINT or next to its right within BEG..END, or #f.',
  ([point, beg, end]: SchemeValue[]) => {
    const b = E.current, text = b.rope, [lo, hi] = range(b, beg, end);
    let at = Math.max(lo, S.int(point) - 1);
    if (splitsPair(text, at)) at += at > lo ? -1 : 1;
    while (at < hi && !keywordAt(text, at, lo, hi)) at = advance(text, at);
    if (at >= hi) return false;
    let start = at, stop = advance(text, at), prev: number;
    while (keywordAt(text, prev = retreat(text, start), lo, hi)) start = prev;
    while (keywordAt(text, stop, lo, hi)) stop = advance(text, stop);
    return [start + 1, stop + 1];
  });

function literalBoundary(text: EdPhysicalText, pattern: Pattern, lo: number, hi: number) {
  if (!pattern.boundary) return;
  if (pattern.vim) {
    const keyword = (i: number) => keywordAt(text, i, lo, hi);
    return (s: number, e: number) => !keyword(retreat(text, s)) && keyword(s) &&
      keyword(retreat(text, e)) && !keyword(e);
  }
  const word = (i: number) => {
    if (i < lo || i >= hi) return false;
    const c = text.charCodeAt(i);
    return asciiWord(c) || pattern.fold && (c === 0x17f || c === 0x212a);
  };
  return (s: number, e: number) => word(s - 1) !== word(s) && word(e - 1) !== word(e);
}
function literalNext(iterator: Search, b: EdBuffer, limit: number, expires: number): Batch {
  const { scan, re, pattern } = iterator;
  const accept = literalBoundary(b.rope, pattern, scan.beg, scan.end);
  const rows = literalBatch<Row>(b.rope, scan, pattern.source, re, limit, expires, (beg, end, part, origin) => {
    const shift = beg >= iterator.legacyAfter ? iterator.legacyShift : 0;
    return [beg + shift + 1, end + shift + 1, [re ? part.slice(beg - origin, end - origin) : pattern.source]];
  }, undefined, accept);
  return [scan.exhausted ? done : more, rows];
}
function regexpJob(iterator: Search, b: EdBuffer, limit: number, expires: number): RegexScan | null {
  const { scan, pattern } = iterator;
  if (scan.at < scan.beg || scan.dir > 0 && scan.at > scan.end) { scan.exhausted = true; return null; }
  if (performance.now() >= expires) {
    iterator.close();
    return L.signal('search-timeout', 'Search timed out');
  }
  if (scan.end - scan.beg > MAX_SNAPSHOT) return L.signal('search-budget', 'Regexp search range is too large');
  // Copy just the accessible logical range, never a worker mirror of its
  // source buffer. In a projected fence the rope reader strips each prefix.
  iterator.snapshot ??= b.rope.slice(scan.beg, scan.end);
  return { text: iterator.snapshot, source: pattern.source, flags: pattern.flags, from: Math.min(scan.at, scan.end) - scan.beg,
    direction: scan.dir, vim: pattern.vim, limit };
}
function acceptRegex(iterator: Search, result: ScanResult, expires: number): Batch {
  checkOwner(iterator);
  if (result === 'timeout' || performance.now() >= expires) return L.signal('search-timeout', 'Search timed out');
  if (result === 'budget') return L.signal('search-budget', 'Regexp search captures are too large');
  const scan = iterator.scan;
  scan.at = scan.beg + result.at;
  scan.exhausted = scan.at < scan.beg || scan.at > scan.end;
  if (scan.exhausted) iterator.snapshot = null;
  for (const row of result.rows) { row[0] += scan.beg + 1; row[1] += scan.beg + 1; }
  return [scan.exhausted ? done : more, result.rows];
}
function localRegex(iterator: Search) {
  return iterator.pattern.simple && iterator.scan.end - iterator.scan.beg <= LOCAL_SNAPSHOT;
}
function syncNext(iterator: Search, limit: number, expires: number): Batch {
  const b = checkOwner(iterator);
  if (iterator.scan.exhausted) return [done, []];
  try {
    if (iterator.pattern.literal) return literalNext(iterator, b, limit, expires);
    if (!localRegex(iterator)) return L.signal(workers?.ok ? 'cannot-block' : 'no-worker', 'This regexp search requires a worker and a suspending caller');
    const job = regexpJob(iterator, b, limit, expires);
    return job ? acceptRegex(iterator, scanRegex(job, expires, true, iterator.pattern.probe), expires) : [done, []];
  } catch (error) {
    if (error?.kind === 'search-timeout') iterator.close();
    throw error;
  }
}

L.D('search-compile', 'SOURCE SYNTAX CASE', 'Compile a literal, Emacs or Vim search pattern with immutable case handling.',
  ([source, syntax, casing]: SchemeValue[]) => compile(source, syntax, casing));
function sourceResult(iterator: Search, result: Batch): SchemeValue {
  if (iterator.sourceToken === null) return result;
  return [...result, checkOwner(iterator), iterator.sourceToken, result[0] === more ? iterator : false];
}
L.D('search-open', 'HANDLE BEG END START DIR [SOURCE]', 'Open an owned match iterator over BEG..END. START is inclusive; DIR is +1 or -1. Explicit SOURCE pins a live physical buffer instead of the selected window.',
  ([pattern, beg, end, start, dir, source]: SchemeValue[]) => open(patternOf(pattern), beg, end, start, dir, source));
const next = L.D('search-next', 'ITER LIMIT MS', 'Return #(more-or-done match-vector) within the deadline MS. A match is #(beg end captures). An explicit source iterator also returns the live source, its revision token and the continuation iterator (or #f when done).',
  ([value, limit, ms]: SchemeValue[]) => {
    const iterator = iteratorOf(value);
    return sourceResult(iterator, syncNext(iterator, rowLimit(limit), deadline(ms)));
  }) as SchemeProcedure;
next.gen = function* ([value, max, ms]) {
  const iterator = iteratorOf(value);
  return sourceResult(iterator, yield* nextBatch(iterator, rowLimit(max), deadline(ms)));
};
function* nextBatch(iterator: Search, limit: number, expires: number): Generator<InstanceType<typeof S.Block>, Batch, unknown> {
  if (iterator.pattern.literal || localRegex(iterator) || !S.canSuspendHere()) return syncNext(iterator, limit, expires);
  const b = checkOwner(iterator);
  if (iterator.scan.exhausted) return [done, []];
  const job = regexpJob(iterator, b, limit, expires);
  if (!job) return [done, []];
  return acceptRegex(iterator, yield* workerSearch<ScanResult>(iterator, job, expires), expires);
}
function* workerSearch<T>(iterator: Search, job: RegexScan | EdSearchLineJob, expires: number): Generator<InstanceType<typeof S.Block>, T, unknown> {
  if (iterator.pending) return L.signal('user-error', 'Search iterator is already waiting for matches');
  if (!workers?.ok) return L.signal('no-worker', 'This regexp search requires a worker');
  const pending = workers.run<T>(JOB, job, { priority: 'ui' });
  iterator.pending = pending;
  let expired = false;
  // Includes queue and startup time, unlike the usual pool execution timeout.
  const timer = setTimeout(() => { expired = true; pending.cancel?.({ hard: true }); }, Math.ceil(expires - performance.now()));
  try {
    const result = (yield new S.Block(pending, 'search matches')) as T;
    checkOwner(iterator);
    if (performance.now() >= expires) return L.signal('search-timeout', 'Search timed out');
    return result;
  } catch (error) {
    checkOwner(iterator);
    if (expired || performance.now() >= expires) {
      iterator.close();
      return L.signal('search-timeout', 'Search timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    pending.cancel?.({ hard: true });
    if (iterator.pending === pending) iterator.pending = null;
  }
}

// Each line is a separate input to the same matcher: anchors and lookaround
// cannot see neighboring lines. Retain one bit per row, not captures.
const scanLines = L.D('search-line-batch', 'ITER START LIMIT MS',
  'Return #(NEXT ROWS), each row #(POSITION MATCHED? END PRINT-END). END includes the line terminator; PRINT-END excludes LF. Test each accessible line separately. NEXT is #f at the end. LIMIT caps rows; a partial batch yields to the caller.',
  () => L.signal('cannot-block', 'Line searches need a cooperative caller')) as SchemeProcedure;
scanLines.gen = function* ([value, start, max, ms]) {
  const owner = iteratorOf(value), b = checkOwner(owner), stop = owner.scan.end;
  const limit = rowLimit(max), expires = deadline(ms), slice = performance.now() + 4;
  let at = S.int(start) - 1;
  if (at < owner.low || at > owner.high) return L.signal('args-out-of-range', start);
  at = Math.max(at, owner.scan.beg);
  if (at > stop) return [false, []];
  const rows: [number, boolean, number, number][] = [], { pattern } = owner;
  const lines = !pattern.literal && !pattern.simple ? [] as string[] : null;
  let units = 0;
  do {
    const lf = Math.min(stop, Ed.eol(b.rope, at));
    const next = lf < stop && b.rope.charCodeAt(lf) === 10 ? lf + 1 : stop;
    const end = lf < next && lf > at && b.rope.charCodeAt(lf - 1) === 13 ? lf - 1 : lf;
    // Clip only the regexp input at a split CRLF. Reporting the original
    // range matters to callers that display or validate those exact bytes.
    const row: [number, boolean, number, number] = [at + 1, false,
      (next === stop ? owner.rangeEnd : next) + 1, (lf === stop ? owner.rangeEnd : lf) + 1];
    if (lines) {
      if (end - at > MAX_SNAPSHOT) return L.signal('search-budget', 'Regexp search range is too large');
      units += end - at;
      if (units > MAX_SNAPSHOT) break;
      lines.push(b.rope.slice(at, end));
    } else if (pattern.probe && end - at <= LOCAL_SNAPSHOT) {
      const text = b.rope.slice(at, end), re = pattern.probe;
      // Only proven simple patterns run on the editor thread. Sticky probes
      // bound unanchored misses; no capture rows or secondary search owners.
      for (let i = 0; i <= text.length; i = advance(text, i)) {
        if (performance.now() >= expires) return L.signal('search-timeout', 'Search timed out');
        re.lastIndex = i;
        if (re.test(text)) { row[1] = true; break; }
      }
    } else {
      const line = new Search(pattern, b, at, end, at, 1, false, owner.sourceToken !== null);
      try {
        for (;;) {
          const [state, found] = yield* nextBatch(line, 1, expires);
          if (found.length || state === done) { row[1] = found.length !== 0; break; }
          yield new S.Block(Ed.yieldCommand(), 'search line');
        }
      } finally { line.close(); }
      checkOwner(owner);
    }
    rows.push(row);
    at = next;
  } while (at < stop && rows.length < limit && performance.now() < slice);
  if (lines) {
    const hits = yield* workerSearch<boolean[]>(owner, { lines, source: pattern.source, flags: pattern.flags, vim: pattern.vim }, expires);
    for (let i = 0; i < hits.length; i++) rows[i][1] = hits[i];
  }
  return [at < stop ? at + 1 : false, rows];
};
L.D('search-valid?', 'ITER', 'Whether the search still owns the same buffer revision and accessible range, and for window scans the same window and projection.',
  ([value]: SchemeValue[]) => iteratorOf(value).valid());
Ed.searchEditPin = value => {
  const iterator = iteratorOf(value), buffer = checkOwner(iterator);
  if (iterator.sourceToken !== null) return L.signal('wrong-type-argument', 'expected a window search iterator', value);
  return {
    buffer, version: iterator.version, normalizeNewlines: true,
    validate(staged) {
      // The command closes its iterator before a fence draft is published.
      // The draft can move its own restriction; the physical source still
      // has to be the original revision, accessible occurrence and window.
      if (!iterator.valid(staged))
        L.signal('search-stale', iterator.source ? 'Fence command cancelled: its source or window changed' : 'Search target changed before replacement');
    },
  };
};
L.D('search-close!', 'ITER', 'Cancel the iterator and release its snapshot. Safe to call twice.',
  ([value]: SchemeValue[]) => { iteratorOf(value).close(); return L.UNSPEC; });

Ed.searchLiteralSpans = (text, source, beg, end, limit, casing = 'smart') => {
  if (!source || source.length > MAX_SOURCE || limit <= 0) return [];
  return literalBatch<Span>(text, new Scan(beg, end, beg, 1), source, literalRegex(source, foldCase(source, casing)),
    Math.min(limit, MAX_ROWS), Infinity, (s, e) => [s, e], SMALL_BUDGET);
};
L.D('search-literal-spans', 'PATTERN BEG END LIMIT', 'Return a bounded vector of literal match spans for painting.',
  ([value, beg, end, limit]: SchemeValue[]) => {
    const pattern = patternOf(value), b = E.current;
    if (!pattern.literal) return L.signal('wrong-type-argument', 'expected a literal search pattern', value);
    const [lo, hi] = range(b, beg, end);
    const source = pattern.source;
    return source ? literalBatch<Span>(b.rope, new Scan(lo, hi, lo, 1), source, literalRegex(source, pattern.fold, !!pattern.flags),
      rowLimit(limit), Infinity, (s, e) => [s + 1, e + 1], SMALL_BUDGET) : [];
  });
})();
