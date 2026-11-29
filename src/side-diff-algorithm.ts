/// <reference path="./side-diff-algorithm.d.ts" />

(function () {
'use strict';
interface Parsed { text: string; starts: number[]; id?: string | number; version?: number; rope?: WeakRef<object> }
interface Budget { work: number; segmenter?: Intl.Segmenter }
interface Tokens { ids: number[]; bounds: number[] }
interface PoolRealm { EdPool?: { define(name: string, job: typeof sideDiffJob, deps: Function[]): void } }

/* A function rather than a closure constant so the host can ship it with the job's other deps. */
function sideDiffLimits(): SideDiffLimits {
  return { chars: 8 * 1024 * 1024, lines: 400_000, lineChars: 8192, rows: 50_000, work: 4_000_000,
    wordChars: 4096, wordTokens: 512, wordWork: 16_000 };
}
function sideDiffScan(text: string, from: number, to: number, starts: number[], lines: number, lineChars: number) {
  while (from < to) {
    if (starts.length === lines) return 'size';
    const nl = text.indexOf('\n', from);
    // to is either EOF or a verified line boundary (which its preceding LF closes).
    const end = nl < 0 ? to : nl + 1;
    if (end - from > lineChars && sideDiffContentEnd(text, from, end) - from > lineChars) return 'line';
    starts.push(from);
    from = end;
  }
}
function sideDiffLineStarts(text: string): number[] {
  const starts: number[] = [];
  sideDiffScan(text, 0, text.length, starts, Infinity, Infinity);
  starts.push(text.length);
  return starts;
}
function sideDiffLowerBound(starts: number[], at: number) {
  let lo = 0, hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] < at) lo = mid + 1; else hi = mid;
  }
  return lo;
}
function sideDiffCommon(a: string, b: string): [number, number] {
  const end = Math.min(a.length, b.length), chunk = 4096;
  let prefix = 0, suffix = 0;
  // Bulk equality lets large unchanged runs stay in the engine's string comparison path.
  while (prefix + chunk <= end && a.slice(prefix, prefix + chunk) === b.slice(prefix, prefix + chunk)) prefix += chunk;
  while (prefix < end && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  let al = a.length, bl = b.length;
  while (prefix + suffix + chunk <= end && a.slice(al - chunk, al) === b.slice(bl - chunk, bl)) {
    al -= chunk; bl -= chunk; suffix += chunk;
  }
  while (prefix + suffix < end && a.charCodeAt(al - 1) === b.charCodeAt(bl - 1)) { al--; bl--; suffix++; }
  return [prefix, suffix];
}
function sideDiffPrefixLines(src: Parsed, chars: number) {
  const i = sideDiffLowerBound(src.starts, chars + 1) - 1;
  // An unterminated EOF can cease to be a line boundary when text is appended there.
  return i > 0 && src.starts[i] === src.text.length && src.text.charCodeAt(chars - 1) !== 10 ? i - 1 : i;
}
function sideDiffSuffixLine(src: Parsed, other: string, chars: number) {
  const i = sideDiffLowerBound(src.starts, src.text.length - chars);
  if (i === src.starts.length - 1) return i;
  const otherStart = src.starts[i] + other.length - src.text.length;
  // The first shared bytes may be at the start of a line on only one side.
  return otherStart > 0 && other.charCodeAt(otherStart - 1) !== 10 ? i + 1 : i;
}
function sideDiffRead(source: SideDiffSource, ctx: SideDiffJobCtx | undefined, previous: Parsed | undefined,
                      limits: SideDiffLimits): Parsed | Exclude<SideDiffResult, SideDiffSuccess> {
  let text: string, id: Parsed['id'], version: Parsed['version'], rope: Parsed['rope'];
  if (typeof source === 'string') text = source;
  else {
    if (!ctx) throw new Error('Side diff buffer references require a pool context');
    id = source.id; version = ctx.version(id);
    const currentRope = ctx.rope?.(id);
    if (currentRope && currentRope.length > limits.chars) return { status: 'limit', reason: 'size' };
    const cachedRope = previous?.rope?.deref();
    // A reset can replace a mirror with a different rope at the same ID and version.
    if (previous && currentRope && cachedRope === currentRope && previous.id === id && previous.version === version) return previous;
    // Do not keep an evicted mirror alive just to identify its prepared text.
    if (currentRope && typeof WeakRef === 'function') {
      rope = cachedRope === currentRope ? previous?.rope : new WeakRef(currentRope);
    }
    text = ctx.buffer(id);
  }
  if (text.length > limits.chars) return { status: 'limit', reason: 'size' };
  if (previous?.text === text) return { text, starts: previous.starts, id, version, rope };
  if (text.includes('\0')) return { status: 'binary' };
  // Store only offsets, not substring keys (a sliced key can retain a previous full text).
  // Reused complete lines were already checked; rescan the changed part, including its boundaries.
  let starts: number[];
  if (previous) {
    const [prefixChars, suffixChars] = sideDiffCommon(previous.text, text);
    const prefix = sideDiffPrefixLines(previous, prefixChars);
    const suffix = sideDiffSuffixLine(previous, text, suffixChars);
    const delta = text.length - previous.text.length;
    const from = previous.starts[prefix], to = previous.starts[suffix] + delta;
    starts = previous.starts.slice(0, prefix);
    const reused = previous.starts.length - 1 - suffix;
    const reason = sideDiffScan(text, from, to, starts, limits.lines - reused, limits.lineChars);
    if (reason) return { status: 'limit', reason };
    for (let i = suffix; i < previous.starts.length - 1; i++) starts.push(previous.starts[i] + delta);
  } else {
    starts = [];
    const reason = sideDiffScan(text, 0, text.length, starts, limits.lines, limits.lineChars);
    if (reason) return { status: 'limit', reason };
  }
  starts.push(text.length);
  return { text, starts, id, version, rope };
}
function sideDiffContentEnd(text: string, from: number, to: number) {
  if (text.charCodeAt(to - 1) !== 10 || to === from) return to;
  return to - (to - from > 1 && text.charCodeAt(to - 2) === 13 ? 2 : 1);
}
function sideDiffNormalize(text: string, mode: number) {
  if (mode & 1) text = text.replace(/[\s\p{White_Space}]+/gu, '');
  if (mode & 2) text = text.toLowerCase().replaceAll('ς', 'σ');
  return text;
}
function sideDiffKey(src: Parsed, line: number, mode: number, contentOnly = false) {
  const start = src.starts[line], end = src.starts[line + 1];
  if (!mode && !contentOnly) return src.text.slice(start, end);
  const stop = sideDiffContentEnd(src.text, start, end);
  const key = sideDiffNormalize(src.text.slice(start, stop), mode);
  return contentOnly || stop === end ? key : key + src.text.slice(stop, end);
}
function sideDiffIntern(keys: Map<string, number>, key: string) {
  let id = keys.get(key);
  if (id === undefined) { id = keys.size; keys.set(key, id); }
  return id;
}
function sideDiffIDs(src: Parsed, from: number, to: number, mode: number, keys: Map<string, number>) {
  const ids = new Int32Array(to - from);
  for (let i = from; i < to; i++) ids[i - from] = sideDiffIntern(keys, sideDiffKey(src, i, mode));
  return ids;
}

/* Myers' furthest-reaching edit graph. At depth d, index i represents diagonal k = 2*i - d.
   Keep only that layer's d+1 reachable diagonals for backtracking (not a full copy of a line-sized
   frontier). Charge every diagonal and every snake step, bounding both work and trace space. */
function sideDiffMyers(left: ArrayLike<number>, right: ArrayLike<number>, budget: Budget): SideDiffRange[] | null {
  const ln = left.length, rn = right.length;
  let from = 0, lEnd = ln, rEnd = rn;
  while (from < lEnd && from < rEnd && left[from] === right[from]) from++;
  while (from < lEnd && from < rEnd && left[lEnd - 1] === right[rEnd - 1]) { lEnd--; rEnd--; }
  const n = lEnd - from, m = rEnd - from;
  if (!n || !m) return n || m ? [{ leftFrom: from, leftTo: lEnd, rightFrom: from, rightTo: rEnd }] : [];
  const delta = Math.abs(n - m);
  if ((delta + 1) * (delta + 2) / 2 > budget.work) return null;
  const trace: Int32Array[] = [];
  search: for (let d = 0; ; d++) {
    if (budget.work < d + 1) { budget.work = 0; return null; }
    budget.work -= d + 1;
    const v = new Int32Array(d + 1), prev = trace[d - 1];
    trace.push(v);
    for (let i = 0; i <= d; i++) {
      const k = 2 * i - d;
      let x = !d ? 0 : i === 0 || i < d && prev[i - 1] < prev[i] ? prev[i] : prev[i - 1] + 1;
      let y = x - k;
      while (x < n && y < m && left[from + x] === right[from + y]) {
        if (budget.work === 0) return null;
        x++; y++; budget.work--;
      }
      v[i] = x;
      if (x >= n && y >= m) break search;
    }
  }
  const ranges: SideDiffRange[] = [];
  let x = n, y = m, xEnd = x, yEnd = y;
  for (let d = trace.length - 1; d > 0; d--) {
    const k = x - y, i = (k + d) / 2, prev = trace[d - 1];
    const down = i === 0 || i < d && prev[i - 1] < prev[i];
    const px = down ? prev[i] : prev[i - 1], py = px - k + (down ? -1 : 1);
    const ax = px + (down ? 0 : 1), ay = py + (down ? 1 : 0);
    if (ax < x) {
      if (x !== xEnd || y !== yEnd) ranges.push({ leftFrom: from + x, leftTo: from + xEnd, rightFrom: from + y, rightTo: from + yEnd });
      xEnd = ax; yEnd = ay;
    }
    x = px; y = py;
  }
  if (x !== xEnd || y !== yEnd) ranges.push({ leftFrom: from + x, leftTo: from + xEnd, rightFrom: from + y, rightTo: from + yEnd });
  return ranges.reverse();
}

function sideDiffTokens(raw: string, mode: number, segmenter: Intl.Segmenter, keys: Map<string, number>, limit: number): Tokens | null {
  const bounds: number[] = [], ids: number[] = [];
  for (const { segment, index } of segmenter.segment(raw)) {
    // Keep the original word boundaries even when whitespace tokens do not take part in the diff.
    if (mode & 1 && /^[\s\p{White_Space}]+$/u.test(segment)) continue;
    if (ids.length === limit) return null;
    bounds.push(index, index + segment.length);
    ids.push(sideDiffIntern(keys, sideDiffNormalize(segment, mode & 2)));
  }
  return { bounds, ids };
}
function sideDiffSpan(spans: number[], tokens: Tokens, first: number, last: number) {
  if (first === last) return;
  const bounds = tokens.bounds;
  let from = bounds[2 * first], to = bounds[2 * first + 1];
  for (let i = first + 1; i < last; i++) {
    const next = bounds[2 * i];
    if (next !== to) { spans.push(from, to); from = next; }
    to = bounds[2 * i + 1];
  }
  spans.push(from, to);
}
function sideDiffWords(left: string, right: string, mode: number, budget: Budget,
                       limits: SideDiffLimits): [number[], number[]] {
  if (left === right || mode && sideDiffNormalize(left, mode) === sideDiffNormalize(right, mode)) return [[], []];
  const chars = left.length + right.length;
  if (chars <= limits.wordChars && chars <= budget.work) {
    budget.work -= chars;
    const segmenter = budget.segmenter ??= new Intl.Segmenter('en', { granularity: 'word' });
    const keys = new Map<string, number>();
    const l = sideDiffTokens(left, mode, segmenter, keys, limits.wordTokens);
    const r = l && sideDiffTokens(right, mode, segmenter, keys, limits.wordTokens);
    if (l && r) {
      const work = Math.min(budget.work, limits.wordWork), local = { work };
      const ranges = sideDiffMyers(l.ids, r.ids, local);
      budget.work -= work - local.work;
      if (ranges) {
        const ls: number[] = [], rs: number[] = [];
        for (const h of ranges) { sideDiffSpan(ls, l, h.leftFrom, h.leftTo); sideDiffSpan(rs, r, h.rightFrom, h.rightTo); }
        return [ls, rs];
      }
    }
  }
  // Oversized/dense word-level work still yields the exact line hunk and useful full-line marks.
  return [left ? [0, left.length] : [], right ? [0, right.length] : []];
}

/* An unequal replacement can have extra insertions anywhere, not just at the end. For small
   hunks choose a monotone pairing maximizing common character edges of normalized line contents.
   This is presentation only: it never changes Myers' source ranges. Ties keep the earlier row. */
function sideDiffCloseness(left: string, right: string, cap: number) {
  if (!left.length || !right.length) return left.length === right.length ? 1000 : 0;
  const n = Math.min(left.length, right.length, cap);
  let a = 0, b = 0;
  while (a < n && left.charCodeAt(a) === right.charCodeAt(a)) a++;
  while (a + b < n && left.charCodeAt(left.length - 1 - b) === right.charCodeAt(right.length - 1 - b)) b++;
  return Math.round(2000 * (a + b) / (Math.min(left.length, cap) + Math.min(right.length, cap)));
}
function sideDiffPairing(left: Parsed, right: Parsed, h: SideDiffRange, mode: number, budget: Budget) {
  const ln = h.leftTo - h.leftFrom, rn = h.rightTo - h.rightFrom;
  if (!ln || !rn || ln === rn) return null;
  const n = Math.min(ln, rn), m = Math.max(ln, rn), cells = (n + 1) * (m + 1), cap = 128;
  if (m > 64 || cells > 512 || cells * (cap + 1) > budget.work) return null;
  budget.work -= cells * (cap + 1);
  const shorter = new Array<string>(n), longer = new Array<string>(m), leftShort = ln < rn;
  for (let i = 0; i < n; i++) shorter[i] = sideDiffKey(leftShort ? left : right, (leftShort ? h.leftFrom : h.rightFrom) + i, mode, true);
  for (let j = 0; j < m; j++) longer[j] = sideDiffKey(leftShort ? right : left, (leftShort ? h.rightFrom : h.leftFrom) + j, mode, true);
  const score = new Int32Array(cells), take = new Uint8Array(cells), stride = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    const last = m - (n - i);
    for (let j = last; j >= i; j--) {
      const k = i * stride + j, match = sideDiffCloseness(shorter[i], longer[j], cap) + score[k + stride + 1];
      if (j === last || match >= score[k + 1]) { score[k] = match; take[k] = 1; }
      else score[k] = score[k + 1];
    }
  }
  const pairing = new Int32Array(n);
  for (let i = 0, j = 0; i < n; j++) if (take[i * stride + j]) pairing[i++] = j;
  return pairing;
}
function sideDiffRows(left: Parsed, right: Parsed, h: SideDiffRange, mode: number, budget: Budget,
                      limits: SideDiffLimits) {
  const ln = h.leftTo - h.leftFrom, rn = h.rightTo - h.rightFrom, leftShort = ln < rn;
  const n = Math.min(ln, rn), m = Math.max(ln, rn);
  const pairing = sideDiffPairing(left, right, h, mode, budget);
  const rows: SideDiffRow[] = [];
  for (let i = 0, shorter = 0; i < m; i++) {
    const match = shorter < n && (!pairing || i === pairing[shorter]);
    const l = leftShort ? match ? h.leftFrom + shorter : -1 : h.leftFrom + i;
    const r = leftShort ? h.rightFrom + i : match ? h.rightFrom + shorter : -1;
    if (match) {
      shorter++;
      const [leftSpans, rightSpans] = sideDiffWords(sideDiffKey(left, l, 0, true), sideDiffKey(right, r, 0, true), mode, budget, limits);
      rows.push({ left: l, right: r, leftSpans, rightSpans });
    } else rows.push({ left: l, right: r });
  }
  return rows;
}
function sideDiffJob(args: SideDiffArgs, ctx?: SideDiffJobCtx): SideDiffResult {
  const limits = sideDiffLimits(), budget: Budget = { work: limits.work };
  const cacheKey = 'side-diff:parsed', cache = ctx?.state.get(cacheKey) as [Parsed, Parsed] | undefined;
  const left = sideDiffRead(args.left, ctx, cache?.[0], limits);
  if ('status' in left) return left;
  const right = sideDiffRead(args.right, ctx, cache?.[1], limits);
  if ('status' in right) return right;
  ctx?.state.set(cacheKey, [left, right]);
  const leftLines = left.starts.length - 1, rightLines = right.starts.length - 1, hunks: SideDiffHunk[] = [];
  const ok: SideDiffSuccess = { status: 'ok', leftLines, rightLines, hunks };
  if (left.text === right.text) return ok;

  const mode = (args.ignoreWhitespace ? 1 : 0) | (args.ignoreCase ? 2 : 0);
  // Trim common ends, not independent edit windows. Intervening matches must still participate
  // in the single shortest script, including when repeats can be aligned multiple ways.
  const [prefix, suffix] = sideDiffCommon(left.text, right.text);
  let from = sideDiffPrefixLines(left, prefix), lEnd = sideDiffSuffixLine(left, right.text, suffix);
  let rEnd = rightLines - (leftLines - lEnd);
  if (mode) {
    while (from < lEnd && from < rEnd && sideDiffKey(left, from, mode) === sideDiffKey(right, from, mode)) from++;
    while (from < lEnd && from < rEnd && sideDiffKey(left, lEnd - 1, mode) === sideDiffKey(right, rEnd - 1, mode)) { lEnd--; rEnd--; }
  }
  let ranges: SideDiffRange[] | null;
  if (from === lEnd || from === rEnd) {
    ranges = from === lEnd && from === rEnd ? [] : [{ leftFrom: 0, leftTo: lEnd - from, rightFrom: 0, rightTo: rEnd - from }];
  } else {
    // Compare interned IDs along the edit graph, so repeated long lines cost one unit per step.
    const keys = new Map<string, number>();
    ranges = sideDiffMyers(sideDiffIDs(left, from, lEnd, mode, keys), sideDiffIDs(right, from, rEnd, mode, keys), budget);
  }
  if (!ranges) return { status: 'limit', reason: 'work' };
  let rows = 0;
  for (const h of ranges) rows += Math.max(h.leftTo - h.leftFrom, h.rightTo - h.rightFrom);
  if (rows > limits.rows) return { status: 'limit', reason: 'work' };
  for (const h of ranges) {
    const range = { leftFrom: from + h.leftFrom, leftTo: from + h.leftTo, rightFrom: from + h.rightFrom, rightTo: from + h.rightTo };
    hunks.push({ ...range, rows: sideDiffRows(left, right, range, mode, budget, limits) });
  }
  return ok;
}

globalThis.EdSideDiffAlgorithm = { job: sideDiffJob, lineStarts: sideDiffLineStarts, limits: Object.freeze(sideDiffLimits()) };
// The same classic script is imported by Node's named-job module, without the editor globals.
const realm = globalThis as typeof globalThis & PoolRealm;
realm.EdPool?.define('side-diff', sideDiffJob, [sideDiffLimits, sideDiffScan, sideDiffLowerBound, sideDiffCommon, sideDiffPrefixLines,
  sideDiffSuffixLine, sideDiffRead, sideDiffContentEnd, sideDiffNormalize, sideDiffKey, sideDiffIntern, sideDiffIDs, sideDiffMyers,
  sideDiffTokens, sideDiffSpan, sideDiffWords, sideDiffCloseness, sideDiffPairing, sideDiffRows]);
})();
